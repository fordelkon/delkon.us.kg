---
title: "数据库内核（七）：MVCC 可见性、快照隔离与 SSI"
description: "比较 PostgreSQL 与 InnoDB 如何保存行版本，并用订单快照和写偏差实验解释可见性、回收与 SSI。"
publishDate: "2027-01-13T12:00:00+08:00"
tags: ["database", "concurrency", "python"]
---

财务正在对订单 `42` 做月结核对。她第一次查到状态是 `pending`，收银员随即把它改成 `paid` 并提交。财务在 PostgreSQL 的 `REPEATABLE READ` 事务里再查一次，看到的仍然是 `pending`；而收银员窗口里明明已经是 `paid`。两边连着同一台主库，也没走应用缓存。要解释同一时刻存在两个合法答案，必须把「逻辑订单」和「物理元组版本」拆开。

[两阶段封锁](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)可以让读写排成可串行化的顺序，但冲突的读锁与写锁可能相互等待。**多版本并发控制**（multiversion concurrency control，MVCC）为同一逻辑行保留多个版本。写者创建新版，普通查询按快照挑选旧版，因此前面的财务查询和收银员更新可以同时进行[^1][^2]。

## MVCC 存储模型：追加版本链与回滚日志

### 为什么 MVCC 能让读写互不阻塞

在纯悲观封锁引擎里，长报表只要拿着表的 `S` 锁，并发更新订单就必须排队。MVCC 打破了“一行在磁盘上只有一份字节”的假设：当事务 `U` 更新订单 `42` 时，`pending` 与 `paid` 会在一段时间内并存。普通查询按隔离级别取得**快照**（snapshot），过滤掉取快照时尚未提交的其他事务版本，无需为此持有行读锁；写者也不用等长报表退出再改行[^1][^2]。

不过“读写互不阻塞”不等于“写写不阻塞”：两个写者同时修改同一行时，仍需借助行写锁或先提交者胜规则串行化版本链[^2][^3]。管理版本链的两极存储设计分别是**追加存储**（append-only）与**原地更新加回滚日志**（in-place update + undo）[^1]。

### 追加版本链（O2N/N2O）与 PostgreSQL HOT 更新

一种 MVCC 实现把历史版本追加到堆表。版本链可以**从旧到新**（oldest-to-newest，O2N），也可以**从新到旧**（newest-to-oldest，N2O）[^1]。PostgreSQL 18 采用 O2N。系统列 `ctid` 给出当前版本的块号和槽位号，也就是[槽位页](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)中的物理位置。元组头里的 `t_ctid` 在行未被更新时指向自身当前位置；发生更新后，旧版本的 `t_ctid` 改指新版本位置[^4][^5]。

常规更新把旧版 `xmax` 与新版 `xmin` 设为更新者 XID，并让旧版 `t_ctid` 指向新版[^4][^5]。痛点在于**索引放大**（index amplification）：若表上有 5 个覆盖全表的普通 B-tree 索引，哪怕只改一个未建索引的状态列，只要堆位置变了，非 HOT 更新就得把新 `ctid` 插进全部 5 棵索引树[^6]。为此 PostgreSQL 引入了**仅堆更新**（Heap-Only Tuple，HOT）[^6]：若变更的列均未被常规索引引用，且新版本能放进同一堆页，常规索引便可继续指向原链头槽位（PostgreSQL 18 的 BRIN 等汇总索引不妨碍 HOT，但自身可能需要更新），页内通过 `t_ctid` 与 `HEAP_HOT_UPDATED`/`HEAP_ONLY_TUPLE` 前向串联；当旧版不再被任何快照需要时，页内剪枝即可在普通读写顺手经过时回收死空间，无需等待全表 `VACUUM`[^6]。

### 原地更新加回滚日志（N2O）：InnoDB 对照与权衡

MySQL InnoDB 采取相反极端的**原地更新加回滚日志**（Rollback Segment / Undo Log，N2O 链向）[^1][^7]。在不改主键的常见更新中，聚簇索引保留当前行，行头携带 `DB_TRX_ID` 与 `DB_ROLL_PTR`；写者先把改前差值写入 Undo 段再原地覆盖，老快照读者则顺着 `DB_ROLL_PTR` 从新到旧逐步重构历史行[^7]。

```mermaid title="追加版本链（O2N）与原地更新加回滚日志（N2O）" description="PostgreSQL 把新版本追加到堆页并通过 t_ctid 前向串联；InnoDB 原地覆盖聚簇索引最新行，并通过 DB_ROLL_PTR 沿 Undo 日志逆向重构旧版本。" mobile-direction="TB"
flowchart LR
 pg_idx["PG 普通索引 / HOT 链头"] --> pg_v1["v1 · pending<br/>t_xmin=I, t_xmax=U"]
 pg_v1 -->|t_ctid 前向| pg_v2["v2 · paid<br/>t_xmin=U, t_xmax=0"]
 in_idx["InnoDB 聚簇叶子<br/>(原地最新行)"] --> in_v2["v2 · paid<br/>DB_TRX_ID=U"]
 in_v2 -->|DB_ROLL_PTR 逆向| in_v1["Undo 记录<br/>v1 · pending"]
 class pg_idx,in_idx resource
 class pg_v1,pg_v2,in_v2,in_v1 state
```

这种存储分化直接波及**二级索引**与 **Undo 空间回收**：

- **二级索引与 `PAGE_MAX_TRX_ID`**：InnoDB 二级索引叶子只存 `(索引键, 主键值)`，不保存每行的历史事务版本，只在索引页头记一个 `PAGE_MAX_TRX_ID`[^7]。一旦读者扫过最近刚被改写过的二级索引页（`PAGE_MAX_TRX_ID` 越过快照活跃下界），就无法单凭二级索引页确认可见性，必须回表查找聚簇索引并沿 Undo 链重构判定，使本可走覆盖索引的查询重新触发回表[^7]。
- **`insert undo`、`update undo` 与 History List Length**：InnoDB 将 Undo 日志拆成两类：`insert undo` 只服务于事务自身回滚，插入事务提交后即可立即丢弃；`update undo`（对应 `UPDATE` 与 `DELETE`）还必须支撑并发老快照重构历史行，只能等待后台 `purge` 线程在所有更早的 `ReadView` 退出后批量清理[^7]。老快照仍在使用且更新持续发生时，待清理的历史可能积压。可用 `SHOW ENGINE INNODB STATUS` 的 History list length 观察积压趋势；特定读取的成本取决于它要沿所访问行的版本链回溯多远[^7]。

