---
title: "数据库内核（五）：查询处理、物理算子与优化器"
description: "沿一条订单查询解释执行算子、外部排序、连接与代价优化，再用实验观察行数误估怎样改变计划。"
publishDate: "2027-01-10T12:00:00+08:00"
tags: ["database", "rust"]
---

一张表有 10 万笔订单，其中租户 7 有 1,000 笔，恰好是全表仅有的待支付订单。查询这些订单及其明细时，PostgreSQL 估计订单扫描节点只会返回 10 行。这 100 倍的误差，会怎样改变它对明细表的访问方式？

[堆页与缓冲池](/posts/database-internals/storage-pages-tuples-heap-files/)决定扫描的页在哪里，[索引结构](/posts/database-internals/indexes-btree-lsm-concurrency/)决定能否直接找到匹配行。接下来沿这条查询看算子如何交付数据、什么时候需要把中间结果写入临时文件，以及统计偏差怎样改变连接计划。

## 查询执行模型：从 Volcano 到向量化

同样是取排序后的前三行，沿有序索引读到第三条匹配记录就能停；若输入无序，即使只维护前三名，也得看完所有候选记录。一次交付一行还是一批、由谁驱动下一步、是否需要等齐输入，是三个独立的问题[^db-architecture][^execution-models]。

### Volcano 迭代器模型与物化模型

在**迭代器模型**（iterator model）中，父节点向子节点请求下一行。以 PostgreSQL 为例，扫描节点找到下一条匹配记录就能向上交付；若上层的 `LIMIT` 已满足，可以停止拉取。如果两者之间有一个需要全量输入的排序节点，即使只取第一名，也得先看完所有候选行[^volcano][^executor]。

**物化**（materialization）把中间结果保存下来，供后续节点读取或重复扫描。它可以省掉昂贵的重算，但要付出存储和再读的成本。需要缓存多少行、多久能交出第一行，要看算子和上游需求[^execution-models]。

### 向量化批处理、字节码 VM 与即时编译

**向量化执行**（vectorized execution）一次交付一批列值。过滤器可以只写出命中位置，聚合器再按这些位置取金额。这样能摊薄算子调用的开销；数据布局、批大小和谓词决定了缓存局部性与 SIMD 的实际收益。批次既可以由上层拉取，也可以由下层推送[^vectorized][^duckdb-push]。

下面用 Rust 切片表示一批订单中的两列。选择向量由过滤阶段生成，求和阶段只访问其中列出的位置。保存为 `batch.rs`，用 `rustc --edition 2021 batch.rs` 编译后运行。

```rust title="batch.rs"
fn main() {
    let pending = [true, false, true, true, false];
    let amounts = [10, 20, 30, 40, 50];
    let mut selected = Vec::new();
    let mut total = 0;

    for (flags, values) in pending.chunks(3).zip(amounts.chunks(3)) {
        selected.clear();
        for (index, &keep) in flags.iter().enumerate() {
            if keep {
                selected.push(index);
            }
        }
        total += selected.iter().map(|&index| values[index]).sum::<i32>();
    }
    assert_eq!(total, 80);
    println!("{total}");
}
```

第一批命中位置 0、2，第二批只有两行，命中位置重新从 0 算起。批宽从 3 改为 1 后，总额仍是 80。这个实验检验跨批求和和尾批处理。

执行粒度与代码生成也可以分开选择。SQLite 把 SQL 编译为字节码，遇到 `ResultRow` 向调用者交付一行。HyPer 的做法是把流水线中的多个算子编译成机器码；PostgreSQL 的可选 JIT 则可以加速既有执行树中的表达式计算和元组拆包[^vdbe][^codegen]。

### 单表访问路径对照：从 SQLite 到 PostgreSQL

不论上层采用哪种执行模型，底端扫描必须先决定如何从表和索引取回候选行[^sqlite-eqp][^sqlite-order][^explain]：

