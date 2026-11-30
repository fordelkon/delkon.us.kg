---
title: "数据库内核（十）：分区、分片重平衡与分布式事务"
description: "划清单库表分区与跨节点分片的边界，分析分片键热点拆分、本地与全局二级索引、在线重平衡写屏障，以及 2PC 协调者崩溃阻塞与 Saga 隔离缺失补偿，并用 PG 18.6 与 Python 模拟验证。"
publishDate: "2027-01-16T12:00:00+08:00"
tags: ["database", "python"]
---

财务要核对一月份的订单总额，客服却只拿着订单号 `501` 来查明细。把订单表按月份拆开，财务的查询可以跳过二月子表；把订单按租户拆放到多台服务器上，客服不知道租户编号时，可能不得不把每台服务器问一遍。两种「拆开」省掉的完全不是同一类工作：前者缩小同一实例内需要扫描的存储对象，后者决定一次网络请求要打向集群里的哪几个数据所有者。

上一篇[《数据库内核（九）：复制延迟、高可用切换与共识》](/posts/database-internals/replication-ha-consensus-foundations/#单主多主与无主复制模型)讨论的是**同一个逻辑分片内部**如何在多台副本之间复制日志与切换主节点。本篇把镜头拉远到**多组独立主节点之间**：先区分单库表分区与跨节点分片边界，再讨论分片策略、二次索引、在线重平衡的写屏障，以及跨分片连接、两阶段提交与补偿事务。

## 单库分区裁剪与跨节点分片边界

路由器先确定请求属于哪个分片，再由该分片的主库处理。图中的实线跟踪请求和复制，虚线表示一段键范围迁往新分片。跨片事务还需要协调多个主库，后面的两阶段提交图单独展开这条路径[^distributed]。

```mermaid title="分片路由、复制和迁移各连接哪些节点" description="请求按键定位主分片，各分片独立复制。键范围迁移到 C 后才切换路由目录。选主决定谁可写；涉及 A、B 的原子提交需要事务协调者收齐两个分片的准备票，再决定是否提交。"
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

在单台 PostgreSQL 18 实例中，可以把逻辑表 `orders` 声明为按 `day` 做范围分区的父表，真正存储堆元组与索引的是 `jan`、`feb` 等子分区表[^pg]。一月分区覆盖左闭右开区间 `[2027-01-01, 2027-02-01)`，二月从 `2027-02-01` 开始。插入 `2027-02-01` 的订单时，引擎自动把它路由进 `feb`，绝不会在两个子表各存一份；若没有任何子分区（且未定义 `DEFAULT` 分区）能接纳该值，写入直接报错拒绝[^pg]。

当查询携带条件 `WHERE day >= DATE '2027-01-01' AND day < DATE '2027-02-01'` 时，优化器可以直接证明二月及以后各子分区的下界都大于或等于查询的排他上界、不可能出现匹配行，从而跳过这些子表——这叫**分区裁剪**（partition pruning）[^pg]。注意**分区裁剪依靠的是区间边界的逻辑证明，而不是子表上的 B-树索引**：即使计划节点对 `jan` 选择了全表顺序扫描（`Seq Scan on jan`），依然已经成功排除了 `feb`；反之，在每张子表上给 `id` 建好 B-树索引，仅凭 `WHERE id = 501` 仍无法推知该行落在哪一个月，必须依次检索所有子分区[^pg]。

PostgreSQL 18 区分两类裁剪时机[^pg]：

- **编译期裁剪**（planning-time pruning）：查询条件为常量或 `IMMUTABLE` 表达式时，优化器在生成执行计划前就剔除无关子表，计划树中压根不会出现被排除的子节点。
- **执行期裁剪**（execution-time pruning）：当分区键条件依赖预处理语句（`PREPARE`/`EXECUTE`）绑定参数、标量子查询或嵌套循环连接（`Nested Loop`）的外表输出值时，优化器在计划阶段无法预知具体数值，只能在 `Append` / `MergeAppend` 节点中保留候选子表；待到执行器拿到参数值的瞬间才跳过不匹配分区（在 `EXPLAIN ANALYZE` 中体现为相应扫描子节点标记 `(never executed)`）[^pg]。

### 单节点分区与分布式分片的边界

单库表分区与分布式**分片**（sharding）看似都在「拆大表」，实际面对的资源瓶颈完全不同：

| 对比维度 | 单库声明式表分区 | 分布式跨节点分片（Sharding） |
| --- | --- | --- |
| 故障域与硬件资源 | 共享同一台机器 CPU、内存、I/O 与一条 WAL 流 | 分布在共享无（shared-nothing）的独立节点或副本集上 |
| 解决的核心痛点 | 降低单棵 B-树高度、缩小 `VACUUM` 范围、秒级 `DROP` 历史分区 | 突破单主写入吞吐天花板、分散海量存储与内存热点 |
| 与复制的关系 | 同一份分区树整体随物理流复制到备机 | **复制**复制同一所有者的状态，**分片**拆分不同键范围的所有权 |
| 跨组查询与事务成本 | 仍在同一本地锁管理器与单一事务快照内完成 | 涉及网络扇出、分布式连接、重平衡窗口与跨节点协调提交 |

换言之，如上一篇所述，在分片 B 后面加挂两台只读备机，能分担读流量和提供故障切换容灾，却**无法分摊分片 B 主库的写入压力**；只有把 `[50, 75)` 这段键范围的所有权迁给分片 C，才能把写入并发拆成两半。

## 分片策略、热点拆分与二级索引

把数据分布到多台独立所有者的前提，是选出决定数据归属的**分片键**（shard key），并明确非分片键查询如何建立索引。

### 分片键的基数、倾斜与单调写热点

MongoDB 8.0 在评估分片键时总结了三条决定集群能否水平扩展的量化特征[^key]：

1. **基数**（cardinality）：分片键取值的去重个数决定了集群理论上的最大可切分块数。若按只有十几个取值的大区或布尔状态分片，即使扩到一百台节点也无块可分[^key]。
2. **频率分布**（frequency / skew）：即使基数很高，若 90% 的订单集中在头部大租户 `tenant=1` 下，所有针对该租户的数据和流量依然挤在同一分片内，形成不可再分的巨型块（jumbo chunk）[^key]。
3. **单调性**（monotonicity）：以自增 `order_id` 或下单时间戳 `created_at` 作为范围分片键时，所有新订单几乎同时落入当前最大区间所在的尾部分片，令其余节点在写入高峰期无事可做[^key]。

:::note[分片键一旦选定，修改的代价远高于建索引]
单机表发现索引不合适，通常在线 `CREATE INDEX CONCURRENTLY` 即可补救；分片键却决定了物理数据跨越哪台服务器落盘。线上更换分片键往往需要按新键重新分流数据、双写验证与全簇重平衡，工程成本接近一次在线迁库。设计初期不仅要统计各键的行数占比，更要统计**高频读写请求携带哪些条件**[^key]。
:::

### 范围分片、哈希取模、一致性哈希与逻辑槽位

决定数据如何从键映射到分片时，工程界主要有四种演进机制：

- **范围分片**（range sharding）：按连续有序区间划分（例如租户 `[0, 50)` 归 A，`[50, 100)` 归 B）。它保留了相邻键的物理局部性，支持高效的跨键区间扫描，但容易受到单调键尾写热点和范围倾斜的影响[^key][^routing]。
- **哈希取模**（modular hashing）：在键哈希近似均匀、节点同权时，`hash(key) % N` 能把连续到来的不同键分散到 $N$ 个分片，但同一热键仍落在一处。由 $N$ 扩为 $N+1$、保留原节点编号并假设哈希均匀时，原映射保持的比例约为 $1/(N+1)$，其余键都要改换归属。
- **一致性哈希与虚拟节点**（consistent hashing with virtual nodes）：键顺时针交给环上首个节点。假设键与虚拟节点按哈希均匀放置、物理节点同权，从 $N$ 台新增一台时，新节点期望接管 $1/(N+1)$ 的键；从 $N$ 台移除一台时，只需迁移该节点原有的份额，期望为 $1/N$。这些是平均份额，实际迁移字节数还受对象大小与虚拟节点位置影响[^karger]。
- **固定逻辑槽位**（fixed logical slots / virtual buckets）：集群预先划分固定数量（例如 1024 或 16384 个）的逻辑槽位，`slot = crc16(key) % 16384` 的哈希算法永远不变；路由器只维护一张极小的「槽位 $\to$ 物理分片」映射表。重平衡只把若干整槽位从旧分片迁往新分片，既彻底解耦了键哈希与节点数，又避免了范围分裂对热点边界的复杂计算。

针对「单个超大租户吃满九成流量」的极端偏斜场景，可以把单键改为复合分片键 `(tenant_id, bucket)`，其中 `bucket = hash(order_id) % B`（例如将大租户拆进 $B = 8$ 个虚拟桶）[^key]。这些订单可分布到 8 个逻辑桶；实际能分担写入的物理分片数取决于桶的放置和负载分布，代价是按 `tenant_id` 拉取全量订单列表时，路由器不再只需联系 1 个所有者，而是并发扇出查询这 $B$ 个桶。

### 文档分区本地索引与词项分区全局索引

一旦客服仅凭非分片键 `order_id = 501` 发起检索，如何在分片集群中建立二级索引？这里存在两条结构截然相反的路径，代表写入开销与读取扇出之间的硬权衡[^ddia7]：

| 对比维度 | 按源数据分片维护的本地索引 | 按索引键重新分片的全局索引 |
| --- | --- | --- |
| 索引存放位置 | 按主键/分片键与源行放在**同一个分片内** | 按**二级索引列本身**重新分片（例如按 `hash(order_id)` 路由至索引分片） |
| 写入路径代价 | 纯本地原子更新：修改主行与更新本地索引在同一本地事务内完成 | **跨节点更新**：改写分片 B 的主行时，必须同步或异步修改其他索引分片上的条目 |
| 非分片键查询方式 | **散射汇集**（scatter-gather）：路由器广播询问所有分片并归并结果 | 定向单分片查找：直接定位包含 `order_id=501` 的索引分片（有时需再回表主分片） |
| 读取尾延迟与一致边界 | 查询延迟由集群中**最慢的那一个分片**决定；局部强一致 | 点查极快且可水平扩展；但若索引走异步更新，则存在过期读取或悬空索引项 |

采用本地索引时，给分片 A 和分片 B 各自加上 `order_id` 的 B-树索引只能降低每台机器内部扫描页数，**不能帮路由器免掉向全部分片广播的动作**[^routing]。DynamoDB 的 LSI 是更具体的产品契约：其分区键与基表相同，`Query` 必须给定该分区键的值；只知道排序键不能直接发起上述定向查询[^dynamodb]。若改用全局索引（如 DynamoDB GSI 常见的异步流投影），写入主分片返回成功时，远端索引分片可能仍在追赶变更日志；若追求强一致全局索引，则每笔带索引列的写入都要付出下文讨论的跨分片分布式事务成本[^dynamodb][^ddia7]。

## 在线重平衡与路由目录一致切换

随着分片 B 写入逼近上限，第三台机器 C 上线并准备接过租户范围 `[50, 75)`。如何在不停机前提下完成所有权交接，保证**不丢写、不双主、不漏读**？

### 范围迁移状态机与写屏障

直接「先拷一批数据到 C、再把路由目录改指向 C」存在明显的丢写窗口：如果在拷贝开始后、目录切换前的几秒钟里，订单 `502` 写入了当时仍合法的所有者 B 并返回客户端成功，而随后路由直接切向 C，订单 `502` 在 C 上就会消失，甚至更糟——C 又为新请求分配或覆盖了冲突状态。参考 MongoDB 8.0 分片均衡器（balancer）等系统的安全协议，一次完整在线迁移必须按状态机推进[^migrate]：

1. **一致快照拷贝**：选定一致性快照起点，将分片 B 上 `[50, 75)` 的历史数据批量拷贝至分片 C，此时所有线上读写仍由 B 独占负责。
2. **增量日志追赶**：持续读取拷贝期间 B 在该范围产生的增量操作日志（WAL / oplog）并重放至 C，把两者的差距收敛到毫秒级。
3. **写排空与写屏障**（write drain / write barrier）：到达切换临界点时，协调者对 B 上的范围 `[50, 75)` 施加极短暂的**写屏障**——拒收或暂缓新写请求，排空已在途本地写事务，把最后一批尾部增量刷至 C 并确认追平。
4. **原子更新带代次的路由目录**：向高可用元数据目录（通常由 Raft/共识组维护）提交原子更新，把 `[50, 75)` 所有权从 B 改写为 C，同时递增路由版本号（`route_epoch: 1 -> 2`）[^migrate]。
5. **陈旧路由器拦截与重定向**：缓存了旧目录 `epoch = 1` 的路由器或应用如果继续把针对租户 `52` 的读写发往 B，B 根据本地元数据版本校验发现自身已失权（或请求携带过期代次），当场拒绝并返回 `StaleConfig` / 重定向响应，强制调用方刷新路由目录后重试 C[^routing]。
6. **异步安全清理**：确认不再有旧快照长读请求停留在 B 的 `[50, 75)` 范围后，后台异步删除 B 上已迁出的孤立数据[^migrate]。

### 分片所有权转移与副本同步的叠放

迁移进入第 4 步后、第 6 步尚未删完之前，磁盘上会短暂并存两份 `501` 与 `502` 的物理拷贝（一份在 C 上活跃服务，一份在 B 上待删）。但查询绝不能因此把同一订单计算两次——路由器与执行层必须只采纳当前路由目录所指唯一所有者的结果，在切换尚未最终清理完成时对旧分片保留数据按所有权边界过滤[^migrate]。

这里再次看清了**副本同步**与**所有权迁移**的正交叠放：B 内部可以有 1 主 2 备确保单分片高可用，C 内部同样可以有 1 主 2 备；重平衡是在两套独立副本组之间交割一段键空间的唯一主控权，并配合路由代次避免双写。

## 跨分片查询、两阶段提交与 Saga

当业务查询或写事务必须跨越分片 A（订单）和分片 B（库存）时，单机优化器与单机锁管理器不再够用。

### 跨分片连接与两阶段聚合

分布式查询执行器处理跨分片 `JOIN` 时，依据表分布方式选择三类物理策略[^distributed]：

- **共置连接**（co-located join）：若订单主表与订单明细表采用完全相同的分片键（如 `tenant_id`）及一致的槽位/范围边界，且连接谓词包含分片键，路由或协调者即可把连接直接下推到各个分片本地完成，零跨节点洗牌网络开销。
- **广播连接**（broadcast join）：当小表（如几十行仓库字典表 `warehouses`）需要与按租户切分的大表 `orders` 连接时，把小表全量广播拷贝到每个订单分片即可实现本地并行连接。
- **重分区哈希连接**（repartition / shuffle hash join）：如果按租户分片的 `orders` 与按仓库分片的 `inventory` 在 `sku_id` 上连接且双方都很大，执行器只能从所有分片扫描匹配行，按连接键 `hash(sku_id)` 通过网络重新分发到临时工作节点做哈希连接。其网络传输成本正比于参与连接的**过滤后行数 $\times$ 行宽**。

针对 `GROUP BY tenant` 等全局聚合，系统则采用**两阶段聚合**（two-phase aggregation）：先下推到各分片做局部预聚合，再由协调节点合并局部状态[^distributed]。`SUM` 与 `COUNT` 只需收集各片局部和再相加；`AVG` 必须下推收集 `(local_sum, local_count)` 二元组而非局部平均值；而精确 `COUNT(DISTINCT user_id)` 若未按 `user_id` 分片，则不能直接把各片去重计数相加，只能按去重键重新洗牌或换用 HyperLogLog 近似合并。

### 两阶段提交（2PC）与协调者崩溃阻塞窗口

若一次下单必须在分片 A 写入订单记录，同时在分片 B 扣减库存，且业务要求要么全成、要么全退，直接先后执行两个独立本地 `COMMIT` 会在中间留下一道致命故障裂口。**两阶段提交**（two-phase commit，2PC）引入事务协调者（Transaction Manager），通过投票与持久化决议把多片提交绑定成原子动作[^distributed]：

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

2PC 虽然保证了原子性，却带有经典的高阻塞风险，重点在于分清**参与者崩溃**与**协调者崩溃**的后果差异[^distributed]：

- **参与者崩溃**：若分片 B 在投出 `YES` 前崩溃，协调者超时收不到赞成票，直接向全员发 `ABORT`；若 B 在持久化 `Prepared` 记录并回复 `YES` 后才崩溃，B 重启恢复时在[预写日志 WAL](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)里看到处于未决态的 `Prepared` 记录，主动向协调者询问最终决议即可继续推进。
- **协调者崩溃（阻塞窗口）**：如果分片 A、B 都已经持久记下 `Prepared` 并向协调者投了 `YES`，此时协调者突然宕机——**两位参与者已经向协调者让渡了单方面回滚或提交的权利**，陷入所谓的**存疑状态**（in-doubt）。在等待协调者重启读取持久决议日志期间，分片 B **既不能自作主张回滚放锁（万一协调者已持久化 `COMMIT` 会破坏原子性），也不能自行提交**，只能**无限期继续持有 `tx101` 在[本地锁管理器](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)中锁住的行锁与事务槽位**，直接阻塞其他试图扣减同一库存 SKU 的无辜并发事务[^distributed][^prepare]。

:::warning[为什么 PostgreSQL 默认关闭 `max_prepared_transactions`]
PostgreSQL 用 `PREPARE TRANSACTION` 支持外部 XA/2PC 事务管理器，且持久化后的准备状态能在数据库重启后继续保留锁。正因遗留未决的 `pg_prepared_xacts` 记录会长期霸占行锁并锁住全局 `xmin` 水位、阻断[全库 `VACUUM` 回收死元组](/posts/database-internals/mvcc-snapshot-isolation-ssi/#vacuum空间膨胀与事务-id-回卷)，PostgreSQL 18 默认将 `max_prepared_transactions` 设为 `0` 禁用该特性，仅在接入可靠外部协调者时才按需开启并严密监控[^prepare][^maxprep]。
:::

为了消除单点协调者宕机带来的长阻塞，工业界演化出三条工程加固路线：Gray 与 Lamport 提出的 Paxos Commit 用共识副本组取代单台协调者存储决议日志[^paxoscommit]；Google Spanner 将每个分片构建在 Paxos 组之上，并利用 TrueTime 硬件原子钟与 GPS 将全局时间戳不确定性界定在毫秒窗口内，在跨分片 2PC 与全局一致快照之间取得确定性[^spanner]；而 Percolator 则用全局时间戳分配器配合「将锁记录直接写入主行存储表」的客户端驱动 2PC，允许迟到的并发事务在协调客户端失联时按时间戳租约机制安全清理或推进卡住的锁[^percolator]。

### Saga 模式、隔离缺失与 ACD 对策

面对跨越异构服务、长耗时外部支付网关或高吞吐微服务调用时，锁住数据库行等外部长往返并不现实。Garcia-Molina 与 Salem 在 1987 年提出了**长活事务补偿模式**（Saga）：把一个长分布式事务拆解成一连串各自独立提交的本地 ACID 短事务 $T_1, T_2, \dots, T_n$；一旦第 $k$ 步失败，系统不回滚已提交的历史，而是按逆序逐一执行业务语义上的**补偿事务**（compensating transaction）$C_{k-1}, \dots, C_1$ 撤销影响[^saga]。

协调这串步骤有两种风格[^saga-io]：

- **编排式**（Orchestration）：由一位中央 Saga 编排器状态机维护持久化执行轨迹，依次向订单、库存、支付服务发出正向前进指令并在失败时按逆序驱动补偿。状态集中、易追查复杂分支，但要保证编排器高可用。
- **协同式**（Choreography）：没有中心控制器，每个服务提交本地事务后发布领域事件，下游服务监听事件触发下一步或反向发射失败事件。路径简单适合短链路，步骤增多后依赖拓扑与环路极难排查。

必须直面的核心代价是：Saga **只提供原子性（经由补偿收敛）、业务最终一致性与持久性，主动放弃了隔离性**[^saga][^saga-io]。因为 $T_1$ 一旦完成就立刻提交到本地数据库并释放物理行锁，后续并发请求会在 $T_2, T_3$ 完成前就读到或改写中间状态，由此诱发三类典型并发异常：

1. **脏读**：$T_1$ 刚把库存从 5 扣到 3 并提交，随后支付失败触发补偿退回 2；并发下单或展示请求在补偿完成前就已经看到了「只剩 3 件」甚至触发缺货提示。
2. **丢失更新**：$T_1$ 修改了订单状态后，$T_2$ 尚未结束；此时另一并发取消请求直接把订单覆盖为 `CANCELLED`，随后 $T_1$ 的后续步骤或补偿覆盖了该操作。
3. **不可重复读**：同一用户刷新页面，先看到「库存已扣、订单 `PENDING`」，一秒后支付失败补偿完毕，又退回初始状态。

| 维度 | 两阶段提交（2PC） | 长活事务补偿模式（Saga） |
| --- | --- | --- |
| 原子性实现 | 协议层预留锁与持久状态，物理回滚未提交变更 | 业务层执行逆向补偿事务（语义撤销，物理历史保留） |
| 隔离性保障 | 强隔离（准备阶段持续持有物理锁直至决议落地） | **无跨步全局隔离**（中间已提交状态立即对外可见） |
| 并发与锁阻塞 | 高（协调者或网络故障导致参与者进入阻塞窗口） | 低（单步提交即放锁，适合长链路与跨异构服务） |
| 对外部动作兼容性 | 无法直接回滚已发短信或外部三方扣款 | 靠重排枢轴位置与异步退款/人工兜底消化不可逆副作用 |

因此，真实生产落地 Saga 必须搭配一组**隔离缺失防护对策**（ACD countermeasures）[^saga-io]：

- **语义锁**（semantic lock）：在 $T_1$ 中不直接扣除真实可用状态，而是为行打上 `PENDING` / `RESERVED` 标记（例如将订单写为 `PENDING`、库存转入预留字段），强制后续并发读或修改请求识别未决状态并按规则排队或避让。
- **交换律更新**（commutative updates）：把依赖读取旧值再覆写的 `SET balance = 3` 改为可交换的增量运算 `ADD balance, -2` / `ADD balance, +2`，使补偿动作即使与并发加减交叉执行也不至于互相覆写丢数。
- **悲观视图重排与枢轴事务**（pessimistic view & pivot transaction）：把**最容易失败且无可补偿成本**的步骤往前移，把**不可逆外部动作**（如向银行网关请款）放在所有可补偿步之后作为**枢轴事务**（pivot transaction）——枢轴之前是可回退 prefix，一旦跨越枢轴，剩余尾步只允许带着幂等键重试推进直到成功（retriable transactions），不能再回退[^saga-io]。
- **版本校验与幂等补偿**：每步正向和逆向操作都必须绑定唯一业务幂等键（如 `(tx_id, step)`），防止网络超时重试时把一次释放库存重复加两次；更新前按版本号复查（如乐观锁比对 `version`）拦截错序覆盖。

:::tip[用枢轴事务和语义锁收住 Saga 的并发暴露面]
不要把「发起第三方扣款」放在第一步、把「检查并预留内部库存」放在最后一步。优先执行可低成本撤销的语义锁预留，把不可逆外部调用作为枢轴分界线；同时在持久化编排日志里为每一条补偿步骤登记幂等键，才能让超时重放不至于把库存越补越多[^saga-io]。
:::

## 实验：分区裁剪、重平衡故障与 2PC/Saga 模拟

下面先用 PostgreSQL 18 验证单库表分区裁剪的计划行为，并附带 `PREPARE TRANSACTION` 与动态裁剪的读者扩展 SQL；再运行一段只使用 Python 标准库的模拟器，把范围重平衡写屏障、2PC 协调者崩溃阻塞窗口，以及 Saga 逆向幂等补偿放进同一套可执行检验里。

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

下面的**读者扩展练习配方**（未并入上述 PostgreSQL 18.6 实测输出，计划形态取决于测试实例的统计信息与设置）展示了两项进阶验证：第一段对同一预处理语句先强制自定义计划，观察规划期只保留一月分区；再强制通用计划，观察执行器初始化时的 `Subplans Removed: 1`；第二段（需先在测试实例 `postgresql.conf` 设置 `max_prepared_transactions = 4` 并重启，且使用普通表而非 `TEMP TABLE`，因为 `PREPARE TRANSACTION` 禁止事务内建临时表）可直接观察事务预提交后锁依然留在 `pg_locks` 与 `pg_prepared_xacts` 中直到 `COMMIT PREPARED`[^pg][^prepare]：

```sql
-- Reader exercise A: execution-time pruning with PREPARE / EXECUTE
BEGIN;
CREATE TEMP TABLE orders_dyn (day date, id int) PARTITION BY RANGE (day);
CREATE TEMP TABLE jan_d PARTITION OF orders_dyn FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
CREATE TEMP TABLE feb_d PARTITION OF orders_dyn FOR VALUES FROM ('2027-02-01') TO ('2027-03-01');
INSERT INTO orders_dyn VALUES ('2027-01-31', 501), ('2027-02-01', 502);
SET LOCAL plan_cache_mode = force_custom_plan;
PREPARE q_by_day(date) AS SELECT id FROM orders_dyn WHERE day = $1;
-- Custom plan: the planner already knows the January date.
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) EXECUTE q_by_day('2027-01-31');
-- Generic plan: the executor receives the parameter at startup.
SET LOCAL plan_cache_mode = force_generic_plan;
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) EXECUTE q_by_day('2027-01-31');
ROLLBACK;

