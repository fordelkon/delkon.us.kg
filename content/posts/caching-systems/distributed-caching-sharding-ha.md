---
title: "缓存系统（六）：分片路由、集群迁移与高可用"
description: "用六节点 Redis 7.2.4 实验观察迁槽重定向和主节点停机，区分路由变化、缓存缺失与复制落后。"
publishDate: "2027-01-22T12:00:00+08:00"
tags: [caching, networking, database, python]
---

缓存扩容多了一台机器，数据库读量却升了。旧节点还在线，旧值也没有到期。先追踪同一次 `GET card:A17`：客户端现在把请求发给谁？那台机器已经有这个键了吗？

[单机 Redis](/posts/caching-systems/redis-internals-event-loop-persistence/)的执行和复制路径延伸到多节点后，要分别确认路由、数据位置与复制进度。下文先用六节点集群跟踪迁槽，再观察主节点停止后，客户端重定向到哪里以及能读到哪个版本。

## 分片拓扑演进：客户端哈希环、代理层与 Cluster 槽表

多台缓存机器并排摆在一起，第一步必须明确“任意一个键归谁管”。从客户端直接取模、哈希环，到收拢进无状态代理，再到服务端自己管理公共槽表，每一步演化都是在通信跃点、路由一致性与运维复杂度之间重新划线。

### 客户端一致性哈希与代理路由

若每个客户端都用 `hash(key) % N` 选择节点，把节点数从 3 改为 4，均匀哈希下约有 75% 的键改变归属。客户端因此会去尚未缓存这些键的机器查询。

**一致性哈希**（consistent hashing）把节点和键放在同一个固定范围的环上，键归顺时针遇到的第一个节点[^ring]。例如把 A、B、C 放在位置 10、40、80，再在 55 加入 D。只有原属 C 的区间 $(40,55]$ 改派给 D。每台机器可挂多个**虚拟节点**（virtual node），让归属区间更均匀。理想均衡时，新增第 $N$ 台机器大约接走 $1/N$ 的键。虚拟节点仍无法把单个热键拆开[^ring]。

```python
from bisect import bisect_left

def owner(ring, point):
    places = sorted(ring)
    return ring[places[bisect_left(places, point) % len(places)]]

old = {10: 'A', 40: 'B', 80: 'C'}
new = {**old, 55: 'D'}
for point in (5, 40, 41, 55, 56, 90):
    print(point, owner(old, point), owner(new, point))
```

本地运行上面六个点位，只有 `41` 与 `55` 从 `C` 迁到 `D`，其余 `5`、`40`、`56`、`90` 原地不动。若 `D` 是刚上线的空缓存，落在这两个区间上的请求下次读取都会回源冷启动；更重要的是，纯客户端哈希环还绕不开**成员表不同步**问题——只要部分应用先看到 `D` 上线而另一些应用还只认 `A/B/C`，同一件商品的读写就会暂时劈成两套路由。哈希环只定义放置规则，不负责搬数据，也不负责保存副本。

为了消除各业务进程之间的视图分裂，许多团队改用**代理层路由**（proxy routing，如 Twemproxy 或 Envoy Redis 代理）：应用只连接无状态代理集群，由代理统一维护分片映射、健康探测与后端连接池。代价是每次请求必须多经历一跳网络转发和代理协议编解码，同时代理层也无法替后端实例执行跨节点的原子多键命令或自动副本切换。

### Redis Cluster 的 16384 槽与哈希标签

Redis Cluster 将键空间划成 16,384 个哈希槽，由客户端缓存槽到主节点的映射。迁移会改变槽归哪个主节点，键本身的槽号保持固定[^spec]。

每个节点在集群总线心跳包中附带已负责槽的位图。16,384 位占 2 KiB，若将槽扩到 65,536 个，位图就会增至 8 KiB。16,384 个槽兼顾了心跳开销和迁移粒度，设计目标覆盖约千台主节点的规模[^spec]。

