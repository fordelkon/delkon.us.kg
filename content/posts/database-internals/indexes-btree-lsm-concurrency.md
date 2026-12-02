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
- **二级索引**（secondary index）：按逻辑身份划分，指主索引之外的附加索引。在 InnoDB 中，二级索引也是非聚簇索引，但叶子存的不是物理槽号而是主键值——这让主键页分裂搬动行时二级索引不必跟着改地址，代价是长主键（如 UUID）会撑胖所有二级索引，且二级回表需要再走一遍主键 B+ 树[^innodb]。

为什么现代磁盘引擎普遍选 **B+ 树**（B+ tree）而非经典 **B 树**（B-tree，内部节点也存放记录载荷）？核心原因有两条[^btree][^index-design]：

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

把根页和叶页都算入高度，有效扇出取 $F \approx 282$。三层树约可寻址 $F^2$ 个叶页，即约 79,524 页。四层树约可寻址 $F^3$ 个叶页，即约 2,243 万页。若页长为 8 KiB，对应的叶页容量分别约为 621 MiB 和 171 GiB。

相反，**批量加载**（bulk loading）对已排序数据自底向上建树。PostgreSQL 默认为叶页设置可调的 `fillfactor = 90`，非叶内部页则固定采用 `BTREE_NONLEAF_FILLFACTOR = 70`[^btree][^nbtree]：自底向上建树无需中途分裂即可把叶页填到约 90%，体积明显小于先建索引再乱序插入，同时为内部路标预留 30% 空隙以免后续叶页微增就立即触发上层连锁分裂。

页满或稀疏时，叶层与内部层的操作规则迥异[^index-design]：

- **叶子分裂采用上抄**（copy-up）：拆为 $L$ 与 $R$ 时所有真实键必须留存叶层，将 $R$ 最小键复制一份连同右指针写进父页。
- **内部分裂采用上推**（push-up）：内部路标只作路由，把中位分隔键直接提取并上推至父页，不在原内部页保留副本。
- **删除的重分配与合并**（redistribute vs merge）：教材规定半满以下向兄弟借项或合并；但生产库通常延迟合并。

:::tip[为什么 PostgreSQL 删除行不立即触发半满合并]
如果删除一笔订单就把不到半满的叶页合并、再插一笔又分裂，边界负载会产生严重的页抖动与上层闩锁阻塞。更重要的是，PostgreSQL `nbtree` 索引叶项根本不保存 MVCC 版本或事务字段：`DELETE` 只在堆页更新元组的 `t_xmax`，**从不修改或标记任何索引条目**。直到后续索引扫描回查堆页确认某条目已对所有并发事务彻底死亡，扫描才会通过 `kill_prior_tuple` 为该索引项行指针置位 `LP_DEAD` 提示位以跳过后续重复回表（PostgreSQL 14+ 还会在叶页将满分裂前先执行自底向上索引删除，清理因非 HOT 更新堆积的死版本项）。随后 `VACUUM` 借助 `btpo_cycleid` 识别扫描期间的并发页分裂并批量清理死项；仅当非最右叶页被彻底清空时，才分两步并发摘除空页：先从父节点摘除下行指针并将该页标为 `BTP_HALF_DEAD`，再解开兄弟指针并标为 `BTP_DELETED`（记录安全事务界限，待所有更早并发读扫描与快照结束后再由空闲空间映射回收）[^nbtree]。
:::

### 物理布局优化：后缀截断、去重与复合索引

1. **后缀截断**（suffix truncation）：PostgreSQL 12+ 的 `_bt_truncate` 执行的是整列级后缀截断，而非单字符串列内部的字节前缀压缩。构建内部路标时，只要前导键列已经足以区分左页尾项与右页首项，`_bt_truncate` 就直接剥除多余的尾部键列以及全部 `INCLUDE` 非键载荷（仅在同键值跨页时保留堆 `ctid` 决胜位），并在分裂容差内优先挑选能截掉最多后缀列的分裂点，显著缩小内部导航项、拉高复合键内部扇出[^nbtree]。
2. **叶项倒排去重**（posting-list deduplication）：PostgreSQL 13+ 将 `tenant_id` 等重复键合并为单份键加有序 `ctid` 列表，大幅缩小低基数单列索引体积[^nbtree]。
3. **复合索引、范围截断与跳跃扫描**：`(tenant, minute)` 先按租户聚合再按分钟排序。反过来 `(minute, tenant)` 中 `minute >= 40000 AND minute < 41000` 范围条件会截断后续列 `tenant = 7` 的精确定位（但后导列仍可在叶层作过滤）。PostgreSQL 18 在 `nbtree` 正式支持**跳跃扫描**（Skip Scan）：当前导列基数较低时，不仅在完全省略前导列时生效，对前导列带范围或不等条件（例如 `tenant >= 5 AND tenant <= 8 AND minute = 40007`）同样也能依次步进不同的前导值并探测后导列；同时 `EXPLAIN ANALYZE` 新增 `Index Searches` 计数以显示单次扫描节点内实际执行了多少次离散树定位[^multi][^explain]。
4. **部分索引**（partial index）：如果查询长期只聚焦全表中占比很小的一类热点子集，可以用 `WHERE` 谓词只索引满足条件的行[^partial]：

