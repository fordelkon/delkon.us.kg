---
title: "缓存系统（五）：Redis 对象编码、命令执行与持久化"
description: "从商品字段的读法选择 Redis 类型，在固定版本观察 Hash 编码转换，再用后台保存与重启对照区分命令延迟、内存占用和可恢复的数据。"
publishDate: "2027-01-21T12:00:00+08:00"
tags: [caching, database]
---

商品 `A17` 的标题、颜色和价格原来装在一个 JSON 字符串里。改成 Hash 后，更新价格只需改一个字段。如果再把 500 个门店的报价放进同一个 Hash，它还能用原来的紧凑编码吗？

沿一次字段更新跟踪 Redis Open Source 7.2.4。先观察对象何时换编码，再看这条命令如何和其他请求共享主线程，以及后台生成快照时，一次写入会多占多少内存。

## 数据类型契约与底层紧凑编码

选择数据结构时，先把业务想做的读法写出来，再看命令接口兑现了什么保证。同一个 `price:A17`，客户端拿到的只是类型契约，至于背后用连续内存块还是哈希桶来兑现，由服务端的内部编码规则决定。

| 想做的操作 | 自然的类型与操作 | 契约边界与常见误区 |
| --- | --- | --- |
| 读完整的商品卡片 | String：`GET card:A17` 取一段序列化字节 | 局部修改往往要重写整段；客户端读改写会覆盖并发更新 |
| 只取两个门店的报价 | Hash：`HMGET price:A17 east west` | 不要为了两个字段执行 `HGETALL` 把全表扫一遍传走 |
| 展示最近 20 次调价 | List：`LPUSH price:hist:A17 79` 后配合 `LTRIM price:hist:A17 0 19`，读取用 `LRANGE price:hist:A17 0 19` | 必须配合 `LTRIM` 截断留存长度；列表按插入次序排列，不按价格大小排序[^lrange][^ltrim] |
| 问 A17 是否参加活动 | Set：`SISMEMBER sale A17` | 只表达无序成员关系，不能还原报名先后 |
| 查销量前十名 | Sorted Set：以商品为成员、销量为分数，用 `ZRANGE top_sales 0 9 REV` 取前十 | 分数相同时按成员原始字节序做字典序决胜（`REV` 选项下为逆字典序），不能据此还原同分成交先后[^zrange] |

`TYPE` 命令报告的 `hash` 或 `zset` 只回答了上表左栏的逻辑契约，至于每个键此刻占了多少字节、查找一个字段要走哈希表还是顺序扫描，得问 `OBJECT ENCODING`[^encoding]。

### 五类对象的内部编码与不可逆升级

Redis 7.2.4 为五类常用逻辑结构各自配备了面向小对象和大规模数据的内部编码：

- **String** 可以用 `int` 保存能按整数编码的值。对普通字符串，Redis 7.2.4 可用 `embstr` 将对象头和字符串放在同一块内存里，创建这种编码的阈值为 44 字节。更长的普通字符串使用 `raw`，对象头和字符串分别分配[^obj][^memopt]。
- **Hash** 自 Redis 7.0 起用**紧凑列表**（listpack）替代 `ziplist`。键值相邻存放，省去独立指针和哈希桶。Redis 7.2.4 默认至多保存 512 个字段，字段名和值均不得超过 64 字节。超过任一阈值会转为 `hashtable`[^conf][^memopt]。
- **List** 的 `quicklist` 把多个 `listpack` 串起来。默认配置 `list-max-listpack-size -2` 将常规紧凑片段控制在 8 KiB 左右。`list-compress-depth` 还可用来压缩中间节点。它兼顾了两端操作与片段内连续存储[^conf]。
- **Set**：当所有成员都是整数且条目数不超过 `set-max-intset-entries`（默认 `512`）时采用有序整数数组 `intset`；Redis 7.2 起，包含字符串的集合在成员数不超过 `set-max-listpack-entries`（默认 `128`）且单成员不超过 `set-max-listpack-value`（默认 `64` 字节）时使用 `listpack`；超出任一边界即转为 `hashtable`[^conf][^memopt]。
- **Sorted Set** 也可把成员与分数放进 `listpack`。默认最多 128 个成员，每个成员最长 64 字节。超限后使用跳跃表和字典，按成员查分为平均 $O(1)$。范围查询需先定位起点，再遍历返回项[^conf][^memopt][^zrange]。