在 Redis Open Source 7.2.4 中，节点对键名计算 `CRC16/XMODEM` 校验和并对 `16384` 取模得出槽号；若应用需要把同一商品的多个键（如 `card:{A17}` 与 `price:{A17}`）用 `MGET` 一起读取，可以使用**哈希标签**（hash tags）：当键名中第一个 `{` 与其后紧跟着的第一个 `}` 之间至少有 1 个字节时，Redis 只对花括号内的字节计算 CRC16；如果 `{}` 之间为空（例如 `card:{}`），则退回对整个键名计算哈希[^spec]。需要多键命令时，这个约束比“它们此刻恰巧在同一台机器”更严格——集群按槽检查多键归属，不按机器检查[^spec]。

下面用 Python 标准库独立核对槽号，输入的是标签字节（对 `card:{}` 则是整串键名）：

```python
from binascii import crc_hqx

assert [crc_hqx(tag, 0) % 16384 for tag in (b'A17', b'B09', b'card:{}')] == [6797, 4386, 763]
```

本地运行断言全部通过。哈希标签也是最容易造出**热槽倾斜**（hot-slot skew）的开关：如果图省事把整个店铺的所有商品都标为 `{shop}`，全店货品和流量就会被锁死在同一个槽里，哪怕把集群扩到几十个主节点也拆不开那一个槽。结合[热键流量与回源预算用尽后的兜底](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#热键流量与回源预算用尽后的兜底)，只把真正需要同槽原子操作的键收缩到商品粒度（`{A17}`），远比事后指望迁槽拆开一家热店更合理。

<span id="在六节点实验里分清-moved-与-ask"></span>

## 在线扩缩容与六节点实验：分清 MOVED 与 ASK

拓扑稳定时，客户端可以按照本地的槽表直接找到主节点。**在线迁槽**（live resharding）期间，一批槽正从主节点 A 迁向 B，路由还可能指向原节点，键却已经迁走。

以下脚本面向隔离的 Linux 测试环境与 Redis Open Source 7.2.4，需要回环端口 7100–7105 与集群总线端口 17100–17105 空闲，每个进程各自使用新建的临时工作目录；实验结束后清理目录即可。第一段拉起三主三从集群，核对集群状态并验证跨槽多键读取：

```bash
root=$(mktemp -d)
for p in {7100..7105}; do
  mkdir "$root/$p"
  redis-server --bind 127.0.0.1 --port "$p" --dir "$root/$p" --daemonize yes \
    --pidfile "$root/$p/pid" --logfile "$root/$p/log" --cluster-enabled yes \
    --cluster-announce-ip 127.0.0.1 --cluster-node-timeout 1500 --save '' --appendonly no
done
for p in {7100..7105}; do
  for i in {1..100}; do
    [[ $(redis-cli --raw -p "$p" PING 2>/dev/null) == PONG ]] && break
    sleep 0.1
  done
  [[ $(redis-cli --raw -p "$p" PING 2>/dev/null) == PONG ]] || { echo "Port $p not ready" >&2; exit 1; }
done
redis-cli --cluster create 127.0.0.1:{7100..7105} --cluster-replicas 1 --cluster-yes || exit 1
c() { local p=$1; shift; redis-cli --raw -h 127.0.0.1 -p "$p" "$@"; }
for i in {1..100}; do
  [[ $(c 7100 CLUSTER INFO) == *cluster_state:ok* ]] && break
  sleep 0.1
done
[[ $(c 7100 CLUSTER INFO) == *cluster_state:ok* ]] || { echo "Cluster not ready" >&2; exit 1; }
c 7100 CLUSTER NODES
c 7100 CLUSTER KEYSLOT 'card:{A17}'
c 7100 MGET 'card:{A17}' 'card:{B09}'
```

上述命令按 Redis Open Source 7.2.4 配置、源码与命令契约核对，未在本机采集实例运行输出。按契约核对，`CLUSTER NODES` 会列出三主三副本覆盖全部 16,384 个槽，而跨槽的 `MGET 'card:{A17}' 'card:{B09}'` 会直接返回 `CROSSSLOT` 错误，不是两个空值[^spec][^nodes]。

下段假设按上面建群顺序，槽 `6797` 归属端口 `7101`（记为旧主 A），`7102` 为另一主节点（记为新主 B）；若实际 `CLUSTER NODES` 给出不同映射，先替换 `a` 与 `b` 并保留 `7100` 作为第三个健康观测入口。此处刻意不传 `-c` 自动跳转标志，以看清每条重定向的原始协议回复：

```bash
a=7101; b=7102; slot=6797; key='card:{A17}'
aid=$(c "$a" CLUSTER MYID); bid=$(c "$b" CLUSTER MYID)
c "$a" SET "$key" v1
c "$b" CLUSTER SETSLOT "$slot" IMPORTING "$aid"
c "$a" CLUSTER SETSLOT "$slot" MIGRATING "$bid"
c "$a" GET "$key"
c "$a" MIGRATE 127.0.0.1 "$b" '' 0 2000 KEYS "$key"
c "$a" GET "$key"
printf 'ASKING\nGET %s\n' "$key" | redis-cli --raw -p "$b"
for p in "$b" "$a" 7100; do c "$p" CLUSTER SETSLOT "$slot" NODE "$bid"; done
c "$a" GET "$key"
```

按 Redis Open Source 7.2.4 协议契约核对（未在本机采集实例运行输出），这段迁移脚本依次区分了四种状态[^move][^migrate]：

1. **只标迁出、键还在 A 时**：向 A 读 `card:{A17}` 仍返回 `v1`——`CLUSTER SETSLOT ... MIGRATING` 只标记状态，不会自动搬走数据。
:::important[`ASK` 是一次性临时重定向，绝不能改写长期槽表]\n在槽正式交割之前，同槽里尚未迁移的其余键仍然留在旧主 A 上；若客户端误把 `ASK` 当作 `MOVED` 覆写本地长期槽表，紧接着查未搬走的键就会直接打空。客户端必须向新主 B 的同一条 TCP 连接先发 `ASKING` 再发 `GET`[^move]。\n:::

2. **键已搬走、槽未交割时的临时跳转**：通过 `MIGRATE ... KEYS` 把 `card:{A17}` 原子迁往 B 后再次请求 A，A 发现该键已不在本地，便返回 `ASK 6797 127.0.0.1:7102`。客户端向 B 的同一条 TCP 连接先发 `ASKING` 打开一次性 `IMPORTING` 放行，再发送 `GET` 才能读回 `v1`（两次分别启动 `redis-cli` 属于不同连接，无法承接 `ASKING` 标记）[^move]。
3. **同槽多键分裂重试**：若业务在迁槽期间发出同槽多键请求（如 `MGET card:{A17} price:{A17}`），恰好一个键已搬去 B、另一个键还在 A，A 既凑不齐结果也不能转走，只能返回 `TRYAGAIN`；客户端应当退避重试，不能把它翻译成缓存未命中[^move]。
4. **宣布新归属后的永久重定向**：当 `CLUSTER SETSLOT ... NODE` 正式把槽归属固定到 B 后，客户端再按旧映射访问 A 才会收到永久性的 `MOVED 6797 127.0.0.1:7102`。只有收到 `MOVED` 时，客户端才应该更新本地长期槽表并把后续该槽请求直发 B[^spec][^move]。

```mermaid title="一次迁槽，两种重试" description="迁移中旧主只为已经不在本地的键给出 ASK，不改变长期路由；完成后旧主用 MOVED 指向新主，客户端可刷新槽表。"
sequenceDiagram
 participant C as 客户端
 participant A as 旧主 A
 participant B as 新主 B
 C->>A: GET（迁移中，该键已搬走）
 A-->>C: ASK B
 C->>B: ASKING，再 GET（同一连接）
 B-->>C: v1
 C->>A: GET（槽迁移已完成）
 A-->>C: MOVED B
 C->>B: 更新路由后 GET
```

## 高可用、脑裂与异步复制窗口

在线迁槽还建立在旧主 A 与新主 B 都健康、配合交接槽权的前提之上；一旦某个主节点突然断电或被网络隔离，集群就必须在不等待旧主同意的前提下裁定失联、选出继任者，并算清这段异步复制窗口里究竟可能丢失多少已经应答 `OK` 的写。

### Sentinel 与 Cluster 的故障检测与选举门槛

对于非分片的主从复制组，高可用由外部 Redis Sentinel 协同完成：它负责监控实例、触发切主并向客户端通告最新主节点地址，但不维护 `16,384` 槽表，也不替一组主节点分片[^sentinel]。Sentinel 把故障判断拆成两个层级：

- **主观下线**（subjectively down，SDOWN）：单个 Sentinel 超过 `down-after-milliseconds` 未收到目标节点对心跳的正常回复时做出的本地判定。
- **客观下线**（objectively down，ODOWN）：只适用于主节点，必须有至少 `quorum` 个 Sentinel 相互印证该主节点不可达后才能升级为 `ODOWN`[^sentinel]。

生产配置中最常见的误区，是把 `quorum` 当成发起切换所需的全部票数：`quorum` 只决定何时确认主节点客观下线，而真正推选出领头 Sentinel 执行故障转移，还必须获得全部 Sentinel 节点严格多数（$\lfloor N/2 \rfloor + 1$）的投票授权[^sentinel]。例如部署 5 台 Sentinel 且 `quorum` 设为 2 时，被分区孤立的那 2 台 Sentinel 虽然足以标出 `ODOWN`，却拿不到 3 票多数派授权，无法擅自切主。切主完成后，Sentinel 会通过 Pub/Sub 频道广播 `+switch-master` 事件，但事件消息本身不保送达；客户端如果只在初始化时查一次地址，或者只订阅 `+switch-master` 而不做核验，仍可能向已被隔离降级的旧主写数据——建连及重连后向节点发送 `ROLE` 确认它当前确实报告 `master`，并定期向 Sentinel 对账拓扑，才能避开这类错连[^sentinel]。

在 Redis Cluster 中，多个主节点通过集群总线确认失联节点进入 `FAIL`。副本要想升主，仍需获得负责槽位的主节点中的多数票[^spec]。

Redis 7.2.4 还根据副本最近一次与旧主通信的时间判断资格。非零的 `cluster-replica-validity-factor` 越小，容忍的失联时长越短。阈值由节点超时乘以该系数，再加复制心跳间隔。设为零时不按这个条件排除副本。若没有合格副本，受影响的槽仍不可用。默认要求完整槽位覆盖的集群还可能暂停其他槽的服务[^cluster-conf]。

### 脑裂窗口、min-replicas-to-write 与 WAIT / WAITAOF

无论是 Sentinel 还是 Cluster，故障检测的超时等待期都会留出一扇**脑裂**（split-brain）窗口：假定旧主 B 被网络分区孤立在少数派一侧，在 `cluster-node-timeout` 到期或 Sentinel 完成切主之前，旧路由上的客户端依然能连上旧主 B 并收到写入 `OK`；几乎同一时刻，多数派一侧已经选出新主。等网络分区恢复，旧主 B 被迫降级为新主的副本并全量覆写自身状态，孤立窗口里被旧主确认过的所有调价随之蒸发。

收窄脑裂丢写的第一道闸门，是在主节点启用 `min-replicas-to-write` 与 `min-replicas-max-lag`：一旦在线且最近确认延迟不超过 `min-replicas-max-lag` 秒的副本数不足配置门槛，主节点会直接拒绝写命令并返回 `NOREPLICAS` 错误[^repl]。这相当于用主动放弃单机残存写入可用性为代价，把脑裂窗口封死在 `min-replicas-max-lag` 秒之内。

第二道手段是在关键写命令之后附带同步等待，但必须分辨两条命令截然不同的确认位置：

- `WAIT numreplicas timeout`（例如 `WAIT 1 5000`）：阻塞当前连接，直到先前写入的命令被至少 `numreplicas` 个副本通过 `REPLCONF ACK` 确认已收到复制流。`WAIT` 只等待副本内存接收确认，**并不等待副本将命令 `fsync` 落盘**；在极端主节点掉电或异步切主竞态下，它依然不是分布式强一致提交协议[^wait][^repl]。
- `WAITAOF numlocal numreplicas timeout`（Redis 7.2.0 起引入）：把等待门槛从副本内存推进到了持久盘面——阻塞等待本地实例（`numlocal` 取 `0` 或 `1`）和至少 `numreplicas` 个在线副本确认该笔写入已完成 AOF `fsync` 落盘后才返回（前提是相应节点开启了 AOF 持久化）[^waitaof]。

一旦新主接管、其他从节点或重连归来的旧主连入同步，便会立刻触发我们在[持久化、fork 写时复制与复制缓冲基础](/posts/caching-systems/redis-internals-event-loop-persistence/#持久化fork-写时复制与复制缓冲基础)中核对过的 `PSYNC2` 机制：新主接管时会把旧主 ID 与切主前复制偏移保存在 `replid2` 和 `second_repl_offset` 里；重连副本只要能够对上这段历史且缺口未溢出 `repl-backlog-size` 环形积压区，就能走部分重同步。反之，一旦积压溢出或历史分叉对不上，新主就会退回 `FULLRESYNC`，在接管高峰期触发一次 `fork()` 生成 RDB 快照，并同时消耗单机的写时复制页与 `client-output-buffer-limit replica` 缓冲预算[^repl]。

### 实验：观察主节点停机后的重定向与丢写窗口

在前面搭建的六节点测试集群中，确认 B（`7102`）拥有在线副本且拓扑稳定后运行本段实验。脚本先在同一条连接上写入 `v1` 并执行 `WAIT 1 5000`，确保至少一个副本收到基线 `v1`；接着只取普通 `OK` 写入 `v2`，随即向本实验的 B 发送 `SHUTDOWN NOSAVE NOW`（`NOW` 会跳过关机前等待副本追赶的步骤，即便如此也不保证每次运行都必然制造出丢写）[^shutdown][^wait]。轮询期间，小客户端用读本地文件模拟查商品库，仅在遇错或空值时回源且故意不回填缓存，以免覆盖新主上的证据：

```bash
baseline=$(printf 'SET %s v1\nWAIT 1 5000\n' "$key" | redis-cli --raw -p "$b")
printf '%s\n' "$baseline"
[[ $baseline == $'OK\n1' ]] || { echo "Replica baseline not confirmed" >&2; exit 1; }
[[ $(c "$b" SET "$key" v2) == OK ]] || { echo "Primary did not confirm v2" >&2; exit 1; }
c "$b" SHUTDOWN NOSAVE NOW
printf 'v2\n' > "$root/origin-price"
hits=0; misses=0; errors=0; origins=0
for i in {1..40}; do
  reply=$(redis-cli --raw -c -p 7100 GET "$key" 2>&1); rc=$?
  case "$rc:$reply" in
    0:v1|0:v2) ((hits+=1));;
    0:) ((misses+=1));;
    *) ((errors+=1));;
  esac
  case "$rc:$reply" in 0:v1|0:v2) ;; *) read -r price < "$root/origin-price"; ((origins+=1));; esac
  printf '%s reply=%q hits=%d misses=%d errors=%d origins=%d\n' "$i" "$reply" "$hits" "$misses" "$errors" "$origins"
  sleep 0.2
done
c 7100 CLUSTER NODES
redis-cli --raw -c -p 7100 GET "$key"
```

上述命令按 Redis Open Source 7.2.4 配置、源码与命令契约核对，未在本机采集实例运行输出。判读脚本计数时要注意 `redis-cli` 的退出码规则：默认不带 `-e` 参数时，只要 TCP 连接能够建立，即便服务端返回 `-CLUSTERDOWN` 或 `-TRYAGAIN` 等 Redis 错误，进程退出码 `$rc` 依然为 `0`（只在连接失败等系统错误时返回非零）；加上 `-e` 参数才会让 Redis 协议错误回复也使 `redis-cli` 以 `1` 退出[^cli]。正因如此，脚本在 `case "$rc:$reply"` 中把 `0:v1|0:v2`（命中）、`0:`（空串真缺失）和 `*)`（连接失败或 `-CLUSTERDOWN` 等错误输出）三路分开统计，避免把切主短暂不可用混作缓存缺失；而切主后读到 `v1` 属于命中落后旧值，不是 miss。

对照结束后的 `CLUSTER NODES`（确认 B 的副本已晋升为新主）以及最后一次 `GET card:{A17}` 与停机前已确认的 `v2`：最终读回的值既可能是 `v2`，也可能退回到已由基线锁住的 `v1`。单机六个本地进程不模拟跨机架网络分裂与真实往返抖动，一次测试没遇到丢写也不能说明异步复制提供了强一致保证[^repl]。

## 故障恢复边界：算清切流后的回源放大

迁槽和切主最终都要落回到源站数据库的承压边界上。假设一个分片平时承接 3,000 次商品读/秒，缓存命中率 98%，平常只有 60 次/秒打到数据库。一旦该分片在切主窗口或故障中彻底不可读，应用若无条件绕过缓存直接放行，数据库瞬间新增的是 2,940 次/秒（合计上界 3,000 次/秒），而不是正常时期的 60 次/秒。

并非每次故障都会直接触到这个最坏上界：在线迁槽只搬键不必然把缓存变冷，主从接管后新主也往往还保留着大多数热键。真正可靠的做法，是把观测到的缓存命中、空值真缺失、连接与集群报错（`CLUSTERDOWN`、`TRYAGAIN`）以及受控回源分开记账，再依据[热键流量与回源预算用尽后的兜底](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#热键流量与回源预算用尽后的兜底)决定是等待路由收敛、限速预热还是展示带过期上限的陈旧值，避免让一次成功切主反过来把数据库推向过载。而当线上仪表盘同时出现“Redis 命中率还留在 99%，接口 p99 和源站查询量却一起升高”时，如何把超时绕过、槽路由漂移、`SLOWLOG` 慢命令和慢消费者输出积压拆开对账，正是最后一篇[《缓存系统（七）：压测、回源计数与尾延迟诊断》](/posts/caching-systems/caching-observability-benchmarking-troubleshooting/)要回答的问题。

## 总结

- 静态取模扩容会重新分配大量键。一致性哈希只调整邻近区间，虚拟节点可以改善分布。代理集中维护路由表，但每次请求多经过一跳。
- Redis Cluster 用 16,384 个哈希槽把心跳包里的位图压到 2 KiB 并匹配约千节点集群规模上限；哈希标签 `{...}` 允许同槽多键聚合（空 `{}` 会回退整键哈希），但过宽的标签会把整个店铺焊死在单个热槽里。
- 在线迁槽期间，`ASK` 是一次性临时跳转（必须向目标节点同一条连接先发 `ASKING`）且绝不能改写客户端长期槽表，同槽多键跨节点时返回 `TRYAGAIN`；只有槽正式易主后返回的 `MOVED` 才用于刷新本地长期槽映射。
- 高可用切主依赖两套门槛：Sentinel 用 `quorum` 判定 `ODOWN` 并需严格多数投票授权切换，客户端应配合 `ROLE` 核验防止误连降级旧主；Cluster 由在线主节点严格多数投票并受 `cluster-replica-validity-factor` 过滤陈旧副本。`min-replicas-to-write` 压缩脑裂写窗口，`WAIT` 只确认到副本复制流，Redis 7.2+ 的 `WAITAOF` 进一步确认到 AOF `fsync` 落盘，而切主后能否走通 `PSYNC2` 取决于单机的 `repl-backlog-size` 与 `fork` 余量。
- 路由切换和节点故障期间切忌无条件把流量全量绕回数据库，必须先按源站回源预算上界分开计量命中、缺失与报错，再选择限流预热或有界降级。

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版第 5、6 章）——系统比较异步主从复制下的丢写与脑裂风险，以及哈希分区和热点倾斜的处理边界
- [Scale with Redis Cluster](https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/)——对照官方集群创建、端口总线规划与在线扩缩容操作清单

[^ring]: Karger 等，[Consistent Hashing and Random Trees](https://doi.org/10.1145/258533.258660)，提出节点增减时将对象重映射比例限制在约 $1/N$ 的哈希环方法。
[^spec]: Redis，[Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)，定义 16,384 哈希槽（及 2 KiB 心跳位图与千节点规模设计边界）、CRC16 与哈希标签规则、`MOVED` 重定向及多数主节点投票和 `cluster-replica-validity-factor`。
[^nodes]: Redis，[CLUSTER NODES](https://redis.io/docs/latest/commands/cluster-nodes/)，定义集群节点角色、槽位覆盖与拓扑状态输出格式。
[^move]: Redis，[CLUSTER SETSLOT](https://redis.io/docs/latest/commands/cluster-setslot/)，说明 `IMPORTING`、`MIGRATING`、`ASK`/`ASKING` 一次性跳转、`TRYAGAIN` 同槽多键分裂重试及 `NODE` 最终归属变更语义。
[^migrate]: Redis，[MIGRATE](https://redis.io/docs/latest/commands/migrate/)，说明通过 `KEYS` 选项原子搬运一个或多个键并配合内部管道的命令契约。
[^sentinel]: Redis，[High availability with Redis Sentinel](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/)，定义 `SDOWN`/`ODOWN` 状态转换、`quorum` 与 Sentinel 多数派选举授权的区别，以及 `+switch-master` 事件与 `ROLE` 状态发现。
[^repl]: Redis，[Replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)，说明 `min-replicas-to-write` / `min-replicas-max-lag` 的 `NOREPLICAS` 保护、`PSYNC2` 部分重同步条件以及 `WAIT` 的异步复制边界。
[^wait]: Redis，[WAIT](https://redis.io/docs/latest/commands/wait/)，明确该命令只阻塞等待指定数量副本确认收到复制流而不等待副本磁盘 `fsync`。
[^waitaof]: Redis，[WAITAOF](https://redis.io/docs/latest/commands/waitaof/)，定义自 Redis 7.2.0 起阻塞等待本地与副本完成 AOF `fsync` 落盘确认的参数与保证边界。
[^shutdown]: Redis，[SHUTDOWN](https://redis.io/docs/latest/commands/shutdown/)，区分 `NOSAVE`（跳过持久化保存）与 `NOW`（跳过等待副本同步追赶）的退出控制选项。
[^cli]: Redis，[Redis CLI](https://redis.io/docs/latest/develop/tools/cli/)，说明 `redis-cli` 默认在服务端返回错误时仍以 `0` 退出以及 `-e` 参数将命令错误映射为非零退出码的行为。
[^cluster-conf]: [Redis 7.2.4 配置文件](https://github.com/redis/redis/blob/7.2.4/redis.conf)说明副本竞选资格与完整槽位覆盖选项。