```sql
CREATE INDEX ix_pending_tenant ON ix_orders (tenant, minute) WHERE status = 'pending';
```

只有满足 `status = 'pending'` 的记录才会写进这棵 B+ 树，从而显著缩小索引树高与缓冲池占用，也让非目标状态的写入完全省去维护索引的开销；只要查询的 `WHERE` 条件在逻辑上蕴含该谓词，优化器就能选用它[^partial]。即便 `status` 不在索引键列中，若查询无需输出 `status` 且对应堆页已在可见性映射标为 `all-visible`，同样可以走 `Index Only Scan`。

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

#### PostgreSQL B-link 树：High Key、右链与无锁耦合演进

PostgreSQL `nbtree` 采用 Lehman–Yao **B-link 树**（B-link tree）架构，进一步彻底免除读者下行的双页耦合[^nbtree][^blink]：

1. 每个非最右页维护同层**右链**（right-link `btpo_next`）和**高键**（high key，本页键值的严格上界，等于分裂后新右页的首键或截断后的分隔键）。
2. 分裂自底向上两阶段发布：写者同时持左页 $L$ 与新右页 $R$（尚未对外可见）的 `X` 闩锁搬移半页数据，严格在释放 $L$ 的 `X` 闩锁之前把 $L.\text{high\_key}$ 更新为 $R$ 的首键、将 $L.\text{right\_link}$ 指向 $R$（PostgreSQL 同时置位 `BTP_INCOMPLETE_SPLIT` 标记），随后立即释放叶子闩锁，再向上把 `(split_key, R)` 插入父节点并清除该标记[^nbtree]。
3. **读者无耦合右移纠偏**：读者下行时先释放父页 `S` 闩锁再加子页 `S` 闩锁，任意时刻最多只持一页 `S` 闩锁。设左页 $L$ 保留 `40007 .. 40407`、新右页 $R$ 接管 `40507 .. 40907`，因此 $L$ 的 `high_key = 40507`。若读者沿尚未更新的过时父指针落到 $L$ 并发现目标键 `40907 >= high_key`（`40907 >= 40507`），直接释放 $L$ 闩锁并顺 `right_link` 前往 $R$ 即可补齐，无需回退重试。

```mermaid title="分裂后按右链找到键 40907" description="父页尚未登记新右页 R，查找先落到左页 L。L 的 high_key 为右页首键 40507，目标键 40907 >= 40507，读者沿已发布的右链前进一次即可命中。"
flowchart TB
 parent["父页 · 查找 40907"] -->|旧下行指针| left["左页 L<br/>40007 … 40407<br/>high_key = 40507"]
 left -->|"40907 >= high_key(40507)"| link["读取 L.right_link"]
 link --> right["右页 R<br/>40507 … 40907"]
 class parent actor
 class left,right resource
 class link state
```

整个协议之所以无死锁，依赖严格的加闩锁偏序：多页持闩锁只能沿着**从左到右**（`btpo_next`）和**自底向上**（子页先于父页，元页最后）的方向获取；读者从不从父向子耦合持闩锁[^nbtree]。这也解释了为什么利用 `btpo_prev` 做**逆向扫描**（如 `ORDER BY minute DESC`）时不能在持右页闩锁的同时直接去加左邻页闩锁——逆向耦合会与从左向右推进的分裂形成环路死锁，因此 `nbtree` 必须先释放当前页闩锁再去加 `btpo_prev` 闩锁，随后核对 `btpo_next` 并在必要时顺右链补齐并发分裂移出的项[^nbtree]。

同样地，前向范围扫描要防另一类并发重读：若游标读完 $L$ 释放闩锁后，写者才把 $L$ 的后半段拆进 $R$，游标若释放闩锁后再回头读 $L$ 的新右链就会重复吐出刚才看过的条目。因此扫描游标必须在持有 $L$ 的 `S` 闩锁读取匹配项的同一时刻，就记住当时的 `right_link`[^nbtree]。如果在释放叶子闩锁后、更新父页前发生延迟或故障，遗留的 `BTP_INCOMPLETE_SPLIT` 标记会指引下一个落到该子树的插入或页清理操作先代为补插父指针；而根页分裂会使元页 `root` 与 `level` 抬高一层，反之大量删除使高层退化为单子链时，`VACUUM` 会推进元页里的 `fastroot` 与 `fastlevel` 跳过冗余单叉上层[^nbtree][^inspect-bt]。

为了在真实多线程调度下验证 B-link 的无耦合右移语义，下面切到 C++17（利用标准库的 `std::shared_mutex` 读者/写者闩锁与原生 OS 线程 `std::thread`，避开解释器全局锁对并发交错的干扰）。程序用 `blink_latch.cc` 构造一层动态分裂的 B-link 叶链：先预埋 1,000 个键，再由 4 个写线程并发插满至 5,000 键并高频分裂（释放叶闩锁后故意让出调度暴露过时父指针窗口），同时 4 个读线程无父子耦合地反复检索预埋键：

