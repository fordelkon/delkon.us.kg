---
title: "数据库内核（八）：WAL、ARIES 与时间点恢复"
description: "从两笔订单的崩溃现场出发，解释 WAL、检查点与 ARIES 恢复，并验证 PostgreSQL 的重启和时间点恢复。"
publishDate: "2027-01-14T12:00:00+08:00"
tags: ["database", "rust"]
---

假设本地同步提交已开启且存储兑现刷新请求。订单 `A` 的客户端已收到 `COMMIT` 成功，订单 `B` 刚执行 `INSERT`，数据库就在提交前崩溃了。此时 `B` 的改动可能已经随淘汰页写入磁盘，`A` 的改动却还留在缓冲池。重启后，查询必须读得出 `A`，也必须排除 `B`。恢复程序凭什么判断两笔订单的状态？

进程仍在运行时，[事务隔离](/posts/database-internals/transactions-isolation-anomalies/#事务边界并发历史与调度理论)与[快照可见性](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)决定事务能读到哪些版本。崩溃重启后，内存状态已全部丢失，恢复程序只能从磁盘残留的数据页与日志重建这些判断。下文先说明预写日志与模糊检查点各自保留了什么持久化边界，再用同一段崩溃历史对照经典 ARIES 协议与 PostgreSQL 的恢复路径。

## WAL 先写规则、日志格式与组提交

### 缓冲池的 STEAL / NO-FORCE 恢复契约

[《数据库内核（三）：数据页、堆文件与缓冲池》](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)说明了事务先在缓冲池改页标脏。围绕“未提交脏页能否换出”和“提交时是否强迫全脏页刷盘”，缓冲池有两种极端组合[^1]：

| 策略组合 | 运行期约束 | 带来的恢复责任 |
| --- | --- | --- |
| `NO-STEAL` + `FORCE` | 未提交脏页不准换出；提交前必须把该事务修改的数据持久化 | 恢复逻辑极简，但大事务撑爆内存且提交随机刷盘拖垮吞吐 |
| `STEAL` + `NO-FORCE` | 允许换出未提交脏页（`STEAL`）；`COMMIT` 时不强制数据页刷盘（`NO-FORCE`） | `STEAL` 要求能消除未提交改动的可见影响，原地覆盖模型通常借助 Undo；`NO-FORCE` 要求支持 Redo 重放已提交改动 |

许多页式 OLTP 引擎采用 `STEAL` + `NO-FORCE`，并用**预写日志**（Write-Ahead Log，WAL）把随机数据页修改转化为顺序日志持久化[^1][^2]。设 `flushed_lsn` 为当前已通过刷盘（如 `fsync`）安全落盘的最高日志位置，WAL 约束两条不可违背的顺序边界：

1. **脏页刷盘前先落日志**：缓冲池写回脏页 `P` 之前，描述其修改的 WAL 必须先持久化，即 `flushed_lsn` 必须大于或等于页头记录的 `pageLSN`（PostgreSQL 中称为 `pd_lsn`）；
2. **提交确认前先落日志**：本地同步提交在答复客户端成功前，包含该事务 `COMMIT` 记录末尾在内的全部日志必须已持久化（`flushed_lsn` 越过 `COMMIT` 记录末尾）[^2]。

### 物理、逻辑、生理日志与 WAL 二进制结构

日志记到哪一层，直接决定重放与撤销所需的信息粒度[^1]。**物理日志**（physical logging）记录修改前后的字节快照，遇到[B+ 树分裂](/posts/database-internals/indexes-btree-lsm-concurrency/#b-树结构分裂合并与物理设计)等页内大范围搬移时，日志体积会剧烈膨胀。**逻辑日志**（logical logging）记录高层语句或操作，通常更紧凑，但崩溃后无法确定某页到底执行到了哪一步。**生理日志**（physiological logging）在记录中给出物理页号，再描述该页内部的逻辑修改，支持按页判断重放进度；一次结构变更的日志也可能引用多个页，是 ARIES 与现代关系型内核的主流选择[^1]。

以 PostgreSQL 18 的 `XLogRecord` 二进制头部为例，关键字段直接服务于重放校验[^4]：

| 字段 | 恢复职责 |
| --- | --- |
| `xl_tot_len` | 当前 WAL 记录的总字节长度 |
| `xl_xid` | 生成本记录的事务 ID |
| `xl_prev` | 指向全局日志流的上一条记录，供连续性验证；ARIES 的 `prevLSN` 则连接同一事务的记录 |
| `xl_rmid` / `xl_info` | 资源管理器 ID（如 `Heap`、`Btree`，事务管理器的内部代号为 `Xact` 而 `pg_waldump` 显示为 `Transaction`）与记录子类型，决定派发给哪个重做函数[^3] |
| `xl_crc` | 覆盖记录头与载荷的 CRC-32C 校验和，拦下半条残缺或损坏记录 |

每条记录在全局日志流中的字节偏移称为**日志序列号**（Log Sequence Number，LSN，如 `0/1A00040`），数据页头的 `pd_lsn` 登记最后修改该页那条 WAL 记录的结束位置 `EndRecPtr`——记录末尾位置而非起点，使得检验 `flushed_lsn >= pd_lsn` 时整条日志必已完整落盘[^5][^11]。磁盘上 `pg_wal` 按固定段大小（默认 `16 MiB`，可在 `initdb` 时通过 `--wal-segsize` 调整）切片保存，24 位十六进制段名由 8 位时间线 ID、8 位逻辑日志号与 8 位段序号拼接而成（如 `000000010000000000000001`）[^3]。

日志里还要写进多少信息，取决于配置项 `wal_level`：`minimal` 仅保留本地崩溃恢复所需的最低限度记录（允许部分批量操作跳过完整页日志，但不能做连续归档或复制）；默认的 `replica` 补足物理流式复制与时间点恢复归档所需元数据；`logical` 再补充逻辑解码所需的目录与行标识上下文，支撑变更数据捕获（CDC，其异步消费水位与对账恢复边界见[第十一篇的对账与恢复路径](/posts/database-internals/denormalization-query-oriented-modeling/#对账基准新鲜度与恢复路径)）[^7]。

### 组提交、WAL 缓冲环与持久化边界

若每个事务提交都要各等一次独立 `fsync`，刷盘延迟会直接锁死并发吞吐。PostgreSQL 用大小由 `wal_buffers` 控制的共享内存环暂存 WAL：多个后端先并行把日志拷入缓冲环，再由率先到达的领队后端把 WAL 一次刷到足够远的位置，替窗口内的全部待提交事务合并完成持久化——这称为**组提交**（group commit）。`commit_delay` 与 `commit_siblings` 控制何时略作等待，让更多活跃事务搭上同一次刷盘[^6][^7]。

本地同步提交的确认取决于持久化链路。`synchronous_commit = off` 仍遵守日志先于数据的顺序，但崩溃可能丢失近期已答复成功的事务。`fsync = off` 放弃了这项写入顺序保证，断电后甚至可能需要从备份恢复。即使两项都开启，设备也必须兑现刷新请求；易失写缓存若提前确认，数据库无法仅靠日志协议补救。[^7][^8]

## 模糊检查点与页撕裂防护

### 模糊检查点与控制文件 REDO 指针

每次重启都从 `LSN = 0` 重放完全不切实际，因此数据库通过检查点周期性推进恢复起点并回收旧 WAL 段[^6]。早期停顿全部业务写入、把缓冲池全部脏页一口气刷净的**锐检查点** / **一致性检查点**（sharp / consistent checkpoint）在几十 GB 缓冲池上会引发秒级卡顿，现代内核普遍采用不阻塞正常读写并发的**模糊检查点**（fuzzy checkpoint）[^6][^9]：

- **ARIES 模糊检查点**：先写出 `BeginCkpt(LSN_b)` 锚定起点，随后业务照常改页，后台继续异步刷脏；待写入 `EndCkpt` 时顺带记下该时间窗对应的**事务表**（Transaction Table，TT）与**脏页表**（Dirty Page Table，DPT）快照，并把控制主记录更新为指向 `LSN_b`[^9]。
- **PostgreSQL 检查点**：由 `checkpoint_timeout` 到期或未回收 WAL 接近软上限 `max_wal_size` 时触发，`checkpointer` 在检查点开始瞬间定下 `REDO` 指针位置，随后按 `checkpoint_completion_target`（默认 `0.9`）平滑分散写回开始前已变脏的页，最后写入 `CHECKPOINT_ONLINE` 记录并原子更新控制文件 `pg_control`[^3][^6]。

:::note[检查点起点与完成时刻]
平滑刷盘期间业务事务仍在继续改脏新页面，因此检查点完成并不代表缓冲池里没有脏页。`pg_control` 记录的 `REDO` LSN 必须锚定在检查点开始那一刻，重启才能重放到所有在检查点过程中新变脏、尚未被本轮刷走的页面改动[^3][^6]。
:::

### 页撕裂、全页写（FPW）与整页镜像（FPI）写放大

当数据库页大于设备能原子写入的单位时，一次页写可能只完成一部分。脏页刷盘途中掉电可能产生**页撕裂**（torn page）：前半块写了带新 `pd_lsn` 的新字节，后半块仍是旧页碎片，令页内生理差值无法正确施加[^6]。

PostgreSQL 默认启用**全页写**（Full-Page Writes，FPW，`full_page_writes = on`）：在一个检查点周期内，已有永久关系页第一次需要受 WAL 保护的修改通常附带一份可跳过页内空闲区域的**整页镜像**（Full-Page Image，FPI）；同一页在下次检查点前的后续修改则只需记紧凑差值[^6][^7]。重启重放时，对标记为应应用的 FPI，引擎用镜像恢复目标页，把可能撕裂的物理块洗回完整基线再继续应用后续差值[^11]。

FPW 的代价是 WAL 写放大：检查点越频繁（`checkpoint_timeout` 或 `max_wal_size` 越小），Redo 区间和恢复耗时越短，但热页在每轮检查点后重复首次修改附带的 FPI 越多[^6]。可开启 `wal_compression`（支持 `pglz`、`lz4`、`zstd`）用少量 CPU 压缩 WAL 里的 FPI，折中磁盘写入与复制带宽[^6][^7]。此外，结合[第七篇对提示位与页校验和的分析](/posts/database-internals/mvcc-snapshot-isolation-ssi/#元组头-xminxmaxclog-与-hint-bits)，PostgreSQL 18 默认开启 `data_checksums` 后，内核判断宏 `XLogHintBitIsNeeded()` 恒为真——哪怕只是纯 `SELECT` 扫描首次为元组头补设提示位而标脏页面，检查点后的首次标脏仍可能写出带 FPI 的 `XLOG_FPI_FOR_HINT` 记录，以免页撕裂破坏整页校验和[^6][^17][^21]。

MySQL InnoDB 采取另一路线：在独立双写文件区维护**双写缓冲区**（doublewrite buffer），刷脏前先把一批脏页**顺序**写入双写区并执行**单次 `fsync`** 落盘，再随机写回各表空间目标页——避免在 redo log 里膨胀 FPI，代价是脏页数据本身落盘写两遍[^10]。

## ARIES 恢复协议：分析、重做与撤销

### 事务表（TT）与脏页表（DPT）的核心字段

1992 年 Mohan 等人提出的 **ARIES** 算法通过页头 `pageLSN`、日志反向指针 `prevLSN` 与两张内存状态表协同完成任意并发交错下的故障恢复[^1][^9]：

| 状态表 | 核心字段 | 恢复语义 |
| --- | --- | --- |
| 事务表（TT） | `txn_id`、`status`（`U` 未完成 / `C` 提交中）、`lastLSN` | 定位崩溃时的未完成事务集合（Losers）及逆向撤销起点 |
| 脏页表（DPT） | `page_id`、`recLSN` | 记录该页自上次刷盘后最早变脏的 LSN，定出 Redo 扫描下界 |

### 分步推演：Analysis、Redo（重演历史）与 Undo（CLR 补偿）

用两个账户页说明恢复顺序。页内只存一个整数，初始磁盘为 `P=100`、`Q=10`，两页的 `pageLSN` 都是 0。A 只写 P，B 只写 Q，因此两个事务之间没有脏写。下表用连续整数代替字节地址，省略事务开始、结束等管理记录。[^9]

| LSN | 日志记录 | 对恢复的影响 |
| ---: | --- | --- |
| 1 | A 改 P，100 → 150 | P 首次变脏，`recLSN=1` |
| 2 | B 改 Q，10 → 8 | Q 首次变脏，`recLSN=2` |
| 3 | A 提交 | 日志持久化到 3 后，客户端收到成功 |
| 4 | B 再改 Q，8 → 7 | `prevLSN=2`；先持久化日志到 4，再把 Q 写回 |

第一次崩溃时，P 仍是磁盘旧值 100，Q 已经是 7。设上次检查点在这段历史之前，恢复程序执行三步。

1. **分析**重建事务表与脏页表。A 已提交，B 尚未完成，其最后一条记录在 4。保守的 DPT 可以仍含 Q，因为普通刷页无需留下从脏页表删除的日志。
2. **重做**从最早的 `recLSN=1` 扫描，重复历史，包含 B 的写入。P 的 `pageLSN=0`，所以重做记录 1 得到 150；Q 的 `pageLSN=4`，记录 2 和 4 已体现在页上，可以跳过。一般情况下还须检查页是否在 DPT 以及记录是否早于该页的 `recLSN`。
3. **撤销**沿 B 的反向链，先撤销 4，使 Q 从 7 回到 8。为此写入**补偿日志记录**（compensation log record，CLR），它可重做，并含 `undoNextLSN=2`。假设这条 CLR 已持久化，但 Q 尚未再次写回，就发生第二次崩溃。重启时先重做 CLR 得到 Q=8，随后沿指针撤销 2，写下一条 CLR 并恢复 Q=10。多个失败事务可按各自待撤销 LSN 的最大值选择下一项。[^9]

若第一次撤销生成的 CLR 尚未持久化，WAL 先写规则也禁止带该 CLR 的脏页先落盘。下一次启动就从原更新继续；若 CLR 和数据页都已持久化，页上的 `pageLSN` 会让重做跳过它。

## PostgreSQL 恢复机制与备份时间线

### 为什么 PostgreSQL 跳过普通堆行的 ARIES Loser-Undo

PostgreSQL 同样使用 `STEAL` + `NO-FORCE`，但启动日志只见 `redo done` 而不见 ARIES 式全库 loser-undo 扫描，原因在于它依托[第七篇介绍的 MVCC 追加版本结构](/posts/database-internals/mvcc-snapshot-isolation-ssi/#mvcc-存储模型追加版本链与回滚日志)与共享进程数组[^11][^21]：

| 恢复环节 | 经典 ARIES（原地覆盖模型） | PostgreSQL 18（追加 MVCC 模型） |
| --- | --- | --- |
| 起点定位 | Analysis 重建动态 TT 与 DPT，从 `min(recLSN)` 起步 | 从 `pg_control` 定位有效检查点里的 `REDO` 指针起步（有 `backup_label` 时以它为准）[^3][^11] |
| 重放判定 | `pageLSN >= record.LSN` 跳过，否则重演历史 | 常规页修改用 `pd_lsn` 与记录末尾 `EndRecPtr` 比较；可应用的 FPI 可整页恢复，提交状态等记录由各自资源管理器另行处理[^3][^5][^11] |
| 未提交写入 `B` | 原地覆盖了旧数据，必须反向扫链并写 CLR 还原 | 共享内存 `ProcArray` 重启后清空，且 `pg_xact` 中 `B` 非 `COMMITTED`；后续查询懒惰视为已中止并置 `HEAP_XMIN_INVALID` 跳过，由 `VACUUM` 清理[^11][^21] |

具体而言，运行期活跃事务登记在共享内存 `ProcArray` 中，最终提交或中止状态持久记入 `pg_xact`（CLOG）。崩溃重启后 `ProcArray` 归零，Redo 阶段也只重放已经写入日志的页变化与已落盘的提交状态；尚未提交便崩溃的事务，在 `pg_xact` 里始终处于非 `COMMITTED` 状态。恢复完成后，任何查询扫描到这类元组，只要确认其 `t_xmin` 不在当前 `ProcArray` 且 `pg_xact` 非 `COMMITTED`，就懒惰将其判为已中止，并可顺手在元组头 `t_infomask` 打上 `HEAP_XMIN_INVALID` 提示位供[可见性判定](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)永久跳过与后续 `VACUUM` 回收——因此普通堆修改根本不需要写 Undo 前像与 CLR[^11][^21]。

但不能把这套机制泛化到所有对象：使用[分布式两阶段提交](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)的 `PREPARE TRANSACTION` 通过 WAL 持久化预备状态；跨越检查点的预备事务还会写入 `pg_twophase`。恢复后这些事务继续持锁等待决议[^13]；而 `UNLOGGED` 表崩溃恢复时会直接整表截断清空[^12]。

### 物理备份、逻辑导出与校验和

原地 WAL 重放可处理实例崩溃，也可在设备遵守持久化约定时处理断电重启；遭遇磁盘损毁（介质恢复）或误执行 `DELETE FROM orders;` 并提交时，原地重放会把误删一并重演[^14]。此时必须依托**物理基础备份**（physical base backup，如 `pg_basebackup`）加**连续 WAL 归档**（continuous archiving）。逻辑导出工具 `pg_dump` 只导出一致性逻辑快照，不含物理页或 LSN 锚点，不能充当 WAL 重放起点[^14][^15]。`pg_basebackup -X stream` 生成的备份携带 `backup_manifest`，可用 `pg_verifybackup` 核验文件列表与校验和，但清单校验合格仍不替代真实恢复演习[^14][^16]。

理解在线物理备份怎样避开 `pg_control` 漂移陷阱尤为关键：拷贝物理文件期间主库仍在产生新检查点，`pg_control` 里的 `REDO` 指针会不断前移；因此 `pg_basebackup` 会在备份根目录写入 `backup_label`，记录备份开始时刻的检查点与起始 WAL 位置。从基础备份启动恢复时，只要目录下存在 `backup_label`，PostgreSQL 就会强制以它覆盖 `pg_control` 中的检查点选择，从备份开头重放全量变更直至达到一致性后再移除该文件；人工误删 `backup_label` 会让恢复轻信较新的 `pg_control` 而跳过必要日志，引发静默数据损坏[^11][^14]。

在页级静默损坏防护上，PostgreSQL 18 在 `initdb` 初始化新集群时已默认开启数据页校验和（`data_checksums`，如要关闭须显式传入 `--no-data-checksums`）[^17]。从旧版本升级而来的集群若原未开启，可使用停机工具 `pg_checksums` 检查与补开[^18]。

### 时间线（Timeline）、PITR 与 RPO/RTO 指标

利用基础备份与归档重放到误删前停下并准备恢复业务的过程称为**时间点恢复**（Point-in-Time Recovery，PITR）。恢复目标除了命名恢复点 `recovery_target_name`，工程上最常用 `recovery_target_time`（按时间戳止步）与 `recovery_target_lsn`（按精确 LSN 止步）；配合默认的 `recovery_target_action = 'pause'`（也可设为 `promote` 或 `shutdown`），实例到达目标后会暂停重放并保持只读供人工核对，确认数据无误再执行 `SELECT pg_wal_replay_resume();` 结束恢复并晋升为主库，避免错点直接切入可写[^14]。

完成提升时，PostgreSQL 会递增**时间线 ID**（Timeline ID，TLI），例如从 `1` 切到 `2`，并生成记录父时间线与精确切换 LSN 的 `00000002.history` 文件[^14]。时间线隔离了一切在分叉点之后仍存在于旧归档里的误删 WAL 段，防止恢复后的新库与旧时间线残余段混用或互相覆盖——在主备[故障切换与脑裂围栏](/posts/database-internals/replication-ha-consensus-foundations/#故障切换时间线对齐与脑裂围栏)中，`pg_rewind` 同样依赖 `.history` 文件对齐分叉历史[^14]。

后面的实验在 `receipt` 表还有两行时创建恢复点 `orders_checked`。从这个点沿两条时间线各走一步，看看哪条会读到误删事务的提交记录。

```mermaid title="恢复到 orders_checked 后的两条时间线" description="原库在恢复点之后提交 DELETE，表变为空。副本从基础备份重放到 orders_checked 即停止，提升后从这个位置建立时间线 2，两行订单得以保留。"
flowchart TB
  base["时间线 1 的备份<br/>receipt 有 1 行"] -->|提交插入| point["恢复点 orders_checked<br/>receipt 有 2 行"]
  point -->|原库提交误删| old["时间线 1<br/>剩 0 行"]
  point -->|副本提升| restored["时间线 2<br/>保留 2 行"]
  class base resource
  class point state
  class old risk
  class restored result
```

灾备验收需要用两个指标量化：**恢复点目标**（Recovery Point Objective，RPO，最多容忍丢失多少已确认数据，取决于同步复制等级与 WAL 归档延迟）与**恢复时间目标**（Recovery Time Objective，RTO，从故障判定、拉取基础备份到 WAL 重放到位恢复业务查询的耗时预算）[^6][^14]。

:::note[实验覆盖的故障类型]
实验一用 `pg_ctl -m immediate` 跳过关闭检查点，验证进程停止后的恢复路径。设备始终通电。`pg_test_fsync` 能比较不同同步方法的性能；验证掉电持久性需要对存储链路单独做故障测试[^8][^19]。
:::

## 实验：崩溃重启、PITR 与 ARIES 状态追踪

### 实验一：PostgreSQL 崩溃重启恢复（pg_ctl -m immediate）

使用 PostgreSQL 18 测试实例和两个会话。先提交一条 `acknowledged` 记录，随后开启另一笔事务，插入 `in-flight` 并保持事务打开。从管理会话立即停止测试实例，再从原数据目录启动[^19]。

<details>
<summary>在独立临时实例中复现崩溃</summary>

下列初始化命令适用于具备 PostgreSQL 服务端工具的 POSIX shell，以普通账户运行。

```bash
set -eu
lab=$(mktemp -d)
export PGDATA="$lab/data" PGHOST="$lab" PGPORT=5432 PGDATABASE=postgres
initdb -D "$PGDATA" -U labuser -A trust >/dev/null
export PGUSER=labuser
printf "listen_addresses=''\nunix_socket_directories='%s'\n" "$lab" >> "$PGDATA/postgresql.conf"
pg_ctl -D "$PGDATA" -l "$lab/server.log" -w start
psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT version();
SHOW fsync;
SHOW synchronous_commit;
SHOW full_page_writes;
CREATE TABLE receipt (tag text PRIMARY KEY);
CHECKPOINT;
INSERT INTO receipt VALUES ('acknowledged');
SQL
```

确认三项参数为 `on` 后，用交互式 `psql -X` 插入未提交记录 `'in-flight'` 并直接以 `-m immediate` 强杀进程[^19]：

```text
BEGIN;
INSERT INTO receipt VALUES ('in-flight');
TABLE receipt;
\! pg_ctl -D "$PGDATA" -m immediate -w stop
\q
```

回到原 shell 用同一 `PGDATA` 重启并验收：

```bash
pg_ctl -D "$PGDATA" -l "$lab/server.log" -w start
psql -X -Atc 'SELECT tag FROM receipt ORDER BY tag'
grep -Ei 'interrupted|recovery|redo|ready to accept' "$lab/server.log"
pg_ctl -D "$PGDATA" -m fast -w stop
printf 'Isolated data and log: %s\n' "$lab"
```

</details>

在 PostgreSQL 18.6 的一次实验中，查询仅剩 `acknowledged`，重启日志出现 `redo done`。验收时必须同时核对数据结果与恢复日志，单看其中一条都不足以证明经历过真正的崩溃恢复。

### 实验二：pg_basebackup 校验、PITR 与 WAL 检视命令

按时间顺序，先开启 WAL 归档，制作并校验物理基础备份。随后提交 `before-mistake`，创建命名恢复点 `orders_checked`，再删除全部订单并提交。原库此时应返回零行。从基础备份另起一个实例，恢复目标设为该命名点：恢复后的表应包含误删前的两条记录[^14][^16]：

<details>
<summary>备份、归档和恢复命令</summary>

接续前一实验的私有测试实例，在同一 shell 中运行。

```bash
mkdir "$lab/archive"
cat >> "$PGDATA/postgresql.conf" <<EOF
archive_mode=on
archive_command='test ! -f "$lab/archive/%f" && cp "%p" "$lab/archive/%f"'
EOF
pg_ctl -D "$PGDATA" -l "$lab/server.log" -w start
pg_basebackup -D "$lab/base" -X stream -c fast
pg_verifybackup "$lab/base"
psql -X -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO receipt VALUES ('before-mistake');
SELECT pg_create_restore_point('orders_checked');
DELETE FROM receipt;
SELECT count(*) FROM receipt;
SQL
seg=$(psql -X -Atc 'SELECT pg_walfile_name(pg_current_wal_lsn())')
psql -X -v ON_ERROR_STOP=1 -c 'SELECT pg_switch_wal();'
pg_ctl -D "$PGDATA" -m fast -w stop
```

在副本目录 `$lab/restored` 配置归档读取与 `orders_checked` 目标，创建 `recovery.signal` 启动时间点恢复并等待其提升为主库[^14]：

```bash
cp -a "$lab/base" "$lab/restored"
cat >> "$lab/restored/postgresql.conf" <<EOF
archive_mode=off
restore_command='cp "$lab/archive/%f" "%p"'
recovery_target_name='orders_checked'
recovery_target_action='promote'
EOF
touch "$lab/restored/recovery.signal"
pg_ctl -D "$lab/restored" -l "$lab/restored.log" -w start
attempt=0
until [ "$(psql -X -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null)" = f ]; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    tail -n 20 "$lab/restored.log" >&2
    pg_ctl -D "$lab/restored" -m fast -w stop
    exit 1
  fi
  sleep 1
done
psql -X -v ON_ERROR_STOP=1 -Atc 'SELECT tag FROM receipt ORDER BY tag'
pg_ctl -D "$lab/restored" -m fast -w stop
```

用恢复历史文件核对分支点，以 `pg_waldump` 查看这个 WAL 段的记录类型与镜像字节数[^20]：

```bash frame="code"
cat "$lab/restored/pg_wal/00000002.history"
[ -f "$lab/archive/$seg" ] || { echo "Archived segment missing: $seg" >&2; exit 1; }
pg_waldump -p "$lab/archive" --stats=record "$seg"
```

</details>

PostgreSQL 18.6 实测中，`pg_verifybackup` 报告 `backup successfully verified`；恢复后查询返回 `acknowledged` 与 `before-mistake`，新时间线的历史文件记录了恢复点 `orders_checked`。

### 实验三：第二次崩溃后的重做与撤销

用 Rust 枚举区分可撤销的更新与只能重做的 CLR。程序只实现上例中 B 对 Q 的日志链，A 的提交与检查点分析已在表中推演。第 5 条日志是第一次撤销产生的持久化 CLR。改变磁盘页的 LSN，可以检验第二次启动时的两条路径。

```rust title="restart.rs"
#[derive(Clone, Copy)]
enum Record {
    Update { before: i32, after: i32, prev: u32 },
    Clr { after: i32, undo_next: u32 },
}

fn restart(mut value: i32, mut page_lsn: u32) -> (i32, i32, Vec<u32>) {
    use Record::*;
    let log = [
        (2, Update { before: 10, after: 8, prev: 0 }),
        (4, Update { before: 8, after: 7, prev: 2 }),
        (5, Clr { after: 8, undo_next: 2 }),
    ];
    for (lsn, record) in log {
        if lsn > page_lsn {
            let (Update { after, .. } | Clr { after, .. }) = record;
            value = after;
            page_lsn = lsn;
        }
    }

    let after_redo = value;
    let mut next = 5;
    let mut undone = Vec::new();
    while next != 0 {
        let (_, record) = log.iter().find(|(lsn, _)| *lsn == next).unwrap();
        match *record {
            Clr { undo_next, .. } => next = undo_next,
            Update { before, prev, .. } => {
                undone.push(next);
                value = before;
                next = prev;
            }
        }
    }
    (after_redo, value, undone)
}

#[test]
fn resumes_after_durable_clr() {
    assert_eq!(restart(7, 4), (8, 10, vec![2]));
    assert_eq!(restart(8, 5), (8, 10, vec![2]));
}
```

保存为 `restart.rs`，用 `rustc --edition 2021 --test restart.rs -o restart_test` 编译后运行测试程序。两份磁盘快照都只撤销记录 2。测试用 `undone` 记录这次要补偿的原更新；实际恢复程序要为它追加可重做的 CLR，并在把 Q 刷回前先保证该 CLR 持久化。

## 总结

- 有本地同步提交保证时，日志要先于提交确认持久化。脏页能否换出则取决于日志是否覆盖该页的修改，两项可以各自满足。
- 检查点缩短重做范围；数据页可能被写裂时，可应用的整页镜像提供重做起点。ARIES 的 CLR 还为下一次重启保留撤销进度。
- PostgreSQL 借助事务状态与 MVCC 判断普通堆版本的可见性。若要退回已提交的误删之前，需要一份足够早的基础备份和连接到目标位置的连续 WAL。

到这里，单机存储、并发控制与崩溃恢复已形成闭环。一旦把同一条 WAL 流发往远端物理备库，主库确认提交后，备库为何有时收到日志却读不到订单？主备切换后，新时间线怎样标记分叉，又靠什么机制阻止旧主继续接受写入？下一篇[《数据库内核（九）：复制延迟、高可用切换与共识》](/posts/database-internals/replication-ha-consensus-foundations/#单主多主与无主复制模型)将进入分布式复制与共识世界。

## 延伸阅读

- C. Mohan 等，[ARIES: A Transaction Recovery Method Supporting Fine-Granularity Locking and Partial Rollbacks Using Write-Ahead Logging](https://research.ibm.com/publications/aries-a-transaction-recovery-method-supporting-fine-granularity-locking-and-partial-rollbacks-using-write-ahead-logging)（ACM TODS 1992）——恢复算法原典论文，详述部分回滚与嵌套顶层动作扩展。
- [CMU 15-445/645, Database Logging](https://15445.courses.cs.cmu.edu/fall2025/notes/21-logging.pdf) 与 [Database Crash Recovery](https://15445.courses.cs.cmu.edu/fall2025/notes/22-recovery.pdf)——配有完整图解的 `STEAL`/`NO-FORCE` 与 ARIES 讲义。
- [PostgreSQL 18, WAL Internals](https://www.postgresql.org/docs/18/wal-internals.html) 与 [Reliability](https://www.postgresql.org/docs/18/wal-reliability.html)——深入了解控制文件、段命名、磁盘写缓存与 `pg_test_fsync` 实测。

[^1]: [CMU 15-445/645, Database Logging](https://15445.courses.cs.cmu.edu/fall2025/notes/21-logging.pdf)——对比 `STEAL`/`NO-STEAL` 与 `FORCE`/`NO-FORCE` 策略组合、物理/逻辑/生理日志粒度及组提交机制。

[^2]: [PostgreSQL 18, Write-Ahead Logging](https://www.postgresql.org/docs/18/wal-intro.html)——解释 WAL 先写规则、提交时免去全数据页同步刷盘，以及多会话合并刷新日志的机制。

[^3]: [PostgreSQL 18, WAL Internals](https://www.postgresql.org/docs/18/wal-internals.html)——说明 WAL 字节流切 16 MiB 段与时间线/段命名、资源管理器派发（`Transaction` / `Xact`）、`pg_control`、`REDO` 指针与生理重放原理。

[^4]: PostgreSQL 18 源码头文件，[`XLogRecord` (`xlogrecord.h`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/include/access/xlogrecord.h)——定义 WAL 记录头部的 `xl_tot_len`、`xl_xid`、`xl_prev`、`xl_rmid`、`xl_info` 与 `xl_crc`（CRC-32C）字段。

[^5]: [PostgreSQL 18, Database Page Layout](https://www.postgresql.org/docs/18/storage-page-layout.html)——定义页头 8 字节 `pd_lsn` 如何记录最后修改该物理页面的 WAL 位置。

[^6]: [PostgreSQL 18, WAL Configuration](https://www.postgresql.org/docs/18/wal-configuration.html)——说明 `max_wal_size`、`checkpoint_timeout` 与平滑检查点 `checkpoint_completion_target`、`REDO` 起点与完成时刻的区别，以及 `full_page_writes` 防页撕裂与 `wal_compression` 写放大权衡。

[^7]: [PostgreSQL 18, WAL Settings](https://www.postgresql.org/docs/18/runtime-config-wal.html)——界定 `wal_level`（`minimal` / `replica` / `logical`）、`wal_compression`（`off` / `pglz` / `lz4` / `zstd`）、`wal_sync_method`（含 `open_sync` / `open_datasync`）、`fsync`、`synchronous_commit`、`commit_delay` 与 `full_page_writes` 的持久化边界。

[^8]: [PostgreSQL 18, Reliability](https://www.postgresql.org/docs/18/wal-reliability.html)与 [`pg_test_fsync`](https://www.postgresql.org/docs/18/pgtestfsync.html)——说明页缓存、`O_DIRECT`、目录 `fsync`、非易失写缓存（BBU / NVMe PLP）与 `wal_sync_method` 造成的故障边界。

[^9]: C. Mohan 等，[ARIES: A Transaction Recovery Method](https://research.ibm.com/publications/aries-a-transaction-recovery-method-supporting-fine-granularity-locking-and-partial-rollbacks-using-write-ahead-logging)（ACM TODS 1992）与 [CMU 15-445/645, Database Crash Recovery](https://15445.courses.cs.cmu.edu/fall2025/notes/22-recovery.pdf)——给出模糊检查点 `TT`/`DPT`、Analysis、Repeating History Redo、`pageLSN` 跳重做与带 `undoNextLSN` 的 `CLR` 幂等撤销算法。

[^10]: [MySQL 8.4 Reference Manual, InnoDB Doublewrite Buffer](https://dev.mysql.com/doc/refman/8.4/en/innodb-doublewrite-buffer.html)——解释 InnoDB 先顺序写入双写缓冲区并做单次 `fsync` 再覆写表空间页以防护页撕裂的机制。

[^11]: PostgreSQL 18 源码实现，[`xlogrecovery.c`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/transam/xlogrecovery.c)与 [`xlogutils.c`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/transam/xlogutils.c)——分别实现 `backup_label` 覆盖 `pg_control`、恢复主循环、跳过全库 loser-undo，以及 `XLogReadBufferForRedoExtended` 中的 FPI 无条件整页恢复和以 `EndRecPtr` 标定 `pd_lsn` 跳过旧重做。

[^12]: [PostgreSQL 18, Unlogged Tables](https://www.postgresql.org/docs/18/sql-createtable.html)——说明 `UNLOGGED` 表不记录正常 WAL 并在崩溃重启后截断重置为空表的行为。

[^13]: [PostgreSQL 18, Two-Phase Transactions](https://www.postgresql.org/docs/18/two-phase.html)——解释 `PREPARE TRANSACTION` 将预备事务持久保存在磁盘并在恢复后继续持锁等待决议的路径。

[^14]: [PostgreSQL 18, Continuous Archiving and Point-in-Time Recovery](https://www.postgresql.org/docs/18/continuous-archiving.html)——完整定义 `backup_label`、`archive_command`、`restore_command`、`recovery.signal`、`recovery_target_time`、`recovery_target_lsn`、`recovery_target_action`、`pg_wal_replay_resume()`、Timeline ID 递增与 `.history` 文件防分支覆盖机制。

[^15]: [PostgreSQL 18, `pg_dump`](https://www.postgresql.org/docs/18/app-pgdump.html)——说明逻辑导出的一致性快照边界及其无法充当 WAL 重放起点的原因。

[^16]: [PostgreSQL 18, `pg_verifybackup`](https://www.postgresql.org/docs/18/app-pgverifybackup.html)——定义基于 `backup_manifest` 与文件校验和的物理备份校验范围及真实恢复验证要求。

[^17]: [PostgreSQL 18, `initdb`](https://www.postgresql.org/docs/18/app-initdb.html)——规定 PostgreSQL 18 初始化新集群默认开启数据页校验和，并新增 `--no-data-checksums` 显式关闭选项。

[^18]: [PostgreSQL 18, `pg_checksums`](https://www.postgresql.org/docs/18/app-pgchecksums.html)——说明对停机状态的集群离线校验、开启或关闭数据页校验和的操作。

[^19]: [PostgreSQL 18, `pg_ctl`](https://www.postgresql.org/docs/18/app-pg-ctl.html)——区分 `immediate`（直接中止进程触发恢复）、`fast` 与 `smart` 停机模式。

[^20]: [PostgreSQL 18, `pg_waldump`](https://www.postgresql.org/docs/18/pgwaldump.html)——介绍解析显示 WAL 段文件内各资源管理器记录、LSN、`xl_prev` 与全页写统计的命令行工具。

[^21]: PostgreSQL 18 源码实现，[`heapam_visibility.c`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/heapam_visibility.c)与 [`xlog.h`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/include/access/xlog.h)——分别实现 `ProcArray` 清空后结合 `pg_xact` 对未提交元组懒惰置位 `HEAP_XMIN_INVALID`，以及 `XLogHintBitIsNeeded()` 在开启 `data_checksums` 后强制提示位标脏输出 `XLOG_FPI_FOR_HINT`。
