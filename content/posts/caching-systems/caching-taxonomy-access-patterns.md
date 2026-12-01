---
title: "缓存系统（一）：命中率、回源成本与两级缓存"
description: "区分硬件、DNS、HTTP 与应用缓存，计算两级缓存的命中收益，并用九步访问轨迹解释为什么加入 L1 后可能增加数据库回源。"
publishDate: "2027-01-01T12:00:00+08:00"
tags: ["caching", "networking", "concurrency", "python"]
---

数据库查一次商品详情要 12 毫秒，查 Redis 约 1 毫秒，读进程内缓存只要几十微秒。若 100 次读取有 90 次命中 Redis，省下的时间够不够抵消另外 10 次多走的一趟？如果再加一层进程内缓存，共享层少收到一部分访问，又会怎样淘汰旧键？

先沿一次读取辨认缓存由谁维护，再分别计算请求、字节与延迟上的收益。文末用九步访问说明，为什么加上 L1 以后，访问 Redis 的次数和数据库回源次数可能朝不同方向变化。

## 缓存是谁的，保存的是什么

一次商品详情请求从用户设备到达业务代码再返回响应，沿途可能触及四类缓存。它们由不同主体管理，各自遵循不同的新鲜度契约，并不是按顺序逐层查找的四级存储器：CPU 缓存伴随每一次内存指令工作，DNS 缓存决定请求发往哪台接入节点，HTTP 缓存可能直接截断请求使其根本不会抵达商品服务，而应用缓存则由业务代码在服务内部主动维护。

