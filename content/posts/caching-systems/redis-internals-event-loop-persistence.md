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
| 展示最近 20 次调价 | List：`LPUSH` 加入新价，再用 `LTRIM key 0 19` 截断；`LRANGE key 0 19` 读回 | 索引按插入顺序排列。若要求两个写操作之间没有其他客户端读到超长列表，可合并进一个事务[^lrange][^ltrim][^transactions]。 |
| 问 A17 是否参加活动 | Set：`SISMEMBER sale A17` | 只表达无序成员关系，不能还原报名先后 |
| 查销量前十名 | Sorted Set：以商品为成员、销量为分数，用 `ZRANGE top_sales 0 9 REV` 取前十 | 分数相同时按成员原始字节序做字典序决胜（`REV` 选项下为逆字典序），不能据此还原同分成交先后[^zrange] |

`TYPE` 报告键的逻辑类型。`OBJECT ENCODING` 可以区分 `listpack` 和 `hashtable` 等内部表示，单键占用的字节数则要用 `MEMORY USAGE` 估计[^encoding][^usage]。

<span id="五类对象的内部编码与不可逆升级"></span>

### 五类对象的内部编码与转换条件

Redis 7.2.4 为五类常用逻辑结构各自配备了面向小对象和大规模数据的内部编码：

- **String** 可以用 `int` 保存能按整数编码的值。对普通字符串，Redis 7.2.4 可用 `embstr` 将对象头和字符串放在同一块内存里，创建这种编码的阈值为 44 字节。更长的普通字符串使用 `raw`，对象头和字符串分别分配[^obj][^memopt]。
- **Hash** 自 Redis 7.0 起用**紧凑列表**（listpack）替代 `ziplist`。键值相邻存放，省去独立指针和哈希桶。Redis 7.2.4 默认至多保存 512 个字段，字段名和值均不得超过 64 字节。超过任一阈值会转为 `hashtable`[^conf][^memopt]。
- **List** 在 7.2.4 中可以直接用一个 `listpack`。继续追加并超过片段限制时会转为 `quicklist`，将多个节点串起来。默认 `list-max-listpack-size -2` 对应约 8 KiB 的常规紧凑节点上限。删除后只剩一个紧凑节点且降至收缩阈值以下时，列表可以转回 `listpack`[^conf][^list-source]。
- **Set** 可以用 `intset` 存储可编码为整数的成员，默认上限为 512 个。混合短字符串的小集合可用 `listpack`，默认上限为 128 个成员、每个成员 64 字节。初始化还会参考本次写入的成员数，已有集合的编码也取决于写入历史[^conf][^set-source]。
- **Sorted Set** 也可把成员与分数放进 `listpack`。默认最多 128 个成员，每个成员最长 64 字节。超限后使用跳跃表和字典，按成员查分为平均 $O(1)$。范围查询需先定位起点，再遍历返回项[^conf][^memopt][^zrange]。

例如，500 个门店的报价仍可能放在一个 Hash 的 `listpack` 里，只要每个字段名和值都在长度限制内。按默认配置逐个添加到第 513 个字段，或写入 65 字节的值，Hash 就会转为 `hashtable`。此后即使 `HDEL` 删回 4 个字段，剩余 Hash 也保持原编码[^hash-source]。

### 实验：Hash 编码转换与渐进式 rehash

准备 Redis Open Source 7.2.4 的空白测试实例。若自行启动，在空目录中运行下面的命令，后续均用 `redis-cli -p 6399` 连接。实例仅监听本机，关闭自动快照并把 Hash 字段数阈值调为 4。字段名和值的长度上限沿用默认的 64 字节。

```sh
redis-server --bind 127.0.0.1 --port 6399 --save "" --appendonly no --hash-max-listpack-entries 4
```

```text title="redis-cli 中的 Hash 编码实验"
HSET price:A17 a 79 b 79 c 79 d 79
OBJECT ENCODING price:A17
MEMORY USAGE price:A17 SAMPLES 0
HSET price:A17 e 79
OBJECT ENCODING price:A17
MEMORY USAGE price:A17 SAMPLES 0
HDEL price:A17 e
OBJECT ENCODING price:A17
```

在 64 位 Redis 7.2.4、jemalloc 5.3.0 的测试实例中，三次 `OBJECT ENCODING` 依次得到 `listpack`、`hashtable`、`hashtable`，两次 `MEMORY USAGE` 分别为 88 和 376 字节。差值同时包含新增字段与编码转换的成本。`SAMPLES 0` 遍历全部嵌套元素来估计单键大小，适合这个小样本[^usage]。