以 Hash 为例，增加到第 513 个字段，或放入一个 65 字节的字段名或值，就会触发默认配置下的转换。再用 `HDEL` 删至 4 个字段，原对象也不会转回 `listpack`[^memopt]。Set 和 Sorted Set 的普通删除操作同样不会让已有的大编码对象恢复为紧凑编码。重新创建对象则会重新选择编码。

### 实验：Hash 编码转换与渐进式 rehash

在预装 Redis Open Source 7.2.4 的空闲 Linux 测试机上，用同一个 Bash 会话依次执行实验。需要 `redis-server`、`redis-cli` 和 `redis-benchmark`。脚本创建私有临时目录，并只监听 Unix socket。

第一段将 `hash-max-listpack-entries` 改为 4，字段长度上限保留 64 字节，便于观察第五个字段触发转换。辅助函数 `start` 仅在启用 AOF 时指定 `--appendfsync always`。

```bash
redis-server --version | grep -q 'v=7\.2\.4 ' || exit 1
root=$(mktemp -d); sock="$root/lab.sock"
mkdir "$root/rdb" "$root/aof"
start() {
  local dir=$1 aof=$2
  local fsync_args=()
  [[ $aof == yes ]] && fsync_args=(--appendfsync always)
  redis-server --port 0 --unixsocket "$sock" --dir "$root/$dir" \
    --pidfile "$root/pid" --logfile "$root/log" --daemonize yes \
    --save '' --appendonly "$aof" ${fsync_args[@]+"${fsync_args[@]}"} \
    --hash-max-listpack-entries 4 || exit 1
  for i in {1..100}; do
    [[ $(r PING 2>/dev/null) == PONG ]] && return 0
    sleep 0.05
  done
  exit 1
}
r() { redis-cli --raw -s "$sock" "$@"; }
start rdb no
r HSET price:A17 a 79 b 79 c 79 d 79
r OBJECT ENCODING price:A17; r MEMORY USAGE price:A17 SAMPLES 0
r HSET price:A17 e 79
r OBJECT ENCODING price:A17; r MEMORY USAGE price:A17 SAMPLES 0
```

上述命令按 Redis Open Source 7.2.4 配置、源码与命令契约核对，未在本机采集实例运行输出。按该版本实现，前四个字段写入后 `OBJECT ENCODING` 应返回 `listpack`，写入第五个字段 `e` 后转换为 `hashtable`。可以用两次 `MEMORY USAGE ... SAMPLES 0` 的字节数对比这组样本，具体差值取决于值大小与分配器；`MEMORY USAGE` 计入键、值对象及其内部元数据开销（`SAMPLES 0` 会检查全部嵌套元素，只适合此类小样本，不等同于整个进程的常驻内存）[^usage]。

转为 `hashtable` 后，字典还会随写入扩容。Redis 7.2.4 用**渐进式 rehash**（progressive rehashing）在新旧桶表之间分批搬运。`rehashidx` 记录进度。普通读写可经 `_dictRehashStep` 搬运一个非空桶，步进最多探查十个空桶。单次步进的耗时仍取决于桶里的元素数[^dict]。

数据库主字典和过期字典还可以由周期性维护推进。服务器给 `dictRehashMilliseconds` 传入 1 毫秒预算，但预算在每批搬运完成后检查，并非硬期限[^dict][^server]。`OBJECT ENCODING` 看到的仍是对象头的 `hashtable` 标记[^encoding]。

后台子进程运行时，`updateDictResizePolicy()` 让父进程使用 `DICT_RESIZE_AVOID`，减少重排桶数组带来的写时复制。若负载因子越过 `dict_force_resize_ratio`，仍可扩容。Redis 7.2.4 中这个系数是 5[^dict][^server]。

## 事件循环、管道与 I/O 线程边界

弄清单个键在内存里如何排布后，下一步要看成千上万条针对这些键的命令是怎样穿过网络套接字、排进主线程执行并落到输出缓冲的。

