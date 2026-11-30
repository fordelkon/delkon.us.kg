---
title: "缓存系统（五）：Redis 对象编码、命令执行与持久化"
description: "从商品字段的读法选择 Redis 类型，在固定版本观察 Hash 编码转换，再用后台保存与重启对照区分命令延迟、内存占用和可恢复的数据。"
publishDate: "2027-01-21T12:00:00+08:00"
tags: [caching, database]
---

商品 A17 的标题、颜色和价格原来装在一个 JSON 字符串里。现在价格每分钟更新，详情页仍然每次都读整件商品。把字符串换成 Hash，价格更新可以只传一个字段，但读整件商品仍要传全部内容。再把 500 个门店的报价塞进去，原先节省内存的布局还在吗？要回答这个问题，得把业务接口、对象在内存中的编码、节点如何执行命令分开看。

## 先写出读法，再选类型

| 想做的操作 | 自然的类型与操作 | 如果需求变了 |
| --- | --- | --- |
| 读完整的商品卡片 | String：`GET card:A17` 取一段序列化字节 | 局部修改往往要重写整段；客户端读改写还可能覆盖并发更新 |
| 只取两个门店的报价 | Hash：`HMGET price:A17 east west` | 不要为了两个字段执行 `HGETALL` 把全表传走 |
| 展示最近 20 次调价 | List：一端 `LPUSH`，读 `LRANGE ... 0 19` | 要控制留存长度；列表不按价格排序 |
| 问 A17 是否参加活动 | Set：`SISMEMBER sale A17` | 适合成员关系，不表示报名先后 |
| 查销量前十名 | Sorted Set：以商品为成员、销量为分数，按分数取前十 | 同分时要理解成员的排序规则，不能据此还原成交先后 |

类型是访问契约，编码才是该版本 Redis 如何兑现它。`TYPE` 报告 `hash` 不说明里面有多少张哈希表；`OBJECT ENCODING` 回答的是另一个问题[^encoding]。

## 只多一个字段，为什么换了布局

下面固定为 Redis Open Source **7.2.4**，只用于不对外开放的 Linux 实验。这个版本默认 `hash-max-listpack-entries` 为 512，`hash-max-listpack-value` 为 64 字节。字段数和单个字段名或值的长度都要在阈值内才适合紧凑的 `listpack`。它把小条目放得紧凑，以短距离的顺序查找换掉大量逐项分配与指针。超过阈值转换为 `hashtable`，用额外空间换取按字段定位的效率[^conf][^memopt]。

在一台装好相同版本 `redis-server`、`redis-cli` 和 `redis-benchmark` 的空闲 Linux 机器上，用同一个 Bash 会话顺次运行以下各段。只创建私有临时目录与 Unix socket，不连接默认端口。第一组把字段数阈值显式调到 4，不改变字段长度阈值，便于手算转换点。

```bash
redis-server --version | grep -q 'v=7\.2\.4 ' || exit 1
root=$(mktemp -d); sock="$root/lab.sock"
mkdir "$root/rdb" "$root/aof"
start() {
  redis-server --port 0 --unixsocket "$sock" --dir "$root/$1" \
    --pidfile "$root/pid" --logfile "$root/log" --daemonize yes \
    --save '' --appendonly "$2" --appendfsync always --hash-max-listpack-entries 4 || exit 1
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

按 7.2.4 的配置和实现，预期两次编码依次为 `listpack`、`hashtable`。可用两次报告的字节数比较这组样本。具体差值随值的大小和内存分配而变。`MEMORY USAGE` 包括键、值及其管理开销；`SAMPLES 0` 检查全部嵌套元素，只适合这个小样本，不等于整个进程的常驻内存[^usage]。

编码转换也不是字典的每一次扩容。已经采用字典之后，Redis 7.2.4 的渐进式 rehash 在迁移期间保留新旧两张桶表，分步搬移旧桶，而不要求一次命令复制整张表。一步搬的是桶里的链，并不保证每步花等长的时间。`OBJECT ENCODING` 在这个过程中仍可只显示 `hashtable`[^dict]。

## 小命令为什么会排在大命令后面

```mermaid title="保存商品时的两条执行路径" description="默认配置下，主线程接受请求、执行命令并回送结果；后台快照子进程读取 fork 时的视图。两条路径仍竞争内存与磁盘资源。"
flowchart TB
 client["客户端 socket"] --> loop["主线程：收发就绪事件"]
 loop --> exec["执行命令，生成回复"]
 exec --> loop
 exec -->|BGSAVE 触发 fork| child["子进程读取快照并写 RDB"]
 exec -->|父进程继续写| cow["首次改写仍共享的页<br/>触发复制"]
 child --> disk["磁盘带宽"]
