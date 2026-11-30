---
title: "数据库内核（十一）：反规范化、CDC 与查询驱动读模型"
description: "以规范化事实表与三维预算为起点，比较物化视图与增量维护边界、写热点分桶、JSONB 写放大与 GIN 索引，以及事务发件箱、幂等 CDC 水位投影与双向对账恢复，并附 PG 18.6 与 SQLite 实验。"
publishDate: "2027-01-18T12:00:00+08:00"
tags: ["database", "python"]
---

每天上午九点，运营看板每分钟刷新六十次，反复询问同一个问题：「租户 1 昨天卖了多少？」而订单明细表偶尔才有一笔客服金额更正。每次刷新都在原表上扫一遍明细再求和，答案绝对实时，但数据库在反复做同一遍加法。如果干脆把昨天的答案存成一行汇总，下一次读固然降成单行点查；真正难回答的问题才刚开始：订单补收 50 分以后，旧答案最多允许展示多久，由谁安全地把这 50 分补上去，如果消息重复投递或乱序到达又该如何算准？

前十篇主线已经走完单机引擎、事务恢复与分布式分片。本文是系列的**关联应用专题**：回到应用建模与内核存储的结合部，用**查询驱动读模型**把冗余数据纳入可核算的工程契约。

## 什么时候用冗余换读取：建模与预算

### 规范化事实源、历史快照与读模型边界