```cpp title="blink_latch.cc"
#include <algorithm>
#include <atomic>
#include <climits>
#include <deque>
#include <iostream>
#include <mutex>
#include <shared_mutex>
#include <thread>
#include <vector>

struct Leaf {
    mutable std::shared_mutex mu;
    int high_key = INT_MAX;
    Leaf* right_link = nullptr;
    std::vector<int> keys;
};
struct Downlink { int sep; Leaf* leaf; };

struct BLinkLayer {
    explicit BLinkLayer(size_t cap) : cap(cap) { downlinks.push_back({INT_MIN, alloc()}); }
    Leaf* alloc() { std::lock_guard<std::mutex> lk(pool_mu); return &pool.emplace_back(); }
    static auto slot(const std::vector<Downlink>& d, int key) {
        return std::upper_bound(d.begin(), d.end(), key,
            [](int k, const Downlink& e) { return k < e.sep; });
    }
    Leaf* descend(int key) const {
        std::shared_lock<std::shared_mutex> plk(parent_mu);
        return (slot(downlinks, key) - 1)->leaf;
    }
    void insert(int key) {
        for (Leaf* cur = descend(key);;) {
            std::unique_lock<std::shared_mutex> lk(cur->mu);
            if (key >= cur->high_key && cur->right_link) {
                Leaf* next = cur->right_link; lk.unlock(); cur = next; continue;
            }
            auto it = std::lower_bound(cur->keys.begin(), cur->keys.end(), key);
            if (it != cur->keys.end() && *it == key) return;
            cur->keys.insert(it, key);
            if (cur->keys.size() <= cap) return;
            size_t mid = cur->keys.size() / 2;
            Leaf* right = alloc();
            right->keys.assign(cur->keys.begin() + mid, cur->keys.end());
            cur->keys.erase(cur->keys.begin() + mid, cur->keys.end());
            right->high_key = cur->high_key; right->right_link = cur->right_link;
            int sep = right->keys.front();
            // Publish high_key and right_link strictly before releasing leaf latch.
            cur->high_key = sep; cur->right_link = right;
            lk.unlock();
            std::this_thread::yield(); // Expose stale-parent window to readers.
            splits.fetch_add(1, std::memory_order_relaxed);
            std::unique_lock<std::shared_mutex> plk(parent_mu);
            downlinks.insert(slot(downlinks, sep), {sep, right});
            return;
        }
    }
    bool find(int key, int& hops) const {
        for (Leaf* cur = descend(key);;) {
            std::shared_lock<std::shared_mutex> lk(cur->mu);
            if (key >= cur->high_key && cur->right_link) {
                Leaf* next = cur->right_link; lk.unlock(); cur = next; ++hops; continue;
            }
            return std::binary_search(cur->keys.begin(), cur->keys.end(), key);
        }
    }
    size_t cap;
    mutable std::shared_mutex parent_mu;
    std::vector<Downlink> downlinks;
    std::mutex pool_mu;
    std::deque<Leaf> pool;
    std::atomic<int> splits{0};
};

int main() {
    BLinkLayer tree(8);
    for (int k = 40000; k < 45000; k += 5) tree.insert(k);
    std::atomic<int> misses{0}, total_hops{0}, total_probes{0};
    std::vector<std::thread> ths;
    for (int t = 1; t <= 4; ++t) ths.emplace_back([&, t] {
        for (int k = 40000 + t; k < 45000; k += 5) tree.insert(k);
    });
    for (int t = 0; t < 4; ++t) ths.emplace_back([&, t] {
        int hops = 0, miss = 0, probes = 0;
        for (int r = 0; r < 60; ++r) for (int k = 40000 + 5 * t; k < 45000; k += 20) {
            if (!tree.find(k, hops)) ++miss;
            ++probes;
        }
        misses += miss; total_hops += hops; total_probes += probes;
    });
    for (auto& th : ths) th.join();
    std::cout << "splits=" << tree.splits << " leaves=" << tree.downlinks.size()
              << " probes=" << total_probes << " misses=" << misses
              << " right_link_hops=" << total_hops << '\n';
}
```

用 `clang++ -std=c++17 -O2 -pthread blink_latch.cc -o blink_latch && ./blink_latch` 编译运行后的一组实测输出（受线程调度交错影响，每次运行的 `splits`/`leaves` 与 `right_link_hops` 会略微浮动，但 `leaves == splits + 1` 与 `misses=0` 恒成立）：

```text
splits=759 leaves=760 probes=60000 misses=0 right_link_hops=30
```

60,000 次并发点查在数百次分裂交错中零漏查（`misses=0`），并实打实触发了 30 次 `right_link` 右移纠偏，印证了严格在释放旧叶闩锁前发布 `high_key` 与 `right_link` 的正确性。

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

