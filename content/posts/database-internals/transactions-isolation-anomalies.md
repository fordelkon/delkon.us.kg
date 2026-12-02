---
title: "数据库内核（六）：事务隔离、锁管理与死锁处理"
description: "从两笔订单交错扣库存出发，用冲突图、锁和实验解释事务隔离、并发异常与死锁处理。"
publishDate: "2027-01-11T12:00:00+08:00"
tags: ["database", "concurrency", "python"]
---

库存原本有 10 件。订单 `907` 和 `908` 各买一件。两笔事务都提交成功，最终库存却停在 9。表上的 `CHECK (qty >= 0)` 依然通过，因为它只检查库存有无跌破零。要找出丢失的那次扣减，得追问第二笔事务是用哪一次读取算出 9 的。

前文分别追踪了[页面写回](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)和[单条查询的执行](/posts/database-internals/query-processing-execution/#查询执行模型从-volcano-到向量化)。现在把两条连接放到一起看：并发事务最后留下的结果能否用某个串行顺序解释？如果两个事务都在等对方释放资源，怎样让它们继续？这两个问题对应[并发程序的结果正确性与任务推进](/posts/concurrency/deadlock-livelock-correctness/#结果正确与任务推进)。

## 事务边界、并发历史与调度理论

### ACID 边界与应用的职责划分

把「写订单」与「扣库存」放进同一个事务，提交时两项改动一并生效，回滚时订单也不单独留下，这是**原子性**（atomicity）的边界[^1]。但原子性不替业务裁决对错：库存不足使 `UPDATE ... WHERE qty >= 1` 影响零行只是合法的零行更新，SQL 不会自动报错回滚，应用必须检查受影响行数并决定是否 `ROLLBACK`[^2]；外部支付或消息推送也无法随数据库一起回滚。

**一致性**（consistency）检验状态是否满足约束。单行 `qty >= 0` 可用 `CHECK`，订单号防重可用 `UNIQUE` 或主键[^3]；但“接收两笔订单就扣两件库存”属于跨操作逻辑。**隔离性**（isolation）约束并发事务可见什么以及哪些交错允许提交；哪怕完全串行，漏写扣减逻辑照样会破坏账实相符[^4]。**持久性**（durability）在 PostgreSQL 18 默认配置下依靠提交前将 WAL 刷盘兑现，而[不必等待缓冲池脏页立刻写回磁盘](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)[^5]；异步提交或介质损毁边界则在[《数据库内核（八）：WAL、ARIES 与时间点恢复》](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)展开。

### 调度、冲突图与可恢复层级

在保留各事务内部操作先后顺序的前提下，把多个并发事务的读写、提交 `c` 与中止 `a` 合并排成全序，得到一个**调度**（schedule）[^6]。$n$ 个事务有 $n!$ 种完全不交错的串行调度。在读写模型中，来自不同事务的两个操作若访问同一对象，且至少一个是写，就构成冲突。读写、写读和写写均会冲突，两个读操作可以交换[^6]。

对单版本读写历史，交换相邻且不冲突的操作会保留冲突操作的先后顺序。若一系列这样的交换能把调度变成串行调度，就称它**冲突可串行化**（conflict serializable）。以下两个例子只含最终提交的事务。以事务为顶点，若 $T_i$ 在数据项 $X$ 上的操作早于 $T_j$ 的冲突操作，就画边 $T_i \to T_j$，得到**优先图**（precedence graph）。每条边都是串行顺序必须满足的约束。图无环时，任一拓扑序都满足全部约束；有环时，每个可能顺序都至少违反一条边[^6]。

以 `orders:907`（$X$）与 `orders:908`（$Y$）上的两段历史为例：

在历史 $H_1$ 中，$X$ 上先执行 $T_1$，$Y$ 上先执行 $T_2$：

$$
\begin{gathered}
r_1(X), w_1(X), r_2(X), w_2(X), \\
r_2(Y), w_2(Y), r_1(Y), w_1(Y), \\
c_2, c_1
\end{gathered}
$$

因此有两条方向相反的边，$T_1 \to T_2$ 与 $T_2 \to T_1$。没有串行顺序能同时满足这两个约束。
在历史 $H_2$ 中，两处的冲突都要求 $T_1$ 在前：

$$
\begin{gathered}
r_1(X), w_1(X), r_2(X), w_2(X), \\
r_1(Y), w_1(Y), r_2(Y), w_2(Y), \\
c_1, c_2
\end{gathered}
$$

此时图上只有 $T_1 \to T_2$。对应的串行顺序是 $T_1$ 先、$T_2$ 后。

```mermaid mobile-direction="TB" title="优先图判定冲突可串行化：无环历史 H2 与成环历史 H1" description="历史 H2 中，在 orders:907 与 orders:908 上冲突边均指向 T1→T2，图无环且拓扑序等价于 T1→T2。历史 H1 中，orders:907 产生 T1→T2 而 orders:908 产生 T2→T1，形成环路，不存在任何等价串行调度。"
flowchart LR
  subgraph H2["H2：冲突可串行化（无环）"]
    t1a["T1"] -->|"orders:907 与 orders:908"| t2a["T2"]
    t2a -.-> ok["等价串行序：T1 → T2"]
  end
  subgraph H1["H1：不可串行化（有环）"]
    t1b["T1"] -->|"orders:907"| t2b["T2"]
    t2b -->|"orders:908"| t1b
  end
  class t1a,t2a actor
  class ok result
  class t1b,t2b risk
```

若放宽为只要求各事务的初始读、从谁读（reads-from）与各对象最终写者相同，就得到**视图可串行化**（view serializability）[^6]。含盲写（blind write，不读直接覆盖写）的成环调度仍可能满足视图等价；但判定视图可串行化是 NP-complete 问题，而优先图判环只需 $O(\lvert V \rvert + \lvert E \rvert)$。需注意，上述优先图只针对单版本读写历史；分析多版本快照还要区分每次读取选中的具体版本[^6]。

可串行化约束的是结果等价顺序，调度还必须保证事务失败后可以恢复，两个维度彼此正交（一个历史可以冲突可串行化却不可恢复，反之亦然）[^6]：

- **可恢复调度**（recoverable schedule）允许 $T_2$ 读到 $T_1$ 未提交的写入，但要等 $T_1$ 提交后，$T_2$ 才能提交。
- **无级联调度**（cascadeless schedule，也称 ACA）只读已提交数据，以免上游回滚迫使读过其未提交写入的事务接连中止。
- **严格调度**（strict schedule）还禁止覆盖未提交的写入。否则 $T_2$ 可能先覆盖库存并提交，随后 $T_1$ 回滚时按前像恢复库存，把 $T_2$ 已提交的值抹掉。

严格调度都无级联，无级联调度都可恢复[^6]。后文的严格两阶段封锁（Strict 2PL）是实现严格调度的一种经典协议[^7]。

## 并发异常谱系与隔离级别对照

### 七类并发异常与读取/写入轨迹

设 `A`、`B` 为两个并发会话，未注明提交前的修改均尚未提交[^4][^8]：

| 异常类型 | 最小交错历史 | 破坏了什么不变量 |
| --- | --- | --- |
| **脏写**（Dirty Write / P0） | $w_A(x=9) \to w_B(x=8) \to c_B \to a_A$ | `A` 回滚按前像把 `x` 复原为 10，抹除已提交的 `B`。 |
| **脏读**（Dirty Read / P1、A1） | $w_A(x=9) \to r_B(x=9) \to c_B \to a_A$ | `B` 读到了从未提交生效的中间值（广义 P1 不要求 `A` 必中止）。 |
| **不可重复读**（Fuzzy Read / P2、A2） | $r_A(x=10) \to w_B(x=9), c_B \to r_A(x=9), c_A$ | 同事务内两次读同一数据项 `x`，结果发生改变。 |
| **读偏差**（Read Skew / A5A） | $r_A(x=10) \to w_B(x=5, y=15), c_B \to r_A(y=15), c_A$ | 总额恒为 20，`A` 跨时间点拼出 25 的虚构快照。 |
| **幻读**（Phantom / P3、A3） | $r_A(P) \to \text{ins}_B(y \in P), c_B \to r_A(P), c_A$ | 同一谓词 `P` 匹配的行集变化（广义 P3 涵盖影响谓词匹配结果的并发插入、更新或删除）。 |
| **丢失更新**（Lost Update / P4） | $r_A(x=10) \to r_B(x=10) \to w_A(x=9), c_A \to w_B(x=9), c_B$ | 检查后写入的[原子性违规](/posts/concurrency/deadlock-livelock-correctness/#原子性违规与顺序违规)，前一次扣减被覆盖。 |
| **写偏差**（Write Skew / A5B） | $r_A(x,y) \to r_B(x,y) \to w_A(x=0) \to w_B(y=0), c_A, c_B$ | 两仓原各有 1 件，`A`、`B` 改写互不相交的行，总和却归零。 |

写偏差的关键在于每个事务都遵守「看到总数大于 1 才清空本仓」的业务规则：若 `A`、`B` 串行执行，后手必见总数 1 而停手；并发下两者各自改写不同主键行，行写锁根本碰不到一起。写偏差在**快照隔离**（Snapshot Isolation，SI）下尤为典型，其版本链、PostgreSQL 可串行化快照隔离（SSI）的 `rw`-反依赖追踪与写偏差实验见下一篇[《数据库内核（七）：MVCC 可见性、快照隔离与 SSI》](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照隔离的写偏差与-ssi-反依赖机制)。

### ANSI SQL 隔离定义与 Berenson 的批判

SQL-92 列出脏读、不可重复读、幻读三种现象，并对最高隔离级别另行要求执行结果等价于某个串行顺序。Berenson 等人指出，只看三种异常能否被读者实际观察到，会漏掉写偏差。比如两个值班员在各自的快照里反复计数，人数始终是 2，却都据此下线。论文还区分了广义冲突模式（P）与已经显现的异常（A）。下表将标准列出的现象与 PostgreSQL 18 的行为并列[^4][^8]。

| 隔离级别 | 标准禁止的读取现象 | Berenson 批判要点 | PostgreSQL 18 实际保证 |
| --- | --- | --- | --- |
| `READ UNCOMMITTED` | 无 | 仍须排除 `P0` 否则回滚不可解 | 提升为 `READ COMMITTED`（无脏读） |
| `READ COMMITTED` | 脏读 | 短读锁或语句快照可满足；不防 P4 与 A5A | 语句快照 + `EPQ` 并发更新重算 |
| `REPEATABLE READ` | 再加不可重复读 | 混淆广义现象 `P` 与严式异常 `A` | 事务快照（SI）：防 P0/A1/A2/A3/P4/A5A；仍允许广义 P3 并发插入写偏差与 A5B |
| `SERIALIZABLE` | 再加幻读 | SI 消除 A1/A2/A3 仍非可串行化 | SSI：追踪 `rw`-反依赖，危险结构报 `40001` |

### PostgreSQL 的实际隔离保证与 EvalPlanQual 重算

PostgreSQL 18 的 `READ COMMITTED` 为每条语句起点截取新快照（并可见本事务先前修改），所以两条 `SELECT` 之间他人提交会使后一条读到新状态[^4]。当 `UPDATE`、`DELETE` 或 `SELECT ... FOR UPDATE` 遇到目标行刚被并发未提交事务改写时，会等待对方结束；若对方提交，PostgreSQL 触发 `EvalPlanQual` 重算机制（EPQ）——沿版本链取得最新已提交版本并重算 `WHERE` 与连接谓词[^4][^9]：新版本仍满足条件则按最新字段值执行 `SET`，不再满足则跳过该行。

:::note[不要把 READ COMMITTED 的 EPQ 当成通用隔离保证]
`UPDATE stock SET qty = qty - 1 WHERE sku = 1 AND qty > 0` 靠 EPQ 可避免单行扣减丢失，但 EPQ 仅重新校验命中锁定的那一路行流，不会因他人新提交而重跑子查询、聚合函数或全表扫描游标。涉及跨行计算的事务可使用 `SERIALIZABLE` 并重试；在 `REPEATABLE READ` 下，若依赖显式冲突，应实际更新共同的保护行并重试并发更新失败的事务[^4][^9]。
:::

`REPEATABLE READ` 在第一条查询或修改语句（而非 `BEGIN`）固定事务快照，普通查询不发生幻读；若尝试修改或锁定已被并发事务在快照后提交改写的行，内核直接抛出 `ERROR: could not serialize access due to concurrent update`（SQLSTATE `40001`）[^4]。`SERIALIZABLE` 报错 `40001` 时，应用必须回滚并从 `BEGIN` 重试整笔业务[^4][^10]。

### 悲观封锁之外：乐观并发控制与时间戳排序

在悲观封锁之外，乐观验证和时间戳排序有助于理解工程取舍：

| 协议路线 | 核心假设与机制 | 冲突处置与局限 |
| --- | --- | --- |
| 悲观封锁（2PL） | 冲突常见；访问前向锁表登记权限 | 不兼容请求阻塞排队，需处理死锁；可省去冲突后重算的工作 |
| 乐观并发控制（OCC）[^11] | 冲突罕见；分读、验证、写三阶段 | 读阶段无锁写私有副本，验证阶段检查读写集合与并发事务的关系，不能按验证顺序串行化时重试；热点更新浪费大量已做功 |
| 基本时间戳排序（T/O）[^11] | 启动分配单调 $\text{TS}(T)$ 预定串行顺序 | 读写违背 `RTS`/`WTS` 立刻中止重启；无死锁但长事务与热点键易饥饿 |

在热点库存上，两种交易代价不同。先排队会延长持锁等待时间；先读后验证可能让多个请求重复计算，最后只有一个能提交。选择取决于冲突概率、事务长度以及等待或重试带来的延迟[^11]。

## 锁管理器、多粒度封锁与两阶段协议

### 锁管理器内部结构与锁模式升级队列

一种常见的**锁管理器**（lock manager）用资源标识查找锁表条目，再按模式兼容性决定授权。以分区哈希表实现时，需要区分三种状态[^7][^12]：

1. 锁表闩锁（lock-table latch / 分区 `LWLock`）：短时保护哈希桶与等待队列的内存修改，线程进入等待睡眠前必须立即释放它[^7][^12]；
2. 已授予集合（granted set）：登记所有当前持锁事务与模式及群组模式；
3. FIFO 等待队列（waiting queue）：按到达顺序排队的不兼容请求及对应唤醒条件变量。

采用 FIFO 的锁队列可以避免后到读者反复越过写者：若 `T1` 持 `S`、`T2` 等 `X` 排在队头，后到的 `T3` 申请 `S` 时不能只看 `T1` 兼容就插队进去，否则源源不断的读者会永远饿死 `T2`[^7]。此外，事务持 `S` 后再申请转为 `X` 称为**锁模式升级**（lock upgrade / conversion）：升级请求的排队位置依实现而异，但如果两个事务同时拿着同一行的 `S` 并发起升级 `X`，双方互相等待对方释放 `S`，会立刻在单资源上发生升级死锁[^7][^12]。

### 多粒度封锁与意向锁兼容矩阵

为同时支持扫全表与改单行，**多粒度封锁**（Multiple Granularity Locking，MGL）按 `Database -> Table -> Page -> Tuple` 建树（底层对应[槽位页与堆元组](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)），引入**意向锁**（`IS`、`IX`、`SIX`）向祖先节点宣告子树下的锁定意图：`SIX = S + IX` 表示持有整棵子树 `S` 锁并保留对个别后代加 `X` 锁的权利[^7]。加锁必须自顶向下（为节点申请 `S` 或 `IS` 前，须先持有祖先的 `IS` 或 `IX`；为节点申请 `X`、`IX` 或 `SIX` 前，须先持有祖先的 `IX`、`SIX` 或 `X`），放锁自底向上或于事务结束统一释放[^7]：

| 已授予 \ 请求 | `IS` | `IX` | `S` | `SIX` | `X` |
| --- | --- | --- | --- | --- | --- |
| `IS` | 兼容 | 兼容 | 兼容 | 兼容 | 冲突 |
| `IX` | 兼容 | 兼容 | 冲突 | 冲突 | 冲突 |
| `S` | 兼容 | 冲突 | 兼容 | 冲突 | 冲突 |
| `SIX` | 兼容 | 冲突 | 冲突 | 冲突 | 冲突 |
| `X` | 冲突 | 冲突 | 冲突 | 冲突 | 冲突 |

留意 `SIX` 仅与 `IS` 兼容，因为新请求必须同时兼容 `S` 和 `IX`[^7]。在 SQL Server 的传统锁定模式下，行锁过多可能触发**锁升级**（又称锁粗化，lock escalation），把大量行锁或页锁合并成表级或分区级锁以节省锁表内存，代价是大幅扩大阻塞范围[^13]；PostgreSQL 则把普通行锁记在堆元组头部[^14]，不会因行锁过多自动粗化为表锁，但表级锁以及行锁冲突时的 `transactionid` / `tuple` 等待锁项仍会进入全局锁表并可从 `pg_locks` 观测[^12][^15][^16]。

### 两阶段封锁及其严格变体

**两阶段封锁**（Two-Phase Locking，2PL）将单事务划分为增长期（只准加锁或升级，不准释放）与收缩期（一旦释放或降级第一把锁后只准继续释放，不准再申请新锁）[^7]。它约束的是单事务加放锁时机，与[两阶段提交（2PC）](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)无关。按各事务取到最后一把锁的锁点（lock point）排序即可给出等价串行序[^7]。

由于基本 2PL 在收缩期提前释放 `X` 锁仍会导致脏读与级联回滚，工程上通常采用两个强化版：**严格两阶段封锁**（Strict 2PL，所有 `X` 锁持有至 `COMMIT`/`ABORT` 释放，保证严格调度）与**强严格两阶段封锁**（Rigorous 2PL / SS2PL，连同 `S` 锁全部持有至事务结束，使串行序与提交序一致）[^7]。须牢记，这几种 2PL 变体都不排除死锁——事务都还在增长期内互等第二把锁时依然会卡死[^7]。

```mermaid mobile-direction="TB" title="基本 2PL 与 Strict / Rigorous 2PL 的放锁边界" description="基本 2PL 越过锁点进入收缩期即可提前释放 X 锁，下游读取后若上游中止会级联回滚；Strict 2PL 将所有 X 锁保留至 COMMIT 或 ABORT，Rigorous 2PL 更把 S 与 X 锁一并持有到事务结束。"
flowchart LR
  subgraph B2PL["基本 2PL（可串行化但可能级联回滚）"]
    g1["增长期：加锁至锁点"] --> r1["收缩期：提前放 X 锁"] --> e1["T1 若中止，读过脏数据的 T2 级联回滚"]
  end
  subgraph S2PL["Strict / Rigorous 2PL（保证严格调度）"]
    g2["增长期：持锁至锁点"] --> h2["继续持 X（Rigorous 含 S）锁"] --> e2["仅在 COMMIT / ABORT 时统一释放"]
  end
  class g1,g2 actor
  class h2 state
  class r1,e1 risk
  class e2 result
```

### 幻读防护与 PostgreSQL 显式锁模式

#### 谓词锁、间隙锁与临键锁

行级 Strict 2PL 只能锁住已存在的行。若 `A` 扫 `WHERE status = 'pending'` 锁住仅有行 `907`，`B` 随后 `INSERT` 订单 `908` 并提交，插入时 `908` 尚无物理实体，`A` 再次查询便多出幻读行 `908`[^4][^7]。可以在逻辑谓词或扫描经过的索引范围上保护这次读取：

1. **谓词锁**（Predicate Locking）：直接对逻辑条件 `status = 'pending'` 登记锁，写入时做谓词求交判断；逻辑完备但在线求交代价过高（PostgreSQL SSI 的 `SIReadLock` 仅作非阻塞依赖记录，见[第七篇](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照隔离的写偏差与-ssi-反依赖机制)）[^7]。
2. 索引区间锁、间隙锁与临键锁：例如 MySQL 8.4 InnoDB 在默认的可重复读隔离级别下执行范围锁定读时，把锁挂到[B+ 树索引](/posts/database-internals/indexes-btree-lsm-concurrency/#b-树结构分裂合并与物理设计)叶子键及键间空隙上[^17]：**记录锁**（Record Lock）锁住已有索引键（唯一索引等值命中时可退化为记录锁，非唯一索引或未命中区间仍须加间隙锁）；**间隙锁**（Gap Lock）锁住两键开区间 $(k_i, k_{i+1})$ 或首前、最末键至 `supremum` 虚边界只拦插入且彼此兼容；**临键锁**（Next-Key Lock）则是两者的组合 $(k_{i-1}, k_i]$。`INSERT` 写入前会先对目标空隙申请**插入意向锁**（Insert Intention Lock）：不同位置并发插入的插入意向锁彼此兼容，但会被他人已持有的间隙锁阻塞——若两会话先对同一区间（如“先查不存在再插”或并发范围锁定读）各自获得兼容的间隙锁，随后各自插入请求插入意向锁，就会相互等待引发典型死锁[^17]。

若缺少合适索引，InnoDB 的锁定扫描可能经过并锁住整张表的索引记录，阻塞范围因而扩大；它仍在索引上加锁[^17]。

#### PostgreSQL 表级锁与行级显式锁

PostgreSQL 18 普通 `SELECT` 走快照读不锁行；显式协同由 8 种表级锁与 4 种行级显式锁完成[^16]。表级锁名称虽常带 `ROW`，作用对象却是整张表[^12][^16]：

| 表级锁模式 | 典型语句 | 核心冲突关系 |
| --- | --- | --- |
| `ACCESS SHARE` | 普通 `SELECT` | 仅与 `ACCESS EXCLUSIVE` 冲突 |
| `ROW SHARE` | `SELECT ... FOR UPDATE` / `FOR SHARE` | 与 `EXCLUSIVE`、`ACCESS EXCLUSIVE` 冲突 |
| `ROW EXCLUSIVE` | `INSERT`、`UPDATE`、`DELETE` | 与 `SHARE` 及更强模式冲突；彼此兼容 |
| `SHARE UPDATE EXCLUSIVE` | `VACUUM`、`ANALYZE`、`CREATE INDEX CONCURRENTLY` | 与自身及以上冲突，允许并发普通读写 |
| `SHARE` | 非并发 `CREATE INDEX` | 容忍 `ACCESS SHARE`、`ROW SHARE` 与 `SHARE`；与另外五种模式冲突 |
| `SHARE ROW EXCLUSIVE` | `CREATE TRIGGER` 等 | 容忍 `ACCESS SHARE` 与 `ROW SHARE`；与 `ROW EXCLUSIVE` 及自身及以上冲突 |
| `EXCLUSIVE` | `REFRESH MATERIALIZED VIEW CONCURRENTLY` | 仅容忍 `ACCESS SHARE` |
| `ACCESS EXCLUSIVE` | `ALTER TABLE`、`DROP`、`TRUNCATE`、`VACUUM FULL` | 与所有模式（含普通 `SELECT`）均冲突 |

:::important[线上 DDL 等待队列阻塞普通查询]
若 `ALTER TABLE` 申请 `ACCESS EXCLUSIVE` 被慢查询（`ACCESS SHARE`）挡在队列里，新的事务随后访问这张表也可能堵在 `ALTER TABLE` 后面。线上 DDL 务必配合短 `lock_timeout` 与重试[^16][^18]。
:::

行级四种显式模式按需取最小强度[^16]：`FOR UPDATE` 阻塞其他四种行锁及所有修改；常规 `UPDATE` 未修改任何可被外键引用的唯一索引或主键列时，自动获取 `FOR NO KEY UPDATE`，它与 `FOR KEY SHARE` 兼容；`FOR SHARE` 允许并发 `FOR SHARE`/`FOR KEY SHARE`；`FOR KEY SHARE` 由外键参照检查自动持有，只拦 `DELETE`、修改上述唯一键列的 `UPDATE` 与 `FOR UPDATE`。另外，事务锁持有到事务结束或保存点回滚，允许成环并由死锁检测器拆环；而[缓冲池页面内容闩锁](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)与 B-link 树[闩锁耦合](/posts/database-internals/indexes-btree-lsm-concurrency/#索引并发控制b-link-与闩锁耦合)通常只在访问内存结构期间短时持有，实现须约定获取顺序以避免成环[^16][^19]。

## 死锁检测、预防策略与实验验证

### 等待图检测与牺牲者选择代价

把事务视作节点、有向边从等待者指向阻塞者，就构成**等待图**（Wait-For Graph，WFG）[^15][^16]。`A` 单向等 `B` 只需等 `B` 提交即可推进；只有当 `B` 放锁前也反过来等 `A`，闭合有向环出现才构成死锁。

```mermaid mobile-direction="TB" title="两笔订单上的等待环" description="A 已持有 orders:907，等待 B 持有的 orders:908；若 B 在释放 orders:908 前又请求 orders:907，等待图上同时存在 A→B 与 B→A 的等待边，双方都不能自行完成。"
flowchart LR
  a["A · 持有 orders:907"] -->|请求 orders:908| b["B · 持有 orders:908"]
  b -->|请求 orders:907| a
  class a,b risk
```

PostgreSQL 等待锁超过 `deadlock_timeout`（默认 `1s`）才启动环检测[^18]。需留意，`deadlock_timeout` 只是**等待后启动环检测的延时门槛**，并非等锁超时取消时间；单向等待检测无环后会继续等待，需限制等待上限应配置 `lock_timeout`[^18]。

若环上的每条边都表示等待另一事务已持有的冲突锁，单靠调整排队顺序无法解环，需要中止事务以释放锁。PostgreSQL 的等待图还含由队列先后产生的软边；检测器会尝试重排队列，若能解除依赖便可保留所有事务[^queue-order]。应用收到死锁错误后应重试整个事务，不能假定某方必定胜出[^16]。

### 时间戳预防：Wait-Die、Wound-Wait 与加锁排序

在分布式或严控尾延迟系统中，也可通过破坏[死锁四个必要条件](/posts/concurrency/deadlock-livelock-correctness/#四个必要条件)中的对称性预防成环。给定随启动单调递增的事务时间戳 $\text{TS}(T)$（越小越老），有两种经典预防策略[^7]：

| 策略 | 抢占属性 | 老事务请求年轻持有者时 | 年轻事务请求老持有者时 | 权衡与饥饿预防 |
| --- | --- | --- | --- | --- |
| Wait-Die | 非抢占式 | Wait：$T_{\text{old}}$ 阻塞等 $T_{\text{young}}$ | Die：$T_{\text{young}}$ 立即自杀回滚 | 年轻请求撞墙即死，重试较多但不中断已持锁者 |
| Wound-Wait | 抢占式 | Wound：$T_{\text{old}}$ 击伤并回滚 $T_{\text{young}}$ | Wait：$T_{\text{young}}$ 阻塞等 $T_{\text{old}}$ | 等待边只允许年轻等年老，通常比 Wait-Die 更少重启 |

两种协议都迫使等待边在时间戳上严格单调，因此永不成环；同样要求重试保留原时间戳[^7]。业务层最简单的预防方法仍是[固定加锁顺序](/posts/concurrency/deadlock-livelock-correctness/#固定加锁顺序)：跨订单更新按 `id` 升序加锁并做好同对象短路，且须把外键检查与触发器路径纳入全局偏序[^16]。

### 实验一：PostgreSQL 并发扣减丢失更新与死锁

在一次性 PostgreSQL 18 测试库中打开两个独立的 `psql` 会话 `A`、`B`，使用默认的自动提交模式。在 `A` 初始化库存表。

```sql
-- A (初始化一次)
CREATE TABLE stock (sku int PRIMARY KEY, qty int NOT NULL CHECK (qty >= 0));
INSERT INTO stock VALUES (1, 10), (2, 1);
```

第一组先观察应用读 `10` 到内存算出 `9` 再传回字面量的丢失更新轨迹：

```sql
/* A */ BEGIN ISOLATION LEVEL READ COMMITTED; SELECT qty FROM stock WHERE sku = 1;
/* B */ BEGIN ISOLATION LEVEL READ COMMITTED; SELECT qty FROM stock WHERE sku = 1;
/* A */ UPDATE stock SET qty = 9 WHERE sku = 1 AND qty > 0; COMMIT;
/* B */ UPDATE stock SET qty = 9 WHERE sku = 1 AND qty > 0; COMMIT;
/* A */ SELECT qty FROM stock WHERE sku = 1;
```

PostgreSQL 18.6 的这组步骤中，两次 `SELECT` 都得到 `10`。`B` 的 `UPDATE` 在 `A` 提交后才开始，语句快照已能读到 `9`。写入旧读数算出的常量使库存停在 `9`；重置库存、改用 `SET qty = qty - 1` 重跑，库存为 `8`。这个交错没有发生更新等待。要单独观察 `EPQ`，可在 `READ COMMITTED` 下对 `sku = 2`（初值 `qty = 1`）做并发扣减：先让 `A` 执行 `BEGIN ISOLATION LEVEL READ COMMITTED; UPDATE stock SET qty = qty - 1 WHERE sku = 2 AND qty > 0;` 并暂缓提交，此时 `B` 执行同样 `BEGIN ISOLATION LEVEL READ COMMITTED; UPDATE stock SET qty = qty - 1 WHERE sku = 2 AND qty > 0;` 并阻塞；`A` 执行 `COMMIT;` 后，`B` 沿版本链触发 `EPQ` 重检 `qty > 0`，发现不再满足条件，返回 `UPDATE 0`。随后在 `B` 执行 `COMMIT;` 结束事务，再开始下面的死锁实验[^4][^9]。

第二组在有权设置 `deadlock_timeout` 的实验账号下增开监控会话 `C`（自动提交），用 `lock_orders` 分别观察 `pg_locks` 等待锁项、`pg_blocking_pids()` 等待边、`40P01` 死锁与按序加锁[^15][^20]：

```sql
/* C */ CREATE TABLE lock_orders (id int PRIMARY KEY);
/* C */ INSERT INTO lock_orders VALUES (907), (908);
/* A */ SET application_name = 'lock_a'; SET deadlock_timeout = '15s';
/* B */ SET application_name = 'lock_b'; SET deadlock_timeout = '15s';
```

在 `C` 分别准备 `pg_locks` 等待行查询与等待边探针（可配合 `\watch 0.5` 连续采样）：

```sql
PREPARE wait_locks AS
SELECT a.application_name AS waiter, l.locktype, l.relation::regclass AS rel,
       l.transactionid AS xid, l.mode, l.granted
FROM pg_locks AS l
JOIN pg_stat_activity AS a USING (pid)
WHERE NOT l.granted AND a.application_name IN ('lock_a', 'lock_b')
ORDER BY waiter;

PREPARE wait_edges AS
SELECT a.application_name AS waiter, b.application_name AS blocker
FROM pg_stat_activity AS a
CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS p(blocker_pid)
JOIN pg_stat_activity AS b ON b.pid = p.blocker_pid
WHERE a.application_name IN ('lock_a', 'lock_b')
ORDER BY waiter, blocker;
```

按注释切回窗口交错执行（`A` 在第 3 行阻塞等待）：

```sql
/* A */ BEGIN; SELECT id FROM lock_orders WHERE id = 907 FOR UPDATE;
/* B */ BEGIN; SELECT id FROM lock_orders WHERE id = 908 FOR UPDATE;
/* A */ SELECT id FROM lock_orders WHERE id = 908 FOR UPDATE;
/* C */ EXECUTE wait_locks; EXECUTE wait_edges;
/* B */ SELECT id FROM lock_orders WHERE id = 907 FOR UPDATE;
/* C */ EXECUTE wait_locks; EXECUTE wait_edges;
```

PostgreSQL 18.6 实测首次采样在 `wait_edges` 仅见 `lock_a → lock_b`；`B` 请求 `907` 后同时见到 `lock_a → lock_b` 与 `lock_b → lock_a`，`wait_locks` 中等待锁项均表现为 `transactionid | ShareLock | f`[^15]。超过 `15s` 后 `A` 报错 `ERROR: deadlock detected`：紧随该错误执行 `\echo :SQLSTATE` 可得 `40P01`（若继续执行 `ROLLBACK;` 等语句，`:SQLSTATE` 会刷新为 `00000`，此时需用 `\echo :LAST_ERROR_SQLSTATE` 读取最近一次错误的 `40P01`[^20]），同时 `B` 继续执行。双方 `ROLLBACK;` 后统一改为先拿 `907` 再拿 `908`：

```sql
/* A */ BEGIN; SELECT id FROM lock_orders WHERE id = 907 FOR UPDATE;
/* B */ BEGIN; SELECT id FROM lock_orders WHERE id = 907 FOR UPDATE;
/* A */ SELECT id FROM lock_orders WHERE id = 908 FOR UPDATE;
/* C */ EXECUTE wait_locks; EXECUTE wait_edges;
/* A */ ROLLBACK;
/* B */ SELECT id FROM lock_orders WHERE id = 908 FOR UPDATE; ROLLBACK;
```

这次 `C` 全程只见单向边 `lock_b → lock_a`，`A` 顺利取 `908` 并放锁后，`B` 依次拿到 `907`、`908`，全程无 `40P01`。

:::caution[只在本地测试库隔离实验，勿省略完整事务重试]
实验仅在本地一次性测试库执行，结束后退出会话并销毁测试库，勿将 `deadlock_timeout = '15s'` 带入生产。捕获 `40P01` 或 `40001` 时须先 `ROLLBACK`，再从 `BEGIN` 重读并重算整笔事务，不能重发先前算出的字面量[^10][^16]。
:::

### 实验二：从等待关系找出环

监控查询返回的是「谁在等谁」。把每个等待者映射到阻塞它的事务集合，等待图就可以直接交给 Python 标准库的拓扑排序。以下程序重放刚才两次采样，保存为 `wait_graph.py`，用 Python 3.9 或更高版本运行 `python wait_graph.py`。

```python title="wait_graph.py"
from graphlib import CycleError, TopologicalSorter


def has_cycle(wait_edges):
    graph = TopologicalSorter()
    for waiter, blocker in wait_edges:
        graph.add(waiter, blocker)
    try:
        graph.prepare()
    except CycleError:
        return True
    return False


first = [("A", "B")]
second = [*first, ("B", "A")]
print(has_cycle(first), has_cycle(second))
```

输出 `False True`。第一张图中 B 放锁后 A 就能继续；第二张图中两条等待边都来自对方已持有的排他行锁，单靠等待无法解开。拿掉任一事务，环就消失。更一般的锁队列还可能产生「前面有人在排队」的软等待边，PostgreSQL 的检测器会尝试调整队列顺序以解除这类环，再决定是否中止事务[^12]。

## 总结

开头的库存停在 9，是因为两个事务都把第一次读到的 10 当作自己的计算起点。对单行扣减，在更新语句里写 `qty = qty - 1` 并检查受影响行数，就能让数据库按锁定后的行值计算。若条件涉及多行，例如至少一人值班，则要重新检查约束在并发交错下是否仍成立。

等待图回答另一个问题。两笔交易即使各自写对了数据，也可能因拿锁顺序相反而相互等待。统一资源获取顺序可以预防这里的死锁；若数据库已中止一方，应用需要从事务开头重读重算。下一篇用[快照与读写反依赖](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照隔离的写偏差与-ssi-反依赖机制)分析行写锁互不冲突时的写偏差。

## 延伸阅读

- Jim Gray & Andreas Reuter, *Transaction Processing: Concepts and Techniques*（Morgan Kaufmann, 1993）——系统化梳理锁管理器实现、多粒度封锁与严格调度证明的经典工程专著。
- Avi Silberschatz, Henry F. Korth, S. Sudarshan, [Database System Concepts, 7th ed., Ch. 17–18](https://db-book.com/slides-dir/index.html)——覆盖优先图、视图可串行化及时间戳协议的完整理论推导。
- 本站姊妹篇[《并发编程（四）：死锁、活锁与并发程序的正确性》](/posts/concurrency/deadlock-livelock-correctness/)——从线程原语、Coffman 四条件与 `loom` 状态空间检查对照并发正确性。

[^1]: [PostgreSQL 18, Transactions](https://www.postgresql.org/docs/18/tutorial-transactions.html)——用转账案例界定原子提交、回滚及提交前中间状态对外部不可见的事务边界。

[^2]: [PostgreSQL 18, UPDATE](https://www.postgresql.org/docs/18/sql-update.html)——定义 `UPDATE` 赋值求值顺序、返回受影响行数及匹配零行不构成错误的 SQL 语义。

[^3]: [PostgreSQL 18, Constraints](https://www.postgresql.org/docs/18/ddl-constraints.html)——说明 `CHECK` 与 `UNIQUE` 约束边界，指出单行检查约束并非跨行不变量的通用替代。

[^4]: [PostgreSQL 18, Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)——对照 ANSI 标准与 PostgreSQL 18 各隔离级别在快照、`UPDATE` 重算及序列化失败上的实际行为。

[^5]: [PostgreSQL 18, Asynchronous Commit](https://www.postgresql.org/docs/18/wal-async-commit.html)——界定本地同步提交、WAL 刷盘与异步提交在崩溃模型下的持久性差异。

[^6]: Avi Silberschatz 等，[Database System Concepts, Ch. 17 Slides](https://db-book.com/slides-dir/PDF-dir/ch17.pdf)与 [CMU 15-445/645, Concurrency Control Theory](https://15445.courses.cs.cmu.edu/fall2025/notes/17-concurrencycontrol.pdf)——定义调度、事务内序保留、冲突等价、优先图判环、视图可串行化 NP-completeness 及可恢复/无级联/严格调度与可串行化的正交性。

[^7]: [CMU 15-445/645, Two-Phase Locking](https://15445.courses.cs.cmu.edu/fall2025/notes/18-twophaselocking.pdf)——给出锁管理器队列、2PL/Strict 2PL/Rigorous 2PL 对严格调度的保证、多粒度 `IS`/`IX`/`S`/`SIX`/`X` 矩阵与祖先加锁条件、Wait-Die 与 Wound-Wait 规则。

[^8]: Hal Berenson 等，[A Critique of ANSI SQL Isolation Levels](https://www.microsoft.com/en-us/research/publication/a-critique-of-ansi-sql-isolation-levels/)（SIGMOD 1995）——区分广义现象 `P1`/`P2`/`P3` 与严式异常 `A1`/`A2`/`A3`，揭示 ANSI SQL 对 `P0`、`P4`、`A5A` 与 `A5B` 的遗漏，并证明快照隔离消除 `A1`/`A2`/`A3` 仍允许广义 `P3` 与 `A5B`。

[^9]: PostgreSQL 18 源码文档，[Executor README (`EvalPlanQual`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/executor/README)——解释 `READ COMMITTED` 下并发更新阻塞后通过 `EvalPlanQual` 基于最新已提交元组重估谓词与连接条件的执行流程。

[^10]: [PostgreSQL 18, Serialization Failure Handling](https://www.postgresql.org/docs/18/mvcc-serialization-failure-handling.html)——规定收到 `40001` 时应用须回滚并从头重试包括初始读取在内的整笔事务逻辑。

[^11]: [CMU 15-445/645, Timestamp Ordering Concurrency Control](https://15445.courses.cs.cmu.edu/fall2025/notes/19-timestampordering.pdf)——对比乐观并发控制（OCC）三阶段与基本时间戳排序（T/O）的无锁冲突处理与重启开销。

[^12]: PostgreSQL 18 源码文档，[Lock Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/lmgr/README)与 [`lock.c` (`LockConflicts[]`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/lmgr/lock.c)——说明共享内存锁哈希表、分区 `LWLock` 保护及表级 8 种锁模式的精确冲突位掩码矩阵。

[^13]: Microsoft Learn，[SQL Server Transaction Locking and Row Versioning Guide](https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-transaction-locking-and-row-versioning-guide)——说明在内存锁表存储全量行锁的引擎中，行/页锁达到阈值后如何粗化（lock escalation）为表级或分区级锁以节省锁内存。

[^14]: PostgreSQL 18 源码文档，[Heap Tuple Locking README (`README.tuplock`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/README.tuplock)——说明 PostgreSQL 为何将普通元组锁（含 MultiXact）直接存储在堆元组头部而非全局内存锁表，从而无需行到表的自动锁粗化。

[^15]: [PostgreSQL 18, `pg_locks`](https://www.postgresql.org/docs/18/view-pg-locks.html)——定义全局锁表视图中的锁目标、`mode`、`granted` 及行锁争用时仍会产生 `transactionid` 与 `tuple` 等待锁项的机制。

[^queue-order]: [PostgreSQL 18 锁管理器设计说明](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/lmgr/README) 说明等待图的硬边、软边和队列重排。
[^16]: [PostgreSQL 18, Explicit Locking](https://www.postgresql.org/docs/18/explicit-locking.html)——列出表级 8 种与行级 4 种显式锁冲突矩阵、`FOR NO KEY UPDATE` 对可被外键引用的唯一索引列的判定规则、保存点释放语义、牺牲者不可预设原则与加锁顺序建议。

[^17]: [MySQL 8.4 Reference Manual, InnoDB Locking](https://dev.mysql.com/doc/refman/8.4/en/innodb-locking.html)——定义 InnoDB 记录锁、间隙锁（含唯一/非唯一索引与 `supremum`）、临键锁与插入意向锁，以及兼容间隙锁叠加插入意向锁导致的死锁。

[^18]: [PostgreSQL 18, Lock Management](https://www.postgresql.org/docs/18/runtime-config-locks.html)与 [Client Connection Defaults](https://www.postgresql.org/docs/18/runtime-config-client.html)——界定 `deadlock_timeout`（检测触发延时）与 `lock_timeout`（等锁取消门槛）语义。

[^19]: PostgreSQL 18 源码文档，[Buffer Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/buffer/README)——区分保护缓冲页内存结构的短暂内容闩锁与事务级逻辑锁。

[^20]: [PostgreSQL 18, System Information Functions](https://www.postgresql.org/docs/18/functions-info.html)与 [`psql` Variables](https://www.postgresql.org/docs/18/app-psql.html)——说明 `pg_blocking_pids()` 返回阻塞指定会话的持锁者及队列前端冲突请求 PID，以及 `:SQLSTATE` 与 `:LAST_ERROR_SQLSTATE` 在 `ERROR` 后和后续命令之间的取值规则。
