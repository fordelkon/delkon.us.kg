---
title: "数据库内核（八）：WAL、ARIES 与时间点恢复"
description: "从两笔订单的崩溃现场出发，解释 WAL、检查点与 ARIES 恢复，并验证 PostgreSQL 的重启和时间点恢复。"
publishDate: "2027-01-14T12:00:00+08:00"
tags: ["database", "rust"]
---

订单 `A` 的客户端已收到 `COMMIT` 成功，订单 `B` 刚执行 `INSERT`，数据库就在提交前崩溃了。此时 `B` 的改动可能已经随淘汰页写入磁盘，`A` 的改动却还留在缓冲池。重启后，查询必须读得出 `A`，也必须排除 `B`。恢复程序凭什么判断两笔订单的状态？

进程仍在运行时，[事务隔离](/posts/database-internals/transactions-isolation-anomalies/#事务边界并发历史与调度理论)与[快照可见性](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)决定事务能读到哪些版本。崩溃重启后，内存状态已全部丢失，恢复程序只能从磁盘残留的数据页与日志重建这些判断。下文先说明预写日志与模糊检查点各自保留了什么持久化边界，再用同一段崩溃历史对照经典 ARIES 协议与 PostgreSQL 的恢复路径。

## WAL 先写规则、日志格式与组提交

### 缓冲池的 STEAL / NO-FORCE 恢复契约

[《数据库内核（三）：数据页、堆文件与缓冲池》](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)说明了事务先在缓冲池改页标脏。围绕“未提交脏页能否换出”和“提交时是否强迫全脏页刷盘”，缓冲池有两种极端组合[^1]：

| 策略组合 | 运行期约束 | 带来的恢复责任 |
| --- | --- | --- |
| `NO-STEAL` + `FORCE` | 未提交脏页不准换出；提交前必须把全部脏页写回 | 恢复逻辑极简，但大事务撑爆内存且提交随机刷盘拖垮吞吐 |
| `STEAL` + `NO-FORCE` | 允许换出未提交脏页（`STEAL`）；`COMMIT` 时不强制数据页刷盘（`NO-FORCE`） | `STEAL` 要求支持 Undo 撤回未提交改动；`NO-FORCE` 要求支持 Redo 重放已提交改动 |

现代 OLTP 数据库几乎一律采用 `STEAL` + `NO-FORCE`，并用**预写日志**（Write-Ahead Log，WAL）把随机数据页修改转化为顺序日志持久化[^1][^2]。设 `flushed_lsn` 为当前已通过刷盘（如 `fsync`）安全落盘的最高日志位置，WAL 约束两条不可违背的顺序边界：

1. **脏页刷盘前先落日志**：缓冲池写回脏页 `P` 之前，描述其修改的 WAL 必须先持久化，即 `flushed_lsn` 必须大于或等于页头记录的 `pageLSN`（PostgreSQL 中称为 `pd_lsn`）；
2. **提交确认前先落日志**：本地同步提交在答复客户端成功前，包含该事务 `COMMIT` 记录末尾在内的全部日志必须已持久化（`flushed_lsn` 越过 `COMMIT` 记录末尾）[^2]。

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

日志记到哪一层，直接决定重放与撤销所需的信息粒度[^1]。**物理日志**（physical logging）记录修改前后的字节快照，遇到[B+ 树分裂](/posts/database-internals/indexes-btree-lsm-concurrency/#b-树结构分裂合并与物理设计)等页内大范围搬移时，日志体积会剧烈膨胀。**逻辑日志**（logical logging）记录高层语句或操作，通常更紧凑，但崩溃后无法确定某页到底执行到了哪一步。**生理日志**（physiological logging）在记录中给出物理页号，再描述该页内部的逻辑修改，把多页操作拆成可逐页独立判断的原子记录，是 ARIES 与现代关系型内核的主流选择[^1]。

以 PostgreSQL 18 的 `XLogRecord` 二进制头部为例，关键字段直接服务于重放校验[^4]：

| 字段 | 恢复职责 |
| --- | --- |
| `xl_tot_len` | 当前 WAL 记录的总字节长度 |
| `xl_xid` | 生成本记录的事务 ID |
| `xl_prev` | 指向前一条记录起始字节偏移的反向指针（校验断裂即判定有效日志尾端结束） |
| `xl_rmid` / `xl_info` | 资源管理器 ID（如 `Heap`、`Btree`，事务管理器的内部代号为 `Xact` 而 `pg_waldump` 显示为 `Transaction`）与记录子类型，决定派发给哪个重做函数[^3] |
| `xl_crc` | 覆盖记录头与载荷的 CRC-32C 校验和，拦下半条残缺或损坏记录 |

每条记录在全局日志流中的字节偏移称为**日志序列号**（Log Sequence Number，LSN，如 `0/1A00040`），数据页头的 `pd_lsn` 登记最后修改该页那条 WAL 记录的结束位置 `EndRecPtr`——记录末尾位置而非起点，使得检验 `flushed_lsn >= pd_lsn` 时整条日志必已完整落盘[^5][^11]。磁盘上 `pg_wal` 按固定段大小（默认 `16 MiB`，可在 `initdb` 时通过 `--wal-segsize` 调整）切片保存，24 位十六进制段名由 8 位时间线 ID、8 位逻辑日志号与 8 位段序号拼接而成（如 `000000010000000000000001`）[^3]。

日志里还要写进多少信息，取决于配置项 `wal_level`：`minimal` 仅保留本地崩溃恢复所需的最低限度记录（允许部分批量操作跳过完整页日志，但不能做连续归档或复制）；默认的 `replica` 补足物理流式复制与时间点恢复归档所需元数据；`logical` 再补充逻辑解码所需的目录与行标识上下文，支撑变更数据捕获（CDC，其异步消费水位与对账恢复边界见[第十一篇的对账与恢复路径](/posts/database-internals/denormalization-query-oriented-modeling/#对账基准新鲜度与恢复路径)）[^7]。

### 组提交、WAL 缓冲环与持久化边界

若每个事务提交都要各等一次独立 `fsync`，刷盘延迟会直接锁死并发吞吐。PostgreSQL 用大小由 `wal_buffers` 控制的共享内存环暂存 WAL：多个后端先并行把日志拷入缓冲环，再由率先到达的领队后端把 WAL 一次刷到足够远的位置，替窗口内的全部待提交事务合并完成持久化——这称为**组提交**（group commit）。`commit_delay` 与 `commit_siblings` 控制何时略作等待，让更多活跃事务搭上同一次刷盘[^6][^7]。

工程上必须分清三条持久化边界[^7][^8]：

1. **延迟刷盘 vs 放弃刷盘序**：`synchronous_commit = off` 只是不等日志刷盘就提早答复客户端，宕机会丢失近期少数已确认提交但不会破坏 WAL 先写顺序；而 `fsync = off` 直接放弃刷盘屏障，OS 崩溃或断电可能让数据页先于日志落盘，造成不可恢复的物理损坏[^7][^8]。
2. **同步系统调用与目录项落盘**：Linux 上默认的 `wal_sync_method` 多为跳过非必要文件元数据的 `fdatasync`，若配置 `open_sync` 或 `open_datasync`，PostgreSQL 会在支持该标志的平台上同时启用 `O_DIRECT` 绕过 OS 页缓存直接写入存储[^7][^8]。同时，新建或切换 WAL 段文件后，引擎必须对父目录 `pg_wal` 执行目录 `fsync`，否则文件自身内容虽已落盘，断电后目录项仍可能丢失[^8]。
3. **硬件写缓存与断电保护**：若底层磁盘、RAID 卡或企业级 NVMe SSD 启用了无后备电池（BBU）或**断电保护**（Power Loss Protection，PLP）电容保护的易失写回缓存，向操作系统谎报“已落盘”，已确认的事务仍会在掉电时蒸发。[pg_test_fsync](https://www.postgresql.org/docs/18/pgtestfsync.html) 能比较不同同步方法的吞吐耗时，却测不出硬件是否虚报落盘；重要集群应核对设备 PLP/BBU 策略并在可销毁环境做真实掉电演练[^8]。

## 模糊检查点与页撕裂防护

### 模糊检查点与控制文件 REDO 指针

每次重启都从 `LSN = 0` 重放完全不切实际，因此数据库通过检查点周期性推进恢复起点并回收旧 WAL 段[^6]。早期停顿全部业务写入、把缓冲池全部脏页一口气刷净的**锐检查点** / **一致性检查点**（sharp / consistent checkpoint）在几十 GB 缓冲池上会引发秒级卡顿，现代内核普遍采用不阻塞正常读写并发的**模糊检查点**（fuzzy checkpoint）[^6][^9]：

- **ARIES 模糊检查点**：先写出 `BeginCkpt(LSN_b)` 锚定起点，随后业务照常改页，后台继续异步刷脏；待写入 `EndCkpt` 时顺带记下该时间窗对应的**事务表**（Transaction Table，TT）与**脏页表**（Dirty Page Table，DPT）快照，并把控制主记录更新为指向 `LSN_b`[^9]。
- **PostgreSQL 检查点**：由 `checkpoint_timeout` 到期或未回收 WAL 接近软上限 `max_wal_size` 时触发，`checkpointer` 在检查点开始瞬间定下 `REDO` 指针位置，随后按 `checkpoint_completion_target`（默认 `0.9`）平滑分散写回开始前已变脏的页，最后写入 `CHECKPOINT_ONLINE` 记录并原子更新控制文件 `pg_control`[^3][^6]。

:::important[千万别把 pg_control 的 REDO 位置当成检查点结束时刻]
平滑刷盘期间业务事务仍在继续改脏新页面，因此检查点完成并不代表缓冲池里没有脏页。`pg_control` 记录的 `REDO` LSN 必须锚定在检查点开始那一刻，重启才能重放到所有在检查点过程中新变脏、尚未被本轮刷走的页面改动[^3][^6]。
:::

### 页撕裂、全页写（FPW）与整页镜像（FPI）写放大

PostgreSQL 数据页是 `8 KiB`（InnoDB 为 `16 KiB`），而 OS 页常为 `4 KiB`、磁盘扇区为 `512 B` 或 `4 KiB`。脏页刷盘途中掉电可能产生**页撕裂**（torn page）：前半块写了带新 `pd_lsn` 的新字节，后半块仍是旧页碎片，令页内生理差值无法正确施加[^6]。

PostgreSQL 默认启用**全页写**（Full-Page Writes，FPW，`full_page_writes = on`）：每次检查点之后，任一数据页第一次在内存中被修改时，WAL 记录不仅记生理操作，还会附带一份压缩或跳过页内空闲洞的**整页镜像**（Full-Page Image，FPI）；同一页在下次检查点前的后续修改则只需记紧凑差值[^6][^7]。重启重放时，引擎遇到 FPI 就无条件先用它覆写目标页，把可能撕裂的物理块洗回完整基线再继续应用后续差值[^11]。

FPW 的代价是 WAL 写放大：检查点越频繁（`checkpoint_timeout` 或 `max_wal_size` 越小），Redo 区间和恢复耗时越短，但热页在每轮检查点后重复首次修改附带的 FPI 越多[^6]。可开启 `wal_compression`（支持 `pglz`、`lz4`、`zstd`）用少量 CPU 压缩 WAL 里的 FPI，折中磁盘写入与复制带宽[^6][^7]。此外，结合[第七篇对提示位与页校验和的分析](/posts/database-internals/mvcc-snapshot-isolation-ssi/#元组头-xminxmaxclog-与-hint-bits)，PostgreSQL 18 默认开启 `data_checksums` 后，内核判断宏 `XLogHintBitIsNeeded()` 恒为真——哪怕只是纯 `SELECT` 扫描首次为元组头补设提示位而标脏页面，检查点后的首次标脏仍会写出带 FPI 的 `XLOG_FPI_FOR_HINT` 记录，以免页撕裂破坏整页校验和[^6][^17][^21]。

MySQL InnoDB 采取另一路线：在独立双写文件区维护**双写缓冲区**（doublewrite buffer），刷脏前先把一批脏页**顺序**写入双写区并执行**单次 `fsync`** 落盘，再随机写回各表空间目标页——避免在 redo log 里膨胀 FPI，代价是脏页数据本身落盘写两遍[^10]。

## ARIES 恢复协议：分析、重做与撤销

### 事务表（TT）与脏页表（DPT）的核心字段

1992 年 Mohan 等人提出的 **ARIES** 算法通过页头 `pageLSN`、日志反向指针 `prevLSN` 与两张内存状态表协同完成任意并发交错下的故障恢复[^1][^9]：

| 状态表 | 核心字段 | 恢复语义 |
| --- | --- | --- |
| 事务表（TT） | `txn_id`、`status`（`U` 未完成 / `C` 提交中）、`lastLSN` | 定位崩溃时的未完成事务集合（Losers）及逆向撤销起点 |
| 脏页表（DPT） | `page_id`、`recLSN` | 记录该页自上次刷盘后最早变脏的 LSN，定出 Redo 扫描下界 |

### 分步推演：Analysis、Redo（重演历史）与 Undo（CLR 补偿）

追踪一组覆盖 `STEAL`、`NO-FORCE`、检查点窗口并发日志与撤销中途再崩溃的完整例子（与后文 Rust 模拟器一一对应）。初始磁盘三页干净：`P1=(100, 0)`、`P2=(10, 0)`、`P3=(200, 0)`：

1. `T1` 开始（`10`）改 `P1: 100->150`（`20`）；`T2` 开始（`30`）改 `P2: 10->8`（`40`）。
2. **模糊检查点启动**：`BeginCkpt`（`50`）抓下当时内存快照 `TT={T1:(U,20), T2:(U,40)}` 与 `DPT={P1:20, P2:40}`。
3. **检查点窗口内的并发写入**：在 `EndCkpt` 写出之前业务照常推进：`T3` 开始（`60`）改 `P3: 200->250`（`70`）；`T2` 再改 `P2: 8->7`（`80`, `prevLSN=40`）；`T1` 写出 `Commit`（`90`, `status=C`，刷盘确认提交但尚未写出 `End`）；随后 `EndCkpt`（`100`）落盘，主记录指向 `50`。
4. **WAL 先写守护与 `STEAL`**：`T3` 改 `P2: 7->5`（`110`, `prevLSN=70`）。若此时直接把 `P2` 刷盘，因 `pageLSN=110 > flushed_lsn=100` 会被 WAL 先写规则拦截；先把 WAL 刷至 `110` 后，`STEAL` 才把 `P2=(5, 110)` 写回磁盘（此时盘上 `P2` 已混入未提交的 `T2` 与 `T3` 修改）。
5. `T2` 改 `P1: 150->160`（`120`, `prevLSN=80`），WAL 刷至 `120` 后发生 **Crash #1**（已提交的 `T1` 改动因 `NO-FORCE` 仍留在磁盘旧值 `100`）。

```mermaid title="prevLSN 反向链与 CLR.undoNextLSN 跨二次崩溃跳转结构" description="左支为事务 T2 写入时沿 prevLSN 串联的反向链，右支为崩溃后 Undo 生成的补偿日志（CLR）链。Crash #1 后写入 CLR 140（undoNextLSN=80）随即发生 Crash #2；重启先在 Redo 重放 CLR 140，Undo 再沿 undoNextLSN 直接跳过 120 指向 80，依次产出 CLR 160、CLR 190 与 END 200。"
flowchart TB
  subgraph prev_chain["正常写入链：prevLSN 反向指针"]
    u120["120: Update P1 (150→160)"] -->|"prevLSN"| u80["80: Update P2 (8→7)"]
    u80 -->|"prevLSN"| u40["40: Update P2 (10→8)"]
    u40 -->|"prevLSN"| b30["30: Begin(T2)"]
  end
  subgraph clr_chain["崩溃恢复链：CLR 与 undoNextLSN 跳转"]
    c1["Crash #1"] -->|"Run #1 撤销 120"| clr140["140: CLR P1=150<br/>undoNextLSN=80"]
    clr140 --> c2["Crash #2<br/>Redo 重放 CLR 140"]
    clr160["160: CLR P2=8<br/>undoNextLSN=40"]
    clr190["190: CLR P2=10<br/>undoNextLSN=None"] --> end200["200: End(T2)"]
  end
  u120 --> c1
  c2 -.->|"Run #2 跳过 120 直达 80"| u80
  u80 -->|"撤销 80"| clr160
  clr160 -.->|"undoNextLSN=40"| u40
  u40 -->|"撤销 40"| clr190
  class b30,u40,u80,u120 actor
  class c1,c2 risk
  class clr140,clr160,clr190 state
  class end200 result
```

重启后 ARIES 三阶段按如下轨迹收敛[^9]：

- **分析阶段**（Analysis）：从主记录指向的 `BeginCkpt(50)` 顺扫到末尾（`120`）。在 `EndCkpt(100)` 处把快照与 `50..100` 间并发出现的更新合并（同一事务取更大 LSN、同一脏页取更早 `recLSN`，并忽略期间已 `End` 的事务），随后对 `status=C` 的 `T1` 补写 `End(130)` 移出 `TT`，得到失败集合 `TT={T2:(U,120), T3:(U,110)}` 与 `DPT={P1:20, P2:40, P3:70}`（`P2` 虽已刷盘，但刷盘不写日志故保守留在 `DPT`），算出 `RedoLSN = min(20, 40, 70) = 20`。
- **重做阶段**（Redo，重演历史）：从 `LSN 20` 顺扫至末尾，重放一切 `Update` 与 `CLR`（包括未提交的 `T2`、`T3`）以还原崩溃前精确页状态供生理撤销。仅当页不在 `DPT`、记录早于 `recLSN` 或磁盘 `pageLSN >= record.LSN` 时跳过：因此 `P1` 应用 `20`、`120`，`P3` 应用 `70`，而早已刷盘的 `P2`（`pageLSN=110`）跳过 `40`、`80`、`110`。
- **撤销阶段**（Undo）与 CLR 幂等重入：将所有失败事务 `lastLSN` 放入最大有序集合 `{120(T2), 110(T3)}`，按 LSN 从大到小单趟逆扫：
  1. 撤销 `120`（`T2` 改 `P1` 退回 `150`），写**补偿日志记录**（Compensation Log Record，CLR）`LSN 140` 并置 `undoNextLSN = 80`；
  2. 撤销 `110`（`T3` 改 `P2` 退回 `7`），写 `CLR 150` 并置 `undoNextLSN = 70`；
  3. 若此时发生 Crash #2（设 WAL 刷至 `150` 且 `P2` 带 `CLR 150` 已刷盘而 `P1` 未刷盘）：重启再次 Analysis（`T1` 已有 `End 130`，`TT={T2:(U,140), T3:(U,150)}`）并 Redo（`P1` 依次重演 `20->120->CLR 140` 回到 `150`，`P2` 因 `pageLSN=150` 全部跳过，`P3` 重放 `70` 回到 `250`）。进入 Undo 面对 `{150(CLR), 140(CLR)}` 时，**ARIES 绝不撤销 CLR**，而是直接沿着 `undoNextLSN` 跳回尚未撤销的 `80`（`T2` 改 `P2: 7->8` 写 `CLR 160` 指向 `40`）、`70`（`T3` 改 `P3: 250->200` 写 `CLR 170` 后写 `End 180`）与 `40`（`T2` 改 `P2: 8->10` 写 `CLR 190` 后写 `End 200`）[^9]。已持久化的 CLR 让每次重启跳过已完成补偿的操作；只要系统随后获得足够长的无故障窗口，撤销就能彻底收尾。

## PostgreSQL 恢复机制与备份时间线

### 为什么 PostgreSQL 跳过普通堆行的 ARIES Loser-Undo

PostgreSQL 同样使用 `STEAL` + `NO-FORCE`，但启动日志只见 `redo done` 而不见 ARIES 式全库 loser-undo 扫描，原因在于它依托[第七篇介绍的 MVCC 追加版本结构](/posts/database-internals/mvcc-snapshot-isolation-ssi/#mvcc-存储模型追加版本链与回滚日志)与共享进程数组[^11][^21]：

| 恢复环节 | 经典 ARIES（原地覆盖模型） | PostgreSQL 18（追加 MVCC 模型） |
| --- | --- | --- |
| 起点定位 | Analysis 重建动态 TT 与 DPT，从 `min(recLSN)` 起步 | 从 `pg_control` 定位有效检查点里的 `REDO` 指针起步（有 `backup_label` 时以它为准）[^3][^11] |
| 重放判定 | `pageLSN >= record.LSN` 跳过，否则重演历史 | 各资源管理器（如 `Heap`、`Btree`、`Transaction`）以 `pd_lsn`（记录末尾 `EndRecPtr`）跳过旧日志；遇到 FPI 则无条件整页覆写防撕裂[^3][^5][^11] |
| 未提交写入 `B` | 原地覆盖了旧数据，必须反向扫链并写 CLR 还原 | 共享内存 `ProcArray` 重启后清空，且 `pg_xact` 中 `B` 非 `COMMITTED`；后续查询懒惰视为已中止并置 `HEAP_XMIN_INVALID` 跳过，由 `VACUUM` 清理[^11][^21] |

具体而言，运行期活跃事务登记在共享内存 `ProcArray` 中，最终提交或中止状态持久记入 `pg_xact`（CLOG）。崩溃重启后 `ProcArray` 归零，Redo 阶段也只重放已经写入日志的页变化与已落盘的提交状态；尚未提交便崩溃的事务，在 `pg_xact` 里始终处于非 `COMMITTED` 状态。恢复完成后，任何查询扫描到这类元组，只要确认其 `t_xmin` 不在当前 `ProcArray` 且 `pg_xact` 非 `COMMITTED`，就懒惰将其判为已中止，并可顺手在元组头 `t_infomask` 打上 `HEAP_XMIN_INVALID` 提示位供[可见性判定](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)永久跳过与后续 `VACUUM` 回收——因此普通堆修改根本不需要写 Undo 前像与 CLR[^11][^21]。

但不能把这套机制泛化到所有对象：使用[分布式两阶段提交](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)的 `PREPARE TRANSACTION` 会将状态落入 `pg_twophase` 并在恢复后继续持锁等待提交或回滚[^13]；而 `UNLOGGED` 表崩溃恢复时会直接整表截断清空[^12]。

### 物理备份、逻辑导出与校验和

原地 WAL 重放只处理进程崩溃（崩溃恢复）；遭遇磁盘损毁（介质恢复）或误执行 `DELETE FROM orders;` 并提交时，原地重放会把误删一并重演[^14]。此时必须依托**物理基础备份**（physical base backup，如 `pg_basebackup`）加**连续 WAL 归档**（continuous archiving）。逻辑导出工具 `pg_dump` 只导出一致性逻辑快照，不含物理页或 LSN 锚点，不能充当 WAL 重放起点[^14][^15]。`pg_basebackup -X stream` 生成的备份携带 `backup_manifest`，可用 `pg_verifybackup` 核验文件列表与校验和，但清单校验合格仍不替代真实恢复演习[^14][^16]。

理解在线物理备份怎样避开 `pg_control` 漂移陷阱尤为关键：拷贝物理文件期间主库仍在产生新检查点，`pg_control` 里的 `REDO` 指针会不断前移；因此 `pg_basebackup` 会在备份根目录写入 `backup_label`，记录备份开始时刻的检查点与起始 WAL 位置。从基础备份启动恢复时，只要目录下存在 `backup_label`，PostgreSQL 就会强制以它覆盖 `pg_control` 中的检查点起点，从备份开头重放全量变更直至达到一致性后再移除该文件；人工误删 `backup_label` 会让恢复轻信较新的 `pg_control` 而跳过必要日志，引发静默数据损坏[^11][^14]。

在页级静默损坏防护上，PostgreSQL 18 在 `initdb` 初始化新集群时已默认开启数据页校验和（`data_checksums`，如要关闭须显式传入 `--no-data-checksums`）[^17]。从旧版本升级而来的集群若原未开启，可使用停机工具 `pg_checksums` 检查与补开[^18]。

### 时间线（Timeline）、PITR 与 RPO/RTO 指标

利用基础备份与归档重放到误删前停下并提升为主库时，称为**时间点恢复**（Point-in-Time Recovery，PITR）。恢复目标除了命名恢复点 `recovery_target_name`，工程上最常用 `recovery_target_time`（按时间戳止步）与 `recovery_target_lsn`（按精确 LSN 止步）；配合默认的 `recovery_target_action = 'pause'`（也可设为 `promote` 或 `shutdown`），实例到达目标后会暂停重放并保持只读供人工核对，确认数据无误再执行 `SELECT pg_wal_replay_resume();` 结束恢复并晋升为主库，避免错点直接切入可写[^14]。

完成提升时，PostgreSQL 会递增**时间线 ID**（Timeline ID，TLI），例如从 `1` 切到 `2`，并生成记录父时间线与精确切换 LSN 的 `00000002.history` 文件[^14]。时间线隔离了一切在分叉点之后仍存在于旧归档里的误删 WAL 段，防止恢复后的新库与旧时间线残余段混用或互相覆盖——在主备[故障切换与脑裂围栏](/posts/database-internals/replication-ha-consensus-foundations/#故障切换时间线对齐与脑裂围栏)中，`pg_rewind` 同样依赖 `.history` 文件对齐分叉历史[^14]。

灾备验收需要用两个指标量化：**恢复点目标**（Recovery Point Objective，RPO，最多容忍丢失多少已确认数据，取决于同步复制等级与 WAL 归档延迟）与**恢复时间目标**（Recovery Time Objective，RTO，从故障判定、拉取基础备份到 WAL 重放到位恢复业务查询的耗时预算）[^6][^14]。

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

接续上个实验停止的 `$lab` 目录，开启 WAL 归档并制作物理基础备份，用 `pg_verifybackup` 校验清单后再制造“正常写入 → 命名恢复点 `'orders_checked'` → 误删全表”序列；在切换日志前先用 `pg_walfile_name(pg_current_wal_lsn())` 记下当前活跃段名 `$seg` 供后续精确定位[^14][^16]：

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

PostgreSQL 18.6 实测中，`pg_verifybackup` 报告 `backup successfully verified`，日志确认停在 `orders_checked`，查询返回 `acknowledged` 与 `before-mistake`。读者还可检查保留目录中由时间线切换生成的 `00000002.history` 文件，并对 `$seg` 执行 `pg_waldump` 观察具体的资源管理器（如 `Transaction`、`Heap`）与检查点后首次修改携带的 FPI 统计（确认两个实例均已停止后再清理 `$lab`）[^20]：

```bash frame="code"
cat "$lab/restored/pg_wal/00000002.history"
[ -f "$lab/archive/$seg" ] || { echo "Archived segment missing: $seg" >&2; exit 1; }
pg_waldump -p "$lab/archive" --stats=record "$seg"
```

### 实验三：Rust ARIES 三阶段恢复与撤销中崩溃模拟

实验一与实验二运行的是真实 PostgreSQL 进程，底层机制跳过了普通堆行 Undo；要完整验证经典 ARIES 的检查点窗口合并与 CLR 断点续传，本实验改用单文件 Rust 实现模拟器。之所以切换为 Rust，是因为代数枚举 `enum LogPayload` 能让 `Begin`、`Update`、`Commit`、`Abort`、`Clr`、`BeginCkpt`、`EndCkpt` 与 `End` 各仅携带合法字段，在模式匹配阶段彻底杜绝“读取错误日志类型字段”的空值拼凑；同时显式的 `flushed_lsn` 刷盘水位在内存缓冲与持久磁盘之间划出硬边界——`steal_page` 与 `commit` 分别强制检验两条 WAL 先写规则，`crash()` 直接截断一切大于 `flushed_lsn` 的未落盘日志，而纯恢复入口 `recover()` 与故障注入钩子 `recover_with()` 解耦，复现前文推演的二次崩溃收敛过程。

保存下方源码为 `aries_recovery_sim.rs`，用 `rustc --edition 2021 -O aries_recovery_sim.rs -o aries_recovery_sim && ./aries_recovery_sim` 编译运行：

```rust title="aries_recovery_sim.rs"
use std::collections::{BTreeMap, BTreeSet};

type Id = &'static str;
type Tt = BTreeMap<Id, (Status, u64)>;
type Dpt = BTreeMap<Id, u64>;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Status { U, C }

#[derive(Clone)]
enum LogPayload {
    Begin,
    Update { page: Id, before: i32, after: i32, prev_lsn: u64 },
    Commit,
    Abort { prev_lsn: u64 },
    Clr { page: Id, after: i32, undo_next_lsn: Option<u64> },
    BeginCkpt,
    EndCkpt { tt: Tt, dpt: Dpt },
    End,
}

use LogPayload::*;
use Status::*;

#[derive(Clone)]
struct Rec { lsn: u64, txn: Option<Id>, op: LogPayload }

#[derive(Clone)]
struct Engine {
    disk: BTreeMap<Id, (i32, u64)>, mem: BTreeMap<Id, (i32, u64)>, wal: Vec<Rec>,
    next_lsn: u64, flushed_lsn: u64, master_ckpt_lsn: Option<u64>, tt: Tt, dpt: Dpt,
}

macro_rules! say { ($v:expr, $($a:tt)*) => { if $v { println!($($a)*); } }; }

impl Engine {
    fn new(pages: &[(Id, i32)]) -> Self {
        let disk: BTreeMap<_, _> = pages.iter().map(|&(p, v)| (p, (v, 0))).collect();
        Self { mem: disk.clone(), disk, wal: vec![], next_lsn: 10, flushed_lsn: 0,
               master_ckpt_lsn: None, tt: Tt::new(), dpt: Dpt::new() }
    }
    fn emit(&mut self, txn: Option<Id>, op: LogPayload) -> u64 {
        let lsn = self.next_lsn; self.next_lsn += 10;
        self.wal.push(Rec { lsn, txn, op }); lsn
    }
    fn emit_t(&mut self, txn: Id, st: Status, op: LogPayload) -> u64 {
        let lsn = self.emit(Some(txn), op); self.tt.insert(txn, (st, lsn)); lsn
    }
    fn rec(&self, lsn: u64) -> &Rec { self.wal.iter().find(|r| r.lsn == lsn).unwrap() }
    fn flush_wal(&mut self) { self.flushed_lsn = self.wal.last().map_or(0, |r| r.lsn); }
    fn begin(&mut self, txn: Id) { self.emit_t(txn, U, Begin); }
    fn update(&mut self, txn: Id, page: Id, after: i32) {
        let (before, prev_lsn) = (self.mem[page].0, self.tt[txn].1);
        let lsn = self.emit_t(txn, U, Update { page, before, after, prev_lsn });
        self.dpt.entry(page).or_insert(lsn); self.mem.insert(page, (after, lsn));
    }
    fn commit(&mut self, txn: Id) {
        self.emit_t(txn, C, Commit);
        self.flush_wal(); // WAL Rule #2: Commit must be durable before client ack.
    }
    fn end(&mut self, txn: Id) { self.emit(Some(txn), End); self.tt.remove(txn); }
    fn abort(&mut self, txn: Id) {
        self.emit_t(txn, U, Abort { prev_lsn: self.tt[txn].1 });
    }
    fn ckpt_begin(&mut self) -> (u64, Tt, Dpt) {
        (self.emit(None, BeginCkpt), self.tt.clone(), self.dpt.clone())
    }
    fn ckpt_end(&mut self, begin_lsn: u64, tt: Tt, dpt: Dpt) {
        self.emit(None, EndCkpt { tt, dpt });
        self.flush_wal(); self.master_ckpt_lsn = Some(begin_lsn);
    }
    // WAL Rule #1: refuse dirty page flush before WAL covers pageLSN.
    fn steal_page(&mut self, page: Id) -> Result<(), String> {
        let (val, page_lsn) = self.mem[page];
        if page_lsn > self.flushed_lsn {
            return Err(format!("WAL: {page} pageLSN={page_lsn} > flushed={}",
                               self.flushed_lsn));
        }
        self.disk.insert(page, (val, page_lsn)); self.dpt.remove(page); Ok(())
    }
    fn crash(&mut self) {
        self.wal.retain(|r| r.lsn <= self.flushed_lsn);
        self.next_lsn = self.wal.last().map_or(10, |r| r.lsn + 10);
        self.mem = self.disk.clone(); self.tt.clear(); self.dpt.clear();
    }
    fn recover(&mut self, lbl: &str, v: bool) {
        assert!(self.recover_with(lbl, v, |_| true));
    }
    fn recover_with(
        &mut self, lbl: &str, v: bool, mut on_clr: impl FnMut(&mut Self) -> bool,
    ) -> bool {
        say!(v, "=== {lbl} ===");
        let start = self.master_ckpt_lsn
            .and_then(|l| self.wal.iter().position(|r| r.lsn == l)).unwrap_or(0);
        let (mut tt, mut dpt, mut ended) = (Tt::new(), Dpt::new(), BTreeSet::new());
        // 1. Analysis: merge EndCkpt snapshot with concurrent logs since BeginCkpt.
        for r in &self.wal[start..] {
            let lsn = r.lsn;
            match (&r.op, r.txn) {
                (Begin | Abort { .. }, Some(t)) => {
                    ended.remove(t); tt.insert(t, (U, lsn));
                }
                (Update { page, .. } | Clr { page, .. }, Some(t)) => {
                    ended.remove(t); tt.insert(t, (U, lsn)); dpt.entry(page).or_insert(lsn);
                }
                (Commit, Some(t)) => { ended.remove(t); tt.insert(t, (C, lsn)); }
                (End, Some(t)) => { tt.remove(t); ended.insert(t); }
                (EndCkpt { tt: ct, dpt: cd }, _) => {
                    for (&k, &x) in ct {
                        if !ended.contains(k) {
                            tt.entry(k).and_modify(|e| if x.1 > e.1 { *e = x; })
                              .or_insert(x);
                        }
                    }
                    for (&p, &rl) in cd {
                        dpt.entry(p).and_modify(|e| *e = (*e).min(rl)).or_insert(rl);
                    }
                }
                _ => {}
            }
        }
        for (t, (st, _)) in tt.clone() {
            if st == C {
                let e = self.emit(Some(t), End); tt.remove(t);
                say!(v, "  [Analysis] {t} status=C -> END {e}");
            }
        }
        let redo_lsn = dpt.values().copied().min();
        say!(v, "  [Analysis] TT={tt:?}\n  [Analysis] DPT={dpt:?}, Redo={redo_lsn:?}");
        // 2. Redo (Repeating History): apply Updates & CLRs unless pageLSN >= r.lsn.
        if let Some(min_l) = redo_lsn {
            for r in self.wal.iter().filter(|r| r.lsn >= min_l) {
                let (p, after, k) = match &r.op {
                    Update { page, after, .. } => (*page, *after, "UPDATE"),
                    Clr { page, after, .. } => (*page, *after, "CLR"),
                    _ => continue,
                };
                if dpt.get(p).map_or(true, |&rl| r.lsn < rl) { continue; }
                let (cur, pl) = self.mem[p];
                if pl >= r.lsn {
                    say!(v, "  [Redo] {} ({k} {p}): SKIP pageLSN={pl}", r.lsn);
                } else {
                    self.mem.insert(p, (after, r.lsn));
                    say!(v, "  [Redo] {} ({k} {p}): APPLY {cur}->{after}", r.lsn);
                }
            }
        }
        // 3. Undo: walk max LSN backwards, skipping CLRs via undo_next_lsn.
        let mut todo: BTreeMap<u64, _> = tt.iter().map(|(&t, &(_, l))| (l, t)).collect();
        while let Some((lsn, txn)) = todo.pop_last() {
            let next = match self.rec(lsn).op.clone() {
                Begin => None,
                Abort { prev_lsn } => Some(prev_lsn),
                Clr { undo_next_lsn: u, .. } => {
                    say!(v, "  [Undo] {lsn} CLR {txn}->undoNextLSN={u:?}"); u
                }
                Update { page: p, before: b, prev_lsn: pv, .. } => {
                    let u = (!matches!(self.rec(pv).op, Begin)).then_some(pv);
                    let clr = Clr { page: p, after: b, undo_next_lsn: u };
                    let c = self.emit(Some(txn), clr);
                    say!(v, "  [Undo] {lsn} ({txn} {p}): {}->{b}, CLR={c}", self.mem[p].0);
                    self.mem.insert(p, (b, c));
                    if !on_clr(self) { return false; }
                    u
                }
                _ => unreachable!(),
            };
            if let Some(n) = next { todo.insert(n, txn); }
            else { let e = self.emit(Some(txn), End); say!(v, "  [Undo] END {e} {txn}"); }
        }
        self.flush_wal(); self.disk = self.mem.clone();
        self.tt.clear(); self.dpt.clear();
        say!(v, "  [Final Disk] {:?}", self.disk); true
    }
}

fn main() {
    let mut eng = Engine::new(&[("P1", 100), ("P2", 10), ("P3", 200)]);
    eng.begin("T1"); eng.update("T1", "P1", 150);
    eng.begin("T2"); eng.update("T2", "P2", 8);
    let ck = eng.ckpt_begin();       // LSN 50 snapshots {T1, T2} & {P1:20, P2:40}.
    eng.begin("T3"); eng.update("T3", "P3", 250);
    eng.update("T2", "P2", 7);       // Concurrent update before EndCkpt.
    eng.commit("T1");                // Concurrent commit (status=C, no End yet).
    eng.ckpt_end(ck.0, ck.1, ck.2);  // LSN 100.
    eng.update("T3", "P2", 5);       // LSN 110 (unflushed WAL).
    println!("WAL guard: {}", eng.steal_page("P2").unwrap_err());
    eng.flush_wal(); eng.steal_page("P2").unwrap();
    eng.update("T2", "P1", 160); eng.flush_wal();
    println!("Disk before Crash #1: {:?}", eng.disk);

    let snap = |e: &Engine| [e.disk["P1"].0, e.disk["P2"].0, e.disk["P3"].0];
    let mut clean = eng.clone(); clean.crash(); clean.recover("Clean", false);
    assert_eq!(snap(&clean), [150, 10, 200]);

    eng.crash(); let mut clrs = 0;
    assert!(!eng.recover_with("Recovery Run #1 (crashes mid-Undo)", true, |e| {
        clrs += 1;
        if clrs != 2 { return true; }
        e.flush_wal(); e.steal_page("P2").unwrap();
        println!("  !! CRASH #2 MID-UNDO (P2 flushed, P1 not) !!"); false
    }));
    eng.crash();
    eng.recover("Recovery Run #2 (resumes via CLR.undoNextLSN)", true);
    assert_eq!(snap(&eng), [150, 10, 200]);

    // Edge cases: master_ckpt_lsn=None, Begin-only loser, Abort, tail drop, End in ckpt.
    let mut e = Engine::new(&[("P1", 5), ("P2", 20)]);
    e.begin("Tb"); e.begin("Ta"); e.update("Ta", "P2", 99); e.abort("Ta");
    e.begin("Tc"); e.update("Tc", "P1", 42); e.commit("Tc");
    e.begin("T_drop"); e.update("T_drop", "P1", 77); e.crash(); e.recover("NoCkpt", false);
    assert_eq!((e.disk["P1"].0, e.disk["P2"].0), (42, 20));
    assert!(e.wal.iter().any(|r| r.txn == Some("Tb") && matches!(r.op, End)));
    e.begin("Te"); e.update("Te", "P1", 11);
    let c2 = e.ckpt_begin(); e.commit("Te"); e.end("Te"); e.ckpt_end(c2.0, c2.1, c2.2);
    e.crash(); e.recover("EndInCkpt", false);
    assert_eq!(e.disk["P1"].0, 11);
    assert_eq!(e.wal.iter().filter(|r| matches!(r.op, End)).count(), 4);
    println!("All ARIES invariants and edge-case assertions passed.");
}
```

实测输出如下：

```text
WAL guard: WAL: P2 pageLSN=110 > flushed=100
Disk before Crash #1: {"P1": (100, 0), "P2": (5, 110), "P3": (200, 0)}
=== Recovery Run #1 (crashes mid-Undo) ===
  [Analysis] T1 status=C -> END 130
  [Analysis] TT={"T2": (U, 120), "T3": (U, 110)}
  [Analysis] DPT={"P1": 20, "P2": 40, "P3": 70}, Redo=Some(20)
  [Redo] 20 (UPDATE P1): APPLY 100->150
  [Redo] 40 (UPDATE P2): SKIP pageLSN=110
  [Redo] 70 (UPDATE P3): APPLY 200->250
  [Redo] 80 (UPDATE P2): SKIP pageLSN=110
  [Redo] 110 (UPDATE P2): SKIP pageLSN=110
  [Redo] 120 (UPDATE P1): APPLY 150->160
  [Undo] 120 (T2 P1): 160->150, CLR=140
  [Undo] 110 (T3 P2): 5->7, CLR=150
  !! CRASH #2 MID-UNDO (P2 flushed, P1 not) !!
=== Recovery Run #2 (resumes via CLR.undoNextLSN) ===
  [Analysis] TT={"T2": (U, 140), "T3": (U, 150)}
  [Analysis] DPT={"P1": 20, "P2": 40, "P3": 70}, Redo=Some(20)
  [Redo] 20 (UPDATE P1): APPLY 100->150
  [Redo] 40 (UPDATE P2): SKIP pageLSN=150
  [Redo] 70 (UPDATE P3): APPLY 200->250
  [Redo] 80 (UPDATE P2): SKIP pageLSN=150
  [Redo] 110 (UPDATE P2): SKIP pageLSN=150
  [Redo] 120 (UPDATE P1): APPLY 150->160
  [Redo] 140 (CLR P1): APPLY 160->150
  [Redo] 150 (CLR P2): SKIP pageLSN=150
  [Undo] 150 CLR T3->undoNextLSN=Some(70)
  [Undo] 140 CLR T2->undoNextLSN=Some(80)
  [Undo] 80 (T2 P2): 7->8, CLR=160
  [Undo] 70 (T3 P3): 250->200, CLR=170
  [Undo] END 180 T3
  [Undo] 40 (T2 P2): 8->10, CLR=190
  [Undo] END 200 T2
  [Final Disk] {"P1": (150, 140), "P2": (10, 190), "P3": (200, 170)}
All ARIES invariants and edge-case assertions passed.
```

## 总结

- `STEAL` + `NO-FORCE` 赋予缓冲池换出与懒刷盘自由，WAL 先写规则借 `flushed_lsn` 保证脏页刷盘前日志必先落盘、提交答复前 `COMMIT` 记录必已持久化。
- 生理日志兼顾紧凑体积与单页 `pageLSN` 幂等性；组提交把并发提交合并到一次刷盘，仍需目录 `fsync` 与存储硬件 PLP/BBU 真实兑现刷盘屏障。
- 模糊检查点通过快照状态表与锚定起点 `REDO` 指针避免停顿；FPW 在检查点后首改页面时写出 FPI 为恢复撕裂页提供基线，PostgreSQL 18 默认开启 `data_checksums` 后纯 `SELECT` 提示位标脏同样触发 `XLOG_FPI_FOR_HINT`。
- ARIES 的 Analysis、Repeating History Redo 与带 `undoNextLSN` 的 `CLR` 保证即便在 Undo 中途多次崩溃仍能幂等收敛。
- PostgreSQL 借助清空的 `ProcArray` 与 `pg_xact` 懒判定跳过普通堆行 loser-undo（保留 `pg_twophase`）；介质损坏与误删恢复依赖物理 `pg_basebackup`、`backup_label`、WAL 归档以及隔离分支的时间线 ID（`.history`）。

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