在[《数据库内核（二）：关系建模与规范化》](/posts/database-internals/relational-modeling-normalization/#从第一范式到第四范式)中，规范化表围绕[业务实体与函数依赖](/posts/database-internals/relational-modeling-normalization/#从业务规则建立-er-模型)设计，目标是消除插入、更新与删除异常——每条交易事实只在一个地方写一次。写模型解决的是**维护一致性**，却不一定契合报表高频查询的访问粒度：运营看板要的是 `(tenant, day)` 一行，而不是上万条明细。

**读模型**（read model）就是专为特定高频读法预塑的数据形状。它可以只是同一个 PostgreSQL 实例里的另一张汇总表或物化视图，不必一上来就拆分物理数据库或微服务。落地前必须先把口径写到能逐分核对的程度：订单以创建日还是付款日入账、总额是否扣除退款、不同币种能否直接相加（本文固定单一币种、以整数分存储、每笔订单的租户和入账日固定）。

设计表结构时，还要划清两类常被混淆的列：

- **历史快照属性（业务事实本身）**：例如收据行项目里记录成交瞬间商品名称的 `label_at_sale` 或成交单价 `unit_price_cents`。即便未来商品目录改名或涨价，历史订单的成交收据**绝不允许跟着改变**。这类字段属于不可变领域事实，不是反规范化冗余。
- **性能驱动冗余（可推导的派生副本）**：例如在 `orders` 表冗余保存 `customer_display_name`，或者按 `(tenant, day)` 预存总销售额。这类值完全可以从规范化基表通过连接或聚合推算出来，存下来只是为了省去读时计算，因此必然伴随着「基表改了、派生副本怎么追平」的同步债务。

:::note[历史成交属性不是反规范化冗余]
判断一个嵌套字段或冗余列是否需要异步同步，只问一个问题：**当源实体今天改名或改价时，十天前的那条记录应不应该跟着变？** 如果不应该，它就是历史事件快照，只需随交易一起落盘；如果应该，它才是需要维护刷新、版本号与对账预算的读模型副本。
:::

### 三维预算与可读模型 vs 可驱逐缓存

决定是否引入读模型之前，先对照[查询执行计划](/posts/database-internals/query-processing-execution/#解读-explain-与连接基数实验)看清直接查询的真实扫描代价：若租户每天只有几笔订单，在 `(tenant, day)` 上建复合索引做现算已经极快；只有在大租户日均数万行、读远多于写时，预存汇总才合算。选型前必须量化三维预算：

1. **读路径收益**：一个刷新周期内省掉多少次重复扫描、跨表连接或[跨分片扇出](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)。
2. **写路径放大**：每次源表增删改需要多写几条汇总行、更新多少个额外索引或触发多少行锁排队。
3. **陈旧窗口上限（Staleness SLA）**：业务界面容许展示几秒还是几分钟前的旧结果，是否需要附带展示数据截止水位。

```mermaid title="同一笔金额更正如何进入看板和对账" description="明细更正 +50 后，直接聚合在新的查询快照中读到更正。看板读取持久汇总，要等刷新或投影追上。对账时将两侧截到同一进度再比较。"
flowchart TB
 fact["订单明细更正 +50"] --> direct["按租户和日期<br/>聚合明细"]
 fact --> project["刷新或 CDC 投影"]
 project --> stored["更新日汇总"]
 stored --> dash["看板点查"]
 stored --> recon["同一截止点<br/>双向差集对账"]
 direct --> recon
 class fact,stored resource
 class project state
 class dash,recon result
```

切忌把**持久读模型**与[《缓存系统（一）：缓存的分类、分层与访问模式》](/posts/caching-systems/caching-taxonomy-access-patterns/#缓存是谁的保存的是什么)讨论的**可驱逐应用缓存**混为一谈：应用缓存会在内存不足或 TTL 到期时主动驱逐键，后续请求未命中（miss）便会自动回源数据库重建；而持久读模型没有「自动过期缺失后自愈」机制——一行存着旧值的汇总表如果没人刷新或投影，哪怕过了一周它依然返回错的旧答案。

## 物化视图、增量维护与写热点分桶

确定要保存预聚合结果后，PostgreSQL 提供了物化视图、同步/异步增量汇总表以及热点分桶等多种维护手段。

### 普通视图、物化视图与 CONCURRENTLY 刷新的边界

普通视图（`VIEW`）只保存一条命名 SQL 定义，每次查询时由规划器展开并直接访问基表，始终最新但没有物理加速效果。PostgreSQL 18 的**物化视图**（materialized view）则把查询结果真正物化存储为堆表，支持独立的 `ANALYZE` 与 B-树/GIN 等索引[^mv]。代价是基表发生 `UPDATE` 时物化视图**不会自动更新**，必须显式执行 `REFRESH MATERIALIZED VIEW` 重新计算整份视图定义并替换全部结果——哪怕全表一万行里只改了一笔订单的 50 分，默认刷新依然重算全表[^mv][^refresh]。

默认刷新会获取排他锁（`ACCESS EXCLUSIVE`）阻塞并发读取；加上 `CONCURRENTLY` 选项后，PostgreSQL 在后台生成一份新快照，并与现有物化视图做行级差异比较后再增量应用插入、更新与删除，使读者在刷新期间仍能读取旧快照[^refresh]。但 `CONCURRENTLY` 有三条硬性前提：视图必须已经被填充过、至少拥有一个**覆盖所有行且仅引用普通列**（不可是部分索引或纯表达式索引）的唯一索引（如 `(tenant, day)`），且同一张物化视图同一时间**只能运行一个刷新任务**[^refresh]。此外，若业务承诺「最多旧五分钟」，每五分钟启动一次刷新是不够的——总陈旧延迟必须按「调度间隔 + 刷新执行耗时 + 排队与失败重试时间」计算。

### 增量视图维护（IVM）的代数边界

既然全量重算太重，能否在每次源表修改时只算变化量（delta）？这就是**增量视图维护**（Incremental View Maintenance，IVM）。并非所有 SQL 聚合都容易增量计算，核心分水岭在于代数结构：

| 聚合或查询结构 | 增量维护复杂度 | 关键边界原因 |
| --- | --- | --- |
| `SUM(cents)`、`COUNT(*)` | $O(1)$ 局部加减 | 构成阿贝尔群（有逆元）：插入 `+c`，更新 `+c_new - c_old`，删除 `-c` |
| `MIN(x)`、`MAX(x)` | 插入 $O(1)$，删除极值退化为组内扫描 | 不存在逆元：一旦删掉当前最小值，单靠旧汇总行无法推算第二小的值 |
| `COUNT(DISTINCT user_id)` | 必须维护每组去重集合与引用计数 | 仅保存整数去重总数无法判断删掉一行后该用户是否还有其他订单 |
| 多表 `JOIN` 投影 | 受连接扇出比例放大 | 基表修改 1 行若匹配对表 $m$ 行，增量流会放大出 $m$ 条变更集 |

:::warning[为什么 DELETE 场景会让 MIN/MAX 增量维护失效]
对 `SUM` 来说，删掉一笔 100 分的订单时把汇总减 100，同时把分桶内的存活订单数减一。最后一笔被删除时，该桶从分组结果中消失；仍有零金额订单的桶必须保留；对 `MAX` 来说，如果删掉的恰好是目前最大值 `9900`，增量维护引擎手里没有保存全部历史候选值，要么回退扫描原组全量行（或查原表有序索引），要么额外维护一套等价明细的辅助结构[^pgivm]。
:::

在 PostgreSQL 生态中，`pg_ivm` 扩展通过触发器实现同步即时增量维护（`CREATE INCREMENTAL MATERIALIZED VIEW`）：源事务提交的瞬间视图同步更新完毕，彻底消除了读延迟[^pgivm]。但工程权衡非常犀利：**同步 IVM 把原来读路径的计算代价转移到了写事务路径的锁竞争上**——如果多个并发线程同时往 `tenant=1` 插入订单，它们全都要在同一个 OLTP 事务里抢同一行汇总记录的排他行锁，写吞吐会急剧串行化。

### 写热点分桶与分散汇总

面对「头部大租户每秒数千笔写入、看板又要汇总当天总额」的冲突，无论是同步汇总还是单个汇总行异步投影，单行排他锁都会成为写入瓶颈。工程解法是**写热点分桶**（write-hotspot sharded summary buckets）：把主键从 `(tenant, day)` 拆成 `(tenant, day, bucket)`，其中 `bucket = order_id % K`（例如 $K = 16$ 或 $64$）。

写入或投影更正时只锁并更新对应 `bucket` 的那一行。只有在各桶独立且均匀选取时，两次写落到同桶的概率才是 $1/K$；实际等待还取决于锁持有时间和流量偏斜；运营看板查询 `(tenant=1, day='2027-01-01')` 时，只需对这 $K$ 行预聚合桶做一次微型求和：

```sql
SELECT sum(total) AS daily_total
FROM daily_buckets
WHERE tenant = 1 AND day = DATE '2027-01-01';
```

扫描行数从几万行明细降到了固定的 $K$ 行，不同桶上的写可以并行，同桶写仍要排队。

## JSONB、半结构化文档与物理写放大

另一种常见读模型思路，是把订单头、行项目、地址和商品成交快照整体打包放进一个半结构化文档字段里，一趟点查取回完整收据。

### 文档聚合边界、jsonb 与 GIN 操作符类

当业务主要按订单编号整体读取收据 `{"order_id": 42, "items": [{"sku": "P7", "label_at_sale": "Blue", "cents": 1200}]}`，且 `items` 几乎从不脱离所属订单被跨单检索或单独高频修改时，文档模型把父子关系折叠进单行，省去连接开销；反过来，若属性会被频繁独立改写（如全店商品改价需要反映到已存视图），或常常需要按子元素条件跨行统计过滤，硬塞进大文档只会让过滤与并发冲突变差[^json]。

PostgreSQL 18 提供两种 JSON 类型[^json]：

- `json`：原封不动保存输入文本（保留空格、键序与重复键），每次读取或提取字段都要重新词法解析一遍，几乎无法建通用内部结构索引。
- `jsonb`：写入时解析为分解后的二进制格式（去除多余空白、按内部键序重排并去重键），读取字段无需重复解析文本，且支持直接建立**通用倒排索引**（Generalized Inverted Index，GIN）[^json][^gin][^sql-createindex]。

给 `jsonb` 列建 GIN 索引时，必须分清两个核心操作符类的空间与查询能力差异[^json][^gin]：

| GIN 操作符类 | 索引项存储结构 | 支持的查询操作符 | 索引体积与选择性 |
| --- | --- | --- | --- |
| `jsonb_ops`（默认） | 为每个键名、每个叶子值与嵌套结构分别生成独立倒排项 | 支持存在检查（`?`、`?|`, `?&`）、包含（`@>`）与 SQL/JSON 路径（`@?`、`@@`） | 索引较大，键与值分离存储易产生较多交集回表过滤 |
| `jsonb_path_ops` | 把从根到叶子的完整路径键串连同终值一起哈希为一个项 | **仅支持**包含（`@>`）与路径匹配（`@?`、`@@`），不支持键存在操作符 `?` | 体积通常显著更小，深层嵌套包含查询选择性高 |

### 局部更新的物理写放大与生成列替代

文档模型最容易被低估的成本藏在存储引擎底层。结合[《存储、页结构与堆文件》](/posts/database-internals/storage-pages-tuples-heap-files/#堆文件组织空闲空间与-toast)和[《MVCC、快照隔离与可串行化》](/posts/database-internals/mvcc-snapshot-isolation-ssi/#mvcc-存储模型追加版本链与回滚日志)的物理规律：PostgreSQL 的多版本并发控制**不支持真正的原地字节覆盖**。即便你在 SQL 里看起来只更新了 10 KB 大 `jsonb` 文档里的一个状态标记（如 `jsonb_set(payload, '{status}', '"paid"')`），内核依然必须在堆页里分配一条**完整的全新行版本**；如果该 `jsonb` 字段超长触发了 TOAST 行外压缩切片存储，修改文档还意味着重写新的 TOAST 切片块并生成大量 WAL；倘若该 `jsonb` 列上又挂着 GIN 索引，索引更新还会阻碍同页 HOT（Heap-Only Tuple）优化，产生剧烈的**写放大**与后续[表膨胀回收压力](/posts/database-internals/mvcc-snapshot-isolation-ssi/#vacuum空间膨胀与事务-id-回卷)[^toast][^gin]。

:::tip[PostgreSQL 18 生成列默认改为 VIRTUAL，建索引须显式声明 STORED]
如果业务只需要按文档里的少数高频标量（例如 `status` 或 `tenant_id`）过滤排序，与其直接整列建庞大的 GIN 索引，不如把热属性提升为独立标量列或生成列，并配合[部分索引](/posts/database-internals/indexes-btree-lsm-concurrency/#b-树结构分裂合并与物理设计)（`WHERE status = 'pending'`）缩小索引体积[^sql-createindex][^partial]。注意 PostgreSQL 18 **已将默认生成列从物理存储改为读时动态计算的虚拟列**（`GENERATED ALWAYS AS (...) VIRTUAL`）——虚拟生成列不占磁盘但也**不支持直接创建 B-树或 GIN 索引**，若要建索引必须显式写出 `STORED` 关键字[^gencol]。
:::

## CQRS、Outbox 与变更日志投影

当读模型的维护无法（或不宜）同步塞进写入事务时，就需要通过异步变更流持续投影更新。

### CQRS：读写模型分离而非强行拆分微服务

**命令查询职责分离**（Command Query Responsibility Segregation，CQRS）核心思想是把负责状态校验与写事务的**命令模型**（command model）和专门回答复杂读取的**查询模型**（query model）拆成两套独立演化的结构[^cqrs]。两套模型既可以共存在同一座数据库里（写模型改基础规范表，触发或异步投影到同一库的读汇总表），也可以按需把查询端扩展到独立只读库甚至专用检索引擎[^cqrs]。仅仅给旧表补一张物化视图只是优化读路径；只有当写入约束与读取模型各自独立建模演化时，才构成完整 CQRS。

### 双写原子性陷阱与事务发件箱

应用层常写出这样一段看似自然的伪代码：先 `COMMIT` 订单数据库事务，紧接着调用 `kafka.publish(order_event)` 通知下游更新读模型。这种**应用双写**（dual write）在分布式系统中存在无解的原子性裂缝：数据库提交成功后应用崩溃或网络超时，消息永远丢失，读模型永久落后；倒过来先发消息再提交事务，一旦事务因约束冲突回滚，下游却收到了并不存在的幽灵订单。

**事务发件箱**（Transactional Outbox）用一个本地 ACID 事务彻底消除这道裂口[^outbox]：业务代码修改规范表 `receipt` 的同时，在**同一个本地数据库事务**内往旁边的 `outbox` 表插入一条事件记录（含事件唯一编号、实体键、版本序号与载荷）。由于两者同属同一事务，要么同时提交落盘，要么同时回滚。随后由独立的后台中继器（relay）采用轮询或**变更数据捕获**（Change Data Capture，CDC）读取 `outbox` 并投递给下游投影器，提供清晰的**至少一次**（at-least-once）投递保证[^outbox][^debezium]。

### PostgreSQL 逻辑解码 CDC、幂等水位与墓碑防护

在 PostgreSQL 中，Debezium 等 CDC 工具可以直接利用[逻辑解码与 `pgoutput` 插件](/posts/database-internals/replication-ha-consensus-foundations/#单主多主与无主复制模型)订阅 WAL 字节流，跳过对 `outbox` 表的反复 `SELECT` 轮询；注意更新与删除事件的旧行识别依赖于发布表的 `REPLICA IDENTITY` 配置，而停滞的逻辑复制槽还会阻碍主库清理 WAL，需配置 `max_slot_wal_keep_size` 封顶[^cdc][^debezium][^logical-pub][^slot-keep]：

```mermaid title="CDC 投影怎样处理重放" description="订单与发件箱在同一事务提交。投影器只接纳高于已存水位的版本，删除事件也保留墓碑水位。处理停滞时，复制槽会积压 WAL。"
flowchart TB
 tx["提交订单与 Outbox"] --> wal["复制槽解码 WAL"]
 wal --> stream["至少一次投递"]
 stream --> gate{"版本高于<br/>已存水位？"}
 gate -->|是| apply["同一事务更新<br/>汇总与版本水位"]
 gate -->|否| skip["跳过旧事件"]
 wal -.->|消费停滞| risk["WAL 积压"]
 class tx actor
 class gate state
 class apply,skip result
 class risk risk
```

把这条异步链路做对，必须守住四项工程约束（这些检查逻辑与我们在[《缓存系统（三）：旁路缓存、读写策略与失效竞态》](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)探讨的版本水位高度呼应，区别在于读模型把水位持久化进了目标数据库事务表，不会因缓存淘汰而丢失）：

1. **严格基于已持久化水位做幂等去重**：复制槽崩溃重启或网络确认超时会重发已投递过的变更。投影器在目标事务中用 `SELECT ... FOR UPDATE`（或条件 `UPSERT`）读取该订单最近一次处理过的 `saved_version`：收到重复到达的 `version = 2` 或迟到乱序的 `version = 1` 时，因 `event.version <= saved_version` 直接跳过，决不重复累加金额。
2. **全量状态优于裸增量事件**：假设事件携带有「当前最新金额 `350` 分、版本 `2`」，投影器即可在同一事务里用保存的旧值 `200` 算出差额 `+150` 安全累加到分桶；若事件只携带「`delta = +150`」却缺少因果顺序保证，跳过中间版本就会永久算错，丢掉其中一笔就只能从源头重建。
3. **删除必须保留墓碑版本（tombstone）**：若订单 `10001` 在版本 `3` 被删除，投影器绝不能直接物理 `DELETE FROM receipt_proj WHERE id = 10001` 了事——否则紧接着若有一条延迟或重放的旧版本 `version = 2` 到达，投影器一看表里查无此行，就会错误把它当作新插入重新「复活」一笔死订单。正确做法是在 `receipt_proj` 中保留 `(id=10001, cents=0, version=3, deleted=1)` 的墓碑记录（至少保留超过最大消息重放与乱序窗口之后再按计划清理）。
4. **投影先提交，源位点后确认**：投影数据和每个实体的版本水位在同一个目标库事务中提交，之后再向消息中间件或复制槽确认源位点。两步之间崩溃会造成重放，因此更新必须幂等；先确认位点再落盘则可能丢事件。若消费进度也存进目标库，可把它和投影置于同一事务，但外部确认仍是单独一步[^cdc]。

## 对账基准、新鲜度与恢复路径

异步投影运行越久，越不能把「没有报错日志」当成「账目一定平」。

### 单一事实源与一致快照双向对账

所有派生读模型必须明确唯一的**事实源**（source of truth）：日汇总表和 `daily_buckets` 唯一来源是规范化订单明细表。生产排障时有一条铁律：**永远修复事实源，绝不直接手动 `UPDATE` 派生读模型打补丁**。人工篡改汇总表不仅掩盖了上游虫洞，下一次全量刷新或 CDC 重放也会把手工修补悄无声息地覆盖回去。

核对读模型与事实源是否一致，必须满足两个前提：

- **同一统计口径与双向差集**：使用与读模型完全一致的筛选/舍入规则实时聚合基表得到 `truth`，再用双向差集（在 PostgreSQL 中用 `(TABLE truth EXCEPT ALL TABLE read_model) UNION ALL (TABLE read_model EXCEPT ALL TABLE truth)`）同时查出「基表有而读模型漏算」以及「基表已删而读模型多算」两类偏差。只查单边漏行会放过幽灵汇总组。
- **一致截止水位（cut-point）**：若生产库持续并发写入，直接在不对齐时间点上跑双向比较，会把正在流水线上尚未投影到的 50 毫秒合法延迟误报成账目损坏。单库内可以借助[可重复读快照](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)同时对事实表和同库事务维护的同步读模型采样；跨异步链路时，则要么对比停写/低峰一致快照，要么让对账查询只筛选事务号或时间戳严格小于读模型当前已确认安全水位的部分。

特别留意[多节点分片](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)下的水位陷阱：**各分片拥有相互独立的日志流与 LSN 序列，绝不能把所有分片的 `lsn` 取最大值当作全局进度**——分片 A 推进到了 `0/9000000` 而分片 B 停在 `0/2000000` 时，取最大值会严重掩盖 B 的消费积压。必须为每条源分片独立记录向量水位 `{shard_A: lsn_a, shard_B: lsn_b}`，全局新鲜度受限于最滞后的那一个分片。

### 心跳区分空闲与卡死、以及全量重建兜底

监控面板若简单用 `now() - last_applied_event_commit_time` 报警「投影延迟」，凌晨没有下单流量时这个指标会一路线性飙升触发误报。稳健的做法是在源端主库周期性（如每 10 秒）写入一条轻量级心跳记录进入逻辑复制流或 `outbox`：只有当**源端心跳时间戳持续推进、而投影端确认心跳停滞**（或逻辑复制槽 `pg_wal_lsn_diff` 积压持续扩大）时，才判定消费者卡死。

一旦对账发现大面积结构性漂移（或业务更改了汇总统计口径），增量修补既慢又易遗漏边界。哪怕平时靠 CDC 跑得再快，系统设计之初也必须保留一条随时可用的**全量重建兜底路径**——例如新建影子读模型表 `daily_buckets_v2` 灌入最新一致快照基线并追平这段时间的变更，对账通过后原子重命名切换表名（`ALTER TABLE ... RENAME`）完成无损恢复。

## 实验：物化读模型与幂等 CDC 水位投影

以下先给出在 PostgreSQL 18 上验证直接聚合、物化视图陈旧差额与双向差集对账的 SQL 实验，并附带 `jsonb` GIN 索引与 PostgreSQL 18 生成列对比练习；随后用 Python 标准库的 `sqlite3`，验证分桶写热点设计与乱序/重复/墓碑 CDC 幂等投影的完整收敛过程。

### 实验一：PostgreSQL 18 物化读模型与对账基准

将下面的 SQL 保存为 `model.sql`，用 `psql -X -v ON_ERROR_STOP=1 -d lab -f model.sql` 执行，其中 `lab` 换成一次性 PostgreSQL 18 测试库的名称。所有对象均建在回滚事务的 `model_lab` schema 中，若已有同名 schema 则立即报错退出；10,000 笔订单跨越两天，租户 `1` 占 90%。脚本共用普通视图 `daily_truth` 作为唯一统计口径，避免对照两套看似相同的 SQL 公式[^mv][^refresh]：

```sql
BEGIN;
CREATE SCHEMA model_lab;
SET LOCAL search_path TO model_lab;
CREATE TABLE receipt (id int PRIMARY KEY, tenant int NOT NULL, day date NOT NULL, cents int NOT NULL);
INSERT INTO receipt
SELECT i, CASE WHEN i%10=0 THEN 2 ELSE 1 END,
       DATE '2027-01-01' + ((i-1)/5000), 100
FROM generate_series(1,10000) AS seed(i);
CREATE INDEX receipt_group ON receipt (tenant,day);
ANALYZE receipt;

CREATE VIEW daily_truth AS
SELECT tenant,day,sum(cents) AS total FROM receipt GROUP BY tenant,day;
CREATE MATERIALIZED VIEW daily_read AS SELECT * FROM daily_truth;
CREATE UNIQUE INDEX daily_key ON daily_read (tenant,day);
ANALYZE daily_read;

\timing on
SELECT total FROM daily_truth WHERE tenant=1 AND day='2027-01-01';
SELECT total FROM daily_read WHERE tenant=1 AND day='2027-01-01';
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT total FROM daily_truth WHERE tenant=1 AND day='2027-01-01';
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT total FROM daily_read WHERE tenant=1 AND day='2027-01-01';

UPDATE receipt SET cents=cents+50 WHERE id=1;
SELECT t.total AS truth,r.total AS stored,t.total-r.total AS stale_by
FROM daily_truth t JOIN daily_read r USING (tenant,day)
WHERE tenant=1 AND day='2027-01-01';

REFRESH MATERIALIZED VIEW daily_read;
SELECT count(*) AS mismatches FROM (
  (TABLE daily_truth EXCEPT ALL TABLE daily_read) UNION ALL
  (TABLE daily_read EXCEPT ALL TABLE daily_truth)
) AS delta;
\timing off
ROLLBACK;
```

在 PostgreSQL 18.6 的一个连接中连续执行两轮，观测结果如下：两轮初始查询 `daily_truth` 与 `daily_read` 均准确返回 `450000` 分；金额更正后、刷新前的对比查询均返回 `truth=450050 / stored=450000 / stale_by=50`；执行全量 `REFRESH MATERIALIZED VIEW` 后的双向 `EXCEPT ALL` 对账均得到 `mismatches=0`，且回滚后清理干净。从执行计划节点观察，直接聚合 `daily_truth` 的扫描节点向上交付了 4,500 行明细；查询 `daily_read` 仅扫描或过滤了 4 个汇总组。如需评估生产容量，需另行轮换测试顺序、控制冷热缓存与并发锁竞争，不能直接把单连接探测下的耗时当作线上压测结果[^refresh]。

下面的**读者扩展练习**（未包含在上述 PostgreSQL 18.6 实测输出中）供在 PostgreSQL 18 测试库中进一步检验 `jsonb_ops` 与 `jsonb_path_ops` 索引大小差异，以及 `VIRTUAL` 与 `STORED` 生成列的可索引边界[^json][^gencol]：

```sql
-- Reader exercise: compare GIN operator classes and PG 18 VIRTUAL vs STORED generated columns
BEGIN;
CREATE TEMP TABLE doc_orders (
  id int PRIMARY KEY,
  payload jsonb NOT NULL,
  status_virtual text GENERATED ALWAYS AS (payload ->> 'status') VIRTUAL,
  status_stored text GENERATED ALWAYS AS (payload ->> 'status') STORED
);
INSERT INTO doc_orders (id, payload)
SELECT i, jsonb_build_object('tenant', i % 10, 'status', CASE WHEN i % 5 = 0 THEN 'pending' ELSE 'paid' END)
FROM generate_series(1, 5000) AS i;
CREATE INDEX idx_gin_default ON doc_orders USING gin (payload);
CREATE INDEX idx_gin_path ON doc_orders USING gin (payload jsonb_path_ops);
CREATE INDEX idx_status_stored ON doc_orders (status_stored) WHERE status_stored = 'pending';
-- Creating an index directly on status_virtual fails in PG 18: virtual generated columns cannot be indexed.
SELECT pg_size_pretty(pg_relation_size('idx_gin_default')) AS gin_ops,
       pg_size_pretty(pg_relation_size('idx_gin_path')) AS gin_path_ops,
       pg_size_pretty(pg_relation_size('idx_status_stored')) AS partial_btree;
ROLLBACK;
```

### 实验二：Python (`sqlite3`) 物化重建与幂等 CDC 分桶投影

下面的 Python 实验用 `sqlite3` 创建一个内存数据库。脚本分为两段：第一段复用上述 10,000 行基准验证 `truth` 与 `stored` 在更正后的 50 分差额及全量 `rebuild()` 收敛；第二段引入 4 路分桶汇总表 `daily_buckets` 与带版本号/墓碑标记的 `receipt_proj`，向同一个投影器依次投递正常升级（`v1` $\to$ `v2`）、崩溃重放的重复事件（`v2`）、网络延迟的乱序旧事件（`v1`）、删除墓碑（`v3`）以及紧随删除之后的僵尸旧更新（`v2`），最后对源视图与 `daily_buckets` 聚合执行双向 `EXCEPT` 对账（注：因为两组事先已按 `(tenant, day)` 聚合为唯一键值，集合 `EXCEPT` 在唯一行上与 PostgreSQL 的 `EXCEPT ALL` 等价）。

```python title="sim_post11_read_model_cdc.py"
import sqlite3
from time import perf_counter_ns

db = sqlite3.connect(":memory:")
db.execute("CREATE TABLE receipt(id INTEGER PRIMARY KEY, tenant INT, day INT, cents INT)")
db.executemany(
    "INSERT INTO receipt VALUES (?,?,?,100)",
    ((i, 2 if i % 10 == 0 else 1, 1 + (i - 1) // 5000) for i in range(1, 10001)),
)
db.execute("CREATE INDEX receipt_group ON receipt(tenant, day)")
agg = "SELECT tenant, day, sum(cents) AS total FROM receipt GROUP BY tenant, day"
db.execute("CREATE VIEW truth AS " + agg)
db.execute("CREATE TABLE stored AS " + agg)
db.execute("CREATE UNIQUE INDEX daily_key ON stored(tenant, day)")
db.commit()


def timed(work):
    start = perf_counter_ns()
    value = work()
    return value, round((perf_counter_ns() - start) / 1e6, 3)


def get(table: str) -> int:
    return db.execute(f"SELECT total FROM {table} WHERE tenant=1 AND day=1").fetchone()[0]


print("initial (cents, ms):", timed(lambda: get("truth")), timed(lambda: get("stored")))
db.execute("UPDATE receipt SET cents=cents+50 WHERE id=1")
db.commit()
assert (get("truth"), get("stored")) == (450050, 450000)


def rebuild() -> None:
    with db:
        db.execute("DELETE FROM stored")
        db.execute("INSERT INTO stored " + agg)


print("rebuild ms:", timed(rebuild)[1])
assert sorted(db.execute("SELECT * FROM stored")) == sorted(db.execute(agg))
print("reconciled groups:", db.execute("SELECT count(*) FROM stored").fetchone()[0])

# Part B: Sharded Summary Buckets + Idempotent CDC Watermark Projection + Tombstones
BUCKETS = 4
db.execute(
    "CREATE TABLE daily_buckets("
    "tenant INT, day INT, bucket INT, total INT, live_count INT NOT NULL CHECK(live_count >= 0), "
    "PRIMARY KEY(tenant, day, bucket))"
)
db.execute(
    "CREATE TABLE receipt_proj("
    "id INTEGER PRIMARY KEY, tenant INT, day INT, cents INT, version INT, deleted INT)"
)
db.execute(
    "INSERT INTO receipt_proj SELECT id, tenant, day, cents, 1, 0 FROM receipt"
)
db.execute(
    "INSERT INTO daily_buckets "
    "SELECT tenant, day, id % ?, sum(cents), count(*) FROM receipt GROUP BY tenant, day, id % ?",
    (BUCKETS, BUCKETS),
)
db.commit()


def apply_cdc_event(ev: dict) -> str:
    eid, ver, op = ev["id"], ev["version"], ev["op"]
    with db:
        row = db.execute(
            "SELECT tenant, day, cents, version, deleted FROM receipt_proj WHERE id=?",
            (eid,),
        ).fetchone()
        if row is not None and ver <= row[3]:
            return f"SKIP id={eid} v={ver} <= saved_v={row[3]} (deleted={row[4]})"

        was_live = row is not None and not row[4]
        old_cents = row[2] if was_live else 0
        tenant = ev["tenant"] if row is None else row[0]
        day = ev["day"] if row is None else row[1]
        bucket = eid % BUCKETS

        if op == "UPSERT":
            new_cents = ev["cents"]
            delta = new_cents - old_cents
            db.execute(
                "INSERT INTO receipt_proj VALUES (?,?,?,?,?,0) "
                "ON CONFLICT(id) DO UPDATE SET cents=excluded.cents, version=excluded.version, deleted=0",
                (eid, tenant, day, new_cents, ver),
            )
        elif op == "DELETE":
            delta = -old_cents
            db.execute(
                "INSERT INTO receipt_proj VALUES (?,?,?,0,?,1) "
                "ON CONFLICT(id) DO UPDATE SET cents=0, version=excluded.version, deleted=1",
                (eid, tenant, day, ver),
            )
        else:
            raise ValueError(f"Unknown op: {op}")

        group = (tenant, day, bucket)
        if was_live:
            changed = db.execute(
                "UPDATE daily_buckets SET total=total+?, live_count=live_count-? "
                "WHERE tenant=? AND day=? AND bucket=?",
                (delta, int(op == "DELETE"), *group),
            )
            if changed.rowcount != 1:
                raise RuntimeError("Missing summary bucket for a live order")
            if op == "DELETE":
                db.execute("DELETE FROM daily_buckets WHERE tenant=? AND day=? AND bucket=? "
                           "AND live_count=0", group)
        elif op == "UPSERT":
            db.execute(
                "INSERT INTO daily_buckets VALUES (?,?,?,?,1) "
                "ON CONFLICT(tenant, day, bucket) DO UPDATE "
                "SET total=total+excluded.total, live_count=live_count+1",
                (*group, delta),
            )
        return f"APPLIED {op} id={eid} v={ver} delta={delta:+d}"


# Source mutations + out-of-order / duplicate / zombie CDC stream
db.execute("INSERT INTO receipt VALUES (10001, 1, 1, 350)")
db.execute("DELETE FROM receipt WHERE id=10001")
db.execute("INSERT INTO receipt VALUES (10002, 1, 1, 500)")
db.commit()

events = [
    {"id": 10001, "tenant": 1, "day": 1, "cents": 200, "version": 1, "op": "UPSERT"},
    {"id": 10001, "tenant": 1, "day": 1, "cents": 350, "version": 2, "op": "UPSERT"},
    {"id": 10001, "tenant": 1, "day": 1, "cents": 350, "version": 2, "op": "UPSERT"},  # Duplicate v2
    {"id": 10001, "tenant": 1, "day": 1, "cents": 200, "version": 1, "op": "UPSERT"},  # Stale v1
    {"id": 10001, "tenant": 1, "day": 1, "version": 3, "op": "DELETE"},                # Tombstone v3
    {"id": 10001, "tenant": 1, "day": 1, "cents": 350, "version": 2, "op": "UPSERT"},  # Zombie v2 after delete
    {"id": 10002, "tenant": 1, "day": 1, "cents": 500, "version": 1, "op": "UPSERT"},
]

for ev in events:
    print("cdc:", apply_cdc_event(ev))

# Two-way reconciliation between truth view and sharded summary buckets
def mismatch_count():
    return db.execute("""
        WITH bucket_sum AS (
            SELECT tenant, day, sum(total) AS total FROM daily_buckets GROUP BY tenant, day
        ), missing AS (
            SELECT * FROM truth EXCEPT SELECT * FROM bucket_sum
        ), extra AS (
            SELECT * FROM bucket_sum EXCEPT SELECT * FROM truth
        )
        SELECT (SELECT count(*) FROM missing) + (SELECT count(*) FROM extra)
    """).fetchone()[0]


# A zero-valued live order produces a group; removing its last member removes the group.
zero = {"id": 10003, "tenant": 9, "day": 3, "cents": 0, "version": 1, "op": "UPSERT"}
db.execute("INSERT INTO receipt VALUES (10003,9,3,0)")
apply_cdc_event(zero)
assert db.execute("SELECT total,live_count FROM daily_buckets WHERE tenant=9").fetchone() == (0, 1)
assert mismatch_count() == 0
db.execute("DELETE FROM receipt WHERE id=10003")
apply_cdc_event({**zero, "version": 2, "op": "DELETE"})
assert db.execute("SELECT count(*) FROM daily_buckets WHERE tenant=9").fetchone()[0] == 0

# Check both directions independently. A changed total contributes one row on each side.
for mutation, expected in [
    ("DELETE FROM daily_buckets WHERE tenant=2 AND day=2", 1),
    ("INSERT INTO daily_buckets VALUES (9,3,0,0,1)", 1),
    ("UPDATE daily_buckets SET total=total+1 WHERE tenant=2 AND day=2 AND bucket=0", 2),
]:
    db.execute("SAVEPOINT probe")
    db.execute(mutation)
    assert mismatch_count() == expected
    db.execute("ROLLBACK TO probe")
    db.execute("RELEASE probe")

mismatches = mismatch_count()
assert mismatches == 0
t1_d1 = db.execute(
    "SELECT sum(total) FROM daily_buckets WHERE tenant=1 AND day=1"
).fetchone()[0]
assert t1_d1 == 450550
print("cdc_reconciled:", "tenant1_day1=", t1_d1, "mismatches=", mismatches)
db.close()
```

下面是一组单连接内存库的运行结果。执行耗时会随环境变化，重点核对金额、事件处理结果和对账差异。

```text
initial (cents, ms): (450000, 0.445) (450000, 0.008)
rebuild ms: 1.017
reconciled groups: 4
cdc: APPLIED UPSERT id=10001 v=1 delta=+200
cdc: APPLIED UPSERT id=10001 v=2 delta=+150
cdc: SKIP id=10001 v=2 <= saved_v=2 (deleted=0)
cdc: SKIP id=10001 v=1 <= saved_v=2 (deleted=0)
cdc: APPLIED DELETE id=10001 v=3 delta=-350
cdc: SKIP id=10001 v=2 <= saved_v=3 (deleted=1)
cdc: APPLIED UPSERT id=10002 v=1 delta=+500
cdc_reconciled: tenant1_day1= 450550 mismatches= 0
```

从输出可见，`v2` 重放、`v1` 乱序退回以及删后到达的僵尸 `v2` 全被版本与墓碑拦截，四组汇总经由分桶求和后与源视图真值完全对齐（`mismatches=0`）。脚本耗时包含 Python 到 SQLite 内存库的单线程接口调用开销，不代表存在并发锁或网络传输的 PostgreSQL 真实吞吐；PostgreSQL 物化视图的并发刷新锁与阻塞代价仍需在实验一的真实集群中实测评估。

## 总结

- 读模型用存储空间与更新同步成本换取查询加速。构建前应先剥离本就属于不可变领域的历史快照属性，再按省下多少读取计算、增加多少写放大与锁排队、能容忍多大过期窗口三维预算决策；同时记住持久读模型不会像应用缓存那样因未命中自动回源纠错。
- 物化视图保留独立存储与索引，但 `REFRESH MATERIALIZED VIEW` 本质仍是重算整份查询，`CONCURRENTLY` 只解除了刷新期间的并发读阻塞；同步 IVM 受限于聚合函数的代数性质（`MIN`/`MAX` 删除极值、多路连接扇出），且容易将热点行锁竞争带回写事务，可用写热点分桶 `(tenant, day, bucket)` 分散锁争用。
- `jsonb` 分解二进制存储支持 GIN 索引（`jsonb_path_ops` 较默认 `jsonb_ops` 更省空间，但仅支持路径包含）；由于 PostgreSQL MVCC 每次修改都会复制整条新元组并可能重写 TOAST，高频筛选与改写字段宜拆回普通列或带 `STORED` 的生成列加部分索引。
- CQRS 拆开命令与查询责任边界；事务发件箱让业务修改与事件记录同属一个本地 ACID 事务，配合 PostgreSQL 逻辑解码 CDC，可在投影侧凭借单调实体验证版本、墓碑与原子提交水位实现安全重放。
- 运维可信度依赖写纪律（永远修补事实源）、一致截止点上的双向 `EXCEPT ALL` 对账、多片向量水位监控与源端心跳保活，并始终保留一条经过验证的全量重建兜底路径。

全系列至此完成：从[关系模型与查询生命周期](/posts/database-internals/relational-architecture-query-lifecycle/#关系模型与数据独立性)起步，依次穿透了存储引擎、索引、执行器、事务锁、MVCC、WAL 恢复、主备复制、共识与分布式分片事务，最终落回到面向业务读写的读模型投影与一致性核算。

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版第 11、12 章）——进一步讨论流式变更日志与派生数据系统的「单一事实源 $\to$ 多重只读视图」架构哲学
- [Debezium Documentation](https://debezium.io/documentation/reference/stable/connectors/postgresql.html)——了解如何在生产中配置 PostgreSQL 逻辑复制槽心跳（`heartbeat.interval.ms`）、初始一致性快照与断点续传

[^mv]: [PostgreSQL 18: Materialized Views](https://www.postgresql.org/docs/18/rules-materializedviews.html)——区分普通视图与物化视图的数据持久化模型及索引查询路径。
[^refresh]: [PostgreSQL 18: `REFRESH MATERIALIZED VIEW`](https://www.postgresql.org/docs/18/sql-refreshmaterializedview.html)——说明全量替换计算机制、`CONCURRENTLY` 的普通列全表唯一索引要求与单任务刷新限制。
[^pgivm]: [sraoss/pg_ivm (PostgreSQL Incremental View Maintenance)](https://github.com/sraoss/pg_ivm)——说明 PostgreSQL 触发器式增量视图维护扩展的实现范围、即时同步行为与并发限制。
[^json]: [PostgreSQL 18: JSON Types](https://www.postgresql.org/docs/18/datatype-json.html)——对比 `json` 与 `jsonb` 的存储格式、键序与重复键处理，以及 `jsonb_ops` 与 `jsonb_path_ops` 操作符支持差异。
[^gin]: [PostgreSQL 18: GIN Indexes](https://www.postgresql.org/docs/18/gin.html)——阐述通用倒排索引的构建与多值包含检索机制。
[^toast]: [PostgreSQL 18: TOAST](https://www.postgresql.org/docs/18/storage-toast.html)——说明大字段行外压缩切片存储机制以及更新超长列时的重写代价。
[^gencol]: [PostgreSQL 18: Generated Columns](https://www.postgresql.org/docs/18/ddl-generated-columns.html)——定义虚拟生成列（PostgreSQL 18 默认为 `VIRTUAL`）与存储生成列（`STORED`）在存储空间与索引支持上的区别。
[^partial]: [PostgreSQL 18: Partial Indexes](https://www.postgresql.org/docs/18/indexes-partial.html)——说明按谓词条件仅索引活跃子集以降低写放大与索引体积的设计。
[^cqrs]: [Martin Fowler: CQRS](https://martinfowler.com/bliki/CQRS.html)——以读写模型各自独立的演化边界定义 CQRS，并指出其并不强制要求拆分物理服务或数据库。
[^outbox]: [Chris Richardson: Microservices.io — Pattern: Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html)——阐述在同一本地 ACID 事务中写入业务状态与发件箱表以解决双写原子性裂口的模式。
[^debezium]: [Debezium Reference: Outbox Event Router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)——展示如何通过基于 WAL 的 CDC 提取发件箱事件并消除表轮询开销。
[^cdc]: [PostgreSQL 18: Logical Decoding Concepts](https://www.postgresql.org/docs/18/logicaldecoding-explanation.html)——说明从 WAL 逻辑解码变更流、复制槽的至少一次重发特征，以及一致快照与流消费的衔接。
[^sql-createindex]: [PostgreSQL 18: `CREATE INDEX`](https://www.postgresql.org/docs/18/sql-createindex.html)——定义各类索引（含 GIN、部分索引与表达式索引）的创建条件与限制。
[^logical-pub]: [PostgreSQL 18: Publication & `REPLICA IDENTITY`](https://www.postgresql.org/docs/18/logical-replication-publication.html)——说明发布端对更新和删除记录捕获旧行标识时的键约束要求。
[^slot-keep]: [PostgreSQL 18: `max_slot_wal_keep_size`](https://www.postgresql.org/docs/18/runtime-config-replication.html#GUC-MAX-SLOT-WAL-KEEP-SIZE)——定义逻辑或物理复制槽停滞时主库 `pg_wal` 滞留上限及槽位失效熔断机制。
