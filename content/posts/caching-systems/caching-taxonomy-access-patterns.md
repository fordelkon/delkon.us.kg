---
title: "缓存系统（一）：命中率、回源成本与两级缓存"
description: "区分硬件、DNS、HTTP 与应用缓存，计算两级缓存的命中收益，并用九步访问轨迹解释为什么加入 L1 后可能增加数据库回源。"
publishDate: "2027-01-01T12:00:00+08:00"
tags: ["caching", "networking", "concurrency", "python"]
---

假设一次商品读取查库要 12 ms；若先查缓存，命中要 1 ms，未命中则多花 1 ms 探查、1 ms 回填。每 100 次读取有 90 次命中时，平均耗时是 $0.9\times1+0.1\times14=2.3$ ms。这个算例只问平均耗时。若给共享缓存再加一层进程内缓存，数据库收到的请求也一定会减少吗？

文末的九次读取会得到一个反例。先看沿途各层缓存分别保留什么，再确定计算命中率和回源次数的分母。

## 缓存是谁的，保存的是什么

商品请求沿途可能触及以下四类缓存。CPU 缓存参与程序执行中的内存访问，DNS 缓存影响名称解析，HTTP 缓存可以在请求到达商品服务前直接返回响应。应用缓存则由商品服务显式读取和更新。