| 对比维度 | 追加版本链（PostgreSQL，含同页 HOT） | 原地更新 + Undo 日志（InnoDB N2O） |
| --- | --- | --- |
| 物理写入位置 | 每次更新向堆页追加完整新版本 | 最新版原地覆盖聚簇索引，旧差值进 Undo 段 |
| 热数据与历史读取 | 索引项定位堆元组后须检查可见性；HOT 可沿页内链向前查找 | 热读直接命中聚簇索引原地；历史快照须逆向重构 Undo 链 |
| 索引放大与维护 | 非 HOT 需要为新版维护适用的索引；HOT 可复用常规索引项 | 不改索引列时所有二级索引不动；`PAGE_MAX_TRX_ID` 可迫使覆盖扫描回表 |
| 事务回滚代价 | 标记事务中止，使其写入对其他事务不可见；版本清理可推迟 | 较重：必须沿 Undo 链逆向还原已覆盖的页内数据 |
| 空间回收机制 | 页内剪枝 + 后台 `VACUUM` 清理死堆行与死索引项 | `insert undo` 提交即清；`update undo` 待老 `ReadView` 消亡后由 `purge` 回收 |

## 快照结构与元组可见性判定

回到开篇图中的订单 `42`。收银员在财务的两次普通 `SELECT` 之间提交付款。在 PostgreSQL 的 `READ COMMITTED` 下，第二次查询取得新快照，能看见付款。在 `REPEATABLE READ` 下，同一笔只读事务沿用第一次查询的快照，仍看到付款前的版本[^2]。

### pg_snapshot 结构与 XID 可见性不等式

PostgreSQL 为活跃事务分配虚拟事务 ID（`vxid`）；修改数据、显式请求事务 ID 等操作才需要分配持久 XID，普通只读查询通常不消耗它。元组头记录 32 位 `xid`，`pg_current_xact_id()` 则返回带纪元的 64 位 `xid8`。函数 `pg_current_snapshot()` 返回 `pg_snapshot`，其边界用 `xid8` 表示[^4][^8]。

分配**事务 ID**（transaction ID，XID）的顺序不等于提交顺序：早开的长事务 `12` 可能还在运行，晚开的短事务 `13` 却早已提交[^8]。PostgreSQL 用 `pg_snapshot`（`(xmin, xmax, xip_list)`）精确切出可见界线[^8]：

- `xmin`：快照下界，可取活跃 XID 中的最小值；没有更小的活跃 XID 时等于 `xmax`。所有 $x < \text{xmin}$ 的事务必定已经结束。
- `xmax`：完成事务的上界。在 PostgreSQL 18 的 `GetSnapshotData` 中，主库用已完成的最高 XID 的下一个正常 XID 计算这个值[^snapshot-src]。所有 $x \ge \text{xmax}$ 的事务在当时均未完成，对这个快照不可见；其中可以包括已经分配了 XID、仍在执行的事务[^8]。
- `xip`（`xip_list`）：区间 $[\text{xmin}, \text{xmax})$ 内取快照时仍活跃的其他顶层事务 ID 集合；当前事务自身另行判断。

设另一个事务的 XID 为 $x$。在确认 $x$ 已提交后，还要满足以下条件，才能在快照 $(\text{xmin}, \text{xmax}, \text{xip})$ 中视为已提交可见[^8][^9]：

$$
x < \text{xmin} \quad \lor \quad \bigl(x < \text{xmax} \land x \notin \text{xip}\bigr).
$$

```mermaid title="pg_snapshot 对事务 ID 轴的三段切分" description="小于 xmin 的事务已全部结束；[xmin, xmax) 区间内仅排除 xip 中的活跃事务；大于等于 xmax 的事务在快照瞬间均未完成。" mobile-direction="TB"
flowchart LR
 past["x < xmin<br/>已结束，已提交即对快照可见"] --> mid["xmin ≤ x < xmax<br/>仅 x ∉ xip 且已提交者可见"]
 mid --> future["x ≥ xmax<br/>取快照时未完成，全部不可见"]
 class past result
 class mid state
 class future risk
```

也就是说，取快照时落入 `xip` 里的并发事务即使一毫秒后提交，对当前快照依然不可见。此外需要注意，`xip` 只记录顶层事务；嵌套子事务（如 `SAVEPOINT` 或 PL/pgSQL `EXCEPTION` 块）保存在各自后端共享内存 `PGPROC` 最多 64 个槽位（`PGPROC_MAX_CACHED_SUBXIDS`）的缓存数组里。一旦单笔事务产生超过 64 个带写入的子事务造成缓存溢出，其他后端判断有关子事务的可见性时可能需要查阅基于 SLRU 缓存的 `pg_subtrans` 父子映射表，增加父事务查找开销[^9]。

### 元组头 xmin、xmax、CLOG 与 Hint Bits

堆元组头部 `HeapTupleHeaderData` 携带以下关键可见性字段[^4][^5]：

