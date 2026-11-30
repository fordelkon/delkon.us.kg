---
title: "数据库内核（九）：复制延迟、高可用切换与共识"
description: "以单分片多副本为边界，拆解单主物理与逻辑复制、多主与无主仲裁、LSN 四阶段与会话一致性、时间线分叉与围栏令牌，并用 PostgreSQL 18.6 回放实验与 Raft 围栏模拟验证脑裂拦截。"
publishDate: "2027-01-15T12:00:00+08:00"
tags: ["database", "python"]
---

用户刚下单，主库答复提交成功；订单列表页转向只读备库查询，却一时读不到这笔订单。值班同事说「备库已经收到这段日志」，用户却坚持「我确实没看见」。两人说得都对：传输、刷盘与应用处于同一条复制链路的不同位置。

上一篇[《数据库内核（八）：WAL、ARIES 与时间点恢复》](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)把持久化边界定格在单台机器的本地 WAL。本篇把范围严格收束在**单个逻辑数据库（或单个分片）的多副本之间**：拆解单主、多主与无主复制语义，对齐 LSN 边界与读一致性，再说明故障切换、时间线重对齐与 Raft 共识如何配合围栏阻止脑裂。跨分片路由与分布式提交留到下一篇[《数据库内核（十）：分区、分片重平衡与分布式事务》](/posts/database-internals/partitioning-sharding-distributed-txn/#单库分区裁剪与跨节点分片边界)。

## 单主、多主与无主复制模型

多副本系统的第一项架构决定，是把写入口交给唯一节点、多个对等主库，还是由客户端直接向一组副本仲裁写入。

### 单主复制：物理 WAL 流式复制与逻辑复制

**单主复制**（single-leader replication）只允许唯一的主库（primary）接收写入，全部更改经唯一入口定序后再流向只读备库（standby），因此单库内沿用[两阶段锁或 MVCC](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)即可维持约束。PostgreSQL 18 提供物理与逻辑两种复制模型[^standby][^logical]：

- **物理流式复制**（physical streaming replication）从兼容的基础备份起步，主库 `walsender` 将[本地恢复使用的 WAL](/posts/database-internals/wal-aries-crash-recovery/#postgresql-恢复机制与备份时间线)字节流发往备库 `walreceiver`，备库直接在数据页与索引页上重放物理变更[^standby][^rewind]。它无需在备库重新规划 SQL，开销低且覆盖全集群与系统目录；代价是绑定主版本和硬件架构，备库只读，无法只订阅部分表[^standby]。
- **逻辑复制**（logical replication）借由逻辑解码插件（默认 `pgoutput`）将 WAL 还原成按事务组织的逻辑行变更（`INSERT`/`UPDATE`/`DELETE`）[^logical]。它可按表筛选、跨主版本升级，并允许订阅端本地读写其他表；但 `UPDATE` 与 `DELETE` 需发布表提供**副本标识**（`REPLICA IDENTITY`，默认为主键，无主键需唯一索引或 `FULL` 整行旧值）定位目标行，内置机制不同步 DDL 与序列状态，多向写入亦可能产生主键或缺失行冲突[^pub]。

| 对比维度 | PostgreSQL 物理流式复制 | PostgreSQL 逻辑复制 |
| --- | --- | --- |
| 复制单元 | 整个集群（所有数据库、表、索引与目录） | 发布端声明的指定表集合 |
| 传输内容 | 物理页变更与事务状态 WAL 字节流 | 按事务顺序解码后的逻辑行变更 |
| 兼容与写权限 | 同主版本与架构；备库仅只读 | 可跨主版本；订阅端可写入本地其他表 |
| DDL 与序列 | 随系统目录页自动同步 | 需单独同步 DDL 与序列位置 |
| 高可用直切能力 | `pg_ctl promote` 可直接晋升为新主库 | 订阅端属独立集群，不可直接等价物理接管 |

:::note[复制槽与主库磁盘爆满风险]
主库维护**复制槽**（replication slot）后，会保留自所有槽位 `restart_lsn` 之后的 WAL 段。若消费端长期掉线或卡死，未清理的 WAL 会在 `pg_wal` 持续积累直至写满磁盘[^standby][^slot]。配置 `max_slot_wal_keep_size` 可在检查点时主动使超限滞后槽位失效（`wal_status = lost`）并回收旧段，以重建落后副本为代价保住主库[^slot]。
:::

### 多主复制：多活场景与写冲突消解

跨地域低延迟写入或离线协同会引入**多主复制**（multi-leader replication）：多个主库独立接受本地写请求，再异步向对端同步。只要两个主库在同步前并发改写同一行，就产生**写冲突**（write conflict）。常见消解策略各有明确代价：

1. **最后写入获胜**（Last-Write-Wins，LWW）：为写入附加物理时间戳并保留更大者。跨机房 NTP 偏移或回拨会让后发生的提交带上更小时间戳而被静默覆盖，造成数据丢失[^ddia]。
2. **保留兄弟版本并自定义合并**：基于因果版本向量识别并发冲突，把多个值一并保留，由写入钩子或读路径代码合并（如购物车商品求并集），前提是业务能容忍多版本暴露[^ddia]。
3. **无冲突复制数据类型**（Conflict-Free Replicated Data Type，CRDT）：利用数学半格合并（交换律、结合律与幂等律）保证状态型 CvRDT 或操作型 CmRDT 在乱序与重复投递下最终收敛一致，如 PN-Counter 与 OR-Set[^crdt]。但 CRDT 只能守住单对象收敛，无法跨行保证全局不变量（例如两座机房同时放行最后一单导致总库存跌破零）。

### 无主复制：Dynamo 仲裁、草率仲裁与反熵修复

Dynamo 风格**无主复制**（leaderless replication）不设固定主节点，客户端或协调者直接并发读写 $N$ 个副本节点[^dynamo]。设一次写需收到 $W$ 个节点确认，一次读需收集 $R$ 个节点返回，当配置满足**严格仲裁**（strict quorum）：

$$
W + R > N
$$

读写集合交集至少包含 $W + R - N \ge 1$ 个节点，因此在成员不变、节点不失忆前提下，每次读至少能碰到一份保存了最新已确认写入的副本[^dynamo]。常用配置在延迟与容错之间折中：以 $N=3$ 为例，$W=2, R=2$ 允许单节点失联；$W=3, R=1$ 读极快但任一副本离线即阻塞写；$W=1, R=3$ 写极快但读尾部延迟受制于最慢副本。

需注意，$W + R > N$ **并不自动提供线性化**（linearizability）：如果某次写仅在 1 台副本落盘后因未凑齐 $W=2$ 返回失败，那份已落盘的新值并未被撤销，后续读只要恰好采到它就会暴露「失败写入」；同样，并发写期间两次顺序读取可能因读修复尚未完成而先读到新值、后读回旧值[^ddia]。当分区导致偏好列表不足 $W$ 台节点可达时，Dynamo 允许退化为**草率仲裁**（sloppy quorum）与**提示移交**（hinted handoff），暂时把写入寄存在其他节点上换取高写可用性——这会暂时破坏交集保证，直到分区恢复并归还提示数据[^dynamo]。Dynamo 原论文用**向量时钟**比较同一对象的版本：能判断先后时丢弃旧版，互不支配的并发版本则交给应用合并。副本间还用 Merkle 树比较同一键范围的摘要，只向下比较有差异的子树；需要传输的工作量取决于差异分布[^dynamo]。

## 复制进度、同步边界与读一致性

回到开头 PostgreSQL 单主复制的矛盾：同一个事务提交，在主备之间究竟经过了哪些物理检查点？

### pg_stat_replication 的四个 LSN 阶段

在主库系统视图 `pg_stat_replication` 中，每个直连物理备库对应四个进度位置[^stats]。首列 `sent_lsn` 仅表示主库 `walsender` 发往网络套接字的字节偏移，不是备库收件回执；其余三列则是备库周期回报的进度（回传本身亦有往返延迟）[^stats]：

```mermaid title="提交记录在主备之间的四个 LSN" description="以同一条 COMMIT 记录的末尾为界。sent、write、flush 分别表示 WAL 已发送、已写入备库系统缓存、已在备库落盘。待 replay 也越过这条记录，新快照才能看见订单。"
flowchart TB
 sent["主库发送 WAL<br/>sent_lsn"]
 sent --> write["备库写入系统缓存<br/>write_lsn"]
 write --> flush["备库 WAL 落盘<br/>flush_lsn"]
 flush --> replay["恢复进程重放<br/>replay_lsn"]
 replay --> visible["新快照可见订单"]
 class sent actor
 class write,flush,replay state
 class visible result
```

设订单 42 的提交记录末尾在 `0/3004B78`。`write_lsn` 越过该位置，仅说明字节写入备库内核页缓存，掉电仍可能丢失；`flush_lsn` 越过该位置且开启 `fsync=on`，证明这笔事务已在备库持久化，宕机后可用于恢复，但此时只读 SQL 仍可能查不到它；只有 `replay_lsn` 也越过 `0/3004B78`，备库恢复进程才把页变更和事务提交位应用到位，此后**新开启的查询快照**才能看见订单 42[^stats][^standby]。这与我们在[《传输层》](/posts/networking/transport-tcp-udp-socket-quic/#tcp-的序号确认与重传)区分「TCP 收到 ACK」和「应用进程处理完数据」是同一层边界。

### 字节积压、延迟统计与热备查询冲突

排查延迟必须区分字节距离与时间延迟。`pg_wal_lsn_diff` 计算的是尚未追平的 WAL 字节差——1 MB 积压在空闲时毫秒级即可重放，若回放暂停则会永远停留；而 `write_lag`、`flush_lag`、`replay_lag` 度量近期刷出 WAL 到备库回传确认的往返耗时样本，空闲无写入时可能为 `NULL`[^stats]。

热备查询会与恢复过程发生冲突[^hotstandby]。发生清理冲突时，`hot_standby_feedback=on` 可以把备库仍需的旧版本水位告知主库，减少过早清理引发的查询取消，代价是长快照可能加重[主库表膨胀](/posts/database-internals/mvcc-snapshot-isolation-ssi/#vacuum空间膨胀与事务-id-回卷)。另一类冲突来自 DDL 的 ACCESS EXCLUSIVE 锁：反馈无法消除锁冲突。备库只能在允许的回放延迟内等待查询结束，或取消冲突查询以继续重放。`max_standby_streaming_delay` 约束处理已接收 WAL 的累计等待预算，之前的等待会压缩下一次冲突的可用时间[^repconf]。

### synchronous_commit 五档模式与 ANY / FIRST 备库选择

主库在答复客户端 `COMMIT` 成功之前必须等待哪一步，由 `synchronous_commit` 和 `synchronous_standby_names` 共同确定[^sync][^repconf]。下表假定 `fsync=on` 且列出的远端模式已配置满足数量要求的同步备库：

| 模式 | 主库答复成功前等待的边界 | 持久性与可见性承诺 |
| --- | --- | --- |
| `off` | 不等本地 WAL 刷盘，也不等备库 | 主库崩溃或掉电可能丢近期事务，但不破坏先写日志顺序 |
| `local` | 仅等待主库本地 WAL 落盘 | 主库单机可靠；主库毁损时备库可能缺末尾已确认事务 |
| `remote_write` | 主库本地落盘 + 同步备库 `write_lsn` 越过提交位 | 扛住备库进程崩溃，但主备同时掉电仍可能丢失备库页缓存 |
| `on`（默认） | 主库本地落盘 + 同步备库 `flush_lsn` 越过提交位 | 只要主备不共毁，已确认事务必在备库持久 WAL 中存在 |
| `remote_apply` | 主库本地落盘 + 同步备库 `replay_lsn` 越过提交位 | 提交返回瞬间，该同步备库随后开启的新快照即可读取结果 |

若保持 `synchronous_commit = on` 而将 `synchronous_standby_names` 留空，系统退化为「本地同步、备库全异步」。反之，一旦指定了同步备库数量却凑不齐在线节点，主库后续同步提交将**无限期挂起等待**，绝不会静默降级为异步提交[^sync][^repconf]。多备库下，`FIRST k (s1, s2, ...)` 按优先级列表锁定前 $k$ 个活跃备库（`sync_state = sync`），队首慢节点会直接拖慢主库；`ANY k (s1, s2, ...)` 则允许任意 $k$ 个备库应答即放行（`sync_state = quorum`），用容忍尾部慢备库换来切换时必须逐台核对各自真实 LSN 的步骤[^repconf][^failover]。

### 会话一致性保证：写后读、单调读与一致前缀读

在异步多副本读路径中，将请求随机轮询至备库会产生三类典型异常。Terry 等人在 Bayou 系统中总结了弱一致副本的会话保证契约[^bayou]：

| 会话保证 | 核心约束 | 无约束读备库时的典型违例 | PostgreSQL 备库工程解法 |
| --- | --- | --- | --- |
| **写后读**（Read-Your-Writes） | 同一会话写入提交后，后续读取必能见到该次更新 | 下单成功后刷新列表命中落后备库，订单凭空消失 | 写后取 `token = pg_current_wal_flush_lsn()` 与时间线；读备库等待 `replay_lsn >= token`，超时回源主库 |
| **单调读**（Monotonic Reads） | 会话观测到状态 $v_2$ 后，同一会话后续读取绝不倒退回 $v_1$ | 刷新两次分别打到不同备库，状态在已付和待付间横跳 | 会话上下文记录已见最高 LSN（或粘性路由同备库），要求目标备库 `replay_lsn >= session_lsn` |
| **一致前缀读**（Consistent Prefix Reads） | 若因果上 $A$ 先于 $B$，任何读者见到 $B$ 时必已可见 $A$ | 跨异步通道传播的问答出现「先见回答、不见问题」 | 单分片物理流天生保提交序；跨分片因果需显式版本依赖或归并到同一有序日志[^ddia] |

使用 PostgreSQL LSN 令牌检查读备库进度时需要注意两项边界：第一，`pg_current_wal_flush_lsn()` 在主库完成本地同步提交后采样，是本次提交位置的保守上界（异步提交还可能尚未刷盘），可能高于你自己的提交记录，等待备库需带时间线校验与极短超时预算（如 50ms 后兜底回主库），否则慢备库会反噬接口延迟[^admin]；第二，即使备库在后台追平越过了 `token`，**已经打开的 `REPEATABLE READ` 或 `SERIALIZABLE` 事务快照绝不会自动推进**，仍停留在最初获取快照时的可见边界上（参见[《快照结构与元组可见性判定》](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)）[^snap]。

## 故障切换、时间线对齐与脑裂围栏

主库突发故障时，高可用切换不只是一条 `promote` 命令，还涉及丢失边界核算、历史对齐和写入权唯一性证明。

### RPO、RTO、脑裂分叉与时间线对齐

工程评审常常混淆「没来得及回放」与「数据丢失」：

- **恢复工作量（只拉长 RTO，RPO = 0）**：主库断联瞬间，最高备库上的 `flush_lsn` 已经覆盖最后已确认事务，仅仅是 `replay_lsn < flush_lsn`。新主提升前必须把这段备库本地持久化的 WAL 重放完毕才可接管读写，它拉长服务恢复耗时（RTO），但未失去任何已确认订单[^standby][^failover]。
- **恢复时可能丢失的已确认写入**：假设旧主存储毁损，提升时能取得的备库 WAL 和归档均未覆盖某次已确认提交，该订单就无法靠这些数据恢复。两处 `flush_lsn` 的差值只表示字节距离，其中可能包含未提交数据和后台活动；判断实际损失仍须核对提交边界、归档和提升的时间线[^standby][^failover]。

若以故障出现至业务重新可写为计时区间，且检测、隔离与选举、追平、切流依次进行，则实际恢复耗时 $T_{\text{recovery}} = T_{\text{detect}} + T_{\text{fence \& elect}} + T_{\text{replay}} + T_{\text{route}}$；有阶段重叠时应按关键路径计时。将实测耗时与目标 RTO 对照。降低检测阈值可以缩短响应，也会增加短暂停顿触发误切换的机会。

假设主库 P 因交换机隔离与备库 S1、S2 失联，但部分应用长连接依然能把订单发往 P。如果管控面此时直接提升 S1，集群里就会出现双主并行接受相互冲突写入的**脑裂**（split-brain）事故[^failover]。

PostgreSQL 用**时间线**（timeline）标定历史分叉[^rewind]。初始集群运行在时间线 `1`（WAL 文件前 8 位为 `00000001`）；备库 S1 晋升为新主后，会开启时间线 `2` 并生成记录分叉 LSN 的 `00000002.history` 文件[^standby]。如果孤立旧主 P 在断联后多写了哪怕一笔本地事务，网络恢复后绝不能直接挂回 S1 充当备库，必须先清理或导出分叉数据，再按条件二选一重新对齐：

1. **增量回滚重对齐（`pg_rewind`）**：从两台机器最近共同分叉点前的检查点开始扫描 WAL，找出旧主分叉后改写过的所有数据页并从新主拉取覆盖，随后重放新时间线 WAL[^rewind]。`pg_rewind` 要求旧主已干净关停（或先走完单机崩溃恢复），集群提前开启了 `wal_log_hints = on` 或 `data_checksums`（确保提示位修改也写全页日志，不漏页），且分叉点检查点之后的必需历史 WAL 尚未被回收[^rewind]。
2. **全量重建（`pg_basebackup`）**：不满足上述任意条件时，只能删除旧主目录重新拉取基础备份[^rewind]。

### 围栏令牌与租约时钟漂移陷阱

必须强调，PostgreSQL 同步复制（`synchronous_standby_names`）不负责选主，也不禁止孤立主库继续写入[^failover]。选谁接任并隔离旧主，完全依赖外部控制面。若控制面仅使用基于物理墙上时钟的**领导者租约**（leader lease）——规定主库拿到 10 秒租约、超时自动失权——仍可能在进程长停顿下破防[^fencing]：假设节点 A 在租约第 2 秒判定未过期，随即被虚拟机迁移或内存交换冻结 12 秒；管控面于第 10 秒安全把新租约授予节点 B；节点 A 苏醒后不重新查表（或者因机器间 NTP 跳变时钟倒退）直接向下游存储或共享磁盘发出旧写请求，照样制造出双主交错写入。

:::warning[时钟租约不等于隔离旧主]
只撤掉负载均衡器入口或指望旧主主动退位，拦不住已在途的连接与苏醒后的僵尸进程。安全切换必须把拦截点下沉到**真正保存状态或转发写入的生效边界**：要么用硬件 STONITH 断电/切断存储挂载，要么在写入协议中使用单调递增的**围栏令牌**[^failover][^fencing]。
:::

**围栏令牌**（fencing token）将脆弱的时间判断替换成**单调递增整型代次检验**[^fencing]：协调器每次选出新主都分配严格更大的 `epoch`（如 1 升为 2），并将令牌随每一次存储写或代理请求下发。存储节点或数据库网关在本地持久化自己见过的最大令牌 `highest_epoch`，任何携带 `req.epoch < highest_epoch` 的迟到写请求都在目标端被强硬拒收[^fencing]。至此，物理时钟漂移或进程长停顿不再破坏数据安全。

## Raft 共识状态机与日志安全性

为了高可靠地产生唯一合法主节点和严格递增的围栏代次，高可用协调器（例如支撑 Patroni 的 etcd）及原生分布式存储普遍采用 Raft **共识算法**（consensus）[^raft][^patroni]。

### 角色状态机、法定人数交集与选举限制

一个 $N = 2f + 1$ 节点的 Raft 集群最多容忍 $f$ 台节点故障。任意时刻，每个节点处于三种角色之一，并维护单调递增的**任期**（term）编号[^raft]：

```mermaid title="Raft 节点角色转换与任期推进" description="节点初始为跟随者；若在选举超时时间内未收到有效心跳则自增任期转入候选者并发起投票。候选者获本任期多数票后成为领导者；收到本任期领导者的有效心跳则回到跟随者。候选者和领导者遇到更高任期也会退回跟随者。"
stateDiagram-v2
  [*] --> Follower: 启动
  Follower --> Candidate: 超时，任期加一
  Candidate --> Candidate: 再超时，任期加一
  Candidate --> Leader: 获多数票
  Candidate --> Follower: 有效心跳或更高任期
  Leader --> Follower: 发现更高任期
```

协议核心围绕两个 RPC 运转：`Candidate` 群发 `RequestVote`（携带 `term`、`candidateId` 以及末端日志坐标 `(lastLogIndex, lastLogTerm)`）；`Leader` 群发 `AppendEntries`（空包充当心跳抑制选举，非空包携带前序检查点 `(prevLogIndex, prevLogTerm)` 与 `leaderCommit`）[^raft]。利用**随机化选举超时**（如 150ms–300ms），集群能快速打破选票平分，通常由先超时的少数候选者一轮拿齐多数票。

Raft 的安全性由三条紧密咬合的不变量保障[^raft]：

1. **选举安全性**：每位节点在同一 `term` 内最多把持久化选票（`votedFor`）投给一名候选者。两个合法多数派 $Q_1, Q_2$ 的节点数均满足 $\lvert Q_i \rvert \ge f + 1$，因此交集规模必然满足：
   $$
   \lvert Q_1 \cap Q_2 \rvert = \lvert Q_1 \rvert + \lvert Q_2 \rvert - \lvert Q_1 \cup Q_2 \rvert \ge 2(f + 1) - (2f + 1) = 1
   $$
   公共投票者在同一任期内不可能投给两个候选者，所以每个任期至多选出一名领导者。
2. **日志匹配性质**：领导者在单个任期、单个索引位置最多生成一条记录；`AppendEntries` 强制核对前驱 `(prevLogIndex, prevLogTerm)`，不匹配即拒绝追加并由领导者回退重试，直至用领导者日志覆盖跟随者的冲突后缀，保证相同 `(index, term)` 处的前缀完全一致。
3. **选举限制**：投票节点在 `RequestVote` 时检查候选者日志是否**至少与自己一样新**：
   $$
   (\text{candLastTerm} > \text{voterLastTerm}) \lor (\text{candLastTerm} = \text{voterLastTerm} \land \text{candLastIndex} \ge \text{voterLastIndex})
   $$
   因为已提交条目存在于至少一个多数派，新主拿到的另一个多数派必有交集节点，从而拦下日志更旧的候选者。

### Figure 8 安全性陷阱：为什么不能直接统计旧任期副本数提交

**即使旧任期条目此刻已复制到绝大多数节点，领导者也不能仅靠数副本数直接提交**。Raft 论文 Figure 8 用 5 节点（S1–S5）给出了反例[^raft]：

1. **任期 2**：S1 追加 `(idx=2, term=2)` 并仅复制到 S2 后崩溃。
2. **任期 3**：S5 从 S3、S4、S5 获票当选，追加 `(idx=2, term=3)` 未及复制即崩溃。
3. **任期 4**：S1 重启并从 S1–S4 获选上台，把旧日志 `(idx=2, term=2)` 复制给 S3——此时 `(idx=2, term=2)` **已落在 3/5 多数派（S1、S2、S3）上**。
4. **若直接提交**：假如 S1 凭「3/5 副本」就将其标为已提交并在未复制任期 4 条目时崩溃，苏醒的 S5 凭借 `lastLogTerm = 3 > 2` 仍能拿下 S2–S5 四票当选任期 5 领导者，覆写 S2、S3 上那条被误判已提交的 `(idx=2, term=2)`！
5. **正确提交规则**：领导者**只能通过多数派直接提交自己当前任期（`currentTerm`）生成的条目**，旧任期前缀只能随当前任期条目一并复制而**间接提交**[^raft]。任期 4 中 S1 一旦先把一条任期 4 条目（如空屏障 `no-op`）复制到 S1–S3，三者最高任期立即升至 `4`，S5 就再也拿不到多数票。

:::tip[为什么新任 Raft 领导者上任后会写一条空操作]
新领导者刚当选时并不知道前任遗留日志的提交边界。立即追加并向多数派提交一条 `no-op` 记录，既利用间接提交规则推进前任安全前缀，又同步确立新的围栏代次屏障[^raft]。
:::

### 成员变更、日志压缩与如何管住 PostgreSQL 主库

扩缩容修改集群成员配置时，直接异步切换配置会让新旧两套多数派同时各自成立造成双主；Raft 通过双阶段**联合共识**（$C_{\text{old,new}}$）或每次只增减 1 个节点的**单步成员变更**确保新旧配置下的任意多数派必有交集[^raft]。为了防止日志无限增长，节点定期生成状态机快照并截断旧日志，对大幅落后的跟随者则由领导者直接发送 `InstallSnapshot` RPC 对齐快照[^raft]。

在 PostgreSQL 高可用架构（如 Patroni + etcd）中，Raft 并不直接复制海量业务堆页——它只负责在极小的集群控制面上维护主节点租约、单调任期代次与各节点报告的最新 LSN，业务数据仍走 PostgreSQL 原生 WAL 流式复制；一旦触发切换，控制面代理基于 Raft 共识选出合格备库、用硬件看门狗或围栏拦截旧主，并在必要时触发 `pg_rewind` 收敛时间线[^patroni][^failover]。

## 实验：PG 回放暂停与 Raft 围栏模拟

本节通过两组对照实验验证上述结论：第一组直接控制 PostgreSQL 18 物理备库的回放指针，区分 `flush_lsn` 与 `replay_lsn`，并给出时间线分叉 `pg_rewind` 延伸练习；第二组运行 Python 模拟器验证 Raft 少数派阻塞、多数派推进围栏代次及拦截孤立旧主写请求。

### 实验一：PostgreSQL 18 物理备库暂停回放与时间线练习

在提供 PostgreSQL 18 服务端工具的 Unix 环境中，用普通账号在同一个 shell 中创建两个临时实例。它们共享由 `mktemp` 创建的私有套接字目录，用不同端口号区分。若默认临时目录导致套接字路径超长，先将 `TMPDIR` 指向路径较短且可写的目录[^rewind]。

```bash
set -eu
lab=$(mktemp -d)
cleanup() {
  result=$?
  trap - EXIT
  for instance in s p; do
    if [ -f "$lab/$instance/postmaster.pid" ]; then
      pg_ctl -D "$lab/$instance" -m fast -w stop || result=1
    fi
  done
  printf 'Lab files and logs: %s\n' "$lab"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

export PGHOST="$lab" PGUSER=labuser PGDATABASE=postgres
initdb -D "$lab/p" -U "$PGUSER" -A trust >/dev/null
printf "listen_addresses=''\nunix_socket_directories='%s'\nport=55431\nwal_log_hints=on\nwal_keep_size=128MB\n" "$lab" >> "$lab/p/postgresql.conf"
pg_ctl -D "$lab/p" -l "$lab/p.log" -w start

p() { psql -XAt -v ON_ERROR_STOP=1 -p 55431 "$@"; }
s() { psql -XAt -v ON_ERROR_STOP=1 -p 55432 "$@"; }

p -c 'CREATE TABLE receipt (id int PRIMARY KEY)'
pg_basebackup -h "$lab" -p 55431 -U "$PGUSER" -D "$lab/s" -R -X stream --checkpoint=fast
pg_ctl -D "$lab/s" -o '-p 55432' -l "$lab/s.log" -w start

p -c 'SELECT version()'; p -c 'SHOW synchronous_commit'; p -c 'SHOW synchronous_standby_names'
s -c 'SELECT pg_is_in_recovery()'
```

接着暂停备库回放（插入 `id=0` 唤醒恢复进程进入 `paused` 态并轮询确认），在主库插入订单 `42` 后观察备库接收位置、回放位置和可见性差异[^admin]：

```bash
wait_s() {
  for i in $(seq 1 30); do
    [ "$(s -c "$1")" = t ] && return 0
    sleep 1
  done
  return 1
}

s -c 'SELECT pg_wal_replay_pause()'
p -c 'INSERT INTO receipt VALUES (0)'  # Wake replay so standby transitions into paused state.
wait_s "SELECT pg_get_wal_replay_pause_state() = 'paused'"

p -c 'INSERT INTO receipt VALUES (42)'
target=$(p -c 'SELECT pg_current_wal_flush_lsn()')
wait_s "SELECT pg_last_wal_receive_lsn() >= '$target'::pg_lsn"

p -c 'SELECT sync_state,sent_lsn,write_lsn,flush_lsn,replay_lsn FROM pg_stat_replication'
s -c "SELECT pg_last_wal_receive_lsn(),pg_last_wal_replay_lsn(),'$target'::pg_lsn"
s -c 'SELECT count(*) FROM receipt WHERE id=42'

s -c 'SELECT pg_wal_replay_resume()'
wait_s "SELECT pg_last_wal_replay_lsn() >= '$target'::pg_lsn"
s -c 'SELECT count(*) FROM receipt WHERE id=42'
```

PostgreSQL 18.6 的实验使用默认的 `synchronous_commit = on` 和空同步列表，`sync_state` 显示 `async`。插入订单 `42` 后，主库刷盘位置与备库接收位置都到达目标 LSN。备库暂停回放时，`replay_lsn` 仍小于目标，查询订单 `42` 的计数为 `0`。恢复回放并达到目标后，计数变为 `1`。复现时应比较位置的先后关系。主库视图可能比直接查询备库的函数更晚反映变化[^admin]。

下面的时间线分叉练习接续同一私有主备环境。前面的建库命令在基础备份前就设置了 `wal_log_hints=on` 和 `wal_keep_size=128MB`，后者为这个小实验保留分叉前最近共同检查点之后的 WAL。生产所需保留量取决于写入速率与断联时长；缺段时须从可用归档取回，或重新制作基础备份[^rewind]。

```bash
# The old primary must retain WAL back to the last common checkpoint.
s -c 'SELECT pg_promote()'
s -c 'INSERT INTO receipt VALUES (99)'
s -c 'CHECKPOINT'  # Publish the promoted timeline in pg_control.
new_lsn=$(s -c 'SELECT pg_current_wal_flush_lsn()')
p -c 'INSERT INTO receipt VALUES (999)'             # Divergent write on isolated old primary.
pg_ctl -D "$lab/p" -m fast -w stop
# -R writes standby.signal and records the new upstream in postgresql.auto.conf.
pg_rewind -R --target-pgdata="$lab/p" --source-server="host=$lab port=55432 user=$PGUSER dbname=postgres"
pg_ctl -D "$lab/p" -o '-p 55431' -l "$lab/p_rewound.log" -w start || { tail -n 30 "$lab/p_rewound.log" >&2; exit 1; }
for i in $(seq 1 30); do
  [ "$(p -c "SELECT pg_last_wal_replay_lsn() >= '$new_lsn'::pg_lsn")" = t ] && break
  sleep 1
done
[ "$(p -c "SELECT pg_last_wal_replay_lsn() >= '$new_lsn'::pg_lsn")" = t ] || exit 1
p -c 'SELECT pg_is_in_recovery(), count(*) FILTER (WHERE id=99) AS new_ok, count(*) FILTER (WHERE id=999) AS diverged FROM receipt'
```

### 实验二：Python Raft 选举、脑裂阻塞与存储围栏拦截模拟

下面使用只使用 Python 标准库的脚本模拟 3 节点 Raft 组与强制校验单调 `epoch` 的 `StorageNode`，按顺序验证：正常选主提交、`N1` 被隔离在少数派无法推进提交、多数派选出 `N2` 并用空操作推高存储围栏代次、旧主 `N1` 携带旧令牌写入被存储当场拒绝，以及分区愈合后 `N1` 退回跟随者并截断未提交日志。

```python title="sim_post9_raft_fencing.py"
from dataclasses import dataclass, field


@dataclass
class LogEntry:
    term: int
    index: int
    cmd: str


@dataclass
class StorageNode:
    highest_epoch: int = 0
    kv: dict[str, str] = field(default_factory=dict)

    def write(self, epoch: int, key: str, value: str) -> tuple[bool, str]:
        if epoch < self.highest_epoch:
            return False, f"REJECTED stale epoch={epoch} < current={self.highest_epoch}"
        self.highest_epoch = epoch
        self.kv[key] = value
        return True, f"ACCEPTED epoch={epoch} {key}={value}"


@dataclass
class RaftNode:
    node_id: str
    role: str = "follower"
    current_term: int = 0
    voted_for: str | None = None
    log: list[LogEntry] = field(default_factory=list)
    commit_index: int = 0

    def last_log_key(self) -> tuple[int, int]:
        if not self.log:
            return (0, 0)
        last = self.log[-1]
        return (last.term, last.index)

    def step_down(self, term: int) -> None:
        if term > self.current_term:
            self.current_term = term
            self.role = "follower"
            self.voted_for = None

    def handle_request_vote(self, term: int, cand_id: str, cand_last: tuple[int, int]) -> bool:
        if term < self.current_term:
            return False
        self.step_down(term)
        up_to_date = cand_last >= self.last_log_key()
        if (self.voted_for is None or self.voted_for == cand_id) and up_to_date:
            self.voted_for = cand_id
            return True
        return False

    def handle_append_entries(
        self, term: int, prev_index: int, prev_term: int, entries: list[LogEntry], leader_commit: int
    ) -> bool:
        if term < self.current_term:
            return False
        self.step_down(term)
        if self.role == "candidate":
            self.role = "follower"  # Keep the vote already cast in this term.
        if prev_index > 0:
            if prev_index > len(self.log) or self.log[prev_index - 1].term != prev_term:
                return False
        idx = prev_index
        for entry in entries:
            if idx < len(self.log):
                if self.log[idx].term != entry.term:
                    self.log = self.log[:idx]
                    self.log.append(entry)
            else:
                self.log.append(entry)
            idx += 1
        if leader_commit > self.commit_index:
            self.commit_index = max(self.commit_index, min(leader_commit, idx))
        return True


def elect(candidate: RaftNode, reachable: list[RaftNode], cluster_size: int) -> bool:
    candidate.current_term += 1
    candidate.role = "candidate"
    candidate.voted_for = candidate.node_id
    votes = 1
    for peer in reachable:
        if peer.node_id != candidate.node_id:
            if peer.handle_request_vote(candidate.current_term, candidate.node_id, candidate.last_log_key()):
                votes += 1
    if votes >= cluster_size // 2 + 1:
        candidate.role = "leader"
        return True
    candidate.role = "follower"
    return False


def replicate_and_commit(leader: RaftNode, reachable: list[RaftNode], cluster_size: int, cmd: str) -> bool:
    entry = LogEntry(term=leader.current_term, index=len(leader.log) + 1, cmd=cmd)
    leader.log.append(entry)
    acks = 1
    for peer in reachable:
        if peer.node_id == leader.node_id:
            continue
        prev_idx = entry.index - 1
        prev_term = leader.log[prev_idx - 1].term if prev_idx > 0 else 0
        if not peer.handle_append_entries(leader.current_term, prev_idx, prev_term, [entry], leader.commit_index):
            peer.handle_append_entries(leader.current_term, 0, 0, list(leader.log), leader.commit_index)
        if len(peer.log) >= entry.index and peer.log[entry.index - 1] == entry:
            acks += 1
    # Raft safety: commit only when a current-term entry reaches a majority.
    if acks >= cluster_size // 2 + 1 and entry.term == leader.current_term:
        leader.commit_index = entry.index
        return True
    return False


# A heartbeat matches only the prefix ending at prev_index.
candidate = RaftNode("C", role="candidate", current_term=3, voted_for="C")
assert candidate.handle_append_entries(3, 0, 0, [], 0)
assert candidate.role == "follower" and candidate.voted_for == "C"
follower = RaftNode("F", current_term=3, commit_index=1,
                    log=[LogEntry(2, 1, "shared"), LogEntry(2, 2, "old suffix")])
assert follower.handle_append_entries(3, 1, 2, [], 2)
assert follower.commit_index == 1

nodes = {name: RaftNode(name) for name in ("N1", "N2", "N3")}
storage = StorageNode()

# 1. Term 1: N1 elected with majority {N1, N2, N3}.
assert elect(nodes["N1"], list(nodes.values()), 3)
assert replicate_and_commit(nodes["N1"], list(nodes.values()), 3, "order:42=paid")
ok, msg = storage.write(nodes["N1"].current_term, "order:42", "paid")
assert ok
print("phase1:", nodes["N1"].role, "term=", nodes["N1"].current_term, "commit=", nodes["N1"].commit_index, msg)

# 2. Partition isolates N1: {N1} vs {N2, N3}.
committed_on_minority = replicate_and_commit(nodes["N1"], [nodes["N1"]], 3, "order:43=stale")
assert not committed_on_minority and nodes["N1"].commit_index == 1
print("phase2_old_leader_minority:", "committed=", committed_on_minority, "commit_idx=", nodes["N1"].commit_index)

# 3. Majority {N2, N3} elects N2 in term 2, commits a no-op barrier, and seals storage epoch=2.
assert elect(nodes["N2"], [nodes["N2"], nodes["N3"]], 3)
assert replicate_and_commit(nodes["N2"], [nodes["N2"], nodes["N3"]], 3, "noop:fence=2")
ok_fence, msg_fence = storage.write(nodes["N2"].current_term, "_fence", "N2")
assert ok_fence
assert replicate_and_commit(nodes["N2"], [nodes["N2"], nodes["N3"]], 3, "order:44=shipped")
ok, msg = storage.write(nodes["N2"].current_term, "order:44", "shipped")
assert ok
print("phase3_new_leader:", nodes["N2"].node_id, "term=", nodes["N2"].current_term, "commit=", nodes["N2"].commit_index, msg)

# 4. Zombie old leader N1 attempts direct write with stale epoch=1.
ok, msg = storage.write(nodes["N1"].current_term, "order:43", "zombie")
assert not ok
print("phase4_fencing_check:", msg)

# 5. Partition heals: N1 steps down, truncates uncommitted order:43, catches up to N2.
assert nodes["N1"].handle_append_entries(nodes["N2"].current_term, 0, 0, list(nodes["N2"].log), nodes["N2"].commit_index)
assert nodes["N1"].role == "follower" and nodes["N1"].current_term == 2
assert [e.cmd for e in nodes["N1"].log] == ["order:42=paid", "noop:fence=2", "order:44=shipped"]
print("phase5_healed:", "N1_role=", nodes["N1"].role, "N1_log=", [e.cmd for e in nodes["N1"].log])
```

下面是一组运行结果，展示分区前后的提交进度和围栏代次。

```text
phase1: leader term= 1 commit= 1 ACCEPTED epoch=1 order:42=paid
phase2_old_leader_minority: committed= False commit_idx= 1
phase3_new_leader: N2 term= 2 commit= 3 ACCEPTED epoch=2 order:44=shipped
phase4_fencing_check: REJECTED stale epoch=1 < current=2
phase5_healed: N1_role= follower N1_log= ['order:42=paid', 'noop:fence=2', 'order:44=shipped']
```

该模型把并发网络通信简化为同步调用，未展开快照压缩与崩溃磁盘重放；但它准确证明了控制面与存储面的职责切分：共识阻止了少数派推进提交，存储端的单调 `epoch` 检验则拦下了孤立旧主的僵尸写入。如果后续业务看板还要异步消费逻辑变更来更新日汇总，则需进一步按[投影的消费水位与幂等逻辑](/posts/database-internals/denormalization-query-oriented-modeling/#cqrsoutbox-与变更日志投影)衡量延迟。

## 总结

- 单主复制把写序集中在唯一主库：物理流复制传递集群页变更且可晋升接管，逻辑复制输出表级行变更但需处理 `REPLICA IDENTITY` 与冲突。多主面临异步写入冲突与 LWW 时钟丢数，无主复制的 $W+R>N$ 只在无草率仲裁与无并发失步时覆盖最新副本，仍须读修复与 Merkle 反熵兜底。
- `sent_lsn`、`write_lsn`、`flush_lsn`、`replay_lsn` 刻画发送、页缓存、备库 WAL 落盘与应用四道边界；`synchronous_commit` 决定主库放行点，热备长查询则需在中断查询、延迟积压与 `hot_standby_feedback` 主库膨胀之间权衡。
- 写后读与单调读可在读请求上校验 WAL LSN 令牌与同时间线回放进度，但已打开的可重复读事务快照不会随之自动刷新。
- 备库已刷盘未回放的 WAL 只计入 RTO，当所有可用恢复来源都缺少某笔确认提交时，提升后的状态才缺少该笔订单；时间线分叉需满足 `pg_rewind` 前提或重做备份，而防止旧主脑裂写入必须靠 STONITH 或下游验证的递增围栏令牌。
- Raft 依赖任期递增、多数派交集、选举限制与「仅用当前任期条目间接推进旧任期提交」保证日志安全；在本章讨论的外部共识服务方案中，主库选举与围栏代次由控制服务协调，数据库实例之间继续用 WAL 同步数据页。

下一篇[《数据库内核（十）：分区、分片重平衡与分布式事务》](/posts/database-internals/partitioning-sharding-distributed-txn/#单库分区裁剪与跨节点分片边界)跨出单分片边界，讨论如何将数据拆到多组主库上、如何无丢写地迁移范围所有权，以及跨片原子提交与长活补偿的代价。

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版第 5、9 章）——系统梳理单主/多主/无主复制反例与线性化、全序广播和共识的等价关系
- Diego Ongaro，[Consensus: Bridging Theory and Practice（博士论文）](https://web.stanford.edu/~ouster/cgi-bin/papers/OngaroPhD.pdf)——详述单步成员变更、线性化只读优化（`ReadIndex`）与客户端幂等会话
- [Jepsen 一致性模型与实测分析报告](https://jepsen.io/consistency)——查看分布式数据库在网络分区、时钟漂移与陈旧读取下的真实故障复盘

[^standby]: [PostgreSQL 18: Log-Shipping Standby Servers](https://www.postgresql.org/docs/18/warm-standby.html)——说明物理 WAL 流式复制、二进制兼容条件、热备限制与非选主边界。
[^logical]: [PostgreSQL 18: Logical Replication](https://www.postgresql.org/docs/18/logical-replication.html)、[Output Plugins](https://www.postgresql.org/docs/18/logicaldecoding-output-plugin.html) 与 [Restrictions](https://www.postgresql.org/docs/18/logical-replication-restrictions.html)——说明 `pgoutput` 行级复制、DDL/序列限制与同步约束。
[^pub]: [PostgreSQL 18: Publication](https://www.postgresql.org/docs/18/logical-replication-publication.html) 与 [Conflicts](https://www.postgresql.org/docs/18/logical-replication-conflicts.html)——定义 `REPLICA IDENTITY` 约束与订阅端写冲突。
[^slot]: [PostgreSQL 18: `max_slot_wal_keep_size`](https://www.postgresql.org/docs/18/runtime-config-replication.html#GUC-MAX-SLOT-WAL-KEEP-SIZE)——定义复制槽对主库 `pg_wal` 保留上限及超限失效机制。
[^ddia]: [Martin Kleppmann，《Designing Data-Intensive Applications》第一版第 5 章](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch05.html)——解释时钟 LWW 丢数、$W+R>N$ 下的非线性化读异常与一致前缀因果约束。
[^crdt]: [Marc Shapiro 等: Convergent and Commutative Replicated Data Types (INRIA RR-7506)](https://inria.hal.science/inria-00555588v1/document)——形式化定义 CRDT 半格合并与交换结合幂等收敛。
[^dynamo]: DeCandia 等，[Dynamo: Amazon’s Highly Available Key-value Store](https://assets.amazon.science/ac/1d/eb50c4064c538c8ac440ce6a1d91/dynamo-amazons-highly-available-key-value-store.pdf)，§4.4–4.7 分别说明向量时钟、读写协调、提示移交和 Merkle 树反熵。
[^stats]: [PostgreSQL 18: `pg_stat_replication`](https://www.postgresql.org/docs/18/monitoring-stats.html#MONITORING-PG-STAT-REPLICATION-VIEW)——定义四个 LSN 位置与滞后时间统计含义。
[^sync]: [PostgreSQL 18: `synchronous_commit`](https://www.postgresql.org/docs/18/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)——列出五档提交模式对应的持久化与可见性保证。
[^repconf]: [PostgreSQL 18: Replication Settings](https://www.postgresql.org/docs/18/runtime-config-replication.html#GUC-SYNCHRONOUS-STANDBY-NAMES)——定义 `FIRST k` / `ANY k` 语法、无同步备库等待行为及热备延迟参数。
[^hotstandby]: [PostgreSQL 18: Hot Standby](https://www.postgresql.org/docs/18/hot-standby.html)——阐述热备查询与清理 WAL 的冲突裁决及 `hot_standby_feedback` 膨胀代价。
[^bayou]: [Douglas B. Terry 等: Session Guarantees for Weakly Consistent Replicated Data (PDIS 1994)](http://www.cs.utexas.edu/~lorenzo/corsi/cs380d/papers/SessionGuaranteesBayou.pdf)——定义写后读、单调读与一致前缀读保证。
[^admin]: [PostgreSQL 18: Administration Functions](https://www.postgresql.org/docs/18/functions-admin.html)——定义 LSN 查询函数与 `pg_wal_replay_pause()` / `resume()`。
[^snap]: [PostgreSQL 18: Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)——说明各隔离级别下的事务与语句快照获取边界。
[^failover]: [PostgreSQL 18: Failover](https://www.postgresql.org/docs/18/warm-standby-failover.html)——说明故障切换原则、复制非选主协议边界及外部 STONITH/围栏要求。
[^rewind]: [PostgreSQL 18: `pg_rewind`](https://www.postgresql.org/docs/18/app-pgrewind.html) 与 [`pg_basebackup`](https://www.postgresql.org/docs/18/app-pgbasebackup.html)——说明时间线对齐前提及基础备份 `-R` 参数。
[^fencing]: [Martin Kleppmann: How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)——论证物理时钟租约失效原因与存储端单调 fencing token 检验。
[^raft]: [Diego Ongaro & John Ousterhout: In Search of an Understandable Consensus Algorithm (Raft)](https://raft.github.io/raft.pdf)——§5.2–5.4 阐述任期、选举限制与 Figure 8 反例，§6–7 说明成员变更与快照压缩。
[^patroni]: [Patroni Documentation](https://patroni.readthedocs.io/)——展示结合 etcd/Consul 共识租约、看门狗隔离与 `pg_rewind` 管理 PostgreSQL 主库的工程模式。