经典布隆过滤器不能通过清空比特删除键，因为其他键可能占了同一位。SSTable 本身不可变，可以在生成时一次建好过滤器。墓碑键也要加入，否则查询可能跳过删除标记，读回旧值。回到篇首的订单查询 `(tenant, minute)`：通用范围扫描无法利用整键过滤器，但若把键编码为 `tenant:minute` 并通过 `prefix_extractor` 抽取 `tenant` 前缀，RocksDB 的**前缀布隆过滤器**（Prefix Bloom filter）就会把前缀也写入过滤器[^bloom]。当执行 `tenant = 7 AND minute >= 40000` 这类前缀区间探测（`Seek("7:40000")` 配合 `prefix_same_as_start`）时，即便某张 SSTable 的 `[min_key, max_key]` 在数值跨度上包含租户 7，只要它实际不含租户 7 的任何记录，Prefix Bloom 依然能直接否决整张表。此外，内存紧张时可选用 **Ribbon 过滤器**（Ribbon filter）[^ribbon]：它把成员集合编码为稀疏带状线性方程组求解而非独立哈希置位，在相同假阳性率下可比标准 Bloom 再省约 25%–30% 内存，代价是构建时 CPU 开销略高，适合驻留时间长的底层大 SSTable[^bloom][^ribbon]。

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

合并的正确性红线在**墓碑安全消除**：若最老层 S1 仍存有 `909=paid`，而中间层 S2、S3 合并时就擅自丢掉 `909=DEL`，后续查询穿透到 S1 就会令已删订单死而复生！物理清除墓碑必须同时确认更深处再无任何旧版本且没有早于该墓碑的活跃快照[^snapshot]。反过来，如果一批携带大量墓碑的中间层 SSTable 长期没有遇到同键区间的新写入，这些墓碑也会久留不去、拖累扫描与空间。为此 RocksDB 在分层合并与块表模式下默认开启 `periodic_compaction_seconds`（默认 30 天），定期把超龄 SSTable 主动推入后续合并以回收滞留墓碑与过期数据[^compact]。此外，一旦前台写入长期跑赢后台合并，L0 堆积或待合并字节触顶就会触发**写停顿**（Write Stalls），将写延迟背压传导回前台线程[^stalls]。

### 放大模型、B+ 树与 LSM 工程对照

设有效数据集总字节数为 $N$、MemTable/L0 基准容量为 $M_0$、相邻层容量倍增因子为 $T$（$T \ge 2$ 且 $N > M_0 > 0$），则层数 $L \approx \lceil \log_T(N / M_0) \rceil$；再记当前 L0 重叠文件数为 $\lvert\text{L0}\rvert$、Bloom 过滤器假阳性率为 $\varepsilon \in (0, 1)$、B+ 树有效扇出为 $F$。以下“有 Bloom”点查读放大均以索引块与过滤块已常驻内存缓存为前提。结合 **RUM 猜想**（RUM conjecture），**写放大**（WA）、**读放大**（RA）和**空间放大**（SA）构成不可能同时全优的三角[^rum][^compact]：

| 存储策略 | 写放大 (WA) | 点查读放大（无过滤 / 有 Bloom） | 范围读放大 | 空间放大 (SA) 与峰值风险 |
| --- | --- | --- | --- | --- |
| 分层合并（Leveled） | $O(T \cdot L)$ | 无：$O(L + \lvert\text{L0}\rvert)$；有：命中 $O(1 + \varepsilon(L + \lvert\text{L0}\rvert))$，缺失 $O(\varepsilon(L + \lvert\text{L0}\rvert))$ | $O(L + \lvert\text{L0}\rvert)$ 路归并 | 稳态上界 $1 + \frac{1}{T-1}$（$T=10$ 时 $10/9 \approx 1.111\times$）；局部合并额外开销小 |
| 大小分层（Size-Tiered） | $O(L)$ | 无：$O(T \cdot L)$；有：命中 $O(1 + \varepsilon T L)$，缺失 $O(\varepsilon T L)$ | $O(T \cdot L)$ 路归并 | 重写/删除下稳态可达 $O(T)$；全量合并新旧段共存须预留额外空间 |
| 页式 B+ 树 | 冷叶改写呈页级放大 | 树高 $O(\log_F N)$ | 定位后单叶链顺序扫 | 前述 69.3% 填充假设下约 $1/0.693 \approx 1.44\times$，无全库双份峰值 |

对分层合并的空间上界作展开：若最底层（第 $L-1$ 层）存有 $D$ 字节有效数据，向上每层容量至多为下一层的 $1/T$，则所有层稳态空间与 $D$ 之比满足几何级数上界：

$$
\sum_{j=0}^{L-1} T^{-j} < \frac{T}{T-1} = 1 + \frac{1}{T-1}
$$

