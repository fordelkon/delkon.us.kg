---
title: "数据库内核（五）：查询处理、物理算子与优化器"
description: "从 Volcano 迭代器与向量化模型出发，推导外部排序、聚合与三大连接算子的 I/O 代价，分析逻辑重写与 System R 动态规划，并用 PG 扩展统计及 SQLite/Python 实验揭示基数误估如何翻转连接计划。"
publishDate: "2027-01-10T12:00:00+08:00"
tags: ["database", "python"]
---

前两篇打通了物理存储底座：[《数据库内核（三）：数据页、堆文件与缓冲池》](/posts/database-internals/storage-pages-tuples-heap-files/)解释了行版本怎样落进 8 KiB 槽位页和缓冲帧，[《数据库内核（四）：B+ 树、LSM 树与索引并发》](/posts/database-internals/indexes-btree-lsm-concurrency/)建立了有序索引和过滤定位路径。现在回到一条真实查询：表里有 10 万笔订单，其中 1,000 笔属于租户 7 且恰好全是待支付状态。拿着这两个条件去连接 80 万行订单明细，PostgreSQL 的计划在单表节点写出 `rows=10`，实际却吐出了 1,000 行——100 倍的估计偏差会怎样向上传导，把本来只需顺序读的哈希连接误判成上万次随机索引探查？

要看懂计划树里的每个节点和数字，需要沿着处理流水线拆解四层机制：算子之间怎么传递数据（执行模型）、阻塞算子如何消耗内存和磁盘（排序/聚合/连接）、关系代数怎样等价化简查询（逻辑重写），以及基于代价与统计的优化器为何会选对或选错路径。

## 查询执行模型：从 Volcano 到向量化

