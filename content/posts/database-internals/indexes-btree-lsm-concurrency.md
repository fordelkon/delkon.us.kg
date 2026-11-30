---
title: "数据库内核（四）：B+ 树、LSM 树与索引并发"
description: "比较有序树、哈希与聚簇索引，推导 B+ 树扇出、前缀截断与 B-link 右链，拆解 LSM 树 SSTable、布隆过滤器与放大模型，并以 PG 覆盖索引、RocksDB 合并与 Python 模拟器实测验证。"
publishDate: "2027-01-09T12:00:00+08:00"
tags: ["database", "python", "cpp"]
---

租户 7 要查第 40000 到 41000 分钟之间的订单与金额。上一篇[《数据库内核（三）：数据页、堆文件与缓冲池》](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)把单行记录存进了无序堆页；不建索引时，找这十笔订单就得顺着[堆文件分支](/posts/database-internals/storage-pages-tuples-heap-files/#堆文件组织空闲空间与-toast)从头扫到尾。建了索引之后，问题分成三条工程路线：沿 B+ 树定位时撞上并发页分裂去哪找新页？把金额塞进索引能否彻底绕开堆表？如果每秒写入几十万笔状态变更，把随机改页换成顺序追加的 LSM 树，读取和磁盘空间又会付出什么代价？

## 索引组织分类与访问路径选择

### 有序索引、哈希索引与稀疏/稠密索引

索引拿额外写入与空间成本换取读取定位捷径，最基础的索引分为**有序索引**（ordered index）与**哈希索引**（hash index）[^index-design]：

- **稀疏索引 vs 稠密索引**：如果底层数据文件自身按搜索键物理排好序，只需为每个数据页首个键记一条入口，这叫**稀疏索引**（sparse index）。一旦底层是无序堆表，同页键值散乱，只记页首键会漏项，必须为每条记录或搜索键建立入口，即**稠密索引**（dense index）[^index-design]。
- **静态哈希 vs 可扩展哈希**：**静态哈希**（static hashing）将等值键映射到固定桶数，平均 $O(1)$ 点查，但桶满溢出拖出长链表、扩容不得不全表重哈希。**可扩展哈希**（extendible hashing）在内存或少量页维护一张按全局深度 $d$ 位前缀索引的桶目录：某桶溢出且局部深度 $d_{\text{local}} = d$ 时仅将目录指针数组倍增，不必搬迁移交其余未满桶[^index-design]。

即便哈希索引理论点查层数少，通用关系数据库默认仍选 B+ 树家族：因为哈希打散了键的偏序关系，不支持 `minute >= 40000 AND minute < 41000` 区间扫描，不能免排序输出 `ORDER BY`，也不支持复合键前导列局部匹配[^index-types]。

### 聚簇索引、非聚簇索引与为什么 B+ 树胜过 B 树

索引与表数据页的物理耦合方式决定定位后还要走几跳：

- **聚簇索引**（clustered index）：数据行按索引键直接存放在叶子页里，例如 MySQL 8.4 InnoDB 的主键表——沿主键树到达叶子即取得整行字段，无需二次回表[^innodb]。
- **非聚簇 / 二级索引**（non-clustered / secondary index）：叶子只存键与行引用，缺少列须**回表**。PostgreSQL 普通堆表的 B+ 树全是非聚簇的，主键也只是存 `(key, ctid)` 的唯一索引[^index-types]。而在 InnoDB 中，二级索引叶子存的是**主键值**而非物理槽号——这让主键页分裂搬动行时二级索引不必跟着改地址，代价是长主键（如 UUID）会撑胖所有二级索引，且二级回表需要再走一遍主键 B+ 树[^innodb]。

为什么现代磁盘引擎普遍选 **B+ 树**（B+ tree）而非经典 **B 树**（内部节点也存放记录载荷）？核心原因有两条[^btree][^index-design]：

1. **内部节点不存载荷，最大化扇出**：B+ 树内部页只留分隔键与子页指针，同样 8 KiB 页能容纳数百路分支，把亿级行压进 3–4 层；内部层极小，容易长期驻留[共享缓冲池](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)。
2. **叶层包含全集且同层链表相连**：区间查询只需从根下行定位起点一次，随后沿叶链向右横扫即可。

| 索引组织 | 点查路径 | 范围扫描与排序 | 二级索引引用内容 | 写入维护重点 |
| --- | --- | --- | --- | --- |
| 堆表 + 非聚簇 B+ 树（PG） | 根到叶取 `ctid` + 1 次堆读 | 叶链连续，回表堆页可能随机散落 | 6 B 物理 `ctid` | 插入不搬移他行；非 HOT 更新会令全套索引追加新 `ctid`[^hot] |
| 聚簇主键 + 二级树（InnoDB） | 主键树直达叶子取整行 | 主键区间极快，局部性极佳 | 变长主键值 | 主键页分裂可能搬行，二级回表需再走一次主键树[^innodb] |
| 哈希索引 | 算哈希桶 $O(1)$ | 不支持区间与排序 | 视底层存储（`ctid` 或主键） | 仅适配等值条件，适用面窄[^index-types] |

## B+ 树结构、分裂合并与物理设计

### 扇出、树高推导与增删分裂策略

在 PostgreSQL 18 的 8 KiB（8192 B）`nbtree` 页里扣除 24 B `PageHeaderData` 和页尾 16 B `BTPageOpaqueData`，净可用 8152 B[^nbtree]。设键为 8 B `BIGINT`：内部导航项含 8 B `IndexTupleData` 头 + 8 B 键 + 4 B 行指针共 20 B。

- 100% 满页上限：$\lfloor 8152 / 20 \rfloor = 407$ 路分支。
- 扇出估算：假设随机插入后的内部页平均使用 69.3% 的槽位，则有效扇出 $F \approx 407 \times 0.693 \approx 282$。这个填充率是本例的输入假设；实际值随分裂策略、键分布和装载方式变化。Yao 对随机插入的 2–3 树作过专门分析[^yao]。

$$
\text{3 层可寻址叶页} \approx F^2 \approx 79{,}524 \text{ 页}\ (\approx 621.3\text{ MiB}), \quad \text{4 层} \approx F^3 \approx 2.24 \times 10^7 \text{ 页}\ (\approx 171.1\text{ GiB})
$$

相反，**批量加载**（bulk loading）对已排序数据自底向上建树（PostgreSQL 默认 `fillfactor = 90`），无需中途分裂即可把页填到 90% 以上，体积明显小于先建索引再乱序插入[^btree]。

页满或稀疏时，叶层与内部层的操作规则迥异[^index-design]：

- **叶子分裂采用“上抄”**（copy-up）：拆为 $L$ 与 $R$ 时所有真实键必须留存叶层，将 $R$ 最小键复制一份连同右指针写进父页。
- **内部分裂采用“上推”**（push-up）：内部路标只作路由，把中位分隔键直接抽推上交父页，不在原内部页保留副本。
- **删除的重分配与合并**（redistribute vs merge）：教材规定半满以下向兄弟借项或合并；但生产库通常延迟合并。

:::tip[为什么 PostgreSQL 删除行不立即触发半满合并]
如果删除一笔订单就把不到半满的叶页合并、再插一笔又分裂，边界负载会产生严重的页抖动与上层加锁阻塞。PostgreSQL `nbtree` 在 `DELETE` 时只标记可见性，不立刻回收半满页；仅当整页彻底清空且确认没有任何并发读游标停留在旧地址时，才由 `VACUUM` 结合并发安全协议把整个空页摘除[^nbtree]。
:::

### 物理布局优化：后缀截断、去重与复合索引

1. **后缀截断**（suffix truncation）：PostgreSQL 12+ 的 `_bt_truncate` 在内部页只保留区分左右子树的最短前缀（并剥去 `INCLUDE` 载荷），并在分裂容差内挑选更短分隔点，成倍拉高变长键内部扇出[^nbtree]。
2. **叶项倒排去重**（posting-list deduplication）：PostgreSQL 13+ 将 `tenant_id` 等重复键合并为单份键加有序 `ctid` 列表，大幅缩小低基数单列索引体积[^nbtree]。
3. **复合索引、范围截断与跳跃扫描**：`(tenant, minute)` 先按租户聚合再按分钟排序。反过来 `(minute, tenant)` 中 `minute >= 40000 AND minute < 41000` 范围条件会截断后续列 `tenant = 7` 的精确定位（但后导列仍可在叶层作过滤）。PostgreSQL 18 在 `nbtree` 正式支持**跳跃扫描**（Skip Scan）：当前导列基数较低时，即使条件省略前导列，引擎也能依次跳过不同前导值并对后导列精确探测[^multi]。

```sql
CREATE INDEX ix_cover ON ix_orders (tenant, minute) INCLUDE (amount);
```

用 `INCLUDE (amount)` 把金额附加到叶层非键载荷，不改变排序且免于撑宽内部导航项。但**PostgreSQL 索引叶项不存 MVCC 版本号**，因此 `Index Only Scan` 仍须查询[可见性映射（Visibility Map）](/posts/database-internals/storage-pages-tuples-heap-files/#堆文件组织空闲空间与-toast)的 `all-visible` 位：已置位才实现零回表（`Heap Fetches: 0`）；未置位的新写页仍须逐一访问堆页核对事务可见性[^cover]。

### 索引并发控制：B-link 与闩锁耦合

保护并发树结构不变形使用的是微秒级内存**页内容闩锁**（latch），绝不能与持续至提交的逻辑**事务锁**（lock）混为一谈[^buffers][^crab]。

#### 传统闩锁耦合与安全节点规则

教材用**闩锁耦合**（Latch Crabbing）保证向下搜索不踩空[^crab]：

- **查找**（Search）：加父 `S` 锁 → 加子 `S` 锁 → 放父 `S` 锁。
- **悲观插入/删除**：从根起加 `X` 锁向下，仅当子页是**安全节点**（插入未满、删除高于半满，保证不向上传播分裂/合并）时才释放上方祖先 `X` 锁。
- **乐观闩锁耦合**：由于分裂极少发生，修改者先全程持 `S` 锁下行、仅在叶页换取 `X` 锁；只有真撞上满页分裂才放锁退回全程 `X` 锁重跑，解除了根页串行瓶颈[^crab]。

#### PostgreSQL B-link 树：High Key、右链与扫描游标

PostgreSQL `nbtree` 采用 Lehman–Yao **B-link 树**架构，进一步彻底免除读者下行的双页耦合[^nbtree][^blink]：

1. 每个非最右页维护同层**右链**（right-link `btpo_next`）和**高键**（high key，本页键值严格上界）。
2. 分裂自底向上两阶段发布：写者先同锁左页 $L$ 与新右页 $R$，搬移半页数据并更新 $L.\text{high\_key}$ 与 $L.\text{right\_link} = R$，**立即释放叶子锁**后再向父节点补插 `(split_key, R)`。
3. **读者无耦合右移纠偏**：读者一次只持一页 `S` 锁；若沿过时父指针落到 $L$ 并发现检索键 `40907 > high_key(40407)`，直接顺 `right_link` 前往 $R$ 补齐，无需回退重试。

```mermaid title="分裂后按右链找到键 40907" description="父页尚未登记新右页 R，查找先落到左页 L。目标键 40907 大于 L 的 high_key 40407，读者沿已发布的右链前进一次即可命中。"
flowchart TB
 parent["父页 · 查找 40907"] -->|旧下行指针| left["左页 L<br/>40007 … 40407"]
 left -->|40907 超过 high_key| link["读取 L.right_link"]
 link --> right["右页 R<br/>40507 … 40907"]
 class parent actor
 class left,right resource
 class link state
```

同时，前向范围扫描要防另一类并发重读：若游标读完 $L$ 放锁后，写者才把 $L$ 的后半段拆进 $R$，游标若放锁后再回头读 $L$ 的新右链就会重复吐出刚才看过的条目。因此扫描游标必须在**持有 $L$ 的 `S` 锁读取匹配项的同一时刻，就记住当时的 `right_link`**，避免读进刚搬走的数据[^nbtree]。

## LSM 树、SSTable 与布隆过滤器

B+ 树随机改页易触发[SSD 闪存转换层垃圾回收与页写放大](/posts/database-internals/storage-pages-tuples-heap-files/#为什么按页访问存储介质与行列布局)。**日志结构合并树**（LSM tree）把增删改统统变成带版本号的顺序追加，先写内存再批量刷盘[^lsm-paper][^overview]。

### 写入路径、MemTable 与 InternalKey 编码

以 RocksDB 9.10 为例，每次 `Put`/`Delete` 先追加 WAL 日志（`WriteOptions::sync` 决定是否每次强制 `fsync`），同时写入基于并发**跳表**（SkipList）的活跃 **MemTable**[^overview][^wal]。内部排序键编码为 **`InternalKey = (user_key, seqno_desc, value_type)`**——全局递增序列号 `seqno` 按**降序**排列，使最新版永远排在老版之前；`Delete` 也必须作为一条更高 `seqno` 的**墓碑**（tombstone）写入，才能遮蔽底层旧文件中的历史记录[^overview][^snapshot]。

活跃 MemTable 写满 `write_buffer_size`（默认 64 MiB）后冻结为只读 **Immutable MemTable**，由后台刷盘成 L0 **SSTable** 并通过 `MANIFEST` 日志原子发布新的文件集合视图 `VersionSet`[^overview][^compact]。

### SSTable 物理块格式：前缀压缩与重启点

RocksDB `BlockBasedTable` 文件按固定职责切块[^block-format]：

- **数据块**（Data Blocks）：有序存放键值对并开启**前缀压缩**（只存与前键共享前缀长度及后缀），每隔 `block_restart_interval`（默认 16）条插一个存完整键的**重启点**（restart point），支持块内先二分定位重启点再线性扫；
- **索引块**（Index Block）：存每块分界键与 `(offset, size)` 句柄；
- **过滤块**（Filter Block）：存整块位过滤结构；
- **MetaIndex 与 Footer**：固定大小 Footer 位于文件尾，指向元索引与索引入口。

### 布隆过滤器数学、变体与范围查询归并

读缺失键时，**布隆过滤器**（Bloom filter）用 $m$ 比特数组与 $k$ 个均匀独立哈希快速否决不可能包含该键的 SSTable[^bloom]。插入 $n$ 个不同键后某位仍为 $0$ 的概率约 $e^{-kn/m}$，缺失键触发假阳性的概率近似为：

$$
\varepsilon \approx \left(1 - e^{-kn/m}\right)^k
$$

令 $e^{-kn/m} = 1/2$ 取最值，得最优哈希次数 $k^* = \frac{m}{n}\ln 2 \approx 0.693\frac{m}{n}$；由此反解给定误判率 $\varepsilon$ 所需的**每键比特数**：

$$
\frac{m}{n} \approx \frac{\ln(1/\varepsilon)}{(\ln 2)^2} \approx 1.44 \log_2\left(\frac{1}{\varepsilon}\right)
$$

在典型配置 $m/n = 10$ bits/key、$k = 7$ 时，$\varepsilon \approx 0.819\%$（每百万键仅约 1.25 MB 内存即可拦截逾 99% 无效探测）[^bloom]。由于擦除比特会误伤共享比特的其他合法键，经典布隆过滤器不支持删除；好在 SSTable 不可变，且墓碑键同样须加入过滤器以防跳过删除标记让旧值复活。针对前缀查询与内存瓶颈，RocksDB 还支持**前缀布隆过滤器**（Prefix Bloom，支持 `Seek(prefix)` 裁剪）、**分区过滤块**，以及通过线性方程求解在同等误判率下省约 **25%–30%** 空间的 **Ribbon Filter**（约 7 bits/key 逼近 10-bit Bloom 精度）[^bloom][^ribbon]。

通用范围扫描无法利用整键过滤器，只能先靠各文件 `[min_key, max_key]` 范围剪枝，再把 MemTable 与相交 SSTable 游标放进最小堆执行 **k 路归并**（`MergingIterator`），沿途合并重复 `user_key` 旧版本与范围墓碑（`DeleteRange`）[^overview][^compact]。

## 合并策略与读写空间放大权衡

### 分层合并与大小分层/通用合并机制

后台**合并**（compaction）读取若干有序文件归并去重后写回新文件，主流演化出两派策略[^compact]：

1. **分层合并**（Leveled Compaction，RocksDB 默认）：L0 文件范围相互重叠；$L_1 \dots L_k$ 层容量按倍数 $T$（典型 $T=10$）逐层放大，且**同层内文件键区间严格互不重叠**。$L_i$ 超限后挑文件与 $L_{i+1}$ 重叠区间一起归并重写。
2. **大小分层 / 通用合并**（Size-Tiered / Universal Compaction）：保留多段按新旧排序的有序段，攒够若干体量相近段或空间放大触及阈值时再整批并成更大段，大幅降低重写次数。

```mermaid title="LSM 的写入、分层合并与点查" description="写入经 WAL 和 MemTable 到达 L0，合并逐层下推版本。墓碑须保留到无更老值、也无快照依赖时。点查先查内存，再用范围和 Bloom 过滤器逐层排除文件。"
flowchart TB
 subgraph write["写入与合并"]
  w["写 WAL<br/>写 MemTable"] --> l0["刷为 L0<br/>键范围可重叠"]
  l0 --> l1["合并至 L1 及以下<br/>每层内范围互斥"]
  l1 --> drop["满足回收条件<br/>才丢弃墓碑"]
 end
 subgraph read["点查 · 找到即止"]
  q["查 MemTable"] --> r0["按新旧查 L0"]
  r0 --> rn["逐层定位文件<br/>范围与 Bloom 过滤"]
 end
 class w,q actor
 class l0,l1 resource
 class drop result
```

合并的正确性红线在**墓碑安全消除**：若最老层 S1 仍存有 `909=paid`，而中间层 S2、S3 合并时就擅自丢掉 `909=DEL`，后续查询穿透到 S1 就会令已删订单死而复生！物理清除墓碑必须同时确认**更深处再无任何旧版本且没有早于该墓碑的活跃快照**[^snapshot]。同时，一旦前台写入长期跑赢后台合并，L0 堆积或待合并字节触顶就会触发**写停顿**（Write Stalls），将写延迟背压传导回前台线程[^stalls]。

### 放大模型、B+ 树与 LSM 工程对照

设层数 $L \approx \lceil \log_T(N / M_0) \rceil$、容量倍增因子 $T$，结合 **RUM 猜想**，**写放大**（WA）、**读放大**（RA）和**空间放大**（SA）构成不可能同时全优的三角[^rum][^compact]：

| 存储策略 | 写放大 (WA) | 点查读放大（无过滤 / 有 Bloom） | 范围读放大 | 空间放大 (SA) 与峰值风险 |
| --- | --- | --- | --- | --- |
| 分层合并（Leveled） | $O(T \cdot L)$ | $O(L + \lvert\text{L0}\rvert)$ / 约 $O(1 + \varepsilon L)$ | $O(L + \lvert\text{L0}\rvert)$ 路归并 | 稳态 $1 + 1/T \approx 1.11\times$（$T=10$）；局部合并额外开销小 |
| 大小分层（Size-Tiered） | $O(L)$ | $O(T \cdot L)$ 段 / 约 $O(1 + \varepsilon T L)$ | $O(T \cdot L)$ 路归并 | 稳态可达 $2\times$；全量合并峰值新旧共存须留足 $\ge 2\times$ 空间 |
| 页式 B+ 树 | 冷叶改写呈页级放大 | 树高 $O(\log_F N)$ | 定位后单叶链顺序扫 | 前述 69.3% 填充假设下约 $1/0.693 \approx 1.44\times$，无全库双份峰值 |

Leveled 每下推一层要重抄约 $T$ 份下层数据（WA 较高），换来同层不重叠、极紧致空间和最少归并段；Size-Tiered 等同量级的段攒齐后才合并，写放大为 $O(L)$。代价是读取时可能要查更多段，全量合并时还要为新旧两份数据预留空间。两者与 B+ 树并非割裂，**$B^\varepsilon$-树**在每个内部节点分配 $B^{1-\varepsilon}$ 空间作消息缓冲：$\varepsilon=1$ 即即时原地更新的 B+ 树，$\varepsilon \to 0$ 则演变为延迟批处理下推的 LSM 树[^bepsilon]。

## 实验：PG 覆盖索引、RocksDB 合并与 Python 放大模拟

### 实验一：PostgreSQL 18.6 覆盖索引、可见性与写入 WAL

在一次性 PostgreSQL 测试库按序对比单列、复合与 `INCLUDE` 覆盖索引的读取行为（Part A），以及预建空索引后插入 10 万行的写入 WAL 与体积（Part B）[^cover][^explain]：

```sql title="btree_cover_and_wal.sql"
-- Part A: Read path comparison
SET enable_bitmapscan = off;
CREATE TABLE ix_orders (tenant int, minute int, amount int)
WITH (autovacuum_enabled = false);
INSERT INTO ix_orders
SELECT n % 100, n, 100 + n % 37 FROM generate_series(0, 99999) AS s(n);
ANALYZE ix_orders;

PREPARE win(int, int) AS
SELECT minute, amount FROM ix_orders
WHERE tenant = 7 AND minute >= $1 AND minute < $2 ORDER BY minute;

CREATE INDEX ix_tenant ON ix_orders (tenant);
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, COSTS OFF) EXECUTE win(40000, 41000);
SELECT pg_relation_size('ix_tenant') AS single_bytes;
DROP INDEX ix_tenant;

CREATE INDEX ix_plain ON ix_orders (tenant, minute);
SELECT pg_relation_size('ix_plain') AS composite_bytes;
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, COSTS OFF) EXECUTE win(40000, 41000);
DROP INDEX ix_plain;

CREATE INDEX ix_cover ON ix_orders (tenant, minute) INCLUDE (amount);
SELECT pg_relation_size('ix_cover') AS covering_bytes;
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, COSTS OFF) EXECUTE win(40000, 41000);
VACUUM ix_orders;
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, COSTS OFF) EXECUTE win(40000, 41000);
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, COSTS OFF) EXECUTE win(40000, 40100);
DEALLOCATE win;
RESET enable_bitmapscan;
DROP TABLE ix_orders;

-- Part B: Write maintenance WAL and resulting B-tree size
BEGIN;
CREATE TABLE single_orders (tenant int, minute int, amount int);
CREATE TABLE composite_orders (LIKE single_orders);
CREATE TABLE covering_orders (LIKE single_orders);
CREATE INDEX single_idx ON single_orders (tenant);
CREATE INDEX composite_idx ON composite_orders (tenant, minute);
CREATE INDEX covering_idx ON covering_orders (tenant, minute) INCLUDE (amount);

CREATE TEMP TABLE incoming AS
SELECT n % 100 AS tenant, n AS minute, 100 + n % 37 AS amount
FROM generate_series(0, 99999) AS g(n);

EXPLAIN (ANALYZE, WAL, BUFFERS, TIMING OFF) INSERT INTO single_orders SELECT * FROM incoming;
EXPLAIN (ANALYZE, WAL, BUFFERS, TIMING OFF) INSERT INTO composite_orders SELECT * FROM incoming;
EXPLAIN (ANALYZE, WAL, BUFFERS, TIMING OFF) INSERT INTO covering_orders SELECT * FROM incoming;

SELECT relname, pg_relation_size(oid) AS index_bytes
FROM pg_class
WHERE oid IN ('single_idx'::regclass, 'composite_idx'::regclass, 'covering_idx'::regclass)
ORDER BY index_bytes;
ROLLBACK;
```

PostgreSQL 18.6（8 KiB 块、单会话）实测计数如下：

| 索引设计（下界 40000） | 计划节点 | 输出行 | `Heap Fetches` | `Buffers: shared` |
| --- | --- | ---: | ---: | --- |
| 复合，上界 41000 | `Index Scan` | 10 | 未单列 | `hit=6 read=2` |
| 覆盖，上界 41000（`VACUUM` 前） | `Index Only Scan` | 10 | `10` | `hit=6 read=3` |
| 覆盖，上界 41000（`VACUUM` 后） | `Index Only Scan` | 10 | `0` | `hit=4` |
| 覆盖，上界 40100（`VACUUM` 后） | `Index Only Scan` | 1 | `0` | `hit=4` |

Part A 批量构建后单列、复合、覆盖索引分别为 **745,472**、**2,260,992**、**3,178,496** 字节；Part B 先建索引再逐行插入后，三种设计的 `WAL bytes` 为 **13,668,016**、**13,699,852**、**14,630,542** 字节，最终体积增至 **835,584**、**2,990,080**、**3,883,008** 字节。即使声明了 `INCLUDE (amount)`，在 `VACUUM` 置位 `all-visible` 前，`Index Only Scan` 仍产生 10 次回表验证；清理后才真正降到 0 次。如需观察 B+ 树内部元页树高与页右链 `btpo_next`，可在测试表存在时追加执行下方探测 SQL（不同运行中块编号各异）[^inspect-bt]：

```sql title="btree_pageinspect_explore.sql"
CREATE EXTENSION IF NOT EXISTS pageinspect;
SELECT magic, version, root, level, fastroot, fastlevel FROM bt_metap('ix_cover');
SELECT blkno, type, live_items, dead_items, avg_item_size, btpo_prev, btpo_next, btpo_level
FROM bt_page_stats('ix_cover', 1);
```

### 实验二：RocksDB 合并策略与选项边界

下面的 C++ 程序向 RocksDB 连续 12 轮写入相同的 4,096 个偶数键（原始键值共 `3,538,944` 字节），比较 `kCompactionStyleLevel` 与 `kCompactionStyleUniversal`。准备 C++17 编译器和 RocksDB 9.10.0 开发库，将源码保存为 `lsm.cc`，用 `c++ -std=c++17 lsm.cc -lrocksdb -pthread -o lsm` 编译，再在空的测试目录运行 `./lsm`。

```cpp title="lsm.cc"
#include <rocksdb/db.h>
#include <rocksdb/filter_policy.h>
#include <rocksdb/statistics.h>
#include <rocksdb/table.h>
#include <cstdio>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>

using namespace rocksdb;

void check(const Status& status) {
    if (!status.ok()) throw std::runtime_error(status.ToString());
}

std::string key(int id) {
    char digits[9];
    std::snprintf(digits, sizeof digits, "%08d", id);
    return digits;
}

uint64_t live_sst_bytes(DB& db) {
    uint64_t bytes;
    if (!db.GetIntProperty("rocksdb.live-sst-files-size", &bytes))
        throw std::runtime_error("live SST size unavailable");
    return bytes;
}

void trial(const char* directory, CompactionStyle style) {
    Options options;
    options.create_if_missing = true;
    options.error_if_exists = true;
    options.compaction_style = style;
    options.compression = kNoCompression;
    options.level0_file_num_compaction_trigger = 4;
    options.statistics = CreateDBStatistics();
    BlockBasedTableOptions table;
    table.filter_policy.reset(NewBloomFilterPolicy(10));
    options.table_factory.reset(NewBlockBasedTableFactory(table));

    DB* raw = nullptr;
    check(DB::Open(options, directory, &raw));
    std::unique_ptr<DB> db(raw);
    const auto before = live_sst_bytes(*db);
    FlushOptions flush;
    flush.wait = true;
    for (int round = 0; round < 12; ++round) {
        const std::string value(64, static_cast<char>('a' + round));
        for (int i = 0; i < 4096; ++i)
            check(db->Put({}, key(2 * i), value));
        check(db->Flush(flush));
        check(db->WaitForCompact({}));
    }

    auto count = [&](Tickers ticker) {
        return options.statistics->getTickerCount(ticker);
    };
    const auto previous_exclusions = count(BLOOM_FILTER_USEFUL);
    for (int i = 0; i < 8192; ++i) {
        std::string value;
        const auto status = db->Get({}, key(i), &value);
        if (i % 2 == 0) {
            check(status);
            if (value != std::string(64, 'l'))
                throw std::runtime_error("stale value for " + key(i));
        } else if (!status.IsNotFound()) {
            throw std::runtime_error("expected miss for " + key(i) + ": " + status.ToString());
        }
    }
    std::cout << directory << ' ' << before << ' ' << live_sst_bytes(*db)
              << ' ' << count(WAL_FILE_BYTES) << ' ' << count(FLUSH_WRITE_BYTES)
              << ' ' << count(COMPACT_WRITE_BYTES)
              << ' ' << count(BLOOM_FILTER_USEFUL) - previous_exclusions << '\n';
}

int main() {
    try {
        trial("leveled", kCompactionStyleLevel);
        trial("universal", kCompactionStyleUniversal);
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
```

RocksDB 9.10.0 的一组实测输出如下[^metrics]：

```text
leveled 0 324041 4276224 3890119 972123 4047
universal 0 972135 4276224 3890119 972123 12141
```

虽然两者最终活 SST 大小（`324,041` vs `972,135` 字节）与 `BLOOM_FILTER_USEFUL` 排除次数（`4,047` vs `12,141` 次）都拉出三倍差距，但由 `(FLUSH_WRITE_BYTES + COMPACT_WRITE_BYTES) / 3538944` 算出的 SST 写放大却同为 **1.374**。

:::note[为什么这组 RocksDB 小规模测试里两者 SST 写放大同为 1.374？]
总逻辑写入仅 **3.54 MB**，而 RocksDB 默认 `write_buffer_size = 64 MB`、`max_bytes_for_level_base = 256 MB`[^ribbon]。12 轮显式刷盘只在 L0 产出了 12 个约 324 KB 的小文件，每逢 4 个触发一次 L0 合并：全部数据塞进 L1 都不够默认门槛，**根本未触发 L1 → L2 → L3 的深层放大**。因此在 `leveled` 中 L0 三次并入同一份 324 KB L1 文件；`universal` 则合并出 3 份独立有序段共 972 KB，恰好累计出相等的刷写与合并字节数。若要在 RocksDB 实测多层写放大分叉，须收紧 `write_buffer_size`（如 64 KB）与 `max_bytes_for_level_base`（如 256 KB、`max_bytes_for_level_multiplier = 4`）并将数据量扩大至溢出多层，或调低 `CompactionOptionsUniversal::max_size_amplification_percent` 触发跨段大合并。
:::

### 实验三：布隆过滤器与多层级放大模拟

下面的 Python 模拟器先用 `blake2b` 双重哈希实现真实 $k$-哈希布隆过滤器实测误判率，再在 8,000 次 80/20 热点倾斜写入流下同场对比多层 Leveled（$T=4$）、Size-Tiered（$T=4$）与 16 页缓冲池 B+ 树的写/读/空间放大指标：

```python title="lsm_bloom_amp_sim.py"
import bisect
import hashlib
import math
import random


class BloomFilter:
    def __init__(self, n_keys: int, bits_per_key: int) -> None:
        self.m = max(64, n_keys * bits_per_key)
        self.k = max(1, round(bits_per_key * math.log(2)))
        self.bits = bytearray((self.m + 7) // 8)

    def _hashes(self, key: int):
        digest = hashlib.blake2b(key.to_bytes(8, "little"), digest_size=16).digest()
        h1 = int.from_bytes(digest[:8], "little")
        h2 = int.from_bytes(digest[8:], "little") | 1
        for i in range(self.k):
            yield (h1 + i * h2) % self.m

    def add(self, key: int) -> None:
        for pos in self._hashes(key):
            self.bits[pos >> 3] |= 1 << (pos & 7)

    def might_contain(self, key: int) -> bool:
        return all((self.bits[pos >> 3] >> (pos & 7)) & 1 for pos in self._hashes(key))


def run_bloom_experiment() -> None:
    n_keys, n_probes = 20_000, 50_000
    inserted = list(range(0, n_keys * 2, 2))
    absent = list(range(1, n_probes * 2, 2))
    print("=== Bloom Filter FPR Verification (n=20,000) ===")
    for bpk in (4, 8, 10, 12, 16):
        bf = BloomFilter(n_keys, bpk)
        for k in inserted:
            bf.add(k)
        assert all(bf.might_contain(k) for k in inserted)
        fp = sum(1 for k in absent if bf.might_contain(k))
        theoretical = (1.0 - math.exp(-bf.k * n_keys / bf.m)) ** bf.k
        print(f"m/n={bpk:2d} | k={bf.k:2d} | theory_fpr={theoretical:.4%} | empirical_fpr={fp / n_probes:.4%}")


class SSTable:
    def __init__(self, data: dict[int, int], level: int) -> None:
        self.data = data
        self.level = level
        self.min_k, self.max_k = min(data), max(data)
        self.bloom = BloomFilter(len(data), bits_per_key=10)
        for k in data:
            self.bloom.add(k)

    def bytes_size(self, entry_bytes: int = 128) -> int:
        return len(self.data) * entry_bytes


def eval_misses(tables: list[SSTable], probes: list[int]) -> tuple[float, float]:
    no_bf = bf = 0
    for q in probes:
        for t in tables:
            if t.min_k <= q <= t.max_k:
                no_bf += 1
                if t.bloom.might_contain(q):
                    bf += 1
    return no_bf / len(probes), bf / len(probes)


def simulate_leveled(writes: list[int], probes: list[int], mem_cap: int = 128, ratio: int = 4) -> dict[str, float]:
    mem: dict[int, int] = {}
    l0: list[SSTable] = []
    levels: dict[int, list[SSTable]] = {1: [], 2: [], 3: []}
    sst_written = peak_bytes = 0
    eb = 128

    def total_bytes() -> int:
        return sum(s.bytes_size(eb) for s in l0) + sum(s.bytes_size(eb) for lv in levels.values() for s in lv)

    def compact(lvl: int) -> None:
        nonlocal sst_written, peak_bytes
        if lvl == 0:
            sources, target_lvl = list(l0), 1
            l0.clear()
        else:
            sources, target_lvl = [levels[lvl].pop(0)], lvl + 1
            levels.setdefault(target_lvl, [])
        lo, hi = min(s.min_k for s in sources), max(s.max_k for s in sources)
        overlap = [s for s in levels[target_lvl] if not (s.max_k < lo or s.min_k > hi)]
        keep = [s for s in levels[target_lvl] if s.max_k < lo or s.min_k > hi]
        merged: dict[int, int] = {}
        for s in overlap + sources:
            merged.update(s.data)
        keys = sorted(merged)
        new_tbls = [SSTable({k: merged[k] for k in keys[i : i + mem_cap * 2]}, target_lvl) for i in range(0, len(keys), mem_cap * 2)]
        out_b = sum(t.bytes_size(eb) for t in new_tbls)
        sst_written += out_b
        peak_bytes = max(peak_bytes, total_bytes() + sum(s.bytes_size(eb) for s in sources) + out_b)
        levels[target_lvl] = sorted(keep + new_tbls, key=lambda t: t.min_k)
        max_b = (mem_cap * ratio * eb) * (ratio ** (target_lvl - 1))
        while sum(s.bytes_size(eb) for s in levels[target_lvl]) > max_b:
            compact(target_lvl)

    for seq, key in enumerate(writes):
        mem[key] = seq
        if len(mem) >= mem_cap:
            tbl = SSTable(dict(mem), 0)
            l0.append(tbl)
            sst_written += tbl.bytes_size(eb)
            peak_bytes = max(peak_bytes, total_bytes())
            mem.clear()
            if len(l0) >= ratio:
                compact(0)
    if mem:
        tbl = SSTable(dict(mem), 0)
        l0.append(tbl)
        sst_written += tbl.bytes_size(eb)
        peak_bytes = max(peak_bytes, total_bytes())

    all_t = list(reversed(l0)) + [t for lv in sorted(levels) for t in levels[lv]]
    live = len({k for t in all_t for k in t.data})
    no_bf, bf = eval_misses(all_t, probes)
    return {"wa": sst_written / (len(writes) * eb), "miss_no_bf": no_bf, "miss_bf": bf, "range_runs": len(l0) + sum(1 for lv in levels.values() if lv), "peak_sa": peak_bytes / (live * eb)}


def simulate_size_tiered(writes: list[int], probes: list[int], mem_cap: int = 128, ratio: int = 4) -> dict[str, float]:
    mem: dict[int, int] = {}
    tiers: dict[int, list[SSTable]] = {0: [], 1: [], 2: [], 3: []}
    sst_written = peak_bytes = 0
    eb = 128

    def total_bytes() -> int:
        return sum(s.bytes_size(eb) for lv in tiers.values() for s in lv)

    def compact(tier: int) -> None:
        nonlocal sst_written, peak_bytes
        runs = tiers[tier]
        tiers[tier] = []
        merged: dict[int, int] = {}
        for r in runs:
            merged.update(r.data)
        out = SSTable(merged, tier + 1)
        out_b = out.bytes_size(eb)
        sst_written += out_b
        peak_bytes = max(peak_bytes, total_bytes() + sum(r.bytes_size(eb) for r in runs) + out_b)
        tiers.setdefault(tier + 1, []).append(out)
        if len(tiers[tier + 1]) >= ratio:
            compact(tier + 1)

    for seq, key in enumerate(writes):
        mem[key] = seq
        if len(mem) >= mem_cap:
            tbl = SSTable(dict(mem), 0)
            tiers[0].append(tbl)
            sst_written += tbl.bytes_size(eb)
            peak_bytes = max(peak_bytes, total_bytes())
            mem.clear()
            if len(tiers[0]) >= ratio:
                compact(0)
    if mem:
        tbl = SSTable(dict(mem), 0)
        tiers[0].append(tbl)
        sst_written += tbl.bytes_size(eb)
        peak_bytes = max(peak_bytes, total_bytes())

    all_t = [t for lv in sorted(tiers) for t in reversed(tiers[lv])]
    live = len({k for t in all_t for k in t.data})
    no_bf, bf = eval_misses(all_t, probes)
    return {"wa": sst_written / (len(writes) * eb), "miss_no_bf": no_bf, "miss_bf": bf, "range_runs": len(all_t), "peak_sa": peak_bytes / (live * eb)}


def simulate_btree_buffered(writes: list[int], page_cap: int = 32, buffer_pages: int = 16) -> dict[str, float]:
    page_size = 4096
    leaves: list[list[int]] = [[]]
    fence_mins: list[int] = [-1]
    lru: list[int] = []
    dirty: set[int] = set()
    page_writes = splits = 0

    def touch_page(pid: int) -> None:
        nonlocal page_writes
        if pid in lru:
            lru.remove(pid)
        elif len(lru) >= buffer_pages:
            victim = lru.pop(0)
            if victim in dirty:
                page_writes += 1
                dirty.remove(victim)
        lru.append(pid)
        dirty.add(pid)

    for key in writes:
        idx = max(0, bisect.bisect_right(fence_mins, key) - 1)
        touch_page(idx)
        leaf = leaves[idx]
        pos = bisect.bisect_left(leaf, key)
        if pos < len(leaf) and leaf[pos] == key:
            continue
        leaf.insert(pos, key)
        if len(leaf) > page_cap:
            splits += 1
            mid = len(leaf) // 2
            right = leaf[mid:]
            leaves[idx] = leaf[:mid]
            leaves.insert(idx + 1, right)
            fence_mins.insert(idx + 1, right[0])
            lru = [p + 1 if p >= idx + 1 else p for p in lru]
            dirty = {p + 1 if p >= idx + 1 else p for p in dirty}
            touch_page(idx + 1)

    page_writes += len(dirty)
    live_keys = sum(len(l) for l in leaves)
    return {"wa": (page_writes * page_size) / (len(writes) * 128), "splits": splits, "peak_sa": (len(leaves) * page_size) / (live_keys * 128)}


run_bloom_experiment()
rng = random.Random(42)
writes = [rng.randrange(0, 600, 2) if rng.random() < 0.8 else rng.randrange(600, 3000, 2) for _ in range(8000)]
absent_probes = list(range(1, 2001, 2))
lev, st, bt = simulate_leveled(writes, absent_probes), simulate_size_tiered(writes, absent_probes), simulate_btree_buffered(writes)
print("\n=== Amplification Simulator (8,000 hot-skewed writes, 128B/entry) ===")
print(f"Leveled (T=4)     | WA={lev['wa']:.2f}x | miss(noBF/BF)={lev['miss_no_bf']:.2f}/{lev['miss_bf']:.3f} | range_runs={lev['range_runs']} | peak_SA={lev['peak_sa']:.2f}x")
print(f"Size-Tiered (T=4) | WA={st['wa']:.2f}x | miss(noBF/BF)={st['miss_no_bf']:.2f}/{st['miss_bf']:.3f} | range_runs={st['range_runs']} | peak_SA={st['peak_sa']:.2f}x")
print(f"B+Tree (16p buf)  | WA={bt['wa']:.2f}x | splits={bt['splits']} | peak_SA={bt['peak_sa']:.2f}x")
```

下面的输出对照了布隆过滤器的误判率，以及三种索引策略的放大指标。

```text
=== Bloom Filter FPR Verification (n=20,000) ===
m/n= 4 | k= 3 | theory_fpr=14.6892% | empirical_fpr=14.6080%
m/n= 8 | k= 6 | theory_fpr=2.1577% | empirical_fpr=2.1920%
m/n=10 | k= 7 | theory_fpr=0.8194% | empirical_fpr=0.8080%
m/n=12 | k= 8 | theory_fpr=0.3142% | empirical_fpr=0.3380%
m/n=16 | k=11 | theory_fpr=0.0459% | empirical_fpr=0.0420%

=== Amplification Simulator (8,000 hot-skewed writes, 128B/entry) ===
Leveled (T=4)     | WA=2.60x | miss(noBF/BF)=3.55/0.034 | range_runs=4 | peak_SA=2.04x
Size-Tiered (T=4) | WA=1.69x | miss(noBF/BF)=5.99/0.057 | range_runs=6 | peak_SA=2.98x
B+Tree (16p buf)  | WA=9.12x | splits=51 | peak_SA=1.42x
```

在这组输入和模拟器计量口径下：`m/n=10, k=7` 实测误判率 `0.8080%` 贴合理论 `0.8194%`；Size-Tiered 写放大最低（`1.69x`）却有 `2.98x` 峰值空间与更多查表段；Leveled 用更高写放大（`2.60x`）压低读探测与空间峰值（`2.04x`），10-bit 布隆过滤将两者缺失点查探测均压低两个数量级；而在小缓冲池应对冷随机写入时，页式 B+ 树因整页写回录得 `9.12x` 写放大，但空间最为紧致（`1.42x`）。

## 总结

- 通用数据库青睐 B+ 树在于内部页无载荷带来高扇出与低树高，且叶层有序链式组织同时支持点查与范围扫描；聚簇索引与非聚簇索引的区别决定了回表代价与二级键宽。
- PostgreSQL `nbtree` 可用后缀截断或去重缩减特定索引条目；前文估算树高时的 69.3% 是假设填充率；`Index Only Scan` 仍须依赖可见性映射的 `all-visible` 位才能免于回表。
- 索引并发靠微秒级内容闩锁而非事务锁保护结构；乐观闩锁耦合缓解了根页阻塞，PostgreSQL B-link 高键与右链则令读路径免除下降耦合，并由扫描游标提前记下右链防重读。
- LSM 树用 WAL + 跳表 MemTable 与不可变 SSTable 将随机写变为顺序追加，凭重启点、$k \approx 0.693(m/n)$ 布隆过滤器与 Ribbon Filter 控制点查代价；墓碑消除必须确认底层无旧值且无老快照。
- Leveled 与 Size-Tiered 在 RUM 三角中各自让渡写放大与空间/读放大，与 $B^\varepsilon$-树及 B+ 树共同构成连续设计光谱。

有了单表页与索引访问原语，一条多表关联 SQL 还要经历逻辑改写、算子组合与代价评估。下一篇[《数据库内核（五）：查询处理、物理算子与优化器》](/posts/database-internals/query-processing-execution/)追踪 Volcano 与向量化执行器、外部归并排序、三大连接算子及统计基数误差对物理计划的影响。

## 延伸阅读

- [PostgreSQL 18, nbtree README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/nbtree/README)——对照源码注释深入学习 B-link 右链、后缀截断、去重与延迟空页回收
- [RocksDB Wiki: Compaction](https://github.com/facebook/rocksdb/wiki/Compaction) 与 [Block-Based Table Format](https://github.com/facebook/rocksdb/wiki/Rocksdb-BlockBasedTable-Format)——查阅合并触发阈值、Restart Points 与 Ribbon Filter 配置
- [Designing Access Methods: The RUM Conjecture](https://stratos.seas.harvard.edu/files/stratos/files/rum.pdf)——从理论角度系统打通 Read-Update-Memory 三角约束与 $B^\varepsilon$-树连续谱

[^index-design]: [《Database System Concepts》第七版，第 14 章](https://db-book.com/slides-dir/PDF-dir/ch14.pdf)——区分稀疏与稠密索引、可扩展哈希目录倍增以及 B+ 树上抄/上推分裂与删除规则。
[^index-types]: [PostgreSQL 18, Index Types](https://www.postgresql.org/docs/18/indexes-types.html)——界定 B-tree 有序访问与 Hash 索引仅适用等值的范围。
[^innodb]: [MySQL 8.4, Clustered and Secondary Indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html)——说明聚簇主键直接存行、二级索引存主键值及长主键放大代价。
[^btree]: [PostgreSQL 18, B-Tree Indexes](https://www.postgresql.org/docs/18/btree.html)——说明多路平衡树组织与默认 `fillfactor=90`。
[^hot]: [PostgreSQL 18, HOT README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/README.HOT)——解释 HOT 更新避免索引重写及跨页更新仍须更新全部索引的条件。
[^nbtree]: [PostgreSQL 18, nbtree README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/nbtree/README)——详述 B-link 高键与右链、两阶段分裂、扫描游标固定右链、后缀截断、去重与延迟页删除协议。
[^yao]: Andrew C. Yao, [On Random 2-3 Trees (Acta Informatica, 1978)](https://doi.org/10.1007/BF00289075)——分析随机插入的 2–3 树，各类节点的比例取决于树模型。
[^multi]: [PostgreSQL 18, Multicolumn Indexes](https://www.postgresql.org/docs/18/indexes-multicolumn.html)——说明前导列、范围截断与 PostgreSQL 18 跳跃扫描条件。
[^cover]: [PostgreSQL 18, Index-Only Scans and Covering Indexes](https://www.postgresql.org/docs/18/indexes-index-only-scans.html)——定义 `INCLUDE` 载荷列与 `Visibility Map` `all-visible` 位对 `Heap Fetches` 的决定作用。
[^buffers]: [PostgreSQL 18, Buffer Manager README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/buffer/README)——区分 `pin` 与页内容闩锁的持有期及并发保护边界。
[^crab]: [CMU 15-445, Index Concurrency Control (Fall 2025)](https://15445.courses.cs.cmu.edu/fall2025/notes/10-indexconcurrency.pdf)——定义闩锁与事务锁区别、安全节点规则及悲观/乐观闩锁耦合。
[^blink]: Philip L. Lehman, S. Bing Yao, [Efficient Locking for Concurrent Operations on B-Trees (TODS 1981)](https://doi.org/10.1145/319628.319663)——提出引入 high key 与右链的 B-link 并发树算法。
[^lsm-paper]: Patrick O'Neil et al., [The Log-Structured Merge-Tree (Acta Informatica 1996)](https://doi.org/10.1007/s002360050048)——确立内存树与滚动合并顺序刷盘的 LSM 模型。
[^overview]: [RocksDB Overview](https://github.com/facebook/rocksdb/wiki/RocksDB-Overview)——说明写入进入 WAL 与 SkipList MemTable、`InternalKey` 降序版本号、`MANIFEST` 发布与读路径。
[^wal]: [RocksDB, Basic Operations](https://github.com/facebook/rocksdb/wiki/Basic-Operations)——界定普通 `Put` 与 `WriteOptions::sync` 的落盘保证。
[^snapshot]: [RocksDB, Snapshot](https://github.com/facebook/rocksdb/wiki/Snapshot) 与 [Compaction Iterator 9.10](https://github.com/facebook/rocksdb/blob/v9.10.0/db/compaction/compaction_iterator.cc)——说明读取快照序号及墓碑物理消除的底层安全前提。
[^block-format]: [RocksDB Block-Based Table Format](https://github.com/facebook/rocksdb/wiki/Rocksdb-BlockBasedTable-Format)——详述前缀压缩数据块、重启点、过滤块、索引块与 Footer 格式。
[^bloom]: [RocksDB Bloom Filter](https://github.com/facebook/rocksdb/wiki/RocksDB-Bloom-Filter) 与 Burton H. Bloom, [Space/Time Trade-offs in Hash Coding (CACM 1970)](https://doi.org/10.1145/362686.362692)——推导布隆过滤器假阳性率、最优哈希数与每键位数公式，及整键/前缀过滤区别。
[^ribbon]: [RocksDB Ribbon Filter](https://rocksdb.org/blog/2021/12/29/ribbon-filter.html) 与 [Tuning Guide](https://github.com/facebook/rocksdb/wiki/RocksDB-Tuning-Guide)——说明 Ribbon Filter 约 25%–30% 空间节省及默认 `write_buffer_size = 64MB`、`max_bytes_for_level_base = 256MB`。
[^compact]: [RocksDB Compaction](https://github.com/facebook/rocksdb/wiki/Compaction) 与 [Universal Compaction](https://github.com/facebook/rocksdb/wiki/Universal-Compaction)——对比 Leveled 与 Universal/Size-Tiered 的重叠管理、重写成本与空间峰值。
[^stalls]: [RocksDB, Write Stalls](https://github.com/facebook/rocksdb/wiki/Write-Stalls)——列出 L0 文件数、MemTable 与待合并字节触发写停顿的条件。
[^rum]: Manos Athanassoulis et al., [Designing Access Methods: The RUM Conjecture (EDBT 2016)](https://stratos.seas.harvard.edu/files/stratos/files/rum.pdf)——讨论具体访问方法的开销，并提出读、更新、空间三者无法同时最优的 RUM 猜想。
[^bepsilon]: Gerth Stølting Brodal, Rolf Fagerberg, [Lower Bounds for External Memory Dictionaries (SODA 2003)](https://dl.acm.org/doi/10.5555/644108.644201)——证明外部字典读写下界并提出连接 B+ 树与 LSM 谱系的 $B^\varepsilon$-树。
[^explain]: [PostgreSQL 18, Using EXPLAIN](https://www.postgresql.org/docs/18/using-explain.html)——解释计划节点、`Rows Removed by Filter`、`Heap Fetches`、`BUFFERS` 与 `WAL bytes`。
[^inspect-bt]: [PostgreSQL 18, pageinspect (`bt_metap`, `bt_page_stats`)](https://www.postgresql.org/docs/18/pageinspect.html#PAGEINSPECT-B-TREE-FUNCS)——提供检查 B-tree 元页树高、`btpo_next` 右链和死项的标准 SQL 函数。
[^metrics]: RocksDB 9.10 的 [`statistics.h`](https://github.com/facebook/rocksdb/blob/v9.10.0/include/rocksdb/statistics.h) 与 [`db.h`](https://github.com/facebook/rocksdb/blob/v9.10.0/include/rocksdb/db.h)——定义 `BLOOM_FILTER_USEFUL`、`WAL_FILE_BYTES`、`FLUSH_WRITE_BYTES`、`COMPACT_WRITE_BYTES` 与文件大小属性接口。
