---
title: "缓存系统（二）：过期、容量淘汰与准入"
description: "沿缓存条目的生命周期区分过期、失效、容量淘汰和准入，用固定访问轨迹观察 LRU 的扫描污染，并对照 Redis 的 TTL 与内存策略。"
publishDate: "2027-01-02T12:00:00+08:00"
tags: [caching, python]
---

一条商品价格写入缓存时设了 60 秒期限。第 10 秒查它，可能已经不在；反过来，如果第 10 秒商家改了价，缓存也可能在接下来 50 秒里照常返回旧价。前者要问“什么把条目移走了”，后者要问“什么能让缓存知道价格变了”。只看 TTL，回答不了这两个问题。

## 从回源结果到条目退出

沿用[两级缓存的商品读路径](/posts/caching-systems/caching-taxonomy-access-patterns/#应用缓存的两级读路径)。数据库查到了商品，应用可以把它直接还给读者，却不一定要留一份给下一次请求。若决定留下，再约定固定的**生存时间**（time to live，TTL）：从这次填充开始计时，读命中不延长它。

| 决策 | 触发条件 | 条目的结果 |
| --- | --- | --- |
| **准入**（admission） | 回源取到结果 | 接纳为条目，或直接返回给当前请求 |
| **过期**（expiration） | 到达条目的时间上限 | 后续查找按未命中处理 |
| **失效**（invalidation） | 应用知道条目已不适合复用 | 主动删除条目，或改变复用它的条件 |
| **容量淘汰**（capacity eviction） | 空间或权重预算不足 | 按策略移除一个或多个已存条目 |

```mermaid title="从回源结果到条目退出" description="返回给当前请求的结果可以被拒绝准入。接纳后的条目可以因时限、失效或容量压力退出，三种退出有各自的触发条件。"
flowchart TB
 source["回源得到结果"] --> admission{"接纳条目？"}
 admission -->|否| bypass["只返回当前请求"]
 admission -->|是| entry["写入缓存并设置到期时间"]
 entry -->|达到到期时间| expiry["过期"]
 entry -->|收到失效| invalidate["主动失效"]
 entry -->|容量不足| eviction["容量淘汰"]
 class entry state
 class expiry,invalidate,eviction result
```

TTL 约束的是这次填充，不是源数据的年龄。假设读者先查到旧价，商家随即提交新价并删除缓存，读者最后才把旧价填回去（见[迟到回填的时间线](/posts/caching-systems/cache-database-consistency-patterns/#删除成功之后谁又写了一次)）：一个刚写入、还剩整整 60 秒的条目，已经过时。若每次命中都把期限往后推，热商品的旧价甚至可以一直续下去。这种滑动期限适合表达“多久没人访问就丢掉”，不能单独表达“只返回最近 60 秒内确认过的价格”。

## Redis 如何区分逻辑过期和清理

在 Redis 主节点上读取已到期的键，得到的是未命中，不需要等后台清理。Redis 既会在访问时处理过期键，也会主动检查带期限的键，回收那些再也没人访问的条目。因此，“不能再读”与“内存已经回收”不是同一个时刻[^expire]。

`EXPIRE key 60` 给已有键设置 60 秒期限；`PTTL` 以毫秒返回剩余时间，用 `-1` 表示键存在但没有期限，用 `-2` 表示键不存在（Redis 2.8 起）[^pttl]。容易忽略的是，普通 `SET` 成功覆盖值时也会清除原期限。用一次 `SET ... EX 60` 同时写值和期限，可以避免客户端在 `SET` 与 `EXPIRE` 之间中断，留下一个没有期限的键。若只想替换已有值、沿用原期限，可用 `SET ... XX KEEPTTL`[^set]。

在专用的本地 Redis 实例（6.0 或更新版本）中打开 `redis-cli`，一次粘贴下面的命令。键名只用于这次实验：

```text title="redis-cli 输入"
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

四次 `PTTL` 的预期结果依次是：正数、`-1`、正数、`-2`。剩余毫秒取决于两条命令的间隔，不必等于 `60000`。第三次能看到正数，是因为 `EXPIRE` 恢复了期限，`KEEPTTL` 沿用了它；最后一次是 `-2`，因为删除后 `XX` 条件不成立，没有重新创建键。

## 容量策略决定谁先离开

假设缓存里最早放入的是 `A`，随后放入 `B`，刚刚又读过 `A`。现在必须空出一个位置。先用经典页替换模型比较排序信号，再看 Redis 如何近似实现它们[^ostep]。

| 策略 | 记录什么 | 这次怎么选 |
| --- | --- | --- |
| **先进先出**（first in, first out，FIFO） | 进入缓存的顺序 | 淘汰先放入的 `A`，命中不会改变排序 |
| **最近最少使用**（least recently used，LRU） | 最后一次使用的顺序 | 淘汰 `B`，因为 `A` 刚被使用 |
| **最不经常使用**（least frequently used，LFU） | 一段历史中的访问频率 | 得先知道 `A`、`B` 各被访问多少次；只有最近一次访问还不够 |

选择信号也决定了维护成本。经典 [LRU 命中时要移动链表节点](/posts/algorithm/lru/#并发边界命中查询也会改写状态)。多个线程共享一个缓存时，这个看似只读的操作也要协调；若用一把锁保护全表，所有命中都会经过同一个[临界区](/posts/concurrency/locks-condvars-shared-memory-sync/#临界区范围与锁的粒度)。

Redis 的 `maxmemory` 设定内存限额，`maxmemory-policy` 决定超出限额时怎么办。`allkeys-lru` 和 `allkeys-lfu` 可以从全部键中挑；`volatile-lru` 只挑设了期限的键。若没有这样的候选，`volatile-*` 策略就和 `noeviction` 一样，可能拒绝需要更多内存的写入，而非随意移走一个没有期限的键[^redis-eviction]。

Redis 并不维护严格排序的全局 LRU 链表：它对键采样，从候选中挑空闲较久的键。LFU 用概率计数器估算访问频率，通过衰减减少旧热点的影响，再用采样挑选候选。因此下面用精确 LRU 得出的逐键结果，不是对 Redis 下一次会淘汰哪个键的预测[^redis-eviction]。

从客户端看，过期和容量淘汰之后的 `GET` 都会返回键缺失。`INFO stats` 中 `expired_keys` 统计过期事件，`evicted_keys` 统计因内存限额而淘汰的键[^redis-info]。应比较同一实例、同一窗口的增量：它们有助于判断哪种情况变多了，却不能还原某次商品读取为何未命中。主动删除、写入失败、实例重启还得另查。

## 一次扫描为什么会清空热集合

假设容量只有两个键。相邻两轮都需要读 `A`、`B`。中间某个请求依次扫描 `C`、`D`、`E`，每个键只读一次。若每次未命中都接纳，严格 LRU 会保留最后两个冷键 `D`、`E`。第二轮 `A`、`B` 又要回源。这是**扫描污染**（scan pollution）。

换一个决策顺序：回源读 `C` 之后，先问“它值得顶掉 `A` 吗？”TinyLFU 记录近期访问，包括未命中，用近似频率比较新候选与原本要被淘汰的条目，而不是无条件让新键入驻。代价是要维护额外计数，突然变热的键也可能因为历史少而被拒。W-TinyLFU 给新条目一个短期窗口；从窗口离开时，再与主缓存的候选者比较[^tinylfu][^caffeine]。

### 本地实验比较两种准入规则

用同一条轨迹 `A B A B C D E A B` 做三个对照。每个位置是一拍逻辑时钟；每拍先清除所有到期条目，再访问当前键。容量按键数算，固定为两个。前两组 TTL 都是 20 拍，区别是首次访问就准入，还是至少访问两次才准入。第三组恢复首次准入，只把 TTL 缩为 2 拍。

这个模型像上一篇一样用 Python 记录 LRU 顺序，额外给每个条目保存到期的那一拍。`seen` 记的是整条轨迹上的访问次数，不衰减，也不和被淘汰者比较频率；这里比较的是两种准入规则，不是实现 TinyLFU。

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

每行依次给出命中发生在哪几拍、过期几个条目、因容量淘汰几个条目：

```text
([3, 4], 0, 5)
([8, 9], 0, 0)
([], 7, 0)
```

第一组在 `C D E` 扫描结束后只剩 `D`、`E`，最后再读 `A`、`B` 要回源两次。第二组扫描结束后仍是 `A`、`B`，代价却发生在开头：第二次读 `A`、`B` 也都未命中。整条轨迹中前两组各命中两次，准入改变了哪两次读得快，并没有凭空多省两次回源。若扫描后还要反复读热点，或不同键的回源代价不同，就该按实际轨迹重算。

第三组也以两次未命中结束，却没有淘汰任何键：每个条目都在争用容量前先到期，第一拍填入的 `A` 到第三拍再读就已过期。于是，同样是商品“没查到”，延长 TTL 只可能改变第三组的结果；第一组该检查准入和容量。若问题是“查到了旧价”，要检查的则是源数据更新后的失效路径。

[^ostep]: Arpaci-Dusseau 与 Arpaci-Dusseau，[Operating Systems: Three Easy Pieces，第 22 章](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-beyondphys-policy.pdf)，用访问轨迹比较 FIFO、历史访问顺序和频率提供的信息。
[^expire]: [Redis `EXPIRE`](https://redis.io/docs/latest/commands/expire/) 说明键期限、访问时过期和主动检查。
[^pttl]: [Redis `PTTL`](https://redis.io/docs/latest/commands/pttl/) 定义剩余毫秒及两个负值。
[^set]: [Redis `SET`](https://redis.io/docs/latest/commands/set/) 说明覆盖时的期限行为与 `EX`、`XX`、`KEEPTTL`。
[^redis-eviction]: [Redis key eviction](https://redis.io/docs/latest/develop/reference/eviction/) 说明内存策略、候选范围及近似 LRU 和 LFU。
[^redis-info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/) 定义 `expired_keys` 和 `evicted_keys`。
[^tinylfu]: Einziger、Friedman 和 Manes 的 [TinyLFU 论文](https://arxiv.org/abs/1512.00727) 提出频率准入比较和 W-TinyLFU。
[^caffeine]: [Caffeine 设计说明](https://github.com/ben-manes/caffeine/wiki/Design) 描述窗口、主缓存和并发维护方式。
