---
title: "数据库内核（十一）：反规范化、CDC 与查询驱动读模型"
description: "从一笔订单金额更正出发，比较物化视图、分桶汇总和 CDC 投影，说明如何处理重复事件、旧版本和对账。"
publishDate: "2027-01-18T12:00:00+08:00"
tags: ["database", "python"]
---

运营看板每秒查询一次租户 1 昨天的订单总额。大多数时候明细没有变化，数据库仍要重新扫描并求和。把总额预先存成一行，可以省去这些扫描。但客服给一笔订单补收 50 分后，旧总额还能显示多久？如果更新消息晚到或来两次，怎样让看板最终只加一次？

**查询驱动读模型**（query-oriented read model）按高频查询的需要组织派生数据。沿这笔 50 分更正，可以比较直接查明细、定时刷新汇总和逐笔投影三条路径。

## 什么时候用冗余换读取：建模与预算

### 规范化事实源、历史快照与读模型边界

在[《数据库内核（二）：ER 建模、函数依赖与规范化》](/posts/database-internals/relational-modeling-normalization/#从第一范式到第四范式)中，规范化表围绕[业务实体与函数依赖](/posts/database-internals/relational-modeling-normalization/#从业务规则建立-er-模型)设计，目标是消除插入、更新与删除异常——每条交易事实只在一个地方写一次。写模型解决的是**维护一致性**，却不一定契合报表高频查询的访问粒度：运营看板要的是 `(tenant, day)` 一行，而不是上万条明细。

**反规范化**（denormalization）是在规范化事实源之上主动引入受控冗余或预聚合结构，用额外的存储空间、写入维护和同步复杂度缩短需要聚合或连接的查询。落盘这种机制的典型形式就是**读模型**（read model）——专为特定高频读法预塑的数据形状。它可以是同一个 PostgreSQL 实例里的汇总表或物化视图，不必一上来就拆分物理数据库或微服务。落地前必须先把口径写到能逐分核对的程度：订单以创建日还是付款日入账、总额是否扣除退款、不同币种能否直接相加（本文固定单一币种、以整数分存储；若后续业务允许修改分组键 `tenant` 或 `day`，投影器还必须在更新时同步迁移对应分组的汇总值）。

设计表结构时，还要划清两类常被混淆的列：

- **历史快照属性**记录成交时的事实，例如收据上的 `label_at_sale` 和 `unit_price_cents`。商品改名或涨价后，已经成交的订单仍应保留原值。
- **派生副本**可从事实源重算，例如从买家表复制到订单的 `customer_display_name`，或者按 `(tenant, day)` 预存的销售额。事实源一改变，就要考虑何时把变化同步到副本。

:::note[历史成交属性不是反规范化冗余]
判断一个嵌套字段或冗余列是否需要异步同步，只问一个问题：当源实体今天改名或改价时，十天前的那条记录应不应该跟着变？如果不应该，它就是**历史事件快照**，只需随交易一起落盘；如果应该，它才是需要维护刷新、版本号与对账预算的**读模型副本**。
:::

### 三维预算与持久读模型 vs 可驱逐缓存

决定是否引入读模型之前，先对照[查询执行计划](/posts/database-internals/query-processing-execution/#解读-explain-与连接基数实验)看清直接查询的真实扫描代价：若租户每天只有几笔订单，在 `(tenant, day)` 上建复合索引做现算已经极快；当重复扫描占据主要成本时，再比较预存汇总的收益。选型前必须量化三维预算：

1. **读路径收益**：一个刷新周期内省掉多少次重复扫描、跨表连接或[跨分片扇出](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)。
2. **写路径放大**：每次源表增删改需要多写几条汇总行、更新多少个额外索引或触发多少行锁排队。
3. **陈旧窗口上限**（Staleness SLA）：业务界面容许展示几秒还是几分钟前的旧结果，是否需要附带展示数据截止水位。

设每次查明细扫描 $N$ 行，每秒查询 $Q$ 次、源表变更 $W$ 次。全量刷新每 $R$ 秒启动，扫描 $M$ 行，耗时 $\tau_{\text{refresh}}$ 秒。增量投影每次变更带来 $f$ 次额外写入，看板最多读取 $K$ 个桶，$\tau_{\text{lag}}$ 是从源事务提交到目标可见的实际延迟。下表按访问的行数估算工作量。

| 方案 | 每次读 | 每秒主要工作量 | 相对查询快照的陈旧时间 |
| --- | --- | --- | --- |
| 直接查明细（Scan-on-read） | $O(N)$ | 读 $Q \cdot N$，额外写 $0$ | $0$（与快照同源） |
| 定时全量刷新（Periodic Refresh） | $O(1)$ | 读 $Q$，周期重算 $M / R$ | $R + \tau_{\text{refresh}}$（按时启动且每次成功） |
| 增量分桶投影（Incremental CDC） | $O(K)$ | 读 $Q \cdot K$，投影写 $W \cdot f$ | $\tau_{\text{lag}}$ |

这些是行操作数，随机写、顺序读和锁等待的单位成本不同。按实测单价比较 $Q(N-K)$ 次省下的读和 $Wf$ 次额外维护，才知道分桶是否合算。刷新失败或消费者积压时，表中时间没有固定上界；有新鲜度承诺的看板还需检查实际截止时间。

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

[可驱逐应用缓存](/posts/caching-systems/caching-taxonomy-access-patterns/#缓存是谁的保存的是什么)可以在到期或内存不足时移除条目。采用旁路缓存时，下次未命中由应用回源补建。**持久读模型**会一直保留旧汇总，直到刷新任务或投影器写入新值。两条路径对陈旧数据的恢复时机不同。

## 物化视图、增量维护与写热点分桶

确定要保存预聚合结果后，PostgreSQL 提供了物化视图、同步/异步增量汇总表以及热点分桶等多种维护手段。

### 普通视图、物化视图与 CONCURRENTLY 刷新的边界

普通视图（`VIEW`）只保存一条命名 SQL 定义，每次查询时由规划器展开并直接访问基表，始终最新但没有物理加速效果。PostgreSQL 18 的**物化视图**（materialized view）则把查询结果真正物化存储为堆表，支持独立的 `ANALYZE` 与 B-树/GIN 等索引[^mv]。代价是基表发生 `UPDATE` 时物化视图不会自动更新，必须显式执行 `REFRESH MATERIALIZED VIEW` 重新计算整份视图定义并替换全部结果——哪怕全表一万行里只改了一笔订单的 50 分，默认刷新依然重算全表[^mv][^refresh]。

默认刷新取得 `ACCESS EXCLUSIVE` 锁，并发读取会等待。使用 `CONCURRENTLY` 时，PostgreSQL 仍完整执行视图查询，再比对新旧结果，对差异行执行删除与插入。刷新持有的 `EXCLUSIVE` 锁允许普通 `SELECT` 继续读取其快照，同一物化视图同时只能有一个刷新任务。`REFRESH MATERIALIZED VIEW CONCURRENTLY` 可以在显式事务块内运行[^refresh][^refresh-src]。

使用 `CONCURRENTLY` 还有三项结构前提：视图必须已经被填充过，且至少拥有一个覆盖全部行、仅引用普通列（不可是部分索引或纯表达式索引）的唯一索引（如 `(tenant, day)`）[^refresh]。如果分组键列可能出现 `NULL`，注意PostgreSQL 的唯一索引默认把多个 `NULL` 视为互不相等，PostgreSQL 15+ 提供了 表约束 `UNIQUE NULLS NOT DISTINCT (tenant, day)` 来严格约束含空值的唯一组合[^sql-createindex]。最后，若业务承诺「最多旧五分钟」，每五分钟启动一次刷新是不够的——总陈旧延迟必须按「调度间隔 + 刷新执行耗时 + 排队与失败重试时间」计算。

### 增量视图维护（IVM）的代数边界

既然全量重算太重，能否在每次源表修改时只算变化量（delta）？这就是**增量视图维护**（Incremental View Maintenance，IVM）。并非所有 SQL 聚合都容易增量计算，核心分水岭在于代数结构：

| 聚合或查询结构 | 增量维护复杂度 | 关键边界原因 |
| --- | --- | --- |
| `SUM(cents)`、`COUNT(*)` | $O(1)$ 局部加减 | 已知旧值且用足够宽的精确数值类型：插入 `+c`，更新 `+c_new - c_old`，删除 `-c` |
| 可空列 `SUM(nullable_col)` | 需同步维护 `COUNT(col)` 与 `COUNT(*)` | 仅靠 `COUNT(*)` 无法分辨「全组皆 `NULL`（应返 `NULL`）」与「非空和恰好为 `0`」 |
| `MIN(x)`、`MAX(x)` | 插入 $O(1)$，删除极值退化为组内扫描 | 不存在逆元：一旦删掉当前最小值，单靠旧汇总行无法推算第二小的值 |
| `COUNT(DISTINCT user_id)` | 必须维护每组去重集合与引用计数 | 仅保存整数去重总数无法判断删掉一行后该用户是否还有其他订单 |
| 多表 `JOIN` 投影 | 受连接扇出比例放大 | 基表修改 1 行若匹配对表 $m$ 行，增量流会放大出 $m$ 条变更集 |

:::warning[为什么 DELETE 场景会让 MIN/MAX 增量维护失效]
对非空 `SUM` 来说，删掉一笔 100 分的订单时把汇总减 100，同时把分桶内的存活订单数 `COUNT(*)` 减一；若 `cents` 允许为 `NULL`，还需同时维护非空计数 `COUNT(cents)`。最后一笔被删除（`COUNT(*) = 0`）时，该桶从分组结果中消失；仍有零金额订单的桶必须保留；而对 `MAX` 来说，如果删掉的恰好是目前最大值 `9900`，增量维护引擎手里没有保存全部历史候选值，要么回退扫描原组全量行（或查原表有序索引），要么额外维护一套等价明细的辅助结构[^pgivm]。
:::

在 PostgreSQL 生态中，`pg_ivm` 扩展通过在基表上安装 `AFTER` 语句级触发器实现同步即时增量维护（通过 `SELECT pgivm.create_immv('daily_immv', 'SELECT ...');` 创建，而非虚构的 DDL 语法）：触发器在每条 DML 语句执行时立即运行（而不是推迟到事务提交钩子），源事务提交的瞬间视图同步更新完毕，读者在同一快照中看到相应的源数据与汇总[^pgivm]。但代价会直接落到写路径并发度上：在默认的 `READ COMMITTED` 隔离级别下，修改带聚合的增量物化视图会对整张 IMMV 表获取表级 `ExclusiveLock`——这意味着哪怕两个并发事务分别插入 `tenant=1` 与毫无关联的 `tenant=2`，后者依然会被前者在 IMMV 上的表级排他锁阻塞排队；而在 `REPEATABLE READ` 或 `SERIALIZABLE` 隔离级别下，由于当前快照看不见其他事务刚提交的并发改动，`pg_ivm` 无法等待重算，会直接抛出并发修改错误并中止事务[^pgivm]。

### 写热点分桶与分散汇总

面对「头部大租户每秒数千笔写入、看板又要汇总当天总额」的冲突，无论是同步汇总还是单个汇总行异步投影，单行排他锁都会成为写入瓶颈。工程解法是**写热点分桶**（write-hotspot sharded summary buckets）：把主键从 `(tenant, day)` 拆成 `(tenant, day, bucket)`，其中 `bucket = order_id % K`（例如取桶数 $K$ 为 16 或 64）。

写入或投影更正时只锁住目标桶的汇总行。若两笔写入独立、均匀地选桶，它们落到同一桶的概率为 $1/K$。锁等待还取决于写入偏斜及持锁时间。汇总列 `total` 应选用 `bigint`（`int8`）而非 `int`（`int4`），避免单日或累积总额超过约 21.47 亿分（$2^{31}-1$）时发生整型溢出（PostgreSQL 的 `sum(integer)` 原生返回 `bigint`）。查询租户 1 在 1 月 1 日的销售额时，只需把当天该租户的各桶相加，并用 `COALESCE` 兜底空日查询：

```sql
SELECT COALESCE(sum(total), 0) AS daily_total
FROM daily_buckets
WHERE tenant = 1 AND day = DATE '2027-01-01';
```

这里必须警惕两处 SQL 边界：第一，不带 `GROUP BY` 的 `SELECT sum(total)` 在某天一笔订单也没有时仍会返回一行 `NULL`，而非 `0`，必须用 `COALESCE(sum(total), 0)` 防止空值渗透到下游展示或算术运算；第二，若业务按时间戳 `timestamptz` 分日，切忌依赖会话时区的隐式转换 `created_at::date`（该函数在 PostgreSQL 中是 `STABLE` 而非 `IMMUTABLE`，不仅不能直接进生成列或索引，夏令时切换日还会出现 23 小时或 25 小时的不等长自然日），必须在事实查询与投影侧统一显式固定时区，例如 `(created_at AT TIME ZONE 'UTC')::date`。

借助分桶，扫描行数从几万行明细降到了固定的最多 $K$ 行，不同桶上的写可以并行，同桶写仍要排队。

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
| `jsonb_ops`（默认） | 为每个键名、每个叶子值与嵌套结构分别生成独立倒排项 | 支持存在检查（`?`、`?\|`、`?&`）、包含（`@>`）与 SQL/JSON 路径（`@?`、`@@`） | 索引较大，键与值分离存储易产生较多交集回表过滤 |
| `jsonb_path_ops` | 把从根到叶子的完整路径键串连同终值一起哈希为一个项 | 仅支持包含（`@>`）与路径匹配（`@?`、`@@`），不支持键存在操作符 `?` | 体积通常显著更小，深层嵌套包含查询选择性高 |

### 局部更新的物理写放大与生成列替代

文档模型最容易被低估的成本藏在存储引擎底层。结合[《数据库内核（三）：数据页、堆文件与缓冲池》](/posts/database-internals/storage-pages-tuples-heap-files/#堆文件组织空闲空间与-toast)和[《数据库内核（七）：MVCC 可见性、快照隔离与 SSI》](/posts/database-internals/mvcc-snapshot-isolation-ssi/#mvcc-存储模型追加版本链与回滚日志)的物理规律：PostgreSQL 的多版本并发控制不支持真正的原地字节覆盖。即便 SQL 里只更新了 10 KB 大 `jsonb` 文档里的一个状态标记（如 `jsonb_set(payload, '{status}', '"paid"')`），内核依然必须在堆页里分配一条完整的全新行版本；如果该 `jsonb` 字段超长触发了 TOAST 行外压缩切片存储，修改文档还意味着重写新的 TOAST 切片块并生成大量 WAL；倘若该 `jsonb` 列上又挂着 GIN 索引，索引更新还会阻碍同页 HOT（Heap-Only Tuple）优化，产生剧烈的**写放大**与后续[表膨胀回收压力](/posts/database-internals/mvcc-snapshot-isolation-ssi/#vacuum空间膨胀与事务-id-回卷)[^toast][^gin]。

:::tip[PostgreSQL 18 虚拟生成列、表达式索引与逻辑复制边界]
如果业务只需要按文档里的少数高频标量（例如 `status`）过滤排序，与其整列建庞大的 GIN 索引，不如提取热属性并配合[部分索引](/posts/database-internals/indexes-btree-lsm-concurrency/#物理布局优化后缀截断去重与复合索引)（`WHERE status = 'pending'`）缩小体积[^sql-createindex][^partial]。PostgreSQL 18 将默认生成列改为读时动态计算的虚拟列（`GENERATED ALWAYS AS (...) VIRTUAL`）——`VIRTUAL` 列不占堆元组空间但也**不支持直接建索引**[^gencol]。工程上有两种选型：若仅需单库查询加速，可以保留 `VIRTUAL` 列省掉物理存储，改在底层表达式上直接建立**部分表达式索引**（例如 `ON doc_orders ((payload ->> 'status')) WHERE (payload ->> 'status') = 'pending'`）[^sql-createindex]；若要把派生列直接通过逻辑复制或 CDC 发往下游，则必须显式声明 `STORED`，并在发布的列清单中列出它，或设置 `WITH (publish_generated_columns = stored)` 发布存储生成列[^logical-pub][^gencol]。
:::

## CQRS、Outbox 与变更日志投影

当读模型的维护无法（或不宜）同步塞进写入事务时，就需要通过异步变更流持续投影更新。

### CQRS：读写模型分离而非强行拆分微服务

**命令查询职责分离**（Command Query Responsibility Segregation，CQRS）核心思想是把负责状态校验与写事务的**命令模型**（command model）和专门回答复杂读取的**查询模型**（query model）拆成两套独立演化的结构[^cqrs]。两套模型既可以共存在同一座数据库里（写模型改基础规范表，触发或异步投影到同一库的读汇总表），也可以按需把查询端扩展到独立只读库甚至专用检索引擎[^cqrs]。仅仅给旧表补一张物化视图只是优化读路径；只有当写入约束与读取模型各自独立建模演化时，才构成完整 CQRS。

### 双写原子性陷阱与事务发件箱

应用层常写出这样一段看似自然的伪代码：先 `COMMIT` 订单数据库事务，紧接着调用 `kafka.publish(order_event)` 通知下游更新读模型。这种**应用双写**（dual write）在分布式系统中存在无解的原子性裂缝：数据库提交成功后应用崩溃或网络超时，消息永远丢失，读模型永久落后；倒过来先发消息再提交事务，一旦事务因约束冲突回滚，下游却收到了并不存在的幽灵订单。

**事务发件箱**（Transactional Outbox）用一个本地 ACID 事务彻底消除了这道窗口[^outbox]：业务代码修改规范表 `receipt` 的同时，在同一个本地数据库事务内往旁边的 `outbox` 表插入一条事件记录（含事件唯一编号、实体键、版本序号与载荷）。由于两者同属同一事务，要么同时提交落盘，要么同时回滚。随后由独立的中继器从 `outbox` 提取变更并投递给下游投影器，提供清晰的**至少一次**（at-least-once）投递保证[^outbox][^debezium]。

落地变更提取时有两组架构对照需要一并权衡：

1. **采集机制**：基于日志（Log-based `pgoutput`）vs 触发器（Trigger-based）vs 查询轮询（Query Polling）

| 采集路线 | 源表写入开销 | 物理 `DELETE` 捕获 | 延迟与主要权衡 |
| --- | --- | --- | --- |
| 查询轮询（Polling） | 无额外写 | 不能（需改软删除） | 空轮询耗费 I/O；长事务晚提交易出现时间戳漏行 |
| 触发器记录变更表 | 每次 DML 同步写日志表 | 能 | 写放大与触发器锁直接加在 OLTP 事务上 |
| WAL 逻辑解码（`pgoutput`） | 对业务写路径无额外表写入 | 天然捕获 | 毫秒级低延迟；需开 `wal_level = logical` 并管住槽位 WAL 保留[^cdc] |

2. **订阅对象**：直接订阅业务表（Raw-table CDC）vs 订阅发件箱（Outbox-table CDC）
   直接订阅规范表 `receipt` 省去每次写入多插一行 `outbox` 的空间与 WAL 放大，但下游读模型会强耦合上游表结构演进（改列名或拆表即破坏下游），跨多张业务表的协同修改难以天然聚合成一条领域事件，且源表 `UPDATE`/`DELETE` 受 `REPLICA IDENTITY` 制约；而订阅 `outbox` 表由应用在同一本地事务构造自包含事件（天然携带显式 `version` 与完整载荷，且只做 `INSERT` 不做原地修改或删除），代价则是每笔写事务多一次 `outbox` 插入及定期清理该表（或按时间分区淘汰）的运维开销[^outbox][^debezium]。

### PostgreSQL 逻辑解码 CDC、幂等水位与墓碑防护

Debezium 可以通过[逻辑复制与 `pgoutput`](/posts/database-internals/replication-ha-consensus-foundations/#单主复制物理-wal-流式复制与逻辑复制)接收数据库从 [WAL](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交) 解码出的行变更。事务边界、旧行标识和日志保留会直接影响投影器[^debezium][^cdc]。

- **`ReorderBuffer` 按提交序重组与回滚过滤**：物理 WAL 中多个并发事务的记录互相交错写入。常规非流式解码时，后端在内存 `ReorderBuffer` 中按事务 ID（XID）分别积攒变更，直到读到该事务的 `COMMIT` 记录才按提交 LSN 顺序向下游输出；若读到 `ABORT`，则在 `ReorderBuffer` 中直接丢弃该事务全部变更，绝不污染下游读模型[^cdc]。
- **内存溢写与流式传输**（`logical_decoding_work_mem`）：解码器缓冲的事务变更总量超过 `logical_decoding_work_mem`（默认 64 MB）时，未开启流式的槽位会把缓冲变更**溢写**（spill）到磁盘并在提交时读回；若订阅开启 `streaming`，进行中的大事务会分段提前发往订阅端暂存，并在最终 `ABORT` 时补发流中止消息。主库通过 `pg_stat_replication_slots`（观测 `spill_txns`、`spill_bytes`、`stream_txns`、`stream_bytes`）监控解码溢写与流式状态，订阅端则通过 `pg_stat_subscription` 观测接收与确认进度[^stats-repl]。
- **长事务与 WAL 保留**：`restart_lsn` 是槽还可能需要的最早日志位置。长写事务尚未解码完成时，即使后来提交的事务已经被确认，`restart_lsn` 仍可能落后。限制 `max_slot_wal_keep_size` 后，检查点可能移除槽仍需的日志，此时需要重建消费基线[^slot-view][^slot-keep]。
- **旧行标识**：默认副本标识通常使用主键。`DELETE` 只有用来定位旧行的键，`UPDATE` 携带新元组，两者都不能保证提供旧金额。若直接订阅业务表，可保存上次投影的实体状态来计算差额。本文的发件箱事件另带业务版本号，删除事件也必须带版本；原始 `DELETE` 的主键本身推不出该版本[^logical-pub]。

```mermaid title="CDC 投影怎样处理重放、墓碑与提交顺序" description="订单与发件箱在同一事务提交后，ReorderBuffer 过滤回滚事务并按提交序输出。投影端先在同一事务更新汇总、实体版本水位或墓碑，提交后再向复制槽确认流位点。"
flowchart TB
 tx["提交订单与 Outbox"] --> wal["ReorderBuffer 过滤回滚<br/>按提交序解码 WAL"]
 wal --> stream["至少一次投递"]
 stream --> gate{"版本严格高于<br/>已存实体水位？"}
 gate -->|是| apply["同事务更新汇总、<br/>实体版本或墓碑"]
 apply --> ack["提交后再确认<br/>confirmed_flush_lsn"]
 gate -->|否| skip["跳过重放与乱序旧事件"]
 skip --> ack
 wal -.->|"长事务或确认停滞"| risk["restart_lsn 落后<br/>WAL 积压"]
 class tx actor
 class wal,stream resource
 class gate state
 class apply,ack,skip result
 class risk risk
```

围绕异步投影的水位与顺序，工程上必须严格区分三个极易混用的位置概念：

- **实体版本水位**（entity version watermark）：目标库 `receipt_proj.version` 为每个实体持久化的单调递增版本号，决定某条实体事件是该接纳还是跳过。
- **流消费位点**（stream offset）：按源流记消费进度。直接消费 PostgreSQL 逻辑槽时，`confirmed_flush_lsn` 表示该槽的直接消费者确认接收到了哪里。中间若经过消息队列，还要单独记录投影器的队列分区位点[^slot-view]。
- **对账截止点**（reconciliation cut-point）：核对规范事实源与读模型时，两侧共同对齐的同一逻辑一致性时刻。

在[缓存版本水位](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)中，旁路缓存只拦截 `ver < floor` 的更旧请求，允许同一版本在缓存失效后重新回填；但在累加式 CDC 投影中，同版本重放如果再加一次就会把金额翻倍，因此必须收紧为 `event.version <= saved_version` 严格跳过。由「至少一次投递 + 目标事务内严格单调水位去重」共同保证的状态最终等价于单次生效，这在流处理架构中称为**有效一次**（effectively-once）语义[^ddia11]。具体落地依赖四条铁律：

1. **同一实体串行更新**：同一 `id` 总是路由给一个写入者，或在数据库中序列化它的更新。多个消费者使用 PostgreSQL `READ COMMITTED` 时，可先 `INSERT ... ON CONFLICT DO NOTHING` 建立占位行，再在同一事务的下一条语句中 `SELECT ... FOR UPDATE` 读取并锁住当前版本。仅执行前一条语句不能替已有行完成加锁。
2. **区分状态与增量**：若事件携带 `tenant, day, cents, version` 的完整新状态，先收到 v3 时可以直接从已存 v1 算差额，再忽略晚到的 v2。若 v2、v3 各只携带一笔加款，则每条增量都要计入；可按事件 ID 去重，检测缺口并补放缺失事件。
3. **删除保留墓碑**：若订单 `10001` 在版本 `3` 被删除，投影器绝不能直接物理 `DELETE FROM receipt_proj WHERE id = 10001` 了事——否则紧接着若有一条重放或迟到的 `version = 2` 到达，投影器查无此行就会把死订单重新「复活」。正确做法是在 `receipt_proj` 中保留一条**墓碑版本**（tombstone），记录 `deleted=1` 与更高版本。更隐蔽的情况是乱序下仅含主键 `id` 的 `DELETE`（`REPLICA IDENTITY DEFAULT`）先于早先的 `UPSERT` 到达：即使 `receipt_proj` 当时还查不到该订单（连 `tenant` 和 `day` 都没有），也必须照样插入一条 `(id=10004, tenant=NULL, day=NULL, cents=0, version=2, deleted=1)` 的纯主键墓碑（且不动 `daily_buckets`），随后迟到的 `v1` 才能被 `1 <= 2` 拦住[^ddia11]。墓碑需至少保留超过最大消息重放与乱序窗口后再按计划清理。
4. **投影先提交，源位点后确认**：汇总变更、旧值迁移与每个实体的 `version`/墓碑在同一个目标库事务中提交，之后才确认输入位点。并行消费同一流时，只能确认已全部处理完的连续前缀；若要对外保持源事务原子可见，还应在一个目标事务中应用同一源事务的全部变更。两步之间崩溃会触发从上一已确认位点起的重放，由前三条保证安全吸收；若反过来先确认位点再落盘，一旦中间崩溃就会永久丢事件。若将消费进度表也保存在目标库内，可把它和读模型写入放进同一个原子事务，但向外部复制槽发出的位点确认仍属独立的后续步骤[^ddia11]。

## 对账基准、新鲜度与恢复路径

异步投影运行越久，越不能把「没有报错日志」当成「账目一定平」。

### 单一事实源与一致快照双向对账

日汇总表和 `daily_buckets` 的**事实源**（source of truth）是规范化订单明细。先判断错误出在哪一侧：若订单金额记错，应通过业务流程更正订单并重新投影；若订单正确而投影漏算，应修复消费者并重放或重建派生表。单独手改汇总金额会在下一次刷新时被覆盖。

核对读模型与事实源是否一致，必须满足两个前提：

- **同一统计口径与双向差集**：使用与读模型完全一致的筛选/舍入规则实时聚合基表得到 `truth`，再用双向差集（在 PostgreSQL 中用 `(TABLE truth EXCEPT ALL TABLE read_model) UNION ALL (TABLE read_model EXCEPT ALL TABLE truth)`）同时查出「基表有而读模型漏算」以及「基表已删而读模型多算」两类偏差。只查单边漏行会放过幽灵汇总组。
- **一致截止点**（cut-point）：单库内用同一个[可重复读快照](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)读取事实表和同事务维护的汇总。但当同步链路横跨异步复制槽时，绝不能在线跑一个 `BEGIN ISOLATION LEVEL REPEATABLE READ` 再顺手查 `pg_current_wal_lsn()` 当作初始快照或对账起点：在 `pg_current_wal_lsn()` 之前开启但尚未提交的并发事务，可能不会出现在你的 `REPEATABLE READ` 快照里却在更晚的 LSN 提交；或者先于该 LSN 提交却跨越了快照边界，造成遗漏或重复计算。

```mermaid mobile-direction="TB" title="初始快照与 CDC 逻辑流的安全衔接" description="通过复制槽导出事务一致快照并锁定 consistent_point，基线补齐后从该精确位点衔接逻辑解码流，同时用目标端实体版本水位兜底幂等。"
flowchart LR
 slot["创建逻辑复制槽<br/>SNAPSHOT 'export'<br/>固定 consistent_point"] --> snap["复用 exported snapshot<br/>读取静态基线"]
 slot --> cdc["从 consistent_point 起<br/>流式解码 WAL"]
 snap --> load["写入初始读模型<br/>与初始版本"]
 load --> gate["实体版本水位<br/>合并去重"]
 cdc --> gate
 class slot state
 class snap,cdc resource
 class load,gate result
```

工程上对齐初始基线（以及全量对账截止点）有两条经过验证的路径：

1. **PostgreSQL 导出快照与 `consistent_point` 对齐**：通过流式复制协议执行 `CREATE_REPLICATION_SLOT ... LOGICAL pgoutput (SNAPSHOT 'export')`[^pg-slot-cmd]，主库在同一一致性瞬间返回 `consistent_point`（精确的 WAL LSN）与 `snapshot_name`。保持导出连接开启且不发送下一条命令；回填连接启动 `REPEATABLE READ` 事务，在首次查询前执行 `SET TRANSACTION SNAPSHOT '<snapshot_name>'` 读出该瞬间之前的全量事实基线；随后 CDC 消费者精确从 `consistent_point` 开始拉取逻辑变更，并在目标端继续用实体 `version` 水位防护[^cdc][^pg-slot-cmd]。
2. **分块水印回填**（DBLog）：长快照会使部分死元组长时间不能回收，见[快照保留代价](/posts/database-internals/mvcc-snapshot-isolation-ssi/#清理边界-oldestxmin-与快照保留代价)。DBLog 在日志中写入标记，界定每个主键分块的读取窗口；若窗口内日志已记录某个键的变更，丢弃该键的回填行，避免旧快照覆盖新事件。Debezium 的增量快照采用类似的分块思想[^dblog][^debezium-pg]。

特别留意[多节点分片](/posts/database-internals/partitioning-sharding-distributed-txn/#跨分片查询两阶段提交与-saga)下的水位陷阱：各分片拥有相互独立的日志流与 LSN 序列，绝不能取所有分片 `lsn` 的最大值当作全局进度——分片 A 推进到了 `0/9000000` 而分片 B 停在 `0/2000000` 时，取最大值会严重掩盖 B 的消费积压。必须为每条源分片独立记录**向量水位** `{shard_A: lsn_a, shard_B: lsn_b}`，全局新鲜度受限于最滞后的那一个分片。

### 心跳区分空闲与卡死、以及全量重建兜底

监控面板若简单用 `now() - last_applied_event_commit_time` 报警「投影延迟」，凌晨没有下单流量时这个指标会一路线性飙升触发误报。更隐蔽的故障发生在仅订阅低频业务表时：哪怕被订阅的 `outbox` 或 `receipt` 表一整夜都没有写入，同一 PostgreSQL 集群上的其他高频表依然在持续产生 WAL；由于发布过滤后没有事件送达消费者，消费者迟迟没有新 LSN 可确认，导致槽位的 `confirmed_flush_lsn` 与 `restart_lsn` 长时间停滞不前，最终拖垮磁盘甚至触发 `max_slot_wal_keep_size` 使复制槽失效[^slot-keep][^debezium-pg]。

可周期性写入已加入同一发布的心跳表。Debezium 提供 `heartbeat.interval.ms` 与 `heartbeat.action.query`。对比心跳在源端的产生时间与投影端的应用进度，可以区分业务空闲和链路积压。心跳有助于推进消费确认；旧 WAL 能否释放还取决于 `restart_lsn` 是否前移，以及其他槽、归档和检查点等保留条件[^slot-view][^debezium-pg]。

一旦对账发现大面积结构性漂移（或业务更改了汇总口径、需要调整写热点桶数 $K$），增量修补既慢又易遗漏边界。系统设计之初必须保留一条**全量重建与影子切换兜底路径**：

1. **构建并追平影子表**：新建 `daily_buckets_v2`（若变更分桶数，切忌原地修改在线表的 `K`——`id % K'` 会把存量订单映射进完全不同的桶导致旧值扣减错位，必须在新影子表中按新 $K'$ 重算基线），通过上文的导出快照或分块水印对齐增量流追平，经双向 `EXCEPT ALL` 对账确认 `mismatches = 0`。
2. **加 `lock_timeout` 重试原子切换**：执行 `ALTER TABLE ... RENAME` 需要表级 `ACCESS EXCLUSIVE` 锁。切忌无保护地直接排队——一旦撞上一条慢查询，`ACCESS EXCLUSIVE` 队列会堵死后面所有新进来的看板 `SELECT`。必须包裹 `SET LOCAL lock_timeout = '200ms'` 并配合退避重试在短事务内完成交换。
3. **核对 OID 绑定依赖与权限**：在 PostgreSQL 中，视图定义、外键约束和权限绑定在底层表 OID 而非表名上。重命名旧表后，现有视图仍会指向改名后的旧表，切换流程必须同步重建或替换依赖视图（`CREATE OR REPLACE VIEW`），并校验影子表已继承全部索引与角色授权。

## 实验：物化读模型与幂等 CDC 水位投影

以下先给出在 PostgreSQL 18 上验证直接聚合、物化视图陈旧差额与双向差集对账的 SQL 实验，并附带 `CONCURRENTLY` 刷新、分桶 `bigint` 与 `COALESCE`、以及 `jsonb` GIN 与 PostgreSQL 18 `VIRTUAL` 生成列对比练习；随后用 Python 标准库的 `sqlite3`，验证分桶写热点设计与乱序/重复/迁移/墓碑 CDC 幂等投影的完整收敛过程。

### 实验一：PostgreSQL 18 物化读模型与对账基准

将下面的 SQL 保存为 `model.sql`，用 `psql -X -v ON_ERROR_STOP=1 -d lab -f model.sql` 执行，其中 `lab` 换成一次性 PostgreSQL 18 测试库的名称。所有对象均建在回滚事务的 `model_lab` schema 中，若已有同名 schema 则立即报错退出；10,000 笔订单跨越两天，租户 `1` 占 90%。脚本共用普通视图 `daily_truth` 作为唯一统计口径，避免对照两套看似相同的 SQL 公式[^mv][^refresh]：

```sql title="model.sql"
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

扩展练习 A 查看并发刷新后的总额及空日期的分桶求和，练习 B 比较两种 GIN 索引和局部索引的大小。保存为 `reader_exercises.sql`，沿用上面的 `psql` 命令。不同数据分布下的索引大小会变，临时表只用于本地查询练习[^refresh][^json][^gencol]。

```sql title="reader_exercises.sql"
-- Exercise A: concurrent refresh and an empty day's total
BEGIN;
CREATE SCHEMA model_ext_lab;
SET LOCAL search_path TO model_ext_lab;
CREATE TABLE receipt (id int PRIMARY KEY, tenant int NOT NULL, day date NOT NULL, cents int NOT NULL);
INSERT INTO receipt
SELECT i, CASE WHEN i % 10 = 0 THEN 2 ELSE 1 END,
       DATE '2027-01-01' + ((i - 1) / 5000), 100
FROM generate_series(1, 10000) AS seed(i);

CREATE MATERIALIZED VIEW daily_read AS
SELECT tenant, day, sum(cents) AS total FROM receipt GROUP BY tenant, day;
-- Covering non-expression UNIQUE index required by CONCURRENTLY (add NULLS NOT DISTINCT if keys allow NULL)
CREATE UNIQUE INDEX daily_key ON daily_read (tenant, day);

UPDATE receipt SET cents = cents + 50 WHERE id = 1;
-- Unlike CREATE INDEX CONCURRENTLY, REFRESH MATERIALIZED VIEW CONCURRENTLY can run inside BEGIN...ROLLBACK
-- and acquires EXCLUSIVE lock (allowing concurrent SELECTs while blocking concurrent writes/refreshes).
REFRESH MATERIALIZED VIEW CONCURRENTLY daily_read;
SELECT total FROM daily_read WHERE tenant = 1 AND day = DATE '2027-01-01';

CREATE TABLE daily_buckets (
  tenant int NOT NULL,
  day date NOT NULL,
  bucket int NOT NULL,
  total bigint NOT NULL, -- int8 prevents int4 overflow past ~21.47M units
  live_count int NOT NULL CHECK (live_count >= 0),
  PRIMARY KEY (tenant, day, bucket)
);
-- Ungrouped SUM over an empty day returns NULL; COALESCE ensures 0.
SELECT COALESCE(sum(total), 0) AS empty_day_total
FROM daily_buckets
WHERE tenant = 1 AND day = DATE '2027-01-03';
ROLLBACK;

-- Exercise B: GIN operator classes and partial indexes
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
-- Direct index on status_virtual fails in PG 18; use a partial expression index to avoid STORED heap bloat:
CREATE INDEX idx_status_expr ON doc_orders ((payload ->> 'status')) WHERE (payload ->> 'status') = 'pending';
SELECT pg_size_pretty(pg_relation_size('idx_gin_default')) AS gin_ops,
       pg_size_pretty(pg_relation_size('idx_gin_path')) AS gin_path_ops,
       pg_size_pretty(pg_relation_size('idx_status_stored')) AS partial_stored,
       pg_size_pretty(pg_relation_size('idx_status_expr')) AS partial_expr;
-- For logical replication in PG 18 (temp tables cannot be published; shown as DDL pattern on regular tables):
-- CREATE PUBLICATION doc_pub FOR TABLE doc_orders WITH (publish_generated_columns = stored);
ROLLBACK;
```

### 实验二：Python (`sqlite3`) 写热点分桶与幂等 CDC 投影

保存为 `sim_post11_read_model_cdc.py`，用 Python 3.9+、SQLite 3.24+ 执行 `python sim_post11_read_model_cdc.py`。取一个租户，桶键简化为 `(day, order_id % 4)`。每个事件带订单的完整新状态；删除只带订单号与版本。把同一个 v2 投递两次，就能模拟目标事务已提交、确认消息却丢失的情形。

```python title="sim_post11_read_model_cdc.py"
import sqlite3
from contextlib import closing


def apply(db, order_id, version, day=None, cents=0):
    """Apply a full order state; a missing day denotes a deletion."""
    bucket = order_id % 4
    with db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute(
            "SELECT version, day, cents FROM receipt_proj WHERE id = ?",
            (order_id,),
        ).fetchone()
        if previous:
            old_version, old_day, old_cents = previous
            if version <= old_version:
                return False
            if old_day is not None:
                removed = db.execute("""
                    UPDATE daily_buckets
                    SET total = total - ?, live_count = live_count - 1
                    WHERE day = ? AND bucket = ?
                """, (old_cents, old_day, bucket))
                if removed.rowcount != 1:
                    raise ValueError("Live order has no summary bucket")
                db.execute("""
                    DELETE FROM daily_buckets
                    WHERE day = ? AND bucket = ? AND live_count = 0
                """, (old_day, bucket))

        if day is not None:
            db.execute("""
                INSERT INTO daily_buckets VALUES (?, ?, ?, 1)
                ON CONFLICT(day, bucket) DO UPDATE
                SET total = total + excluded.total, live_count = live_count + 1
            """, (day, bucket, cents))
        db.execute("""
            INSERT INTO receipt_proj VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE
            SET version = excluded.version, day = excluded.day, cents = excluded.cents
        """, (order_id, version, day, cents))
    return True


with closing(sqlite3.connect(":memory:")) as db:
    db.executescript("""
        CREATE TABLE receipt_proj (
            id INTEGER PRIMARY KEY, version INTEGER NOT NULL,
            day INTEGER, cents INTEGER NOT NULL CHECK (cents >= 0)
        );
        CREATE TABLE daily_buckets (
            day INTEGER NOT NULL, bucket INTEGER NOT NULL, total INTEGER NOT NULL,
            live_count INTEGER NOT NULL CHECK (live_count >= 0),
            PRIMARY KEY (day, bucket)
        );
    """)
    apply(db, 41, 1, day=1, cents=200)
    apply(db, 41, 2, day=1, cents=250)
    repeated = apply(db, 41, 2, day=1, cents=250)
    assert not repeated

    apply(db, 41, 3, day=2, cents=250)
    apply(db, 42, 1, day=1, cents=0)
    apply(db, 43, 2)
    late = apply(db, 43, 1, day=1, cents=900)
    assert not late

    actual = dict(db.execute("""
        SELECT day, sum(total) FROM daily_buckets GROUP BY day ORDER BY day
    """))
    # Independent source snapshot at the same cut: (id, day, cents).
    source = [(41, 2, 250), (42, 1, 0)]
    expected = {}
    for order_id, day, cents in source:
        expected[day] = expected.get(day, 0) + cents
    assert actual == expected
    print("replay applied:", repeated, "| late insert applied:", late)
    print("totals by day:", actual)
```

预期输出：

```text
replay applied: False | late insert applied: False
totals by day: {1: 0, 2: 250}
```

订单 41 移到第二天，250 分随它迁移。第一天仍有一笔零元订单，所以汇总里保留 `1: 0`。订单 43 的删除先到，墓碑阻止迟到的插入把它算回第一天。比较两个完整的日期到金额映射，会同时发现少行、多行和金额不同。

## 总结

回到开篇的 50 分更正：直接聚合在新的查询快照里看到 `450050`，定时物化的旧结果仍是 `450000`。增量投影要同时保存订单旧金额和已处理版本，才能在重放时把这 50 分只算一次。对账时还要把明细和汇总对齐到相同的消费进度，否则正常的异步延迟也会被记成差错。

从[关系模型](/posts/database-internals/relational-architecture-query-lifecycle/#关系模型与数据独立性)到这里，订单明细一直是金额更正的依据。每增加一种派生读法，都应能回答同一个问题：如果明天汇总表丢了，能否从明细和后续变更重建出同一张账？

## 延伸阅读

- Martin Kleppmann，[《Designing Data-Intensive Applications》](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/)（第一版第 11、12 章）——深入讨论流式变更日志、有效一次状态处理与派生数据系统的「单一事实源 → 多重只读视图」架构哲学
- [Debezium Documentation](https://debezium.io/documentation/reference/stable/connectors/postgresql.html)——了解如何在生产中配置 PostgreSQL 逻辑复制槽心跳（`heartbeat.interval.ms` / `heartbeat.action.query`）、DBLog 增量快照与断点续传

[^mv]: [PostgreSQL 18: Materialized Views](https://www.postgresql.org/docs/18/rules-materializedviews.html)——区分普通视图与物化视图的数据持久化模型及索引查询路径。
[^refresh]: [PostgreSQL 18: REFRESH MATERIALIZED VIEW](https://www.postgresql.org/docs/18/sql-refreshmaterializedview.html) 说明刷新语义、并发读取、唯一索引前提和单任务限制。
[^refresh-src]: [PostgreSQL 18: matview.c](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/commands/matview.c) 中的 `refresh_by_match_merge` 匹配新旧结果，并对差异执行删除与插入。
[^pgivm]: [sraoss/pg_ivm (PostgreSQL Incremental View Maintenance)](https://github.com/sraoss/pg_ivm)——说明 `pgivm.create_immv` API、`AFTER` 语句级触发器的即时维护机制、可空列计数与极值限制，以及 `READ COMMITTED` 下 IMMV 表级 `ExclusiveLock` 与 `REPEATABLE READ`/`SERIALIZABLE` 并发中止行为。
[^json]: [PostgreSQL 18: JSON Types](https://www.postgresql.org/docs/18/datatype-json.html)——对比 `json` 与 `jsonb` 的存储格式、键序与重复键处理，以及 `jsonb_ops` 与 `jsonb_path_ops` 操作符支持差异。
[^gin]: [PostgreSQL 18: GIN Indexes](https://www.postgresql.org/docs/18/gin.html)——阐述通用倒排索引的构建与多值包含检索机制。
[^toast]: [PostgreSQL 18: TOAST](https://www.postgresql.org/docs/18/storage-toast.html)——说明大字段行外压缩切片存储机制以及更新超长列时的重写代价。
[^gencol]: [PostgreSQL 18: Generated Columns](https://www.postgresql.org/docs/18/ddl-generated-columns.html) 说明生成列的存储与求值方式；[18 分支的索引检查](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/commands/indexcmds.c) 限制直接对虚拟列建索引。
[^partial]: [PostgreSQL 18: Partial Indexes](https://www.postgresql.org/docs/18/indexes-partial.html)——说明按谓词条件仅索引活跃子集以降低写放大与索引体积的设计。
[^cqrs]: [Martin Fowler: CQRS](https://martinfowler.com/bliki/CQRS.html)——以读写模型各自独立的演化边界定义 CQRS，并指出其并不强制要求拆分物理服务或数据库。
[^outbox]: [Chris Richardson: Microservices.io — Pattern: Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html)——阐述在同一本地 ACID 事务中写入业务状态与发件箱表以解决双写原子性窗口的模式。
[^debezium]: [Debezium Reference: Outbox Event Router](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)——展示如何通过基于 WAL 的 CDC 提取发件箱事件并消除表轮询开销。
[^debezium-pg]: [Debezium Reference: PostgreSQL Connector](https://debezium.io/documentation/reference/stable/connectors/postgresql.html)——说明通过 `heartbeat.interval.ms` 与 `heartbeat.action.query` 推进低频订阅表下的复制槽确认位点，以及信号表驱动的增量快照配置。
[^dblog]: [Andreas Andreakis & Ioannis Papapanagiotou: DBLog: A Watermark Based Change-Data-Capture Framework](https://arxiv.org/abs/2010.12597)——提出用低/高水位标记与主键分块窗口替代长事务快照，实现无锁且可恢复的增量回填与变更去重。
[^cdc]: [PostgreSQL 18: Logical Decoding Concepts](https://www.postgresql.org/docs/18/logicaldecoding-explanation.html)与[大事务流式解码](https://www.postgresql.org/docs/18/logicaldecoding-streaming.html)说明提交、回滚、分段发送与恢复后的重复投递。
[^slot-view]: [PostgreSQL 18: pg_replication_slots](https://www.postgresql.org/docs/18/view-pg-replication-slots.html) 定义重启位置与已确认位置。
[^pg-slot-cmd]: [PostgreSQL 18: Streaming Replication Protocol](https://www.postgresql.org/docs/18/protocol-replication.html)——定义 `CREATE_REPLICATION_SLOT ... LOGICAL ... (SNAPSHOT 'export')` 返回 `consistent_point` 与 `snapshot_name` 的一致快照衔接机制。
[^stats-repl]: [PostgreSQL 18: The Cumulative Statistics System](https://www.postgresql.org/docs/18/monitoring-stats.html)——定义发布端逻辑槽溢写与流式统计视图 `pg_stat_replication_slots` 及订阅端状态视图 `pg_stat_subscription`。
[^sql-createindex]: [PostgreSQL 18: `CREATE INDEX`](https://www.postgresql.org/docs/18/sql-createindex.html)——定义 GIN、部分索引、表达式索引与 PostgreSQL 15+ `NULLS NOT DISTINCT` 唯一索引的创建条件与限制。
[^logical-pub]: [PostgreSQL 18: Publication & `CREATE PUBLICATION`](https://www.postgresql.org/docs/18/logical-replication-publication.html) 与 [`CREATE PUBLICATION`](https://www.postgresql.org/docs/18/sql-createpublication.html)——说明发布端对更新和删除记录捕获旧行标识的 `REPLICA IDENTITY` 约束，以及 PostgreSQL 18 新增的 `publish_generated_columns` 选项。
[^slot-keep]: [PostgreSQL 18: `max_slot_wal_keep_size`](https://www.postgresql.org/docs/18/runtime-config-replication.html#GUC-MAX-SLOT-WAL-KEEP-SIZE)——定义逻辑或物理复制槽停滞时主库 `pg_wal` 滞留上限及槽位失效熔断机制。
[^ddia11]: [Martin Kleppmann，《Designing Data-Intensive Applications》第一版第 11 章](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch11.html)——分析端到端有效一次状态更新、投影提交先于位点确认的重放语义，以及乱序到达时的幂等与墓碑防护原则。
