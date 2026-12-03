---
title: "数据库内核（十）：分区、分片重平衡与分布式事务"
description: "从订单分区与跨节点分片出发，解释路由、在线迁移的写屏障，以及两阶段提交和 Saga 如何处理失败。"
publishDate: "2027-01-16T12:00:00+08:00"
tags: ["database", "go", "python"]
---

财务要核对一月份的订单总额，客服却只拿着订单号 `501` 来查明细。订单表按月份分区后，财务查询只需扫一月分区。如果订单按租户分到几台服务器，客服缺少租户编号时，可能要向每台服务器查一次。前一种拆分决定同一实例扫哪些表，后一种拆分决定请求发给哪些节点。

[复制与故障切换](/posts/database-internals/replication-ha-consensus-foundations/#单主多主与无主复制模型)发生在一个分片的多个副本之间，而多个分片各自拥有一部分数据。增加分片时，旧节点仍可能收到写入；跨分片下单时，一边出故障，另一边还得知道能否提交。

## 单库分区裁剪与跨节点分片边界

路由器先确定请求属于哪个分片，再由该分片的主库处理。图中的实线跟踪请求和复制，虚线表示一段键范围迁往新分片；跨分片原子提交还需要协调多个主库，后面的两阶段提交图单独展开这条路径[^distributed]。

```mermaid title="分片路由、复制与键范围迁移" description="路由器按键选择主库。A、B 的备库各自接收所属主库的 WAL。只有虚线跨越分片，表示 B 将部分键的所有权移交给 C。"
flowchart TB
  router["路由器"] --> orders["主库 A<br/>订单"]
  router --> stock["主库 B<br/>库存"]
  orders -->|WAL| repA["备库"]
  stock -->|WAL| repB["备库"]
  stock -.->|移交| shardC["C"]
  class router actor
  class orders,stock,repA,repB resource
  class shardC result
```

### 声明式表分区与编译期、执行期裁剪

在单台 PostgreSQL 18 实例中，可以把逻辑表 `orders` 声明为父表，再按范围（`RANGE`）、列表（`LIST`）或哈希（`HASH`）三种方式拆分子分区[^pg]。以按 `day` 做范围分区为例，真正存储堆元组与索引的是 `jan`、`feb` 等子分区表：一月分区覆盖左闭右开区间 `[2027-01-01, 2027-02-01)`，二月从 `2027-02-01` 开始。插入 `2027-02-01` 的订单时，引擎自动把它路由进 `feb`，绝不会在两个子表各存一份；若没有任何子分区（且未定义 `DEFAULT` 分区）能接纳该值，写入直接报错拒绝[^pg]。

PostgreSQL 18 提供 `ATTACH PARTITION` 和 `DETACH PARTITION`。要改变既有范围，可在维护事务中拆下旧表、迁移数据并挂接新表。允许持续写入时还要处理切换期间落入该范围的写请求[^pg]。

当查询携带条件 `WHERE day >= DATE '2027-01-01' AND day < DATE '2027-02-01'` 时，优化器可以直接证明二月及以后各子分区的下界都大于或等于查询的排他上界、不可能出现匹配行，从而跳过这些子表——这叫**分区裁剪**（partition pruning），PostgreSQL 18 默认开启 `enable_partition_pruning = on`[^pg]。**分区裁剪依靠的是区间边界的逻辑证明，而不是子表上的 B-树索引**：即使计划节点对 `jan` 选择了全表顺序扫描（`Seq Scan on jan`），依然已经成功排除了 `feb`；反之，在每张子表上给 `id` 建好 B-树索引，仅凭 `WHERE id = 501` 仍无法推知该行落在哪一个月，必须依次检索所有子分区[^pg]。

PostgreSQL 18 区分**编译期裁剪**（planning-time pruning）与**执行期裁剪**（execution-time pruning），其中执行期裁剪又按参数获知时机细分为两个阶段[^pg]：

- 编译期裁剪：查询条件为常量或 `IMMUTABLE` 表达式时，优化器在生成执行计划前就剔除无关子表；被排除的子表压根不会出现在计划树中，执行期也无需对其加锁[^pg]。
- 执行器初始化阶段裁剪（initialization-time pruning）：当条件依赖 `PREPARE`/`EXECUTE` 通用计划（generic plan）的绑定参数等初始化时已知的值时，计划树的 `Append` / `MergeAppend` 节点在规划期仍保留候选子表；待到执行器初始化子计划前，立即剪除无关分区。在 `EXPLAIN (ANALYZE)` 输出中，`Append` 节点会显示 `Subplans Removed: N`，而被移除的子分区扫描节点不会出现在最终计划树里（但因规划期仍挂在树上，执行启动前仍需先获取其表锁）[^pg]。
- 实际执行重扫阶段裁剪（execution-time rescan pruning）：当条件依赖随外层迭代不断变化的参数（例如 `Nested Loop` 连接的内表参数化扫描或关联子查询）时，执行器必须先初始化全部候选子表，并在每次重扫时动态跳过不匹配分区；整轮执行一次都未命中的子表会保留在 `EXPLAIN (ANALYZE)` 计划树中，并标记为 `(never executed)`[^pg]。

### 单节点分区与分布式分片的边界

单库表分区与分布式**分片**（sharding）看似都在「拆大表」，实际面对的资源瓶颈完全不同：

| 对比维度 | 单库声明式表分区 | 分布式跨节点分片（Sharding） |
| --- | --- | --- |
| 故障域与硬件资源 | 共享同一台机器 CPU、内存、I/O 与一条 WAL 流 | 分布在无共享（shared-nothing）的独立节点或副本集上 |
| 解决的核心痛点 | 降低单棵 B-树高度、缩小 `VACUUM` 范围、秒级 `DROP` 历史分区 | 突破单主写入吞吐天花板、分散海量存储与内存热点 |
| 与复制的关系 | 同一份分区树整体随物理流复制到备机 | 复制拷贝同一所有者的状态，分片拆分不同键范围的所有权 |
| 跨组查询与事务成本 | 仍在同一本地锁管理器与单一事务快照内完成 | 涉及网络扇出、分布式连接、重平衡窗口与跨节点协调提交 |

换言之，如上一篇所述，在分片 B 后面加挂两台只读备机，能分担读流量和提供故障切换容灾，却无法分摊分片 B 主库的写入压力；只有把 `[50, 75)` 这段键范围的所有权迁给分片 C，才能把这个范围的后续写入交给 C；具体分走多少流量取决于键的热度。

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

用 Python 标准库构造可重复的散列环。固定 6 个节点和 10,000 个订单键，只改每个节点的环点数，再比较最忙与最闲分片收到的键数。

```python title="vnode_skew.py"
from __future__ import annotations

import bisect
import hashlib


def hash_pos(key: str) -> int:
    digest = hashlib.md5(key.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big")


def vnode_skew(
    nodes: list[str], vnodes: int, n_keys: int = 10000
) -> tuple[float, int, int]:
    if len(set(nodes)) != len(nodes) or not nodes or vnodes < 1 or n_keys < 1:
        raise ValueError('Use distinct nodes and positive vnode and key counts')
    ring = sorted((hash_pos(f"{n}#v{i}"), n) for n in nodes for i in range(vnodes))
    positions = [pos for pos, _ in ring]
    counts = {n: 0 for n in nodes}
    for k in range(n_keys):
        idx = bisect.bisect_left(positions, hash_pos(f"order:{k}")) % len(ring)
        counts[ring[idx][1]] += 1
    lo, hi = min(counts.values()), max(counts.values())
    return (round(hi / lo, 2) if lo else float('inf')), lo, hi


if __name__ == "__main__":
    for v in (1, 100):
        ratio, lo, hi = vnode_skew(["S1", "S2", "S3", "S4", "S5", "S6"], vnodes=v)
        print(f"vnode_skew v={v:<3} ratio={ratio} min={lo} max={hi}")
```

在 Python 3.9.6 与 Python 3.14.0 下运行得到的完全一致输出如下：

```text
vnode_skew v=1   ratio=11.14 min=334 max=3721
vnode_skew v=100 ratio=1.28 min=1427 max=1824
```

同一组键从每节点 1 个环点增至 100 个后，最大与最小负载比从 `11.14` 降到 `1.28`。这组固定输入展示了变化方向；两个观测点无法用来估计随机环的方差，也无法预测有热键时的请求负载。

### 文档分区本地索引与词项分区全局索引

一旦客服仅凭非分片键 `order_id = 501` 发起检索，如何在分片集群中建立二级索引？这里存在两条结构截然相反的路径，代表写入开销与读取扇出之间的硬权衡[^ddia6]：

| 对比维度 | 文档分区本地索引（Local Index） | 词项分区全局索引（Global Index） |
| --- | --- | --- |
| 索引存放位置 | 按主键/分片键与源行放在同一个分片内 | 按二级索引列本身重新分片（如按 `hash(order_id)` 路由） |
| 写入路径代价 | 纯本地原子更新：改主行与改本地索引在同一本地事务内完成 | 跨节点更新：改写分片 B 的主行时，必须同步或异步修改其他索引分片 |
| 非分片键查询方式 | **散射汇集**（scatter-gather）：路由器广播所有分片并归并结果 | 定向单分片查找：直接定位索引分片（通常还需回表主分片） |
| 尾延迟与热点风险 | 查询延迟受制于最慢分片，并发扇出放大长尾；局部强一致 | 点查可水平扩展；但低基数索引列会产生单点写热点 |

采用本地索引时，给分片 A 和分片 B 各自加上 `order_id` 的 B-树索引只能降低单机内部扫描页数，无法帮路由器免掉向全部分片广播的动作[^routing]。这还会带来显著的**长尾延迟放大**：假设单个分片超时（超过延迟预算，例如落在 P99 长尾之外）的概率为 $p$，假设各分片的超时事件相互独立。当一次散射查询同时扇出到 $K$ 个分片并等待全员返回时，只要有任意一片落入长尾就会拖慢整条请求，命中慢分片的概率上升为：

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
2. 增量日志追赶：持续读取拷贝期间 B 在该范围产生的增量操作日志（WAL / oplog）并重放至 C，缩小切换时需要补齐的变更量。
3. 写屏障排空与显式交割：到达切换临界点时，B 主节点自身对范围 `[50, 75)` 施加极短暂的**写屏障**（write barrier）——拒收或暂缓新写请求，排空已在途本地写事务，把最后一批尾部增量刷至 C 并确认追平。**原所有者 B 必须显式交出所有权**，并确保旧主重启后也会遵守交割结果，在 B 本地先推进代次或吊销该范围权限，绝不允许在 B 仍认为自己可写时就开放 C 接收写入[^migrate]。
4. 原子更新带代次的路由目录：向高可用元数据目录（通常由 [Raft 共识组](/posts/database-internals/replication-ha-consensus-foundations/#raft-共识状态机与日志安全性)维护）提交原子更新，把 `[50, 75)` 所有权从 B 改写为 C，同时递增路由版本号（`route_epoch: 1 → 2`）[^migrate]。
5. 陈旧路由器拦截与重定向：由于 B 在第 3 步已先一步推进了本地代次并放弃 `[50, 75)`，即便随后发生短暂网络分区，缓存着旧目录 `epoch = 1` 的路由器只要继续把针对租户 `52` 的读写发往 B，B 就能确定地比对本地代次与归属范围，当场拒绝并返回 `StaleConfig` / 重定向响应，强制调用方刷新路由目录后重试 C[^routing]。
6. 异步安全清理：确认不再有旧快照长读请求停留在 B 的 `[50, 75)` 范围后，后台异步删除 B 上已迁出的孤立数据[^migrate]。

把订单 `502` 和 `503` 放在屏障两侧。跟踪下面每次写入的落点，就能看出为什么 C 必须补上最后一笔增量，而 B 必须拒绝迟到的旧路由。

```mermaid title="迁移期间，订单 502 和 503 分别由谁接收" description="B 在屏障前接受 502，屏障后把它补到 C。503 在屏障期间须重试。交割后即使客户端仍访问 B，B 也会拒绝旧路由，只有 C 能接下这笔写入。"
sequenceDiagram
  participant B as 源分片 B
  participant R as 路由器
  participant C as 目标分片 C
  B->>C: 快照含 501
  R->>B: 写 502，成功
  Note over B: 立起写屏障
  R->>B: 写 503
  B-->>R: RETRY
  B->>C: 补齐 502
  Note over B,C: B 交出范围，目录切到 C
  R->>B: 旧路由重试 503
  B-->>R: STALE_ROUTE
  R->>C: 刷新路由，写 503
```

以下三个状态机用 Go 标准库表达，分别保存为各自的 `.go` 文件并执行 `go run 文件名.go`。第一个程序按顺序安排一次迟到的写：第一次复制之后把订单 `502` 写入 B，立起屏障后再次复制小范围，模拟增量日志已经追平的结果。模型省略网络、磁盘及路由目录的共识协议。

```go title="shard_epoch.go"
package main

import (
	"fmt"
	"slices"
)

type Shard struct {
	Epoch   int
	Owns    bool
	Barrier bool
	Orders  []int
}

func (s *Shard) Write(epoch, id int) string {
	switch {
	case epoch != s.Epoch || !s.Owns:
		return "STALE_ROUTE"
	case s.Barrier:
		return "RETRY"
	default:
		s.Orders = append(s.Orders, id)
		return "OK"
	}
}

func main() {
	b := Shard{Epoch: 1, Owns: true, Orders: []int{501}}
	c := Shard{Orders: slices.Clone(b.Orders)}
	b.Write(1, 502)
	fmt.Println("snapshot:", c.Orders)

	b.Barrier = true
	fmt.Println("barrier:", b.Write(1, 503))
	c.Orders = slices.Clone(b.Orders)
	b.Owns, b.Epoch = false, 2
	c.Owns, c.Epoch = true, 2
	fmt.Println("old route:", b.Write(1, 503))
	fmt.Println("new route:", c.Write(2, 503))
	fmt.Println("new owner:", c.Orders)
}
```

执行 `go run shard_epoch.go`：

```text
snapshot: [501]
barrier: RETRY
old route: STALE_ROUTE
new route: OK
new owner: [501 502 503]
```

两个结构体各自只表示待迁移的范围。最初的快照里没有 `502`。B 挡住 `503`，追平 `502` 后交出所有权；C 接管后才接受重试的 `503`。真实系统还要把屏障、归属与代次持久化，使节点重启时能恢复正确的写权限。

### 分片所有权转移与副本同步的叠放

迁移进入第 4 步后、第 6 步尚未删完之前，磁盘上会短暂并存两份 `501` 与 `502` 的物理拷贝（一份在 C 上活跃服务，一份在 B 上待删）。但查询绝不能因此把同一订单计算两次——路由器与执行层必须只采纳当前路由目录所指唯一所有者的结果，在切换尚未最终清理完成时对旧分片保留数据按所有权边界过滤[^migrate]。

这里再次看清了副本同步与所有权迁移的正交叠放：B 内部可以有 1 主 2 备确保单分片高可用，C 内部同样可以有 1 主 2 备；重平衡是在两套独立副本组之间交割一段键空间的唯一主控权，并配合显式交割与路由代次杜绝双写。

## 跨分片查询、两阶段提交与 Saga

当业务查询或写事务必须跨越分片 A（订单）和分片 B（库存）时，单机优化器与单机锁管理器不再够用。跨片修改要么依靠**两阶段提交**（Two-Phase Commit，2PC）把多个分片的提交绑定成原子决议，要么拆成由**长活事务补偿模式**（Saga）驱动的多步本地事务。在讨论这两条写协调路线前，先看读路径上的跨分片执行算子，以及支配所有分布式存储取舍的理论边界。

### 跨分片连接与两阶段聚合

分布式查询执行器处理跨分片 `JOIN` 时，依据表分布方式选择三类物理策略[^distributed]：

- **共置连接**（co-located join）：若订单主表与订单明细表采用完全相同的分片键（如 `tenant_id`）、槽位或范围边界一致、对应分区实际位于同一工作节点，且连接谓词要求两侧分片键相等，路由或协调者即可把连接直接下推到各个分片本地完成，零跨节点洗牌网络开销。
- **广播连接**（broadcast join）：当小表（如几十行仓库字典表 `warehouses`）需要与按租户切分的大表 `orders` 连接时，把小表全量广播拷贝到每个订单分片即可实现本地并行连接。
- **重分区哈希连接**（repartition / shuffle hash join）：如果按租户分片的 `orders` 与按仓库分片的 `inventory` 在 `sku_id` 上连接且双方都很大，可从各分片取出匹配行，按连接键 `hash(sku_id)` 通过网络重新分发到临时工作节点做哈希连接。其网络传输成本正比于参与连接的过滤后行数 × 行宽。

针对 `GROUP BY tenant` 等全局聚合，系统则采用**两阶段聚合**（two-phase aggregation）：先下推到各分片做局部预聚合，再由协调节点合并局部状态[^distributed]。`SUM` 与 `COUNT` 只需收集各片局部和再相加；`AVG` 必须下推收集 `(local_sum, local_count)` 二元组而非局部平均值；而精确 `COUNT(DISTINCT user_id)` 若未按 `user_id` 分片，则不能直接把各片去重计数相加，可按去重键重新分发、合并各分片的去重集合，或在允许近似时合并 HyperLogLog 摘要。

### CAP、PACELC 与一致性光谱

跨节点协作必须面对两个相互咬合的分布系统边界：

- **CAP 定理**：Gilbert 与 Lynch（2002）形式化证明了 Brewer 猜想——在异步网络里，节点间消息可能任意延迟或丢失，因此网络分区容忍性（Partition tolerance，P）是必选项而非可选项；当网络真正断开形成分区时，系统只能在**线性一致性**（Consistency，C——任意读总能看到最新已完成写入，不同于 ACID 的语义完整性约束）与**可用性**（Availability，A——所有非故障节点必返回非错误响应）之间二选一[^cap]。
- **PACELC 框架**：Abadi 把常态运行的权衡补充进来。分区时考察可用性和一致性，平时则考察跨副本协调带来的延迟。选择哪条读写路径、是否允许陈旧结果，都会影响取舍[^pacelc]。

| 代表路线 | 分区时取舍 | 常态下取舍 | 典型实现与核心机制 |
| --- | --- | --- | --- |
| PC/EC | 保一致（拒少数派） | 付同步延迟换强一致 | Google Spanner、CockroachDB、TiDB：Paxos/Raft 共识 + 2PC/TrueTime/TSO |
| PA/EL | 保可用（草率仲裁） | 异步复制换毫秒低延迟 | Amazon Dynamo：向量时钟 + 提示移交（第九篇无主仲裁模型） |

### 两阶段提交的阻塞边界、3PC 与现代加固

若一次下单必须在分片 A 写入订单，同时在分片 B 扣减库存，两个独立的本地 `COMMIT` 可能只完成一个。2PC 让事务协调者（Transaction Manager）收集两个分片的投票，再记下同一份决议[^distributed]。沿库存分片这条泳道看：从它投出 `YES` 到收到决议，中间即使断联，谁有权决定释放库存锁？

```mermaid title="两阶段提交中库存分片持锁等待的区间" description="订单和库存分片各自投票。图中只跟踪库存分片：它持久化准备记录后投 YES，并保持行锁。协调者收到全部 YES 后持久化 COMMIT，即使随后断联也能重发这份决议。"
sequenceDiagram
  participant TM as 协调者
  participant B as 库存分片 B
  TM->>B: PREPARE
  Note over B: 持久化准备记录
  B-->>TM: YES
  Note over B: 持锁等待
  Note over TM: 收齐两票
  Note over TM: 持久化 COMMIT
  TM->>B: COMMIT
  B-->>TM: 已提交并放锁
```

2PC 虽然保证了原子性，却带有经典的高阻塞风险，关键在于分清参与者崩溃与协调者崩溃的后果差异[^distributed]：

- 参与者崩溃：若分片 B 在投出 `YES` 前崩溃，协调者超时收不到赞成票，直接向全员发 `ABORT`；若 B 在持久化 `Prepared` 记录并回复 `YES` 后才崩溃，B 重启恢复时在[预写日志 WAL](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)里看到处于未决态的 `Prepared` 记录，主动向协调者询问最终决议即可继续推进。协调者通常启用**默认中止**（Presumed Abort）优化：仅在决定提交时才强制刷盘写 `COMMIT` 决议日志；若协调者崩溃前尚未落盘任何决议，重启后查询日志为空即可确定回复 `ABORT`，从而省去中止路径的同步刷盘开销[^distributed]。
- 协调者崩溃的阻塞窗口：如果分片 A、B 都已经持久记下 `Prepared` 并向协调者投了 `YES`，此时协调者突然宕机——两位参与者已经向协调者让渡了单方面回滚或提交的权利，陷入所谓的**存疑状态**（in-doubt）。在等待协调者重启读取持久决议日志期间，分片 B 既不能自作主张回滚放锁（万一协调者已持久化 `COMMIT` 会破坏原子性），也不能自行提交，只能无限期继续持有 `tx101` 在[本地锁管理器](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)中锁住的行锁与事务槽位，直接阻塞其他试图扣减同一库存 SKU 的无辜并发事务[^distributed][^prepare]。

:::warning[为什么 PostgreSQL 默认关闭 `max_prepared_transactions`]
PostgreSQL 用 `PREPARE TRANSACTION` 支持外部 XA/2PC 事务管理器，且持久化后的准备状态能在数据库重启后继续保留锁。正因遗留未决的 `pg_prepared_xacts` 记录会长期霸占行锁并锁住全局 `xmin` 水位、阻断[全库 `VACUUM` 回收死元组](/posts/database-internals/mvcc-snapshot-isolation-ssi/#vacuum空间膨胀与事务-id-回卷)，PostgreSQL 18 默认将 `max_prepared_transactions` 设为 `0` 禁用该特性，仅在接入可靠外部协调者时才按需开启并严密监控[^prepare][^maxprep]。
:::

学界曾尝试用协议本身的第三阶段消除阻塞：Dale Skeen 在 1981 年提出**三阶段提交**（Three-Phase Commit，3PC），在 `Prepared` 与 `COMMIT` 之间插入 `Pre-Commit` 缓冲阶段[^skeen3pc]。在「节点只发生停机故障（fail-stop）、消息延迟有界且没有网络分区」的理想假设下，只要任一存活节点处于 `Pre-Commit` 态，就能断定全员均已投出 `YES`，于是新接管的协调者可安全推进提交而不永久阻塞。然而一旦放入允许任意网络分区的真实异步网络，若协调者刚发出一半 `Pre-Commit` 消息便发生分区，收到 `Pre-Commit` 的分区一侧超时后会自动提交，而另一侧仍停在 `Prepared` 态且收不到消息的节点却可能超时回滚（或只得退回阻塞以防脑裂）——3PC 无法在异步分区网络里同时守住非阻塞与原子性[^paxoscommit]。

跨片协议还要回答两个不同的问题：提交决定记在哪里，以及事务按什么顺序对外可见。以下四种设计各自解决其中的一部分。

1. Paxos Commit 为每个参与者的 `Prepared` 或 `Aborted` 分别运行一个 Paxos 实例。所有实例都选定 `Prepared` 才提交，有任一 `Aborted` 就中止。多数接受者可用且通信最终及时，才能继续推进[^paxoscommit]。
2. Spanner 用 Paxos 复制每个分片，用 2PC 汇合跨片决议。协调者选取满足各参与者准备时间戳和 TrueTime 上界等约束的提交时间戳 $s$。发出成功答复前，它等到 `TT.after(s)` 为真，即此刻区间的最早时间也已超过 $s$。等待可与 Paxos 复制重叠。若另一事务在这次答复之后才开始，它必须排在已提交事务之后；显式选择过去快照的历史读仍然可以读旧版本[^spanner]。
3. CockroachDB 用混合逻辑时钟（HLC）给版本编号。新版本的时间戳若稍大于事务的读时间戳，差距又落在时钟不确定区间内，系统可能需要提高读时间戳并重试，以免漏掉在事务开始前已完成的写。这解决的是时钟误差下的读序问题，完整的隔离保证还依赖并发控制[^crdb]。
4. Percolator 的经典两阶段协议先锁定一个主键与若干从键，再以原子单行操作写入主键的提交记录。客户端失联后，其他事务可以通过主键判断已提交的从键应当向前完成；主锁仍未决时需要等待或按协议清理。TiKV 的经典乐观事务沿用此思路，由时间戳服务分配事务顺序。主键所在分片不可访问时，决议的查询仍可能阻塞[^percolator][^tikv]。

每个参与者只管理一个整数和一条准备记录，就足以区分两种崩溃时机。这里把记录留在内存中模拟重启后能读回的状态。若另一个事务已经准备，`Prepare` 直接返回 `false`；实际数据库的锁等待放在本章最后的双会话 SQL 实验观察。

```go title="twopc_recovery.go"
package main

import "fmt"

type Shard struct {
	Value int
	Owner string
	Delta int
}

func (s *Shard) Prepare(tx string, delta int) bool {
	if s.Owner != "" {
		return s.Owner == tx && s.Delta == delta
	}
	s.Owner, s.Delta = tx, delta
	return true
}

func (s *Shard) Finish(tx string, commit bool) {
	if s.Owner != tx {
		return
	}
	if commit {
		s.Value += s.Delta
	}
	s.Owner, s.Delta = "", 0
}

func main() {
	orders, stock := Shard{}, Shard{Value: 5}
	committed := make(map[string]bool)
	recoverTx := func(tx string) {
		orders.Finish(tx, committed[tx])
		stock.Finish(tx, committed[tx])
	}

	for _, tx := range []string{"before", "after"} {
		if !orders.Prepare(tx, 1) || !stock.Prepare(tx, -2) {
			panic("unexpected vote")
		}
		if tx == "after" {
			committed[tx] = true
		}
		fmt.Println(tx, "other can prepare:", stock.Prepare("other", -1))
		recoverTx(tx)
		recoverTx(tx)
		fmt.Println(tx, "orders:", orders.Value, "stock:", stock.Value)
	}
}
```

执行 `go run twopc_recovery.go`：

```text
before other can prepare: false
before orders: 0 stock: 5
after other can prepare: false
after orders: 1 stock: 3
```

两次故障都发生在参与者投票之后。第一轮没有提交决议，恢复按默认中止释放预留；第二轮能读回提交决议，恢复交付订单并扣两件库存。通知再次送达时，准备记录已经清除，金额和库存保持原值。模型假定事务 ID 唯一、准备请求先于该事务的最终通知。

### 跨分片分布式死锁：局部检测盲区与处理策略

一旦悲观分布式事务在多个分片上结合严格两阶段封锁（Strict 2PL）与 2PC，就会遇到单机锁表看不见的**跨分片分布式死锁**[^distributed]。假设并发事务 $T_1$ 先在分片 A 持锁 `k1`、再向分片 B 申请锁 `k2`，同时 $T_2$ 先在分片 B 持锁 `k2`、再向分片 A 申请锁 `k1`：

- 分片 A 的局部等待图（WFG）只看得到 $T_2 \to T_1$ 一条边；
- 分片 B 的局部等待图只看得到 $T_1 \to T_2$ 一条边。

**两张单机等待图各自完全无环**，单机死锁检测器永远无法触发拆环，双方会在跨片等待中一直卡死到超时。工程上处理跨分片死锁主要有三条路径[^distributed]：

1. 短锁等待超时（lock timeout）：简单可靠，但阈值过短会误伤正常长耗时查询，过长则会抬高尾部延迟。
2. 基于全局时间戳的无环预防：直接沿用[第六篇的 Wait-Die 与 Wound-Wait 策略](/posts/database-internals/transactions-isolation-anomalies/#时间戳预防wait-diewound-wait-与加锁排序)，为跨片事务分配全局单调启动时间戳，迫使等待边在时间戳方向上单调推进从而结构性绝环[^distributed]。
3. 分布式探测（edge chasing）：沿等待关系转发探针，识别横跨节点的环。朴素地合并不同时刻的边可能拼出幻象死锁；Chandy、Misra 与 Haas 的算法规定何时能转发探针，在论文的等待模型中证明不会误报[^cmh]。

### 长活事务 Saga：隔离缺失、补偿重试与防护对策

面对跨越异构服务、长耗时外部支付网关或高吞吐微服务调用时，锁住数据库行等外部长往返并不现实。Garcia-Molina 与 Salem 在 1987 年提出用 Saga 模型把一个长分布式事务实例 $S_1$ 拆解成一连串各自独立提交的本地 ACID 短事务 $T_1, T_2, \dots, T_n$；一旦第 $k$ 步失败，系统不回滚已提交的物理历史，而是按逆序逐一执行业务语义上的**补偿事务**（compensating transaction）$C_{k-1}, \dots, C_1$ 撤销影响[^saga]。

协调这串步骤有两种风格[^saga-io]：

- 编排式（Orchestration）：由一位中央 Saga 编排器状态机维护持久化执行轨迹，依次向订单、库存、支付服务发出正向前进指令并在失败时按逆序驱动补偿。状态集中、易追查复杂分支，但要保证编排器高可用。
- 协同式（Choreography）：没有中心控制器，每个服务提交本地事务后发布领域事件，下游服务监听事件触发下一步或反向发射失败事件。路径简单适合短链路，步骤增多后依赖拓扑与环路极难排查。

无论采用编排式还是协同式，只要服务先提交本地业务表再向消息队列发送领域事件或补偿命令，两者之间就同样存在崩溃丢消息的裂口；工程上必须通过[事务发件箱与 CDC 投递](/posts/database-internals/denormalization-query-oriented-modeling/#双写原子性陷阱与事务发件箱)把业务状态更新与事件记录写进同一本地 ACID 事务，再以至少一次语义投递出去[^saga-io]。

```mermaid title="Saga 如何处理扣款成功、拒付和超时" description="下单后，只有明确拒付才按与下单相反的顺序补偿。超时期间保留待定订单和预留库存，用同一支付幂等键查证或重试。扣款成功后持续重试确认订单，直到完成。"
flowchart TB
  t1["T1 预留库存"] --> t2["T2 建待定订单"]
  t2 --> t3["T3 请求扣款"]
  t3 -->|超时| t3
  t3 -->|已扣款| t4["T4 确认订单"]
  t3 -.->|明确拒付| c2["C2 取消订单"]
  c2 -.-> c1["C1 释放库存"]
  class t1,t2,t3 state
  class t4 result
  class c2,c1 risk
```

对于有不可逆步骤的工作流，可以按可补偿前缀、枢轴和可重试后缀设计。扣款被支付方明确拒绝，才能开始取消订单、释放预留；若只是请求超时，应凭同一个支付幂等键查询结果或重试。补偿执行也可能暂时失败，编排器要记住未完成的步骤，按策略重试或交给人工对账[^saga-io]。

| 维度 | 两阶段提交（2PC） | 长活事务补偿模式（Saga） |
| --- | --- | --- |
| 原子性实现 | 协议层预留锁与持久状态，物理回滚未提交变更 | 业务层执行逆向补偿事务（语义撤销，物理历史保留） |
| 隔离性保障 | 2PC 只约定共同决议，隔离级别由锁、快照和跨片并发控制决定 | 各步独立提交，中间状态可能对其他请求可见 |
| 并发与锁阻塞 | 高（协调者或网络故障导致参与者进入阻塞窗口） | 低（单步提交即放锁，适合长链路与跨异构服务） |
| 对外部动作兼容性 | 无法直接回滚已发短信或外部三方扣款 | 靠重排枢轴位置与异步退款/人工兜底消化不可逆副作用 |

各本地事务遵守各自的隔离级别，但其他请求可能在整个 Saga 完成前看到中间结果。补偿可以更正业务状态，却无法收回已被其他服务观察到的结果[^saga][^saga-io]。

1. 中间状态可见：Saga 实例 $S_1$ 的步 $T_1$ 刚把库存从 5 扣到 3 并提交，随后支付失败触发补偿退回 2 件；并发下单或展示请求 $S_2$ 在补偿完成前就已经看到了「只剩 3 件」甚至误触发缺货提示。
2. 丢失更新：$S_1$ 在 $T_1$ 修改了订单状态后、整个 $S_1$ 尚未结束；此时并发取消请求 $S_2$ 直接把订单覆盖为 `CANCELLED`，随后 $S_1$ 的后续步骤或补偿又覆写了 $S_2$ 的修改。
3. 不可重复读：同一用户连续两次读取同一订单，第一次在 $S_1$ 提交 $T_1$ 后看到「库存已扣、订单 `PENDING`」，一秒后 $S_1$ 支付失败补偿完毕，第二次却退回初始状态。

可按业务约束选择以下防护措施[^saga-io]。

- **语义锁**（semantic lock）：在 $T_1$ 中不直接扣除真实可用状态，而是为行打上 `PENDING` / `RESERVED` 标记（例如将订单写为 `PENDING`、库存转入预留字段），强制后续并发读或修改请求识别未决状态并按规则排队或避让。
- **交换律更新**（commutative updates）：把依赖读取旧值再覆写的 `SET balance = 3` 改为可交换的增量运算 `ADD balance, -2` / `ADD balance, +2`，使补偿动作即使与并发加减交叉执行也不至于互相覆写丢数。
- **悲观视图**（pessimistic view）与枢轴编排：悲观视图指通过重排步骤顺序来最小化脏读暴露的业务风险窗口——优先把低成本可补偿且最可能触发约束拒绝的预留扣减步（如先冻结扣减额度或预占库存，使并发脏读宁可保守拒单也不会误超卖）放在可补偿前缀里；把不可逆外部动作（如向银行网关请款）放在所有可补偿步之后作为枢轴事务；而把放宽限制、发放权益或确认发货等高风险结果推迟到枢轴之后的可重试事务阶段（跨越枢轴后只准带幂等键往前重试推进直到成功，不能再回退）[^saga-io]。
- 版本校验与幂等补偿：每步正向、逆向和重试操作都必须绑定唯一业务幂等键（如 `(tx_id, step)`），防止网络超时重试时把一次释放库存重复加两次；更新前按版本号复查（如乐观锁比对 `version`）拦截错序覆盖。

若业务允许把资源显式预留，还可采用 **TCC**（Try–Confirm–Cancel）。`Try` 建立预留，`Confirm` 消费预留，`Cancel` 释放预留。服务须用同一个业务键识别重复请求，并处理 `Cancel` 先于迟到的 `Try` 到达等情况。

:::tip[用枢轴事务和语义锁收住 Saga 的并发暴露面]
不要把「发起第三方扣款」放在第一步、把「检查并预留内部库存」放在最后一步。优先执行可低成本撤销的语义锁预留，把不可逆外部调用作为枢轴分界线；同时在持久化编排日志里为每一条补偿和尾步操作登记幂等键，才能让超时重放不至于把库存越补越多[^saga-io]。
:::

下面只保留一笔预留的输入和终态。订单号兼作幂等键，同号同数量的重试读取已有状态，同号不同数量则拒绝。支付结果未知时保持 `PENDING`。支付方给出明确结果后，状态只允许离开 `PENDING` 一次。示例逐次调用；实际服务中，状态变更与库存增减须在同一个数据库事务中执行。

```go title="saga_pivot.go"
package main

import "fmt"

type Order struct {
	Qty   int
	State string
}

type Store struct {
	Available int
	Orders    map[int]Order
}

func (s *Store) Reserve(id, qty int) string {
	if old, ok := s.Orders[id]; ok {
		if old.Qty != qty {
			return "KEY_CONFLICT"
		}
		return old.State
	}
	if qty <= 0 || qty > s.Available {
		return "REJECTED"
	}
	s.Available -= qty
	s.Orders[id] = Order{Qty: qty, State: "PENDING"}
	return "PENDING"
}

func (s *Store) Settle(id int, payment string) string {
	order, ok := s.Orders[id]
	if !ok {
		return "UNKNOWN_ORDER"
	}
	if order.State != "PENDING" {
		return order.State
	}
	switch payment {
	case "declined":
		s.Available += order.Qty
		order.State = "CANCELLED"
	case "paid":
		order.State = "CONFIRMED"
	default:
		return "PENDING"
	}
	s.Orders[id] = order
	return order.State
}

func main() {
	store := Store{Available: 5, Orders: make(map[int]Order)}
	show := func(state string) { fmt.Println(state, store.Available) }
	show(store.Reserve(201, 2))
	show(store.Reserve(201, 2))
	show(store.Settle(201, "timeout"))
	show(store.Settle(201, "declined"))
	show(store.Settle(201, "declined"))
	show(store.Reserve(202, 2))
	show(store.Settle(202, "paid"))
	show(store.Settle(202, "paid"))
	show(store.Reserve(203, 4))
}
```

执行 `go run saga_pivot.go` 可对照各步的可用库存：

```text
PENDING 3
PENDING 3
PENDING 3
CANCELLED 5
CANCELLED 5
PENDING 3
CONFIRMED 3
CONFIRMED 3
REJECTED 3
```

订单 201 的支付超时后仍占用两件库存。明确拒付才触发释放，重复通知后可用量仍为 5。订单 202 支付成功后再收同样的通知，可用量仍是 3。

## 实验：PostgreSQL 18 分区裁剪与 2PC 持锁实测

前面各节已经用独立的 Python 与 Go 控制面程序验证了虚拟节点负载倾斜、范围迁移写屏障、2PC 决议恢复与 Saga 幂等补偿；下面回到真实的 PostgreSQL 18 实例，实测单库表分区裁剪的计划行为，并附带动态裁剪与 `PREPARE TRANSACTION` 持锁阻塞的读者扩展 SQL[^pg][^prepare]。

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

两条查询只改变日期上界。第一条的计划应只访问 `jan`，返回一行；第二条覆盖两个分区，`Append` 下可见 `jan` 和 `feb`，各返回一行。计划文本还取决于实例设置。

练习 A 在同一会话切换自定义计划和通用计划，观察 `jan_d` 与 `Subplans Removed`。练习 B 需要独立的空测试库、两个会话，以及已启用 `max_prepared_transactions` 的测试实例。用 `psql -X -v ON_ERROR_STOP=1` 执行；若测试表或事务名已存在，先换一个空测试库和未使用的事务名。按注释切换会话，在第二个会话等待时查看锁，在第一个会话发出最终决议后再清理[^pg][^prepare]。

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
CREATE TABLE stock_2pc (sku text PRIMARY KEY, qty int);
INSERT INTO stock_2pc VALUES ('sku7', 5);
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

## 总结

按月份裁剪订单表，用日期边界判断要扫哪些数据。把租户迁到新分片，还要保证旧所有者先停写、新所有者再接手。如果一次修改跨越多个所有者，2PC 让准备好的各方遵循同一个决议；若业务允许中间结果先被看见，Saga 可以改用预留、确认与补偿。两者针对不同的业务约束。

若一次下单需要立即决定扣款与库存是否共同生效，可以沿本章的原子提交路径追踪决议。若目标是让看板稍后反映这笔订单，下一篇[反规范化、CDC 与查询驱动读模型](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)解释怎样投递、去重和对账。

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
[^migrate]: [MongoDB 8.0 Manual: Sharded Cluster Balancer](https://www.mongodb.com/docs/v8.0/core/sharding-balancer-administration/)、[Manage Sharded Cluster Balancer](https://www.mongodb.com/docs/v8.0/tutorial/manage-sharded-cluster-balancer/) 与 [Sharding Data Partitioning](https://www.mongodb.com/docs/v8.0/core/sharding-data-partitioning/)——说明块迁移中的快照拷贝、增量追赶、写屏障排空、提交目录变更与异步清理流程。
[^cap]: [Seth Gilbert & Nancy Lynch: Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services (ACM SIGACT News, 2002)](https://doi.org/10.1145/564585.564601)——形式化证明异步网络分区下线性一致性（C）与可用性（A）不可兼得。
[^pacelc]: [Daniel J. Abadi: Consistency Tradeoffs in Modern Distributed Database System Design (IEEE Computer, 2012)](https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf)——提出 PACELC 框架，将权衡延伸至无分区常态下的延迟（L）与一致性（C）取舍。
[^prepare]: [PostgreSQL 18: `PREPARE TRANSACTION`](https://www.postgresql.org/docs/18/sql-prepare-transaction.html)——说明外部 XA/2PC 事务管理器接口、持久化准备状态、禁止临时表或临时命名空间操作限制与持锁等待恢复代价。
[^maxprep]: [PostgreSQL 18: `max_prepared_transactions`](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-MAX-PREPARED-TRANSACTIONS)——说明该参数默认值为 `0` 的防资源泄露初衷，以及对备库查询配置与 `VACUUM` 推进的影响。
[^skeen3pc]: [Dale Skeen: Nonblocking Commit Protocols (SIGMOD 1981)](https://www.cs.cornell.edu/courses/cs614/2004sp/papers/Ske81.pdf) 讨论同步通信和停机故障模型下的非阻塞提交。
[^paxoscommit]: [Jim Gray & Leslie Lamport: Consensus on Transaction Commit (ACM TODS / arXiv 2004)](https://arxiv.org/pdf/cs/0408036)——形式化证明 2PC 作为单协调者特例的阻塞下界与异步分区下无非阻塞提交的约束，并提出以多副本共识消除协调者阻塞窗口的 Paxos Commit。
[^spanner]: [James C. Corbett 等: Spanner: Google's Globally-Distributed Database (OSDI 2012)](https://www.usenix.org/system/files/conference/osdi12/osdi12-final-16.pdf)——展示基于 Paxos 分片、TrueTime 不确定性区间 $[\text{earliest}, \text{latest}]$ 与 Commit Wait（等待 `TT.after(s)`） 实现跨分片外部一致性的架构。
[^crdb]: [CockroachDB Docs: Transaction Layer](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer)——说明混合逻辑时钟（HLC）的 `max_offset` 不确定性窗口与读取不确定性重启机制。
[^percolator]: [Daniel Peng & Frank Dabek: Large-scale Incremental Processing Using Distributed Transactions and Notifications (OSDI 2010)](https://www.usenix.org/legacy/event/osdi10/tech/full_papers/Peng.pdf)——提出基于 Bigtable `lock`/`write` 列族、主锁提交见证与全局时间戳的客户端驱动两阶段提交协议。
[^tikv]: [TiKV Deep Dive: Percolator](https://tikv.org/deep-dive/distributed-transaction/percolator) 与 [TiDB Docs: Optimistic Transaction](https://docs.pingcap.com/tidb/stable/optimistic-transaction)——说明由 TSO（PD）分配 `start_ts`/`commit_ts` 并围绕主锁执行并行 Prewrite 与异步从锁清理的工程实现。
[^saga]: [Hector Garcia-Molina & Kenneth Salem: Sagas (Princeton Tech Report / SIGMOD 1987)](https://www.cs.princeton.edu/techreports/1987/070.pdf)——论述长事务的分步提交与逆向补偿。
[^cmh]: [Chandy、Misra 与 Haas: Distributed Deadlock Detection](https://www.cs.utexas.edu/~misra/scannedPdf.dir/DistrDeadlockDetection.pdf) 证明资源等待模型中的探针算法可检出死锁且不误报。

[^saga-io]: [Chris Richardson: Microservices.io — Pattern: Saga](https://microservices.io/patterns/data/saga.html)——对比编排与协同式 Saga，界定可补偿/枢轴/可重试三类事务及补偿可重试要求，并归纳缺少隔离性（ACD）引发的异常及语义锁、交换更新、悲观视图等对策。
