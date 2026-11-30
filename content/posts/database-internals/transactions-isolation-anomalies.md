---
title: "数据库内核（六）：事务隔离、锁管理与死锁处理"
description: "从两笔订单交错扣库存出发，用冲突图与调度层级定义事务隔离，拆解锁管理器、多粒度封锁与两阶段协议，并以 PostgreSQL 18 实验和 Python 模拟器验证死锁检测、时间戳预防与一致加锁顺序。"
publishDate: "2027-01-11T12:00:00+08:00"
tags: ["database", "concurrency", "python"]
---

库存原本有 `10` 件。订单 `907` 和 `908` 各买一件，两个事务都顺利提交，最终库存却停在 `9`。表上建了 `CHECK (qty >= 0)`，两条 `UPDATE` 也都成功执行。问题不在某条语句写了一半，而在于**第二次写入的 `9`，是从哪一次读取算出来的**。

前几篇追踪了[《数据库内核（三）：数据页、堆文件与缓冲池》](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)的页面落盘边界，以及[《数据库内核（五）：查询处理、物理算子与优化器》](/posts/database-internals/query-processing-execution/#查询执行模型从-volcano-到向量化)的单查询执行流水线。多条连接并发读写同一批订单与库存时，内核必须同时解决安全性（并发结果能否等价于串行顺序）与活性（等待资源的事务能否推进）。本篇从调度理论与异常谱系切入，拆解锁管理器、多粒度封锁、幻读防护与死锁处理，并与多线程层面的[《并发编程（四）：死锁、活锁与并发程序的正确性》](/posts/concurrency/deadlock-livelock-correctness/#结果正确与任务推进)建立对照。

## 事务边界、并发历史与调度理论

### ACID 边界与应用的职责划分

把「写订单」与「扣库存」放进同一个事务，提交时两项改动一并生效，回滚时订单也不单独留下，这是**原子性**（atomicity）的边界[^1]。但原子性不替业务裁决对错：库存不足使 `UPDATE ... WHERE qty >= 1` 影响零行只是合法的零行更新，SQL 不会自动报错回滚，应用必须检查受影响行数并决定是否 `ROLLBACK`[^2]；外部支付或消息推送也无法随数据库一起回滚。

**一致性**（consistency）检验状态是否满足约束。单行 `qty >= 0` 可用 `CHECK`，订单号防重可用 `UNIQUE` 或主键[^3]；但“接收两笔订单就扣两件库存”属于跨操作逻辑。**隔离性**（isolation）约束并发事务可见什么以及哪些交错允许提交；哪怕完全串行，漏写扣减逻辑照样会破坏账实相符[^4]。**持久性**（durability）在 PostgreSQL 18 默认配置下依靠提交前将 WAL 刷盘兑现，而[不必等待缓冲池脏页立刻写回磁盘](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)[^5]；异步提交或介质损毁边界则在[《数据库内核（八）：WAL、ARIES 与时间点恢复》](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)展开。

### 调度、冲突图与可恢复层级

多个事务的读写、提交（`c`）与中止（`a`）排成的全序称为**调度**（schedule）[^6]。$n$ 个事务的 $n!$ 种无交错**串行调度**是正确性基准。在读写模型中，属于不同事务（$T_i \neq T_j$）、访问同一对象 $X$ 且至少一方为写的两个操作构成一对**冲突操作**（`r-w`、`w-r`、`w-w`；`r-r` 不冲突）[^6]。

交换相邻非冲突操作不改变结果。若调度能经有限次相邻非冲突交换变为某个串行调度，就称为**冲突可串行化**（conflict serializable）[^6]。工程判定无需枚举 $n!$ 种排列，只需构造**优先图**（precedence graph）：以已提交事务为顶点，若 $T_i$ 在 $X$ 上的操作早于 $T_j$ 在 $X$ 上的冲突操作，就画有向边 $T_i \to T_j$[^6]。当且仅当优先图**无环**时调度冲突可串行化，任一拓扑序即给出等价串行顺序。

以 `orders:907`（$X$）与 `orders:908`（$Y$）上的两段历史为例：

- **成环历史 $H_1$**：$r_1(X), w_1(X), r_2(X), w_2(X), r_2(Y), w_2(Y), r_1(Y), w_1(Y), c_2, c_1$。在 $X$ 上 $T_1 \to T_2$，而在 $Y$ 上 $T_2 \to T_1$，形成环路，无任何串行顺序能解释。
- **无环历史 $H_2$**：$r_1(X), w_1(X), r_2(X), w_2(X), r_1(Y), w_1(Y), r_2(Y), w_2(Y), c_1, c_2$。在 $X$ 与 $Y$ 上冲突边均指向 $T_1 \to T_2$，优先图无环，等价于串行历史 $T_1 \prec T_2$。

```mermaid mobile-direction="TB" title="优先图判定冲突可串行化：无环历史 H2 与成环历史 H1" description="历史 H2 中，在 orders:907 和 orders:908 上冲突边均指向 T1→T2，图无环且拓扑序等价于 T1→T2。历史 H1 中，907 产生 T1→T2 而 908 产生 T2→T1，形成环路，不存在任何等价串行调度。"
flowchart LR
  subgraph H2["H2：冲突可串行化（无环）"]
    t1a["T1"] -->|"907 与 908"| t2a["T2"]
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

若放宽为只要求各事务的**初始读**、**从谁读**（reads-from）与各对象**最终写者**相同，就得到**视图可串行化**（view serializability）[^6]。含**盲写**（blind write，不读直接覆盖写）的成环调度仍可能满足视图等价；但判定视图可串行化是 NP-complete 问题，而优先图判环只需 $O(\lvert V \rvert + \lvert E \rvert)$，该图适用于前述单版本读写历史；分析多版本快照还要区分各次读取选中的具体版本[^6]。

故障回滚还要求调度满足可恢复层级：$\text{Strict} \subset \text{Cascadeless (ACA)} \subset \text{Recoverable}$[^6]。**可恢复调度**要求读过 $T_1$ 未提交写的 $T_2$ 必须在 $T_1$ 之后提交；**无级联调度**（ACA）要求只读已提交数据，杜绝上游回滚引发下游连环中止；**严格调度**（Strict）则要求既不读、也不覆盖未提交写。若允许 $T_2$ 覆盖 $T_1$ 未提交的库存写并先行提交，一旦 $T_1$ 回滚按前像复原，就会把 $T_2$ 已提交更新抹除。后文的**严格两阶段封锁**（Strict 2PL）正是严格调度的工程保障[^6]。

## 并发异常谱系与隔离级别对照

### 七类并发异常与读取/写入轨迹

设 `A`、`B` 为两个并发会话，未注明提交前的修改均尚未提交[^4][^7]：

| 异常类型 | 最小交错历史 | 破坏了什么不变量 |
| --- | --- | --- |
| **脏写**（Dirty Write） | $w_A(x=9) \to w_B(x=8) \to c_B \to a_A$ | 回滚 $A$ 按前像复原 $x=10$，抹除已提交的 $B$。 |
| **脏读**（Dirty Read / P1） | $w_A(\text{qty}=9) \to r_B(\text{qty}) \to a_A$ | $B$ 读到了从未提交生效的中间值。 |
| **不可重复读**（P2） | $r_A(\text{pending}) \to w_B(\text{paid}), c_B \to r_A(\text{state})$ | 同事务内两次读同一行，结果发生改变。 |
| **读偏差**（Read Skew / A5A） | $r_A(x=10) \to w_B(x=5, y=15), c_B \to r_A(y=15)$ | 总额恒为 $20$，$A$ 跨时间点拼出 $25$ 的虚构快照。 |
| **幻读**（Phantom Read / P3） | $r_A(\text{'pending'}) \to \text{ins}_B(908,\text{'pending'}), c_B \to r_A(\dots)$ | 同一谓词查询匹配的行集合在同事务内变化。 |
| **丢失更新**（Lost Update / P4） | $r_A(10) \to r_B(10) \to w_A(9), c_A \to w_B(9), c_B$ | 检查后写入的[原子性违规](/posts/concurrency/deadlock-livelock-correctness/#原子性违规与顺序违规)，前一次扣减被覆盖。 |
| **写偏差**（Write Skew / A5B） | 两仓各 $1$ 件 $\to A, B$ 均读总数 $2 \to w_A(\text{仓1}=0), w_B(\text{仓2}=0), c_A, c_B$ | 改写**互不相交的行**，却破坏跨行聚合约束。 |

**写偏差**的关键在于每个事务都遵守「看到总数大于 1 才清空本仓」的业务规则：若 $A$、$B$ 串行执行，后手必见总数 1 而停手；并发下两者各自改写不同主键行，行写锁根本碰不到一起。写偏差在**快照隔离**（SI）下尤为典型，其版本链、PostgreSQL **可串行化快照隔离**（SSI）的 `rw`-反依赖追踪与写偏差实验见下一篇[《数据库内核（七）：MVCC 可见性、快照隔离与 SSI》](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照隔离的写偏差与-ssi-反依赖机制)。

### ANSI SQL 隔离定义与 Berenson 的批判

1992 年 ANSI SQL 试图仅凭禁止 `P1`（脏读）、`P2`（不可重复读）和 `P3`（幻读）定义四个隔离级别[^4][^7]。Berenson 等人在 1995 年指出该标准既未写明禁止脏写、遗漏丢失更新（P4）与读偏差，又错把“消除 P1/P2/P3”等价为可串行化——事实上，**快照隔离**（SI）能同时消灭 P1/P2/P3 与读偏差，却依然允许写偏差[^7]：

| 隔离级别 | ANSI SQL-92 禁止 | Berenson 批判要点 | PostgreSQL 18 实际保证 |
| --- | --- | --- | --- |
| `READ UNCOMMITTED` | 无 | 仍须排除脏写否则回滚不可解 | 提升为 `READ COMMITTED`（无脏读） |
| `READ COMMITTED` | P1 | 短读锁或语句快照可满足；不防 P4 与读偏差 | 语句快照 + `EPQ` 并发更新重算 |
| `REPEATABLE READ` | P1、P2 | 标准混淆了现象与锁实现 | 事务快照（SI）：防 P1/P2/P3/P4 与读偏差，**允许写偏差** |
| `SERIALIZABLE` | P1、P2、P3 | SI 满足 P1/P2/P3 仍非可串行化 | **SSI**：追踪 `rw` 依赖，危险结构报 `40001` |

### PostgreSQL 的实际隔离保证与 EvalPlanQual 重算

PostgreSQL 18 的 `READ COMMITTED` 为每条语句起点截取新快照（并可见本事务先前修改），所以两条 `SELECT` 之间他人提交会使后一条读到新状态[^4]。当 `UPDATE`、`DELETE` 或 `SELECT ... FOR UPDATE` 遇到目标行刚被并发未提交事务改写时，会等待对方结束；若对方**提交**，PostgreSQL 触发 **`EvalPlanQual` 重算机制**（EPQ）——沿版本链取得最新已提交版本并重算 `WHERE` 与连接谓词[^4][^8]：新版本仍满足条件则按最新字段值执行 `SET`，不再满足则跳过该行。

:::note[不要把 READ COMMITTED 的 EPQ 当成通用隔离保证]
`UPDATE stock SET qty = qty - 1 WHERE sku = 1 AND qty > 0` 靠 EPQ 可避免单行扣减丢失，但 EPQ 仅重新校验命中锁定的那一路行流，不会因他人新提交而重跑子查询、聚合函数或全表扫描游标。涉及跨行计算的事务可使用 SERIALIZABLE 并重试；在 REPEATABLE READ 下，若依赖显式冲突，应实际更新共同的保护行并重试并发更新失败的事务[^4][^8]。
:::

`REPEATABLE READ` 在第一条查询或修改语句（而非 `BEGIN`）固定事务快照，普通查询不发生幻读；若尝试修改或锁定已被并发事务在快照后提交改写的行，内核直接抛出 `ERROR: could not serialize access due to concurrent update`（SQLSTATE `40001`）[^4]。`SERIALIZABLE` 报错 `40001` 时，应用必须回滚并从 `BEGIN` 重试整笔业务[^4][^9]。

### 悲观封锁之外：乐观并发控制与时间戳排序

在悲观封锁之外，另两类经典无锁等待协议有助于理解工程取舍：

| 协议路线 | 核心假设与机制 | 冲突处置与局限 |
| --- | --- | --- |
| **悲观封锁**（2PL） | 冲突常见；访问前向锁表登记权限 | 不兼容请求阻塞排队，需处理死锁；高写争用下吞吐更稳 |
| **乐观并发控制**（OCC）[^10] | 冲突罕见；分读、验证、写三阶段 | 读阶段无锁写私有副本，提交验证重叠即回滚；热点更新浪费大量已做功 |
| **基本时间戳排序**（T/O）[^10] | 启动分配单调 $TS(T)$ 预定串行顺序 | 读写违背 `RTS`/`WTS` 立刻中止重启；**无死锁**但长事务与热点键易饥饿 |

因为纯 OCC 与基本 T/O 在单点热点库存扣减下存在严重重启浪费，OLTP 关系数据库普遍以 2PL 或 MVCC 结合行写锁/SSI 为核心[^10]。

## 锁管理器、多粒度封锁与两阶段协议

### 锁管理器内部结构与锁升级队列

数据库并非把 OS 互斥锁塞进每条元组，而是在共享内存维护按 `(resource_type, resource_id)` 分桶的全局**锁哈希表**，由**锁管理器**（Lock Manager）仲裁授权[^11][^12]。每个被活跃争用的锁头包含三要素：

1. **锁表闩锁**（lock-table latch / 分区 `LWLock`）：微秒级短持锁，只保护哈希桶与等待队列的内存修改，线程进入等待睡眠前必须立即释放它[^11][^12]；
2. **已授予集合**（granted set）：登记所有当前持锁事务与模式及群组模式；
3. **FIFO 等待队列**（waiting queue）：按到达顺序排队的不兼容请求及对应唤醒条件变量。

本章模拟器用 FIFO 避免后到读者反复越过写者：若 `T1` 持 `S`、`T2` 等 `X` 排在队头，后到的 `T3` 申请 `S` 时不能只看 `T1` 兼容就插队进去，否则源源不断的读者会永远饿死 `T2`[^11]。此外，事务持 `S` 后再申请升级为 `X` 称为**锁升级**（lock upgrade）：升级请求的排队位置依实现而异，但如果两个事务同时拿着同一行的 `S` 并发起升级 `X`，双方互相等待对方释放 `S`，会立刻在单资源上发生升级死锁[^11][^12]。

### 多粒度封锁与意向锁兼容矩阵

为同时支持扫全表与改单行，**多粒度封锁**（Multiple Granularity Locking，MGL）按 `Database -> Table -> Page -> Tuple` 建树（底层对应[槽位页与堆元组](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)），引入**意向锁**（`IS`、`IX`、`SIX`）向祖先节点宣告子树下的锁定意图：`SIX = S + IX` 表示持有整棵子树 `S` 锁并保留对个别后代加 `X` 锁的权利[^11]。加锁必须**自顶向下**（取 `S`/`IS` 前先持祖先至少 `IS`/`IX`；取 `X`/`IX`/`SIX` 前先持祖先至少 `IX`/`SIX`），放锁**自底向上**或于事务结束统一释放[^11]：

| 已授予 \ 请求 | `IS` | `IX` | `S` | `SIX` | `X` |
| --- | --- | --- | --- | --- | --- |
| `IS` | 兼容 | 兼容 | 兼容 | 兼容 | 冲突 |
| `IX` | 兼容 | 兼容 | 冲突 | 冲突 | 冲突 |
| `S` | 兼容 | 冲突 | 兼容 | 冲突 | 冲突 |
| `SIX` | 兼容 | 冲突 | 冲突 | 冲突 | 冲突 |
| `X` | 冲突 | 冲突 | 冲突 | 冲突 | 冲突 |

留意 `SIX` 仅与 `IS` 兼容，因为新请求必须同时兼容 `S` 和 `IX`[^11]。在把全部行锁存入内存锁表的引擎（如 SQL Server）中，行锁过多会触发**锁升级**（lock escalation）合并成表级锁以救内存，但会大幅扩大阻塞范围；PostgreSQL 则把普通行锁记在堆元组头部，表锁才进全局哈希锁表，不会因行锁过多自动升级为表锁[^12][^13]。

### 两阶段封锁及其严格变体

**两阶段封锁**（Two-Phase Locking，2PL）将单事务划分为**增长期**（只准加锁或升级，不准释放）与**收缩期**（一旦释放或降级第一把锁后只准继续释放，不准再申请新锁）[^11]。它约束的是单事务加放锁时机，与[两阶段提交（2PC）](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)无关。按各事务取到最后一把锁的**锁点**（lock point）排序即可给出等价串行序[^11]。

由于基本 2PL 在收缩期提前释放 `X` 锁仍会导致脏读与级联回滚，工程上通常采用两个强化版：**严格两阶段封锁**（Strict 2PL，所有 `X` 锁持有至 `COMMIT`/`ABORT` 释放，保证 **Strict** 调度）与**强严格两阶段封锁**（Rigorous 2PL，连同 `S` 锁全部持有至事务结束，使串行序与提交序一致）[^11]。须牢记：**这几种 2PL 变体都不排除死锁**——事务都还在增长期内互等第二把锁时依然会卡死[^11]。

### 幻读防护与 PostgreSQL 显式锁模式

#### 谓词锁、间隙锁与临键锁

行级 Strict 2PL 只能锁住已存在的行。若 `A` 扫 `WHERE status = 'pending'` 锁住仅有行 `907`，`B` 随后 `INSERT` 订单 `908` 并提交，插入时 `908` 尚无物理实体，`A` 再次查询便多出幻读行 `908`[^4][^11]。引擎主要有三种拦截方案：

1. **谓词锁**（Predicate Locking）：直接对逻辑条件 `status = 'pending'` 登记锁，写入时做谓词求交判断；逻辑完备但在线求交代价过高（PostgreSQL SSI 的 `SIReadLock` 仅作非阻塞依赖记录，见[第七篇](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照隔离的写偏差与-ssi-反依赖机制)）[^11]。
2. **索引区间锁 / 间隙锁与临键锁**：典型如 MySQL InnoDB，把锁挂到[B+ 树索引](/posts/database-internals/indexes-btree-lsm-concurrency/#b-树结构分裂合并与物理设计)叶子键及键间空隙上[^14]。**记录锁**锁已有键；**间隙锁**（Gap Lock）锁两键开区间 $(k_i, k_{i+1})$ 或首尾虚边界只拦插入，且**间隙锁之间彼此兼容**；两者组合为**临键锁**（Next-Key Lock，覆盖 $(k_{i-1}, k_i]$）。InnoDB 在 `REPEATABLE READ` 的锁定读下靠临键锁物理阻塞区间并发 `INSERT` 消除幻读[^14]。
3. **无索引退化**：过滤列没有索引时退化为扫描路径全记录加锁甚至表锁，并发急剧下降。

#### PostgreSQL 表级锁与行级显式锁

PostgreSQL 18 普通 `SELECT` 走快照读不锁行；显式协同由 8 种**表级锁**与 4 种**行级显式锁**完成[^13]。表级锁名称虽常带 `ROW`，作用对象却是**整张表**：

| 表级锁模式 | 典型语句 | 核心冲突关系 |
| --- | --- | --- |
| `ACCESS SHARE` | 普通 `SELECT` | 仅与 `ACCESS EXCLUSIVE` 冲突 |
| `ROW SHARE` | `SELECT ... FOR UPDATE` / `FOR SHARE` | 与 `EXCLUSIVE`、`ACCESS EXCLUSIVE` 冲突 |
| `ROW EXCLUSIVE` | `INSERT`、`UPDATE`、`DELETE` | 与 `SHARE` 及更强模式冲突；**彼此兼容** |
| `SHARE UPDATE EXCLUSIVE` | `VACUUM`、`ANALYZE`、`CREATE INDEX CONCURRENTLY` | 与自身及以上冲突，允许并发普通读写 |
| `SHARE` | 非并发 `CREATE INDEX` | 允许 `ACCESS SHARE`，阻塞 `ROW EXCLUSIVE` |
| `SHARE ROW EXCLUSIVE` | `CREATE TRIGGER` 等 | 仅容忍 `ACCESS SHARE` |
| `EXCLUSIVE` | 特定物化视图内部切换等 | 仅容忍 `ACCESS SHARE` |
| `ACCESS EXCLUSIVE` | `ALTER TABLE`、`DROP`、`TRUNCATE`、`VACUUM FULL` | 与**所有模式**（含普通 `SELECT`）均冲突 |

:::important[线上 DDL 等待队列阻塞普通查询]
锁管理器排队公平意味着一旦 `ALTER TABLE` 申请 `ACCESS EXCLUSIVE` 被慢查询（`ACCESS SHARE`）挡在队列里，后续到达的所有普通 `SELECT` 和 `INSERT` 都会堵在 `ALTER TABLE` 后面。线上 DDL 务必配合短 `lock_timeout` 与重试[^13][^17]。
:::

行级四种显式模式按需取最小强度[^13]：`FOR UPDATE` 阻塞其他四种行锁及所有修改；常规不改被外键引用键列的 `UPDATE` 取 `FOR NO KEY UPDATE`，它**与 `FOR KEY SHARE` 兼容**；`FOR SHARE` 允许并发 `FOR SHARE`/`FOR KEY SHARE`；`FOR KEY SHARE` 由外键参照检查自动持有，只拦 `DELETE`、改键列的 `UPDATE` 与 `FOR UPDATE`。另外，事务锁持有到事务结束或保存点回滚，允许成环并由死锁检测器拆环；而[缓冲池页面内容闩锁](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)与 B-link 树[闩锁耦合](/posts/database-internals/indexes-btree-lsm-concurrency/#索引并发控制b-link-与闩锁耦合)只在内存访问微秒间持有，靠严格有序加锁杜绝成环[^13][^15]。

## 死锁检测、预防策略与实验验证

### 等待图检测与牺牲者选择代价

把事务视作节点、有向边从等待者指向阻塞者，就构成**等待图**（Wait-For Graph，WFG）[^13][^16]。`A` 单向等 `B` 只需等 `B` 提交即可推进；只有当 `B` 放锁前也反过来等 `A`，闭合有向环出现才构成死锁。

```mermaid mobile-direction="TB" title="两笔订单上的等待环" description="A 已持有 orders:907，等待 B 持有的 orders:908；若 B 在释放 908 前又请求 907，等待图上同时存在 A→B 与 B→A 的等待边，双方都不能自行完成。"
flowchart LR
  a["A · 持有 907"] -->|请求 908| b["B · 持有 908"]
  b -->|请求 907| a
  class a,b risk
```

PostgreSQL 等待锁超过 `deadlock_timeout`（默认 `1s`）才启动环检测[^17]。**`deadlock_timeout` 是触发检测的延时门槛，不是等锁超时取消时间**；单向等待检测无环后会继续等待，需限制等待上限应配置 `lock_timeout`[^17]。

检出环后必须挑一名**牺牲者**（victim）回滚拆环，代价权衡包括年龄、持锁数及已写脏量（关系到[ARIES 撤销代价](/posts/database-internals/wal-aries-crash-recovery/#aries-恢复协议分析重做与撤销)）。为避免轻量事务反复牺牲导致**饥饿**，重试时常保留原启动时间戳；应用绝不应把“哪一方必定胜出”写进协议假设[^11][^13]。

### 时间戳预防：Wait-Die、Wound-Wait 与加锁排序

在分布式或严控尾延迟系统中，也可通过破坏[死锁四个必要条件](/posts/concurrency/deadlock-livelock-correctness/#四个必要条件)中的对称性预防成环。给定随启动单调递增的事务时间戳 $TS(T)$（越小越老），有两种经典预防策略[^11]：

| 策略 | 抢占属性 | 老事务请求年轻持有者时 | 年轻事务请求老持有者时 | 权衡与饥饿预防 |
| --- | --- | --- | --- | --- |
| **Wait-Die** | 非抢占式 | **Wait**：$T_{\text{old}}$ 阻塞等 $T_{\text{young}}$ | **Die**：$T_{\text{young}}$ 立即自杀回滚 | 年轻请求撞墙即死，重试较多但不中断已持锁者 |
| **Wound-Wait** | 抢占式 | **Wound**：$T_{\text{old}}$ 击伤并回滚 $T_{\text{young}}$ | **Wait**：$T_{\text{young}}$ 阻塞等 $T_{\text{old}}$ | 等待边单向少等老，通常比 Wait-Die 更少重启 |

两种协议都迫使等待边在时间戳上严格单调，因此永不成环；同样要求重试保留原时间戳[^11]。业务层最简单的零改动预防仍是[固定加锁顺序](/posts/concurrency/deadlock-livelock-correctness/#固定加锁顺序)：跨订单更新按 `id` 升序加锁并做好同对象短路，且须把外键检查与触发器路径纳入全局偏序[^13]。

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

PostgreSQL 18.6 的这组步骤中，两次 SELECT 都得到 `10`。B 的 UPDATE 在 A 提交后才开始，语句快照已能读到 `9`。写入旧读数算出的常量使库存停在 `9`；重置库存、改用 `SET qty = qty - 1` 重跑，库存为 `8`。这个交错没有发生更新等待。要单独观察 EPQ，可让 A 把库存从 1 扣到 0，暂缓提交；此时 B 对同一行执行带 `WHERE qty > 0` 的扣减并等待。A 提交后，B 重检新版本，不再满足条件，更新 0 行[^4][^8]。

第二组增开监控会话 `C`（自动提交），用 `lock_orders` 实测等待边、`40P01` 死锁与按序加锁[^16][^18]：

```sql
/* C */ CREATE TABLE lock_orders (id int PRIMARY KEY);
/* C */ INSERT INTO lock_orders VALUES (907), (908);
/* A */ SET application_name = 'lock_a'; SET deadlock_timeout = '15s';
/* B */ SET application_name = 'lock_b'; SET deadlock_timeout = '15s';
```

在 `C` 准备探针（可配合 `\watch 0.5` 连续采样）：

```sql
PREPARE wait_edges AS
SELECT a.application_name AS waiter, b.application_name AS blocker,
       l.locktype, l.mode, l.granted
FROM pg_locks AS l
JOIN pg_stat_activity AS a USING (pid)
CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS p(blocker_pid)
JOIN pg_stat_activity AS b ON b.pid = p.blocker_pid
WHERE NOT l.granted AND a.application_name IN ('lock_a', 'lock_b')
ORDER BY waiter;
```

按注释切回窗口交错执行（`A` 在第 3 行阻塞等待）：

```sql
/* A */ BEGIN; SELECT id FROM lock_orders WHERE id = 907 FOR UPDATE;
/* B */ BEGIN; SELECT id FROM lock_orders WHERE id = 908 FOR UPDATE;
/* A */ SELECT id FROM lock_orders WHERE id = 908 FOR UPDATE;
/* C */ EXECUTE wait_edges;
/* B */ SELECT id FROM lock_orders WHERE id = 907 FOR UPDATE;
/* C */ EXECUTE wait_edges;
```

PostgreSQL 18.6 实测首次采样仅见 `lock_a → lock_b`；`B` 请求 `907` 后同时见到 `lock_a → lock_b` 与 `lock_b → lock_a`，锁项均表现为 `transactionid | ShareLock | f`[^16]。超过 `15s` 后 `A` 报错 `ERROR: deadlock detected`（`\echo :SQLSTATE` 得 `40P01`），`B` 继续执行。双方 `ROLLBACK;` 后统一改为先拿 `907` 再拿 `908`：

```sql
/* A */ BEGIN; SELECT id FROM lock_orders WHERE id = 907 FOR UPDATE;
/* B */ BEGIN; SELECT id FROM lock_orders WHERE id = 907 FOR UPDATE;
/* A */ SELECT id FROM lock_orders WHERE id = 908 FOR UPDATE;
/* C */ EXECUTE wait_edges;
/* A */ ROLLBACK;
/* B */ SELECT id FROM lock_orders WHERE id = 908 FOR UPDATE; ROLLBACK;
```

这次 `C` 全程只见单向边 `lock_b → lock_a`，`A` 顺利取 `908` 并放锁后，`B` 依次拿到 `907`、`908`，全程无 `40P01`。

:::caution[只在本地测试库隔离实验，勿省略完整事务重试]
实验仅在本地一次性测试库执行，结束后退出会话并销毁测试库，勿将 `deadlock_timeout = '15s'` 带入生产。捕获 `40P01` 或 `40001` 时须先 `ROLLBACK`，再从 `BEGIN` 重读并重算整笔事务，不能重发先前算出的字面量[^9][^13]。
:::

### 实验二：Python 锁管理器、Wait-Die/Wound-Wait 与一致加锁顺序

下面使用 Python 标准库的 `threading` 与 `Barrier` 实现严格两阶段锁管理器，复现：(1) WFG 三色 DFS 死锁检测与按最大时间戳挑牺牲者；(2) Wait-Die 与 Wound-Wait 抢占路径；(3) 统一按资源升序加锁的零死锁库存转账。

```python title="lock_manager_sim.py"
import threading
from collections import defaultdict


class TxnAborted(Exception):
    pass


class LockManager:
    """Strict 2PL lock manager with WFG detection, Wait-Die, and Wound-Wait."""

    def __init__(self, policy: str = "detect") -> None:
        self.policy = policy  # "detect" | "wait_die" | "wound_wait"
        self.latch = threading.Lock()
        self.cv = threading.Condition(self.latch)
        self.granted: dict[str, dict[str, str]] = defaultdict(dict)
        self.waiters: dict[str, list[tuple[str, str]]] = defaultdict(list)
        self.ts: dict[str, int] = {}
        self.abort_reason: dict[str, str] = {}
        self.held_by: dict[str, list[str]] = defaultdict(list)

    def begin(self, txn: str, ts: int) -> None:
        with self.latch:
            self.ts[txn] = ts
            self.abort_reason.pop(txn, None)

    @staticmethod
    def _compat(m1: str, m2: str) -> bool:
        return m1 == "S" and m2 == "S"

    def _conflicts(self, res: str, txn: str, mode: str) -> list[str]:
        return [h for h, hm in self.granted[res].items() if h != txn and not self._compat(hm, mode)]

    def _can_grant(self, res: str, txn: str, mode: str) -> bool:
        if self._conflicts(res, txn, mode):
            return False
        # FIFO queue order stops subsequent S readers from starving a waiting X writer.
        for wt, wm in self.waiters[res]:
            if wt == txn:
                break
            if not self._compat(wm, mode):
                return False
        return True

    def detect_deadlock(self) -> tuple[list[str], str] | None:
        with self.latch:
            graph: dict[str, set[str]] = defaultdict(set)
            for res, q in self.waiters.items():
                for wt, wm in q:
                    graph[wt].update(self._conflicts(res, wt, wm))
            color: dict[str, int] = {}
            path: list[str] = []

            def dfs(u: str) -> list[str] | None:
                color[u] = 1
                path.append(u)
                for v in sorted(graph.get(u, ())):
                    if color.get(v, 0) == 1:
                        return path[path.index(v) :]
                    if color.get(v, 0) == 0 and (cyc := dfs(v)) is not None:
                        return cyc
                path.pop()
                color[u] = 2
                return None

            for node in sorted(graph):
                if color.get(node, 0) == 0 and (cyc := dfs(node)) is not None:
                    victim = max(cyc, key=lambda t: self.ts[t])
                    self.abort_reason[victim] = f"WFG cycle ({' -> '.join(cyc)} -> {cyc[0]})"
                    self.cv.notify_all()
                    return cyc, victim
            return None

    def wait_until_waiting(self, txn: str, res: str) -> None:
        with self.latch:
            while not any(w == txn for w, _ in self.waiters[res]) and txn not in self.abort_reason:
                self.cv.wait()

    def acquire(self, txn: str, res: str, mode: str = "X") -> bool:
        with self.latch:
            if txn in self.abort_reason:
                raise TxnAborted(self.abort_reason[txn])
            blockers = self._conflicts(res, txn, mode)
            if blockers and self.policy == "wait_die":
                if any(self.ts[txn] > self.ts[b] for b in blockers):
                    self.abort_reason[txn] = f"wait-die: younger ts={self.ts[txn]} died against {blockers}"
                    raise TxnAborted(self.abort_reason[txn])
            if blockers and self.policy == "wound_wait":
                wounded = [b for b in blockers if self.ts[txn] < self.ts[b]]
                for b in wounded:
                    self.abort_reason[b] = f"wound-wait: wounded by {txn} (ts={self.ts[txn]})"
                if wounded:
                    self.cv.notify_all()

            entry = (txn, mode)
            self.waiters[res].append(entry)
            self.cv.notify_all()
            waited = False
            try:
                while not self._can_grant(res, txn, mode):
                    if txn in self.abort_reason:
                        raise TxnAborted(self.abort_reason[txn])
                    waited = True
                    self.cv.wait()
                self.granted[res][txn] = mode
                if res not in self.held_by[txn]:
                    self.held_by[txn].append(res)
                return waited
            finally:
                if entry in self.waiters[res]:
                    self.waiters[res].remove(entry)
                self.cv.notify_all()

    def release_all(self, txn: str) -> None:
        with self.latch:
            for res in self.held_by.pop(txn, []):
                self.granted[res].pop(txn, None)
            self.cv.notify_all()


def run_wfg_detection() -> None:
    lm, gate = LockManager("detect"), threading.Barrier(2)
    events, mu = [], threading.Lock()

    def log(msg: str) -> None:
        with mu:
            events.append(msg)

    def worker(txn: str, ts: int, r1: str, r2: str) -> None:
        lm.begin(txn, ts)
        try:
            lm.acquire(txn, r1, "X")
            log(f"{txn} holds {r1}")
            gate.wait()
            waited = lm.acquire(txn, r2, "X")
            log(f"{txn} acquired {r2} (waited={waited}) -> COMMIT")
        except TxnAborted as err:
            log(f"{txn} ABORT: {err}")
        finally:
            lm.release_all(txn)

    t1 = threading.Thread(target=worker, args=("T1", 1, "orders:907", "orders:908"))
    t2 = threading.Thread(target=worker, args=("T2", 2, "orders:908", "orders:907"))
    t1.start()
    t2.start()
    lm.wait_until_waiting("T1", "orders:908")
    lm.wait_until_waiting("T2", "orders:907")
    cyc, victim = lm.detect_deadlock() or ([], "")
    t1.join()
    t2.join()
    print(f"[1] Strict 2PL + WFG Detection: cycle={' -> '.join(cyc)} -> {cyc[0]}, victim={victim}")
    for line in events:
        print(f"  {line}")


def run_prevention(policy: str) -> None:
    lm, gate = LockManager(policy), threading.Barrier(2)
    events, mu = [], threading.Lock()

    def log(msg: str) -> None:
        with mu:
            events.append(msg)

    def worker(txn: str, ts: int, r1: str, r2: str, wait_peer: str | None) -> None:
        lm.begin(txn, ts)
        try:
            lm.acquire(txn, r1, "X")
            log(f"{txn} (ts={ts}) holds {r1}")
            gate.wait()
            if wait_peer:
                lm.wait_until_waiting(wait_peer, r1)
            log(f"{txn} requests {r2}")
            waited = lm.acquire(txn, r2, "X")
            log(f"{txn} acquired {r2} (waited={waited}) -> COMMIT")
        except TxnAborted as err:
            log(f"{txn} ABORT: {err}")
        finally:
            lm.release_all(txn)

    t1 = threading.Thread(
        target=worker, args=("T_old", 1, "orders:907", "orders:908", "T_young" if policy == "wound_wait" else None)
    )
    t2 = threading.Thread(
        target=worker, args=("T_young", 2, "orders:908", "orders:907", "T_old" if policy == "wait_die" else None)
    )
    t1.start()
    t2.start()
    t1.join()
    t2.join()
    print(f"[2] Prevention ({policy}):")
    for line in events:
        print(f"  {line}")


def run_ordered() -> None:
    lm, gate = LockManager("detect"), threading.Barrier(2)
    stock = {"orders:907": 10, "orders:908": 10}
    commits: list[str] = []

    def transfer(txn: str, ts: int, src: str, dst: str, qty: int) -> None:
        lm.begin(txn, ts)
        gate.wait()
        try:
            for res in sorted((src, dst)):
                lm.acquire(txn, res, "X")
            stock[src] -= qty
            stock[dst] += qty
            commits.append(txn)
        finally:
            lm.release_all(txn)

    t1 = threading.Thread(target=transfer, args=("T1", 1, "orders:907", "orders:908", 3))
    t2 = threading.Thread(target=transfer, args=("T2", 2, "orders:908", "orders:907", 1))
    t1.start()
    t2.start()
    t1.join()
    t2.join()
    assert stock == {"orders:907": 8, "orders:908": 12}
    print(f"[3] Ordered Locking: committed={sorted(commits)}, stock={stock}, total={sum(stock.values())}")


if __name__ == "__main__":
    run_wfg_detection()
    run_prevention("wait_die")
    run_prevention("wound_wait")
    run_ordered()
```

下面是一组运行结果。环检测、抢占裁决与库存总量由断言核对，线程在 `Barrier` 前获取第一把锁的先后顺序随调度而定。

```text
[1] Strict 2PL + WFG Detection: cycle=T1 -> T2 -> T1, victim=T2
  T1 holds orders:907
  T2 holds orders:908
  T2 ABORT: WFG cycle (T1 -> T2 -> T1)
  T1 acquired orders:908 (waited=True) -> COMMIT
[2] Prevention (wait_die):
  T_old (ts=1) holds orders:907
  T_young (ts=2) holds orders:908
  T_old requests orders:908
  T_young requests orders:907
  T_young ABORT: wait-die: younger ts=2 died against ['T_old']
  T_old acquired orders:908 (waited=True) -> COMMIT
[2] Prevention (wound_wait):
  T_old (ts=1) holds orders:907
  T_young (ts=2) holds orders:908
  T_young requests orders:907
  T_old requests orders:908
  T_young ABORT: wound-wait: wounded by T_old (ts=1)
  T_old acquired orders:908 (waited=True) -> COMMIT
[3] Ordered Locking: committed=['T1', 'T2'], stock={'orders:907': 8, 'orders:908': 12}, total=20
```

`Wait-Die` 里老事务等待、年轻请求撞墙自杀；`Wound-Wait` 里年轻事务等待时被赶来的老事务唤醒击伤释放资源；一致排序则在零回滚下保证库存守恒 `20`。

## 总结

- **冲突可串行化**靠优先图无环保障结果等价于某种串行顺序，**严格调度**则杜绝读写与覆盖未提交数据，简化回滚并避免级联中止。
- ANSI SQL 四级标准遗漏了脏写、丢失更新与快照写偏差；PostgreSQL 的 `READ COMMITTED` 提供语句快照加 `EPQ` 重算，`REPEATABLE READ` 与 `SERIALIZABLE` 在违背协议时抛出 `40001`。
- 锁管理器可以用短持闩锁保护元数据；示例用 FIFO 队列避免写者被后来读者反复插队；多粒度 `IS`/`IX`/`S`/`SIX`/`X` 与 Strict 2PL 保证严格调度，但仍不排除死锁。
- 幻读需借助索引间隙/临键锁或非阻塞谓词追踪来防护；事务级逻辑锁与页面内存内容闩锁在持有周期、存储位置与死锁规则上截然不同。
- 死锁可通过 WFG 检环挑低代价牺牲者，或通过 Wait-Die、Wound-Wait 及一致加锁顺序从结构上预防成环。

悲观锁的代价在于读写阻塞与锁表争用。如果希望普通读者永不阻塞写者，同时又能防住互不相交写入导致的写偏差，下一篇[《数据库内核（七）：MVCC 可见性、快照隔离与 SSI》](/posts/database-internals/mvcc-snapshot-isolation-ssi/)将进入多版本并发控制的世界。

## 延伸阅读

- Jim Gray & Andreas Reuter, *Transaction Processing: Concepts and Techniques*（Morgan Kaufmann, 1993）——系统化梳理锁管理器实现、多粒度封锁与严格调度证明的经典工程专著。
- Avi Silberschatz, Henry F. Korth, S. Sudarshan, [Database System Concepts, 7th ed., Ch. 17–18](https://db-book.com/slides-dir/index.html)——覆盖优先图、视图可串行化及时间戳协议的完整理论推导。
- 本站姊妹篇[《并发编程（四）：死锁、活锁与并发程序的正确性》](/posts/concurrency/deadlock-livelock-correctness/)——从线程原语、Coffman 四条件与 `loom` 状态空间检查对照并发正确性。

[^1]: [PostgreSQL 18, Transactions](https://www.postgresql.org/docs/18/tutorial-transactions.html)——用转账案例界定原子提交、回滚及提交前中间状态对外部不可见的事务边界。

[^2]: [PostgreSQL 18, UPDATE](https://www.postgresql.org/docs/18/sql-update.html)——定义 `UPDATE` 赋值求值顺序、返回受影响行数及匹配零行不构成错误的 SQL 语义。

[^3]: [PostgreSQL 18, Constraints](https://www.postgresql.org/docs/18/ddl-constraints.html)——说明 `CHECK` 与 `UNIQUE` 约束边界，指出单行检查约束并非跨行不变量的通用替代。

[^4]: [PostgreSQL 18, Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)——对照 ANSI 标准与 PostgreSQL 18 各隔离级别在快照、`UPDATE` 重算及序列化失败上的实际行为。

[^5]: [PostgreSQL 18, Asynchronous Commit](https://www.postgresql.org/docs/18/wal-async-commit.html)——界定本地同步提交、WAL 刷盘与异步提交在崩溃模型下的持久性差异。

[^6]: Avi Silberschatz 等，[Database System Concepts, Ch. 17 Slides](https://db-book.com/slides-dir/PDF-dir/ch17.pdf)与 [CMU 15-445/645, Concurrency Control Theory](https://15445.courses.cs.cmu.edu/fall2025/notes/17-concurrencycontrol.pdf)——定义调度、冲突等价、优先图判环、视图可串行化 NP-completeness 及可恢复/无级联/严格调度层级。

[^7]: Hal Berenson 等，[A Critique of ANSI SQL Isolation Levels](https://www.microsoft.com/en-us/research/publication/a-critique-of-ansi-sql-isolation-levels/)（SIGMOD 1995）——揭示 ANSI SQL 在脏写、丢失更新与快照写偏差上的歧义与遗漏。

[^8]: PostgreSQL 18 源码文档，[Executor README (`EvalPlanQual`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/executor/README)——解释 `READ COMMITTED` 下并发更新阻塞后通过 `EvalPlanQual` 基于最新已提交元组重估谓词与连接条件的执行流程。

[^9]: [PostgreSQL 18, Serialization Failure Handling](https://www.postgresql.org/docs/18/mvcc-serialization-failure-handling.html)——规定收到 `40001` 时应用须回滚并从头重试包括初始读取在内的整笔事务逻辑。

[^10]: [CMU 15-445/645, Timestamp Ordering Concurrency Control](https://15445.courses.cs.cmu.edu/fall2025/notes/19-timestampordering.pdf)——对比乐观并发控制（OCC）三阶段与基本时间戳排序（T/O）及 Thomas Write Rule 的无锁冲突处理与重启开销。

[^11]: [CMU 15-445/645, Two-Phase Locking](https://15445.courses.cs.cmu.edu/fall2025/notes/18-twophaselocking.pdf)——给出锁管理器队列、2PL/Strict 2PL/Rigorous 2PL、多粒度 `IS`/`IX`/`S`/`SIX`/`X` 矩阵、Wait-Die 与 Wound-Wait 规则。

[^12]: PostgreSQL 18 源码文档，[Lock Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/lmgr/README)——说明共享内存锁哈希表、分区 `LWLock` 保护及行锁存放在元组头而非全局锁表中的架构。

[^13]: [PostgreSQL 18, Explicit Locking](https://www.postgresql.org/docs/18/explicit-locking.html)——列出表级 8 种与行级 4 种显式锁冲突矩阵、保存点回滚释放语义、牺牲者不可预设原则与加锁顺序建议。

[^14]: [MySQL 8.4 Reference Manual, InnoDB Locking](https://dev.mysql.com/doc/refman/8.4/en/innodb-locking.html)——定义 InnoDB 记录锁、间隙锁与临键锁及其在 `REPEATABLE READ` 下防幻读与间隙锁彼此兼容的规则。

[^15]: PostgreSQL 18 源码文档，[Buffer Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/buffer/README)——区分保护缓冲页内存结构的短暂内容闩锁与事务级逻辑锁。

[^16]: [PostgreSQL 18, `pg_locks`](https://www.postgresql.org/docs/18/view-pg-locks.html)——定义锁目标、`mode`、`granted` 及行锁等待体现为等待持锁者 `transactionid` 结束的原因。

[^17]: [PostgreSQL 18, Lock Management](https://www.postgresql.org/docs/18/runtime-config-locks.html)与 [Client Connection Defaults](https://www.postgresql.org/docs/18/runtime-config-client.html)——界定 `deadlock_timeout`（检测触发延时）与 `lock_timeout`（等锁取消门槛）语义。

[^18]: [PostgreSQL 18, System Information Functions](https://www.postgresql.org/docs/18/functions-info.html)——说明 `pg_blocking_pids()` 返回阻塞指定会话的持锁者及队列前端冲突请求 PID。
