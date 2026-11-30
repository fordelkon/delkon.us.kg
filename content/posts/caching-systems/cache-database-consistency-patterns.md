---
title: "缓存系统（三）：读写策略、失效竞态与版本水位"
description: "把一张商品调价单拆成提交、删键和回填三个动作，用屏障重现旧价复活，再比较租约和版本水位各自能拒绝哪一种旧读。"
publishDate: "2027-01-19T12:00:00+08:00"
tags: [caching, database, concurrency]
---

商品 A17 从 99 元降到 79 元。后台显示提交成功，缓存的删除请求也成功了。过了一秒刷新详情页，**第一次读是 99 元，第二次竟然也是 99 元**。第一次可以解释为请求发出得早；第二次明明发在调价之后，旧价是从哪里来的？查日志时，不能把删键当作这条时间线的最后一步。

## 谁负责读、写和填充

先定一个契约：详情页允许短暂显示旧价，结算按订单事务认可的价格执行，不以详情页的命中作为成交依据。同一个 `price:A17`，读路径决定谁在缺失时加载，写路径决定何时向调价者确认。比较每一行时，都要看确认发生在哪里。

| 路径 | 谁做什么 | 调用方拿到成功时知道什么 |
| --- | --- | --- |
| **旁路缓存**（cache-aside） | 应用查缓存，缺失就查库并回填；调价先提交数据库，再删键 | 数据库提交与缓存删除是两次操作；应用负责补偿[^aside] |
| **穿透读**（read-through） | 应用只读一个入口；该入口的加载器在缺失时查库、填值 | 调用方少写一条分支，加载器却仍可能读到旧快照[^store] |
| **直写**（write-through） | 写入口同步写到权威存储，并按约定更新缓存 | 若约定两处完成才应答，延迟包含两处；部分失败仍要有恢复规则[^store] |
| **回写**（write-behind） | 先接纳写入，稍后批量落到权威存储 | 应答不代表已落库；若唯一副本是内存队列，重启会丢已确认的调价[^store] |

接下来假定两个读者都已抵达商品服务。如果客户端还在复用 [HTTP 缓存中的响应](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)，它看到的价格还受另一套新鲜度规则约束。

读入口可以配直写，也可以配回写。回写若要承诺不丢调价，就要先持久记录待写操作再确认，按商品排序或在落库时按版本拒绝倒退，支持重复投递，并给积压设上限。批量合并适合“最终价格设为 79”，不适合直接吞掉“扣减一次库存”之类有独立意义的操作。

## 删除成功之后，谁又写了一次

先删后提交有个明显的空隙：读者恰在空隙内查到旧库值并回填，提交后没人再删。换成先提交再删除，可以封住这个空隙，却封不住下面这个。图里 `v1` 和 `v2` 是同一商品的行版本，不是两个时刻的系统时钟。

```mermaid title="同一旧价回到缓存的两条路径" description="两次读取都未命中缓存。原读者的旧值来自提交前的主库，延迟发生在回填；新读者的读取发生在删键之后，延迟来自副本重放。"
flowchart TB
 old["读者查主库<br/>取得 v1"] --> del1["写者提交 v2<br/>再删除缓存键"]
 del1 --> late["原读者恢复执行<br/>回填手里的 v1"]
 del2["写者提交 v2<br/>再删除缓存键"] --> replica["新读者查副本<br/>仍取得 v1"]
 replica --> fresh["新读者立即<br/>回填刚读到的 v1"]
 late --> cached["缓存再次命中 v1"]
 fresh --> cached
 class del1,del2 state
 class old,replica resource
 class cached risk
```

写方若改成“更新缓存”而不是删除，也得处理并发写：两笔调价在主库按 `v2 → v3` 提交，对缓存的写却可能按 `v3 → v2` 到达。单次 `SET` 或 `DEL` 可以有明确的[线性化点](/posts/concurrency/deadlock-livelock-correctness/)，三方之间的整套读改写却没有因此变成一个原子动作。

## 代次拦截旧请求，水位拦截旧数据

对第一条时间线，可以在未命中时发一张只对这次填充有效的票。失效动作撤销旧票；缓存只接受持有效票的回填。Facebook 的 Memcache 租约就是为迟到的写入和同键争抢设计的；这里用**代次**（generation）来解释撤票，不把它等同于数据库行版本[^lease]。第二条时间线的票却是删键后新领的，票有效，读到的仍是旧数据。