- SQLite `SCAN` vs `SEARCH`：在带 `id INTEGER PRIMARY KEY`（`rowid` 别名）的 `orders` 表上查询 `WHERE customer_id = 7 AND status = 'pending' ORDER BY id DESC LIMIT 3`：建索引前的 `SCAN orders` 直接从最大 `rowid` 倒序扫表，凑够 3 行即停，免去排序；建二级索引后转为 `SEARCH orders USING INDEX orders_customer (customer_id=?)`——同一 `customer_id` 的索引项天然按 `rowid` 排列，反向扫描依然免 `SORT`，只按 `rowid` 回表验证 `status` 即可[^sqlite-order]。
- PostgreSQL 三种读法：`Seq Scan` 顺序扫堆块，大表扫描可按[环形策略](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)保护热池；`Index Scan` / `Index Only Scan` 沿 B+ 树按序定位（其中 `Index Only Scan` 仍须借助[第四篇关于可见性映射与覆盖索引的说明](/posts/database-internals/indexes-btree-lsm-concurrency/#物理布局优化后缀截断去重与复合索引)才能在 `all-visible` 页跳过回表，PostgreSQL 18 起还支持省略低基数前导列的 B+ 树**跳跃扫描** Skip Scan）；`Bitmap Index Scan` + `Bitmap Heap Scan` 先用索引把大量散落 `ctid` 汇总成堆页位图，再按堆块号顺序一次扫表（合并重复页读，但丢失了索引顺序，需要排序时上层须再接 `Sort`）[^planner][^explain]。PostgreSQL 18 还引入了**异步 I/O**（AIO，通过 `io_method` 选择 `worker` 或 `io_uring`），允许 `Seq Scan` 与 `Bitmap Heap Scan` 并发预取多个堆页[^pg18-release]。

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

**哈希聚合**（HashAggregate）为每个分组维护一个状态，无需先排序。PostgreSQL 18 的哈希操作以 `work_mem * hash_mem_multiplier` 作为内存预算。当新组无法继续入表时，执行器把相应输入分区写入临时文件，稍后逐区读回聚合，必要时再次分区。已有组仍可更新，所以少数持续增长的大状态也值得单独检查[^pg13-hashagg][^pg-resource]。可在 `EXPLAIN ANALYZE` 中核对实际批数与临时磁盘用量[^explain]。

### 三大连接算子与代价对比

设外侧输入 $R$ 占 $b_R$ 页、含 $n_R$ 行，内侧 $S$ 占 $b_S$ 页、含 $n_S$ 行，内存预算为 $B$ 页。以下用页数估算 I/O，并假设连接输出直接流式交给上层算子，不另计写出结果的成本[^processing][^planner]：

**嵌套循环连接**（nested loop join）逐行探查内侧。每读一行外侧就扫一遍内侧时，代价为 $b_R + n_R b_S$。**分块嵌套循环连接**（Block Nested Loop Join, BNLJ）每次把 $B - 2$ 页外侧装进内存，再扫一遍内侧。若连接条件能够转换为内侧索引支持的查找条件，**索引嵌套循环连接**（Index Nested Loop Join, INLJ）可以逐行做索引探查；用 $c_{\text{probe}}$ 表示单次探查的平均页数，包含索引遍历与可能的回表访问。

**哈希连接**（hash join）按等值连接键在一侧建表，用另一侧探查。构建侧装入内存时，两边各扫一遍。**Grace 哈希连接**先将两侧按同一哈希规则写入对应分区，再逐对读回。若最大构建分区连同哈希表开销能放进可用内存，一轮分区的 I/O 为 $3(b_R+b_S)$，分别来自读输入、写分区、再读分区。平均分区大小只能帮助选择分区数。超大分区可以继续细分；混合哈希连接则让部分分区驻留内存，省掉这些分区的临时读写[^processing]。

**排序归并连接**（sort-merge join）对按同一键序排列的两侧输入同步推进游标。遇到重复键，要为两组中的每一对匹配行产生结果，可能需要缓冲或回读一组。已有索引序可省掉排序；外部排序若在末趟直接向连接交付数据，也应避免把同一批页读计算两次[^processing]。

在普通等值连接中，`NULL = NULL` 得到 `UNKNOWN`。内连接可以跳过空键；外连接若须输出这一侧的未匹配行，仍要保留它们。分组和去重则把对应键位上的空值归为同类[^pg-select]。

| 连接算子 | 适用条件 | 典型 I/O 代价（页数） | 适用与失效边界 |
| --- | --- | --- | --- |
| 分块嵌套循环（BNLJ） | 一般连接条件 | $b_R + \lceil b_R / (B - 2) \rceil b_S$ | 外侧多装入内存页即可成倍减少内侧扫描 |
| 索引嵌套循环（INLJ） | 内侧有可用索引 | $b_R + n_R c_{\text{probe}}$ | 外侧行数低估时，易触发大量随机回表读 |
| 哈希连接（Hash / Grace） | 可哈希的等值条件 | 内存足够 $b_R+b_S$；单轮 Grace 为 $3(b_R+b_S)$ | 须防递归分区溢出，同键热点需单独处理，例如分块连接 |
| 排序归并连接 | 可归并的等值条件 | 已有序且无需回读时为 $b_R+b_S$；额外排序与重复组回读另计 | 输入已有序时可跳过排序；大量重键需回访 |

用一个反例检查 Grace 连接的分区假设。构建侧有 240 个互不相同的普通键，另有 90 行的键都是 999；探查侧各有一行普通键和两行 999。若一个构建分区最多容纳 48 行，换用另一哈希函数后，90 行相同的键仍会进同一个桶。对这个桶改用分块扫描可以结束计算。输出应有 $240 + 90 \times 2 = 420$ 行，两侧重复键的配对都要保留[^processing]。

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
上面选择下推要求内连接上的谓词可安全移动，例如只引用单侧列的确定性比较。面对 `customers LEFT JOIN orders ON orders.customer_id = customers.id`：只有当 `WHERE` 中针对右表的条件是**拒绝空值的**（null-rejecting，即右列全为 `NULL` 时必不求值为 `TRUE`，如 `WHERE orders.status = 'pending'`），补空行才会被滤掉，外连接得以退化为内连接并下推；若 `WHERE` 写的是 `orders.id IS NULL`（反连接查无订单客户），补空行反而求值为 `TRUE` 被保留，绝不能退化。另一方面，写在 `ON` 中的右表条件（`ON ... AND orders.status = 'pending'`，参见[第一篇三值逻辑与 NULL 陷阱](/posts/database-internals/relational-architecture-query-lifecycle/#三值逻辑与-null-陷阱)）只允许在连接前压向右表过滤，绝不可挪到左连接之后；而写在 `ON` 中的左表保留侧条件（如 `ON ... AND customers.region = 'apac'`）也不能在连接前预过滤 `customers`，因为不满足该条件的左行在 `LEFT JOIN` 下仍要补空输出，同时外连接也不可随意跨表套用结合律重排顺序[^optimization][^pg-query]。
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

PostgreSQL 用无量纲代价常量把页读与 CPU 累加进同一标尺[^planner][^pg-cost]：`seq_page_cost = 1.0`、`random_page_cost = 4.0`、`cpu_tuple_cost = 0.01`、`cpu_operator_cost = 0.0025`（单行扫描加单次条件求值合计 `0.0125`）。

算一笔简化的路径切换边界：设表有 $10{,}000$ 页、$100{,}000$ 行，查询返回比例 $s$。`Seq Scan` 花费约 $10{,}000 \times 1.0 + 100{,}000 \times 0.0125 = 11{,}250$。若堆表相对索引近乎乱序（`pg_stats.correlation ≈ 0`），且忽略 B+ 树中间层遍历与缓冲池命中，每次索引命中近似一次随机读（`4.0`），只要 $s \cdot 100{,}000 \times 4.0 > 11{,}250$——即选择率超过约 **2.8%**，`Index Scan` 就会在代价上输给 `Seq Scan`（中间区间常交由 `Bitmap Heap Scan` 按块号整合随机读）。注意真实规划器（`costsize.c`）还会用 **Mackert-Lohman** 有限 LRU 缓冲近似模型（依据 `effective_cache_size` 折算重复页命中上限）扣减重复堆页读取，而当数据近乎按索引序排布（`correlation ≈ 1.0`）时，回表代价还会向顺序读插值，即便选择率高得多仍可能偏向索引[^planner][^mackert-lohman][^statistics]。

### 直方图、MCV、独立性假设与参数化计划

所有代价算式都依赖先猜出**基数**（cardinality，节点预计输出行数）。PostgreSQL 的 `ANALYZE` 采样为每列保存三项核心统计[^statistics][^row-estimates]：

- **高频值列表**（Most Common Values，MCV）：用 `ANALYZE` 样本估计高频值在全表中的比例，例如估计 `tenant_id=7` 占 0.01。校验统计是否过期时，可把样本比例与同一快照下该条件命中行数占总行数的真实比例对照。
- **等深直方图**（Equi-Depth Histogram，`histogram_bounds`）：剔除 MCV 后把剩余值划分成行数大体相等的区间桶，在倾斜分布密集处自动细化边界，用于估计范围谓词的选择率[^statistics]。
- `n_distinct` 与包含假设：估算不同值总数 $V(R,k)$；在等值连接、近似均匀分布、较小值域包含于较大值域且暂忽略 `NULL` 等假设下，教材的简化连接基数估算为 $\hat c = \frac{n_R n_S}{\max(V(R,k), V(S,k))}$，其中 $n_R, n_S$ 分别是两个输入的行数，与前文 I/O 公式中的页数 $b_R, b_S$ 分开计量[^optimization]。

考虑开头的订单查询。令 $A$ 表示订单属于租户 7，$D$ 表示订单待支付。单列统计分别估计两者占全表的 1%。若假定谓词独立，联合选择率为两者之积。对 10 万行订单，估计行数 $\hat{c}$ 只有 10[^row-estimates]：

$$
\begin{gathered}
\widehat{P}(A \land D) = 0.01^2 = 0.0001, \\
\hat{c} = 100{,}000 \times 0.0001 = 10.
\end{gathered}
$$

实际数据中，租户 7 的 1,000 笔订单都待支付。行数低估会压低优化器对索引嵌套循环的探查次数估计，误差还可能随多表连接继续放大[^error-prop]。PostgreSQL 可用 `CREATE STATISTICS` 收集列组合的统计信息：`mcv` 记录联合高频值（12 起支持），`dependencies` 与 `ndistinct`（10 起支持）分别记录列间函数依赖与组合去重数。本例用联合 MCV 估计两个等值条件同时命中的行数，`ndistinct` 主要帮助估计组合分组数；但需注意 PostgreSQL 18 仍不使用扩展统计直接估算跨表连接选择率[^create-statistics][^pg12-mcv]。

同一份 SQL 绑定不同租户时，最合算的路径可能不同。PostgreSQL 18 在 `plan_cache_mode = auto` 下通常先为带参数的查询生成五次专用计划，再把通用计划的估计代价与专用计划的平均估计代价比较。若采用通用计划，之后的执行可节省规划开销，但无法按某个租户的实际参数单独选路。可用 `EXPLAIN EXECUTE` 对照大小租户的计划[^pg-prepare]。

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

先比较同一节点的估计与实际行数。父节点的 `cost` 包含子节点；内侧反复执行时，`actual rows` 是每轮平均值，乘 `loops` 才是总产出。有 `LIMIT` 时子节点可能提前停步。`BUFFERS` 里的 `shared read` 表示从共享缓冲区外读入，数据仍可能来自文件缓存。`local` 计临时表缓冲区，`temp` 计排序或哈希等操作的临时文件[^explain][^explain-command]。

再检查是否真的溢写。排序节点报告 `external merge` 和磁盘用量，哈希节点报告实际的 `Batches`。哈希聚合的 `Planned Partitions` 是规划值，判断本次执行要看实际批数和 `Disk Usage`[^explain]。

### PostgreSQL 18 扩展统计基数修正与连接练习

在 PostgreSQL 18 的测试会话中建一张临时表，装入 10 万笔订单，再收集联合高频值（MCV）。显式把统计对象放进 `pg_temp`，可使实验对象与临时表处于同一模式。保持数据与索引不变，对比两次扫描的行数估计[^create-statistics]。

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

在第二个实验中，每笔订单有八条明细，租户 7 的订单分散在整张表。步长 7,919 与 100,000 互素，所以每轮插入都遍历全部订单号，却打乱了明细与订单的物理对应顺序。检查两个计划中订单节点的 `rows`、明细索引的 `Index Searches` 及根节点实际输出。正确结果都是 8,000 行；估计更接近实值可能改变连接算法，是否切换还取决于页代价、缓存假设与其他候选计划。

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

在 PostgreSQL 18.6 上，第一次计划是 `Nested Loop`，明细索引实际探查 1,000 次；加入联合统计后改成 `Hash Join`，扫描明细表并探查由 1,000 笔订单建成的哈希表。两次都返回 8,000 行。计划切换和估计改善均可直接观察；比较耗时还要控制缓存状态、重复运行并报告波动。若重复聚合本身才是主要成本，可继续读[物化视图与读模型](/posts/database-internals/denormalization-query-oriented-modeling/#物化视图增量维护与写热点分桶)。

:::tip[诊断慢计划的控制变量原则]
发现性能退化时先查底层是否缺少 `ANALYZE` 或联合统计，再核查参数缓存模式（`plan_cache_mode`）、谓词类型转换与代价权重参数，每次只改一个变量重跑 `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`，避免混杂变量掩盖根因[^statistics][^pg-prepare]。
:::

## 总结

读开头那条订单查询的计划时，沿着订单扫描、连接、根节点分别记录估计和实际输出。若订单扫描已经把 1,000 行估成 10 行，先检查同表两列的相关性。若估计正确而连接依旧昂贵，转看内侧探查次数、重复键和临时读写。若上层只取三行，还要确认下层能否提前交付。

下一篇[《数据库内核（六）：事务隔离、锁管理与死锁处理》](/posts/database-internals/transactions-isolation-anomalies/)把第二个会话引入这条查询，讨论它允许看到哪些已提交的结果。

## 延伸阅读

- [CMU 15-445: Query Execution & Query Optimization (Fall 2025 Schedule)](https://15445.courses.cs.cmu.edu/fall2025/schedule.html)——系统对照向量化执行、LLVM Codegen、Grace Hash Join 与优化器框架的课程讲义与实验安排
- [DuckDB Internals Overview](https://duckdb.org/docs/internals/overview)——对照现代嵌入式分析引擎的推式执行流水线、向量块与优化器模块组织

[^db-architecture]: [Hellerstein, Stonebraker and Hamilton, Architecture of a Database System (FnTDB 2007)](https://web.stanford.edu/class/cs345d-01/rl/db-arch.pdf)——梳理查询解析、重写、优化器与执行器的架构分工。
[^execution-models]: [CMU 15-445, Query Execution I (Fall 2025)](https://15445.courses.cs.cmu.edu/fall2025/notes/13-queryexecution1.pdf)——对比 Volcano 迭代器、物化模型、向量化批处理及流水线断点的缓存与调用差异。
[^volcano]: Goetz Graefe, [Volcano (IEEE TKDE 1994)](https://doi.org/10.1109/69.273032)——形式化定义 `Open/Next/Close` 迭代器模型。
[^executor]: [PostgreSQL 18, Executor](https://www.postgresql.org/docs/18/executor.html)——描述基于按需拉取（demand-pull）的递归计划节点取行、条件过滤与投影求值流程。
[^vectorized]: Peter Boncz et al., [MonetDB/X100 (CIDR 2005)](https://www.cidrdb.org/cidr2005/papers/P19.pdf)——阐述缓存驻留列式向量批次及紧循环利于编译器向量化与 SIMD 吞吐的机理。
[^duckdb-push]: Mark Raasveldt, [Push-Based Execution in DuckDB](https://duckdb.org/library/push-based-execution-in-duckdb/) 解释 DuckDB 向量化执行从拉取转为推送的原因与取舍。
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
[^cascades]: Goetz Graefe, [The Cascades Framework for Query Optimization (IEEE Data Eng. Bull. 1995)](https://15721.courses.cs.cmu.edu/spring2020/papers/19-optimizer1/graefe-ieee1995.pdf)——提出基于 Memo 等价类与分支定界剪枝的自顶向下可扩展优化器框架。
[^planner]: [PostgreSQL 18, Planner/Optimizer](https://www.postgresql.org/docs/18/planner-optimizer.html) 与 [GEQO](https://www.postgresql.org/docs/18/geqo.html)——说明搜索丛生连接树、`geqo_threshold = 12` 遗传回退与 `correlation` 权重效应。
[^pg-cost]: [PostgreSQL 18, Planner Cost Constants](https://www.postgresql.org/docs/18/runtime-config-query.html#RUNTIME-CONFIG-QUERY-CONSTANTS)——列出 `seq_page_cost`、`random_page_cost` 与 CPU 权重默认值。
[^mackert-lohman]: Lothar F. Mackert and Guy M. Lohman, [Index Scans Using a Finite LRU Buffer (ACM TODS 1989)](https://doi.org/10.1145/68012.68016)——推导有限 LRU 缓冲下的索引扫描堆页读取近似模型，PostgreSQL `index_pages_fetched` 据此结合 `effective_cache_size` 折算命中率。
[^statistics]: [PostgreSQL 18, Statistics Used by the Planner](https://www.postgresql.org/docs/18/planner-stats.html)——解释 MCV、等深直方图、`n_distinct` 与多列扩展统计。
[^row-estimates]: [PostgreSQL 18, Row Estimation Examples](https://www.postgresql.org/docs/18/row-estimation-examples.html)——以示例展示独立性假设对复合谓词选择率的乘积扭曲。
[^error-prop]: Yannis E. Ioannidis, Stavros Christodoulakis, [Error Propagation in Join Results (SIGMOD 1991)](https://doi.org/10.1145/115790.115835)——分析基数误差在多表连接链上的指数级放大效应。
[^create-statistics]: [PostgreSQL 18, CREATE STATISTICS](https://www.postgresql.org/docs/18/sql-createstatistics.html) 说明统计对象的命名和模式、支持的统计类型，以及对连接选择率估计的限制。
[^pg-prepare]: [PostgreSQL 18, PREPARE](https://www.postgresql.org/docs/18/sql-prepare.html)——定义预处理语句前 5 次定制计划与第 6 次起比较通用计划的缓存启发式，以及 `plan_cache_mode` 覆写开关。
[^explain]: [PostgreSQL 18, Using EXPLAIN](https://www.postgresql.org/docs/18/using-explain.html)——说明父节点累计代价、`actual rows * loops` 读法、`LIMIT` 早停与排序/哈希溢写指标。
[^explain-command]: [PostgreSQL 18, EXPLAIN](https://www.postgresql.org/docs/18/sql-explain.html)——定义 `ANALYZE`、`BUFFERS`、`TIMING OFF` 与各层缓冲区计数口径。
[^pg12-mcv]: [PostgreSQL 10 发行说明](https://www.postgresql.org/docs/10/release-10.html)记录多列统计的引入；[PostgreSQL 12 发行说明](https://www.postgresql.org/docs/12/release-12.html)的 Optimizer 小节记录多列 MCV。
