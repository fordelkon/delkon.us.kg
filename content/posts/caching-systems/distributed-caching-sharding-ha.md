---
title: "缓存系统（六）：分片路由、集群迁移与高可用"
description: "用六节点 Redis 7.2.4 实验观察迁槽重定向和主节点停机，区分路由变化、缓存缺失与复制落后。"
publishDate: "2027-01-22T12:00:00+08:00"
tags: [caching, networking, database]
---

缓存扩容多了一台机器，数据库读量却升了。旧节点还在线，旧值也没有到期。先追踪同一次 `GET card:A17`：客户端现在把请求发给谁？那台机器已经有这个键了吗？

[单机 Redis](/posts/caching-systems/redis-internals-event-loop-persistence/)的执行和复制路径延伸到多节点后，要分别确认路由、数据位置与复制进度。下文先用六节点集群跟踪迁槽，再观察主节点停止后，客户端重定向到哪里以及能读到哪个版本。

## 分片拓扑演进：客户端哈希环、代理层与 Cluster 槽表

要找到商品键，客户端可以自己计算节点，也可以让代理转发，或者查询集群维护的槽表。三种方式的差别在于谁管理映射、成员变化时哪些键要搬迁。

### 客户端一致性哈希与代理路由

若用 `hash(key) % N` 选择编号从 0 开始的节点，节点数由 3 变 4，原节点编号不变，均匀哈希下约 75% 的键会改派。把哈希值按 12 个余数分组，只有 0、1、2 三组在两次取模后得到相同编号。

**一致性哈希**（consistent hashing）把键与节点放在环上，键属于顺时针遇到的第一个节点。假设原有 A、B、C 分别位于 10、40、80，在 55 插入 D：位置 40 的键仍归 B，41 和 55 从 C 移到 D，56 仍归 C；超过 80 的键绕回 A。整个环只改变了 $(40,55]$ 这一个区间。原有 $N$ 台等权机器时，若键和节点位置均匀独立，新增一台的预期份额为 $1/(N+1)$；实际份额随区间长度而变。每台机器取多个**虚拟节点**（virtual nodes）可平滑这种差异。单个热键仍只归一台机器[^ring]。

环只给出归属。若新节点是空缓存，被改派的键需要迁移、预热或在首次读取时回源。两个应用进程若使用不同版本的成员表，还会把同一键暂时读写到不同机器。把路由收进代理，可减少应用各自维护成员表的工作；代价是多一跳网络，各代理实例也要收敛到同一份映射。副本切换和跨键操作能提供哪些保证，要看代理与后端支持的协议。

### Redis Cluster 的 16384 槽与哈希标签

Redis Cluster 将键空间划成 16,384 个哈希槽，由客户端缓存槽到主节点的映射。迁移会改变槽归哪个主节点，键本身的槽号保持固定[^spec]。

Redis 7.2.4 的集群消息头用位图表示负责的槽，16,384 位占 2 KiB。迁槽时只要更新槽与节点的映射，客户端无需为每个键保存一份地址[^spec][^header]。

Redis Cluster 对键名字节计算 `CRC16/XMODEM`，再对 16,384 取模。若第一个 `{` 与它之后的第一个 `}` 之间有非空内容，就只对这段内容求哈希；开头的一对花括号为空，后面即使还有标签也按整键计算。**哈希标签**（hash tag）因此能让 `card:{A17}` 和 `price:{A17}` 稳定地落在同一槽，供 `MGET` 一起读取。不同槽即使恰好由同一个主节点负责，`MGET` 仍会被拒绝[^spec]。

