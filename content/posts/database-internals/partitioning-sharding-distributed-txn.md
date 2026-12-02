---
title: "数据库内核（十）：分区、分片重平衡与分布式事务"
description: "从订单分区与跨节点分片出发，解释路由、在线迁移的写屏障，以及两阶段提交和 Saga 如何处理失败。"
publishDate: "2027-01-16T12:00:00+08:00"
tags: ["database", "python"]
---

财务要核对一月份的订单总额，客服却只拿着订单号 `501` 来查明细。订单表按月份分区后，财务查询只需扫一月分区。如果订单按租户分到几台服务器，客服缺少租户编号时，可能要向每台服务器查一次。前一种拆分决定同一实例扫哪些表，后一种拆分决定请求发给哪些节点。

[复制与故障切换](/posts/database-internals/replication-ha-consensus-foundations/#单主多主与无主复制模型)发生在一个分片的多个副本之间，而多个分片各自拥有一部分数据。增加分片时，旧节点仍可能收到写入；跨分片下单时，一边出故障，另一边还得知道能否提交。

## 单库分区裁剪与跨节点分片边界

路由器先确定请求属于哪个分片，再由该分片的主库处理。图中的实线跟踪请求和复制，虚线表示一段键范围迁往新分片；跨分片原子提交还需要协调多个主库，后面的两阶段提交图单独展开这条路径[^distributed]。

```mermaid title="分片路由、复制和迁移各连接哪些节点" description="路由器按键把请求发往对应的主分片 A 或 B；各主分片通过 WAL 独立同步各自的备库，分片间的键范围迁移由虚线表示 B 向新分片 C 移交部分键空间。"
flowchart TB
 router["路由器 · 按键定位"]
 router --> orders["A · 订单主库"]
 router --> stock["B · 库存主库"]
 orders -->|WAL 复制| repA["A 的备库"]
 stock -->|WAL 复制| repB["B 的备库"]
 stock -.->|迁移键范围| shardC["C 接管部分键"]
 class router actor
 class orders,stock resource
 class repA,repB,shardC state
```

### 声明式表分区与编译期、执行期裁剪

在单台 PostgreSQL 18 实例中，可以把逻辑表 `orders` 声明为父表，再按范围（`RANGE`）、列表（`LIST`）或哈希（`HASH`）三种方式拆分子分区[^pg]。以按 `day` 做范围分区为例，真正存储堆元组与索引的是 `jan`、`feb` 等子分区表：一月分区覆盖左闭右开区间 `[2027-01-01, 2027-02-01)`，二月从 `2027-02-01` 开始。插入 `2027-02-01` 的订单时，引擎自动把它路由进 `feb`，绝不会在两个子表各存一份；若没有任何子分区（且未定义 `DEFAULT` 分区）能接纳该值，写入直接报错拒绝[^pg]。

需要注意，直至 PostgreSQL 18，官方仍未合入原生的 `ALTER TABLE ... SPLIT PARTITION` 或 `MERGE PARTITIONS` 语法[^pg]。线上若想把某个月的大分区一分为二或合并历史分区，仍需先用 `DETACH PARTITION [CONCURRENTLY]` 解绑旧表，再手工新建目标子表并把元组重路由进去。

当查询携带条件 `WHERE day >= DATE '2027-01-01' AND day < DATE '2027-02-01'` 时，优化器可以直接证明二月及以后各子分区的下界都大于或等于查询的排他上界、不可能出现匹配行，从而跳过这些子表——这叫**分区裁剪**（partition pruning），PostgreSQL 18 默认开启 `enable_partition_pruning = on`[^pg]。**分区裁剪依靠的是区间边界的逻辑证明，而不是子表上的 B-树索引**：即使计划节点对 `jan` 选择了全表顺序扫描（`Seq Scan on jan`），依然已经成功排除了 `feb`；反之，在每张子表上给 `id` 建好 B-树索引，仅凭 `WHERE id = 501` 仍无法推知该行落在哪一个月，必须依次检索所有子分区[^pg]。

PostgreSQL 18 区分**编译期裁剪**（planning-time pruning）与**执行期裁剪**（execution-time pruning），其中执行期裁剪又按参数获知时机细分为两个阶段[^pg]：

- 编译期裁剪：查询条件为常量或 `IMMUTABLE` 表达式时，优化器在生成执行计划前就剔除无关子表；被排除的子表压根不会出现在计划树中，执行期也无需对其加锁[^pg]。
- 执行器初始化阶段裁剪（initialization-time pruning）：当条件依赖 `PREPARE`/`EXECUTE` 通用计划（generic plan）的绑定参数，或依赖不关联外层行的 `InitPlan` 标量子查询等在执行启动瞬间即可求值的运行期参数时，计划树的 `Append` / `MergeAppend` 节点在规划期仍保留候选子表；待到执行器初始化子计划前，立即剪除无关分区。在 `EXPLAIN (ANALYZE)` 输出中，`Append` 节点会显示 `Subplans Removed: N`，而被移除的子分区扫描节点不会出现在最终计划树里（但因规划期仍挂在树上，执行启动前仍需先获取其表锁）[^pg]。
- 实际执行重扫阶段裁剪（execution-time rescan pruning）：当条件依赖随外层迭代不断变化的参数（例如 `Nested Loop` 连接的内表参数化扫描或关联子查询）时，执行器必须先初始化全部候选子表，并在每次重扫时动态跳过不匹配分区；整轮执行一次都未命中的子表会保留在 `EXPLAIN (ANALYZE)` 计划树中，并标记为 `(never executed)`[^pg]。

### 单节点分区与分布式分片的边界

单库表分区与分布式**分片**（sharding）看似都在「拆大表」，实际面对的资源瓶颈完全不同：

| 对比维度 | 单库声明式表分区 | 分布式跨节点分片（Sharding） |
| --- | --- | --- |
| 故障域与硬件资源 | 共享同一台机器 CPU、内存、I/O 与一条 WAL 流 | 分布在无共享（shared-nothing）的独立节点或副本集上 |
| 解决的核心痛点 | 降低单棵 B-树高度、缩小 `VACUUM` 范围、秒级 `DROP` 历史分区 | 突破单主写入吞吐天花板、分散海量存储与内存热点 |
| 与复制的关系 | 同一份分区树整体随物理流复制到备机 | 复制拷贝同一所有者的状态，分片拆分不同键范围的所有权 |
| 跨组查询与事务成本 | 仍在同一本地锁管理器与单一事务快照内完成 | 涉及网络扇出、分布式连接、重平衡窗口与跨节点协调提交 |

换言之，如上一篇所述，在分片 B 后面加挂两台只读备机，能分担读流量和提供故障切换容灾，却无法分摊分片 B 主库的写入压力；只有把 `[50, 75)` 这段键范围的所有权迁给分片 C，才能把写入并发拆成两半。

## 分片策略、热点拆分与二级索引

把数据分布到多台独立所有者的前提，是选出决定数据归属的**分片键**（shard key），并明确非分片键查询如何建立索引。

### 分片键的基数、倾斜与单调写热点

MongoDB 8.0 在评估分片键时总结了三条决定集群能否水平扩展的量化特征[^key]：

1. 基数（cardinality）：分片键取值的去重个数决定了集群理论上的最大可切分块数。若按只有十几个取值的大区或布尔状态分片，即使扩到一百台节点也无块可分[^key]。
2. 频率分布（frequency / skew）：即使基数很高，若 90% 的订单集中在头部大租户 `tenant=1` 下，所有针对该租户的数据和流量依然挤在同一分片内，形成不可再分的巨型块（jumbo chunk）[^key]。
3. 单调性（monotonicity）：以自增 `order_id` 或下单时间戳 `created_at` 作为范围分片键时，所有新订单几乎同时落入当前最大区间所在的尾部分片，令其余节点在写入高峰期无事可做[^key]。

:::note[分片键一旦选定，修改的代价远高于建索引]
单机表发现索引不合适，通常在线 `CREATE INDEX CONCURRENTLY` 即可补救；分片键却决定了物理数据跨越哪台服务器落盘。线上更换分片键往往需要按新键重新分流数据、双写验证与全簇重平衡，工程成本接近一次在线迁库。设计初期不仅要统计各键的行数占比，更要统计高频读写请求携带哪些条件[^key]。
:::

### 范围分片、哈希取模、一致性哈希与逻辑槽位

决定数据如何从键映射到分片时，工程界主要有四种演进机制：

- 范围分片（range sharding）：按连续有序区间划分（例如租户 `[0, 50)` 归 A，`[50, 100)` 归 B）。它保留了相邻键的物理局部性，支持高效的跨键区间扫描，但容易受到单调键尾写热点和范围倾斜的影响[^key][^routing]。
- 哈希取模（modular hashing）：在键哈希近似均匀、节点同权时，`hash(key) % N` 能把连续到来的不同键分散到 $N$ 个分片，但同一热键仍落在一处。由 $N$ 扩为 $N+1$、保留原节点编号并假设哈希均匀时，原映射保持的比例约为 $1/(N+1)$，其余键都要改换归属。
- 一致性哈希与虚拟节点（consistent hashing with virtual nodes）：键顺时针交给环上首个节点。Karger 等（1997）指出，在 $N$ 台节点上仅放单个随机点时，最忙分片仍可能出现 $O((\log N)/N)$ 量级的负载倾斜；为此 Amazon Dynamo（2007）将每台物理机拆成 $v$ 个**虚拟节点**（virtual nodes）散落环上，靠多点采样平均把分片负载的标准差压低到 $O(1/\sqrt{v})$ 量级，同时能按硬件规格调节单机虚拟节点数[^karger][^dynamo]。扩缩容时，新增一台期望仅接管 $1/(N+1)$ 的键，移除一台期望只迁移 $1/N$[^karger]。
- 固定逻辑槽位（fixed logical slots / virtual buckets）：集群预先划分固定数量（例如 1024 或 16384 个）的逻辑槽位，`slot = crc16(key) % 16384` 的哈希算法永远不变；路由器只维护一张极小的「槽位 → 物理分片」映射表。重平衡只把若干整槽位从旧分片迁往新分片，既彻底解耦了键哈希与节点数，又避免了范围分裂对热点边界的复杂计算。

当单个租户占了九成写入流量，可把分片键改为 `(tenant_id, bucket)`。按 `bucket = hash(order_id) % B` 把该租户的订单分入 $B$ 个桶，再把桶分配到不同分片[^key]。例如 8 个桶分给 8 个分片时，单笔订单可以直接路由，全租户订单列表则可能需要查询 8 个分片。实际负载是否分散，取决于散列结果和桶的分配。

### 文档分区本地索引与词项分区全局索引

一旦客服仅凭非分片键 `order_id = 501` 发起检索，如何在分片集群中建立二级索引？这里存在两条结构截然相反的路径，代表写入开销与读取扇出之间的硬权衡[^ddia6]：

| 对比维度 | 文档分区本地索引（Local Index） | 词项分区全局索引（Global Index） |
| --- | --- | --- |
| 索引存放位置 | 按主键/分片键与源行放在同一个分片内 | 按二级索引列本身重新分片（如按 `hash(order_id)` 路由） |
| 写入路径代价 | 纯本地原子更新：改主行与改本地索引在同一本地事务内完成 | 跨节点更新：改写分片 B 的主行时，必须同步或异步修改其他索引分片 |
| 非分片键查询方式 | **散射汇集**（scatter-gather）：路由器广播所有分片并归并结果 | 定向单分片查找：直接定位索引分片（通常还需回表主分片） |
| 尾延迟与热点风险 | 查询延迟受制于最慢分片，并发扇出放大长尾；局部强一致 | 点查可水平扩展；但低基数索引列会产生单点写热点 |

采用本地索引时，给分片 A 和分片 B 各自加上 `order_id` 的 B-树索引只能降低单机内部扫描页数，无法帮路由器免掉向全部分片广播的动作[^routing]。这还会带来显著的**长尾延迟放大**：假设单个分片超时（超过延迟预算，例如落在 P99 长尾之外）的概率为 $p$，当一次散射查询同时扇出到 $K$ 个分片并等待全员返回时，只要有任意一片落入长尾就会拖慢整条请求，命中慢分片的概率上升为：

$$
P(\text{至少一片超时}) = 1 - (1 - p)^K
$$

哪怕单分片慢请求率只有 $p = 0.01$，扇出到 $K = 20$ 个分片时，整条查询撞上长尾的概率已达到 $1 - 0.99^{20} \approx 18.2\%$。DynamoDB 的 LSI 是更具体的产品契约：其分区键与基表相同，`Query` 必须给定该分区键的值，只知道排序键不能直接发起定向查询[^dynamodb]。

若改用词项分区全局索引，除了面对异步投影带来的陈旧读/悬空项或同步维护引起的跨分片事务代价[^dynamodb][^ddia6]，工程上还需权衡两个设计细节：第一，若为 `status = 'PAID'` 等低基数列建全局索引，全集群的订单写入都会涌向保存 `'PAID'` 词条的那一个索引分片，制造出比原表更剧烈的写热点；第二，全局索引若只存 `(index_key, shard_id, primary_key)`，命中索引后还必须再发一跳 RPC 回源主分片读完整行，若改把常用列冗余带入索引形成**覆盖投影**（covering projection），则能省去回表 RPC，代价是索引体积膨胀与更多字段更新时的跨片写放大。

## 在线重平衡与路由目录一致切换

随着分片 B 写入逼近上限，第三台机器 C 上线并准备接过租户范围 `[50, 75)`。如何在不停机前提下完成所有权交接，保证不丢写、不双主、不漏读？

### 范围迁移状态机与写屏障

直接「先拷一批数据到 C、再把路由目录改指向 C」存在明显的丢写窗口：如果在拷贝开始后、目录切换前的几秒钟里，订单 `502` 写入了当时仍合法的所有者 B 并返回客户端成功，而随后路由直接切向 C，订单 `502` 在 C 上就会消失，甚至更糟——C 又为新请求覆盖了冲突状态。

同样危险的是缺乏显式交割的盲目切目录：假如协调者仅单方面在元数据目录里把 `[50, 75)` 改指向 C 并开放 C 写入，而恰巧因网络分区或消息滞后导致原所有者 B 尚未感知版本推进，此时带着旧路由缓存 `epoch=1` 的客户端仍会把新写入发给 B 并获得成功——B 与 C 就会在同一键范围上同时接受写入形成脑裂双主。参考 MongoDB 8.0 分片均衡器（balancer）的安全协议，完整在线迁移必须由迁出方与目录共同按状态机推进[^migrate]：

1. 一致快照拷贝：选定一致性快照起点，将分片 B 上 `[50, 75)` 的历史数据批量拷贝至分片 C，此时所有线上读写仍由 B 独占负责。
2. 增量日志追赶：持续读取拷贝期间 B 在该范围产生的增量操作日志（WAL / oplog）并重放至 C，把两者的差距收敛到毫秒级。
3. 写屏障排空与显式交割：到达切换临界点时，B 主节点自身对范围 `[50, 75)` 施加极短暂的**写屏障**（write barrier）——拒收或暂缓新写请求，排空已在途本地写事务，把最后一批尾部增量刷至 C 并确认追平。**原所有者 B 必须显式交出所有权**（或等待第九篇所述的有界 Raft 领导者租约彻底过期），在 B 本地先推进代次或吊销该范围权限，绝不允许在 B 仍认为自己可写时就开放 C 接收写入[^migrate]。
4. 原子更新带代次的路由目录：向高可用元数据目录（通常由 [Raft 共识组](/posts/database-internals/replication-ha-consensus-foundations/#raft-共识状态机与日志安全性)维护）提交原子更新，把 `[50, 75)` 所有权从 B 改写为 C，同时递增路由版本号（`route_epoch: 1 → 2`）[^migrate]。
5. 陈旧路由器拦截与重定向：由于 B 在第 3 步已先一步推进了本地代次并放弃 `[50, 75)`，即便随后发生短暂网络分区，缓存着旧目录 `epoch = 1` 的路由器只要继续把针对租户 `52` 的读写发往 B，B 就能确定地比对本地代次与归属范围，当场拒绝并返回 `StaleConfig` / 重定向响应，强制调用方刷新路由目录后重试 C[^routing]。
6. 异步安全清理：确认不再有旧快照长读请求停留在 B 的 `[50, 75)` 范围后，后台异步删除 B 上已迁出的孤立数据[^migrate]。

### 分片所有权转移与副本同步的叠放

迁移进入第 4 步后、第 6 步尚未删完之前，磁盘上会短暂并存两份 `501` 与 `502` 的物理拷贝（一份在 C 上活跃服务，一份在 B 上待删）。但查询绝不能因此把同一订单计算两次——路由器与执行层必须只采纳当前路由目录所指唯一所有者的结果，在切换尚未最终清理完成时对旧分片保留数据按所有权边界过滤[^migrate]。

这里再次看清了副本同步与所有权迁移的正交叠放：B 内部可以有 1 主 2 备确保单分片高可用，C 内部同样可以有 1 主 2 备；重平衡是在两套独立副本组之间交割一段键空间的唯一主控权，并配合显式交割与路由代次杜绝双写。

## 跨分片查询、两阶段提交与 Saga

当业务查询或写事务必须跨越分片 A（订单）和分片 B（库存）时，单机优化器与单机锁管理器不再够用。跨片修改要么依靠**两阶段提交**（Two-Phase Commit，2PC）把多个分片的提交绑定成原子决议，要么拆成由**长活事务补偿模式**（Saga）驱动的多步本地事务。在讨论这两条写协调路线前，先看读路径上的跨分片执行算子，以及支配所有分布式存储取舍的理论边界。

### 跨分片连接与两阶段聚合

分布式查询执行器处理跨分片 `JOIN` 时，依据表分布方式选择三类物理策略[^distributed]：

- **共置连接**（co-located join）：若订单主表与订单明细表采用完全相同的分片键（如 `tenant_id`）及一致的槽位/范围边界，且连接谓词包含分片键，路由或协调者即可把连接直接下推到各个分片本地完成，零跨节点洗牌网络开销。
- **广播连接**（broadcast join）：当小表（如几十行仓库字典表 `warehouses`）需要与按租户切分的大表 `orders` 连接时，把小表全量广播拷贝到每个订单分片即可实现本地并行连接。
- **重分区哈希连接**（repartition / shuffle hash join）：如果按租户分片的 `orders` 与按仓库分片的 `inventory` 在 `sku_id` 上连接且双方都很大，执行器只能从所有分片扫描匹配行，按连接键 `hash(sku_id)` 通过网络重新分发到临时工作节点做哈希连接。其网络传输成本正比于参与连接的过滤后行数 × 行宽。

针对 `GROUP BY tenant` 等全局聚合，系统则采用**两阶段聚合**（two-phase aggregation）：先下推到各分片做局部预聚合，再由协调节点合并局部状态[^distributed]。`SUM` 与 `COUNT` 只需收集各片局部和再相加；`AVG` 必须下推收集 `(local_sum, local_count)` 二元组而非局部平均值；而精确 `COUNT(DISTINCT user_id)` 若未按 `user_id` 分片，则不能直接把各片去重计数相加，只能按去重键重新洗牌或换用 HyperLogLog 近似合并。

### CAP、PACELC 与一致性光谱

跨节点协作必须面对两个相互咬合的分布系统边界：

- **CAP 定理**：Gilbert 与 Lynch（2002）形式化证明了 Brewer 猜想——在异步网络里，节点间消息可能任意延迟或丢失，因此网络分区容忍性（Partition tolerance，P）是必选项而非可选项；当网络真正断开形成分区时，系统只能在**线性一致性**（Consistency，C——任意读总能看到最新已完成写入，不同于 ACID 的语义完整性约束）与**可用性**（Availability，A——所有非故障节点必返回非错误响应）之间二选一[^cap]。
- **PACELC 定理**：Abadi（2012）指出 CAP 只描绘了罕见的分区故障态（If P）；而在没有分区的绝大多数正常时间里（Else），系统依然要在延迟（Latency，L）与一致性（Consistency，C）之间取舍[^pacelc]：

| 代表路线 | 分区时取舍 | 常态下取舍 | 典型实现与核心机制 |
| --- | --- | --- | --- |
| PC/EC | 保一致（拒少数派） | 付同步延迟换强一致 | Google Spanner、CockroachDB、TiDB：Paxos/Raft 共识 + 2PC/TrueTime/TSO |
| PA/EL | 保可用（草率仲裁） | 异步复制换毫秒低延迟 | Amazon Dynamo：向量时钟 + 提示移交（第九篇无主仲裁模型） |
| 本地 ACID + Saga | 各服务本地可用 | 单步立即放锁提交（L） | 跨异构微服务长链路：放弃跨步隔离性，靠补偿日志最终收敛 |

### 两阶段提交的阻塞边界、3PC 与现代加固

若一次下单必须在分片 A 写入订单记录，同时在分片 B 扣减库存，且业务要求要么全成、要么全退，直接先后执行两个独立本地 `COMMIT` 会在中间留下一道致命故障裂口。2PC 引入事务协调者（Transaction Manager），通过投票与持久化决议把多片提交绑定成原子动作[^distributed]：

```mermaid title="两阶段提交中，分片从何时开始等待决议" description="两个分片先持久化准备记录，再投 YES。从投票到获知决议，分片必须保留锁。协调者收到两票后先持久化 COMMIT，再通知分片；若通知中断，可按这份记录恢复。"
sequenceDiagram
  participant A as 订单分片
  participant TM as 协调者
  participant B as 库存分片
  TM->>A: PREPARE
  TM->>B: PREPARE
  A-->>TM: 已准备，YES
  B-->>TM: 已准备，YES
  Note over A,B: 分片持锁，等待最终决议
  Note over TM: 持久化 COMMIT
  TM->>A: COMMIT
  TM->>B: COMMIT
  A-->>TM: 已提交
  B-->>TM: 已提交
```

2PC 虽然保证了原子性，却带有经典的高阻塞风险，关键在于分清参与者崩溃与协调者崩溃的后果差异[^distributed]：

- 参与者崩溃：若分片 B 在投出 `YES` 前崩溃，协调者超时收不到赞成票，直接向全员发 `ABORT`；若 B 在持久化 `Prepared` 记录并回复 `YES` 后才崩溃，B 重启恢复时在[预写日志 WAL](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)里看到处于未决态的 `Prepared` 记录，主动向协调者询问最终决议即可继续推进。协调者通常启用**默认中止**（Presumed Abort）优化：仅在决定提交时才强制刷盘写 `COMMIT` 决议日志；若协调者崩溃前尚未落盘任何决议，重启后查询日志为空即可确定回复 `ABORT`，从而省去中止路径的同步刷盘开销[^distributed]。
- 协调者崩溃的阻塞窗口：如果分片 A、B 都已经持久记下 `Prepared` 并向协调者投了 `YES`，此时协调者突然宕机——两位参与者已经向协调者让渡了单方面回滚或提交的权利，陷入所谓的**存疑状态**（in-doubt）。在等待协调者重启读取持久决议日志期间，分片 B 既不能自作主张回滚放锁（万一协调者已持久化 `COMMIT` 会破坏原子性），也不能自行提交，只能无限期继续持有 `tx101` 在[本地锁管理器](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)中锁住的行锁与事务槽位，直接阻塞其他试图扣减同一库存 SKU 的无辜并发事务[^distributed][^prepare]。

:::warning[为什么 PostgreSQL 默认关闭 `max_prepared_transactions`]
PostgreSQL 用 `PREPARE TRANSACTION` 支持外部 XA/2PC 事务管理器，且持久化后的准备状态能在数据库重启后继续保留锁。正因遗留未决的 `pg_prepared_xacts` 记录会长期霸占行锁并锁住全局 `xmin` 水位、阻断[全库 `VACUUM` 回收死元组](/posts/database-internals/mvcc-snapshot-isolation-ssi/#vacuum空间膨胀与事务-id-回卷)，PostgreSQL 18 默认将 `max_prepared_transactions` 设为 `0` 禁用该特性，仅在接入可靠外部协调者时才按需开启并严密监控[^prepare][^maxprep]。
:::

学界曾尝试用协议本身的第三阶段消除阻塞：Dale Skeen 在 1981 年提出**三阶段提交**（Three-Phase Commit，3PC），在 `Prepared` 与 `COMMIT` 之间插入 `Pre-Commit` 缓冲阶段[^skeen3pc]。在「节点只发生停机故障（fail-stop）且网络绝不发生分区」的理想假设下，只要任一存活节点处于 `Pre-Commit` 态，就能断定全员均已投出 `YES`，于是新接管的协调者可安全推进提交而不永久阻塞。然而一旦放入允许任意网络分区的真实异步网络，若协调者刚发出一半 `Pre-Commit` 消息便发生分区，收到 `Pre-Commit` 的分区一侧超时后会自动提交，而另一侧仍停在 `Prepared` 态且收不到消息的节点却可能超时回滚（或只得退回阻塞以防脑裂）——3PC 无法在异步分区网络里同时守住非阻塞与原子性[^paxoscommit]。

因此现代分布式数据库放弃了 3PC，改用共识日志加固 2PC 并配合精密时间戳设计全局快照：

1. Paxos Commit（Gray & Lamport 2004）：用多副本共识协议组取代单台协调者持久化每一笔提交决议，把协调者单点阻塞风险直接收容到多数派容错之内[^paxoscommit]。
2. Google Spanner（Paxos 分片 + TrueTime 与 Commit Wait）：每个分片运行在独立 Paxos 共识组上以消除协调者与参与者的单点宕机阻塞；跨分片提交的外部一致性（External Consistency）则依赖原子钟与 GPS 支撑的 TrueTime API[^spanner]。每次调用 `TT.now()` 返回包含当前真实物理时间的不确定性区间 $[\text{earliest}, \text{latest}]$（宽度记为 $2\epsilon$，典型上限 1–7 ms）。跨片 2PC 协调者选定提交时间戳 $s \ge \text{latest}$ 后，在对外确认成功与放锁前必须主动执行**提交等待**（Commit Wait）——等待直到 $\text{earliest} > s$（至少经过 $2\epsilon$ 窗口）才放行[^spanner]。这保证在真实物理时间上晚于该事务结束的所有后续读取，无需加锁即可在快照上读到该提交[^spanner]。
3. CockroachDB（HLC 与不确定性读取重启）：在普通云机器与 NTP 同步条件下没有原子钟，CockroachDB 采用**混合逻辑时钟**（Hybrid Logical Clock，HLC）并在事务启动读取时刻 $T_{\text{read}}$ 划出宽度为 `max_offset` 的不确定性窗口 $(T_{\text{read}}, T_{\text{read}} + \text{max\_offset}]$[^crdb]。若事务读到某条落在该窗口内的新写入 $T_{\text{write}}$（无法区分对方究竟发生在因果过去还是时钟超前导致的未来），系统通过推进时间戳或触发**不确定性读取重启**（uncertainty read restart）把自身推到 $T_{\text{write}}$ 之后重读，以轻量的重试代价换取可串行化隔离[^crdb]。
4. Percolator 与 TiDB / TiKV（TSO + 主锁原子见证）：Google Percolator 以及在其之上发展出并行提交与悲观锁优化的 TiDB / TiKV，引入中心高可用**时间戳授时器**（Timestamp Oracle，TSO；TiDB 中由 PD 分配单调递增的 `start_ts` 与 `commit_ts`）彻底消除了分布式时钟漂移区间[^percolator][^tikv]。协议把锁与提交状态直接下沉到存储引擎的 `data`、`lock`、`write` 列族中：`Prewrite` 阶段客户端任选一个写入键作为**主锁**（Primary Lock），其余键写为在 `lock` 列族中指向该主锁位置的从锁（Secondary Locks）；进入 `Commit` 阶段后，客户端先以单行原子操作将主锁从 `lock` 列族移除并在 `write` 列族写入 `commit_ts` 记录。**主锁提交记录在存储层的原子落盘才是整笔跨分片事务的唯一提交见证**：即便协调客户端在清理其余从锁前崩溃，后续任何撞上残留从锁的并发事务只需回查主锁的 `write` / `lock` 状态，就能确定地前滚提交或回滚清理从锁，彻底摆脱协调进程失联导致的阻塞[^percolator][^tikv]。

### 跨分片分布式死锁：局部检测盲区与处理策略

一旦悲观分布式事务在多个分片上结合严格两阶段封锁（Strict 2PL）与 2PC，就会遇到单机锁表看不见的**跨分片分布式死锁**[^distributed]。假设并发事务 $T_1$ 先在分片 A 持锁 `k1`、再向分片 B 申请锁 `k2`，同时 $T_2$ 先在分片 B 持锁 `k2`、再向分片 A 申请锁 `k1`：

- 分片 A 的局部等待图（WFG）只看得到 $T_2 \to T_1$ 一条边；
- 分片 B 的局部等待图只看得到 $T_1 \to T_2$ 一条边。

**两张单机等待图各自完全无环**，单机死锁检测器永远无法触发拆环，双方会在跨片等待中一直卡死到超时。工程上处理跨分片死锁主要有三条路径[^distributed]：

1. 短锁等待超时（lock timeout）：简单可靠，但阈值过短会误伤正常长耗时查询，过长则会抬高尾部延迟。
2. 基于全局时间戳的无环预防：直接沿用[第六篇的 Wait-Die 与 Wound-Wait 策略](/posts/database-internals/transactions-isolation-anomalies/#时间戳预防wait-diewound-wait-与加锁排序)，为跨片事务分配全局单调启动时间戳，迫使等待边在时间戳方向上单调推进从而结构性绝环[^distributed]。
3. 边缘追踪探边与幻象死锁（edge-chasing & phantom deadlock）：分片之间沿「等待者 → 持有者」边界转发探测消息（如 Chandy–Misra–Haas 探针），探针绕回发起事务自身即判为死锁。但在异步网络里，如果 $T_1 \to T_2$ 的探测消息尚未抵达时 $T_2$ 恰好已完成提交并放锁，过时的探边消息仍可能在汇总过程中拼出一条已经不存在的**幻象死锁**（phantom deadlock）导致无辜中止。因此现代分布式数据库常以短锁超时配合 Wait-Die/Wound-Wait 预防（或局部集中探环后交给客户端幂等重试）为主。

### 长活事务 Saga：隔离缺失、补偿重试与防护对策

面对跨越异构服务、长耗时外部支付网关或高吞吐微服务调用时，锁住数据库行等外部长往返并不现实。Garcia-Molina 与 Salem 在 1987 年提出用 Saga 模型把一个长分布式事务实例 $S_1$ 拆解成一连串各自独立提交的本地 ACID 短事务 $T_1, T_2, \dots, T_n$；一旦第 $k$ 步失败，系统不回滚已提交的物理历史，而是按逆序逐一执行业务语义上的**补偿事务**（compensating transaction）$C_{k-1}, \dots, C_1$ 撤销影响[^saga]。

协调这串步骤有两种风格[^saga-io]：

- 编排式（Orchestration）：由一位中央 Saga 编排器状态机维护持久化执行轨迹，依次向订单、库存、支付服务发出正向前进指令并在失败时按逆序驱动补偿。状态集中、易追查复杂分支，但要保证编排器高可用。
- 协同式（Choreography）：没有中心控制器，每个服务提交本地事务后发布领域事件，下游服务监听事件触发下一步或反向发射失败事件。路径简单适合短链路，步骤增多后依赖拓扑与环路极难排查。

无论采用编排式还是协同式，只要服务先提交本地业务表再向消息队列发送领域事件或补偿命令，两者之间就同样存在崩溃丢消息的裂口；工程上必须通过[事务发件箱与 CDC 投递](/posts/database-internals/denormalization-query-oriented-modeling/#双写原子性陷阱与事务发件箱)把业务状态更新与事件记录写进同一本地 ACID 事务，再以至少一次语义投递出去[^saga-io]。

```mermaid mobile-direction="TB" title="Saga 的可补偿前缀、枢轴分界与逆向补偿" description="枢轴之前的每一步都可低成本语义撤回：T1 预留库存与 T2 建待定订单各自本地提交；若枢轴步 T3 扣款失败，编排器按逆序调用幂等补偿 C2 与 C1 收敛。一旦跨越枢轴，只能带幂等键重试推进 T4 确认订单，不再回退。"
flowchart LR
  t1["T1 预留库存<br/>(可补偿步)"] -->|推进| t2["T2 建待定单<br/>(语义锁 PENDING)"]
  t2 -->|进入枢轴| t3["T3 外部扣款<br/>(枢轴事务)"]
  t3 -->|成功: 不再回退| t4["T4 确认订单<br/>(可重试推进)"]
  t3 -.->|失败: 逆序补偿| c2["C2 取消订单<br/>(幂等撤销)"]
  c2 -.->|幂等重试直到收敛| c1["C1 释放库存<br/>(归还可用量)"]
  class t1,t2,t4 actor
  class t3 state
  class c2,c1 risk
```

一个完整 Saga 的步骤必然划分为三类：**可补偿事务**（compensable transactions）→ **枢轴事务**（pivot transaction）→ **可重试事务**（retriable transactions）[^saga-io]。特别需要注意补偿事务本身也必须是可重试的：在业务协议里，补偿步骤 $C_i$ 不能再以逻辑失败退回（否则系统既无法前进也无法「撤销撤销」），必须带幂等键借助持久化日志无限期指数退避重试直到成功收敛；只有遇到不可恢复的数据损坏等极端异常时，才转入死信队列（Dead-Letter Queue，DLQ）触发人工对账兜底[^saga-io]。

| 维度 | 两阶段提交（2PC） | 长活事务补偿模式（Saga） |
| --- | --- | --- |
| 原子性实现 | 协议层预留锁与持久状态，物理回滚未提交变更 | 业务层执行逆向补偿事务（语义撤销，物理历史保留） |
| 隔离性保障 | 强隔离（准备阶段持续持有物理锁直至决议落地） | 无跨步全局隔离（中间已提交状态立即对外可见） |
| 并发与锁阻塞 | 高（协调者或网络故障导致参与者进入阻塞窗口） | 低（单步提交即放锁，适合长链路与跨异构服务） |
| 对外部动作兼容性 | 无法直接回滚已发短信或外部三方扣款 | 靠重排枢轴位置与异步退款/人工兜底消化不可逆副作用 |

由于每一步都在本地直接提交放锁，Saga 只保留了 ACID 中的 **ACD**（原子性 Atomicity、一致性 Consistency、持久性 Durability），唯独缺失隔离性（Isolation）。其他并发请求可以在 $S_1$ 全部收口前看到并修改中间状态，引发三类并发异常[^saga][^saga-io]：

1. 脏读：Saga 实例 $S_1$ 的步 $T_1$ 刚把库存从 5 扣到 3 并提交，随后支付失败触发补偿退回 2 件；并发下单或展示请求 $S_2$ 在补偿完成前就已经看到了「只剩 3 件」甚至误触发缺货提示。
2. 丢失更新：$S_1$ 在 $T_1$ 修改了订单状态后、整个 $S_1$ 尚未结束；此时并发取消请求 $S_2$ 直接把订单覆盖为 `CANCELLED`，随后 $S_1$ 的后续步骤或补偿又覆写了 $S_2$ 的修改。
3. 不可重复读：同一用户连续两次读取同一订单，第一次在 $S_1$ 提交 $T_1$ 后看到「库存已扣、订单 `PENDING`」，一秒后 $S_1$ 支付失败补偿完毕，第二次却退回初始状态。

因此，真实生产落地 Saga 必须搭配一组 ACD 防护对策（ACD countermeasures）[^saga-io]：

- **语义锁**（semantic lock）：在 $T_1$ 中不直接扣除真实可用状态，而是为行打上 `PENDING` / `RESERVED` 标记（例如将订单写为 `PENDING`、库存转入预留字段），强制后续并发读或修改请求识别未决状态并按规则排队或避让。
- **交换律更新**（commutative updates）：把依赖读取旧值再覆写的 `SET balance = 3` 改为可交换的增量运算 `ADD balance, -2` / `ADD balance, +2`，使补偿动作即使与并发加减交叉执行也不至于互相覆写丢数。
- **悲观视图**（pessimistic view）与枢轴编排：悲观视图指通过重排步骤顺序来最小化脏读暴露的业务风险窗口——优先把低成本可补偿且最可能触发约束拒绝的预留扣减步（如先冻结扣减额度或预占库存，使并发脏读宁可保守拒单也不会误超卖）放在可补偿前缀里；把不可逆外部动作（如向银行网关请款）放在所有可补偿步之后作为枢轴事务；而把放宽限制、发放权益或确认发货等高风险结果推迟到枢轴之后的可重试事务阶段（跨越枢轴后只准带幂等键往前重试推进直到成功，不能再回退）[^saga-io]。
- 版本校验与幂等补偿：每步正向、逆向和重试操作都必须绑定唯一业务幂等键（如 `(tx_id, step)`），防止网络超时重试时把一次释放库存重复加两次；更新前按版本号复查（如乐观锁比对 `version`）拦截错序覆盖。

此外，在对并发脏读或资金超卖更为敏感的业务域，常见一种与 Saga 互补的变体——**TCC**（Try–Confirm–Cancel）：借鉴 Pat Helland 提出的实体边界与双向预留协议思想，TCC 要求每个参与服务拆出 `Try`（资源检查与冻结预留）、`Confirm`（使用预留确认扣减）和 `Cancel`（释放冻结）三个业务接口。相比 Saga 先把变更写入正式业务状态、失败后再发散补偿，TCC 把并发隔离窗口收拢到 `Try` 预留态，脏读不会看到虚高的可用余额，代价则是每个参与服务都要维护三套幂等接口，并自行处理空回滚与防悬挂等边界状态。

:::tip[用枢轴事务和语义锁收住 Saga 的并发暴露面]
不要把「发起第三方扣款」放在第一步、把「检查并预留内部库存」放在最后一步。优先执行可低成本撤销的语义锁预留，把不可逆外部调用作为枢轴分界线；同时在持久化编排日志里为每一条补偿和尾步操作登记幂等键，才能让超时重放不至于把库存越补越多[^saga-io]。
:::

## 实验：分区裁剪、重平衡故障与 2PC/Saga 模拟

下面先用 PostgreSQL 18 验证单库表分区裁剪的计划行为，并附带 `PREPARE TRANSACTION` 与动态裁剪的读者扩展 SQL；再运行一段只使用 Python 标准库的模拟器，把虚拟节点倾斜、范围重平衡写屏障、2PC 协调者崩溃恢复与 Saga 语义锁补偿放进同一套可执行检验里。

### 实验一：PostgreSQL 18 分区裁剪实测与扩展练习

在本地 PostgreSQL 18 的 `psql` 中运行以下单事务临时分区脚本，所有对象均建在回滚事务内，不污染既有库表；本实验观察扫描节点对不同时间窗口的裁剪结果，不以耗时对比为准[^pg]：

```sql
BEGIN;
SET LOCAL enable_partition_pruning = on;
CREATE TEMP TABLE orders_p (day date, id int) PARTITION BY RANGE (day);
CREATE TEMP TABLE jan PARTITION OF orders_p FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
CREATE TEMP TABLE feb PARTITION OF orders_p FOR VALUES FROM ('2027-02-01') TO ('2027-03-01');
INSERT INTO orders_p VALUES ('2027-01-31', 501), ('2027-02-01', 502);
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF)
SELECT id FROM orders_p WHERE day >= DATE '2027-01-01' AND day < DATE '2027-02-01';
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF)
SELECT id FROM orders_p WHERE day >= DATE '2027-01-01' AND day < DATE '2027-03-01';
ROLLBACK;
```

在 PostgreSQL 18.6 的一次隔离实验中，上述两条 `EXPLAIN` 计划给出精确的编译期静态裁剪对照：第一条查询仅输出单节点 `Seq Scan on jan`（实际返回 1 行，`feb` 在规划期已被彻底剔除）；第二条查询跨两个月边界，计划树展示 `Append` 下挂 `Seq Scan on jan` 与 `Seq Scan on feb`（各扫描返回 1 行）。两者均发生在同一个测试实例与事务快照之内[^pg]。

下面的读者扩展练习（未并入上述 PostgreSQL 18.6 实测输出，计划形态取决于测试实例的统计信息与设置）展示了两项进阶验证：第一段（练习 A）对同一预处理语句先强制自定义计划触发编译期裁剪（仅留 `jan_d`），再强制通用计划观察执行器初始化阶段裁剪——`Append` 节点会标出 `Subplans Removed: 1` 且被剪掉的子表节点不出现在计划树中（若改为 `Nested Loop` 内表动态重扫裁剪，未命中的子节点则会保留并标 `(never executed)`）；第二段（练习 B，需先在测试实例 `postgresql.conf` 设置 `max_prepared_transactions = 4` 并重启）使用普通表而非临时表，因为 `PREPARE TRANSACTION` 禁止事务内对临时表或会话临时命名空间执行任何操作（不仅是新建，读写或删除已有临时表同样触发回滚）；预提交后可利用 `pg_locks` 观察到脱离后端会话的持锁行（`pid IS NULL`），若再开第二个会话更新 `'sku7'` 则会阻塞并可在 `pg_locks` 中看到 `granted = false` 的等锁条目，直到 `COMMIT PREPARED` 后用 `DROP TABLE` 清理实验表[^pg][^prepare]：

```sql
-- Reader exercise A: planning-time vs initialization-time pruning with PREPARE / EXECUTE
BEGIN;
CREATE TEMP TABLE orders_dyn (day date, id int) PARTITION BY RANGE (day);
CREATE TEMP TABLE jan_d PARTITION OF orders_dyn FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
CREATE TEMP TABLE feb_d PARTITION OF orders_dyn FOR VALUES FROM ('2027-02-01') TO ('2027-03-01');
INSERT INTO orders_dyn VALUES ('2027-01-31', 501), ('2027-02-01', 502);
SET LOCAL plan_cache_mode = force_custom_plan;
PREPARE q_by_day(date) AS SELECT id FROM orders_dyn WHERE day = $1;
-- Custom plan: planner-time pruning leaves only Seq Scan on jan_d.
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) EXECUTE q_by_day('2027-01-31');
-- Generic plan: initialization-time pruning prints Subplans Removed: 1 on Append.
SET LOCAL plan_cache_mode = force_generic_plan;
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) EXECUTE q_by_day('2027-01-31');
ROLLBACK;

-- Reader exercise B: inspect 2PC prepared state & pg_locks wait (requires max_prepared_transactions > 0)
CREATE TABLE IF NOT EXISTS stock_2pc (sku text PRIMARY KEY, qty int);
INSERT INTO stock_2pc VALUES ('sku7', 5) ON CONFLICT (sku) DO UPDATE SET qty = 5;
BEGIN;
UPDATE stock_2pc SET qty = qty - 2 WHERE sku = 'sku7';
PREPARE TRANSACTION 'tx_order_101';
SELECT gid, transaction, prepared FROM pg_prepared_xacts WHERE gid = 'tx_order_101';
-- Prepared transaction locks appear with pid IS NULL while still holding row/xid locks:
SELECT locktype, relation::regclass, virtualtransaction, pid, mode, granted
FROM pg_locks
WHERE pid IS NULL OR relation = 'stock_2pc'::regclass;
-- Optional 2nd session to reproduce blocking wait (will hang until COMMIT/ROLLBACK PREPARED):
--   UPDATE stock_2pc SET qty = qty - 1 WHERE sku = 'sku7';
-- While session 2 is waiting, inspect blocked waiter (granted = false) from session 1:
SELECT locktype, relation::regclass, pid, mode, granted
FROM pg_locks
WHERE NOT granted OR relation = 'stock_2pc'::regclass;
COMMIT PREPARED 'tx_order_101';
DROP TABLE stock_2pc;
```

### 实验二：Python 重平衡写屏障、2PC 阻塞与 Saga 补偿模拟

这一实验改用 Python 标准库而非 SQL 或 C++：借助 `hashlib`、`bisect`、字典与 `@dataclass`，几十行内就能把一致性哈希环倾斜度量、分片节点各自持有的局部代次（`local_epoch`）与写屏障状态、2PC 协调者 WAL 恢复以及 Saga 幂等补偿日志清晰地串进同一可执行脚本，把协议状态机本身（而非进程与磁盘包装代码）推到台前。脚本依次检验四个核心场景：

1. 第一部分（一致性哈希虚拟节点倾斜验证）：在 6 个节点、10,000 个键上对比 `v=1` 与 `v=100` 的最大/最小分片负载比，定量验证虚拟节点如何平滑哈希环方差。
2. 第二部分（在线重平衡写屏障与节点本地代次拦截）：用两个独立 `ShardedCluster` 实例对照——缺少屏障的朴素切换直接丢失写入期间的订单 `502`；完整状态机先对分片 B 的 `[50, 75)` 加 `write_barrier` 拦截并发写入、追平增量并让 B 显式交出所有权、同步推进节点 `local_epoch` 与目录 `epoch=2`，随后携带 `client_epoch=1` 的陈旧读/写请求命中 B 时均直接收到 `StaleConfig`，且清理前的散射查询也不会重复计数。
3. 第三部分（多键 2PC、默认中止与 WAL 询问恢复）：升级 `TwoPCParticipant` 支持单事务多键操作，验证两类协调者崩溃场景——崩溃在决议落盘前时，参与者询问恢复按默认中止回滚放锁；崩溃在持久化 `COMMIT` 之后时，并发 `tx102` 先被 `LOCKED_IN_DOUBT_BY tx101` 阻塞，协调者恢复后补发 `COMMIT` 并推进 `tx102`。
4. 第四部分（Saga 语义锁、非负库存护栏与枢轴/幂等验证）：`s1` 预留库存并创建 `PENDING` 语义锁订单，外部并发修改 `s_other` 被当场拦截；枢轴扣款失败后按逆序补偿并重放重复释放，库存精准归位 `5`；随后 `s2` 跨过枢轴并幂等重放确认步，`s3` 超卖预留被非负库存护栏拦下。

```python title="sim_post10_shard_2pc_saga.py"
from __future__ import annotations

import bisect
import hashlib
from dataclasses import dataclass, field


# Part 1: Consistent Hashing Virtual Node Load Skew Verification
def hash_pos(key: str) -> int:
    digest = hashlib.md5(key.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big")


def vnode_skew(
    nodes: list[str], vnodes: int, n_keys: int = 10000
) -> tuple[float, int, int]:
    ring = sorted((hash_pos(f"{n}#v{i}"), n) for n in nodes for i in range(vnodes))
    positions = [pos for pos, _ in ring]
    counts = {n: 0 for n in nodes}
    for k in range(n_keys):
        idx = bisect.bisect_left(positions, hash_pos(f"order:{k}")) % len(ring)
        counts[ring[idx][1]] += 1
    lo, hi = min(counts.values()), max(counts.values())
    return round(hi / lo, 2), lo, hi


ratio_v1, lo_v1, hi_v1 = vnode_skew(["S1", "S2", "S3", "S4", "S5", "S6"], vnodes=1)
ratio_v100, lo_v100, hi_v100 = vnode_skew(["S1", "S2", "S3", "S4", "S5", "S6"], vnodes=100)
print(f"vnode_skew v=1:   ratio={ratio_v1} min={lo_v1} max={hi_v1}")
print(f"vnode_skew v=100: ratio={ratio_v100} min={lo_v100} max={hi_v100}")


# Part 2: Range Rebalancing State Machine with Node-Local Epoch & Write Barrier
@dataclass
class ShardNode:
    name: str
    owned_ranges: list[tuple[int, int]]
    rows: list[tuple[int, int]] = field(default_factory=list)
    local_epoch: int = 1
    write_barrier: tuple[int, int] | None = None

    def owns(self, tenant: int) -> bool:
        return any(lo <= tenant < hi for lo, hi in self.owned_ranges)

    def write(self, tenant: int, order_id: int, client_epoch: int) -> tuple[bool, str]:
        barrier = self.write_barrier
        if barrier is not None and barrier[0] <= tenant < barrier[1]:
            return False, f"WRITE_BARRIER shard={self.name} tenant={tenant}"
        if client_epoch < self.local_epoch or not self.owns(tenant):
            return False, (
                f"StaleConfig shard={self.name} "
                f"client_epoch={client_epoch} local_epoch={self.local_epoch}"
            )
        self.rows.append((tenant, order_id))
        return True, f"WROTE ({tenant}, {order_id}) -> {self.name}@{self.local_epoch}"

    def read(
        self, order_id: int, tenant: int | None, client_epoch: int
    ) -> tuple[str, list[tuple[int, int]]]:
        if client_epoch < self.local_epoch:
            return "StaleConfig", []
        if tenant is not None and not self.owns(tenant):
            return "StaleConfig", []
        hits = [
            (t, i)
            for t, i in self.rows
            if i == order_id and self.owns(t) and (tenant is None or t == tenant)
        ]
        return "OK", hits


@dataclass
class ShardedCluster:
    shards: dict[str, ShardNode]
    # Cached routing snapshots keyed by router epoch.
    router_caches: dict[int, list[tuple[int, int, str]]]
    current_epoch: int = 1

    @classmethod
    def initial(cls) -> ShardedCluster:
        shards = {
            "A": ShardNode("A", [(0, 50)], [(7, 101)]),
            "B": ShardNode("B", [(50, 100)], [(52, 501), (83, 801)]),
            "C": ShardNode("C", [], []),
        }
        return cls(shards=shards, router_caches={1: [(0, 50, "A"), (50, 100, "B")]})

    def _route_for(self, tenant: int, epoch: int) -> str:
        for lo, hi, node in self.router_caches[epoch]:
            if lo <= tenant < hi:
                return node
        raise KeyError(f"no route for tenant={tenant} at epoch={epoch}")

    def write_order(
        self, tenant: int, order_id: int, client_epoch: int
    ) -> tuple[bool, str]:
        target = self._route_for(tenant, client_epoch)
        return self.shards[target].write(tenant, order_id, client_epoch)

    def lookup(
        self, order_id: int, tenant: int | None = None, client_epoch: int = 1
    ) -> tuple[str, list[tuple[int, int]]]:
        if tenant is not None:
            target = self._route_for(tenant, client_epoch)
            status, rows = self.shards[target].read(order_id, tenant, client_epoch)
            return (target, sorted(rows)) if status == "OK" else (status, [])
        nodes = sorted({node for _, _, node in self.router_caches[client_epoch]})
        hits: list[tuple[int, int]] = []
        for node in nodes:
            status, rows = self.shards[node].read(order_id, None, client_epoch)
            if status != "OK":
                return status, []
            hits.extend(rows)
        return "".join(nodes), sorted(hits)


def activate_split(cluster: ShardedCluster) -> None:
    cluster.shards["B"].owned_ranges = [(75, 100)]
    cluster.shards["B"].write_barrier = None
    cluster.shards["B"].local_epoch = 2
    cluster.shards["C"].owned_ranges = [(50, 75)]
    cluster.shards["C"].local_epoch = 2
    cluster.router_caches[2] = [(0, 50, "A"), (50, 75, "C"), (75, 100, "B")]
    cluster.current_epoch = 2


# Naive switch without barrier loses order 502 written during snapshot copy.
naive = ShardedCluster.initial()
naive.shards["C"].rows = [r for r in naive.shards["B"].rows if 50 <= r[0] < 75]
assert naive.write_order(52, 502, client_epoch=1)[0]
activate_split(naive)
assert naive.lookup(502, tenant=52, client_epoch=2) == ("C", [])
print("rebalance_naive_switch: order 502 missing on C")

# Safe migration: snapshot -> write -> barrier -> delta -> surrender -> bump epoch.
safe = ShardedCluster.initial()
print("rebalance_before:", safe.lookup(501, 52, 1), safe.lookup(501, None, 1))
safe.shards["C"].rows = [r for r in safe.shards["B"].rows if 50 <= r[0] < 75]
assert safe.write_order(52, 502, client_epoch=1)[0]

safe.shards["B"].write_barrier = (50, 75)
bar_ok, bar_msg = safe.write_order(52, 503, client_epoch=1)
assert not bar_ok
print("rebalance_barrier:", bar_msg)

safe.shards["C"].rows = [r for r in safe.shards["B"].rows if 50 <= r[0] < 75]
activate_split(safe)

stale_read = safe.lookup(502, tenant=52, client_epoch=1)
stale_write_ok, stale_write_msg = safe.write_order(52, 503, client_epoch=1)
assert stale_read == ("StaleConfig", []) and not stale_write_ok
print("rebalance_stale_router:", stale_read, stale_write_msg)

# Before async cleanup on B, scatter lookup(epoch=2) avoids double counting.
scatter_res = safe.lookup(502, None, 2)
assert scatter_res == ("ABC", [(52, 502)])
safe.shards["B"].rows = [
    r for r in safe.shards["B"].rows if safe.shards["B"].owns(r[0])
]
print(
    "rebalance_after:",
    safe.lookup(501, 52, 2),
    safe.lookup(502, 52, 2),
    "scatter=",
    scatter_res[0],
    "B_keys=",
    safe.shards["B"].rows,
)


# Part 3: 2PC Multi-Key Participant, Presumed Abort & WAL Inquiry Recovery
@dataclass
class TwoPCParticipant:
    name: str
    balances: dict[str, int]
    locks: dict[str, str] = field(default_factory=dict)
    prepared: dict[str, list[tuple[str, int]]] = field(default_factory=dict)

    def prepare(self, tx_id: str, ops: list[tuple[str, int]]) -> tuple[bool, str]:
        for key, delta in ops:
            if key in self.locks and self.locks[key] != tx_id:
                return False, f"{self.name}:{key} LOCKED_IN_DOUBT_BY {self.locks[key]}"
            pending = sum(d for k, d in self.prepared.get(tx_id, []) if k == key)
            if self.balances[key] + pending + delta < 0:
                return False, f"{self.name}:{key} INSUFFICIENT"
        for key, _ in ops:
            self.locks[key] = tx_id
        self.prepared.setdefault(tx_id, []).extend(ops)
        return True, "YES"

    def finalize(self, tx_id: str, decision: str) -> None:
        ops = self.prepared.pop(tx_id, [])
        if decision == "COMMIT":
            for key, delta in ops:
                self.balances[key] += delta
        for key in [k for k, owner in self.locks.items() if owner == tx_id]:
            del self.locks[key]


@dataclass
class TwoPCCoordinator:
    wal: dict[str, str] = field(default_factory=dict)

    def inquire(self, tx_id: str) -> str:
        # Presumed Abort: absence of COMMIT record in WAL resolves to ABORT.
        return self.wal.get(tx_id, "ABORT")


shard_orders = TwoPCParticipant("orders", {"count": 0})
shard_stock = TwoPCParticipant("stock", {"sku7": 5, "sku8": 3})
coord = TwoPCCoordinator()

# Case 1: Crash BEFORE commit decision -> inquiry resolves via Presumed Abort.
assert shard_orders.prepare("tx100", [("count", 1)])[0]
assert shard_stock.prepare("tx100", [("sku7", -1), ("sku8", 1)])[0]
probe_ok, probe_msg = shard_stock.prepare("tx_probe", [("sku8", -1)])
assert not probe_ok
print("2pc_before_decision_block:", probe_msg)
dec_100 = coord.inquire("tx100")
shard_orders.finalize("tx100", dec_100)
shard_stock.finalize("tx100", dec_100)
print("2pc_presumed_abort:", dec_100, shard_orders.balances, shard_stock.balances)

# Case 2: Crash AFTER persisting COMMIT -> inquiry commits multi-key tx101.
assert shard_orders.prepare("tx101", [("count", 1)])[0]
assert shard_stock.prepare("tx101", [("sku7", -2), ("sku8", 2)])[0]
coord.wal["tx101"] = "COMMIT"
tx102_ok, tx102_msg = shard_stock.prepare("tx102", [("sku7", -1)])
assert not tx102_ok
print("2pc_during_coord_crash:", tx102_msg)

dec_101 = coord.inquire("tx101")
shard_orders.finalize("tx101", dec_101)
shard_stock.finalize("tx101", dec_101)
assert shard_stock.prepare("tx102", [("sku7", -1)])[0]
shard_stock.finalize("tx102", "COMMIT")
print("2pc_after_recovery:", shard_orders.balances, shard_stock.balances)


# Part 4: Saga with Semantic Lock, Non-Negative Stock, Pivot & Idempotent Steps
@dataclass
class SagaOrder:
    order_id: int
    sku: str
    qty: int
    status: str


@dataclass
class SagaEngine:
    stock: dict[str, int]
    reserved: dict[str, int] = field(default_factory=dict)
    orders: dict[int, SagaOrder] = field(default_factory=dict)
    applied_keys: set[tuple[str, str]] = field(default_factory=set)

    def reserve_stock(self, tx_id: str, sku: str, qty: int) -> tuple[bool, str]:
        idem = (tx_id, f"reserve:{sku}")
        if idem in self.applied_keys:
            return True, "STEP_IDEMPOTENT_SKIP"
        if qty <= 0 or self.stock.get(sku, 0) < qty:
            return False, f"INSUFFICIENT_STOCK {sku}={self.stock.get(sku, 0)}"
        self.stock[sku] -= qty
        self.reserved[sku] = self.reserved.get(sku, 0) + qty
        self.applied_keys.add(idem)
        return True, "RESERVED"

    def release_stock(self, tx_id: str, sku: str, qty: int) -> tuple[bool, str]:
        idem = (tx_id, f"release:{sku}")
        if idem in self.applied_keys:
            return True, "COMP_IDEMPOTENT_SKIP"
        if qty <= 0 or self.reserved.get(sku, 0) < qty:
            return False, "COMP_RESERVE_UNDERFLOW"
        self.reserved[sku] -= qty
        self.stock[sku] += qty
        self.applied_keys.add(idem)
        return True, "COMP_RELEASED"

    def create_order(
        self, tx_id: str, order_id: int, sku: str, qty: int
    ) -> tuple[bool, str]:
        idem = (tx_id, f"create:{order_id}")
        if idem in self.applied_keys:
            return True, "STEP_IDEMPOTENT_SKIP"
        self.orders[order_id] = SagaOrder(order_id, sku, qty, status="PENDING")
        self.applied_keys.add(idem)
        return True, "ORDER_PENDING"

    def external_modify(
        self, tx_id: str, order_id: int, new_status: str
    ) -> tuple[bool, str]:
        order = self.orders[order_id]
        if order.status == "PENDING":
            return False, f"SEMANTIC_LOCKED caller={tx_id} order={order_id} status=PENDING"
        order.status = new_status
        return True, f"UPDATED order={order_id} status={new_status}"

    def cancel_order(self, tx_id: str, order_id: int) -> tuple[bool, str]:
        idem = (tx_id, f"cancel:{order_id}")
        if idem in self.applied_keys:
            return True, "COMP_IDEMPOTENT_SKIP"
        self.orders[order_id].status = "CANCELLED"
        self.applied_keys.add(idem)
        return True, "COMP_CANCELLED"

    def charge_payment(self, tx_id: str, order_id: int, fail: bool) -> tuple[bool, str]:
        idem = (tx_id, f"pay:{order_id}")
        if idem in self.applied_keys:
            return True, "PIVOT_IDEMPOTENT_SKIP"
        if fail:
            return False, f"PIVOT_PAYMENT_FAILED order={order_id}"
        self.applied_keys.add(idem)
        return True, "PIVOT_PAID"

    def confirm_order(self, tx_id: str, order_id: int) -> tuple[bool, str]:
        idem = (tx_id, f"confirm:{order_id}")
        if idem in self.applied_keys:
            return True, "RETRY_IDEMPOTENT_SKIP"
        order = self.orders[order_id]
        if self.reserved.get(order.sku, 0) < order.qty:
            return False, "CONFIRM_RESERVE_UNDERFLOW"
        self.reserved[order.sku] -= order.qty
        order.status = "CONFIRMED"
        self.applied_keys.add(idem)
        return True, "ORDER_CONFIRMED"


saga = SagaEngine(stock={"sku7": 5})

# S1: Compensable steps -> semantic lock -> pivot fails -> reverse compensate.
assert saga.reserve_stock("s1", "sku7", 2)[0]
assert saga.create_order("s1", 201, "sku7", 2)[0]
mid = (saga.stock["sku7"], saga.reserved["sku7"], saga.orders[201].status)
print("saga_intermediate:", mid)
lock_ok, lock_msg = saga.external_modify("s_other", 201, "CANCELLED")
assert not lock_ok
print("saga_semantic_lock:", lock_msg)

pay_ok, pay_msg = saga.charge_payment("s1", 201, fail=True)
assert not pay_ok
c1 = saga.cancel_order("s1", 201)
c2 = saga.release_stock("s1", "sku7", 2)
c3 = saga.release_stock("s1", "sku7", 2)
assert saga.stock["sku7"] == 5 and saga.reserved["sku7"] == 0
print(
    "saga_compensated:",
    pay_msg,
    c1[1],
    c2[1],
    c3[1],
    "stock=",
    saga.stock["sku7"],
)

# S2: Pivot succeeds -> post-pivot retriable confirm + stock guard.
assert saga.reserve_stock("s2", "sku7", 2)[0]
assert saga.create_order("s2", 202, "sku7", 2)[0]
assert saga.charge_payment("s2", 202, fail=False)[0]
f1 = saga.confirm_order("s2", 202)
f2 = saga.confirm_order("s2", 202)
over_ok, over_msg = saga.reserve_stock("s3", "sku7", 4)
assert not over_ok
print("saga_pivot_commit:", f1[1], f2[1], "stock=", saga.stock["sku7"], over_msg)
```

下面是在 Python 3.9.6 与 Python 3.14.0 下运行得到的完整一致输出，分别对应虚拟节点方差收敛、写屏障与代次拒绝、2PC 双阶段崩溃恢复及 Saga 语义锁/枢轴/幂等补偿：

```text
vnode_skew v=1:   ratio=11.14 min=334 max=3721
vnode_skew v=100: ratio=1.28 min=1427 max=1824
rebalance_naive_switch: order 502 missing on C
rebalance_before: ('B', [(52, 501)]) ('AB', [(52, 501)])
rebalance_barrier: WRITE_BARRIER shard=B tenant=52
rebalance_stale_router: ('StaleConfig', []) StaleConfig shard=B client_epoch=1 local_epoch=2
rebalance_after: ('C', [(52, 501)]) ('C', [(52, 502)]) scatter= ABC B_keys= [(83, 801)]
2pc_before_decision_block: stock:sku8 LOCKED_IN_DOUBT_BY tx100
2pc_presumed_abort: ABORT {'count': 0} {'sku7': 5, 'sku8': 3}
2pc_during_coord_crash: stock:sku7 LOCKED_IN_DOUBT_BY tx101
2pc_after_recovery: {'count': 1} {'sku7': 2, 'sku8': 5}
saga_intermediate: (3, 2, 'PENDING')
saga_semantic_lock: SEMANTIC_LOCKED caller=s_other order=201 status=PENDING
saga_compensated: PIVOT_PAYMENT_FAILED order=201 COMP_CANCELLED COMP_RELEASED COMP_IDEMPOTENT_SKIP stock= 5
saga_pivot_commit: ORDER_CONFIRMED RETRY_IDEMPOTENT_SKIP stock= 3 INSUFFICIENT_STOCK sku7=3
```

实验简化了网络延迟与磁盘异步刷盘，只用于验证状态机与并发边界：从 `vnode_skew` 可见，每节点从 1 个环点增至 100 个虚拟节点后最大/最小分片负载比从 `11.14` 降至 `1.28`；从 `rebalance_after` 可见，不带租户的散射查询在目录切换后需询问 `ABC` 三片，携带租户 `52` 则精准命中 `C`；一旦跨分片做复杂聚合或连接成为常态，就值得在读路径上用下一篇讨论的[反规范化读模型与变更日志投影](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)替代实时跨片扇出。

## 总结

- 单库分区通过区间边界证明缩小同一节点上的扫描、维护和删除成本，PostgreSQL 18 区分编译期、执行器初始化期（`Subplans Removed: N`）与重扫期（`(never executed)`）裁剪；分布式分片切割的是跨节点的数据所有权，必须考量基数、倾斜与单调写热点。
- 虚拟节点把一致性哈希环负载方差压低至 $O(1/\sqrt{v})$，固定逻辑槽位则彻底解耦键映射与节点数量；本地二级索引受限于散射长尾 $1 - (1 - p)^K$，全局二级索引虽支持点查却要权衡低基数写热点与覆盖投影/回表 RPC 开销。
- 在线重平衡必须串联快照拷贝、增量追赶、写屏障排空、迁出方显式交割与代次推进、陈旧路由拦截及异步清理，才能根除丢失更新与脑裂双主。
- CAP 与 PACELC 揭示了分布事务在分区取舍之外的常态延迟/一致性权衡；3PC 无法在允许任意网络分区的异步模型下同时保非阻塞与原子性，现代强一致数据库转而采用共识复制 2PC、TrueTime Commit Wait、HLC 不确定性重启或 TSO + 主锁见证加固原子提交，并以超时、Wait-Die/Wound-Wait 或谨慎探边化解跨分片死锁。
- Saga 放弃跨步隔离性以换取无阻塞吞吐，须靠事务发件箱防双写丢失，借助语义锁、交换更新、悲观视图、枢轴分界与可重试幂等补偿控制 ACD 异常，或在强预留场景选用 TCC。

主线数据库内核引擎已走到跨分片分布式事务终点。接下来最后一篇关联应用专题[《数据库内核（十一）：反规范化、CDC 与查询驱动读模型》](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)回到应用与数据工程结合部，讨论何时以及如何安全地用冗余、物化视图与幂等 CDC 投影消化高并发读聚合。

## 延伸阅读

- Pat Helland，[Life beyond Distributed Transactions: an Apostate's Opinion (CIDR 2007 PDF)](https://www.cidrdb.org/cidr2007/papers/cidr07p15.pdf)——系统阐述为何在大规模扩展系统里把原子性收束在单个实体的边界内，并靠消息与幂等重试跨实体协作（也是 TCC 等业务预留模型的源头思想）
- Daniel J. Abadi，[Consistency Tradeoffs in Modern Distributed Database System Design: CAP is Only Part of the Story (IEEE Computer, 2012)](https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf)——完整推导 PACELC 框架，对比 Spanner/Bigtable（PC/EC）与 Dynamo/Cassandra（PA/EL）在故障态与常态下的取舍
- Giuseppe DeCandia 等，[Dynamo: Amazon's Highly Available Key-value Store (SOSP 2007 PDF)](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)——结合虚拟节点环、草率仲裁与反熵机制理解高可用 PA/EL 存储系统的完整工程拼图

[^distributed]: [Silberschatz、Korth、Sudarshan: Database System Concepts 第七版第 22 章讲义（PDF）](https://db-book.com/slides-dir/PDF-dir/ch22.pdf) 与 [第 23 章讲义（PDF）](https://db-book.com/slides-dir/PDF-dir/ch23.pdf)——分别系统讨论并行/分布式查询连接、两阶段提交故障恢复（含 Presumed Abort）与分布式死锁检测/预防。
[^pg]: [PostgreSQL 18: Table Partitioning](https://www.postgresql.org/docs/18/ddl-partitioning.html)——定义范围/列表/哈希分区端点路由、`DEFAULT` 分区、`enable_partition_pruning`，以及编译期、执行器初始化期（`Subplans Removed`）与重扫期裁剪（不含原生 `SPLIT`/`MERGE` DDL）。
[^key]: [MongoDB 8.0 Manual: Choose a Shard Key](https://www.mongodb.com/docs/v8.0/core/sharding-choose-a-shard-key/)——从键基数、取值频率分布与单调性三个维度分析分片键热点与巨型块问题，并说明复合哈希分桶策略。
[^routing]: [MongoDB 8.0 Manual: Sharded Cluster Query Router (`mongos`)](https://www.mongodb.com/docs/v8.0/core/sharded-cluster-query-router/)——区分携带分片键的定向查询与广播查询，以及路由元数据的代次缓存刷新与 `StaleConfig` 重试。
[^karger]: [David Karger 等: Consistent Hashing and Random Trees (STOC 1997)](https://www.cs.princeton.edu/courses/archive/fall09/cos518/papers/chash.pdf)——提出一致性哈希环模型并给出节点增删时的 $O(1/N)$ 期望迁移界及 $O(\frac{\log N}{N})$ 最大负载倾斜分析。
[^dynamo]: [Giuseppe DeCandia 等: Dynamo: Amazon's Highly Available Key-value Store (SOSP 2007)](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)——引入虚拟节点（virtual nodes）平抑一致性哈希方差并适配异构节点容量。
[^ddia6]: [Martin Kleppmann，《Designing Data-Intensive Applications》第一版第 6 章](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch06.html)——全面对比文档分区本地索引（scatter-gather）与词项分区全局索引的读写权衡。
[^dynamodb]: [DynamoDB 本地二级索引](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/LSI.html)与 [Query](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Query.html) 定义分区键和可选排序键条件；[二级索引对照](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/SecondaryIndexes.html)列出 GSI 的读取一致性边界。
[^migrate]: [MongoDB 8.0 Manual: Sharded Cluster Balancer](https://www.mongodb.com/docs/v8.0/core/sharded-cluster-balancer/)、[Manage Sharded Cluster Balancer](https://www.mongodb.com/docs/v8.0/tutorial/manage-sharded-cluster-balancer/) 与 [Sharding Data Partitioning](https://www.mongodb.com/docs/v8.0/core/sharding-data-partitioning/)——说明块迁移中的快照拷贝、增量追赶、写屏障排空、提交目录变更与异步清理流程。
[^cap]: [Seth Gilbert & Nancy Lynch: Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services (ACM SIGACT News, 2002)](https://www.cs.princeton.edu/courses/archive/fall06/cos518/papers/cap.pdf)——形式化证明异步网络分区下线性一致性（C）与可用性（A）不可兼得。
[^pacelc]: [Daniel J. Abadi: Consistency Tradeoffs in Modern Distributed Database System Design (IEEE Computer, 2012)](https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf)——提出 PACELC 定理，将权衡延伸至无分区常态下的延迟（L）与一致性（C）取舍。
[^prepare]: [PostgreSQL 18: `PREPARE TRANSACTION`](https://www.postgresql.org/docs/18/sql-prepare-transaction.html)——说明外部 XA/2PC 事务管理器接口、持久化准备状态、禁止临时表或临时命名空间操作限制与持锁等待恢复代价。
[^maxprep]: [PostgreSQL 18: `max_prepared_transactions`](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-MAX-PREPARED-TRANSACTIONS)——说明该参数默认值为 `0` 的防资源泄露初衷，以及对备库查询配置与 `VACUUM` 推进的影响。
[^skeen3pc]: [Dale Skeen: Nonblocking Commit Protocols (ACM SIGMOD 1981)](https://ecommons.cornell.edu/handle/1813/6265)——提出引入 `Pre-Commit` 阶段的 3PC 协议，在仅限 fail-stop 且无分区假设下消除协调者单点阻塞。
[^paxoscommit]: [Jim Gray & Leslie Lamport: Consensus on Transaction Commit (ACM TODS / arXiv 2004)](https://arxiv.org/pdf/cs/0408036)——形式化证明 2PC 作为单协调者特例的阻塞下界与异步分区下无非阻塞提交的约束，并提出以多副本共识消除协调者阻塞窗口的 Paxos Commit。
[^spanner]: [James C. Corbett 等: Spanner: Google's Globally-Distributed Database (OSDI 2012)](https://www.usenix.org/system/files/conference/osdi12/osdi12-final-16.pdf)——展示基于 Paxos 分片、TrueTime 不确定性区间 $[\text{earliest}, \text{latest}]$ 与 Commit Wait ($\ge 2\epsilon$) 实现跨分片外部一致性的架构。
[^crdb]: [CockroachDB Docs: Transaction Layer](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer)——说明混合逻辑时钟（HLC）的 `max_offset` 不确定性窗口与读取不确定性重启机制。
[^percolator]: [Daniel Peng & Frank Dabek: Large-scale Incremental Processing Using Distributed Transactions and Notifications (OSDI 2010)](https://www.usenix.org/legacy/event/osdi10/tech/full_papers/Peng.pdf)——提出基于 Bigtable `lock`/`write` 列族、主锁提交见证与全局时间戳的客户端驱动两阶段提交协议。
[^tikv]: [TiKV Deep Dive: Percolator](https://tikv.org/deep-dive/distributed-transaction/percolator) 与 [TiDB Docs: Optimistic Transaction](https://docs.pingcap.com/tidb/stable/optimistic-transaction)——说明由 TSO（PD）分配 `start_ts`/`commit_ts` 并围绕主锁执行并行 Prewrite 与异步从锁清理的工程实现。
[^saga]: [Hector Garcia-Molina & Kenneth Salem: Sagas (Princeton Tech Report / SIGMOD 1987)](https://www.cs.princeton.edu/techreports/1987/070.pdf)——首次提出将长活事务拆分为可独立提交短事务与逆向补偿序列的模型。
[^saga-io]: [Chris Richardson: Microservices.io — Pattern: Saga](https://microservices.io/patterns/data/saga.html)——对比编排与协同式 Saga，界定可补偿/枢轴/可重试三类事务及补偿可重试要求，并归纳缺少隔离性（ACD）引发的异常及语义锁、交换更新、悲观视图等对策。
