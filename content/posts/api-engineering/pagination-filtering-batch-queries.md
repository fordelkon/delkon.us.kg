---
title: "API 工程（三）：分页游标、过滤排序与批量查询"
description: "对比两次翻页之间插入订单时的 Offset 与 Keyset 分页，用 SQLite 查看索引访问路径，并说明游标、过滤与批量查询的契约。"
publishDate: "2027-01-03T12:00:00+08:00"
tags: ["api", "database"]
---

订单列表每页显示两行。客服读完第一页，同事新建了一张订单。客服点「下一页」，刚看过的订单又出现了。这两次查询都只读了已提交的数据，重复仍会发生。

关键在接口如何定义「下一页」。它可以从当前结果的第三个位置继续数，也可以从上一页最后读到的订单往后找。

## 列表的稳定排序契约

四张订单按创建时刻 `stamp` 递减排列，依次是 `ord_1004`、`ord_1003`、`ord_1002`、`ord_1001`。中间两张同在时刻 20 创建，只按时间倒序无法规定它们的先后。若第一页以 `ord_1003` 结尾，第二页用 `WHERE stamp < 20` 续读，就会跳过同一时刻的 `ord_1002`。

用[公开编号 `public_id`](/posts/api-engineering/boundaries-design-principles/#写入哪些字段读取哪些字段)打破并列，便能定义**全序**（total order）。本例两列都不为空，且 `public_id` 唯一，因此 `ORDER BY stamp DESC, public_id DESC` 足以确定每一行的位置。缺少能确定顺序的 `ORDER BY` 时，数据库不保证 `LIMIT` 每次选出同一个子集[^limit]。索引可以加快这项操作。

## 位置分页的漂移与扫描代价

把四张订单排成一行，竖线左边是第一页（2 行），括号里是 `stamp`：

```mermaid title="并发插入如何导致 Offset 分页重复、Keyset 分页保持稳定" description="在第一页读完 (30, ord_1004) 与 (20, ord_1003) 后新插入 (40, ord_1005)。Offset 跳过前两行会重复返回 ord_1003；Keyset 按边界 (20, ord_1003) 续读则准确返回 ord_1002 与 ord_1001。"
flowchart TB
 p1["第一页读完：ord_1004(30), ord_1003(20)<br/>游标边界 edge = (20, ord_1003)"] --> ins["并发写入新订单：ord_1005(40)"]
 ins --> off["OFFSET 2：跳过 ord_1005, ord_1004<br/>返回 ord_1003(重复), ord_1002"]
 ins --> key["Keyset：(stamp, public_id) < (20, ord_1003)<br/>准确返回 ord_1002, ord_1001"]
 class p1 resource
 class ins state
 class key result
 class off risk
```

**偏移量分页**（offset pagination）在并发写入下会出现两类漂移：头部插入新行导致上一页末尾重复，头部删除旧行导致下一页开头漏读。更昂贵的是执行代价——要跳过前 10 万行，数据库仍须先定位并丢弃那 10 万条索引项，翻页越深延迟越线性攀升[^row]。

## 键集分页、`LIMIT + 1` 与不透明游标

**键集分页**（keyset pagination）记住上一页最后一行的完整排序键。本例的边界是 `(20, "ord_1003")`，两列都降序，所以后续行满足 `(stamp, public_id) < (20, "ord_1003")`。也就是时间早于 20，或者时间相同而公开编号更小[^row]。

升序与降序混用时，续页条件要按每一列的方向分别展开。

### 用 `LIMIT page_size + 1` 判定 `has_more`

单看这一页是否返回了 `page_size` 行，不能确定下一页是否有数据。若总行数恰好是页大小的整数倍，客户端会多发一次空请求。另做 `COUNT(*)` 要多查一次，还可能和取页查询读到不同快照。

服务端可以多取一行，也就是用 `LIMIT page_size + 1`。确实多取到一行时，返回前 `page_size` 行，并根据返回给客户端的最后一行签发 `next_page_token`。否则返回空令牌，表示列表结束[^page]。

### 不透明游标：HMAC 签名 vs AEAD 加密与鉴权闭环

Google AIP-158 明确要求续页令牌必须是**不透明的**（opaque）URL 安全字符串，禁止客户端自行解析或拼接内部排序键[^page]——把明文 JSON 做一次 Base64 编码并不是充分的混淆，调用方一旦依赖其中的字段名或分片号，服务端就再也无法更换索引或底层存储。

工程上生成不透明游标主要有三种实现，权衡如下：

| 方案 | 防篡改 | 隐藏内部键与排序字段 | 服务端存储 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| HMAC-SHA256 签名令牌 | 是 | 否，载荷仍可读 | 无状态 | 游标内部字段可公开，只需校验完整性 |
| AEAD 认证加密令牌 | 是 | 是 | 无状态 | 需要隐藏排序键、分片编号或业务时间戳 |
| 服务端短生命周期句柄 | 是 | 是 | 有状态，需要设置过期时间 | 游标状态较大，或需要主动撤销 |

:::caution[持有游标绝不等于拥有读取权限]
续页先通过[认证与对象级鉴权](/posts/api-engineering/authentication-authorization-sessions/#访问控制三元组bolabflabopla-与游标鉴权闭环)，再校验游标。**查询指纹**应绑定租户、调用者、规范化后的过滤条件、排序与投影。令牌过期、损坏或查询条件与原请求不符时，本例返回 `400 Bad Request`，让客户端重新查询。续页只允许调整 `page_size`[^page]。
:::

## 过滤、排序白名单与复合索引最左前缀

例如客户端请求 `status=paid`、`sort=-stamp,-public_id`、`page_size=2`。服务端先按可见范围和过滤条件筛选，再按全序取三行，最后选取响应字段。即使响应里不显示 `stamp`，签发游标时也需要它。

- 过滤与排序使用白名单。字段未开放、操作符非法或页大小越界时，本例返回 `422 Unprocessable Content`。AIP-158 对超上限的正整数采用另一种接口约定，允许钳到上限[^page]。若实现 AIP-160 的过滤语法，`OR` 优先于 `AND`，还应为表达式设复杂度上限[^filter]。
- 对「按租户和状态筛选，再按时间和编号翻页」的查询，把租户和状态放在索引前缀，再接两列排序键。若客户端改按索引未覆盖的其他列排序，SQLite 可能需要 `USE TEMP B-TREE FOR ORDER BY`。参见[执行计划的访问路径](/posts/database-internals/query-processing-execution/)。

## 批量查询：`207 Multi-Status`、`200 OK` 与原子性权衡

客服手里有一组订单编号，想把对应订单一次查回来。这类请求可以直接接收编号列表，省去逐条查询的往返。先分别约定读取是否来自同一时点，以及能否返回部分结果。AIP-231 的 BatchGet 用于在一致时点获取一组资源，并要求全成全败。逐个查询后遇错整批报错，只保证输出全有或全无。若需要一致时点，可以在同一个读快照里完成查询[^batch]。

| 批处理模型 | HTTP 状态码与结构 | 原子性 vs 部分成功 | 典型场景与权衡 |
| :--- | :--- | :--- | :--- |
| **Google AIP-231 `BatchGet`**（及同步 `BatchCreate/Update/Delete`） | `200 OK` 或整体 `4xx`/`5xx` | **必须严格原子**（全成功或全失败，按输入顺序返回）[^batch] | 适合强一致读取；若其中任意一条无权限或不存在则整批报错，避免静默漏项。 |
| **`200 OK` + 每项状态数组** | 外层 `200`，体内每项带 `id`、`status`、`body`/`problem` | 允许部分成功 | 外层 `200` 表示批请求已处理，每项仍须独立做[对象级访问检查](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)。 |
| **`207 Multi-Status`**（RFC 4918 §11.1, §13） | `207`，原生规范绑定 WebDAV XML `<multistatus>` | 允许混合成功/失败与依赖中止（`424`）[^webdav] | 不少 JSON API 借用 `207` 提示调用方「必须逐项检查」，但非 RFC 4918 原生载荷，部分网关与 SDK 需定制解析。 |
| **异步长任务批处理**（`202 Accepted` / AIP 异步 `Operation`） | 提交返回 `202` + `Location` 监视 URI | 支持大批量部分成功（如 AIP-233/234/235 在 `OperationMetadata` 中用 `failed_requests` 报告单项错误）[^batch] | 衔接[第一篇的 `202` 导出闭环](/posts/api-engineering/boundaries-design-principles/#成功语义201204-与-202-异步闭环)；需要整份财务对账单零重复、零遗漏时，必须在数据库同一快照（Repeatable Read / Snapshot）下生成导出文件，再对快照分页。 |

## 实验：非 `rowid` 复合索引的真双列 Seek、万行深翻页与游标验签

SQLite 会把 `INTEGER PRIMARY KEY` 映射为 `rowid`。本例改用独立的公开字符串编号 `public_id`，这样可以观察时间相同的订单怎样凭第二列决定续读边界。脚本只依赖 Python 3.9 及以上版本的标准库。

1. 并发插入 `"ord_1005"` 后 `OFFSET` 重复返回 `"ord_1003"`，而真双列行值比较 `(stamp, public_id) < (?, ?)` 精准续读；
2. `LIMIT page_size + 1` 准确判定 `has_more`；
3. HMAC-SHA256 不透明游标拦截篡改、过期与跨租户/改过滤条件重放；
4. 用 `EXPLAIN QUERY PLAN` 检查无索引时的排序、偏移量分页的扫描起点和键集分页的范围条件。再对 10,000 行数据比较 `OFFSET 9000` 与键集查询的耗时。
5. 修改已读订单的 `stamp` 暴露「游标只是边界，不是静态快照」的本质限制。

保存为 `pagination_lab.py`，运行 `python3 pagination_lab.py`。

```python title="pagination_lab.py"
import base64
import hashlib
import hmac
import json
import sqlite3
import time

SECRET = b"demo-cursor-signing-key-32bytes!"


def sign_cursor(payload: dict) -> str:
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    sig = hmac.new(SECRET, raw, hashlib.sha256).digest()[:16]
    return base64.urlsafe_b64encode(raw + sig).decode("ascii").rstrip("=")


def verify_cursor(token: str, expected_fp: str, now: int):
    try:
        padded = token + "=" * (-len(token) % 4)
        blob = base64.urlsafe_b64decode(padded.encode("ascii"))
        raw, sig = blob[:-16], blob[-16:]
        expected_sig = hmac.new(SECRET, raw, hashlib.sha256).digest()[:16]
        if not hmac.compare_digest(sig, expected_sig):
            return 400, None
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        return 400, None
    if now >= data["exp"] or data["fp"] != expected_fp:
        return 400, None
    return 200, (data["stamp"], data["public_id"])


def query_fp(tenant: str, status: str, sort: str) -> str:
    return hashlib.sha256(f"{tenant}|{status}|{sort}".encode()).hexdigest()[:16]


db = sqlite3.connect(":memory:")
db.execute(
    """
    CREATE TABLE orders (
        internal_id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id   TEXT NOT NULL,
        public_id   TEXT NOT NULL UNIQUE,
        status      TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        stamp       INTEGER NOT NULL
    )
    """
)
db.executemany(
    "INSERT INTO orders(tenant_id, public_id, status, total_cents, stamp) VALUES (?,?,?,?,?)",
    [
        ("shop_A", "ord_1001", "paid", 29900, 10),
        ("shop_A", "ord_1002", "paid", 59800, 20),
        ("shop_A", "ord_1003", "paid", 19900, 20),
        ("shop_A", "ord_1004", "paid", 49900, 30),
    ],
)

base_sql = "SELECT public_id, stamp FROM orders WHERE tenant_id = ? AND status = ? "
order_sql = "ORDER BY stamp DESC, public_id DESC "

# 1. Page 1 with LIMIT page_size + 1 (page_size = 2 -> fetch 3)
page_size = 2
rows = db.execute(base_sql + order_sql + "LIMIT ?", ("shop_A", "paid", page_size + 1)).fetchall()
has_more = len(rows) > page_size
page1 = rows[:page_size]
edge_id, edge_stamp = page1[-1]
fp_a = query_fp("shop_A", "paid", "-stamp,-public_id")
token = sign_cursor({"stamp": edge_stamp, "public_id": edge_id, "fp": fp_a, "exp": 200})
print("page1:", [r[0] for r in page1], "has_more:", has_more, "edge:", (edge_stamp, edge_id))

# 2. Verify cursor integrity, tenant binding, and filter binding
assert verify_cursor(token, fp_a, now=150) == (200, (20, "ord_1003"))
assert verify_cursor(token[:-2] + "AA", fp_a, now=150)[0] == 400
assert verify_cursor(token, query_fp("shop_B", "paid", "-stamp,-public_id"), now=150)[0] == 400
assert verify_cursor(token, query_fp("shop_A", "shipped", "-stamp,-public_id"), now=150)[0] == 400
assert verify_cursor(token, fp_a, now=200)[0] == 400
print("cursor checks: tamper=400 cross_tenant=400 filter_change=400 expired=400")

# 3. Concurrent insert of a newer order before page 2
db.execute(
    "INSERT INTO orders(tenant_id, public_id, status, total_cents, stamp) VALUES (?,?,?,?,?)",
    ("shop_A", "ord_1005", "paid", 89900, 40),
)

offset_sql = base_sql + order_sql + "LIMIT 2 OFFSET 2"
seek_sql = base_sql + "AND (stamp, public_id) < (?, ?) " + order_sql + "LIMIT 3"

off_ids = [r[0] for r in db.execute(offset_sql, ("shop_A", "paid"))]
seek_rows = db.execute(seek_sql, ("shop_A", "paid", edge_stamp, edge_id)).fetchall()
seek_has_more = len(seek_rows) > page_size
seek_ids = [r[0] for r in seek_rows[:page_size]]
print("after insert -> offset:", off_ids, "keyset:", seek_ids, "has_more:", seek_has_more)

for with_index in (False, True):
    if with_index:
        db.execute(
            "CREATE INDEX idx_orders_feed ON orders(tenant_id, status, stamp DESC, public_id DESC)"
        )
    p_off = [r[3] for r in db.execute("EXPLAIN QUERY PLAN " + offset_sql, ("shop_A", "paid"))]
    p_seek = [r[3] for r in db.execute("EXPLAIN QUERY PLAN " + seek_sql, ("shop_A", "paid", edge_stamp, edge_id))]
    print(f"plan(index={with_index}) offset:", p_off)
    print(f"plan(index={with_index}) keyset:", p_seek)

# 4. Mutating the sort key of an already-read order moves it past the cursor edge
db.execute("UPDATE orders SET stamp = 15 WHERE public_id = 'ord_1004'")
moved = [
    r[0]
    for r in db.execute(
        base_sql + "AND (stamp, public_id) < (?, ?) " + order_sql + "LIMIT 2",
        ("shop_A", "paid", edge_stamp, edge_id),
    )
]
print("after moving ord_1004 stamp->15:", moved)

# 5. Deep pagination benchmark on 10,000 rows: OFFSET 9000 vs row-value Keyset Seek
db.executemany(
    "INSERT INTO orders(tenant_id, public_id, status, total_cents, stamp) VALUES (?,?,?,?,?)",
    [("shop_bench", f"ord_{10000 + i}", "paid", 19900, 1000 + i // 4) for i in range(10000)],
)
bench_off = base_sql + order_sql + "LIMIT 20 OFFSET 9000"
bench_seek = base_sql + "AND (stamp, public_id) < (?, ?) " + order_sql + "LIMIT 20"
# Anchor at the 9000th row
anchor = db.execute(base_sql + order_sql + "LIMIT 1 OFFSET 8999", ("shop_bench", "paid")).fetchone()
t0 = time.perf_counter()
for _ in range(50):
    r_off = db.execute(bench_off, ("shop_bench", "paid")).fetchall()
dt_off_ms = (time.perf_counter() - t0) * 1000 / 50
t1 = time.perf_counter()
for _ in range(50):
    r_seek = db.execute(bench_seek, ("shop_bench", "paid", anchor[1], anchor[0])).fetchall()
dt_seek_ms = (time.perf_counter() - t1) * 1000 / 50
assert r_off == r_seek
print(f"10k deep page match={len(r_seek)} | offset_avg={dt_off_ms:.3f}ms | keyset_avg={dt_seek_ms:.3f}ms | speedup={dt_off_ms / dt_seek_ms:.1f}x")
```

实测输出如下（延迟受宿主机影响，计划与结果行完全确定）：

```text
page1: ['ord_1004', 'ord_1003'] has_more: True edge: (20, 'ord_1003')
cursor checks: tamper=400 cross_tenant=400 filter_change=400 expired=400
after insert -> offset: ['ord_1003', 'ord_1002'] keyset: ['ord_1002', 'ord_1001'] has_more: False
plan(index=False) offset: ['SCAN orders', 'USE TEMP B-TREE FOR ORDER BY']
plan(index=False) keyset: ['SCAN orders', 'USE TEMP B-TREE FOR ORDER BY']
plan(index=True) offset: ['SEARCH orders USING COVERING INDEX idx_orders_feed (tenant_id=? AND status=?)']
plan(index=True) keyset: ['SEARCH orders USING COVERING INDEX idx_orders_feed (tenant_id=? AND status=? AND (stamp,public_id)<(?,?))']
after moving ord_1004 stamp->15: ['ord_1002', 'ord_1004']
10k deep page match=20 | offset_avg=0.239ms | keyset_avg=0.009ms | speedup=25.6x
```

在 `plan(index=True)` 中，两种查询都利用索引筛选租户和状态。`OFFSET` 从这个范围的起点继续跳过 9,000 个条目。键集查询则把两列边界交给索引，直接从更深的位置续读。这里的一次测量约快 25 倍，结果随 SQLite 版本、数据和环境变化。

最后一行把 `ord_1004` 的时间改成 15。它移动到游标之后，因此会再次出现。前端可以按 `public_id` 去重。财务导出需要避免重复和漏读，可以采用[异步导出](/posts/api-engineering/boundaries-design-principles/#成功语义201204-与-202-异步闭环)，在同一个数据库快照上生成完整结果。

## 总结

唯一的排序键给出可续读的位置，额外读取一行即可判断是否还有下一页。游标记下位置和查询条件，订单是否可见则需在每次请求时判断。下一篇[《API 工程（四）：OIDC 登录、PKCE 与订单访问控制》](/posts/api-engineering/authentication-authorization-sessions/)用同一个游标检查租户切换后的访问权限。

## 延伸阅读

- [Google AIP-132: Standard methods: List](https://google.aip.dev/132)——标准列表接口、`order_by` 自然排序与软删除展示约定。
- Markus Winand，[*Use The Index, Luke!* — No Offset](https://use-the-index-luke.com/no-offset)——从 B-Tree 索引物理结构深入剖析 `OFFSET` 性能退化与 Keyset 寻址。
- JJ Geewax，《*API Design Patterns*》（2021，第 21–22 章）——分页、过滤与批量接口的系统模式。

[^limit]: [PostgreSQL：LIMIT 与 OFFSET](https://www.postgresql.org/docs/current/queries-limit.html) 说明为什么稳定翻页依赖确定性的 `ORDER BY`。
[^row]: [SQLite：Row Values §3.1](https://www.sqlite.org/rowvalue.html#scrolling_window_queries) 对比位置分页的跳行代价与复合键滚动窗口查询。
[^page]: [Google AIP-158: Pagination](https://google.aip.dev/158) 强制要求 `page_token` 必须为不透明（opaque）且不可由用户解析的字符串，明确仅 Base64 编码不足、每次翻页须独立鉴权，并规定空 `next_page_token` 为唯一结束信号。
[^filter]: [Google AIP-160: Filtering](https://google.aip.dev/160) 定义列表过滤表达式语法、优先级（`OR` 高于 `AND`）及非法输入校验约定。
[^batch]: [Google AIP-231](https://google.aip.dev/231) 与 [AIP-233](https://google.aip.dev/233)/[234](https://google.aip.dev/234)/[235](https://google.aip.dev/235) 说明 BatchGet 的一致时点、整批成功或失败及结果顺序，并区分同步批处理必须严格原子、异步长任务 `Operation` 可通过 `failed_requests` 与 `return_partial_success` 支持部分成功。
[^webdav]: [RFC 4918 §11.1, §13](https://www.rfc-editor.org/rfc/rfc4918) 定义 WebDAV `207 Multi-Status` 的多操作状态与部分成功语义。
