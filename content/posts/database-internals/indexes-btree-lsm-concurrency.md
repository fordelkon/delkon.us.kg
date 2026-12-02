---
title: "数据库内核（四）：B+ 树、LSM 树与索引并发"
description: "沿订单查询追踪 B+ 树定位、页分裂与覆盖索引，再比较 LSM 树的布隆过滤器、合并策略和读写开销。"
publishDate: "2027-01-09T12:00:00+08:00"
tags: ["database", "python", "cpp"]
---

租户 7 要查第 40000 分钟起的 1,000 分钟内下了哪些订单，以及各付了多少。若只把订单写入[无序堆页](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)，找出这十笔订单要扫完整个堆文件。加上按租户和分钟排序的索引后，查询可以直接找到时间范围的起点。沿这条路径继续看：页正在分裂时去哪找剩余的键，把金额也存进索引能省掉哪一次读？最后再比较 LSM 树怎样用追加和合并换取不同的读写成本。

## 索引组织分类与访问路径选择

### 有序索引、哈希索引与稀疏/稠密索引

索引拿额外写入与空间成本换取读取定位捷径，最基础的索引分为**有序索引**（ordered index）与**哈希索引**（hash index）[^index-design]：

- **稀疏索引**（sparse index）与**稠密索引**（dense index）：如果底层数据文件自身按搜索键物理排好序，只需为每个数据页首个键记一条入口，这叫稀疏索引。一旦底层是无序堆表，同页键值散乱，只记页首键会漏项，必须为每条记录或搜索键建立入口，即稠密索引[^index-design]。
- **静态哈希**（static hashing）与**可扩展哈希**（extendible hashing）：静态哈希将等值键映射到固定桶数，平均 $O(1)$ 点查，但桶满溢出拖出长链表、扩容不得不全表重哈希。可扩展哈希在内存或少量页维护一张按全局深度 $d$ 位前缀索引的桶目录：某桶溢出且局部深度 $d_{\text{local}} = d$ 时仅将目录指针数组倍增，不必迁移其余未满桶[^index-design]。

即便哈希索引理论点查层数少，通用关系数据库默认仍选 B+ 树家族：因为哈希打散了键的偏序关系，不支持 `minute >= 40000 AND minute < 41000` 区间扫描，不能免排序输出 `ORDER BY`，也不支持复合键前导列局部匹配[^index-types]。

### 聚簇索引、非聚簇索引与为什么 B+ 树胜过 B 树

索引与表数据页的物理耦合方式决定定位后还要走几跳：

- **聚簇索引**（clustered index）：数据行按索引键直接存放在叶子页里，例如 MySQL 8.4 InnoDB 的主键表——沿主键树到达叶子即取得整行字段，无需二次回表[^innodb]。
- **非聚簇索引**（non-clustered index）：按物理存储位置划分，叶子只存键与行引用，读取未覆盖列须**回表**。PostgreSQL 普通堆表的 B+ 树全部是非聚簇索引，连主键也只是存 `(key, ctid)` 的唯一索引[^index-types]。
- **二级索引**（secondary index）：按用途划分，指主索引之外的附加索引。在 InnoDB 中，二级索引也是非聚簇索引，但叶子存的不是物理槽号而是主键值——这让主键页分裂搬动行时二级索引不必跟着改地址，代价是长主键（如 UUID）会撑胖所有二级索引，且二级回表需要再走一遍主键 B+ 树[^innodb]。

为什么现代磁盘引擎普遍选 **B+ 树**（B+ tree）而非经典 **B 树**（B-tree，内部节点也存放记录载荷）？核心原因有两条[^btree][^index-design]：

1. **内部节点不存载荷，最大化扇出**：B+ 树内部页只留分隔键与子页指针，同样 8 KiB 页能容纳数百路分支，把亿级行压进 3–4 层；内部层极小，容易长期驻留[共享缓冲池](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)。
2. **叶层包含全集且同层链表相连**：区间查询只需从根下行定位起点一次，随后沿叶链向右横扫即可。

| 索引组织 | 点查路径 | 范围扫描与排序 | 二级索引引用内容 | 写入维护重点 |
| --- | --- | --- | --- | --- |
| 堆表 + 非聚簇 B+ 树（PG） | 根到叶取 `ctid` + 1 次堆读 | 叶链连续，回表堆页可能散落 | 6 B 物理 `ctid` | 插入不搬移他行；非 HOT 更新会令全套索引追加新 `ctid`[^hot] |
| 聚簇主键 + 二级树（InnoDB） | 主键树直达叶子取整行 | 主键区间极快，局部性极佳 | 变长主键值 | 主键页分裂可能搬行，二级回表需再走一次主键树[^innodb] |
| 哈希索引 | 算哈希桶 $O(1)$ | 不支持区间与排序 | 视底层存储（`ctid` 或主键） | 仅适配等值条件，适用面窄[^index-types] |

## B+ 树结构、分裂合并与物理设计

### 扇出、树高推导与增删分裂策略

