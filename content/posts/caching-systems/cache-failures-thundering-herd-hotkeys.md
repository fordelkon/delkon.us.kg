---
title: "缓存系统（四）：穿透、击穿与批量失效"
description: "把数据库的突发读量拆成不存在的商品、同键并发回源和成批到期三条轨迹，用取消实验和到期分桶检验各自的缓解手段。"
publishDate: "2027-01-20T12:00:00+08:00"
tags: [caching, concurrency, go, python]
---

下午两点，商品库每秒突然收到数千次查询。先看这些请求在查什么：是许多不存在的编号、刚过期的同一件商品，还是同一批到期的不同商品？同键合并能减少对同一商品的重复查询。还有一种情况是数据库读量没变，某个缓存分片却因热键占满了 CPU 或网络。

[主动失效](/posts/caching-systems/cache-database-consistency-patterns/)能缩短旧值在缓存中的停留时间，同时会让随后到达的读请求遇到缺失。先算这些未命中会给数据库增加多少流量，再按异常成因选择保护措施。

## 放大链路：从四类异常到回源风暴

假定两段等长窗口的原始请求速率相同，每次未命中触发一次查库。设正常请求命中率为 $h \in [0, 1)$，对应正常回源比例为 $1 - h$。当异常导致命中率滑落至 $h' < h$ 时，进入数据库的回源请求放大倍数（未计重试）为：