当 $T = 10$ 时，理论稳态上界是 $10/9 \approx 1.111\times$（而非 $1 + 1/T = 1.10\times$）。相比之下，大小分层允许每一级保留最多 $T-1$ 个互不清理的有序段，遇到大量覆写或墓碑删除时稳态空间放大即可达 $O(T)$，执行全量合并期间新旧段并存还须额外预留输出段体积的磁盘空间；它的收益是把写放大压到 $O(L)$，代价值守在更多的归并段数与读放大。

LSM 与 B+ 树并非割裂两端。文献中的 $B^\varepsilon$-树[^bepsilon]（为避免与前文 Bloom 假阳性率 $\varepsilon$ 混淆，以下记作 $B^\delta$-树，参数 $\delta \in (0, 1]$）在容量为 $B$ 的每个内部节点保留 $O(B^\delta)$ 路扇出，并将节点内其余 $B - B^\delta = \Theta(B)$ 空间划为消息缓冲区（平均每路子节点分得 $\Omega(B^{1-\delta})$ 缓冲）：$\delta = 1$ 时缓冲消失，退化为原地更新的 B+ 树；$\delta \to 0$ 时扇出缩至 $O(1)$、内部节点几乎全作批处理下推缓冲，演变为延迟归并的 LSM 树[^bepsilon]。

## 实验：PG 覆盖索引、RocksDB 合并与 Python 放大模拟

下面三组实验按问题边界选用三种工具语言：实验一用 SQL 配合 `EXPLAIN` 与 `pageinspect` 直接观察 PostgreSQL 18.6 的真实 `nbtree` 计划、可见性与 WAL 字节；实验二用 C++17 直连 RocksDB 9.10.0 原生接口与统计计数器；实验三用零依赖 Python 标准库精确实现布隆过滤器与多层级放大核算。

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

PostgreSQL 18.6（8 KiB 块、单会话）的观测结果如下（该轮会话仅记录了复合与覆盖索引的 `Buffers: shared` 计数；单列 `ix_tenant` 因需扫完 `tenant = 7` 全部 1,000 行并回表过滤 `minute`，固定走 `Sort` + `Index Scan` 且打印 `Rows Removed by Filter: 990`，而非 `Heap Fetches`）：

| 索引设计（下界 40000） | 计划节点 | 输出行 | `Heap Fetches` | `Buffers: shared` |
| --- | --- | ---: | ---: | --- |
| 单列 `ix_tenant`，上界 41000 | `Sort` + `Index Scan`（堆过滤丢弃 990 行） | 10 | 不适用（回表扫 1,000 行） | 未记录（按堆页分布读取） |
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

下面的 C++17 程序向 RocksDB 连续 12 轮覆写相同的 4,096 个偶数键（累计逻辑键值约 3.38 MiB，即 `3,538,944` 字节），比较 `kCompactionStyleLevel` 与 `kCompactionStyleUniversal`[^metrics]。准备 C++17 编译器和 RocksDB 9.10.0 开发库，将源码保存为 `lsm.cc`，用 `c++ -std=c++17 lsm.cc -lrocksdb -pthread -o lsm` 编译。由于代码中启用了 `options.error_if_exists = true`，每次运行或重跑前请先清理残留目录（如 `rm -rf leveled universal`），再执行 `./lsm`：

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
    options.write_buffer_size = 64 * 1024;
    options.max_bytes_for_level_base = 256 * 1024;
    options.max_bytes_for_level_multiplier = 4;
    options.level_compaction_dynamic_level_bytes = false;
    options.level0_file_num_compaction_trigger = 4;
    options.statistics = CreateDBStatistics();
    BlockBasedTableOptions table;
    table.filter_policy.reset(NewBloomFilterPolicy(10));
    options.table_factory.reset(NewBlockBasedTableFactory(table));

    std::unique_ptr<DB> db;
    check(DB::Open(options, directory, &db));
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
            throw std::runtime_error(
                "expected miss for " + key(i) + ": " + status.ToString());
        }
    }
    std::cout << directory << ' ' << before << ' ' << live_sst_bytes(*db)
              << ' ' << count(WAL_FILE_BYTES) << ' ' << count(FLUSH_WRITE_BYTES)
              << ' ' << count(COMPACT_WRITE_BYTES)
              << ' ' << count(BLOOM_FILTER_USEFUL) - previous_exclusions << '\n';
    check(db->Close());
    db.reset();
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

运行后可按表头逐项核对两类策略的指标分叉：用 `(flush_bytes + compact_bytes) / 3538944` 计算 SST 写放大，并对照 `live_sst_bytes` 与 `bloom_useful`（4,096 个奇数缺失键探查中 Bloom 过滤器拦截的次数）[^metrics]。在收紧到 64 KiB `write_buffer_size` 与 256 KiB `max_bytes_for_level_base` 后，12 轮覆写既会迫使活跃数据集溢出 L1 进入 L2+，又能让两种策略拉开结构差异：`leveled` 会产生更多层间 `COMPACT_WRITE_BYTES` 换取更紧凑的 `live_sst_bytes` 与更少的重叠段过滤检查；`universal` 则倾向保留多个历史有序段（除非空间放大触及 `CompactionOptionsUniversal::max_size_amplification_percent` 触发全段大合并），表现出更高的 `live_sst_bytes` 与成倍增加的 `bloom_useful` 过滤排除次数。

