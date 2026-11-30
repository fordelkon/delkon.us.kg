---
title: "缓存系统（七）：压测、回源计数与尾延迟诊断"
description: "用同一条商品轨迹比较两档缓存容量，把应用命中、实际查库、Redis 计数和端到端分位数对齐，区分路由错误、拒写、慢命令和输出积压。"
publishDate: "2027-01-23T12:00:00+08:00"
tags: [caching, database, python]
---

商品详情报警：端到端 p99 从 40 毫秒升到 180 毫秒，Redis 仪表盘却显示 99% 命中。如果 100 次详情读取中有 2 次因连接超时绕过 Redis，这两次都可能在数据库排队，Redis 的命中率却完全看不见它们。换一种情况，即使慢请求命中了 Redis，大对象的传输也可能耗掉大半时间。要区分两者，得把慢请求对应到实际经过的路径。

## 一次商品读取要记几本账

为同一个请求记开始时间、完成或超时、所走路径；在实际调用数据库的位置计数，而不是在“发现缓存缺失”的分支上计数。十个请求可以[共享一次加载](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/)，一次超时重试也可能发出两次数据库调用。分位数按可合并的延迟直方图汇总，在相同时间窗内先合并边界一致的经典直方图桶，再估算整体 p99。每台机器各自报告的 p99 已经丢失了请求分布，直接取平均无法还原总体分位数[^histogram]。

| 观测位置 | 在同一时间窗记录 | 能与谁相互印证 |
| --- | --- | --- |
| 调用方 | 到达、接纳、完成、超时、丢弃；端到端延迟与返回字节 | 负载发生器的计划到达率与实际完成率 |
| 应用 L1 / L2 | 每层查询、命中、真缺失、失联、写回失败；命中按请求和字节分别计 | 按[条件命中率](/posts/caching-systems/caching-taxonomy-access-patterns/)还原多少读真正到了 L2 |
| Redis，每个实例 | `keyspace_hits/misses`、`expired_keys`、`evicted_keys`、错误和连接指标 | 看同节点前后差值；重启按运行标识分段，不跨复位相减 |
| 源站 | 实际查询次数、返回字节、连接池等待、执行延迟和错误 | 区分“更多请求到了数据库”和“同样多的请求现在更慢” |

做个口算：100 次详情读取，L1 满足 80 次，剩下 20 次各查 Redis 一个键，命中 15 次。最后 5 个缺失合并为 2 次查库。在没有其他命令、重试或回填查找影响计数的假设下，应用命中是 95/100，L2 条件命中是 15/20，真实回源是 2，不是 5。Redis 的计数单位是主字典键查找；例如多键读或负缓存会让它与“返回了商品的请求”进一步分离[^info]。

## 固定轨迹，只改容量

《Operating Systems: Three Easy Pieces》的页替换练习让读者先预测逐次命中，再用同一条引用串换策略或换容量[^ostep]。借它的实验方法，不借用虚拟内存的故障代价：下面的缓存保存商品卡片，源站是一个 SQLite 内存数据库。每件卡片取 16 段 64 字节正文拼成 1 KiB。每轮依次读六件热商品两遍，再读一件轮换商品。先猜：容量从 4 提到 8，省下的是两次查询，还是几乎整个热集合的查询？

```python
from collections import OrderedDict
from math import ceil
from sqlite3 import connect
from time import perf_counter_ns as clock

db = connect(':memory:')
db.execute('create table part(sku int, body text)')
db.executemany('insert into part values(?, ?)',
               ((k, 'x' * 64) for k in range(32) for _ in range(16)))
db.execute('create index by_sku on part(sku)')
trace = [k for i in range(100) for k in [*range(6), *range(6), 6 + i % 26]]

def run(cap):
    cache = OrderedDict()
    for phase in ('cold-start', 'warm-start'):
        times, hits, calls, origin_bytes = [], 0, 0, 0
        start = clock()
        for k in trace:
            t = clock()
            if k in cache:
                hits += 1
                value = cache[k]
                cache.move_to_end(k)
            else:
                calls += 1
                row = db.execute("select group_concat(body, '') from part where sku=?", (k,))
                value = row.fetchone()[0]
                origin_bytes += len(value.encode('ascii'))
                cache[k] = value
                if len(cache) > cap:
                    cache.popitem(last=False)
            times.append((clock() - t) / 1000)
        rps = len(times) * 1e9 / (clock() - start)
        times.sort()
        quantiles = [round(times[ceil(p * len(times)) - 1], 2) for p in (.50, .95, .99)]
        assert hits + calls == len(trace) and origin_bytes == 1024 * calls
        print(cap, phase, hits, calls, origin_bytes, round(rps), quantiles)

for cap in (4, 8):
    run(cap)
```

