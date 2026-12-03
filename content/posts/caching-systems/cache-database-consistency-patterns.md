---
title: "缓存系统（三）：读写策略、失效竞态与版本水位"
description: "把一张商品调价单拆成提交、删键和回填三个动作，复演两种旧价回填顺序，再比较租约和版本水位各自能拒绝哪一种旧读。"
publishDate: "2027-01-19T12:00:00+08:00"
tags: [caching, database, concurrency, python]
---

商品 `A17` 从 99 元降到 79 元。数据库已经提交改价，缓存删键也成功，但之后连续两次刷新详情页，显示的仍是 99 元。第一次或许读得太早。第二次明明在删键之后，旧价又是从哪里来的？

[固定 TTL](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)从写入缓存时起算。旧数据晚到时，照样能得到一轮新的 TTL。要解释删键之后的第二次旧读，得同时知道请求何时读库、何时把结果交给缓存。

## 读写职责划分与策略组合

商品详情可以接受有界陈旧，订单提交与结算按数据库事务中的权威价格执行。即便商品服务已经更新 `price:A17`，浏览器、代理和 CDN 仍可能依据各自的 `max-age` 在新鲜期内复用 99 元的响应[^rest]。下文只考察已到达商品服务的请求。外围复用规则见 [HTTP 缓存](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)。