### ae 事件循环、beforeSleep 与单线程执行

Redis 服务端通过自研的**事件循环**（ae event loop，`src/ae.c`）驱动所有网络交互与周期维护，在编译期按操作系统自动选用底层多路复用机制：Linux 使用 `epoll`（`ae_epoll.c`），BSD 与 macOS 使用 `kqueue`（`ae_kqueue.c`）[^ae]。事件循环每轮只围绕两类事件运转：一类是绑定在监听端口和客户端 socket 上的**文件事件**（file events），另一类是以 `serverCron` 为核心的**时间事件**（time events）。

在每一轮阻塞进内核多路复用等待之前，主线程都会调用 `beforeSleep()`（`src/server.c`）完成本轮收尾——把写命令追加进 `aof_buf` 的字节通过 `flushAppendOnlyFile()` 刷往 AOF、将已生成的响应缓冲写回客户端 socket，并唤醒可满足的阻塞客户端或推进集群状态[^server][^aof]。

命令执行阶段全程跑在主线程上，这彻底消除了多线程共享内存结构时的互斥锁开销——在[并发边界：命中查询也会改写状态](/posts/algorithm/lru/#并发边界命中查询也会改写状态)里，哪怕只读一次传统 LRU 缓存也要为移动链表节点加锁。但单线程串行执行也带来了**队头阻塞**（head-of-line blocking）的硬约束：一条扫描几十万个字段的 `HGETALL` 在主线程上跑到一半时，后面所有只想 `GET` 单个商品价格的短命令都只能排队等待；反之，即使命令本身在微秒内执行完毕，若慢消费者迟迟读不走大回包，响应就会在输出缓冲（`client-output-buffer-limit`）不断堆积——一次 [TCP 读取并不等于一条完整应用消息](/posts/networking/transport-tcp-udp-socket-quic/)，测量端到端往返时不能只盯着命令执行耗时看[^latency]。

### 管道（Pipelining）与 I/O 线程的版本边界

为了摊薄网络往返耗时，客户端通常采用**管道**（pipelining）：在同一条 TCP 连接上连续发送多条命令而不逐条等待回复，服务端依次执行后把回复成批回传，从而把多次 RTT 压缩进少数几趟往返[^pipeline]。但管道解决的是网络往返而不是并发隔离——管道不提供跨客户端的原子性，来自两个连接的管道批次在服务端事件循环中仍会按到达与就绪次序交错执行[^pipeline]。下文观测脚本特意传入 `redis-benchmark -P 1`，正是为了关闭客户端命令打包，把压测节拍固定在单条命令一次往返上，防止管道批处理掩盖单个写入在快照期间的延迟抖动[^bench]。

当高并发连接和超大负载使 socket 读写与协议解析挤满单核时，就需要看清 **I/O 线程**（I/O threads）在不同 Redis 大版本之间的架构边界：

- Redis 6.0 至 7.x（含本文基准 7.2.4）：`io-threads` 默认值为 `1`，即全部网络与命令都在主线程完成。把 `io-threads` 设为大于 `1` 且 `io-threads-do-reads` 保持默认 `no` 时，副线程仅分担回复写回与套接字写入，请求读取与协议解析仍留在主线程；即便将 `io-threads-do-reads` 设为 `yes` 让副线程参与读和解析，命令执行本身依然严格停留在单主线程，而且该版本系列中的多线程 I/O 不支持 TLS 加密连接[^conf]。
- Redis 8.0：彻底重构为事件驱动的**异步多线程 I/O**（async multi-threaded I/O）架构，主线程把客户端分派给各 I/O 线程并行处理 socket 读取、命令解析、回复写回以及 TLS 加解密流收发（废弃了单独的 `io-threads-do-reads` 开关），而核心命令执行与键值修改依然保持单线程串行，守住无锁原子性[^redis8]。

```mermaid title="单线程执行与后台持久化路径" description="主线程通过 ae 事件循环接纳请求、串行执行命令并在 beforeSleep 冲刷回复与 AOF 缓冲；BGSAVE 通过 fork 派生子进程，最初与父进程共享只读物理页，父进程后续写入才触发私有页复制。"
flowchart TB
 client["客户端 socket"] --> loop["主线程 ae 事件循环<br/>收发事件与 beforeSleep"]
 loop --> exec["主线程串行执行命令<br/>生成回复并写入 aof_buf"]
 exec --> loop
 exec -->|BGSAVE 触发 fork| shared["fork 共享只读物理页"]
 shared --> child["后台子进程<br/>读取快照写 RDB"]
 shared -->|父进程继续写入| cow["父进程写入触发<br/>私有页复制（COW）"]
 child --> disk["磁盘 I/O 带宽"]
 class client,loop,child actor
 class exec state
 class shared,disk resource
 class cow risk
```

## 持久化、fork 写时复制与复制缓冲基础

单线程执行守住了内存状态的无锁一致性，但只要开启落盘持久化或接出从节点，物理页与磁盘带宽就会立刻成为后台子进程和主线程争夺的公共资源。

<span id="对照实验后台保存期间的写延迟"></span>

### 实验：并发写入与 BGSAVE 的 COW 观测

沿用前面启动在私有 Unix socket 上的测试实例，下面在持续写入负载中插入一次 `BGSAVE`。先预热键空间，然后用同样的参数跑两轮覆盖写。对照轮独立运行，实验轮与后台保存重叠。需要填充足够大的键空间（如果测试机磁盘极快导致约 40 MiB 的样本几十毫秒内写完、20 次采样全部落在保存完成之后，可以适当调大 `-n`、`-d` 或键空间规模，确保采到 `rdb_bgsave_in_progress:1` 与写入并发重叠的窗口），随后在相同键空间执行并发覆盖写并采集内存、`stats` 与持久化指标。这里同时查询 `INFO stats`，因为 `latest_fork_usec` 指标位于 `stats` 段而不是 `persistence` 或 `memory` 段[^info]。

```bash
writes() { redis-benchmark -s "$sock" -t set -n 100000 -r 20000 -d 2048 -c 8 -P 1 --csv; }
writes >/dev/null  # Warm up the key space before measuring either run.
writes            # Baseline without a background save.
writes & load=$!
[[ $(r BGSAVE) == "Background saving started" ]] || { wait "$load"; exit 1; }
for i in {1..20}; do
  date +%s.%N
  r INFO memory | grep -E '^used_memory(_rss)?:'
  r INFO stats | grep -E '^latest_fork_usec:'
  r INFO persistence | grep -E '^(rdb_bgsave_in_progress|current_cow_size|rdb_last_cow_size|rdb_last_bgsave_status):'
  sleep 0.05
done
wait "$load"
```

上述命令按 Redis Open Source 7.2.4 配置、源码与命令契约核对，未在本机采集实例运行输出。判读采样时要把四个机制放在一起看：

- **页表复制停顿**：`fork` 调用本身会同步阻塞父进程复制虚拟内存页表，耗时记录在 `INFO stats` 的 `latest_fork_usec` 中；实例内存越大、页表项越多，主线程这次暂停越明显[^info][^latency]。
- **COW 与透明大页放大**：`fork` 之后父子最初共享只读物理页，父进程改写旧页才会触发**写时复制**（copy-on-write，COW）。既不能把父子 RSS 直接相加当成独占内存，也要注意若 Linux 开启了**透明大页**（Transparent Huge Pages，THP），物理页粒度从 4 KiB 变成 2 MiB，哪怕父进程只改动几个字节，内核也必须复制整块 2 MiB 大页，从而急剧放大 COW 内存峰值与缺页停顿[^latency]。`current_cow_size` 是子进程运行期间的实时观测值，保存完成后对照 `rdb_last_cow_size` 与写延迟分位数一起核对。
- **只读流量隔离**：平时读命令（如 `GET`）也会顺带更新对象头里的 `robj->lru` 时钟或 LFU 访问频率，如果保存期间仍照常改写对象头，纯读热点也会把整库物理页写穿。Redis 在 `src/db.c` 的 `lookupKey` 中检查 `hasActiveChildProcess()`，只要存在后台保存或重写子进程就冻结读取路径上的 `lru`/LFU 更新，保住共享只读页[^db]。
- **对照变量**：预热后的两轮覆盖写采用相同参数，但随机写入的键和触及的页可能不同。重复对照并记录命令数、数据集大小和后台保存时间，再判断延迟差是否稳定。如果样本全部出现 `rdb_bgsave_in_progress:0`，说明未能采样到并发重叠区间，不应报告 COW 峰值或断言 COW 为零[^info][^persist]。

### RDB、AOF 多部分文件与重启恢复实验

**快照**（RDB）保存某一时间点的数据截面，`BGSAVE` 应答 `Background saving started` 只证明派生成功，必须核实 `rdb_last_bgsave_status:ok` 才算完成。**追加日志**（AOF）按命令顺序记录写操作，`appendfsync` 的三档策略划定了不同的延迟与丢数边界[^persist][^aof]：

- `always`：每轮事件循环在 `beforeSleep()` 中通过 `flushAppendOnlyFile()` 将 `aof_buf` 写入文件并同步调用 `fsync()`，同一批到达的写请求共享一次组提交（group commit），最安全但吞吐直接受限于磁盘单次刷盘延迟。
- `everysec`：主线程写进页缓存后，由后台 I/O 线程 `BIO_AOF_FSYNC` 每秒异步执行一次 `fsync()`。当磁盘繁忙导致前一次后台 `fsync` 尚未结束时，主线程为防止 `write(2)` 在内核层被拖住，会允许最多 2 秒的延迟窗口暂缓推送新缓冲；超过 2 秒后 `write` 仍会继续并可能阻塞主循环以防内存积压失控[^aof][^persist]。
- `no`：只调 `write()`，何时刷盘全交由操作系统脏页回写策略调度。

自 Redis 7.0 起，Redis 引入**多部分 AOF**（Multi-Part AOF）取代旧版单一巨型日志：在目录内通过 `appendonly.aof.manifest` 清单协调 `base` 全量基线文件、`incr` 增量命令文件与等待清理的 `history` 旧文件。触发重写时，主进程直接启用新的 `incr` 文件承接写入，子进程独立生成新 `base`，免除了旧版依靠 `aof_rewrite_buf` 带来的额外内存翻倍与收尾阻塞[^persist]。此外，自 Redis 5.0 起默认开启 `aof-use-rdb-preamble yes`，重写基线以 RDB 二进制格式保存（`*.base.rdb`），兼顾快速加载与秒级增量精度；RDB 与 AOF 同时启用时，正常重启优先加载 AOF 恢复状态[^conf][^persist]。

等刚才的后台保存结束且 `rdb_last_bgsave_status:ok` 后，用一次显式 `SAVE` 划定快照边界，再通过 `SHUTDOWN NOSAVE` 关闭私有实例（不额外生成关机 RDB）。两组分别使用独立的 `$root/rdb` 与 `$root/aof` 目录，防止误加载旧文件：

```bash
r SET card:A17 v1
r SAVE
r SET card:A17 v2
r SHUTDOWN NOSAVE
start rdb no
r GET card:A17
r SHUTDOWN NOSAVE
start aof yes
r SET card:A17 v1
r SET card:A17 v2
r SHUTDOWN NOSAVE
start aof yes
r GET card:A17
r SHUTDOWN NOSAVE
```

按 Redis Open Source 7.2.4 的配置与命令契约核对（未在本机采集实例运行输出），两次 `GET card:A17` 的结果分别应为 `v1` 和 `v2`：前者源于最后一份显式 RDB 快照，后者重放了多部分 AOF 记录的最后一次调价。需要说明的是，这只是受控关闭下的重启验证，不能等同于掉电或磁盘坏块测试；实验完成后删掉 `root` 指向的临时目录即可。

即便节点重启成功保住了数据，持久化依然只回答“节点记得什么”。键上的绝对过期时间同样被写入 RDB/AOF，加载后某条商品能否被读到，仍受[条目生命周期与 TTL 过期机制](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)与 `maxmemory` 策略制约；另一方面，恢复出 `v1` 也并不代表这个价格今天仍然有效，重开流量前必须追平[版本水位](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)，并核查源站是否扛得住未恢复键的冷启动回源。

### 复制缓冲与 PSYNC2 的单机内存代价

当单节点进一步向外接出副本做读写扩展或高可用冗余时，复制机制本身也要从同一台主机的内存与 `fork` 预算里分走份额：

- **复制积压缓冲**（replication backlog）保留最近发送的复制流。Redis 7.2.4 由 `repl-backlog-size` 设置目标保留量，默认 1 MiB。副本请求的偏移量仍在保留区间内、复制 ID 也匹配时，就可以增量续传。增大保留量可以覆盖更长的掉线时间，同时会增加进程内存开销[^conf][^repl][^repl-source]。
- **副本输出缓冲限制**：Redis 7.2.4 将复制流保存为一系列共享块，积压缓冲与各副本连接记录各自的读取位置。副本读取过慢会让它引用的块延后释放，但不会为每个副本完整复制这些块。`client-output-buffer-limit replica` 默认的硬上限是 256 MiB，软上限是连续 60 秒超过 64 MiB。触发任一限制时，主节点可以断开副本[^conf][^repl-source]。
- **部分重同步**（partial resynchronization，PSYNC2）：新主节点保存当前复制 ID `replid`，也保存上一任主节点的 `replid2` 和历史有效偏移 `second_repl_offset`。恢复连接的一方只有在复制 ID 与偏移都能衔接、所需字节仍在缓冲中时，才能续传。否则需要全量同步[^repl][^repl-source]。

## 总结

- Redis 五类逻辑数据结构由底层编码按阈值兑现：64 位下不超过 44 字节的 String 走连续分配的 `embstr`，Hash、Set 与 Sorted Set 在配置阈值内优先用紧凑 `listpack`（或全整数 `intset`）省下指针与桶表开销，且一旦越界升级便不会因后续删除操作降级退回。
- 字典扩容分批迁移桶。父进程在存在持久化子进程时减少常规扩容和迁移，从而少复制一部分共享页。
- `ae` 事件循环（Linux `epoll` / BSD `kqueue`）与 `beforeSleep()` 让单线程执行免除了数据结构锁竞争，也使短命令容易受大键遍历或慢消费者输出积压阻塞；管道只摊平 RTT 而不提供跨客户端原子性，I/O 线程则在 Redis 6.0–7.x（默认只分担写且不支持 TLS）与 Redis 8.0（重构异步读写并支持 TLS）之间划出明确的版本分界。
- `BGSAVE` 和 AOF 重写都可能增加 `fork` 停顿与写时复制开销。用 `latest_fork_usec` 和 COW 指标对照观测，再根据刷盘模式和复制积压判断恢复边界。

单台 Redis 的内存装量、单核执行上限和单点停机风险总有边界。当商品键数量突破单机容量或主节点意外离线时，路由表该如何演化、热槽如何在不中断服务的前提下跨节点迁移、切换瞬间又会丢失多少尚未复制到副本的写入——下一篇[《缓存系统（六）：分片路由、集群迁移与高可用》](/posts/caching-systems/distributed-caching-sharding-ha/)继续追踪 A17 的分布式路径。

## 延伸阅读

- [Redis Open Source 7.2.4 `redis.conf`](https://github.com/redis/redis/blob/7.2.4/redis.conf)——按原文对照全部编码阈值、I/O 线程开关、Multi-Part AOF 选项与复制缓冲默认参数
- [Diagnosing latency issues](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)——系统排查慢命令、网络往返、`fork` 停顿、THP 大页与 AOF `fsync` 阻塞的官方诊断指南

[^lrange]: [Redis `LRANGE`](https://redis.io/docs/latest/commands/lrange/)——说明按零基起止索引顺序读取列表区间元素的契约。
[^ltrim]: [Redis `LTRIM`](https://redis.io/docs/latest/commands/ltrim/)——说明将列表裁剪至指定下标窗口以控制留存长度的语义。
[^zrange]: [Redis `ZRANGE`](https://redis.io/docs/latest/commands/zrange/)——说明按分数排序、`REV` 逆序及分数相同时按成员字节字典序决胜的规则。
[^encoding]: [Redis `OBJECT ENCODING`](https://redis.io/docs/latest/commands/object-encoding/)——列出逻辑数据类型对应的底层内部表示并说明其查看的是 `o->encoding` 状态。
[^obj]: [Redis 7.2.4 `src/object.c`](https://github.com/redis/redis/blob/7.2.4/src/object.c)——定义 `OBJ_ENCODING_EMBSTR_SIZE_LIMIT` 为 `44` 字节的连续分配边界。
[^memopt]: [Redis Memory optimization](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/)——解释 `embstr`、`listpack`（取代 `ziplist`）、`intset` 等紧凑编码的阈值权衡与不可逆转换行为。
[^conf]: [Redis 7.2.4 `redis.conf`](https://github.com/redis/redis/blob/7.2.4/redis.conf)——核对 `hash`/`set`/`zset` 的 `listpack` 默认阈值、`io-threads` 与 `io-threads-do-reads` 限制、`aof-use-rdb-preamble yes` 以及复制缓冲配置。
[^usage]: [Redis `MEMORY USAGE`](https://redis.io/docs/latest/commands/memory-usage/)——定义单键及其元数据内存计量与 `SAMPLES` 抽样语义。
[^dict]: [Redis 7.2.4 `src/dict.c`](https://github.com/redis/redis/blob/7.2.4/src/dict.c)——实现双哈希表渐进式 rehash（`_dictRehashStep`、`dictRehashMilliseconds`）以及 `dict_can_resize` / `dict_force_resize_ratio = 5` 策略。
[^server]: [Redis 7.2.4 `src/server.c`](https://github.com/redis/redis/blob/7.2.4/src/server.c)——定义 `beforeSleep()`、`serverCron`、`hasActiveChildProcess()` 及调用 `updateDictResizePolicy()` 协调子进程期间字典扩容的逻辑。
[^ae]: [Redis 7.2.4 `src/ae.c`](https://github.com/redis/redis/blob/7.2.4/src/ae.c)——实现事件循环抽象及按平台选用 `epoll`/`kqueue` 多路复用后端。
[^aof]: [Redis 7.2.4 `src/aof.c`](https://github.com/redis/redis/blob/7.2.4/src/aof.c)——实现 `flushAppendOnlyFile()`、`everysec` 模式下 `BIO_AOF_FSYNC` 异步刷盘及最多 2 秒的阻塞容忍窗口。
[^db]: [Redis 7.2.4 `src/db.c`](https://github.com/redis/redis/blob/7.2.4/src/db.c)——实现 `lookupKey` 读取路径，并在 `hasActiveChildProcess()` 为真时跳过 `robj->lru` / LFU 更新以抑制只读流量引发的 COW。
[^latency]: [Redis Diagnosing latency issues](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)——区分慢命令队头阻塞、慢消费者输出积压、`fork` 停顿与 Linux 透明大页 2 MiB 放大问题。
[^pipeline]: [Redis Pipelining](https://redis.io/docs/latest/develop/using-commands/pipelining/)——说明管道批处理如何摊薄网络 RTT，及其不提供跨客户端原子隔离的边界。
[^bench]: [Redis How fast is Redis?](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/benchmarks/)——说明 `redis-benchmark` 中并发连接、`-P` 管道深度对测量单请求与批量吞吐的影响。
[^redis8]: [Redis What's new in Redis 8](https://redis.io/docs/latest/develop/whats-new/)——说明 Redis 8.0 重构事件驱动异步多线程 I/O（含 TLS 连接）同时保持命令执行单线程的架构演进。
[^info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/)——定义 `memory`、`stats`（含 `latest_fork_usec`）与 `persistence`（含 `current_cow_size`、`rdb_last_cow_size`）下各指标的所属分段。
[^persist]: [Redis Persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)——说明 RDB 快照、AOF `appendfsync` 三档模式、Redis 7.0 多部分 AOF 清单结构与双开时的启动加载优先级。
[^repl]: [Redis Replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)——说明复制 ID、偏移量与部分重同步的条件。
[^repl-source]: [Redis 7.2.4 `src/replication.c`](https://github.com/redis/redis/blob/7.2.4/src/replication.c)——`feedReplicationBuffer` 为积压缓冲和副本共用复制块，记录各方引用的位置。
