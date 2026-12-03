---
title: "缓存系统（二）：过期、内存布局、淘汰与准入"
description: "沿商品缓存的生命周期区分过期、失效与淘汰，并用固定访问轨迹对比扫描污染下的淘汰与准入策略。"
publishDate: "2027-01-02T12:00:00+08:00"
tags: ["caching", "python"]
---

一条商品价格缓存设了 60 秒 TTL，才过 10 秒却已查不到。另一条价格今天刚写进缓存，却来自改价前的查询。排查第一种情况，要看谁把条目逐出了内存。排查第二种情况，要看旧查询何时完成回填。

沿用[两级读路径](/posts/caching-systems/caching-taxonomy-access-patterns/#应用缓存的两级读路径)，这一篇跟踪缓存从写入到退出：什么时候可以复用，内存里实际占多少字节，以及容量用完时该留哪些条目。

## 条目生命周期与 TTL 过期机制

拿到回源结果时，可以直接把它还给请求方，也可以在返回前留一份缓存。进入缓存的条目有三条常见退出路径。

### 准入、过期、失效与容量淘汰

以一个带期限的商品键为例：

| 决策 | 触发条件 | 对条目的结果 |
| --- | --- | --- |
| **准入**（admission） | 回源取得结果准备回填 | 接纳写入缓存，或拒绝入驻只把结果还给本次请求 |
| **过期**（expiration） | 到达写入时约定的时间上限 | 条目逻辑失效，后续读取按未命中处理 |
| **失效**（invalidation） | 写方得知源数据已经变化 | 主动删除缓存键或提升版本约束，阻止旧副本继续复用 |
| **容量淘汰**（capacity eviction） | 进程内存或权重达到上限 | 按替换策略驱逐一个或多个已有条目以腾出空间 |

**固定 TTL**（fixed TTL）从回填完成后起算，命中不改变到期时刻。**滑动 TTL**（sliding TTL）则在每次命中时延后到期时间，适合在条目一段时间没人访问后释放空间。

例如，读者先查到旧价，商家随后提交新价并删键，读者最后才把旧价写回缓存。此时新条目虽然还有完整的 60 秒 TTL，里面的价格却已过时。若采用滑动 TTL，持续命中还会反复延长这份旧值的寿命。改价与回填的先后关系见[旁路缓存的失效竞态](/posts/caching-systems/cache-database-consistency-patterns/#旁路缓存的失效竞态与延迟双删)。

### 惰性检查、主动清理与写时续期边界

在 Redis 主节点上，键达到期限后，在正常的 `GET` 路径上就应当表现为未命中。物理清理可能稍晚发生[^expire]。

- **惰性过期**（lazy expiration）在访问时检查期限。遇到已过期的键，主节点将它移出键空间。
- **主动过期**（active expiration）让主节点周期性检查带期限的键，清理那些再也没有请求访问的过期条目。每轮有时间预算，逻辑过期与内存释放可以发生在不同时间。
- **副本读取**时，副本依靠主节点传播删除操作来同步物理状态。在普通只读请求中，即使删除还没到达，副本也会按本地时间隐藏已经到期的键[^redis-repl]。

Redis 将相对 TTL 换算成绝对 Unix 到期时间（毫秒），`PEXPIREAT` 可以直接指定这个时刻。停机不会暂停倒计时；主机时钟跳变则可能改变何时判定过期[^expire][^pexpireat]。

客户端可以直接检查键的期限。

- `EXPIRE key 60` 为已有键设置 60 秒期限；`PTTL key` 返回毫秒级剩余时间，自 Redis 2.8 起约定用 `-1` 表示键存在但未设期限，用 `-2` 表示键不存在[^pttl]。
- 普通 `SET key val` 覆盖值时清除原有期限。需要每次写入都续期时，`SET key val EX 60` 可同时完成赋值和设期。如果只更新已有键并沿用其剩余期限，可在 Redis 6.0+ 使用 `SET key val XX KEEPTTL`[^set]。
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

在 Redis 7.2.4 上连续执行这组命令，四次 `PTTL` 分别返回 `59999`、`-1`、`59997`、`-2`。两次正数会随执行间隔变化。普通 `SET` 清除了期限，`KEEPTTL` 保留了重新设置的期限，最后一次 `SET` 因键已删除而不满足 `XX` 条件。

## 内存布局、元数据开销与碎片

算法示例通常按键数计容量，Redis 的 `maxmemory` 和 Memcached 的 `-m` 则以字节为预算。条目除了商品内容，还需要哈希表或队列的指针、对象头、对齐填充，有时还要单独记录到期时间。因此，同样大小的业务内容，换一种内部编码或分配器布局，能留在缓存里的键数也会变。

### Memcached Slab 分配器与钙化

Memcached 的 `-m` 限制用于存储条目的内存。**Slab 分配器**（slab allocator）按需把页分给不同尺寸的类，每个类将页切成等大的块。以 1.6.24 的默认配置为例，页为 1 MiB，块尺寸的增长因子为 1.25。普通小条目选择能容纳键、值和元数据的最小档位[^memcached-slabs][^memcached-rebalancer]。

- **内部碎片**。假设一个含元数据的条目长 129 字节，最小可用块为 160 字节，则该块有 31 字节无法存入另一条记录。
- **Slab 钙化**（slab calcification）。同类空块容易复用，但若商品对象普遍变大，小号类有空块时大号类仍可能发生淘汰。跨类再平衡以页为单位，速度也有限。1.6.24 默认启用 `slab_reassign` 和 `slab_automove=1`；可用 `stats settings` 核实实例配置，再比较各类的空块与淘汰量[^memcached-rebalancer]。

### Redis jemalloc、外部碎片与有效容量

以使用 jemalloc 的 Redis 实例为例，分配器也有尺寸档位。删除不同大小的对象后，一页中可能只剩少数仍在使用的块。空洞可供合适尺寸的后续分配复用，但整页暂时不能释放。这种**外部碎片**（external fragmentation）会使实际驻留内存高于已分配字节数[^redis-memopt]。

读 `INFO memory` 时要分清三个问题[^redis-info][^redis-eviction]：

| 要判断什么 | 对照哪些指标 |
| --- | --- |
| 是否触发容量淘汰 | 将 Redis 计入淘汰的用量与 `maxmemory` 比较。复制与 AOF 的部分缓冲排除在外，见 `mem_not_counted_for_evict`。 |
| 进程还占着多少物理内存 | `used_memory` 统计 Redis 经分配器使用的字节，`used_memory_rss` 是进程驻留集。RSS 还受其他映射、闲置页和历史峰值影响。 |
| 有多少空间落在分配器活跃页的空隙里 | `allocator_frag_ratio` 是 `allocator_active / allocator_allocated`。同时看 `allocator_frag_bytes` 的绝对量，小实例的高比值也可能只对应很少内存。 |

例如，Redis 计入淘汰的用量为 6 GiB，`maxmemory` 为 8 GiB，即便 RSS 已到 9 GiB，单靠这个 RSS 也不会触发该阈值。若容器上限接近 9 GiB，实例可能先承受来自系统的内存压力。因此应为碎片、复制缓冲和后台保存的额外内存留余量[^redis-eviction]。

大量删键后，`MEMORY PURGE` 可以请求 jemalloc 归还已完全闲置的页。若希望整理仍有对象占用的页，支持主动碎片整理的构建还可启用 `activedefrag` 搬移对象；启用前后应同时观察节省的字节数与延迟[^redis-mempurge][^defrag]。

## 淘汰与准入策略：从局部性近似到频次滤波

假设先放入 `A`，再放入 `B`，随后又访问了 `A`。必须空出一个位置时，FIFO 淘汰先放入的 `A`，LRU 则淘汰更久没有访问的 `B`[^ostep]。

淘汰策略决定要腾出位置时移走谁；准入策略决定要不要为新键腾位置。

<span id="基础替换与无锁近似fifolruclock-与-sieve"></span>

### FIFO、LRU、CLOCK 与 SIEVE 在命中时更新什么

先对比四类经典与现代基础替换算法在命中维护成本与局部性识别上的分工：

| 策略 | 追踪信号 | 读命中维护成本 | 主要盲区与边界 |
| --- | --- | --- | --- |
| **先进先出**（first in, first out，FIFO） | 写入缓存的先后顺序 | 无需修改队列顺序 | 完全忽略后续复用，常驻热点到点仍被顶掉 |
| **最近最少使用**（least recently used，LRU） | 最近访问顺序 | 链表实现需把命中节点移至最近端 | 并发维护全局顺序需同步；一次长扫描可冲掉热集合 |
| **时钟 / 二次机会**（CLOCK / Second-Chance） | 单比特引用位 + 环形指针 | 只把引用位置 `1`，不改位置 | 保留近期访问过的条目，但高频老热点与刚访问一次的新键权重相同 |
| **SIEVE** | FIFO 队列、`visited` 位和扫描指针 | 标记访问位，无需移动节点 | 扫过多个已访问条目时，单次淘汰可能较慢 |

传统[链表 LRU 的命中查询也会改写状态](/posts/algorithm/lru/#并发边界命中查询也会改写状态)。若所有线程共享一把锁来维护顺序，即使访问不同商品，也会在同一个[临界区](/posts/concurrency/locks-condvars-shared-memory-sync/#临界区范围与锁的粒度)等待。

CLOCK 在环上查找牺牲者，遇到已标记条目时清零并继续。SIEVE 也在命中时置位，但新条目总加在 FIFO 队头，扫描指针朝新条目的方向移动，到头再绕回队尾。一次性条目从未被标记，扫描手遇到它时即可淘汰。原论文比较了 1,559 条 Web 缓存访问轨迹，并在其原型中测得 16 线程吞吐量约为优化版 LRU 的两倍；换成不同的对象分布、并发度或缓存实现需要重新测量[^sieve]。

### 抗扫描历史与近似实现：LRU-K、2Q、SLRU 与 Redis 采样淘汰

容量只能容纳两个键时，LRU 即使刚命中 `A`、`B`，也会在依次接纳 `C`、`D` 时把两个热点移走。这是**扫描污染**（scan pollution）。以下策略通过较长的历史或分段保护来减轻影响。

- **LRU-K** 追踪条目最近 $K$ 次引用，优先淘汰**后向距离**（backward distance）最大的条目。这里的距离是从当前时刻回溯到倒数第 $K$ 次引用的时间。以 LRU-2 为例，只出现一次的扫描页缺少第二次引用记录。实现需要额外保留部分已淘汰键的访问历史，并维护按距离排序的候选[^lruk]。
- **2Q** 先把新键放入 FIFO 入口队列，再用只存键标识的历史队列记录最近退出的条目。一个键再次命中这份历史时才进入主 LRU 队列。这样可用 $O(1)$ 的维护成本近似 LRU-2 的抗扫描效果[^twoq]。
- **分段 LRU**（Segmented LRU，SLRU）把缓存拆成试用段和保护段。新条目先进入试用段，再次命中才晋升。保护段满时，把其中较久未访问的条目退回试用段，让一次性扫描更难直接冲掉保护段里的热键[^slru]。

Redis 7.2.4 通过 `maxmemory-policy` 指定候选范围与排序方式[^redis-eviction][^evict-source]。

- `allkeys-lru` 和 `allkeys-lfu` 可从所有键中选择；对应的 `volatile-*` 策略只在带 TTL 的键中选择。带 TTL 的键耗尽而用量仍超限时，标记为可能增加内存的命令会被拒绝；读和主动删键通常仍可执行。
- 近似 LRU 默认每次采样 5 个候选，将较久未用的键并入 16 个位置的候选池。池中候选可跨轮保留，省去维护全局访问顺序的开销。提高 `maxmemory-samples` 能改善近似程度，也会增加选择成本。
- LFU 在 24 位字段中用 8 位保存概率递增的频次计数，16 位保存分钟时钟。计数初始为 5，上限为 255；随着计数增大，下一次访问使它增加的概率下降。经过衰减周期，旧热度会降低，所以两个同样刚被访问过的键仍可能有不同的淘汰优先级。

### 准入与淘汰解耦：TinyLFU 与 W-TinyLFU

回源读到了只出现一次的 `C`，值得为它挤走一个已经复用多次的商品吗？**TinyLFU** 用包括未命中在内的近期访问历史估计频次，在主缓存需要腾位置时比较候选与牺牲者。周期性衰减让过去的热点逐渐失去优势。论文中的一种实现用 Bloom filter 充当 Doorkeeper，先登记可能首次出现的键，再把重复访问记入计数结构。Bloom filter 的误判会影响估计；计数器位宽是实现选择[^tinylfu]。

突发的新热点需要几次访问才能积累足够的频次。**W-TinyLFU**（Window-TinyLFU）给这些请求留了一个短期窗口[^tinylfu]。

- 划出很小一块容量（例如总容量的 1%）作为**准入窗口**（通常采用 LRU），所有新回源条目先无条件进入窗口，直接吸收短期内连续爆发的重复读取；
- 只有当准入窗口写满、把一条旧条目挤向容积占大头的主缓存（采用 SLRU 试用段/保护段管理）时，才由 TinyLFU 把这个出窗者与主缓存待淘汰者比较频次，胜者留、败者出局。

假设窗口和主缓存都满了。跟着新键 `D` 入窗，再看谁与主缓存中的 `B` 争位置。图中数字是近期频次的估计值。

```mermaid title="W-TinyLFU 中谁与主缓存的条目比较频次？" description="新键 D 先在窗口获得位置。被挤出窗口的 C 才是准入候选。C 的估计频次为 1，主缓存中待替换的 B 为 4，因此 C 出局，B 留在主缓存。"
flowchart TB
  insert["D 写入已满窗口"]
  insert --> candidate["窗口挤出 C<br/>估计频次 1"]
  candidate --> compare["比较 C 与 B<br/>1 < 4"]
  victim["主缓存选出 B<br/>估计频次 4"] --> compare
  compare --> keep["拒绝 C，保留 B<br/>D 仍在窗口"]
  class insert,candidate,victim resource
  class keep result
```

Caffeine 使用 W-TinyLFU，并按观测命中率调整窗口和主缓存的容量占比。读路径可把访问事件放入条带化缓冲区，竞争时允许丢弃部分策略样本。写事件必须可靠保留，走单独的写缓冲；批量维护用一次加锁处理多次更新。这里允许损失的是频次或顺序样本，业务读到的值仍从缓存映射取得[^caffeine]。

<span id="本地实验比较两种准入规则"></span>

## 本地实验：对比扫描污染下的淘汰与准入

用 Python 3 标准库重放九步轨迹 `A B A B C D E A B`。每一步先清理到期条目，再读取当前键；容量为 2，采用精确 LRU 和写入时确定的固定 TTL。对照实验每次只改一个条件：准入需要的累计访问次数，或者 TTL 的长度。

`OrderedDict` 的首端保存最久未访问的条目，`Counter` 记录全程访问次数。这个小模型刻意逐键清理过期项，便于核对每一步。它没有 TinyLFU 的老化和候选比较，也不能用来估计实际缓存吞吐量。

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

- **立即准入，TTL 为 20 拍**。第 3、4 拍命中。第 5～7 拍的扫描引起三次淘汰，再读 `A`、`B` 又各淘汰一次，共五次。
- **第二次访问才准入，TTL 为 20 拍**。第 3、4 拍用来装入 `A`、`B`。三个扫描键都只出现一次，未挤走任何条目，第 8、9 拍命中。两组总命中数同为 2，命中发生在不同阶段。
- **立即准入，TTL 为 2 拍**。第 1 拍装入的 `A` 到第 3 拍恰好到期。整条轨迹无命中，7 个条目因过期清理，没有发生容量淘汰。

在线上也可以先用同一窗口内的 `expired_keys`、`evicted_keys` 增量缩小排查范围，再对照请求轨迹与回源数据。[《缓存系统（七）：压测、回源计数与尾延迟诊断》](/posts/caching-systems/caching-observability-benchmarking-troubleshooting/#生产诊断内存碎片slowlog-与-latency-doctor)列出了排查时需要一起观察的指标。

## 总结

- TTL 限制本次回填的复用时间。判定商品价格是否仍然有效，还需要知道源记录的版本。
- 对容量的诊断需要三个数：可计入淘汰的字节数、分配器占用的空间、进程常驻内存。三者回答不同问题。
- 一次性扫描既可能冲掉热点，也可能被准入规则过滤。对照扫描前后的命中位置和回源量，比单看整段命中率更容易发现差异。

即便把过期期限、分配器碎片和准入淘汰调校到理想状态，TTL 本身依然挡不住“写库已提交新价、并发旧读却反手覆写缓存”的时序交错。下一篇[《缓存系统（三）：读写策略、失效竞态与版本水位》](/posts/caching-systems/cache-database-consistency-patterns/#旁路缓存的失效竞态与延迟双删)将把一次商品调价拆成提交、删键和回填三个动作，按两种并发顺序复演旧价回填，并对比代次令牌与版本水位各自能拦截哪类旧数据。

## 延伸阅读

- Remzi H. Arpaci-Dusseau、Andrea C. Arpaci-Dusseau，《Operating Systems: Three Easy Pieces》（[Beyond Physical Memory: Policies](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-beyondphys-policy.pdf) 一章）——用页面置换轨迹对比 FIFO、LRU、Clock 与工作集局部性，建立替换策略的基础直觉。
- [Memcached Documentation](https://docs.memcached.org/)——系统查阅 Memcached 服务端参数配置、Slab 内存统计与运行期运维命令。

[^expire]: [Redis `EXPIRE`](https://redis.io/docs/latest/commands/expire/) 说明绝对过期时间、访问检查和主动清理。

[^redis-repl]: [Redis Replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)——说明主节点驱动键过期并向副本异步传播合成 `DEL` 命令的复制契约。

[^pexpireat]: [Redis `PEXPIREAT`](https://redis.io/docs/latest/commands/pexpireat/)——定义以毫秒级绝对 Unix 时间戳设定键到期时刻的命令语义。

[^pttl]: [Redis `PTTL`](https://redis.io/docs/latest/commands/pttl/)——定义毫秒级剩余生存时间返回格式，以及自 Redis 2.8 起 `-1`（存在但无期限）与 `-2`（键不存在）的状态码约定。

[^set]: [Redis `SET`](https://redis.io/docs/latest/commands/set/)——说明默认覆盖写会清除既有 TTL，以及单命令原子设期的 `EX` 选项和 Redis 6.0 起支持沿用剩余期限的 `XX KEEPTTL` 组合。

[^redis-info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/)——定义 `stats` 段的 `expired_keys`、`evicted_keys` 与 `memory` 段的 `used_memory`、`used_memory_rss`、`allocator_frag_ratio` 指标定义。

[^memcached-slabs]: [Memcached Performance and Efficiency](https://docs.memcached.org/serverguide/performance/#how-memory-gets-allocated-for-items) 说明页、块和尺寸类如何分配给条目。

[^memcached-rebalancer]: [Memcached 1.6.24 `memcached.c`](https://github.com/memcached/memcached/blob/1.6.24/memcached.c) 中的 `settings_init` 给出尺寸、增长因子与跨类再平衡的默认设置。

[^redis-memopt]: [Redis Memory optimization](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/) 解释释放条目、分配器复用和常驻内存之间的差异。

[^defrag]: [Redis 7.2.4 配置](https://github.com/redis/redis/blob/7.2.4/redis.conf) 说明主动碎片整理的构建要求、阈值与 CPU 预算。

[^redis-mempurge]: [Redis `MEMORY PURGE`](https://redis.io/docs/latest/commands/memory-purge/)——说明主动请求 `jemalloc` 清理并归还空闲脏页的行为，以及在非 `jemalloc` 编译环境下的无操作表现。

[^ostep]: Arpaci-Dusseau 与 Arpaci-Dusseau，[Operating Systems: Three Easy Pieces，第 22 章](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-beyondphys-policy.pdf)，用固定访问轨迹比较到达顺序、最近访问与频率。
[^sieve]: Yazhuo Zhang、Juncheng Yang、Yao Yue、Ymir Vigfusson、K. V. Rashmi，[SIEVE is Simpler than LRU: an Efficient Turn-Key Eviction Algorithm for Web Caches](https://www.usenix.org/conference/nsdi24/presentation/zhang-yazhuo)（USENIX NSDI 2024）——提出基于单 FIFO 队列、`visited` 比特位与扫描手实现无锁读命中与快速降级淘汰的 SIEVE 算法。

[^lruk]: Elizabeth J. O'Neil、Patrick E. O'Neil、Gerhard Weikum，[The LRU-K Page Replacement Algorithm for Database Disk Buffering](https://www.cs.cmu.edu/~natassa/courses/15-721/papers/p297-o_neil.pdf)（ACM SIGMOD 1993）——通过追踪最近 $K$ 次引用间隔识别一次性扫描页与长期高频页。

[^twoq]: Theodore Johnson、Dennis Shasha，[2Q: A Low Overhead High Performance Buffer Management Replacement Algorithm](https://www.vldb.org/conf/1994/P439.PDF)（VLDB 1994）——利用 FIFO 入口缓冲区与辅助队列以 $O(1)$ 复杂度近似 LRU-2 的抗扫描能力。

[^slru]: Ramakrishna Karedla、J. Spencer Love、Bradley G. Wherry，[Caching Strategies to Improve Disk System Performance](https://doi.org/10.1109/2.268884)（IEEE Computer，1994）——定义将缓存划分为试用段与保护段以隔离单次扫描流的分段 LRU（SLRU）。

[^redis-eviction]: [Redis Key eviction](https://redis.io/docs/latest/develop/reference/eviction/) 说明计入 `maxmemory` 的用量、候选范围和采样参数。

[^evict-source]: [Redis 7.2.4 `evict.c`](https://github.com/redis/redis/blob/7.2.4/src/evict.c) 实现 16 个位置的候选池、频次概率递增和按分钟衰减。

[^tinylfu]: Gil Einziger、Roy Friedman、Ben Manes，[TinyLFU: A Highly Efficient Cache Admission Policy](https://arxiv.org/abs/1512.00727)，给出近期频次估计、Doorkeeper 和 W-TinyLFU 的窗口设计。

[^caffeine]: [Caffeine Design](https://github.com/ben-manes/caffeine/wiki/Design) 说明窗口自适应、可丢弃的读样本和不可丢失的写事件。
