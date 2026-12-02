---
title: "数据库内核（五）：查询处理、物理算子与优化器"
description: "沿一条订单查询解释执行算子、外部排序、连接与代价优化，再用实验观察行数误估怎样改变计划。"
publishDate: "2027-01-10T12:00:00+08:00"
tags: ["database", "rust"]
---

一张表有 10 万笔订单，其中租户 7 有 1,000 笔，恰好全是待支付状态。查询这些订单及其明细时，PostgreSQL 估计订单扫描节点只会返回 10 行。相差的这 100 倍，足以让优化器偏向反复探查索引的计划，实际执行却可能做了许多原本能用一次扫描完成的工作。

[堆页与缓冲池](/posts/database-internals/storage-pages-tuples-heap-files/)决定扫描的页在哪里，[索引结构](/posts/database-internals/indexes-btree-lsm-concurrency/)决定能否直接找到匹配行。接下来沿这条查询看算子如何交付数据、什么时候需要把中间结果写入临时文件，以及统计偏差怎样改变连接计划。

## 查询执行模型：从 Volcano 到向量化

SQL 描述结果集合（[关系代数算子](/posts/database-internals/relational-architecture-query-lifecycle/#关系代数算子与代数查询树)），执行引擎把逻辑树编排成物理算子流水线，协调数据流向与 CPU 缓存[^db-architecture]。主流设计在单次交付粒度、控制流方向与**流水线断点**（pipeline breaker，必须攒齐子算子输入后才能吐出首行的阻塞算子，如排序、哈希构建侧与全量哈希聚合）上分出四条路线[^execution-models]：

### Volcano 迭代器模型与物化模型

1. **火山模型**（或**迭代器模型**，Volcano / iterator model）：PostgreSQL、SQLite 等行存引擎的经典骨架[^volcano][^executor]。每个算子实现统一的 `Open()`、`Next()`、`Close()` 拉取接口：根节点每要一行就自顶向下递归调用直到扫描叶节点，取出单行后原路返回。它内存占用极低（流式处理），天然支持 `LIMIT` 提前停步；代价是每处理一行都触发多层虚函数调用与分支跳转，破坏 CPU 指令缓存局部性[^execution-models]。
2. **物化模型**（materialization model）：算子一次性跑完整个输入，把完整结果写入内存或临时中间表再交付父节点。它消除了逐行调用开销，适合中间表极小的内存查询；缺点是一旦遭遇大表易爆内存，且彻底丧失遇到 `LIMIT` 提前截断的能力[^execution-models]。

### 向量化批处理、字节码 VM 与即时编译

为了同时保留流水线低内存与压低 CPU 分发损耗，分析与现代混合引擎引入了批处理与代码生成：

- **向量化批处理模型**（vectorized execution）：早期由 MonetDB/X100 开创，沿用 `Next()` 拉取接口但单次交付约 1,024 行的**列式向量批次**（vector batch）[^execution-models][^vectorized]。现代向量化引擎则更进一步区分控制流与批大小：DuckDB 已由拉取演进为**推式**（push-based）微批任务块（morsel-driven）并行流水线，向量宽度固定为 2,048 行[^duckdb-push]；ClickHouse 按列块流转，单块受 `max_block_size` 控制（默认 65,409 行而非千行拉取）以摊薄大扫描的调度成本[^clickhouse-block]；同类现代实现还有面向通用计算卸载的 C++ 执行库 Meta Velox[^velox] 与基于 Apache Arrow 列存内存格式构建的 Rust 引擎 Apache DataFusion[^datafusion]。过滤算子常搭配**选择向量**（selection vector，仅记录批次内命中行下标的紧凑整数数组）避免逐行拷贝列数据；批数据驻留 CPU L1/L2 缓存，虚函数调度分摊上千倍，内部紧循环利于编译器自动向量化生成 SIMD 指令，并与[第三篇讨论的 PAX 微页和延迟物化](/posts/database-internals/storage-pages-tuples-heap-files/#为什么按页访问存储介质与行列布局)契合。
- 字节码虚拟机与即时编译：SQLite 将计划编译成线性字节码交给虚拟机 VDBE 执行，每产出一行在 `ResultRow` 交权给 `sqlite3_step()`[^vdbe]；HyPer 所代表的**数据中心代码生成**（data-centric codegen）将控制流反转为推式流水线，在运行前用 LLVM 把连续算子融合成单个寄存器常驻的机器码紧循环直到下一个流水线断点，消除算子间内存搬运[^codegen]。相比之下，PostgreSQL 内置的可选 LLVM JIT 仍工作在 Volcano 拉取树**内部**，按节点编译表达式求值、元组拆包（tuple deforming）与函数内联，并不会跨算子融合为推式寄存器循环[^codegen]。

| 执行模型 | 交付单元与控制流 | 内存压力 | `LIMIT` 提前停 | 核心取舍 |
| --- | --- | --- | :---: | --- |
| Volcano 迭代器 | 拉取，每次 1 行 | 极低（流式） | 支持 | 接口正交；大表扫描逐行虚函数分发开销大 |
| 物化模型 | 算子全量产出整块 | 高（易溢写） | 不支持 | 适于极小中间结果；无法流式早停 |
| 向量化执行 | 拉取或推式，按千至数万行批列 | 低（批驻缓存） | 支持 | 摊薄调度并适配 SIMD；对极窄点查收益有限 |
| 数据中心 JIT | 推式多算子融合入寄存器循环 | 极低 | 可跳出 | 消除虚函数与物化搬运；短查询编译耗时反不划算 |

### 单表访问路径对照：从 SQLite 到 PostgreSQL

不论上层采用哪种执行模型，底端扫描必须先决定如何从表和索引取回候选行[^sqlite-eqp][^sqlite-order][^explain]：

- SQLite `SCAN` vs `SEARCH`：在带 `id INTEGER PRIMARY KEY`（`rowid` 别名）的 `orders` 表上查询 `WHERE customer_id = 7 AND status = 'pending' ORDER BY id DESC LIMIT 3`：建索引前的 `SCAN orders` 直接从最大 `rowid` 倒序扫表，凑够 3 行即停，免去排序；建二级索引后转为 `SEARCH orders USING INDEX orders_customer (customer_id=?)`——同一 `customer_id` 的索引项天然按 `rowid` 排列，反向扫描依然免 `SORT`，只按 `rowid` 回表验证 `status` 即可[^sqlite-order]。
- PostgreSQL 三种读法：`Seq Scan` 顺序扫堆块并按[环形策略](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)保护热池；`Index Scan` / `Index Only Scan` 沿 B+ 树按序定位（其中 `Index Only Scan` 仍须借助[第四篇关于可见性映射与覆盖索引的说明](/posts/database-internals/indexes-btree-lsm-concurrency/#物理布局优化后缀截断去重与复合索引)才能在 `all-visible` 页跳过回表，PostgreSQL 18 起还支持省略低基数前导列的 B+ 树**跳跃扫描** Skip Scan）；`Bitmap Index Scan` + `Bitmap Heap Scan` 先用索引把大量散落 `ctid` 汇总成堆页位图，再按堆块号顺序一次扫表（合并重复页读，但丢失了索引顺序，需要排序时上层须再接 `Sort`）[^planner][^explain]。PostgreSQL 18 还引入了**异步 I/O**（AIO，通过 `io_method` 选择 `worker` 或 `io_uring`），允许 `Seq Scan` 与 `Bitmap Heap Scan` 并发预取多个堆页[^pg18-release]。

## 外部排序、聚合与三大连接算子

当数据无序、需分组或跨表配对时，算子受限于可用内存缓冲页预算 $B$（如 PostgreSQL 的 `work_mem`），必须审慎处理临时磁盘溢写。

### 外部归并排序：路数推导与替换选择

设输入占 $N$ 个磁盘页，可用内存为 $B$ 页，要求 $N \ge 1$、$B \ge 3$。讨论外排时通常 $B \ll N$。**外部归并排序**（external merge sort）先生成有序段，再逐趟归并[^processing]。

- 生成初始段时，每次读 $B$ 页到内存，排序后写成一个有序段，共得到 $\lceil N / B \rceil$ 段。若改用**替换选择**（replacement selection），随机输入下的平均段长约为 $2B$ 页[^processing]。不过在现代大 CPU 缓存下，堆结构的局部性不如直接块内快速排序，PostgreSQL 11 已从 `tuplesort` 移除替换选择，默认按 `work_mem` 批读快排产出初始段[^pg11-tuplesort]。
- 归并时留 1 页作输出缓冲，其余 $B - 1$ 页各读一路。每趟最多把 $B - 1$ 段合成一段。

在初始段按固定批次生成、并将最终有序输出写盘物化的模型里，每一趟完整读取并写出 $N$ 页；令 $p$ 为总趟数，$C$ 为读写的总页数：

$$
\begin{aligned}
p &= 1 + \left\lceil \log_{B-1}
  \left(\left\lceil N/B \right\rceil\right) \right\rceil \\
C &= 2Np
\end{aligned}
$$

若最后一趟归并直接把有序元组流式送入上层算子（例如 `Sort-Merge Join` 或 `GroupAggregate`），省去最终结果的 $N$ 页写盘，则总读写页数为 $2Np - N = N(2p - 1)$[^processing]。例如输入占 10,000 页（每页 8 KiB，约 78 MiB），内存有 101 页，先写出 100 个有序段，再用 100 路输入一趟合完：物化写盘共 2 趟计 40,000 页，流式直接交付上层则计 30,000 页[^processing]。

### 排序聚合与哈希聚合的溢写边界

分组聚合 `GROUP BY tenant_id` 有两条路[^processing][^explain]：**排序聚合**（GroupAggregate）吃进有序流，当前组结束后即可输出并释放状态。`COUNT` 等定长状态的空间不随组内行数增长；`array_agg` 和 `string_agg` 的单组状态可以持续增长。上游若需排序，还要单独计算其内存和临时磁盘开销。

**哈希聚合**（HashAggregate）直接用哈希表原地累加，无需前置排序且极快；一旦分组键过多撑破 `work_mem * hash_mem_multiplier`（PostgreSQL 13 起支持哈希聚合溢写磁盘，PostgreSQL 15 起 `hash_mem_multiplier` 默认为 `2.0`），PostgreSQL 会直接取已有 32 位哈希值的**高位比特**（通过位掩码与移位，而非重新计算第二个哈希函数）将尚未入表的新分组元组分桶写入 `LogicalTapeSet` 临时文件，再逐桶读回做二级哈希聚合，必要时继续向下取更多高位比特递归拆分[^pg13-hashagg][^pg-resource]。在 `EXPLAIN` 输出中，需要注意区分 `Hash`（`Hash Join` 的构建子节点，打印 `Buckets:`、`Batches:` 与 `Memory Usage:`）与 `HashAggregate`（打印 `Planned Partitions:`、`Batches:`、`Memory Usage:` 与 `Disk Usage:`）——只要任意一者出现 `Batches > 1` 或 `Disk Usage`，且 `BUFFERS` 出现 `temp read`/`temp written`，就说明发生了临时磁盘溢写[^explain]。

### 三大连接算子与代价对比

设外侧输入 $R$ 占 $b_R$ 页、含 $n_R$ 行，内侧 $S$ 占 $b_S$ 页、含 $n_S$ 行，内存预算为 $B$ 页。以下用页数估算 I/O，并假设连接输出直接流式交给上层算子，不另计写出结果的成本[^processing][^planner]：

**嵌套循环连接**（nested loop join）逐行探查内侧。每读一行外侧就扫一遍内侧时，代价为 $b_R + n_R b_S$。**分块嵌套循环连接**（Block Nested Loop Join, BNLJ）每次把 $B - 2$ 页外侧装进内存，再扫一遍内侧。若连接条件能够转换为内侧索引支持的查找条件，**索引嵌套循环连接**（Index Nested Loop Join, INLJ）可以逐行做索引探查；用 $c_{\text{probe}}$ 表示单次探查的平均页数，包含索引遍历与可能的回表访问。

**哈希连接**（hash join）用等值连接键建立哈希表。构建侧装得进内存时，两边各扫一遍即可（$b_R + b_S$）。装不下时，**Grace 哈希连接**（Grace Hash Join）先用哈希函数 $h_1$ 留 1 页输入、其余 $B - 1$ 页写缓冲，把两边划分到 $B - 1$ 个磁盘分区；再逐桶读回构建与探查。单轮分区即可使各桶装入内存（即达到 $3(b_R + b_S)$ 总 I/O）的前提是构建侧满足 $b_R \lesssim (B - 1)B / f$（$f > 1$ 为哈希表指针与负载因子膨胀系数）。若某个分区仍超出 $B$，执行器需要更换独立哈希函数 $h_2$ 做**递归分区**（recursive partitioning）；而若大量相同连接键造成**极端键倾斜**（key skew），任何哈希函数都会把相同键送入同一桶，此时须对该倾斜分区**回退为 BNLJ**（分布式场景也可将热点键广播或打散）。**混合哈希连接**（Hybrid Hash Join）保留一个构建分区常驻内存，省去该分区的临时文件读写[^processing]。例如构建侧 1,000 页、探查侧 5,000 页、内存 100 页时，分成 99 个分区后构建侧平均每桶约 10 页，是否能在第二趟一次装入取决于最大倾斜桶与 $f$[^processing]。

**排序归并连接**（Sort-Merge Join）针对**可归并的等值连接条件**（merge-joinable equi-join，键具备全序且由 `=` 连接），按连接键同步推进两侧游标；若重复键在两边各有多行，执行器用 `mark/restore` 回访匹配组[^processing]。下表用 $\text{Sort}(R)$ 和 $\text{Sort}(S)$ 表示两边额外排序的页 I/O（流式直连归并时单边约 $b_R(2p_R - 1)$；若 B+ 树索引已提供所需顺序，该侧排序成本为零）。此外需要注意 **`NULL` 语义差异**：标准等值连接中 `NULL = NULL` 求值为 `UNKNOWN`，因此 `Hash Join` 与 `Sort-Merge Join` 都不会将两侧 `NULL` 配对（哈希构建侧可直接丢弃 `NULL` 键）；而 `GROUP BY`、`DISTINCT`、`UNION` 以及 `IS NOT DISTINCT FROM` 认为多个 `NULL` 彼此等价，必须将 `NULL` 归入同一哈希桶或排序位置[^pg-select]。

| 连接算子 | 适用条件 | 典型 I/O 代价（页数） | 适用与失效边界 |
| --- | --- | --- | --- |
| 分块嵌套循环（BNLJ） | 一般连接条件 | $b_R + \lceil b_R / (B - 2) \rceil b_S$ | 外侧多装入内存页即可成倍减少内侧扫描 |
| 索引嵌套循环（INLJ） | 内侧有可用索引 | $b_R + n_R c_{\text{probe}}$ | 外侧行数低估时，易触发大量随机回表读 |
| 哈希连接（Hash / Grace） | 可哈希的等值条件 | 内存足够 $b_R+b_S$；单轮 Grace 为 $3(b_R+b_S)$ | 须防递归分区溢出，极端键倾斜须回退 BNLJ |
| 排序归并连接 | 可归并的等值条件 | $\text{Sort}(R) + \text{Sort}(S) + b_R+b_S$ | 输入已有序时可跳过排序；大量重键需回访 |

## 逻辑查询重写与等价变换

选择算子前，查询重写器先用关系代数等价律压缩中间产物，确保对任何合法表状态返回完全等价的多重集与空值结果[^optimization]。

### 关系代数等价律：下推、裁剪与外连接边界

查询“租户 7 待支付订单购买过哪些商品号”时，核心逻辑重写有三招[^optimization]：

1. **选择下推**（selection pushdown）把只涉及单表的谓词压到扫描端。设 $p_R$ 与 $p_S$ 分别只引用 $R$ 和 $S$。内连接可作如下变换：

   $$
   \begin{aligned}
   &\sigma_{p_R \land p_S}(R \bowtie S) \\
   &\equiv \sigma_{p_R}(R) \bowtie \sigma_{p_S}(S)
   \end{aligned}
   $$

   对下面的订单示例（10 万行订单、每单 8 条明细共 80 万行），先筛出租户 7 的 1,000 行待支付订单再连接明细，连接的中间结果便从 80 万行降为 8,000 行。
2. **投影下推**（projection pushdown）：尽早丢弃不参与连接与输出的宽列，但不可擅自添加去重，以免改变重复商品统计。
3. 内连接的交换律允许 $R \bowtie S \equiv S \bowtie R$，结合律允许 $(R \bowtie S) \bowtie T \equiv R \bowtie (S \bowtie T)$，这两条规则给了优化器更多可选的连接顺序。

```mermaid title="过滤位置如何改变内连接的行数" description="示例中有 10 万行订单和 80 万行明细。先筛租户 7 的待支付订单，参与连接的订单降到 1,000 行，匹配明细由 80 万行降为 8,000 行。两条路径输出相同的商品号，也保留相同的重复行。"
flowchart TB
 orders["Orders<br/>10 万行"] --> first["先连接明细<br/>80 万行"]
 items["OrderItems<br/>80 万行"] --> first
 orders --> filter["先筛订单<br/>保留 1,000 个订单 ID"]
 first --> after["筛租户与状态<br/>8,000 行"]
 filter --> join["按订单 ID 连明细<br/>8,000 行"]
 items --> join
 after --> output["取 product_id"]
 join --> output
 class orders,items resource
 class first risk
 class filter,join state
 class output result
```

:::warning[外连接是选择下推的常见禁区]
上面选择下推只在内连接无条件成立。面对 `customers LEFT JOIN orders ON orders.customer_id = customers.id`：只有当 `WHERE` 中针对右表的条件是**拒绝空值的**（null-rejecting，即右列全为 `NULL` 时必不求值为 `TRUE`，如 `WHERE orders.status = 'pending'`），补空行才会被滤掉，外连接得以退化为内连接并下推；若 `WHERE` 写的是 `orders.id IS NULL`（反连接查无订单客户），补空行反而求值为 `TRUE` 被保留，绝不能退化。另一方面，写在 `ON` 中的右表条件（`ON ... AND orders.status = 'pending'`，参见[第一篇三值逻辑与 NULL 陷阱](/posts/database-internals/relational-architecture-query-lifecycle/#三值逻辑与-null-陷阱)）只允许在连接前压向右表过滤，绝不可挪到左连接之后；而写在 `ON` 中的左表保留侧条件（如 `ON ... AND customers.region = 'apac'`）也不能在连接前预过滤 `customers`，因为不满足该条件的左行在 `LEFT JOIN` 下仍要补空输出，同时外连接也不可随意跨表套用结合律重排顺序[^optimization][^pg-query]。
:::

### 子查询去相关与半连接变换

相关 `EXISTS` 子查询字面上要求外层每行重跑内查询。**子查询去相关**（decorrelation / unnesting）将其等价改写为**半连接**（semi-join，$R \ltimes S$：右表有匹配即输出左行且不重复倍增）与**反半连接**（anti-join，$R \triangleright S$，对应 `NOT EXISTS`），使优化器得以改用 `Hash Semi Join` 或 `Merge Anti Join` 线性完成连接[^optimization][^planner]。同时避免把 `NOT EXISTS` 盲目等同于 `NOT IN`：标量 `NOT IN` 的右侧含 `NULL` 时，已匹配的行得到 `FALSE`，其余行得到 `UNKNOWN`，单独用作 `WHERE` 条件时均不通过，阻碍去相关化简[^pg-subquery]。

## 基于代价的优化与统计基数估计

### System R 动态规划与大连接数回退

面对 $n$ 张表连接，每张表出现一次、区分左右子树并标记叶子表名时，未剪枝的二叉连接树多达 $\frac{(2n-2)!}{(n-1)!}$ 种。System R 开创了自底向上的动态规划枚举框架[^system-r][^optimization]：原框架把搜索限制在左深树（最多 $n!$ 排列）。在传统 `Nested Loop` / `Sort-Merge` 下，左深树的左子（outer）是流式推进的中间结果、右子（inner）是可直接探查索引的基表；而在 PostgreSQL `Hash Join` 中，左子负责流式探查（probe）、右子 `Hash` 作为流水线断点构建哈希表（build），因此左深哈希树同样能让大流沿左侧一路探查过去，而不必同时把多层中间结果全部常驻为哈希表。动态规划还会保留**感兴趣序**（interesting orders）：某个计划即使当前稍贵，只要它天然产出了上层 `GROUP BY`、`ORDER BY` 或 `Merge Join` 所需的排序序，就会单独保留它，防止后续被迫补高价外部排序[^system-r]。

只计连接顺序、忽略物理属性与访问路径时：用 $[n]=\{1,\dots,n\}$ 给各表编号。若限制为左深树，从已有子集追加一张未连表，状态转移总数至多 $\sum_{S\subseteq[n]} |S| = n2^{n-1}$。若允许**丛生树**（bushy tree），对每个子集 $S$ 枚举非空真子集划分 $S = S_1 \sqcup S_2$，每张表可处于左支 $S_1$、右支 $S_2$ 或子集之外，因此子集 DP 的状态转移总数为 $\sum_{k=1}^{n} \binom{n}{k}(2^k - 2) = 3^n - 2^{n+1} + 1 = O(3^n)$——注意 $O(3^n)$ 衡量的是 DP 子集切分的转移代价，而非 $\frac{(2n-2)!}{(n-1)!}$ 种候选丛生树形态本身。实际规划器还会跳过无连接条件（退化为笛卡尔积）的组合；PostgreSQL 的标准动态规划（`standard_join_search`）实际上会搜索**丛生树**，直到关联表数量达到 `geqo_threshold`（默认 `12`）才改用基于遗传算法的 GEQO 缩小搜索空间[^optimization][^planner]。

:::note[System R 自底向上 vs Cascades 自顶向下优化器]
System R 为每个表子集自底向上保存带特定物理序的候选计划。Cascades 框架则用 Memo 等价组将产生相同逻辑结果的表达式归类，针对上层要求的排序等物理属性自顶向下寻找实现，并用当前代价上界做分支定界剪枝。两者都会保留局部略贵、却能省去上层排序或重分布的候选计划[^system-r][^cascades]。
:::

### PostgreSQL 代价模型与交叉点直觉

PostgreSQL 用无量纲代价常量把页读与 CPU 累加进同一标尺[^planner][^pg-cost]：`seq_page_cost = 1.0`、`random_page_cost = 4.0`（NVMe SSD 环境常下调至 `1.1–1.5`）、`cpu_tuple_cost = 0.01`、`cpu_operator_cost = 0.0025`（单行扫描加单次条件求值合计 `0.0125`）。

算一笔简化的路径切换边界：设表有 $10{,}000$ 页、$100{,}000$ 行，查询返回比例 $s$。`Seq Scan` 花费约 $10{,}000 \times 1.0 + 100{,}000 \times 0.0125 = 11{,}250$。若堆表相对索引近乎乱序（`pg_stats.correlation ≈ 0`），且忽略 B+ 树中间层遍历与缓冲池命中，每次索引命中近似一次随机读（`4.0`），只要 $s \cdot 100{,}000 \times 4.0 > 11{,}250$——即选择率超过约 **2.8%**，`Index Scan` 就会在代价上输给 `Seq Scan`（中间区间常交由 `Bitmap Heap Scan` 按块号整合随机读）。注意真实规划器（`costsize.c`）还会用 **Mackert-Lohman** 有限 LRU 缓冲近似模型（依据 `effective_cache_size` 折算重复页命中上限）扣减重复堆页读取，而当数据近乎按索引序排布（`correlation ≈ 1.0`）时，回表代价还会向顺序读插值，即便选择率高得多仍可能偏向索引[^planner][^mackert-lohman][^statistics]。

### 直方图、MCV、独立性假设与参数嗅探

所有代价算式都依赖先猜出**基数**（cardinality，节点预计输出行数）。PostgreSQL 的 `ANALYZE` 采样为每列保存三项核心统计[^statistics][^row-estimates]：

- **高频值列表**（Most Common Values，MCV）：用 `ANALYZE` 样本估计高频值在全表中的比例，例如估计 `tenant_id=7` 占 0.01。校验统计是否过期时，可把样本比例与同一快照下该条件命中行数占总行数的真实比例对照。
- **等深直方图**（Equi-Depth Histogram，`histogram_bounds`）：剔除 MCV 后把剩余值划分成行数大体相等的区间桶，在倾斜分布密集处自动细化边界，精准估计范围查询[^statistics]。
- `n_distinct` 与包含假设：估算不同值总数 $V(R,k)$；在等值连接、近似均匀分布、较小值域包含于较大值域且暂忽略 `NULL` 等假设下，教材的简化连接基数估算为 $\hat c = \frac{n_R n_S}{\max(V(R,k), V(S,k))}$，其中 $n_R, n_S$ 分别是两个输入的行数，与前文 I/O 公式中的页数 $b_R, b_S$ 分开计量[^optimization]。

考虑开头的订单查询。令 $A$ 表示订单属于租户 7，$D$ 表示订单待支付。单列统计分别估计两者占全表的 1%。若假定谓词独立，联合选择率为两者之积。对 10 万行订单，估计行数 $\hat{c}$ 只有 10[^row-estimates]：

$$
\begin{gathered}
\widehat{P}(A \land D) = 0.01^2 = 0.0001, \\
\hat{c} = 100{,}000 \times 0.0001 = 10.
\end{gathered}
$$

实际数据中，租户 7 的 1,000 笔订单都待支付。行数低估会压低优化器对索引嵌套循环的探查次数估计，误差还可能随多表连接继续放大[^error-prop]。PostgreSQL 可用 `CREATE STATISTICS` 收集列组合的统计信息：`mcv` 记录联合高频值（12 起支持），`dependencies` 与 `ndistinct`（10 起支持）分别记录列间函数依赖与组合去重数，从而修正本例的单表估计；但需注意 PostgreSQL 18 仍不使用扩展统计直接估算跨表连接选择率[^create-statistics][^pg12-mcv]。

此外，即便统计信息完全准确，预编译参数化查询（`PREPARE`）还会遇到**参数嗅探**（parameter sniffing）导致的计划固化问题：例如 `WHERE tenant_id = $1` 面对只占 10 行的小租户适合 `Index Scan + Nested Loop`，面对占 50,000 行的大租户却适合 `Seq Scan + Hash Join`。PostgreSQL 默认 `plan_cache_mode = auto` 在前 5 次执行中结合具体参数生成**定制计划**（custom plan），第 6 次起生成不绑定参数值的**通用计划**（generic plan，按列平均选择率估算），仅当通用计划估计代价不高于前 5 次定制计划均值时才切换复用；若多租户倾斜严重导致通用计划退化，可显式切为 `force_custom_plan`[^pg-prepare]。

## 解读 EXPLAIN 与连接基数实验

诊断执行计划推荐起手式：`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`——`ANALYZE` 跑出真实行数与循环次数（修改语句须包进测试事务 `ROLLBACK`），`TIMING OFF` 关掉行级计时消除系统调用畸变[^explain-command]。从 PostgreSQL 18 起，`EXPLAIN ANALYZE` 默认自动包含 `BUFFERS` 计数，以两位小数输出 `actual rows`（如 `rows=1000.00`，避免多次循环平均后被截整失真），并在索引扫描节点新增 `Index Searches` 直接报告实际探查 B+ 树的次数[^pg18-release]。

```mermaid title="从基数估计到物理计划选择的诊断闭环" description="规划期依据单列与扩展统计估出基数与代价，执行期才得到真实行数与循环次数。定位慢计划时自底向上寻找最早偏离的节点，核查它是否翻转了上层连接选型。"
flowchart TB
  filters["查询条件与连接谓词"] --> rows["估计节点输出基数 rows"]
  stats["单列 / 扩展统计信息"] --> rows
  rows --> cost["估算访问路径与连接代价"]
  cost --> plan["选中物理计划"]
  plan --> actual["执行并记录 actual rows 与 loops"]
  actual --> compare["同一节点对照估计与实际"]
  rows -.->|规划预期对照| compare
  class stats resource
  class rows,cost,plan state
  class compare result
```

读数紧守四点[^explain]：父节点 `cost` 已包含子节点；`Nested Loop` 内侧 `actual rows` 是**单次循环均值**（总产出乘 `loops`）；有 `LIMIT` 时子节点提前停步不算估错；`BUFFERS` 中 `shared hit` 命中共享缓冲，`shared read` 仍可能来自内核页缓存，`local`/`temp` 分别计临时表与溢写临时文件[^explain-command]。遇到排序与哈希算子时，还要核对内存溢写提示：`Sort Method: quicksort  Memory: ...kB` 说明全在 `work_mem` 内完成；变为 `Sort Method: external merge  Disk: ...kB`，或 `Hash`（`Hash Join` 子节点）出现 `Batches > 1`，或 `HashAggregate` 出现 `Planned Partitions:`、`Batches > 1` 与 `Disk Usage:`，均表示算子已触发外部归并或分区溢写[^explain]。

### 实验一：PostgreSQL 18 扩展统计基数修正与连接练习

在 PostgreSQL 18 的测试会话中创建一张有 10 万行、两列高度相关的临时表。因为临时表位于当前会话私有的 `pg_temp` 模式，而 `CREATE STATISTICS` 语法没有 `TEMP` 关键字，在临时表上建扩展统计必须显式加上 `pg_temp.` 前缀，使其随会话结束一并清理[^create-statistics]。保持表数据与索引不变，只补充多列 MCV，观察基数估计如何变化：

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

PostgreSQL 18.6 实测扫描节点输出如下（建统计后的 `Filter`、`Rows Removed by Filter: 99000` 与 `Buffers: local hit=541` 与之前完全一致，以 `...` 略去）：

```text
-- 创建联合 MCV 之前：
Seq Scan on orders  (cost=0.00..2041.00 rows=10 width=4) (actual rows=1000.00 loops=1)
  Filter: ((tenant_id = 7) AND (status = 'pending'::text))
  Rows Removed by Filter: 99000
  Buffers: local hit=541

-- 创建联合 MCV 并 ANALYZE 之后：
Seq Scan on orders  (cost=0.00..2041.00 rows=1000 width=4) (actual rows=1000.00 loops=1)
  ...
```

扩展统计把估计从 `rows=10` 精准修成 `rows=1000`，而扫描动作（`local hit=541`、丢弃 99,000 行）不变——**统计修正的是优化器对数据规模的认知，并未凭空制造索引路径**。

接着在 PostgreSQL 18 测试库引入第二张表 `order_items`（10 万笔订单、每单 8 条明细共 80 万行），观察约 100 倍基数误差怎样触发 `Nested Loop` 到 `Hash Join` 的计划翻转。注意此处刻意将 `tenant_id` 按模 100 均匀散布到全部 10 万行 `orders`，并用互素步长 `7919` 打散 `order_items.order_id`（`::bigint` 避免 32 位整型乘法溢出）：若沿用单表实验里 `n <= 1000` 的集中写法，这 8,000 条匹配明细会全部紧挨着落入 `order_items` 最前几十页（`correlation = 1.0`），致使优化器即使修准 `rows=1000` 也认为顺序回表代价很低而不愿切换 `Hash Join`。打散后可在执行前查 `pg_stats` 确认 `order_items.order_id` 的 `correlation` 接近 `0`，并在 PostgreSQL 18 `EXPLAIN ANALYZE` 中直接对比 `Nested Loop` 下的 `Index Searches` 与翻转为 `Hash Join` 后的顺序扫描开销：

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
       1 + (n % 100),
       CASE WHEN n % 100 = 6 THEN 'pending' ELSE 'paid' END
FROM generate_series(1, 100000) AS s(n);

INSERT INTO order_items
SELECT 1 + (((n - 1)::bigint * 7919) % 100000)::int,
       ((n - 1) / 100000) + 1,
       'SKU-' || (n % 500)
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

### 实验二：Rust 执行模型、Grace 分区与连接代价实验

用 Python 对比 Volcano 逐行拉取与 2,048 行向量批处理时，哪怕“向量化”循环也躲不开 `PyObject*` 指针解引用与解释器字节码分发，反而掩盖了虚函数调用与连续切片局部性的本质差异。因此本实验改用零外部依赖的单文件 Rust 程序 `query_planner_lab.rs`（以 `rustc --edition 2021 -O query_planner_lab.rs -o query_planner_lab && ./query_planner_lab` 编译运行）：

- 第一部分对比实现 `RowIter` trait（`Box<dyn RowIter>` 动态分发）的 Volcano 流水线与 2,048 行连续列切片（`Batch` + `SelectionVector`）过滤聚合，核对 10 万行订单上完全一致的汇总结果以及虚函数 `next()` 调用次数与批次循环次数。
- 第二部分先运行带递归二次哈希拆分（`h_2`）与极端倾斜键回退分块 BNLJ 的 Grace Hash Join；再把 `orders`（1,000 页 / 10 万行）与 `order_items`（5,000 页 / 80 万行）的 I/O 代价与 CPU 代价拆分对比，配合 256 页 LRU 缓冲池复现 `est=10` 误选 `INLJ` 并在 1,000 笔分散订单上撞上随机读代价爆炸的过程。

```rust title="query_planner_lab.rs"
use std::cell::Cell;
use std::collections::{HashMap, VecDeque};

#[derive(Clone, Copy)]
struct Row { tenant: u32, pending: bool, amount: i64 }

trait RowIter { fn next(&mut self) -> Option<Row>; }

struct ScanIter<'a> { rows: &'a [Row], pos: usize, calls: &'a Cell<u64> }
impl RowIter for ScanIter<'_> {
    fn next(&mut self) -> Option<Row> {
        self.calls.set(self.calls.get() + 1);
        let row = self.rows.get(self.pos).copied();
        self.pos += usize::from(row.is_some());
        row
    }
}

struct FilterIter<'a> { child: Box<dyn RowIter + 'a>, calls: &'a Cell<u64> }
impl RowIter for FilterIter<'_> {
    fn next(&mut self) -> Option<Row> {
        self.calls.set(self.calls.get() + 1);
        while let Some(r) = self.child.next() {
            if r.tenant == 7 && r.pending { return Some(r); }
        }
        None
    }
}

struct Batch<'a> { t: &'a [u32], p: &'a [bool], a: &'a [i64] }
struct SelectionVector { idx: [usize; 2048], len: usize }

fn run_part1_exec_models() {
    let n = 100_000_usize;
    let rows: Vec<Row> = (1..=n).map(|i| Row {
        tenant: 1 + (i as u32 % 100), pending: i % 100 == 6, amount: 100 + (i as i64 % 50),
    }).collect();
    let tenants: Vec<u32> = rows.iter().map(|r| r.tenant).collect();
    let pendings: Vec<bool> = rows.iter().map(|r| r.pending).collect();
    let amounts: Vec<i64> = rows.iter().map(|r| r.amount).collect();

    // Volcano pull: virtual next() dispatch per tuple across operators.
    let calls = Cell::new(0_u64);
    let scan = Box::new(ScanIter { rows: &rows, pos: 0, calls: &calls });
    let mut root: Box<dyn RowIter> = Box::new(FilterIter { child: scan, calls: &calls });
    let (mut v_cnt, mut v_sum) = (0_u64, 0_i64);
    while let Some(r) = root.next() { v_cnt += 1; v_sum += r.amount; }

    // Vectorized batching: 2048-row column slices + SelectionVector filter.
    let (mut loops, mut vec_cnt, mut vec_sum) = (0_u64, 0_u64, 0_i64);
    let mut sel = SelectionVector { idx: [0; 2048], len: 0 };
    for s in (0..n).step_by(2048) {
        loops += 1;
        let e = (s + 2048).min(n);
        let b = Batch { t: &tenants[s..e], p: &pendings[s..e], a: &amounts[s..e] };
        sel.len = 0;
        for i in 0..b.t.len() {
            if b.t[i] == 7 && b.p[i] { sel.idx[sel.len] = i; sel.len += 1; }
        }
        for &i in &sel.idx[..sel.len] { vec_cnt += 1; vec_sum += b.a[i]; }
    }
    assert_eq!((v_cnt, v_sum), (vec_cnt, vec_sum));
    println!("=== Part 1: Volcano vs Vectorized (2048-row Batch + SelectionVector) ===");
    println!("Volcano:    cnt={v_cnt}, sum={v_sum}, next_calls={}", calls.get());
    println!("Vectorized: cnt={vec_cnt}, sum={vec_sum}, batch_loops={loops}");
}

fn hash_key(k: u32, seed: u32) -> usize {
    let mut x = (k ^ seed.wrapping_mul(0x9e37_79b9)).wrapping_mul(0x85eb_ca6b);
    x = (x ^ (x >> 13)).wrapping_mul(0xc2b2_ae35);
    (x ^ (x >> 16)) as usize
}

fn grace_join(b: &[u32], p: &[u32], d: u32, splits: &mut u32, sk: &mut u32) -> usize {
    const CAP: usize = 48;
    if b.len() <= CAP {
        let mut map = HashMap::new();
        for &k in b { *map.entry(k).or_insert(0_usize) += 1; }
        return p.iter().filter_map(|k| map.get(k)).sum();
    }
    if d >= 3 {
        // Skew fallback: identical keys resist re-hashing, so run chunked BNLJ.
        *sk += 1;
        return b.chunks(CAP).map(|c| {
            c.iter().map(|bk| p.iter().filter(|&pk| pk == bk).count()).sum::<usize>()
        }).sum();
    }
    if d > 0 { *splits += 1; }
    let (mut bp, mut pp) = (vec![Vec::new(); 4], vec![Vec::new(); 4]);
    for &k in b { bp[hash_key(k, d + 1) % 4].push(k); }
    for &k in p { pp[hash_key(k, d + 1) % 4].push(k); }
    (0..4).map(|i| grace_join(&bp[i], &pp[i], d + 1, splits, sk)).sum()
}

fn run_part2_grace_and_cost() {
    let build: Vec<u32> = (1..=240).chain(std::iter::repeat(999).take(90)).collect();
    let probe: Vec<u32> = (1..=240).chain([999, 999]).collect();
    let (mut splits, mut fallbacks) = (0, 0);
    let matches = grace_join(&build, &probe, 0, &mut splits, &mut fallbacks);
    assert_eq!(matches, 420);
    println!("\n=== Part 2A: Grace Hash Recursive Split & Skew Fallback ===");
    println!("matches={matches}, recursive_splits={splits}, skew_fallbacks={fallbacks}");

    let (o_p, o_r, i_p, i_r) = (1000.0_f64, 100_000.0, 5000.0, 800_000.0);
    let (seq_c, rand_c, cpu_t, cpu_op) = (1.0_f64, 4.0, 0.01, 0.0025);
    let (cpu_row, o_io, o_cpu) = (cpu_t + cpu_op, o_p * seq_c, o_r * (cpu_t + cpu_op));
    println!("\n=== Part 2B: Cost Model Flip & 256-Page LRU Reality ===");
    for (label, est) in [("Naive est=10", 10.0_f64), ("MCV est=1000", 1000.0)] {
        let (inlj_io, inlj_cpu) = (o_io + est * 9.0 * rand_c, o_cpu + est * 9.0 * cpu_row);
        let hj_io = o_io + i_p * seq_c;
        let hj_cpu = o_cpu + i_r * cpu_row + est * 9.0 * cpu_t;
        let (inlj, hj) = (inlj_io + inlj_cpu, hj_io + hj_cpu);
        let pick = if inlj < hj { "INLJ" } else { "HashJoin" };
        println!("{label:12} | INLJ={inlj:7.1} (io={inlj_io:7.1}, cpu={inlj_cpu:6.1}) \
                  | HJ={hj:7.1} (io={hj_io:6.1}, cpu={hj_cpu:7.1}) | pick={pick}");
    }
    for plan in ["INLJ", "HashJoin"] {
        let (mut q, mut hits, mut seq, mut rand) = (VecDeque::with_capacity(256), 0, 0, 0);
        let mut visit = |rel: u8, blk: usize, is_rand: bool| {
            if let Some(pos) = q.iter().position(|&x| x == (rel, blk)) {
                hits += 1; q.remove(pos);
            } else {
                if is_rand { rand += 1; } else { seq += 1; }
                if q.len() >= 256 { q.pop_front(); }
            }
            q.push_back((rel, blk));
        };
        for p in 0..o_p as usize { visit(0, p, false); }
        let cpu = if plan == "INLJ" {
            for oid in 0..1000_u32 {
                visit(1, oid as usize / 100, true);
                for k in 0..8_u32 { visit(2, hash_key(oid, k) % i_p as usize, true); }
            }
            o_cpu + 1000.0 * 9.0 * cpu_row
        } else {
            for p in 0..i_p as usize { visit(2, p, false); }
            o_cpu + i_r * cpu_row + 1000.0 * 9.0 * cpu_t
        };
        let io = seq as f64 * seq_c + rand as f64 * rand_c;
        println!("Sim {plan:8} | hits={hits:4} | phys={:4} | io={io:7.1} | cpu={cpu:7.1} | \
                  tot={:7.1}", seq + rand, io + cpu);
    }
}

fn main() { run_part1_exec_models(); run_part2_grace_and_cost(); }
```

下面是本机 `rustc 1.99.0` 编译运行的实际输出：

```text
=== Part 1: Volcano vs Vectorized (2048-row Batch + SelectionVector) ===
Volcano:    cnt=1000, sum=106000, next_calls=101002
Vectorized: cnt=1000, sum=106000, batch_loops=49

=== Part 2A: Grace Hash Recursive Split & Skew Fallback ===
matches=420, recursive_splits=5, skew_fallbacks=1

=== Part 2B: Cost Model Flip & 256-Page LRU Reality ===
Naive est=10 | INLJ= 2611.1 (io= 1360.0, cpu=1251.1) | HJ=17250.9 (io=6000.0, cpu=11250.9) | pick=INLJ
MCV est=1000 | INLJ=38362.5 (io=37000.0, cpu=1362.5) | HJ=17340.0 (io=6000.0, cpu=11340.0) | pick=HashJoin
Sim INLJ     | hits=1390 | phys=8610 | io=31440.0 | cpu= 1362.5 | tot=32802.5
Sim HashJoin | hits=   0 | phys=6000 | io= 6000.0 | cpu=11340.0 | tot=17340.0
```

从三组数字可以看出完整账目：第一部分同样算出 `1,000` 笔订单、金额 `106,000`，两层 Volcano 触发了 `101,002` 次动态分发的 `next()`，而 2,048 行向量批配合 `SelectionVector` 只循环 `49` 次；第二部分 A 验证了 240 个普通键外加 90 条重键 `999` 时，Grace Hash 先通过 5 次递归拆分收口普通分区，再对唯一死扛重哈希的倾斜桶回退分块 BNLJ 精确算出 `420` 条匹配；第二部分 B 把 I/O 与 CPU 拆开计算后，`est=10` 让 `INLJ` 看起来只需 `2,611.1`（远低于 `HashJoin` 的 `17,250.9`），而面对真实的 1,000 笔分散订单，即便 256 页 LRU 缓冲挡住了 `1,390` 次重复页读（990 次索引叶页命中与约 400 次随机堆页碰撞），`INLJ` 仍需多读 `2,610` 块物理页（`8,610` vs `6,000`），加权 I/O 代价达到 `HashJoin` 顺序扫描的 5.24 倍（`31,440.0` vs `6,000.0`），总代价接近翻倍（`32,802.5` vs `17,340.0`）。若统计已经精准而高频报表依然全表扫聚合，才应转向[物化视图与读模型](/posts/database-internals/denormalization-query-oriented-modeling/#物化视图增量维护与写热点分桶)。

:::tip[诊断慢计划的控制变量原则]
发现性能退化时先查底层是否缺少 `ANALYZE` 或联合统计，再核查参数缓存模式（`plan_cache_mode`）、谓词类型转换与代价权重参数，每次只改一个变量重跑 `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`，避免混杂变量掩盖根因[^statistics][^pg-prepare]。
:::

## 总结

- 执行模型围绕缓存局部性、控制流与流水线断点权衡：Volcano 迭代器以单行拉取换取极低内存与 `LIMIT` 早停；向量化通过批列（如 DuckDB 推式 2,048 行、ClickHouse 默认 `max_block_size = 65,409` 行）与 `SelectionVector` 摊薄分发并利于 SIMD；SQLite VDBE 用字节码解释，HyPer 融进推式寄存器循环，PostgreSQL LLVM JIT 则按节点优化表达式与拆包。
- 物理算子受制于工作内存 $B$：外部归并排序按是否流式交付上层占用 $N(2p - 1)$ 或 $2Np$ 页 I/O；`HashAggregate` 溢写复用已有哈希值的高位比特拆入 `LogicalTapeSet`；Grace 哈希连接在 $b_R \lesssim (B - 1)B / f$ 失守时需递归分区并对极端键倾斜回退 BNLJ。
- 逻辑重写以等价律把内连接选择与投影下推至扫描层，并用半连接/反半连接消除相关子查询；必须严守 `LEFT JOIN` 拒绝空值与保留侧 `ON` 的边界，以及 `NOT IN` 与等值连接中的 `NULL` 陷阱。
- PostgreSQL 标准动态规划可搜索丛生树（$O(3^n)$ 转移）并保留感兴趣序，表数达到 `geqo_threshold = 12` 时回退 GEQO；独立性假定、Mackert-Lohman 缓冲前提与参数嗅探都会直接左右最终选型。
- 阅读 PostgreSQL 18 `EXPLAIN` 须从最早基数失真的底端节点自底向上排查，结合两位小数 `actual rows * loops`、`Index Searches`、`BUFFERS` 与 `Batches` / `Disk Usage` 识别真实负载。

至此，整套单机存储与查询执行路径都在无并发干扰下跑通。下一篇[《数据库内核（六）：事务隔离、锁管理与死锁处理》](/posts/database-internals/transactions-isolation-anomalies/)引入多会话并发冲突：怎样用调度理论、锁管理器与两阶段封锁守住数据一致性。

## 延伸阅读

- [CMU 15-445: Query Execution & Query Optimization (Fall 2025 Schedule)](https://15445.courses.cs.cmu.edu/fall2025/schedule.html)——系统对照向量化执行、LLVM Codegen、Grace Hash Join 与优化器框架的课程讲义与实验安排
- [DuckDB Internals Overview](https://duckdb.org/docs/dev/internals/overview.html)——对照现代嵌入式分析引擎的推式执行流水线、向量块与优化器模块组织

[^db-architecture]: [Hellerstein, Stonebraker and Hamilton, Architecture of a Database System (FnTDB 2007)](https://dsf.berkeley.edu/papers/fntdb07-architecture.pdf)——梳理查询解析、重写、优化器与执行器的架构分工。
[^execution-models]: [CMU 15-445, Query Execution I (Fall 2025)](https://15445.courses.cs.cmu.edu/fall2025/notes/13-queryexecution1.pdf)——对比 Volcano 迭代器、物化模型、向量化批处理及流水线断点的缓存与调用差异。
[^volcano]: Goetz Graefe, [Volcano (IEEE TKDE 1994)](https://doi.org/10.1109/69.273032)——形式化定义 `Open/Next/Close` 迭代器模型。
[^executor]: [PostgreSQL 18, Executor](https://www.postgresql.org/docs/18/executor.html)——描述基于按需拉取（demand-pull）的递归计划节点取行、条件过滤与投影求值流程。
[^vectorized]: Peter Boncz et al., [MonetDB/X100 (CIDR 2005)](https://www.cidrdb.org/cidr2005/papers/P19.pdf)——阐述缓存驻留列式向量批次及紧循环利于编译器向量化与 SIMD 吞吐的机理。
[^duckdb-push]: Mark Raasveldt, [Push-Based Execution in DuckDB](https://duckdb.org/library/talks/push_based_execution.html)——说明 DuckDB 从拉取转入推式微批任务块（morsel-driven）执行模型并保持 2,048 行向量的演进原因。
[^clickhouse-block]: [ClickHouse, `max_block_size`](https://clickhouse.com/docs/en/operations/settings/settings#max_block_size)——定义 ClickHouse 按列块处理且默认每块至多 65,409 行的参数语义。
[^velox]: Pedro Pedreira et al., [Velox: Meta's Unified Execution Engine (PVLDB 2022)](https://doi.org/10.14778/3554821.3554829)——介绍 Meta 基于 C++ 的统一向量化执行引擎库。
[^datafusion]: Andrew Lamb et al., [Apache Arrow DataFusion (SIGMOD 2024)](https://doi.org/10.1145/3626246.3653368)——介绍基于 Rust 与 Apache Arrow 内存布局的可扩展向量化查询引擎。
[^vdbe]: [SQLite, The Bytecode Engine](https://sqlite.org/opcode.html)——解释 VDBE 字节码编译与 `ResultRow` 交权恢复执行的机制。
[^codegen]: Thomas Neumann, [Efficiently Compiling Efficient Query Plans (VLDB 2011)](https://www.vldb.org/pvldb/vol4/p539-neumann.pdf)——提出跨算子融进寄存器循环的数据中心推式 JIT 编译（另见 [PostgreSQL JIT](https://www.postgresql.org/docs/18/jit.html)，其仅在节点内编译表达式求值、元组拆包与函数内联）。
[^sqlite-eqp]: [SQLite, EXPLAIN QUERY PLAN](https://sqlite.org/eqp.html)——定义 `SCAN` 与 `SEARCH` 计划输出规则。
[^sqlite-order]: [SQLite, Rowid Tables](https://sqlite.org/rowidtable.html) 与 [Query Planning](https://sqlite.org/queryplanner.html)——解释 `INTEGER PRIMARY KEY` 对应 `rowid` 及二级索引尾带 `rowid` 免排序的原理。
[^pg18-release]: [PostgreSQL 18 发行说明](https://www.postgresql.org/docs/18/release-18.html)——记录 B+ 树 Skip Scan、异步 I/O（`io_method`）、`EXPLAIN ANALYZE` 默认输出 `BUFFERS`、小数行计数及 `Index Searches` 报告。
[^processing]: [《Database System Concepts》第七版，第 15 章](https://db-book.com/slides-dir/PDF-dir/ch15.pdf)——推导外部归并排序趟数、物化与流式 I/O 差异、替换选择、Grace 递归分区、键倾斜与三大连接算子的页数公式。
[^pg11-tuplesort]: [PostgreSQL 11 发行说明](https://www.postgresql.org/docs/11/release-11.html)——记录从 `tuplesort` 移除替换选择排序、全面转向块内快排初始段的变更。
[^pg13-hashagg]: [PostgreSQL 13 发行说明](https://www.postgresql.org/docs/13/release-13.html)记录 `HashAggregate` 支持磁盘溢写；具体借助已有哈希值高位掩码切分写入 `LogicalTapeSet` 的实现见 [`nodeAgg.c`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/executor/nodeAgg.c)。
[^pg-resource]: [PostgreSQL 18, Resource Consumption](https://www.postgresql.org/docs/18/runtime-config-resource.html)——定义 `work_mem`、`hash_mem_multiplier`（自 PostgreSQL 15 起默认 `2.0`）以及异步 I/O `io_method`。
[^pg-select]: [PostgreSQL 18, SELECT](https://www.postgresql.org/docs/18/sql-select.html)——定义 `GROUP BY`、`DISTINCT`、`UNION` 将 `NULL` 视为同类归组的语义，对照普通等值连接 `NULL = NULL` 为 `UNKNOWN`。
[^optimization]: [《Database System Concepts》第七版，第 16 章](https://db-book.com/slides-dir/PDF-dir/ch16.pdf)——给出逻辑代数等价变换、外连接下推限制、子查询去相关与 System R 动态规划。
[^pg-query]: [PostgreSQL 18, The Path of a Query](https://www.postgresql.org/docs/18/query-path.html)——说明解析、重写、规划与执行的职责边界。
[^pg-subquery]: [PostgreSQL 18, Subquery Expressions](https://www.postgresql.org/docs/18/functions-subquery.html)——界定 `EXISTS` / `NOT EXISTS` 与 `IN` / `NOT IN` 在右端含 `NULL` 时的三值求值行为。
[^system-r]: Patricia G. Selinger et al., [Access Path Selection (SIGMOD 1979)](https://doi.org/10.1145/582095.582099)——奠定左深树动态规划与保留感兴趣序的优化器框架。
[^cascades]: Goetz Graefe, [The Cascades Framework for Query Optimization (IEEE Data Eng. Bull. 1995)](https://15721.courses.cs.cmu.edu/spring2020/papers/20-optimizer1/graefe-ieee1995.pdf)——提出基于 Memo 等价类与分支定界剪枝的自顶向下可扩展优化器框架。
[^planner]: [PostgreSQL 18, Planner/Optimizer](https://www.postgresql.org/docs/18/planner-optimizer.html) 与 [GEQO](https://www.postgresql.org/docs/18/geqo.html)——说明搜索丛生连接树、`geqo_threshold = 12` 遗传回退与 `correlation` 权重效应。
[^pg-cost]: [PostgreSQL 18, Planner Cost Constants](https://www.postgresql.org/docs/18/runtime-config-query.html#RUNTIME-CONFIG-QUERY-CONSTANTS)——列出 `seq_page_cost`、`random_page_cost` 与 CPU 权重默认值。
[^mackert-lohman]: Lothar F. Mackert and Guy M. Lohman, [Index Scans Using a Finite LRU Buffer (ACM TODS 1989)](https://doi.org/10.1145/68012.68016)——推导有限 LRU 缓冲下的索引扫描堆页读取近似模型，PostgreSQL `index_pages_fetched` 据此结合 `effective_cache_size` 折算命中率。
[^statistics]: [PostgreSQL 18, Statistics Used by the Planner](https://www.postgresql.org/docs/18/planner-stats.html)——解释 MCV、等深直方图、`n_distinct` 与多列扩展统计。
[^row-estimates]: [PostgreSQL 18, Row Estimation Examples](https://www.postgresql.org/docs/18/row-estimation-examples.html)——以示例展示独立性假设对复合谓词选择率的乘积扭曲。
[^error-prop]: Yannis E. Ioannidis, Stavros Christodoulakis, [Error Propagation in Join Results (SIGMOD 1991)](https://doi.org/10.1145/115790.115835)——分析基数误差在多表连接链上的指数级放大效应。
[^create-statistics]: [PostgreSQL 18, CREATE STATISTICS](https://www.postgresql.org/docs/18/sql-createstatistics.html)——定义联合 MCV/依赖/去重统计的创建方式、临时表 `pg_temp.` 模式要求及不跨表作用域限制。
[^pg-prepare]: [PostgreSQL 18, PREPARE](https://www.postgresql.org/docs/18/sql-prepare.html)——定义预处理语句前 5 次定制计划与第 6 次起比较通用计划的缓存启发式，以及 `plan_cache_mode` 覆写开关。
[^explain]: [PostgreSQL 18, Using EXPLAIN](https://www.postgresql.org/docs/18/using-explain.html)——说明父节点累计代价、`actual rows * loops` 读法、`LIMIT` 早停与排序/哈希溢写指标。
[^explain-command]: [PostgreSQL 18, EXPLAIN](https://www.postgresql.org/docs/18/sql-explain.html)——定义 `ANALYZE`、`BUFFERS`、`TIMING OFF` 与各层缓冲区计数口径。
[^pg12-mcv]: [PostgreSQL 10 发行说明](https://www.postgresql.org/docs/10/release-10.html)记录多列统计的引入；[PostgreSQL 12 发行说明](https://www.postgresql.org/docs/12/release-12.html)的 Optimizer 小节记录多列 MCV。