:::note[为什么必须关闭 `level_compaction_dynamic_level_bytes` 并收紧阈值？]
RocksDB 默认 `write_buffer_size = 64 MiB`、`max_bytes_for_level_base = 256 MiB`[^ribbon]——若按默认值跑 3.38 MiB 小实验，全部数据连一层 L1 都填不满，根本不会触发多层放大。更关键的是，RocksDB 8.4 至 9.10 默认开启 `level_compaction_dynamic_level_bytes = true`[^compact]：内核会按底层（默认 7 层中的 L6）实际数据量自底向上反推各层目标，使小规模写入直接从 L0 落进 L6，而非按 `L1 -> L2 -> L3` 逐级溢出。实验源码显式关闭该开关并收紧阈值，才能在小数据量下复现传统自顶向下的多层合并行为。
:::

### 实验三：布隆过滤器与多层级放大模拟

下面的 Python 模拟器先用 `blake2b` 双重哈希实现真实 $k$-哈希布隆过滤器实测误判率，再在 12,000 次 80/20 热点倾斜写入流下同场对比多层 Leveled（$T=4$，可抵达 $L_3$）、Size-Tiered（$T=4$）与 16 页缓冲池 B+ 树的放大指标。需要注意，这里的写放大与空间放大**仅统计 SSTable 与 B+ 树叶页载荷 I/O，不计入 WAL 日志与 B+ 树内部导航页**；空间放大同时输出稳态最终值 `final` 与全过程瞬时峰值 `peak`（自活跃键达到 128 个后开始记录，避开空表初期 1 键占满整页的分母失真）：