转为 `hashtable` 后，字典还会随写入扩容。Redis 7.2.4 用**渐进式 rehash**（progressive rehashing）在新旧桶表之间分批搬运。`rehashidx` 记录进度。普通读写可经 `_dictRehashStep` 搬运一个非空桶，步进最多探查十个空桶。单次步进的耗时仍取决于桶里的元素数[^dict]。

数据库主字典和过期字典还可以由周期性维护推进。服务器给 `dictRehashMilliseconds` 传入 1 毫秒预算，但预算在每批搬运完成后检查，并非硬期限[^dict][^server]。`OBJECT ENCODING` 看到的仍是对象头的 `hashtable` 标记[^encoding]。

后台子进程运行时，`updateDictResizePolicy()` 让父进程使用 `DICT_RESIZE_AVOID`，减少重排桶数组带来的写时复制。若负载因子越过 `dict_force_resize_ratio`，仍可扩容。Redis 7.2.4 中这个系数是 5[^dict][^server]。

## 事件循环、管道与 I/O 线程边界

一次字段更新通常很快，但它仍可能排在一次遍历整张 Hash 的请求后面。

### ae 事件循环、beforeSleep 与单线程执行

Redis 7.2.4 的**事件循环**（ae event loop）处理两类事件：客户端连接可读或可写时触发文件事件，周期性维护任务由时间事件驱动，例如 `serverCron`。主线程用同一个循环安排这些工作[^ae][^server]。

在每一轮阻塞进内核多路复用等待之前，主线程都会调用 `beforeSleep()`（`src/server.c`）完成本轮收尾——把写命令追加进 `aof_buf` 的字节通过 `flushAppendOnlyFile()` 刷往 AOF、将已生成的响应缓冲写回客户端 socket，并唤醒可满足的阻塞客户端或推进集群状态[^server][^aof]。

Redis 7.2.4 的普通键空间命令在主线程上串行执行。一条 `HGETALL` 遍历几十万个字段时，排在它后面的 `GET` 也得等，这叫**队头阻塞**（head-of-line blocking）。慢客户端则是另一种情况：已经算好的回复可能堆在该连接的输出缓冲区里，占用内存并拉长该客户端的往返时间，其他连接仍能继续服务[^latency]。

### 管道（Pipelining）与 I/O 线程的版本边界

客户端可以在同一条连接上连续发送多条命令，再按顺序读取回复。这种**管道**（pipelining）省去逐条等待网络往返的时间。服务器无需等整批到齐才开始处理，其他连接的命令也可能在批次中间执行。需要整组命令连续执行时，可以使用 `MULTI`/`EXEC`[^pipeline][^transactions]。

- Redis 7.2.4 的 `io-threads` 默认值是 1。调大后可让其他线程分担套接字写入，启用 `io-threads-do-reads` 还可分担读取和解析。普通命令仍由主线程执行，这个版本的 TLS 连接不支持多线程 I/O[^conf][^redis-tls]。
- Redis 8.0 重做了 I/O 线程，启用后可分担读、写和解析，也支持 TLS。它改变了收发阶段的并行方式；两个客户端对同一个普通 Hash 的修改仍由主线程逐条执行[^redis8][^redis-tls]。

```mermaid title="命令执行与后台保存" description="以 Redis 7.2.4 默认单 I/O 线程为例，普通命令在主线程生成回复。BGSAVE 派生子进程写快照，之后修改仍共享的页可能触发写时复制。"
flowchart TB
 client["客户端 socket"] --> loop["主线程 ae 事件循环<br/>收发事件与 beforeSleep"]
 loop --> exec["主线程执行命令<br/>生成回复"]
 exec --> loop
 exec -->|BGSAVE 触发 fork| shared["父子初始共享内存页"]
 shared --> child["后台子进程<br/>读取快照写 RDB"]
 shared -->|首次修改仍共享的页| cow["可能触发写时复制（COW）"]
 child --> disk["磁盘 I/O 带宽"]
 class client,loop,child actor
 class exec state
 class shared,disk resource
 class cow risk
```

## 持久化、fork 写时复制与复制缓冲基础

`BGSAVE` 将保存工作交给子进程。主线程仍需创建子进程，后续写入也可能使父子原本共享的内存页分开。

<span id="对照实验后台保存期间的写延迟"></span>

### 实验：并发写入与 BGSAVE 的 COW 观测

沿用前面的专用实例。在另一个终端运行以下命令三次，分别用作预热、无快照对照、与后台保存重叠的实验轮。它在 20,000 个候选键中随机选择，每次写 2,048 字节，同时保持 8 条连接。`-P 1` 让每个连接逐条等待回复[^bench]。

