---
title: "数据库内核（三）：数据页、堆文件与缓冲池"
description: "沿一条订单的物理位置解释槽位页、堆元组、TOAST 与缓冲池，并观察页何时驻留或写回。"
publishDate: "2027-01-08T12:00:00+08:00"
tags: ["database", "rust"]
---

PostgreSQL 把订单 907 存在地址 `(0,1)`。块号 `0` 找到第一个堆页，槽位号 `1` 找到行指针。行指针再指向页内偏移 8152 字节处的记录。为什么槽位从页头排起，记录却从页尾向回放？订单更新后，为什么内存里的页已经标脏，磁盘上还能暂时保留旧值？

前两篇的[关系模式](/posts/database-internals/relational-architecture-query-lifecycle/#关系模型与数据独立性)与[关系设计](/posts/database-internals/relational-modeling-normalization/#从业务规则建立-er-模型)说明订单记录了哪些事实。沿这笔订单的落盘路径，可以看到页怎样容纳元组、堆文件怎样选页，以及缓冲池什么时候才允许写回。

## 为什么按页访问：存储介质与行列布局

### 页长、传输粒度与写放大

数据库把一段固定大小的存储空间称为**页**（page）。引擎按文件与块号定位页，读入内存后用一个**缓冲帧**（buffer frame）容纳它。PostgreSQL、InnoDB 和 SQLite 的常见默认页长分别为 8 KiB、16 KiB 和 4 KiB。数据库页、设备暴露的逻辑块与闪存内部的编程页分别由不同层定义，大小可以不同。[^layout][^innodb-page][^sqlite-page][^storage-hierarchy]

假设每个 8 KiB 堆页装 80 条订单，连续扫描 8,000 条约需访问 100 页。若 100 条目标订单恰好散落在 100 个冷页，虽然每页只取一条，仍要读入 800 KiB。估算读放大时要先数不同页，再看其中有多少已在缓存里。

NAND 闪存按页编程、按更大的块擦除。闪存转换层可以把修改写到新位置，随后回收旧块。数据库将零散修改攒成批次会改变设备看到的写流；其对总写入量的影响还取决于引擎的后台工作，例如 [LSM 的多层合并](/posts/database-internals/indexes-btree-lsm-concurrency/#lsm-树sstable-与布隆过滤器)。[^ftl]

### 行存 NSM、列存 DSM 与混合 PAX 布局

确定了按页搬运，页内多行多列有三种基本排布[^storage-models]：

1. **N 元存储模型**（N-ary Storage Model，NSM）：把一条完整元组的所有列紧挨着存放。`SELECT * FROM orders WHERE id = 907` 一页即取齐全部列（假设数据均在行内），一次堆插入只需为该元组选一个堆页；但只聚合少数几列时，扫描仍会读入夹杂无关字段的页，缓存行也可能装入无用字节。
2. **分解存储模型**（Decomposition Storage Model，DSM）：把每列拆成独立、按位置对齐的定长列数组（变长列配合偏移数组）。扫描单列完全跳过无关字段、极利 SIMD 与压缩，代价是还原整行时需要跨多列按行号重新拼接。
3. **PAX 混合页布局**（Partition Attributes Across，PAX）：先按行组把一批元组划进同一页，再在页内部把同一列的值聚到各自的**微页**（minipage）里，兼顾页内行组局部性与列式连续性（概念上与 Parquet Row Group + Column Chunk 一脉相承）[^storage-models][^pax]。

列存与 PAX 的真正威力来自**列式压缩**（columnar compression）与**延迟物化**（late materialization）[^storage-models]。数据分布决定哪种编码值得采用，有些谓词可直接在编码值上求值：

- **游程编码**（Run-Length Encoding，RLE）：如某列自偏移 `100` 起连续 320 行都是 `'paid'`，可直接压成三元组 `('paid', 100, 320)`（即 `(值, 起始位置, 连续长度)`）。
- **字典编码**（Dictionary Encoding）：变长状态文本映射为 1–2 字节整数编码，条件判断变为定长整数比较。
- **差分编码**（Delta Encoding）：自增 ID 与单调时间戳只记录基准值加小整数增量。

执行过滤时，延迟物化先只读谓词列并直接在编码上产出命中行位图，最后才拿少数命中行号去取返回列，避免过早拼装整行[^storage-models]。

| 对比维度 | NSM 行存 | DSM 列存 | PAX 混合页布局 |
| --- | --- | --- | --- |
| 物理排布 | 整行元组连续存放 | 每列独立存储 | 行组内按列划分微页 |
| 整行点查/更新 | 一次定位覆盖全列 | 跨列定位、重组开销大 | 同页读各列微页，更新成本依列的编码和变长布局而定 |
| 少数列全表扫 | 搬运全部无用列 | 只读所需列，极利 SIMD | 跳过无关微页，兼顾缓存局部性 |
| 编码与延迟物化 | 可用行内或页级压缩 | 原生支持 RLE/字典/差分 | 支持页内列式编码与延迟物化 |

:::note[为什么事务主表默认仍选 NSM 页]
订单系统以“插入整行、按主键取单笔、更新状态”为主。在行内存储情形下，NSM 定位堆页后即可访问该行各字段；索引维护与页外大字段会带来额外访问，不必维护跨列行号对齐；PostgreSQL 堆表与 InnoDB 聚簇页都基于行存页，而列存与 PAX 主导分析型引擎[^storage-models][^layout]。下文追踪 PostgreSQL 18 堆表与缓冲池。
:::

## 槽位页与堆元组的物理布局

### 槽位页解剖与页头字段

**堆文件**（heap file）不保证元组按主键排序。为了在 8 KiB 页内同时存放变长记录、回收碎片而不破坏外部索引指针，PostgreSQL 采用**槽位页**（slotted page）[^layout][^slotted-text]。每条行版本的物理地址 `ctid` 为 `(block_number, offset_number)`，其中块号从 0 计，行内**槽号**（`OffsetNumber`，指向对应的行指针槽位，而非字节偏移）从 1 计[^ctid]。

```text
0        24       32                          8040          8152       8192
| header | #1  #2 |        free space         | tuple #2    | tuple #1 |
                  ^ lower                     ^ upper                  ^ special
#1 -> offset 8152, length 36       #2 -> offset 8040, length 109
```

对照后文 PostgreSQL 18.6 实验第 0 块实测值：前 24 字节是固定页头 `PageHeaderData`；4 字节**行指针**（line pointer，`ItemIdData`）从左向右增长至 `pd_lower = 32`；元组字节从页尾向左增长至 `pd_upper = 8040`；堆页末尾没有索引专用数据，所以 `pd_special = 8192`（而 B+ 树页的 `pd_special` 指向末尾 16 字节 `BTPageOpaqueData` 存放右链与层级）[^layout]。

| 页头字段 | 大小 | 内核职责 |
| --- | ---: | --- |
| `pd_lsn` | 8 B | 末次修改该页的 WAL 记录末尾位置，强制日志先行落盘校验[^wal] |
| `pd_checksum` | 2 B | 校验磁盘介质静默损坏（PostgreSQL 18 起 `initdb` 默认启用，可用 `--no-data-checksums` 关闭）[^initdb] |
| `pd_flags` | 2 B | 页级提示：`PD_HAS_FREE_LINES`（存在可复用空槽）、`PD_PAGE_FULL`、`PD_ALL_VISIBLE` |
| `pd_lower` / `pd_upper` | 各 2 B | 空闲空间左右边界；新槽至少需额外留出槽指针与对齐空间 |
| `pd_special` | 2 B | 页尾特殊区起点（普通堆页等于页长 8192） |
| `pd_pagesize_version` | 2 B | 页长与页面布局版本（PostgreSQL 8.3 起为 4） |
| `pd_prune_xid` | 4 B | 页内最早的未清理删除/更新事务提示，加速清理跳过 |

### 行指针状态与页内碎片整理

每个行指针 `ItemIdData` 占 4 字节，打包了 15 位偏移 `lp_off`、2 位状态 `lp_flags` 和 15 位长度 `lp_len`[^layout]：

- `LP_UNUSED`（0）：空槽，可直接复用。
- `LP_NORMAL`（1）：正常槽，指向页内有效元组。
- `LP_REDIRECT`（2）保存同页另一个槽号。若新版本能放进原页，且未改动非汇总索引引用的列（含键、载荷、表达式和谓词的依赖列），PostgreSQL 可做 **HOT 更新**（heap-only tuple update）。先由旧元组的 `t_ctid` 链到新版本，等旧根版本可回收且链上仍有存活版本，剪枝才把根槽改为转发槽；整链均可回收时，根槽可先成为 `LP_DEAD`。原索引项一直指向根槽。调低表的 `fillfactor` 可为同页更新预留空间。[^hot][^fillfactor]
- `LP_DEAD`（3）：元组字节已由页内剪枝回收，但索引中仍有指针指向该槽号，须等旧索引引用清理后才能安全复位为 `LP_UNUSED`[^layout][^vacuum]。

图上槽 #1 的 `lp_off = 8152`、`lp_len = 36`，而 `8152 + 36 = 8188` 距页尾还差 4 字节，因为 64 位平台 `MAXIMUM_ALIGNOF = 8` 要求元组起始地址 8 字节对齐：`MAXALIGN(36) = 40`、`8192 - 40 = 8152`；同理 `MAXALIGN(109) = 112`、`8152 - 112 = 8040`[^layout]。

沿用这两个偏移，假设第 0 块又插入一条 80 字节的元组，分到槽 #3。等 #2 的旧版本可以回收时，页内紧缩会把 #3 的元组搬到紧邻 #1 的位置。此时用原来的索引项查找，会读到哪个字节？

槽位间接层让页内紧缩时保持活槽号稳定；相反，普通跨页 `UPDATE` 会生成带有新 `ctid` 的新版本，因此绝不能将 `ctid` 当作持久业务主键[^ctid]。

### 堆元组头、空值位图与内存对齐填充

在本例的 64 位构建中，`HeapTupleHeaderData` 的固定部分占 23 字节[^layout]：

| 字节区间 | 字段名 | 大小 | 职责 |
| --- | --- | ---: | --- |
| `0..3` / `4..7` | `t_xmin` / `t_xmax` | 各 4 B | 插入与删除/锁定该行版本的事务 ID |
| `8..11` | `t_cid` / `t_xvac` | 4 B | 事务内命令号联合体 |
| `12..17` | `t_ctid` | 6 B | 指向自身或更新产生的下一版本；追踪多次更新可能要沿链前进 |
| `18..19` / `20..21` | `t_infomask2` / `t_infomask` | 各 2 B | 列数、`HEAP_HASNULL`、`HEAP_HASVARWIDTH` 与提交提示位 |
| `22` | `t_hoff` | 1 B | 用户数据起始偏移（含可选空值位图并对齐到 `MAXALIGN`） |

若无任何 `NULL`，`t_bits` **空值位图**（null bitmap）省略，23 字节元组头对齐后 `t_hoff = 24`。一旦出现 `NULL`，`HEAP_HASNULL` 置位并追加 `ceil(natts / 8)` 字节位图：1–8 列仍凑成 24 字节，但第 9 列触发 `23 + 2 = 25 -> 32` 字节的跳跃，其中 7 字节用于对齐[^layout]。

更隐蔽的损耗是 **CPU 结构体对齐填充**（struct alignment padding）。8 字节 `bigint`/`timestamptz` 须 8 字节对齐，4 字节 `integer` 须 4 字节对齐，2 字节 `smallint` 须 2 字节对齐。把固定宽列按对齐粒度降序声明，能消灭字段间的填充空洞：

```text
乱序声明（从 t_hoff=24 起）：
[flag:1B][pad:7B][big:8B][code:1B][pad:7B][amount:8B][small:2B] = 34B → MAXALIGN → 40B

按对齐降序重排（big, amount, small, flag, code）：
[big:8B][amount:8B][small:2B][flag:1B][code:1B] = 20B → MAXALIGN → 24B
```

在这个定宽、无空值的例子里，一亿行的对齐后元组空间相差 1.6 GB（约 1.49 GiB）。实表占用还包含槽、页头与空闲空间，WAL 字节数须单独测量[^layout]。短字符串 `'pending'`（7 字节）按短 `varlena` 格式只用 1 字节头（比常规 4 字节头省 3 字节；本例 `24 + 4 = 28` 本已 4 字节对齐，若接在 `smallint` 等窄列后还能免去前置对齐填充），因此实验里订单 907 共占 `24 + 4 (int4) + 8 ('pending') = 36` 字节，与实测 `lp_len = 36` 完全吻合[^layout]。

页长、对齐和字节序都是物理格式的一部分；迁移到不兼容的布局时可以使用逻辑导出或逻辑复制[^pg-upgrade][^layout]。

对比 MySQL 8.4 InnoDB `DYNAMIC` 行格式：行首逆序存放变长列长度列表和空值位图，紧随 5 字节记录头与主键值（无显式主键时先选各列均为非空的首个唯一索引，亦无此类索引时才生成 6 字节隐藏 `DB_ROW_ID`），随后才是隐藏的 `DB_TRX_ID`（6 B）、`DB_ROLL_PTR`（7 B）与其余非键列，旧行版本则剥离至 Undo 日志而非堆内追加[^innodb-row]。

## 堆文件组织、空闲空间与 TOAST

### 文件组织方式与 PostgreSQL 物理分支

教科书常见两种堆文件目录：双向空闲链表（并发修改头指针易冲突）与记录每页可用字节的页目录[^slotted-text]。PostgreSQL 在文件系统层将每个 `relfilenode` 按 1 GiB（131,072 页）切分成 `filenode`、`filenode.1` 等段文件[^pg-storage]，并拆分四个**文件分支**（relation fork）：

| 分支编号与后缀 | 名称 | 核心职责 |
| --- | --- | --- |
| `0`（无后缀） | Main Fork | 堆页或索引页主体 |
| `1`（`_fsm`） | Free Space Map | 近似追踪各主数据页剩余可用空间[^fsm] |
| `2`（`_vm`） | Visibility Map | 每页 2 比特标记 `all-visible`（供[覆盖索引](/posts/database-internals/indexes-btree-lsm-concurrency/#b-树结构分裂合并与物理设计)跳过回表）与 `all-frozen`[^vm] |
| `3`（`_init`） | Init Fork | `UNLOGGED` 表崩溃重启重置用的初始空页模板 |

### 三层 FSM 最大值树与 32 字节量化

插入 100 字节订单不能顺序扫全表。PostgreSQL 的**空闲空间映射**（Free Space Map，FSM）用 1 字节代表每个 8 KiB 主数据页的可用空间，按 $8192 / 256 = 32$ 字节分档近似记录（末档还表示能放入最大合法元组），再组织成三层 FSM 页；单个 FSM 页内用约 4,000 个叶槽与相应内部节点组成的二叉树向上汇总子树最大值，顶层几跳就能缩小候选页范围[^fsm]。

FSM 只提供并发提示，不作空间预留。不同写入者采用轮转指针分散落点；若两个后端同时被导往同一堆页且前者先填满页面，后者拿到页内容闩锁复查发现不足后，会把实际看到的可用字节数传给 FSM，按档位更新提示，再寻找另一页或扩展文件；该页仍可能装得下较小的元组。FSM 更改不严格记页级 WAL，崩溃偏差由后续写入纠正或 `VACUUM` 顺带修复[^fsm]。

### TOAST 阈值、四种策略与块外切片

堆元组不能跨页。当行大小超过 `TOAST_TUPLE_THRESHOLD`（约 2 KiB）时，**超大属性存储技术**（TOAST）按列策略压缩或剥离到关联表 `pg_toast.pg_toast_<oid>` 中，每切片最大 `TOAST_MAX_CHUNK_SIZE`（约 1996 字节，按一张 8 KiB 页能放下 4 个分片元组设计），移出的字段在主表以 18 字节外部指针表示[^toast]：

| TOAST 策略 | 页内压缩 | 移出主表 | 适用场景 |
| --- | :---: | :---: | --- |
| `PLAIN` | 否 | 否 | 固定长列（`int4`、`timestamp`） |
| `EXTENDED` | 是 | 是 | `text`/`jsonb`/`bytea` 默认：先压缩，仍超阈值则外存 |
| `EXTERNAL` | 否 | 是 | 已压缩二进制，或大文本频繁 `SUBSTRING` 随机切片免整体解压 |
| `MAIN` | 是 | 兜底允许 | 极力内联，只有压缩并移出其余列后仍塞不下整页才移出 |

单列 `varlena`（如 `text`、`bytea`、`jsonb`）经 TOAST 最高可存 1 GiB；但整行元组在压缩并剥离外存后仍受单页上限约束（8 KiB 页上 `MaxHeapTupleSize = 8192 - MAXALIGN(24 + 4) = 8160` 字节）。若表中包含过多无法外存的 `PLAIN` 宽列，或系统目录表中的不可外存字段突破单页，写入会报错 `ERROR: row is too big: size ..., maximum size 8160`[^toast][^pg-limits]。

不读 `note` 列的查询完全不碰 TOAST 表；更新非 TOAST 状态列时新版本直接复用原有 18 字节指针，无需重写大字段[^toast]。而若频繁局部修改大字段（如[半结构化 JSONB 文档](/posts/database-internals/denormalization-query-oriented-modeling/#jsonb半结构化文档与物理写放大)），每次改动仍会重分配切片产生写放大。InnoDB `DYNAMIC` 行格式则在超过半页（约 8 KiB）时将超长列剥离到溢出页并在主行保留 20 字节指针，但主行位于聚簇主键树而非无序堆槽[^innodb-row]。

## 缓冲池管理、替换策略与写回边界

### 帧表、描述符与三类并发保护

`shared_buffers` 用散列表查找页面在哪个缓冲帧。键为 `BufferTag`，由表空间、数据库、关系、分支及块号组成。散列表默认分为 128 个 `BufMappingLock` 分区闩锁，让访问不同分区的后端可以各自查找[^buffers]。

每个帧另有一个 `BufferDesc` 描述符。原子状态字记录固定计数、访问计数、脏页位 `BM_DIRTY`、有效位 `BM_VALID` 和正在 I/O 的标记 `BM_IO_IN_PROGRESS`。页内容由轻量级读写闩锁（LWLock）`content_lock` 保护[^buffers]。

若两后端同时访问同一块冷页，胜出者分配帧后置 `BM_IO_IN_PROGRESS` 并发起读取；随后在散列表里命中该帧的后端一旦看到 `BM_IO_IN_PROGRESS` 仍置位（且未 `BM_VALID`），现代 PostgreSQL 不再像早年版本那样争用每帧 I/O 闩锁，而是通过 `WaitIO` 挂到该帧关联的**条件变量**（condition variable）上休眠，待 `BM_IO_IN_PROGRESS` 清除后检验 `BM_VALID` 已就绪才继续加 `content_lock`（若前一次读取失败则重起读取），避免重复读或读入半页[^buffers]。

```mermaid title="请求数据页时，何时等待 I/O 或先刷 WAL" description="BufferTag 命中时先固定帧；若 BM_IO_IN_PROGRESS 置位且未有效，则在帧条件变量上等待至 I/O 完成且 BM_VALID 就绪。未命中时选取可替换帧；若旧页为脏页，先保证 WAL 已持久化至其 pd_lsn，再写回旧页并读入目标块，最后加内容闩锁。"
flowchart TB
 map{"BufferTag 命中？"}
 map -->|是| pin["固定已有帧"]
 pin --> io{"目标页已有效？"}
 io -->|否| wait["等待进行中的读取<br/>或发起读取；失败则报错或重试"]
 io -->|是| lock["加内容闩锁 content_lock"]
 wait -->|已就绪| lock
 map -->|否| frame["选取并固定替换帧"]
 frame --> dirty{"旧页为脏页？"}
 dirty -->|是| wal["检查 flushed LSN<br/>不足则刷到 pd_lsn"]
 wal --> write["写回旧页"]
 write --> read["读入目标块<br/>清除进度位并置 BM_VALID"]
 dirty -->|否| read
 read --> lock
 class map,io,dirty state
 class wait,wal,write resource
 class lock result
```

务必分清内存固定、页内容闩锁与事务锁三层契约[^buffers]：

| 保护对象 | 持续范围与粒度 | 持有期间允许什么 | 何时释放 |
| --- | --- | --- | --- |
| 缓冲帧 `pin` | 帧生命周期；单次访问或游标停留 | 并发读写同一页，但禁止将该帧淘汰改作他用 | 不再引用该页时 |
| 页内容闩锁 `content_lock` | 单个 8 KiB 页；微秒级页内结构访问 | `Share` 并发读；`Exclusive` 互斥修改槽位与字节 | 单次页内操作完毕立即释放 |
| 事务行/表锁 | 逻辑行版本或表；至事务结束 | 按隔离级别控制并发冲突读写 | 事务提交/回滚时（见[多粒度封锁](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)） |

生产环境中，`pin` 绝不是无害引用计数：一旦所有缓冲帧同时被 `pin` 住，新缺页请求会因找不到可淘汰帧而报错 `no unpinned buffers available`；即便只有一个热页被长游标或未关闭扫描持续 `pin` 住，`VACUUM` 在必须执行页内清理或冻结而调用 `LockBufferForCleanup`（要求独占 `content_lock` 闩锁且该帧仅由当前后端固定）时，也会被迫释放闩锁并阻塞等待该 `pin` 退出[^buffers]。

### Sequential Flooding、Clock-Sweep 与环形策略

一次性顺序扫描会污染按最近访问时间淘汰的缓存：新扫入的页只用一次，却比下一次还要访问的热页更新。LRU-K 以最近 K 次访问估计复用间隔；InnoDB 的中点插入则先把新页放在较易淘汰的一段，满足时间条件后再次访问才晋升。[^lru-k][^innodb-bp]

PostgreSQL 的时钟指针遇到已固定的帧就跳过；遇到未固定、使用计数大于零的帧就将计数减一；未固定且计数为零才可选作受害帧。热页能撑过多少次冷读，取决于指针起点、各帧计数以及扫描期间的其他访问。[^buffers]

对满足条件的大表顺序扫描，引擎让扫描器在共享池的一小组帧里循环复用。环槽被固定或已被其他请求加热（使用计数大于 1）时，扫描器退回常规分配。PostgreSQL 18 的批量读环以 256 KiB 为基础，还会按并发 I/O 调整大小并受上限约束。环记录可复用的帧号，帧里的页仍可被其他查询命中。[^buffers][^ring]

### 脏页写回、STEAL/NO-FORCE 与 WAL 边界

在缓冲策略矩阵上，现代数据库普遍采用 `STEAL / NO-FORCE` 组合[^aries]：允许内存吃紧时把未提交事务改脏的页提前写回磁盘（`STEAL`，要求多版本清理或 Undo 回滚能力），同时提交时不强迫将所有脏数据页刷盘（`NO-FORCE`，要求重做 WAL 保障持久）。在此模式下，引擎必须死守**日志先行规则**（WAL-Before-Data）：对由 WAL 保护的永久关系，将脏页写回前须保证日志至少持久化到该页的 `pd_lsn`[^wal][^wal-reliability][^buffers]。

写回由三条路径承担：前台后端在找不到干净牺牲帧时被迫自己刷脏页（推高延迟）、`bgwriter` 后台写进程在时钟指针前方提前写回脏页、以及 `checkpointer` 在检查点窗口平滑刷盘。至于[模糊检查点与防页撕裂的整页镜像](/posts/database-internals/wal-aries-crash-recovery/#模糊检查点与页撕裂防护)，将在第八篇展开。此外要注意 `EXPLAIN (ANALYZE, BUFFERS)` 中 `shared hit` 命中用户态共享池，`shared read` 仅表示向内核发起读取——块仍可能来自操作系统页缓存，不能直接等同于物理 SSD 读取[^explain][^pg-memory]。

## 实验：用 pageinspect 与模拟实验观察页和缓冲池

### 实验一：PostgreSQL 18.6 页布局与缓冲帧验证

在一次性 PostgreSQL 测试库中，使用具 `pageinspect` 与 `pg_buffercache` 权限的账号在事务内运行（建普通表以便观察共享缓冲池，末尾 `ROLLBACK` 清理）：

```sql title="page_and_buffer_inspect.sql"
BEGIN;
CREATE EXTENSION IF NOT EXISTS pageinspect;
CREATE EXTENSION IF NOT EXISTS pg_buffercache;

CREATE TABLE page_orders (id integer, note text);
INSERT INTO page_orders VALUES (907, 'pending'), (908, repeat('x', 80));

SELECT id, ctid FROM page_orders ORDER BY id;
SELECT lower, upper, special, pagesize
FROM page_header(get_raw_page('page_orders', 0));
SELECT lp, lp_off, lp_len, lp_flags
FROM heap_page_items(get_raw_page('page_orders', 0));

EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF)
SELECT note FROM page_orders WHERE ctid = '(0,1)';

EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF)
SELECT note FROM page_orders WHERE ctid = '(0,1)';

SELECT b.relblocknumber, b.isdirty, b.usagecount, b.pinning_backends
FROM pg_buffercache AS b
JOIN pg_class AS c ON c.oid = 'page_orders'::regclass
JOIN pg_database AS d ON d.datname = current_database()
WHERE b.reldatabase = d.oid
  AND b.reltablespace = COALESCE(NULLIF(c.reltablespace, 0), d.dattablespace)
  AND b.relfilenode = pg_relation_filenode(c.oid)
  AND b.relforknumber = 0;
ROLLBACK;
```

PostgreSQL 18.6（8 KiB 块、`shared_buffers=128MB`、无其他并发会话）实测记录如下[^inspect][^cache]：

- 907 与 908 分别位于 `ctid=(0,1)` 和 `(0,2)`；`page_header` 返回 `lower=32, upper=8040, special=8192, pagesize=8192`，两条行指针与字节位置恰好对应前文页图。
- 两次 `EXPLAIN` 均走 `Tid Scan`，且第一次点读就已经打印 `Buffers: shared hit=1`（插入时第 0 块已进入共享池）；最后 `pg_buffercache` 采到 `relblocknumber=0, isdirty=t`，结合 `usagecount` 与 `pinning_backends` 可观察该帧当前热度和固定数（若后台正好写回则 `isdirty` 读到 `f`，且 `pg_buffercache` 不是一致快照）。

若想在独立测试表继续观察 TOAST 行外存储与 `LP_DEAD` 行指针生命周期，可在自动提交会话中运行下方探索 SQL（`VACUUM` 不能位于事务块内，用完后 `DROP TABLE` 清理）。建表后先加索引 `CREATE INDEX ON toast_orders (id);` 并插入 `generate_series(1, 200)` 拼接的 6,400 B 十六进制文本（确保在 `pglz` 与 `lz4` 下都超过 2 KiB 阈值从而稳定外存），删除 `id = 909` 后先执行 `VACUUM (INDEX_CLEANUP OFF)` 跳过索引清理，再显式要求清理索引：

```sql title="toast_and_dead_slot_explore.sql"
CREATE EXTENSION IF NOT EXISTS pageinspect;
CREATE TABLE toast_orders (id int, note text);
CREATE INDEX ON toast_orders (id);
INSERT INTO toast_orders
SELECT 909, string_agg(md5(i::text), '') FROM generate_series(1, 200) AS i;

SELECT relname, pg_relation_size(oid) AS main_bytes, reltoastrelid::regclass AS toast_rel
FROM pg_class WHERE relname = 'toast_orders';
-- Measure the whole heap tuple, including the external pointer:
SELECT lp, lp_len, t_hoff, t_infomask FROM heap_page_items(get_raw_page('toast_orders', 0));

-- Keep a live tuple on block 0 so VACUUM cannot truncate the entire heap.
INSERT INTO toast_orders VALUES (910, 'keep');
DELETE FROM toast_orders WHERE id = 909;
-- Skip index cleanup first so pruning turns slot #1 into LP_DEAD (3):
VACUUM (INDEX_CLEANUP OFF) toast_orders;
SELECT lp, lp_flags, lp_off, lp_len FROM heap_page_items(get_raw_page('toast_orders', 0));
-- Force index cleanup to purge the dead index entry and reset slot #1 to LP_UNUSED (0):
VACUUM (INDEX_CLEANUP ON) toast_orders;
SELECT lp, lp_flags, lp_off, lp_len FROM heap_page_items(get_raw_page('toast_orders', 0));
DROP TABLE toast_orders;
```

第一次 `VACUUM (INDEX_CLEANUP OFF)` 回收元组字节后，因为索引里仍有旧指针指向 `(0,1)`，槽 #1 会落到 `lp_flags = 3`（`LP_DEAD`）；在没有旧快照阻碍回收的测试库中，随后 `VACUUM (INDEX_CLEANUP ON)` 扫清索引条目，槽 #1 才复位为 `lp_flags = 0`（`LP_UNUSED`）。

### 实验二：哪个缓冲帧可以被替换

下例从时钟指针所在位置开始挑一个帧。Rust 的可变切片表明一次只有一个选择者，`Option<usize>` 让调用端显式处理所有帧都已固定的情况。保存为 `clock.rs`，用 `rustc --test clock.rs -o clock_test` 编译，运行生成的测试程序。

```rust title="clock.rs"
struct Frame {
    pinned: bool,
    uses: u8,
}

fn victim(frames: &mut [Frame], hand: &mut usize) -> Option<usize> {
    if frames.iter().all(|frame| frame.pinned) {
        return None;
    }
    loop {
        let index = *hand;
        *hand = (index + 1) % frames.len();
        let frame = &mut frames[index];
        if !frame.pinned {
            if frame.uses == 0 {
                return Some(index);
            }
            frame.uses -= 1;
        }
    }
}

#[test]
fn second_chance() {
    let mut frames = [
        Frame { pinned: true, uses: 0 },
        Frame { pinned: false, uses: 1 },
        Frame { pinned: false, uses: 0 },
    ];
    let mut hand = 0;
    assert_eq!(victim(&mut frames, &mut hand), Some(2));
    assert_eq!(victim(&mut frames, &mut hand), Some(1));
    for frame in &mut frames {
        frame.pinned = true;
    }
    assert_eq!(victim(&mut frames, &mut hand), None);
}
```

测试通过时，第一圈跳过帧 0，让帧 1 的使用计数减一，选中帧 2；下一圈才选中帧 1。函数要求非空池的初始指针是有效下标，空池返回 `None`。生产引擎还要在复用受害帧前处理脏数据。固定帧会阻止**换页**；后台进程仍可在满足内容同步和 WAL 顺序的条件下把原页写回。[^buffers]

## 总结

- 块设备延迟与 FTL 擦除特性使固定大小页成为存储与缓存基石；NSM 适合整行 OLTP 读写，DSM 与 PAX 配合 RLE/字典/差分编码和延迟物化更擅长少数列分析聚合。
- PostgreSQL 堆页用槽位间接层实现页内碎片紧缩而不改外部 `ctid`，HOT 更新仅先经 `t_ctid` 串联并等待后续剪枝才生成 `LP_REDIRECT`；23 字节 `HeapTupleHeaderData` 承载可见性与版本链，按对齐降序排列定长列可缩减填充空洞。
- 堆文件以 1 GiB 分段、三层 32 字节量化 FSM 最大树以及 2 KiB 阈值的 TOAST 外存支撑动态写入与 1 GiB 单列上限（整行仍受约 8,160 B 单页上限约束）；FSM 仅作并发提示而不预留空间。
- 缓冲池严格区分帧固定（`pin`）、页内容闩锁（`content_lock`）与事务锁，`BM_IO_IN_PROGRESS` 并发等待已改用每帧条件变量；借 `Clock-Sweep` 与带 `usage_count <= 1` 校验的环形策略防扫描泛洪，并在 `STEAL / NO-FORCE` 下死守 WAL-Before-Data。

现在已经能把单行安全存进页和缓冲池，但找单笔订单还只能扫堆文件。下一篇[《数据库内核（四）：B+ 树、LSM 树与索引并发》](/posts/database-internals/indexes-btree-lsm-concurrency/)对比聚簇与非聚簇 B+ 树、并发 B-link 右链协议，以及把随机写换成顺序刷盘的 LSM 树、布隆过滤器与合并放大权衡。

## 延伸阅读

- [PostgreSQL 18, Database Page Layout](https://www.postgresql.org/docs/18/storage-page-layout.html) 与 [Buffer Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/buffer/README)——对照官方源码注释核查页头、`lp_flags`、环形缓冲和状态位协议
- [CMU 15-445: Storage Models & Compression](https://15445.courses.cs.cmu.edu/fall2025/notes/06-storage3.pdf) 与 [Buffer Pools](https://15445.courses.cs.cmu.edu/fall2025/notes/04-bufferpool.pdf)——深入对比 PAX、列式压缩、LRU-K 与缓冲池设计
- [PostgreSQL 18, TOAST](https://www.postgresql.org/docs/18/storage-toast.html) 与 [MySQL 8.4, InnoDB Row Formats](https://dev.mysql.com/doc/refman/8.4/en/innodb-row-format.html)——横向对照页外切片与聚簇溢出页架构

[^storage-hierarchy]: [《Database System Concepts》第七版，第 12 章](https://db-book.com/slides-dir/PDF-dir/ch12.pdf)——比较主存、闪存与机械盘访问粒度、延迟及页大小折中。
[^ftl]: [CMU 15-445, Database Storage I (Fall 2025)](https://15445.courses.cs.cmu.edu/fall2025/notes/03-storage1.pdf)——说明 SSD FTL 按页写入、按擦除块垃圾回收与内部写放大成因。
[^storage-models]: [CMU 15-445, Storage Models & Compression (Fall 2025)](https://15445.courses.cs.cmu.edu/fall2025/notes/06-storage3.pdf)——对比 NSM、DSM 与 PAX 布局及游程/字典/差分编码和延迟物化机制。
[^pax]: Anastassia Ailamaki et al., [Weaving Relations for Cache Performance (VLDB 2001)](https://www.vldb.org/conf/2001/P169.pdf)——提出 PAX 在页内按列组织微页以提升缓存命中率。
[^slotted-text]: [《Database System Concepts》第七版，第 13 章](https://db-book.com/slides-dir/PDF-dir/ch13.pdf)——介绍槽位页间接定位及空闲链表与页目录两种堆文件组织。
[^layout]: [PostgreSQL 18, Database Page Layout](https://www.postgresql.org/docs/18/storage-page-layout.html)——定义 24 字节页头、4 种行指针状态、23 字节元组头、空值位图与 `MAXALIGN` 对齐要求。
[^ctid]: [PostgreSQL 18, System Columns](https://www.postgresql.org/docs/18/ddl-system-columns.html)——说明 `ctid` 标示物理版本位置且随更新或重组改变。
[^initdb]: [PostgreSQL 18, initdb](https://www.postgresql.org/docs/18/app-initdb.html)——说明 PostgreSQL 18 起初始化集群默认启用页校验和及 `--no-data-checksums` 选项。
[^hot]: [PostgreSQL 18, Heap-Only Tuples (HOT)](https://www.postgresql.org/docs/18/storage-hot.html) 与 [README.HOT](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/README.HOT)——解释 HOT 更新保持根槽为 `LP_NORMAL` 并由后续剪枝转为 `LP_REDIRECT` 的机制。
[^fillfactor]: [PostgreSQL 18, CREATE TABLE Storage Parameters](https://www.postgresql.org/docs/18/sql-createtable.html#SQL-CREATETABLE-STORAGE-PARAMETERS)——定义堆表 `fillfactor`（默认 100）及预留同页更新空间对 HOT 的影响。
[^vacuum]: [PostgreSQL 18, Routine Vacuuming](https://www.postgresql.org/docs/18/routine-vacuuming.html)——描述页面剪枝留下 `LP_DEAD` 并在索引清理后释放复用的约束。
[^pg-upgrade]: [PostgreSQL 18, pg_upgrade](https://www.postgresql.org/docs/18/pgupgrade.html)——确认底层二进制目录依赖平台字节序、`MAXALIGN` 与块长等编译期兼容条件。
[^innodb-page]: [MySQL 8.4, InnoDB Disk I/O and File Space Management](https://dev.mysql.com/doc/refman/8.4/en/innodb-disk-management.html)——定义 InnoDB 默认 16 KiB 页与表空间管理。
[^sqlite-page]: [SQLite, Database File Format](https://www.sqlite.org/fileformat.html)——定义 SQLite 页头格式及自 3.12.0 起默认采用 4 KiB 页长。
[^innodb-row]: [MySQL 8.4, InnoDB Row Formats](https://dev.mysql.com/doc/refman/8.4/en/innodb-row-format.html) 与 [Physical Record Structure](https://dev.mysql.com/doc/refman/8.4/en/innodb-physical-record.html)——对照 `DYNAMIC` 行格式、主键/隐藏 `DB_ROW_ID`、`DB_TRX_ID`/`DB_ROLL_PTR` 与溢出页策略。
[^innodb-bp]: [MySQL 8.4, Making the Buffer Pool Scan Resistant](https://dev.mysql.com/doc/refman/8.4/en/innodb-scan-resistance.html)——说明老生代中点插入与 `innodb_old_blocks_time` 防扫描污染。
[^pg-storage]: [PostgreSQL 18, Database Physical Storage](https://www.postgresql.org/docs/18/storage-file-layout.html)——说明 1 GiB 分段文件与 Main/FSM/VM/Init 四个文件分支。
[^fsm]: [PostgreSQL 18, Free Space Map](https://www.postgresql.org/docs/18/storage-fsm.html) 与 [FSM README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/freespace/README)——说明 32 字节向下量化、三层最大树页与非锁并发提示语义。
[^vm]: [PostgreSQL 18, Visibility Map](https://www.postgresql.org/docs/18/storage-vm.html)——定义 `_vm` 每页两比特标记及对仅索引扫描与清理的加速作用。
[^toast]: [PostgreSQL 18, TOAST](https://www.postgresql.org/docs/18/storage-toast.html) 与 [`ALTER TABLE`](https://www.postgresql.org/docs/18/sql-altertable.html)——定义约 2 KiB 触发阈值、约 2000 B 切片上限及四种存储策略。
[^pg-limits]: [PostgreSQL 18, PostgreSQL Limits](https://www.postgresql.org/docs/18/limits.html)——界定单字段 1 GB（1 GiB）上限及单行不能跨页的物理约束。
[^buffers]: [PostgreSQL 18, Buffer Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/buffer/README)——详述分片哈希表、`pin` 与 `content_lock` 分工、条件变量 `WaitIO`、`LockBufferForCleanup`、`Clock-Sweep`、环形缓冲、WAL-Before-Data 与 `bgwriter`。
[^ring]: [PostgreSQL 18, freelist.c](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/buffer/freelist.c)——批量读环的初始大小、并发读增量与复用判定。
[^pg-memory]: [PostgreSQL 18, Resource Consumption](https://www.postgresql.org/docs/18/runtime-config-resource.html) 与 [Developer Options](https://www.postgresql.org/docs/18/runtime-config-developer.html)——阐明共享缓冲池、OS 页缓存与 PostgreSQL 18 `io_method`（AIO）及 `debug_io_direct` 配置边界。
[^lru-k]: Elizabeth J. O'Neil et al., [The LRU-K Page Replacement Algorithm (SIGMOD 1993)](https://doi.org/10.1145/170035.170081)——以最近 K 次访问距离抵御一次性顺序扫描污染。
[^aries]: C. Mohan et al., [ARIES (TODS 1992)](https://doi.org/10.1145/128765.128770)——确立 `STEAL / NO-FORCE` 缓冲策略与日志恢复的对应契约。
[^wal]: [PostgreSQL 18, Write-Ahead Logging](https://www.postgresql.org/docs/18/wal-intro.html) 与 [`synchronous_commit`](https://www.postgresql.org/docs/18/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)——界定提交时刷写日志而非强刷数据页的持久性边界。
[^wal-reliability]: [PostgreSQL 18, Reliable Writes](https://www.postgresql.org/docs/18/wal-reliability.html)——阐明崩溃时半页撕裂风险、`fsync` 落盘边界与写缓存可靠性。
[^explain]: [PostgreSQL 18, EXPLAIN](https://www.postgresql.org/docs/18/sql-explain.html)——定义 `BUFFERS` 中的 `shared hit` 与 `shared read`。
[^inspect]: [PostgreSQL 18, pageinspect](https://www.postgresql.org/docs/18/pageinspect.html)——提供只读检查物理页头与槽指针的函数接口。
[^cache]: [PostgreSQL 18, pg_buffercache](https://www.postgresql.org/docs/18/pgbuffercache.html)——说明实时缓冲帧检查视图的非一致采样特性。
