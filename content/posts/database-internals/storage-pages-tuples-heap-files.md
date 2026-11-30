---
title: "数据库内核（三）：数据页、堆文件与缓冲池"
description: "从存储介质与行列/PAX 页布局出发，剖析 PostgreSQL 槽位页、23 字节堆元组头、空闲空间映射与 TOAST 页外存储，并用缓冲帧协议、Clock-Sweep 模拟与 pageinspect 实验验证页面驻留与写回边界。"
publishDate: "2027-01-08T12:00:00+08:00"
tags: ["database", "python"]
---

在[《数据库内核（一）：关系模型、SQL 语义与系统架构》](/posts/database-internals/relational-architecture-query-lifecycle/#数据库系统架构与查询生命周期)与[《数据库内核（二）：ER 建模、函数依赖与规范化》](/posts/database-internals/relational-modeling-normalization/)中，订单表还是逻辑上的关系模式。本章的 PostgreSQL 实验中，订单 907 的物理地址 `ctid` 是 `(0,1)`，它的记录却落在第 0 块末尾第 8152 字节处。为什么同一个 8 KiB 数据页要从两头分配空间？为什么订单状态改了，内存里的页已经标脏，磁盘文件却可以暂时还是旧值？

要看清存储引擎的运行机制，需要自底向上追踪四个问题：块介质约束如何决定“按页读写”与行列布局、页内槽位与元组头怎样对齐、堆文件如何找空闲空间并切分超长列，以及缓冲池怎样协调 `pin`、内容闩锁、页面替换与日志先行的写回边界。

## 为什么按页访问：存储介质与行列布局

### 存储介质层级、块传输与 SSD 写特征

数据库围绕固定大小的**页**（page）组织数据与缓存，根源在于内存与非易失存储之间的延迟和寻址断层。主存按字节寻址，典型 DRAM 延迟在百纳秒量级；进入 SSD 或机械盘后，操作单位变为 4–16 KiB 块，延迟瞬间跳升三个到五个数量级[^storage-hierarchy]。

| 存储层级 | 典型访问粒度 | 典型随机延迟 | 对存储引擎的约束 |
| --- | --- | --- | --- |
| CPU 缓存 | 64 B 缓存行 | ~1–15 ns | 元组对齐与紧凑列排布决定单次载入几列 |
| 主存 DRAM | 64 B / 4 KiB 页 | ~60–100 ns | 热页命中时，性能取决于内存带宽与闩锁竞争 |
| NVMe SSD | 4–16 KiB 闪存页 | ~20–100 $\mu\text{s}$ | IOPS 远高于 HDD，但随机覆盖受 FTL 垃圾回收惩罚 |
| 机械硬盘 HDD | 512 B / 4 KiB 扇区 | ~4–10 ms | 寻道与旋转主导延迟，顺序吞吐远胜随机读 |

如果每插一条 40 字节的订单就向内核发一次系统调用，元数据与上下文切换开销会压垮吞吐。统一使用固定页长（PostgreSQL 默认 8 KiB，InnoDB 默认 16 KiB，SQLite 默认 4 KiB）后，引擎只需用 `(file_id, block_number)` 寻址，并让一个**缓冲帧**（buffer frame）恰好装下一块磁盘页[^layout][^innodb-page]。

页长是一道权衡：假设 8 KiB 堆页平均装 80 条订单，顺序扫描 8,000 条只需约 100 页；但稀疏点读从 100 个分散页各取 1 条时，仍得搬运全部 800 KiB。页越大，页头分摊和顺序局部性越好，稀疏读写的**读/写放大**与崩溃撕裂窗口也越大[^storage-hierarchy][^wal]。

现代固态硬盘还内嵌**闪存转换层**（Flash Translation Layer，FTL）。NAND 闪存以 4–16 KiB 页写入，却只能以数 MiB 的**擦除块**（erase block）为单位擦除后重写。随机小更新在 SSD 内部实际变成“异地追加 + 更新映射表 + 后台垃圾回收擦除整块”。频繁原地改页再刷盘会把压力放大成闪存擦除磨损，这也是后续[LSM 追加合并架构](/posts/database-internals/indexes-btree-lsm-concurrency/#lsm-树sstable-与布隆过滤器)兴起的重要物理背景[^ftl]。

操作系统**页缓存**（OS page cache）与数据库**缓冲池**之间还存在**双重缓冲**（double buffering）边界：使用普通 `read`/`write` 走 Buffered I/O 时，同一磁盘页会在内核页缓存和用户态缓冲池各存一份副本，多出内存拷贝且脏页写回节奏受制于内核。因此 PostgreSQL 习惯将 `shared_buffers` 配在约 25% 物理内存，把余下内存留给内核缓存与预读；而 InnoDB 在 Linux 常开启 `O_DIRECT` 绕过内核缓存，直接将 70%–80% 物理内存划给自有缓冲池[^pg-memory][^innodb-io]。

### 行存 NSM、列存 DSM 与混合 PAX 布局

确定了按页搬运，页内多行多列有三种基本排布[^storage-models]：

1. **N 元存储模型**（N-ary Storage Model，NSM）：把一条完整元组的所有列紧挨着存放。`SELECT * FROM orders WHERE id = 907` 一页即取齐全部列，插入也只改一页；但分析聚合少数几列时不得不把整页里的长备注也搬进 CPU 缓存。
2. **分解存储模型**（Decomposition Storage Model，DSM）：把每列拆成独立定长或等位数组。扫描单列完全跳过无关字段、极利 SIMD 与压缩，代价是还原整行时需要跨多列按行号重新拼接。
3. **PAX 混合页布局**（Partition Attributes Across，PAX）：先按行组把一批元组划进同一页，再在页内部把同一列的值聚到各自的**微页**（minipage）里，兼顾页内行组局部性与列式连续性（概念上与 Parquet Row Group + Column Chunk 一脉相承）[^storage-models][^pax]。

列存与 PAX 的真正威力来自**列式压缩**与**延迟物化**（late materialization）[^storage-models]。同列相邻值高度相似或单调，支持直接在压缩编码上做过滤：

- **游程编码**（Run-Length Encoding，RLE）：连续重复的 `(status='paid', count=320)` 压成 `(值, 起点, 长度)`。
- **字典编码**（Dictionary Encoding）：变长状态文本映射为 1–2 字节整数编码，条件判断变为定长整数比较。
- **差分编码**（Delta Encoding）：自增 ID 与单调时间戳只记录基准值加小整数增量。

执行过滤时，**延迟物化**先只读谓词列并直接在编码上产出命中行位图，最后才拿少数命中行号去取返回列，避免过早拼装整行[^storage-models]。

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

**堆文件**（heap file）不保证元组按主键排序。为了在 8 KiB 页内同时存放变长记录、回收碎片而不破坏外部索引指针，PostgreSQL 采用**槽位页**（slotted page）[^layout][^slotted-text]。每条行版本的物理地址 `ctid` 为 `(block_number, offset_number)`，其中块号从 0 计，**槽号**（line pointer）从 1 计[^ctid]。

```text
0        24       32                         8040          8152       8192
| header | #1  #2 |        free space         | tuple #2    | tuple #1 |
                  ^ lower                    ^ upper                  ^ special
#1 -> offset 8152, length 36       #2 -> offset 8040, length 109
```

对照后文 PostgreSQL 18.6 实验第 0 块实测值：前 24 字节是固定页头 `PageHeaderData`；4 字节**行指针**（line pointer）从左向右增长至 `pd_lower = 32`；元组字节从页尾向左增长至 `pd_upper = 8040`；堆页末尾没有索引专用数据，所以 `pd_special = 8192`（而 B+ 树页的 `pd_special` 指向末尾 16 字节 `BTPageOpaqueData` 存放右链与层级）[^layout]。

| 页头字段 | 大小 | 内核职责 |
| --- | ---: | --- |
| `pd_lsn` | 8 B | 末次修改该页的 WAL 记录末尾位置，强制日志先行落盘校验[^wal] |
| `pd_checksum` | 2 B | 启用 `data_checksums` 时检验磁盘介质静默损坏 |
| `pd_flags` | 2 B | 页级提示：`PD_HAS_FREE_LINES`（存在可复用空槽）、`PD_PAGE_FULL`、`PD_ALL_VISIBLE` |
| `pd_lower` / `pd_upper` | 各 2 B | 空闲空间左右边界；新槽至少需额外留出槽指针与对齐空间 |
| `pd_special` | 2 B | 页尾特殊区起点（普通堆页等于页长 8192） |
| `pd_pagesize_version` | 2 B | 页长与页面布局版本（PostgreSQL 8.3 起为 4） |
| `pd_prune_xid` | 4 B | 页内最早的未清理删除/更新事务提示，加速清理跳过 |

### 行指针状态与页内碎片整理

每个行指针 `ItemIdData` 占 4 字节，打包了 15 位偏移 `lp_off`、2 位状态 `lp_flags` 和 15 位长度 `lp_len`[^layout]：

- `LP_UNUSED`（0）：空槽，可直接复用。
- `LP_NORMAL`（1）：正常槽，指向页内有效元组。
- `LP_REDIRECT`（2）：**堆内只更新**（Heap-Only Tuple，HOT）转发桩。未改索引键且本页有空位时，新版本写入同一页并把原槽改为指向新槽号，外部 B+ 树索引保持旧 `ctid` 无需更新[^hot]。
- `LP_DEAD`（3）：元组字节已由页内剪枝回收，但索引中仍有指针指向该槽号，须等待 `VACUUM` 清理索引后才能安全复位为 `LP_UNUSED`[^layout][^vacuum]。

图上槽 #1 的 `lp_off = 8152`、`lp_len = 36`，而 `8152 + 36 = 8188` 距页尾还差 4 字节，因为 64 位平台 `MAXIMUM_ALIGNOF = 8` 要求元组起始地址 8 字节对齐：`MAXALIGN(36) = 40`、`8192 - 40 = 8152`；同理 `MAXALIGN(109) = 112`、`8152 - 112 = 8040`[^layout]。

```mermaid title="整理前后，同一槽号指向哪里" description="槽 #3 的元组移到页尾附近，索引仍通过原槽号找到它。槽 #2 要等旧索引项清除后才能复用。"
flowchart LR
 s1["槽 #1 · 8152"] -->|原位| a1["槽 #1 · 8152"]
 s2["槽 #2 · DEAD"] -->|清除索引项后| a2["槽 #2 · UNUSED"]
 s3["槽 #3 · 7960"] -->|紧缩| a3["槽 #3 · 8112"]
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

若无任何 `NULL`，`t_bits` **空值位图**省略，`23` 字节对齐后 `t_hoff = 24`。一旦出现 `NULL`，`HEAP_HASNULL` 置位并追加 `ceil(natts / 8)` 字节位图：1–8 列仍凑成 24 字节，但第 9 列触发 `23 + 2 = 25 -> 32` 字节跳跃，凭空多出 7 字节填充[^layout]。

更隐蔽的损耗是 **CPU 结构体对齐填充**。8 字节 `bigint`/`timestamptz` 须 8 字节对齐，4 字节 `integer` 须 4 字节对齐，2 字节 `smallint` 须 2 字节对齐。把固定宽列按对齐粒度降序声明，能消灭字段间的填充空洞：

```text
乱序声明（从 t_hoff=24 起）：
[flag:1B][pad:7B][big:8B][code:1B][pad:7B][amount:8B][small:2B] = 34B → MAXALIGN → 40B

按对齐降序重排（big, amount, small, flag, code）：
[big:8B][amount:8B][small:2B][flag:1B][code:1B] = 20B → MAXALIGN → 24B
```

仅仅重排表列顺序，一亿行就能省出 1.6 GB 磁盘、缓冲池和 WAL 流量[^layout]。短字符串 `'pending'`（7 字节）走 1 字节短 `varlena` 头且 1 字节对齐无需前置填充，因此实验里订单 907 为 `24 + 4 (int4) + 8 ('pending') = 36` 字节，与实测 `lp_len = 36` 完全吻合[^layout]。

对比 MySQL 8.4 InnoDB `DYNAMIC` 行格式：行首逆序存放变长列长度列表和空值位图，紧随 5 字节记录头与隐藏的 `DB_TRX_ID`（6 B）、`DB_ROLL_PTR`（7 B），旧行版本则剥离至 Undo 日志而非堆内追加[^innodb-row]。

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

FSM 只提供**并发提示，不作空间预留锁**。不同写入者采用轮转指针分散落点；若两个后端同时被导往同一堆页且前者先填满页面，后者拿到页内容锁复查发现不足后，会把实际看到的可用字节数传给 FSM，按档位更新提示，再寻找另一页或扩展文件；该页仍可能装得下较小的元组。FSM 更改不严格记页级 WAL，崩溃偏差由后续写入纠正或 `VACUUM` 顺带修复[^fsm]。

### TOAST 阈值、四种策略与块外切片

堆元组不能跨页。当行大小超过 `TOAST_TUPLE_THRESHOLD`（约 2 KiB）时，**超大属性存储技术**（TOAST）按列策略压缩或剥离到关联表 `pg_toast.pg_toast_<oid>` 中，每切片最大 `TOAST_MAX_CHUNK_SIZE`（约 1996 字节，刚好 4 片装满 1 个 8 KiB 页），主表只留 18 字节外部指针[^toast]：

| TOAST 策略 | 页内压缩 | 移出主表 | 适用场景 |
| --- | :---: | :---: | --- |
| `PLAIN` | 否 | 否 | 固定长列（`int4`、`timestamp`） |
| `EXTENDED` | 是 | 是 | `text`/`jsonb`/`bytea` 默认：先压缩，仍超阈值则外存 |
| `EXTERNAL` | 否 | 是 | 已压缩二进制，或大文本频繁 `SUBSTRING` 随机切片免整体解压 |
| `MAIN` | 是 | 兜底允许 | 极力内联，只有压缩并移出其余列后仍塞不下整页才移出 |

不读 `note` 列的查询完全不碰 TOAST 表；更新非 TOAST 状态列时新版本直接复用原有 18 字节指针，无需重写大字段[^toast]。而若频繁局部修改大字段（如[半结构化 JSONB 文档](/posts/database-internals/denormalization-query-oriented-modeling/#jsonb半结构化文档与物理写放大)），每次改动仍会重分配切片产生写放大。InnoDB `DYNAMIC` 行格式则在超过半页（约 8 KiB）时将超长列剥离到 16 KiB 溢出页并在主行保留 20 字节指针，但主行位于聚簇主键树而非无序堆槽[^innodb-row]。

## 缓冲池管理、替换策略与写回边界

### 帧表、描述符与三类并发保护

共享内存 `shared_buffers` 围绕分片散列映射表（将 `BufferTag = (spcOid, dbOid, relNumber, forkNum, blockNum)` 映射到帧号，默认 128 个 `BufMappingLock` 分区减少锁争抢）与帧描述符 `BufferDesc` 数组运转[^buffers]。描述符用原子状态字打包 `pin` 计数、`usage_count`、脏页位 `BM_DIRTY`、有效位 `BM_VALID` 与 `BM_IO_IN_PROGRESS`，并附带保护页内字节读写的轻量级读写锁 `content_lock`[^buffers]。

若两后端同时未命中同一块冷页，胜出者置 `BM_IO_IN_PROGRESS` 并发起读取，落后者在 I/O 锁上等待至 `BM_VALID` 置位，避免重复读或读入半页[^buffers]。

```mermaid title="请求数据页时，何时需要先刷 WAL" description="命中时固定已有帧。未命中时选取可替换帧；若旧页为脏页，先保证 WAL 已持久化至该页的 pd_lsn，再写回旧页。目标块就绪后才加内容锁。"
flowchart TB
 map{"BufferTag 命中？"}
 map -->|是| pin["固定已有帧"]
 map -->|否| frame["选取并固定替换帧"]
 frame --> dirty{"旧页为脏页？"}
 dirty -->|是| wal["检查 flushed LSN<br/>不足则刷到 pd_lsn"]
 wal --> write["写回旧页"]
 write --> read["读入目标块"]
 dirty -->|否| read
 pin --> lock["加内容锁"]
 read --> lock
 class map,dirty state
 class wal,write resource
 class lock result
```

务必分清内存固定、页内容闩锁与事务锁三层契约[^buffers]：

| 保护对象 | 持续范围与粒度 | 持有期间允许什么 | 何时释放 |
| --- | --- | --- | --- |
| 缓冲帧 `pin` | 帧生命周期；单次访问或游标停留 | 并发读写同一页，但禁止将该帧淘汰改作他用 | 不再引用该页时 |
| 页内容闩锁 `content_lock` | 单个 8 KiB 页；微秒级页内结构访问 | `Share` 并发读；`Exclusive` 互斥修改槽位与字节 | 单次页内操作完毕立即释放 |
| 事务行/表锁 | 逻辑行版本或表；至事务结束 | 按隔离级别控制并发冲突读写 | 事务提交/回滚时（见[多粒度封锁](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)） |

### Sequential Flooding、Clock-Sweep 与环形策略

池满时淘汰什么？经典 **LRU** 全局链表不仅在每次命中时都会引发并发指针争抢，还会遭遇**顺序泛洪**（Sequential Flooding）——一次性大表扫描把只用一遍的冷页不停压进队首，迅速把热工作集全部踢出缓存[^lru-k][^buffers]。

工程界提出两条抗扫描污染方案：

1. **LRU-K 与中点插入**：**LRU-K**（如 LRU-2）记录最近 $K$ 次访问时间，仅读一次的冷页在出现第二次命中前优先被淘汰[^lru-k]。InnoDB 采用**中点插入**（midpoint insertion）：新页先入老生代（占 3/8）头部，熬过时间窗口 `innodb_old_blocks_time` 后再被访问才晋升新生代[^innodb-bp]。
2. **PostgreSQL Clock-Sweep 与环形策略**：正常命中只原子递增 `usage_count`（上限 `5`），淘汰时时钟指针扫描帧数组，跳过 `pin > 0` 的帧并把 `usage_count > 0` 减一放行，找到 `pin == 0` 且 `usage_count == 0` 的牺牲者[^buffers]。当冷扫描规模小于池容量时，热页靠高 `usage_count` 幸存；可一旦冷扫页数远超缓冲池容量，时钟多转几圈依然会清空计数。因此 PostgreSQL 对大批量流式操作启用**环形缓冲策略**（Buffer Access Strategies）[^buffers][^pg-vacuum-limit]：
   - `BAS_BULKREAD`（顺序扫超过 `shared_buffers / 4`）：只申领 256 KiB（32 帧）小环循环覆写（若扫中原本在池内的热页则直接命中而不拉入环内）；
   - `BAS_BULKWRITE`（`COPY IN`、`CREATE TABLE AS`）：使用 16 MiB 环形缓冲；
   - `BAS_VACUUM`：使用受 `vacuum_buffer_usage_limit` 限制的环形缓冲（PostgreSQL 18 默认 2 MB，且不超过 `shared_buffers` 的 1/8）。

### 脏页写回、STEAL/NO-FORCE 与 WAL 边界

在缓冲策略矩阵上，现代数据库普遍采用 **`STEAL / NO-FORCE`** 组合[^aries]：允许内存吃紧时把未提交事务改脏的页提前写回磁盘（`STEAL`，要求多版本清理或 Undo 回滚能力），同时提交时不强迫将所有脏数据页刷盘（`NO-FORCE`，要求重做 WAL 保障持久）。在此模式下，引擎必须死守**日志先行规则**（WAL-Before-Data）：任何脏数据页写回操作系统前，必须确保其 `pd_lsn` 之前的 WAL 记录已 `fsync` 落盘[^wal][^buffers]。

写回由三条路径承担：前台后端在找不到干净牺牲帧时被迫自己刷脏页（推高延迟）、`bgwriter` 后台写进程在时钟指针前方平滑预洗脏页、以及 `checkpointer` 在检查点窗口平滑刷盘。至于[模糊检查点与防页撕裂的整页镜像](/posts/database-internals/wal-aries-crash-recovery/#模糊检查点与页撕裂防护)，将在第八篇展开。此外要注意 `EXPLAIN (ANALYZE, BUFFERS)` 中 `shared hit` 命中用户态共享池，`shared read` 仅表示向内核发起读取——块仍可能来自操作系统页缓存，不能直接等同于物理 SSD 读取[^explain][^pg-memory]。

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

SELECT relblocknumber, isdirty
FROM pg_buffercache
WHERE reldatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND reltablespace = (SELECT dattablespace FROM pg_database WHERE datname = current_database())
  AND relfilenode = pg_relation_filenode('page_orders')
  AND relforknumber = 0;
ROLLBACK;
```

PostgreSQL 18.6（8 KiB 块、`shared_buffers=128MB`、无其他并发会话）实测记录如下[^inspect][^cache]：

- 907 与 908 分别位于 `ctid=(0,1)` 和 `(0,2)`；`page_header` 返回 `lower=32, upper=8040, special=8192, pagesize=8192`，两条行指针与字节位置恰好对应前文页图。
- 两次 `EXPLAIN` 均走 `Tid Scan`，且**第一次点读就已经打印 `Buffers: shared hit=1`**（插入时第 0 块已进入共享池）；最后 `pg_buffercache` 采到 `relblocknumber=0, isdirty=t`，证明采样瞬间页仍在池中且尚未刷盘（若后台正好写回则读到 `f`，且 `pg_buffercache` 不是一致快照）。

若想在独立测试表继续观察 TOAST 行外存储与删除后的行指针变化，可在自动提交会话中运行下方探索 SQL（`VACUUM` 不能位于事务块内，用完后 `DROP TABLE` 清理；块 0 保留另一条活元组；删除后是否观察到 normal、dead 或 unused 取决于修剪、索引清理和行指针是否仍保留）：

```sql title="toast_and_dead_slot_explore.sql"
CREATE EXTENSION IF NOT EXISTS pageinspect;
CREATE TABLE toast_orders (id int, note text);
INSERT INTO toast_orders
SELECT 909, string_agg(md5(i::text), '') FROM generate_series(1, 95) AS i;

SELECT relname, pg_relation_size(oid) AS main_bytes, reltoastrelid::regclass AS toast_rel
FROM pg_class WHERE relname = 'toast_orders';
-- Inspect the external TOAST pointer length in the main heap page:
SELECT lp, lp_len, t_hoff, t_infomask FROM heap_page_items(get_raw_page('toast_orders', 0));

-- Keep a live tuple on block 0 so VACUUM cannot truncate the entire heap.
INSERT INTO toast_orders VALUES (910, 'keep');
DELETE FROM toast_orders WHERE id = 909;
SELECT count(*) FROM toast_orders;
SELECT lp, lp_flags, lp_off, lp_len FROM heap_page_items(get_raw_page('toast_orders', 0));
VACUUM toast_orders;
SELECT lp, lp_flags, lp_off, lp_len FROM heap_page_items(get_raw_page('toast_orders', 0));
DROP TABLE toast_orders;
```

### 实验二：缓冲池替换策略与顺序泛洪模拟

保存下方脚本为 `buffer_pool_sim.py`，用 `python3 buffer_pool_sim.py` 运行。实验在 64 帧池中预热 40 个热页（标脏页 1–5，并在扫描期间持续固定页 0 的 `pin`），再分别注入 45 页中等冷扫与 200 页巨型冷扫，验证 `LRU`、`Clock-Sweep` 与 `Clock-Sweep + Ring` 的命中保卫战与全固定异常保护：

```python title="buffer_pool_sim.py"
from collections import deque
from dataclasses import dataclass


@dataclass
class Frame:
    page_id: int | None = None
    pin_count: int = 0
    usage_count: int = 0
    dirty: bool = False


class BufferPool:
    def __init__(self, capacity: int, policy: str, ring_size: int = 16) -> None:
        self.capacity = capacity
        self.policy = policy
        self.frames = [Frame() for _ in range(capacity)]
        self.page_table: dict[int, int] = {}
        self.lru_order: deque[int] = deque()
        self.clock_hand = 0
        self.ring_frames: list[int] = []
        self.ring_cursor = 0
        self.ring_size = ring_size
        self.hits = 0
        self.misses = 0
        self.dirty_evictions = 0

    def _evict_lru(self) -> int:
        for _ in range(len(self.lru_order)):
            fid = self.lru_order.popleft()
            if self.frames[fid].pin_count == 0:
                return fid
            self.lru_order.append(fid)
        raise RuntimeError("all frames are pinned")

    def _evict_clock(self) -> int:
        for _ in range(self.capacity * 7):
            fid = self.clock_hand
            self.clock_hand = (self.clock_hand + 1) % self.capacity
            frame = self.frames[fid]
            if frame.pin_count > 0:
                continue
            if frame.usage_count > 0:
                frame.usage_count -= 1
                continue
            return fid
        raise RuntimeError("all frames are pinned")

    def _choose_victim(self, is_seq_scan: bool) -> int:
        for fid, frame in enumerate(self.frames):
            if frame.page_id is None:
                if is_seq_scan and self.policy == "clock_ring" and len(self.ring_frames) < self.ring_size:
                    self.ring_frames.append(fid)
                return fid

        if is_seq_scan and self.policy == "clock_ring":
            if len(self.ring_frames) < self.ring_size:
                fid = self._evict_clock()
                if fid not in self.ring_frames:
                    self.ring_frames.append(fid)
                return fid
            for _ in range(len(self.ring_frames)):
                fid = self.ring_frames[self.ring_cursor]
                self.ring_cursor = (self.ring_cursor + 1) % len(self.ring_frames)
                if self.frames[fid].pin_count == 0:
                    return fid
            return self._evict_clock()

        return self._evict_lru() if self.policy == "lru" else self._evict_clock()

    def pin(self, page_id: int, *, write: bool = False, is_seq_scan: bool = False) -> int:
        if page_id in self.page_table:
            self.hits += 1
            fid = self.page_table[page_id]
            frame = self.frames[fid]
            frame.pin_count += 1
            if not is_seq_scan:
                frame.usage_count = min(frame.usage_count + 1, 5)
            if write:
                frame.dirty = True
            if self.policy == "lru":
                self.lru_order.remove(fid)
                self.lru_order.append(fid)
            return fid

        self.misses += 1
        fid = self._choose_victim(is_seq_scan)
        victim = self.frames[fid]
        if victim.page_id is not None:
            if victim.dirty:
                self.dirty_evictions += 1
            del self.page_table[victim.page_id]
            if self.policy == "lru" and fid in self.lru_order:
                self.lru_order.remove(fid)

        victim.page_id = page_id
        victim.pin_count = 1
        victim.usage_count = 1
        victim.dirty = write
        self.page_table[page_id] = fid
        if self.policy == "lru":
            self.lru_order.append(fid)
        return fid

    def unpin(self, page_id: int) -> None:
        fid = self.page_table[page_id]
        assert self.frames[fid].pin_count > 0
        self.frames[fid].pin_count -= 1


def run_workload(policy: str, scan_pages: int) -> tuple[int, int, int, int]:
    pool = BufferPool(capacity=64, policy=policy, ring_size=16)
    for _ in range(4):
        for pid in range(40):
            pool.pin(pid, write=(1 <= pid <= 5))
            pool.unpin(pid)

    pinned_fid = pool.pin(0)
    for pid in range(1000, 1000 + scan_pages):
        pool.pin(pid, is_seq_scan=True)
        pool.unpin(pid)
    assert pool.frames[pinned_fid].page_id == 0
    pool.unpin(0)

    hits_before, misses_before = pool.hits, pool.misses
    for pid in range(40):
        pool.pin(pid)
        pool.unpin(pid)
    return pool.hits - hits_before, pool.misses - misses_before, pool.misses, pool.dirty_evictions


for scan_pages in (45, 200):
    print(f"=== Sequential scan interference: {scan_pages} cold pages (pool=64, hot=40) ===")
    for name in ("lru", "clock_sweep", "clock_ring"):
        hot_hits, hot_misses, total_reads, dirty_evicts = run_workload(name, scan_pages)
        print(f"{name:12s} | hot_hits={hot_hits:2d}/40 | hot_misses={hot_misses:2d} | total_reads={total_reads:3d} | dirty_evictions={dirty_evicts}")

tiny = BufferPool(capacity=2, policy="clock_sweep")
tiny.pin(10)
tiny.pin(20)
try:
    tiny.pin(30)
except RuntimeError as exc:
    print("pin_guard:", exc)
```

运行结果可用来比较三种策略在相同访问序列下的命中情况。

```text
=== Sequential scan interference: 45 cold pages (pool=64, hot=40) ===
lru          | hot_hits= 1/40 | hot_misses=39 | total_reads=124 | dirty_evictions=5
clock_sweep  | hot_hits=40/40 | hot_misses= 0 | total_reads= 85 | dirty_evictions=0
clock_ring   | hot_hits=40/40 | hot_misses= 0 | total_reads= 85 | dirty_evictions=0
=== Sequential scan interference: 200 cold pages (pool=64, hot=40) ===
lru          | hot_hits= 1/40 | hot_misses=39 | total_reads=279 | dirty_evictions=5
clock_sweep  | hot_hits= 1/40 | hot_misses=39 | total_reads=279 | dirty_evictions=5
clock_ring   | hot_hits=40/40 | hot_misses= 0 | total_reads=240 | dirty_evictions=0
pin_guard: all frames are pinned
```

结果清楚呈现了两层防线：面对 45 页中等扫描，`Clock-Sweep` 凭热页积攒的 `usage_count=4` 完好保住全部 40 个热页且未触发热脏页写回，而 `LRU` 仅保住持 `pin` 的页 0；面对超过池容量的 200 页巨型扫描，`Clock-Sweep` 也被扫空计数退化成 1/40，只有加上 `clock_ring` 把冷扫描关进 16 帧环形区才能实现 40/40 免疫泛洪。

:::tip[模拟边界]
本程序隔离验证替换与 `pin` 不变量，未模拟并发 `BufMappingLock` 争用、磁盘传输耗时及后台 `bgwriter` 清洗；实际调优仍须结合 `shared_buffers`、操作系统页缓存与[检查点写回预算](/posts/database-internals/wal-aries-crash-recovery/#模糊检查点与页撕裂防护)。
:::

## 总结

- 块设备延迟与 FTL 擦除特性使固定大小页成为存储与缓存基石；NSM 适合整行 OLTP 读写，DSM 与 PAX 配合 RLE/字典/差分编码和延迟物化更擅长少数列分析聚合。
- PostgreSQL 堆页用槽位间接层实现页内碎片紧缩而不改外部 `ctid`，23 字节 `HeapTupleHeaderData` 承载可见性与版本链，按对齐要求调整定长列次序可减少部分填充，收益取决于列类型和空值布局。
- 堆文件以 1 GiB 分段、三层 32 字节量化 FSM 最大树以及 2 KiB 阈值的 TOAST 外存支撑动态写入与大字段；FSM 仅作并发提示而不预留锁定空间。
- 缓冲池区分帧固定（`pin`）、页内容闩锁（`content_lock`）与事务锁，借 `Clock-Sweep` 和环形策略防扫描泛洪，并在 `STEAL / NO-FORCE` 下严格执行 WAL-Before-Data。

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
[^hot]: [PostgreSQL 18, Heap-Only Tuple (HOT) README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/README.HOT)——解释页内 `LP_REDIRECT` 转发如何避免非索引列更新重写索引。
[^vacuum]: [PostgreSQL 18, Routine Vacuuming](https://www.postgresql.org/docs/18/routine-vacuuming.html)——描述页面剪枝留下 `LP_DEAD` 并在索引清理后释放复用的约束。
[^innodb-page]: [MySQL 8.4, InnoDB Disk I/O and File Space Management](https://dev.mysql.com/doc/refman/8.4/en/innodb-disk-management.html)——定义 InnoDB 默认 16 KiB 页与表空间管理。
[^innodb-row]: [MySQL 8.4, InnoDB Row Formats](https://dev.mysql.com/doc/refman/8.4/en/innodb-row-format.html) 与 [Clustered and Secondary Indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html)——对照 `DYNAMIC` 行格式、隐藏事务/回滚字段与溢出页策略。
[^innodb-io]: [MySQL 8.4, Configuring InnoDB I/O](https://dev.mysql.com/doc/refman/8.4/en/innodb-parameters.html#sysvar_innodb_flush_method) 与 [Buffer Pool Configuration](https://dev.mysql.com/doc/refman/8.4/en/innodb-buffer-pool.html)——说明 `O_DIRECT` 规避双重缓冲及 InnoDB 内存比例配置习惯。
[^innodb-bp]: [MySQL 8.4, Making the Buffer Pool Scan Resistant](https://dev.mysql.com/doc/refman/8.4/en/innodb-performance-midpoint_insertion.html)——说明老生代中点插入与 `innodb_old_blocks_time` 防扫描污染。
[^pg-storage]: [PostgreSQL 18, Database Physical Storage](https://www.postgresql.org/docs/18/storage-file-layout.html)——说明 1 GiB 分段文件与 Main/FSM/VM/Init 四个文件分支。
[^fsm]: [PostgreSQL 18, Free Space Map](https://www.postgresql.org/docs/18/storage-fsm.html) 与 [FSM README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/freespace/README)——说明 32 字节向下量化、三层最大树页与非锁并发提示语义。
[^vm]: [PostgreSQL 18, Visibility Map](https://www.postgresql.org/docs/18/storage-vm.html)——定义 `_vm` 每页两比特标记及对仅索引扫描与清理的加速作用。
[^toast]: [PostgreSQL 18, TOAST](https://www.postgresql.org/docs/18/storage-toast.html) 与 [`ALTER TABLE`](https://www.postgresql.org/docs/18/sql-altertable.html)——定义约 2 KiB 触发阈值、约 2000 B 切片上限及四种存储策略。
[^buffers]: [PostgreSQL 18, Buffer Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/buffer/README)——详述分片哈希表、`pin` 与 `content_lock` 分工、`Clock-Sweep`、环形缓冲、WAL-Before-Data 与 `bgwriter`。
[^pg-vacuum-limit]: [PostgreSQL 18, `vacuum_buffer_usage_limit`](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-VACUUM-BUFFER-USAGE-LIMIT) 与 [`shared_buffers`](https://www.postgresql.org/docs/18/runtime-config-resource.html#RUNTIME-CONFIG-RESOURCE-MEMORY)——确认 `vacuum_buffer_usage_limit` 默认 2 MB（不超过 `shared_buffers` 1/8）与 25% 内存推荐起点。
[^pg-memory]: [PostgreSQL 18, Resource Consumption](https://www.postgresql.org/docs/18/runtime-config-resource.html) 与 [Reliable Writes](https://www.postgresql.org/docs/18/wal-reliability.html)——阐明共享缓冲池与 OS 页缓存的层级及 `fsync` 落盘边界。
[^lru-k]: Elizabeth J. O'Neil et al., [The LRU-K Page Replacement Algorithm (SIGMOD 1993)](https://doi.org/10.1145/170035.170081)——以最近 $K$ 次访问距离抵御一次性顺序扫描污染。
[^aries]: C. Mohan et al., [ARIES (TODS 1992)](https://doi.org/10.1145/128765.128770)——确立 `STEAL / NO-FORCE` 缓冲策略与日志恢复的对应契约。
[^wal]: [PostgreSQL 18, Write-Ahead Logging](https://www.postgresql.org/docs/18/wal-intro.html) 与 [`synchronous_commit`](https://www.postgresql.org/docs/18/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)——界定提交时刷写日志而非强刷数据页的持久性边界。
[^explain]: [PostgreSQL 18, EXPLAIN](https://www.postgresql.org/docs/18/sql-explain.html)——定义 `BUFFERS` 中的 `shared hit` 与 `shared read`。
[^inspect]: [PostgreSQL 18, pageinspect](https://www.postgresql.org/docs/18/pageinspect.html)——提供只读检查物理页头与槽指针的函数接口。
[^cache]: [PostgreSQL 18, pg_buffercache](https://www.postgresql.org/docs/18/pgbuffercache.html)——说明实时缓冲帧检查视图的非一致采样特性。