`cold-start` 是空缓存起跑的一整段，含后来变热的请求；`warm-start` 不清空缓存，原样重放这 1,300 个键。缓存按条目计，值等长；无 TTL、网络、流水线、并发合并或重试。单调用者闭环发压：上一条完成才发下一条，没有独立的计划到达率，不会测出线上请求排队的代价。两轮源站都是已加载的内存库，不是磁盘冷启动。

同一访问轨迹和容量会得到下列计数，每轮完成 1,300 次查询请求，没有丢弃。脚本另行报告该轮的吞吐（完成数除以墙钟时间），以及查找开始到结果就绪的延迟分位数（微秒）。这两个指标随运行环境变化，测量范围只覆盖进程内路径。

| 容量 / 起点 | 应用命中 | 实际 SQL 次数 | 源站正文字节 |
| --- | ---: | ---: | ---: |
| 4 / 冷 | 0 | 1300 | 1331200 |
| 4 / 热 | 0 | 1300 | 1331200 |
| 8 / 冷 | 1194 | 106 | 108544 |
| 8 / 热 | 1200 | 100 | 102400 |

容量 4 放不下连续访问的六件热商品；容量 8 保住了六件，轮换的 26 件仍争夺剩余位置。这个结论能从轨迹复算；吞吐却还包括 Python 解释器和 SQL 拼接正文的成本。在真实服务上还需固定键热度、对象大小分布、读写比、并发数、连接复用和流水线深度，分开冷启动、稳态、故障恢复。重放时按计划时间投递并记录未能发出的请求；否则服务一慢，闭环客户端自动降载，延迟曲线反而显得平稳。[并发性能测量](/posts/concurrency/parallelism-execution-units/)解释了为什么吞吐和尾延迟要一起看。Redis 的基准指南也区分客户端瓶颈、通信往返和流水线的吞吐收益[^bench]。

## 命中下降：先找请求，再找消失的键

实验中每次回源使用相同的查询计划。线上“数据库变慢”还有另一种可能：计划变化让每次查询扫了更多行。先用应用计数判断查询次数是否增加，再用[执行计划中的估计与实际行数](/posts/database-internals/query-processing-execution/)检查单次查询。

若把 L2 接进真实路径，先用一条能手算的输入验证采集点。以下 Bash 段只对独占测试实例运行，`sock` 指向它的 Unix socket，没有并行客户端。A 为预热商品，B 为冷商品，源站用本地函数代替。脚本打印同一窗口两端的 Redis 快照，再打印应用在窗口内数到的命中与回源。

```bash
r() { redis-cli --raw -s "$sock" "$@"; }
stats() { r INFO stats | grep -E '^keyspace_(hits|misses):'; }
origin() { printf '79'; }
r DEL lab:diag:A lab:diag:B >/dev/null; r SET lab:diag:A 99 >/dev/null
hits=0; calls=0; stats
for sku in A B B; do
  value=$(r GET "lab:diag:$sku")
  if [[ -n $value ]]; then ((hits+=1)); else
    ((calls+=1)); value=$(origin); r SET "lab:diag:$sku" "$value" >/dev/null
  fi
done
stats; printf 'app_hits=%d origin_calls=%d\n' "$hits" "$calls"
```

在价格均非空且连接正常的测试条件下，预期 Redis 查找命中增 2、缺失增 1，应用读命中 2、回源 1。生产端必须区分空值、错误和超时，不能照搬字符串判断。若服务端命中不降而数据库读量上升，先检查绕过缓存的请求、连接错误和[槽路由变化](/posts/caching-systems/distributed-caching-sharding-ha/)；不要先把所有 TTL 延长。