在 PostgreSQL 18 的 8 KiB（8192 B）`nbtree` 页里扣除 24 B `PageHeaderData` 和页尾 16 B `BTPageOpaqueData`，净可用 8152 B[^nbtree]。设键为 8 B `BIGINT`：内部导航项含 8 B `IndexTupleData` 头 + 8 B 键 + 4 B 行指针共 20 B。

- 忽略高键与首个负无穷路标的特殊布局，按等宽项估算，满页约放 $\lfloor 8152 / 20 \rfloor = 407$ 项。
- 扇出估算：假设随机插入后的内部页平均使用 69.3% 的槽位，则有效扇出 $F \approx 407 \times 0.693 \approx 282$。这个填充率是本例的输入假设；实际值随分裂策略、键分布和装载方式变化。Yao 对随机插入的 2–3 树作过专门分析[^yao]。

把根页和叶页都算入高度，有效扇出取 $F \approx 282$。三层树约可寻址 $F^2$ 个叶页，即约 79,524 页。四层树约可寻址 $F^3$ 个叶页，即约 2,243 万页。若页长为 8 KiB，对应的叶页容量分别约为 621 MiB 和 171 GiB。

相反，**批量加载**（bulk loading）对已排序数据自底向上建树。PostgreSQL 默认为叶页设置可调的 `fillfactor = 90`，非叶内部页则固定采用 `BTREE_NONLEAF_FILLFACTOR = 70`[^btree][^nbtree]：自底向上建树无需中途分裂即可把叶页填到约 90%，体积明显小于先建索引再乱序插入，同时为内部路标预留 30% 空隙以免后续叶页微增就立即触发上层连锁分裂。

页满或稀疏时，叶层与内部层的操作规则迥异[^index-design]：

- **叶子分裂采用上抄**（copy-up）：拆为 $L$ 与 $R$ 时所有真实键必须留存叶层，将 $R$ 最小键复制一份连同右指针写进父页。
- **内部分裂采用上推**（push-up）：内部路标只作路由，把中位分隔键直接提取并上推至父页，不在原内部页保留副本。
- **删除的重分配与合并**（redistribute vs merge）：教材规定半满以下向兄弟借项或合并；但生产库通常延迟合并。

:::tip[为什么 PostgreSQL 删除行不立即触发半满合并]
频繁合并刚删过的页，随后插入时可能又要分裂。更重要的是，PostgreSQL `nbtree` 索引叶项根本不保存 MVCC 版本或事务字段：`DELETE` 只在堆页更新元组的 `t_xmax`，**从不修改或标记任何索引条目**。直到后续索引扫描回查堆页确认某条目已对所有并发事务彻底死亡，扫描才会通过 `kill_prior_tuple` 为该索引项行指针置位 `LP_DEAD` 提示位以跳过后续重复回表（PostgreSQL 14+ 还会在叶页将满分裂前先执行自底向上索引删除，清理因非 HOT 更新堆积的死版本项）。随后 `VACUUM` 借助 `btpo_cycleid` 识别扫描期间的并发页分裂并批量清理死项；仅当非最右叶页被彻底清空时，才分两步并发摘除空页：先从父节点摘除下行指针并将该页标为 `BTP_HALF_DEAD`，再解开兄弟指针并标为 `BTP_DELETED`（记录安全事务界限，待所有更早并发读扫描与快照结束后再由空闲空间映射回收）[^nbtree]。
:::

### 物理布局优化：后缀截断、去重与复合索引

1. **后缀截断**（suffix truncation）：PostgreSQL 12+ 的 `_bt_truncate` 执行的是整列级后缀截断，而非单字符串列内部的字节前缀压缩。构建内部路标时，只要前导键列已经足以区分左页尾项与右页首项，`_bt_truncate` 就直接剥除多余的尾部键列以及全部 `INCLUDE` 非键载荷（仅在同键值跨页时保留堆 `ctid` 决胜位），并在分裂容差内优先挑选能截掉最多后缀列的分裂点，显著缩小内部导航项、拉高复合键内部扇出[^nbtree]。
2. **叶项倒排去重**（posting-list deduplication）：PostgreSQL 13+ 将 `tenant_id` 等重复键合并为单份键加有序 `ctid` 列表，大幅缩小低基数单列索引体积[^nbtree]。
3. **复合索引、范围截断与跳跃扫描**：`(tenant, minute)` 先按租户聚合再按分钟排序。反过来 `(minute, tenant)` 中 `minute >= 40000 AND minute < 41000` 范围条件通常限制后续列 `tenant = 7` 的精确定位（但后导列仍可在叶层作过滤）。PostgreSQL 18 在 `nbtree` 正式支持**跳跃扫描**（Skip Scan）：当前导列基数较低时，不仅在完全省略前导列时生效，对前导列带范围或不等条件（例如 `tenant >= 5 AND tenant <= 8 AND minute = 40007`）同样也能依次步进不同的前导值并探测后导列；同时 `EXPLAIN ANALYZE` 新增 `Index Searches` 计数以显示单次扫描节点内实际执行了多少次离散树定位[^multi][^explain]。
4. **部分索引**（partial index）：如果查询长期只聚焦全表中占比很小的一类热点子集，可以用 `WHERE` 谓词只索引满足条件的行[^partial]：

