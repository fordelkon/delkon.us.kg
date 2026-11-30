---
title: "数据库内核（七）：MVCC 可见性、快照隔离与 SSI"
description: "拆解 PostgreSQL 追加版本链、HOT 更新与 InnoDB 回滚日志的存储权衡，推导 (xmin, xmax, xip_list) 可见性公式与 VACUUM 冻结回卷机制，并通过 PostgreSQL 18 实验与 Python SSI 模拟器验证写偏差与反依赖检测。"
publishDate: "2027-01-13T12:00:00+08:00"
tags: ["database", "concurrency", "python"]
---

财务正在对订单 `42` 做月结核对。她第一次查到状态是 `pending`，收银员随即把它改成 `paid` 并提交。财务在 PostgreSQL 的 `REPEATABLE READ` 事务里再查一次，看到的仍然是 `pending`；而收银员窗口里明明已经是 `paid`。两边连着同一台主库，也没走应用缓存。要解释同一时刻存在两个合法答案，必须把「逻辑订单」和「物理元组版本」拆开。

上一篇[《数据库内核（六）：事务隔离、锁管理与死锁处理》](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)用强严格两阶段封锁建立可串行化，代价是读写相互阻塞。**多版本并发控制**（Multiversion Concurrency Control，MVCC）为同一逻辑行保留多个物理版本：写者写入新版时保留旧版，读者凭快照时间边界挑选可见版本，使普通快照读可与同一行的更新并行[^1][^2]。本篇从版本存储布局出发，沿快照结构、膨胀与 XID 回卷一路走到**可串行化快照隔离**（SSI），并用 PostgreSQL 18 实验与 Python 模拟器验证。

## MVCC 存储模型：追加版本链与回滚日志

### 为什么 MVCC 能让读写互不阻塞

在纯悲观封锁引擎里，长报表只要拿着表的 `S` 锁，并发更新订单就必须排队。MVCC 打破了“一行在磁盘上只有一份字节”的假设：当事务 `U` 更新订单 `42` 时，`pending` 与 `paid` 会在一段时间内并存。读事务在起点领取**快照**，直接过滤掉自身开始之后才提交的新版，无需向锁表申请读锁；写者也不用等长报表退出再改行[^1][^2]。

不过“读写互不阻塞”不等于“写写不阻塞”：两个写者同时修改同一行时，仍需借助行写锁或先提交者胜规则串行化版本链[^2][^3]。管理版本链的两极存储设计分别是**追加存储**与**原地更新加回滚日志**[^1]。

### 追加版本链（O2N/N2O）与 PostgreSQL HOT 更新

追加写入把所有历史版本直接存入同一张堆表，链指针有两种组织方向：**从旧到新**（Oldest-to-Newest，**O2N**，链头指向最老版本并前向走到新版）与**从新到旧**（Newest-to-Oldest，**N2O**，链头指向最新版并逆向走到旧版）[^1]。PostgreSQL 18 采用**追加存储且按 `t_ctid` 前向串联的 O2N 版本链**：系统列 `ctid` 标明当前版本的物理`(块号, 槽位号)`——正是[槽位页与堆元组布局](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)中的物理地址——每次 `UPDATE` 都会写出新版本并改变 `ctid`，因此业务表切忌把 `ctid` 当永久行标识[^4][^5]。

常规更新把旧版 `xmax` 与新版 `xmin` 设为更新者 XID，并让旧版 `t_ctid` 指向新版[^4][^5]。痛点在于**索引放大**：若表上有 5 个索引，哪怕只改一个未建索引的状态列，只要堆位置变了，非 HOT 更新就得把新 `ctid` 插进全部 5 棵索引树[^6]。为此 PostgreSQL 引入了**仅堆更新**（Heap-Only Tuple，HOT）[^6]：若变更的列均未被常规索引引用，且新版本能放进同一堆页，常规索引便可继续指向原链头槽位（PostgreSQL 18 的 BRIN 等汇总索引不妨碍 HOT，但自身可能需要更新），页内通过 `t_ctid` 与 `HEAP_HOT_UPDATED`/`HEAP_ONLY_TUPLE` 前向串联；当旧版不再被任何快照需要时，页内 **HOT 剪枝**即可在普通读写顺手经过时回收死空间，无需等待全表 `VACUUM`[^6]。

### 原地更新加回滚日志（N2O）：InnoDB 对照与权衡

MySQL InnoDB 采取相反极端的**原地更新加回滚日志**（Rollback Segment / Undo Log，**N2O** 链向）[^1][^7]。聚簇索引叶子页原地保留行数据的**最新版本**，行头携带 `DB_TRX_ID` 与 `DB_ROLL_PTR`；写者先把改前差值写入 Undo 段再原地覆盖，老快照读者则顺着 `DB_ROLL_PTR` 从新到旧逐步重构历史行[^7]。

这对**二级索引**有重要影响：InnoDB 二级索引叶子只存 `(索引键, 主键值)`，不保存每行的历史事务版本，只在索引页头记一个 `PAGE_MAX_TRX_ID`[^7]。一旦读者扫过最近刚被改写过的二级索引页（`PAGE_MAX_TRX_ID` 越过快照活跃下界），就无法单凭二级索引页确认可见性，必须回表查找聚簇索引并沿 Undo 链重构判定，使本可走覆盖索引的查询重新触发回表[^7]。