```python title="lsm_bloom_amp_sim.py"
from __future__ import annotations

import bisect
import hashlib
import math
import random
from collections import OrderedDict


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
        theory = (1.0 - math.exp(-bf.k * n_keys / bf.m)) ** bf.k
        print(
            f"m/n={bpk:2d} | k={bf.k:2d} | theory_fpr={theory:.4%} | "
            f"empirical_fpr={fp / n_probes:.4%}"
        )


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


def simulate_leveled(
    writes: list[int], probes: list[int], mem_cap: int = 64, ratio: int = 4
) -> dict[str, float]:
    mem: dict[int, int] = {}
    l0: list[SSTable] = []
    levels: dict[int, list[SSTable]] = {1: [], 2: [], 3: []}
    live_keys: set[int] = set()
    sst_written = 0
    peak_sa = 0.0
    eb = 128

    def total_bytes() -> int:
        return sum(s.bytes_size(eb) for s in l0) + sum(
            s.bytes_size(eb) for lv in levels.values() for s in lv
        )

    def record_sa(extra_bytes: int = 0) -> None:
        nonlocal peak_sa
        if len(live_keys) >= 128:
            peak_sa = max(peak_sa, (total_bytes() + extra_bytes) / (len(live_keys) * eb))

    def compact(lvl: int) -> None:
        nonlocal sst_written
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
        chunk = mem_cap * 2
        new_tbls = [
            SSTable({k: merged[k] for k in keys[i : i + chunk]}, target_lvl)
            for i in range(0, len(keys), chunk)
        ]
        out_b = sum(t.bytes_size(eb) for t in new_tbls)
        sst_written += out_b
        record_sa(sum(s.bytes_size(eb) for s in sources) + out_b)
        levels[target_lvl] = sorted(keep + new_tbls, key=lambda t: t.min_k)
        max_b = (mem_cap * ratio * eb) * (ratio ** (target_lvl - 1))
        while sum(s.bytes_size(eb) for s in levels[target_lvl]) > max_b:
            compact(target_lvl)

    for seq, key in enumerate(writes):
        mem[key] = seq
        live_keys.add(key)
        if len(mem) >= mem_cap:
            tbl = SSTable(dict(mem), 0)
            l0.append(tbl)
            sst_written += tbl.bytes_size(eb)
            record_sa()
            mem.clear()
            if len(l0) >= ratio:
                compact(0)
    if mem:
        tbl = SSTable(dict(mem), 0)
        l0.append(tbl)
        sst_written += tbl.bytes_size(eb)
        record_sa()

    all_t = list(reversed(l0)) + [t for lv in sorted(levels) for t in levels[lv]]
    no_bf, bf = eval_misses(all_t, probes)
    max_lvl = max((lv for lv, ts in levels.items() if ts), default=0)
    final_sa = total_bytes() / (len(live_keys) * eb)
    return {
        "wa": sst_written / (len(writes) * eb),
        "miss_no_bf": no_bf,
        "miss_bf": bf,
        "range_runs": len(l0) + sum(1 for lv in levels.values() if lv),
        "max_lvl": max_lvl,
        "final_sa": final_sa,
        "peak_sa": max(peak_sa, final_sa),
    }


def simulate_size_tiered(
    writes: list[int], probes: list[int], mem_cap: int = 64, ratio: int = 4
) -> dict[str, float]:
    mem: dict[int, int] = {}
    tiers: dict[int, list[SSTable]] = {0: [], 1: [], 2: [], 3: []}
    live_keys: set[int] = set()
    sst_written = 0
    peak_sa = 0.0
    eb = 128

    def total_bytes() -> int:
        return sum(s.bytes_size(eb) for lv in tiers.values() for s in lv)

    def record_sa(extra_bytes: int = 0) -> None:
        nonlocal peak_sa
        if len(live_keys) >= 128:
            peak_sa = max(peak_sa, (total_bytes() + extra_bytes) / (len(live_keys) * eb))

    def compact(tier: int) -> None:
        nonlocal sst_written
        runs = tiers[tier]
        tiers[tier] = []
        merged: dict[int, int] = {}
        for r in runs:
            merged.update(r.data)
        out = SSTable(merged, tier + 1)
        out_b = out.bytes_size(eb)
        sst_written += out_b
        record_sa(sum(r.bytes_size(eb) for r in runs) + out_b)
        tiers.setdefault(tier + 1, []).append(out)
        if len(tiers[tier + 1]) >= ratio:
            compact(tier + 1)

    for seq, key in enumerate(writes):
        mem[key] = seq
        live_keys.add(key)
        if len(mem) >= mem_cap:
            tbl = SSTable(dict(mem), 0)
            tiers[0].append(tbl)
            sst_written += tbl.bytes_size(eb)
            record_sa()
            mem.clear()
            if len(tiers[0]) >= ratio:
                compact(0)
    if mem:
        tbl = SSTable(dict(mem), 0)
        tiers[0].append(tbl)
        sst_written += tbl.bytes_size(eb)
        record_sa()

    all_t = [t for lv in sorted(tiers) for t in reversed(tiers[lv])]
    no_bf, bf = eval_misses(all_t, probes)
    final_sa = total_bytes() / (len(live_keys) * eb)
    return {
        "wa": sst_written / (len(writes) * eb),
        "miss_no_bf": no_bf,
        "miss_bf": bf,
        "range_runs": len(all_t),
        "final_sa": final_sa,
        "peak_sa": max(peak_sa, final_sa),
    }


def simulate_btree_buffered(
    writes: list[int], page_cap: int = 32, buffer_pages: int = 16
) -> dict[str, float]:
    page_size = 4096
    eb = 128
    leaves: list[list[int]] = [[]]
    leaf_ids: list[int] = [0]
    fence_mins: list[int] = [-1]
    next_pid = 1
    lru: OrderedDict[int, None] = OrderedDict()
    dirty: set[int] = set()
    page_writes = splits = live_keys = 0
    peak_sa = 0.0

    def touch_page(pid: int) -> None:
        nonlocal page_writes
        if pid in lru:
            lru.move_to_end(pid)
        elif len(lru) >= buffer_pages:
            victim, _ = lru.popitem(last=False)
            if victim in dirty:
                page_writes += 1
                dirty.remove(victim)
        lru[pid] = None
        dirty.add(pid)

    for key in writes:
        idx = max(0, bisect.bisect_right(fence_mins, key) - 1)
        touch_page(leaf_ids[idx])
        leaf = leaves[idx]
        pos = bisect.bisect_left(leaf, key)
        if pos < len(leaf) and leaf[pos] == key:
            continue
        leaf.insert(pos, key)
        live_keys += 1
        if len(leaf) > page_cap:
            splits += 1
            mid = len(leaf) // 2
            right = leaf[mid:]
            leaves[idx] = leaf[:mid]
            leaves.insert(idx + 1, right)
            new_pid = next_pid
            next_pid += 1
            leaf_ids.insert(idx + 1, new_pid)
            fence_mins.insert(idx + 1, right[0])
            touch_page(new_pid)
        if live_keys >= 128:
            peak_sa = max(peak_sa, (len(leaves) * page_size) / (live_keys * eb))

    page_writes += len(dirty)
    final_sa = (len(leaves) * page_size) / (live_keys * eb)
    return {
        "wa": (page_writes * page_size) / (len(writes) * eb),
        "splits": splits,
        "final_sa": final_sa,
        "peak_sa": max(peak_sa, final_sa),
    }


run_bloom_experiment()
rng = random.Random(42)
writes = [
    rng.randrange(0, 600, 2) if rng.random() < 0.8 else rng.randrange(600, 6000, 2)
    for _ in range(12000)
]
absent_probes = list(range(1, 5001, 2))
lev = simulate_leveled(writes, absent_probes)
st = simulate_size_tiered(writes, absent_probes)
bt = simulate_btree_buffered(writes)
print(f"\n=== Amplification Simulator ({len(writes):,} hot-skewed writes, 128B/entry) ===")
print(
    f"Leveled (T=4, L1..L{lev['max_lvl']}) | WA={lev['wa']:.2f}x | "
    f"miss(noBF/BF)={lev['miss_no_bf']:.2f}/{lev['miss_bf']:.3f} | "
    f"runs={lev['range_runs']} | SA(final/peak)={lev['final_sa']:.2f}/{lev['peak_sa']:.2f}x"
)
print(
    f"Size-Tiered (T=4)        | WA={st['wa']:.2f}x | "
    f"miss(noBF/BF)={st['miss_no_bf']:.2f}/{st['miss_bf']:.3f} | "
    f"runs={st['range_runs']} | SA(final/peak)={st['final_sa']:.2f}/{st['peak_sa']:.2f}x"
)
print(
    f"B+Tree (16p buf)         | WA={bt['wa']:.2f}x | splits={bt['splits']} | "
    f"SA(final/peak)={bt['final_sa']:.2f}/{bt['peak_sa']:.2f}x"
)
```

