---
title: "缓存系统（七）：压测、回源计数与尾延迟诊断"
description: "用同一条商品轨迹比较两档缓存容量，把应用命中、实际查库、Redis 计数和端到端分位数对齐，区分路由错误、拒写、慢命令和输出积压。"
publishDate: "2027-01-23T12:00:00+08:00"
tags: [caching, database, python]
---

商品详情的端到端 p99 从 40 毫秒升到 180 毫秒，Redis 仍报 99% 命中。先找出变慢的请求经过哪里：它们可能在 Redis 命中后等回复，也可能在查库，还可能在连接超时后绕过了 Redis，根本没有出现在命中率的分母里。

从调用方、应用、Redis 和数据库分别记录同一批请求。先用固定轨迹验证各层计数，再改变请求到达方式，观察压测是否漏记了排队时间。最后用 [迁槽与切主](/posts/caching-systems/distributed-caching-sharding-ha/) 前后的计数、延迟和回源量判断应当在哪一层回滚。

## 全链路观测口径：请求账本、条件命中与直方图

<span id="一次商品读取要记几本账"></span>

### 四层请求账本与条件命中

一次请求可能重试多次，多个请求也可能共享一次[同键加载](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#合并同键在途加载singleflight-与取消隔离)。入口按请求统计结果，应用在每次真正发起查询时递增 `origin_calls`。用追踪 ID 抽样串起两层记录，把共享加载关联到各等待者。监控指标按路径和结果聚合，逐请求的 ID 留在追踪记录里。

| 观测层级 | 在同一时间窗内记录 | 用于印证谁与排除什么 |
| --- | --- | --- |
| 调用方 / 网关 | 计划到达时刻、接纳、完成、超时、丢弃；端到端延迟与返回字节 | 对照负载发生器的计划吞吐与实际完成率，核实失败请求是否被剔除分母 |
| 应用 L1 / L2 | 每层查询数、命中、真缺失、失联旁路、写回失败；按请求与字节分别计量 | 按[两级条件命中率](/posts/caching-systems/caching-taxonomy-access-patterns/#两级条件命中率与工作负载分布)还原有多少读取真正抵达 L2 和源站 |
| Redis（按实例） | `keyspace_hits`、`keyspace_misses`、`expired_keys`、`evicted_keys`、错误与连接指标 | 按 `run_id` 和角色分段取差值，遇到 `CONFIG RESETSTAT` 也要另起窗口[^info] |
| 源站数据库 | 实际执行次数、返回字节、连接池等待、SQL 执行耗时与错误 | 区分“单条 SQL 扫描变慢”和“同等快查询被额外多发了一千次” |

100 次详情读取中，L1 命中 80 次。余下 20 次查询 Redis，15 次命中，5 次未命中。应用合并了其中的重复加载，最终只查库两次。

因此应用整体命中率为 95%，L2 的条件命中率为 75%，L2 为整体命中率贡献了 15 个百分点。每百次详情读取产生两次实际回源。Redis 的 `keyspace_hits` 与 `keyspace_misses` 只统计键查找。遇到 `MGET`、负缓存占位符或客户端旁路时，需用应用侧的计数还原业务口径[^info]。

### 为什么不能平均各节点 p99：HdrHistogram 的对数-线性合并

汇总延迟分位数时，切忌对多台应用或缓存节点的 p99 取算术平均。取同一时间窗、同一计时起点的请求样本，每个用户请求只计一次。排除零样本节点后，设有 $K$ 个节点且至少观测到一次请求，第 $k$ 个节点承接 $n_k$ 次请求、经验分布函数为 $F_k(x)$，总请求数为 $N = \sum_{k=1}^{K} n_k$，全局经验分布满足线性混合关系：

$$
F(x) = \sum_{k=1}^{K} \frac{n_k}{N} F_k(x)
$$

全局分位数 $Q_p(F)$ 是累计占比首次达到 $p$ 时的耗时：

$$
Q_p(F) = \inf\{x : F(x) \ge p\}.
$$

因此要先合并样本分布，再求分位数。若用 Prometheus 经典直方图，先合并同一时间窗内边界一致的桶，再估计整体 p99[^histogram]。对各节点的 p99 取算术平均或按请求量加权，通常都会得到不同结果：

- **低估全局尾延迟**：节点 1 处理 5,000 次请求，其中 250 次耗时 500 毫秒，其他请求只需 10 毫秒。其余九台实例各处理 100 次请求，每次都是 10 毫秒。把十台机器的 p99 平均会得到 59 毫秒。全局样本中，超过 4% 的请求耗时 500 毫秒，所以全局 p99 是 500 毫秒。
- **高估全局尾延迟**：十台机器各处理 1,000 次请求。仅节点 1 有 20 次耗时 500 毫秒，其余样本都是 10 毫秒。平均各节点的 p99 仍是 59 毫秒。合并后慢请求只占 0.2%，全局 p99 是 10 毫秒。

**高动态范围直方图**（High Dynamic Range Histogram，HdrHistogram）用**对数-线性分桶**（log-linear bucketing）表示从微秒到秒的样本。较大的主桶覆盖更宽的值域，桶内再等距切分。有效数字位数决定量化精度，例如三位有效数字对应约 0.1% 的相对量化误差[^hdr]。

各节点采用相同的时间单位、值域和精度时，可以用 `add` 将对应桶的计数相加，再在合并结果上求分位数。合并后的桶计数与将样本直接记入同一张直方图相同。最后报告的分位数仍受分桶量化精度约束[^hdr]。

## 压测方法论：受控轨迹、协调遗漏与压测工具

比较容量时，固定键序列和初始状态。比较相同流量下的延迟时，还要固定请求的计划到达过程。

### 实验：固定访问轨迹隔离工作集容量

每个小周期依次读取六件热商品两遍，再读一件轮换商品。热商品有六件，容量只有四格时，第二遍的第一件还能命中吗？沿用 OSTEP 页替换练习的办法，用同一条轨迹各跑两遍，第二遍保留第一遍结束时的缓存[^ostep]。

把下面的代码保存为 `trace.py`，用 `python trace.py` 运行。Python 3 标准库的 `OrderedDict` 表示精确 LRU，内存 SQLite 每次返回一行 1,024 字节的正文。计量口径是应用收到的有效载荷字节。

```python title="trace.py"
from collections import OrderedDict
from math import ceil
import sqlite3
from time import perf_counter_ns

db = sqlite3.connect(":memory:")
db.execute("CREATE TABLE product (id INTEGER PRIMARY KEY, body BLOB)")
db.executemany("INSERT INTO product VALUES (?, ?)",
               ((sku, bytes(1024)) for sku in range(32)))

hot = list(range(6))
trace = [sku for turn in range(100) for sku in hot + hot + [6 + turn % 26]]


def replay(cache, capacity):
    samples = []
    hits = calls = payload_bytes = 0
    for sku in trace:
        start = perf_counter_ns()
        body = cache.get(sku)
        if body is not None:
            path = "hit"
            hits += 1
            cache.move_to_end(sku)
        else:
            path = "sql"
            calls += 1
            body, = db.execute("SELECT body FROM product WHERE id = ?", (sku,)).fetchone()
            payload_bytes += len(body)
            cache[sku] = body
            if len(cache) > capacity:
                cache.popitem(last=False)
        samples.append((perf_counter_ns() - start, path))

    assert hits + calls == len(trace) and payload_bytes == 1024 * calls
    samples.sort(key=lambda sample: sample[0])
    elapsed, path = samples[ceil(0.99 * len(samples)) - 1]
    print(hits, calls, payload_bytes, f"p99={elapsed / 1000:.2f}us ({path})")


for capacity in (4, 8):
    cache = OrderedDict()
    for phase in ("cold", "warm"):
        print(capacity, phase, end=": ")
        replay(cache, capacity)
```

| 容量 / 起点 | 命中 | SQL 次数 | 回源正文字节 |
| --- | ---: | ---: | ---: |
| 4 / 空缓存 | 0 | 1,300 | 1,331,200 |
| 4 / 第二遍 | 0 | 1,300 | 1,331,200 |
| 8 / 空缓存 | 1,194 | 106 | 108,544 |
| 8 / 第二遍 | 1,200 | 100 | 102,400 |

容量为四时，两次访问同一热键之间至少经过五个不同的键，重放多少遍都不会命中。容量为八时，六个热键在首轮载入后能一直留下，剩余两格容不下轮换的 26 件商品。第二遍因而恰好查库 100 次。

表中三列由轨迹决定。脚本还打印本次 p99 对应样本的耗时和路径。即使有 7.7% 的请求查库，也要看两条路径的耗时分布是否重叠，才能判断 p99 来自哪条路径；两条路径耗时相同时，排名处的标签只是并列样本之一。生产环境还需单独量连接池等待、网络和[查询执行代价](/posts/database-internals/query-processing-execution/#解读-explain-与连接基数实验)。

### 闭环压测、开环压测与协调遗漏

**闭环压测**（closed loop）的客户端收到响应后才继续发送。若真实调用方也会等待，这正是要模拟的行为。**开环压测**（open loop）的到达计划独立于响应速度，适合模拟不断到达的外部请求。服务变慢时，两者送入队列的工作量会不同[^tene]。

假设目标是每 10 毫秒到达一次，服务在零时刻起停顿 500 毫秒，恢复后可以立即清空队列。单个闭环客户端只观察到一条约 500 毫秒的请求。按原计划到达的 50 条请求却要分别等待 500、490，直到 10 毫秒。若用闭环测量结果估计这组独立到达请求的延迟，少算的正是停顿期间的等待。这叫**协调遗漏**（coordinated omission）[^tene]。

压测时记录计划到达、实际发送、收到响应三个时刻。后两者之差包含网络、服务端排队和执行；从计划到达算起，还包含发生器晚发的时间。另报计划数、已发数、完成数及丢弃数。没有发出去的请求没有完成延迟，遗漏数本身就是结果。直方图只能汇总交给它的样本[^wrk]。

用 `redis-benchmark` 的 `-c` 和 `-P` 比较连接数与流水线深度时，同时记录客户端是否打满，以及每批返回多少字节[^bench]。需要按连接限速或输出直方图时，`memtier_benchmark` 提供 `--rate-limiting` 和 `--hdr-file-prefix`。集群模式的限速按到各节点的连接生效。要报告计划到达口径的 p99，仍需核实计时起点并核对欠发量[^memtier]。

## 命中下降：区分旁路失联、过期淘汰与拒写

### 用受控计数器对齐应用与 Redis 账本

在独占的 Redis 测试实例中，让 `lab:diag:A` 有值、`lab:diag:B` 缺失，然后按 A、B、B 读取。下面各行直接交给 Redis 客户端执行，前后两次 `INFO stats` 用于取差值。

```text title="Redis 交互命令"
DEL lab:diag:A lab:diag:B
SET lab:diag:A 99
INFO stats
GET lab:diag:A
GET lab:diag:B
SET lab:diag:B 79
GET lab:diag:B
INFO stats
```

三次读取依次得到 `99`、空回复、`79`。中间的 `SET` 表示应用查库一次后成功回填。此时 `keyspace_hits` 增加 2，`keyspace_misses` 增加 1，应用账本应记两次命中和一次回源。空字符串本身可以是合法值，客户端应按协议区分空回复、空字符串和错误。其他连接若同时查键，也会改变实例计数[^info]。

### 分片失联旁路、TTL 过期、淘汰与拒写

设三个分片均分流量，原来各有 99% 命中率。一个分片失联，若发往它的读全部旁路到数据库，其余两台仍能报 99%。客户端超时还可能发生在服务端完成查找之后。查应用的旁路率、按分片拆开的查询量以及[迁槽重定向](/posts/caching-systems/distributed-caching-sharding-ha/#在线扩缩容与六节点实验分清-moved-与-ask)的重试结果，才能区分未送达、回复迟到和成功改路。

- `expired_keys` 增量反映实例清理的过期键。对照[期限分布](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)和实际访问时刻，检查是否成批失效。`evicted_keys` 增量反映[容量淘汰](/posts/caching-systems/eviction-policies-memory-layout/#淘汰与准入策略从局部性近似到频次滤波)。两项都只能提供实例级线索[^info][^evict]。
- 若同一批键反复查库，抽查回填回复。超过内存限制时，`noeviction` 或没有可逐出键的 `volatile-*` 策略可能让增加内存的命令返回 `OOM`。写到只读副本会收到 `READONLY`。条件 `SET` 的 `NX` 或 `XX` 未满足时返回空回复，这属于条件未成立。应用应分别计数，并与 Redis 的 `errorstats`、`commandstats` 核对[^info][^evict][^set]。

## 生产诊断：内存碎片、SLOWLOG 与 LATENCY DOCTOR

先区分命中、未命中回源和故障旁路，再按路径查看成功、超时和其他失败。若命中请求也变慢，用同一窗口的实例证据检查命令执行、内部停顿和回复积压。内存告警有独立的检查入口，一台机器上几种情况可以同时出现。

```mermaid title="命中请求变慢和内存告警分别看什么" description="命中请求也可能受长命令、内部停顿或回复积压影响。内存告警从数据集、连接缓冲和分配器占用切入；慢消费者可能同时解释两种症状。"
flowchart TB
  tail["命中请求 p99 上升"] --> cmd["SLOWLOG：长命令"]
  tail --> pause["LATENCY：内部停顿"]
  tail --> buf["CLIENT LIST：回复积压"]
  memory["内存告警"] --> buf
  memory --> dataset["数据集大小与抽样键大小"]
  memory --> rss["分配器占用与进程驻留量"]
  class tail,memory state
  class cmd,pause,buf,dataset,rss result
```

### 内存碎片、缓冲积压与跨切换窗口

先对照 `used_memory_dataset`、`used_memory` 和 `used_memory_rss`。数据集变大时，抽样 `MEMORY USAGE`，看增长来自键数还是单键大小。若数据集平稳，检查 `CLIENT LIST` 的 `obl`（输出缓冲长度）、`oll`（待发送回复链表长度）和 `omem`（输出缓冲内存），并核对复制缓冲 `mem_total_replication_buffers`。慢订阅者可同时带来回复延迟及连接内存增长[^info][^clientlist]。

`mem_fragmentation_ratio` 是 RSS 与已分配内存之比。比值偏高也可能来自固定进程开销或分配器保留的页。结合绝对字节数、`allocator_frag_bytes`、`allocator_rss_bytes` 以及历史峰值定位差额，再决定是否值得整理[分配器碎片](/posts/caching-systems/eviction-policies-memory-layout/#内存布局元数据开销与碎片)[^info]。切主时按实例和角色分别看增量，全量同步也要标出时间，以免把临时的缓冲增长误认为键泄漏。

### SLOWLOG 盲区、LATENCY DOCTOR 与宿主机固有延迟

有长命令时，对照时间戳看它执行期间其他请求是否排队。`SLOWLOG` 只计单条命令的执行，排在它后面的快命令即使让客户等了很久，也可能没有慢日志。回复发送和客户端读包同样在这段计时之外[^slow]。

检查 Redis 延迟监控是否启用。7.2.4 默认关闭；例如阈值设为 10 毫秒后，`LATENCY DOCTOR` 能分析此后达到阈值的已采集事件。关注 `fork`、`aof-write`、`expire-cycle` 和 `eviction-cycle` 的发生时间，并与应用的慢请求对齐。没采到事件，只能说明已有采样未记录相应尖峰[^conf][^latmon][^latdoc]。

从应用侧运行 `redis-cli --latency` 可以观察小回复 `PING` 的往返时间，包含网络和 Redis 的响应等待。若怀疑宿主机调度停顿，可在 Redis 所在机器短时运行 `--intrinsic-latency` 测本地循环的停顿；该探针会占用一个 CPU 核，宜在有余量时取样。再与应用连接池等待、大回复的字节数和传输耗时对照[^cli][^latency]。

## 回滚预算与系列总结

### 回源预算门槛与渐进回滚

假设数据库在当前写流量下还能承接每秒 200 次额外详情查询。灰度时按相同时段和流量折算回源增量，若五分钟窗口已多出每秒 260 次，即使 Redis 的吞吐仍有余量，也应停止放量。另设用户侧门槛，例如连续两个一分钟窗口的 p99 超过 100 毫秒。同步核对请求成功率和超时数，快速拒绝也会让延迟曲线看起来变好。

回切前先估算旧缓存还剩多少热数据。如果旧路由已经变冷，直接把所有流量切回去会再次透支数据库。可以保留有效条目，限速重填；若键格式或价格语义已变，用版本区分条目。分批回切时看四件事：回源是否回到预算内、慢请求和超时是否减少、峰值内存是否可承受、返回价格是否仍满足新鲜度要求。

### 从故障现象回到系列中的机制

如果查库次数增加，从[两级条件命中率](/posts/caching-systems/caching-taxonomy-access-patterns/#两级条件命中率与工作负载分布)判断流量在哪一级落空，再分辨[容量淘汰](/posts/caching-systems/eviction-policies-memory-layout/#淘汰与准入策略从局部性近似到频次滤波)和[同键并发加载](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#合并同键在途加载singleflight-与取消隔离)。若耗时正常却返回旧价，沿[失效与回填时序](/posts/caching-systems/cache-database-consistency-patterns/#旁路缓存的失效竞态与延迟双删)检查版本。若异常集中在持久化或扩容期间，把观测窗口对齐到[单节点执行](/posts/caching-systems/redis-internals-event-loop-persistence/#事件循环管道与-io-线程边界)和[迁槽重定向](/posts/caching-systems/distributed-caching-sharding-ha/#在线扩缩容与六节点实验分清-moved-与-ask)。

## 延伸阅读

- Brendan Gregg，《Systems Performance: Enterprise and the Cloud》（第 2 版）——系统性能工程方法论（USE 方法、火焰图与长尾延迟分析框架）
- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版第 11、12 章）——从单一事实源派生缓存、读模型与可观测事件账本的长期演进视角
- [HdrHistogram](https://github.com/HdrHistogram/HdrHistogram) 提供 Java 实现和直方图日志处理工具。

[^info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/)——定义 `stats`（`keyspace_hits`、`keyspace_misses`、`expired_keys`、`evicted_keys`、`rejected_connections`）、`memory`（`used_memory`、`used_memory_rss`、`mem_fragmentation_ratio`、`mem_total_replication_buffers`）、`errorstats`、`commandstats` 与 `server`（`run_id`）的统计口径。
[^hdr]: [HdrHistogram 官方文档](https://hdrhistogram.github.io/HdrHistogram/)——阐述基于指数主桶与线性子桶的对数-线性表示、按有效数字位数保证的量化误差上界，以及同配置直方图通过 `add` 精确合并的原理。
[^histogram]: Prometheus，[Histograms and summaries](https://prometheus.io/docs/practices/histograms/)，说明如何合并直方图及为何分位数不能取平均。
[^ostep]: Remzi 与 Andrea Arpaci-Dusseau，[OSTEP 页替换策略配套实验](https://github.com/remzi-arpacidusseau/ostep-homework/tree/master/vm-beyondphys-policy)——通过固定引用串对比不同容量与策略下的命中演变；本文借用的是“固定访问轨迹作为控制变量”的实验方法。
[^tene]: Gil Tene，[How NOT to Measure Latency](https://www.infoq.com/presentations/latency-pitfalls/)（InfoQ / QCon）——界定服务时间与响应时间的区别，分析闭环与限流测量中的协调遗漏陷阱，并解释多峰延迟分布下均值与节点分位数平均为何失效。
[^wrk]: Gil Tene 的 [wrk2 计时说明](https://github.com/giltene/wrk2#readme)给出从预定发送时刻计时的实现示例。
[^bench]: [Redis 基准测试指南](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/benchmarks/)解释连接数、流水线和客户端瓶颈对结果的影响。
[^memtier]: [memtier_benchmark 使用说明](https://github.com/redis/memtier_benchmark#readme)给出按连接限速、集群连接以及直方图导出参数的定义。
[^set]: [Redis `SET`](https://redis.io/docs/latest/commands/set/)列出条件写入失败时的回复。
[^evict]: [Redis Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)——说明 `maxmemory-policy` 策略矩阵，以及 `noeviction` 或无过期候选时返回 `OOM` 而非递增淘汰计数器的语义。
[^slow]: [Redis `SLOWLOG GET`](https://redis.io/docs/latest/commands/slowlog-get/)——说明慢日志仅计量命令在服务端执行本身的时长，不含网络 I/O 读取与回复发送时间。
[^latency]: [Redis 延迟诊断指南](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)——系统梳理单线程命令阻塞、`fork`、持久化、慢客户端输出积压与宿主机固有延迟的排查方法。
[^conf]: [Redis 7.2.4 `redis.conf`](https://github.com/redis/redis/blob/7.2.4/redis.conf)——核对 7.2.4 版本中 `latency-monitor-threshold 0` 与 `activedefrag no` 的默认关闭状态及相应触发参数。
[^latmon]: [Redis 延迟监控框架指南](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency-monitor/)——说明 `CONFIG SET latency-monitor-threshold` 开关，以及 `fork`、`aof-write`、`aof-fsync-always`、`expire-cycle`、`eviction-cycle` 等内部事件的采样机制。
[^latdoc]: [Redis `LATENCY DOCTOR`](https://redis.io/docs/latest/commands/latency-doctor/)——基于延迟时间序列自动输出尖峰统计与针对性排查建议的诊断命令。
[^clientlist]: [Redis `CLIENT LIST`](https://redis.io/docs/latest/commands/client-list/)——定义单个客户端连接上的 `obl`（固定输出缓冲长度）、`oll`（溢出输出链表长度）与 `omem`（输出缓冲内存总字节数）字段。
[^cli]: [Redis CLI 参考](https://redis.io/docs/latest/develop/tools/cli/)——说明在 Redis 宿主机本地运行 `redis-cli --intrinsic-latency` 测量内核/虚拟化调度延迟，以及用 `--latency` 测量 PING 往返时间。