若服务端确实缺失，沿一个商品查失效、过期、淘汰和回填确认。`expired_keys` 突涨提示一批键到期，`evicted_keys` 突涨提示容量压力，两者都不能给某次未命中直接定因。若刚回填下一次又缺失，查客户端是否真的收到了写成功：`noeviction` 下可能是 `OOM`，还可能是只读副本、命令条件不满足或连错实例。看应用写回复、`INFO errorstats` 和 `commandstats`，不要用“没有淘汰”排除拒写[^info][^evict]。

## 命中没变：把常驻内存和耗时拆开

| 先看到什么 | 下一份证据 | 这一步区分什么 |
| --- | --- | --- |
| `used_memory_dataset` 上涨，回包也变大 | 分桶采样商品大小、`MEMORY USAGE`、每秒输出字节 | 字段膨胀或少数大键；命中次数不体现传输成本 |
| `used_memory` 已降，`used_memory_rss` 仍高 | 对照历史峰值、`allocator_frag_bytes`、分配器驻留量 | 释放给分配器不等于归还给 OS；只看 RSS 比率不能诊断泄漏 |
| 数据量平稳，个别客户端越来越占内存 | `INFO clients`、`CLIENT LIST` 的 `omem`、输出速率和消费速度 | 慢消费者积压回复；另看复制积压与复制缓冲，不要全部算作键空间 |
| 接口 p99 高，`SLOWLOG` 有长命令 | 对齐时间、命令、节点与[后台保存](/posts/caching-systems/redis-internals-event-loop-persistence/)窗口 | 大集合遍历会挡住后面的短命令；相关性仍需单变量复验 |
| 接口 p99 高，`SLOWLOG` 很干净 | 查连接池排队、重连、RTT、大回复；再看源站排队与副本进度 | 慢日志只记命令执行，不含网络收发，更不含调用方与数据库用时[^slow] |

`rejected_connections` 是连接数限制导致的拒绝，不是 `SET` 被拒次数。若复制断链、全量重同步或切主恰好发生，按节点角色和运行标识切开窗口；不能拿旧主的累计值减新主的累计值。持久化窗口还要看 fork 暂停与 COW，父进程的 RSS 既不是全部键内存，也不是整个容器的峰值[^info][^latency]。

## 用回源预算决定是否回滚

假设数据库实测在当前写流量下最多再接 200 次商品查询/秒；上线后 5 分钟滚动窗口比基线多 260 次/秒，即使 Redis 每秒能多做十万次 `GET`，也不该继续放量。可以预先定一组示例门槛：连续两个一分钟窗口端到端 p99 超过 100 毫秒，或新增回源达到 200 次/秒，就停止扩大流量；拒绝和超时另算，不把失败请求从分母里悄悄拿掉。门槛来自本服务的预算，这些数字不是 Redis 的默认值。

若新设置是延长 TTL，回滚时别顺手清空全库，把预算内的问题变成冷启动尖峰。先小比例恢复旧策略，按商品热度限速重填；比较同一流量下的成功请求成本、峰值内存、源站余量以及陈旧价格比例。能解释“省了哪些查询、代价落在哪一层、出问题怎样退回来”，才算完成一次缓存改动。

[^ostep]: Arpaci-Dusseau 与 Arpaci-Dusseau，[OSTEP 页替换策略配套实验](https://github.com/remzi-arpacidusseau/ostep-homework/tree/master/vm-beyondphys-policy)，通过固定引用串、容量和计算模式对照逐次命中；这里借用的是控制变量的方法。
[^info]: Redis，[INFO](https://redis.io/docs/latest/commands/info/)，定义键查找、过期、淘汰、连接拒绝、内存、复制与错误统计的计量口径。
[^histogram]: Prometheus，[Histograms and summaries](https://prometheus.io/docs/practices/histograms/)，说明如何跨实例合并直方图，以及为什么预先计算的分位数不能取平均。
[^bench]: Redis，[How fast is Redis?](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/benchmarks/)，列出键空间、连接数、流水线和负载发生器带来的测量差异。
[^evict]: Redis，[Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)，区分容量淘汰与无法为写入腾出空间时的响应。
[^slow]: Redis，[SLOWLOG GET](https://redis.io/docs/latest/commands/slowlog-get/)，说明计时不含与客户端通信或发送回复。
[^latency]: Redis，[Diagnosing latency issues](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)，给出命令、系统和持久化各层的诊断依据。