下面的输出对照了布隆过滤器的误判率，以及三种索引策略的放大指标。

```text
=== Bloom Filter FPR Verification (n=20,000) ===
m/n= 4 | k= 3 | theory_fpr=14.6892% | empirical_fpr=14.6080%
m/n= 8 | k= 6 | theory_fpr=2.1577% | empirical_fpr=2.1920%
m/n=10 | k= 7 | theory_fpr=0.8194% | empirical_fpr=0.8080%
m/n=12 | k= 8 | theory_fpr=0.3142% | empirical_fpr=0.3380%
m/n=16 | k=11 | theory_fpr=0.0459% | empirical_fpr=0.0420%

=== Amplification Simulator (12,000 hot-skewed writes, 128B/entry) ===
Leveled (T=4, L1..L3) | WA=5.17x | miss(noBF/BF)=4.88/0.049 | runs=6 | SA(final/peak)=1.11/2.36x
Size-Tiered (T=4)        | WA=2.27x | miss(noBF/BF)=9.99/0.082 | runs=10 | SA(final/peak)=2.08/2.90x
B+Tree (16p buf)         | WA=10.14x | splits=81 | SA(final/peak)=1.40/1.69x
```

在这组输入和模拟器计量口径下：`m/n=10, k=7` 实测误判率 `0.8080%` 贴合理论 `0.8194%`；Size-Tiered 写放大最低（`2.27x`），却因多代有序段长期共存录得 `2.08x` 稳态空间放大、`2.90x` 瞬时峰值和 10 个查表段；Leveled 逐级推进到 `L3`，用更高的写放大（`5.17x`）将稳态空间放大压低到 `1.11x`（瞬时合并峰值 `2.36x`）并减少范围归并段数（`runs=6`），10-bit 布隆过滤将两者的缺失点查探测均压低两个数量级；而在小缓冲池应对冷随机写入时，页式 B+ 树因整页写回录得 `10.14x` 写放大，但空间稳态（`1.40x`）与峰值（`1.69x`）最稳定可控。

## 总结

- 通用数据库青睐 B+ 树在于内部页无载荷带来高扇出与低树高，且叶层有序链式组织同时支持点查与范围扫描；聚簇与非聚簇划分物理存储耦合，二级索引则按逻辑角色与主索引区分，共同决定回表代价与二级键宽。
- PostgreSQL `nbtree` 默认叶页 `fillfactor = 90`、内部页 `BTREE_NONLEAF_FILLFACTOR = 70`；`DELETE` 仅改堆元组 `t_xmax` 而不标记索引，由扫描 `kill_prior_tuple`（与自底向上删除）标出 `LP_DEAD` 再由 `VACUUM` 借 `BTP_HALF_DEAD` → `BTP_DELETED` 安全摘除空页；物理层则配合整列级后缀截断、去重、`INCLUDE` 覆盖、部分索引及 PostgreSQL 18 跳跃扫描缩小读写开销。
- 索引并发靠微秒级内容闩锁而非事务锁保护结构；乐观闩锁耦合直接取叶 `X` 闩锁以避免 `S -> X` 升级死锁；PostgreSQL B-link 通过右链与严格上界 `high_key` 令读路径免除向下耦合，依靠左到右、自底向上加闩锁保证无死锁（逆向 `btpo_prev` 扫描须先释放当前页闩锁），并用 `BTP_INCOMPLETE_SPLIT` 与 `fastroot` 处理中断分裂及退化树高。
- LSM 树用 WAL + 活跃与 Immutable MemTable 与不可变 SSTable 把随机写变成顺序追加，借重启点、$k \approx 0.693(m/n)$ 布隆过滤器、Prefix Bloom 与 Ribbon Filter 压低缺失点查，并靠快照界限与 `periodic_compaction_seconds` 安全淘汰墓碑。
- Leveled（稳态空间上界 $1 + \frac{1}{T-1}$）与 Size-Tiered（稳态空间可达 $O(T)$）在 RUM 三角中各自让渡写放大与空间/读放大，与 $B^\delta$-树及 B+ 树共同构成连续设计光谱。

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