```

一条普通命令在主线程上执行时，其他普通命令不能同时在它旁边执行一半。为网络读写配置 I/O 线程也不意味着同一节点可以并行执行两条任意命令。若一次 `HGETALL` 要遍历几十万项，别的顾客只想 `GET` 一个价格，也得先排队；若命令本身很快、客户却慢慢接收大回复，瓶颈又可能在输出缓冲和网络。一次 [TCP 读取不等于一条消息](/posts/networking/transport-tcp-udp-socket-quic/)，测客户端往返也不能只看命令本身的执行时间[^latency]。

### 对照实验：后台保存期间的写延迟

先预热键空间，再比较两轮同参数的覆盖写。对照轮单独运行，实验轮插入 `BGSAVE`，同时记录子进程是否与负载重叠。两轮都使用单机 Unix socket。

```bash
writes() { redis-benchmark -s "$sock" -t set -n 100000 -r 20000 -d 2048 -c 8 -P 1 --csv; }
writes >/dev/null  # Warm up the key space before measuring either run.
writes            # Baseline without a background save.
writes & load=$!
[[ $(r BGSAVE) == "Background saving started" ]] || { wait "$load"; exit 1; }
for i in {1..20}; do
  date +%s.%N
  r INFO stats | grep '^latest_fork_usec:'
  r INFO memory | grep -E '^used_memory(_rss)?:'
  r INFO persistence | grep -E '^(rdb_bgsave_in_progress|current_cow_size|rdb_last_cow_size):'
  sleep 0.05
done
wait "$load"
```

`fork` 本身会暂停父进程一段时间；之后父子最初共享物理页，父进程改写旧页才触发**写时复制**（copy-on-write，COW）。不是每写 2 KiB 就多占 2 KiB，也不要把父子 RSS 相加当作独占内存。`current_cow_size` 是子进程工作期间的采样，完成后看 `rdb_last_cow_size`；与 `latest_fork_usec`、写延迟分位数一起读。预热和两轮测量在同一键空间随机取键，各轮实际写到的页仍可能不同。重复两轮并记录命令数、数据集大小及后台保存时间，才能判断延迟差是否稳定。数据集太小可能采不到进行中的保存；没有重叠样本就不报告峰值，更不能断言 COW 为零[^info][^persist]。

## 重启究竟恢复哪一次调价

**快照**（RDB）保存一个时间点的状态，`BGSAVE` 成功应答只说明已经开始，要核实后台保存成功。**追加日志**（AOF）记录重建数据所需的写操作。`appendfsync always`、`everysec`、`no` 分别把同步交给每批写入、通常约一秒的周期、或操作系统；一次正常退出不能证明掉电时也守得住同一个边界。AOF 重写用当前数据生成更紧凑的基线，让重写期间的新写入接在后面；7.2.4 用多部分 AOF 和清单组织这些文件。重写也会竞争磁盘与 COW 余量。两种都启用时，正常重启优先用 AOF 恢复[^persist]。

等刚才的后台保存结束、`rdb_last_bgsave_status:ok` 后，用一次显式 `SAVE` 划定快照边界。下面的 `SHUTDOWN NOSAVE` 只关闭这个私有 socket 对应的实例，不追加一次关机 RDB。两组使用不同数据目录，防止误加载上一组的文件。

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

两次 `GET` 的**预期**分别为 `v1` 和 `v2`：前者源于最后一份显式快照，后者重放已写入的 AOF。这是受控重启，不是磁盘损坏或电源故障测试。上述 Redis 命令按固定版本的配置、源码和命令契约核对，未取得实例实测的内存、时延或恢复输出；复现后可删除本次 `root` 指向的临时目录。

如果所有商品都能从权威库重建，禁用持久化也可以是刻意选择，但代价是冷启动回源。反过来，恢复出 `v1` 也不意味着该值现在仍可成交。重开流量前要追平[失效水位](/posts/caching-systems/cache-database-consistency-patterns/)，还要确认源站接得住没有恢复的键。持久化回答“能恢复到哪儿”，业务版本回答“能不能用这份价格”。

[^encoding]: Redis，[OBJECT ENCODING](https://redis.io/docs/latest/commands/object-encoding/)，列出逻辑类型可对应的内部表示。
[^conf]: Redis [7.2.4 的 redis.conf](https://github.com/redis/redis/blob/7.2.4/redis.conf)，核对 listpack 阈值、I/O 线程与持久化选项的版本边界。
[^memopt]: Redis，[Memory optimization](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/)，解释小聚合类型的紧凑编码和阈值权衡。
[^usage]: Redis，[MEMORY USAGE](https://redis.io/docs/latest/commands/memory-usage/)，定义单键内存计量与抽样语义。
[^dict]: Redis [7.2.4 的 dict.c](https://github.com/redis/redis/blob/7.2.4/src/dict.c)，`dictRehash` 的迁移单位、游标与两张桶表。
[^latency]: Redis，[Diagnosing latency issues](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)，区分长命令、通信、fork 和持久化造成的停顿。
[^info]: Redis，[INFO](https://redis.io/docs/latest/commands/info/)，解释 `memory`、`stats` 和 `persistence` 下的进程与后台保存指标。
[^persist]: Redis，[Persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)，说明快照视图、AOF 同步与重写，以及两种模式并存时的启动选择。