| 对比维度 | 追加版本链（PostgreSQL O2N / HOT） | 原地更新 + Undo 日志（InnoDB N2O） |
| --- | --- | --- |
| **物理写入位置** | 每次更新向堆页追加完整新版本 | 最新版原地覆盖聚簇索引，旧差值进 Undo 段 |
| **热数据与历史读取** | 非 HOT 直接查最新堆位置；HOT 需沿页内链前向走 | 热读直接命中聚簇索引原地；历史快照须逆向重构 Undo 链 |
| **索引放大与维护** | 非 HOT 须更新所有索引；HOT 免改索引 | 不改索引列时所有二级索引不动；`PAGE_MAX_TRX_ID` 可迫使覆盖扫描回表 |
| **事务回滚代价** | **极快**（$O(1)$）：标为中止即可，旧版本仍在堆中 | **较重**：必须沿 Undo 链逆向还原已覆盖的页内数据 |
| **空间回收机制** | 页内剪枝 + 后台 `VACUUM` 清理死堆行与死索引项 | 后台 `purge` 线程在老视图消亡后回收 Undo 段与删除标记 |

## 快照结构与元组可见性判定

### pg_snapshot 结构与 XID 可见性不等式

分配 **事务 ID**（XID）的顺序不等于提交顺序：早开的长事务 `12` 可能还在运行，晚开的短事务 `13` 却早已提交[^8]。PostgreSQL 用 `pg_snapshot`（`(xmin, xmax, xip_list)`）精确切出可见界线[^8]：

- **`xmin`**：取快照时仍活跃的最小 XID；所有 $< \text{xmin}$ 的事务必定已经结束。
- **`xmax`**：取快照时已完成的最高事务 ID 加一。所有 $x\ge \text{xmax}$ 的事务在当时均未完成，对这个快照不可见；其中可以包括已经分配了 XID、仍在执行的事务[^8]。
- **`xip_list`**：区间 $[\text{xmin}, \text{xmax})$ 内取快照瞬间仍未结束的活跃事务列表。

对另一个由 `pg_xact` 确认为已提交的事务 $x$，它对快照 $S = (\text{xmin}, \text{xmax}, \text{xip})$ 可见当且仅当[^8][^9]：

$$
\text{CommittedVisible}(x, S) \iff \text{Committed}(x) \land \Big(x < S.\text{xmin} \;\lor\; \big(x < S.\text{xmax} \land x \notin S.\text{xip}\big)\Big)
$$

也就是说，取快照时落入 `xip_list` 里的并发事务即使一毫秒后提交，对当前快照依然不可见。

### 元组头 xmin、xmax、CLOG 与 Hint Bits

堆元组头部 `HeapTupleHeaderData` 携带以下关键可见性字段[^4][^5]：

- **`t_xmin` / `t_xmax`**：分别记录插入者 XID 与试图更新/删除/加锁该版本的 XID（`0` 表示无）。**非零 `xmax` 绝不等于该行已死**：若 `t_infomask` 置位 `HEAP_XMAX_LOCK_ONLY` 说明只是行锁；置位 `HEAP_XMAX_IS_MULTI` 表示成员及其模式须查 MultiXact；其中可以有多个锁持有者，也可能包含更新者，`xmax` 存的是 **`MultiXactId`**；此外 `xmax` 事务本身还可能已回滚[^5]。
- **命令序号**（Command ID，`t_cid`）：事务内命令序号 `cmin`/`cmax`。本事务先前语句写入且未删除（`cmin < current_cid` 且非本句之前自删）的元组对后续语句可见，同时防止同一语句扫描到自己刚插入的新行[^9]。
- **CLOG**（`pg_xact`）与**提示位**（hint bits）：提交日志 `pg_xact` 用每事务 2 比特记录提交/中止状态；首个读到该结果的进程顺手把结果缓存在元组头 `t_infomask` 的提示位上，免去后续读者重复查 CLOG[^5][^9]。因此纯 `SELECT` 首次扫表也可能标脏缓冲页，开启 `wal_log_hints` 或校验和后甚至产生全页写 WAL[^9][^10]。

### 语句快照、事务快照与版本生命周期

