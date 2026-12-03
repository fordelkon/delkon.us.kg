---
title: "API 工程（七）：超时预算、幂等重试与限流过载保护"
description: "从下单超时出发，用 SQLite 重现回执丢失与同键并发提交，再计算截止时间和限流器怎样约束下一次尝试。"
publishDate: "2027-01-07T12:00:00+08:00"
tags: ["api", "concurrency"]
---

收银台提交订单，等了两秒只看到「请求超时」。请求可能还没送达，订单也可能已经提交，唯独回执没能回来。若顾客再按一次确认，服务端怎样认出这是同一笔购买[^partial]？

## 什么构成同一次下单

**幂等键**（idempotency key）标识一次业务意图。收银台在首次提交前生成随机键，同一笔购买的每次重试沿用这个键。顾客再买一份相同的商品，需要新键。仅靠商品和数量去重会误删第二笔购买。

[条件写](/posts/api-engineering/contracts-schema-openapi/#条件写把版本号带到原子更新点)和幂等键回答不同的问题。修改已有订单时，`If-Match` 检查客服读到的版本是否仍然有效。创建订单时，幂等键帮助找回同一次购买的结果。无论用哪种契约，数据库都要在提交处原子地落实检查。

这里采用 IETF 幂等键草案第 09 版的结构化字符串语法，例如 `Idempotency-Key: "purchase-812"`。服务端先完成[当前请求的身份与权限检查](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)，再用调用方所属租户、操作和键查找记录；租户内需要隔离的调用者也应计入作用域。将通过校验的商品、数量、币种等业务字段组成**请求指纹**（request fingerprint）。字段可直接比较，多种序列化会表达同一意图时，应先约定规范化规则[^idemp-draft]。

| 本接口收到的请求 | 响应与下一步 |
| :--- | :--- |
| 要求带键的请求缺少键，或字段语法无效 | `400` 并给出文档链接。草案 §2.7 明确建议对缺失返回 `400`，语法错误采用本接口的常规映射。 |
| 已见过这个键，业务字段不同 | `422`。确认是新购买后换新键；若是原购买，应恢复原参数。 |
| 同键同指纹，已有可见的在途记录 | `409`。客户端可在剩余预算内退避，带原键再试。 |
| 同键同指纹，订单已提交 | 本接口返回原 `201` 和 `Location`。草案要求层级为 SHOULD，建议响应与已完成的意图一致。 |

记录保留多久也是协议的一部分。保留期结束后按新请求处理可能再次建单，客户端应停止自动重试，改按业务标识查询或人工核对。Stripe v1 允许清理至少 24 小时前登记的键；v2 对同一 API、同一账户或沙箱中的同键请求采用 30 天窗口。这是各自 API 的约定[^stripe-idemp]。

## 一次提交，还是先登记在途请求

只在一个数据库建单时，订单行可以同时承担去重记录的作用。让租户和键组成唯一约束，订单、规范化字段和可重建的回执随同一事务提交。另一个同键调用要么读到已提交的订单，要么等待当前写事务结束后再判断。若不同键代表的两笔购买也受同一业务不变量约束，还需另设业务唯一约束或库存条件更新。

若建单还要调用支付网关，单库事务就覆盖不了整个过程。另一种设计先在短事务内提交 `in_flight` 占位：此时同键请求已经能读到「处理中」，接口可以返回 `409`。占位后按**恢复点**（recovery point）分阶段推进[^brandur-idemp]。

1. 在本地事务记录订单与待支付状态。提交后再向网关请求扣款，每次重试同一笔扣款都使用同一个支付侧键。
2. 网关成功后，在下一笔本地事务记下 `charge_id` 和完成状态。若此时进程中断，本地可能仍显示待支付，应按支付侧键取回结果或对账；仅凭本地超时不能决定再次扣款。
3. 若设置租约允许后台任务接管，更新恢复点时应核对当前所有者或租约版本，防止旧执行者恢复后覆盖新状态。支付侧去重或对账仍然需要，且要覆盖恢复所需的时间。只有终态且已过承诺窗口的记录才适合按期清理。

把进程中断放在网关扣款成功、本地尚未记下回执的那一刻。重启后只查订单表，会看到「待支付」。恢复任务还要从哪里拿到原来的 `charge_id`？

```mermaid title="已扣款但本地仍待支付时如何恢复" description="K 是这笔扣款的支付侧幂等键。网关已经扣款，本地却因中断没有保存 charge_id。恢复任务在键的有效期内用 K 取回原结果，再把订单推进到完成状态。"
sequenceDiagram
  participant O as 订单服务
  participant P as 网关
  Note over O: 订单待支付
  O->>P: 用 K 扣款
  Note over P: 扣款成功
  Note over O: 存回执前中断
  O->>P: 用 K 查证
  P-->>O: 原 charge_id
  Note over O: 提交扣款回执
```

若外部操作可异步执行，可在订单事务内同时登记[待发送事件](/posts/database-internals/denormalization-query-oriented-modeling/#双写原子性陷阱与事务发件箱)。消息可能重复投递，消费者仍须识别同一操作。

<span id="本地响应丢失和并发重试实验"></span>

## 实验：回执丢了，库里有几张单

下面固定为一个建单操作、每个租户一个收银台、一种商品和币种。合法数量就是完整业务指纹。函数从已鉴权且请求头已解码的入口开始，用 Python 标准库调用 SQLite；把整段保存为 `orders_atomic.py`，用 Python 3.9 或以上版本运行。

```python title="orders_atomic.py"
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from uuid import uuid4


def create(path, shop, key, qty):
    if not isinstance(key, str) or not 1 <= len(key) <= 64:
        return 400, None
    if type(qty) is not int or not 1 <= qty <= 99:
        return 422, None
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT qty, public_id FROM orders WHERE shop = ? AND key = ?",
            (shop, key),
        ).fetchone()
        if row:
            saved_qty, order_id = row
            if saved_qty != qty:
                return 422, None
        else:
            order_id = "ord_" + uuid4().hex
            db.execute("INSERT INTO orders VALUES (?, ?, ?, ?)", (shop, key, qty, order_id))
        return 201, "/orders/" + order_id


with TemporaryDirectory() as tmp:
    path = Path(tmp) / "orders.db"
    with closing(sqlite3.connect(path)) as db:
        db.execute("""CREATE TABLE orders (
            shop TEXT NOT NULL, key TEXT NOT NULL, qty INTEGER NOT NULL,
            public_id TEXT NOT NULL UNIQUE, PRIMARY KEY (shop, key)
        )""")

    create(path, "A", "first", 2)  # The caller lost the committed response.
    status, location = create(path, "A", "first", 2)
    assert status == 201 and location.startswith("/orders/ord_")
    assert create(path, "A", "first", 3) == (422, None)

    start = Barrier(2)

    def simultaneous(_):
        start.wait()
        return create(path, "A", "second", 2)

    with ThreadPoolExecutor(2) as pool:
        left, right = pool.map(simultaneous, range(2))
    assert left == right and left[0] == 201 and left[1] != location
    with closing(sqlite3.connect(path)) as db:
        counts = db.execute("SELECT key, count(*) FROM orders GROUP BY key ORDER BY key")
        assert counts.fetchall() == [("first", 1), ("second", 1)]
    print("lost receipt recovered; concurrent callers share one order")
```

预期打印 `lost receipt recovered; concurrent callers share one order`。第一个键的首次返回值被丢弃，重试后仍只查到一张单。第二个键由两个线程各用独立连接提交。`BEGIN IMMEDIATE` 先取得写事务，每个写入者在事务内读到前一笔已提交的结果；「库里每个键一行，两次回执相同」在任一线程先获得锁时都成立。若超过连接的锁等待上限，SQLite 会报告忙，应用需按暂时性存储故障处理。实验展示的是同一数据库的写入顺序；付款网关和跨库事务另有失败边界[^sqlite]。

## 限流器在窗口交界处放行几次

幂等键避免重复建单，但每次重试仍会消耗连接、鉴权和查询资源。假设每个租户每 10 秒可请求 5 次，5 个请求在第 9.9 秒到达，又有 5 个在第 10.1 秒到达。同样的长期速率，不同限流器可以给出不同答案[^gcra]。

| 算法 | 每个限流键要记什么 | 窗口边界的行为 |
| :--- | :--- | :--- |
| 固定窗口 | 当前时间段和已用量 | 在第 10 秒重置计数，两批共放行 10 次。 |
| 滑动窗口日志 | 最近 10 秒内各次放行的时间 | 第二批到达时第一批仍在窗口中，共放行 5 次。按相邻窗口加权估算可节省空间，但会引入近似误差。 |
| 令牌桶 | 剩余令牌数与上次补充时间 | 桶容量为 5、起始已满、每 2 秒补 1 个令牌时，首批用完令牌，第二批到达时还不够 1 个。 |
| GCRA（通用信元速率算法） | 理论到达时间 | 单位成本、允许同时突发 5 次时，与上述令牌桶给出相同结果。 |

对 GCRA，设每次请求占用的间隔为 $T>0$，可同时放行的请求数为整数 $b\ge1$，容忍时间为 $\tau=(b-1)T$。理论到达时间 $A$ 初始取首次到达时刻。时刻 $t$ 到达的请求若满足 $t\ge A-\tau$，就放行并更新为

$$
A_{\mathrm{new}}=\max(t,A)+T.
$$

否则保持 $A$，最早要再等 $A-\tau-t$ 秒。代入前例，$T=2$、$b=5$。第 9.9 秒放行 5 次后，$A=19.9$，下一次最早能在第 11.9 秒放行。实现时，同一键上的判定和更新须原子完成。若三个副本各自给同一租户一个满桶，瞬时额度就可能放大到 15；共享状态或拆分额度才能维持租户级上限[^gcra]。

## 什么时候值得重试

超出调用方配额可返回 `429 Too Many Requests`，服务暂时过载可返回 `503 Service Unavailable`。`Retry-After` 可以用整数秒或 HTTP 日期表示服务端建议等待的时间[^quota]。下面示例采用 IETF 限流字段草案第 12 版[^ratelimit-draft]。

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 12
RateLimit-Policy: "orders-write";q=100;w=60
RateLimit: "orders-write";a=0;w=12
```

策略标称每 60 秒 100 个配额单位，响应告知当前 12 秒有效窗口内可用量为零。草案规定两个字段同时出现时优先遵从 `Retry-After`。窗口结束后能否放行取决于当时的服务状态[^ratelimit-draft]。

客户端为整笔操作设一个**截止时间**（deadline），每次请求和每轮等待共用这份预算。只有操作可安全重试、故障可能恢复、还有尝试次数和剩余时间时，才安排下一次请求。传给下游的超时也应随剩余时间缩短。若两秒总预算已用去半秒，而服务要求等五秒，客户端应停止本轮自动重试，保留订单键供之后查询。

**全抖动指数退避**（full jitter）可以分散多台收银台的重试。取初始退避时间 $B>0$、上限 $C>0$，令 $k=0,1,\ldots$ 表示第几次重试。在 $[0,\min(C,B\cdot2^k)]$ 内均匀取随机等待时间。如果服务端给出了最早重试时间，还要守住这个下限；可在其后追加抖动，并检查等待后是否仍有时间发出下一次尝试[^jitter]。

每个调用单独限次仍可能把故障层层放大。三层各允许重试 3 次，每层最多尝试 4 次，最下游最多收到 $4^3=64$ 次调用。把重试集中在一层，并为所有调用共享一份**重试预算**（retry budget）。例如，同一计量窗口内每 100 次原始请求最多准许额外发送 10 次。当预算用尽，尽快把失败交回调用方。若连原始请求也超出容量，再优先舍弃批量导出，为结账保留处理能力[^sre]。

[^partial]: AWS Builders’ Library，[Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) 讨论远端已产生副作用却发生超时的情形。
[^idemp-draft]: [Idempotency-Key 草案第 09 版 §2](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header-09#section-2) 说明结构化字符串语法、可选指纹、保留期和重复请求的建议处理。
[^stripe-idemp]: Stripe 的 [API v1 幂等请求](https://docs.stripe.com/api/idempotent_requests) 和 [API v2 幂等性](https://docs.stripe.com/api-v2-overview#idempotency) 描述各自的作用域、重放窗口和失败处理。
[^brandur-idemp]: Brandur Leach，[Implementing Stripe-like Idempotency Keys in Postgres](https://brandur.org/idempotency-keys) 用支付请求说明原子阶段、外部副作用和恢复点。
[^sqlite]: [SQLite 事务文档 §2.1–2.2](https://www.sqlite.org/lang_transaction.html#deferred_immediate_and_exclusive_transactions) 说明单写者模型和 `BEGIN IMMEDIATE` 的锁竞争行为。
[^gcra]: Brandur Leach，[Rate Limiting, Cells, and GCRA](https://brandur.org/rate-limiting) 说明固定窗口边界和 GCRA 理论到达时间的更新方法。
[^quota]: [RFC 6585 §4](https://www.rfc-editor.org/rfc/rfc6585#section-4) 定义 `429`。[RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3) 说明 `Retry-After` 的两种取值，[§15.6.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.4) 定义 `503`。
[^ratelimit-draft]: [RateLimit 草案第 12 版](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-ratelimit-headers-12) 定义名义策略、可用量与有效窗口，以及与 `Retry-After` 并存时的优先级。
[^jitter]: Marc Brooker，[Exponential Backoff and Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) 给出全抖动算法及与无抖动重试的仿真对照。
[^sre]: Google SRE，[Handling Overload](https://sre.google/sre-book/handling-overload/) 及 [Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/) 说明按关键度降载和限制重试放大的方法。
