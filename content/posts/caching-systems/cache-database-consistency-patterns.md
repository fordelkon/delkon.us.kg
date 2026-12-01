---
title: "缓存系统（三）：读写策略、失效竞态与版本水位"
description: "把一张商品调价单拆成提交、删键和回填三个动作，用屏障重现旧价复活，再比较租约和版本水位各自能拒绝哪一种旧读。"
publishDate: "2027-01-19T12:00:00+08:00"
tags: [caching, database, concurrency, python]
---

商品 `A17` 从 99 元降到 79 元。数据库已经提交改价，缓存删键也成功，但之后连续两次刷新详情页，显示的仍是 99 元。第一次或许读得太早。第二次明明在删键之后，旧价又是从哪里来的？

[固定 TTL](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)从写入缓存时起算。旧数据晚到时，照样能得到一轮新的 TTL。接下来沿调价、删键和回填三步找出旧价复现的路径，再用租约代次和版本水位分别拦截旧请求和旧数据。

详情页允许短暂显示旧价，结算按订单事务认可的价格执行。下面比较各策略由谁处理缺失，以及在哪一步确认调价。

## 读写职责划分与策略组合

商品详情可以接受有界陈旧，订单提交与结算按数据库事务中的权威价格执行。即便商品服务已经更新 `price:A17`，浏览器、代理和 CDN 仍可能依据各自的 `max-age` 复用 99 元的响应[^rest]。下文只考察已到达商品服务的请求。外围复用规则见 [HTTP 缓存](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)。

