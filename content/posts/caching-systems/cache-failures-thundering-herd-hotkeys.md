---
title: "缓存系统（四）：穿透、击穿与批量失效"
description: "把数据库的突发读量拆成不存在的商品、同键并发回源和成批到期三条轨迹，用取消实验和到期分桶检验各自的缓解手段。"
publishDate: "2027-01-20T12:00:00+08:00"
tags: [caching, concurrency, python]
---

下午两点，商品库一秒多出 100 次查询。可能是同一个人翻了 100 个已经下架的链接，也可能是 100 个人同时点开刚过期的 A17，还可能是早上一起预热的 100 件商品同时到期。加一把按商品编号分开的锁，对第二种有用，对另外两种几乎没有帮助。区分它们，要数回源次数，也要看同一时间窗里有多少个不同的键。

## 把那一秒的请求重新排开

假定加载期间还没有一个结果写回缓存。下面是按条件推导的回源数，不是生产流量统计：

| 同一秒内的请求 | 没有保护 | 同进程按键合并后 | 接着该查什么 |
| --- | ---: | ---: | --- |
| 100 个不同的无效编号，各读一次（穿透） | 100 | 100 | 是真的不存在，还是源站超时报错？这些编号会不会被再读？ |
| 100 个请求都读一个刚过期的 A17（击穿） | 100 | 1 | 有多少应用进程在分别加载？等待者还剩多少时间？ |
| 100 个不同的有效商品同时到期，各读一次（相关失效，常称雪崩） | 100 | 100 | 是同批 TTL、同一分片掉线，还是应用全量重启？ |

还有第四种情况：100 次都命中 A17，数据库一次也没被查，单个缓存节点的网卡却满了。这是热键，不是击穿。给它的未命中加锁不能省下任何一次命中流量。

## 不存在的商品也可以有寿命

A17 明确下架，源站返回“不存在”。可以缓存一个有类型的 `NotFound`，不要用空字符串同时表示“未查”“查无此物”和“数据库断线”。这种**负缓存**（negative caching）对反复点开的同一个旧链接很有效；100 个不同编号都只读一次，它反而多占 100 份空间。本例为否定结果设置独立的容量预算和较短的固定期限[^negative]；新建或重新上架时也要失效。比如缓存 5 秒的否定结果，新建后若不失效且没有再次续填，可能要等这一次剩余期限才可见。超时和无权访问不是全站通用的“不存在”；键还要包含租户与可见性范围。

如果有效商品远少于可能编号，先查**布隆过滤器**（Bloom filter）：登记编号时设置若干位，查询只要有一位为零，就不可能已登记；所有位都是一，只能说“可能”，还得查下一层。位冲突会让无效编号通过。这个“不可能”只针对**已完整登记的集合**，不是针对此刻的数据库。增量登记落后时若直接返回 404，会挡住真实新品；可在发布前登记，或在重建、进度不明时绕过滤器。普通布隆过滤器也不能直接清位删除商品，否则可能误删另一个编号共用的那一位[^bloom]。

## 合并的是加载，不是请求的寿命

在同一应用进程维护一张在途表：第一个未命中者登记 A17 的任务，其余人等待同一个结果；任务结束后移除登记。Go 的 `singleflight.Group` 对同组内重叠的同键调用去重，`DoChan` 允许各自等待结果。它既不是缓存，也不会自动跨进程选出唯一加载者[^flight]。真正回源前可再查一次缓存，避免排到自己时别的进程已经填好；写回仍要处理[迟到回填](/posts/caching-systems/cache-database-consistency-patterns/)。

假设首位顾客关闭页面，同一个商品仍有人在等。若共享加载直接继承第一位顾客的取消信号，其他顾客也会白等。下面用 Python 单事件循环做对照：两个等待者到齐且加载已启动后，取消第一个，再放开源站。加载有独立的一秒期限；`shield` 只隔离等待者取消，不取消加载自身的期限[^shield]。