要区分它们，得保留**版本水位**（version watermark）：“A17 已经见过至少 `v2`”。源数据和版本必须来自同一次读；假设每次调价在同一商品行事务里递增版本，删除后重建商品也不能把旧编号和旧版本空间直接复用。数据库事务编号不能随意代替这个约定，更不能拿 A17 的版本与 B09 比新旧。以单键为单位，在一个原子步骤中比较水位并安装值，同时把水位提高到已接纳版本。乱序失效取较大版本，不能降低水位或删除一个更高版本的值。

下面用 Python 的两个事件固定交错，不靠机器恰好调度得够慢。`read` 表示读者已拿到旧快照，`deleted` 表示写者已提交并删键。每次 `run` 都从空缓存开始。先预测最后一组：版本策略没改，只把它赖以比较的元数据丢了，会怎样？

```python
import asyncio

async def run(policy, late_replica=False, lose_metadata=False):
    db = floor = epoch = 1
    slot = None
    read, deleted = asyncio.Event(), asyncio.Event()

    def fill(ticket, version):
        nonlocal slot, floor
        if policy == 'ticket' and ticket != epoch:
            return False
        if policy == 'version' and version < floor:
            return False
        slot, floor = version, max(floor, version)
        return True

    async def reader():
        if late_replica:
            await deleted.wait()
        ticket, snapshot = epoch, 1 if late_replica else db
        read.set()
        await deleted.wait()
        return fill(ticket, snapshot)

    async def writer():
        nonlocal db, epoch, floor, slot
        if not late_replica:
            await read.wait()
        db, epoch, floor, slot = 2, 2, 2, None
        if lose_metadata:
            floor = 0
        deleted.set()

    accepted, _ = await asyncio.gather(reader(), writer())
    before_retry = slot
    retried = fill(epoch, db)
    assert retried and slot == 2
    return accepted, before_retry

for args, expected in [
    (('plain',), (True, 1)), (('ticket',), (False, None)),
    (('ticket', True), (True, 1)), (('version', True), (False, None)),
    (('version', True, True), (True, 1)),
]:
    result = asyncio.run(run(*args))
    assert result == expected
    print(args, result)
```

本地运行的五组断言均通过。空值不代表“最新价格不存在”，只代表“这里没有价格”；把水位也丢掉，第五组就和没有保护时一样接受 `v1`。实验的比较与写入之间没有 `await`，集中在一个事件循环；分开向远端发 `GET` 和 `SET` 不具有相同保证。拒绝旧回填也不等于这次读者已经拿到新价：若请求要求至少 `v2`，应改查可信来源，或在期限内等到副本追上。

## 让水位活得比旧读更久

把版本塞进普通缓存值然后一起删掉，不能实现水位。即使不显式删除，[容量淘汰](/posts/caching-systems/eviction-policies-memory-layout/)也会抹去“曾见过更新值”的知识；Meta 记录过这种失序与淘汰叠加的情形[^meta]。一种取舍是把水位放到独立于可淘汰值的持久分区，由同一分区串行处理检查与发布。重启先恢复水位，再开放回填；未知水位不能当零，应查主库重新建立基线，恢复期间宁可暂时绕过缓存。若无法原子协调这两份状态，就不能声称实现了上述检查。

这仍有传播空窗：数据库已经提交，水位更新事件还没到。需要可追赶的提交记录、消费进度与幂等重放，才能在应用提交后崩溃时补上删除；它们不承诺提交瞬间所有读者看见新值。二次延迟删除只能删掉第二次删除**之前**回来的旧填充；[固定 TTL 从填充时开始](/posts/caching-systems/eviction-policies-memory-layout/)，落后副本若不断续填，旧价的总年龄并不受一次 TTL 限制。给普通详情页定可测的陈旧预算，给结算保留权威读路径，比承诺“一律延迟删两次就一致”更容易核验。

[^aside]: Microsoft Azure Architecture Center，[Cache-Aside pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/cache-aside)，说明由应用加载、先更新存储再失效的次序，以及它不保证两处一致。
[^store]: Oracle Coherence，[Caching Data Sources](https://docs.oracle.com/en/middleware/standalone/coherence/26.1.0/develop-applications/caching-data-sources.html)，分别说明 read-through 的加载责任、write-through 的同步确认和 write-behind 队列的延后写入。
[^lease]: Nishtala 等，[Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf)，§3.2.1 描述租约如何约束 stale sets，与普通按时长缓存不同。
[^meta]: Meta Engineering，[Cache made consistent](https://engineering.fb.com/2022/06/08/core-infra/cache-made-consistent/)，用失效与回填竞争说明淘汰版本知识为何会让旧值回流。