-- Reader exercise B: inspect 2PC prepared state (requires max_prepared_transactions > 0 on test instance)
CREATE TABLE IF NOT EXISTS stock_2pc (sku text PRIMARY KEY, qty int);
INSERT INTO stock_2pc VALUES ('sku7', 5) ON CONFLICT (sku) DO UPDATE SET qty = 5;
BEGIN;
UPDATE stock_2pc SET qty = qty - 2 WHERE sku = 'sku7';
PREPARE TRANSACTION 'tx_order_101';
SELECT gid, prepared FROM pg_prepared_xacts WHERE gid = 'tx_order_101';
-- Another session updating 'sku7' will block here until finalized:
COMMIT PREPARED 'tx_order_101';
```

### 实验二：Python 重平衡写屏障、2PC 阻塞与 Saga 补偿模拟

下面的 Python 模拟器在内存中运行，把三个分布式协调机制放到同一场景下检验：

1. **第一部分（在线重平衡写屏障与路由代次拦截）**：先把租户范围 `[50, 75)` 从分片 B 拷向 C，再向原所有者 B 写入已确认订单 `502`；若跳过屏障直接切目录，订单 `502` 就会被隐匿；退回并通过写屏障补齐增量、同时推进 `route_epoch` 至 `2` 后，旧路由器（`epoch=1`）的滞后写入被当场拒绝，订单 `501` 与 `502` 均完整由 C 接管。
2. **第二部分（2PC 协调者崩溃阻塞窗口）**：分片 `orders` 与 `stock` 为 `tx101` 持久化 `Prepared` 并锁住 `sku7` 后，模拟协调者在写完持久决议 WAL 后、下发 Phase 2 前宕机；此时并发事务 `tx102` 试图扣减 `sku7` 立即被挡在 `LOCKED_IN_DOUBT_BY tx101`，直至协调者恢复补发 `COMMIT` 才顺利推进。
3. **第三部分（Saga 隔离缺失与幂等逆向补偿）**：`tx201` 依次在本地提交 `reserve_stock` 与 `create_order`，在支付失败前外部读可直接观察到 `(3, 'PENDING')` 的中间态；随后编排器按逆序调用 `cancel_order` 与 `release_stock` 并故意重放一次 `release_stock`，幂等键阻止了重复加库存，库存精确恢复到初始值 `5`。

```python title="sim_post10_shard_2pc_saga.py"
# Part A: Range sharding, premature switch vs write barrier + route epoch check
ranges = [(0, 50, "A"), (50, 100, "B")]
route_epoch = 1
shards = {"A": [(7, 101)], "B": [(52, 501), (83, 801)], "C": []}