```sh
redis-benchmark -p 6399 -t set -n 500000 -r 20000 -d 2048 -c 8 -P 1 --csv
```

实验轮开始写入后，在 `redis-cli` 执行 `BGSAVE`，紧接着重复执行 `INFO all`。保留含 `rdb_bgsave_in_progress:1` 的样本；如果两份这样的样本之间 `cmdstat_set` 的 `calls` 上升，就确认了写入与保存重叠。最后检查 `rdb_bgsave_in_progress:0` 与 `rdb_last_bgsave_status:ok`。若只采到保存完成后的状态，可增加预热键空间、用程序连续采样后重试[^info]。

一次 64 位 Redis 7.2.4 的本地实测中，保存进行时连续两次采样的 `cmdstat_set:calls` 从 1,035,813 增到 1,036,913。采样期间 `current_cow_size` 均为 0，保存结束后 `rdb_last_cow_size` 却记录了 38,838,272 字节。这个例子说明，小于子进程上报周期的快照容易漏采。用两轮 `--csv` 输出只能比较整轮延迟分布，无法单独测出每次缺页的开销。

- **页表复制停顿**：`fork` 调用本身会同步阻塞父进程复制虚拟内存页表，耗时记录在 `INFO stats` 的 `latest_fork_usec` 中；实例内存越大、页表项越多，主线程这次暂停越明显[^info][^latency]。
- **写时复制**（copy-on-write，COW）：`fork` 后父子共享原有物理页。父进程首次改写仍共享的页时，可能需要新分配私有页；在同一私有页上连续覆盖不会每次复制。父子 RSS 直接相加会重复计算共享部分。Linux 透明大页（THP）可能放大写缺页开销，实际是否使用大页、是否拆页取决于内核与配置。`current_cow_size` 随子进程采样更新，短快照中可能一直读到 0；结束后还可检查 `rdb_last_cow_size`[^latency][^thp][^info]。
- **读流量的影响**：普通读取可能修改对象的 LRU 时钟或 LFU 计数。7.2.4 的 `lookupKey` 在后台子进程活动期间跳过这项更新，减少对共享页的写入。其他维护工作仍可能修改内存[^db]。
- **对照变量**：预热后的两轮覆盖写采用相同参数，但随机写入的键和触及的页可能不同。重复对照并记录命令数、数据集大小和后台保存时间，再判断延迟差是否稳定。如果样本全部出现 `rdb_bgsave_in_progress:0`，说明未能采样到并发重叠区间，不应报告 COW 峰值或断言 COW 为零[^info][^persist]。

### RDB、AOF 多部分文件与重启恢复实验

**快照**（Redis Database，RDB）保存派生子进程时的数据截面。`BGSAVE` 成功应答表示保存已经启动。**追加日志**（append-only file，AOF）记录恢复数据所需的写操作。默认未开启 `no-appendfsync-on-rewrite` 时，`appendfsync` 决定请求确认与同步落盘的关系[^persist][^aof]。

- `always` 在确认写入前同步本批日志，多条命令可以共享一次刷盘。写延迟受存储设备同步写性能影响。
- `everysec` 通常由后台线程每秒同步一次。磁盘和调度正常时，突然掉电可能丢失约一秒的写入；磁盘阻塞时这不是硬上限。Redis 还可能短暂推迟向内核写入 AOF 缓冲，以免主线程等待前一次刷盘。
- `no` 将同步落盘的时机交给操作系统，进程已确认的写入可能仍在系统页缓存里。

Redis 7.0 起支持多部分 AOF。重写开始时父进程打开新的增量文件继续接收写入，子进程生成新的基线文件。两者就绪后更新清单，恢复时按清单加载基线和后续增量。7.2.4 默认用 RDB 格式写基线；增量的持久性仍由刷盘策略和存储条件决定。同一实例同时启用 RDB 和 AOF 时，正常重启优先加载 AOF[^conf][^persist]。

先在已经结束后台保存的 RDB 实验实例中完成下表左列，重启时使用原来的工作目录和启动参数，读回后关闭该实例。再在另一个空目录中启动 AOF 实例，把 `--appendonly no` 换成 `--appendonly yes --appendfsync always`，按右列执行。

| 在专用实例中依次操作 | RDB 组 | AOF 组 |
| --- | --- | --- |
| 写入初值 | `SET card:A17 v1` | `SET card:A17 v1` |
| 确定快照边界 | `SAVE` 返回 `OK` | 继续下一步 |
| 修改并关闭 | `SET card:A17 v2` 后 `SHUTDOWN NOSAVE` | 同左 |
| 重启后 `GET card:A17`（7.2.4 实测） | `v1` | `v2` |