- `t_xmin` / `t_xmax`：分别记录插入者 XID 与试图更新/删除/加锁该版本的 XID（`0` 表示无）。非零 `xmax` 绝不等于该行已死：若 `t_infomask` 置位 `HEAP_XMAX_LOCK_ONLY` 说明只是行锁；置位 `HEAP_XMAX_IS_MULTI` 表示成员及其模式须查 MultiXact，其中可以有多个锁持有者，也可能包含更新者，`xmax` 存的是 `MultiXactId`；此外 `xmax` 事务本身还可能已回滚[^5]。
- **命令序号**（Command ID，`t_cid`）：事务内命令序号 `cmin`/`cmax`。本事务先前语句写入且未删除（`cmin < current_cid` 且非本句之前自删）的元组对后续语句可见，同时防止同一语句扫描到自己刚插入的新行[^9]。
- **CLOG**（`pg_xact`）与**提示位**（hint bits）：提交日志 `pg_xact` 用每事务 2 比特记录提交/中止状态；首个读到该结果的进程顺手把结果缓存在元组头 `t_infomask` 的提示位上，免去后续读者重复查 CLOG[^5][^9]。因此纯 `SELECT` 首次扫表也可能标脏缓冲页；一旦启用 `wal_log_hints` 或页校验和（`data_checksums`），检查点之后首次因设置提示位变脏的页面还会写出一笔 `XLOG_FPI_FOR_HINT` 全页写 WAL 以防页撕裂破坏校验和[^9][^10]。PostgreSQL 18 起 `initdb` **默认开启 `data_checksums`**（除非显式传入 `--no-data-checksums`），新集群的纯只读扫描首次补设提示位同样会产生全页日志[^10][^11]。

设订单的旧版由事务 10 插入，事务 12 将其更新为新版。一次快照取得后，事务 12 提交了。现在检查提交状态，两笔事务都已提交，查询该返回哪个版本？

下面的 Python 3 程序只看其他顶层事务对普通元组执行的插入、更新和删除，假设 XID 在同一纪元内。把代码保存成 `visibility.py`，运行 `python visibility.py`。

```python title="visibility.py"
from dataclasses import dataclass

@dataclass(frozen=True)
class Snapshot:
    xmax: int
    active: frozenset

    def sees(self, xid, committed):
        return xid in committed and xid < self.xmax and xid not in self.active

def visible(version, snapshot, committed):
    creator, deleter, _ = version
    return snapshot.sees(creator, committed) and (
        deleter is None or not snapshot.sees(deleter, committed)
    )

versions = [(10, 12, "pending"), (12, None, "paid")]
committed = {10, 12, 13}
before_commit = Snapshot(14, frozenset({12}))
after_commit = Snapshot(14, frozenset())

for snap in (before_commit, after_commit):
    print([row[2] for row in versions if visible(row, snap, committed)])
```

程序依次输出 `['pending']` 和 `['paid']`。两个快照都知道事务 13 已结束。第一个快照记着取样时 12 仍在运行，因此它既看不到 12 对旧版的删除，也看不到 12 创建的新版。第二个快照在 12 提交后取得，两项改动同时可见。这里直接用活跃集合判断，省去了 `xmin` 的快速判定分支；本事务自己的写入还须另查命令序号。

### InnoDB ReadView、逆向 Undo 判定与当前读分叉

InnoDB 的可见性视图 **`ReadView`** 与 `pg_snapshot` 在数学上对称，核心包含四个成员（源码中分别记为 `m_ids`、`m_up_limit_id`、`m_low_limit_id` 与 `m_creator_trx_id`，概念上对应活跃集合、活跃下界、高水位线与创建者自身）[^7]：

- `creator_trx_id`：创建该 `ReadView` 的当前事务 ID；
- `m_ids`：创建视图瞬间仍活跃的读写事务 ID 集合；
- `min_trx_id`（`m_up_limit_id`）：`m_ids` 中的最小值（无活跃事务时等于 `max_trx_id`）；
- `max_trx_id`（`m_low_limit_id`）：创建视图时系统将要分配的下一个事务 ID。

当一致性读沿着聚簇索引定位到最新记录后，读取其隐藏列 `DB_TRX_ID` 并按顺序判定[^7]：

1. 若 `DB_TRX_ID == creator_trx_id`：当前事务自己的修改，直接可见；
2. 若 `DB_TRX_ID < min_trx_id`：生成于本视图创建前所有活跃事务之前，已提交且可见；
3. 若 `DB_TRX_ID >= max_trx_id`：由视图创建后才获得该 ID 的事务写入，不可见；
4. 若 `min_trx_id <= DB_TRX_ID < max_trx_id`：在 `m_ids` 中则视图创建时尚未提交（不可见），不在则已提交（可见）。

若当前聚簇行版本不可见，InnoDB 通过 `DB_ROLL_PTR` 从 Undo 段重构上一版本并逐级重复上述四步，直至命中首个可见版本或到达链尾返回空[^7]。

表面上两者都在 `REPEATABLE READ` 下复用首个查询建立的快照，但在**并发写冲突**处理上语义有所不同[^2][^12]：