读路径关心未命中时由谁查库，可以由应用负责，也可以由缓存的加载器负责。写路径关心何时写库、何时向调用方确认，常见选择包括直写和回写。本文用「读穿透」指 read-through 加载模式，[缓存穿透](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#拦截无效回源负缓存与布隆过滤器)则指无效键穿过缓存打到数据库。

### 读路径：旁路缓存与读穿透的分工

**旁路缓存**（cache-aside）把未命中的处理交给应用。商品服务先查缓存，缺失时读库、填缓存；调价时先提交数据库，再删除价格键。服务保留了直接读库的路径，缓存故障时能放行多少读请求，还取决于数据库的剩余容量。数据库提交和删键分属两个系统，进程可能在两步之间崩溃。[^aside]

**读穿透**（read-through）把未命中处理交给缓存加载器。应用只调用一次读取接口，加载器可以集中做同键合并。若加载器查到旧快照或滞后副本，它也会尝试回填旧价。[^store]

### 写路径：同步确认与异步落库

**直写**（write-through）在写入口等待底层存储写入成功后再应答。以自行实现的数据库与缓存双写为例，数据库提交 `v2` 后写缓存失败，两侧会分叉。就算每次写入都成功，两笔更新也可能在数据库按 `v2 → v3` 提交，却在缓存按 `v3 → v2` 安装。具体产品可以通过按键串行或版本检查消除后一种交错。[^store]

**回写**（write-behind）先在缓存接受更新，稍后批量写库。连续几次“把价格设为某个值”可以合并，只需落库最后的价格。若每次操作都是独立的库存扣减，还需保存各次扣减及其去重标识。选择确认时机时要回答三个问题。[^store]

- 已确认的更新存在哪里？若承诺进程崩溃后仍可恢复，确认前就要把待写记录交给能承受该故障的存储。容量淘汰也得保留这份记录。
- 谁处理数据库约束失败？先向用户确认再异步落库，意味着唯一约束冲突等错误要走重试、补偿或人工处理。
- 写库长期慢于入口怎么办？待写队列需要上限与背压。重试还要维持同键顺序或校验版本，避免先前的写覆盖后来的写。

<span id="删除成功之后谁又写了一次"></span>

## 旁路缓存的失效竞态与延迟双删

先删键和先写库留下的窗口不同。跟踪一次缓存未命中，看看读者在哪一步还能拿到旧价。

### 先删后写、先写后删与写时更新的竞态剖面

- **先删缓存，再更新数据库**：读者在 `DEL` 之后、数据库 `COMMIT` 之前未命中缓存，从数据库读到旧价 `v1`；写者随后提交 `v2` 并结束流程，不再发第二次删除；读者紧接着把 `v1` 写回缓存。除非依赖后续写入或 TTL，否则旧价将长期驻留。
- **先提交数据库，再删除缓存**：提交后的新主库快照可以读到 `v2`，也避开了先删后写时的空档。旧值仍可能通过两条路径回到缓存：
  - **路径 1：主库读得早，回填得晚。** 缓存为空时，读者 `A` 先从主库读到 `v1`。写者提交 `v2` 并删键，读者 `A` 此时还在等调度或网络。等它执行 `SET v1`，删键已经结束。
  - **路径 2：删键后读到滞后副本。** 写者提交 `v2` 并成功删键。新到的读者 `B` 未命中缓存，于是查询只读副本。副本的 `replay_lsn` 尚未追上这笔提交，`B` 便读到 `v1` 并立刻回填。这条路径只需要[异步复制滞后](/posts/database-internals/replication-ha-consensus-foundations/#复制进度同步边界与读一致性)。
- **先提交数据库，再直接更新缓存**（Update-Cache）：读者若在写缓存前已未命中，仍可能稍后用旧快照覆盖新值。直接更新还会引入并发写的写—写重排（数据库按 `v2 → v3` 提交，缓存却按 `SET v3 → SET v2` 覆盖），同时每次改价都要在写路径构造并序列化完整缓存对象，造成冷键写放大。

单次 `SET` 或 `DEL` 在缓存服务端有明确的[线性化点](/posts/concurrency/deadlock-livelock-correctness/#线性化点完整操作何时生效)，但跨越应用、数据库与缓存三方的整组「读—改—删 / 填」步骤并不会因此合成一个原子操作。

### 延迟双删为什么不能兜底一致性

**延迟双删**（delayed double delete）先删键，提交数据库后等待一段时间，再删一次。第二次删除能清走这段时间已经填回的旧值。若某个读者在第二次删除后才恢复，或副本届时仍落后，旧值仍能进缓存。等待者若只存在应用进程中，重启还会丢掉尚未执行的删除。

设两删之间相隔 500 毫秒。第 501 毫秒到达的旧回填仍会获得完整 TTL；每次到期后若又从滞后副本读到旧价，单次 TTL 就无法限定从数据库提交起算的陈旧时长。增加等待时间还可能让第二次删除清掉期间已正确回填的新值。

## 代次拦截旧请求，水位拦截旧数据

既然问题出在缓存无法分辨「迟到的填充」与「滞后的副本」，解法就必须让缓存具备拒绝旧值的判别依据。

### 租约代次与单调版本水位的边界

未命中时，缓存可以发放绑定键的令牌。失效使旧令牌作废，读者回填时再由缓存核验。Facebook 的 Memcache **租约**（lease）使用 64 位令牌，同时限制同键的令牌发放速率。把每次失效看作进入新**代次**（generation），就能解释第一条路径为何被截断：读者持有的令牌早于本次失效。没有匹配令牌时应拒绝回填。[^lease]

第二条路径上，读者在删键后领到有效令牌，查询副本却读出 `v1`。若失效消息同时携带已提交版本 `v2`，缓存就能为该商品记录**版本水位**（version watermark）`floor = 2`，拒绝低于水位的数据。每次接受更高版本的回填也要推进水位，否则旧请求还能覆盖已经命中的新值。[^meta]

水位比较依赖三个条件：

1. 价格与版本来自同一份快照，例如一次 `SELECT price, version FROM items WHERE sku = $1`。每次改价在同一事务中推进该实体的版本。删除、重建同一标识时也要保留版本连续性，或给新实体分配不同的缓存身份。
2. 版本的顺序反映这个实体的变化顺序。主机时钟会回拨；PostgreSQL 的事务 ID 按分配顺序增长，早分配的事务可以晚提交。可在更新行时执行 `version = version + 1`，和价格一起提交。不同商品的版本没有比较意义；若一个页面拼接商品与店铺字段，还需要覆盖两者的版本或为整个视图生成版本。[^pgxid]
3. 校验水位与修改缓存必须原子执行。相同版本对应同一份负载；失效事件带来的版本高于现有水位时才删值并推进水位。这样较晚收到的旧事件也删不掉较新的回填。

下面用 Redis 的服务端 Lua 脚本实现后一个条件。`KEYS[1]` 是 `price:{A17}`，`KEYS[2]` 是 `wm:{A17}`，哈希标签让两个键在 Redis Cluster 同槽。为避免 64 位版本转为浮点数时丢失精度，调用方统一传入 20 位补前导零的无符号十进制版本串；等长数字串按字典序排列就与数值顺序相同。[^eval]

```lua title="price_watermark.lua"
local value_key, floor_key = KEYS[1], KEYS[2]
local operation, version = ARGV[1], ARGV[2]
if #KEYS ~= 2 or value_key == floor_key or not version or
   #version ~= 20 or not version:match('^[0-9]+$') then
    return redis.error_reply('expected two distinct keys and a 20-digit version')
end
if (operation == 'fill' and #ARGV ~= 3) or
   (operation == 'invalidate' and #ARGV ~= 2) then
    return redis.error_reply('unexpected argument count')
end
local floor = redis.call('GET', floor_key)
if not floor then return -1 end
if version < floor then return 0 end

if operation == 'fill' then
    redis.call('SET', value_key, ARGV[3], 'EX', 60)
elseif operation == 'invalidate' then
    if version == floor then return 0 end
    redis.call('DEL', value_key)
else
    return redis.error_reply('unknown operation')
end
redis.call('SET', floor_key, version)
return 1
```

在空的测试库中，先用已知的权威版本初始化水位，再调用保存为 `price_watermark.lua` 的脚本。以下三次调用的返回值依次为 `1、0、1`；最后 `GET price:{A17}` 返回 `79`。切换到另一个未初始化的商品键时，脚本返回 `-1` 表示水位未知，请求此时应直读主库。

```sh
redis-cli SET 'wm:{A17}' 00000000000000000001
redis-cli --eval price_watermark.lua 'price:{A17}' 'wm:{A17}' , invalidate 00000000000000000002
redis-cli --eval price_watermark.lua 'price:{A17}' 'wm:{A17}' , fill 00000000000000000001 99
redis-cli --eval price_watermark.lua 'price:{A17}' 'wm:{A17}' , fill 00000000000000000002 79
```

### 实验：用两种操作顺序检验保护条件

同一份 `v1` 会不会被接受，取决于领令牌、失效和回填三者的先后。下面用 Python 顺序复演两条已知交错。`fill` 固定尝试写入旧快照；`claim` 记录领取时的代次。每个循环的输出分别是慢主库读和滞后副本读的结果。保存后运行 `python cache_race.py`，只需 Python 3。

```python title="cache_race.py"
def replay(policy, events):
    epoch = floor = 1
    ticket = slot = None
    for event in events:
        if event == "claim":
            ticket = epoch
        elif event == "invalidate":
            epoch += 1
            floor, slot = 2, None
        elif event == "fill":
            version = 1
            if policy == "ticket" and ticket != epoch:
                continue
            if policy == "watermark" and version < floor:
                continue
            slot = version
    return slot


slow_reader = ("claim", "invalidate", "fill")
lagging_replica = ("invalidate", "claim", "fill")
for policy, expected in [
    ("plain", (1, 1)),
    ("ticket", (None, 1)),
    ("watermark", (None, None)),
]:
    result = tuple(replay(policy, trace) for trace in (slow_reader, lagging_replica))
    assert result == expected
    print(policy, *result)
```

```text
plain 1 1
ticket None 1
watermark None None
```

`1` 表示下一位读者会直接命中旧值；`None` 表示旧回填被拒，下一位读者可以查主库。两种顺序都假定失效在回填前已经抵达。若数据库已经提交 `v2`，事件仍在路上，缓存看到的水位还是 `v1`，这时接受 `v1` 符合本地规则；等失效送达，脚本才清掉它。

## 让水位活得比旧读更久

### 独立持久水位与最大陈旧 TTL 回收

若失效时连同数据一起删除版本，或水位在内存压力下被淘汰，缓存就忘了曾经见过 `v2`。把未知水位当成零会重新接纳 `v1`。Meta 对版本知识随淘汰丢失给出了同样的反例。[^meta]

可将数据键设为有 TTL，水位键无 TTL，在同一实例用 `volatile-*` 策略只淘汰前者。此举隔离的是容量淘汰；进程重启或异步故障转移仍可能恢复出较旧的水位和值。重新接流量前要从权威快照和变更日志恢复到已确认的位点，清除与基线不匹配的旧值。恢复中既要绕开现存缓存命中，也要暂停普通回填。若按键在线初始化，应防止读主库与安装基线之间漏掉更新，例如在基线就绪前记录并重放该键的变更。

何时能丢掉某个水位？以最后一次变更的提交时刻为起点。若最多再过 $L$ 秒所有可读副本都已追平，且从取得旧快照到最后一次可能回填最多经过 $R$ 秒，那么旧快照最晚可能在提交后 $L+R$ 秒抵达。重试、长事务和排队必须计入对应的实测或强制上限；客户端超时后仍可抵达的写入也要算入。还要保证未处理的旧事件无法重建低水位，期间没有更新的变更。任一上限未知时，按固定 TTL 猜测回收时间没有正确性保证，可以保留水位，或在缺失水位时重新走受保护的基线恢复。

假设副本最迟 5 秒追平，一次旧读从取快照到回填最多再用 2 秒。比较先后到达的两个读者，哪个决定了水位的保留期限？

```mermaid title="副本追平后，旧回填还能迟到多久" description="从提交 v2 开始计时。已经持有 v1 的读者最迟在第 2 秒尝试回填。在副本追平前夕才取得 v1 的读者，回填请求可能接近第 7 秒才到。水位要覆盖两段等待。"
flowchart TB
  commit["第 0 秒提交 v2"]
  commit --> early["此时已持有 v1"]
  commit --> late["第 5 秒前夕<br/>仍读到 v1"]
  early --> a["最迟第 2 秒<br/>请求回填 v1"]
  late --> b["接近第 7 秒<br/>请求回填 v1"]
  class commit state
  class early,late actor
  class b risk
```

### 日志 CDC 与事务发件箱补删

数据库提交后、应用发出失效前崩溃，会丢掉唯一一次删键机会。可以从数据库变更日志读取已提交更新，或在调价事务内写一条包含商品 ID 与新版本的**事务发件箱**（transactional outbox）记录。后者把业务变更和失效意图一起提交，投递可以交给独立进程；同样可以用 Debezium 读取发件箱，再按商品 ID 设置消息键。两种方法可以组合。[^outbox][^debezium]

消费者先在缓存中应用版本检查，再确认消费位点。若因水位缺失而拒绝操作，先恢复权威基线，或将事件保留待重试；不能把这次拒绝当成已成功失效。两步之间崩溃会导致重放，前述脚本会忽略重复或落后的失效。前提是事件留存覆盖停机时间，故障后可继续消费；位点断档时要重新建立基线。更完整的双写分析见[事务发件箱](/posts/database-internals/denormalization-query-oriented-modeling/#双写原子性陷阱与事务发件箱)。

### 陈旧预算与权威读分流

普通详情可容忍一次传播延迟。要承诺硬性的新鲜度上限，还需追踪从提交到实际可读视图的进度，并在进度未知或落后超限时切换到权威读、拒绝请求或按业务约定降级。只监测延迟分位数只能衡量达标比例。

商家改价后要立即看见自己的写入，可携带提交版本，在缓存或副本达到该版本后读取，否则回到主库。这提供[会话写后读](/posts/database-internals/replication-ha-consensus-foundations/#会话一致性保证写后读单调读与一致前缀读)。结算则需要订单事务验证成交价并完成提交。即使刚从主库读过价格，若在事务外先读后写，两步之间仍可能再次调价。

下一篇[《缓存系统（四）：穿透、击穿与批量失效》](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/)考察删键之后的另一笔成本：同一商品第一次未命中时，有多少请求会同时去查数据库？

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版），第 5 章讨论会话写后读，第 9 章讨论线性一致性，第 11 章讨论从变更日志构建派生状态。
- [PostgreSQL 18: Logical Decoding Concepts](https://www.postgresql.org/docs/18/logicaldecoding-explanation.html)——理解 WAL 逻辑复制槽如何生成至少一次投递的有序变更流并管理位点确认

[^rest]: [RFC 9111 §5.2.2.1](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2.1) 定义响应指令 `max-age` 指定的新鲜寿命。
[^store]: Oracle Coherence，[Caching Data Sources](https://docs.oracle.com/en/middleware/standalone/coherence/26.1.0/develop-applications/caching-data-sources.html)，分别说明 read-through 的加载责任、write-through 的同步确认和 write-behind 的延后写入。
[^aside]: Microsoft Azure Architecture Center，[Cache-Aside pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/cache-aside)——定义由应用负责按需加载和先更新数据库再失效缓存的旁路模式，并指出它不提供两处之间的原子一致性。
[^lease]: Nishtala 等，[Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)（NSDI 2013）——§3.2.1 描述 64 位租约令牌在 `delete` 失效时拒绝 `stale sets` 以及限制同键并发回源频率的机制。
[^meta]: Meta Engineering，[Cache made consistent](https://engineering.fb.com/2022/06/08/core-infra/cache-made-consistent/)——用回填与失效交错说明版本知识被淘汰后旧值为何会回流。
[^pgxid]: [PostgreSQL 18 事务标识](https://www.postgresql.org/docs/18/transaction-id.html) 说明事务 ID 的分配时机及其与事务开始顺序的区别。
[^eval]: [Redis Lua scripting](https://redis.io/docs/latest/develop/programmability/eval-intro/) 说明脚本的原子执行、键参数和集群键的约束。
[^outbox]: Chris Richardson，[Pattern: Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html)——阐述在同一本地 ACID 事务中同时更新业务表与发件箱表以消除双写原子性裂口的模式。
[^debezium]: [Debezium Reference: Outbox Event Router](https://github.com/debezium/debezium/blob/main/documentation/modules/ROOT/pages/transformations/outbox-event-router.adoc)——说明默认用 `aggregateid` 作为发件箱消息的键，按 `aggregatetype` 路由到主题。
