---
title: "API 工程（七）：超时预算、幂等重试与限流过载保护"
description: "模拟订单已提交但响应丢失，让两个重试同时携带原幂等键，检查订单行数、结果重放和请求冲突，再用本地配额验证哪些重试不应发出。"
publishDate: "2027-01-07T12:00:00+08:00"
tags: ["api", "concurrency"]
---

收银台提交一张订单，等了两秒，只看到「请求超时」。店员想再按一次确认。如果刚才是请求没送到，重发能帮他建单；如果是服务端已经建单、回程没送到，重发就可能多建一单。客户端的屏幕完全一样，服务端却处在两个不同的状态。要不要重试，不能看屏幕猜。

## 超时后的未知结果

```mermaid title="第一次创建已提交，调用方却没拿到编号" description="创建和去重记录一起提交，第一次响应没有到达。调用方带同一个键再次提交，服务从记录中取出原编号，不再创建。"
sequenceDiagram
 participant C as 收银台
 participant S as 订单服务
 participant D as 数据库
 C->>S: 创建订单，键 K，数量 2
 S->>D: 一起提交订单 1 和 K 的成功结果
 D-->>S: 提交成功
 Note over C,S: 首次响应未送达，收银台超时
 C->>S: 重试，仍为 K 和数量 2
 S->>D: 查询 K 的结果
 S-->>C: 201，仍指向订单 1
```