- **PostgreSQL `REPEATABLE READ`**：采用快照隔离。无论是普通 `SELECT` 还是 `UPDATE`/`DELETE`/`SELECT ... FOR UPDATE`，都受限于事务开篇固定的 `pg_snapshot`；一旦目标行已被并发事务抢先改写并提交，后发写者（哪怕等到行锁）也不会覆盖自己快照看不见的新提交，而是直接抛出 `40001` 要求整笔事务回滚重试[^2]。
- **InnoDB `REPEATABLE READ`**：普通 `SELECT` 走**一致性非锁定读**（consistent nonlocking read），复用 `ReadView`；但 `UPDATE`、`DELETE` 及 `SELECT ... FOR UPDATE` 属于**锁定读 / 当前读**（current read），引擎直接读取最新已提交版本并施加行锁与[临键锁](/posts/database-internals/transactions-isolation-anomalies/#幻读防护与-postgresql-显式锁模式)（Next-Key Lock）[^12]。由于修改后该行新的 `DB_TRX_ID` 被改写为 `creator_trx_id`，原本被当前事务 `ReadView` 屏蔽的其他已提交变更会随本次更新「顺带刷新」并暴露给本事务后续的普通 `SELECT`[^12]。

### 语句快照、事务快照与版本生命周期

对照[第六篇的隔离级别定义](/posts/database-internals/transactions-isolation-anomalies/#并发异常谱系与隔离级别对照)，`READ COMMITTED` 每条语句各取新快照，而 `REPEATABLE READ` 与 `SERIALIZABLE` 在第一条查询或修改语句（不是 `BEGIN` 时刻）固定整个事务的快照[^2]。下图串联订单 `42` 从插入 `I`、同页 HOT 更新 `U`、删除 `D` 到三份快照判定及回收的完整生命周期：

```mermaid title="同一订单在三个快照中是否可见" description="索引从原槽位进入同页 HOT 版本链。S1、S2、S3 以虚线观测各自快照可见的结果，版本本身沿实线经历更新、标记删除并在清理边界越过删除事务 D 后被 VACUUM 回收。"
flowchart TB
 idx["索引指向订单 42<br/>原槽位 (0,1)"] --> v1["v1 · pending<br/>xmin=I，xmax=U"]
 v1 -.->|读取| s1["S1 看见 v1<br/>U 尚未提交"]
 v1 -->|同页 HOT 更新| v2["v2 · paid<br/>xmin=U，xmax=D"]
 v2 -.->|读取| s2["S2 看见 v2<br/>D 尚未提交"]
 v2 -->|删除提交| del["v2 标记删除<br/>xmax=D 已提交"]
 del -.->|读取| gone["S3 查无此行"]
 del -->|清理边界越过 D| clean["VACUUM 清理死版本<br/>页内空间可复用"]
 class idx resource
 class s1,s2,gone result
 class v1,v2,del state
```

按图追踪 `U` 更新过程中的快照 `S1`：当 `U` 已写出 `v2` 但尚未提交时，`v1` 的 `xmin=I` 对 `S1` 可见而 `xmax=U` 不可见，`v2` 的 `xmin=U` 也不可见，因此 `S1` 依然只读出 `v1`，既不漏单也不重复计数[^2]。

## VACUUM、空间膨胀与事务 ID 回卷

### 清理边界 OldestXmin 与快照保留代价

为一张表清理死元组时，PostgreSQL 必须考虑仍有机会访问这些版本的快照和其他保留者。具体界线取决于关系类型；系统目录、共享关系和普通业务表可能使用不同的下界。诊断 `VACUUM` 的 `removable cutoff` 时可逐一看以下来源[^13][^14][^snapshot-src]。

- 活跃事务与仍持有的快照：`REPEATABLE READ` / `SERIALIZABLE` 事务、`idle in transaction` 会话、执行中的 `READ COMMITTED` 查询以及未关闭的游标（`DECLARE ... CURSOR`）；相反，处于 `READ COMMITTED` 的连接在单句结束并进入空闲等待且无游标、未分配 XID 时会清零 `MyProc->xmin`，不会拖住清理边界[^9][^13]。
- `pg_prepared_xacts` 里的未决两阶段提交（2PC）预备事务[^13]。
- 物理备库与物理复制槽：**仅当**备库开启 `hot_standby_feedback = on` 时，备库当前 `backend_xmin` 才会回传主库并钉住 `OldestXmin`（详见[热备查询冲突与复制反馈](/posts/database-internals/replication-ha-consensus-foundations/#字节积压延迟统计与热备查询冲突)）[^14]。
- **逻辑复制槽**：无论消费端是否在线，逻辑复制槽始终需要解析系统目录历史，因此会持续钉住 `catalog_xmin`（在导出初始快照期间也同时钉住 `xmin`）[^14]。

持续更新时，保留旧快照会使本可回收的空间暂时无法复用。诊断业务表膨胀时，应分别检查槽位的 `xmin` 和 `catalog_xmin`。仅系统目录的旧版本受后者约束[^14]。

### 页内剪枝、VACUUM 与在线重建

工程上必须区分三类清理的锁粒度、索引处理与文件体积行为[^6][^13][^15][^16]：

| 清理方式 | 持有表锁 | 二级索引处理 | 空间去向与适用条件 |
| --- | --- | --- | --- |
| **页内剪枝**（Page Pruning） | 随访问表的语句持表锁，剪枝另需页级清理锁 | 同时处理 HOT 与非 HOT 死元组，不扫索引树：被索引引用的死元组行指针改为 `LP_DEAD`（待 `VACUUM` 删索引后复位）；中间未建索引的 `HEAP_ONLY_TUPLE` 槽位直接释放为 `LP_UNUSED`；HOT 链根已死而链上仍有需保留的版本时，根槽位改为 `LP_REDIRECT`。若整条链都可清理，仍有索引引用的根槽位标为 `LP_DEAD` | 立即可供同一堆页内后续更新复用 |
| **标准 `VACUUM` / `autovacuum`** | `SHARE UPDATE EXCLUSIVE`（不挡普通读写） | 批量删除指向死元组的索引条目（PG 17+ 以可扩展基数树 `TidStore` 收集死 `ctid`，摆脱旧数组 `1 GiB` 内存上限） | 登记进[空闲空间映射（FSM）](/posts/database-internals/storage-pages-tuples-heap-files/#三层-fsm-最大值树与-32-字节量化)供本表复用；仅截断末尾全空页，通常不缩文件体积 |
| **`VACUUM FULL`** | `ACCESS EXCLUSIVE`（阻塞全表读写） | 全量重建新堆文件与所有索引，彻底消除膨胀 | 归还空间给操作系统（需保留约一倍额外磁盘空间） |

常规 `VACUUM` 还会更新**可见性映射**（Visibility Map，VM）：将全部元组对所有人可见的页标为 `all-visible`（全冻结时再标 `all-frozen`）[^17]。后续常规 `VACUUM` 通常可跳过 `all-visible` 页（在 PG 18 下仅按积极冻结失败率预算抽扫未全冻结页），同时这枚位图也是[只读索引扫描（Index-Only Scan）](/posts/database-internals/indexes-btree-lsm-concurrency/#物理布局优化后缀截断去重与复合索引)免回表核查堆可见性的核心凭证[^17]。

### 32 位事务 ID 回卷与冻结（FREEZE）

PostgreSQL 元组头的 `xmin`/`xmax` 仅占 32 位无符号整数（保留 `0=Invalid`、`1=Bootstrap`、`2=Frozen`），采用**模 $2^{32}$ 半空间算术**判断先后：前方约 $2^{31}$（21 亿）个 XID 算“未来”，后方约 $2^{31}$ 个算“过去”[^13]。若放任历史元组不加处理，当新事务越过 $2^{31}$ 步来到圆环对侧时，旧 `xmin` 会落入“未来半区”，导致已提交的历史数据在所有新查询面前凭空消失——这就是**事务 ID 回卷**（XID Wraparound）[^13]。

因此 `VACUUM` 在元组年龄跨过 `vacuum_freeze_min_age`（默认 5000 万）时执行**冻结**（freezing）：保留原始 `xmin` 供排查的同时，在 `t_infomask` 同时置位 `HEAP_XMIN_COMMITTED | HEAP_XMIN_INVALID`（`HEAP_XMIN_FROZEN`），向一切后续读者宣告该版本自太古即已提交[^5][^13]。各表未冻结普通 XID 的保守下界记于 `pg_class.relfrozenxid`；当表龄跨过 `vacuum_freeze_table_age`（默认 1.5 亿）时，常规 `VACUUM` 升级为积极扫描以推进 `relfrozenxid`，而逼近 `autovacuum_freeze_max_age`（默认 2 亿）时即使表禁用了自动清理，内核仍会强制拉起抗回卷 `autovacuum`[^13]。

为了把 1.5 亿年龄触发全表冻结的 I/O 尖峰均摊到平时，PostgreSQL 18 引入了**积极冻结**（Eager Freezing）：普通非积极 `VACUUM` 扫描时也会顺手尝试冻结仅标 `all-visible` 尚未 `all-frozen` 的页面；当某一区段内因活跃事务阻拦导致冻结失败率超过 `vacuum_max_eager_freeze_failure_rate`（默认 `0.03`，设为 `0` 可禁用）时立即退避，避免在高频热表上白费扫描[^13]。对于大量使用行共享锁的负载，还须同时监控 `pg_class.relminmxid` 对应的 32 位 `MultiXactId` 回卷，其冻结分别受 `vacuum_multixact_freeze_min_age`（默认 500 万）、`vacuum_multixact_freeze_table_age`（默认 1.5 亿）与 `autovacuum_multixact_freeze_max_age`（默认 4 亿）约束[^13]。

:::warning[长事务、孤立预备事务与失效复制槽的组合风险]
冻结边界同样受 `OldestXmin`（以及最老活跃多事务下界）约束。若一条僵死的长事务、未决两阶段提交或废弃复制槽长期阻碍推进，PostgreSQL 会在距离真实回卷仅剩 300 万个事务时直接拒绝需要分配新 XID 的写入命令，并报错 `ERROR: database is not accepting commands that assign new transaction IDs to avoid wraparound data loss in database "..."`（早期老版本报错不含 `that assign new transaction IDs`）[^13]。此时纯 `SELECT` 只读查询与手工 `VACUUM` 依然可以正常运行——仅在 PostgreSQL 8.3 之前的早期版本才必须停库进单用户模式；在现代 PostgreSQL（含 PostgreSQL 18）中，官方建议保持正常多用户模式运行，先终止阻塞会话、清理孤立预备事务或删除废弃复制槽，再以超级用户连接执行 `VACUUM`恢复写入，仅把停库进单用户模式（`postgres --single`）留作最后兜底手段[^13]。生产库务必设置 `idle_in_transaction_session_timeout` 并监控 `age(datfrozenxid)`、`age(relfrozenxid)` 与复制槽延迟。
:::

## 快照隔离的写偏差与 SSI 反依赖机制

### 快照隔离（SI）、First-Committer-Wins 与写偏差

事务级快照外加**先提交者胜**（First-Committer-Wins，FCW；PostgreSQL `REPEATABLE READ` 实现为并发写同一行等待，先提交后向后者抛 `40001`）构成**快照隔离**（Snapshot Isolation，SI）[^2][^3]。SI 能阻止脏读、脏写、不可重复读、读偏差、丢失更新与快照下幻读，却依然**不是可串行化**。

沿用“订单队列至少一人在线”的排班场景[^18]：`roster` 表 `id=1` 与 `2` 初始均在线。甲与乙同时读到在线数为 `2`，于是甲只更新 `id=1` 下线，乙只更新 `id=2` 下线。双方改写互不相交的行，FCW 完全放行，最终双双提交导致无人值班——这正是**写偏差**（Write Skew）[^2][^3][^18]。在 PostgreSQL `REPEATABLE READ` 下，两个事务即使用 `SELECT ... FOR UPDATE` 锁同一行，只要保护行没有被更新，等待者获得锁后仍可沿用旧快照，看到 2 人并让第二个人下线。要物化写冲突，让两者先实际更新同一保护行的版本号，再判断人数；遇到 `40001` 时从事务开头重试。也可改用下文的 `SERIALIZABLE`。共享保护行会降低并发度，涉及动态分组时还要保证不同写者选择同一受保护范围。

### rw-反依赖与 Cahill / Ports-Grittner 危险结构

串行化图用三类边记录版本之间的约束[^19][^20][^21]：

- $T_1 \xrightarrow{ww} T_2$：$T_2$ 写入了同一对象的后续版本。
- $T_1 \xrightarrow{wr} T_2$：$T_2$ 读到了 $T_1$ 写入的版本。
- $T_1 \xrightarrow{rw} T_2$：$T_1$ 读到旧版本，$T_2$ 写入的新版对它的快照不可见。这是**读写反依赖**（rw-antidependency）。要用串行顺序解释这次读取，$T_1$ 必须排在 $T_2$ 前面。

Fekete、O'Neil 与 O'Neil 先揭示了纯只读事务在 SI 下也会破坏可串行化[^19]，随后 Fekete 等人证明快照隔离下的任何非串行化环至少包含两条连续的读写反依赖。Cahill 等人把这种**危险结构**（dangerous structure）作为 SSI 的在线检测目标[^20][^22]：

$$
T_1 \xrightarrow{rw} T_2 \xrightarrow{rw} T_3
$$

两个事务也能构成环，此时 $T_3$ 与 $T_1$ 是同一个事务。更强的条件是，环中至少有一组这样的相邻反依赖，其 $T_3$ 是环中最早提交的事务；若 $T_1$ 只读，$T_3$ 还必须在 $T_1$ 取得快照前就已提交。PostgreSQL 用这些约束排除一部分无害交错[^21]。

两条连续的反依赖只是必要条件。若图中只有这两条边，$T_1,T_2,T_3$ 仍是合法的串行顺序。SSI 为了不必保存整张图，会在无法排除环时让一个尚可中止的事务以 `40001` 失败。错误可能出现在读取、写入或提交时，取决于何时发现冲突。下面给出一种具体交错[^18][^21]。

```mermaid title="双值班员写偏差中的 rw-反依赖闭环与 SSI 中止" description="A 与 B 取同一快照并分别读取两行（获得非阻塞 SIReadLock），读到在线人数均为 2。A 更新 id=1 后产生 B→A 的 rw 反依赖；B 更新 id=2 后产生 A→B 的 rw 反依赖。A 先行提交，此时 B 同时拥有入边 A→B 与指向已提交 A 的出边 B→A，满足 Ports-Grittner 危险结构，SSI 在 B 提交时抛出 40001 中止并保留 1 人在线。"
sequenceDiagram
  participant A as 会话 A (T100)
  participant DB as PostgreSQL SSI (SIReadLock)
  participant B as 会话 B (T101)
  A->>DB: BEGIN SERIALIZABLE; SELECT count(*) → 2
  B->>DB: BEGIN SERIALIZABLE; SELECT count(*) → 2
  Note over DB: 记录 A、B 的读取范围覆盖这两行
  A->>DB: UPDATE id=1 (online=false)
  Note over DB: B 曾读旧版 row 1 → 记录 B --rw--> A
  B->>DB: UPDATE id=2 (online=false)
  Note over DB: A 曾读旧版 row 2 → 记录 A --rw--> B
  A->>DB: COMMIT → 成功
  B->>DB: COMMIT → 检查提交条件
  DB-->>B: ERROR 40001 (ROLLBACK)
```

### SIReadLock 谓词锁、锁升级误报与只读安全快照

PostgreSQL 的 `SERIALIZABLE` 使用非阻塞谓词锁 `SIReadLock` 捕捉 `rw` 边[^18][^21]。它不像[第六篇的 `FOR UPDATE` 行锁](/posts/database-internals/transactions-isolation-anomalies/#幻读防护与-postgresql-显式锁模式)那样阻塞写者，只记录“某事务读过哪些元组、索引页或表”，并在提交后继续保留到所有时间重叠的可串行化事务退出[^18][^21]。

`SIReadLock` 受三级配额控制升级：`max_pred_locks_per_page`（默认 `2`，同页被锁元组超限升为页级锁）、`max_pred_locks_per_relation`（默认 `-2`，表示单关系所锁页/元组数超过 `max_pred_locks_per_transaction / 2` 时升为整表锁）以及总配额 `max_pred_locks_per_transaction`[^18][^21]。顺序扫描直接记录表级读取，B+ 树索引扫描则可在叶页记录读取范围。锁覆盖面一旦扩大，互不冲突的事务更容易被纳入同一危险结构，进而触发 `40001`[^18][^21]。

长报表可以选择 `SERIALIZABLE READ ONLY DEFERRABLE`。第一次取得快照时，数据库可能等待并发读写事务的结局，判断这个候选快照能否安全使用，必要时重新取样。一旦获得安全快照，此事务可以免去常规 SSI 跟踪，也不会因 SSI 的保守判定而失败[^2][^21]。

普通可串行化事务仍需能处理 `40001`。例如值班员下线请求应重新开启事务、重数在线人数，再决定是否执行更新；照抄上一次的更新会绕开人数检查。

## 实验：保留快照回收与 SSI 写偏差验证

### 实验一：PostgreSQL 快照保留与 VACUUM (VERBOSE)

在新建一次性 PostgreSQL 18 测试库打开两个 `psql -X` 会话 `A`、`B`（使用有权调用 `pageinspect` 的实验管理员账号，默认自动提交；关掉测试表 `autovacuum` 只为对比两次手工清理，非生产建议）[^13][^15]：

```sql
-- A
CREATE EXTENSION IF NOT EXISTS pageinspect;
CREATE TABLE orders_v (id int PRIMARY KEY, state text NOT NULL)
  WITH (autovacuum_enabled = false);
INSERT INTO orders_v VALUES (42, 'pending');
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT ctid, xmin, xmax, state FROM orders_v WHERE id = 42;
SELECT pg_current_xact_id_if_assigned() AS before_write_xid,
       pg_current_snapshot() AS snap,
       pg_snapshot_xmin(pg_current_snapshot()) AS snap_xmin,
       pg_snapshot_xmax(pg_current_snapshot()) AS snap_xmax;
```

切换到 `B` 更新状态、观察新分配的 `xid8` 与快照 `xip` 列表，再独立执行 `VACUUM (VERBOSE)`（不能包进事务块）[^15]：

```sql
-- B
BEGIN ISOLATION LEVEL REPEATABLE READ;
UPDATE orders_v SET state = 'paid' WHERE id = 42;
SELECT pg_current_xact_id() AS b_xid,
       pg_current_snapshot() AS b_snap,
       array(SELECT * FROM pg_snapshot_xip(pg_current_snapshot())) AS b_xip;
SELECT ctid, xmin, xmax, state FROM orders_v WHERE id = 42;
COMMIT;
VACUUM (VERBOSE) orders_v;
```

回到 `A` 在旧快照内复读并用 `pageinspect` 检查物理页槽位提示位，随后提交、新开只读确认并二次清理[^23]：

```sql
-- A
SELECT ctid, xmin, xmax, state FROM orders_v WHERE id = 42;
SELECT lp, lp_flags, t_xmin, t_xmax, t_ctid, t_infomask,
       raw_flags, combined_flags
FROM heap_page_items(get_raw_page('orders_v', 0)),
     LATERAL heap_tuple_infomask_flags(t_infomask, t_infomask2);
COMMIT;
SELECT ctid, xmin, xmax, state FROM orders_v WHERE id = 42;
VACUUM (VERBOSE) orders_v;
```

在 PostgreSQL 18.6 上按此顺序操作，`A` 三次查询依次读到 `pending`、`pending`、`paid`，`B` 读到自己写入的 `paid`。第一次清理时，旧版仍要服务于 `A` 的快照；第二次清理时，若没有其他保留者，空间即可复用。具体槽位、提示位和 XID 随运行而变。这里 `A` 仅读取，所以 `before_write_xid` 为 `NULL`，也不会作为已分配顶层 XID 出现在 `B` 的 `b_xip` 列表里；它依然能以持有快照的方式延迟回收[^8][^13]。

### 实验二：PostgreSQL SERIALIZABLE 与 REPEATABLE READ 对照

仍在同一测试库由 `A` 建立 `roster` 表，随后按表格逐行在 `A`、`B` 交错执行（步骤 3、4 的业务前提均为步骤 2 计数 > 1）[^2][^18]：

```sql
-- A (初始化)
CREATE TABLE roster (id int PRIMARY KEY, online boolean NOT NULL);
INSERT INTO roster VALUES (1, true), (2, true);
```

| 步骤 | 会话 `A` | 会话 `B` |
| --- | --- | --- |
| 1 | `BEGIN ISOLATION LEVEL SERIALIZABLE;` | `BEGIN ISOLATION LEVEL SERIALIZABLE;` |
| 2 | `SELECT count(*) FROM roster WHERE online;` | `SELECT count(*) FROM roster WHERE online;` |
| 3 | `UPDATE roster SET online = false WHERE id = 1;` | |
| 4 | | `UPDATE roster SET online = false WHERE id = 2;` |
| 5 | `COMMIT;` | |
| 6 | | `COMMIT;` |
| 7 | | `\echo :SQLSTATE :LAST_ERROR_SQLSTATE` |

第一轮应观察到双方步骤 2 均读到 `2`，随后 `A` 提交而 `B` 报错 `40001`（步骤 7 的 `psql` 变量 `:SQLSTATE` 与 `:LAST_ERROR_SQLSTATE` 在出错后立即打印即为 `40001 40001`[^24]），库内最终在线人数为 `1`。事务外重置 `UPDATE roster SET online = true;` 后将 `SERIALIZABLE` 换为 `REPEATABLE READ` 原样重跑：双方改写不同主键均顺利提交，最终 `SELECT count(*) FROM roster WHERE online;` 得 `0`。实验结束后退出会话并销毁测试库。

## 总结

订单的两次合法读数来自同一条规则。财务保留的快照看不到收银员的提交，所以旧版 `pending` 仍然有效；新事务可以读到更新后的 `paid`。数据库必须等到旧快照用完，才能复用原来那份数据所占的空间。

快照固定了读者能看见的版本，跨行约束仍取决于并发写入的关系。值班员实验中，两处更新各自合法，放在一起却没有可解释的串行顺序。SSI 检测到这样的风险后，应用重新读取人数才能正确决定是否下线。若数据页尚在内存时数据库崩溃，持久化又如何兑现？下一篇讨论[预写日志与崩溃恢复](/posts/database-internals/wal-aries-crash-recovery/)。

## 延伸阅读

- Dan R. K. Ports & Kevin Grittner, [Serializable Snapshot Isolation in PostgreSQL](https://arxiv.org/abs/1208.4179)（VLDB 2012）——完整论证提交序剪枝定理、`SIReadLock` 粒度升级、只读安全快照及 PostgreSQL 工程实现。
- Michael J. Cahill, Uwe Röhm, Alan Fekete, [Serializable Isolation for Snapshot Databases](https://dl.acm.org/doi/10.1145/1620585.1620587)（ACM TODS 2009）——首次提出在线检测双跳 `rw` 危险结构的 SSI 算法原型。
- PostgreSQL 18 源码文档 [README-SSI](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/lmgr/README-SSI) 与 [Routine Vacuuming](https://www.postgresql.org/docs/18/routine-vacuuming.html)——深入了解谓词锁内存上限调优与生产库防膨胀、防 XID 回卷巡检指标。

[^1]: [CMU 15-445/645, Multi-Version Concurrency Control](https://15445.courses.cs.cmu.edu/fall2025/notes/20-multiversioning.pdf)——系统对比 Append-Only（O2N 与 N2O）、Time-Travel 与 Delta 存储模型在读写路径、索引维护与垃圾回收上的权衡。

[^2]: [PostgreSQL 18, Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)——规定语句级与事务级快照取得时机、`REPEATABLE READ` 并发更新 `40001` 错误及 `SERIALIZABLE` / `READ ONLY DEFERRABLE` 语义。

[^3]: Hal Berenson 等，[A Critique of ANSI SQL Isolation Levels](https://www.microsoft.com/en-us/research/publication/a-critique-of-ansi-sql-isolation-levels/)（SIGMOD 1995）——定义快照隔离（SI）的 First-Committer-Wins 规则并揭示其在不相交写入上允许写偏差的缺陷。

[^4]: [PostgreSQL 18, System Columns](https://www.postgresql.org/docs/18/ddl-system-columns.html)——定义堆表隐藏列 `xmin`、`xmax`、`cmin`/`cmax` 与易变的物理位置 `ctid`。

[^5]: PostgreSQL 18 源码头文件，[HeapTupleHeaderData (`htup_details.h`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/include/access/htup_details.h)——列出 `t_ctid`、`t_infomask` 提示位、`HEAP_XMAX_LOCK_ONLY`、`HEAP_XMAX_IS_MULTI` 与 `HEAP_XMIN_FROZEN` 定义。

[^6]: [PostgreSQL 18, Heap-Only Tuples (HOT)](https://www.postgresql.org/docs/18/storage-hot.html)与源码实现 [Heap Page Pruning (`pruneheap.c`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/pruneheap.c)——解释 HOT 更新的同页空间、汇总索引例外以及页内剪枝对 `LP_DEAD`、`LP_UNUSED` 与 `LP_REDIRECT` 的状态转换。

[^7]: [MySQL 8.4, InnoDB Multi-Versioning](https://dev.mysql.com/doc/refman/8.4/en/innodb-multi-versioning.html) 与 [ReadView 类定义](https://dev.mysql.com/doc/dev/mysql-server/8.4.13/classReadView.html)——描述聚簇索引 `DB_TRX_ID`/`DB_ROLL_PTR`、`ReadView` 成员与逆向 Undo 判定、`insert undo`/`update undo`、`purge` 与 History List Length 及二级索引 `PAGE_MAX_TRX_ID` 触发回表的机制。

[^8]: [PostgreSQL 18, Transaction ID and Snapshot Information Functions](https://www.postgresql.org/docs/18/functions-info.html#FUNCTIONS-PG-SNAPSHOT)——定义 `vxid`、`xid`、`xid8`、`pg_current_xact_id()`、`pg_current_snapshot()` 与 `pg_snapshot` 三元组可见性语义。

[^9]: PostgreSQL 18 源码实现，[Heap Visibility (`heapam_visibility.c`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/heapam_visibility.c)与 [Process Cache (`proc.h`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/include/storage/proc.h)——实现 MVCC 命令序号 `cid` 可见性、CLOG 与提示位设置、`MyProc->xmin` 回收以及 `PGPROC_MAX_CACHED_SUBXIDS = 64` 溢出回退 `pg_subtrans` 逻辑。

[^10]: [PostgreSQL 18, WAL Settings (`wal_log_hints`)](https://www.postgresql.org/docs/18/runtime-config-wal.html)——说明设置提示位标脏页面及启用 `wal_log_hints` 或校验和后产生 `XLOG_FPI_FOR_HINT` 全页写日志的条件。

[^11]: [PostgreSQL 18, `initdb`](https://www.postgresql.org/docs/18/app-initdb.html)——说明 PostgreSQL 18 起默认启用 `data_checksums`（可通过 `--no-data-checksums` 关闭）的初始化行为。

[^12]: [MySQL 8.4 Reference Manual, Consistent Nonlocking Reads](https://dev.mysql.com/doc/refman/8.4/en/innodb-consistent-read.html)——阐述 InnoDB `REPEATABLE READ` 下普通 `SELECT` 复用快照而 `UPDATE`/`DELETE` 采用当前读并令自身修改及受影响行新版本对后续 `SELECT` 可见的行为。

[^13]: [PostgreSQL 18, Routine Vacuuming](https://www.postgresql.org/docs/18/routine-vacuuming.html)——解释 `OldestXmin`（`removable cutoff`）、`TidStore`、`vacuum_freeze_table_age`、PostgreSQL 18 积极冻结 `vacuum_max_eager_freeze_failure_rate`、MultiXact 冻结参数与现代多用户模式下的回卷恢复流程。

[^14]: [PostgreSQL 18, Replication Slots](https://www.postgresql.org/docs/18/logicaldecoding-explanation.html)与 [High Availability Hot Standby](https://www.postgresql.org/docs/18/hot-standby.html)——说明物理复制槽配合 `hot_standby_feedback` 转发 `xmin` 以及逻辑复制槽持续固定 `catalog_xmin` 的机制。

[^15]: [PostgreSQL 18, `VACUUM` Reference](https://www.postgresql.org/docs/18/sql-vacuum.html)——对比常规 `VACUUM` 与 `VACUUM FULL` 持锁及空间去向，并规定 `VACUUM` 不能运行在显式事务块内。

[^16]: PostgreSQL 18 源码实现，[Lazy Vacuum (`vacuumlazy.c`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/access/heap/vacuumlazy.c)——实现并发 `VACUUM` 对 `LP_DEAD` 的二轮清扫、未满页内回收边界判断以及 `VACUUM (VERBOSE)` 中 `dead but not yet removable` 计数。

[^17]: [PostgreSQL 18, Visibility Map](https://www.postgresql.org/docs/18/storage-vm.html)——定义 `all-visible` 与 `all-frozen` 两级位图如何加速 `VACUUM` 跳过与支撑 Index-Only Scan。

[^18]: PostgreSQL 18 源码文档，[Serializable Snapshot Isolation (`README-SSI`)](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/lmgr/README-SSI)——详述 `SIReadLock` 非阻塞谓词锁、`max_pred_locks_per_page`/`per_relation` 粒度升级、索引页锁防幻读及提交后保留期。

[^19]: Alan Fekete、Elizabeth O'Neil、Patrick O'Neil，[A Read-Only Transaction Anomaly Under Snapshot Isolation](https://dl.acm.org/doi/10.1145/1031570.1031573)（ACM SIGMOD Record 2004）——构造并证明即使所有写事务之间可串行化，纯只读事务在 SI 下仍可能观察到非串行化状态的三事务只读异常。

[^20]: Alan Fekete 等，[Making Snapshot Isolation Serializable](https://dl.acm.org/doi/10.1145/1071610.1071615)（ACM TODS 2005）——形式化定义 `ww`/`wr`/`rw` 依赖边，证明 SI 序列化环必含相邻双 `rw` 边并完整分析只读异常条件。

[^21]: Dan R. K. Ports & Kevin Grittner，[Serializable Snapshot Isolation in PostgreSQL](https://arxiv.org/abs/1208.4179)（VLDB 2012）——给出提交序危险结构判定（含已提交枢轴的对称检查）、假阳性来源及 `GetSafeSnapshot()` 安全快照等待语义证明。

[^22]: Michael J. Cahill 等，[Serializable Isolation for Snapshot Databases](https://dl.acm.org/doi/10.1145/1620585.1620587)（ACM TODS 2009）——提出跟踪进出 `rw`-反依赖来发现危险结构的 SSI 算法原型。

[^23]: [PostgreSQL 18, `pageinspect`](https://www.postgresql.org/docs/18/pageinspect.html)——提供 `heap_page_items()`、`get_raw_page()` 与 `heap_tuple_infomask_flags()` 查看堆页行指针状态与元组头提示位。

[^24]: [PostgreSQL 18, `psql`](https://www.postgresql.org/docs/18/app-psql.html)——说明内置变量 `SQLSTATE` 与 `LAST_ERROR_SQLSTATE` 在捕获最近报错状态码时的区别与用法。

[^snapshot-src]: [PostgreSQL 18, `procarray.c`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/storage/ipc/procarray.c) 中的 `GetSnapshotData` 计算主库快照边界，`ComputeXidHorizons` 区分共享关系、系统目录与数据表的清理边界。
