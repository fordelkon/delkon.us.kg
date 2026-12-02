---
title: "数据库内核（九）：复制延迟、高可用切换与共识"
description: "从备库暂时读不到新订单出发，解释复制进度、会话一致性、高可用切换和 Raft 选举。"
publishDate: "2027-01-15T12:00:00+08:00"
tags: ["database", "rust"]
---

用户刚下单，主库答复提交成功；订单列表页转向只读备库查询，却一时读不到这笔订单。值班同事说「备库已经收到这段日志」，用户却坚持「我确实没看见」。两人说得都对：传输、刷盘与应用处于同一条复制链路的不同位置。

[预写日志](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)解释主库答复成功前在本地保存了什么。到了多副本系统，还要确定备库把日志处理到哪一步，才能在读请求中看到这笔订单。以同一个分片的副本为范围，下面沿日志看读写确认、故障切换和新主选举。下一篇再讨论[如何在多个分片之间路由请求](/posts/database-internals/partitioning-sharding-distributed-txn/#单库分区裁剪与跨节点分片边界)。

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

:::note[复制槽风险、目录膨胀与 PG 17/18 故障切换保护]
主库维护**复制槽**（replication slot）后，会保留自所有槽位 `restart_lsn` 之后的 WAL 段；若消费端长期掉线或卡死，未清理的 WAL 会在 `pg_wal` 持续积累直至写满磁盘[^standby][^slot]。配置 `max_slot_wal_keep_size` 可在检查点时主动使超限滞后槽位失效（`wal_status = lost`）[^slot]；PostgreSQL 18 还新增 `idle_replication_slot_timeout`（默认 `0` 禁用，单位秒），在检查点核对 `inactive_since` 并自动使长期闲置的槽位失效（`invalidation_reason = 'idle_timeout'`）[^pg18slot]。此外，逻辑复制槽还会在 `pg_replication_slots.catalog_xmin` 上钉住历史系统目录版本以便解码旧 WAL——哪怕业务表几乎无写入，停滞的逻辑槽也会阻碍 `VACUUM` 清理系统目录死元组并推高事务 ID 回卷风险[^logical][^slot]。

PostgreSQL 17 之前，逻辑槽只存在于主库，物理备库晋升后下游逻辑订阅会因丢失槽位进度而被迫重做同步。PostgreSQL 17/18 的**故障切换槽**（failover slot）通过三项配置协同打通断点[^failoverslots][^repconf]：在订阅或逻辑槽声明 `failover = true`，在备库开启 `sync_replication_slots = on`（配合 `primary_slot_name` 与 `hot_standby_feedback = on`）由 `slotsync` 后台同步槽位，并在主库配置 `synchronized_standby_slots` 强制逻辑 `walsender` 等待指定物理备库槽位先收齐并刷盘对应 WAL，确保晋升后的新主绝不落后于逻辑订阅端已消费的位置。
:::

### 多主复制：多活场景与写冲突消解

跨地域低延迟写入或离线协同会引入**多主复制**（multi-leader replication）：多个主库独立接受本地写请求，再异步向对端同步。只要两个主库在同步前并发改写同一行，就产生**写冲突**（write conflict）。常见消解策略各有明确代价：

1. **最后写入获胜**（Last-Write-Wins，LWW）：为写入附加物理时间戳并保留更大者。跨机房 NTP 偏移或回拨会让后发生的提交带上更小时间戳而被静默覆盖，造成数据丢失[^ddia]。
2. **保留兄弟版本并自定义合并**：基于因果版本向量识别并发冲突，把多个并发写入产生的**兄弟版本**（siblings）一并保留，由写入钩子或读路径代码合并（如购物车商品求并集），前提是业务能容忍多版本暴露[^ddia]。
3. **无冲突复制数据类型**（Conflict-Free Replicated Data Type，CRDT）：按同步载体分为两类——基于状态的**收敛型复制数据类型**（state-based CvRDT）将状态组织为偏序集上的**合并半格**（join-semilattice），`merge` 运算同时满足交换律、结合律与幂等律，仅靠全量状态合并即可容忍乱序与重复投递；基于操作的**可交换复制数据类型**（operation-based CmRDT）则直接广播并发满足交换律的更新操作（不经半格合并），要求底层传输提供因果有序且不重复的投递（或对操作额外去重幂等化），否则重复执行非幂等增量操作就会破坏收敛[^crdt]。PN-Counter 与 OR-Set 都能保证单对象最终一致，但 CRDT 无法跨行守住全局不变量（例如两座机房同时放行最后一单导致总库存跌破零）。

### 无主复制：Dynamo 仲裁、草率仲裁与反熵修复

Dynamo 风格**无主复制**（leaderless replication）不设固定主节点，客户端或协调者直接并发读写 $N$ 个副本节点[^dynamo]。设一次写需收到 $W$ 个节点确认，一次读需收集 $R$ 个节点返回，当配置满足**严格仲裁**（strict quorum）：

$$
W + R > N
$$

读写集合的交集至少有 $W + R - N$ 个节点。对于固定的一组副本，只要确认写入的节点仍保留该写入或更新的版本，一次读就至少能接触一个这样的节点[^dynamo]。以 3 个副本为例：

- 读、写均等 2 个应答，允许 1 个节点失联。
- 写等 3 个、读等 1 个，任一副本离线就无法凑齐写确认。
- 写等 1 个、读等 3 个，读延迟取决于最慢的副本。

当协调者从 $R$ 个副本读回多个版本时，会通过**读修复**（read repair）把观测到的最新版本写回落后副本以缩小差异[^dynamo]。同时需要区分两个经常混用的一致性术语：**线性化**（linearizability，又称强一致性）是单对象、受物理实时序约束的读写契约——每次读写必须像在「调用发起到响应返回」时间窗内的某一个原子瞬间生效，一旦某个读返回了新值，物理时间上更晚发起的任何读都不能再退回旧值[^linearizability][^ddia9]；而[第六篇讨论的可串行化](/posts/database-internals/transactions-isolation-anomalies/#调度冲突图与可恢复层级)是**可串行化**（serializability）事务隔离属性，仅要求多对象多操作事务等价于某一个全局串行执行序，不强制该顺序严格服从事务提交的墙上时钟先后（同时满足两者才称**严格可串行化**，strict serializability）[^ddia9]。

由此可见，$W + R > N$ 并不会自动提供线性化[^ddia][^ddia9]：如果某次写仅在 1 台副本落盘后因未凑齐 $W = 2$ 返回失败，那份已落盘的新值并未被撤销，后续读只要恰好采到它就会暴露「失败写入」；同样，并发写期间若同步或后台读修复尚未覆盖所有副本，两次顺序读取仍可能先读到新值、后读回旧值[^ddia][^ddia9]。当分区导致偏好列表不足 $W$ 台节点可达时，Dynamo 允许退化为**草率仲裁**（sloppy quorum）与**提示移交**（hinted handoff），暂时把写入寄存在其他节点上换取高写可用性——这会暂时破坏交集保证，直到分区恢复并归还提示数据[^dynamo]。Dynamo 原论文用**向量时钟**（vector clock）比较同一对象的版本：能判断先后时丢弃旧版，互不支配的并发版本则交给应用合并。副本间还用 Merkle 树比较同一键范围的摘要，只向下比较有差异的子树；需要传输的工作量取决于差异分布[^dynamo]。

## 复制进度、同步边界与读一致性

回到开头 PostgreSQL 单主复制的矛盾：同一个事务提交，在主备之间究竟经过了哪些物理检查点？

### pg_stat_replication 的四个 LSN 阶段

在主库系统视图 `pg_stat_replication` 中，每个直连物理备库对应四个进度位置[^stats]。首列 `sent_lsn` 仅表示主库 `walsender` 发往网络套接字的字节偏移，不是备库收件回执；其余三列则是备库 `walreceiver` 周期回传的进度（回传本身亦有往返延迟）[^stats]：

```mermaid title="提交记录在主备之间的四个 LSN 与进度回传" description="主库 walsender 发送 WAL 推进 sent_lsn；备库 walreceiver 接收并写入页缓存后推进 write_lsn，落盘与恢复重放分别推进 flush_lsn 与 replay_lsn，再由 walreceiver 将后三项进度回传主库；待 replay_lsn 越过 COMMIT 末尾，新快照才能看见订单。"
flowchart TB
 walsender["主库 walsender<br/>发送 WAL · sent_lsn"]
 walreceiver["备库 walreceiver<br/>写页缓存 · write_lsn"]
 flush["备库 WAL 落盘<br/>flush_lsn"]
 replay["恢复进程重放<br/>replay_lsn"]
 visible["新快照可见订单"]
 walsender -->|WAL 字节流| walreceiver
 walreceiver --> flush
 flush --> replay
 replay --> visible
 replay -.->|共享内存回报 replay_lsn| walreceiver
 walreceiver -.->|周期回传 write/flush/replay| walsender
 class walsender,walreceiver actor
 class flush,replay state
 class visible result
```

设订单 42 的提交记录末尾在 `0/3004B78`。`write_lsn` 越过该位置，仅说明字节写入备库内核页缓存，掉电仍可能丢失；`flush_lsn` 越过该位置且开启 `fsync=on`，证明这笔事务已在备库持久化，宕机后可用于恢复，但此时只读 SQL 仍可能查不到它；只有 `replay_lsn` 也越过 `0/3004B78`，备库恢复进程才把页变更和事务提交位应用到位，此后新开启的查询快照才能看见订单 42[^stats][^standby]。这与我们在[《传输层》](/posts/networking/transport-tcp-udp-socket-quic/#tcp-的序号确认与重传)区分「TCP 收到 ACK」和「应用进程处理完数据」是同一层边界。

### 字节积压、延迟统计与热备查询冲突

排查延迟必须区分字节距离与时间延迟。`pg_wal_lsn_diff` 计算的是尚未追平的 WAL 字节差——1 MB 积压在空闲时毫秒级即可重放，若回放暂停则会永远停留；而 `write_lag`、`flush_lag`、`replay_lag` 度量近期刷出 WAL 到备库回传确认的往返耗时样本，空闲无写入时可能为 `NULL`[^stats]。

热备查询会与恢复过程发生冲突[^hotstandby]。发生清理冲突时，`hot_standby_feedback=on` 可以把备库仍需的旧版本水位告知主库，减少过早清理引发的查询取消，代价是长快照可能加重[主库表膨胀](/posts/database-internals/mvcc-snapshot-isolation-ssi/#vacuum空间膨胀与事务-id-回卷)。另一类冲突来自 DDL 的 `ACCESS EXCLUSIVE` 锁：反馈无法消除锁冲突。备库只能在允许的回放延迟内等待查询结束，或取消冲突查询以继续重放。`max_standby_streaming_delay` 约束处理已接收 WAL 的累计等待预算，之前的等待会压缩下一次冲突的可用时间[^repconf]。

### synchronous_commit 五档模式与 ANY / FIRST 备库选择

主库在答复客户端 `COMMIT` 成功之前必须等待哪一步，由 `synchronous_commit` 和 `synchronous_standby_names` 共同确定[^sync][^repconf]。下表假定 `fsync=on` 且列出的远端模式已配置满足数量要求的同步备库：

| 模式 | 主库答复成功前等待的边界 | 持久性与可见性承诺 |
| --- | --- | --- |
| `off` | 不等本地 WAL 刷盘，也不等备库 | 主库崩溃或掉电可能丢近期事务，但不破坏先写日志顺序 |
| `local` | 仅等待主库本地 WAL 落盘 | 主库单机可靠；主库毁损时备库可能缺末尾已确认事务 |
| `remote_write` | 主库本地落盘 + 同步备库 `write_lsn` 越过提交位 | 扛住备库进程崩溃，但主备同时掉电仍可能丢失备库页缓存 |
| `on`（默认） | 主库本地落盘 + 同步备库 `flush_lsn` 越过提交位 | 只要主备不共毁，已确认事务必在备库持久 WAL 中存在 |
| `remote_apply` | 主库本地落盘 + 同步备库 `replay_lsn` 越过提交位 | 提交返回瞬间，该同步备库随后开启的新快照即可读取结果 |

若保持 `synchronous_commit = on` 而将 `synchronous_standby_names` 留空，系统退化为「本地同步、备库全异步」。反之，一旦指定了同步备库数量却凑不齐在线节点，主库后续同步提交将无限期挂起等待，绝不会静默降级为异步提交[^sync][^repconf]。

这里潜伏着一个极易被误判的陷阱：即使在 `synchronous_commit = on`（或 `remote_write`、`remote_apply`）下，主库在进入同步等待（`SyncRepWaitForLSN`）之前，事务的 `COMMIT` 记录其实已经写入并刷入主库本地 WAL[^sync][^standby]。如果在等待期间客户端取消查询（`Ctrl+C`）、触发 `statement_timeout` 或会话被管理员中断，PostgreSQL 无法回滚已经本地提交的事务，而是中止等待并返回警告[^standby]：

```text
WARNING: canceling wait for synchronous replication due to user request
DETAIL: The transaction has already committed locally, but might not have been replicated to the standby.
```

此时更改已在主库本地生效并对新快照可见，却尚未确认到达备库——如果主库恰在此时崩溃并发生切换，这笔被客户端误以为「超时失败」的提交仍可能丢失[^standby]。

多备库下，`FIRST k (s1, s2, ...)` 按优先级列表锁定前 $k$ 个活跃备库（`sync_state = sync`），队首慢节点会直接拖慢主库；`ANY k (s1, ..., sm)` 则允许任意 $k$ 个备库应答即放行（`sync_state = quorum`）[^repconf]。设集群共有 1 台主库和 $m$ 台候选备库（总节点 $N = m + 1$），且 $1 \le k \le m$：
- 写可用性容错：只要仍有至少 $k$ 台备库在线即可提交，因此最多容忍 $m - k$ 台备库掉线而不阻塞主库写入。
- 零丢失（RPO 为 0）容错：每次确认的提交都至少保存在「主库 + $k$ 台备库 = $k + 1$ 个副本」上；只要永久损毁的节点不超过 $k$ 台（即使其中包括主库），至少还剩 $(k + 1) - k = 1$ 台备库保留该提交。

若要求集群既能承受最多 $f$ 台备库维护或掉线而不阻塞写入（$m - k \ge f$），又能在任意 $f$ 个节点同时损毁时不丢失已确认提交（$k \ge f$），则须满足：

$$
k \ge f, \qquad m \ge k + f \ge 2f \quad (N = m + 1 \ge 2f + 1)
$$

以容忍单节点故障（$f = 1$）为例：1 主 1 备配 `ANY 1 (s1)`（$m = 1, k = 1$）虽保住 RPO 为 0，但 $m - k = 0$，备库一停机主库便挂起；只有扩到 1 主 2 备（$m = 2, N = 3$）配 `ANY 1 (s1, s2)` 才同时兼顾不停写与零丢失。由于 `ANY k` 只保证「任意 $k$ 台」落盘，故障切换时控制面仍须逐台核对存活备库的真实 LSN，选出拥有最新日志的节点晋升[^repconf][^failover]。

### 会话一致性保证：写后读、单调读与一致前缀读

在异步多副本读路径中，将请求随机轮询至备库会产生多类顺序违例。Terry 等人在 Bayou（1994）中针对弱一致副本定义了四项客户端会话保证——**写后读**（Read-Your-Writes）、**单调读**（Monotonic Reads）、**写跟随读**（Writes-Follow-Reads，确保基于已读状态发起的新写入在全局因果序上晚于该次读取）与**单调写**（Monotonic Writes，确保同一会话的连续写按提交顺序应用）[^bayou]；而工程实践中常与前两项并列讨论的**一致前缀读**（Consistent Prefix Reads），则来自 Terry（2013）与 Kleppmann《DDIA》第 5 章的总结归纳[^terry13][^ddia]。

针对只读备库最常见的三项读路径约束，其精确语义如下：
- 写后读：同一会话写入提交后，该会话后续读取必能观测到此次更新（或更晚状态）。
- 单调读：会话一旦观测到状态 $v_2$，同一会话的后续读取绝不倒退回旧状态 $v_1$。
- 一致前缀读：若因果上写入 $A$ 先于写入 $B$，任何读者见到 $B$ 时必已可见 $A$（单分片物理 WAL 流天生保提交序；跨分片因果则需显式版本依赖或归并到同一有序日志[^ddia]）。

| 保证类型 | 无约束读备库典型违例 | PostgreSQL 备库工程解法 |
| --- | --- | --- |
| 写后读 | 下单后刷新列表命中滞后备库，订单消失 | 记录 `pg_current_wal_flush_lsn()` 与时间线，读等 `replay_lsn >= token`，超时回主库 |
| 单调读 | 连续两次刷新打到不同备库，状态在已付和待付间回跳 | 会话上下文记录已见最高 LSN（或粘性路由），要求 `replay_lsn >= session_lsn` |
| 一致前缀读 | 跨异步通道传播的问答出现「先见回答、不见问题」 | 单分片保提交序；跨分片附带因果版本向量或汇入统一日志[^terry13][^ddia] |

使用 PostgreSQL LSN 令牌检查读备库进度时需要注意两项边界：第一，`pg_current_wal_flush_lsn()` 在主库完成本地同步提交后采样，是本次提交位置的保守上界（异步提交还可能尚未刷盘），可能高于你自己的提交记录，等待备库需带时间线校验与极短超时预算（如 50 ms 后兜底回主库），否则慢备库会反噬接口延迟[^admin]；第二，即使备库在后台追平越过了 `token`，已经打开的 `REPEATABLE READ` 或 `SERIALIZABLE` 事务快照绝不会自动推进，仍停留在最初获取快照时的可见边界上（参见[《快照结构与元组可见性判定》](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)）[^snap]。

## 故障切换、时间线对齐与脑裂围栏

主库突发故障时，高可用切换不只是一条 `promote` 命令，还涉及丢失边界核算、历史对齐和写入权唯一性证明。

### RPO、RTO、脑裂分叉与时间线对齐

工程评审常常混淆「没来得及回放」与「数据丢失」：

- **恢复工作量**（只拉长 RTO，RPO 为 0）：主库断联瞬间，最高备库上的 `flush_lsn` 已经覆盖最后已确认事务，仅仅是 `replay_lsn < flush_lsn`。新主提升前必须把这段备库本地持久化的 WAL 重放完毕才可接管读写，它拉长服务恢复耗时（RTO），但未失去任何已确认订单[^standby][^failover]。
- **可能丢失的已确认写入**：假设旧主存储毁损，提升时能取得的备库 WAL 和归档均未覆盖某次已确认提交，该订单就无法靠这些数据恢复。两处 `flush_lsn` 的差值只表示字节距离，其中可能包含未提交数据和后台活动；判断实际损失仍须核对提交边界、归档和提升的时间线[^standby][^failover]。

从故障出现到业务重新可写，恢复耗时 $T$ 可分为检测、隔离与选举、日志追平、切换流量四段。记各段耗时分别为 $T_d$、$T_f$、$T_r$、$T_s$。若四段依次进行：

$$
T = T_d + T_f + T_r + T_s
$$

有阶段重叠时，按关键路径计时。用实测耗时对照目标 RTO。降低检测阈值可以更快启动恢复，也更容易把短暂停顿判断为故障。

假设主库 P 因交换机隔离与备库 S1、S2 失联，但部分应用长连接依然能把订单发往 P。如果管控面此时直接提升 S1，集群里就会出现双主并行接受相互冲突写入的**脑裂**（split-brain）事故[^failover]。

PostgreSQL 用**时间线**（timeline）标定历史分叉[^rewind]。初始集群运行在时间线 `1`（WAL 文件前 8 位为 `00000001`）；备库 S1 晋升为新主后，会开启时间线 `2` 并生成记录分叉 LSN 的 `00000002.history` 文件[^standby]。如果孤立旧主 P 在断联后多写了哪怕一笔本地事务，网络恢复后绝不能直接挂回 S1 充当备库，必须先清理或导出分叉数据，再按条件二选一重新对齐：

1. **增量回滚重对齐**（`pg_rewind`）：从两台机器最近共同分叉点前的检查点开始扫描 WAL，找出旧主分叉后改写过的所有数据页并从新主拉取覆盖，随后重放新时间线 WAL[^rewind]。`pg_rewind` 要求旧主已干净关停（或先走完单机崩溃恢复），分叉点检查点之后的必需历史 WAL 尚未被回收，且集群已启用 `wal_log_hints = on` 或 `data_checksums`（确保提示位修改也写全页日志，不漏页）——值得注意，自 PostgreSQL 18 起 `initdb` 默认开启 `data_checksums`（除非显式传入 `--no-data-checksums`），因此新初始化的 PostgreSQL 18 集群天然满足该前提；从无校验和旧版本升级而来的集群仍需确认开启 `wal_log_hints = on`[^rewind][^initdb]。
2. **全量重建**（`pg_basebackup`）：不满足上述任意条件时，只能删除旧主目录重新拉取基础备份[^rewind]。

### 围栏令牌与租约时钟漂移陷阱

必须强调，PostgreSQL 同步复制（`synchronous_standby_names`）不负责选主，也不禁止孤立主库继续写入[^failover]。选谁接任并隔离旧主，完全依赖外部控制面。若控制面仅使用基于物理墙上时钟的**领导者租约**（leader lease）——规定主库拿到 10 秒租约、超时自动失权——仍可能在进程长停顿下破防[^fencing]：假设节点 A 在租约第 2 秒判定未过期，随即被虚拟机迁移或内存交换冻结 12 秒；管控面于第 10 秒安全把新租约授予节点 B；节点 A 苏醒后不重新查表（或者因机器间 NTP 跳变时钟倒退）直接向下游存储或共享磁盘发出旧写请求，照样制造出双主交错写入。

:::warning[时钟租约不等于隔离旧主]
只撤掉负载均衡器入口或指望旧主主动退位，拦不住已在途的连接与苏醒后的僵尸进程。安全切换必须把拦截点下沉到真正保存状态或转发写入的生效边界：要么靠本地看门狗或硬件 STONITH 切断宿主机执行权，要么在写入协议中使用单调递增的围栏令牌[^failover][^fencing]。
:::

**围栏令牌**（fencing token）将脆弱的时间判断替换成单调递增整型代次检验[^fencing]：协调器每次选出新主都分配严格更大的 `epoch`（如 1 升为 2），并将令牌随每一次存储写或代理请求下发。存储节点或数据库网关在本地持久化自己见过的最大令牌 `highest_epoch`，任何携带 `req.epoch < highest_epoch` 的迟到写请求都在目标端被强硬拒收[^fencing]。至此，物理时钟漂移或进程长停顿不再破坏数据安全：

```mermaid title="时钟租约停顿与存储端围栏令牌拦截" description="旧主 N1 因长停顿越过租约期后苏醒并带着旧 epoch=1 写入；在 N2 尚未把 epoch=2 写入存储前的窗口期旧包仍可能溜过，一旦存储节点持久推进 highest_epoch=2，旧主迟到写入即被当场拒收。"
sequenceDiagram
 participant N1 as 旧主 N1 (epoch=1)
 participant Coord as 协调器 etcd
 participant N2 as 新主 N2 (epoch=2)
 participant Store as 存储节点 (highest_epoch)
 N1->>Store: write(epoch=1, order:42)
 Store-->>N1: ACCEPTED (highest_epoch=1)
 Note over N1: VM 迁移/GC 停顿 12s，自以为租约仍有效
 Coord->>N2: 租约到期，授出新任期 epoch=2
 Note over N1,Store: 围栏屏障窗口：N2 落盘前 N1 旧包仍可能溜过
 N2->>Store: write(epoch=2, _fence=N2)
 Store-->>N2: ACCEPTED (highest_epoch=2)
 N1->>Store: 苏醒迟到写入 write(epoch=1, order:43)
 Store-->>N1: REJECTED stale epoch=1 < 2
```

在 PostgreSQL 高可用实践（例如 Patroni + etcd）中，这两层防护各司其职且不能互相替代[^patroni][^failover]：
- **本地看门狗**自隔离（self-fencing）：Patroni 主库代理周期性向 Linux 内核 `/dev/watchdog` 喂狗续命。若节点丧失与 etcd 的租约联系或卡死未能按时降级 PostgreSQL，看门狗计时器归零后会硬重启整台宿主机，物理掐断旧主向本地盘继续写入（Patroni 3.0+ 的 `failsafe_mode` 仅在 etcd 自身全挂且主库通过 REST API 直连确认所有备库仍可达时才暂缓降级，遇到真隔离依然由看门狗兜底）[^patroni]。
- **外部存储或网关屏障**：宿主机看门狗在计时器归零前的数秒内仍可能放行末尾写请求，也管不到已经发往共享存储、对象存储或连接池代理的在途数据包；因此凡涉及跨节点共享状态边界，仍须依靠存储端或网关层的单调 `epoch` 检验关上最后的窗口[^fencing]。

## Raft 共识状态机与日志安全性

为了高可靠地产生唯一合法主节点和严格递增的围栏代次，高可用协调器（例如支撑 Patroni 的 etcd）及原生分布式存储普遍采用 Raft **共识**（consensus）算法[^raft][^patroni]。形式化而言，分布式共识要求多个节点对提议值满足三条核心性质：
1. **一致性**（Agreement）：所有正确节点对最终决定的值达成相同结论；
2. **有效性**（Validity）：被决定的值必须源自某个节点的提议；
3. **终止性**（Termination）：所有正确节点最终都能作出决定。

然而，Fischer、Lynch 与 Paterson 于 1985 年证明了著名的**分布式共识异步不可能性定理**（FLP impossibility）：在消息延迟没有时间上界的纯异步网络中，即便只允许 1 个节点发生静默崩溃故障，也不存在任何确定性共识协议能同时保证上述安全性（Agreement / Validity）与活性（Termination）[^flp]。Paxos 与 Raft 都不试图打破这一定理——它们在任意网络延误和分区下绝对守住安全性，转而假设网络在多数时段处于**部分同步**（partial synchrony），并借助**随机化选举超时**（randomized election timeout）打破对称僵局，以概率方式实现工程上的终止性[^raft][^flp]。关于分区下强一致性与可用性的全局权衡（CAP 与 PACELC 定理），参见[下一篇的系统光谱分析](/posts/database-internals/partitioning-sharding-distributed-txn/#cappacelc-与一致性光谱)。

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

协议核心围绕两个 RPC 运转：`Candidate` 群发 `RequestVote`（携带 `term`、`candidateId` 以及末端日志坐标 `(lastLogIndex, lastLogTerm)`）；`Leader` 群发 `AppendEntries`（空包充当心跳抑制选举，非空包携带前序检查点 `(prevLogIndex, prevLogTerm)` 与 `leaderCommit`）[^raft]。利用随机化选举超时（如 150 ms–300 ms），集群能快速打破选票平分，通常由先超时的少数候选者一轮拿齐多数票。

Raft 的安全性由三条紧密咬合的不变量保障[^raft]：

1. **选举安全性**：每个节点在同一任期最多把持久化选票 `votedFor` 投给一名候选者。设 $I$ 是多数派 $Q_1$ 和 $Q_2$ 的交集大小。两边各有至少 $f+1$ 个节点，并集最多有 $2f+1$ 个节点。

   $$
   \begin{aligned}
   I &\ge 2(f+1)-(2f+1) \\
     &= 1.
   \end{aligned}
   $$

   公共投票者在同一任期内不可能投给两个候选者，所以每个任期至多选出一名领导者。
2. **日志匹配性质**：领导者在单个任期、单个索引位置最多生成一条记录；`AppendEntries` 强制核对前驱 `(prevLogIndex, prevLogTerm)`，不匹配即拒绝追加并由领导者回退重试，直至用领导者日志覆盖跟随者的冲突后缀，保证相同 `(index, term)` 处的前缀完全一致。
3. **选举限制**：投票节点在 `RequestVote` 时比较双方日志。最后一条记录的任期较大者更新；任期相同再比较最后一条记录的索引位置。候选者日志至少要与投票者一样新[^raft]。

   选票规则与日志匹配规则合起来，保证之后任期的领导者保有已提交条目[^raft]。

### Figure 8 安全性陷阱：为什么不能直接统计旧任期副本数提交

即使旧任期条目此刻已复制到绝大多数节点，领导者也不能仅靠数副本数直接提交。Raft 论文 Figure 8 用 5 节点（S1–S5）给出了经典反例[^raft]：

```mermaid mobile-direction="TB" title="Raft Figure 8：旧任期条目为何不能直接计数提交" description="任期 4 的 S1 虽把旧任期 2 条目复制到 3/5 多数派，但若直接提交则 S5 仍可凭更高末端任期 3 胜选任期 5 并覆写它；只有先提交当前任期 4 的条目，才能安全间接提交旧条目并阻断 S5。"
flowchart LR
 base["任期 4：S1 复制 old:t2 至 S1/S2/S3<br/>（已占 3/5 副本，S5 持有 rival:t3）"]
 bad["若直接提交 old:t2 后 S1 崩溃<br/>S5(t3) 仍可当选任期 5 并覆写"]
 good["先复制并提交当前任期 noop:t4<br/>S1/S2/S3 末端任期升至 4"]
 safe["间接提交 old:t2 与 noop:t4<br/>S5 无法拿到多数票，历史安全"]
 base -->|违例：按旧任期计数| bad
 base -->|安全规则：等 currentTerm 多数派| good
 good --> safe
 class base state
 class bad risk
 class good actor
 class safe result
```

按时间线逐步拆解这段过程：
1. 任期 2：S1 追加 `(idx=2, term=2)` 并仅复制到 S2 后崩溃。
2. 任期 3：S5 从 S3、S4、S5 获票当选，追加 `(idx=2, term=3)` 未及复制即崩溃。
3. 任期 4：S1 重启并从 S1–S4 获选上台，把旧日志 `(idx=2, term=2)` 复制给 S3——此时 `(idx=2, term=2)` 已落在 3/5 多数派（S1、S2、S3）上。
4. 若直接提交：假如 S1 凭「3/5 副本」就将其标为已提交并在未复制任期 4 条目时崩溃，苏醒的 S5 凭借 `lastLogTerm = 3 > 2` 仍能拿下 S2–S5 四票当选任期 5 领导者，覆写 S2、S3 上那条被误判已提交的 `(idx=2, term=2)`。
5. 正确提交规则：领导者只能通过多数派直接提交自己当前任期（`currentTerm`）生成的条目，旧任期前缀只能随当前任期条目一并复制而**间接提交**[^raft]。任期 4 中 S1 一旦先把一条任期 4 条目（如空屏障 `no-op`）复制到 S1–S3，三者最高任期立即升至 `4`，S5 就再也拿不到多数票。

:::tip[为什么新任 Raft 领导者上任后会写一条空操作]
新领导者刚当选时并不知道前任遗留日志的提交边界。立即追加并向多数派提交一条 `no-op` 记录，既利用间接提交规则推进前任安全前缀，又同步确立新的围栏代次屏障（并使 `ReadIndex` 得以安全推进）[^raft][^ongaro]。
:::

### 线性化只读优化与稳定性扩展：ReadIndex、LeaseRead、PreVote 与 CheckQuorum

除了写路径日志复制，生产级 Raft 引擎还需解决「如何在不写盘前提下做线性化只读」以及「如何防止局部网络抖动触发全群选举风暴」两大难题[^ongaro]：

- **读索引**（ReadIndex，Ongaro 博士论文 §6.4）：如果领导者直接查本地状态机，一旦它已被隔在少数派而其余节点选出更高任期的新主，旧主就会返回陈旧读，破坏线性化。把只读请求也写进 Raft 日志虽然安全，却白白引入磁盘刷盘开销。`ReadIndex` 的做法是：在确保当前任期已至少提交过一条本任期条目（如上任 `no-op`）后，记录当前 `commitIndex` 作为 `readIndex`；随即向集群发一轮心跳确认自己仍得到多数派承认（尚未被废黜）；待本地状态机应用至 `lastApplied >= readIndex` 后直接本地执行查询返回[^ongaro]。
- **租约读**（LeaseRead，Ongaro 博士论文 §6.4.1）：为省去每次读的那一轮多数派心跳 RTT，领导者用单调时钟维持一个严格短于最小选举超时（`electionTimeout`）的本地租约期，在租约有效期内直接本地提供线性化只读[^ongaro]。但 `LeaseRead` 隐含了与前文控制面租约完全相同的风险：一旦发生数秒级的虚拟机迁移、GC 停顿或主机时钟严重漂移（clock drift），租约在其余节点眼中早已过期并选出新主，旧主却仍自认持有租约而返回过期读[^ongaro][^fencing]。对实时一致性极严的系统往往宁愿付出一次心跳往返使用 `ReadIndex`。
- **预投票**（PreVote，Ongaro 博士论文 §9.6）与**多数派存活检查**（CheckQuorum）：在非对称网络分区下，假设节点 `N3` 收不到主节点 `N1` 的心跳，却仍能向 `N2` 发包。标准 Raft 中 `N3` 会不断选举超时并把本地 `term` 刷得极高；一旦网络恢复、`N3` 带着虚高 `term` 发出 `RequestVote`，即使它日志落后拿不到选票，高 `term` 也会按规则迫使健康的 `N1` 立刻 `step_down` 触发全群无谓重选（任期膨胀风暴）[^ongaro]。`PreVote` 增加一轮试探阶段：超时节点先以不自增 `term` 的预候选身份询问多数派是否愿意投票；跟随者在最近一个选举超时内仍收到现役主心跳时一律拒绝预投票（且不修改自身 `term` 与 `votedFor`），从而彻底拦住孤立节点的 term 膨胀[^ongaro]。与之互补，`CheckQuorum` 要求领导者在每个选举超时窗口内检查自己是否仍能收到多数派心跳应答，一旦失去多数派即主动退位，防止被隔在少数派的旧主长期滞留于 `Leader` 状态[^ongaro]。

### 成员变更、日志压缩与如何管住 PostgreSQL 主库

扩缩容修改集群成员配置时，直接异步切换配置会让新旧两套多数派同时各自成立造成双主；Raft 论文提出双阶段**联合共识**（$C_{\text{old,new}}$）[^raft]，而 Ongaro 在博士论文 §4.1 进一步详证了每次只增减 1 个节点的**单步成员变更**（single-server membership changes）如何通过更简单的不变量保证新旧配置下的任意多数派必有交集[^ongaro]。为了防止日志无限增长，节点定期生成状态机快照并截断旧日志，对大幅落后的跟随者则由领导者直接发送 `InstallSnapshot` RPC 对齐快照[^raft]。

在 PostgreSQL 高可用架构（如 Patroni + etcd）中，Raft 并不直接复制海量业务堆页——它只负责在极小的集群控制面上维护主节点租约、单调任期代次与各节点报告的最新 LSN，业务数据仍走 PostgreSQL 原生 WAL 流式复制；一旦触发切换，控制面代理基于 Raft 共识选出合格备库、用 Linux 看门狗自隔离或外部围栏拦截旧主，并在必要时触发 `pg_rewind` 收敛时间线[^patroni][^failover]。

## 实验：PG 回放暂停与 Raft 围栏模拟

本节通过两组对照实验验证上述结论：第一组直接控制 PostgreSQL 18 物理备库的回放指针，区分 `flush_lsn` 与 `replay_lsn`，并完成时间线分叉 `pg_rewind` 验证；第二组运行单文件 Rust 状态机模拟器，复现 Raft Figure 8 旧任期不可直接提交规则、RPC 遇高任期 `step_down`、控制面换主后的数据面围栏窗口与旧主拦截。

### 实验一：PostgreSQL 18 物理备库暂停回放与时间线练习

在提供 PostgreSQL 18 服务端工具的 Unix 环境中，用普通账号将下面脚本保存为 `pg18_repl_lab.sh` 并以 `bash pg18_repl_lab.sh` 执行（脚本通过函数子壳 `run_pg18_repl_lab() ( ... )` 隔离 `set -eu` 与 `trap cleanup EXIT`，因此即使误将整段贴进交互式 `bash`/`zsh` 终端，错误或退出清理也只会结束子壳，不会关闭当前终端会话）。脚本通过 `mktemp` 创建私有套接字目录，若默认临时目录路径超长，先将 `TMPDIR` 指向较短的可写目录[^rewind][^admin]：

```bash title="pg18_repl_lab.sh"
#!/usr/bin/env bash
run_pg18_repl_lab() (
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
  # PG 18 initdb enables data_checksums by default; keep wal_log_hints=on for portability.
  initdb -D "$lab/p" -U "$PGUSER" -A trust >/dev/null
  printf "listen_addresses=''\nunix_socket_directories='%s'\nport=55431\nwal_log_hints=on\nwal_keep_size=128MB\n" \
    "$lab" >> "$lab/p/postgresql.conf"
  pg_ctl -D "$lab/p" -l "$lab/p.log" -w start

  p() { psql -XAt -v ON_ERROR_STOP=1 -p 55431 "$@"; }
  s() { psql -XAt -v ON_ERROR_STOP=1 -p 55432 "$@"; }
  wait_cond() {
    fn=$1
    sql=$2
    i=1
    while [ "$i" -le 30 ]; do
      [ "$("$fn" -c "$sql")" = t ] && return 0
      sleep 1
      i=$((i + 1))
    done
    return 1
  }

  # --- Phase 1: Initialize primary + physical standby ---
  p -c 'CREATE TABLE receipt (id int PRIMARY KEY)'
  pg_basebackup -h "$lab" -p 55431 -U "$PGUSER" -D "$lab/s" -R -X stream --checkpoint=fast
  pg_ctl -D "$lab/s" -o '-p 55432' -l "$lab/s.log" -w start
  p -c 'SELECT version()'; p -c 'SHOW synchronous_commit'; p -c 'SHOW synchronous_standby_names'
  s -c 'SELECT pg_is_in_recovery()'

  # --- Phase 2: Pause replay to separate flush_lsn vs replay_lsn ---
  s -c 'SELECT pg_wal_replay_pause()'
  p -c 'INSERT INTO receipt VALUES (0)'
  wait_cond s "SELECT pg_get_wal_replay_pause_state() = 'paused'"

  p -c 'INSERT INTO receipt VALUES (42)'
  target=$(p -c 'SELECT pg_current_wal_flush_lsn()')
  wait_cond s "SELECT pg_last_wal_receive_lsn() >= '$target'::pg_lsn"

  p -c 'SELECT sync_state,sent_lsn,write_lsn,flush_lsn,replay_lsn FROM pg_stat_replication'
  s -c "SELECT pg_last_wal_receive_lsn(),pg_last_wal_replay_lsn(),'$target'::pg_lsn"
  s -c 'SELECT count(*) FROM receipt WHERE id=42'

  s -c 'SELECT pg_wal_replay_resume()'
  wait_cond s "SELECT pg_last_wal_replay_lsn() >= '$target'::pg_lsn"
  s -c 'SELECT count(*) FROM receipt WHERE id=42'

  # --- Phase 3: Timeline divergence and incremental pg_rewind ---
  s -c 'SELECT pg_promote()'
  s -c 'INSERT INTO receipt VALUES (99)'
  s -c 'CHECKPOINT'
  new_lsn=$(s -c 'SELECT pg_current_wal_flush_lsn()')
  p -c 'INSERT INTO receipt VALUES (999)'
  pg_ctl -D "$lab/p" -m fast -w stop
  pg_rewind -R --target-pgdata="$lab/p" \
    --source-server="host=$lab port=55432 user=$PGUSER dbname=postgres"
  pg_ctl -D "$lab/p" -o '-p 55431' -l "$lab/p_rewound.log" -w start || {
    tail -n 30 "$lab/p_rewound.log" >&2
    exit 1
  }
  wait_cond p "SELECT pg_last_wal_replay_lsn() >= '$new_lsn'::pg_lsn"
  p -c "SELECT pg_is_in_recovery(), count(*) FILTER (WHERE id=99) AS new_ok, count(*) FILTER (WHERE id=999) AS diverged FROM receipt"
)
run_pg18_repl_lab
```

在 PostgreSQL 18.6 的一次实测中，前两阶段使用默认的 `synchronous_commit = on` 和空同步列表，`sync_state` 显示 `async`。插入订单 `42` 后，主库刷盘位置与备库接收位置都到达目标 LSN；备库处于 `paused` 态时 `replay_lsn` 仍小于目标，查询订单 `42` 的计数为 `0`，调用 `pg_wal_replay_resume()` 追平后计数变为 `1`（注意主库视图更新可能略滞后于直接在备库调用查询函数）[^admin]。第三阶段晋升备库 `s` 并写入 `99` 后，旧主 `p` 上的分叉写入 `999` 在执行 `pg_rewind -R`（依赖提前保留至共同检查点之后的 WAL 段与 `data_checksums` / `wal_log_hints=on`）并重新启动为备库后被增量回滚覆盖，最终验收查询呈现 `new_ok=1`、`diverged=0`[^rewind]。

### 实验二：Rust Raft 共识、Figure 8 规则与存储围栏模拟

实验一运行的是真实 PostgreSQL 进程，只涉及流式 WAL 复制而非协议内部选主；要精确验证 Raft Figure 8 提交限制、任期回退和围栏屏障窗口，本实验改用单文件 Rust 实现确定性状态机模拟（线上基础设施如 Go 实现的 etcd 与 Rust/Go 实现的 TiKV、CockroachDB 同样依赖严格的状态转移模型）。之所以选用 Rust，是因为代数枚举 `enum Role` 与 `enum Msg` 强制 `RaftNode::step()` 在模式匹配中穷尽处理 `RvReq`、`RvResp`、`AeReq` 与 `AeResp`——任何响应携带更高 `term` 都会确定地触发 `step_down`，且 `AeResp` 分支显式强制核对 `self.log[i - 1].term == self.term` 才推进 `commit_idx`；同时确定性的同步消息派发 `deliver()` 把并发网络抽象为可重复复现的步骤序列，从而在 Part 2 清晰解剖「新主 `N2` 已在 Raft 控制面当选并提交 `noop:fence=2`，但尚未把 `epoch=2` 写入 `StorageNode` 数据面」这段真实存在的围栏屏障窗口。

将下方源码保存为 `raft_fencing_sim.rs`，用 `rustc --edition 2021 -O -D warnings raft_fencing_sim.rs -o raft_fencing_sim && ./raft_fencing_sim` 编译运行：

```rust title="raft_fencing_sim.rs"
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Role { Follower, Candidate, Leader }
#[derive(Clone, PartialEq, Eq)]
struct Entry { term: u64, cmd: &'static str }
struct RvReq { term: u64, cand: usize, lt: u64, li: usize }
struct RvResp { term: u64, granted: bool }
struct AeReq { term: u64, p_idx: usize, p_term: u64, entries: Vec<Entry>, commit: usize }
struct AeResp { from: usize, term: u64, match_idx: usize, ok: bool }
enum Msg { RvReq(RvReq), RvResp(RvResp), AeReq(AeReq), AeResp(AeResp) }

struct StorageNode { epoch: u64, kv: BTreeMap<&'static str, &'static str> }
impl StorageNode {
    fn write(&mut self, epoch: u64, k: &'static str, v: &'static str) -> (bool, String) {
        if epoch < self.epoch {
            return (false, format!("REJECTED stale epoch={epoch} < {}", self.epoch));
        }
        (self.epoch, _) = (epoch, self.kv.insert(k, v));
        (true, format!("ACCEPTED epoch={epoch} {k}={v}"))
    }
}

struct RaftNode {
    id: usize, role: Role, term: u64, voted_for: Option<usize>,
    log: Vec<Entry>, commit_idx: usize, votes: u32, match_idx: Vec<usize>,
}
impl RaftNode {
    fn new(id: usize, n: usize) -> Self { Self {
        id, role: Role::Follower, term: 0, voted_for: None,
        log: Vec::new(), commit_idx: 0, votes: 0, match_idx: vec![0; n],
    } }
    fn last(&self) -> (u64, usize) {
        self.log.last().map_or((0, 0), |e| (e.term, self.log.len()))
    }
    fn step_down(&mut self, t: u64) {
        if t > self.term {
            (self.term, self.role) = (t, Role::Follower);
            (self.voted_for, self.votes) = (None, 0);
        }
    }
    fn ae(&self, to: usize, match_idx: usize, ok: bool) -> Option<(usize, Msg)> {
        Some((to, Msg::AeResp(AeResp { from: self.id, term: self.term, match_idx, ok })))
    }
    fn step(&mut self, from: usize, msg: Msg, n: usize) -> Option<(usize, Msg)> {
        match msg {
            Msg::RvReq(r) => {
                self.step_down(r.term);
                let ok = r.term == self.term && (r.lt, r.li) >= self.last()
                    && self.voted_for.map_or(true, |v| v == r.cand);
                if ok { self.voted_for = Some(r.cand); }
                Some((from, Msg::RvResp(RvResp { term: self.term, granted: ok })))
            }
            Msg::RvResp(r) => {
                if r.term > self.term { self.step_down(r.term); return None; }
                if self.role == Role::Candidate && r.term == self.term && r.granted {
                    self.votes |= 1 << from;
                    if self.votes.count_ones() as usize > n / 2 {
                        (self.role, self.match_idx) = (Role::Leader, vec![0; n]);
                        self.match_idx[self.id] = self.log.len();
                    }
                }
                None
            }
            Msg::AeReq(r) => {
                if r.term < self.term { return self.ae(from, 0, false); }
                if r.term > self.term { self.step_down(r.term); }
                else if self.role == Role::Candidate { self.role = Role::Follower; }
                let l = &mut self.log;
                if r.p_idx > l.len() || (r.p_idx > 0 && l[r.p_idx - 1].term != r.p_term) {
                    return self.ae(from, 0, false);
                }
                let matched = r.p_idx + r.entries.len();
                for (i, e) in (r.p_idx..).zip(r.entries) {
                    if l.get(i).is_some_and(|x| x.term != e.term) { l.truncate(i); }
                    if i == l.len() { l.push(e); }
                }
                if r.commit > self.commit_idx { self.commit_idx = r.commit.min(matched); }
                self.ae(from, matched, true)
            }
            Msg::AeResp(r) => {
                if r.term > self.term { self.step_down(r.term); return None; }
                if self.role == Role::Leader && r.term == self.term && r.ok {
                    self.match_idx[r.from] = self.match_idx[r.from].max(r.match_idx);
                    for i in (self.commit_idx + 1)..=self.log.len() {
                        // Raft Figure 8: only directly commit current-term entries.
                        if self.log[i - 1].term == self.term
                            && self.match_idx.iter().filter(|&&m| m >= i).count() > n / 2
                        { self.commit_idx = i; }
                    }
                }
                None
            }
        }
    }
}

fn deliver(nodes: &mut [RaftNode], from: usize, to: usize, msg: Msg) {
    let n = nodes.len();
    if let Some((dst, r)) = nodes[to].step(from, msg, n) { nodes[dst].step(to, r, n); }
}
fn elect(nodes: &mut [RaftNode], cand: usize, peers: &[usize]) -> bool {
    let (term, (lt, li)) = (nodes[cand].term + 1, nodes[cand].last());
    let c = &mut nodes[cand];
    (c.term, c.role, c.voted_for, c.votes) = (term, Role::Candidate, Some(cand), 1 << cand);
    for &p in peers {
        if p != cand { deliver(nodes, cand, p, Msg::RvReq(RvReq { term, cand, lt, li })); }
    }
    if nodes[cand].role != Role::Leader && nodes[cand].term == term {
        nodes[cand].role = Role::Follower;
    }
    nodes[cand].role == Role::Leader
}
fn sync(nodes: &mut [RaftNode], ldr: usize, peers: &[usize], cmd: Option<&'static str>) {
    if let Some(c) = cmd {
        let term = nodes[ldr].term;
        nodes[ldr].log.push(Entry { term, cmd: c });
        nodes[ldr].match_idx[ldr] = nodes[ldr].log.len();
    }
    for &peer in peers {
        let mut p_idx = nodes[ldr].log.len();
        while peer != ldr && nodes[ldr].role == Role::Leader
            && nodes[ldr].match_idx[peer] < nodes[ldr].log.len()
        {
            let p_term = p_idx.checked_sub(1).map_or(0, |i| nodes[ldr].log[i].term);
            let req = AeReq { term: nodes[ldr].term, p_idx, p_term,
                entries: nodes[ldr].log[p_idx..].to_vec(), commit: nodes[ldr].commit_idx };
            deliver(nodes, ldr, peer, Msg::AeReq(req));
            if p_idx == 0 { break; }
            p_idx -= 1;
        }
    }
}

fn main() {
    // Part 1: Raft Figure 8 — old-term majority cannot commit directly.
    let mut f8: Vec<_> = (0..5).map(|i| RaftNode::new(i, 5)).collect();
    assert!(elect(&mut f8, 0, &[0, 1, 2])); f8[0].role = Role::Follower;
    assert!(elect(&mut f8, 0, &[0, 1, 2])); // Term 2: S1 replicates old:t2 to S2.
    sync(&mut f8, 0, &[1], Some("old:t2")); f8[0].role = Role::Follower;
    while !elect(&mut f8, 4, &[2, 3, 4]) {} // S5 advances to term 3, appends rival:t3.
    sync(&mut f8, 4, &[], Some("rival:t3")); f8[4].role = Role::Follower;
    while !elect(&mut f8, 0, &[0, 1, 2, 3]) {} // S1 wins term 4 on {S1..S4}.
    sync(&mut f8, 0, &[1, 2], None); // old:t2 on {S1, S2, S3} (3/5) cannot commit.
    assert_eq!(f8[0].commit_idx, 0);
    println!("fig8_old_term_majority: term={} commit_idx={}", f8[0].term, f8[0].commit_idx);
    sync(&mut f8, 0, &[1, 2], Some("noop:t4")); // Current term commits both (idx=1, 2).
    assert_eq!(f8[0].commit_idx, 2);
    assert!(!elect(&mut f8, 4, &[1, 2, 3, 4]) && !elect(&mut f8, 4, &[1, 2, 3, 4]));
    println!("fig8_cur_term_commit:   term={} commit_idx={} s5_t5_ok=false",
        f8[0].term, f8[0].commit_idx);
    // Part 2: Partition, fencing barrier window, and RPC step_down.
    let mut c: Vec<_> = (0..3).map(|i| RaftNode::new(i, 3)).collect();
    let mut st = StorageNode { epoch: 0, kv: BTreeMap::new() };
    assert!(elect(&mut c, 0, &[0, 1, 2])); sync(&mut c, 0, &[1, 2], Some("order:42=paid"));
    println!("phase1_normal: {}", st.write(c[0].term, "order:42", "paid").1);
    sync(&mut c, 0, &[], Some("order:43=stale")); // Minority {N1} stays uncommitted.
    assert!(c[0].commit_idx == 1 && elect(&mut c, 1, &[1, 2])); // N2 wins term 2.
    sync(&mut c, 1, &[2], Some("noop:fence=2"));
    // Window before N2 installs _fence(epoch=2): zombie N1 (epoch=1) slips through.
    let (pre, m2) = st.write(c[0].term, "order:43", "zombie_pre"); assert!(pre);
    println!("phase2_pre_fence_window: {m2}");
    let (fen, m3) = st.write(c[1].term, "_fence", "N2"); assert!(fen);
    println!("phase3_install_fence:    {m3}");
    let (post, m4) = st.write(c[0].term, "order:43", "zombie_post");
    assert!(!post && st.kv.get("order:43") == Some(&"zombie_pre"));
    sync(&mut c, 1, &[2], Some("order:44=shipped"));
    println!("phase4_post_fence: {m4} | {}", st.write(c[1].term, "order:44", "shipped").1);
    // Partition heals: N1's stale AeReq gets AeResp(term=2) -> step_down, then catches up.
    sync(&mut c, 0, &[1], None); assert_eq!((c[0].role, c[0].term), (Role::Follower, 2));
    sync(&mut c, 1, &[0], None);
    let cmds: Vec<_> = c[0].log.iter().map(|e| e.cmd).collect();
    assert_eq!(cmds, vec!["order:42=paid", "noop:fence=2", "order:44=shipped"]);
    println!("phase5_healed: N1_role={:?} N1_term={} log={cmds:?}", c[0].role, c[0].term);
}
```

实测输出如下：

```text
fig8_old_term_majority: term=4 commit_idx=0
fig8_cur_term_commit:   term=4 commit_idx=2 s5_t5_ok=false
phase1_normal: ACCEPTED epoch=1 order:42=paid
phase2_pre_fence_window: ACCEPTED epoch=1 order:43=zombie_pre
phase3_install_fence:    ACCEPTED epoch=2 _fence=N2
phase4_post_fence: REJECTED stale epoch=1 < 2 | ACCEPTED epoch=2 order:44=shipped
phase5_healed: N1_role=Follower N1_term=2 log=["order:42=paid", "noop:fence=2", "order:44=shipped"]
```

Part 1 证实即使 `old:t2` 在任期 4 已经落在 3/5 多数派上，`commit_idx` 仍保持 `0`，直到 `noop:t4` 达到多数派才一并推进至 `2` 并彻底封死 `S5` 的任期 5 反扑；Part 2 则刻画了控制面与存储面的分工——在 `N2` 当选并提交 `noop:fence=2` 之后、尚未把 `epoch=2` 刷到 `StorageNode` 的瞬间窗口，僵尸 `N1` 仍有机会写穿，唯有存储节点落盘新 `epoch` 才能彻底拒收旧主迟到写入；分区愈合后，`N1` 收到 `AeResp(term=2)` 自动退回 `Follower` 并截断未提交的 `order:43=stale`。如果后续业务看板还要异步消费逻辑变更来更新日汇总，则需进一步按[投影的消费水位与幂等逻辑](/posts/database-internals/denormalization-query-oriented-modeling/#cqrsoutbox-与变更日志投影)衡量延迟。

## 总结

- 单主复制把写序集中在唯一主库：物理流复制传递全集群页变更且可直接晋升，逻辑复制输出表级行变更并依赖 `REPLICA IDENTITY`、物理槽位保护（`max_slot_wal_keep_size`、PostgreSQL 18 `idle_replication_slot_timeout` 与 `failover` 槽位同步）来防目录 `catalog_xmin` 膨胀与切换断点；多主面临 LWW 时钟丢数，CRDT 中只有状态型 CvRDT 通过半格幂等合并容忍重复投递，操作型 CmRDT 须依赖因果不重复通道；无主复制的 $W+R>N$ 并不自动提供线性化，仍须读修复与 Merkle 反熵兜底。
- `sent_lsn`、`write_lsn`、`flush_lsn`、`replay_lsn` 刻画发送、页缓存、落盘与应用四道边界；`synchronous_commit` 取消等待会留下「已本地提交但未必已同步」的隐患，而 `ANY k` 须满足 $k \ge f$ 与 $m \ge 2f$ 才同时扛住 $f$ 节点停写与丢数。
- Bayou（1994）给出写后读、单调读、写跟随读与单调写，Terry（2013）与 DDIA 补入一致前缀读；用 PostgreSQL LSN 令牌检验备库时须校对时间线并设回源兜底，且已打开的可重复读事务快照不会随回放自动前进。
- 备库已刷盘未回放的 WAL 只计入 RTO；PostgreSQL 18 默认启用 `data_checksums`（`--no-data-checksums` 可关闭）开箱满足 `pg_rewind` 前提，而防止旧主脑裂写入须把本地 Linux 看门狗自隔离与外部存储端单调 `epoch` 围栏叠在一起。
- FLP 定理排除了异步网络下确定性共识同时保安全与终止的可能，Raft 靠多数派交集、选举限制与「只直接提交当前任期条目」守住日志安全，再配合 `ReadIndex` / `LeaseRead` 与 `PreVote` / `CheckQuorum` 兼顾线性化只读和分区稳定性。

下一篇[《数据库内核（十）：分区、分片重平衡与分布式事务》](/posts/database-internals/partitioning-sharding-distributed-txn/#单库分区裁剪与跨节点分片边界)跨出单分片边界，讨论如何将数据拆到多组主库上、如何无丢写地迁移范围所有权，以及跨片原子提交与长活补偿的代价。

## 延伸阅读

- Martin Kleppmann，《Designing Data-Intensive Applications》（第一版第 5、9 章）——系统梳理单主/多主/无主复制反例与线性化、全序广播和共识的等价关系
- Diego Ongaro，[Consensus: Bridging Theory and Practice（博士论文）](https://web.stanford.edu/~ouster/cgi-bin/papers/OngaroPhD.pdf)——详述单步成员变更、线性化只读优化（`ReadIndex`）、`PreVote` 与客户端幂等会话
- [Jepsen 一致性模型与实测分析报告](https://jepsen.io/consistency)——查看分布式数据库在网络分区、时钟漂移与陈旧读取下的真实故障复盘

[^standby]: [PostgreSQL 18: Log-Shipping Standby Servers](https://www.postgresql.org/docs/18/warm-standby.html)——说明物理 WAL 流式复制、二进制兼容条件、热备限制、同步等待被取消后的本地已提交警告与非选主边界。
[^logical]: [PostgreSQL 18: Logical Replication](https://www.postgresql.org/docs/18/logical-replication.html)、[Output Plugins](https://www.postgresql.org/docs/18/logicaldecoding-output-plugin.html)、[Restrictions](https://www.postgresql.org/docs/18/logical-replication-restrictions.html) 与 [`pg_replication_slots`](https://www.postgresql.org/docs/18/view-pg-replication-slots.html)——说明 `pgoutput` 行级复制、DDL/序列限制与逻辑槽位保留 `catalog_xmin` 的机制。
[^pub]: [PostgreSQL 18: Publication](https://www.postgresql.org/docs/18/logical-replication-publication.html) 与 [Conflicts](https://www.postgresql.org/docs/18/logical-replication-conflicts.html)——定义 `REPLICA IDENTITY` 约束与订阅端写冲突。
[^slot]: [PostgreSQL 18: `max_slot_wal_keep_size`](https://www.postgresql.org/docs/18/runtime-config-replication.html#GUC-MAX-SLOT-WAL-KEEP-SIZE)——定义复制槽对主库 `pg_wal` 保留上限及超限失效机制。
[^pg18slot]: [PostgreSQL 18: `idle_replication_slot_timeout`](https://www.postgresql.org/docs/18/runtime-config-replication.html#GUC-IDLE-REPLICATION-SLOT-TIMEOUT)——定义 PostgreSQL 18 新增的闲置复制槽超时失效参数与检查点回收语义。
[^failoverslots]: [PostgreSQL 18: Logical Replication Failover](https://www.postgresql.org/docs/18/logical-replication-failover.html)——阐述 `failover = true`、`sync_replication_slots = on` 与 `synchronized_standby_slots` 如何保障物理备库晋升后逻辑订阅不断裂。
[^ddia]: [Martin Kleppmann，《Designing Data-Intensive Applications》第一版第 5 章](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch05.html)——解释时钟 LWW 丢数、并发兄弟版本合并、$W+R>N$ 非线性化反例与一致前缀约束。
[^ddia9]: [Martin Kleppmann，《Designing Data-Intensive Applications》第一版第 9 章](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch09.html)——区分线性化（Linearizability）与可串行化（Serializability），并论证仲裁读为何不自动等价线性化以及线性化与共识的关系。
[^linearizability]: [Maurice P. Herlihy & Jeannette M. Wing: Linearizability: A Correctness Condition for Concurrent Objects (ACM TOPLAS 1990)](https://dl.acm.org/doi/pdf/10.1145/78969.78972)——形式化定义基于实时区间与线性化点的单对象强一致性条件。
[^crdt]: [Marc Shapiro 等: Convergent and Commutative Replicated Data Types (INRIA RR-7506)](https://inria.hal.science/inria-00555588v1/document)——形式化区分状态型 CvRDT（合并半格与幂等去重）和操作型 CmRDT（可交换操作与因果不重复投递要求）。
[^dynamo]: DeCandia 等，[Dynamo: Amazon’s Highly Available Key-value Store](https://assets.amazon.science/ac/1d/eb50c4064c538c8ac440ce6a1d91/dynamo-amazons-highly-available-key-value-store.pdf)，§4.4–4.7 分别说明向量时钟、读写协调、读修复、提示移交和 Merkle 树反熵。
[^stats]: [PostgreSQL 18: `pg_stat_replication`](https://www.postgresql.org/docs/18/monitoring-stats.html#MONITORING-PG-STAT-REPLICATION-VIEW)——定义四个 LSN 位置与滞后时间统计含义。
[^sync]: [PostgreSQL 18: `synchronous_commit`](https://www.postgresql.org/docs/18/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)——列出五档提交模式对应的持久化与可见性保证。
[^repconf]: [PostgreSQL 18: Replication Settings](https://www.postgresql.org/docs/18/runtime-config-replication.html#GUC-SYNCHRONOUS-STANDBY-NAMES)——定义 `FIRST k` / `ANY k` 语法、无同步备库等待行为、热备延迟及槽位同步相关参数。
[^hotstandby]: [PostgreSQL 18: Hot Standby](https://www.postgresql.org/docs/18/hot-standby.html)——阐述热备查询与清理 WAL 的冲突裁决及 `hot_standby_feedback` 膨胀代价。
[^bayou]: [Douglas B. Terry 等: Session Guarantees for Weakly Consistent Replicated Data (PDIS 1994)](https://www.cs.utexas.edu/~lorenzo/corsi/cs380d/papers/SessionGuaranteesBayou.pdf)——定义弱一致副本的写后读、单调读、写跟随读与单调写四项客户端会话保证。
[^terry13]: [Doug Terry: Replicated Data Consistency Explained Through Baseball (Microsoft Research / CACM 2013)](https://www.microsoft.com/en-us/research/publication/replicated-data-consistency-explained-through-baseball/)——整理包括一致前缀读（Consistent Prefix）与有界陈旧度在内的副本一致性模型。
[^admin]: [PostgreSQL 18: Administration Functions](https://www.postgresql.org/docs/18/functions-admin.html)——定义 LSN 查询函数与 `pg_wal_replay_pause()` / `resume()`。
[^snap]: [PostgreSQL 18: Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)——说明各隔离级别下的事务与语句快照获取边界。
[^failover]: [PostgreSQL 18: Failover](https://www.postgresql.org/docs/18/warm-standby-failover.html)——说明故障切换原则、复制非选主协议边界及外部 STONITH/围栏要求。
[^rewind]: [PostgreSQL 18: `pg_rewind`](https://www.postgresql.org/docs/18/app-pgrewind.html) 与 [`pg_basebackup`](https://www.postgresql.org/docs/18/app-pgbasebackup.html)——说明时间线对齐前提（`wal_log_hints` 或 `data_checksums`）及基础备份 `-R` 参数。
[^initdb]: [PostgreSQL 18: `initdb`](https://www.postgresql.org/docs/18/app-initdb.html)——说明 PostgreSQL 18 默认开启 `data_checksums` 及禁用参数 `--no-data-checksums`。
[^fencing]: [Martin Kleppmann: How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)——论证物理时钟租约失效原因与存储端单调 fencing token 检验。
[^flp]: [Michael J. Fischer, Nancy A. Lynch & Michael S. Paterson: Impossibility of Distributed Consensus with One Faulty Process (JACM 1985)](https://groups.csail.mit.edu/tds/papers/Lynch/jacm85.pdf)——证明纯异步网络下单节点静默崩溃场景下确定性共识的不可能性（FLP 定理）。
[^raft]: [Diego Ongaro & John Ousterhout: In Search of an Understandable Consensus Algorithm (Raft)](https://raft.github.io/raft.pdf)——§5.2–5.4 阐述任期、选举限制与 Figure 8 反例，§6–7 说明联合共识与快照压缩。
[^ongaro]: [Diego Ongaro: Consensus: Bridging Theory and Practice (Stanford PhD Thesis)](https://web.stanford.edu/~ouster/cgi-bin/papers/OngaroPhD.pdf)——§4.1 详述单步成员变更安全性，§6.4 详述 `ReadIndex` 与 §6.4.1 时钟租约读，§9.6 提出防任期膨胀的 `PreVote` 扩展。
[^patroni]: [Patroni Documentation](https://patroni.readthedocs.io/)——展示结合 etcd/Consul 共识租约、Linux 看门狗自隔离（`watchdog`）、`failsafe_mode` 与 `pg_rewind` 管理 PostgreSQL 主库的工程模式。
