---
title: "数据库内核（八）：WAL、ARIES 与时间点恢复"
description: "从缓冲池 STEAL/NO-FORCE 契约出发，解析 WAL 二进制结构、组提交的刷盘边界、检查点的恢复起点与全页镜像修复撕裂页的过程，推演 ARIES 分析、重做与 CLR 撤销及崩溃重入，并以 PostgreSQL 18 重启、PITR 时间线实验和 Python 模拟器验证恢复不变量。"
publishDate: "2027-01-14T12:00:00+08:00"
tags: ["database", "python"]
---

订单 `A` 的客户端已经收到 `COMMIT` 成功，订单 `B` 刚执行 `INSERT` 还没提交，数据库进程就在这一刻突然被杀掉。重启后查询必须只见 `A` 不见 `B`；可磁盘数据页完全可能相反——`B` 改过的库存页已经被提前换出落盘，而 `A` 改过的订单页还留在内存里没有写回。恢复程序绝不能把「页已经写回磁盘」当成「订单已经成交」。

前两篇分别在[《数据库内核（六）：事务隔离、锁管理与死锁处理》](/posts/database-internals/transactions-isolation-anomalies/#事务边界并发历史与调度理论)与[《数据库内核（七）：MVCC 可见性、快照隔离与 SSI》](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)解决了内存并发下的隔离与可见性。本篇补齐持久化拼图，从 `STEAL`/`NO-FORCE` 契约与 **WAL 先写规则**切入，拆解模糊检查点、页撕裂防护、经典 **ARIES 三阶段恢复**与 PostgreSQL 18 备份时间线，并通过崩溃重启、PITR 演习与 Python 模拟器验证恢复过程。

## WAL 先写规则、日志格式与组提交

### 缓冲池的 STEAL / NO-FORCE 恢复契约

[《数据库内核（三）：数据页、堆文件与缓冲池》](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)说明了事务先在缓冲池改页标脏。围绕“未提交脏页能否换出”和“提交时是否强迫全脏页刷盘”，缓冲池有两种极端组合[^1]：

| 策略组合 | 运行期约束 | 带来的恢复责任 |
| --- | --- | --- |
| **`NO-STEAL` + `FORCE`** | 未提交脏页不准换出；提交前必须把全部脏页写回 | 恢复逻辑极简，但大事务撑爆内存且提交随机刷盘拖垮吞吐 |
| **`STEAL` + `NO-FORCE`** | 允许换出未提交脏页（`STEAL`）；`COMMIT` 时不强制数据页刷盘（`NO-FORCE`） | `STEAL` 要求支持 **Undo** 撤回未提交改动；`NO-FORCE` 要求支持 **Redo** 重放已提交改动 |

现代 OLTP 数据库几乎一律采用 **`STEAL` + `NO-FORCE`**，并用**预写日志**（Write-Ahead Log，WAL）约束持久化先后顺序[^1][^2]：

1. **脏页刷盘前先落日志**：缓冲池写回脏页 $P$ 之前，描述修改的 WAL（至少直到页头 `pageLSN` / `pd_lsn`）必须先持久化；
2. **提交确认前先落日志**：本地同步提交在答复客户端成功前，该事务含 `COMMIT` 在内的全部日志必须已持久化[^2]。

```mermaid title="WAL 先写规则与组提交刷盘边界" description="修改缓冲页并写入 WAL 缓冲环后，数据页只有在对应修改记录刷盘后才允许被换出或写回；本地同步提交只需将 WAL 刷新过 COMMIT 记录末尾即可向客户端确认，多个并发提交还可合并入同一次 fsync 组提交。"
flowchart TB
  upd["修改缓冲页并写入 WAL 缓冲"] --> wbuf["WAL 缓冲环累积批量记录"]
  wbuf -->|"组提交合并 fsync/fdatasync"| flush["WAL 持久化至 flushed_lsn"]
  flush -->|"已刷到 pageLSN"| page["允许后台刷写或 STEAL 脏数据页"]
  flush -->|"已刷到提交记录末尾"| ack["答复客户端 COMMIT 成功"]
  class upd actor
  class wbuf state
  class flush,page resource
  class ack result
```

### 物理、逻辑、生理日志与 WAL 二进制结构

日志内容粒度决定重放速度与崩溃重入安全性[^1]：**物理日志**直接记录改前改后字节镜像，体积庞大（例如[B+ 树分裂](/posts/database-internals/indexes-btree-lsm-concurrency/#b-树结构分裂合并与物理设计)会搬动半页槽位）；**逻辑日志**记高级语句或操作，体积小但在跨多页分裂中途崩溃时难以判定已修改哪半边；**生理日志**（Physiological Logging）折中为**物理到页、逻辑到页内**——精确定位物理页号并记录页内逻辑操作（如“插入槽位 4”），既紧凑又可仅靠单页 `pageLSN` 判定幂等性[^1][^3]。

以 PostgreSQL 18 的 `XLogRecord` 二进制头部为例，关键字段直接服务于重放校验[^4]：

| 字段 | 恢复职责 |
| --- | --- |
| `xl_tot_len` | 当前 WAL 记录的总字节长度 |
| `xl_xid` | 生成本记录的事务 ID |
| `xl_prev` | 指向前一条记录起始字节偏移的反向指针（断裂即判定日志尾端结束） |
| `xl_rmid` / `xl_info` | **资源管理器 ID**（如 `Heap`、`Btree`、`Xact`）与子类型，决定派发哪个重做函数 |
| `xl_crc` | 覆盖记录头与载荷的 **CRC-32C 校验和**，拦下半条残缺或损坏记录 |

每条记录在全局日志流中的字节偏移称为**日志序列号**（LSN，如 `0/1A00040`），数据页头的 `pd_lsn` 记录最后修改它的 LSN[^5]。磁盘上 `pg_wal` 按固定段大小（默认 `16 MiB`）切片保存，段名同时编码了**时间线 ID**与段号[^6]。

### 组提交、WAL 缓冲环与持久化边界

并发提交若各自独占 `fsync`，随机磁盘延迟会压垮吞吐。内核在共享内存开辟循环 **WAL 缓冲环**（`wal_buffers`），允许多个后端先拷入日志，再由刷新领导者以单次 `fsync`/`fdatasync` 将缓冲环尾端前的多个并发提交一并落盘——即**组提交**（Group Commit，可用 `commit_delay` 与 `commit_siblings` 微调批量窗口）[^2][^7]。

工程上必须分清三个持久化边界[^7][^8]：第一，`synchronous_commit = off` 只是不等日志刷盘就提早答复，会丢失近期少数提交但**绝不破坏 WAL 先写顺序**；而 `fsync = off` 会放弃刷盘序，系统故障或断电可能造成不可恢复的数据损坏[^7][^8]。第二，`fdatasync` 跳过非必要文件元数据通常比 `fsync` 更快，`O_DIRECT` 可绕过 OS 页缓存。第三，若底层磁盘或 RAID 卡启用了无断电保护电容（BBU）的易失性写回缓存，向操作系统谎报“已落盘”，已确认的写入仍可能在断电时丢失。核对控制器缓存策略、设备断电保护和厂商耐久性保证，必要时在可销毁环境做断电恢复演练。[pg_test_fsync](https://www.postgresql.org/docs/18/pgtestfsync.html) 比较几种同步方法的耗时，不能检测设备是否虚报已落盘[^8]。

## 模糊检查点与页撕裂防护

### 模糊检查点与控制文件 REDO 指针

每次重启都从 `LSN = 0` 重放完全不切实际，因此数据库通过**检查点**推进恢复起点并允许回收更早 WAL 段[^6]。停顿全部写入的**静默检查点**（Stop-the-World）在几十 GB 缓冲池上会造成数秒级卡顿，现代引擎均采用不阻塞正常业务并发的**模糊检查点**（Fuzzy Checkpoint）[^6][^9]：

- **ARIES 模糊检查点**：写出 `BEGIN_CKPT(LSN_b)`，在 `END_CKPT` 中记录该刻内存里的**事务表**（TT）与**脏页表**（DPT）快照，并把主记录指向 `LSN_b`；期间业务照常改页，刷脏由后台异步完成[^9]。
- **PostgreSQL 检查点**：`checkpointer` 在检查点**开始瞬间**定下 **`REDO` 指针位置**，随后按 `checkpoint_completion_target`（默认 `0.9`）平滑刷完开始前已变脏的页，最后写 `CHECKPOINT_ONLINE` 并原子更新 `pg_control`[^6]。

:::important[千万别把 pg_control 的 REDO 位置当成检查点结束时刻]
平滑刷盘期间业务事务仍在继续改脏新页面，因此检查点完成并不代表缓冲池里没有脏页。`pg_control` 记录的 `REDO` LSN 必须锚定在检查点**开始那一刻**，重启才能重放到所有在检查点过程中新变脏、尚未被本轮刷走的页面改动[^6]。
:::

### 页撕裂与全页写（FPI）写放大权衡

PostgreSQL 数据页是 `8 KiB`（InnoDB 为 `16 KiB`），而 OS 页常为 `4 KiB`、磁盘扇区为 `512 B` 或 `4 KiB`。脏页刷盘途中掉电可能产生**页撕裂**（torn page）：前半块写了带新 `pd_lsn` 的新字节，后半块仍是旧页碎片，令页内生理差值无法正确施加[^6]。

PostgreSQL 默认开启 **`full_page_writes = on`**：每次检查点过后，**任一数据页第一次在内存中被修改时，WAL 记录不仅记生理操作，还会附带一份完整的页面镜像**（Full-Page Image，FPI，跳过页内未用洞并可选压缩），同页在下次检查点前的后续修改只需记紧凑差值[^6][^7]。重启时无条件先覆写 FPI，就把可能撕裂的物理块洗回完整基线。代价是显而易见的：检查点越频繁（`checkpoint_timeout` 越小），Redo 区间和 RTO 越短，但热页重复首次修改带来的 **WAL 写放大**越剧烈[^6]。MySQL InnoDB 采取另一路线，在表空间外维护固定区间的**双写缓冲区**（Doublewrite Buffer），刷脏前先顺序落盘双写区再覆写目标页，避免 redo log 膨胀，代价是每个刷出的脏页写两遍[^10]。

## ARIES 恢复协议：分析、重做与撤销

### 事务表（TT）与脏页表（DPT）的核心字段

1992 年 Mohan 等人提出的 **ARIES** 算法通过页头 `pageLSN`、日志反向指针 `prevLSN` 与两张内存状态表协同完成任意并发下的故障恢复[^1][^9]：

| 状态表 | 核心字段 | 恢复语义 |
| --- | --- | --- |
| **事务表**（TT） | `txn_id`、`status`（`U` 未完成 / `C` 提交中）、**`lastLSN`** | 定位崩溃时的未完成事务集合（`Losers`）及逆向撤销起点 |
| **脏页表**（DPT） | `page_id`、**`recLSN`** | 记录该页自上次刷盘后**最早**变脏的 LSN，定出 Redo 扫描下界 |

### 分步推演：Analysis、Redo（重演历史）与 Undo（CLR 补偿）

追踪一组涵盖 `STEAL`、`NO-FORCE`、模糊检查点与**撤销中途再崩溃**的完整示例（对应后文 Python 模拟器）。初始磁盘三页干净：`P1_orders=(100, 0)`、`P2_stock=(10, 0)`、`P3_orders=(200, 0)`：

1. `T1` 开始（`LSN 10`）改 `P1: 100->150`（`LSN 20`）；`T2` 开始（`LSN 30`）改 `P2: 10->8`（`LSN 40`）。
2. **模糊检查点**：`BEGIN_CKPT(50)`、`END_CKPT(60)` 捕获 `TT={T1:(U,20), T2:(U,40)}`、`DPT={P1:20, P2:40}`。
3. `T1` 提交并结束（`COMMIT 70`、`END 80`），但因 `NO-FORCE`，`P1` **未刷盘**（磁盘仍为 `100`）。
4. `T3` 开始（`LSN 90`），先后改 `P3: 200->250`（`LSN 100`）与 `P2: 8->5`（`LSN 110`）。接着内存淘汰发生 **`STEAL`**，把未提交的 `P2` 刷盘（磁盘 `P2=(5, pageLSN=110)`，混有未提交 `T2` 与 `T3` 修改！）。
5. `T2` 又改 `P1: 150->160`（`LSN 120`），随即发生 **Crash #1**！

```mermaid title="ARIES 模糊检查点、三阶段恢复与 CLR 幂等重入" description="模糊检查点仅记录快照期间的 TT 与 DPT 边界。崩溃后 Analysis 从检查点向末尾扫描重建失败事务集合并定出 RedoLSN=min(recLSN)；Redo 从 RedoLSN 起重演包括失败事务在内的全部历史，遇到磁盘 pageLSN>=record.LSN 时跳过；Undo 沿反向链按最大 LSN 顺序撤销，每步写出带 undoNextLSN 的 CLR，即使 Undo 中途再崩溃也能沿 CLR 断点续传。"
flowchart TB
  ckpt["模糊检查点<br/>LSN 50 至 60"] --> crash1["第一次崩溃<br/>T1 已提交，数据页尚未落盘<br/>T2、T3 未提交，P2 已写回"]
  crash1 --> ana["Analysis · 重建事务表与脏页表<br/>T2 停在 120，T3 停在 110<br/>最早 recLSN 为 20"]
  ana --> redo["Redo · 从 LSN 20 重演历史<br/>P2 已到 110，跳过已有修改<br/>补做 P1、P3 的修改"]
  redo --> undo["Undo · 优先撤销最大 LSN<br/>每撤销一步就写出 CLR"]
  undo --> crash2["撤销途中再次崩溃<br/>重启先重放已写出的 CLR"]
  crash2 -->|"沿 undoNextLSN 继续"| done["失败事务写入 END<br/>P1=150，P2=10，P3=200"]

  class ckpt state
  class crash1,crash2 risk
  class ana,redo,undo actor
  class done result
```

重启后 **ARIES 三阶段**运转如下[^9]：

- **分析阶段**（Analysis）：从主记录指向的 `BEGIN_CKPT(50)` 读入 `END_CKPT(60)` 的 `TT`/`DPT` 并顺扫到末尾（`120`）：移除已 `END` 的 `T1`，得到失败集合 `TT={T2:(U,120), T3:(U,110)}` 与 `DPT={P1:20, P2:40, P3:100}`（因刷盘不写日志，`P2` 保守保留在 `DPT` 中），算出 `RedoLSN = min(20, 40, 100) = 20`。
- **重做阶段**（Redo，重演历史）：从 `LSN 20` 顺扫至末尾，**重放一切 `UPDATE` 与 `CLR`**（包括未提交的 `T2`、`T3`）以恢复崩溃前准确页状态供生理撤销。仅当页不在 `DPT`、记录早于 `recLSN` 或磁盘 `pageLSN >= record.LSN` 时跳过：因此 `P1` 应用 `20`、`120`，`P3` 应用 `100`，而已经落盘的 `P2`（`pageLSN=110`）跳过 `40` 与 `110`。
- **撤销阶段**（Undo）与 CLR 幂等重入：将所有失败事务 `lastLSN` 放进最大堆 `ToUndo={120(T2), 110(T3)}`，按 LSN 从大到小单趟逆扫：
  1. 撤销 `120`（`T2` 改 `P1` 退回 `150`），写**补偿日志记录**（CLR）`LSN 130` 记 `undoNextLSN = 40`；
  2. 撤销 `110`（`T3` 改 `P2` 退回 `8`），写 `CLR 140` 记 `undoNextLSN = 100`；
  3. **若此时发生 Crash #2**（设 `P2` 带 `CLR 140` 已刷盘而 `P1` 未刷盘）：重启再次 Analysis（`T2/T3` 的 `lastLSN` 更新为 `130`/`140`）并 Redo（对 `P1` 重放 `20->120->CLR 130` 回到 `150`，对 `P2` 因 `pageLSN=140` 全跳过）。进入 Undo 面对最大堆 `{140(CLR), 130(CLR)}` 时，**ARIES 绝不撤销 CLR**，而是直接沿着 `undoNextLSN` 跳回尚未撤销的 `100`（把 `P3` 退回 `200`）与 `40`（把 `P2` 退回 `10`）并各写 `END`[^9]。已持久化的 CLR 让下次恢复跳过已补偿的操作；系统最终获得足够长的无故障执行时间时，撤销才能完成。

## PostgreSQL 恢复机制与备份时间线

### 为什么 PostgreSQL 跳过普通堆行的 ARIES Loser-Undo

PostgreSQL 同样使用 `STEAL` + `NO-FORCE`，但启动日志里只见 `redo done` 而不见 ARIES 式全库 loser-undo 扫描，原因在于它利用了[第七篇介绍的 MVCC 追加写入结构](/posts/database-internals/mvcc-snapshot-isolation-ssi/#mvcc-存储模型追加版本链与回滚日志)[^11]：

| 恢复环节 | 经典 ARIES（原地覆盖模型） | PostgreSQL 18（追加 MVCC 模型） |
| --- | --- | --- |
| **起点定位** | Analysis 重建动态 TT 与 DPT，从 `min(recLSN)` 起步 | 从 `pg_control` 定位有效检查点记录里的 **`REDO` 指针**起步 |
| **重放判定** | `pageLSN >= record.LSN` 跳过，否则重演历史 | 各资源管理器按 `pd_lsn` 跳过，但遇到 **FPI 无条件整页覆写**防撕裂 |
| **未提交写入 `B`** | 原地覆盖了旧数据，**必须**反向扫链并写 CLR 还原 | 即使重放了 `B` 的堆写入，恢复后的 `pg_xact` 中 `B` 仍未提交，查询按[可见性规则](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)跳过，`VACUUM` 后续清理 |

但不能把这套机制泛化到所有对象：使用[分布式两阶段提交](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)的 `PREPARE TRANSACTION` 会将状态落入 `pg_twophase` 并在恢复后继续持锁等待提交/回滚[^13]；而 `UNLOGGED` 表崩溃恢复时会直接整表截断清空[^12]。

### 物理备份、逻辑导出与校验和

原地 WAL 重放只处理进程崩溃（**崩溃恢复**）；遭遇磁盘损毁（**介质恢复**）或误执行 `DELETE FROM orders;` 并提交时，原地重放会把误删一并重演[^14]。此时必须依托**物理基础备份**（`pg_basebackup`）加**连续 WAL 归档**。切记逻辑导出 **`pg_dump`** 只导出一致性 SQL/逻辑快照，不含物理页或 LSN 锚点，不能充当 WAL 重放起点[^14][^15]。`pg_basebackup -X stream` 生成的备份携带 `backup_manifest`，可用 `pg_verifybackup` 核验文件列表与校验和，但清单校验合格仍不替代真实恢复演习[^14][^16]。

在页级静默损坏防护上，**PostgreSQL 18 做出了默认行为变更**：`initdb` 初始化集群时现在**默认开启数据页校验和**（`data_checksums`，如要关闭须显式传入 `--no-data-checksums`）[^17]。从旧版本升级而来的集群若原未开启，可使用停机工具 `pg_checksums` 检查与补开[^18]。

### 时间线（Timeline）、PITR 与 RPO/RTO 指标

利用基础备份与归档重放到误删前命名恢复点并提升为主库时（**时间点恢复** PITR），PostgreSQL 会**递增时间线 ID**（Timeline ID，TLI），例如从 `1` 切到 `2`，并生成记录父时间线与精确切换 LSN 的 **`00000002.history`** 文件[^14]。时间线隔离了一切在分叉点之后仍存在于旧归档里的误删 WAL 段，防止恢复后的新库与旧时间线残余段混用或互相覆盖——在主备[故障切换与脑裂围栏](/posts/database-internals/replication-ha-consensus-foundations/#故障切换时间线对齐与脑裂围栏)中，`pg_rewind` 同样依赖 `.history` 文件对齐分叉历史[^14]。

灾备验收需要用两个指标量化：**RPO**（最多容忍丢失多少已确认数据，取决于同步复制等级与 WAL 归档延迟）与 **RTO**（从故障判定、拉取基础备份到 WAL 重放到位恢复业务查询的耗时预算）[^6][^14]。

:::caution[pg_ctl -m immediate 模拟进程崩溃，不代替掉电与校验和验证]
实验一用 `pg_ctl -m immediate` 模拟进程级意外中止，跳过关闭检查点以验证崩溃恢复路径；但它未切断 OS 页缓存与硬盘控制器的供电，不能代替针对宿主存储刷盘屏障的 `pg_test_fsync` 验证及跨故障域异地备份恢复演习[^8][^19]。
:::

## 实验：崩溃重启、PITR 与 ARIES 状态追踪

### 实验一：PostgreSQL 崩溃重启恢复（pg_ctl -m immediate）

在提供 PostgreSQL 18 服务端工具的 Unix 环境中，用普通账号创建独立的临时实例。脚本通过 `mktemp` 创建数据和日志所需的目录，连接只走该目录中的私有 Unix 套接字。若默认临时目录导致套接字路径超长，先将 `TMPDIR` 指向路径较短且可写的目录[^19]。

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

在 PostgreSQL 18.6 的一次实验中，查询仅剩 `acknowledged`，重启日志出现 `redo done`。验收时必须同时核对数据结果与恢复日志，单看其中一条都不足以证明经历过真正的崩溃恢复。

### 实验二：pg_basebackup 校验、PITR 与 WAL 检视命令

接续上个实验停止的 `$lab` 目录，开启 WAL 归档并制作物理基础备份，用 `pg_verifybackup` 校验清单后再制造“正常写入 → 命名恢复点 `'orders_checked'` → 误删全表”序列[^14][^16]：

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
SELECT pg_switch_wal();
SQL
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

PostgreSQL 18.6 实测中，`pg_verifybackup` 报告 `backup successfully verified`，日志确认停在 `orders_checked`，查询返回 `acknowledged` 与 `before-mistake`。读者还可对保留目录里的 WAL 段执行 `pg_waldump` 观察具体的资源管理器操作与检查点后首个修改携带的全页写（FPI）统计（确认两个实例均已停止后再清理 `$lab`）[^20]：

```bash frame="code"
seg=$(find "$lab/archive" -type f -name '00000001????????????????' | sort | tail -n 1)
[ -n "$seg" ] || { echo "No archived WAL segment found" >&2; exit 1; }
pg_waldump -p "$lab/archive" --stats=record "${seg##*/}"
```

### 实验三：Python ARIES 三阶段恢复与撤销中崩溃模拟

最后用一段 Python 模拟器演示 ARIES 恢复，复现上文推演的 `STEAL` 脏页落盘、`NO-FORCE` 丢页、模糊检查点 `TT`/`DPT`、**Undo 中途写完两条 CLR 后二次崩溃**，以及重启后沿 `undoNextLSN` 幂等收敛的全过程。

```python title="aries_recovery_sim.py"
from dataclasses import dataclass


@dataclass
class LogRecord:
    lsn: int
    kind: str  # BEGIN | UPDATE | COMMIT | END | BEGIN_CKPT | END_CKPT | CLR
    txn: str | None = None
    prev_lsn: int | None = None
    page: str | None = None
    before: int | None = None
    after: int | None = None
    undo_next_lsn: int | None = None
    ckpt_tt: dict[str, tuple[str, int]] | None = None
    ckpt_dpt: dict[str, int] | None = None


class AriesEngine:
    def __init__(self) -> None:
        self.disk: dict[str, tuple[int, int]] = {
            "P1_orders": (100, 0),
            "P2_stock": (10, 0),
            "P3_orders": (200, 0),
        }
        self.mem: dict[str, tuple[int, int]] = dict(self.disk)
        self.wal: list[LogRecord] = []
        self.next_lsn = 10
        self.master_ckpt_lsn: int | None = None
        self.tt: dict[str, tuple[str, int]] = {}  # txn -> (status, lastLSN)
        self.dpt: dict[str, int] = {}             # page -> recLSN

    def _emit(self, kind: str, **kwargs) -> LogRecord:
        rec = LogRecord(lsn=self.next_lsn, kind=kind, **kwargs)
        self.next_lsn += 10
        self.wal.append(rec)
        return rec

    def begin(self, txn: str) -> None:
        rec = self._emit("BEGIN", txn=txn, prev_lsn=None)
        self.tt[txn] = ("U", rec.lsn)

    def update(self, txn: str, page: str, new_val: int) -> None:
        old_val, _ = self.mem[page]
        prev = self.tt[txn][1]
        rec = self._emit("UPDATE", txn=txn, prev_lsn=prev, page=page, before=old_val, after=new_val)
        self.tt[txn] = ("U", rec.lsn)
        self.dpt.setdefault(page, rec.lsn)
        self.mem[page] = (new_val, rec.lsn)

    def commit(self, txn: str) -> None:
        prev = self.tt[txn][1]
        c_rec = self._emit("COMMIT", txn=txn, prev_lsn=prev)
        self._emit("END", txn=txn, prev_lsn=c_rec.lsn)
        self.tt.pop(txn, None)

    def fuzzy_checkpoint_begin(self) -> int:
        return self._emit("BEGIN_CKPT").lsn

    def fuzzy_checkpoint_end(self, begin_lsn: int) -> None:
        self._emit("END_CKPT", ckpt_tt=dict(self.tt), ckpt_dpt=dict(self.dpt))
        self.master_ckpt_lsn = begin_lsn

    def steal_page_to_disk(self, page: str) -> None:
        self.disk[page] = self.mem[page]
        self.dpt.pop(page, None)

    def simulate_crash(self) -> None:
        self.mem = dict(self.disk)
        self.tt.clear()
        self.dpt.clear()

    def recover(self, label: str, crash_after_clrs: int | None = None) -> None:
        print(f"=== {label} ===")
        by_lsn = {r.lsn: r for r in self.wal}

        # 1. Analysis Phase
        start_idx = next(i for i, r in enumerate(self.wal) if r.lsn == self.master_ckpt_lsn)
        tt: dict[str, tuple[str, int]] = {}
        dpt: dict[str, int] = {}
        for rec in self.wal[start_idx:]:
            if rec.kind == "END_CKPT":
                tt = dict(rec.ckpt_tt or {})
                dpt = dict(rec.ckpt_dpt or {})
            elif rec.kind == "BEGIN":
                tt[rec.txn] = ("U", rec.lsn)
            elif rec.kind in ("UPDATE", "CLR"):
                tt[rec.txn] = ("U", rec.lsn)
                if rec.page is not None:
                    dpt.setdefault(rec.page, rec.lsn)
            elif rec.kind == "COMMIT":
                tt[rec.txn] = ("C", rec.lsn)
            elif rec.kind == "END":
                tt.pop(rec.txn, None)

        redo_lsn = min(dpt.values()) if dpt else None
        print(f"  [Analysis] TT={tt}")
        print(f"  [Analysis] DPT={dpt}, RedoLSN={redo_lsn}")

        # 2. Redo Phase (Repeating History)
        if redo_lsn is not None:
            for rec in self.wal:
                if rec.lsn < redo_lsn or rec.kind not in ("UPDATE", "CLR"):
                    continue
                page = rec.page
                assert page is not None
                if page not in dpt or rec.lsn < dpt[page]:
                    print(f"  [Redo] LSN {rec.lsn} ({rec.kind} {page}): SKIP (not dirty at/after recLSN)")
                    continue
                cur_val, page_lsn = self.mem[page]
                if page_lsn >= rec.lsn:
                    print(f"  [Redo] LSN {rec.lsn} ({rec.kind} {page}): SKIP (pageLSN={page_lsn} >= {rec.lsn})")
                    continue
                assert rec.after is not None
                self.mem[page] = (rec.after, rec.lsn)
                print(f"  [Redo] LSN {rec.lsn} ({rec.kind} {page}): APPLY {cur_val}->{rec.after}, pageLSN={rec.lsn}")

        # 3. Undo Phase
        to_undo: dict[int, str] = {
            last_lsn: txn for txn, (status, last_lsn) in tt.items() if status == "U"
        }
        clrs_written = 0
        while to_undo:
            lsn = max(to_undo)
            txn = to_undo.pop(lsn)
            rec = by_lsn[lsn]
            if rec.kind == "CLR":
                print(f"  [Undo] LSN {lsn} (CLR {txn}): follow undoNextLSN={rec.undo_next_lsn}")
                if rec.undo_next_lsn is not None:
                    to_undo[rec.undo_next_lsn] = txn
                else:
                    end_rec = self._emit("END", txn=txn, prev_lsn=lsn)
                    print(f"  [Undo] wrote END LSN={end_rec.lsn} for {txn}")
                continue
            if rec.kind == "UPDATE":
                assert rec.page is not None and rec.before is not None
                cur_val, _ = self.mem[rec.page]
                next_undo = (
                    rec.prev_lsn
                    if rec.prev_lsn is not None and by_lsn[rec.prev_lsn].kind != "BEGIN"
                    else None
                )
                clr = self._emit(
                    "CLR",
                    txn=txn,
                    prev_lsn=tt[txn][1],
                    page=rec.page,
                    after=rec.before,
                    undo_next_lsn=next_undo,
                )
                tt[txn] = ("U", clr.lsn)
                self.mem[rec.page] = (rec.before, clr.lsn)
                print(
                    f"  [Undo] LSN {lsn} ({txn} {rec.page}): {cur_val}->{rec.before}, "
                    f"wrote CLR LSN={clr.lsn} (undoNextLSN={next_undo})"
                )
                clrs_written += 1
                if crash_after_clrs is not None and clrs_written >= crash_after_clrs:
                    self.steal_page_to_disk("P2_stock")
                    print("  !! CRASH #2 MID-UNDO (P2_stock flushed with CLR, P1_orders not flushed) !!")
                    self.simulate_crash()
                    return
                if next_undo is not None:
                    to_undo[next_undo] = txn
                else:
                    end_rec = self._emit("END", txn=txn, prev_lsn=clr.lsn)
                    print(f"  [Undo] wrote END LSN={end_rec.lsn} for {txn}")

        for page, val in self.mem.items():
            self.disk[page] = val
        print(f"  [Final Disk] {self.disk}")


def main() -> None:
    eng = AriesEngine()
    eng.begin("T1")
    eng.update("T1", "P1_orders", 150)  # committed later, never flushed (NO-FORCE)
    eng.begin("T2")
    eng.update("T2", "P2_stock", 8)
    ckpt = eng.fuzzy_checkpoint_begin()
    eng.fuzzy_checkpoint_end(ckpt)
    eng.commit("T1")
    eng.begin("T3")
    eng.update("T3", "P3_orders", 250)  # uncommitted, stays in buffer
    eng.update("T3", "P2_stock", 5)    # uncommitted, stolen to disk!
    eng.steal_page_to_disk("P2_stock") # STEAL: P2 on disk has val=5, pageLSN=110
    eng.update("T2", "P1_orders", 160) # uncommitted T2 dirties P1 after T1

    print(f"Disk right before Crash #1: {eng.disk}")
    eng.simulate_crash()
    eng.recover("Recovery Run #1 (crashes mid-Undo)", crash_after_clrs=2)
    eng.recover("Recovery Run #2 (resumes idempotently from CLRs)")

    assert eng.disk["P1_orders"][0] == 150
    assert eng.disk["P2_stock"][0] == 10
    assert eng.disk["P3_orders"][0] == 200


if __name__ == "__main__":
    main()
```

下面的运行结果展示了两次崩溃前后各页和日志的状态。

```text
Disk right before Crash #1: {'P1_orders': (100, 0), 'P2_stock': (5, 110), 'P3_orders': (200, 0)}
=== Recovery Run #1 (crashes mid-Undo) ===
  [Analysis] TT={'T2': ('U', 120), 'T3': ('U', 110)}
  [Analysis] DPT={'P1_orders': 20, 'P2_stock': 40, 'P3_orders': 100}, RedoLSN=20
  [Redo] LSN 20 (UPDATE P1_orders): APPLY 100->150, pageLSN=20
  [Redo] LSN 40 (UPDATE P2_stock): SKIP (pageLSN=110 >= 40)
  [Redo] LSN 100 (UPDATE P3_orders): APPLY 200->250, pageLSN=100
  [Redo] LSN 110 (UPDATE P2_stock): SKIP (pageLSN=110 >= 110)
  [Redo] LSN 120 (UPDATE P1_orders): APPLY 150->160, pageLSN=120
  [Undo] LSN 120 (T2 P1_orders): 160->150, wrote CLR LSN=130 (undoNextLSN=40)
  [Undo] LSN 110 (T3 P2_stock): 5->8, wrote CLR LSN=140 (undoNextLSN=100)
  !! CRASH #2 MID-UNDO (P2_stock flushed with CLR, P1_orders not flushed) !!
=== Recovery Run #2 (resumes idempotently from CLRs) ===
  [Analysis] TT={'T2': ('U', 130), 'T3': ('U', 140)}
  [Analysis] DPT={'P1_orders': 20, 'P2_stock': 40, 'P3_orders': 100}, RedoLSN=20
  [Redo] LSN 20 (UPDATE P1_orders): APPLY 100->150, pageLSN=20
  [Redo] LSN 40 (UPDATE P2_stock): SKIP (pageLSN=140 >= 40)
  [Redo] LSN 100 (UPDATE P3_orders): APPLY 200->250, pageLSN=100
  [Redo] LSN 110 (UPDATE P2_stock): SKIP (pageLSN=140 >= 110)
  [Redo] LSN 120 (UPDATE P1_orders): APPLY 150->160, pageLSN=120
  [Redo] LSN 130 (CLR P1_orders): APPLY 160->150, pageLSN=130
  [Redo] LSN 140 (CLR P2_stock): SKIP (pageLSN=140 >= 140)
  [Undo] LSN 140 (CLR T3): follow undoNextLSN=100
  [Undo] LSN 130 (CLR T2): follow undoNextLSN=40
  [Undo] LSN 100 (T3 P3_orders): 250->200, wrote CLR LSN=150 (undoNextLSN=None)
  [Undo] wrote END LSN=160 for T3
  [Undo] LSN 40 (T2 P2_stock): 8->10, wrote CLR LSN=170 (undoNextLSN=None)
  [Undo] wrote END LSN=180 for T2
  [Final Disk] {'P1_orders': (150, 130), 'P2_stock': (10, 170), 'P3_orders': (200, 150)}
```

## 总结

- **`STEAL` + `NO-FORCE`** 赋予缓冲池换出与懒刷盘自由，由 **WAL 先写规则**保证脏页刷盘前日志必先落盘、提交答复前 `COMMIT` 记录必已持久化。
- 生理日志兼顾紧凑体积与单页 `pageLSN` 幂等性；组提交把并发提交合并到一次 `fsync`，仍需存储硬件真实兑现刷盘屏障。
- 模糊检查点通过快照状态表与锚定起点 `REDO` 指针避免停顿；检查点后首改页面的 FPI 为恢复时重建撕裂页提供完整基线，也会增加 WAL 写入量。
- ARIES 的 Analysis、Repeating History Redo 与带 `undoNextLSN` 的 `CLR` 保证即使在 Undo 中途多次崩溃仍能幂等收敛。
- PostgreSQL 借由 `pg_xact` 与 MVCC 可见性跳过普通堆行 loser-undo（保留 `pg_twophase`）；介质损坏与误删恢复依赖物理 `pg_basebackup`、`data_checksums`、WAL 归档及隔离分支的**时间线 ID**（`.history`）。

到这里，单机存储、并发控制与崩溃恢复已形成闭环。一旦把同一条 WAL 流发往远端物理备库，主库确认提交后，备库为何有时收到日志却读不到订单？主备切换后，新时间线怎样标记分叉，又靠什么机制阻止旧主继续接受写入？下一篇[《数据库内核（九）：复制延迟、高可用切换与共识》](/posts/database-internals/replication-ha-consensus-foundations/#单主多主与无主复制模型)将进入分布式复制与共识世界。

## 延伸阅读

- C. Mohan 等，[ARIES: A Transaction Recovery Method Supporting Fine-Granularity Locking and Partial Rollbacks Using Write-Ahead Logging](https://research.ibm.com/publications/aries-a-transaction-recovery-method-supporting-fine-granularity-locking-and-partial-rollbacks-using-write-ahead-logging)（ACM TODS 1992）——恢复算法原典论文，详述部分回滚与嵌套顶层动作扩展。
- [CMU 15-445/645, Database Logging](https://15445.courses.cs.cmu.edu/fall2025/notes/21-logging.pdf) 与 [Database Crash Recovery](https://15445.courses.cs.cmu.edu/fall2025/notes/22-recovery.pdf)——配有完整图解的 `STEAL`/`NO-FORCE` 与 ARIES 讲义。
- [PostgreSQL 18, WAL Internals](https://www.postgresql.org/docs/18/wal-internals.html) 与 [Reliability](https://www.postgresql.org/docs/18/wal-reliability.html)——深入了解控制文件、段命名、磁盘写缓存与 `pg_test_fsync` 实测。

[^1]: [CMU 15-445/645, Database Logging](https://15445.courses.cs.cmu.edu/fall2025/notes/21-logging.pdf)——对比 `STEAL`/`NO-STEAL` 与 `FORCE`/`NO-FORCE` 策略组合、物理/逻辑/生理日志粒度及组提交机制。

[^2]: [PostgreSQL 18, Write-Ahead Logging](https://www.postgresql.org/docs/18/wal-intro.html)——解释 WAL 先写规则、提交时免去全数据页同步刷盘，以及多会话合并刷新日志的机制。

[^3]: [PostgreSQL 18, WAL Internals](https://www.postgresql.org/docs/18/wal-internals.html)——说明 WAL 字节流切段、资源管理器派发、`pg_control`、`REDO` 指针与生理重放原理。

[^4]: PostgreSQL 18 源码头文件，[`XLogRecord` (`xlogrecord.h`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/include/access/xlogrecord.h)——定义 WAL 记录头部的 `xl_tot_len`、`xl_xid`、`xl_prev`、`xl_rmid`、`xl_info` 与 `xl_crc`（CRC-32C）字段。

[^5]: [PostgreSQL 18, Database Page Layout](https://www.postgresql.org/docs/18/storage-page-layout.html)——定义页头 8 字节 `pd_lsn` 如何记录最后修改该物理页面的 WAL 位置。

[^6]: [PostgreSQL 18, WAL Configuration](https://www.postgresql.org/docs/18/wal-configuration.html)——说明平滑检查点 `checkpoint_completion_target`、`REDO` 起点与完成时刻的区别，以及 `full_page_writes` 防页撕裂与日志写放大权衡。

[^7]: [PostgreSQL 18, WAL Settings](https://www.postgresql.org/docs/18/runtime-config-wal.html)——界定 `fsync`、`synchronous_commit`、`commit_delay` 与 `full_page_writes` 的持久化保障边界。

[^8]: [PostgreSQL 18, Reliability](https://www.postgresql.org/docs/18/wal-reliability.html)与 [`pg_test_fsync`](https://www.postgresql.org/docs/18/pgtestfsync.html)——说明页缓存、非易失写缓存与 `wal_sync_method` 造成的故障边界。

[^9]: C. Mohan 等，[ARIES: A Transaction Recovery Method](https://research.ibm.com/publications/aries-a-transaction-recovery-method-supporting-fine-granularity-locking-and-partial-rollbacks-using-write-ahead-logging)（ACM TODS 1992）与 [CMU 15-445/645, Database Crash Recovery](https://15445.courses.cs.cmu.edu/fall2025/notes/22-recovery.pdf)——给出模糊检查点 `TT`/`DPT`、Analysis、Repeating History Redo、`pageLSN` 跳重做与带 `undoNextLSN` 的 `CLR` 幂等撤销算法。

[^10]: [MySQL 8.4 Reference Manual, InnoDB Doublewrite Buffer](https://dev.mysql.com/doc/refman/8.4/en/innodb-doublewrite-buffer.html)——解释 InnoDB 通过双写缓冲区防护页撕裂的机制。

[^11]: PostgreSQL 18 源码实现，[`xlogrecovery.c`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/transam/xlogrecovery.c)与 [`heapam_visibility.c`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/heapam_visibility.c)——分别实现 FPI 无条件恢复、`pd_lsn` 跳过重做以及基于 CLOG 与 MVCC 过滤未提交堆行而无需全库 loser-undo。

[^12]: [PostgreSQL 18, Unlogged Tables](https://www.postgresql.org/docs/18/sql-createtable.html)——说明 `UNLOGGED` 表不记录正常 WAL 并在崩溃重启后截断重置为空表的行为。

[^13]: [PostgreSQL 18, Two-Phase Transactions](https://www.postgresql.org/docs/18/two-phase.html)——解释 `PREPARE TRANSACTION` 将预备事务持久保存在磁盘并在恢复后继续持锁等待决议的路径。

[^14]: [PostgreSQL 18, Continuous Archiving and Point-in-Time Recovery](https://www.postgresql.org/docs/18/continuous-archiving.html)——完整定义 `archive_command`、`restore_command`、`recovery.signal`、PITR 恢复目标、Timeline ID 递增与 `.history` 文件防分支覆盖机制。

[^15]: [PostgreSQL 18, `pg_dump`](https://www.postgresql.org/docs/18/app-pgdump.html)——说明逻辑导出的一致性快照边界及其无法充当 WAL 重放起点的原因。

[^16]: [PostgreSQL 18, `pg_verifybackup`](https://www.postgresql.org/docs/18/app-pgverifybackup.html)——定义基于 `backup_manifest` 与文件校验和的物理备份校验范围及真实恢复验证要求。

[^17]: [PostgreSQL 18, `initdb`](https://www.postgresql.org/docs/18/app-initdb.html)——规定 PostgreSQL 18 初始化新集群默认开启数据页校验和，并新增 `--no-data-checksums` 显式关闭选项。

[^18]: [PostgreSQL 18, `pg_checksums`](https://www.postgresql.org/docs/18/app-pgchecksums.html)——说明对停机状态的集群离线校验、开启或关闭数据页校验和的操作。

[^19]: [PostgreSQL 18, `pg_ctl`](https://www.postgresql.org/docs/18/app-pg-ctl.html)——区分 `immediate`（直接中止进程触发恢复）、`fast` 与 `smart` 停机模式。

[^20]: [PostgreSQL 18, `pg_waldump`](https://www.postgresql.org/docs/18/pgwaldump.html)——介绍解析显示 WAL 段文件内各资源管理器记录、LSN、`xl_prev` 与全页写统计的命令行工具。
