---
title: "数据库内核（三）：数据页、堆文件与缓冲池"
description: "沿一条订单的物理位置解释槽位页、堆元组、TOAST 与缓冲池，并观察页何时驻留或写回。"
publishDate: "2027-01-08T12:00:00+08:00"
tags: ["database", "rust"]
---

PostgreSQL 把订单 907 存在地址 `(0,1)`。块号 `0` 找到第一个堆页，槽位号 `1` 找到行指针。行指针再指向页内偏移 8152 字节处的记录。为什么槽位从页头排起，记录却从页尾向回放？订单更新后，为什么内存里的页已经标脏，磁盘上还能暂时保留旧值？

前两篇的[关系模式](/posts/database-internals/relational-architecture-query-lifecycle/#关系模型与数据独立性)与[关系设计](/posts/database-internals/relational-modeling-normalization/#从业务规则建立-er-模型)说明订单记录了哪些事实。沿这笔订单的落盘路径，可以看到页怎样容纳元组、堆文件怎样选页，以及缓冲池什么时候才允许写回。

## 为什么按页访问：存储介质与行列布局

### 存储介质层级、块传输与 SSD 写特征

数据库围绕固定大小的**页**（page）组织数据与缓存，根源在于内存与非易失存储之间的延迟和寻址断层。主存按字节寻址，典型 DRAM 延迟在几十到百纳秒量级；进入 NVMe SSD 后，访问粒度变为 4–16 KiB 闪存页，随机延迟跃升二到三个数量级，若落到机械盘寻道则扩大到约五个数量级[^storage-hierarchy]。

| 存储层级 | 典型访问粒度 | 典型随机延迟 | 对存储引擎的约束 |
| --- | --- | --- | --- |
| CPU 缓存 | 64 B 缓存行 | ~1–15 ns | 元组对齐与紧凑列排布决定单次载入几列 |
| 主存 DRAM | 64 B / 4 KiB 页 | ~60–100 ns | 热页命中时，性能取决于内存带宽与闩锁竞争 |
| NVMe SSD | 4–16 KiB 闪存页 | 约 20–100 μs | 随机覆盖可能触发闪存转换层的垃圾回收 |
| 机械硬盘 HDD | 512 B / 4 KiB 扇区 | ~4–10 ms | 寻道与旋转主导延迟，顺序吞吐远胜随机读 |

逐条把 40 字节的订单交给内核，会为每条记录付出系统调用开销。批量按页读写时，引擎可用 `(file_id, block_number)` 寻址，一个**缓冲帧**（buffer frame）容纳一个磁盘页。常见默认页长为 PostgreSQL 8 KiB、InnoDB 16 KiB 和 SQLite 4 KiB[^layout][^innodb-page][^sqlite-page]。

页长是一道权衡：假设 8 KiB 堆页平均装 80 条订单，顺序扫描 8,000 条只需约 100 页；但稀疏点读从 100 个分散页各取 1 条时，仍得搬运全部 800 KiB。页越大，页头分摊和顺序局部性越好，稀疏读写的**读/写放大**（read/write amplification）也越大；且当 8 KiB 或 16 KiB 数据库页横跨多个 4 KiB 操作系统页或 512 B/4 KiB 磁盘扇区刷盘时，中途掉电会留下半新半旧的页撕裂窗口[^storage-hierarchy][^wal-reliability]。

现代固态硬盘还内嵌**闪存转换层**（Flash Translation Layer，FTL）。NAND 闪存以 4–16 KiB 页写入，却只能以数 MiB 的**擦除块**（erase block）为单位擦除后重写。随机小更新在 SSD 内部实际变成“异地追加 + 更新映射表 + 后台垃圾回收擦除整块”。频繁原地改页再刷盘会把压力放大成闪存擦除磨损，这也是后续[LSM 追加合并架构](/posts/database-internals/indexes-btree-lsm-concurrency/#lsm-树sstable-与布隆过滤器)兴起的重要物理背景[^ftl]。

操作系统页缓存（OS page cache）与数据库缓冲池之间还存在**双重缓冲**（double buffering）边界：使用普通 `read`/`write` 走 Buffered I/O 时，同一磁盘页会在内核页缓存和用户态缓冲池各存一份副本，多出内存拷贝且脏页写回节奏受制于内核。因此 PostgreSQL 默认保留 Buffered I/O 并习惯将 `shared_buffers` 配在约 25% 物理内存，把余下内存留给内核缓存与预读（PostgreSQL 18 新增异步 I/O 参数 `io_method`，可选后台进程 `worker`、Linux `io_uring` 或同步回退 `sync`，而 `debug_io_direct` 仅作开发测试绕过内核缓存之用）；而 InnoDB 在 Linux 常开启 `O_DIRECT` 绕过内核缓存，直接将 70%–80% 物理内存划给自有缓冲池[^pg-memory][^innodb-io]。

### 行存 NSM、列存 DSM 与混合 PAX 布局

确定了按页搬运，页内多行多列有三种基本排布[^storage-models]：

1. **N 元存储模型**（N-ary Storage Model，NSM）：把一条完整元组的所有列紧挨着存放。`SELECT * FROM orders WHERE id = 907` 一页即取齐全部列，插入也只改一页；但分析聚合少数几列时不得不把整页里的长备注也搬进 CPU 缓存。
2. **分解存储模型**（Decomposition Storage Model，DSM）：把每列拆成独立、按位置对齐的定长列数组（变长列配合偏移数组）。扫描单列完全跳过无关字段、极利 SIMD 与压缩，代价是还原整行时需要跨多列按行号重新拼接。
3. **PAX 混合页布局**（Partition Attributes Across，PAX）：先按行组把一批元组划进同一页，再在页内部把同一列的值聚到各自的**微页**（minipage）里，兼顾页内行组局部性与列式连续性（概念上与 Parquet Row Group + Column Chunk 一脉相承）[^storage-models][^pax]。

列存与 PAX 的真正威力来自**列式压缩**（columnar compression）与**延迟物化**（late materialization）[^storage-models]。同列相邻值高度相似或单调，支持直接在压缩编码上做过滤：

- **游程编码**（Run-Length Encoding，RLE）：如某列自偏移 `100` 起连续 320 行都是 `'paid'`，可直接压成三元组 `('paid', 100, 320)`（即 `(值, 起始位置, 连续长度)`）。
- **字典编码**（Dictionary Encoding）：变长状态文本映射为 1–2 字节整数编码，条件判断变为定长整数比较。
- **差分编码**（Delta Encoding）：自增 ID 与单调时间戳只记录基准值加小整数增量。

执行过滤时，延迟物化先只读谓词列并直接在编码上产出命中行位图，最后才拿少数命中行号去取返回列，避免过早拼装整行[^storage-models]。

| 对比维度 | NSM 行存 | DSM 列存 | PAX 混合页布局 |
| --- | --- | --- | --- |
| 物理排布 | 整行元组连续存放 | 每列独立存储 | 行组内按列划分微页 |
| 整行点查/更新 | 一次定位覆盖全列 | 跨列定位、重组开销大 | 同页读各列微页，写需重整列段 |
| 少数列全表扫 | 搬运全部无用列 | 只读所需列，极利 SIMD | 跳过无关微页，兼顾缓存局部性 |
| 编码与延迟物化 | 仅适用通用块压缩 | 原生支持 RLE/字典/差分 | 支持页内列式编码与延迟物化 |

:::note[为什么事务主表默认仍选 NSM 页]
订单系统以“插入整行、按主键取单笔、更新状态”为主。NSM 只需定位一页即可完成写入与整行读取，不必维护跨列行号对齐；PostgreSQL 堆表与 InnoDB 聚簇页都基于行存页，而列存与 PAX 主导分析型引擎[^storage-models][^layout]。下文追踪 PostgreSQL 18 堆表与缓冲池。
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
- `LP_REDIRECT`（2）：**堆内只更新**（Heap-Only Tuple，HOT）转发桩。未改索引键且本页尚有空间时（表默认 `fillfactor = 100` 会尽量填满新页，更新频繁的表常调低至 70–90 预留本页余量），HOT 更新先把新版本写入本页并通过旧元组的 `t_ctid` 链接，此时原根槽仍保持 `LP_NORMAL` 以供并发快照读取旧版本；直到旧根元组对所有活跃事务不可见并触发后续 **HOT 剪枝**（HOT pruning，由 `heap_page_prune_and_freeze` 执行）回收其字节后，原槽才被改写为指向链上首个仍存活槽号的 `LP_REDIRECT`，使外部 B+ 树索引全程无需改写旧 `ctid`[^hot][^fillfactor]。
- `LP_DEAD`（3）：元组字节已由页内剪枝回收，但索引中仍有指针指向该槽号，须等待 `VACUUM` 清理索引后才能安全复位为 `LP_UNUSED`[^layout][^vacuum]。

图上槽 #1 的 `lp_off = 8152`、`lp_len = 36`，而 `8152 + 36 = 8188` 距页尾还差 4 字节，因为 64 位平台 `MAXIMUM_ALIGNOF = 8` 要求元组起始地址 8 字节对齐：`MAXALIGN(36) = 40`、`8192 - 40 = 8152`；同理 `MAXALIGN(109) = 112`、`8152 - 112 = 8040`[^layout]。

```mermaid mobile-direction="TB" title="整理前后，同一槽号指向哪里" description="槽 #3 占 80 字节（7960 至 8040），紧缩后移至 8072（8152 减去 80），索引仍通过原槽号找到它；槽 #2 要等旧索引项清除后才能复位为 UNUSED。"
flowchart LR
 s1["槽 #1 · 8152"] -->|原位| a1["槽 #1 · 8152"]
 s2["槽 #2 · DEAD"] -->|清除索引项后| a2["槽 #2 · UNUSED"]
 s3["槽 #3 · 7960"] -->|紧缩 80 B| a3["槽 #3 · 8072"]
 class s2,a2 state
 class a3 result
```

槽位间接层让页内紧缩不惊动外部索引；相反，普通跨页 `UPDATE` 会生成带有新 `ctid` 的新版本，因此绝不能将 `ctid` 当作持久业务主键[^ctid]。

### 堆元组头、空值位图与内存对齐填充

每条堆记录开头都有固定 23 字节的 `HeapTupleHeaderData`[^layout]：

| 字节区间 | 字段名 | 大小 | 职责 |
| --- | --- | ---: | --- |
| `0..3` / `4..7` | `t_xmin` / `t_xmax` | 各 4 B | 插入与删除/锁定该行版本的事务 ID |
| `8..11` | `t_cid` / `t_xvac` | 4 B | 事务内命令号联合体 |
| `12..17` | `t_ctid` | 6 B | 指向同链更新后的最新版本位置 |
| `18..19` / `20..21` | `t_infomask2` / `t_infomask` | 各 2 B | 列数、`HEAP_HASNULL`、`HEAP_HASVARWIDTH` 与提交提示位 |
| `22` | `t_hoff` | 1 B | 用户数据起始偏移（含可选空值位图并对齐到 `MAXALIGN`） |

若无任何 `NULL`，`t_bits` **空值位图**（null bitmap）省略，23 字节元组头对齐后 `t_hoff = 24`。一旦出现 `NULL`，`HEAP_HASNULL` 置位并追加 `ceil(natts / 8)` 字节位图：1–8 列仍凑成 24 字节，但第 9 列触发 `23 + 2 = 25 -> 32` 字节跳跃，凭空多出 7 字节填充[^layout]。

更隐蔽的损耗是 **CPU 结构体对齐填充**（struct alignment padding）。8 字节 `bigint`/`timestamptz` 须 8 字节对齐，4 字节 `integer` 须 4 字节对齐，2 字节 `smallint` 须 2 字节对齐。把固定宽列按对齐粒度降序声明，能消灭字段间的填充空洞：

```text
乱序声明（从 t_hoff=24 起）：
[flag:1B][pad:7B][big:8B][code:1B][pad:7B][amount:8B][small:2B] = 34B → MAXALIGN → 40B

按对齐降序重排（big, amount, small, flag, code）：
[big:8B][amount:8B][small:2B][flag:1B][code:1B] = 20B → MAXALIGN → 24B
```

仅仅重排表列顺序，一亿行就能省出 1.6 GB（约 1.49 GiB）磁盘、缓冲池与 WAL 流量[^layout]。短字符串 `'pending'`（7 字节）按短 `varlena` 格式只用 1 字节头（比常规 4 字节头省 3 字节；本例 `24 + 4 = 28` 本已 4 字节对齐，若接在 `smallint` 等窄列后还能免去前置对齐填充），因此实验里订单 907 共占 `24 + 4 (int4) + 8 ('pending') = 36` 字节，与实测 `lp_len = 36` 完全吻合[^layout]。

正因底层布局直接绑定编译期固定的页长（`BLCKSZ`）、`MAXALIGN` 与平台字节序（endianness），`PGDATA` 物理目录不可跨不同字节序或对齐粒度的 CPU 架构直接拷贝使用，跨架构迁移须借助逻辑导出或逻辑复制[^pg-upgrade][^layout]。

对比 MySQL 8.4 InnoDB `DYNAMIC` 行格式：行首逆序存放变长列长度列表和空值位图，紧随 5 字节记录头与主键值（无显式主键时则插入 6 字节隐藏 `DB_ROW_ID`），随后才是隐藏的 `DB_TRX_ID`（6 B）、`DB_ROLL_PTR`（7 B）与其余非键列，旧行版本则剥离至 Undo 日志而非堆内追加[^innodb-row]。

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

插入 100 字节订单不能顺序扫全表。PostgreSQL 的**空闲空间映射**（Free Space Map，FSM）用 1 字节代表每个 8 KiB 主数据页的可用空间，按 $8192 / 256 = 32$ 字节向下量化（确保不虚报容量），再组织成三层 FSM 页；单个 FSM 页内用约 4,000 个叶槽与相应内部节点组成的二叉树向上汇总子树最大值，顶层几跳就能缩小候选页范围[^fsm]。

FSM 只提供并发提示，不作空间预留。不同写入者采用轮转指针分散落点；若两个后端同时被导往同一堆页且前者先填满页面，后者拿到页内容闩锁复查发现不足后，会把实际看到的可用字节数传给 FSM，按档位更新提示，再寻找另一页或扩展文件；该页仍可能装得下较小的元组。FSM 更改不严格记页级 WAL，崩溃偏差由后续写入纠正或 `VACUUM` 顺带修复[^fsm]。

### TOAST 阈值、四种策略与块外切片

堆元组不能跨页。当行大小超过 `TOAST_TUPLE_THRESHOLD`（约 2 KiB）时，**超大属性存储技术**（TOAST）按列策略压缩或剥离到关联表 `pg_toast.pg_toast_<oid>` 中，每切片最大 `TOAST_MAX_CHUNK_SIZE`（约 1996 字节，刚好 4 片装满 1 个 8 KiB 页），主表只留 18 字节外部指针[^toast]：

| TOAST 策略 | 页内压缩 | 移出主表 | 适用场景 |
| --- | :---: | :---: | --- |
| `PLAIN` | 否 | 否 | 固定长列（`int4`、`timestamp`） |
| `EXTENDED` | 是 | 是 | `text`/`jsonb`/`bytea` 默认：先压缩，仍超阈值则外存 |
| `EXTERNAL` | 否 | 是 | 已压缩二进制，或大文本频繁 `SUBSTRING` 随机切片免整体解压 |
| `MAIN` | 是 | 兜底允许 | 极力内联，只有压缩并移出其余列后仍塞不下整页才移出 |

单列 `varlena`（如 `text`、`bytea`、`jsonb`）经 TOAST 最高可存 1 GiB；但整行元组在压缩并剥离外存后仍受单页上限约束（8 KiB 页上 `MaxHeapTupleSize = 8192 - MAXALIGN(24 + 4) = 8160` 字节）。若表中包含过多无法外存的 `PLAIN` 宽列，或系统目录表（无 TOAST）因权限列表膨胀突破单页，写入会报错 `ERROR: row is too big: size ..., maximum size 8160`[^toast][^pg-limits]。

不读 `note` 列的查询完全不碰 TOAST 表；更新非 TOAST 状态列时新版本直接复用原有 18 字节指针，无需重写大字段[^toast]。而若频繁局部修改大字段（如[半结构化 JSONB 文档](/posts/database-internals/denormalization-query-oriented-modeling/#jsonb半结构化文档与物理写放大)），每次改动仍会重分配切片产生写放大。InnoDB `DYNAMIC` 行格式则在超过半页（约 8 KiB）时将超长列剥离到 16 KiB 溢出页并在主行保留 20 字节指针，但主行位于聚簇主键树而非无序堆槽[^innodb-row]。

## 缓冲池管理、替换策略与写回边界

### 帧表、描述符与三类并发保护

`shared_buffers` 用散列表查找页面在哪个缓冲帧。键为 `BufferTag`，由表空间、数据库、关系、分支及块号组成。散列表默认分为 128 个 `BufMappingLock` 分区闩锁，让访问不同分区的后端可以各自查找[^buffers]。

每个帧另有一个 `BufferDesc` 描述符。原子状态字记录固定计数、访问计数、脏页位 `BM_DIRTY`、有效位 `BM_VALID` 和正在 I/O 的标记 `BM_IO_IN_PROGRESS`。页内容由轻量级读写闩锁（LWLock）`content_lock` 保护[^buffers]。

若两后端同时访问同一块冷页，胜出者分配帧后置 `BM_IO_IN_PROGRESS` 并发起读取；随后在散列表里命中该帧的后端一旦看到 `BM_IO_IN_PROGRESS` 仍置位（且未 `BM_VALID`），现代 PostgreSQL 不再像早年版本那样争用每帧 I/O 闩锁，而是通过 `WaitIO` 挂到该帧关联的**条件变量**（condition variable）上休眠，待 `BM_IO_IN_PROGRESS` 清除后检验 `BM_VALID` 已就绪才继续加 `content_lock`（若前一次读取失败则重起读取），避免重复读或读入半页[^buffers]。

```mermaid title="请求数据页时，何时等待 I/O 或先刷 WAL" description="BufferTag 命中时先固定帧；若 BM_IO_IN_PROGRESS 置位且未有效，则在帧条件变量上等待至 I/O 完成且 BM_VALID 就绪。未命中时选取可替换帧；若旧页为脏页，先保证 WAL 已持久化至其 pd_lsn，再写回旧页并读入目标块，最后加内容闩锁。"
flowchart TB
 map{"BufferTag 命中？"}
 map -->|是| pin["固定已有帧"]
 pin --> io{"BM_IO_IN_PROGRESS<br/>且未 BM_VALID？"}
 io -->|是| wait["在帧条件变量上等待<br/>至 I/O 结束并检验 BM_VALID"]
 io -->|否| lock["加内容闩锁 content_lock"]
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

生产环境中，`pin` 绝不是无害引用计数：一旦所有缓冲帧同时被 `pin` 住，新缺页请求会因找不到可淘汰帧而报错 `no unpinned buffers available`；即便只有一个热页被长游标或未关闭扫描持续 `pin` 住，`VACUUM` 在必须执行页内清理或冻结而调用 `LockBufferForCleanup`（要求独占 `content_lock` 闩锁且全池仅有自身 1 个 `pin`）时，也会被迫释放闩锁并阻塞等待该 `pin` 退出[^buffers]。

### Sequential Flooding、Clock-Sweep 与环形策略

池满时淘汰什么？经典 LRU 全局链表不仅在每次命中时都会引发并发指针争抢，还会遭遇**顺序泛洪**（Sequential Flooding）——一次性大表扫描把只用一遍的冷页不停压进队首，迅速把热工作集全部踢出缓存[^lru-k][^buffers]。

工程界提出两条抗扫描污染方案：

1. LRU-K 与中点插入：**LRU-K**（如 LRU-2）记录最近 K 次访问时间，仅读一次的冷页在出现第二次命中前优先被淘汰[^lru-k]。InnoDB 采用**中点插入**（midpoint insertion）：新页先入老生代（默认占约 3/8）头部，熬过时间窗口 `innodb_old_blocks_time` 后再被访问才晋升新生代[^innodb-bp]。
2. **PostgreSQL Clock-Sweep 与环形策略**：正常命中只原子递增 `usage_count`（上限 `5`），淘汰时时钟指针扫描帧数组，跳过 `pin > 0` 的帧并把 `usage_count > 0` 减一放行，找到 `pin == 0` 且 `usage_count == 0` 的牺牲者[^buffers]。设缓冲池容量为 $C$、热工作集占 $H$ 帧且访问计数为 $u_{\text{hot}}$，指针每扫过一轮大约只靠其余 $C - H$ 个非热帧吸收一轮冷读并把热帧计数减 1；因此冷扫描页数只要达到 $(C - H) \cdot u_{\text{hot}}$ 这一量级，即便扫描总页数仍小于 $C$，指针转够 $u_{\text{hot}}$ 轮后同样会清零热页计数并开始淘汰热页（这也正是 PostgreSQL 在顺序扫描超过 `shared_buffers / 4` 即 `NBuffers / 4` 时便切换策略、而非等到超过整池容量才切换的原因）[^buffers]。为此 PostgreSQL 对大批量流式操作启用**环形缓冲策略**（Buffer Access Strategies）[^buffers][^pg-vacuum-limit]：
   - `BAS_BULKREAD`（顺序扫超过 `shared_buffers / 4`）：只申领 256 KiB（32 帧）小环循环覆写；在 `GetBufferFromRing` 复用环槽前还校验 `pin == 0` 且 `usage_count <= 1`，若途中其他查询再次命中该页使其升温（`usage_count > 1`），环形策略会跳过该热槽并退回 `Clock-Sweep` 另选帧；
   - `BAS_BULKWRITE`（`COPY IN`、`CREATE TABLE AS`）：使用 16 MiB 环形缓冲；
   - `BAS_VACUUM`：使用受 `vacuum_buffer_usage_limit` 限制的环形缓冲（PostgreSQL 18 默认 2 MB，且不超过 `shared_buffers` 的 1/8）。

### 脏页写回、STEAL/NO-FORCE 与 WAL 边界

在缓冲策略矩阵上，现代数据库普遍采用 `STEAL / NO-FORCE` 组合[^aries]：允许内存吃紧时把未提交事务改脏的页提前写回磁盘（`STEAL`，要求多版本清理或 Undo 回滚能力），同时提交时不强迫将所有脏数据页刷盘（`NO-FORCE`，要求重做 WAL 保障持久）。在此模式下，引擎必须死守**日志先行规则**（WAL-Before-Data）：任何脏数据页写回操作系统前，必须确保其 `pd_lsn` 之前的 WAL 记录已 `fsync` 落盘[^wal][^wal-reliability][^buffers]。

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

若想在独立测试表继续观察 TOAST 行外存储与 `LP_DEAD` 行指针生命周期，可在自动提交会话中运行下方探索 SQL（`VACUUM` 不能位于事务块内，用完后 `DROP TABLE` 清理）。建表后先加索引 `CREATE INDEX ON toast_orders (id);` 并插入 `generate_series(1, 200)` 拼接的 6,400 B 十六进制文本（确保在 `pglz` 与 `lz4` 下都超过 2 KiB 阈值从而稳定外存），删除 `id = 909` 后先执行 `VACUUM (INDEX_CLEANUP OFF)` 跳过索引清理，再执行常规 `VACUUM`：

```sql title="toast_and_dead_slot_explore.sql"
CREATE EXTENSION IF NOT EXISTS pageinspect;
CREATE TABLE toast_orders (id int, note text);
CREATE INDEX ON toast_orders (id);
INSERT INTO toast_orders
SELECT 909, string_agg(md5(i::text), '') FROM generate_series(1, 200) AS i;

SELECT relname, pg_relation_size(oid) AS main_bytes, reltoastrelid::regclass AS toast_rel
FROM pg_class WHERE relname = 'toast_orders';
-- Inspect the external TOAST pointer length in the main heap page:
SELECT lp, lp_len, t_hoff, t_infomask FROM heap_page_items(get_raw_page('toast_orders', 0));

-- Keep a live tuple on block 0 so VACUUM cannot truncate the entire heap.
INSERT INTO toast_orders VALUES (910, 'keep');
DELETE FROM toast_orders WHERE id = 909;
-- Skip index cleanup first so pruning turns slot #1 into LP_DEAD (3):
VACUUM (INDEX_CLEANUP OFF) toast_orders;
SELECT lp, lp_flags, lp_off, lp_len FROM heap_page_items(get_raw_page('toast_orders', 0));
-- Run regular VACUUM to purge the dead index entry and reset slot #1 to LP_UNUSED (0):
VACUUM toast_orders;
SELECT lp, lp_flags, lp_off, lp_len FROM heap_page_items(get_raw_page('toast_orders', 0));
DROP TABLE toast_orders;
```

第一次 `VACUUM (INDEX_CLEANUP OFF)` 回收元组字节后，因为索引里仍有旧指针指向 `(0,1)`，槽 #1 会落到 `lp_flags = 3`（`LP_DEAD`）；直到随后常规 `VACUUM` 扫清索引条目，槽 #1 才复位为 `lp_flags = 0`（`LP_UNUSED`）。

### 实验二：缓冲池替换策略与 Pin 生命周期模拟

缓冲池并发安全的难点不在循环本身，而在 `pin` 生命周期与写回边界——手写成对的 `pin`/`unpin` 极易在提前返回或错误分支漏掉解固定。本实验改用单文件 Rust 演示：用 `Option<u32>` 明确区分空帧与已装页帧，用 `PoolError::AllFramesPinned` 在类型层面拒绝全固定时的淘汰请求，并用绑定缓冲池生命周期的 RAII 守卫 `PinGuard<'a>`（借由 `Drop` 自动递减 `pin`）确保离开作用域即释放固定；同时强制检查 `WAL-Before-Data`，保证脏页只在解固定且日志刷到 `lsn` 后才允许写回。

保存下方源码为 `buffer_pool_sim.rs`，用 `rustc --edition 2021 -O buffer_pool_sim.rs -o buffer_pool_sim && ./buffer_pool_sim` 编译运行：

```rust title="buffer_pool_sim.rs"
use std::{cell::RefCell, collections::HashMap};

#[derive(Clone, Copy, Default)] enum Policy { #[default] ClockSweep, BulkReadRing(usize) }
#[derive(Debug, PartialEq, Eq)] enum PoolError { AllFramesPinned }
#[derive(Clone, Copy, Default)]
struct Frame { pid: Option<u32>, pin: usize, uses: u8, dirty: bool, lsn: u64 }
#[derive(Clone, Copy, Default)]
struct Stats { hits: usize, misses: usize, dirty: usize, skips: usize }

#[derive(Default)]
struct PoolState {
    policy: Policy,
    frames: Vec<Frame>,
    table: HashMap<u32, usize>,
    hand: usize,
    ring: Vec<usize>,
    next_lsn: u64,
    wal_lsn: u64,
    stats: Stats,
}

struct BufferPool { state: RefCell<PoolState> }
struct PinGuard<'a> { pool: &'a BufferPool, fid: usize }

impl Drop for PinGuard<'_> {
    fn drop(&mut self) { self.pool.state.borrow_mut().frames[self.fid].pin -= 1; }
}

impl PoolState {
    fn alloc_frame(&mut self) -> Result<usize, PoolError> {
        if let Some(i) = self.frames.iter().position(|f| f.pid.is_none()) { return Ok(i); }
        for _ in 0..self.frames.len() * 7 {
            let fid = self.hand;
            self.hand = (fid + 1) % self.frames.len();
            let f = &mut self.frames[fid];
            if f.pin == 0 && f.uses == 0 { return Ok(fid); }
            if f.pin == 0 { f.uses -= 1; }
        }
        Err(PoolError::AllFramesPinned)
    }

    fn choose_victim(&mut self, bulk: bool) -> Result<usize, PoolError> {
        let Policy::BulkReadRing(cap) = self.policy else { return self.alloc_frame(); };
        if !bulk { return self.alloc_frame(); }
        if self.ring.len() < cap {
            let fid = self.alloc_frame()?;
            if !self.ring.contains(&fid) { self.ring.push(fid); }
            return Ok(fid);
        }
        let fid = self.ring[0]; self.ring.rotate_left(1);
        // Match PG GetBufferFromRing: skip pinned or heated (uses > 1) ring slots.
        if self.frames[fid].pin == 0 && self.frames[fid].uses <= 1 { return Ok(fid); }
        self.stats.skips += 1;
        self.ring[cap - 1] = self.alloc_frame()?;
        Ok(self.ring[cap - 1])
    }
}

impl BufferPool {
    fn new(cap: usize, policy: Policy) -> Self {
        let frames = vec![Frame::default(); cap];
        Self { state: RefCell::new(PoolState { policy, frames, ..PoolState::default() }) }
    }

    fn stats(&self) -> (Stats, u64) { let s = self.state.borrow(); (s.stats, s.wal_lsn) }

    fn pin(&self, pid: u32, write: bool, bulk: bool) -> Result<PinGuard<'_>, PoolError> {
        let mut s = self.state.borrow_mut();
        let fid = if let Some(&fid) = s.table.get(&pid) {
            s.stats.hits += 1;
            if !bulk { s.frames[fid].uses = (s.frames[fid].uses + 1).min(5); }
            s.frames[fid].pin += 1;
            fid
        } else {
            s.stats.misses += 1;
            let fid = s.choose_victim(bulk)?;
            let old = s.frames[fid];
            if let Some(old_pid) = old.pid {
                if old.dirty {
                    // WAL-Before-Data: flush WAL through page LSN before writeback.
                    s.wal_lsn = s.wal_lsn.max(old.lsn);
                    assert!(s.wal_lsn >= old.lsn); s.stats.dirty += 1;
                }
                s.table.remove(&old_pid);
            }
            s.frames[fid] = Frame { pid: Some(pid), pin: 1, uses: 1, dirty: false, lsn: 0 };
            s.table.insert(pid, fid);
            fid
        };
        if write {
            s.next_lsn += 1; let lsn = s.next_lsn;
            (s.frames[fid].dirty, s.frames[fid].lsn) = (true, lsn);
        }
        Ok(PinGuard { pool: self, fid })
    }
}

fn run_scan(name: &str, policy: Policy, scan: u32) -> (usize, usize) {
    let p = BufferPool::new(64, policy);
    for _ in 0..4 { for id in 0..56 { let _ = p.pin(id, id < 8, false).unwrap(); } }
    let pinned = p.pin(0, false, false).unwrap();
    for id in 1000..1000 + scan { let _ = p.pin(id, false, true).unwrap(); }
    drop(pinned);
    let before = p.stats().0.hits;
    for id in 0..56 { let _ = p.pin(id, false, false).unwrap(); }
    let (c, w) = p.stats();
    let (hot, m, d) = (c.hits - before, c.misses, c.dirty);
    println!("{name} ({scan:<3}) | hot={hot:2}/56 | reads={m:3} | dirty={d} | wal={w}");
    (hot, d)
}

fn main() {
    // 1. AllFramesPinned blocks eviction; dirty flush waits for unpin + WAL flush.
    let tiny = BufferPool::new(2, Policy::ClockSweep);
    let g1 = tiny.pin(10, true, false).unwrap();
    let _g2 = tiny.pin(20, false, false).unwrap();
    assert_eq!(tiny.pin(30, false, false).err(), Some(PoolError::AllFramesPinned));
    drop(g1);
    assert_eq!((tiny.stats().0.dirty, tiny.stats().1), (0, 0));
    let _g3 = tiny.pin(30, false, false).unwrap();
    assert_eq!((tiny.stats().0.dirty, tiny.stats().1), (1, 1));
    println!("case1: AllFramesPinned ok; dirty writeback only after unpin & WAL flush");
    // 2. Clock-Sweep degrades even at scan=50 < capacity=64 (hot=56, u_hot=4).
    assert!(run_scan("clock_sweep", Policy::ClockSweep, 50).0 < 56);
    // 3. BulkReadRing preserves hot working set and skips heated ring slots.
    assert_eq!(run_scan("ring_read  ", Policy::BulkReadRing(8), 50), (56, 0));
    assert_eq!(run_scan("ring_read  ", Policy::BulkReadRing(8), 200), (56, 0));
    let rp = BufferPool::new(6, Policy::BulkReadRing(2));
    for id in 0..4 { let _ = rp.pin(id, false, true).unwrap(); }
    let hot_id = rp.state.borrow().frames[rp.state.borrow().ring[0]].pid.unwrap();
    let _ = (rp.pin(hot_id, false, false).unwrap(), rp.pin(99, false, true).unwrap());
    assert!(rp.state.borrow().table.contains_key(&hot_id) && rp.stats().0.skips == 1);
    println!("case3: heated ring slot kept (uses=2), ring_skips=1");
}
```

实测输出如下：

```text
case1: AllFramesPinned ok; dirty writeback only after unpin & WAL flush
clock_sweep (50 ) | hot= 1/56 | reads=161 | dirty=7 | wal=32
ring_read   (50 ) | hot=56/56 | reads=106 | dirty=0 | wal=0
ring_read   (200) | hot=56/56 | reads=256 | dirty=0 | wal=0
case3: heated ring slot kept (uses=2), ring_skips=1
```

三组断言直接印证了前文边界：

1. 全固定保护与写回时序：两帧均被 `PinGuard` 固定时返回 `AllFramesPinned`，拒绝淘汰；释放 `g1` 后遵循 `NO-FORCE` 仍未立即写盘，直到新缺页请求必须复用该帧才先将 `wal_lsn` 推进至 `1` 再写回脏页。
2. `Clock-Sweep` 击穿阈值的真实条件：在 `cap = 64`、`hot = 56`、`u_hot = 4` 下，即便冷扫描 `scan = 50 < 64`，$(64 - 56) \times 4 = 32 < 50$ 也足以让时钟转空计数，最终仅剩持 `pin` 的页 0 幸存（`1/56`）并逼出 7 个热脏页写回。
3. `BulkReadRing` 免疫泛洪与热度校验：将冷扫隔离进 8 帧环后，无论 `scan = 50` 还是 `scan = 200` 均保住全部 `56/56` 热页（`dirty = 0`）；同时一旦某个环槽页被普通访问升热到 `uses = 2`，`GetBufferFromRing` 校验发现 `uses > 1` 便会跳过复用（`ring_skips = 1`），把热页留在共用缓冲池。

:::tip[模拟边界]
`buffer_pool_sim.rs` 隔离验证替换、`pin` 生命周期与 WAL-Before-Data 不变量，未模拟并发 `BufMappingLock` 分区闩锁争用、磁盘传输耗时及后台 `bgwriter` 写回；实际调优仍须结合 `shared_buffers`、操作系统页缓存与[检查点写回预算](/posts/database-internals/wal-aries-crash-recovery/#模糊检查点与页撕裂防护)。
:::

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
[^innodb-io]: [MySQL 8.4, Configuring InnoDB I/O](https://dev.mysql.com/doc/refman/8.4/en/innodb-parameters.html#sysvar_innodb_flush_method) 与 [Buffer Pool Configuration](https://dev.mysql.com/doc/refman/8.4/en/innodb-buffer-pool.html)——说明 `O_DIRECT` 规避双重缓冲及 InnoDB 内存比例配置习惯。
[^innodb-bp]: [MySQL 8.4, Making the Buffer Pool Scan Resistant](https://dev.mysql.com/doc/refman/8.4/en/innodb-scan-resistance.html)——说明老生代中点插入与 `innodb_old_blocks_time` 防扫描污染。
[^pg-storage]: [PostgreSQL 18, Database Physical Storage](https://www.postgresql.org/docs/18/storage-file-layout.html)——说明 1 GiB 分段文件与 Main/FSM/VM/Init 四个文件分支。
[^fsm]: [PostgreSQL 18, Free Space Map](https://www.postgresql.org/docs/18/storage-fsm.html) 与 [FSM README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/freespace/README)——说明 32 字节向下量化、三层最大树页与非锁并发提示语义。
[^vm]: [PostgreSQL 18, Visibility Map](https://www.postgresql.org/docs/18/storage-vm.html)——定义 `_vm` 每页两比特标记及对仅索引扫描与清理的加速作用。
[^toast]: [PostgreSQL 18, TOAST](https://www.postgresql.org/docs/18/storage-toast.html) 与 [`ALTER TABLE`](https://www.postgresql.org/docs/18/sql-altertable.html)——定义约 2 KiB 触发阈值、约 2000 B 切片上限及四种存储策略。
[^pg-limits]: [PostgreSQL 18, PostgreSQL Limits](https://www.postgresql.org/docs/18/limits.html)——界定单字段 1 GB（1 GiB）上限及单行不能跨页的物理约束。
[^buffers]: [PostgreSQL 18, Buffer Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/buffer/README)——详述分片哈希表、`pin` 与 `content_lock` 分工、条件变量 `WaitIO`、`LockBufferForCleanup`、`Clock-Sweep`、环形缓冲、WAL-Before-Data 与 `bgwriter`。
[^pg-vacuum-limit]: [PostgreSQL 18, `vacuum_buffer_usage_limit`](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-VACUUM-BUFFER-USAGE-LIMIT) 与 [`shared_buffers`](https://www.postgresql.org/docs/18/runtime-config-resource.html#RUNTIME-CONFIG-RESOURCE-MEMORY)——确认 `vacuum_buffer_usage_limit` 默认 2 MB（不超过 `shared_buffers` 1/8）与 25% 内存推荐起点。
[^pg-memory]: [PostgreSQL 18, Resource Consumption](https://www.postgresql.org/docs/18/runtime-config-resource.html) 与 [Developer Options](https://www.postgresql.org/docs/18/runtime-config-developer.html)——阐明共享缓冲池、OS 页缓存与 PostgreSQL 18 `io_method`（AIO）及 `debug_io_direct` 配置边界。
[^lru-k]: Elizabeth J. O'Neil et al., [The LRU-K Page Replacement Algorithm (SIGMOD 1993)](https://doi.org/10.1145/170035.170081)——以最近 K 次访问距离抵御一次性顺序扫描污染。
[^aries]: C. Mohan et al., [ARIES (TODS 1992)](https://doi.org/10.1145/128765.128770)——确立 `STEAL / NO-FORCE` 缓冲策略与日志恢复的对应契约。
[^wal]: [PostgreSQL 18, Write-Ahead Logging](https://www.postgresql.org/docs/18/wal-intro.html) 与 [`synchronous_commit`](https://www.postgresql.org/docs/18/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)——界定提交时刷写日志而非强刷数据页的持久性边界。
[^wal-reliability]: [PostgreSQL 18, Reliable Writes](https://www.postgresql.org/docs/18/wal-reliability.html)——阐明崩溃时半页撕裂风险、`fsync` 落盘边界与写缓存可靠性。
[^explain]: [PostgreSQL 18, EXPLAIN](https://www.postgresql.org/docs/18/sql-explain.html)——定义 `BUFFERS` 中的 `shared hit` 与 `shared read`。
[^inspect]: [PostgreSQL 18, pageinspect](https://www.postgresql.org/docs/18/pageinspect.html)——提供只读检查物理页头与槽指针的函数接口。
[^cache]: [PostgreSQL 18, pg_buffercache](https://www.postgresql.org/docs/18/pgbuffercache.html)——说明实时缓冲帧检查视图的非一致采样特性。
