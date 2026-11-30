---
title: "API 工程（三）：分页游标、过滤排序与批量查询"
description: "在两次翻页之间插入一张订单，再移动一张已读订单的排序键。用 SQLite 查出偏移量和游标各自会重复哪一行，给过滤、续页与批量读取划清边界。"
publishDate: "2027-01-03T12:00:00+08:00"
tags: ["api", "database"]
---

订单列表每页两行。客服刚读完第一页，同事就新建了一张订单。点「下一页」，上一页的最后一行怎么又回来了？即使这两次查询都看到已提交的数据，也完全可能出现这个结果。要解释重复，先给「下一页」选一个参照物：从当前列表的第三个位置读，还是从刚读到的那张订单之后读？

## 列表的稳定排序契约

假设四张订单的 `(创建时刻, 编号)` 分别是 `(30,4)`、`(20,3)`、`(20,2)`、`(10,1)`。只承诺「按时间从新到旧」还不够：2 和 3 都在时刻 20 创建，谁在前都符合要求。若第一页最后一项是 3，第二页用 `created_at < 20`，2 就凭空消失了。

[订单集合](/posts/api-engineering/boundaries-design-principles/#写入哪些字段读取哪些字段)对外给出公开编号，不要求暴露内部主键。列表接口约定 `ORDER BY created_at DESC, id DESC`，时间相同则编号大的在前。两个键都非空，`id` 唯一；现在任意两行都能分出先后。只写 `LIMIT` 而不规定一个确定的顺序，数据库并不保证每次取到同一组行[^limit]。这条顺序属于接口契约；索引是实现它的一种办法，不是契约本身。

### 位置分页与并发变化

竖线左边是前两行，圆括号里是时刻。先忽略数据库，用手指沿同一张表翻一次：

```text
第一次读取： 4(30)  3(20) | 2(20)  1(10)
插入 5 后：  5(40)  4(30) | 3(20)  2(20)  1(10)
```

**偏移量分页**（offset pagination）的第二页先跳过当前的两行。它忠实地交出 `3, 2`，可 3 已经读过。反过来，如果两次读取之间删掉第一行，未读的 2 会前移，第二页直接越过它。这不是排序不稳定：两次查询的输入集合不同。偏移量能表示「跳到第十页」，但在 SQLite 中，为了跳过前面的行，查询仍需找到并丢弃它们[^row]。

## 游标、排序键与翻页边界

**键集分页**（keyset pagination）记住第一页最后一行的完整键 `(20,3)`。在本例的双降序里，严格位于它之后就是 `(created_at,id) < (20,3)`，也就是时间更早，或同一时间且编号更小。这样新来的 5 不挤动边界，2 虽然和 3 同时创建，却不会被漏掉。混合升降序时要按各列方向分别展开条件，不能直接套这个小于号[^row]。

返回给客户端的是**续页令牌**（page token），不是让它自己拼 SQL 的两个数字。服务端可以生成随机句柄，在有过期时间的存储里保存边界、租户、调用者与规范化的过滤和排序；也可以用防篡改的封装携带状态。仅做 Base64 编码不能证明令牌由服务端发出。每次读取仍要按[当前对象权限](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)限定可见订单，持有令牌不赋予读取权限。AIP-158 要求令牌不透明、续页时除页大小外其余参数保持一致；返回空的下一页令牌才表示结束，不应靠「这一页没填满」推断[^page]。

下面是句柄查找之后的判断，只比较本例允许的参数。`now` 是服务端的时钟；实际收到不存在、过期或不匹配的句柄，统一返回 `400` 并提示重新开始查询。客户端可以把页大小从 2 改到 1，因为它不属于这里的查询身份。

```python
def query_identity(shop, reader, state, order, fields):
    # Field projection is a set; sort order is a sequence.
    return shop, reader, state, order, tuple(sorted(set(fields)))

args = ("shop-A", "reader-7", "state=paid", "-created_at,-id")
identity = query_identity(*args, ["id", "total_cents"])
saved = {"identity": identity, "edge": (20, 3), "expires": 120}

def resume(query, now):
    if now >= saved["expires"] or query != saved["identity"]:
        return 400, None
    return 200, saved["edge"]

assert resume(identity, 119) == (200, (20, 3))
assert resume(query_identity(*args, ["total_cents", "id"]), 119) == (200, (20, 3))
assert resume(query_identity(*args, ["id"]), 119)[0] == 400
assert resume(query_identity(args[0], args[1], "state=shipped", args[3],
                             ["id", "total_cents"]), 119)[0] == 400
assert resume(query_identity(*args[:3], "+created_at,+id",
                             ["id", "total_cents"]), 119)[0] == 400
assert resume(identity, 120)[0] == 400
```

## 过滤、字段选择与批量上限

`GET /orders?state=paid&page_size=2&fields=id,total_cents` 有三项不同的承诺：先在调用者可见的订单中筛出已付，再排序取页，最后投影返回字段。即使 `fields` 没选时间戳，服务端生成边界时仍须读它。本例也把字段集合绑定到令牌，比较时先规范化字段顺序。未知过滤字段返回 `400`，而不是忽略拼写错误、悄悄放宽结果。过滤字段和操作符使用白名单，值作为查询参数传入；限制表达式深度和每页上限，避免一个小请求要求无界计算。复杂过滤语法可参考 AIP-160[^filter]。

有时客服已经知道两个编号，希望一次读齐。这里有两个独立的约定：读到的是不是同一时点，以及能不能返回部分结果。AIP-231 给出的 BatchGet 用于在一致时点获取一组资源，要求全成全败，成功结果与请求次序相同。实现中可以用同一读快照；逐个查询再遇错整批报错，只保证输出全有或全无[^batch]。

如果业务允许部分成功，可以另设按项报告结果的接口。例如最多接受 50 个编号，整批超限返回 `400`；合法批返回 `200`，正文按输入次序包含 `[{"id":4,"status":200},{"id":9,"status":404}]`。外层状态表示批请求得到处理，每项仍分别检查访问权限。该设计与 AIP-231 的 BatchGet 是两份不同的契约。

## 可复现的分页实验

用 Python 标准库直接操作内存 SQLite，让两次读取之间发生哪一笔写入由我们决定。`stamp` 表示上面的整数时刻。最后刻意允许它变化，模拟产品把排序条件从「创建时间」换成可修改的业务时间。

```python
import sqlite3

db = sqlite3.connect(":memory:")
db.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY, stamp INTEGER NOT NULL)")
db.executemany("INSERT INTO orders VALUES (?,?)", [(1,10), (2,20), (3,20), (4,30)])
select = "SELECT id,stamp FROM orders "
sort = "ORDER BY stamp DESC,id DESC LIMIT 2"
first = db.execute(select + sort).fetchall()
last_id, last_stamp = first[-1]
edge = (last_stamp, last_id)
print("first", [row[0] for row in first], "edge", edge)
db.execute("INSERT INTO orders VALUES (5,40)")
offset = select + sort + " OFFSET 2"
after = select + "WHERE (stamp,id)<(?,?) " + sort

def ids(sql, params=()):
    return [row[0] for row in db.execute(sql, params)]

print("offset", ids(offset), "keyset", ids(after, edge))
for index in [False, True]:
    if index:
        db.execute("CREATE INDEX feed ON orders(stamp DESC,id DESC)")
    for sql, params in [(offset, ()), (after, edge)]:
        print([r[3] for r in db.execute("EXPLAIN QUERY PLAN " + sql, params)])
db.execute("UPDATE orders SET stamp=15 WHERE id=4")
print("moved", ids(after, edge))
```

Python 3.12、SQLite 3.53.1 实测如下。首次读取时共 4 行，比较计划时共 5 行，每条查询返回 2 行。计划中的 `SCAN` 和 `SEARCH` 是访问方式，不是实际扫描行数；小表结果不能用来估算生产延迟[^plan]。

```text
first [4, 3] edge (20, 3)
offset [3, 2] keyset [2, 1]
['SCAN orders', 'USE TEMP B-TREE FOR ORDER BY']
['SCAN orders', 'USE TEMP B-TREE FOR ORDER BY']
['SCAN orders USING COVERING INDEX feed']
['SEARCH orders USING COVERING INDEX feed (stamp<?)']
moved [2, 4]
```

匹配的复合索引让两种查询都不必另排一次序；只有带边界的那条显示从键范围查找。最后一行更值得留意：4 在第一页出现过，被改到时刻 15 后，又落进了下一页。游标记住的是一道边界，不是开页时看见的整份名单。实时列表可以接受这项约束并按 ID 合并；若财务导出必须逐笔且仅列一次，应让导出读同一个快照，或固定一份带版本的结果，再对那份结果分页。

[^limit]: [PostgreSQL：LIMIT 与 OFFSET](https://www.postgresql.org/docs/current/queries-limit.html) 说明稳定选行为什么需要可预测的 `ORDER BY`。
[^row]: [SQLite：Row Values §3.1](https://www.sqlite.org/rowvalue.html#scrolling_window_queries) 对比位置分页与复合键滚动查询。
[^page]: [Google AIP-158](https://google.aip.dev/158) 说明令牌的透明度、参数一致性、页大小与结束标志。
[^filter]: [Google AIP-160](https://google.aip.dev/160) 给出列表过滤表达式及校验约定。
[^batch]: [Google AIP-231](https://google.aip.dev/231) 说明一致时点的批读取，并规定整批成功或失败及结果顺序。
[^plan]: [SQLite：EXPLAIN QUERY PLAN](https://www.sqlite.org/eqp.html) 解释查询计划树和索引访问方式；输出形式可能随版本变化。