| 缓存类型 | 谁在保存什么 | 什么决定能否继续复用 |
| --- | --- | --- |
| 硬件缓存 | CPU 按**缓存行**（cache line）保存内存数据副本 | 硬件一致性协议在多核之间协调视图；两个核心各自修改不相关的计数器，若恰好落在同一缓存行内也会触发[伪共享](/posts/concurrency/atomics-memory-model/#缓存一致性与伪共享) |
| DNS 缓存 | 递归解析器、部分客户端解析器保存资源记录及部分否定应答 | 权威域名服务器改了记录后，旧记录按各自剩余 TTL 逐步过期，不会全局同步消失，见 [DNS 缓存与 TTL](/posts/networking/dns-resolution-caching-encrypted-queries/#缓存ttl-与错误结果) |
| HTTP 缓存 | 浏览器、CDN 或反向代理保存可复用的 HTTP 响应 | 由请求头、响应指令与验证器共同约束；陈旧响应通常先再验证，允许复用旧值的规则另有条件[^rfc9111] |
| 应用缓存 | 商品服务在自身进程堆或共享缓存服务中保存领域对象或序列化载荷 | 应用自行决定键名、写入时机、过期期限与失效策略；数据库提交新价格不会自动抹掉这些副本 |

按 RFC 9111，HTTP 缓存比较响应的当前年龄 `current_age` 与新鲜期。例如，`Cache-Control: max-age=60` 给出了 60 秒新鲜期。在满足复用条件时，**新鲜**（fresh）的响应可以直接返回[^rfc9111]。

响应变为**陈旧**（stale）后，缓存可以把先前收到的实体标签 `ETag` 放入 `If-None-Match`，向源站发出条件请求。若标签仍匹配，源站对 GET 或 HEAD 返回不带消息体的 `304 Not Modified`[^rfc9110]。缓存据此更新先前保存的响应头，并复用正文。再验证省下了正文传输，仍需一次往返[^rfc9111]。

因此，一旦共享 HTTP 缓存允许不同用户复用同一份商品页响应，就不能把某位会员的专属折扣价混入可公开缓存的响应中。即便后台改了价格、商品服务也立刻删除了 Redis 里的商品键，已经落在浏览器或 CDN 里的 HTTP 响应依然会按 [HTTP 缓存规则](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)继续复用[^rfc9111]。

## 应用缓存的两级读路径

本文的 L1、L2 按应用进程边界划分。

- **进程内本地缓存**（in-process cache，L1）可保存已解码的商品对象，命中后直接读取。每个进程各留一份，重启后需要重新加载。如果把可变对象交给调用方，调用方修改价格也会改到下一次读取的内容。可用不可变对象或按需复制来隔离修改；在使用垃圾回收的运行时，还要测量对象存活对内存与回收耗时的影响。
- **进程外共享缓存**（out-of-process cache，L2）让多台应用实例共享同一键空间。以 Redis 为例，`MGET` 可在一条命令中读取多个键，流水线（pipelining）允许客户端连续发送多条命令后再读取回复。两者都能减少等待往返的次数，网络传输和 RESP 编解码仍有成本[^redis-pipelining][^redis-resp]。

```mermaid title="旁路缓存下一次商品读取的 L1/L2 读路径" description="优先查询进程内 L1，未命中时再查询共享 L2，两级均未命中才回源数据库；回源或 L2 命中后的回填采用同步尽力而为语义，不应因回填失败阻断已获取的数据返回。"
flowchart TB
 read["按 SKU 读取商品"] --> local{"进程内 L1 命中？"}
 local -->|是| done["返回商品响应"]
 local -->|否| shared{"共享 L2 命中？"}
 shared -->|是| fill1["尽力而为写入 L1"]
 shared -->|否| origin["查询源站数据库"]
 origin --> fill2["尽力而为写入 L2"]
 fill2 --> fill1
 fill1 --> done
 class local,shared state
 class origin resource
 class done result
```

图中假设缓存读取正常，且业务允许尽力回填。数据库已经返回商品时，即使 L2 的写入超时，也可以继续填充 L1、返回商品，同时记录写入失败。同步等待仍占用本次请求的延迟预算；读取缓存超时的情况另行计数。

即使数据库缓冲池里已经有相应数据页，SQL 查询仍要[执行查询计划并组装结果](/posts/database-internals/relational-architecture-query-lifecycle/)。本地命中可以省去这段执行与往返，但若本地使用精确 LRU，每次读命中通常也会[更新受同步保护的访问顺序](/posts/algorithm/lru/#并发边界命中查询也会改写状态)。

## 命中率、字节收益与延迟盈亏线

同一批请求可能有很高的请求命中率，却只省下很少的传输字节。比较方案前，先固定观测窗口、业务读取单位和回源规则。

### 请求命中率与字节命中率

假设每次读取只查一个商品键、查询都成功，命中 $H$ 次、缺失 $M$ 次，且 $H+M>0$。**请求命中率**（request hit ratio）和**未命中率**（miss ratio）分别为

$$
\begin{aligned}
h &= \frac{H}{H + M}, \\
m &= 1 - h = \frac{M}{H + M}.
\end{aligned}
$$

Redis 的 `INFO stats` 给出 `keyspace_hits` 与 `keyspace_misses` 的累计值。对同一实例、同一计数周期取窗口增量，得到顶层键查找命中率。以下以 Redis 7.2.4 主节点为例[^redis-info]。

- `GET` 检查到键已过期，会按缺失计数。
- `MGET k1 k2` 若一个键命中、另一个缺失，两个计数器各加一。
- `HGET sku:42 discount_price` 只要外层哈希键存在，即使字段缺失，顶层键仍算命中。
- `EXISTS` 也会计入顶层键查找，应用不能把所有命中都当成商品读取。
- 熔断器在请求发出前旁路，Redis 看不到这次读取。客户端发出请求后超时，Redis 却可能已经执行并计数。用于缓存“商品不存在”的条目也算命中，而且可能确实省去一次查库。实际回源次数应在应用发起数据库调用时计数。

当不同商品的载荷大小悬殊时（例如既有 64 B 的库存状态标记，又有 256 KiB 的富文本与规格聚合列表），只看请求命中率会遮蔽带宽、序列化与大响应传输瓶颈。此时需要引入**字节命中率**（byte hit ratio）$h_B$，用第 $i$ 次请求对应的有效载荷字节数 $b_i$ 对命中与未命中加权。分母须大于零。

$$
h_B = \frac{\sum_{i \in \text{hits}} b_i}{\sum_{i \in \text{all}} b_i}
$$

假设 99 次命中每次返回 1 KiB 商品摘要，另一次未命中从源站拉回 1 MiB 完整档案。在相同编码下，请求命中率高达 99%，字节命中率却只有 $99 / (99 + 1024) \approx 8.8\%$——缓存挡住了几乎全部请求次数，最大的那笔网络传输与序列化负担依然落在回源路径上。计算 $b_i$ 时还要明确口径是否一致：负缓存条目往往只有几十字节而真实商品有数 KiB；缓存侧启用压缩后，线上传输字节会小于应用进程解压后的对象体积；而在 HTTP 缓存中，`304 Not Modified` 只传响应头而不传正文，若拿响应线字节当 $b_i$ 就会扭曲对源站生成成本的估计。

### 平均访问延迟与未命中放大

借用 OSTEP 的平均内存访问时间模型，先按命中与未命中分支加权。这里还要计入同步回填[^ostep]。记命中耗时为 $t_{\text{hit}}$，未命中路径总耗时为 $t_{\text{miss}}$。在同步回填的模型里，未命中路径包含缓存探查 $t_{\text{check}}$、回源 $t_{\text{origin}}$ 和回填 $t_{\text{fill}}$。若改为异步回填，回填仍消耗应用与缓存的资源，但其耗时移出本次请求的延迟路径。

用命中率 $h$ 和未命中率 $m$ 加权，得到**期望访问延迟**：

$$
E[T] = h\,t_{\text{hit}} + m\,t_{\text{miss}}.
$$

这个模型假设 $t_{\text{origin}} > t_{\text{hit}} > 0$，探查缓存与回填所花的时间非负。以直接回源的耗时 $t_{\text{origin}}$ 为基线，缓存带来的平均延迟收益为：

$$
\begin{aligned}
\Delta T &= h(t_{\text{origin}} - t_{\text{hit}}) \\
         &\quad - (1-h)(t_{\text{check}} + t_{\text{fill}}).
\end{aligned}
$$

令 $S = t_{\text{origin}} - t_{\text{hit}}$ 表示一次命中节省的时间，$C_{\text{miss}}$ 表示未命中时的额外探查和回填耗时。解 $\Delta T > 0$ 可得平均延迟开始下降所需的命中率：

$$
h > \frac{C_{\text{miss}}}{S + C_{\text{miss}}}.
$$

若缓存命中本身几乎不比查库快，或者未命中探空与同步序列化回填极重，这套模型下就很难获得正的延迟净收益。同时必须记住，在线系统里的 $t_{\text{origin}}$ 并非常数：缓存卸掉大部分读压后，数据库的锁等待和队列排队时间往往同步下降；反过来，一旦命中率跌落或发生并发回源风暴，涌向源站的排队延迟会非线性飙升，必须以真实负载下的实测耗时重新校准。

若两段观测的总读速率相同，每次未命中恰好查一次库，且没有超时旁路、合并或重试，则命中率从 $h<1$ 降至 $h'$ 时，回源速率变为原来的 $(1-h')/(1-h)$ 倍。从 99% 降到 95%，每百次读取的回源次数就从一次升到五次。读流量若也翻倍，回源速率会变成原来的十倍。

设 $F_h(x)$ 和 $F_m(x)$ 分别为命中与未命中时的耗时分布函数。一次读取的整体耗时分布为：

$$
F_T(x) = h F_h(x) + m F_m(x).
$$

假设每次未命中都比命中慢，并使用连续分布或大样本近似。若未命中率 $m$ 高于 1%，整体 p99 就落在未命中分支上。此时命中样本已经全部排在这个点之前，剩下的概率才由未命中分支补足：

$$
F_m(x) = 1 - \frac{0.01}{m}.
$$

例如未命中率为 5% 时，整体 p99 对应未命中样本的 p80。未命中率降至 1% 或以下后，整体 p99 可以回到命中分支或两段交界处。若两条路径的耗时区间重叠，则需[分别测量命中、未命中和端到端延迟](/posts/concurrency/parallelism-execution-units/#性能测量回答什么)，单看命中率无法推算尾延迟。

### 两级条件命中率与工作负载分布

把单层成本模型递推到 L1 + L2 两级串联时，最容易写错的指标是 L2 的命中率。设 L1 的全局请求命中率为 $h_1$，在 L1 未命中并真正抵达 L2 的那部分残差流量上，L2 接住的比例记为**条件命中率**（conditional hit ratio）$h_{2\mid \neg 1}$。若 L1 全部命中，L2 没有收到请求，其条件命中率无从计算。若 L1 的每次未命中都查询 L2，且 L2 的每次未命中都单独回源一次，两级的组合命中率与最终回源比例分别为

$$
\begin{aligned}
h_{\text{total}} &= h_1 + (1-h_1)h_{2\mid\neg 1}, \\
m_{\text{origin}} &= (1-h_1)(1-h_{2\mid\neg 1}).
\end{aligned}
$$

在同步回填的模型里，用 $c_1$、$c_2$、$c_3$ 表示三条完整路径的耗时：

| 路径 | 耗时包含哪些步骤 |
| --- | --- |
| $c_1$：L1 命中 | 读取 L1 |
| $c_2$：L2 命中 | 查询 L1 未命中，读取 L2，回填 L1 |
| $c_3$：两级未命中 | 查询两级缓存，读取数据库，回填 L2 和 L1 |

将三条路径各自的耗时乘以发生概率，再相加：

$$
\begin{aligned}
E[T_{1,2}] &= h_1 c_1 \\
&\quad + (1-h_1)h_{2\mid\neg 1}\,c_2 \\
&\quad + m_{\text{origin}}c_3.
\end{aligned}
$$

:::caution[L2 命中率取决于它收到哪些请求]
L1 若拦住了重复访问最多的热键，抵达 L2 的访问局部性可能变弱[^hennessy]。因此，要在两级架构下实际测量 $h_{2\mid\neg 1}$。单层 L2 时测得的 $h_2$ 对应另一批流量。
:::

给一万个商品留两百个槽位，能拦住多少请求？设缓存容量为 $C$，键空间大小为 $N$，且 $0 < C \le N$。先用**独立引用模型**（Independent Reference Model，IRM）比较两类分布。该模型假设各次访问相互独立，抽取每个键的概率保持不变：

- **均匀随机分布**（uniform distribution）：每个键被抽中的概率相等，对只利用过去请求的在线策略，下一次读取独立于当前缓存内容；若已装满 $C$ 个互异键，命中率恰为 $C/N$，未装满时更低。
- **齐普夫与类齐普夫分布**（Zipf and Zipf-like distributions）：将键按流行度从高到低排序后，第 $i$ 名键（$1 \le i \le N$）的访问概率满足幂律衰减：

$$
P(i) = \frac{i^{-\alpha}}{\sum_{j=1}^{N} j^{-\alpha}}.
$$

其中 $\alpha > 0$ 控制概率下降的速度。$\alpha = 1$ 对应严格齐普夫分布。Breslau 等人用多组 Web 代理轨迹说明，以独立引用模型和 $0 < \alpha < 1$ 的类齐普夫分布可以解释一些命中率随容量增长的现象。各应用轨迹拟合出的指数不同，估算工作集时应使用该服务自己的访问轨迹[^breslau1999]。

真实生产流量还远远超出稳态 IRM 分布的假设，至少有三类现实扰动会直接改写缓存收益：

- **扫描污染**（scan pollution）：例如凌晨一次全量商品对账导出或爬虫顺序翻页，会把大量此后不再读取的冷商品灌入缓存，若淘汰策略没有准入过滤，活跃热键会被一次性扫出内存。
- 商品频繁改价且每次提交都删键时，每次改价后的首次读取要重新加载。如果写入之间很少有第二次读取，回填带来的复用就很少。
- 同样一次未命中，查主键与跨表汇总的开销不同。可以按键估计单位时间可省下的查库成本；容量有限时，还要比较对象占用的字节数及更新频率。

## 本地缓存与两级干扰实验

当 L1 拦住一次请求，L2 的访问顺序也少了一次更新。这个变化和实例间是否能读到同一版本，是两个独立问题。

### 本地 L1 的失效漂移与包含策略

实例 A 提交新价格并删除 L2 商品键后，实例 B 仍可能从自己的 L1 返回旧价。实际允许旧多久，取决于本地期限、失效消息能否送达，以及旧版本是否会被再次回填。并发读写中的[代次与版本水位](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)解决的是最后一种情况。

容易被忽略的另一层变化发生在容量替换上。借用计算机体系结构对多级缓存的分类，两级缓存的协调关系有三种基本策略：

- **包含式**（inclusive）：要求所有存在于 L1 中的条目都必须同时留在 L2 中；一旦 L2 因容量不足淘汰某键，也要驱逐 L1 中的副本。
- **排他式**（exclusive）：同一个键同一时刻只允许落在 L1 或 L2 其中之一，从 L2 命中并提拔到 L1 时会顺带从 L2 腾出位置，以此换取接近两层容量之和的有效去重空间，代价是每次流转都要写回或迁移。
- **非包含非排他**（Non-Inclusive Non-Exclusive，NINE）：L1 与 L2 各自独立决策写入与淘汰，互不强制同步驱逐。图中的两级回填方案具有这种关系[^hennessy]。

若应用对热键的读取主要在 L1 命中，使用 LRU 的 L2 就很少有机会更新它的访问顺序。L2 可能先将它淘汰；之后 L1 也淘汰这个键或进程重启时，下一次读取便要查库。

<span id="九次读取少查-l2为什么反而多回源一次"></span>

### 实验：九次读取中的 L2 反向放大

下面用一段九步读取轨迹 `A B A B A C D A C` 验证这种两级干扰。实验从空缓存开始，设定 L1 最多放 2 个键、L2 最多放 3 个键，两层都严格遵循[经典 LRU 的访问顺序](/posts/algorithm/lru/)：每次访问命中则移至队尾（最新），容量满时移走队首（最旧）。Python 3 标准库的 `OrderedDict` 能直接表达“移到队尾”和“移走队首”，以下模拟四组容量配置 `(cap1, cap2)`：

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

输出结果按顺序列出这 9 次读取的命中位置：`1` 表示命中 L1，`2` 表示命中 L2，`-` 表示两级均未命中而回源（容量为 0 代表不启用该层）：

```text
(0, 0) ---------
(0, 3) --222--22
(2, 0) --111----
(2, 3) --111---2
```

第 7 步读 `D` 时，两种配置的 L2 容量都是 3，淘汰对象却不同。

| 配置 | 第 6 步后 L2 从旧到新 | 第 7 步淘汰 | 第 8 步读 A | 九步内回源 |
| --- | --- | --- | --- | --- |
| 仅 L2 | B, A, C | B | L2 命中 | 4 次 |
| L1 + L2 | A, B, C | A | 两层均缺失 | 5 次 |

两层配置下，第 3 至 5 步对 `A, B, A` 的读取只刷新 L1。到第 7 步，L1 已经换成 `C, D`，L2 又刚好挤走 `A`，于是第 8 步多查了一次数据库。

把路径次数代回[条件命中公式](#两级条件命中率与工作负载分布)。L1 拦住九次读取中的三次。L2 收到六次读取并命中一次，所以条件命中率约为 16.7%。整体命中四次，回源五次。与只用 L2 相比，共享缓存少查三次，数据库却多查了一次。

九步轨迹只证明这种干扰可能发生。比较真实部署时，可让同一批按时间排序的业务请求分别经过两种配置，再比较回源次数、延迟分位数和两层的内存占用。

## 总结

选缓存位置时先确定谁持有副本、谁能让它失效。衡量收益时，用应用端回源次数回答数据库减负了多少，用请求和字节两个分母解释流量，最后用各路径的耗时分布检查尾延迟。改变 L1 容量会改变 L2 收到的请求，因此需要重测 L2 的条件命中率。

下一篇讨论[条目的过期、内存占用、淘汰与准入](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)。

## 延伸阅读

- John L. Hennessy、David A. Patterson，《Computer Architecture: A Quantitative Approach》（第 6 版，Appendix B: Review of Memory Hierarchy）——系统推演平均访存时间（AMAT）、三类未命中（Compulsory/Capacity/Conflict）以及 Inclusive / Exclusive 多级缓存策略的定量权衡。
- Randal E. Bryant、David R. O'Hallaron，《Computer Systems: A Programmer's Perspective》（第 3 版，第 6 章: The Memory Hierarchy）——从存储技术速度差与时间/空间局部性出发，建立跨存储层级的工作集与性能直觉。

[^ostep]: Arpaci-Dusseau 与 Arpaci-Dusseau，[Operating Systems: Three Easy Pieces，第 22 章 §22.1](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-beyondphys-policy.pdf)，用命中与未命中的概率推导平均内存访问时间。
[^rfc9111]: [RFC 9111 §4.2, §4.3](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.2)——定义 HTTP 缓存的新鲜度生存期计算（含 `max-age` 与 `current_age`）及过期后通过条件请求刷新（freshen）已存储响应的规则。

[^rfc9110]: [RFC 9110 §8.8.3, §15.4.5](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3)——定义 `ETag` 实体标签验证器语义，以及条件请求未变更时省略响应体、复用缓存表示的 `304 Not Modified` 状态码。

[^redis-pipelining]: [Redis Pipelining](https://redis.io/docs/latest/develop/use/pipelining/)——说明将多条命令打包连续发送免去逐条等待回复，从而摊薄 TCP RTT 与内核系统调用开销的机制。

[^redis-resp]: [Redis serialization protocol (RESP) specification](https://redis.io/docs/latest/develop/reference/protocol-spec/)——定义 Redis 客户端与服务端在 TCP 连接上交互所使用的请求与响应序列化格式。

[^redis-info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/)——定义 `stats` 段中 `keyspace_hits` 与 `keyspace_misses` 顶层键查找计数器。Redis 7.2.4 的 [`lookupKey` / `existsCommand`](https://github.com/redis/redis/blob/7.2.4/src/db.c)、[`mgetCommand`](https://github.com/redis/redis/blob/7.2.4/src/t_string.c) 与 [`hgetCommand`](https://github.com/redis/redis/blob/7.2.4/src/t_hash.c) 给出各命令的查找粒度。

[^breslau1999]: Lee Breslau、Pei Cao、Li Fan、Graham Phillips、Scott Shenker，[Web Caching and Zipf-like Distributions: Evidence and Implications](https://pages.cs.wisc.edu/~cao/papers/zipf-implications.html)（IEEE INFOCOM 1999，DOI: `10.1109/INFCOM.1999.749260`）——基于多组 Web 代理轨迹验证类齐普夫分布与独立引用模型下的缓存命中规律，并揭示各轨迹偏斜指数 $\alpha$ 的差异。

[^hennessy]: John L. Hennessy、David A. Patterson，《Computer Architecture: A Quantitative Approach》（第 6 版，Appendix B）——建立平均访存时间（AMAT）、局部/全局缺失率（条件命中率）以及 Inclusive / Exclusive / NINE 多级缓存策略的定量分析框架。
