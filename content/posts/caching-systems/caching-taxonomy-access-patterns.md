---
title: "缓存系统（一）：命中率、回源成本与两级缓存"
description: "区分硬件、协议与应用缓存，用请求命中率、字节命中率和延迟估算缓存收益，再用同一批请求比较本地 L1、共享 L2 与直读源站。"
publishDate: "2027-01-01T12:00:00+08:00"
tags: ["caching", "networking", "concurrency", "python"]
---

商品详情服务按商品编号查询数据库。如果 100 次读取中有 90 次能直接从缓存取到商品，还值得给另外 10 次读取多加一次查询吗？这取决于命中省下了什么：一次本地内存读取、一次网络往返，还是一条昂贵的聚合查询。先分清是哪一处缓存，再算它省下多少次回源。

## 缓存是谁的，保存的是什么

一次商品读取可能涉及以下四类缓存，它们各自服务于不同的操作。DNS 命中只意味着拿到了解析结果；HTTP 命中却可能让请求根本到不了商品服务。CPU 缓存则在这些程序执行期间一直参与内存访问。

| 缓存 | 谁保存什么 | 什么决定能否继续复用 |
| --- | --- | --- |
| 硬件缓存 | CPU 按**缓存行**（cache line）保存内存数据 | 硬件的一致性协议协调不同核心上的副本。两个核心写不相关的计数器，若恰好落在同一行上，也可能发生[伪共享](/posts/concurrency/atomics-memory-model/#缓存一致性与伪共享) |
| DNS 缓存 | 递归解析器等保存资源记录，也可缓存某些否定应答 | 权威端改了地址，旧记录不会在所有解析器上同时消失，见 [DNS 缓存与 TTL](/posts/networking/dns-resolution-caching-encrypted-queries/#缓存ttl-与错误结果) |
| HTTP 缓存 | 浏览器或共享缓存保存可复用的响应 | 请求、响应指令和验证器共同约束复用。`max-age=60` 按响应年龄判断新鲜度；过期后带 `ETag` 再验证，`304 Not Modified` 可以省去正文，却没有省去往返[^rfc9111] |
| 应用缓存 | 商品服务在自己的进程或共享缓存服务中保存商品对象 | 应用选择键、填充时机、期限和失效方式；源站提交新价格，不会自动更新这些副本 |

例如，共享 HTTP 缓存若允许不同用户复用同一个商品响应，就不能把某个会员的专属价格当成通用价格返回。即使数据库更新、应用也清除了商品键，已经发出去的 HTTP 响应仍按 [HTTP 缓存规则](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)复用[^rfc9111]。

## 应用缓存的两级读路径

以下的 L1、L2 专指应用数据放置的位置，与 CPU 缓存的同名层级无关：

- **进程内本地缓存**（in-process cache，常称 L1 缓存）直接保存于应用进程的地址空间。若保存的是对象，命中可直接读取对象。条目随应用实例占用内存并独立失效，进程重启也会丢失这些内存条目。
- **进程外共享缓存**（out-of-process cache，本文称 L2 缓存）常用 Redis 或 Memcached。多个应用实例访问同一键空间，共享热点条目。传统的独立查找走套接字与编解码路径，批量读或流水线可以把多次查找的通信成本摊到一次交互。

```mermaid title="一次商品读取可能走哪条路" description="L1 命中时不查询 L2；只有两级都未命中才查询数据库。图中采用同步回填，回填完成才返回。"
flowchart TB
 read["按商品编号读取"] --> local{"进程内 L1 命中？"}
 local -->|是| done["返回商品"]
 local -->|否| shared{"共享 L2 命中？"}
 shared -->|是| fill1["写入 L1"]
 shared -->|否| origin["查数据库并写入 L2"]
 origin --> fill1
 fill1 --> done
 class local,shared state
 class origin resource
 class done result
```

即使数据库也把热数据留在内存中，[执行器仍须按计划取行](/posts/database-internals/relational-architecture-query-lifecycle/)并构造结果；应用层复用商品对象，省掉的是这次查询。它也有自己的开销：例如经典 LRU 命中时要更新访问顺序，这是一次[需要同步的写操作](/posts/algorithm/lru/#并发边界命中查询也会改写状态)。

## 命中次数、字节与延迟

### 一次命中省下多少数据

设观测窗口内共有 $N_{\text{req}}>0$ 次读请求，其中由缓存直接满足的次数为 $H$，穿透到下一层或源站的次数为 $M = N_{\text{req}} - H$。最常用的度量是**请求命中率**（request hit ratio）$h$ 与**未命中率**（miss ratio）$m$：

$$
h = \frac{H}{H + M}, \qquad m = 1 - h = \frac{M}{H + M}
$$

Redis 的 `INFO stats` 给出 `keyspace_hits` 和 `keyspace_misses`，分别统计实例主字典中成功和失败的键查找[^redis-info]。取同一窗口内两个计数器的增量，代入上式，得到的是 **Redis 键查找命中率**。一次商品请求可能没查 Redis，也可能查了五个键；即便查到的是“商品不存在”的占位值，Redis 也会记为键命中。要知道接口省下几次数据库查询，还得在应用侧数实际回源次数。

当缓存对象的体积跨度很大时（例如既有 64 B 的状态标记，又有 256 KB 的聚合列表），仅看请求命中率还会漏掉带宽与序列化瓶颈。此时需要引入**字节命中率**（byte hit ratio）$h_B$，按同一编码下每次请求对应的正文字节数 $b_i$ 加权。窗口内正文总量大于零时：

$$
h_B = \frac{\sum_{i \in \text{hits}} b_i}{\sum_{i \in \text{all}} b_i}
$$

例如，99 次命中各返回 1 KiB，另一次未命中要从源站读 1 MiB。按相同编码下的正文大小算，请求命中率是 99%，字节命中率却只有 $99/(99+1024) \approx 8.8\%$。按次数看，这个缓存已经挡住绝大多数读取；按字节看，最大的那次传输还在。

### 命中多快才值得多查一次

在**旁路缓存**（cache-aside）中，应用先查缓存；命中耗时记为 $t_{\text{hit}}$。未命中时，耗时依次是失败查询 $t_{\text{miss\_check}}$、回源 $t_{\text{origin}}$ 和同步回填 $t_{\text{fill}}$。若改为响应后异步回填，它就不计入本次响应耗时，但仍要占用资源。按《Operating Systems: Three Easy Pieces》第 22 章的平均访问时间模型，先按命中与未命中分支加权；这里的未命中代价还要计入同步回填[^ostep]。于是：

$$
E[T] = h \cdot t_{\text{hit}} + (1 - h) \cdot \bigl(t_{\text{miss\_check}} + t_{\text{origin}} + t_{\text{fill}}\bigr)
$$

与无缓存直连源站 $t_{\text{origin}}$ 相比，引入缓存带来的平均延迟净收益 $\Delta T = t_{\text{origin}} - E[T]$ 为：

$$
\Delta T = h \cdot \bigl(t_{\text{origin}} - t_{\text{hit}}\bigr) - (1 - h) \cdot \bigl(t_{\text{miss\_check}} + t_{\text{fill}}\bigr)
$$

在源站成本与各分支开销近似固定，且 $t_{\text{origin}} > t_{\text{hit}}$ 时，$\Delta T > 0$ 要求命中率满足下界。

$$
h > \frac{t_{\text{miss\_check}} + t_{\text{fill}}}{t_{\text{origin}} - t_{\text{hit}} + t_{\text{miss\_check}} + t_{\text{fill}}}
$$

若命中耗时本身和直读源站一样长，且未命中还有额外开销，这套固定成本模型给不出正的平均收益。在线系统还会变化。缓存降低源站请求量后，源站排队时间也可能下降，应该重新测量。

如果每次未命中都比任何一次命中慢，且未命中占比超过 1%，按累计比例定义的 p99 会落在未命中路径。两条路径的耗时区间有重叠时，单凭命中率无法定位 p99。[并发测量中的分位数](/posts/concurrency/parallelism-execution-units/#性能测量回答什么)提供了共同的测量口径。每次比较应同时观察端到端延迟与按路径分组的延迟。

两级缓存的请求次数可以用条件概率拆开：设 L1 命中率为 $h_1$。当 L1 全部命中时，L2 接到零次请求，不能为它计算条件命中率；当 $h_1<1$ 时，在 L1 未命中的流量中由 L2 接住的条件命中率为 $h_{2\mid \neg 1}$，则 L2 对全局请求的命中贡献为 $(1 - h_1) h_{2\mid \neg 1}$，最终仍须回源的比例为 $(1 - h_1)(1 - h_{2\mid \neg 1})$。每一层新增的空查与回填损耗，都必须靠它实际拦住的下一层高延迟来抵消。

## 容量有限，哪些请求会再次命中

给一万个商品留两百个位置，能挡住多少次查询？如果一段时间内反复访问的键很少，有限容量也能覆盖这段时间的**工作集**（working set）。这类复用体现了**访问局部性**（locality）。设缓存最多存 $C$ 个键，键空间大小为 $N$，先看两种简单分布：

- **均匀随机分布**（uniform distribution）：当每次访问独立同分布，且键等概率时，满容量缓存最多保存 $C$ 个键，下一次访问落在缓存中的概率至多为 $C/N$。这个计算按键数计量容量。具有时间相关性的请求序列可能得到不同结果。
- **幂律偏斜分布**：按**齐普夫定律**（Zipf's law）的推广形式，若将键按热度从高到低排序，第 $i$ 位键（$1 \le i \le N$）的访问概率满足幂律衰减：

$$
P(i) = \frac{i^{-\alpha}}{\sum_{j=1}^{N} j^{-\alpha}}
$$

其中 $\alpha > 0$ 控制偏斜程度，$\alpha$ 越大，请求越向头部少数键集中。Breslau 等人分析的 Web 代理轨迹出现了类似的偏斜，各轨迹拟合出的指数不同。应用应以自己的请求轨迹估算工作集大小和命中率。[^breslau1999]

均匀或偏斜只描述读请求。一份全量导出如果把每个商品都读入缓存，就可能用一批不会再读的键挤掉畅销品。写入顺序也有影响：若每次改价后都删除商品键，而两次改价之间只有一位读者，那位读者总在回源，应用还要承担删除和回填的成本。反过来，即便 90% 的商品都能命中，若剩下的 10% 每次都要做大表聚合，仍需单独测量这些慢请求。

## 加一层本地缓存会改变什么

L2 命中省下数据库查询，但没有省下网络往返。如果商品按 JSON 存在 L2，应用收到字节后还要解码。在 L1 直接保存应用需要的对象，可以省去这段工作，代价是多出了一份要维护的副本。

例如有两台商品服务，第一台改价后删了 L2 中的商品键，第二台的 L1 仍可返回旧价，直到收到失效通知、检查版本或失去本地条目。即使只有 L2，先前查到的旧价也可能在删键后才写回来。[失效与回填的两条时间线](/posts/caching-systems/cache-database-consistency-patterns/#删除成功之后谁又写了一次)给出了这个竞态的完整过程。

L1 也会改变 L2 眼中的热点。一个商品如果一直在 L1 命中，就不会刷新它在 L2 的最近访问时间。L2 可能先把它淘汰；应用稍后重启，原本最热的商品反而要回源。下面让同一组键分别经过一层和两层 LRU，看这个差别是否真的发生。

### 九次读取：少查 L2，为什么反而多回源一次？

依次读取 `A B A B A C D A C`。每种配置都从空缓存开始，L1 最多放两个键，L2 最多放三个。沿用[经典 LRU 的访问顺序](/posts/algorithm/lru/)：命中时移到队尾，新键放不下时移走队首。这里用 Python 的 `OrderedDict` 只记顺序，不需要为每个商品构造对象。

```python
from collections import OrderedDict


def replay(cap1, cap2):
    l1, l2 = OrderedDict(), OrderedDict()
    route = []

    def touch(cache, key, capacity):
        cache[key] = None
        cache.move_to_end(key)
        if len(cache) > capacity:
            cache.popitem(last=False)

    for key in "ABABACDAC":
        if key in l1:
            route.append("1")
        else:
            route.append("2" if key in l2 else "-")
            touch(l2, key, cap2)
        touch(l1, key, cap1)
    return "".join(route)


for caps in [(0, 0), (0, 3), (2, 0), (2, 3)]:
    print(caps, replay(*caps))
```

输出的每一位对应一次读取：`1`、`2` 分别表示本地和共享缓存命中，`-` 表示回源。容量为零表示该层不保留任何条目。

```text
(0, 0) ---------
(0, 3) --222--22
(2, 0) --111----
(2, 3) --111---2
```

关键是第七次读 `D`。只用 L2 时，前六次读完，三个键从最旧到最新排列为 `B A C`，所以 `D` 挤掉 `B`。加上 L1 后，中间的 `A B A` 都在本地命中，L2 的顺序停在 `A B C`，这次挤掉的是 `A`。第八次恰好要读 `A`：原来会命中，现在要回源。

最后一行有三次本地命中、一次共享命中、五次回源。L2 在它实际收到的六次请求中命中一次，对全部九次请求则只贡献一次。与仅用 L2 相比，少了三次共享缓存查询，却多了一次回源。这九步能复核访问次数，不能测出延迟；要判断加 L1 是否值得，仍要看两种操作在真实服务里各花多少时间。

[^rfc9111]: [RFC 9111 §4](https://www.rfc-editor.org/rfc/rfc9111.html#section-4) 定义 HTTP 缓存的复用、响应年龄、再验证与失效。

[^redis-info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/) 定义 `stats` 段中两项键查找计数器的统计对象。

[^breslau1999]: Breslau 等，[Web Caching and Zipf-like Distributions: Evidence and Implications](https://pages.cs.wisc.edu/~cao/papers/zipf-implications.html)，INFOCOM 1999。论文比较多组 Web 代理轨迹，并报告各轨迹不同的类 Zipf 指数。

[^ostep]: Arpaci-Dusseau 与 Arpaci-Dusseau，[Operating Systems: Three Easy Pieces，第 22 章 §22.1](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-beyondphys-policy.pdf)，用命中与未命中的概率推导平均内存访问时间。