```sql
CREATE INDEX ix_pending_tenant ON orders (tenant, minute) WHERE status = 'pending';
```

设表中另有 `status` 列。只把满足谓词的行放入索引，可以缩小热点子集所占的空间。规划阶段还须能识别查询条件蕴含索引谓词；等价但难以推导的写法、通用预备计划中的参数都可能妨碍匹配。行从待处理变成已完成时仍会影响索引维护。[^partial]

如果要连带把金额 `amount` 一并免回表读出，还可以加上覆盖载荷列：

```sql
CREATE INDEX ix_cover ON ix_orders (tenant, minute) INCLUDE (amount);
```

用 `INCLUDE (amount)` 把金额附加到叶层非键载荷，不改变排序且免于撑宽内部导航项。但 PostgreSQL 索引叶项不存 MVCC 版本号，因此 `Index Only Scan` 仍须查询[可见性映射（Visibility Map）](/posts/database-internals/storage-pages-tuples-heap-files/#堆文件组织空闲空间与-toast)的 `all-visible` 位：已置位才实现零回表（`Heap Fetches: 0`）；未置位的新写页仍须逐一访问堆页核对事务可见性[^cover]。

### 索引并发控制：B-link 与闩锁耦合

保护并发树结构不变形使用的是微秒级内存**页内容闩锁**（latch），绝不能与持续至提交的逻辑**事务锁**（lock）混为一谈[^buffers][^crab]。

#### 传统闩锁耦合与安全节点规则

教材用**闩锁耦合**（latch crabbing）保证向下搜索不踩空[^crab]：

- **查找**（Search）：加父 `S` 闩锁 → 加子 `S` 闩锁 → 释放父 `S` 闩锁。
- **悲观插入/删除**：从根起加 `X` 闩锁向下，仅当子页是**安全节点**（safe node，保证不向上传播分裂或合并）时才释放上方祖先 `X` 闩锁。对于现实中的变长键或倒排去重页，“安全”不能靠数键个数判定，必须按**字节预算**校验：插入时页内可用与可回收空闲字节须不少于新项含行指针与对齐开销的字节数；删除时扣掉目标项后的剩余有效字节须高于页合并字节阈值。
- **乐观闩锁耦合**（optimistic latch crabbing）：由于分裂极少发生，修改者先全程以 `S` 闩锁耦合下行到叶子的父页，到达目标叶页时**直接获取叶页的 `X` 闩锁**后再释放父页 `S` 闩锁。切忌先持叶页 `S` 闩锁再尝试原位升级为 `X` 闩锁——两个并发修改者同时持叶 `S` 闩锁等待对方让出以升级 `X` 闩锁，会立即死锁。只有拿到叶 `X` 闩锁后真撞上不安全页，才释放叶闩锁退回从根开始的全程 `X` 闩锁耦合重跑，从而解除根页串行瓶颈[^crab]。

#### PostgreSQL B-link 树：沿右链修正旧路径

读者可以在父页记下子页号、释放父页闩锁后再访问子页。两次操作之间子页可能已经分裂，所以每个非最右页保存一个**高键**（high key）和同层右邻页号。普通正向查找若发现目标严格大于高键，就向右追，直到落入可能包含目标的页。相等时要按查找边界和完整比较键处理，重复业务键还涉及堆 TID。[^blink][^nbtree]

分裂先建立两个子页的边界与右链，再补父页的下行指针。PostgreSQL 18 在普通非根分裂中保留左子页写闩锁直到父指针插入并清掉左页的 `BTP_INCOMPLETE_SPLIT` 标记。已经记下旧子页号的读者仍可能在写者完成后才读到左页。若父指针因崩溃未补齐，后续写者可识别标记并完成分裂。[^nbtree][^split]

前向范围扫描还有一条容易遗漏的规则：游标在同一次受保护的页访问内复制匹配项并记下当时的右邻。若解锁后重新读取右链，其间发生的分裂就可能把刚刚读过的项搬到新右页，造成重复输出。[^nbtree]

## LSM 树、SSTable 与布隆过滤器

B+ 树随机改页易触发[SSD 闪存转换层垃圾回收与页写放大](/posts/database-internals/storage-pages-tuples-heap-files/#为什么按页访问存储介质与行列布局)。**日志结构合并树**（Log-Structured Merge-Tree，LSM tree）把增删改统统变成带版本号的顺序追加，先写内存再批量刷盘[^lsm-paper][^overview]。

### 写入路径、MemTable 与 InternalKey 编码

以 RocksDB 9.10 为例，每次 `Put`/`Delete` 先追加 WAL 日志（`WriteOptions::sync` 决定是否每次强制 `fsync`），同时写入基于并发**跳表**（skiplist）的活跃 **MemTable**[^overview][^wal]。内部排序键编码为 `InternalKey = (user_key, seqno_desc, value_type)`——全局递增序列号 `seqno` 按降序排列，使最新版永远排在老版之前；`Delete` 也必须作为一条更高 `seqno` 的**墓碑**（tombstone）写入，才能遮蔽底层旧文件中的历史记录[^overview][^snapshot]。

活跃 MemTable 写满 `write_buffer_size`（默认 64 MiB）后冻结为只读的**不可变内存表**（Immutable MemTable），由后台刷盘成 L0 **有序字符串表**（SSTable）并通过 `MANIFEST` 日志原子发布新的文件集合视图 `VersionSet`[^overview][^compact]。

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

在这个近似模型里，$e^{-kn/m} = 1/2$ 时的误判率最低。此时最优哈希次数 $k^*$ 约为 $0.693m/n$。给定目标误判率 $\varepsilon \in (0, 1)$，可以反算**每键比特数**（bits per key）：

$$
\begin{aligned}
\frac{m}{n} &\approx \frac{\ln(1/\varepsilon)}{(\ln 2)^2} \\
            &\approx 1.44 \log_2(1/\varepsilon)
\end{aligned}
$$

每键用 10 比特、计算 7 次哈希时，假阳性率 $\varepsilon$ 约为 0.82%。每百万键占用十进制 1.25 MB（按二进制计约 1.19 MiB），便能排除超过 99% 的缺失键探查[^bloom]。

经典布隆过滤器不能通过清空比特删除键，因为其他键可能占了同一位。SSTable 本身不可变，可以在生成时一次建好过滤器。墓碑键也要加入，否则查询可能跳过删除标记，读回旧值。回到篇首的订单查询 `(tenant, minute)`：通用范围扫描无法利用整键过滤器，但若把键按保持数值次序的定宽格式编码为 `tenant:minute` 并通过 `prefix_extractor` 抽取 `tenant` 前缀，RocksDB 的**前缀布隆过滤器**（Prefix Bloom filter）就会把前缀也写入过滤器[^bloom]。当执行 `tenant = 7 AND minute >= 40000` 这类前缀区间探测（`Seek("007:40000")` 配合 `prefix_same_as_start`）时，即便某张 SSTable 的 `[min_key, max_key]` 在数值跨度上包含租户 7，只要它实际不含租户 7 的任何记录，Prefix Bloom 依然能直接否决整张表。此外，内存紧张时可选用 **Ribbon 过滤器**（Ribbon filter）[^ribbon]：它把成员集合编码为稀疏带状线性方程组求解而非独立哈希置位，在相同假阳性率下可比标准 Bloom 再省约 25%–30% 内存，代价是构建时 CPU 开销略高，适合驻留时间长的底层大 SSTable[^bloom][^ribbon]。

对于无前缀约束的通用范围扫描，引擎只能先靠各文件 `[min_key, max_key]` 范围剪枝，再把 MemTable 与相交 SSTable 游标放进最小堆执行 $k$ 路归并（`MergingIterator`），沿途合并重复 `user_key` 旧版本与范围墓碑（`DeleteRange`）[^overview][^compact]。

## 合并策略与读写空间放大权衡

### 分层合并与大小分层/通用合并机制

后台**合并**（compaction）读取若干有序文件归并去重后写回新文件，主流演化出两派策略[^compact]：

1. **分层合并**（leveled compaction）是 RocksDB 的默认策略。L0 的文件键区间可以互相重叠。从 $L_1$ 往下，同一层的文件键区间互不重叠，容量目标逐层乘以 $T$。例如 $T=10$ 时，下一层容量目标为上一层的十倍。某一层超出目标后，选中的文件与下一层键区间重叠的文件一起归并重写。
2. **大小分层 / 通用合并**（Size-Tiered / Universal Compaction）：保留多段按新旧排序的有序段，攒够若干体量相近段或空间放大触及阈值时再整批并成更大段，大幅降低重写次数。

```mermaid title="LSM 的写入、分层合并与点查" description="写入经 WAL 和活跃 MemTable 冻结为 Immutable MemTable 后刷成 L0，合并逐层下推版本。墓碑须保留到无更老值、也无快照依赖时。点查依次检索活跃与不可变 MemTable，再用范围和 Bloom 过滤器逐层排除文件。"
flowchart TB
 subgraph write["写入与合并"]
  w["写 WAL<br/>写活跃 MemTable"] --> imm["冻结为 Immutable<br/>MemTable"]
  imm --> l0["刷为 L0<br/>键范围可重叠"]
  l0 --> l1["合并至 L1 及以下<br/>每层内范围互斥"]
  l1 --> drop["满足回收条件<br/>才丢弃墓碑"]
 end
 subgraph read["点查 · 找到即止"]
  q["查活跃 MemTable"] --> qimm["查 Immutable<br/>MemTable"]
  qimm --> r0["按新旧查 L0"]
  r0 --> rn["逐层定位文件<br/>范围与 Bloom 过滤"]
 end
 class w,q actor
 class imm,qimm state
 class l0,l1 resource
 class drop result
```

合并的正确性红线在**墓碑安全消除**：若底层段 S1 仍存有 `909=paid`，而中间层 S2、S3 合并时就擅自丢掉 `909=DEL`，后续查询穿透到 S1 就会令已删订单死而复生！常见的充分条件是该键在更深层没有被遮蔽的版本，同时丢弃墓碑及本轮合并的旧值不会改变任一活跃快照的可见结果[^snapshot]。反过来，如果一批携带大量墓碑的中间层 SSTable 长期没有遇到同键区间的新写入，这些墓碑也会久留不去、拖累扫描与空间。为此 RocksDB 在分层合并与块表模式下默认开启 `periodic_compaction_seconds`（默认 30 天），定期把超龄 SSTable 主动推入后续合并以回收滞留墓碑与过期数据[^compact]。此外，一旦前台写入长期跑赢后台合并，L0 堆积或待合并字节触顶就会触发**写停顿**（Write Stalls），将写延迟背压传导回前台线程[^stalls]。

### 放大模型、B+ 树与 LSM 工程对照

设有效数据集总字节数为 $N$、MemTable/L0 基准容量为 $M_0$、相邻层容量倍增因子为 $T$（$T \ge 2$ 且 $N > M_0 > 0$），则层数 $L \approx \lceil \log_T(N / M_0) \rceil$；再记当前 L0 重叠文件数为 $\lvert\text{L0}\rvert$、Bloom 过滤器假阳性率为 $\varepsilon \in (0, 1)$、B+ 树有效扇出为 $F$。以下“有 Bloom”点查读放大均以索引块与过滤块已常驻内存缓存为前提。结合 **RUM 猜想**（RUM conjecture），**写放大**（WA）、**读放大**（RA）和**空间放大**（SA）构成不可能同时全优的三角[^rum][^compact]：

| 存储策略 | 写放大 (WA) | 点查读放大（无过滤 / 有 Bloom） | 范围读放大 | 空间放大 (SA) 与峰值风险 |
| --- | --- | --- | --- | --- |
| 分层合并（Leveled） | $O(T \cdot L)$ | 无：$O(L + \lvert\text{L0}\rvert)$；有：期望命中 $O(1 + \varepsilon(L + \lvert\text{L0}\rvert))$，期望缺失 $O(\varepsilon(L + \lvert\text{L0}\rvert))$ | $O(L + \lvert\text{L0}\rvert)$ 路归并 | 理想满底层模型 $1 + \frac{1}{T-1}$（$T=10$ 时 $10/9 \approx 1.111\times$）；局部合并额外开销小 |
| 大小分层（Size-Tiered） | $O(L)$ | 无：$O(T \cdot L)$；有：期望命中 $O(1 + \varepsilon T L)$，期望缺失 $O(\varepsilon T L)$ | $O(T \cdot L)$ 路归并 | 重写/删除下理想模型中可达 $O(T)$；全量合并新旧段共存须预留输出空间 |
| 页式 B+ 树 | 冷叶改写呈页级放大 | 树高取决于叶页数 $P$，约 $1+\log_F P$ | 定位后单叶链顺序扫 | 前述 69.3% 填充假设下约 $1/0.693 \approx 1.44\times$，另计建树或重建的峰值 |

对分层合并的空间上界作展开：假设无快照保留、无额外 L0 积压，最底层已满且恰好存有 $D$ 字节有效数据，向上每层容量至多为下一层的 $1/T$，则所有层稳态空间与 $D$ 之比满足几何级数上界：

$$
\sum_{j=0}^{L-1} T^{-j} < \frac{T}{T-1} = 1 + \frac{1}{T-1}
$$

当 $T = 10$ 时，理论稳态上界是 $10/9 \approx 1.111\times$（而非 $1 + 1/T = 1.10\times$）。相比之下，大小分层允许每一级保留最多 $T-1$ 个互不清理的有序段，遇到大量覆写或墓碑删除时稳态空间放大可达到与 $T$ 同量级的额外占用，执行全量合并期间新旧段并存还须额外预留输出段体积的磁盘空间；它的收益是把写放大压到 $O(L)$，代价是更多的归并段与点查候选。

另一种折中是带消息缓冲的 $B^\varepsilon$-树。内部节点先积攒更新，再把指向同一子树的一批消息一起下推。一次页写可以替多条更新分摊成本；读者则须把沿途尚未下推的消息计入结果。它与 LSM 都利用批处理，节点缓冲与多段有序文件的组织方式仍有区别。[^bepsilon]

## 实验：覆盖索引、合并成本与过滤器误判率

SQL 能直接观测执行计划和堆读取；RocksDB 的原生 C++ 接口暴露合并计数器；布隆过滤器的数学近似则用一小段 Python 核验。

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

PostgreSQL 18.6（8 KiB 块、单会话）的观测结果如下（单列 `ix_tenant` 因需扫完 `tenant = 7` 全部 1,000 行并回表过滤 `minute`，本次选择 `Sort` + `Index Scan` 且打印 `Rows Removed by Filter: 990`，而非 `Heap Fetches`）：

| 索引设计（下界 40000） | 计划节点 | 输出行 | `Heap Fetches` | `Buffers: shared` |
| --- | --- | ---: | ---: | --- |
| 单列 `ix_tenant`，上界 41000 | `Sort` + `Index Scan`（堆过滤丢弃 990 行） | 10 | 不适用（回表扫 1,000 行） | `hit=541 read=3` |
| 复合，上界 41000 | `Index Scan` | 10 | 未单列 | `hit=6 read=2` |
| 覆盖，上界 41000（`VACUUM` 前） | `Index Only Scan` | 10 | `10` | `hit=6 read=3` |
| 覆盖，上界 41000（`VACUUM` 后） | `Index Only Scan` | 10 | `0` | `hit=4` |
| 覆盖，上界 40100（`VACUUM` 后） | `Index Only Scan` | 1 | `0` | `hit=4` |

Part A 批量构建后单列、复合、覆盖索引体积分别为 745,472、2,260,992、3,178,496 字节；Part B 先建索引再逐行插入后，三种设计的 `WAL bytes` 为 13,668,016、13,699,852、14,630,542 字节，最终体积增至 835,584、2,990,080、3,883,008 字节。即使声明了 `INCLUDE (amount)`，在 `VACUUM` 置位 `all-visible` 前，`Index Only Scan` 仍产生 10 次回表验证；清理后才真正降到 0 次。若在 PostgreSQL 18 上把查询改写成跨少租户范围（如 `tenant >= 5 AND tenant <= 8 AND minute = 40007`）触发跳跃扫描，`EXPLAIN ANALYZE` 还会默认输出 `BUFFERS` 统计并附带 `Index Searches` 计数，标明节点内部共发起了多少次树定位探测[^multi][^explain]。如需观察 B+ 树内部元页树高（含前文提到的 `fastroot` / `fastlevel`）与页右链 `btpo_next`，可在测试表存在时追加执行下方探测 SQL（不同运行中块编号各异）[^inspect-bt]：

```sql title="btree_pageinspect_explore.sql"
CREATE EXTENSION IF NOT EXISTS pageinspect;
SELECT magic, version, root, level, fastroot, fastlevel FROM bt_metap('ix_cover');
SELECT blkno, type, live_items, dead_items, avg_item_size, btpo_prev, btpo_next, btpo_level
FROM bt_page_stats('ix_cover', 1);
```

### 实验二：RocksDB 合并策略与选项边界

下面的 C++17 程序向 RocksDB 连续 12 轮覆写相同的 4,096 个偶数键（累计逻辑键值约 3.38 MiB，即 `3,538,944` 字节），比较 `kCompactionStyleLevel` 与 `kCompactionStyleUniversal`[^metrics]。准备 C++17 编译器和 RocksDB 9.10.0 开发库，将源码保存为 `lsm.cc`，用 `c++ -std=c++17 lsm.cc -lrocksdb -pthread -o lsm` 编译。由于代码中启用了 `options.error_if_exists = true`，每次都在新的空工作目录中运行编译产物：

```cpp title="lsm.cc"
#include <rocksdb/db.h>
#include <rocksdb/filter_policy.h>
#include <rocksdb/statistics.h>
#include <rocksdb/table.h>
#include <cstdint>
#include <cstdio>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>

using namespace rocksdb;

void check(const Status& s) {
    if (!s.ok()) throw std::runtime_error(s.ToString());
}
std::string key(int id) {
    char digits[9];
    std::snprintf(digits, sizeof digits, "%08d", id);
    return digits;
}
uint64_t live_sst_bytes(DB& db) {
    uint64_t bytes = 0;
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
    options.write_buffer_size = 64 * 1024;
    options.max_bytes_for_level_base = 256 * 1024;
    options.max_bytes_for_level_multiplier = 4;
    options.level_compaction_dynamic_level_bytes = false;
    options.level0_file_num_compaction_trigger = 4;
    options.statistics = CreateDBStatistics();
    BlockBasedTableOptions table;
    table.filter_policy.reset(NewBloomFilterPolicy(10));
    options.table_factory.reset(NewBlockBasedTableFactory(table));

    DB* opened = nullptr;
    check(DB::Open(options, directory, &opened));
    std::unique_ptr<DB> db(opened);
    const auto before = live_sst_bytes(*db);
    FlushOptions flush;
    flush.wait = true;
    for (int round = 0; round < 12; ++round) {
        const std::string value(64, static_cast<char>('a' + round));
        for (int i = 0; i < 4096; ++i) check(db->Put({}, key(2 * i), value));
        check(db->Flush(flush));
        check(db->WaitForCompact({}));
    }

    auto count = [&](Tickers t) { return options.statistics->getTickerCount(t); };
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
    check(db->Close());
}

int main() {
    try {
        std::cout << "style before_bytes live_sst_bytes wal_bytes "
                  << "flush_bytes compact_bytes bloom_useful\n";
        trial("leveled", kCompactionStyleLevel);
        trial("universal", kCompactionStyleUniversal);
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
```

同一个 3,538,944 B 逻辑写入流，在 RocksDB 9.10.0、关闭压缩、每轮显式 flush 并等待合并完成的配置下得到以下结果。SST 写放大按 `(flush_bytes + compact_bytes) / 3538944` 计算；WAL 另计。[^metrics]

| 策略 | 刷出 SST（B） | 合并写入（B） | SST 写放大 | 最终存活 SST（B） |
| --- | ---: | ---: | ---: | ---: |
| Leveled | 3,986,249 | 4,150,676 | 2.30 倍 | 499,563 |
| Universal | 3,986,247 | 6,434,246 | 2.94 倍 | 497,316 |

两次运行均写了 4,276,224 B WAL。此次 Universal 的合并写入更多，最终存活文件总量却略小；策略名称本身不能预测一轮实验的排序。热点覆写集中在同一键区间、每轮强制等待后台合并，都影响哪些文件会一起重写。`BLOOM_FILTER_USEFUL` 计数是阻止的文件探测次数，一次负查询可能排除多个文件。

### 实验三：布隆过滤器会多读多少次

假设过滤块和索引块已在内存中，一个缺失键经区间剪枝后还有 12 个候选文件。每个文件的假阳性率若为 0.82%，期望误入的数据块数约为 $12 \times 0.0082 = 0.0984$（每个候选至多读一块）。这个期望只用到了各候选的边际概率。实际 I/O 还要扣除缓存命中。

下面用标准库实现一张过滤器。固定哈希与输入，使不同运行可直接对照。保存为 `bloom.py`，用 Python 3 运行。偶数键全部插入，奇数键全部用于负查询，二者不会重合。

```python title="bloom.py"
from hashlib import blake2b
from math import exp

n = 20_000
m = 10 * n
k = 7
bits = bytearray((m + 7) // 8)


def positions(key):
    digest = blake2b(key.to_bytes(8, "little"), digest_size=16).digest()
    start = int.from_bytes(digest[:8], "little")
    step = int.from_bytes(digest[8:], "little") | 1
    for i in range(k):
        yield (start + i * step) % m


def present(key):
    return all(bits[pos // 8] & (1 << (pos % 8)) for pos in positions(key))


for key in range(0, 2 * n, 2):
    for pos in positions(key):
        bits[pos // 8] |= 1 << (pos % 8)

assert all(present(key) for key in range(0, 2 * n, 2))
absent = range(1, 100_000, 2)
observed = sum(present(key) for key in absent) / len(absent)
expected = (1 - exp(-k * n / m)) ** k
print(f"observed={observed:.4%}, approximation={expected:.4%}")
```

本组 50,000 次负查询中，实测误判率为 0.8080%，独立哈希近似为 0.8194%。程序用双重哈希派生七个位置；换一组键、位数或哈希函数，误判次数都可能变化。

## 总结

- 查询 `tenant = 7` 并限定分钟区间时，复合键能把候选记录收拢到连续叶项。`INCLUDE` 扩大叶项换取少读堆页的机会，仍要看可见性映射。
- B-link 在页分裂后靠高键和同层右链修正旧路径。前向游标记下读页时的右邻，避免分裂之后重读已经返回的项。
- LSM 写入先积攒成有序段。合并策略决定写了多少额外字节、查询要检查几段、峰值磁盘要留多大；Bloom 过滤器主要削减缺失点查触发的数据块读取。

有了单表页与索引访问原语，一条多表关联 SQL 还要经历逻辑改写、算子组合与代价评估。下一篇[《数据库内核（五）：查询处理、物理算子与优化器》](/posts/database-internals/query-processing-execution/)追踪 Volcano 与向量化执行器、外部归并排序、三大连接算子及统计基数误差对物理计划的影响。

## 延伸阅读

- [PostgreSQL 18, nbtree README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/nbtree/README)——对照源码注释深入学习 B-link 右链、后缀截断、去重与延迟空页回收
- [RocksDB Wiki: Compaction](https://github.com/facebook/rocksdb/wiki/Compaction) 与 [Block-Based Table Format](https://github.com/facebook/rocksdb/wiki/Rocksdb-BlockBasedTable-Format)——查阅合并触发阈值、Restart Points 与 Ribbon Filter 配置
- [Designing Access Methods: The RUM Conjecture](https://stratos.seas.harvard.edu/files/stratos/files/rum.pdf)——从理论角度系统打通 Read-Update-Memory 三角约束与 $B^\varepsilon$-树连续谱

[^index-design]: [《Database System Concepts》第七版，第 14 章](https://db-book.com/slides-dir/PDF-dir/ch14.pdf)——区分稀疏与稠密索引、可扩展哈希目录倍增以及 B+ 树上抄/上推分裂与删除规则。
[^index-types]: [PostgreSQL 18, Index Types](https://www.postgresql.org/docs/18/indexes-types.html)——界定 B-tree 有序访问与 Hash 索引仅适用等值的范围。
[^innodb]: [MySQL 8.4, Clustered and Secondary Indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html)——说明聚簇主键直接存行、二级索引存主键值及长主键放大代价。
[^btree]: [PostgreSQL 18, B-Tree Indexes](https://www.postgresql.org/docs/18/btree.html)——说明多路平衡树组织与叶页默认 `fillfactor = 90`。
[^hot]: [PostgreSQL 18, HOT README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/README.HOT)——解释 HOT 更新避免索引重写及跨页更新仍须更新全部索引的条件。
[^nbtree]: [PostgreSQL 18, nbtree README](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/nbtree/README)——详述 B-link 高键与右链、两阶段分裂、`BTP_INCOMPLETE_SPLIT`、`btpo_prev` 逆向扫描、扫描游标固定右链、整列后缀截断、去重、`kill_prior_tuple`、`BTREE_NONLEAF_FILLFACTOR = 70` 与 `BTP_HALF_DEAD` → `BTP_DELETED` 延迟页回收协议。
[^split]: [PostgreSQL 18, nbtinsert.c](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/nbtree/nbtinsert.c)——`_bt_insert_parent` 的左右子页解锁时机和父指针补全。
[^yao]: Andrew C. Yao, [On Random 2-3 Trees (Acta Informatica, 1978)](https://doi.org/10.1007/BF00289075)——分析随机插入的 2–3 树，各类节点的比例取决于树模型。
[^multi]: [PostgreSQL 18, Multicolumn Indexes](https://www.postgresql.org/docs/18/indexes-multicolumn.html)——说明前导列、范围截断与 PostgreSQL 18 跳跃扫描条件（含非等值与范围前导条件）。
[^partial]: [PostgreSQL 18, Partial Indexes](https://www.postgresql.org/docs/18/indexes-partial.html)——说明部分索引的 `WHERE` 谓词条件、规划器逻辑蕴含匹配及写维护节省。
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
[^ribbon]: [RocksDB Ribbon Filter](https://rocksdb.org/blog/2021/12/29/ribbon-filter.html) 与 [Tuning Guide](https://github.com/facebook/rocksdb/wiki/RocksDB-Tuning-Guide)——说明 Ribbon Filter 约 25%–30% 空间节省及默认 `write_buffer_size = 64 MiB`、`max_bytes_for_level_base = 256 MiB`。
[^compact]: [RocksDB Compaction](https://github.com/facebook/rocksdb/wiki/Compaction) 与 [Universal Compaction](https://github.com/facebook/rocksdb/wiki/Universal-Compaction)——对比 Leveled 与 Universal/Size-Tiered 的重叠管理、重写成本、空间峰值及 `level_compaction_dynamic_level_bytes`、`periodic_compaction_seconds` 行为。
[^stalls]: [RocksDB, Write Stalls](https://github.com/facebook/rocksdb/wiki/Write-Stalls)——列出 L0 文件数、MemTable 与待合并字节触发写停顿的条件。
[^rum]: Manos Athanassoulis et al., [Designing Access Methods: The RUM Conjecture (EDBT 2016)](https://stratos.seas.harvard.edu/files/stratos/files/rum.pdf)——讨论具体访问方法的开销，并提出读、更新、空间三者无法同时最优的 RUM 猜想。
[^bepsilon]: Gerth Stølting Brodal, Rolf Fagerberg, [Lower Bounds for External Memory Dictionaries (SODA 2003)](https://dl.acm.org/doi/10.5555/644108.644201)——证明外部字典读写下界并提出连接 B+ 树与 LSM 谱系的 $B^\varepsilon$-树（文中记作 $B^\delta$-树）。
[^explain]: [PostgreSQL 18, Using EXPLAIN](https://www.postgresql.org/docs/18/using-explain.html)——解释计划节点、`Rows Removed by Filter`、`Heap Fetches`、`Index Searches`、`BUFFERS` 与 `WAL bytes`。
[^inspect-bt]: [PostgreSQL 18, pageinspect (`bt_metap`, `bt_page_stats`)](https://www.postgresql.org/docs/18/pageinspect.html#PAGEINSPECT-B-TREE-FUNCS)——提供检查 B-tree 元页树高、`fastroot`、`btpo_next` 右链和死项的标准 SQL 函数。
[^metrics]: RocksDB 9.10 的 [`statistics.h`](https://github.com/facebook/rocksdb/blob/v9.10.0/include/rocksdb/statistics.h) 与 [`db.h`](https://github.com/facebook/rocksdb/blob/v9.10.0/include/rocksdb/db.h)——定义 `BLOOM_FILTER_USEFUL`、`WAL_FILE_BYTES`、`FLUSH_WRITE_BYTES`、`COMPACT_WRITE_BYTES` 与文件大小属性接口。