可在任意集群节点查询 `CLUSTER KEYSLOT card:{A17}` 和 `CLUSTER KEYSLOT price:{A17}`，结果均为 6797；`card:{B09}` 的结果是 4386。标签的粒度也决定了可迁移的最小业务单元。把整家店铺共用一个标签，会使它的流量集中到一个槽；只有确需联合操作的键才值得同槽。另见[热键流量与回源预算](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#热键流量与回源预算用尽后的兜底)。

<span id="在六节点实验里分清-moved-与-ask"></span>

## 在线扩缩容与六节点实验：分清 MOVED 与 ASK

拓扑稳定时，客户端可以按照本地的槽表直接找到主节点。**在线迁槽**（live resharding）期间，一批槽正从主节点 A 迁向 B，路由还可能指向原节点，键却已经迁走。

实验使用独立、初始为空的 Redis Open Source 7.2.4 Cluster，三个主节点各带一个副本。连接任意节点执行 `CLUSTER INFO`，确认 `cluster_state:ok`；用 `CLUSTER NODES` 找出槽 6797 的所有者 A、另一个主节点 B、第三个主节点 C，以及 A、B 的节点 ID。以下是命令会话，`A>` 等前缀表示在哪个节点输入；用实际 ID 替换 `<A-ID>` 和 `<B-ID>`。客户端先关闭自动重定向，以便读到原始回复[^nodes][^move]。

本文复现时使用同一隔离网络中的六个实例，客户端端口为 7100–7105，集群总线为 17100–17105，`cluster-node-timeout` 设为 1500 ms，关闭 AOF 和周期性 RDB。每个节点启用 `cluster-enabled yes`，使用独立数据目录；等六个节点各自响应 `PING` 后，用以下命令分配槽与副本。已具备相同拓扑的空测试集群可直接从会话开始。节点分开部署时，`MIGRATE` 中的目标地址必须能从 A 到达[^spec]。

```text
redis-cli --cluster create 127.0.0.1:7100 127.0.0.1:7101 127.0.0.1:7102 127.0.0.1:7103 127.0.0.1:7104 127.0.0.1:7105 --cluster-replicas 1 --cluster-yes
```

本次 A 在 7101，B 在 7102，C 在 7100。先在 A 放入两个同槽键。跨槽读取返回 `CROSSSLOT`；迁移标记设置后，仍留在 A 的键可以照常读取。

```text
A> MGET card:{A17} card:{B09}
CROSSSLOT Keys in request don't hash to the same slot
A> MSET card:{A17} v1 price:{A17} 42
OK
B> CLUSTER SETSLOT 6797 IMPORTING <A-ID>
OK
A> CLUSTER SETSLOT 6797 MIGRATING <B-ID>
OK
A> GET card:{A17}
v1
```

只搬商品卡片，让价格仍留在 A。在 A 请求已搬走的单键得到 `ASK`；客户端在 B 的**同一连接**依次发送 `ASKING` 和 `GET`，只放行下一条命令。此时向 A 一次读取这两个键，会得到 `TRYAGAIN`。使用客户端时应设置有界重试，保留错误类型[^move]。

```text
A> MIGRATE 127.0.0.1 7102 "" 0 2000 KEYS card:{A17}
OK
A> GET card:{A17}
ASK 6797 127.0.0.1:7102
B> ASKING
OK
B> GET card:{A17}
v1
A> MGET card:{A17} price:{A17}
TRYAGAIN Multiple keys request during rehashing of slot
```

再将价格搬到 B。实验只有这两个键；确认旧主上该槽已空后，依次在目标、源、第三个主节点确认归属。现在按旧路由访问 A，得到的 `MOVED` 可以用来更新槽映射。若 `MIGRATE` 报 `IOERR`，源与目标都可能留有该键；应检查两端状态、解决重复后再交割[^move][^migrate]。

```text
A> MIGRATE 127.0.0.1 7102 "" 0 2000 KEYS price:{A17}
OK
A> CLUSTER COUNTKEYSINSLOT 6797
0
B> CLUSTER SETSLOT 6797 NODE <B-ID>
OK
A> CLUSTER SETSLOT 6797 NODE <B-ID>
OK
C> CLUSTER SETSLOT 6797 NODE <B-ID>
OK
A> GET card:{A17}
MOVED 6797 127.0.0.1:7102
```

## 高可用、脑裂与异步复制窗口

前面的迁槽依赖 A、B 都能回应。若主节点失联，谁能接管它的槽以及能保留哪一笔写入，要分别检查故障检测、选举资格和复制进度。

### Sentinel 与 Cluster 的故障检测与选举门槛

对于非分片的主从复制组，高可用由外部 Redis Sentinel 协同完成：它负责监控实例、触发切主并向客户端通告最新主节点地址，但不维护 `16,384` 槽表，也不替一组主节点分片[^sentinel]。Sentinel 把故障判断拆成两个层级：

- **主观下线**（subjectively down，SDOWN）：单个 Sentinel 超过 `down-after-milliseconds` 未收到目标节点对心跳的正常回复时做出的本地判定。
- **客观下线**（objectively down，ODOWN）：只适用于主节点，必须有至少 `quorum` 个 Sentinel 相互印证该主节点不可达后才能升级为 `ODOWN`[^sentinel]。

对监控同一主节点的 $N$ 个已知 Sentinel，领头者执行自动故障转移至少要取得 $\max(\text{quorum},\lfloor N/2\rfloor+1)$ 票。5 个 Sentinel 配置 `quorum=2` 时，两票可判定 `ODOWN`，至少三票能授权切换；若配置为 4，则需要四票[^sentinel]。客户端建连或重连时应向 Sentinel 查询主地址，再向该实例发送 `ROLE` 检查其当前角色。被隔离的旧主仍可能自报 `master`，角色检查本身无法阻止它继续收写[^client]。

在 Redis Cluster 中，多个主节点通过集群总线确认失联节点进入 `FAIL`。副本要想升主，仍需获得负责槽位的主节点中的多数票[^spec]。

自动选举时，Redis 7.2.4 还会估计副本与旧主失去联系的时长。当这段时间超过一个 `cluster-node-timeout`，源码先从中扣除一个节点超时，再与“复制心跳间隔加上 `cluster-node-timeout` 乘以 `cluster-replica-validity-factor`”比较。系数越小，容忍的通信中断越短；设为零时跳过这一项检查。若无合格副本，受影响的槽无法恢复，默认的完整槽覆盖要求还可能影响其他槽的服务[^cluster-conf]。

### 脑裂窗口、min-replicas-to-write 与 WAIT / WAITAOF

Cluster 中，失去多数主节点联系的少数派在越过节点超时后会停止接受写入；在检测生效之前，旧主可能已经应答过一些尚未复制的写入。Sentinel 本身不能令隔离旧主立即停写，旧客户端甚至可能在多数派已切主后继续向它写入。网络恢复后以接管者的复制历史为准，只有旧分支独有的写入面临丢失[^spec][^sentinel]。

`min-replicas-to-write` 和 `min-replicas-max-lag` 检查的是近期发来 ACK 的在线副本数量。数量不足时主节点拒绝写入，返回 `NOREPLICAS`。如果旧主身边还有足够副本，它仍能继续写；即使门槛满足，也没有指定哪一个副本必须确认当前写入。由此不能给出严格的丢写时长上限[^repl]。

如果调用方关心刚写的这一笔，在**写入所用的连接**执行以下命令，并检查返回值：

| 命令 | 等待什么 | 如何判读 |
| --- | --- | --- |
| `WAIT 1 5000` | 副本确认的复制偏移达到此前写入位置 | 返回确认副本数；超时可能为 0 |
| `WAITAOF 1 1 5000` | 本机及一个副本将此前写入的 AOF 刷盘 | Redis 7.2 起提供；检查返回的本地计数和副本计数，要求参与刷盘的节点开启 AOF |

这两条命令的超时单位是毫秒。未达目标不会撤销先前已执行的写入；达到目标也不能指定故障转移最终选中哪个副本[^wait][^waitaof]。接管后，重连副本与新主的复制历史匹配，且缺口仍在积压缓冲区内，才可部分重同步。否则要传输全量快照，需预留带宽与生成快照时的内存。详见[复制积压区与写时复制](/posts/caching-systems/redis-internals-event-loop-persistence/#持久化fork-写时复制与复制缓冲基础)[^repl]。

### 实验：观察主节点停机后的重定向与丢写窗口

沿用上面的测试集群。确认 B 在 `INFO replication` 中有一个在线副本，在同一会话建立基线；`WAIT` 只有返回 1 才继续。随后写入 `v2`，收到普通 `OK` 即停止 B。`NOW` 跳过关机前等待副本追赶的步骤，`NOSAVE` 跳过关机时的 RDB 快照[^shutdown][^wait]。

```text
B> SET card:{A17} v1
OK
B> WAIT 1 5000
1
B> SET card:{A17} v2
OK
B> SHUTDOWN NOSAVE NOW
```

从仍在运行的 C 连接集群，用支持重定向的客户端（如 `redis-cli -c -p 7100`）重复读取 `GET card:{A17}`，并用 `CLUSTER NODES` 核实新所有者。本次在停机后先看到连接 7102 被拒，随后 7103 从副本升为主节点，读到了 `v2`。连不上应计入缓存错误；若切换后只读到 `v1`，则是一次命中旧版本。两者都与健康节点返回空回复的真正缺失不同。

把两次写入的确认范围放在一起看。`WAIT` 的那一行发生在写 `v2` 之前，最后一个 `OK` 来自旧主 B。

```mermaid title="旧主确认 v2 后，接管副本会返回哪个版本" description="WAIT 返回 1 时，唯一的副本已确认 v1。随后的 v2 只等到旧主应答。若 v2 及时复制，接管后读到 v2；若复制流中断得更早，接管后仍只读到 v1。"
flowchart TB
  ack["副本已确认 v1"] -->|写 v2 得到 OK| stop["旧主 B 停机"]
  stop -->|已复制 v2| fresh["读到 v2<br/>本次实测"]
  stop -->|尚未复制| stale["读到 v1<br/>可能结果"]
  class ack state
  class fresh result
  class stale risk
```

这次操作没有控制复制流抵达的时刻，因此不能由此测出丢写概率或跨机故障时的恢复耗时。实验结束后关闭其余五个测试实例，并丢弃这组测试数据。

## 故障恢复边界：算清切流后的回源放大

迁槽和切主最终都要落回到源站数据库的承压边界上。假设一个分片平时承接 3,000 次商品读/秒，缓存命中率 98%，平常只有 60 次/秒打到数据库。一旦该分片在切主窗口或故障中彻底不可读，应用若无条件绕过缓存直接放行，数据库瞬间新增的是 2,940 次/秒（合计上界 3,000 次/秒），而不是正常时期的 60 次/秒。

上述估算假设总读速率不变，每次读取只查一个键，且旁路后每次只查库一次。在线迁槽不一定制造冷键，副本接管也可能保留整个工作集。应用应分别记下有效命中、真缺失、错误和实际回源，再按[数据库回源预算](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#热键流量与回源预算用尽后的兜底)决定哪些请求可以查库。下一篇用这些计数诊断[命中率持平而尾延迟升高](/posts/caching-systems/caching-observability-benchmarking-troubleshooting/)的情况。

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版第 5、6 章）——系统比较异步主从复制下的丢写与脑裂风险，以及哈希分区和热点倾斜的处理边界
- [Scale with Redis Cluster](https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/)——对照官方集群创建、端口总线规划与在线扩缩容操作清单

[^ring]: Karger 等，[Consistent Hashing and Random Trees](https://people.csail.mit.edu/karger/Papers/web.pdf)，说明成员变动时只需重新映射部分对象的一致性哈希方法。
[^spec]: Redis，[Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)，定义 16,384 哈希槽、CRC16 与哈希标签规则、`MOVED` 重定向及多数主节点投票。
[^nodes]: Redis，[CLUSTER NODES](https://redis.io/docs/latest/commands/cluster-nodes/)，定义集群节点角色、槽位覆盖与拓扑状态输出格式。
[^move]: Redis，[CLUSTER SETSLOT](https://redis.io/docs/latest/commands/cluster-setslot/)，说明 `IMPORTING`、`MIGRATING`、`ASK`/`ASKING` 一次性跳转、`TRYAGAIN` 同槽多键分裂重试及 `NODE` 最终归属变更语义。
[^migrate]: Redis，[MIGRATE](https://redis.io/docs/latest/commands/migrate/)，说明键迁移流程以及 `IOERR` 时两端可能同时保留数据的边界。
[^sentinel]: Redis，[High availability with Redis Sentinel](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/)，定义 `SDOWN`/`ODOWN` 状态转换、`quorum` 与 Sentinel 多数派选举授权的区别，以及 `+switch-master` 事件与 `ROLE` 状态发现。
[^repl]: Redis，[Replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)，说明 `min-replicas-to-write` / `min-replicas-max-lag` 的 `NOREPLICAS` 保护、`PSYNC2` 部分重同步条件以及 `WAIT` 的异步复制边界。
[^wait]: Redis，[WAIT](https://redis.io/docs/latest/commands/wait/)，明确该命令只阻塞等待指定数量副本确认收到复制流而不等待副本磁盘 `fsync`。
[^waitaof]: Redis，[WAITAOF](https://redis.io/docs/latest/commands/waitaof/)，定义自 Redis 7.2.0 起阻塞等待本地与副本完成 AOF `fsync` 落盘确认的参数与保证边界。
[^shutdown]: Redis，[SHUTDOWN](https://redis.io/docs/latest/commands/shutdown/)，区分 `NOSAVE`（跳过关机 RDB 快照）与 `NOW`（跳过等待副本同步追赶）的退出控制选项。
[^client]: Redis，[Sentinel client spec](https://redis.io/docs/latest/develop/reference/sentinel-clients/)，说明重连时的地址发现、角色复查及其局限。
[^header]: Redis 7.2.4 的 [cluster.h](https://github.com/redis/redis/blob/7.2.4/src/cluster.h) 定义 `CLUSTER_SLOTS` 及集群消息头中的 `myslots` 位图。
[^cluster-conf]: [Redis 7.2.4 配置文件](https://github.com/redis/redis/blob/7.2.4/redis.conf)与 [`clusterHandleSlaveFailover`](https://github.com/redis/redis/blob/7.2.4/src/cluster.c#L3905-L3931) 给出自动竞选时的数据年龄计算、资格检查以及槽覆盖配置。
