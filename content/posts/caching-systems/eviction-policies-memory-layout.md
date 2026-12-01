---
title: "缓存系统（二）：过期、内存布局、淘汰与准入"
description: "沿商品缓存的生命周期区分过期、失效与淘汰，并用固定访问轨迹对比扫描污染下的淘汰与准入策略。"
publishDate: "2027-01-02T12:00:00+08:00"
tags: ["caching", "python"]
---

一条商品价格缓存设了 60 秒 TTL，才过 10 秒却已查不到。另一条价格今天刚写进缓存，却来自改价前的查询。排查第一种情况，要看谁把条目逐出了内存。排查第二种情况，要看旧查询何时完成回填。

沿用[两级读路径](/posts/caching-systems/caching-taxonomy-access-patterns/#应用缓存的两级读路径)，这一篇跟踪缓存从写入到退出：什么时候可以复用，内存里实际占多少字节，以及容量用完时该留哪些条目。

## 条目生命周期与 TTL 过期机制

数据库返回商品记录之后，应用并非必须将其塞进缓存；即便写入，也必须为它约定何时过期、何时主动撤回，以及内存吃紧时按什么顺序腾出位置。把这四类决策拆开，才能在遇到“提前丢失”或“过期未退”时迅速定位原因。

### 准入、过期、失效与容量淘汰

围绕单个缓存条目，系统依次面对四项独立决策：

| 决策 | 触发条件 | 对条目的结果 |
| --- | --- | --- |
| **准入**（admission） | 回源取得结果准备回填 | 接纳写入缓存，或拒绝入驻只把结果还给本次请求 |
| **过期**（expiration） | 到达写入时约定的时间上限 | 条目逻辑失效，后续读取按未命中处理 |
| **失效**（invalidation） | 写方得知源数据已经变化 | 主动删除缓存键或提升版本约束，阻止旧副本继续复用 |
| **容量淘汰**（capacity eviction） | 进程内存或权重达到上限 | 按替换策略驱逐一个或多个已有条目以腾出空间 |

```mermaid title="从回源结果到条目退出" description="回源拿到的结果可以在准入阶段被拒绝写入；接纳进缓存的条目则会在到达过期时限、收到主动失效或遭遇容量压力时分别沿三条独立路径退出。"
flowchart TB
 source["回源得到商品记录"] --> admission{"准入过滤器接纳？"}
 admission -->|否| bypass["仅返回本次请求"]
 admission -->|是| entry["写入缓存并记录到期时刻"]
 entry -->|到达 TTL 时限| expiry["过期退出"]
 entry -->|源数据更新| invalidate["主动失效"]
 entry -->|超出内存上限| eviction["容量淘汰"]
 class entry state
 class expiry,invalidate,eviction result
```

**固定 TTL**（fixed TTL）从回填完成后起算，命中不改变到期时刻。**滑动 TTL**（sliding TTL）则在每次命中时延后到期时间，适合在条目一段时间没人访问后释放空间。

例如，读者先查到旧价，商家随后提交新价并删键，读者最后才把旧价写回缓存。此时新条目虽然还有完整的 60 秒 TTL，里面的价格却已过时。若采用滑动 TTL，持续命中还会反复延长这份旧值的寿命。改价与回填的先后关系见[旁路缓存的失效竞态](/posts/caching-systems/cache-database-consistency-patterns/#旁路缓存的失效竞态与延迟双删)。

### 惰性检查、主动清理与写时续期边界

在 Redis 中，一条带期限的键“逻辑上不能再读”与“物理内存已经释放”并不是同一时刻。Redis 组合使用两套过期清理机制[^expire]：

- **惰性过期**（lazy expiration）：客户端每次读取键时，内部都会经由 `expireIfNeeded` 检查该键是否已过截止时刻；一旦到期，立即将其删除并向调用方返回未命中（`nil`）。
- **主动过期**（active expiration）：为防止到期后不再被访问的死键长期霸占内存，主节点会按固定周期从过期字典中随机抽样一批带期限的键并删除其中已到期条目，若过期比例偏高则继续追加抽样。
- **读副本的逻辑过期边界**：在主从复制下，键的物理删除由主节点驱动，主节点在键过期时会合成一条 `DEL` 命令同步给副本[^expire][^redis-repl]。**从 Redis 3.2 起**，只读副本在收到客户端读取请求时也会用本地时钟执行 `expireIfNeeded` 逻辑检查——即便主节点的 `DEL` 尚未复制到位，只要副本本地判定该键已经到期，也会直接返回 `nil` 而不再把过期旧值当命中交出去[^expire]。

支撑这套跨重启、跨副本判断的底层前提，是 Redis 内部统一把所有相对时间（如 `EXPIRE`）换算成毫秒级绝对 Unix 时间戳 `PEXPIREAT` 写入过期字典[^expire][^pexpireat]。哪怕实例停机再重启或加载 RDB/AOF 快照，只要物理时钟仍在走，原先约定的绝对到期时刻就依然有效。

客户端读写接口上的期限语义也暗藏几个细节：

- `EXPIRE key 60` 为已有键设置 60 秒期限；`PTTL key` 返回毫秒级剩余时间，自 Redis 2.8 起约定用 `-1` 表示键存在但未设期限，用 `-2` 表示键不存在[^pttl]。
- 普通 `SET key val` 在覆盖已有键的值时会顺带清除原期限。正确做法是用单条 `SET key val EX 60` 原子地写值并设期限，避免客户端在执行 `SET` 后崩溃而漏掉后面的 `EXPIRE`，留下一条永不过期的僵尸键；若业务只想刷新已有键的值并保留剩余期限，则使用 Redis 6.0 引入的 `SET key val XX KEEPTTL`[^set]。
- `INFO stats` 中，`expired_keys` 统计因过期被清理的键数量，`evicted_keys` 统计因超出 `maxmemory` 被容量驱逐的键数量[^redis-info]。客户端视角下这两种退出都会导致下次 `GET` 返回 `nil`，观察同一实例在同一时间窗口内的增量可以分辨“是不是内存打满逼走了热键”，却不能凭累计计数直接断定某一次业务读未命中的原因。

下面这组命令可以在专用的本地 Redis 6.0 或更高版本测试实例上用 `redis-cli` 逐条核对上述期限状态变化：

```text title="redis-cli 期限语义验证命令"
SET cache-demo:price v1 EX 60
PTTL cache-demo:price
SET cache-demo:price v2
PTTL cache-demo:price
EXPIRE cache-demo:price 60
SET cache-demo:price v3 XX KEEPTTL
PTTL cache-demo:price
DEL cache-demo:price
SET cache-demo:price v4 XX KEEPTTL
PTTL cache-demo:price
```

按 Redis 6.0+ 语义，四次 `PTTL` 的预期输出依次为：正数（接近 `60000`）、`-1`、正数、`-2`。第二次输出 `-1` 印证了无选项 `SET` 会擦除原期限；第三次重新出现正数是因为 `KEEPTTL` 保留了 `EXPIRE` 恢复的期限；最后一次得到 `-2`，是因为键被删除后 `XX` 前置条件不成立，写入并未创建新键。

## 内存布局、元数据开销与碎片

算法示例通常按键数计容量，Redis 的 `maxmemory` 和 Memcached 的 `-m` 则以字节为预算。条目除了商品内容，还需要哈希表或队列的指针、对象头、对齐填充，有时还要单独记录到期时间。因此，同样大小的业务内容，换一种内部编码或分配器布局，能留在缓存里的键数也会变。

### Memcached Slab 分配器与钙化

Memcached 为了在长周期运行中彻底避免动态堆分配带来的外部碎片，选用了 **Slab 分配器**（slab allocator）[^memcached-slabs]。进程启动时按 `-m` 参数划出内存预算并切分成固定 `1 MiB` 的**页**（page），按需分派给不同的 **Slab 类**（slab class）；每类再把整页均匀切割成固定尺寸的**块**（chunk），相邻 Slab 类的块大小按**增长因子**（growth factor，参数 `-f`，默认 `1.25`）呈几何级数递进[^memcached-slabs]。写入条目时，Memcached 按“键 + 值 + 标志 + 条目头”的总字节数挑出能装下的最小块规格。

这种设计的收益是**零外部碎片**：任何条目被删或过期后，释放出来的整块都能立刻回到所属 Slab 类的空闲链表里被同等规格的新条目无缝复用。代价则体现在两处：

- **内部碎片**：如果业务对象恰好落在两个相邻块规格的下沿（例如总长 `129 B` 落入 `160 B` 的块），每个槽位都要白白浪费 `31 B` 填充空间。
- **Slab 钙化**（slab calcification）：在未启用再平衡的默认行为下，一页 `1 MiB` 内存一旦划给某个 Slab 类，就会永久绑定在该类[^memcached-rebalancer]。假如服务上线初期写入了大量小商品详情占满小号 Slab 页，半年后业务把图文列表塞进商品字段导致对象整体变大，大号 Slab 类会很快拿不到新页而不断触发容量淘汰，哪怕小号 Slab 类里的旧条目已经过期清空也无法把空闲页让给大类。开启 `-o slab_reassign` 与自动均衡线程 `-o slab_automove`（运行期命令 `slabs automove`）后，后台会监测各类的淘汰压力与闲置页，动态把整页 `1 MiB` 内存跨类搬迁，从而缓解钙化引发的伪满淘汰[^memcached-rebalancer]。

### Redis jemalloc、外部碎片与有效容量

Redis 在 Linux 平台上不采用固定 `1 MiB` 切块的 Slab，而是默认使用通用内存分配器 `jemalloc`[^redis-memopt]。`jemalloc` 按一套划分更细密的尺寸档位（size classes）向上取整分配内存块，让变长字符串、哈希桶数组与紧凑编码结构可以灵活按需申请并在释放后复用，从而避开了 Memcached 式的大跨度静态内部浪费。

但自由变长分配伴随的另一面是**外部碎片**（external fragmentation）：当缓存高频执行删除、TTL 过期与大小不等的覆盖更新时，已经释放的小块空洞会零散夹杂在仍存有少量活跃键的内存页中——只要某一页里还钉着哪怕一两个未删除的键，分配器就无法把整页物理内存归还给操作系统，后续大尺寸分配也可能跨页打散[^redis-memopt]。

排查这一现象时，`INFO memory` 给出两组核心观测口径[^redis-info][^redis-memopt]：

- **`used_memory` 与 `used_memory_rss`**：前者是 Redis 自己向分配器申请并统计的逻辑字节总量，后者是操作系统视角下进程实际占用的物理常驻集大小（RSS）。两者往往不等，除外部碎片外，进程二进制与刚释放尚未返还系统的脏页也会抬高 RSS。
- **`allocator_frag_ratio`**：定义为 `allocator_active / allocator_allocated`，剥离了 OS 进程壳与子进程写时复制开销，直接反映 `jemalloc` 分配器内部的真实外部碎片程度[^redis-memopt]。

当大量删键或过期留下高碎片时，可以使用 `MEMORY PURGE` 手动触发 `jemalloc` 把闲置脏页刷还给操作系统（该命令仅在链接了 `jemalloc` 时生效，在系统默认 `libc` 分配器下为空操作）[^redis-mempurge]；对于活跃键把空洞长期钉死在页内的持续性碎片，则需要开启**主动碎片整理**（active defragmentation，`CONFIG SET activedefrag yes`），让主线程按受控的 CPU 占比在后台重分配并搬迁分散对象，以释放整页连续空间[^redis-memopt]。最直接的工程后果在于：在 `maxmemory` 与容器内存告警线的双重约束下，碎片会持续侵蚀可真正用来装填热键的**有效容量**——名义上分配了 16 GiB 内存的节点，一旦实际可用密度因碎片掉到七成，淘汰线就会足足提前三成到来，把本该留在内存的工作集过早赶回源站。

## 淘汰与准入策略：从局部性近似到频次滤波

假设先放入 `A`，再放入 `B`，随后又访问了 `A`。必须空出一个位置时，FIFO 淘汰先放入的 `A`，LRU 则淘汰更久没有访问的 `B`[^ostep]。

确定了可用物理容器之后，替换策略决定两点：预算触顶时先赶走谁（淘汰），以及新回源的结果值不值得赶走现有居民（准入）。

### 基础替换与无锁近似：FIFO、LRU、CLOCK 与 SIEVE

先对比四类经典与现代基础替换算法在命中维护成本与局部性识别上的分工：

| 策略 | 追踪信号 | 读命中维护成本 | 主要盲区与边界 |
| --- | --- | --- | --- |
| **先进先出**（first in, first out，FIFO） | 写入缓存的先后顺序 | 无需修改队列顺序 | 完全忽略后续复用，常驻热点到点仍被顶掉 |
| **最近最少使用**（least recently used，LRU） | 最近一次访问顺序 | 必须调整链表节点位置 | 读操作被迫带写锁；一次顺序扫描可冲空热集合 |
| **时钟 / 二次机会**（CLOCK / Second-Chance） | 单比特引用位 + 环形指针 | 只把引用位置 `1`，不改位置 | 保留近期访问过的条目，但高频老热点与刚访问一次的新键权重相同 |
| **SIEVE** | 单 FIFO 队列 + `visited` 位 + 扫描手 | 无锁将 `visited` 置 `1`，无队列重排 | 仅用 1 比特无法区分极高频与普通再访问，高度依赖突发扫描降级 |

传统 [LRU 在每次读命中时移动链表节点](/posts/algorithm/lru/#并发边界命中查询也会改写状态)，这一动作在多线程进程内本地缓存上代价极为高昂：本来完全可以并发完成的只读命中，被迫变成了修改双向链表指针的写操作；若用一把互斥锁护住整张缓存表，所有核上的读命中都会在同一个[临界区](/posts/concurrency/locks-condvars-shared-memory-sync/#临界区范围与锁的粒度)串行排队。

为了摘掉命中路径上的链表写锁，工程实现长期采用 **CLOCK**（即二次机会算法）：用环形数组排开条目，每条附带 1 比特引用位；命中只把该比特设为 `1`，淘汰指针巡检时若看到 `1` 就清零给它第二次机会并继续前进，遇到 `0` 才将其驱逐。2024 年 Zhang 等人在 NSDI 发表的 **SIEVE** 进一步把结构简化到一条单向 FIFO 队列、每条目一个 `visited` 位和一个从队尾向队头移动的扫描指针（hand）：读命中同样只无锁把 `visited` 置 `1`（已为 `1` 时甚至免写入），彻底不改变节点位置；发生淘汰时，指针顺着队列把 `visited=1` 的条目清零并跳过、就地驱逐遇到的第一个 `visited=0` 条目，而新准入对象始终插入队列头部[^sieve]。这个看似微小的改动让新写入却不再访问的一次性对象能够被扫描手**快速降级**（quick demotion）淘汰，同时在单核命中吞吐与多核无锁扩展性上远超传统链表 LRU，并在上千条真实 Web 缓存轨迹上取得了比许多复杂算法更低的未命中率[^sieve]。

### 抗扫描历史与近似实现：LRU-K、2Q、SLRU 与 Redis 采样淘汰

然而，无论经典 LRU 还是单比特近似，一旦碰上后台全量导出的**扫描污染**（scan pollution）——例如容量仅能放下两个热点 `A`、`B`，中间却顺次扫过三个只读一次的冷键 `C`、`D`、`E`——无门槛接纳新键就会把 `A`、`B` 彻底清出缓存。要让策略认得出“只露了一面”和“长期反复访问”，必须把**历史深度**或**队列分层**引入淘汰决策：

- **LRU-K** 追踪条目最近 $K$ 次引用，优先淘汰**后向距离**（backward distance）最大的条目。这里的距离是从当前时刻回溯到倒数第 $K$ 次引用的时间。以 LRU-2 为例，只出现一次的扫描页缺少第二次引用记录。实现需要额外保留部分已淘汰键的访问历史，并维护按距离排序的候选[^lruk]。
- **2Q** 先把新键放入 FIFO 入口队列，再用只存键标识的历史队列记录最近退出的条目。一个键再次命中这份历史时才进入主 LRU 队列。这样可用 $O(1)$ 的维护成本近似 LRU-2 的抗扫描效果[^twoq]。
- **分段 LRU**（Segmented LRU，SLRU）把缓存拆成试用段和保护段。新条目先进入试用段，再次命中才晋升。保护段满时，把其中较久未访问的条目退回试用段，让一次性扫描更难直接冲掉保护段里的热键[^slru]。

作为最常用的 L2 引擎，Redis 的 **`maxmemory-policy`** 在内存工程与近似精度之间做了另一条取舍[^redis-eviction]：

- **`allkeys-*` 与 `volatile-*` 的候选用尽陷阱**：`allkeys-lru`/`allkeys-lfu` 从全库所有键中选拔牺牲者，而 `volatile-lru`/`volatile-lfu` 只从设置了 TTL 的键中挑选。如果业务实例里大量键没有设置过期时间，却错误配置了 `volatile-*`，一旦可淘汰的带期限键被清光，任何需要额外分配内存的写命令都会像 `noeviction` 一样直接返回 `OOM` 错误拒写，而不会去动用哪怕一个永久键[^redis-eviction]。
- **Redis 3.0+ 16 槽位采样淘汰池**：为了省去全局双向链表每个键 16 B 以上的指针内存，Redis 不维护有序链表，而是在需要腾出空间时按 `maxmemory-samples`（默认 `5`）随机抽取若干键，把它们按空闲时间或频次并入一个固定容量为 16 的有序**淘汰候选池**（eviction pool），再从池尾挑出最弱的一个驱逐[^redis-eviction]。每次驱逐并不清空池子，跨轮累计的候选池让它在极小常量内存下逼近了全局 LRU 的淘汰质量。
- **Redis 4.0+ 24-bit 压缩 LFU**：在 `allkeys-lfu` 与 `volatile-lfu` 策略下，Redis 复用每个 `redisObject` 原先用来存 LRU 时钟的 24-bit 字段，高 16 位存分钟级最近衰减时间，低 8 位存初始化为 `LFU_INIT_VAL=5`（避免新键一写进去就被零计数立即赶走）的对数概率 **Morris 计数器**（范围 0～255）[^redis-eviction]。配置项 `lfu-log-factor`（默认 `10`）决定计数随命中次数对数抬升的斜率，越接近 255 越难再涨；`lfu-decay-time`（默认 `1` 分钟）则按流逝的分钟周期在访问或采样检查时递减计数，让昔日热点退潮后能平稳让位[^redis-eviction]。

### 准入与淘汰解耦：TinyLFU 与 W-TinyLFU

前述策略都在“新键已经写进缓存之后，再决定把谁踢出去”；另一条思路则把**准入**从**淘汰**中彻底拆出来：回源拿到冷键 `C` 后，先问一句“它的最近热度配得上顶掉即将被淘汰的老条目吗？”

**TinyLFU**（Einziger 等人）为此构建了一套极轻量的准入过滤器：用一组 **4-bit 计数最小草图**（4-bit Count-Min Sketch）记录包括未命中在内的近期全局访问频次，并在总采样次数达到窗口上限时对整张草图执行一次右移减半（老化保鲜），防止历史计数无限累积；同时在草图前方放一个只占 1 bit 的布隆过滤器式**门卫**（Doorkeeper），所有首次出现的冷键只登记门卫而不直接写入草图，从而把大量一次性扫描挡在草图之外[^tinylfu]。当新键准备入库时，TinyLFU 只在候选频次高于淘汰牺牲者时才放行。

然而，纯粹依赖历史频次的准入有个天然短板：**冷启动突发新热点**（bursty new hot keys）在刚上线的前几毫秒累计频次为零，如果直接与久经沙场的老热点比较计数，可能在门口连续几次被挡在外面。**W-TinyLFU**（Window-TinyLFU）通过“短期窗口 + 频率过滤主缓存”解决了这个矛盾[^tinylfu]：

- 划出很小一块容量（例如总容量的 1%）作为**准入窗口**（通常采用 LRU），所有新回源条目先无条件进入窗口，直接吸收短期内连续爆发的重复读取；
- 只有当准入窗口写满、把一条旧条目挤向容积占大头的主缓存（采用 SLRU 试用段/保护段管理）时，才由 TinyLFU 把这个出窗者与主缓存待淘汰者比较频次，胜者留、败者出局。

Java 生态中被广泛用作 L1 本地缓存的 Caffeine 就以 W-TinyLFU 为核心，并补上了两项关键的并发与自适应工程机制[^caffeine]：第一，用**爬山算法**（Hill Climber）周期性采样命中率并微调准入窗口与主缓存的面积比例，让本地缓存在偏向新近突发（recency-heavy）或偏向长尾稳态（frequency-heavy）的负载之间自动收敛；第二，彻底消除命中路径锁，把读写事件先写入按线程哈希分片的**条带化读写环形缓冲区**（striped read/write ring buffers，其中读缓冲在极端竞争下允许有损丢弃样本），再由后台维护线程异步批量回放缓冲区并推进 SLRU 与草图更新，从而把昂贵的淘汰维护从业务读取关键路径上完全移开[^caffeine]。

<span id="本地实验比较两种准入规则"></span>

## 本地实验：对比扫描污染下的淘汰与准入

下面用一段可控的九步轨迹 `A B A B C D E A B` 验证固定淘汰、简单准入门槛与短 TTL 之间的交互差异。每个位置代表一拍逻辑时钟，容量固定为 2 个键：每拍先清理所有已经到达期限的条目，再处理当前键读取。脚本比较三组参数 `(ttl, admit_after)`：第一组 `(20, 1)` 代表“首次未命中立即准入 + 足够长的 TTL”；第二组 `(20, 2)` 改为“至少观测到 2 次访问才准入”；第三组 `(2, 1)` 恢复立即准入，但把 TTL 缩短到 2 拍。

需要预先说明边界：这里的 `seen` 使用不衰减的 `Counter` 只记全轨迹出现次数，也不与牺牲者比较频次——它模拟的是朴素“第 $k$ 次出现才准入”的门槛规则，而非完整的 TinyLFU 草图与老化机制。

```python
from collections import Counter, OrderedDict


def replay(ttl, admit_after):
    cache, seen = OrderedDict(), Counter()
    hits, expired, evicted = [], 0, 0
    for tick, key in enumerate("ABABCDEAB", start=1):
        for old in list(cache):
            if cache[old] <= tick:
                del cache[old]
                expired += 1
        seen[key] += 1
        if key in cache:
            hits.append(tick)
            cache.move_to_end(key)
        elif seen[key] >= admit_after:
            if len(cache) == 2:
                cache.popitem(last=False)
                evicted += 1
            cache[key] = tick + ttl
    return hits, expired, evicted


for args in [(20, 1), (20, 2), (2, 1)]:
    print(replay(*args))
```

三行输出依次报告每组实验的命中拍号列表、总过期条目数与总容量淘汰次数：

```text
([3, 4], 0, 5)
([8, 9], 0, 0)
([], 7, 0)
```

对照这三行结果，可以看到三种完全不同的未命中成因：

1. **第一组 `(20, 1)`：扫描污染冲掉工作集**。第 1、2 拍放入 `A`、`B`，第 3、4 拍立刻双双命中；但随后第 5～7 拍的顺序扫描 `C D E` 每次都无条件准入，依次引发 5 次容量淘汰（连带第 8、9 拍重新写回 `A`、`B` 顶走 `D`、`E`），结果第 8、9 拍读热键 `A`、`B` 时再次穿透回源。
2. **第二组 `(20, 2)`：朴素准入门槛的冷启动代价 vs W-TinyLFU 窗口**。虽然扫描 `C D E` 各只出现一次被完全挡在门外、`evicted` 降为 0、第 8 和第 9 拍也顺利命中了 `A`、`B`，但代价直接转嫁到了第 3、4 拍：因为首次读取未准入，第 3、4 拍第二次读 `A` 和 `B` 依然是未命中，只是在此时才刚刚获准写入缓存！整条九步轨迹里，前两组总命中次数其实都是 2 次。如果把这里的硬门槛换成前文的 W-TinyLFU，只要准入窗口放得下 `A`、`B`，第 3、4 拍就能在窗口内立刻命中，随后只有经历两次访问、热度较高的条目在出窗时才能赢过扫描键留驻主缓存，从而真正兼顾早期突发命中与后期抗扫描。
3. **第三组 `(2, 1)`：未命中并不等于容量不够**。同样在最后两拍全未命中，这一组淘汰次数却为 0、过期计数高达 7：第 1 拍写入的 `A` 到第 3 拍再读时已经过期失效，所有条目根本等不到容量竞争就提前到期退出。

把这个结论映射回线上运维同样关键：同样是客户端抱怨“商品总是没查到”，如果根因是第 1 组的扫描污染或内存碎片压窄了有效容量，调高 TTL 毫无帮助；如果根因是第 3 组的短 TTL 导致大面积提前过期，盲目扩内存也无济于事。在真实生产实例中，区分到底是 TTL 过短、扫描淘汰、分配器碎片还是主线程阻塞，需要联合 `INFO memory`、`allocator_frag_ratio`、`SLOWLOG` 与延迟诊断工具交叉定因，这部分生产排查方法将在[《缓存系统（七）：压测、回源计数与尾延迟诊断》](/posts/caching-systems/caching-observability-benchmarking-troubleshooting/#生产诊断内存碎片slowlog-与-latency-doctor)展开。

## 总结

- 围绕缓存条目必须区分准入、过期、失效与容量淘汰四类独立决策：固定 TTL 衡量的是本次回填距今的时间，而非源数据库行数据的新鲜度，滑动 TTL 更不能防止旧回填长期驻留。
- Redis 通过访问时惰性检查、周期采样主动清理与（3.2+）读副本的本地逻辑过期，配合毫秒绝对时间戳 `PEXPIREAT` 统一管理生命周期；客户端写入需注意普通 `SET` 会清除原期限，应使用 `SET ... EX` 原子赋期或 Redis 6.0+ 的 `SET ... XX KEEPTTL` 沿用旧期限，并用 `INFO stats` 的 `expired_keys` 与 `evicted_keys` 增量辅助定位退出原因。
- 真实容量约束是字节而非键数：忽略字典与对象头元数据开销，或忽略 Memcached Slab 的内部浪费与钙化（需 `slab_reassign`/`automove` 缓解）以及 Redis `jemalloc` 的外部碎片（需结合 `allocator_frag_ratio`、`MEMORY PURGE` 与 `activedefrag` 治理），都会显著压低实际可用的缓存容量。
- 替换算法在并发复杂度与抗扫描之间权衡演进：CLOCK 与 SIEVE 通过单比特位移除读命中链表的写锁与节点搬移；LRU-K、2Q、SLRU 与 Redis 的 16 槽位采样池、24-bit 压缩 LFU 从不同成本角度抵抗一次性扫描；而 TinyLFU 与 W-TinyLFU 将准入与淘汰解耦，配合 Caffeine 的 Hill Climber 自适应窗口与条带化环形缓冲区，同时保住短期突发命中与长期抗扫描能力。

即便把过期期限、分配器碎片和准入淘汰调校到理想状态，TTL 本身依然挡不住“写库已提交新价、并发旧读却反手覆写缓存”的时序交错。下一篇[《缓存系统（三）：读写策略、失效竞态与版本水位》](/posts/caching-systems/cache-database-consistency-patterns/#旁路缓存的失效竞态与延迟双删)将把一次商品调价拆成提交、删键和回填三个动作，在异步并发交错中重现旧价复活，并对比代次令牌与版本水位各自能拦截哪类旧数据。

## 延伸阅读

- Remzi H. Arpaci-Dusseau、Andrea C. Arpaci-Dusseau，《Operating Systems: Three Easy Pieces》（[Beyond Physical Memory: Policies](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-beyondphys-policy.pdf) 一章）——用页面置换轨迹对比 FIFO、LRU、Clock 与工作集局部性，建立替换策略的基础直觉。
- [Memcached Documentation](https://docs.memcached.org/)——系统查阅 Memcached 服务端参数配置、Slab 内存统计与运行期运维命令。

[^expire]: [Redis `EXPIRE`](https://redis.io/docs/latest/commands/expire/)——说明绝对过期时间戳存储、惰性读时检查与后台主动采样清理机制，以及 Redis 3.2 起副本在读路径执行逻辑过期检查以拦截已到期键的行为。

[^redis-repl]: [Redis Replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)——说明主节点驱动键过期并向副本异步传播合成 `DEL` 命令的复制契约。

[^pexpireat]: [Redis `PEXPIREAT`](https://redis.io/docs/latest/commands/pexpireat/)——定义以毫秒级绝对 Unix 时间戳设定键到期时刻的命令语义。

[^pttl]: [Redis `PTTL`](https://redis.io/docs/latest/commands/pttl/)——定义毫秒级剩余生存时间返回格式，以及自 Redis 2.8 起 `-1`（存在但无期限）与 `-2`（键不存在）的状态码约定。

[^set]: [Redis `SET`](https://redis.io/docs/latest/commands/set/)——说明默认覆盖写会清除既有 TTL，以及单命令原子设期的 `EX` 选项和 Redis 6.0 起支持沿用剩余期限的 `XX KEEPTTL` 组合。

[^redis-info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/)——定义 `stats` 段的 `expired_keys`、`evicted_keys` 与 `memory` 段的 `used_memory`、`used_memory_rss`、`allocator_frag_ratio` 指标定义。

[^memcached-slabs]: [Memcached Wiki: ConfiguringServer](https://github.com/memcached/memcached/wiki/ConfiguringServer)——说明 `-m` 内存上限、1 MiB Slab 页切片与 `-f` 块增长因子等内存布局配置。

[^memcached-rebalancer]: [Memcached Wiki: SlabRebalancer](https://github.com/memcached/memcached/wiki/SlabRebalancer)——阐述 Slab 钙化现象成因以及 `-o slab_reassign` 与 `slab_automove` 跨类页迁移的均衡机制。

[^redis-memopt]: [Redis Memory Optimization](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/)——分析 `jemalloc` 分配与外部碎片、`allocator_frag_ratio` 判读及后台主动碎片整理（`activedefrag`）的适用边界。

[^redis-mempurge]: [Redis `MEMORY PURGE`](https://redis.io/docs/latest/commands/memory-purge/)——说明主动请求 `jemalloc` 清理并归还空闲脏页的行为，以及在非 `jemalloc` 编译环境下的无操作表现。

[^ostep]: Arpaci-Dusseau 与 Arpaci-Dusseau，[Operating Systems: Three Easy Pieces，第 22 章](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-beyondphys-policy.pdf)，用固定访问轨迹比较到达顺序、最近访问与频率。
[^sieve]: Yazhuo Zhang、Juncheng Yang、Yao Yue、Ymir Vigfusson、K. V. Rashmi，[SIEVE is Simpler than LRU: an Efficient Turn-Key Eviction Algorithm for Web Caches](https://www.usenix.org/conference/nsdi24/presentation/zhang-yazhuo)（USENIX NSDI 2024）——提出基于单 FIFO 队列、`visited` 比特位与扫描手实现无锁读命中与快速降级淘汰的 SIEVE 算法。

[^lruk]: Elizabeth J. O'Neil、Patrick E. O'Neil、Gerhard Weikum，[The LRU-K Page Replacement Algorithm for Database Disk Buffering](https://dl.acm.org/doi/10.1145/170035.170081)（ACM SIGMOD 1993）——通过追踪最近 $K$ 次引用间隔识别一次性扫描页与长期高频页。

[^twoq]: Theodore Johnson、Dennis Shasha，[2Q: A Low Overhead High Performance Buffer Management Replacement Algorithm](https://www.vldb.org/conf/1994/P439.PDF)（VLDB 1994）——利用 FIFO 入口缓冲区与辅助队列以 $O(1)$ 复杂度近似 LRU-2 的抗扫描能力。

[^slru]: Ramakrishna Karedla、J. Spencer Love、Bradley G. Wherry，[Caching Strategies to Improve Disk System Performance](https://doi.org/10.1109/2.268884)（IEEE Computer，1994）——定义将缓存划分为试用段与保护段以隔离单次扫描流的分段 LRU（SLRU）。

[^redis-eviction]: [Redis Key Eviction](https://redis.io/docs/latest/develop/reference/eviction/)——说明 `allkeys-*` 与 `volatile-*` 策略在无过期键候选时的 `OOM` 行为、Redis 3.0+ 16 槽位采样淘汰池与 `maxmemory-samples`，以及 Redis 4.0+ 24-bit 压缩 LFU（`LFU_INIT_VAL=5`、`lfu-log-factor`、`lfu-decay-time`）的实现机制。

[^tinylfu]: Gil Einziger、Roy Friedman、Ben Manes，[TinyLFU: A Highly Efficient Cache Admission Policy](https://arxiv.org/abs/1512.00727)（arXiv:1512.00727）——提出基于 4-bit Count-Min Sketch 周期老化计数、Doorkeeper 过滤与短期准入窗口的 W-TinyLFU 策略。

[^caffeine]: [Caffeine Design](https://github.com/ben-manes/caffeine/wiki/Design)——说明 W-TinyLFU 窗口与 SLRU 主缓存、基于 Hill Climber 的窗口大小自适应调整，以及分离读路径竞争的条带化读写环形缓冲区实现。