def owner(tenant: int) -> str:
    return next(node for lo, hi, node in ranges if lo <= tenant < hi)


def write_order(tenant: int, order_id: int, client_epoch: int) -> tuple[bool, str]:
    if client_epoch != route_epoch:
        return False, f"STALE_ROUTE client_epoch={client_epoch} != current={route_epoch}"
    node = owner(tenant)
    shards[node].append((tenant, order_id))
    return True, f"WROTE ({tenant}, {order_id}) -> {node} @epoch={route_epoch}"


def lookup(order_id: int, tenant: int | None = None) -> tuple[str, list[tuple[int, int]]]:
    nodes = {owner(tenant)} if tenant is not None else {n for _, _, n in ranges}
    rows = sorted(
        (t, i) for n in nodes for t, i in shards[n]
        if i == order_id and (tenant is None or t == tenant) and owner(t) == n
    )
    return "".join(sorted(nodes)), rows


print("rebalance_before:", lookup(501, 52), lookup(501))
shards["C"] = [row for row in shards["B"] if 50 <= row[0] < 75]
ok, _ = write_order(52, 502, client_epoch=1)
assert ok and lookup(502, 52)[1] == [(52, 502)]

# Premature directory switch without barrier hides order 502 on C.
ranges[:] = [(0, 50, "A"), (50, 75, "C"), (75, 100, "B")]
assert lookup(502, 52)[1] == []
print("rebalance_premature_switch: order 502 missing on C")