读路径关心未命中时由谁查库，可以由应用负责，也可以由缓存的加载器负责。写路径关心何时写库、何时向调用方确认，常见选择包括直写和回写。本文用「读穿透」指 read-through 加载模式，[缓存穿透](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#拦截无效回源负缓存与布隆过滤器)则指无效键穿过缓存打到数据库。

### 读路径：旁路缓存与读穿透的分工

| 策略组合 | 谁负责读库与填充 | 谁负责写库与更新缓存 | 典型失败模式与边界 |
| --- | --- | --- | --- |
| **旁路缓存**（cache-aside） | 应用先查缓存，未命中再查数据库并回填 | 应用先写数据库，再删除（或失效）缓存键[^aside] | 提交成功与删键之间的双写裂口；并发未命中或读滞后副本引发旧值回填 |
| **读穿透**（read-through）[^store] | 应用只读缓存入口，由缓存内置加载器在未命中时查库填值 | 常与直写或回写配对，也可配独立失效事件 | 简化调用方分支并天然衔接同键加载合并，但加载器若读到旧快照同样会写回旧值 |
| **直写**（write-through） | 通常与读穿透配合，未命中时再由加载器回源 | 写入口同步写数据库并同步更新缓存，两步都完成才应答 | 跨存储无两阶段提交时仍可能一成一败；并发写交错重排会写回旧版本；冷键也会被提前写满 |
| **回写**（write-behind） | 应用读缓存，未命中则回源加载；脏数据未刷盘前直接从缓存读取 | 写入口先改缓存并立即确认，后台线程异步批量刷入数据库 | 未刷盘前节点宕机丢已确认写入；内存淘汰或异步约束失败引发数据丢失或静默错写 |

旁路缓存之所以成为线上最常见的默认选型，是因为它把缓存视为「可随时清空、按需懒加载的加速层」：即使缓存整体不可用，应用依然保有直连数据库的完整代码路径[^aside]。代价是两套存储的协调职责完全落在应用代码上——数据库事务提交与随后的 `DEL` 命令之间不存在跨系统原子性，一旦进程在提交后、删键前崩溃或遇到网络超时，旧值就会滞留在缓存里直到 TTL 过期。

读穿透把未命中时的回源逻辑收拢进缓存层内部，让业务代码只面向单一接口读数据，并更容易在加载器层集中做请求合并。然而，「少写一个 `if miss` 分支」并没有消除并发读写竞态：只要加载器拿到的是提交前的数据库快照或滞后副本，它同样会把 99 元写入缓存。

### 写路径：直写的一致性错觉与回写的四大债务

直写常被误以为「既然写入口同步改了缓存和数据库，两者就永远一致」。在没有跨存储分布式事务（例如针对缓存和关系库同时做两阶段提交）的前提下，直写面对两条结构性裂口：

1. **非原子分叉**：无论先写缓存还是先写数据库，第一步成功而第二步失败（连接超时、数据库约束回滚）都会让两侧立刻分叉；若把缓存修改放进数据库事务内部等待往返，则会拉长数据库锁与事务持有时间。
2. **并发写乱序覆盖**：两笔调价 `v2` 与 `v3` 并发执行，数据库事务按 `v2 → v3` 的提交序生效，但两条写缓存请求经过不同线程调度后，可能按 `v3 → v2` 的逆序抵达缓存，导致缓存最终停在旧版本 `v2`。此外，冷门商品改价时无条件写入缓存，还会挤占热集合的有限内存。

回写也称 write-back。应用先写缓存并确认，再由后台攒批落库。批量写可以减少数据库往返，但延长了确认到持久化之间的窗口。采用回写时，需要处理以下四项约束：

- **持久性缺口**：确认先于落盘，若缓存只存在易失内存中，节点宕机或进程重启会直接丢失已经向调用方确认的修改。要保不丢，必须先将待写变更落盘到持久队列或预写日志。
- **脏条目淘汰风险**：未刷盘的条目属于**脏条目**（dirty entry）。当缓存触发容量压力时，[容量淘汰](/posts/caching-systems/eviction-policies-memory-layout/)绝不能悄无声息地驱逐尚未落库的脏条目，必须先阻塞刷盘或分离不可淘汰的写缓冲。
- **异步校验失败**：唯一键冲突、外键缺失或余额检查失败在异步落库时才暴露，而上游早已收到成功应答，必须配备死信队列与业务补偿路径。
- **顺序、幂等与背压**：同一实体的多次更新必须按键保持先后顺序或附带版本校验防止旧写覆盖新写；刷库任务可能因网络重试而重复投递，因此落库语句必须幂等；下游慢时队列必须有界并触发背压。更关键的是语义边界：把多次更新合并成「最终价设为 79」成立，把多次「扣减 1 件库存」合并成一个状态覆盖则会丢失独立业务事件。

两个读者都已抵达商品服务。若浏览器还在复用 [HTTP 缓存中的响应](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)，价格还受另一套新鲜度规则约束。

<span id="删除成功之后谁又写了一次"></span>

## 旁路缓存的失效竞态与延迟双删

回到最普遍的旁路缓存写路径。既然写库和删缓存分成两步，到底应该先删还是先写？为什么很多团队尝试过直接更新缓存或「延迟双删」，线上还是偶发旧值复活？

### 先删后写、先写后删与写时更新的竞态剖面

- **先删缓存，再更新数据库**：中间暴露出一个很宽的窗口。读者在 `DEL` 之后、数据库 `COMMIT` 之前未命中缓存，从数据库读到旧价 `v1`；写者随后提交 `v2` 并结束流程，不再发第二次删除；读者紧接着把 `v1` 写回缓存。除非依赖后续写入或 TTL，否则旧价将长期驻留。
- **先提交数据库，再删除缓存**：提交后的新主库快照可以读到 `v2`，也避开了先删后写时的空档。旧值仍可能通过两条路径回到缓存：
  - **路径 1：主库读得早，回填得晚。** 缓存为空时，读者 `A` 先从主库读到 `v1`。写者提交 `v2` 并删键，读者 `A` 此时还在等调度或网络。等它执行 `SET v1`，删键已经结束。
  - **路径 2：删键后读到滞后副本。** 写者提交 `v2` 并成功删键。新到的读者 `B` 未命中缓存，于是查询只读副本。副本的 `replay_lsn` 尚未追上这笔提交，`B` 便读到 `v1` 并立刻回填。这条路径只需要[异步复制滞后](/posts/database-internals/replication-ha-consensus-foundations/#复制进度同步边界与读一致性)。
- **先提交数据库，再直接更新缓存**（Update-Cache）：不仅同样挡不住路径 1 和路径 2 的慢回填覆盖，还会额外引入并发写的写—写重排（数据库按 `v2 → v3` 提交，缓存却按 `SET v3 → SET v2` 覆盖），同时每次改价都要在写路径构造并序列化完整缓存对象，造成冷键写放大。

单次 `SET` 或 `DEL` 在缓存服务端有明确的[线性化点](/posts/concurrency/deadlock-livelock-correctness/#线性化点完整操作何时生效)，但跨越应用、数据库与缓存三方的整组「读—改—删 / 填」步骤并不会因此合成一个原子操作。

```mermaid title="先提交再删键后，旧价复活的两条时序" description="路径 1 展示并发时间交错：读者 A 在提交前读取主库 v1，经历进程停顿后在删键后完成回填。路径 2 展示复制追赶延迟：写者已删键，但新读者 B 命中了尚未重放 v2 的只读副本，同样把 v1 写回缓存。"
sequenceDiagram
  participant A as 读者 A
  participant W as 写者
  participant B as 读者 B
  participant C as 缓存
  participant P as 主库
  participant R as 异步副本
  Note over A,R: 路径 1：并发未命中与延迟回填
  A->>C: GET price:A17
  C-->>A: miss
  A->>P: SELECT price (提交前)
  P-->>A: v1 (99 元)
  W->>P: COMMIT price=79 (v2)
  W->>C: DEL price:A17 → OK
  Note over A: GC 停顿或网络抖动后恢复
  A->>C: SET price:A17 = v1
  Note over C: 旧值 v1 复活并滞留
  Note over A,R: 路径 2：删键后命中滞后副本
  W->>P: COMMIT price=79 (v2)
  W->>C: DEL price:A17 → OK
  B->>C: GET price:A17
  C-->>B: miss (删键后发生)
  B->>R: SELECT price (未重放 v2)
  R-->>B: v1 (99 元)
  B->>C: SET price:A17 = v1
  Note over C: 新请求再次把 v1 填回缓存
```

### 延迟双删为什么不能兜底一致性

为了补救先删后写或并发回填的漏洞，常见的经验做法是**延迟双删**（delayed double delete）：

1. 先执行第一次 `DEL`，清除当前缓存条目；
2. 写入并提交数据库事务；
3. 等待一段固定延迟 $\Delta$（例如 500 毫秒）；
4. 再执行第二次 `DEL`，试图抹掉延迟窗口内被填回去的旧值。

:::caution[延迟双删无法给陈旧时长封顶]

具体盲区有四条：

1. **只删得掉发生在第二次 `DEL` 之前的回填**：若路径 1 中的延迟读者遭遇长于 $\Delta$ 的 GC 停顿、线程池排队或慢网络，它的 `SET v1` 落在第二次 `DEL` 之后，依然会干净地留在缓存里。
2. **进程崩溃直接丢掉第二次删除**：如果等待 $\Delta$ 的是应用内存里的 `sleep` 或定时任务，进程在提交后重启、OOM 或缩容就会丢失第二次 `DEL`。即便把第二次删除转交异步延迟消息，也只能解决通知存活问题，无法缩短数据面已经存在的滞后窗口。
3. **滞后副本续填与固定 TTL 叠加，旧价总寿命无上界**：在路径 2 下，如果只读副本的复制延迟超过 $\Delta$，第二次 `DEL` 执行完以后，新到的读者 `B` 还是会从副本拿到 `v1` 并填回缓存。更隐蔽的是，正如[条目生命周期与 TTL 机制](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)所指出的，固定 TTL 从每次填充时刻重新起算——只要副本一直落后或反复触发重建，99 元就能靠「过期—重查滞后副本—重新写入一整轮 TTL」持续续命，实际陈旧时长并不受单次 TTL 约束。
4. **$\Delta$ 长度与写入延迟或窗宽两难**：把 $\Delta$ 设得很大以覆盖极端长尾停顿，同步等待会拖垮写接口延迟，异步等待则会拉长空缓存期、放大数据库回源压力。

## 代次拦截旧请求，水位拦截旧数据

既然问题出在缓存无法分辨「迟到的填充」与「滞后的副本」，解法就必须让缓存具备拒绝旧值的判别依据。

### 租约代次与单调版本水位的边界

未命中时，缓存可以向回源请求发放一张携带当前**代次**（generation）的令牌。失效时推进代次，随后只允许持有效令牌的请求回填。Facebook 的 Memcache **租约**（lease）就是这样做的。服务端在未命中时发放 64 位令牌，收到 `delete` 后拒绝使用旧令牌的回填。同一机制还能限制令牌发放频率，详见[跨进程合并](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#进程内去重陷阱与跨进程合并)[^lease]。

然而，代次只能证明「这张令牌是在最近一次失效之后领的」，不能证明「拿着新令牌读到的数据就是最新提交」。观察上文路径 2：写者删键并刷新代次之后，读者 `B` 才进来未命中，领到了完全合法的新令牌，随后却从落后几百毫秒的异步副本里读出了 `v1`。缓存核对令牌有效，于是放心地把 `v1` 写了进去。此外，Memcache 租约状态存放在可淘汰的易失缓存内存中，一旦连带状态一起被容量淘汰或实例重启清空，代次约束也会随之消失[^meta]。

要拦住这两条路径，缓存可为每个键记录一个**版本水位**（version watermark）`floor`。它表示允许回填的最低版本，随着已确认的版本推进。低于水位的回填和乱序失效不再改动缓存。这依赖以下五项约束：

1. **数据与版本同快照读取**：负载字段与 `version` 必须来自数据库里的同一次查询快照（例如单条 `SELECT price, version FROM items WHERE sku = $1`）。若第一条 SQL 查价格、第二条 SQL 查版本，并发调价就会拼出「`v1` 的 99 元配 `v2` 的版本号」，把毒数据永久封入缓存。
2. **单实体单调递增，禁止复用旧主键与版本号**：每次更新必须在同一事务内让该行的 `version` 严格递增；删除实体后若允许重建，绝不能把同一个业务主键重置回 `version = 1`（应改用墓碑标记、不可复用标识或跨删延续单调序列），否则重生的 `v1` 会直接被旧水位拒绝或破坏因果序。
3. **不以系统墙钟或数据库事务号直接替代行版本**：各主机间的系统时间会因 NTP 回拨、时钟漂移和粒度并发出现倒退或撞号；数据库事务号（如 PostgreSQL 的 `pg_current_xact_id()`）是在事务首次修改数据时**分配**的，而非按**提交顺序**生成[^pgxid]——早分配晚提交的长事务会让较小 `xid` 晚于较大 `xid` 落入可见快照（参见 [MVCC 快照结构与 XID 可见性](/posts/database-internals/mvcc-snapshot-isolation-ssi/#pg_snapshot-结构与-xid-可见性不等式)），甚至跨表、跨回卷周期失去单调可比性。行级版本列随该行受行锁保护的更新单调推进，才与可见状态变化一一对齐。
4. **禁止跨实体比较或拼接无界复合版本**：`A17` 的水位不能拿来衡量 `B09`；若一个缓存对象由商品表与店铺表拼装而成，只记录商品版本号无法拦截店铺字段的旧回填。Meta 在生产缓存一致性演进中同样指出，复合视图与多键失效需要显式追踪版本依赖，否则局部旧值仍会回流[^meta]。
5. **单键原子比较并安装，乱序失效只升不降**：应用端先 `GET floor` 再发 `SET` 会重新裂开检查—写入竞态，必须用服务端单键原子脚本完成。乱序到达的失效消息只能把 `floor` 推进到较大版本，绝不能把 `floor` 调低，更不能用旧版本的失效去删除缓存中已经存着的更高版本值。

Redis 可以用 Lua 脚本 `EVAL` 或 Redis 7 起提供的 Redis Functions `FCALL` 原子完成水位校验[^eval][^redis-fn]。函数库随 RDB 或 AOF 保存，也会同步到副本。`EVAL` 的脚本缓存则由客户端在需要时重载。下面演示已知水位的回填检查：

```lua title="Lua 单键水位检查与保护性失效"
-- KEYS[1] is the data key; KEYS[2] is the watermark key.
-- ARGV contains {value, version, value_ttl_ms}.
local floor = tonumber(redis.call('GET', KEYS[2]))
if not floor then
  return 0
end
local ver = tonumber(ARGV[2])
if ver < floor then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[3])
redis.call('SET', KEYS[2], ver)
return 1
```

回填前先初始化水位。脚本遇到缺失水位会拒绝回填，并让请求走权威读。示例中的版本号必须是 Lua 能精确表示的整数。处理异步失效时，当 `inv_ver` 大于当前水位，推进水位并删掉旧值；相同或更低的失效版本不再触发删除。使用 Redis Cluster 时，可用 `price:{A17}` 和 `wm:{A17}` 让两个键落在同一个槽。

### 实验：异步交错下代次与水位的校验对比

下面用 Python 的 `asyncio.Event` 把并发交错固定下来，不靠碰巧卡顿来复现问题。与真实链路对齐，实验把写者的**数据库提交（`committed`）**和**异步失效抵达缓存（`invalidated`）**拆成两步：

- `read_cache()` 模拟后续读请求查缓存：一旦缓存里已经被污染为 `slot = 1`，后续读请求会直接命中缓存并返回 `1`，**不会自动回源或自愈**；只有在 `read_cache()` 返回 `None`（未命中）时，下一次读请求才回主库并尝试回填。
- 第 6 组 `late_invalidation=True` 专门模拟数据库提交已经完成、但 CDC / 发件箱失效消息还在途的那段传播空窗：期间滞后副本读 `v1` 会先暂时写入缓存，随后迟到的 `invalidate(2)` 抵达时再把它清掉并抬高 `floor`。

先预测第 5 组和第 6 组的 `(accepted, cached_hit, final_hit)` 三元组分别是什么，再对照运行结果：

```python title="cache_race_simulation.py"
import asyncio


async def run(policy, late_replica=False, lose_metadata=False, late_invalidation=False):
    db = floor = epoch = 1
    slot = None
    read, committed, invalidated, filled = (asyncio.Event() for _ in range(4))

    def read_cache():
        return slot

    def fill(ticket, version):
        nonlocal slot, floor
        if policy == "ticket" and ticket != epoch:
            return False
        if policy == "version" and version < floor:
            return False
        slot, floor = version, max(floor, version)
        return True

    def invalidate(ver):
        nonlocal epoch, floor, slot
        epoch += 1
        floor = 0 if lose_metadata else max(floor, ver)
        if policy != "version" or (slot is not None and slot < ver):
            slot = None

    async def reader():
        if late_replica:
            await invalidated.wait()
        elif late_invalidation:
            await committed.wait()
        ticket = epoch
        snapshot = 1 if (late_replica or late_invalidation) else db
        read.set()
        if not late_invalidation:
            await invalidated.wait()
        ok = fill(ticket, snapshot)
        filled.set()
        return ok

    async def writer():
        nonlocal db
        if not (late_replica or late_invalidation):
            await read.wait()
        db = 2
        committed.set()
        if late_invalidation:
            await filled.wait()
        invalidate(2)
        invalidated.set()

    accepted, _ = await asyncio.gather(reader(), writer())
    cached_hit = read_cache()
    if cached_hit is None:
        retried = fill(epoch, db)
        assert retried and slot == db
    final_hit = read_cache()
    return accepted, cached_hit, final_hit


for args, expected in [
    (("plain",), (True, 1, 1)),
    (("ticket",), (False, None, 2)),
    (("ticket", True), (True, 1, 1)),
    (("version", True), (False, None, 2)),
    (("version", True, True), (True, 1, 1)),
    (("version", False, False, True), (True, None, 2)),
]:
    result = asyncio.run(run(*args))
    assert result == expected, (args, result, expected)
    print(args, result)
```

本地用 Python 3 运行六组断言全部通过，输出如下：

```text
('plain',) (True, 1, 1)
('ticket',) (False, None, 2)
('ticket', True) (True, 1, 1)
('version', True) (False, None, 2)
('version', True, True) (True, 1, 1)
('version', False, False, True) (True, None, 2)
```

把六组结果连起来看，边界一目了然：

1. **第 1 组（无保护，路径 1）**：`fill` 返回 `True`，`cached_hit` 变成 `1`，后续 `read_cache()` 直接命中返回 `1`——旧值一旦入驻并不会自己好起来，只能等下一次失效或 TTL 到期。
2. **第 2、3 组（租约代次对照）**：第 2 组成功拦截了路径 1 的旧请求（`cached_hit` 为 `None`，重读主库恢复 `2`）；但第 3 组换上路径 2 后，删键后刚领的新令牌依然放行了来自滞后副本的 `v1`。
3. **第 4、5 组（版本水位与元数据丢失对照）**：第 4 组在水位 `floor=2` 下拒绝了滞后副本的 `v1`；第 5 组仅仅模拟一次淘汰或重启抹掉了水位元数据（`floor = 0`），策略逻辑一行没改，结果却退化回和第 1 组一样被毒化为 `(True, 1, 1)`。
4. **第 6 组（传播空窗对照）**：在数据库提交 `db = 2` 到 `invalidate(2)` 到达的缝隙里，读请求确实先把 `1` 填进了缓存（`accepted=True`），但紧接着到达的 `invalidate(2)` 按版本号对比清除了更旧的 `slot=1` 并抬高了 `floor=2`，从而使 `cached_hit` 回到 `None`、下一次读取安全恢复为 `2`。反之，如果这封 `invalidate(2)` 在网络或进程崩溃中彻底丢了，第 6 组就会当场退化成 `(True, 1, 1)`。

最后需补上一句实现边界：实验里的 `fill` 和 `invalidate` 之所以没有竞态，是因为它们在单个事件循环中同步执行、中间没有 `await`；在真实的 Redis 客户端里，切忌拆成先 `GET` 再 `SET` 两次往返，必须用上一节的 Lua / Redis Functions 在服务端原子完成。

## 让水位活得比旧读更久

第 5 组和第 6 组实验共同指向最后一块拼图：版本水位必须比任何一条旧读路径活得更久，而且失效通知绝不能在数据库提交后神秘消失。

### 独立持久水位与最大陈旧 TTL 回收

把版本号直接打包放进普通缓存值里、失效时一起 `DEL`，相当于每次删键顺手撕掉了水位基线；即便不主动删键，[内存压力触发的淘汰与碎片整理](/posts/caching-systems/eviction-policies-memory-layout/#内存布局元数据开销与碎片)同样会把水位连同缓存值一起驱逐。Meta 的线上故障复盘正是这种失效竞态与容量淘汰叠加的结果[^meta]。

**数据键与水位键分治**时，可以在同一 Redis 实例使用 `volatile-*` 策略。数据键带 TTL，可参加容量淘汰；水位键不设过期期限，由应用在安全期过后回收。若用 Lua 或 Redis Function 同时更新两个键，在 Cluster 中还要保证它们同槽。水位放在独立存储时，就需要另行设计跨存储协议。

实例重启或新分区上线时，先恢复水位基线再开放回填。若水位状态未知，暂停该键的缓存回填并直查主库，直到重建水位或确认安全期已过。

永久保存水位会让元数据随键空间增长。设水位保留时长为 $W$，它至少要覆盖仍可能出现旧读的时间：

$$
W > R + L + D.
$$

$R$ 是最长在途读取时间，包含停顿与排队。$L$ 是副本被摘除前允许的最大复制延迟，$D$ 是失效通知的最长投递延迟。只有系统能落实这些上限，且期间没有更新的变更需要保护，才可在等待 $W$ 后回收水位。

### 日志 CDC 与事务发件箱补删

要解决第 6 组实验尾部提到的问题——「万一应用在数据库 `COMMIT` 后、发 `DEL` 前崩溃了怎么办」——必须把失效触发点从易失的应用进程挪到持久化的提交日志上。线上主要有两条路线，在[《数据库内核（十一）：反规范化、CDC 与查询驱动读模型》](/posts/database-internals/denormalization-query-oriented-modeling/#双写原子性陷阱与事务发件箱)中也曾从写读模型角度做过对照：

- **基于日志的变更数据捕获**（log-based CDC）：由采集器（如 Debezium）直接读取数据库预写日志（PostgreSQL WAL 或 MySQL binlog）的已提交记录，向消息队列推送变更事件。优点是不改动业务事务代码、任何直接连库执行的改价脚本都会被捕获；缺点是消息形态紧耦合底层物理表结构，当一次业务调价涉及多张关联表或需要复杂缓存键路由时，仅凭单行表变更很难拼出完整的失效键清单。
- **事务发件箱**（Transactional Outbox）[^outbox]：应用在更新商品表的**同一个本地 ACID 事务**里，顺手向 `outbox` 表写入一条包含 `(aggregate_type, aggregate_id, version, payload)` 的待发失效事件——要么同提交、要么同回滚。为了避免轮询表带来的扫描负载与延迟，现代架构通常再用 WAL 日志采集器配合 Debezium 的 Outbox Event Router 提取 `outbox` 新增行并转成干净的事件流[^debezium]。

下游消费这些事件更新水位并删缓存时，依靠两点保证最终收敛：第一，消息中间件按 `aggregate_id`（即 `sku`）分区，让同一商品的多数事件顺序进入同一个消费者实例；第二，消费者采用至少一次投递，先在缓存侧原子推进水位并清理更旧缓存值，再提交消费位点。哪怕中途进程重启导致同一条事件重放，或者偶发跨分区重平衡引起乱序，单调水位检查也会把重复和倒退的消息变成安全的幂等空操作。

### 陈旧预算与权威读分流

就算引入了 Outbox + CDC + 持久水位，异步日志传播依然存在几毫秒到数百毫秒的真实窗口（第 6 组实验中 `accepted=True` 的那一瞬就是客观存在的）。在跨数据库与缓存的架构里，用外部锁强求「全局零毫秒绝对同步」，往往会把整个读路径拖回分布式锁的吞吐瓶颈。

更务实的划分是按业务契约拆开两条读路径：

- **容忍有界陈旧的读路径**：商品列表、类目筛选与普通详情浏览走缓存，用版本水位封死旧值长驻、用 CDC / Outbox 兜底收敛，并持续观测从数据库提交到缓存水位于副本生效的端到端延迟，确保其落在陈旧 SLA 预算内。
- **需要写后读或强一致的读路径**：下单结算核价、库存扣减校验、商家改价后的后台即时回显与权限验证，直接绕过缓存查询主库，或者通过主库提交 LSN 令牌等机制在[会话一致性保障](/posts/database-internals/replication-ha-consensus-foundations/#会话一致性保证写后读单调读与一致前缀读)下读取已追平快照。

而一旦我们用主动失效和有界 TTL 把过期旧价清理出缓存，一个新的麻烦紧接着就来了：每次删键或过期之后，若成百上千个并发读者在同一瞬间扑向空缓存，会发生什么？这就是下一篇要拆解的击穿、穿透、雪崩与热键治理问题。

## 总结

- 旁路缓存、读穿透、直写与回写划分的是读写路径上的数据控制权与确认时机：旁路缓存在 DB 提交与删键之间留有裂口；直写若无 2PC 仍会分叉或被并发写重排；回写虽省去同步落库延迟，却必须先还清持久缓冲、脏条目防淘汰、异步约束报错、保序幂等与背压五笔账。
- 先提交再删缓存仍存在两条旧价复活路径——并发未命中叠加上下文延迟回填（路径 1），以及删键后新请求命中异步滞后副本（路径 2）；延迟双删既挡不住长于 $\Delta$ 的线程停顿或进程崩溃，也管不住滞后副本不断续填新 TTL 带来的无界陈旧。
- 请求级租约代次只能拦截发起于失效前的旧回填（路径 1），无法识别删键后从滞后副本读到的旧数据（路径 2）；只有绑定在同一实体快照上的单调递增版本水位，配合单键原子 Lua / Function 检查且不被 `xid` 或墙钟混用，才能同时拦截两类旧值，且被毒化的缓存命中不会自愈。
- 水位要比可能回填的旧读活得更久。CDC 或事务发件箱负责补发失效，消费者按版本幂等更新。普通展示读使用有界陈旧的缓存，结算仍访问权威数据。

下一篇[《缓存系统（四）：穿透、击穿与批量失效》](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/)将从这里「删键与过期造成未命中」的出口继续往下追问：并发流量与恶意扫描如何把缓存缺失或单键过热放大成数据库和缓存分片的雪崩。

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第 7 章与第 12 章）——深入比较读己之写、线性化点与基于变更日志的派生状态构建原则
- [PostgreSQL 18: Logical Decoding Concepts](https://www.postgresql.org/docs/18/logicaldecoding-explanation.html)——理解 WAL 逻辑复制槽如何生成至少一次投递的有序变更流并管理位点确认

[^rest]: Roy Fielding，[REST §5.1.4：Cache](https://ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm#sec_5_1_4)——从客户端无状态约束推导引入缓存带来的往返收益与响应陈旧权衡。
[^store]: Oracle Coherence，[Caching Data Sources](https://docs.oracle.com/en/middleware/standalone/coherence/26.1.0/develop-applications/caching-data-sources.html)，分别说明 read-through 的加载责任、write-through 的同步确认和 write-behind 的延后写入。
[^aside]: Microsoft Azure Architecture Center，[Cache-Aside pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/cache-aside)——定义由应用负责按需加载和先更新数据库再失效缓存的旁路模式，并指出它不提供两处之间的原子一致性。
[^lease]: Nishtala 等，[Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)（NSDI 2013）——§3.2.1 描述 64 位租约令牌在 `delete` 失效时拒绝 `stale sets` 以及限制同键并发回源频率的机制。
[^meta]: Meta Engineering，[Cache made consistent](https://engineering.fb.com/2022/06/08/core-infra/cache-made-consistent/)——复盘大容量缓存下失效与回填竞态、复合数据依赖及版本知识被容量淘汰后的旧值回流问题。
[^pgxid]: [PostgreSQL 18: Transaction ID and Snapshot Information Functions](https://www.postgresql.org/docs/18/functions-info.html#FUNCTIONS-PG-SNAPSHOT)——说明事务 ID 在写入时分配而非按提交序递增，以及 `pg_snapshot` 如何据此判定可见性。
[^eval]: [Redis `EVAL`](https://redis.io/docs/latest/commands/eval/)——说明服务器内嵌 Lua 脚本在单线程命令循环上的原子执行与脚本缓存的易失边界。
[^redis-fn]: [Redis Functions](https://redis.io/docs/latest/develop/programmability/functions-intro/)——说明 Redis 7 起引入的函数库模型如何解决 `EVAL` 的命名管理、RDB/AOF 持久化与副本同步问题。
[^outbox]: Chris Richardson，[Pattern: Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html)——阐述在同一本地 ACID 事务中同时更新业务表与发件箱表以消除双写原子性裂口的模式。
[^debezium]: [Debezium Reference: Outbox Event Router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)——说明如何通过基于事务日志的 CDC 读取发件箱表、按 `aggregate_id` 路由分区并消除轮询开销。