对照[第六篇的隔离级别定义](/posts/database-internals/transactions-isolation-anomalies/#并发异常谱系与隔离级别对照)，`READ COMMITTED` 每条语句各取新快照，而 `REPEATABLE READ` 与 `SERIALIZABLE` 在第一条查询或修改语句（不是 `BEGIN` 时刻）固定整个事务的快照[^2]。下图串联订单 `42` 从插入 `I`、同页 HOT 更新 `U`、删除 `D` 到三份快照判定及回收的完整生命周期：

```mermaid title="同一订单在三个快照中是否可见" description="索引从原槽位进入同页 HOT 版本链。S1、S2、S3 分别取自插入、更新、删除提交之后。删除提交后，仍需等旧快照不再需要相应版本，VACUUM 才能清理。"
flowchart TB
 idx["索引指向订单 42<br/>原槽位 (0,1)"] --> v1["v1 · pending<br/>xmin=I，xmax=U"]
 v1 -.-> s1["S1 看见 v1<br/>U 尚未提交"]
 v1 -->|同页 HOT 更新| v2["v2 · paid<br/>xmin=U，xmax=D"]
 v2 -.-> s2["S2 看见 v2<br/>D 尚未提交"]
 v2 -->|删除提交| gone["S3 查无此行"]
 gone -->|清理边界越过 D| clean["VACUUM 清理死版本<br/>页内空间可复用"]
 class idx resource
 class s1,s2,gone result
 class v1,v2 state
```

按图追踪 `U` 更新过程中的快照 `S1`：当 `U` 已写出 `v2` 但尚未提交时，`v1` 的 `xmin=I` 对 `S1` 可见而 `xmax=U` 不可见，`v2` 的 `xmin=U` 也不可见，因此 `S1` 依然只读出 `v1`，既不漏单也不重复计数[^2]。

## VACUUM、空间膨胀与事务 ID 回卷

### 清理边界 OldestXmin 与快照保留代价

旧版本不能在写者提交时立即物理抹除，必须等到全实例再无任何快照可能看到它之后才能安全清理。PostgreSQL 计算的全局**清理边界**（`OldestXmin`）取以下保留者的最小 XID[^11][^12]：活跃事务与打开的快照（含 `idle in transaction` 空闲连接）、`pg_prepared_xacts` 预备事务、开启 `hot_standby_feedback` 的物理备库以及所有活跃/失联**复制槽**（replication slots）[^11][^12]。任意一个忘记提交的测试会话或孤立复制槽把 `OldestXmin` 钉住，都会使后续百万次更新留下的死版本全部滞留堆与索引中，引发严重**空间膨胀**（bloat）。

### 页内剪枝、VACUUM 与在线重建

工程上必须区分三类清理的锁粒度、索引处理与文件体积行为[^6][^11][^13]：

| 清理方式 | 持有表锁 | 二级索引处理 | 空间去向与适用条件 |
| --- | --- | --- | --- |
| **页内剪枝**（Page Pruning） | 短暂页排他闩锁 | 仅清理页内死 HOT 链，将原死槽标为 `LP_DEAD`，**不扫索引树** | 立即可供**同一堆页**内新写复用 |
| **标准 `VACUUM` / `autovacuum`** | `SHARE UPDATE EXCLUSIVE`（不挡普通读写） | 批量删除指向死元组的索引条目 | 登记进[空闲空间映射（FSM）](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)供本表复用；**仅截断末尾全空页，通常不缩文件体积** |
| **`VACUUM FULL`** | **`ACCESS EXCLUSIVE`**（阻塞全表读写） | 全量重建新堆文件与所有索引，彻底消除膨胀 | **归还空间给操作系统**（需保留约一倍额外磁盘空间） |

常规 `VACUUM` 还会更新**可见性映射**（Visibility Map，VM）：将全部元组对所有人可见的页标为 `all-visible`（全冻结时再标 `all-frozen`）[^14]。后续 `VACUUM` 直接跳过 `all-visible` 页，同时这枚位图也是[只读索引扫描（Index-Only Scan）](/posts/database-internals/indexes-btree-lsm-concurrency/#索引组织分类与访问路径选择)免回表核查堆可见性的核心凭证[^14]。

### 32 位事务 ID 回卷与冻结（FREEZE）

PostgreSQL 元组头的 `xmin`/`xmax` 仅占 32 位无符号整数（保留 `0=Invalid`、`1=Bootstrap`、`2=Frozen`），采用**模 $2^{32}$ 半空间算术**判断先后：前方约 $2^{31}$（21 亿）个 XID 算“未来”，后方约 $2^{31}$ 个算“过去”[^11]。若放任历史元组不加处理，当新事务越过 $2^{31}$ 步来到圆环对侧时，旧 `xmin` 会落入“未来半区”，导致已提交的历史数据在所有新查询面前凭空消失——这就是**事务 ID 回卷**（XID Wraparound）[^11]。

因此 `VACUUM` 在元组年龄跨过 `vacuum_freeze_min_age`（默认 5000 万）时执行**冻结**（freezing）：保留原始 `xmin` 供排查的同时，在 `t_infomask` 同时置位 `HEAP_XMIN_COMMITTED | HEAP_XMIN_INVALID`（`HEAP_XMIN_FROZEN`），向一切后续读者宣告该版本自太古即已提交[^5][^11]。各表最老未冻结普通 XID 记于 `pg_class.relfrozenxid`；当其年龄逼近 `autovacuum_freeze_max_age`（默认 2 亿）时，即使表禁用了自动清理，内核仍会强制触发抗回卷 `autovacuum`[^11]。

:::warning[长事务、孤立预备事务与失效复制槽的组合风险]
冻结边界同样受 `OldestXmin`（及多事务冻结边界）约束。若一条僵死的长事务或废弃复制槽长期阻碍推进，PostgreSQL 在距离真实回卷仅剩 300 万个事务时会直接拒绝一切写入并报 `ERROR: database is not accepting commands to avoid wraparound data loss`，须在单用户模式下人工清理才能恢复写入[^11]。生产库务必设置 `idle_in_transaction_session_timeout` 并监控复制槽延迟。
:::

## 快照隔离的写偏差与 SSI 反依赖机制

### 快照隔离（SI）、First-Committer-Wins 与写偏差

事务级快照外加**先提交者胜**（First-Committer-Wins，FCW；PostgreSQL `REPEATABLE READ` 实现为并发写同一行等待，先提交后向后者抛 `40001`）构成**快照隔离**（Snapshot Isolation，SI）[^2][^3]。SI 能阻止脏读、脏写、不可重复读、读偏差、丢失更新与快照下幻读，却依然**不是可串行化**。

沿用“订单队列至少一人在线”的排班场景[^15]：`roster` 表 `id=1` 与 `2` 初始均在线。甲与乙同时读到在线数为 `2`，于是甲只更新 `id=1` 下线，乙只更新 `id=2` 下线。双方改写互不相交的行，FCW 完全放行，最终双双提交导致无人值班——这正是**写偏差**（Write Skew）[^2][^3][^15]。在 PostgreSQL REPEATABLE READ 下，两个事务即使用 `SELECT ... FOR UPDATE` 锁同一行，只要保护行没有被更新，等待者获得锁后仍可沿用旧快照，看到 2 人并让第二个人下线。要物化写冲突，让两者先实际更新同一保护行的版本号，再判断人数；遇到 `40001` 时从事务开头重试。也可改用下文的 SERIALIZABLE。共享保护行会降低并发度，涉及动态分组时还要保证不同写者选择同一受保护范围。

### rw-反依赖与 Cahill / Ports-Grittner 危险结构

分析串行化必须引入三类依赖边[^16][^17]：写写依赖 $T_1 \xrightarrow{ww} T_2$、写读依赖 $T_1 \xrightarrow{wr} T_2$（$T_2$ 读取 $T_1$ 写入的版本），以及最关键的**读写反依赖**（rw-antidependency）$T_1 \xrightarrow{rw} T_2$——它表示 $T_1$ 读到了某行的旧版，而 $T_2$ 创建了 $T_1$ 快照看不见的新版，逻辑上要求 $T_1 \prec T_2$[^16][^17]。

Fekete 等人（ACM TODS 2005）证明：**在 SI 下，任何违背可串行化的依赖环必定包含至少两条连续的 `rw`-反依赖边** $T_1 \xrightarrow{rw} T_2 \xrightarrow{rw} T_3$（两事务环里 $T_3 = T_1$）[^16]。Cahill 等人据此提出在线追踪两跳连续 `rw` 边（即**危险结构** Dangerous Structure）的 SSI 算法；Ports 与 Grittner 在落地到 PostgreSQL（VLDB 2012）时进一步证明：**在任意 SI 环路中，必存在至少一组危险结构 $T_1 \xrightarrow{rw} T_2 \xrightarrow{rw} T_3$，使得 $T_3$ 是其中最先提交的事务**[^17][^18]。这让内核无需遍历整张序列化图找任意长度的环，只需盯住“入边 + 指向已提交事务的出边”即可。

```mermaid title="双值班员写偏差中的 rw-反依赖闭环与 SSI 中止" description="A 与 B 取同一快照并分别读取两行（获得非阻塞 SIReadLock），读到在线人数均为 2。A 更新 id=1 后产生 B→A 的 rw 反依赖；B 更新 id=2 后产生 A→B 的 rw 反依赖。A 先行提交，此时 B 同时拥有入边 A→B 与指向已提交 A 的出边 B→A，满足 Ports-Grittner 危险结构，SSI 在 B 提交时抛出 40001 中止并保留 1 人在线。"
sequenceDiagram
  participant A as 会话 A (T100)
  participant DB as PostgreSQL SSI (SIReadLock)
  participant B as 会话 B (T101)
  A->>DB: BEGIN SERIALIZABLE; SELECT count(*) → 2
  B->>DB: BEGIN SERIALIZABLE; SELECT count(*) → 2
  Note over DB: 记录 A 与 B 对行 {1, 2} 的非阻塞 SIReadLock
  A->>DB: UPDATE id=1 (online=false)
  Note over DB: B 曾读旧版 row 1 → 记录 B --rw--> A
  B->>DB: UPDATE id=2 (online=false)
  Note over DB: A 曾读旧版 row 2 → 记录 A --rw--> B
  A->>DB: COMMIT → 成功 (B 尚未提交，暂不中止)
  B->>DB: COMMIT → 触发危险结构 (A --rw--> B --rw--> A，且 A 已提交)
  DB-->>B: ERROR 40001 (ROLLBACK)
```

### SIReadLock 谓词锁、锁升级误报与只读安全快照

PostgreSQL 的 `SERIALIZABLE` 使用非阻塞谓词锁 **`SIReadLock`** 捕捉 `rw` 边[^15][^17]。它不像[第六篇的 `FOR UPDATE` 行锁](/posts/database-internals/transactions-isolation-anomalies/#幻读防护与-postgresql-显式锁模式)那样阻塞写者，只记录“某事务读过哪些元组、索引页或表”，并在提交后继续保留到所有时间重叠的可串行化事务退出[^15][^17]。

两项工程边界直接决定了生产 SSI 的误报率：第一，受 `max_pred_locks_per_transaction` 等内存配额限制，`SIReadLock` 会从**元组级升级为页级乃至整张表**，顺序扫描直接挂表级 `SIReadLock`，而索引扫描会把锁挂在 B+ 树**索引叶子页**上以拦截幻读插入——这意味着缺少索引或谓词锁溢出都会显著放大无辜事务的 `40001` 保守误报[^15][^17]。第二，Fekete 还构造过三事务**只读异常**（$T_3 \xrightarrow{wr} R_{\text{ro}} \xrightarrow{rw} T_2 \xrightarrow{rw} T_3$），因此普通 `SERIALIZABLE READ ONLY` 仍需参与 `SIReadLock` 并可能中止；但若使用 `SERIALIZABLE READ ONLY DEFERRABLE`，事务会在起点阻塞等待一个不存在危险结构重叠的**安全快照**（Safe Snapshot），取得后即可零 `SIReadLock` 开销运行且**永不因 `40001` 中止**[^2][^16][^17]。

:::tip[应用必须对 40001 做整笔事务重试，并检查索引覆盖]
SSI 采用保守检测策略，哪怕不存在真写偏差也可能按 `40001` 中止。应用务必为可串行化事务包装外层重试（捕获 `40001` 后 `ROLLBACK` 并从 `BEGIN` 重读重算），同时用 `EXPLAIN` 排查顺序扫描避免触发关系级 `SIReadLock` 风暴[^2][^15][^17]。
:::

## 实验：保留快照回收与 SSI 写偏差验证

### 实验一：PostgreSQL 快照保留与 VACUUM (VERBOSE)

在新建一次性 PostgreSQL 18 测试库打开两个 `psql -X` 会话 `A`、`B`（同表所有者，默认自动提交；关掉测试表 `autovacuum` 只为对比两次手工清理，非生产建议）[^11][^19]：

```sql
-- A
CREATE TABLE orders_v (id int PRIMARY KEY, state text NOT NULL)
  WITH (autovacuum_enabled = false);
INSERT INTO orders_v VALUES (42, 'pending');
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT ctid, xmin, xmax, state FROM orders_v WHERE id = 42;
```

切换到 `B` 更新状态并独立执行 `VACUUM (VERBOSE)`（不能包进事务块）：

```sql
-- B
UPDATE orders_v SET state = 'paid' WHERE id = 42;
SELECT ctid, xmin, xmax, state FROM orders_v WHERE id = 42;
VACUUM (VERBOSE) orders_v;
```

回到 `A` 在旧快照内复读并提交，再以新事务复查并二次清理：

```sql
-- A
SELECT ctid, xmin, xmax, state FROM orders_v WHERE id = 42;
COMMIT;
SELECT ctid, xmin, xmax, state FROM orders_v WHERE id = 42;
VACUUM (VERBOSE) orders_v;
```

在 PostgreSQL 18.6 的一次实验中，`A` 三次状态依次为 `pending`、`pending`、`paid`，`B` 看见 `paid`。即使 `A` 第二次读时旧元组头 `xmax` 已被写上 `B` 的 XID，由于对 `A` 不可见，`A` 仍返回原 `ctid` 的 `pending`。两次 `VACUUM (VERBOSE)` 的 `dead but not yet removable` 计数依次为 `1` 与 `0`，直观印证了旧快照对空间回收的钉住效应[^11][^19]。

### 实验二：PostgreSQL SERIALIZABLE 与 REPEATABLE READ 对照

仍在同一测试库由 `A` 建立 `roster` 表，随后按表格逐行在 `A`、`B` 交错执行（步骤 3、4 的业务前提均为步骤 2 计数 $> 1$）[^2][^15]：

```sql
-- A (初始化)
CREATE TABLE roster (id int PRIMARY KEY, online boolean NOT NULL);
INSERT INTO roster VALUES (1, true), (2, true);
```

| 步骤 | 会话 `A` | 会话 `B` |
| --- | --- | --- |
| 1 | `BEGIN ISOLATION LEVEL SERIALIZABLE;` | `BEGIN ISOLATION LEVEL SERIALIZABLE;` |
| 2 | `SELECT count(*) FROM roster WHERE online;` | `SELECT count(*) FROM roster WHERE online;` |
| 3 | `UPDATE roster SET online = false WHERE id = 1;` | |
| 4 | | `UPDATE roster SET online = false WHERE id = 2;` |
| 5 | `COMMIT;` | |
| 6 | | `COMMIT;` |

在 PostgreSQL 18.6 实测中，第一轮双方步骤 2 均读到 `2`，随后 `A` 提交而 `B` 报错 `40001`，库内最终在线人数为 `1`。事务外重置 `UPDATE roster SET online = true;` 后将 `SERIALIZABLE` 换为 `REPEATABLE READ` 原样重跑：双方改写不同主键均顺利提交，最终 `SELECT count(*) FROM roster WHERE online;` 得 `0`。实验结束后退出会话并销毁测试库。

### 实验三：Python MVCC 可见性与 SSI 反依赖模拟器

下面的模拟器用显式活跃集合与单调编号表示快照，省略 PostgreSQL 的子事务和 MultiXact；SSI 部分只覆盖所列危险结构，分别检验 `(xmin, xmax, xip)` 加 `cid` 的五类元组可见性组合，以及 `SI` 与 `SSI` 在 `roster` 并发写入加纯只读快照 `RO` 下的精准分流结果。

```python title="mvcc_ssi_sim.py"
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Snapshot:
    xmin: int
    xmax: int
    xip: frozenset[int] = field(default_factory=frozenset)

    def xid_visible(self, xid: int, clog: dict[int, str]) -> bool:
        if clog.get(xid) != "committed":
            return False
        if xid < self.xmin:
            return True
        if xid >= self.xmax:
            return False
        return xid not in self.xip


@dataclass
class TupleVersion:
    ctid: str
    xmin: int
    xmax: int | None
    payload: str
    cmin: int = 0
    cmax: int = 0


def is_tuple_visible(
    tup: TupleVersion,
    snap: Snapshot,
    current_xid: int,
    current_cid: int,
    clog: dict[int, str],
) -> bool:
    if tup.xmin == current_xid:
        if tup.cmin >= current_cid:
            return False
    elif not snap.xid_visible(tup.xmin, clog):
        return False

    if tup.xmax is None:
        return True
    if tup.xmax == current_xid:
        return tup.cmax >= current_cid
    if snap.xid_visible(tup.xmax, clog):
        return False
    return True


def demo_mvcc_visibility() -> None:
    clog = {
        9: "committed",
        10: "committed",
        11: "aborted",
        12: "committed",   # committed AFTER snap_r was taken
        13: "in_progress",
        14: "in_progress",
    }
    snap_r = Snapshot(xmin=11, xmax=15, xip=frozenset({12, 13, 14}))

    versions = [
        TupleVersion("(0,1)", xmin=9, xmax=10, payload="order#42: created"),
        TupleVersion("(0,2)", xmin=10, xmax=12, payload="order#42: pending"),
        TupleVersion("(0,3)", xmin=12, xmax=None, payload="order#42: paid"),
        TupleVersion("(0,4)", xmin=11, xmax=None, payload="order#43: aborted-insert"),
        TupleVersion("(0,5)", xmin=13, xmax=None, payload="order#44: uncommitted-insert"),
        TupleVersion("(0,6)", xmin=14, xmax=None, payload="order#45: own-write-c0", cmin=0),
    ]

    seen_14 = [
        (v.ctid, v.payload)
        for v in versions
        if is_tuple_visible(v, snap_r, current_xid=14, current_cid=1, clog=clog)
    ]
    seen_15 = [
        (v.ctid, v.payload)
        for v in versions
        if is_tuple_visible(v, snap_r, current_xid=15, current_cid=0, clog=clog)
    ]
    assert seen_14 == [("(0,2)", "order#42: pending"), ("(0,6)", "order#45: own-write-c0")]
    assert seen_15 == [("(0,2)", "order#42: pending")]

    print("[1] MVCC Tuple Visibility (snap=(xmin=11, xmax=15, xip={12,13,14}))")
    print(f"  txn 14 (cid=1): {seen_14}")
    print(f"  txn 15 (cid=0): {seen_15}")


class SerializationFailure(Exception):
    pass


@dataclass
class SSITxn:
    xid: int
    snap: Snapshot
    read_only: bool = False
    siread_keys: set[int] = field(default_factory=set)
    writes: set[int] = field(default_factory=set)
    in_rw: set[int] = field(default_factory=set)   # other --rw--> self
    out_rw: set[int] = field(default_factory=set)  # self --rw--> other
    committed: bool = False
    aborted: bool = False


class RosterSimulator:
    def __init__(self, mode: str) -> None:
        self.mode = mode  # "SI" | "SSI"
        self.next_xid = 100
        self.clog: dict[int, str] = {1: "committed"}
        self.rows: dict[int, list[tuple[int, int | None, bool]]] = {
            1: [(1, None, True)],
            2: [(1, None, True)],
        }
        self.txns: dict[int, SSITxn] = {}

    def begin(self, read_only: bool = False) -> SSITxn:
        xid = self.next_xid
        self.next_xid += 1
        active = frozenset(t.xid for t in self.txns.values() if not t.committed and not t.aborted)
        xmin = min(active) if active else xid
        txn = SSITxn(xid=xid, snap=Snapshot(xmin=xmin, xmax=xid, xip=active), read_only=read_only)
        self.txns[xid] = txn
        self.clog[xid] = "in_progress"
        return txn

    def _add_rw_edge(self, reader: SSITxn, writer: SSITxn) -> None:
        if self.mode != "SSI" or reader.xid == writer.xid:
            return
        if writer.xid not in reader.out_rw:
            reader.out_rw.add(writer.xid)
            writer.in_rw.add(reader.xid)

    def count_online(self, txn: SSITxn) -> int:
        online = 0
        for key, versions in sorted(self.rows.items()):
            txn.siread_keys.add(key)
            for xmin, xmax, val in versions:
                if xmin != txn.xid and not txn.snap.xid_visible(xmin, self.clog):
                    writer = self.txns.get(xmin)
                    if writer is not None and not writer.aborted:
                        self._add_rw_edge(txn, writer)
                v = TupleVersion(f"(0,{key})", xmin, xmax, str(val))
                if is_tuple_visible(v, txn.snap, txn.xid, 0, self.clog) and val:
                    online += 1
        return online

    def set_offline(self, txn: SSITxn, key: int) -> None:
        versions = self.rows[key]
        for _, xmax, _ in versions:
            if xmax is not None and xmax != txn.xid:
                if self.clog.get(xmax) == "in_progress" or not txn.snap.xid_visible(xmax, self.clog):
                    raise SerializationFailure(f"First-Committer-Wins conflict on key={key}")
        for i, (xmin, xmax, val) in enumerate(versions):
            v = TupleVersion(f"(0,{key})", xmin, xmax, str(val))
            if is_tuple_visible(v, txn.snap, txn.xid, 0, self.clog):
                versions[i] = (xmin, txn.xid, val)
                break
        versions.append((txn.xid, None, False))
        txn.writes.add(key)

        for other in self.txns.values():
            if other.xid != txn.xid and not other.aborted and key in other.siread_keys:
                if not other.snap.xid_visible(txn.xid, self.clog):
                    self._add_rw_edge(other, txn)

    def _has_dangerous_structure(self, txn: SSITxn) -> bool:
        if not txn.in_rw or not txn.out_rw:
            return False
        # Commit-order check (Ports & Grittner 2012): out_rw target T3 already committed.
        return any(self.txns[target].committed for target in txn.out_rw)

    def commit(self, txn: SSITxn) -> None:
        if self.mode == "SSI" and not txn.read_only and self._has_dangerous_structure(txn):
            self.abort(txn)
            raise SerializationFailure(
                f"40001: dangerous structure on T{txn.xid} "
                f"(in_rw={sorted(txn.in_rw)}, out_rw={sorted(txn.out_rw)})"
            )
        txn.committed = True
        self.clog[txn.xid] = "committed"

    def abort(self, txn: SSITxn) -> None:
        txn.aborted = True
        self.clog[txn.xid] = "aborted"
        for key in txn.writes:
            self.rows[key] = [
                (xmin, None if xmax == txn.xid else xmax, val)
                for xmin, xmax, val in self.rows[key]
                if xmin != txn.xid
            ]


def run_roster_experiment(mode: str) -> None:
    sim = RosterSimulator(mode=mode)
    a = sim.begin()
    b = sim.begin()
    ro = sim.begin(read_only=True)

    a_cnt = sim.count_online(a)
    b_cnt = sim.count_online(b)
    ro_cnt = sim.count_online(ro)

    if a_cnt > 1:
        sim.set_offline(a, 1)
    if b_cnt > 1:
        sim.set_offline(b, 2)

    outcomes: list[str] = []
    for label, txn in (("A", a), ("B", b), ("RO", ro)):
        try:
            sim.commit(txn)
            outcomes.append(f"{label}:COMMIT")
        except SerializationFailure as err:
            outcomes.append(f"{label}:ABORT({err})")

    post = sim.begin(read_only=True)
    final_cnt = sim.count_online(post)
    sim.commit(post)
    print(f"[2] Roster under {mode}")
    print(f"  counts=(A:{a_cnt}, B:{b_cnt}, RO:{ro_cnt}), outcomes={outcomes}, final_online={final_cnt}")


if __name__ == "__main__":
    demo_mvcc_visibility()
    run_roster_experiment("SI")
    run_roster_experiment("SSI")
```

下面的运行结果展示了元组可见性，以及两种隔离模式对同一组写入的处理。

```text
[1] MVCC Tuple Visibility (snap=(xmin=11, xmax=15, xip={12,13,14}))
  txn 14 (cid=1): [('(0,2)', 'order#42: pending'), ('(0,6)', 'order#45: own-write-c0')]
  txn 15 (cid=0): [('(0,2)', 'order#42: pending')]
[2] Roster under SI
  counts=(A:2, B:2, RO:2), outcomes=['A:COMMIT', 'B:COMMIT', 'RO:COMMIT'], final_online=0
[2] Roster under SSI
  counts=(A:2, B:2, RO:2), outcomes=['A:COMMIT', 'B:ABORT(40001: dangerous structure on T101 (in_rw=[100, 102], out_rw=[100]))', 'RO:COMMIT'], final_online=1
```

在第一部分可见性验证中，尽管事务 `12` 已在 `CLOG` 标为提交，但因落在 `xip` 内而被快照屏蔽，读者仍停留在 `(0,2)`；同时仅创建者 `txn 14`（`cid=1 > cmin=0`）能看到自己的未提交行 `(0,6)`。在第二部分排班验证中，`SI` 放行双方导致 `0` 人在线；`SSI` 仅中止命中提交序危险结构的 `B`（`T101`），让 `A` 与只读 `RO` 顺利提交并守住 1 人在线。

## 总结

- 普通快照读可与同一行更新并行：PostgreSQL 采用追加新元组配 O2N 版本链与同页 HOT 优化，InnoDB 采用聚簇索引原地更新配 N2O Undo 日志，在回滚开销、索引放大与读路径上各有权衡。
- `pg_snapshot` 三元组 `(xmin, xmax, xip_list)` 结合 `pg_xact`/提示位及命令序号 `cid`，在分配序不等于提交序的并发环境里给出确定性可见性。
- 长事务与失效复制槽钉住 `OldestXmin` 会同时阻断空间回收与 `FREEZE` 推进，并最终诱发 32 位 XID 回卷停写保护。
- 快照隔离无法阻拦互不相交写入引发的写偏差；SSI 通过非阻塞 `SIReadLock` 捕捉 `rw`-反依赖并在 Ports-Grittner 提交序危险结构出现时抛出 `40001`，长时报表可用 `READ ONLY DEFERRABLE` 取得安全快照免除序列化中止。

截至目前，所有版本链与 `pg_xact` 提交位都还假定内存与磁盘状态会在正常流程下收敛。如果进程突然崩溃、已提交的订单还在缓冲池里没有刷盘，甚至未提交的脏页已经提前落盘，数据库重启后该如何靠预写日志重演并收复一切？下一篇[《数据库内核（八）：WAL、ARIES 与时间点恢复》](/posts/database-internals/wal-aries-crash-recovery/)将完整展开崩溃恢复引擎。

## 延伸阅读

- Dan R. K. Ports & Kevin Grittner, [Serializable Snapshot Isolation in PostgreSQL](https://arxiv.org/abs/1208.4179)（VLDB 2012）——完整论证提交序剪枝定理、`SIReadLock` 粒度升级、只读安全快照及 PostgreSQL 工程实现。
- Michael J. Cahill, Uwe Röhm, Alan Fekete, [Serializable Isolation for Snapshot Databases](https://dl.acm.org/doi/10.1145/1620585.1620587)（ACM TODS 2009 / SIGMOD 2008）——首次提出在线检测双跳 `rw` 危险结构的 SSI 算法原型。
- PostgreSQL 18 源码文档 [README-SSI](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/lmgr/README-SSI) 与 [Routine Vacuuming](https://www.postgresql.org/docs/18/routine-vacuuming.html)——深入了解谓词锁内存上限调优与生产库防膨胀、防 XID 回卷巡检指标。

[^1]: [CMU 15-445/645, Multi-Version Concurrency Control](https://15445.courses.cs.cmu.edu/fall2025/notes/20-multiversioning.pdf)——系统对比 Append-Only（O2N 与 N2O）、Time-Travel 与 Delta 存储模型在读写路径、索引维护与垃圾回收上的权衡。

[^2]: [PostgreSQL 18, Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)——规定语句级与事务级快照取得时机、`REPEATABLE READ` 与 `SERIALIZABLE` 下的 `40001` 错误及 `READ ONLY DEFERRABLE` 语义。

[^3]: Hal Berenson 等，[A Critique of ANSI SQL Isolation Levels](https://www.microsoft.com/en-us/research/publication/a-critique-of-ansi-sql-isolation-levels/)（SIGMOD 1995）——定义快照隔离（SI）的 First-Committer-Wins 规则并揭示其在不相交写入上允许写偏差的缺陷。

[^4]: [PostgreSQL 18, System Columns](https://www.postgresql.org/docs/18/ddl-system-columns.html)——定义堆表隐藏列 `xmin`、`xmax`、`cmin`/`cmax` 与易变的物理位置 `ctid`。

[^5]: PostgreSQL 18 源码头文件，[HeapTupleHeaderData (`htup_details.h`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/include/access/htup_details.h)——列出 `t_infomask` 提示位、`HEAP_XMAX_LOCK_ONLY`、`HEAP_XMAX_IS_MULTI` 与 `HEAP_XMIN_FROZEN` 定义。

[^6]: [PostgreSQL 18, Heap-Only Tuples (HOT)](https://www.postgresql.org/docs/18/storage-hot.html)——解释 HOT 更新的同页空间、索引对 HOT 的限制及汇总索引的例外、页内链跳转及轻量页内剪枝。

[^7]: [MySQL 8.4 Reference Manual, InnoDB Multi-Versioning](https://dev.mysql.com/doc/refman/8.4/en/innodb-multi-versioning.html)——描述聚簇索引 `DB_TRX_ID`/`DB_ROLL_PTR`、Undo 回滚重构、`purge` 回收及二级索引 `PAGE_MAX_TRX_ID` 触发聚簇回查的机制。

[^8]: [PostgreSQL 18, Transaction ID and Snapshot Information Functions](https://www.postgresql.org/docs/18/functions-info.html#FUNCTIONS-PG-SNAPSHOT)——定义 `pg_snapshot` 的 `xmin`、`xmax` 与 `xip_list` 语义以及判定外部已提交事务可见性的条件。

[^9]: PostgreSQL 18 源码实现，[Heap Visibility (`heapam_visibility.c`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/heapam_visibility.c)——实现 MVCC 事务内命令序号 `cid` 可见性、CLOG 查询与设置元组提示位逻辑。

[^10]: [PostgreSQL 18, WAL Settings (`wal_log_hints`)](https://www.postgresql.org/docs/18/runtime-config-wal.html)——说明设置提示位标脏页面及启用 `wal_log_hints` 或校验和后产生额外全页映像写日志的条件。

[^11]: [PostgreSQL 18, Routine Vacuuming](https://www.postgresql.org/docs/18/routine-vacuuming.html)——解释 `OldestXmin` 保留边界、空间内部复用与文件截断边界、32 位模半空间回卷算术、`VACUUM FREEZE`、`relfrozenxid` 及停写保护。

[^12]: [PostgreSQL 18, Replication Slots](https://www.postgresql.org/docs/18/logicaldecoding-explanation.html)与 [High Availability Hot Standby](https://www.postgresql.org/docs/18/hot-standby.html)——说明复制槽与 `hot_standby_feedback` 如何将备库或消费端 `xmin` 边界钉在主库上。

[^13]: [PostgreSQL 18, `VACUUM` Reference](https://www.postgresql.org/docs/18/sql-vacuum.html)——对比常规 `VACUUM` 的并发锁与 `VACUUM FULL` 持 `ACCESS EXCLUSIVE` 重写全表归还磁盘空间的代价。

[^14]: [PostgreSQL 18, Visibility Map](https://www.postgresql.org/docs/18/storage-vm.html)——定义 `all-visible` 与 `all-frozen` 两级位图如何加速 `VACUUM` 跳过与支撑 Index-Only Scan。

[^15]: PostgreSQL 18 源码文档，[Serializable Snapshot Isolation (`README-SSI`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/lmgr/README-SSI)——详述 `SIReadLock` 非阻塞谓词锁、粒度升级、索引页锁防幻读及提交后保留期。

[^16]: Alan Fekete 等，[Making Snapshot Isolation Serializable](https://dl.acm.org/doi/10.1145/1071610.1071615)（ACM TODS 2005）——形式化定义 `ww`/`wr`/`rw` 依赖边，证明 SI 序列化环必含相邻双 `rw` 边并揭示三事务只读异常。

[^17]: Dan R. K. Ports & Kevin Grittner，[Serializable Snapshot Isolation in PostgreSQL](https://arxiv.org/abs/1208.4179)（VLDB 2012）——给出提交序危险结构判定条件、假阳性来源及 `READ ONLY DEFERRABLE` 安全快照无中止证明。

[^18]: Michael J. Cahill 等，[Serializable Isolation for Snapshot Databases](https://dl.acm.org/doi/10.1145/1620585.1620587)（ACM TODS 2009 / SIGMOD 2008）——提出跟踪进出 `rw`-反依赖来发现危险结构的 SSI 算法原型。

[^19]: [PostgreSQL 18, `VACUUM (VERBOSE)`](https://www.postgresql.org/docs/18/sql-vacuum.html)——定义 `dead but not yet removable` 统计语义及 `VACUUM` 不能运行在显式事务块内的规则。