# Roll back before C accepts writes; drain B under write barrier, copy delta, bump epoch.
ranges[:] = [(0, 50, "A"), (50, 100, "B")]
shards["C"] = [row for row in shards["B"] if 50 <= row[0] < 75]
ranges[:] = [(0, 50, "A"), (50, 75, "C"), (75, 100, "B")]
route_epoch += 1
stale_ok, stale_msg = write_order(52, 503, client_epoch=1)
assert not stale_ok
print("rebalance_stale_client:", stale_msg)
assert lookup(501, 52) == ("C", [(52, 501)]) and lookup(502, 52) == ("C", [(52, 502)])
shards["B"] = [row for row in shards["B"] if owner(row[0]) == "B"]
print("rebalance_after:", lookup(501, 52), lookup(502, 52), "scatter=", lookup(502)[0], "B_keys=", shards["B"])


# Part B: 2PC Coordinator-Crash In-Doubt Blocking Simulator
class TwoPCParticipant:
    def __init__(self, name: str, balances: dict[str, int]):
        self.name = name
        self.balances = balances
        self.locks: dict[str, str] = {}
        self.prepared: dict[str, tuple[str, int]] = {}

    def prepare(self, tx_id: str, key: str, delta: int) -> tuple[bool, str]:
        if key in self.locks and self.locks[key] != tx_id:
            return False, f"{self.name}:{key} LOCKED_IN_DOUBT_BY {self.locks[key]}"
        if self.balances[key] + delta < 0:
            return False, f"{self.name}:{key} INSUFFICIENT"
        self.locks[key] = tx_id
        self.prepared[tx_id] = (key, delta)
        return True, "YES"

    def finalize(self, tx_id: str, decision: str) -> None:
        if tx_id not in self.prepared:
            return
        key, delta = self.prepared.pop(tx_id)
        if decision == "COMMIT":
            self.balances[key] += delta
        if self.locks.get(key) == tx_id:
            del self.locks[key]