SQL 描述结果集合（[关系代数语义](/posts/database-internals/relational-architecture-query-lifecycle/#关系代数三值逻辑与-sql-求值顺序)），执行引擎把逻辑树编排成物理算子流水线，协调数据流向与 CPU 缓存[^db-architecture]。主流设计在“单次交付粒度”与“控制流方向”上分出四条路线[^execution-models]：

### Volcano 迭代器模型与物化模型

1. **火山模型 / 迭代器模型**（Volcano / Iterator Model）：PostgreSQL、SQLite 等行存引擎的经典骨架[^volcano][^executor]。每个算子实现统一的 `Open()`、`Next()`、`Close()` 拉取接口：根节点每要一行就自顶向下递归调用直到扫描叶节点，取出单行后原路返回。它内存占用极低（流式处理），天然支持 **`LIMIT` 提前停步**；代价是**每处理一行**都触发多层虚函数调用与分支跳转，破坏 CPU 指令缓存局部性[^execution-models]。
2. **物化模型**（Materialization Model）：算子一次性跑完整个输入，把完整结果写入内存或临时中间表再交付父节点。它消除了逐行调用开销，适合中间表极小的内存查询；缺点是一旦遭遇大表易爆内存，且彻底丧失遇到 `LIMIT` 提前截断的能力[^execution-models]。

### 向量化批处理、字节码 VM 与即时编译

为了同时保留流水线低内存与压低 CPU 分发损耗，分析与现代混合引擎引入了批处理与代码生成：

- **向量化批处理模型**（Vectorized Execution）：代表如 MonetDB/X100、DuckDB、ClickHouse。沿用 `Next()` 接口，但单次交付包含约 1,024–2,048 行的**列式向量批次**（vector batch）[^execution-models][^vectorized]。单批正好装进 CPU L1/L2 缓存；虚函数调度分摊上千倍，内部紧循环利于编译器发射 **SIMD** 指令，与[第三篇讨论的 PAX 微页和延迟物化](/posts/database-internals/storage-pages-tuples-heap-files/#为什么按页访问存储介质与行列布局)完美契合。
- **字节码虚拟机与即时编译**（VDBE vs JIT / Data-Centric Codegen）：SQLite 将计划编译成线性字节码交给虚拟机 **VDBE** 执行，每产出一行在 `ResultRow` 交权给 `sqlite3_step()`[^vdbe]；而 HyPer 推进式代码生成及 PostgreSQL 可选的 **LLVM JIT** 直接在运行前把多步过滤、投影融合成单个寄存器常驻循环的机器码，消灭算子间内存搬运[^codegen]。

| 执行模型 | 交付单元与控制流 | 内存压力 | `LIMIT` 提前停 | 核心取舍 |
| --- | --- | --- | :---: | --- |
| Volcano 迭代器 | 拉取，每次 1 行 | 极低（流式） | 支持 | 接口正交；大表扫描逐行虚函数分发开销大 |
| 物化模型 | 算子全量产出整块 | 高（易溢写） | 不支持 | 适于极小中间结果；无法流式早停 |
| 向量化执行 | 拉取，每次 ~1K 列向量 | 低（批驻缓存） | 支持 | 适配 SIMD 与分析聚合；对极窄点查收益有限 |
| 数据中心 JIT | 推进循环入寄存器 | 极低 | 可跳出 | 消除了虚函数与物化搬运；短查询编译耗时反不划算 |

### 单表访问路径对照：从 SQLite 到 PostgreSQL

不论上层采用哪种执行模型，底端扫描必须先决定如何从表和索引取回候选行[^sqlite-eqp][^sqlite-order][^explain]：

- **SQLite `SCAN` vs `SEARCH`**：在带 `id INTEGER PRIMARY KEY`（`rowid` 别名）的 `orders` 表上查询 `WHERE customer_id = 7 AND status = 'pending' ORDER BY id DESC LIMIT 3`：建索引前的 `SCAN orders` 直接从最大 `rowid` 倒序扫表，凑够 3 行即停，免去排序；建二级索引后转为 `SEARCH orders USING INDEX orders_customer (customer_id=?)`——同一 `customer_id` 的索引项天然按 `rowid` 排列，反向扫描依然免 `SORT`，只按 `rowid` 回表验证 `status` 即可[^sqlite-order]。
- **PostgreSQL 三种读法**：`Seq Scan` 顺序扫堆块并按[环形策略](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)保护热池；`Index Scan` / `Index Only Scan` 沿 B+ 树按序定位；`Bitmap Index Scan` + `Bitmap Heap Scan` 先用索引把大量散落 `ctid` 汇总成堆页位图，再按**堆块号顺序**一次扫表（合并重复页读，但丢失了索引顺序，需要排序时上层须再接 `Sort`）[^planner][^explain]。

## 外部排序、聚合与三大连接算子

当数据无序、需分组或跨表配对时，算子受限于可用内存缓冲页预算 $B$（如 PostgreSQL 的 `work_mem`），必须审慎处理临时磁盘溢写。

### 外部归并排序：路数推导与替换选择

设输入占 $N$ 个磁盘页，可用内存为 $B$ 页（$N \ge 1$、$B \ge 3$；讨论外排时通常 $B \ll N$）。**外部归并排序**（External Merge Sort）按两阶段运行[^processing]：

- **阶段 0**（生成初始有序段）：每次读 $B$ 页进内存排好序写出，产出 $\lceil N / B \rceil$ 个初始段（若采用**替换选择**堆排序流式吐出，随机输入可把平均段长拉到约 $2B$ 页）。
- **阶段 1…k**（多路归并）：留 1 页输出缓冲、$B - 1$ 页各读一路，每趟将段数缩减 $B - 1$ 倍，总趟数及总 I/O（假设最后结果也写回磁盘，每趟完整读写 $N$ 页）为：

$$
\text{Passes} = 1 + \left\lceil \log_{B-1}\left(\left\lceil \frac{N}{B} \right\rceil\right) \right\rceil, \qquad \text{I/O Cost} = 2N \cdot \text{Passes}
$$

例：表占 $N = 10{,}000$ 页（约 80 MiB），哪怕内存仅 $B = 101$ 页（约 800 KiB），阶段 0 产出 100 段，阶段 1 用 100 路输入直接一趟合完——共 2 趟即 $40{,}000$ 页 I/O[^processing]。

### 排序聚合与哈希聚合的溢写边界

分组聚合 `GROUP BY tenant_id` 有两条路[^processing][^explain]：**排序聚合**（GroupAggregate）吃进有序流，有序输入让当前组结束后即可输出并释放状态。COUNT 等定长状态的空间不随组内行数增长；array_agg 和 string_agg 的单组状态可以持续增长。上游若需排序，还要单独计算其内存和临时磁盘开销；**哈希聚合**（HashAggregate）直接用哈希表原地累加，无需前置排序且极快，但一旦分组键过多撑破 `work_mem * hash_mem_multiplier`，PostgreSQL 会把超限部分按另一哈希函数**分桶溢写到磁盘临时文件**，再逐桶读回做二级哈希聚合[^executor]。

### 三大连接算子与代价对比

设外侧输入 $R$ 占 $\lvert R \rvert$ 页、含 $p_R$ 条元组，内侧 $S$ 占 $\lvert S \rvert$ 页、含 $p_S$ 条元组，内存预算 $B$ 页[^processing][^planner]：

1. **嵌套循环连接**（Nested Loop Join）：简单逐行探测 I/O 高达 $\lvert R \rvert + p_R \cdot \lvert S \rvert$；**分块嵌套循环**（BNLJ）一次把 $B - 2$ 页 $R$ 装进内存匹配整趟 $S$，降到 $\lvert R \rvert + \lceil \lvert R \rvert / (B - 2) \rceil \cdot \lvert S \rvert$；**索引嵌套循环**（INLJ）用外侧每行探测内侧索引，代价 $\lvert R \rvert + p_R \cdot c_{\text{probe}}$，当连接条件能转换为内侧索引支持的查找条件时才有探测收益；外侧小且每次探测代价低时很合适，但外侧一旦低估百倍就立刻变成随机读噩梦。
2. **哈希连接**（Hash Join）：仅适等值连接。构建侧装进内存只需 $\lvert R \rvert + \lvert S \rvert$；装不下时 **Grace 哈希连接**先按 $h_1$ 把双边分区写出再逐桶用 $h_2$ 建表探测，总 I/O 约 $3(\lvert R \rvert + \lvert S \rvert)$（要求每个构建分区能装入内存；同一热点键下的元组经再次按键哈希仍在同一分区）；**混合哈希连接**把第 0 号桶常驻内存省下该桶的临时盘读写[^processing]。以 $\lvert R \rvert = 1{,}000$ 页、$\lvert S \rvert = 5{,}000$ 页、可用缓冲 $B = 100$ 页为例：分 99 个分区后每桶平均约 $1000/99 \approx 10.1$ 页，第二趟读回时即可轻松放进 100 页内存建立局部哈希表（注意还须为哈希表元数据与负载因子留出余量，因此理想构建桶规模常控制在 $B/2$ 附近）[^processing]。
3. **排序归并连接**（Sort-Merge Join）：将双边排序后双游标同步推进（多对多重复键借 `mark/restore` 回溯），若每个重复键组可留在内存、无需反复从磁盘读取，且不计输出写盘，典型代价 $\text{Sort}(R) + \text{Sort}(S) + \lvert R \rvert + \lvert S \rvert$；若输入已由 B+ 树索引排好序可直接省去排序，输出本身也带序。

| 连接算子 | 适用条件 | 典型 I/O 代价（页数） | 适用与失效边界 |
| --- | --- | --- | --- |
| 分块嵌套循环 (BNLJ) | 任意条件 | $\lvert R \rvert + \left\lceil \frac{\lvert R \rvert}{B-2} \right\rceil \cdot \lvert S \rvert$ | 无索引且内存紧张时的兜底选项 |
| 索引嵌套循环 (INLJ) | 可走内侧索引 | $\lvert R \rvert + p_R \cdot c_{\text{probe}}$ | 外侧极小极快；外侧基数低估时爆发大量随机回表读 |
| Grace / 混合哈希连接 | 等值可哈希 | 内存够 $\lvert R \rvert + \lvert S \rvert$；溢写 $3(\lvert R \rvert + \lvert S \rvert)$ | 大表等值主力；热点键倾斜会引发多批临时文件溢写 |
| 排序归并连接 (Merge) | 输入按可归并的等值连接键排序 | $\text{Sort}(R) + \text{Sort}(S) + \lvert R \rvert + \lvert S \rvert$ | 双边本就有序，或上游恰好需要按连接键排序时最划算 |

## 逻辑查询重写与等价变换

选择算子前，查询重写器先用关系代数等价律压缩中间产物，确保对任何合法表状态返回完全等价的多重集与空值结果[^optimization]。

### 关系代数等价律：下推、裁剪与外连接边界

查询“租户 7 待支付订单购买过哪些商品号”时，核心逻辑重写有三招[^optimization]：

1. **选择下推**（Selection Pushdown）：在内连接上将只涉单表的谓词压到扫描端（$\sigma_{p_R \land p_S}(R \bowtie S) \equiv \sigma_{p_R}(R) \bowtie \sigma_{p_S}(S)$），把 10 万行先滤成 1,000 行再关联明细，中间结果从 40 万行跌到 4,000 行。
2. **投影下推**（Projection Pushdown）：尽早丢弃不参与连接与输出的宽列，但**不可擅自添加去重**以免改变重复商品统计。
3. **连接交换律与结合律**：$R \bowtie S \equiv S \bowtie R$ 且 $(R \bowtie S) \bowtie T \equiv R \bowtie (S \bowtie T)$，打开多表连接顺序空间。

```mermaid title="过滤位置如何改变内连接的行数" description="示例中有 10 万行订单和 40 万行明细。先筛租户 7 的待支付订单，参与连接的订单降到 1,000 行。两条路径输出相同的商品号，也保留相同的重复行。"
flowchart TB
 orders["Orders<br/>10 万行"] --> first["先连接明细<br/>约 40 万行"]
 orders --> filter["先筛订单<br/>保留 1,000 个订单 ID"]
 first --> after["筛租户与状态<br/>约 4,000 行"]
 filter --> join["按订单 ID 连明细<br/>约 4,000 行"]
 after --> output["取 product_id"]
 join --> output
 class orders resource
 class first risk
 class filter,join state
 class output result
```

:::warning[外连接是选择下推的常见禁区]
上面选择下推只在内连接无条件成立。面对 `customers LEFT JOIN orders ON orders.customer_id = customers.id`：如果过滤写在 **`WHERE orders.status = 'pending'`**，左连接补出的 `NULL` 行会被滤掉，外连接实际上退化为内连接，允许下推；如果条件写在 **`ON ... AND orders.status = 'pending'`**（参见[第一篇左外连接实例](/posts/database-internals/relational-architecture-query-lifecycle/#关系代数三值逻辑与-sql-求值顺序)），优化器只允许在连接**前**把条件压向右表过滤，绝不可把右表非空过滤挪到左连接之后，也不可随意跨外连接套用结合律重排连接顺序，否则会丢失无匹配左行[^optimization][^pg-query]。
:::

### 子查询去相关与半连接变换

相关 `EXISTS` 子查询字面上要求外层每行重跑内查询。**子查询去相关**（decorrelation / unnesting）将其等价改写为**半连接**（Semi-Join，$R \ltimes S$：右表有匹配即输出左行且不重复倍增）与**反半连接**（Anti-Join，$R \triangleright S$，对应 `NOT EXISTS`），放行优化器改用 `Hash Semi Join` 或 `Merge Anti Join` 线性扫完[^optimization][^planner]。同时避免把 `NOT EXISTS` 盲目等同于 `NOT IN`：标量 NOT IN 的右侧含 NULL 时，已匹配的行得到 FALSE，其余行得到 UNKNOWN，单独用作 WHERE 条件时均不通过，阻碍去相关化简[^pg-select]。

## 基于代价的优化与统计基数估计

### System R 动态规划与大连接数回退

面对 $n$ 张表连接，每张表出现一次、区分左右子树并标记叶子表名时，未剪枝的二叉连接树多达 $\frac{(2n-2)!}{(n-1)!}$ 种。**System R** 开创了动态规划枚举框架[^system-r][^optimization]：把搜索限制在左深树（最多 $n!$ 排列，利于流水线向右探测），自底向上按子集大小 $1 \dots n$ 计算最优计划。关键保留规则是**感兴趣序**（Interesting Orders）：某个计划即使当前稍贵，只要它天然产出了上层 `GROUP BY`、`ORDER BY` 或 `Merge Join` 所需的排序序，动态规划就会为这个排序特征单独保底留下它，防止后续被迫补高价外部排序[^system-r]。

只计连接顺序，忽略物理属性与访问路径：用 $[n]=\{1,\dots,n\}$ 给各表编号。左深树每次向已连子集追加一张表，候选转移数至多 $\sum_{S\subseteq[n]} |S| = n2^{n-1}$。若允许丛生树，对每个子集再枚举所有左右划分，每张表可处于左、右或子集之外，候选数的上界才是 $O(3^n)$。实际规划器还会跳过缺少连接条件的组合并比较物理属性。PostgreSQL 达到 `geqo_threshold`（默认 12 项）时，默认启用基于遗传算法的 GEQO 缩小搜索量[^optimization][^planner]。

:::note[System R 自底向上 vs Cascades 自顶向下优化器]
System R 为子集保存带有特定顺序的候选计划。Cascades 则用 **Memo** 将产生相同逻辑结果的表达式归为一组，针对上层要求的排序等物理属性向下寻找实现，并用当前代价上界剪枝。两者都要比较一时较贵、却可能省去后续排序的候选计划[^system-r][^cascades]。
:::

### PostgreSQL 代价模型与交叉点直觉

PostgreSQL 用无量纲代价常量把页读与 CPU 累加进同一标尺[^planner][^pg-cost]：`seq_page_cost = 1.0`、`random_page_cost = 4.0`（NVMe SSD 环境常下调至 `1.1–1.5`）、`cpu_tuple_cost = 0.01`、`cpu_operator_cost = 0.0025`。

算一笔路径切换边界：设表有 $10{,}000$ 页、$100{,}000$ 行，查询返回比例 $s$。`Seq Scan` 固定花费约 $10{,}000 \times 1.0 + 100{,}000 \times 0.0125 = 11{,}250$。若堆表相对索引乱序（`pg_stats.correlation ≈ 0`），`Index Scan` 每中一行近乎一次随机读（计 `4.0`），只要 $s \cdot 100{,}000 \times 4.0 > 11{,}250$——即**选择率仅超过约 2.8%**，`Index Scan` 就会在代价上输给 `Seq Scan`（中间区间常交由 `Bitmap Heap Scan` 按块号整合随机读）；而如果数据本就近乎按索引序排布（`correlation ≈ 1.0`），回表趋近顺序读，即便选择 30% 行仍可走索引[^planner][^statistics]。

### 直方图、MCV、独立性假设与误差传播

所有代价算式都依赖先猜出**基数**（cardinality，节点预计输出行数）。PostgreSQL 的 `ANALYZE` 采样为每列保存三项核心统计[^statistics][^row-estimates]：

- **高频值列表**（Most Common Values，MCV）：用 ANALYZE 样本估计高频值在全表中的比例，例如估计 `tenant_id=7` 占 0.01。核验时与同一数据快照的实际计数相除所得比例对照。
- **等深直方图**（Equi-Depth Histogram，`histogram_bounds`）：剔除 MCV 后把剩余值划分成行数大体相等的区间桶，在倾斜分布密集处自动细化边界，精准估计范围查询[^statistics]。
- **`n_distinct` 与包含假设**：估算不同值总数 $V(R,k)$，在等值连接、近似均匀分布、较小值域包含于较大值域且暂忽略 NULL 等假设下，教材的简化连接基数估算为 $\hat c=\frac{p_R p_S}{\max(V(R,k), V(S,k))}$，其中 $p_R,p_S$ 是两个输入的行数，与前文 I/O 公式中的页数分开计量。

真正击溃优化器的是单列统计下的**独立性假设**[^row-estimates]：

$$
\widehat{P}(\text{tenant\_id}=7 \land \text{status}=\text{'pending'}) = 0.01 \times 0.01 = 0.0001 \implies \hat{c} = 10
$$

实际有 1,000 行同时满足两个条件。若上层用估出的 10 行为内侧索引探测计价，嵌套循环可能显得过于便宜；这种误差会继续传向后续连接[^error-prop]。PostgreSQL 10 引入多列函数依赖和去重统计，12 起可用多列 MCV 记录高频组合。应对照同一个扫描节点改前、改后的估计行数和实际行数。PostgreSQL 18 尚不使用扩展统计估计跨表连接谓词的选择率[^create-statistics][^pg12-mcv]。

## 解读 EXPLAIN 与连接基数实验

诊断执行计划推荐起手式：`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`——`ANALYZE` 跑出真实行数与循环次数（修改语句须包进测试事务 `ROLLBACK`），`TIMING OFF` 关掉行级计时消除系统调用畸变[^explain-command]。

```mermaid title="从基数估计到物理计划选择的诊断闭环" description="规划期依据单列与扩展统计估出基数与代价，执行期才得到真实行数与循环次数。定位慢计划时自底向上寻找最早偏离的节点，核查它是否翻转了上层连接选型。"
flowchart TB
  filters["查询条件与连接谓词"] --> rows["估计节点输出基数 rows"]
  stats["单列 / 扩展统计信息"] --> rows
  rows --> cost["估算访问路径与连接代价"]
  cost --> plan["选中物理计划"]
  plan --> actual["执行并记录 actual rows 与 loops"]
  actual --> compare["同一节点对照估计与实际"]
  rows -.-> compare
  class stats resource
  class rows,cost,plan state
  class compare result
```

读数紧守四点[^explain]：父节点 `cost` 已包含子节点；`Nested Loop` 内侧 `actual rows` 是**单次循环均值**（总产出乘 `loops`）；有 `LIMIT` 时子节点提前停步不算估错；`BUFFERS` 中 `shared hit` 命中共享缓冲，`shared read` 仍可能来自内核页缓存，`local`/`temp` 分别计临时表与溢写临时文件[^explain-command]。遇到排序与哈希算子时，还要核对计划里的内存溢写提示：`Sort Method: quicksort  Memory: ...kB` 说明全在 `work_mem` 内完成，而一旦变为 `Sort Method: external merge  Disk: ...kB` 或 `Hash` 节点出现 `Batches: 4`（大于 1 批），就表示算子已经触发前面分析过的外部归并或分区溢写[^explain]。

### 实验一：PostgreSQL 18.6 扩展统计基数修正与连接练习

在 PostgreSQL 18 的测试会话中创建一张有 10 万行、两列高度相关的临时表。保持表数据与索引不变，只补充多列 MCV，观察基数估计如何变化[^create-statistics]：

```sql title="cardinality.sql"
BEGIN;
SET LOCAL default_statistics_target = 1000;

CREATE TEMP TABLE orders (
    id integer PRIMARY KEY,
    tenant_id integer NOT NULL,
    status text NOT NULL
);

INSERT INTO orders (id, tenant_id, status)
SELECT n,
       CASE WHEN n <= 1000 THEN 7 ELSE 42 END,
       CASE WHEN n <= 1000 THEN 'pending' ELSE 'paid' END
FROM generate_series(1, 100000) AS seed(n);

ANALYZE orders;
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT id FROM orders
WHERE tenant_id = 7 AND status = 'pending';

CREATE STATISTICS pg_temp.orders_tenant_status (mcv)
ON tenant_id, status FROM orders;
ANALYZE orders;

EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT id FROM orders
WHERE tenant_id = 7 AND status = 'pending';

ROLLBACK;
```

PostgreSQL 18.6 实测扫描节点原始输出：

```text
-- 创建联合 MCV 之前：
Seq Scan on orders  (cost=0.00..2041.00 rows=10 width=4) (actual rows=1000.00 loops=1)
  Filter: ((tenant_id = 7) AND (status = 'pending'::text))
  Rows Removed by Filter: 99000
  Buffers: local hit=541

-- 创建联合 MCV 并 ANALYZE 之后：
Seq Scan on orders  (cost=0.00..2041.00 rows=1000 width=4) (actual rows=1000.00 loops=1)
```

扩展统计把估计从 `rows=10` 精准修成 `rows=1000`，而扫描动作（`local hit=541`、丢弃 99,000 行）不变——**统计修正的是优化器对数据规模的认知，并未凭空制造索引路径**。

上面的输出取自单表实验。下面的练习在 PostgreSQL 18 测试库中引入第二张表，可以观察约 100 倍的基数误差怎样影响 `Nested Loop` 与 `Hash Join` 的选择。

```sql title="join_cardinality_exercise.sql"
BEGIN;
SET LOCAL default_statistics_target = 1000;

CREATE TEMP TABLE orders (
    id int PRIMARY KEY,
    tenant_id int NOT NULL,
    status text NOT NULL
);
CREATE TEMP TABLE order_items (
    order_id int NOT NULL,
    line_no int NOT NULL,
    sku text NOT NULL
);

INSERT INTO orders
SELECT n,
       CASE WHEN n <= 1000 THEN 7 ELSE 42 END,
       CASE WHEN n <= 1000 THEN 'pending' ELSE 'paid' END
FROM generate_series(1, 100000) AS s(n);

INSERT INTO order_items
SELECT ((n - 1) / 8) + 1, ((n - 1) % 8) + 1, 'SKU-' || (n % 500)
FROM generate_series(1, 800000) AS s(n);

CREATE INDEX idx_items_order ON order_items (order_id);
ANALYZE orders;
ANALYZE order_items;

EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT o.id, i.sku
FROM orders o
JOIN order_items i ON i.order_id = o.id
WHERE o.tenant_id = 7 AND o.status = 'pending';

CREATE STATISTICS pg_temp.orders_tenant_status (mcv) ON tenant_id, status FROM orders;
ANALYZE orders;

EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT o.id, i.sku
FROM orders o
JOIN order_items i ON i.order_id = o.id
WHERE o.tenant_id = 7 AND o.status = 'pending';

ROLLBACK;
```

### 实验二：SQLite 访问路径与连接代价误估

保存下面程序为 `query_planner_lab.py` 并运行 `python3 query_planner_lab.py`。**第一部分**（SQLite 内存库）验证加索引前后 `SCAN` 与 `SEARCH` 怎样利用 `rowid` 免除排序；**第二部分**（代价模型与 256 页缓存模拟）量化复现 `est=10` 怎样诱骗代价模型选中 `Index Nested Loop`，以及它在真实 1,000 笔订单、每单 8 条散落明细上付出的惨重物理 I/O 代价：

```python title="query_planner_lab.py"
import sqlite3
from collections import deque


def run_sqlite_access_paths() -> None:
    query = """
    SELECT id, status
    FROM orders
    WHERE customer_id = ?
      AND status = 'pending'
    ORDER BY id DESC
    LIMIT 3
    """
    db = sqlite3.connect(":memory:")
    try:
        db.execute(
            "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, status TEXT NOT NULL)"
        )
        db.executemany(
            "INSERT INTO orders VALUES (?, ?, ?)",
            ((i, i % 100, "paid" if (i // 100) % 3 == 2 else "pending") for i in range(1, 1001)),
        )
        print("=== Part 1: SQLite Access Paths (SQLite", sqlite3.sqlite_version + ") ===")
        for label, create_idx in (("Before index", False), ("After index", True)):
            if create_idx:
                db.execute("CREATE INDEX orders_customer ON orders (customer_id)")
            plan = [r[-1] for r in db.execute("EXPLAIN QUERY PLAN " + query, (7,))]
            rows = db.execute(query, (7,)).fetchall()
            assert rows == [(907, "pending"), (707, "pending"), (607, "pending")]
            print(f"{label}: {plan} -> {rows}")
    finally:
        db.close()


def run_join_cost_misestimation() -> None:
    orders_pages, orders_rows = 1000, 100_000
    items_pages, items_rows = 5000, 800_000
    seq_cost, rand_cost, cpu_tuple = 1.0, 4.0, 0.01

    def estimate_inlj_cost(est_outer: int) -> float:
        scan_orders = orders_pages * seq_cost + orders_rows * cpu_tuple
        per_outer_probe = 1.0 * rand_cost + 8.0 * rand_cost + 8.0 * cpu_tuple
        return scan_orders + est_outer * per_outer_probe

    def estimate_hash_join_cost(est_outer: int) -> float:
        scan_orders = orders_pages * seq_cost + orders_rows * cpu_tuple
        build_hash = est_outer * cpu_tuple * 2
        scan_items = items_pages * seq_cost + items_rows * cpu_tuple
        return scan_orders + build_hash + scan_items + items_rows * cpu_tuple

    print("\n=== Part 2: Join Cost Estimation vs Reality ===")
    for label, est_outer in (("Naive independence (est=10)", 10), ("Extended MCV stats (est=1000)", 1000)):
        c_inlj, c_hj = estimate_inlj_cost(est_outer), estimate_hash_join_cost(est_outer)
        choice = "Index Nested Loop" if c_inlj < c_hj else "Hash Join"
        print(f"{label:32s} | INLJ_cost={c_inlj:8.1f} | HJ_cost={c_hj:8.1f} | picks={choice}")

    def sim_plan_io(plan: str) -> tuple[int, int, float]:
        cap = 256
        cache: deque[tuple[str, int]] = deque()
        in_cache: set[tuple[str, int]] = set()
        hits = seq_reads = rand_reads = 0

        def access(rel: str, blk: int, *, random_io: bool) -> None:
            nonlocal hits, seq_reads, rand_reads
            key = (rel, blk)
            if key in in_cache:
                hits += 1
                cache.remove(key)
                cache.append(key)
            else:
                if random_io:
                    rand_reads += 1
                else:
                    seq_reads += 1
                if len(cache) >= cap:
                    in_cache.remove(cache.popleft())
                cache.append(key)
                in_cache.add(key)

        for p in range(orders_pages):
            access("orders", p, random_io=False)
        if plan == "INLJ":
            for oid in range(1000):
                access("item_idx_leaf", oid // 100, random_io=True)
                for k in range(8):
                    access("order_items", (oid * 97 + k * 997) % items_pages, random_io=True)
        else:
            for p in range(items_pages):
                access("order_items", p, random_io=False)
        return hits, seq_reads + rand_reads, seq_reads * seq_cost + rand_reads * rand_cost

    for plan in ("INLJ", "HashJoin"):
        hits, phys_reads, io_units = sim_plan_io(plan)
        print(f"Executed {plan:8s} on 1,000 real matches | hits={hits:4d} | physical_reads={phys_reads:4d} | weighted_io_cost={io_units:8.1f}")


run_sqlite_access_paths()
run_join_cost_misestimation()
```

下面是一组运行结果。访问计划以 SQLite 3.51.2 为例，其他版本的计划文本可能不同。

```text
=== Part 1: SQLite Access Paths (SQLite 3.51.2) ===
Before index: ['SCAN orders'] -> [(907, 'pending'), (707, 'pending'), (607, 'pending')]
After index: ['SEARCH orders USING INDEX orders_customer (customer_id=?)'] -> [(907, 'pending'), (707, 'pending'), (607, 'pending')]

=== Part 2: Join Cost Estimation vs Reality ===
Naive independence (est=10)      | INLJ_cost=  2360.8 | HJ_cost= 23000.2 | picks=Index Nested Loop
Extended MCV stats (est=1000)    | INLJ_cost= 38080.0 | HJ_cost= 23020.0 | picks=Hash Join
Executed INLJ     on 1,000 real matches | hits= 990 | physical_reads=9010 | weighted_io_cost= 33040.0
Executed HashJoin on 1,000 real matches | hits=   0 | physical_reads=6000 | weighted_io_cost=  6000.0
```

两项数字把基数误估的代价值算清：`est=10` 令 `INLJ` 看起来比 `Hash Join` 便宜近十倍（`2,360.8` vs `23,000.2`）；一旦遇到真正的 1,000 笔订单，错误选出的 `INLJ` 吞吐不仅多读出 3,010 次物理块（`9,010` vs `6,000`），随机 I/O 加权代价更达到 `Hash Join` 纯顺序扫描的 **5.5 倍**（`33,040.0` vs `6,000.0`）。若统计已经精准而高频报表依然全表扫聚合，才应转向[物化视图与读模型](/posts/database-internals/denormalization-query-oriented-modeling/#物化视图增量维护与写热点分桶)。

:::tip[诊断慢计划的控制变量原则]
发现性能退化时先查底层是否缺少 `ANALYZE` 或联合统计，再核查谓词类型转换与代价权重参数，每次只改一个变量重跑 `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`，避免混杂变量掩盖根因[^statistics]。
:::

## 总结

- 执行模型围绕缓存局部性与调用开销权衡：Volcano 迭代器以单行拉取换取极低内存与 `LIMIT` 早停，向量化每次传递一批值，减少每行的算子调用，适用的表达式还可使用 SIMD，VDBE 字节码与 JIT 代码生成则进一步收敛指令分发开销。
- 物理算子受制于工作内存 $B$：外部归并排序在 $1 + \lceil\log_{B-1}(\lceil N/B\rceil)\rceil$ 趟内完成超大排序；哈希聚合溢写、Grace/混合哈希连接与排序归并连接各自适配等值或预排序输入。
- 逻辑重写以等价律把内连接选择与投影下推至扫描层，并用半连接/反半连接消除相关子查询；必须敬畏 `LEFT JOIN` 补空边界与 `NOT IN` 空值陷阱。
- 基于 System R 动态规划（含感兴趣序与大连接数 GEQO 回退）的代价优化器依赖统计估算基数；条件独立性假定一旦出错，基数偏差会向上翻转最优连接算子。
- 阅读 `EXPLAIN` 须从最早出现基数失真的底端节点排查，结合 `actual rows * loops` 与 `BUFFERS` 识别实际负载。

至此，整套单机存储与查询执行路径都在无并发干扰下跑通。下一篇[《数据库内核（六）：事务隔离、锁管理与死锁处理》](/posts/database-internals/transactions-isolation-anomalies/)引入多会话并发冲突：怎样用调度理论、锁管理器与两阶段封锁守住数据一致性。

## 延伸阅读

- [PostgreSQL 18, Using EXPLAIN](https://www.postgresql.org/docs/18/using-explain.html) 与 [Planner/Optimizer](https://www.postgresql.org/docs/18/planner-optimizer.html)——官方详述执行计划、连接搜索策略与代价模型调优边界
- [CMU 15-445: Query Execution & Query Optimization](https://15445.courses.cs.cmu.edu/fall2025/schedule.html)——系统对照向量化执行、LLVM Codegen、Grace Hash Join 与优化器框架
- [PostgreSQL 18, `CREATE STATISTICS`](https://www.postgresql.org/docs/18/sql-createstatistics.html)——深入查看 MCV、函数依赖与多列去重统计的生成与适用限制

[^db-architecture]: [Hellerstein, Stonebraker and Hamilton, Architecture of a Database System](https://people.eecs.berkeley.edu/~prabal/teaching/resources/eecs582/hellerstein01dbarch.pdf)——梳理查询处理、优化器与执行器的架构分工。
[^execution-models]: [CMU 15-445, Query Execution I (Fall 2025)](https://15445.courses.cs.cmu.edu/fall2025/notes/13-queryexecution1.pdf)——对比 Volcano 迭代器、物化模型与向量化批处理的缓存与调用差异。
[^volcano]: Goetz Graefe, [Volcano (IEEE TKDE 1994)](https://doi.org/10.1109/69.273032)——形式化定义 `Open/Next/Close` 迭代器模型。
[^executor]: [PostgreSQL 18, Executor](https://www.postgresql.org/docs/18/executor.html)——描述计划节点递归取行与 `HashAggregate` 溢写机制。
[^vectorized]: Peter Boncz et al., [MonetDB/X100 (CIDR 2005)](https://www.cidrdb.org/cidr2005/papers/P19.pdf)——阐述向量化批处理适配 CPU 缓存并发挥 SIMD 吞吐的机理。
[^vdbe]: [SQLite, The Bytecode Engine](https://sqlite.org/opcode.html)——解释 VDBE 字节码编译与 `ResultRow` 交权恢复执行的机制。
[^codegen]: Thomas Neumann, [Efficiently Compiling Efficient Query Plans (VLDB 2011)](https://www.vldb.org/pvldb/vol4/p539-neumann.pdf)——提出数据中心推式 JIT 编译以融合多算子循环（另见 [PostgreSQL JIT](https://www.postgresql.org/docs/18/jit.html)）。
[^sqlite-eqp]: [SQLite, EXPLAIN QUERY PLAN](https://sqlite.org/eqp.html)——定义 `SCAN` 与 `SEARCH` 计划输出规则。
[^sqlite-order]: [SQLite, Rowid Tables](https://sqlite.org/rowidtable.html) 与 [Query Planning](https://sqlite.org/queryplanner.html)——解释 `INTEGER PRIMARY KEY` 对应 `rowid` 及二级索引尾带 `rowid` 免排序的原理。
[^processing]: [《Database System Concepts》第七版，第 15 章](https://db-book.com/slides-dir/PDF-dir/ch15.pdf)——推导外部归并排序趟数、替换选择、哈希溢写及三大连接算子的 I/O 公式。
[^optimization]: [《Database System Concepts》第七版，第 16 章](https://db-book.com/slides-dir/PDF-dir/ch16.pdf)——给出逻辑代数等价变换、外连接限制、子查询去相关与 System R 动态规划。
[^pg-query]: [PostgreSQL 18, The Path of a Query](https://www.postgresql.org/docs/18/query-path.html)——说明解析、重写、规划与执行的职责边界。
[^pg-select]: [PostgreSQL 18, SELECT](https://www.postgresql.org/docs/18/sql-select.html)——界定连接谓词、`WHERE` 与三值空值逻辑。
[^system-r]: Patricia G. Selinger et al., [Access Path Selection (SIGMOD 1979)](https://doi.org/10.1145/582095.582099)——奠定左深树动态规划与保留感兴趣序的优化器框架。
[^cascades]: Goetz Graefe, [The Cascades Framework for Query Optimization (IEEE Data Eng. Bull. 1995)](https://www.sigmod.org/publications/dblp/db/journals/debu/Graefe95a.html)——提出基于 Memo 等价类与分支定界剪枝的自顶向下可扩展优化器框架。
[^planner]: [PostgreSQL 18, Planner/Optimizer](https://www.postgresql.org/docs/18/planner-optimizer.html) 与 [GEQO](https://www.postgresql.org/docs/18/geqo.html)——说明路径选择、`geqo_threshold = 12` 遗传回退与 `correlation` 权重效应。
[^pg-cost]: [PostgreSQL 18, Planner Cost Constants](https://www.postgresql.org/docs/18/runtime-config-query.html#RUNTIME-CONFIG-QUERY-CONSTANTS)——列出 `seq_page_cost`、`random_page_cost` 与 CPU 权重默认值。
[^statistics]: [PostgreSQL 18, Statistics Used by the Planner](https://www.postgresql.org/docs/18/planner-stats.html)——解释 MCV、等深直方图、`n_distinct` 与多列扩展统计。
[^row-estimates]: [PostgreSQL 18, Row Estimation Examples](https://www.postgresql.org/docs/18/row-estimation-examples.html)——以示例展示独立性假设对复合谓词选择率的乘积扭曲。
[^error-prop]: Yannis E. Ioannidis, Stavros Christodoulakis, [Error Propagation in Join Results (SIGMOD 1991)](https://doi.org/10.1145/115790.115835)——分析基数误差在多表连接链上的指数级放大效应。
[^create-statistics]: [PostgreSQL 18, CREATE STATISTICS](https://www.postgresql.org/docs/18/sql-createstatistics.html)——定义联合 MCV/依赖/去重统计的创建方式及不跨表作用域限制。
[^explain]: [PostgreSQL 18, Using EXPLAIN](https://www.postgresql.org/docs/18/using-explain.html)——说明父节点累计代价、`actual rows * loops` 读法与 `LIMIT` 早停。
[^explain-command]: [PostgreSQL 18, EXPLAIN](https://www.postgresql.org/docs/18/sql-explain.html)——定义 `ANALYZE`、`BUFFERS`、`TIMING OFF` 与各层缓冲区计数口径。
[^pg12-mcv]: [PostgreSQL 10 发行说明](https://www.postgresql.org/docs/10/release-10.html)记录多列统计的引入；[PostgreSQL 12 发行说明](https://www.postgresql.org/docs/12/release-12.html)的 Optimizer 小节记录多列 MCV。
