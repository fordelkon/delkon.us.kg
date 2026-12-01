---
title: "缓存系统（四）：穿透、击穿与批量失效"
description: "把数据库的突发读量拆成不存在的商品、同键并发回源和成批到期三条轨迹，用取消实验和到期分桶检验各自的缓解手段。"
publishDate: "2027-01-20T12:00:00+08:00"
tags: [caching, concurrency, python]
---

下午两点，商品库每秒突然收到数千次查询。先看这些请求在查什么：是许多不存在的编号、刚过期的同一件商品，还是同一批到期的不同商品？同键合并能减少对同一商品的重复查询。还有一种情况是数据库读量没变，某个缓存分片却因热键占满了 CPU 或网络。

[主动失效](/posts/caching-systems/cache-database-consistency-patterns/)能缩短旧值在缓存中的停留时间，同时会让随后到达的读请求遇到缺失。先算这些未命中会给数据库增加多少流量，再按异常成因选择保护措施。

## 放大链路：从四类异常到回源风暴

先算一笔经常被低估的账。设观测窗口内缓存的正常请求命中率为 $h \in [0, 1)$，对应正常回源比例为 $1 - h$。当异常导致命中率滑落至 $h' < h$ 时，进入数据库的回源请求放大倍数（未计重试）为：

$$
A_{\text{miss}} = \frac{1 - h'}{1 - h}
$$

命中率从 99% 降到 90% 时，未命中比例从 1% 升到 10%。在未合并请求、也没有旁路的简化模型下，查库流量变成原来的十倍。再设异常期间每个原始请求平均额外发出 $r$ 次重试，重试的未命中率与其他请求相同。以正常期无重试为基准：

$$
A_{\text{total}} = (1 + r)\,\frac{1 - h'}{1 - h}
$$

在这组数字里，若每个原始请求平均额外发出两次重试，总回源量就是正常期的 30 倍。下面四类异常的区别在于流量集中在哪些键，以及瓶颈先出现在哪一层：

| 异常类型 | 键空间与流量特征 | 没有保护时的主要瓶颈 | 对应治理工具 |
| --- | --- | --- | --- |
| **缓存穿透**（cache penetration） | 大量请求查询缓存和数据库中**均不存在**的键 | 每次都穿透到数据库，且无正值可回填，该部分命中率恒为 0% | 有类型负缓存、布隆 / 布谷鸟过滤器、入口参数校验 |
| **缓存击穿**（cache breakdown） | **单个热点键**刚过期或被删，海量并发同时回源加载同一键 | 数据库重复执行同一条慢查询，甚至因相同回填竞争覆盖版本 | `singleflight` 合并、跨进程租约、XFetch / SWR 提前刷新 |
| **缓存雪崩**（cache avalanche） | 大批**不同键**在同一秒集体到期，或整个缓存分片/集群失联 | 跨键并发未命中潮汐般涌向源站，单键互斥锁无法合并不同键 | 到期抖动或确定性分桶、回源限流预算、高可用与有界陈旧兜底 |
| **热点键**（hotkey） | 极少数键承载极高读写比例（高 QPS 或大载荷），命中率甚至接近 100% | 数据库空闲，但承载该键的**单个缓存分片**耗尽单线程 CPU 或网卡带宽 | L1 本地客户端缓存、热键读副本拆分、写热键分桶聚合 |

例如，`A17` 的商品详情是 16 KiB，受到每秒 50,000 次读取。即使每次都命中，缓存节点也要发送约 781 MiB/s 的正文，相当于约 6.55 Gbit/s，另外还有协议和连接开销。这类读热键首先消耗缓存节点的资源。库存扣减或计数更新造成的写热键则要承担写入压力。

```mermaid title="四类缓存异常在请求路径上的分叉" description="请求先抵达缓存分片，热键直接在分片侧耗尽带宽或 CPU。未命中的流量再按原因分叉：根本不存在的键形成穿透，单键过期并发形成击穿，成批到期或节点失联形成雪崩。" mobile-direction="TB"
flowchart LR
  req["并发请求"] --> shard{"路由至目标缓存分片"}
  shard -->|热键高并发或大载荷| hotkey["热点键：单分片 CPU 或网卡打满"]
  shard -->|未命中并回源| fork{"未命中成因"}
  fork -->|键在源站也不存在| pen["缓存穿透：负缓存或过滤器拦截"]
  fork -->|单热键刚到期或被删| brk["缓存击穿：singleflight 与提前刷新"]
  fork -->|大批同刻到期或分片掉线| ava["缓存雪崩：分桶抖动与回源预算"]
  class req actor
  class shard,fork state
  class hotkey,pen,brk,ava risk
```

## 拦截无效回源：负缓存与布隆过滤器

面对穿透流量，第一反应常是「既然数据库查不到，为什么不先在入口拦下来？」——但拦截工具选错，同样会把正常新建商品误伤成 404，或者反过来把真热键挤出内存。

### 负缓存的边界与键空间隔离

如果爬虫或异常客户端反复读取已经下架的 `A17`（或者固定几个恶意 ID），源站查库确认「记录不存在」后，可以向缓存写入一个**有明确类型的占位值**（例如 `NotFound` 哨兵对象）——千万不要用空字符串 `""` 同时表示「尚未查到」「数据库断线超时」和「商品确认不存在」。这种**负缓存**（negative caching）对高重复度的无效读取十分有效，落地时却必须守住四条隔离边界：

1. **独立的容量预算与较短固定 TTL**：若把百万个一次性的垃圾编号塞进商品主缓存池，只会把真正热销的正常商品淘汰出去；应当为负缓存分配独立前缀与容量配额，并使用较短的固定 TTL（例如 5 至 30 秒）[^negative]。
2. **创建与重新上架时主动失效**：一旦业务新创建或重新发布商品 `A17`，必须同步删除对应的 `NotFound` 占位键；否则用户在剩余 TTL 到期前都会看见虚假的下架报错。
3. **严格区分「不存在」与「查询失败」**：数据库连接池耗尽、查询超时、`5xx` 瞬时错误或无权限访问，绝不能写入 `NotFound` 负缓存，否则会把短暂抖动固化成数十秒全站不可见。
4. **键名包含租户与可见性维度**：对租户 1 隐藏的草稿或下架商品，在租户 2 或后台管理员视角下可能有效，负缓存键必须把租户和权限范围编进键空间。

### 布隆过滤器容量估算与删除演进

一旦攻击者把「反复查同一个假 ID」换成「每秒随机生成一百万个互不重复的假 ID」，负缓存的命中率瞬间掉回 0%——每个假编号只读一次，缓存一百万个占位符不仅挡不住下一次随机新编号，反而平白消耗大量内存。这时需要在查询负缓存之前加上**布隆过滤器**（Bloom filter）[^bloom]。

布隆过滤器由一段长度为 $m$ 比特的位数组和 $k$ 个独立哈希函数构成：登记 $n$ 个有效商品编号时，每个编号把对应的 $k$ 个位置为 `1`；查询时只要有一位是 `0`，该编号就**绝不**在已登记集合中；若全为 `1`，则因哈希碰撞仍存在假阳性（false positive）概率 $p$，需要放行到下游进一步核对[^bloom]。

当位数组规模远大于单个哈希落点时，假阳性率近似满足：

$$
p \approx \left(1 - e^{-kn/m}\right)^k
$$

在目标集合规模 $n$ 与可容忍误判率 $p \in (0, 1)$ 已知时，最优哈希函数个数为 $k_{\text{opt}} = \frac{m}{n}\ln 2$，代回可得所需比特空间的下界估算：

$$
\begin{aligned}
m_{\text{opt}} &\approx \frac{n \ln(1/p)}{(\ln 2)^2} \\
              &\approx 1.44\,n \log_2\!\left(\frac{1}{p}\right).
\end{aligned}
$$

例：商品库有一千万个编号，目标误判率为 1%。上式给出约 9,560 万比特，也就是约 11.4 MiB。平均每个编号不到 10 比特，取整后用 7 次哈希。该预算只计算过滤器，数据库仍保有权威编号。

使用布隆过滤器拦截穿透时，有两个极易踩中的工程陷阱：

- **登记滞后制造假阴性**（false negative）：数学上的「零假阴性」只对**已经写入过滤器**的集合成立，不对「此时此刻刚刚提交数据库的集合」成立。如果新品先写库提交、再通过异步任务登记过滤器，这几十毫秒滞后期内直接按过滤器返回 404，就会误杀刚上架的新品！稳妥顺序是在商品对外发布或切换可见状态前先完成过滤器登记，或在重建期间及登记位点落后时暂时绕过过滤器。
- **标准位图不可删除导致的膨胀与演进方案**：标准布隆过滤器禁止直接把某几位清零（因为那几位很可能也被其他有效商品共用）。商品频繁上下架时，长期只增不减会让位图逐渐填满、误判率飙升，业界通常在三条演进路线间权衡：
  1. **计数布隆过滤器**（Counting Bloom Filter，CBF）：将每位扩展成 4 比特左右的计数器，插入递增、删除递减，用约 4 倍空间换取安全删除（仍需避免计数器溢出）[^cbf]。
  2. **布谷鸟过滤器**（Cuckoo Filter）：利用布谷鸟哈希在桶中存储定长指纹（fingerprint），不仅原生支持删除操作（注意不可对本不存在的键误删），在 $p < 3\%$ 的较低误判率目标下通常比同误判率的标准布隆过滤器更省内存[^cuckoo]。
  3. **双缓冲后台周期重建**：后台按数据库最新有效键快照周期性构建一只全新过滤器，就绪后原子切换指针并丢弃旧过滤器，实现结构简单且无累计误删风险。

在部署位置上也要做一个取舍：把只读布隆过滤器放进每个应用进程的本地 L1 内存，拦截耗时只需几十纳秒且省去网络往返，代价是多实例间的增量同步存在滞后（且需要协调广播）；改用集中的 **RedisBloom**（`BF.*` 与 `CF.*` 命令族）则由单个共享模块统一维护新增与删除状态[^redisbloom-bf][^redisbloom-cf]，代价是每次查询都增加一次网络往返并把校验压力留在 Redis 实例上。

## 合并同键在途加载：singleflight 与取消隔离

解决无效键之后，再看有效键的并发缺失：一万个请求在 `A17` 失效后的同一毫秒涌入，没有必要让它们分别去查一万次数据库。

### 进程内去重陷阱与跨进程合并

在同一个应用进程内部维护一张「在途加载表」（in-flight map）：第一个未命中 `A17` 的协程或线程登记一个共享加载任务，在它结束并清除登记前，所有后续读同一个 `A17` 的请求直接挂到这个共享结果上等待。Go 生态的 `singleflight.Group`（`Do` 与 `DoChan`）正是这一模式的代表[^flight]。注意两点：**singleflight 不是缓存**，加载一结束登记便被移除；而且在拿到领跑权并真正发起数据库查询之前，**最好再快速复查一次缓存**，避免排队等待期间别的进程已经把结果填回去了——写回缓存时，依然要遵守上一篇的[租约代次或单调版本水位校验](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)。

然而，把 `singleflight` 直接搬进生产代码常会暴露出三个隐蔽陷阱：

1. **错误广播与 Panic 崩溃传染**：共享加载一旦失败，所有正在等待该键的请求会同时拿到同一个错误。更致命的是 Go `singleflight` 对 `panic` 的语义：如果传入 `Do` 或 `DoChan` 的加载函数发生 `panic`，`singleflight` 会捕获它并在内部协程里重新触发 `panic`——这会直接绕过调用方外层的 `recover()` 并拉垮整个进程，因此必须在加载函数内部显式做好 `recover()` 并转为普通 `error` 返回[^flight]。
2. **首位调用方的 `context` 取消连坐**：如果用同步 `Do` 并把首位用户的请求 `ctx` 直接传给数据库查询，首位用户在第 20 毫秒关闭页面触发取消时，数据库查询会立刻中止，连带让后面还在苦等的 99 个正常请求全部报错。工程上应改用 `DoChan` 配合每个等待者各自的 `select { case <-ctx.Done(): ... }`，把底层共享加载的超时控制与单个调用方的生命周期剥离开。
3. **陈旧结果放大与 `Forget(key)`**：若某次共享加载启动于一次数据库调价之前，却因慢查询迟迟未归，期间新到的大量读请求全都会跟着挂在这次旧加载上。当检测到关键超时、下游写变更或异常时，调用 `Forget(key)` 可以立即将该键从在途表中摘除（它不会强行中止已经在跑的旧加载，但能确保下一批到达的请求开启全新的查询，不再继续附着到旧飞行上）[^flight]。

跨出单机边界后，进程内 `singleflight` 还有一条硬限制：若前端有 100 台无状态商品服务实例，同秒击穿最多能把 10,000 次读压成 100 次跨进程回源（每台实例各查一次）。当需要进一步压到 1 次时，通常采用三种跨进程合并手法：

- **一致性哈希路由合并层**：前置网关按 `key` 做一致性哈希，把同一个 `A17` 的所有请求或回源加载定向到同一台工作进程，变跨进程为单进程去重。
- **分布式租约锁 + 短等待 / PubSub**：用 Redis `SET lock:A17 <token> NX PX <ttl>` 选出唯一领跑者回源写缓存，其余进程短暂退避重试读缓存或订阅完成通知（必须保证锁 TTL 大于正常加载时间且在锁释放前写回缓存，防止大量等待者超时后再次一拥而上）。
- **Memcache 租约限流**：如上一篇所引 Nishtala 等人在 NSDI 2013 展示的设计，缓存服务器在未命中时只向当前窗口的第一个请求发放合法租约去回源，对其余并发未命中则返回短退避提示（通常 10 毫秒后重试读取已填好的缓存），用极低的状态开销兼顾跨进程去重[^lease]。

### 实验：asyncio.shield 隔离调用方取消

下面用 Python 单事件循环模拟两位顾客并发请求 `A17` 时的取消隔离与生命周期边界。实验刻意修复了粗糙实现中常见的一组隐患：

1. 完成回调清理在途表时校验 `if flights.get(key) is task`，防止在类似 `Forget` 重置后误删已经换上去的新任务；
2. 后端超时是此实验预期的结果。共享任务返回超时标记，仍在等待的调用方再将它转换成 `TimeoutError`。对于加载任务的其他异常，完成回调会读取异常，避免在无人等待时遗漏它。
3. 按在途任务记录等待者数量。还有其他读者时，首位调用方取消只终止自己的 `shield` 等待，加载继续[^shield]。最后一位读者离开后，若加载尚未完成，就先取消登记，再中止加载。按任务计数可让同一个键的新任务与旧任务分别清理。

```python title="singleflight_shield_experiment.py"
import asyncio
from contextlib import suppress


async def trial(merge, all_cancel=False, stall_origin=False):
    release, joined, started = (asyncio.Event() for _ in range(3))
    flights, waiters, loads = {}, {}, []
    calls = 0
    timed_out = object()

    async def load():
        nonlocal calls
        calls += 1
        if calls == (1 if merge else 2):
            started.set()
        try:
            await asyncio.wait_for(release.wait(), timeout=0.02 if stall_origin else 1.0)
        except asyncio.TimeoutError:
            # Report an expected timeout to callers still waiting on the task.
            return timed_out
        return 79

    def cleanup(key, task):
        if flights.get(key) is task:
            flights.pop(key, None)
        if not task.cancelled():
            task.exception()

    async def get(key):
        if not merge or key not in flights:
            task = asyncio.create_task(load())
            loads.append(task)
            if merge:
                flights[key] = task
                waiters[task] = 0
                task.add_done_callback(lambda t, k=key: cleanup(k, t))
        else:
            task = flights[key]
        if merge:
            waiters[task] += 1
            if waiters[task] == 2:
                joined.set()
        elif len(loads) == 2:
            joined.set()
        try:
            result = await asyncio.shield(task)
            if result is timed_out:
                raise asyncio.TimeoutError
            return result
        finally:
            if merge:
                waiters[task] -= 1
                if waiters[task] == 0:
                    del waiters[task]
                    if flights.get(key) is task:
                        del flights[key]
                    if not task.done():
                        task.cancel()

    first, second = [asyncio.create_task(get("A17")) for _ in range(2)]
    await joined.wait()
    await started.wait()
    first.cancel()
    with suppress(asyncio.CancelledError):
        await first
    if all_cancel:
        second.cancel()
        with suppress(asyncio.CancelledError):
            await second
        await asyncio.gather(*loads, return_exceptions=True)
        assert not flights and not waiters and loads[0].cancelled()
        return calls, "aborted"
    if not stall_origin:
        release.set()
    try:
        price = await second
    except asyncio.TimeoutError:
        await asyncio.gather(*loads, return_exceptions=True)
        assert not flights and not waiters
        return calls, "timeout"
    await asyncio.gather(*loads, return_exceptions=True)
    assert first.cancelled() and price == 79 and not flights and not waiters
    return calls, price


for args, expected in [
    ((False,), (2, 79)),
    ((True,), (1, 79)),
    ((True, True), (1, "aborted")),
    ((True, False, True), (1, "timeout")),
]:
    result = asyncio.run(trial(*args))
    assert result == expected, (args, result, expected)
    print(args, result)
```

本地用 Python 3 运行四组对照全部通过且无任何未捕获异常警告：

```text
(False,) (2, 79)
(True,) (1, 79)
(True, True) (1, 'aborted')
(True, False, True) (1, 'timeout')
```

第一组未合并，`first` 取消不影响各自独立的第二次回源，共调用两次库；第二组启用合并后，两位请求共享同一次加载，`first` 取消后 `second` 依然顺利拿到 `79`；第三组模拟全员取消，`waiters` 降为零后立即中止后台查询；第四组验证源站超时超过加载自身的独立期限（0.02 秒）后，在途表与引用计数同样完整清零。实际生产中，若无人等待的后台加载仍有预热价值，可以只在过载时取消它，同时继续跟踪正在执行的任务，更多收束模式见[取消与超时收束](/posts/concurrency/async-concurrency-task-lifecycle/#取消与超时)。

<span id="把那一秒的请求重新排开"></span>

## 错开批量到期与单键提前刷新

请求合并解决的是「同一时刻多个请求扑向同一个冷键」，却压不住「一千个不同的键在同一秒到期」，也消除不了那唯一领跑者必须等待数据库回源的尾延迟。

### 错开批量到期：随机抖动与确定性分桶

给清晨一起预热的 100 件商品全部设固定 60 秒 TTL，假定每件在过期那秒立刻被读一次。下面用 5 个确定性分桶与无分散对照组比较单秒最忙峰值和总回源次数：

```python title="ttl_spread_buckets.py"
from collections import Counter

for spread in (1, 5):
    due = Counter(56 + i % spread for i in range(100))
    print(max(due.values()), sum(due.values()))
```

本地输出两行结果：

```text
100 100
20 100
```

模型把第一组统一放在第 56 秒对照，第二组均匀分布到第 56 至 60 秒（均未越过 60 秒契约上界）。它改变的是峰值斜率（100 次/秒降到 20 次/秒），没有减少总回源工作量（始终是 100 次）。

生产配置 TTL 分散时，有三个工程细节往往被写成近似等价、实际后果却截然不同：

- **随机抖动**（random jitter）为每个键独立挑一个到期偏移，能分散到期，但同一秒仍可能落入多个键。按键的稳定哈希分到 $W$ 个时间槽也能分散到期，并让同一键总落在同一个槽。实际峰值取决于各槽的键数和访问量。需要硬性上限时，应按槽计数并额外限制回源速率。
- **新鲜度上限**：若约定最迟 60 秒过期，正向抖动最多增加 10 秒就会让部分键活到第 70 秒。把到期时间分布在第 50 至 60 秒，可以守住原上限，代价是部分条目提前到期。
- **硬件或节点级雪崩的盲区**：到期抖动只针对「按期自然过期」的相关失效。一旦某个 Redis 主节点宕机重启清空、网络闪断，或整组应用实例失联，上面载着不同剩余 TTL 的所有键会在同一瞬间集体缺失——抖动对此无能为力，必须依靠高可用副本切主与下文的有界回源预算来兜底。

### 单键刷新：同步 XFetch 与异步 Stale-While-Revalidate

对于始终由少数超热商品支配的单键击穿，错开不同键的到期时刻没有意义——因为 `A17` 自己只有一个到期点。更彻底的思路是在条目真正过期之前提前更新它，但工程实现上极易把**同步概率提前重算**（XFetch）和**异步过期先返旧**（`stale-while-revalidate`）混成一谈：

1. **XFetch** 是概率提前同步重算算法[^early]。缓存随条目保存上次重算耗时 $\delta$ 和到期时刻 $t_{\text{exp}}$。读命中时，用当前时刻 $t$ 和均匀随机数 $U$ 检查下式。取 $0 < U \le 1$，参数 $\beta > 0$ 默认取 1：

   $$
   t - \delta \beta \ln(U) \ge t_{\text{exp}}
   $$

   到期前，触发概率为：

   $$
   \exp\!\left(-\frac{t_{\text{exp}}-t}{\delta\beta}\right).
   $$

   越接近到期、上次重算越慢或 $\beta$ 越大，越容易触发。触发者同步重算并等待结果，同时写回新的重算耗时。其他命中且未触发的请求仍可读到旧值。同一个窗口内若有多个请求均满足条件，可用 `singleflight` 或租约合并重算[^early]。
2. **异步过期再验证**（stale-while-revalidate，SWR）允许缓存在一段时间内先返回旧值，再后台刷新。例：`max-age=60` 加 `stale-while-revalidate=300`，对应 60 秒新鲜期和接下来的 300 秒可再验证窗口[^rfc5861]。触发者也可以直接读到旧值。在应用缓存里，用 `singleflight` 去重后台刷新。若窗口结束仍没有新值，下一次请求就要按未命中处理。
3. **Memcache 租约对照**：[Memcache 租约](#合并同键在途加载singleflight-与取消隔离)既不预测过期也不在命中期提前刷新，而是在条目**已经**过期或被主动删键后才出手，保证跨进程同一时刻只有一个未命中者进库加载[^lease]。

| 机制 | 触发时机 | 触发者是否等待回源 | 并发防重能力 | 冷键行为与主要局限 |
| --- | --- | --- | --- | --- |
| XFetch[^early] | 到期前按概率触发 | 是，未触发的读者可继续命中 | 可用 `singleflight` 合并 | 无访问时自然到期 |
| **异步 SWR**[^rfc5861] | 软 TTL 到期、硬 TTL 尚未到期时的首次命中 | **否**（连触发者也先拿旧值，后台异步更新） | 必须配合在途锁或单任务队列防后台并发重复刷新 | 彻底隐藏重算延迟；长时无人访问超过硬 TTL 后仍会同步未命中 |
| **Memcache 租约**[^lease] | 键已过期或被删除后的首次未命中 | **是**（仅持有效租约的领跑者查库，余者短等重试） | 原生跨进程限制单键并发回源并兼防迟到旧写 | 不隐藏领跑者延迟，需要客户端理解退避重试 |

例如允许商品简介在故障时复用最近一次成功值。新鲜期设为 60 秒，自最后确认起过 5 分钟便停止复用。保留旧值时展示更新时间。成交价、已撤回商品和权限判断须遵守各自的读取约定[^negative]。

## 热键流量与回源预算用尽后的兜底

如果上面所有拦截和合并机制都已就位，流量本身却像秒杀抢购一样全部灌向 `A17` 一个键——或者某组缓存分片彻底掉线、回源数量突破数据库承载天花板——系统靠什么防止一起崩溃？

### 读热键与写热键：L1 跟踪与拆键取舍

处理热键之前，必须先分清瓶颈落在读路径还是写路径：

- **读热键治理（发现、选择性 L1 与读副本拆键）**：在 Redis 环境中，不要盲目把全库商品塞进每台应用的进程内 L1 缓存——正如[《缓存系统（一）：命中率、回源成本与两级缓存》](/posts/caching-systems/caching-taxonomy-access-patterns/#本地缓存与两级干扰实验)的轨迹实验所证，L1 会遮蔽 L2 的最近访问热度、造成两层驱逐视野错位。更精准的做法是先发现热键（例如在开启 LFU 策略的实例上通过 `redis-cli --hotkeys` 采样，或使用 Redis 8.6 起提供的 `HOTKEYS` 服务端追踪命令统计高 CPU / 高字节占用键，亦或在客户端接入 Count-Min Sketch 统计重击键）[^redis-cli]，然后只对极少数识别出的读热键做两类扩散：
  1. **选择性进程内 L1 与客户端缓存**（Client-Side Caching）：利用 Redis 的 `CLIENT TRACKING ON`（或无服务端追踪表内存开销的广播前缀模式 `BCAST PREFIX`）把热键安全地提升到各应用实例本地内存中，由服务端在键变更时主动推送失效消息[^csc]。这把单分片出向带宽和网络往返降为零，代价是多出跨实例本地内存占用以及更新失效广播扇出。
  2. **热键多副本拆键**（Key Salting / Replication）：把 `card:A17` 复制成 `card:A17#0` 到 `card:A17#(k-1)` 共 $k$ 份分散到多个不同分片上，读请求随机挑选后缀，把单个分片的 QPS 瞬间压降为原来的 $1/k$。付出的对称代价是：缓存内存消耗放大 $k$ 倍，且每次调价失效必须同时更新或删除全部 $k$ 个副本，写入期间还可能短时出现不同后缀版本不一致。
- **写热键治理**（读副本无效，必须分桶或微批）：如果热点来自 `INCR` 计数、秒杀扣库存或高频榜单 `ZADD`，L1 本地只读缓存既接不住写请求，拆多份读副本反而让写放大成 $k$ 倍。唯一有效的是把单键写入打散：要么采取与[《数据库内核（十一）》写热点分桶](/posts/database-internals/denormalization-query-oriented-modeling/#写热点分桶与分散汇总)同构的**写分片拆键汇总**（写入随机落入 `stock:A17#0..k-1` 中的某一份，读取或结算时再汇总这 $k$ 份），要么在应用或接入层做**进程内微批合并**（把几十毫秒内的同一计数器增量先在本地聚成一次增量再刷给缓存，用可控的毫秒级可见滞后与微批丢失边界换取吞吐跃升）。

### 过载预算与有界陈旧兜底

无论架构做得多严密，只要发生大区网络抖动或缓存分片失联，真正能救住数据库不雪崩的最后一道防线，永远是**明确的回源预算与可控降级**：

1. **按数据库实测余量划定并发与速率预算**：假设核心商品库在既有写压力之外，实测最多再承受每秒 200 次额外读查询。一旦发生分片失联导致每秒 2,000 次未命中涌来，绝不能无条件放行，必须用并发信号量、令牌桶速率限制与严格的排队上限保护源站，并把排队等待算进调用方剩余截止时间内——超过预算立刻快速失败或进入降级分支，绝不允许上游对着已经过载的源站无限重试（对照公式里的 $(1 + r)$ 乘数，详见[背压与有界队列](/posts/concurrency/message-passing-workers-backpressure/#背压与队列容量)）。
2. **`stale-if-error` 与硬上限陈旧兜底**：当回源被过载预算拒绝或数据库返回超时错误时，对于普通商品介绍、活动文案等只读展示场景，可启用类似 RFC 5861 `stale-if-error` 的受控陈旧兜底策略[^rfc5861]——例如约定「正常新鲜度 60 秒；源站故障或回源熔断时，自上次确认成功起最多延用 5 分钟旧数据，并在界面标注数据更新时间」；一旦连 5 分钟硬上限也过了，宁可返回降级占位图或友好错误，不再继续展示远古缓存。
3. **严禁降级的权威边界**：这份降级清单必须有明确的业务黑名单——已主动撤回或下架的商品、订单提交瞬间的结算成交价、库存扣减与超卖核查、用户权限与账号封禁状态——在预算耗尽或源站报错时宁可拒绝请求（fail-closed），绝不允许靠 `stale-if-error` 放行旧值。

至此，第二阶段围绕缓存架构与一致性/高并发治理的通用原理已经全部落地——它们甚至不要求缓存层必须由某一个特定产品实现。但工程落地时，热键拆键究竟怎么跨节点分布？一个命令耗时突然拉长、一条 Lua 脚本或者后台持久化到底如何影响单分片延迟？第三阶段将从下一篇[《缓存系统（五）：Redis 对象编码、命令执行与持久化》](/posts/caching-systems/redis-internals-event-loop-persistence/)正式走进具体的 Redis 内核实现。

## 总结

- 命中率下降和重试会叠加放大数据库流量。热键也可能一直命中，却独占单个分片的 CPU 和出站带宽。
- 对反复查找同一缺失商品的流量使用负缓存。大量不同的无效编号可用过滤器拦截，并处理登记滞后和删除。
- 防治**缓存击穿**需区分同进程去重与跨进程合并：用 `singleflight` 时务必在加载内部 `recover()` 防止 `panic` 扩散崩溃、用 `DoChan` + `asyncio.shield` 与引用计数隔离调用方取消并防范 `Forget` 竞态与无人消费异常；跨进程则借助一致性哈希路由层、分布式租约锁或 Memcache 租约限流。
- 批量到期可用抖动或分桶错开。单键提前刷新时，XFetch 的触发者等待重算，SWR 允许触发者也先读旧值。
- 面对极端**热点键**与过载故障，读热键借助 `--hotkeys` / `HOTKEYS` 识别后配合选择性 L1（Redis 客户端追踪）或 $k$ 份读副本拆分，写热键必须拆桶写入或微批聚合；回源通道用有界并发与速率预算守住数据库水位，配合带硬期限的 `stale-if-error` 对非核心展示兜底，并对成交价、下架与鉴权坚持 fail-closed。

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第 1 章与第 8 章）——从尾延迟放大、级联故障与不可靠网络超时重试的视角补充理解过载保护与系统韧性
- [RFC 9111 §4: Constructing Responses from Caches](https://www.rfc-editor.org/rfc/rfc9111.html#section-4)——对照 HTTP 标准缓存规范中 `Cache-Control` 过期校验与标准响应指令如何与 RFC 5861 扩展配合

[^negative]: Amazon Builders’ Library，[Caching challenges and strategies](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/)，讨论为正负结果设置不同期限，以及用软期限触发刷新、以硬期限停止复用。
[^bloom]: Burton H. Bloom，[Space/Time Trade-offs in Hash Coding with Allowable Errors](https://doi.org/10.1145/362686.362692)（CACM 1970）——提出布隆过滤器结构，导出假阳性概率与位空间、哈希函数数量之间的关系。
[^cbf]: Li Fan、Pei Cao、Jussara Almeida、Andrei Z. Broder，[Summary Cache: A Scalable Wide-Area Web Cache Sharing Protocol](https://doi.org/10.1109/90.851975)（IEEE/ACM ToN 2000）——提出使用计数器数组替代单比特以支持元素删除的计数布隆过滤器。
[^cuckoo]: Bin Fan、David G. Andersen、Michael Kaminsky、Michael D. Mitzenmacher，[Cuckoo Filter: Practically Better Than Bloom](https://doi.org/10.1145/2674005.2674994)（CoNEXT 2014）——提出基于指纹与布谷鸟哈希的可删除紧凑概率过滤器，并在低误判率下给出优于布隆的空间效率。
[^redisbloom-bf]: [Redis Bloom Filter](https://redis.io/docs/latest/develop/data-types/probabilistic/bloom-filter/)——说明 RedisBloom 提供的共享 `BF.*` 命令族及其零假阴性与假阳性边界。
[^redisbloom-cf]: [Redis Cuckoo Filter](https://redis.io/docs/latest/develop/data-types/probabilistic/cuckoo-filter/)——说明 RedisBloom 的 `CF.*` 命令族及支持安全删除的指纹桶机制。
[^flight]: Go 扩展库 [`golang.org/x/sync/singleflight`](https://pkg.go.dev/golang.org/x/sync/singleflight)——定义 `Group`、`Do`、`DoChan`、`Forget` 语义，以及加载函数内部未捕获 `panic` 会直接崩溃进程的传播契约。
[^lease]: Nishtala 等，[Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)（NSDI 2013）——§3.2.1 阐述 Memcache 租约如何同时控制迟到写入与单键并发回源的惊群速率。
[^shield]: Python 标准库 [Coroutines and Tasks — Shielding From Cancellation](https://docs.python.org/3/library/asyncio-task.html#shielding-from-cancellation)——说明 `asyncio.shield` 隔离外层等待者取消与保护内层共享任务继续执行的语义。
[^early]: Andrea Vattani、Flavio Chierichetti、Keegan Lowenstein，[Optimal Probabilistic Cache Stampede Prevention](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf)（PVLDB 2015）——提出 XFetch 概率公式 $t - \delta \beta \ln(U) \ge t_{\text{exp}}$ 并证明指数间隔下的最优防击穿权衡。
[^rfc5861]: Mark Nottingham，[RFC 5861: HTTP Cache-Control Extensions for Stale Content](https://www.rfc-editor.org/rfc/rfc5861.html)——定义在后台异步刷新期间先返回旧值的 `stale-while-revalidate` 以及上游报错时有界兜底的 `stale-if-error` 扩展语义。
[^redis-cli]: [Redis CLI (`--hotkeys`) & Server `HOTKEYS`](https://redis.io/docs/latest/develop/tools/cli/)——说明基于 LFU 采样的 `redis-cli --hotkeys` 与 Redis 8.6+ 按 CPU 及网络字节追踪的 `HOTKEYS` 命令机制。
[^csc]: [Redis Client-Side Caching](https://redis.io/docs/latest/develop/reference/client-side-caching/)——说明 `CLIENT TRACKING` 默认键追踪表模式与无服务端内存追踪开销的 `BCAST PREFIX` 广播失效模式。