shard_orders = TwoPCParticipant("orders", {"count": 0})
shard_stock = TwoPCParticipant("stock", {"sku7": 5})
coord_wal: dict[str, str] = {}

# The in-memory maps stand in for persistent prepare and decision records.
p1_a = shard_orders.prepare("tx101", "count", 1)
p1_b = shard_stock.prepare("tx101", "sku7", -2)
assert p1_a[0] and p1_b[0]
coord_wal["tx101"] = "COMMIT"
# Coordinator crashes BEFORE sending Phase 2!
tx102_ok, tx102_msg = shard_stock.prepare("tx102", "sku7", -1)
assert not tx102_ok
print("2pc_during_coord_crash:", tx102_msg)

# Model a restarted coordinator reading its saved decision; no process or disk is tested.
decision = coord_wal["tx101"]
shard_orders.finalize("tx101", decision)
shard_stock.finalize("tx101", decision)
tx102_ok, _ = shard_stock.prepare("tx102", "sku7", -1)
assert tx102_ok
shard_stock.finalize("tx102", "COMMIT")
print("2pc_after_recovery:", "orders=", shard_orders.balances["count"], "stock_sku7=", shard_stock.balances["sku7"])


# Part C: Saga Orchestrator with Intermediate Visibility & Idempotent Compensation
saga_stock = {"sku7": 5}
saga_orders: dict[int, str] = {}
comp_done: set[tuple[int, str]] = set()


