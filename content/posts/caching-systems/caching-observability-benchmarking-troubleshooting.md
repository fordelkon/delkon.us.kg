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

排查任何缓存异常前，先让同一批请求在每一层的账本能够互相核对。关键规则是以单次用户请求为主键记账：在入口记录计划到达时刻、接纳、完成、超时与取消状态，并在真正发起数据库查询的分支记录 `origin_calls`，而不是在“发现缓存未命中”的分支上计数——因为十个并发未命中可以通过[同键在途合并（singleflight）](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#合并同键在途加载singleflight-与取消隔离)折叠成一次回源，而一次超时重试也可能让同一条详情请求打出两次数据库调用。

| 观测层级 | 在同一时间窗内记录 | 用于印证谁与排除什么 |
| --- | --- | --- |
| 调用方 / 网关 | 计划到达时刻、接纳、完成、超时、丢弃；端到端延迟与返回字节 | 对照负载发生器的计划吞吐与实际完成率，核实失败请求是否被剔除分母 |
| 应用 L1 / L2 | 每层查询数、命中、真缺失、失联旁路、写回失败；按请求与字节分别计量 | 按[两级条件命中率](/posts/caching-systems/caching-taxonomy-access-patterns/#两级条件命中率与工作负载分布)还原有多少读取真正抵达 L2 和源站 |
| Redis（按实例） | `keyspace_hits`、`keyspace_misses`、`expired_keys`、`evicted_keys`、错误与连接指标 | 仅在同一实例的 `run_id` 与角色分段内取差值，不跨重启或切主直接相减[^info] |
| 源站数据库 | 实际执行次数、返回字节、连接池等待、SQL 执行耗时与错误 | 区分“单条 SQL 扫描变慢”和“同等快查询被额外多发了一千次” |

100 次详情读取中，L1 命中 80 次。余下 20 次查询 Redis，15 次命中，5 次未命中。应用合并了其中的重复加载，最终只查库两次。

因此应用整体命中率为 95%，L2 的条件命中率为 75%，L2 为整体命中率贡献了 15 个百分点。每百次详情读取产生两次实际回源。Redis 的 `keyspace_hits` 与 `keyspace_misses` 只统计键查找。遇到 `MGET`、负缓存占位符或客户端旁路时，需用应用侧的计数还原业务口径[^info]。

### 为什么不能平均各节点 p99：HdrHistogram 的对数-线性合并

汇总延迟分位数时，切忌对多台应用或缓存节点的 p99 取算术平均。设全集群由 $K$ 个节点组成，第 $k$ 个节点承接 $n_k$ 次请求、经验分布函数为 $F_k(x)$，总请求数为 $N = \sum_{k=1}^{K} n_k$，全局经验分布满足线性混合关系：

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

看清生产账本之后，把目光切回压测。如果压测过程中允许访问轨迹随系统快慢而变形，或负载发生器只在上一条回复回来后才发送下一条，那么即便后端挂着 HdrHistogram，算出来的也只是失真的服务时间。解释吞吐和延迟变化之前，必须先固定两个自变量：键访问轨迹与请求到达过程。

### 实验：固定访问轨迹隔离工作集容量

《Operating Systems: Three Easy Pieces》的页替换练习先让读者预言每一步的命中，再用完全相同的引用串更换容量或策略[^ostep]。这里借用它的受控轨迹方法（不套用操作系统缺页代价），在进程内构造一个保存商品卡片的 LRU 缓存，并用内存 SQLite 充当源站：每件商品卡片由 16 段 64 字节文本拼出 1 KiB 正文。访问轨迹固定为 100 轮循环，每轮连续读 6 件热商品（SKU `0..5`）两遍，再读 1 件轮换冷商品（SKU `6..31` 按轮次取模）。先预测：容量从 `cap = 4` 提到 `cap = 8`，减少的是寥寥几次查询，还是整个热集合的回源？

```python title="sim_post7_working_set_trace.py"
from collections import OrderedDict
from math import ceil
from sqlite3 import connect
from time import perf_counter_ns as clock

db = connect(":memory:")
db.execute("CREATE TABLE part(sku INT, body TEXT)")
db.executemany(
    "INSERT INTO part VALUES(?, ?)",
    ((k, "x" * 64) for k in range(32) for _ in range(16)),
)
db.execute("CREATE INDEX by_sku ON part(sku)")
trace = [k for i in range(100) for k in [*range(6), *range(6), 6 + i % 26]]


def run(cap: int) -> None:
    cache: OrderedDict[int, str] = OrderedDict()
    for phase in ("cold-start", "warm-start"):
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
                row = db.execute(
                    "SELECT group_concat(body, '') FROM part WHERE sku=?", (k,)
                )
                value = row.fetchone()[0]
                origin_bytes += len(value.encode("ascii"))
                cache[k] = value
                if len(cache) > cap:
                    cache.popitem(last=False)
            times.append((clock() - t) / 1000)
        rps = len(times) * 1e9 / (clock() - start)
        times.sort()
        quantiles = [round(times[ceil(p * len(times)) - 1], 2) for p in (0.50, 0.95, 0.99)]
        assert hits + calls == len(trace) and origin_bytes == 1024 * calls
        print(cap, phase, hits, calls, origin_bytes, round(rps), quantiles)


for cap in (4, 8):
    run(cap)
```

在本地 Python 3 环境中执行上述脚本，得到如下原样输出（每轮均完成全部 1,300 次请求无丢弃；命中数、查库次数与源站字节数由轨迹唯一决定，而吞吐和微秒级 `[p50, p95, p99]` 分位数受本地宿主机速度及 Python/SQLite 拼接开销影响）：

```text
4 cold-start 0 1300 1331200 218921 [5.08, 5.79, 7.5]
4 warm-start 0 1300 1331200 224317 [5.08, 5.67, 7.33]
8 cold-start 1194 106 108544 1903716 [0.12, 3.29, 5.33]
8 warm-start 1200 100 102400 1899774 [0.12, 3.33, 5.42]
```

| 容量 / 起点 | 应用命中 | 实际 SQL 次数 | 源站正文字节 | 路径分解 |
| --- | ---: | ---: | ---: | --- |
| 4 / 冷 | 0 | 1300 | 1331200 | 热集合 6 键大于容量 4，发生彻底颠簸，命中率为 0% |
| 4 / 热 | 0 | 1300 | 1331200 | 同上，第二轮重放依然全部击穿回源 |
| 8 / 冷 | 1194 | 106 | 108544 | 6 个热键仅首轮冷启动缺失 6 次，加上 100 轮各 1 次轮换冷键缺失 |
| 8 / 热 | 1200 | 100 | 102400 | 热集合全数保住，仅 26 个轮换键竞争剩下的 2 个槽位，每轮必失 1 次 |

在热缓存对照中，容量从 4 增到 8，回源次数从 1,300 次降到 100 次，p50 从 5.08 微秒降到 0.12 微秒。容量为 8 时，尽管约 92.3% 的请求命中，仍有约 7.7% 的请求查库。p99 仍落在 SQLite 查库路径上，为 5.42 微秒，符合[延迟分位数的路径边界](/posts/caching-systems/caching-taxonomy-access-patterns/#平均访问延迟与未命中放大)。

这个实验由单个调用方逐条发出请求，隔离了工作集容量的影响。测量生产环境中的排队延迟还需要加入网络、到达过程和并发。

实验中每次回源使用相同查询。排查生产环境时，先用应用计数判断回源次数是否增加，再用[执行计划](/posts/database-internals/query-processing-execution/#解读-explain-与连接基数实验)核对单次查询的估计行数与实际扫描量。

### 闭环压测、开环压测与协调遗漏

把上面单循环的发压逻辑搬到网络压测器上，就会遇到性能测试中最普遍的测量陷阱。按压测器生成流量的节奏，测试模型分为两类[^tene]：

- **闭环压测**（closed-loop benchmark）：每个虚拟客户端在收到上一条请求的响应之前，不会发送下一条请求。一旦服务端响应变慢，客户端的发送速率就随之下降，系统相当于在“帮服务器减压”。
- **开环压测**（open-loop benchmark）：负载发生器依据独立的计划到达时间表（例如固定间隔或泊松过程）按时注入请求或记录预期到达时刻，不管服务端上一条请求是否处理完毕。

两者的分野直接引出 Gil Tene 在《How NOT to Measure Latency》中指出的**协调遗漏**（coordinated omission）[^tene]。理解它的关键在于分清两个时间概念：**服务时间**（service time）只计算请求真正开始被处理到返回结果的耗时，而**响应时间**（response time）则从该请求按计划应当发送的时刻起算，完整包含它在连接池或发送队列中等待服务端就绪的时间[^tene]。

假设我们计划以 100 RPS（每 10 毫秒一条请求）压测商品缓存，测试期间后端因 `fork` 或 GC 突然卡死 500 毫秒。若采用闭环或未补偿等待时间的测法，在 500 毫秒停顿期间原本应当发出的 49 条请求被压测器静默推迟或跳过，最终日志里只记录了“卡住的那 1 条请求耗时 500 毫秒”；放在 100 秒共 10,000 条样本的跑批里，1 条慢请求仅占 0.01%，p99 和 p99.9 仪表盘看上去依然一片绿油油。而若按开环计划时间表核算真实响应时间，第 2 条计划于 10 ms 到达的请求实际等了 490 ms 才轮到服务，第 3 条等了 480 ms，整段 500 ms 窗口内的 50 条请求全部承受了数百毫秒级响应延迟（占 100 秒样本的 0.5%，直接拉高 p99.9 乃至在更短窗口内击穿 p99）[^tene]。为什么吞吐与尾延迟必须绑定计划到达率一起评估，也可以对照[并发性能测量](/posts/concurrency/parallelism-execution-units/#性能测量回答什么)中的队列分析。

具体到 Redis 生态中最常用的两款工具，选型直接决定了压测结论的适用范围：

| 对比维度 | `redis-benchmark` | `memtier_benchmark` |
| --- | --- | --- |
| 调度与到达模型 | 默认每条 `-c` 连接严格同步闭环，靠 `-P` 批量流水线提升并发度，无按计划速率注入[^bench] | `-t` 多线程配合 `-c` 异步连接，支持 `--rate-limiting` 按连接限制目标 RPS，便于测试非饱和稳态延迟[^memtier] |
| 键空间分布 | `-r <keyspacelen>` 以 `random() % keyspacelen` 替换 `__rand_int__`，产生均匀随机分布[^bench] | `--key-pattern` 支持 `Z`（配合 `--key-zipf-exp` 的 Zipf 幂律热点）与 `G:G`（配合 `--key-median`、`--key-stddev` 的高斯分布）[^memtier] |
| 分位数与直方图 | 输出单轮简易延迟分布摘要，不支持直接导出跨压测机合并的高动态直方图[^bench] | `--hdr-file-prefix` 原生导出可合并的 HdrHistogram 文本与 `.hgrm` 日志，便于离线计算全局分位数[^memtier] |
| 集群支持 | 需确认对应版本 `--cluster` 行为，压测重点偏向单节点管道或连接基线[^bench] | `--cluster-mode` 自动拉取槽映射、直连分片并跟踪 `MOVED`/`ASK` 重定向[^memtier] |

因此，`redis-benchmark` 适合在受控节点上对比不同 `-P` 流水线深度、评估网络 RTT 与服务端单核指令极限[^bench]；而要复现带热键偏斜、稳态到达率约束或 Redis Cluster 路由切换的真实工作负载，并获取不失真的尾延迟，应当使用 `memtier_benchmark` 配合 `--rate-limiting`、`--key-pattern=Z`（或 `G:G`）以及 `--hdr-file-prefix` 采集全量直方图[^memtier]。

## 命中下降：区分旁路失联、过期淘汰与拒写

### 用受控计数器对齐应用与 Redis 账本

回到线上故障排障。《数据库系统概念》第 16 章在对比等价查询计划时，区分“逻辑结果相同”和“实际扫描代价相差几个数量级”[^dbbook]。生产排障也必须先分清数据库变慢的原因：是单条 SQL 的执行计划或锁等待恶化，还是原先命中缓存的快查询突然被放大成海量回源？前者查数据库执行计划与行数，后者沿请求账本的回源增量往下拆。

在把业务接进真实 L2 前，最好先在测试环境用一条可手算的确定性路径校验采集埋点是否对齐。下面的 Bash 脚本采用与第五篇一致的隔离方式：在 Linux 测试机上验证 Redis Open Source 7.2.4 后，通过 `mktemp -d` 创建私有目录、绑定 `--port 0` 与临时 Unix socket 启动独立进程（退出时自动 `SHUTDOWN NOSAVE` 并删除目录，不接触默认端口）。脚本先预热 `A` 为热商品、`B` 为冷商品，按 `A B B` 顺序读取并对齐两端计数：

```bash
redis-server --version | grep -q 'v=7\.2\.4 ' || exit 1
root=$(mktemp -d); sock="$root/lab.sock"
trap 'redis-cli -s "$sock" SHUTDOWN NOSAVE >/dev/null 2>&1 || true; rm -rf "$root"' EXIT
redis-server --port 0 --unixsocket "$sock" --dir "$root" \
  --pidfile "$root/pid" --logfile "$root/log" --daemonize yes \
  --save '' --appendonly no || exit 1
for i in {1..100}; do
  [[ $(redis-cli --raw -s "$sock" PING 2>/dev/null) == PONG ]] && break
  sleep 0.05
done
[[ $(redis-cli --raw -s "$sock" PING 2>/dev/null) == PONG ]] || exit 1

r() { redis-cli --raw -s "$sock" "$@"; }
stats() { r INFO stats | grep -E '^keyspace_(hits|misses):'; }
origin() { printf '79'; }

r DEL lab:diag:A lab:diag:B >/dev/null
r SET lab:diag:A 99 >/dev/null
hits=0; calls=0
stats
for sku in A B B; do
  if ! value=$(r GET "lab:diag:$sku"); then
    echo "Redis read failed for $sku" >&2
    exit 1
  fi
  if [[ -n $value ]]; then
    ((hits+=1))
  else
    ((calls+=1))
    value=$(origin)
    r SET "lab:diag:$sku" "$value" >/dev/null
  fi
done
stats
printf 'app_hits=%d origin_calls=%d\n' "$hits" "$calls"
```

在未配置外部 Redis 服务的当前文档校验环境下，上述脚本已通过 `bash -n` 语法检查，完全按照 Redis Open Source 7.2.4 的命令行选项与 `INFO stats` 契约编写（未在本机启动真实 `redis-server` 运行）。在正常连通且非空值假设下，执行前后的 `INFO stats` 预期 `keyspace_hits` 增加 `2`、`keyspace_misses` 增加 `1`，与脚本输出 `app_hits=2 origin_calls=1` 严丝合缝。特别留意脚本里显式拦截了 `r GET` 的非零退出码——生产代码中必须把空结果（真正未命中）、负缓存值与连接失败/命令超时拆开统计，绝不能把 Redis 报错当成普通未命中吞掉。

### 分片失联旁路、TTL 过期、淘汰与拒写

明白采集口径之后，就能解开开头那个令人困惑的现象：为什么发生分片网络分区或路由错误时，数据库读量猛增，健康 Redis 节点的命中率曲线却纹丝不动？设集群有 3 个分片各自承接三分之一读流量、命中率 99%。当分片 3 发生网络隔离、进程不可达或客户端读超时时，应用端的旁路降级逻辑直接转向数据库查询；如果客户端缓存的槽位表陈旧，命令在遇到错误或重定向异常后也往往触发重试或旁路回源[^info]。**这些被旁路或超时的请求根本没有在其余健康分片上执行主字典查找**，因此分片 1 与分片 2 的 `keyspace_hits` 与 `keyspace_misses` 比例仍然稳稳保持在 99%，而汇总健康节点做出来的全局命中率仪表盘就像什么都没发生过一样。此时应结合[在线扩缩容与分清 MOVED 与 ASK](/posts/caching-systems/distributed-caching-sharding-ha/#在线扩缩容与六节点实验分清-moved-与-ask)，核查各实例可达性、`CLUSTER INFO`、`MOVED`/`ASK`/`TRYAGAIN` 重试计数以及应用端失联旁路计数，而不是急着加内存或延长 TTL。

当确认请求确实送达 Redis 且 `keyspace_misses` 实打实升高时，再从 `INFO stats` 向下追因：

- **区分到期与容量驱逐**：`expired_keys` 骤增说明大量键同时到达生存上限，应回到第二篇检查[条目生命周期与 TTL 过期机制](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)是否存在整批同刻到期；`evicted_keys` 骤增则说明触发 `maxmemory` 淘汰，对照[淘汰与准入策略](/posts/caching-systems/eviction-policies-memory-layout/#淘汰与准入策略从局部性近似到频次滤波)确认是否遭遇一次性的扫描污染或热点切换[^info][^evict]。需要注意的是，这两项均为实例级累计增量，能指明大盘压力方向，却不能直接证明“某一次具体未命中”是因为过期还是淘汰。
- **警惕“无淘汰却写不进”的假象**：不要因为看到 `evicted_keys` 为零，就断定不存在写入失败导致次次穿库。当实例配置了 `maxmemory-policy noeviction`（或配置 `volatile-*` 却无带期限键可逐出）时，写命令会直接返回 `OOM` 错误而不递增 `evicted_keys`[^evict]；若客户端错连了只读副本或遭遇主从角色降级，写入则会返回 `READONLY`；此外 `SET ... NX`/`XX` 条件不满足也会静默跳过写入。务必同时核对应用侧写回确认状态、`INFO errorstats` 下的各类错误计数以及 `INFO commandstats` 中的失败调用统计[^info]。

## 生产诊断：内存碎片、SLOWLOG 与 LATENCY DOCTOR

如果不仅命中率没掉，连绕过分片的应用旁路计数也全为零，端到端 p99 却依然飙升或内存莫名见顶，排查重点就要从“少了什么键”转向“单线程事件循环在哪里停顿、物理内存花在了哪一层”。下面的分诊流程把这类异常拆成五条互相正交的证据支路：

```mermaid title="命中率未降但尾延迟或内存异常时的分诊路径" description="先确认请求确实抵达 Redis 而非超时旁路，再依次通过 SLOWLOG、LATENCY DOCTOR 内部事件监控、内存与 CLIENT LIST 缓冲区，以及宿主机 intrinsic-latency 逐层定位阻塞源。"
flowchart TB
  start["命中率正常但 p99 飙升 / 内存告警"] --> bypass{"存在分片超时<br/>或旁路绕过？"}
  bypass -->|是| route["按实例核对失联旁路<br/>与 Cluster 槽路由"]
  bypass -->|否| slow{"SLOWLOG 存在<br/>高耗时命令？"}
  slow -->|是| cmd["拆解大键/全量遍历命令<br/>对照管道与 I/O 线程边界"]
  slow -->|否| lat{"LATENCY DOCTOR<br/>捕获内部阻塞事件？"}
  lat -->|是| hook["定位 fork / aof-write /<br/>aof-fsync-always /<br/>expire 或 eviction-cycle"]
  lat -->|否| buf{"输出缓冲或<br/>碎片率异常？"}
  buf -->|是| mem["核查 CLIENT LIST omem/oll、<br/>复制缓冲与碎片指标"]
  buf -->|否| host["宿主机运行<br/>redis-cli --intrinsic-latency<br/>与 --latency 排查系统抖动"]
  class start,bypass,slow,lat,buf state
  class route,cmd,hook,mem,host result
```

按“先看到什么 $\to$ 查下一份证据 $\to$ 这一步区分什么”逐项落地核对：

| 先看到什么 | 下一份证据 | 这一步区分什么 |
| --- | --- | --- |
| `used_memory_dataset` 上涨且客户端收包变大 | 分桶采样大键、`MEMORY USAGE`、网络出站字节速率 | 字段膨胀或少数超大对象；单次命中率不反映序列化与传输开销 |
| `used_memory` 下降但 `used_memory_rss` 仍高 | `mem_fragmentation_ratio`、`allocator_frag_bytes`、`mem_fragmentation_bytes`、历史峰值与 `activedefrag` 状态 | 区分分配器外部碎片、释放未归还 OS，以及小实例固有进程开销；对齐[内存布局、元数据开销与碎片](/posts/caching-systems/eviction-policies-memory-layout/#内存布局元数据开销与碎片)[^info] |
| 键空间平稳但总体常驻内存持续攀升 | `INFO clients`、`CLIENT LIST`（`omem`、`obl`、`oll`）、`mem_total_replication_buffers` | 区分慢消费者输出缓冲积压与[复制缓冲及 COW 占用](/posts/caching-systems/redis-internals-event-loop-persistence/#持久化fork-写时复制与复制缓冲基础)，避免误算成键空间泄漏[^info][^clientlist] |
| 接口 p99 高且 `SLOWLOG` 出现长耗时命令 | 对齐时间戳、命令模式与[事件循环、管道与 I/O 线程边界](/posts/caching-systems/redis-internals-event-loop-persistence/#事件循环管道与-io-线程边界) | 区分主线程被大集合遍历阻塞排队，与多条管道批处理耗时[^slow] |
| 接口 p99 高但 `SLOWLOG` 干干净净 | 开启 `latency-monitor-threshold` 看 `LATENCY DOCTOR`；宿主机跑 `--intrinsic-latency` | 区分主线程之外的内部系统调用阻塞、网络发送/接收停顿、宿主内核调度抖动[^latency][^latmon][^latdoc] |
| 故障切换前后计数器突发跳变 | 按实例 `run_id` 与 `role` 切开统计窗口，对齐[高可用脑裂与异步复制窗口](/posts/caching-systems/distributed-caching-sharding-ha/#高可用脑裂与异步复制窗口) | 防止把旧主累计值与新主累计值相减得出伪负数或假增量[^info] |

### 内存碎片、缓冲积压与跨切换窗口

先用 `INFO memory` 核对**内存碎片率**（memory fragmentation ratio）。`mem_fragmentation_ratio` 是进程常驻内存 `used_memory_rss` 与 Redis 已分配内存 `used_memory` 的比值[^info]。比值偏高时，再看绝对差值、`allocator_frag_bytes` 与分配器驻留页。如果主要差值确实来自分配器外部碎片，可以按需开启 `activedefrag yes`。Redis 7.2.4 默认关闭此项[^conf]。

小实例的代码和共享库也会抬高比值。Redis 7.0 起提供 `mem_total_replication_buffers`，可另行核对复制缓冲是否随积压增长[^info]。

如果数据集平稳而常驻内存却一路攀升，接着执行 `CLIENT LIST` 排查慢消费者：重点核对每条连接上的 `obl`（固定输出缓冲区长度）、`oll`（固定缓冲写满后溢出的动态链表长度）与 `omem`（该连接输出缓冲消耗的总字节数）[^clientlist]。一个 `oll` 持续堆积、连接 `omem` 占到数百兆的慢订阅或大包读取客户端，足以把整台 Redis 拖入内存淘汰或触发输出缓冲限制断连。遇到主从切换、全量重同步或节点重启时，则必须按 `run_id` 和 `role` 切开监控时段——拿新主的累计统计减去旧主的累计统计只会得到毫无意义的数字[^info]。

### SLOWLOG 盲区、LATENCY DOCTOR 与宿主机固有延迟

生产中最容易让人误判的盲区在于：仅看 `SLOWLOG` 必然漏掉事件循环停顿与网络卡顿。`SLOWLOG` 只记录单条命令在命令执行阶段本身花费的时间，明确不包含与客户端建立连接、读取请求以及向套接字发送回复的网络耗时[^slow]。更关键的是，它也不会记录命令执行之外的事件循环停顿——例如后台持久化触发 `fork(2)` 拷贝页表、`appendfsync always` 或刷盘阻塞、主动清理大量同时到期键，以及内存逼近上限时同步驱逐大对象[^latency][^latmon]。

Redis 7.2.4 默认关闭内置延迟采样（`latency-monitor-threshold 0`）[^conf]。排障时可通过 `CONFIG SET latency-monitor-threshold 10`（单位毫秒，阈值依业务延迟预算设定）动态开启，再运行 `LATENCY DOCTOR` 读取带统计摘要和排查建议的诊断报告[^latmon][^latdoc]。重点关注五类内部阻塞事件钩子[^latmon]：

- `fork`：`BGSAVE` 或 `BGREWRITEAOF` 发起 `fork(2)` 系统调用暂停父进程的耗时；大内存实例或开启透明大页（THP）时尤其明显。
- `aof-write` 与 `aof-fsync-always`：追加 AOF 时的 `write(2)` 系统调用阻塞，以及 `appendfsync always` 策略下同步 `fsync(2)` 等盘造成的长尾停顿。
- `expire-cycle`：后台周期性抽样清理过期键消耗的时间；若海量键在同一秒同时到期，单次清理循环即可卡住主线程。
- `eviction-cycle`：达到 `maxmemory` 后同步挑选并释放被淘汰键（尤其是含大量子元素的大集合未启用异步释放时）引起的阻塞。

如果连 `SLOWLOG` 和 `LATENCY DOCTOR` 都风平浪静，端到端 p99 却依然出现不规则毛刺，则须排查操作系统与网络底座：登录 Redis 宿主机本地运行 `redis-cli --intrinsic-latency 100`，测量宿主机**固有延迟**（intrinsic latency）——即不连接 Redis、仅靠本地用户态紧循环检测到的内核调度抢占、虚拟化偷取 CPU 或内存换页造成的基线停顿——并结合 `redis-cli --latency` 核对网络往返 RTT 基线[^cli][^latency]。

## 回滚预算与系列总结

### 回源预算门槛与渐进回滚

上线任何缓存改动之前，先写下清晰的停流与回滚预算。假设源站数据库在当前写流量下最多还能额外承接 200 次商品查询/秒；如果新策略灰度后在 5 分钟滚动窗口内导致回源增量达到 260 次/秒，即便 Redis 实例每秒还能多扛十万次 `GET`，也必须立即中止放量。工程上可以预先锚定两组硬门槛：例如连续两个 1 分钟窗口的端到端 p99 超过 100 毫秒，或滚动新增回源达到 200 次/秒即触发止损；同时务必把拒绝与超时请求保留在错误率与端到端分布统计里，绝不为了报表好看而把失败请求悄悄移出分母。这些数值来源于本服务的数据库余量，而非 Redis 的默认配置。

如果触发回滚的原因是延长 TTL 或改写键布局引入了异常，回滚动作本身最忌讳顺手执行 `FLUSHALL` 清空全库——那会把原本还在可控阈值边缘的偏差，一瞬间引爆成全量冷启动雪崩。稳妥的止血次序是：先把受影响流量按小比例切回旧策略或旧集群路由，通过写入版本隔离或按商品热度限速重填逐步淘汰受污染条目；最后在同一测试流量下复核四个指标——成功请求平均耗时、峰值内存、源站可用余量以及可容忍的陈旧价格占比。唯有同时说清“省下哪类查询、代价转移到哪一层、超预算时怎样安全退回”，才算交付了一次完整的缓存变更。

### 总结：三阶段知识闭环

沿着同一件商品的读、写、并发和线上运维走完七篇文章，整套缓存系统工程方法可以收束为三条跨阶段主线：

- **第一阶段（命中核算与条目生命周期）**：在[《缓存系统（一）：命中率、回源成本与两级缓存》](/posts/caching-systems/caching-taxonomy-access-patterns/#两级条件命中率与工作负载分布)中区分请求命中率、字节命中率与两级条件命中率 $h_{2 \mid \neg 1}$，建立净延迟收益下界与工作集分布模型；在[《缓存系统（二）：过期、内存布局、淘汰与准入》](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)中理清准入、TTL 逻辑过期、主动失效与容量淘汰的分界，并用[淘汰与准入策略](/posts/caching-systems/eviction-policies-memory-layout/#淘汰与准入策略从局部性近似到频次滤波)和[内存布局碎片分析](/posts/caching-systems/eviction-policies-memory-layout/#内存布局元数据开销与碎片)守住热工作集。
- **第二阶段（一致性水位与并发回源治理）**：在[《缓存系统（三）：读写策略、失效竞态与版本水位》](/posts/caching-systems/cache-database-consistency-patterns/#旁路缓存的失效竞态与延迟双删)中拆穿延迟双删无法封堵的迟到回填与从库滞后路径，用租约与持久化版本水位拦截陈旧写入；在[《缓存系统（四）：穿透、击穿与批量失效》](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#合并同键在途加载singleflight-与取消隔离)中用负缓存、布隆过滤器、带取消隔离的 `singleflight` 合并、到期散列与有界回源预算护住源站。
- **第三阶段**（Redis 节点、集群拓扑与全链路诊断）：在[《缓存系统（五）：Redis 对象编码、命令执行与持久化》](/posts/caching-systems/redis-internals-event-loop-persistence/#事件循环管道与-io-线程边界)中把编码边界、单线程执行模型、I/O 线程、COW 与 AOF/RDB 恢复界线摸透；在[《缓存系统（六）：分片路由、集群迁移与高可用》](/posts/caching-systems/distributed-caching-sharding-ha/#在线扩缩容与六节点实验分清-moved-与-ask)中分清一致性哈希、Cluster 迁槽 `MOVED`/`ASK` 重定向与异步复制丢写窗口；最后在本篇用四层请求账本、可合并 HdrHistogram、无协调遗漏压测与 `SLOWLOG`/`LATENCY DOCTOR`/`CLIENT LIST` 闭合线上观测。各章与实验入口总览见[缓存系统系列导读](/series/caching-systems/)。

## 延伸阅读

- Brendan Gregg，《Systems Performance: Enterprise and the Cloud》（第 2 版）——系统性能工程方法论（USE 方法、火焰图与长尾延迟分析框架）
- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版第 11、12 章）——从单一事实源派生缓存、读模型与可观测事件账本的长期演进视角
- [HdrHistogram GitHub 仓库](https://github.com/HdrHistogram/HdrHistogram)——包含 Java/C/Rust/Go 多语言实现及 `HistogramLogProcessor` 离线合并与百分位日志分析工具

[^info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/)——定义 `stats`（`keyspace_hits`、`keyspace_misses`、`expired_keys`、`evicted_keys`、`rejected_connections`）、`memory`（`used_memory`、`used_memory_rss`、`mem_fragmentation_ratio`、`mem_total_replication_buffers`）、`errorstats`、`commandstats` 与 `server`（`run_id`）的统计口径。
[^hdr]: [HdrHistogram 官方文档](https://hdrhistogram.github.io/HdrHistogram/)——阐述基于指数主桶与线性子桶的对数-线性表示、按有效数字位数保证的量化误差上界，以及同配置直方图通过 `add` 精确合并的原理。
[^histogram]: Prometheus，[Histograms and summaries](https://prometheus.io/docs/practices/histograms/)，说明如何合并直方图及为何分位数不能取平均。
[^ostep]: Remzi 与 Andrea Arpaci-Dusseau，[OSTEP 页替换策略配套实验](https://github.com/remzi-arpacidusseau/ostep-homework/tree/master/vm-beyondphys-policy)——通过固定引用串对比不同容量与策略下的命中演变；本文借用的是“固定访问轨迹作为控制变量”的实验方法。
[^tene]: Gil Tene，[How NOT to Measure Latency](https://www.infoq.com/presentations/latency-pitfalls/)（InfoQ / QCon）——界定服务时间与响应时间的区别，分析闭环与限流测量中的协调遗漏陷阱，并解释多峰延迟分布下均值与节点分位数平均为何失效。
[^bench]: [Redis 官方基准测试指南](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/benchmarks/)——说明 `redis-benchmark` 默认按 `-c` 连接同步闭环发送命令、靠 `-P` 批处理流水线与 `-r`（基于 `random() % keyspacelen` 展开 `__rand_int__`）构造均匀随机键空间，以及客户端侧成为瓶颈的条件。
[^memtier]: [redis/memtier_benchmark 仓库](https://github.com/redis/memtier_benchmark)——支持 `-t`/`-c` 多线程异步压测、`--rate-limiting` 按连接限流、`--key-pattern`（含 `Z`/`--key-zipf-exp` Zipf 分布与 `G:G`/`--key-median`/`--key-stddev` 高斯分布）、`--hdr-file-prefix` 导出 HDR 直方图及 `--cluster-mode` 集群自动路由。
[^dbbook]: Silberschatz、Korth、Sudarshan，[Database System Concepts，第七版，第 16 章课件](https://www.db-book.com/slides-dir/PPTX-dir/ch16.pptx)——区分逻辑等价的执行结果与差别悬殊的实际查询执行代价。
[^evict]: [Redis Key eviction](https://redis.io/docs/latest/develop/reference/eviction/)——说明 `maxmemory-policy` 策略矩阵，以及 `noeviction` 或无过期候选时返回 `OOM` 而非递增淘汰计数器的语义。
[^slow]: [Redis `SLOWLOG GET`](https://redis.io/docs/latest/commands/slowlog-get/)——说明慢日志仅计量命令在服务端执行本身的时长，不含网络 I/O 读取与回复发送时间。
[^latency]: [Redis 延迟诊断指南](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)——系统梳理单线程命令阻塞、`fork`、持久化、慢客户端输出积压与宿主机固有延迟的排查方法。
[^conf]: [Redis 7.2.4 `redis.conf`](https://github.com/redis/redis/blob/7.2.4/redis.conf)——核对 7.2.4 版本中 `latency-monitor-threshold 0` 与 `activedefrag no` 的默认关闭状态及相应触发参数。
[^latmon]: [Redis 延迟监控框架指南](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency-monitor/)——说明 `CONFIG SET latency-monitor-threshold` 开关，以及 `fork`、`aof-write`、`aof-fsync-always`、`expire-cycle`、`eviction-cycle` 等内部事件的采样机制。
[^latdoc]: [Redis `LATENCY DOCTOR`](https://redis.io/docs/latest/commands/latency-doctor/)——基于延迟时间序列自动输出尖峰统计与针对性排查建议的诊断命令。
[^clientlist]: [Redis `CLIENT LIST`](https://redis.io/docs/latest/commands/client-list/)——定义单个客户端连接上的 `obl`（固定输出缓冲长度）、`oll`（溢出输出链表长度）与 `omem`（输出缓冲内存总字节数）字段。
[^cli]: [Redis CLI 参考](https://redis.io/docs/latest/develop/tools/cli/)——说明在 Redis 宿主机本地运行 `redis-cli --intrinsic-latency` 测量内核/虚拟化调度延迟，以及用 `--latency` 探测网络 RTT 基线的用法。