`NOSAVE` 让 RDB 组保留最后一次显式快照，AOF 组能重放第二次调价。这组结果检验受控关闭后的加载路径；突然掉电后的结果还取决于刷盘时机与存储设备。

恢复数据后，[键的绝对到期时间](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)仍然有效。如果业务要求重启后不再送出旧价格，开放流量前还要核对[版本水位](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)，并为未恢复的键预留回源容量。

### 复制缓冲与 PSYNC2 的单机内存代价

当单节点进一步向外接出副本做读写扩展或高可用冗余时，复制机制本身也要从同一台主机的内存与 `fork` 预算里分走份额：

- **复制积压缓冲**（replication backlog）保留最近发送的复制流。Redis 7.2.4 由 `repl-backlog-size` 设置目标保留量，默认 1 MiB。副本请求的偏移量仍在保留区间内、复制 ID 也匹配时，就可以增量续传。增大保留量可以覆盖更长的掉线时间，同时会增加进程内存开销[^conf][^repl][^repl-source]。
- **副本输出缓冲限制**：Redis 7.2.4 将复制流保存为一系列共享块，积压缓冲与各副本连接记录各自的读取位置。副本读取过慢会让它引用的块延后释放，但不会为每个副本完整复制这些块。`client-output-buffer-limit replica` 默认的硬上限是 256 MiB，软上限是连续 60 秒超过 64 MiB。触发任一限制时，主节点可以断开副本[^conf][^repl-source]。
- **部分重同步**（partial resynchronization，PSYNC2）：新主节点保存当前复制 ID `replid`，也保存上一任主节点的 `replid2` 和历史有效偏移 `second_repl_offset`。恢复连接的一方只有在复制 ID 与偏移都能衔接、所需字节仍在缓冲中时，才能续传。否则需要全量同步[^repl][^repl-source]。

## 总结

- 用 `OBJECT ENCODING` 检查表示，用 `MEMORY USAGE` 估算单键成本。相同的字段数可能因写入历史不同而使用不同编码。
- 遇到慢读，分别检查命令在主线程上的排队和执行、网络往返，以及客户端读取回复的速度。
- 区分 `fork` 当时的暂停、后台保存期间的 COW 内存，以及重启后能读到的版本。这三个问题分别需要延迟指标、内存采样和实际恢复实验。

商品键增长到单机装不下时，下一步要决定每个键交给哪个节点。下一篇[《缓存系统（六）：分片路由、集群迁移与高可用》](/posts/caching-systems/distributed-caching-sharding-ha/)沿着 A17 的读写路径，讨论槽迁移与故障切换时的数据边界。

## 延伸阅读

