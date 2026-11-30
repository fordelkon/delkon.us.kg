---
title: "缓存系统（六）：分片、Redis Cluster 与故障切换"
description: "沿 A17 的键追踪哈希环、Cluster 槽迁移和副本接管，在隔离集群里分别识别临时重定向、真正的未命中与已确认写的复制窗口。"
publishDate: "2027-01-22T12:00:00+08:00"
tags: [caching, networking, database]
---

给商品服务多加一台缓存机器，扩容刚完成，数据库读量反而上升。如果旧节点还在、旧值也没过期，为什么会未命中？分两步看：客户端把请求送到了谁，那台机器是否已经有这个键。**改变路由不等于搬走数据**。即便是同一个 `GET`，扩容、迁槽和主节点失联也会产生不同的回答。

## 在客户端选节点：沿环走到下一个位置

假设哈希空间只有 100 个位置，节点 A、B、C 放在 10、40、80。键落点顺时针遇到的第一个节点就是归属，超过 80 就绕回 A。现在在位置 55 加入 D：原发给 C 的 `(40,55]` 迁往 D，其他键不动。这是**一致性哈希**（consistent hashing）的核心，不是简单地把取模的除数从 3 改成 4。多个虚拟位置能改善区间长短不均，但不能把一个热商品自动拆成多个键[^ring]。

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

本地这六个位置只有 41、55 从 C 改到 D。若 D 是空缓存，两者下次读取都会冷启动；若客户端成员表还没更新一致，同一个商品会暂时拥有两套路由。哈希环定义放置规则，既不负责数据搬运，也不负责保存副本。

## Redis Cluster 先选槽，再查槽的主人

Redis Cluster 不让客户端自己建哈希环。7.2.4 中键先按 CRC16/XMODEM 对 16384 取模得到槽号，客户端再查“槽 → 主节点”表。扩容移动的是一批槽及其键，不改商品键的槽号。若键中第一个 `{` 与其后的第一个 `}` 之间非空，只哈希其中的字节。`card:{A17}` 和 `price:{A17}` 因而同槽；需要多键命令时，这个设计比“它们目前在同一台机器”更强：命令按槽而非按机器检查[^spec]。

下面用 Python 标准库独立算标签，不需要启动 Redis。输入是标签字节，不是带花括号的整个键。

```python
from binascii import crc_hqx

assert [crc_hqx(tag, 0) % 16384 for tag in (b'A17', b'B09')] == [6797, 4386]
```

本地断言通过。把整个店铺都标为 `{shop}` 虽然方便多键读写，却会把该店的所有货品锁在一个槽里。如果只需同一商品内的原子操作，把标签缩小到商品，比希望迁槽能拆开一家热店更合理。

### 在六节点实验里分清 MOVED 与 ASK

以下步骤用于在隔离的 Linux 测试环境中搭建 Redis Open Source 7.2.4 集群。准备同版本的 Redis 工具和 Bash，并确保回环端口 7100–7105 与集群总线端口 17100–17105 可用。各进程在同一个测试环境中通信，分别使用新建的工作目录。实验完成后可销毁整个环境。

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

先核对三主三副本、所有槽已覆盖，跨槽 `MGET` 预期为 `CROSSSLOT`，不是两个空值。下段假设按上面顺序建群后槽 6797 属于 7101，7102 是另一主节点；若 `CLUSTER NODES` 给出不同映射，先改 `a`、`b`，保留 7100 为第三个健康入口。用不自动跟随重定向的 `redis-cli` 才能看到中间响应。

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

第一次在 A 上读预期仍是 `v1`：只标记迁出，不代表键已经走了。搬走唯一测试键后再读 A，预期 `ASK 6797 …`；在 B 上用**同一连接**先发 `ASKING` 再发 `GET`，可读回 `v1`。两次单独启动 `redis-cli` 不能替代这一点。迁移完成并宣布槽主为 B 后，旧路由访问 A 才得到 `MOVED 6797 …`。若同槽多键请求的一部分还留在 A，迁移中也可能得到 `TRYAGAIN`，不应把它翻译成未命中[^move]。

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

## 接管的是主节点角色，不一定是最后一次写

Sentinel 面向非 Cluster 的主从复制组：监视主节点、协调提升副本，客户端通过 Sentinel 发现当前主节点。它不维护 16384 个槽，也不替一组主节点分片。Cluster 自己处理槽路由及副本选举；副本要满足提升条件并得到足够主节点投票，不能把“还有一台机器活着”当作随时可写的保证[^sentinel][^spec]。

两者都绕不开异步复制窗口：`SET v2` 的 `OK` 来自主节点，副本可能只收到 `v1`。在上面的隔离集群里，确认 B 有在线副本、拓扑稳定后做下面的阶段。先在同一连接写入并 `WAIT 1`，确认输出为 `OK`、`1` 才继续[^wait]，这给对照组 `v1` 建立了基线。第二笔只取普通确认；停机仅针对本实验的 B。`NOW` 跳过关机时等待副本赶上的步骤，仍不能保证一定制造丢写[^shutdown]。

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

这个小客户端每次从健康入口重新寻路，用读本地文件代替真正查商品库；遇错或空值才回源，但故意不回填，以免覆盖新主上的证据。空值只在命令成功且没有返回内容时计作缺失，本实验的两个合法价格串都非空。`errors` 汇总连接失败、`CLUSTERDOWN` 等错误，逐次的 `reply` 保留具体原因；`v1` 是旧值命中。对照 `CLUSTER NODES` 确认原副本已提升，再把最后的 `GET` 与停机前已确认的 `v2` 比较。可能仍读到 `v2`，也可能退回到 `v1`，一次无丢失不能证明强一致。`WAIT` 降低丢写概率，不是任意故障下的提交协议[^repl]。单机六进程也不模拟跨机架故障或真实网络延迟。

## 按恢复时的回源量决定能否切流

假设一个分片平时承接 3,000 次商品读/秒，缓存命中率 98%，通常只有 60 次/秒进库。若该分片彻底不可读，所有请求无条件绕过它，数据库新增的是 **2,940 次/秒**，不是正常的 60 次。迁槽只搬键，不一定冷；接管也不一定全空，不能把这个上界冒充故障实况。先分别量出命中、真缺失、超时与受控回源，再决定是修路由、等待副本还是限速预热。把热键原样搬去另一节点只会转移热点；给数据库留出[有界回源与陈旧服务](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/)的余量，才不至于让一次成功选举换来一次源站过载。

[^ring]: Karger 等，[Consistent Hashing and Random Trees](https://doi.org/10.1145/258533.258660)，讨论成员变化时尽量减少对象重新映射的放置方法。
[^spec]: Redis，[Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)，定义哈希槽、哈希标签、重定向和副本选举。
[^move]: Redis，[CLUSTER SETSLOT](https://redis.io/docs/latest/commands/cluster-setslot/)，说明迁入、迁出、同槽多键部分存在和最终宣布归属的语义。
[^sentinel]: Redis，[High availability with Redis Sentinel](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/)，说明非分片复制组的故障转移与客户端发现。
[^wait]: Redis，[WAIT](https://redis.io/docs/latest/commands/wait/)，返回已确认当前连接先前写入的副本数；达到超时也会返回实际数量。
[^shutdown]: Redis，[SHUTDOWN](https://redis.io/docs/latest/commands/shutdown/)，说明 `NOSAVE` 与 `NOW` 控制的是不同的退出步骤。
[^repl]: Redis，[Replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)，说明复制进度、异步确认及 `WAIT` 的保证边界。