```python
import asyncio
from contextlib import suppress

async def trial(merge):
    release, joined, started = (asyncio.Event() for _ in range(3))
    flights, loads = {}, []
    calls = waiting = 0

    async def load():
        nonlocal calls
        calls += 1
        if calls == (1 if merge else 2):
            started.set()
        await asyncio.wait_for(release.wait(), timeout=1)
        return 79

    async def get(key):
        nonlocal waiting
        if not merge or key not in flights:
            task = asyncio.create_task(load())
            loads.append(task)
            if merge:
                flights[key] = task
                task.add_done_callback(lambda _: flights.pop(key))
        else:
            task = flights[key]
        waiting += 1
        if waiting == 2:
            joined.set()
        return await asyncio.shield(task)

    first, second = [asyncio.create_task(get('A17')) for _ in range(2)]
    await joined.wait()
    await started.wait()
    first.cancel()
    with suppress(asyncio.CancelledError):
        await first
    release.set()
    price = await second
    await asyncio.gather(*loads)
    assert first.cancelled() and price == 79 and not flights
    return calls, price

for merge, expected_calls in ((False, 2), (True, 1)):
    result = asyncio.run(trial(merge))
    assert result == (expected_calls, 79)
    print(merge, result)
```

本地运行分别得到 `False (2, 79)`、`True (1, 79)`。断言检查的不只是调用次数：第一位确实取消，第二位确实拿到价格。这里假设有等待者时源站可以及时响应；真实 I/O 也必须服从加载期限。若所有人都离开，可以按预算决定继续预热还是取消；不能因为给等待者设了期限，就让失去所有等待者的任务永久占住连接。更多边界见[调用方取消与任务收束](/posts/concurrency/async-concurrency-task-lifecycle/)。

## 让不同商品错开，让同一个商品提前刷新

给 100 件同时预热的商品同设 60 秒 TTL，假定每件到期时马上被读、每件只需一次回源。用五个确定的桶模拟分散到期，先算最忙的一秒，再看总工作量：

```python
from collections import Counter

for spread in (1, 5):
    due = Counter(56 + i % spread for i in range(100))
    print(max(due.values()), sum(due.values()))
```

本地输出 `100 100` 和 `20 100`。第一组把共同到期点移到第 56 秒以便对照，第二组用第 56 至 60 秒，均未突破 60 秒上限。这里人为均分，不代表随机抖动每秒恰好 20 次；这个模型改变峰值，不改变总数。抖动只对按期限分散的故障有效；一个 Redis 节点掉线，节点上不同期限的键仍会一起不可用。

单个热键只有一个到期点。可以在有效期后段先返回仍可用的旧值，让一个加载者提前刷新。固定提前量也可能令所有实例同时刷新；概率提前刷新则让越接近到期的请求越容易触发，并可把上次重建耗时纳入提前量。低流量商品可能直到过期也没有请求触发刷新，高流量下仍应限制在途加载者[^early]。租约也可用于限制谁有资格填值，而不只是令本进程的等待者共享一个结果[^lease]。

## 回源预算用尽之后，什么还能返回

若数据库在既有负载之外只能再接 200 次查询/秒，缓存失联时不能把 2,000 次读/秒全数放行。按实测容量为回源分配并发与速率预算，队列有界，排队也计入调用期限；超过预算就按产品契约拒绝或降级，而不是无上限重试。[背压与有界队列](/posts/concurrency/message-passing-workers-backpressure/)在这里保护的是数据库，不是命中率。

商品简介可以保留最后一次成功值，并约定“新鲜 60 秒，故障时从最后确认起最多展示 5 分钟，标明更新时间”；到达硬上限就停止复用。软、硬两条期限让服务在源站不可用时仍能对内容年龄给出上限[^negative]。已撤回的商品、订单成交价和权限判断不能直接套这个策略。热键若多数是命中，先看该分片实际发送字节，再考虑进程内副本、较小的详情摘要或拆开可独立更新的字段。每多一个副本都多一条失效路径：只有业务愿意承担那段陈旧窗口，本地命中才真是收益。

[^negative]: Amazon Builders’ Library，[Caching challenges and strategies](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/)，讨论按正负结果设置不同期限，以及下游不可用时用软期限触发刷新、以硬期限停止复用。
[^bloom]: Burton H. Bloom，[Space/Time Trade-offs in Hash Coding with Allowable Errors](https://doi.org/10.1145/362686.362692)，给出允许误判的紧凑集合检验及其空间取舍。
[^flight]: Go 扩展库 [singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight)，`Group`、`Do` 和 `DoChan` 的范围与重复调用契约。
[^shield]: Python [Coroutines and Tasks](https://docs.python.org/3/library/asyncio-task.html#shielding-from-cancellation)，区分 `shield` 保护的任务与仍可取消的等待者。
[^early]: Vattani、Chierichetti、Lowenstein，[Optimal Probabilistic Cache Stampede Prevention](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf)，分析按概率提前重算的时间与重复工作权衡。
[^lease]: Nishtala 等，[Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)，§3.2.1 讨论用租约缓解同键争抢和迟到写入。