- [Redis Open Source 7.2.4 `redis.conf`](https://github.com/redis/redis/blob/7.2.4/redis.conf)——按原文对照全部编码阈值、I/O 线程开关、Multi-Part AOF 选项与复制缓冲默认参数
- [Diagnosing latency issues](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/)——系统排查慢命令、网络往返、`fork` 停顿、THP 大页与 AOF `fsync` 阻塞的官方诊断指南

[^lrange]: [Redis `LRANGE`](https://redis.io/docs/latest/commands/lrange/)——说明按零基起止索引顺序读取列表区间元素的契约。
[^ltrim]: [Redis `LTRIM`](https://redis.io/docs/latest/commands/ltrim/)——说明将列表裁剪至指定下标窗口以控制留存长度的语义。
[^zrange]: [Redis `ZRANGE`](https://redis.io/docs/latest/commands/zrange/)——说明按分数排序、`REV` 逆序及分数相同时按成员字节字典序决胜的规则。
[^encoding]: [Redis `OBJECT ENCODING`](https://redis.io/docs/latest/commands/object-encoding/)——列出逻辑数据类型对应的底层内部表示并说明其查看的是 `o->encoding` 状态。
[^obj]: [Redis 7.2.4 `src/object.c`](https://github.com/redis/redis/blob/7.2.4/src/object.c)——定义 `OBJ_ENCODING_EMBSTR_SIZE_LIMIT` 为 `44` 字节的连续分配边界。
[^memopt]: [Redis Memory optimization](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/) 说明小集合紧凑编码的配置与空间收益。
[^hash-source]: [Redis 7.2.4 `t_hash.c`](https://github.com/redis/redis/blob/7.2.4/src/t_hash.c) 实现 Hash 写入检查和删除路径。
[^set-source]: [Redis 7.2.4 `t_set.c`](https://github.com/redis/redis/blob/7.2.4/src/t_set.c) 中的 `setTypeCreate` 根据首个成员和写入规模选择初始编码。
[^list-source]: [Redis 7.2.4 `t_list.c`](https://github.com/redis/redis/blob/7.2.4/src/t_list.c) 给出 listpack 与 quicklist 的扩展和收缩条件。
[^conf]: [Redis 7.2.4 `redis.conf`](https://github.com/redis/redis/blob/7.2.4/redis.conf)——核对 `hash`/`set`/`zset` 的 `listpack` 默认阈值、`io-threads` 与 `io-threads-do-reads` 限制、`aof-use-rdb-preamble yes` 以及复制缓冲配置。
[^usage]: [Redis `MEMORY USAGE`](https://redis.io/docs/latest/commands/memory-usage/)——定义单键及其元数据内存计量与 `SAMPLES` 抽样语义。
[^dict]: [Redis 7.2.4 `src/dict.c`](https://github.com/redis/redis/blob/7.2.4/src/dict.c)——实现双哈希表渐进式 rehash（`_dictRehashStep`、`dictRehashMilliseconds`）以及 `dict_can_resize` / `dict_force_resize_ratio = 5` 策略。
[^server]: [Redis 7.2.4 `src/server.c`](https://github.com/redis/redis/blob/7.2.4/src/server.c)——定义 `beforeSleep()`、`serverCron`、`hasActiveChildProcess()` 及调用 `updateDictResizePolicy()` 协调子进程期间字典扩容的逻辑。
[^ae]: [Redis 7.2.4 `ae.c`](https://github.com/redis/redis/blob/7.2.4/src/ae.c) 实现文件事件与时间事件的驱动循环。
[^aof]: [Redis 7.2.4 `src/aof.c`](https://github.com/redis/redis/blob/7.2.4/src/aof.c)——实现 `flushAppendOnlyFile()`、`everysec` 模式下 `BIO_AOF_FSYNC` 异步刷盘及前次同步未完成时推迟写入 AOF 文件的条件。
[^db]: [Redis 7.2.4 `src/db.c`](https://github.com/redis/redis/blob/7.2.4/src/db.c)——实现 `lookupKey` 读取路径，并在 `hasActiveChildProcess()` 为真时跳过 `robj->lru` / LFU 更新以抑制只读流量引发的 COW。
[^latency]: [Redis Diagnosing latency issues](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/) 讨论慢命令、网络往返、`fork` 停顿与透明大页对延迟的影响。
[^thp]: [Linux Transparent Hugepage Support](https://docs.kernel.org/admin-guide/mm/transhuge.html) 说明透明大页尺寸、回退和拆页行为。
[^pipeline]: [Redis Pipelining](https://redis.io/docs/latest/develop/using-commands/pipelining/) 解释在同一连接上摊薄 RTT 和批次大小的限制。
[^transactions]: [Redis Transactions](https://redis.io/docs/latest/develop/using-commands/transactions/) 定义 `MULTI`/`EXEC` 队列的隔离执行语义。
[^bench]: [Redis How fast is Redis?](https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/benchmarks/)——说明 `redis-benchmark` 中并发连接、`-P` 管道深度对测量单请求与批量吞吐的影响。
[^redis8]: [Redis 8.0.0 release notes](https://github.com/redis/redis/releases/tag/8.0.0) 记录 I/O 线程重构。[Redis 8.0.0 配置](https://github.com/redis/redis/blob/8.0.0/redis.conf) 说明启用后的读写与解析分工。
[^redis-tls]: [Redis TLS](https://redis.io/docs/latest/operate/oss_and_stack/management/security/encryption/) 给出 TLS 支持多线程 I/O 的版本边界。
[^info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/)——定义 `memory`、`stats`（含 `latest_fork_usec`）与 `persistence`（含 `current_cow_size`、`rdb_last_cow_size`）下各指标的所属分段。
[^persist]: [Redis Persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)——说明 RDB 快照、AOF `appendfsync` 三档模式、Redis 7.0 多部分 AOF 清单结构与双开时的启动加载优先级。
[^repl]: [Redis Replication](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)——说明复制 ID、偏移量与部分重同步的条件。
[^repl-source]: [Redis 7.2.4 `src/replication.c`](https://github.com/redis/redis/blob/7.2.4/src/replication.c)——`feedReplicationBuffer` 为积压缓冲和副本共用复制块，记录各方引用的位置。