| 缓存类型 | 谁在保存什么 | 什么决定能否继续复用 |
| --- | --- | --- |
| 硬件缓存 | CPU 按**缓存行**（cache line）保存内存数据副本 | 硬件一致性协议在多核之间协调视图；两个核心各自修改不相关的计数器，若恰好落在同一缓存行内也会触发[伪共享](/posts/concurrency/atomics-memory-model/#缓存一致性与伪共享) |
| DNS 缓存 | 递归解析器与操作系统桩解析器保存资源记录及部分否定应答 | 权威域名服务器改了记录后，旧记录按各自剩余 TTL 逐步过期，不会全局同步消失，见 [DNS 缓存与 TTL](/posts/networking/dns-resolution-caching-encrypted-queries/#缓存ttl-与错误结果) |
| HTTP 缓存 | 浏览器、CDN 或反向代理保存可复用的 HTTP 响应 | 由请求头、响应指令与验证器共同约束；陈旧响应通常先再验证，允许复用旧值的规则另有条件[^rfc9111] |
| 应用缓存 | 商品服务在自身进程堆或共享缓存服务中保存领域对象或序列化载荷 | 应用自行决定键名、写入时机、过期期限与失效策略；数据库提交新价格不会自动抹掉这些副本 |

按 RFC 9111，HTTP 缓存比较响应的当前年龄 `current_age` 与新鲜期。例如，`Cache-Control: max-age=60` 给出了 60 秒新鲜期。在满足复用条件时，**新鲜**（fresh）的响应可以直接返回[^rfc9111]。

响应变为**陈旧**（stale）后，缓存可以把先前收到的实体标签 `ETag` 放入 `If-None-Match`，向源站发出条件请求。若标签仍匹配，源站对 GET 或 HEAD 返回不带消息体的 `304 Not Modified`[^rfc9110]。缓存据此更新先前保存的响应头，并复用正文。再验证省下了正文传输，仍需一次往返[^rfc9111]。

因此，一旦共享 HTTP 缓存允许不同用户复用同一份商品页响应，就不能把某位会员的专属折扣价混入可公开缓存的响应中。即便后台改了价格、商品服务也立刻删除了 Redis 里的商品键，已经落在浏览器或 CDN 里的 HTTP 响应依然会按 [HTTP 缓存规则](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)继续复用[^rfc9111]。

## 应用缓存的两级读路径

穿过浏览器、CDN 与网络接入层后，请求才真正进入商品服务边界。在应用代码内部，除了依赖 CPU 硬件缓存与数据库自身的共享缓冲池之外，服务还可以显式布置两级应用数据缓存——下文的 L1、L2 专指应用数据存放的进程边界，与 CPU 缓存的同名硬件层级无关：

- **进程内本地缓存**（in-process cache，常称 L1 缓存）直接驻留在应用进程的地址空间内。若存放的是反序列化后的语言对象，命中时不仅免去了网络通信，也省掉了编解码开销。但它有三项直接代价：条目随单个实例生命周期存在且重启即空；在带垃圾回收的运行时里，海量长寿对象会拉高堆内存占用与 GC 扫描停顿；如果直接把内部持有的对象引用返回给调用方，任何调用方的就地修改都会造成共享状态**别名突变**（aliasing mutation），除非显式返回不可变对象或执行深拷贝。
- **进程外共享缓存**（out-of-process cache，本文称 L2 缓存）通常由 Redis 或 Memcached 承担，让多台应用实例读写同一份热点键空间。即便应用层使用 `MGET` 批量读取或 Redis **流水线**（pipelining），请求依然要经由 TCP 套接字穿越内核网络栈，并支付 RESP（REdis Serialization Protocol）或文本协议的编解码开销[^redis-pipelining][^redis-resp]；批处理和流水线摊薄的是多条指令平摊到的**网络往返延迟**（round-trip time，RTT）与系统调用次数，并不会让远程缓存退化成零成本的本地内存指针读取。

```mermaid title="旁路缓存下一次商品读取的 L1/L2 读路径" description="优先查询进程内 L1，未命中时再查询共享 L2，两级均未命中才回源数据库；回源或 L2 命中后的回填采用同步尽力而为语义，不应因回填失败阻断已获取的数据返回。"
flowchart TB
 read["按 SKU 读取商品"] --> local{"进程内 L1 命中？"}
 local -->|是| done["返回商品响应"]
 local -->|否| shared{"共享 L2 命中？"}
 shared -->|是| fill1["尽力而为写入 L1"]
 shared -->|否| origin["查询源站数据库"]
 origin --> fill2["尽力而为写入 L2"]
 fill2 --> fill1
 fill1 --> done
 class local,shared state
 class origin resource
 class done result
```

上图描述的是同步回填路径，工程实现时还必须划清**尽力而为回填边界**（best-effort backfill boundary）：当请求已经从源站数据库成功取到商品记录，若随后向 L2 写入（例如遇到连接超时、网络抖动或 `noeviction` 拒写）或向 L1 写入失败，缓存层应当记录错误计数与日志并直接把商品返回给调用方，而不能因为缓存回填失败让本已成功的数据库读取整条报错。

值得顺带区分的是，即便数据库自身也把热数据页留在了内存缓冲池里，一次 SQL 查询仍然要经过词法解析、[执行器按计划取行](/posts/database-internals/relational-architecture-query-lifecycle/)与结果组装；应用层直接复用商品对象，省掉的是整段查询执行与连接往返代价。当然，本地缓存自身也并非毫无开销：经典 LRU 每次读命中都要把节点移动到链表头部，把只读查询变成了一次[需要同步的写操作](/posts/algorithm/lru/#并发边界命中查询也会改写状态)。

## 命中率、字节收益与延迟盈亏线

确定了数据放在哪里之后，还需要把缓存的“拦截效果”放进统一的量化框架：不能只汇报一个百分比命中率，而要同时核算请求数、传输字节、期望延迟的盈亏平衡点、未命中回源的放大倍数，以及两级串联时的条件命中率与负载分布。

### 请求命中率与字节命中率

设某段观测窗口内进入缓存层（或单个缓存节点）的读请求总数为 $N_{\text{req}} = H + M > 0$，其中直接由该层满足的次数为 $H$，穿透到下一层或源站的次数为 $M$。最基础的度量是**请求命中率**（request hit ratio）$h$ 与**未命中率**（miss ratio）$m$：

$$
\begin{aligned}
h &= \frac{H}{H + M}, \\
m &= 1 - h = \frac{M}{H + M}.
\end{aligned}
$$

如果以 Redis 作为 L2，运维监控常直接拉取 `INFO stats` 中的 `keyspace_hits` 与 `keyspace_misses`，取同一时间窗口的增量代入上式[^redis-info]。这个比值反映的是 Redis 主字典键查找命中率，工程核算时必须注意五个边界[^redis-info]：

- **惰性过期计入未命中**：键虽然还在字典里但 TTL 已过，收到 `GET` 时会先触发过期删除，并记入 `keyspace_misses`。
- **多键命令逐键累加**：一条 `MGET k1 k2` 若一个命中、一个缺失，会分别使 `keyspace_hits` 和 `keyspace_misses` 各加一。
- **结构命令只看顶层键**：执行 `HGET sku:42 discount_price` 时，只要外层 Hash 键 `sku:42` 存在，即使内部字段 `discount_price` 不存在返回 `nil`，Redis 主字典仍然计为一次 `keyspace_hits`。
- **存在性检查同样计数**：`EXISTS` 等读查找命令也走 `lookupKeyRead` 这类主字典读路径并改写这两个计数器。
- **旁路请求与空值占位不对齐业务口径**：客户端超时、连接池耗尽或熔断降级直接跳过 Redis 回源，请求根本没进过 Redis 实例，不会推高 `keyspace_misses`；反过来，若应用为了防穿透缓存了一个“商品不存在”的空值占位符，Redis 会把它算作 `keyspace_hits`，但业务上它仍代表空商品。因此，要知道到底省了多少次数据库查询，必须在应用侧独立计数真实回源请求。

当不同商品的载荷大小悬殊时（例如既有 64 B 的库存状态标记，又有 256 KiB 的富文本与规格聚合列表），只看请求命中率会遮蔽带宽、序列化与大响应传输瓶颈。此时需要引入**字节命中率**（byte hit ratio）$h_B$，用第 $i$ 次请求对应的有效载荷字节数 $b_i$ 对命中与未命中加权：

$$
h_B = \frac{\sum_{i \in \text{hits}} b_i}{\sum_{i \in \text{all}} b_i}
$$

假设 99 次命中每次返回 1 KiB 商品摘要，另一次未命中从源站拉回 1 MiB 完整档案。在相同编码下，请求命中率高达 99%，字节命中率却只有 $99 / (99 + 1024) \approx 8.8\%$——缓存挡住了几乎全部请求次数，最大的那笔网络传输与序列化负担依然落在回源路径上。计算 $b_i$ 时还要明确口径是否一致：空值占位符（tombstone）往往只有几十字节而真实商品有数 KiB；缓存侧启用压缩后，线上传输字节会小于应用进程解压后的对象体积；而在 HTTP 缓存中，`304 Not Modified` 只传响应头而不传正文，若拿响应线字节当 $b_i$ 就会扭曲对源站生成成本的估计。

### 平均访问延迟与未命中放大

借用 OSTEP 的平均内存访问时间模型，先按命中与未命中分支加权。这里还要计入同步回填[^ostep]。记命中耗时为 $t_{\text{hit}}$，未命中路径总耗时为 $t_{\text{miss}}$。在同步回填的模型里，未命中路径包含缓存探查 $t_{\text{check}}$、回源 $t_{\text{origin}}$ 和回填 $t_{\text{fill}}$。若改为异步回填，回填仍消耗应用与缓存的资源，但其耗时移出本次请求的延迟路径。

用命中率 $h$ 和未命中率 $m$ 加权，得到**期望访问延迟**（average memory/cache access time，AMAT）：

$$
E[T] = h\,t_{\text{hit}} + m\,t_{\text{miss}}.
$$

这个模型假设 $t_{\text{origin}} > t_{\text{hit}} > 0$，探查缓存与回填所花的时间非负。以直接回源的耗时 $t_{\text{origin}}$ 为基线，缓存带来的平均延迟收益为：

$$
\begin{aligned}
\Delta T &= h(t_{\text{origin}} - t_{\text{hit}}) \\
         &\quad - (1-h)(t_{\text{check}} + t_{\text{fill}}).
\end{aligned}
$$

令 $S = t_{\text{origin}} - t_{\text{hit}}$ 表示一次命中节省的时间，$C_{\text{miss}}$ 表示未命中时的额外探查和回填耗时。解 $\Delta T > 0$ 可得平均延迟开始下降所需的命中率：

$$
h > \frac{C_{\text{miss}}}{S + C_{\text{miss}}}.
$$

若缓存命中本身几乎不比查库快，或者未命中探空与同步序列化回填极重，这套模型下就很难获得正的延迟净收益。同时必须记住，在线系统里的 $t_{\text{origin}}$ 并非常数：缓存卸掉大部分读压后，数据库的锁等待和队列排队时间往往同步下降；反过来，一旦命中率跌落或发生并发回源风暴，涌向源站的排队延迟会非线性飙升，必须以真实负载下的实测耗时重新校准。

在运维容量规划中，比命中率跌幅更敏感的是**回源放大倍数**（origin miss amplification）。当命中率从原本的 $h$ 跌至 $h'$ 时，打到源站的请求量变化倍数为 $\frac{1 - h'}{1 - h}$。以从 99% 掉到 95% 为例：表面看命中率只少了 4 个百分点，进入源站的请求量却直接放大为 $\frac{1 - 0.95}{1 - 0.99} = 5$ 倍，极易击穿原本按稳态流量留出的数据库连接池余量。

设 $F_h(x)$ 和 $F_m(x)$ 分别为命中与未命中时的耗时分布函数。一次读取的整体耗时分布为：

$$
F_T(x) = h F_h(x) + m F_m(x).
$$

假设每次未命中都比命中慢，并使用连续分布或大样本近似。若未命中率 $m$ 高于 1%，整体 p99 就落在未命中分支上。此时命中样本已经全部排在这个点之前，剩下的概率才由未命中分支补足：

$$
F_m(x) = 1 - \frac{0.01}{m}.
$$

例如未命中率为 5% 时，整体 p99 对应未命中样本的 p80。未命中率降至 1% 或以下后，整体 p99 可以回到命中分支或两段交界处。若两条路径的耗时区间重叠，则需[分别测量命中、未命中和端到端延迟](/posts/concurrency/parallelism-execution-units/#性能测量回答什么)，单看命中率无法推算尾延迟。

### 两级条件命中率与工作负载分布

把单层成本模型递推到 L1 + L2 两级串联时，最容易写错的指标是 L2 的命中率。设 L1 的全局请求命中率为 $h_1$，在 L1 未命中并真正抵达 L2 的那部分残差流量上，L2 接住的比例记为**条件命中率**（conditional hit ratio）$h_{2\mid \neg 1}$。若 L1 全部命中，L2 没有收到请求，其条件命中率无从计算。其余情况下，L1 + L2 的组合命中率与最终回源比例分别为：

$$
\begin{aligned}
h_{\text{total}} &= h_1 + (1-h_1)h_{2\mid\neg 1}, \\
m_{\text{origin}} &= (1-h_1)(1-h_{2\mid\neg 1}).
\end{aligned}
$$

在同步回填的模型里，用 $c_1$、$c_2$、$c_3$ 表示三条完整路径的耗时：

| 路径 | 耗时包含哪些步骤 |
| --- | --- |
| $c_1$：L1 命中 | 读取 L1 |
| $c_2$：L2 命中 | 查询 L1 未命中，读取 L2，回填 L1 |
| $c_3$：两级未命中 | 查询两级缓存，读取数据库，回填 L2 和 L1 |

将三条路径各自的耗时乘以发生概率，再相加：

$$
\begin{aligned}
E[T_{1,2}] &= h_1 c_1 \\
&\quad + (1-h_1)h_{2\mid\neg 1}\,c_2 \\
&\quad + m_{\text{origin}}c_3.
\end{aligned}
$$

:::caution[L2 命中率取决于它收到哪些请求]
L1 若拦住了重复访问最多的热键，抵达 L2 的访问局部性可能变弱[^hennessy]。因此，要在两级架构下实际测量 $h_{2\mid\neg 1}$。单层 L2 时测得的 $h_2$ 对应另一批流量。
:::

给一万个商品留两百个槽位，能拦住多少请求？设缓存容量为 $C$，键空间大小为 $N$，且 $0 < C \le N$。先用**独立引用模型**（Independent Reference Model，IRM）比较两类分布。该模型假设各次访问相互独立，抽取每个键的概率保持不变：

- **均匀随机分布**（uniform distribution）：每个键被抽中的概率相等，容量为 $C$ 的缓存无论如何替换，稳态命中率至多为 $C/N$，很难靠小内存取得高收益。
- **齐普夫与类齐普夫分布**（Zipf and Zipf-like distributions）：将键按流行度从高到低排序后，第 $i$ 名键（$1 \le i \le N$）的访问概率满足幂律衰减：

$$
P(i) = \frac{i^{-\alpha}}{\sum_{j=1}^{N} j^{-\alpha}}.
$$

其中 $\alpha > 0$ 控制概率下降的速度。$\alpha = 1$ 对应严格齐普夫分布。Breslau 等人用多组 Web 代理轨迹说明，以独立引用模型和 $0 < \alpha < 1$ 的类齐普夫分布可以解释一些命中率随容量增长的现象。各应用轨迹拟合出的指数不同，估算工作集时应使用该服务自己的访问轨迹[^breslau1999]。

真实生产流量还远远超出稳态 IRM 分布的假设，至少有三类现实扰动会直接改写缓存收益：

- **扫描污染**（scan pollution）：例如凌晨一次全量商品对账导出或爬虫顺序翻页，会把大量此后不再读取的冷商品灌入缓存，若淘汰策略没有准入过滤，活跃热键会被一次性扫出内存。
- **写失效抖动**（write-invalidation thrashing）：某件商品频繁改价且每次提交都同步删键，若两次改价间隔内恰好只有零星一两次读取，那么每次读都撞上空槽位——服务不仅没享受到缓存加速，反而白白多付了删键、探空、回源和回填的四重代价。
- **异构回源代价**（heterogeneous miss cost）：不同键的 $t_{\text{origin}}$ 往往相差一两个数量级。即便 90% 的单品主键查询命中了缓存，如果剩下 10% 的未命中恰好是跨多表汇总与促销算价的重查询，源站依然会被拖慢；此时应按“回源耗时 $\times$ 未命中频次”而非单纯的请求数量决定优先缓存谁。

## 本地缓存与两级干扰实验

明确了数学账本之后，再把视线收回到架构选择：往“应用 + L2”之间再插入一层进程内 L1，不仅多出了一份需要追踪的副本，还会同时改变一致性边界与下层 L2 的局部性结构。

### 本地 L1 的失效漂移与包含策略

最先暴露的是多实例间的**失效漂移**（invalidation drift）。假设有两台商品服务实例，实例 A 改完价格并删除了 L2 中对应的商品键，实例 B 进程内的 L1 副本并不会因为 Redis 里少了一个键就自动消失。除非引入跨实例失效广播、缩短 L1 本地期限，或在读取前校验单调版本号，否则实例 B 在本地过期或被淘汰前仍会继续返回旧价。此外，即便只有一层共享 L2，并发读写交错也会带来“读者拿到旧快照后反手覆盖写者删键结果”的回填竞态；这类写后失效乱序与用代次、版本水位拦截旧回填的完整机制，留待[《缓存系统（三）：读写策略、失效竞态与版本水位》](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)专门拆解。

容易被忽略的另一层变化发生在容量替换上。借用计算机体系结构对多级缓存的分类，两级缓存的协调关系有三种基本策略：

- **包含式**（inclusive）：要求所有存在于 L1 中的条目都必须同时留在 L2 中；一旦 L2 因容量不足淘汰某键，必须向下通知 L1 同步驱逐。
- **排他式**（exclusive）：同一个键同一时刻只允许落在 L1 或 L2 其中之一，从 L2 命中并提拔到 L1 时会顺带从 L2 腾出位置，以此换取接近两层容量之和的有效去重空间，代价是每次流转都要写回或迁移。
- **非包含非排他**（Non-Inclusive Non-Exclusive，NINE）：L1 与 L2 各自独立决策写入与淘汰，互不强制同步驱逐。绝大多数工程实践里的“进程内本地缓存 + 共享 Redis”属于带有回填语义的 NINE 形态。

在 NINE 架构下，L1 会悄然扭曲 L2 眼中的热度顺序。一个最热的商品只要持续在 L1 命中，查询就不会再抵达 L2，于是它在 L2 的最近访问时间（LRU 位置）会停滞不前，在其余未命中流量的冲刷下逐渐沉到队尾并被优先淘汰。结果是，热键反而在容量更大的共享层消失了；一旦应用实例重启、扩容新节点或 L1 发生短暂抖动，原本最该由 L2 兜住的请求只能直接穿透到数据库。

<span id="九次读取少查-l2为什么反而多回源一次"></span>

### 实验：九次读取中的 L2 反向放大

下面用一段九步读取轨迹 `A B A B A C D A C` 验证这种两级干扰。实验从空缓存开始，设定 L1 最多放 2 个键、L2 最多放 3 个键，两层都严格遵循[经典 LRU 的访问顺序](/posts/algorithm/lru/)：每次访问命中则移至队尾（最新），容量满时移走队首（最旧）。用 Python 的 `OrderedDict` 模拟四组容量配置 `(cap1, cap2)`：

```python
from collections import OrderedDict


def replay(cap1, cap2):
    l1, l2 = OrderedDict(), OrderedDict()
    route = []

    def touch(cache, key, capacity):
        cache[key] = None
        cache.move_to_end(key)
        if len(cache) > capacity:
            cache.popitem(last=False)

    for key in "ABABACDAC":
        if key in l1:
            route.append("1")
        else:
            route.append("2" if key in l2 else "-")
            touch(l2, key, cap2)
        touch(l1, key, cap1)
    return "".join(route)


for caps in [(0, 0), (0, 3), (2, 0), (2, 3)]:
    print(caps, replay(*caps))
```

输出结果按顺序列出这 9 次读取的命中位置：`1` 表示命中 L1，`2` 表示命中 L2，`-` 表示两级均未命中而回源（容量为 0 代表不启用该层）：

```text
(0, 0) ---------
(0, 3) --222--22
(2, 0) --111----
(2, 3) --111---2
```

对照第二行 `(0, 3)` 与第四行 `(2, 3)`，转折点恰好落在第七步读取 `D`：

- **仅启用 L2 `(0, 3)` 时**：前六步读取 `A B A B A C` 全部直接进入 L2，第六步结束时 L2 从最旧到最新的排序是 `B, A, C`；第七步读 `D` 挤走的是 `B`，`A` 得以保留，因此第 8、9 步读 `A`、`C` 全部命中 L2。9 次读取中 L2 命中 5 次（$h_2 = 5/9 \approx 55.6\%$），回源 4 次（占比 $4/9 \approx 44.4\%$）。
- **开启 L1 + L2 `(2, 3)` 时**：第 3、4、5 步对 `A`、`B`、`A` 的读取全部在 L1 命中，这三次静默命中没有刷新 L2 的访问序，导致第六步结束时 L2 排序停留在 `A, B, C`；第七步读 `D` 时，L2 反而把最先放入、却因 L1 遮蔽而久未露面的 `A` 挤了出去！第八步再次读 `A` 时，L1 已在第 6、7 步被 `C, D` 换出，L2 也已丢失 `A`，只能穿透回源。

把路径次数代回[条件命中公式](#两级条件命中率与工作负载分布)。L1 拦住九次读取中的三次。L2 收到六次读取并命中一次，所以条件命中率约为 16.7%。整体命中四次，回源五次。与只用 L2 相比，共享缓存少查三次，数据库却多查了一次。

这里需要明确模型边界：上述九步轨迹只在固定容量、严格精确 LRU 与同步回填的抽象前提下复核路径次数，并未包含真实网络 RTT、序列化开销、多核并发锁争用或长轨迹下的稳态统计分布。要把结论搬到生产服务，仍须把实测的 $t_{\text{hit}}$、$t_{\text{check}}$、$t_{\text{fill}}$、对象突变与 GC 成本以及 $1 - h_{\text{total}}$ 一并代入延迟收益公式核对。

## 总结

- 沿请求路径看清四类缓存的归属：CPU 缓存、DNS 缓存、HTTP 缓存与应用缓存由不同主体维护且失效权相互独立；其中 HTTP 缓存依据 RFC 9111 §4.2 对比 `max-age` 与 `current_age`，陈旧后借 `ETag` 与 `If-None-Match` 验证并在 `304` 后刷新复用，应用侧清键不能撤回外部 HTTP 副本。
- 应用层两级缓存分工明确但各有边界：L1 省去网络与编解码却面临共享引用别名突变、GC 堆压与实例重启清零；L2 通过 `MGET` 与流水线摊薄的是 TCP RTT 与系统调用，无法省去 socket 传输与 RESP 编解码；同步回填 L2/L1 应遵循尽力而为原则，不因回填失败阻断已成功回源的读请求。
- 量化缓存收益要多维核对：区分请求命中率与字节命中率，对齐 Redis `INFO stats` 在过期键、`MGET`、`HGET`、`EXISTS` 与客户端绕过时的计数边界；用 $E[T]$ 盈亏线、$\frac{1 - h'}{1 - h}$ 回源放大倍数以及 $F_T(x)$ 混合分布评估尾部影响，并警惕扫描污染、写失效抖动与异构回源代价。
- L2 的条件命中率只统计 L1 放行的请求。若 L1 命中不更新 L2 的访问顺序，共享层可能在本地层淘汰热键前先淘汰它。九步实验展示了这种情况下回源比例为何上升。

弄清了“缓存放在哪里、命中如何核算”之后，下一个决定命中率与系统稳定性的核心机制落到了条目的生命周期与底层内存容器上：TTL 如何从写入时刻起管住逻辑过期、Memcached Slab 与 Redis `jemalloc` 的碎片怎样悄悄压缩有效容量，以及无锁近似与准入滤波算法如何抵御扫描污染？下一篇[《缓存系统（二）：过期、内存布局、淘汰与准入》](/posts/caching-systems/eviction-policies-memory-layout/#条目生命周期与-ttl-过期机制)将沿一条条目从准入到退出的完整生命周期展开。

## 延伸阅读

- John L. Hennessy、David A. Patterson，《Computer Architecture: A Quantitative Approach》（第 6 版，Appendix B: Review of Memory Hierarchy）——系统推演平均访存时间（AMAT）、三类未命中（Compulsory/Capacity/Conflict）以及 Inclusive / Exclusive 多级缓存策略的定量权衡。
- Randal E. Bryant、David R. O'Hallaron，《Computer Systems: A Programmer's Perspective》（第 3 版，第 6 章: The Memory Hierarchy）——从存储技术速度差与时间/空间局部性出发，建立跨存储层级的工作集与性能直觉。

[^ostep]: Arpaci-Dusseau 与 Arpaci-Dusseau，[Operating Systems: Three Easy Pieces，第 22 章 §22.1](https://pages.cs.wisc.edu/~remzi/OSTEP/vm-beyondphys-policy.pdf)，用命中与未命中的概率推导平均内存访问时间。
[^rfc9111]: [RFC 9111 §4.2, §4.3](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.2)——定义 HTTP 缓存的新鲜度生存期计算（含 `max-age` 与 `current_age`）及过期后通过条件请求刷新（freshen）已存储响应的规则。

[^rfc9110]: [RFC 9110 §8.8.3, §15.4.5](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3)——定义 `ETag` 实体标签验证器语义，以及条件请求未变更时省略响应体、复用缓存表示的 `304 Not Modified` 状态码。

[^redis-pipelining]: [Redis Pipelining](https://redis.io/docs/latest/develop/use/pipelining/)——说明将多条命令打包连续发送免去逐条等待回复，从而摊薄 TCP RTT 与内核系统调用开销的机制。

[^redis-resp]: [Redis serialization protocol (RESP) specification](https://redis.io/docs/latest/develop/reference/protocol-spec/)——定义 Redis 客户端与服务端在 TCP 连接上交互所使用的请求与响应序列化格式。

[^redis-info]: [Redis `INFO`](https://redis.io/docs/latest/commands/info/)——定义 `stats` 段中 `keyspace_hits` 与 `keyspace_misses` 主字典键查找计数器的统计范围与触发口径。

[^breslau1999]: Lee Breslau、Pei Cao、Li Fan、Graham Phillips、Scott Shenker，[Web Caching and Zipf-like Distributions: Evidence and Implications](https://doi.org/10.1109/INFCOM.1999.749260)（IEEE INFOCOM 1999，DOI: `10.1109/INFCOM.1999.749260`）——基于多组 Web 代理轨迹验证类齐普夫分布与独立引用模型下的缓存命中规律，并揭示各轨迹偏斜指数 $\alpha$ 的差异。

[^hennessy]: John L. Hennessy、David A. Patterson，《Computer Architecture: A Quantitative Approach》（第 6 版，Appendix B）——建立平均访存时间（AMAT）、局部/全局缺失率（条件命中率）以及 Inclusive / Exclusive / NINE 多级缓存策略的定量分析框架。