def reserve_stock(sku: str, qty: int) -> None:
    saga_stock[sku] -= qty


def release_stock(tx_id: int, sku: str, qty: int) -> str:
    key = (tx_id, f"release:{sku}")
    if key in comp_done:
        return "COMP_IDEMPOTENT_SKIP"
    saga_stock[sku] += qty
    comp_done.add(key)
    return "COMP_RELEASED"


def create_order(order_id: int) -> None:
    saga_orders[order_id] = "PENDING"


def cancel_order(tx_id: int, order_id: int) -> str:
    key = (tx_id, f"cancel:{order_id}")
    if key in comp_done:
        return "COMP_IDEMPOTENT_SKIP"
    saga_orders[order_id] = "CANCELLED"
    comp_done.add(key)
    return "COMP_CANCELLED"


reserve_stock("sku7", 2)
create_order(201)
observed_mid_saga = (saga_stock["sku7"], saga_orders[201])
print("saga_intermediate_visible:", observed_mid_saga)

# Step 3 charge_payment(201) fails -> compensate in reverse order, plus duplicate retry.
r1 = cancel_order(201, 201)
r2 = release_stock(201, "sku7", 2)
r3 = release_stock(201, "sku7", 2)  # Retry duplicate compensation.
assert saga_stock["sku7"] == 5 and saga_orders[201] == "CANCELLED"
print("saga_compensated:", r1, r2, r3, "final_stock=", saga_stock["sku7"], "order_status=", saga_orders[201])
```

下面是一组运行结果，分别对应路由切换、提交阻塞和逆向补偿。

```text
rebalance_before: ('B', [(52, 501)]) ('AB', [(52, 501)])
rebalance_premature_switch: order 502 missing on C
rebalance_stale_client: STALE_ROUTE client_epoch=1 != current=2
rebalance_after: ('C', [(52, 501)]) ('C', [(52, 502)]) scatter= ABC B_keys= [(83, 801)]
2pc_during_coord_crash: stock:sku7 LOCKED_IN_DOUBT_BY tx101
2pc_after_recovery: orders= 1 stock_sku7= 2
saga_intermediate_visible: (3, 'PENDING')
saga_compensated: COMP_CANCELLED COMP_RELEASED COMP_IDEMPOTENT_SKIP final_stock= 5 order_status= CANCELLED
```

实验简化了网络延迟与磁盘异步刷盘，只用于验证状态机与并发边界：从 `rebalance_after` 可见，不带租户的散射查询在目录切换后需询问 `ABC` 三片，携带租户 `52` 则精准命中 `C`；一旦跨分片做复杂聚合或连接成为常态，就值得在读路径上用下一篇讨论的[反规范化读模型与变更日志投影](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)替代实时跨片扇出。

## 总结

- 单库分区通过区间边界证明缩小同一节点上的扫描、维护和删除成本，所有子表仍在同一事务与故障域内；分布式分片切割的是跨节点的数据所有权，必须同时考量分片键基数、倾斜与单调写热点。
- 一致性哈希虚拟节点与固定逻辑槽位把键映射与物理节点数量解耦；大租户复合分桶能在分散写热点的同时限制散射扇出；本地二级索引省去跨片写但承受全片扇出长尾，全局二级索引支持点查却要承担跨片索引同步代价。
- 在线重平衡不能简略成「先拷贝再改路由」：必须串联快照拷贝、增量追赶、写屏障排空、原子提升目录版本号、陈旧路由重定向及异步清理，以防止已确认写入丢失或双主分叉。
- 跨分片连接按表共置关系选择本地连接、广播连接或重分区洗牌；2PC 保证跨片原子性，却让处于 `Prepared` 状态的参与者锁在协调者宕机时阻塞并发请求；Saga 放弃跨步隔离性换取无阻塞吞吐，须借助语义锁、交换更新、枢轴划分与幂等补偿控制并发异常。

主线数据库内核引擎已走到跨分片分布式事务终点。接下来最后一篇关联应用专题[《数据库内核（十一）：反规范化、CDC 与查询驱动读模型》](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)回到应用与数据工程结合部，讨论何时以及如何安全地用冗余、物化视图与幂等 CDC 投影消化高并发读聚合。

## 延伸阅读

- Silberschatz、Korth、Sudarshan，《Database System Concepts》第七版第 22、23 章讲义（[第 22 章分布式查询处理 PDF](https://db-book.com/slides-dir/PDF-dir/ch22.pdf)、[第 23 章分布式事务 PDF](https://db-book.com/slides-dir/PDF-dir/ch23.pdf)）——完整推导并行连接代价模型与分布锁、2PC 故障状态表
- Pat Helland，[Life beyond Distributed Transactions: an Apostate's Opinion (CIDR 2007 PDF)](https://www.cidrdb.org/cidr2007/papers/cidr07p15.pdf)——系统阐述为何在大规模扩展系统里把原子性收束在单个实体的边界内，并靠消息与幂等重试跨实体协作

[^pg]: [PostgreSQL 18: Table Partitioning](https://www.postgresql.org/docs/18/ddl-partitioning.html)——定义范围/列表/哈希分区端点路由、`DEFAULT` 分区，以及编译期（planning-time）与执行期（execution-time）分区裁剪。
[^distributed]: [Silberschatz、Korth、Sudarshan: Database System Concepts 第七版第 22 章讲义（PDF）](https://db-book.com/slides-dir/PDF-dir/ch22.pdf) 与 [第 23 章讲义（PDF）](https://db-book.com/slides-dir/PDF-dir/ch23.pdf)——分别系统讨论并行/分布式查询连接与两阶段提交故障恢复状态。
[^key]: [MongoDB 8.0 Manual: Choose a Shard Key](https://www.mongodb.com/docs/v8.0/core/sharding-choose-a-shard-key/)——从键基数、取值频率分布与单调性三个维度分析分片键热点与巨型块问题。
[^routing]: [MongoDB 8.0 Manual: Sharded Cluster Query Router (`mongos`)](https://www.mongodb.com/docs/v8.0/core/sharded-cluster-query-router/)——区分携带分片键的定向查询与广播查询，以及路由元数据的代次缓存刷新。
[^karger]: [David Karger 等: Consistent Hashing and Random Trees (STOC 1997)](https://www.cs.princeton.edu/courses/archive/fall09/cos518/papers/chash.pdf)——提出一致性哈希环模型并给出增删节点时 $O(1/N)$ 级别的数据迁移界。
[^ddia7]: [Martin Kleppmann，《Designing Data-Intensive Applications》第一版第 6 章](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch06.html)——全面对比文档分区本地索引（scatter-gather）与词项分区全局索引的读写权衡。
[^dynamodb]: [DynamoDB 本地二级索引](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/LSI.html)与 [Query](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Query.html) 定义分区键和可选排序键条件；[二级索引对照](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/SecondaryIndexes.html)列出 GSI 的读取一致性边界。
[^migrate]: [MongoDB 8.0 Manual: Sharded Cluster Balancer Administration](https://www.mongodb.com/docs/v8.0/core/sharding-balancer-administration/) 与 [Data Partitioning](https://www.mongodb.com/docs/v8.0/sharding/)——说明块迁移中的快照拷贝、增量追赶、提交目录变更与异步清理流程。
[^prepare]: [PostgreSQL 18: `PREPARE TRANSACTION`](https://www.postgresql.org/docs/18/sql-prepare-transaction.html)——说明外部 XA/2PC 事务管理器接口、持久化准备状态、禁止临时表限制与持锁等待恢复代价。
[^maxprep]: [PostgreSQL 18: `max_prepared_transactions`](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-MAX-PREPARED-TRANSACTIONS)——说明该参数默认值为 `0` 的防资源泄露初衷，以及对备库查询配置与 `VACUUM` 推进的影响。
[^paxoscommit]: [Jim Gray & Leslie Lamport: Consensus on Transaction Commit (ACM TODS / arXiv 2004)](https://arxiv.org/pdf/cs/0408036)——形式化证明 2PC 作为单协调者特例的阻塞下界，并提出以多副本共识消除协调者阻塞窗口的 Paxos Commit。
[^spanner]: [James C. Corbett 等: Spanner: Google's Globally-Distributed Database (OSDI 2012)](https://www.usenix.org/system/files/conference/osdi12/osdi12-final-16.pdf)——展示基于 Paxos 分片与 TrueTime 时钟不确定性边界实现跨分片强一致读写的架构。
[^percolator]: [Daniel Peng & Frank Dabek: Large-scale Incremental Processing Using Distributed Transactions and Notifications (OSDI 2010)](https://www.usenix.org/legacy/event/osdi10/tech/full_papers/Peng.pdf)——提出基于主锁列与时间戳的客户端驱动两阶段提交协议。
[^saga]: [Hector Garcia-Molina & Kenneth Salem: Sagas (Princeton Tech Report / SIGMOD 1987)](https://www.cs.princeton.edu/techreports/1987/070.pdf)——首次提出将长活事务拆分为可独立提交短事务与逆向补偿序列的模型。
[^saga-io]: [Chris Richardson: Microservices.io — Pattern: Saga](https://microservices.io/patterns/data/saga.html)——对比编排与协同式 Saga，并归纳由于缺乏隔离性（ACD）引发的异常及语义锁、交换更新、枢轴事务等对策。
