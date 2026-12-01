---
title: "API 工程（七）：超时预算、幂等重试与限流过载保护"
description: "从下单超时出发，用幂等键和 SQLite 并发实验验证何时可以重发，说明限流、随机退避与重试预算。"
publishDate: "2027-01-07T12:00:00+08:00"
tags: ["api", "concurrency"]
---

收银台提交订单，等了两秒只看到「请求超时」。订单可能还没送达，也可能已经写入，只是响应没有回来。若店员再按一次确认，怎样让服务端认出这是同一笔购买？超时本身无法回答服务端是否已经执行[^ddia]。

让两次请求携带同一个幂等键，可以在服务端关联这笔购买。还要限制什么时候重发、最多重发多少次，以免一次故障触发更多请求。

## 三层写安全防护：ETag、数据库约束与幂等键

两名客服同时改备注，同一收银台重复建单，两次独立操作撞到数据库约束。这三类冲突发生的位置不同。

| 防护层 | 核心机制 | 解决的故障模式 | 冲突状态码 | 所属篇章 |
| :--- | :--- | :--- | :--- | :--- |
| HTTP 条件写 | `ETag` + `If-Match`（乐观并发控制） | 两名客服同时编辑同一备注导致丢失更新（覆盖他人改动） | `412` / `428` | [第二篇](/posts/api-engineering/contracts-schema-openapi/#条件写把版本号带到原子更新点) |
| 幂等键去重 | `Idempotency-Key` + 请求指纹 + 在途锁 | 同一客户端因超时/断线重试非幂等 `POST` 导致重复建单 | `400` / `422` / `409` | 本篇 |
| 存储层不变量 | 关系数据库 `UNIQUE` 约束、行锁 / `SERIALIZABLE` 事务 | 进程并发竞争、重试穿透缓存或应用层竞态下的最终数据底线 | 内部映射为 `409` / 重放 | 本篇与[第一篇](/posts/api-engineering/boundaries-design-principles/) |

`ETag` 让备注更新带上读到的版本。幂等键让收银台在重试时重用同一笔建单意图。数据库约束承担最终的并发裁决，订单与完成记录可以在同一个本地事务提交。

## `Idempotency-Key` 契约与 IETF 草案 §2.7 状态码分层

首次提交前，收银台为这笔购买生成一个随机**幂等键**（idempotency key），例如 UUID。网络超时后重试沿用原键，顾客确认新买一单时才用新键。

IETF HTTPAPI 的第 09 版草案用 RFC 9651 的结构化字符串表示 `Idempotency-Key`。在请求头中，UUID 的值因此要加双引号。下面采用草案 §2.7 的错误分层[^idemp-draft]。

| 服务端观测到的场景 | 规范状态码 | 契约行为与客户端下一步 |
| :--- | :--- | :--- |
| 要求幂等的端点缺失 `Idempotency-Key` 或格式非法 | `400 Bad Request` | 拒绝执行，返回 `application/problem+json` 指向文档[^idemp-draft] |
| 同一键被复用于不同业务载荷（指纹不匹配） | `422 Unprocessable Content` | 拒绝执行，绝不覆盖原订单；客户端修正意图前不得直接重试[^idemp-draft] |
| 同一键的前序请求仍在并发处理中（在途锁占用） | `409 Conflict` | 唯一无需修改请求即可退避后直接重试的错误[^idemp-draft] |
| 同一键、相同指纹、前序请求已完成 | 重放原响应（如 `201`） | 直接返回持久化结果，不重复建单也不二次扣减创建配额 |

### 唯一作用域与指纹计算

幂等表的唯一作用域至少包括租户、操作和键。这样同一个租户把相同键交给 `POST /orders` 与 `POST /exports` 时，两个入口不会共享建单结果。租户内用户彼此隔离时，还应加入操作者 ID。不论是否命中重放，每次请求都要先经过[认证与访问控制](/posts/api-engineering/authentication-authorization-sessions/#访问控制三元组bolabflabopla-与游标鉴权闭环)。

对校验并规范化后的业务字段计算**请求指纹**（request fingerprint），例如商品、数量和币种。JSON 空白或追踪头变化时，购买意图仍然相同。

接口也要写清幂等键保留多久，客户端自动重试窗口应短于保留期。以 Stripe 为例，API v1 至少保留键 24 小时，API v2 的重放窗口为 30 天[^stripe-idemp]。

## 并发在途锁与 Stripe 原子恢复点

```mermaid title="幂等键的并发在途锁与完成重放时序" description="请求 1 先提交占位记录，释放数据库事务后执行业务逻辑。此时请求 2 查到同键仍在处理中，收到 409。请求 1 提交订单与完成记录后，重试会得到原来的 201。"
sequenceDiagram
 participant T1 as 首次请求 (线程 1)
 participant T2 as 并发重试 (线程 2)
 participant S as 订单服务
 participant D as 数据库 (UNIQUE tenant,op,key)
 T1->>S: POST /orders, Key=K, qty=2
 T2->>S: POST /orders, Key=K, qty=2 (并发到达)
 S->>D: 事务 1：插入 in_flight 占位后提交
 D-->>S: 线程 1 占位成功
 S->>D: 事务 2：查找同一幂等键
 D-->>S: 查得状态为 in_flight
 S-->>T2: 409 Conflict (稍后重试)
 S->>D: 后续事务：写订单并将状态改为 completed
 S-->>T1: 201 Created (/orders/ord_1001)
 T2->>S: 退避后重试: Key=K, qty=2
 S->>D: 查得 completed 且指纹一致
 S-->>T2: 201 Created (/orders/ord_1001) (直接重放)
```

只在本地数据库建单时，可以在一个事务里同时提交订单与完成记录。如果还要调用支付网关，回滚本地事务也撤销不了对方已经完成的扣款。外部操作需要自己的标识和对账流程，可靠发出记录可参考[事务发件箱](/posts/database-internals/denormalization-query-oriented-modeling/#双写原子性陷阱与事务发件箱)。

Brandur Leach 介绍的 Stripe 风格设计用**原子恢复点**（atomic recovery point）记录哪些步骤已经提交[^brandur-idemp]。

1. 把本地写入拆成串行化事务。每次事务和该阶段的 `recovery_point` 一起提交，依次记录订单已创建、扣款已确认、请求已结束。
2. 在两个事务之间调用支付网关，避免持有数据库锁等待网络。每次尝试同一笔扣款时向支付网关使用同一个幂等键。支付成功后，在本地事务写入 `charge_id` 并推进恢复点。
3. 请求中断后，从最近一次已提交的恢复点继续。若支付已经成功、本地却尚未记录，依赖支付侧的幂等契约找回原结果。进程崩溃可能来不及释放占位，后台任务应按租约和恢复点接管，并在保留期结束后清理记录[^brandur-idemp]。

## 限流算法、退避抖动与过载保护

幂等键避免重复建单，但重发请求仍要经过网络、鉴权和查询。大量调用方同时重发，恢复中的服务仍可能过载。

### 四种主流限流算法矩阵

| 算法 | 核心状态与机制 | 突发流量特征 | 工程权衡 |
| :--- | :--- | :--- | :--- |
| **固定窗口**（fixed window） | 按时间段计数，例如每分钟 100 次 | 若前后两分钟都在交界处用完配额，短时间内可收到 200 次 | 易实现，后端要考虑窗口边界的突发[^gcra] |
| **滑动窗口**（sliding window） | 记录请求时间，或按相邻窗口加权估算 | 降低固定窗口边界的突发 | 日志空间随窗口内请求数增长。加权计数精度较低，只需 $O(1)$ 空间 |
| **令牌桶**（token bucket） | 按固定速率补充令牌，桶容量限制同时可用的令牌数 | 可消耗已有令牌完成短时突发 | 桶容量与补充速率分别控制突发和长期流量 |
| **通用信元速率算法**（GCRA） | 每个键记录理论到达时间 TAT | 按速率和突发额度判断能否放行 | 每键只存一个时间戳；可在同一个限流节点读取时钟[^gcra] |

GCRA 用理论到达时间 $A$ 表示前序放行请求已占用的时间。令 $T$ 为相邻请求的间隔，单位为秒，$b\ge 1$ 为允许同时通过的最大请求数。突发容忍时间为 $\tau=(b-1)T$。请求在时刻 $t$ 到达，若 $t\ge A-\tau$，就放行并更新理论到达时间。

$$
A_{\mathrm{new}} = \max(t,A)+T
$$

若请求早于允许时刻，就保留 $A$ 并返回所需等待时间 $A-\tau-t$。固定窗口换段时可以重新用满额度，GCRA 的这条规则则持续计入前一批请求[^gcra]。

### 标准化限流响应头：`RateLimit` 草案与 `Retry-After`

超出客户端配额可返回 `429 Too Many Requests`，后端过载可返回 `503 Service Unavailable`。`Retry-After` 可以用整数秒或 HTTP 日期告诉客户端何时再试[^quota]。

下面的响应采用 IETF `RateLimit` 草案第 12 版。`RateLimit-Policy` 声明配额，`RateLimit` 表示当前可用额度。草案还定义了 `RateLimit-Partition` 来声明配额的分区维度[^ratelimit-draft]。

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 12
RateLimit-Policy: "orders-write";q=100;w=60
RateLimit: "orders-write";a=0;w=12
```

:::note[草案演进与头优先级]
第 12 版用 `a` 表示可用额度，`w` 表示有效窗口秒数。同时收到 `Retry-After` 与 `RateLimit` 时，客户端应优先遵从 `Retry-After`[^ratelimit-draft]。
:::

### 指数退避 + Full Jitter、重试预算与分层降载

**全抖动指数退避**（Full Jitter）把同一波失败的客户端分散到不同时间。设 $B$ 为初始退避时间，$C$ 为上限，$k$ 为从零开始的重试序号。在区间 $[0,W_k]$ 内均匀抽取等待时间。AWS 的模拟比较了这种做法与无抖动退避的请求量[^jitter]。

$$
W_k = \min(C, B \cdot 2^k)
$$

**重试预算**（retry budget）限制一段时间内重发的请求。若三层服务各重试 3 次，每层共有 4 次尝试，最下游最多收到 $4^3=64$ 次调用。可以只在一层重试，并同时给单次调用设置尝试上限。按原始请求量设置 10% 的重试额度时，同一计量窗口的总发送量不超过原始请求量的 1.1 倍[^sre]。

过载时可以按请求关键度**降载**（load shedding），优先舍弃批量导出和推荐刷新，为结账与支付回调保留容量。Google SRE 的做法是把关键度随 RPC 传递，客户端也按近期接受比例实施本地限流[^sre]。

## 实验：真并发在途锁竞态、指纹冲突与退避预算（Python 3.9+）

本例使用 Python 3.9 及以上版本的标准库。两个线程在 `Barrier` 集合，使用同一个键向 SQLite 建单。第一个线程提交 `in_flight` 后暂停，给第二个线程留出查到占位的时间。

1. 占位仍在时，同键同请求得到 `409`。
2. 订单提交后，同键同请求重放原 `201`。另一操作使用同一个键时，拥有自己的作用域。
3. 同键改数量会触发 `422`，缺失键会触发 `400`。
4. 剩余时间不足以等待 `Retry-After` 时，停止重试。脚本也比较固定窗口和 GCRA 在窗口交界处放行的请求数。

保存为 `idempotency_race_lab.py`，运行 `python3 idempotency_race_lab.py`。

```python title="idempotency_race_lab.py"
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import hashlib
import json
import random
import sqlite3
import time


def payload_fingerprint(sku: str, qty: int) -> str:
    canonical = json.dumps({"sku": sku, "qty": qty}, sort_keys=True).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def create_order(db_path: Path, tenant: str, op: str, key: str, sku: str, qty: int, work_delay: float = 0.0):
    # IETF draft §2.7: missing/malformed Idempotency-Key -> 400
    if not isinstance(key, str) or not (1 <= len(key) <= 64):
        return 400, None
    if not (sku == "KB-01" and type(qty) is int and 1 <= qty <= 99):
        return 422, None

    fp = payload_fingerprint(sku, qty)

    # Phase 1: Atomically claim the in-flight lock under UNIQUE(tenant, op, idempotency_key)
    with closing(sqlite3.connect(db_path, timeout=5)) as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT status, fingerprint, order_id FROM idempotency_keys "
            "WHERE tenant = ? AND op = ? AND idempotency_key = ?",
            (tenant, op, key),
        ).fetchone()
        if row:
            status, saved_fp, order_id = row
            db.rollback()
            if saved_fp != fp:
                return 422, None  # IETF draft §2.7: fingerprint mismatch -> 422
            if status == "in_flight":
                return 409, None  # IETF draft §2.7: concurrent in-flight -> 409
            return 201, f"/orders/{order_id}"
        db.execute(
            "INSERT INTO idempotency_keys(tenant, op, idempotency_key, status, fingerprint) "
            "VALUES (?, ?, ?, 'in_flight', ?)",
            (tenant, op, key, fp),
        )
        db.commit()

    # Phase 2: Simulated external call outside DB lock so concurrent arrival hits 409
    if work_delay > 0:
        time.sleep(work_delay)

    # Phase 3: Atomically persist order and mark recovery point completed
    with closing(sqlite3.connect(db_path, timeout=5)) as db:
        db.execute("BEGIN IMMEDIATE")
        seq = db.execute("SELECT COUNT(*) FROM orders").fetchone()[0] + 1001
        order_id = f"ord_{seq}"
        db.execute(
            "INSERT INTO orders(public_id, tenant, sku, qty, total_cents) VALUES (?, ?, ?, ?, ?)",
            (order_id, tenant, sku, qty, qty * 29900),
        )
        db.execute(
            "UPDATE idempotency_keys SET status = 'completed', order_id = ? "
            "WHERE tenant = ? AND op = ? AND idempotency_key = ?",
            (order_id, tenant, op, key),
        )
        db.commit()
    return 201, f"/orders/{order_id}"


def full_jitter_attempts(deadline_s: float, retry_after_s: float, base_s: float = 0.5, cap_s: float = 8.0, max_attempts: int = 3) -> int:
    rng = random.Random(42)
    elapsed, sent = 0.0, 0
    while sent < max_attempts and elapsed < deadline_s:
        sent += 1
        elapsed += 0.5  # One failed attempt duration
        backoff = rng.uniform(0.0, min(cap_s, base_s * (2 ** (sent - 1))))
        wait = max(retry_after_s, backoff)
        if elapsed + wait >= deadline_s:
            break
        elapsed += wait
    return sent


with TemporaryDirectory() as tmp:
    path = Path(tmp) / "orders.db"
    with closing(sqlite3.connect(path)) as db:
        db.executescript(
            """
            CREATE TABLE orders (
                public_id TEXT PRIMARY KEY,
                tenant TEXT NOT NULL,
                sku TEXT NOT NULL,
                qty INTEGER NOT NULL,
                total_cents INTEGER NOT NULL
            );
            CREATE TABLE idempotency_keys (
                tenant TEXT NOT NULL,
                op TEXT NOT NULL,
                idempotency_key TEXT NOT NULL,
                status TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                order_id TEXT,
                UNIQUE(tenant, op, idempotency_key)
            );
            """
        )

    # 1. True concurrent in-flight race: one thread wins & works, the other gets 409 immediately
    gate = Barrier(2)

    def racer(_):
        gate.wait()
        return create_order(path, "shop_A", "POST:/orders", "idem-001", "KB-01", 2, work_delay=0.15)

    with ThreadPoolExecutor(2) as pool:
        race_results = sorted(pool.map(racer, range(2)), key=lambda x: x[0])

    assert race_results == [(201, "/orders/ord_1001"), (409, None)]

    # 2. Post-commit replay returns the original 201 without creating a second order
    replay = create_order(path, "shop_A", "POST:/orders", "idem-001", "KB-01", 2)
    # 3. Same key with different payload -> 422; missing key -> 400
    mismatch = create_order(path, "shop_A", "POST:/orders", "idem-001", "KB-01", 3)
    bad_key = create_order(path, "shop_A", "POST:/orders", "", "KB-01", 2)
    # 4. Same key on a DIFFERENT operation does not collide thanks to UNIQUE(tenant, op, key)
    other_op = create_order(path, "shop_A", "POST:/exports", "idem-001", "KB-01", 2)

    with closing(sqlite3.connect(path)) as db:
        rows = db.execute("SELECT public_id, qty, total_cents FROM orders ORDER BY public_id").fetchall()

    assert replay == (201, "/orders/ord_1001")
    assert mismatch == (422, None)
    assert bad_key == (400, None)
    assert other_op == (201, "/orders/ord_1002")
    assert rows == [("ord_1001", 2, 59800), ("ord_1002", 2, 59800)]

    print("concurrent race:", race_results)
    print("replay:", replay, "mismatch:", mismatch[0], "bad_key:", bad_key[0])
    print("retry budget attempts (deadline=0, 2, 20):",
          full_jitter_attempts(0, 5), full_jitter_attempts(2, 5), full_jitter_attempts(20, 1))

    # 5. Fixed Window 2x boundary burst vs GCRA (limit: 5 req / 10s, emission T=2s, burst tau=8s)
    def fixed_window_burst(timestamps, limit=5, window=10.0):
        counts = {}
        allowed = 0
        for ts in timestamps:
            bucket = int(ts // window)
            if counts.get(bucket, 0) < limit:
                counts[bucket] = counts.get(bucket, 0) + 1
                allowed += 1
        return allowed

    def gcra_burst(timestamps, period=2.0, burst=5):
        tat, tau, allowed = 0.0, (burst - 1) * period, 0
        for ts in timestamps:
            if ts >= tat - tau:
                tat = max(ts, tat) + period
                allowed += 1
        return allowed

    # 5 requests at t=9.9s + 5 requests at t=10.1s (10 requests in 0.2 seconds!)
    spike = [9.9] * 5 + [10.1] * 5
    fw_ok, gcra_ok = fixed_window_burst(spike), gcra_burst(spike)
    assert fw_ok == 10 and gcra_ok == 5
    print(f"0.2s boundary spike (10 reqs): fixed_window_allowed={fw_ok} gcra_allowed={gcra_ok}")
```

实测输出如下：

```text
concurrent race: [(201, '/orders/ord_1001'), (409, None)]
replay: (201, '/orders/ord_1001') mismatch: 422 bad_key: 400
retry budget attempts (deadline=0, 2, 20): 0 1 3
0.2s boundary spike (10 reqs): fixed_window_allowed=10 gcra_allowed=5
```

第一个线程占位后，另一个收到 `409`。提交完成后，同一个键可以重放 `ord_1001`，但改了数量会得到 `422`。如果端到端预算只有 2 秒，而服务端要求等 5 秒，第一次失败后就没有时间再试。

最后一行把 10 个请求集中在固定窗口边界前后。固定窗口放过了全部请求，GCRA 只放行配置允许的 5 个。

<span id="本地响应丢失和并发重试实验"></span>

### 对照实验：在同一事务中登记和提交

上面的实验先提交在途占位，所以并发请求可能收到 `409`。下面用 SQLite 的 `BEGIN IMMEDIATE` 让本地写入串行。第一个调用提交后故意丢弃回执，两次重试查到同一笔订单。再换新键让两个请求同时起跑，最终查询核对每个键只落了一笔订单。保存为 `orders_atomic.py`，用 Python 3 运行。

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

数据库编号是这个独立实验的内部值。等待写锁超过一秒会由 SQLite 抛出异常，配额拒绝则由实验显式返回 `429`。

## 总结

收银台超时后可以用同一个幂等键再问服务端。服务端根据记录判断需要继续执行、请调用方稍后重试，还是直接返回原订单。客户端还要尊重剩余截止时间和服务端的等待要求。[API 工程系列导读](/series/api-engineering/)列出了订单资源、契约、查询和版本演进的相关章节。

## 延伸阅读

- Martin Kleppmann，《*Designing Data-Intensive Applications*》（第 1 版第 8–9 章；2026 年第 2 版顺延为第 9–10 章）——分布式系统中的部分失败、无界延迟与共识边界。
- Brandur Leach，[*Implementing Stripe-like Idempotency Keys in Postgres*](https://brandur.org/idempotency-keys) 与 [*Rate Limiting, Cells, and GCRA*](https://brandur.org/rate-limiting)——原子恢复点与 GCRA 算法的经典工程拆解。
- Google SRE Book，[Chapter 21: Handling Overload](https://sre.google/sre-book/handling-overload/) 与 [Chapter 22: Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/)——重试预算、客户端自适应限流与 Criticality 分级降载。

[^ddia]: Martin Kleppmann，[*Designing Data-Intensive Applications* Ch. 8–9](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch08.html)（[第 2 版 Ch. 9](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781098119058/ch09.html)）阐明异步网络中超时无法判定服务端是否已执行。
[^idemp-draft]: [`draft-ietf-httpapi-idempotency-key-header-09`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)（2026-11-21，Active Internet-Draft）§2.1 定义 RFC 9651 String 语法，§2.7 规定缺失/非法返回 `400`、指纹不匹配返回 `422`、并发在途返回 `409`。
[^stripe-idemp]: [Stripe API: Idempotent Requests](https://docs.stripe.com/api/idempotent_requests) 与 [Stripe API v2 Overview](https://docs.stripe.com/api-v2-overview) 对比 API v1（24 小时保留）与 API v2（30 天保留、支持 `DELETE` 与失败续跑）。
[^brandur-idemp]: Brandur Leach，[*Implementing Stripe-like Idempotency Keys in Postgres*](https://brandur.org/idempotency-keys) 详解原子阶段、`recovery_point` 状态机、外部状态变更边界与后台 `enqueuer`/`completer`/`reaper`。
[^gcra]: Brandur Leach，[*Rate Limiting, Cells, and GCRA*](https://brandur.org/rate-limiting) 对比固定窗口突发脉冲、传统漏桶与仅需单一 TAT 时间戳的 GCRA 算法。
[^quota]: [RFC 6585 §4](https://www.rfc-editor.org/info/rfc6585/) 定义 `429 Too Many Requests`（禁止缓存）；[RFC 9110 §10.2.3, §15.6.4](https://httpwg.org/specs/rfc9110.html) 定义 `Retry-After` 与 `503 Service Unavailable`。
[^ratelimit-draft]: [`draft-ietf-httpapi-ratelimit-headers-12`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)（2026-11-20，Active Internet-Draft）定义 `RateLimit-Policy`、`RateLimit`（`a=`/`w=` 参数）与 `RateLimit-Partition`，§5/§7 规定 `Retry-After` 优先。
[^jitter]: Marc Brooker，[AWS Architecture Blog: *Exponential Backoff and Jitter*](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) 对比 No/Full/Equal/Decorrelated Jitter 的数学公式与负载仿真结果。
[^sre]: Google SRE Book，[*Handling Overload* (Ch. 21)](https://sre.google/sre-book/handling-overload/) 与 [*Addressing Cascading Failures* (Ch. 22)](https://sre.google/sre-book/addressing-cascading-failures/) 给出 10% 重试预算、64 倍级联放大算例、客户端自适应限流与 Criticality 四级降载。