**超时**（timeout）说明调用方停止等待，不说明对端回滚。[HTTP 方法的幂等性](/posts/api-engineering/boundaries-design-principles/#请求方法语义与状态码契约)比较的是重复请求的预期效果；`POST` 本身不提供这种保证。不了解目标操作是否幂等、又不能确定第一次没有生效时，不应自动重试非幂等请求[^http]。这里让订单 API 额外提供一种约定，把「同一次购买」与「又买了同样商品」区分开来。

## 幂等键的作用域和请求语义

在第一次发送**之前**，收银台为购买意图生成随机的**幂等键**（idempotency key）。断线恢复、代理转发和同一次点击的重试都沿用它；顾客明确又买一份，才生成新键。只按请求内容去重会吞掉第二笔合法生意，只在收到响应后才记录键则无法恢复第一次超时。IETF 有关于 `Idempotency-Key` 字段的草案；以下保留期、状态码与重放策略是本服务自己的契约，不把草案当成已经统一实施的 RFC[^key]。

本例只处理「创建某个租户的订单」，键的唯一范围是 `(已认证租户, 创建订单操作, K)`；若同一租户里的调用者不共享订单可见性，还要把调用者或业务账户纳入作用域。无论是否重放，都先执行[当前访问检查](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)。键不是凭证，更不能用别人的键换取已保存的响应。请求签名来自**校验并归一化后的业务输入**：固定商品只比较整数数量，真实订单还应比较币种、商品、折扣选择等所有会改变效果的值，不拿 JSON 空格或请求追踪编号做比较。

| 服务看到的状态 | 本例的决定 |
| --- | --- |
| 新键且有配额 | 创建，保存成功结果并返回 `201` 和订单位置 |
| 相同键、相同输入，已完成 | 返回原结果，不扣第二次创建配额 |
| 相同键、不同但各自合法的输入 | `409`，不改订单；调用方应核对意图，不应换新键盲试 |
| 首次事务仍在执行 | 在有限时间内等它结束，随后按上述规则判断；不能无限占住连接 |

不能永久保存所有键。比如契约规定至少保留 24 小时，客户端的自动重试窗口就必须短于它。超出窗口后，先按稳定业务编号查询或转人工对账；拿过期键当作有效凭证再发一次不能保证不重复。

### 原子登记、提交与结果复用

如果先查「这个键有没有出现过」，再无条件插单，两个并发请求都可能读到「没有」。另一个错误是先提交订单、再写去重记录：两者之间一旦中断，就没证据判断要不要补单。这里把订单和去重记录合并为一行：唯一约束保护租户与键，事务同时固定订单编号、原输入和回复所需的信息。服务器若在事务提交前退出，这一行不可见；若在提交后、发回复前退出，则能用这行重建同一个 `201`、`Location` 和编号。这种做法适合本例不可变的创建回执，不能用今天的订单状态冒充昨天的创建响应。

下面的事务只管本地数据库。若在事务里调用外部收款，再遇到本地回滚，对方并不会陪着回滚。那时需要给外部效果单独的操作标识、[事务性 Outbox 与对账流程](/posts/database-internals/denormalization-query-oriented-modeling/#cqrsoutbox-与变更日志投影)；不能把数据库的一条唯一约束说成整个链路「恰好执行一次」。

## 限流、配额和过载响应

连续三层各把一次请求扩展为三次尝试，最坏可把一次业务调用放大成 27 次底层尝试。让一个知道业务语义的层负责重试，限制**总尝试次数和端到端截止时间**。每次拨号、等响应和退避都要扣同一份预算；指数退避加随机抖动能摊开一群同时醒来的客户端，但不能让已经到期的请求重新拥有时间[^retry]。

`429 Too Many Requests` 对应某个调用方触及速率或配额边界；`503 Service Unavailable` 则适合服务暂时不可用，例如有界工作队列已满。两者都可给 `Retry-After` 建议等待时间（秒数或 HTTP 日期），并不承诺届时一定成功[^quota][^after]。入口先限制报文大小、键长度、认证主体的请求速率和并发量；服务再校验数量范围，用参数绑定访问存储。别把业务计费配额和入口保护混成一个：重放成功结果不该再计一次新订单，却仍然消耗入口和数据库资源。业务限额挡不住大量重复查询占满线程[^overload]。

## 本地响应丢失和并发重试实验

用 Python 3 标准库和一个临时 SQLite 文件，每个调用建立独立连接。`BEGIN IMMEDIATE` 在读取幂等键之前就申请写事务，连接配置了 1 秒忙等待超时；如果等不到锁，示例不把异常冒充 `429`，生产适配层应退回暂不可用并给出重试策略。两组客户端都同时起跑：第一组重放已经提交的订单，第二组在新窗口竞争此前未使用的键。这里的 `now` 是测试时钟，租户每 10 秒窗口最多创建一单；它不是订单保留期，上一窗口的成功回执仍可重放[^sqlite]。

```python
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import sqlite3

def create(path, tenant, key, qty, now):
    if not (isinstance(key, str) and 0 < len(key) <= 64 and type(qty) is int and 1 <= qty <= 99):
        return 422, None
    with closing(sqlite3.connect(path, timeout=1)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        old = db.execute("SELECT id,qty FROM orders WHERE tenant=? AND k=?",
                         (tenant, key)).fetchone()
        if old:
            return (201, f"/orders/{old[0]}") if old[1] == qty else (409, None)
        window = now // 10
        used = db.execute("SELECT 1 FROM orders WHERE tenant=? AND slot=? LIMIT 1",
                          (tenant, window)).fetchone()
        if used:
            return 429, 10 - now % 10
        row = db.execute("INSERT INTO orders(tenant,k,qty,slot) VALUES (?,?,?,?)",
                         (tenant, key, qty, window))
        return 201, f"/orders/{row.lastrowid}"

with TemporaryDirectory() as tmp:
    path = Path(tmp) / "orders.db"
    with closing(sqlite3.connect(path)) as db:
        db.execute("""CREATE TABLE orders(id INTEGER PRIMARY KEY, tenant TEXT NOT NULL,
          k TEXT NOT NULL, qty INTEGER NOT NULL, slot INTEGER NOT NULL, UNIQUE(tenant,k))""")
    def first_delivery():
        create(path, "A", "purchase-1", 2, 2)  # Transaction has returned and committed.
        raise TimeoutError("response lost")
    try:
        first_delivery()
    except TimeoutError:
        print("first: no receipt")
    def simultaneous(key, now):
        ready = Barrier(2)
        def submit(_):
            ready.wait()
            return create(path, "A", key, 2, now)
        with ThreadPoolExecutor(2) as pool:
            return list(pool.map(submit, range(2)))

    replies = simultaneous("purchase-1", 3)
    assert replies == [(201, "/orders/1")] * 2
    conflict = create(path, "A", "purchase-1", 3, 3)
    quota = create(path, "A", "purchase-2", 2, 3)
    fresh = simultaneous("purchase-3", 12)
    assert fresh == [(201, "/orders/2")] * 2
    with closing(sqlite3.connect(path)) as db:
        rows = db.execute("SELECT id,qty FROM orders ORDER BY id").fetchall()
    assert (conflict, quota, rows) == ((409, None), (429, 7), [(1, 2), (2, 2)])
    print("replays", replies)
    print("fresh key", fresh, "rows", rows)
    print("conflict", conflict[0], "quota", quota[0], "Retry-After", quota[1])
```

```text
first: no receipt
replays [(201, '/orders/1'), (201, '/orders/1')]
fresh key [(201, '/orders/2'), (201, '/orders/2')] rows [(1, 2), (2, 2)]
conflict 409 quota 429 Retry-After 7
```

事务在 `with` 块正常退出时提交，之后才在调用侧故意丢弃回执。这和「第一次根本没有调用」是两个不同测试。旧键返回订单 1；两个调用者首次提交新键时也得到相同的订单 2。屏障只使两者同时起跑，具体谁先拿到写锁由 SQLite 调度。最终查询验证每个意图只落了一行；两个相同的响应本身不足以证明这一点。

回到时刻 3 的配额拒绝，当时服务建议至少等 7 秒；如果用户只给了总共 2 秒，现在应做的事是**不发下一次请求**。下面用逻辑时钟检查这个决定。已知本例每次尝试耗时 1 秒，真实实现则用单调时钟读取已花费的时间，把剩余预算传给底层调用。`wait` 已取本地抖动退避和服务端建议的较大值。

```python
def attempts(deadline, wait, cap=3):
    now, sent = 0, 0
    while sent < cap and now < deadline:
        sent += 1
        now += 1  # One unsuccessful attempt.
        if now + wait >= deadline:
            break
        now += wait
    return sent

assert attempts(0, 7) == 0
assert attempts(2, 7) == 1
assert attempts(30, 2) == 3
print("sent:", attempts(0, 7), attempts(2, 7), attempts(30, 2))
```

输出是 `sent: 0 1 3`。第一种连首次尝试都没发，第二种在配额窗口重开前就会超时，第三种还有时间却已用完次数。订单行上的键回答的是「再收到同一次购买能否安全处理」，预算回答的则是「此刻是否还应让它到达服务」；只有这两个问题都答得出来，收银台上的重试按钮才有确定的含义。

[^http]: [RFC 9110 §9.2.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2) 定义幂等方法与重试非幂等请求的限制。
[^key]: [IETF Idempotency-Key HTTP Header Field 草案及状态](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) 讨论键、请求指纹和服务端保留策略。
[^retry]: [AWS Builders’ Library：Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) 讨论超时选择、重试放大和带抖动的退避。
[^quota]: [RFC 6585 §4](https://www.rfc-editor.org/rfc/rfc6585.html#section-4) 定义 429；[RFC 9110 §15.6.4](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.6.4) 定义 503。
[^after]: [RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3) 给出 Retry-After 的两种表示。
[^overload]: [Google SRE：Handling Overload](https://sre.google/sre-book/handling-overload/) 解释按容量拒绝工作、限制重试与避免过载扩散。
[^sqlite]: [SQLite Transactions](https://www.sqlite.org/lang_transaction.html) 说明 `BEGIN IMMEDIATE` 和写事务竞争时的行为。