$$
A_{\text{miss}} = \frac{1 - h'}{1 - h}
$$

命中率从 99% 降到 90% 时，未命中比例从 1% 升到 10%。在未合并请求、也没有旁路的简化模型下，查库流量变成原来的十倍。再设异常期间每个原始请求平均额外发出 $r$ 次重试，重试的未命中率与其他请求相同。以正常期无重试为基准：

$$
A_{\text{total}} = (1 + r)\,\frac{1 - h'}{1 - h}
$$

在这组数字里，若每个原始请求平均额外发出两次重试，总回源量就是正常期的 30 倍。这四个名称分别描述键的分布或节点的瓶颈，一次故障可能符合多种描述。

| 异常 | 观察到的请求 | 可采取的措施 |
| --- | --- | --- |
| **缓存穿透** | 源站也不存在这些键，未命中后反复查空 | 重复编号用负缓存，大量不同编号可先过滤 |
| **缓存击穿**（cache stampede） | 同一热键缺失，多个尚未结束的加载查询同一条记录 | 合并在途加载，或提前刷新 |
| **缓存雪崩** | 批量到期或节点不可用，大量不同键同时回源 | 分散到期、限制回源；节点故障还要处理接管 |
| **热点键**（hot key） | 少数键占用大量 CPU 时间或网络字节，读请求可能一直命中 | 区分读写瓶颈，选择本地缓存、读副本或可安全拆分的写入 |

例如，`A17` 的商品详情是 16 KiB，受到每秒 50,000 次读取。即使每次都命中，缓存节点也要发送约 781 MiB/s 的正文，相当于约 6.55 Gbit/s，另外还有协议和连接开销。这类读热键首先消耗缓存节点的资源。库存扣减或计数更新造成的写热键则要承担写入压力。

```mermaid title="四类缓存异常在请求路径上的分叉" description="请求先抵达缓存分片，热键直接在分片侧耗尽带宽或 CPU。回源流量再按原因分叉：根本不存在的键形成穿透，单键过期并发形成击穿，成批到期或节点失联形成雪崩。" mobile-direction="TB"
flowchart LR
  req["并发请求"] --> shard{"路由至目标缓存分片"}
  shard -->|热键高并发或大载荷| hotkey["热点键：单分片 CPU 或网卡打满"]
  shard -->|未命中或缓存故障后回源| fork{"回源成因"}
  fork -->|键在源站也不存在| pen["缓存穿透：负缓存或过滤器拦截"]
  fork -->|单热键刚到期或被删| brk["缓存击穿：singleflight 与提前刷新"]
  fork -->|大批同刻到期或分片不可达后转回源| ava["缓存雪崩：分桶抖动与回源预算"]
  class req actor
  class shard,fork state
  class hotkey,pen,brk,ava risk
```

## 拦截无效回源：负缓存与布隆过滤器

### 负缓存的边界与键空间隔离

反复查同一个不存在的商品时，可把源站确认的 `NotFound` 作为有类型的结果短暂缓存。这样既能区分「缓存里没有记录」和「源站确认记录不存在」，也能让读取方把查询超时、无权限和服务错误交给各自的处理路径。[^negative]

负缓存键要包含租户和可见性范围，TTL 取决于业务能接受多长时间的新商品不可见。新建商品时主动失效占位值，还要防止创建前的旧“未找到”在删键后回填，原理与[价格回填竞态](/posts/caching-systems/cache-database-consistency-patterns/#旁路缓存的失效竞态与延迟双删)相同。若无效编号众多，另给负缓存设置可执行的容量上限；在共享 Redis 中仅加键前缀不会隔离内存。

### 布隆过滤器容量估算与删除演进

若每个无效编号只读一次，缓存查无结果仍会占用内存，下一个请求却用不上。已知有效编号集合时，可先用**布隆过滤器**（Bloom filter）过滤明显不在集合内的查询。[^bloom]

布隆过滤器由一段长度为 $m$ 比特的位数组和 $k$ 个独立哈希函数构成：登记 $n$ 个有效商品编号时，将每个编号对应的 $k$ 个位置设为 `1`；查询时只要有一位是 `0`，该编号就**绝不**在已登记集合中；若全为 `1`，则因哈希碰撞仍存在假阳性（false positive）概率 $p$，需要放行到下游进一步核对[^bloom]。

假定哈希均匀、独立，且查询的编号未登记。单个位被全部 $kn$ 次落点避开的概率为 $(1-1/m)^{kn}$。当 $m$ 足够大，将查询的 $k$ 个位置近似看作独立，可得

$$
p \approx \left(1 - e^{-kn/m}\right)^k
$$

在目标集合规模 $n$ 与可容忍误判率 $p \in (0, 1)$ 已知时，最优哈希函数个数为 $k_{\text{opt}} = \frac{m}{n}\ln 2$，代回可得所需比特空间的近似值：

$$
\begin{aligned}
m_{\text{opt}} &\approx \frac{n \ln(1/p)}{(\ln 2)^2} \\
              &\approx 1.44\,n \log_2\!\left(\frac{1}{p}\right).
\end{aligned}
$$

例：商品库有一千万个编号，目标误判率为 1%。上式给出约 9,585 万比特，也就是约 11.4 MiB。平均每个编号不到 10 比特，取整后用 7 次哈希。该预算只计算过滤器，数据库仍保有权威编号。

把过滤器的否定结果直接返回给用户，还要处理集合的更新。

- **登记滞后制造假阴性**（false negative）：数学上的「零假阴性」只对**已经写入过滤器**的集合成立，不对「此时此刻刚刚提交数据库的集合」成立。如果新品先写库提交、再通过异步任务登记过滤器，登记完成前直接返回 404 会错过新品。可以在商品发布前登记；重建期间若登记位点落后，查询应绕过过滤器的否定结果。
- **删除与重建**：一位可能被多个有效商品共享，直接清零会影响其他商品。若历史编号只增不减，位图会渐满、误判率会上升。可采用以下方式：
  1. **计数布隆过滤器**（Counting Bloom Filter，CBF）：将每位扩展成 4 比特左右的计数器，插入递增、删除递减，以额外空间换取删除能力。仅对确认成功插入且尚未删除的项递减，并处理计数器溢出[^cbf]。
  2. **布谷鸟过滤器**（Cuckoo Filter）：利用布谷鸟哈希在桶中存储定长指纹（fingerprint），不仅原生支持删除操作（注意不可对本不存在的键误删），论文在特定桶大小、占用率和低误判率配置下报告了空间优势，接近满载时还要处理插入失败[^cuckoo]。
  3. **双缓冲后台周期重建**：后台按数据库最新有效键快照周期性构建一只全新过滤器，记录快照位点，再把构建期间已发布的新增键补进新过滤器后切换；追平前继续使用完整旧集合或绕过否定结果。

本地过滤器省去网络往返，每个进程都要更新自己的副本；共享过滤器可集中维护登记进度，查询会占用网络和 Redis 容量。Redis 的 `BF.*` 与 `CF.*` 分别提供这两类结构，两者对删除的支持不同。[^redisbloom-bf][^redisbloom-cf]

## 合并同键在途加载：singleflight 与取消隔离

解决无效键之后，再看有效键的并发缺失：一万个请求在 `A17` 失效后的同一毫秒涌入，没有必要让它们分别去查一万次数据库。

### 进程内去重陷阱与跨进程合并

同一进程内，让并发请求共享一次尚未结束的加载。Go 的 `singleflight.Group` 按键维护在途调用，`Do` 同步返回，`DoChan` 返回结果通道。任务结束后登记会移除，之后的请求仍要查缓存。加载者在真正读库前可以再查一次缓存，其他进程可能已经完成回填。共享结果写缓存时仍须检查[代次或版本水位](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)。[^flight]

等待者可以分别取消，但加载者若把首位用户的 `context` 传给数据库，该用户一离开，共享查询也会被取消。因此共享加载应有服务自身的截止时间，每位等待者则监听自己的取消信号和结果通道。加载失败时，正在等待的请求会收到同一错误。预期的数据库故障应返回 `error`。以 `x/sync v0.10.0` 为例，只有 `Do` 调用者时，加载中的 `panic` 会在调用者的 goroutine 中重新抛出；若有 `DoChan` 等待者，库会另起 goroutine 触发 `panic`，调用方的 `recover` 无法接住它。[^flight-src]

`Forget(key)` 允许后续调用启动新加载，原调用及其等待者仍继续运行。因此对慢查询反复 `Forget` 会增加回源并发，旧查询返回时也得执行版本校验。[^flight]

跨进程时，若 100 个实例各有一个组，一波彼此重叠、都能在同一次加载结束前加入的请求，每个实例仍可能各查一次。常用的协调方式有三种：

- 按键路由到固定工作进程后再合并。工作进程切换或重试改道时仍可能有两个加载者。
- 用 `SET lock:A17 <token> NX PX <ttl>` 选出持租约者。获取成功后复查缓存，释放时原子比较唯一令牌。旧持有者停顿超过租期后可能与新持有者重叠，因此发布结果时也要原子校验令牌或版本。等待者有界退避并重新查缓存。[^lock]
- Facebook 的 Memcache 在论文所述配置中，对同一键最多每 10 秒发一次有效令牌，其余客户端收到稍后再读的提示。它限制回源启动速率；若一次加载慢于发放间隔，源站仍可能同时处理两个加载。[^lease]

### 实验：让等待者独立取消

这里直接调用 Go 的 `singleflight`，两个请求争用同一个商品键。用通道暂停回源，确保第一个请求取消时第二个已加入。在一个空目录中保存为 `main.go`，依次运行 `go mod init example/cacheflight`、`go get golang.org/x/sync@v0.10.0`、`go run .`。该版本要求 Go 1.18 或更新版本。

```go title="main.go"
package main

import (
	"context"
	"fmt"

	"golang.org/x/sync/singleflight"
)

func main() {
	var group singleflight.Group
	release := make(chan struct{})
	calls := 0
	load := func() (any, error) {
		calls++
		<-release
		return 79, nil
	}

	ctx, cancel := context.WithCancel(context.Background())
	first := group.DoChan("A17", load)
	second := group.DoChan("A17", load)
	cancel()
	select {
	case <-ctx.Done():
		fmt.Println(ctx.Err())
	case <-first:
		panic("load returned before release")
	}

	close(release)
	result := <-second
	if result.Err != nil || result.Val != 79 || !result.Shared || calls != 1 {
		panic("expected one shared load")
	}
	fmt.Println(calls, result.Val)
}
```

```text
context canceled
1 79
```

`release` 固定了顺序，运行结果与调度快慢无关。真实加载应将独立截止时间传给查询接口。最后一位等待者离开时是否取消，要看这次加载是否值得继续用于预热。

<span id="把那一秒的请求重新排开"></span>

## 错开批量到期与单键提前刷新

请求合并解决的是「同一时刻多个请求扑向同一个冷键」，却压不住「一千个不同的键在同一秒到期」，也消除不了那唯一领跑者必须等待数据库回源的尾延迟。

### 错开批量到期：随机抖动与确定性分桶

给清晨一起预热的 100 件商品全部设固定 60 秒 TTL，假定每件在过期那秒立刻被读一次。这个计数实验用 Python 标准库，将 5 个确定性分桶与统一到期作对照，观察单秒峰值和总回源次数。

```python title="ttl_spread_buckets.py"
from collections import Counter

for spread in (1, 5):
    due = Counter(60 - (i % spread) for i in range(100))
    print(max(due.values()), sum(due.values()))
```

保存后运行 `python ttl_spread_buckets.py`，输出峰值与总数（只需 Python 3）。

```text
100 100
20 100
```

模型把第一组统一放在第 60 秒，第二组均匀分布到第 56 至 60 秒（均未越过 60 秒契约上界）。它改变的是单秒峰值（100 次/秒降到 20 次/秒），没有减少总回源工作量（始终是 100 次）。

将这个结果用于生产配置时，需留意三个条件。

- **随机抖动**（random jitter）为每个键独立挑一个到期偏移，能分散到期，但同一秒仍可能落入多个键。按键的稳定哈希分到 $W$ 个时间槽也能分散到期，并让同一键总落在同一个槽。实际峰值取决于各槽的键数和访问量。需要硬性上限时，应按槽计数并额外限制回源速率。
- **新鲜度上限**：若约定最迟 60 秒过期，正向抖动最多增加 10 秒就会让部分键活到第 70 秒。把到期时间分布在第 50 至 60 秒，可以守住原上限，代价是部分条目提前到期。
- **节点故障**。节点不可达时，很多本来尚未到期的键也暂时无法读取。此时要限制故障回源，恢复缓存服务或接管节点。

### 单键刷新：同步 XFetch 与异步 Stale-While-Revalidate

`A17` 自己只有一个到期点。要减少热门商品等待重算的时间，可以在到期前概率刷新，也可以在到期后短暂复用旧值。两者的触发者承担不同的等待成本。

1. **XFetch** 是概率提前同步重算算法[^early]。缓存随条目保存上次重算耗时 $\delta$ 和到期时刻 $t_{\text{exp}}$。读命中时，用当前时刻 $t$ 和均匀随机数 $U$ 检查下式。取 $\delta>0$、$0 < U \le 1$，参数 $\beta > 0$ 默认取 1：

   $$
   t - \delta \beta \ln(U) \ge t_{\text{exp}}
   $$

   到期前，触发概率为：

   $$
   \exp\!\left(-\frac{t_{\text{exp}}-t}{\delta\beta}\right).
   $$

   越接近到期、上次重算越慢或 $\beta$ 越大，越容易触发。触发者同步重算并等待结果，同时写回新的重算耗时。其他命中且未触发的请求仍可读到旧值。同一个窗口内若有多个请求均满足条件，可用 `singleflight` 或租约合并重算[^early]。
2. **异步过期再验证**（stale-while-revalidate，SWR）允许缓存在一段时间内先返回旧值，再后台刷新。例：`max-age=60` 加 `stale-while-revalidate=300`，对应 60 秒新鲜期和接下来的 300 秒可再验证窗口[^rfc5861]。触发者也可以直接读到旧值。在应用缓存里，用 `singleflight` 去重后台刷新。超出 SWR 窗口后，继续用旧值需要其他适用的缓存指令或授权，否则先成功验证或重新取值。
3. [Memcache 租约](#进程内去重陷阱与跨进程合并)在未命中时按键限速发放令牌。首次冷读、过期和主动删键都可触发未命中；若慢加载跨越发放间隔，多次回源仍可能重叠。[^lease]

| 机制 | 启动时机 | 谁要等 |
| --- | --- | --- |
| XFetch | 到期前，每次访问独立抽样 | 触发者等待重算，其他未触发请求可以命中 |
| SWR | 条目已陈旧，仍在允许复用的窗口内 | 触发者可立即取得旧值，后台验证；窗口结束须重新判断能否复用 |
| Memcache 租约 | 缓存缺失，且本键已可以发放新令牌 | 持令牌者等待回源，其他客户端短暂退避后再读 |

## 热键流量与回源预算用尽后的兜底

### 读热键与写热键：L1 跟踪与拆键取舍

先看热的是哪种资源：小对象高频执行可能占用 CPU，大对象即使命中也可能耗尽带宽。在 LFU 实例上，`redis-cli --hotkeys` 可根据访问频率计数找候选键。Redis 8.6 起可在目标节点运行 `HOTKEYS START METRICS 2 CPU NET`，过一个观测窗口再用 `HOTKEYS GET` 按 CPU 时间和网络字节查看排名。两个榜单衡量的成本不同。[^redis-cli][^hotkeys]

只读商品详情适合选择性进入进程内 L1，注意它对 [L2 最近访问顺序](/posts/caching-systems/caching-taxonomy-access-patterns/#本地缓存与两级干扰实验)的影响。Redis 客户端跟踪可以按已读键推送失效，也可以用 `BCAST PREFIX` 订阅前缀，后者省去逐键订阅记录，但增加广播扇出。客户端失去失效连接时要清除受影响的本地缓存。只有本地命中的读请求省去这次 Redis 往返。[^csc]

另一种办法是复制 `card:A17`，把 $k$ 份读副本路由到不同分片。均匀随机选副本时，每份平均承受原读量的 $1/k$；若后缀落到同一分片，节点仍承担多份流量。每次更新还要覆盖所有副本，处理传播延迟和部分失败。

写热键要先问更新能否拆开。浏览次数可按桶累加、读取时求和，也可在允许丢失或可重放的条件下做微批。库存有“总量不能扣成负数”的约束，随机分桶后读总数再扣会出现并发超卖。要么由权威事务核减库存，要么预先给各桶分配额度，每桶原子检查自己的剩余量，再设计额度回收和调拨。更多适用条件见[写热点分桶与分散汇总](/posts/database-internals/denormalization-query-oriented-modeling/#写热点分桶与分散汇总)。

### 过载预算与有界陈旧兜底

假设商品库在当前写负载下，还能承受每秒 200 次读。分片失联带来每秒 2,000 次未命中时，应在所有应用实例之间分配这 200 次预算，同时限制在途查询数与排队长度。队列等待也消耗请求剩余时间。重试共享同一预算，否则每个实例或每次重试都会再放大一次流量。[^negative]

对普通商品介绍，可保留最近一次成功校验的结果。假设新鲜期为 60 秒，自校验起满 300 秒停止复用。用 HTTP 表达这一故障策略时，`max-age=60, stale-if-error=240` 的第二个数按进入陈旧状态后起算。在应用缓存里，达到预算上限时是否允许返回陈旧值，要由该接口单独约定。已撤回商品、结算价格和访问权限若要求即时生效，就要查询权威数据或拒绝请求。[^rfc5861]

下一篇[《缓存系统（五）：Redis 对象编码、命令执行与持久化》](/posts/caching-systems/redis-internals-event-loop-persistence/)转向分片内部，考察同样数量的命令为何会占用截然不同的执行时间。

## 总结

- 先数有效键、无效键和同键重叠的请求，再选择负缓存、过滤器或在途合并。
- 把单键读的启动速率、调用者等待期限和共享查询期限分开。跨键集中到期时，分散到期时间能降低峰值，但仍要按数据库余量限制回源。
- 对持续命中的热键，还要看分片的 CPU 和传输字节。读副本适合分担读流量，写拆分能否成立取决于数据约束。

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版），第 1 章介绍延迟分位数，第 8 章讨论不可靠网络、超时与故障判断。
- [RFC 9111 §4: Constructing Responses from Caches](https://www.rfc-editor.org/rfc/rfc9111.html#section-4)——对照 HTTP 标准缓存规范中 `Cache-Control` 过期校验与标准响应指令如何与 RFC 5861 扩展配合

[^negative]: Amazon Builders’ Library，[Caching challenges and strategies](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/)，讨论为正负结果设置不同期限，以及用软期限触发刷新、以硬期限停止复用。
[^bloom]: Burton H. Bloom，[Space/Time Trade-offs in Hash Coding with Allowable Errors](https://crystal.uta.edu/~mcguigan/cse6350/papers/Bloom.pdf)（CACM 1970）——提出布隆过滤器结构，导出假阳性概率与位空间、哈希函数数量之间的关系。
[^cbf]: Li Fan、Pei Cao、Jussara Almeida、Andrei Z. Broder，[Summary Cache: A Scalable Wide-Area Web Cache Sharing Protocol](https://www.cs.utexas.edu/~lam/395t/papers/summarycacheToN.pdf)（IEEE/ACM ToN 2000）——提出使用计数器数组替代单比特以支持元素删除的计数布隆过滤器。
[^cuckoo]: Bin Fan、David G. Andersen、Michael Kaminsky、Michael D. Mitzenmacher，[Cuckoo Filter: Practically Better Than Bloom](https://www.cs.cmu.edu/~binfan/papers/conext14_cuckoofilter.pdf)（CoNEXT 2014）——给出指纹桶的删除条件、装载率，以及与布隆过滤器的空间比较。
[^redisbloom-bf]: [Redis Bloom Filter](https://redis.io/docs/latest/develop/data-types/probabilistic/bloom-filter/)——说明 RedisBloom 提供的共享 `BF.*` 命令族及其零假阴性与假阳性边界。
[^redisbloom-cf]: [Redis Cuckoo Filter](https://redis.io/docs/latest/develop/data-types/probabilistic/cuckoo-filter/)——说明 RedisBloom 的 `CF.*` 命令族及支持安全删除的指纹桶机制。
[^flight]: [Go singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight) 定义 `Do`、`DoChan` 与 `Forget` 的公开契约。
[^flight-src]: [x/sync v0.10.0 singleflight.go](https://github.com/golang/sync/blob/v0.10.0/singleflight/singleflight.go) 的 `doCall` 展示有无通道等待者时的 panic 传播路径。
[^lock]: [Redis 分布式锁](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/) 说明限时租约、唯一令牌与条件释放。
[^lease]: Nishtala 等，[Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)（NSDI 2013）——§3.2.1 阐述 Memcache 租约如何同时控制迟到写入与单键并发回源的惊群速率。
[^early]: Andrea Vattani、Flavio Chierichetti、Keegan Lowenstein，[Optimal Probabilistic Cache Stampede Prevention](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf)（PVLDB 2015）——提出 XFetch 概率公式 $t - \delta \beta \ln(U) \ge t_{\text{exp}}$ 并证明指数间隔下的最优防击穿权衡。
[^rfc5861]: Mark Nottingham，[RFC 5861: HTTP Cache-Control Extensions for Stale Content](https://www.rfc-editor.org/rfc/rfc5861.html)——定义在后台异步刷新期间先返回旧值的 `stale-while-revalidate` 以及上游报错时有界兜底的 `stale-if-error` 扩展语义。
[^redis-cli]: [Redis CLI](https://redis.io/docs/latest/develop/tools/cli/) 说明 `--hotkeys` 对 LFU 策略的要求。
[^hotkeys]: [Redis HOTKEYS START](https://redis.io/docs/latest/commands/hotkeys-start/) 记录可用版本和 CPU、NET 两种度量。
[^csc]: [Redis Client-Side Caching](https://redis.io/docs/latest/develop/reference/client-side-caching/)——说明 `CLIENT TRACKING` 默认键追踪表模式与按前缀订阅的 `BCAST PREFIX` 广播失效模式。
