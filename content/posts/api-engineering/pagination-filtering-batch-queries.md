---
title: "API 工程（三）：分页游标、过滤排序与批量查询"
description: "用四张订单复现翻页时的重复与漏读，用 SQLite 对照复合键和索引，再为续页令牌和批量查询划定一致性边界。"
publishDate: "2027-01-03T12:00:00+08:00"
tags: ["api", "database"]
---

订单列表每页显示两行。客服读完第一页，同事新建了一张订单。客服点「下一页」，刚看过的订单又出现了。两次查询都能读到已提交的数据，问题出在它们对「下一页」的理解不同：是跳过当前排在最前的两行，还是从上次读到的订单往后找？

## 列表的稳定排序契约

四张订单按创建时刻 `stamp` 递减排列。中间两张同在时刻 20 创建。若第一页以 `ord_1003` 结尾，第二页用 `WHERE stamp < 20` 续读，就会跳过同一时刻的 `ord_1002`。

用[公开编号](/posts/api-engineering/boundaries-design-principles/#写入哪些字段读取哪些字段)打破并列，便能定义**全序**（total order）。本例的两列都非空，且 `public_id` 唯一。`ORDER BY stamp DESC, public_id DESC` 因此能确定每一行的位置。排序和续页比较需要采用相同的字符串比较规则；要利用索引直接续读，索引也要使用这个规则。允许空值时，还要约定它排在哪一侧，并在续页条件里处理它；普通行值比较遇到决定结果的 `NULL` 会得到未知值[^limit][^row]。

## 位置分页的漂移与扫描代价

开篇图里，订单 `1003` 原本排第二。新订单插到队首后，`1003` 移到第三位。此时再跳过两行，第二页就会从刚读过的 `1003` 开始。

**偏移量分页**（offset pagination）用行的位置续读。如果页间删除已读的一行，原先第三行就会前移，也可能被漏掉。它的好处是能按页码跳转。代价在深页尤其明显：即便索引已经排好序，SQLite 仍要走过并丢弃前面的匹配项。耗时取决于行宽、执行计划和缓存状态[^row]。

## 键集分页、`LIMIT + 1` 与不透明游标

**键集分页**（keyset pagination）记住上一页最后一行的完整排序键。本例两列都降序，边界为 `(20, 'ord_1003')`。下一页先取同一时刻编号较小的订单，再取更早的订单。行值比较 `(stamp, public_id) < (?, ?)` 正好表达这个条件。若改成时间降序、编号升序，续页条件相应变为 `stamp < :t OR (stamp = :t AND public_id > :id)`[^row]。

### 用 `LIMIT page_size + 1` 判定 `has_more`

要求页大小为正数。服务端先完成过滤和权限筛选，再多取一行。假设每页返回两条，这次数据库依次读到 `1004、1003、1002`。签发令牌时，要看哪一条已经交给了客户端。

```mermaid title="为什么游标要记第二行，不能记探测行" description="本页只交付 1004 和 1003。1003 与 1002 的创建时刻同为 20，所以下一页从 (20, ord_1003) 之后取，才能读到尚未交付的 1002。"
flowchart TB
  rows["数据库读到三行<br/>1004、1003、1002"]
  rows --> page["本页返回<br/>1004、1003"]
  rows --> probe["探测行 1002<br/>仍有下一页"]
  page -->|取末行键| cursor["续页令牌<br/>(20, ord_1003)"]
  probe -->|签发| cursor
  class rows resource
  class cursor result
```

只有两行时，就返回两行和空令牌，省掉一次空查询。这个判断只对取页时可见的数据成立。遵循 Google AIP-158 的客户端以空 `next_page_token` 判断结束，即使某页记录不足或为空也要检查令牌[^page]。

<span id="不透明游标hmac-签名-vs-aead-加密与鉴权闭环"></span>

### 续页令牌应保存什么

把位置与查询条件分开考虑。位置是 `(stamp, public_id)`；查询范围包括集合、租户、过滤、排序和会影响响应的其他参数。服务端可以保存规范化后的参数，也可以保存它们的指纹。在本例中，客服换店后旧令牌失效；只调整页大小则允许续读。每次取页仍要根据**当前权限**筛选结果，见[对象级访问控制](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)[^page]。

| 令牌做法 | 调用方能读到什么 | 服务端需要什么 |
| --- | --- | --- |
| 随机句柄 | 随机串 | 限时保存位置与查询范围，可提前撤销 |
| 认证加密（AEAD） | 密文 | 管理密钥、唯一 nonce 与过期时间 |
| 明文负载附 HMAC | 能读到位置与参数，改动不能通过校验 | 管理密钥与过期时间 |

AIP-158 要求令牌对调用方不透明。Base64 编码可还原，给明文 JSON 附上消息认证码（HMAC）也不会隐藏字段。若选择随机句柄，服务端可直接查出上下文；若选择无状态的加密令牌，还需考虑密钥轮换时已发令牌的寿命。令牌损坏、过期或与当前查询不匹配时，应返回文档约定的错误。本例用 `400 Bad Request`，让调用方重新从第一页查询[^page][^crypto]。

## 过滤、排序与复合索引

例如客服选择「已付款」，按最新订单翻页。服务端把允许的排序选项映射为固定的 SQL 片段，把状态等值作为绑定参数。对本例的查询，复合索引前两列按租户和状态定位，后两列已经按返回顺序排列。如果允许一次列出所有状态，`status` 不再固定，这个索引就不能直接给出整份列表的时间顺序。可用[数据库执行计划](/posts/database-internals/query-processing-execution/)检查是否另行排序[^plan]。

若采用 AIP-160 的过滤语法，要按它的优先级解析。`a AND b OR c` 等价于 `a AND (b OR c)`。解析出表达式后再生成带括号的筛选条件，才能保留这个语义。接口还应声明页大小的默认值和上限。AIP-158 建议把过大的正数调到上限，负数则必须报错[^filter][^page]。

## 实验：插入、移动与续页

用 SQLite 3.15 或更新版本打开空的内存数据库（例如运行 `sqlite3 :memory:`），依次执行下列 SQL。两次读取中间插入一行就能复现读者看到的次序，无需安排两个线程[^row]。

```sql
CREATE TABLE orders (
    tenant TEXT NOT NULL,
    status TEXT NOT NULL,
    stamp INTEGER NOT NULL,
    public_id TEXT PRIMARY KEY NOT NULL
);
INSERT INTO orders VALUES
    ('shop_A', 'paid', 10, 'ord_1001'),
    ('shop_A', 'paid', 20, 'ord_1002'),
    ('shop_A', 'paid', 20, 'ord_1003'),
    ('shop_A', 'paid', 30, 'ord_1004');
CREATE INDEX orders_feed ON orders
    (tenant, status, stamp DESC, public_id DESC);

SELECT stamp, public_id FROM orders
WHERE tenant = 'shop_A' AND status = 'paid'
ORDER BY stamp DESC, public_id DESC LIMIT 3;
```

第一页读出 `1004、1003、1002`（下文省略编号前缀）。返回 `1004、1003`，记住 `(20, 'ord_1003')`。现在插入第五张订单，再用两种方式翻页。

```sql
INSERT INTO orders VALUES ('shop_A', 'paid', 40, 'ord_1005');

SELECT public_id FROM orders
WHERE tenant = 'shop_A' AND status = 'paid'
ORDER BY stamp DESC, public_id DESC LIMIT 2 OFFSET 2;

SELECT public_id FROM orders
WHERE tenant = 'shop_A' AND status = 'paid'
  AND (stamp, public_id) < (20, 'ord_1003')
ORDER BY stamp DESC, public_id DESC LIMIT 3;
```

第一条查询返回 `1003、1002`，第二条返回 `1002、1001`。后者取不到第三行，因此这一次可以返回空令牌。在两条 `SELECT` 前分别加上 `EXPLAIN QUERY PLAN`：可以观察到位置分页按租户和状态查找，而键集分页还能利用末行键缩小索引范围。计划文本会随 SQLite 版本变化[^plan]。

把已读订单移动到边界后面，重跑刚才的键集查询：

```sql
UPDATE orders SET stamp = 15 WHERE public_id = 'ord_1004';
```

现在三行依次为 `1002、1004、1001`，前两行中出现了已经读过的 `1004`。反过来，把未读订单移动到边界之前会导致漏读；筛选状态改变也会改变成员资格。用不可变排序键能避免换位，仍挡不住删除和成员资格变化。财务导出若承诺某一时点的完整结果，可以在一个[一致快照](/posts/database-internals/mvcc-snapshot-isolation-ssi/)中生成导出文件，随后按文件位置分段下载。

## 批量查询：缺失一项该怎样返回

客服若已知道一组编号，直接批量查询能省掉逐个请求的往返。要同时约定两件事：结果是否来自同一读时点，以及某一项缺失时是否仍返回其余项。循环查询后统一报错，只能兑现后一项的全有或全无。

- **一致时点、整批成功。** Google AIP-231 的 `BatchGet` 采用这种设计，结果按请求顺序返回。可以在同一读快照中按授权范围取数，再按原输入重排。对最大批量、重复编号和缺失项应有明确约定[^batch]。
- **逐项报告。** 自定义 JSON 接口可以返回 `200 OK` 和按输入位置排列的结果数组。外层成功只说明批请求已处理，各项仍须分别检查权限与状态。WebDAV 的 `207 Multi-Status` 定义了 XML 多状态响应；若另用 JSON，必须单独定义载荷契约[^webdav]。
- **异步写入。** 如果操作会改动资源，还要说明一个失败会不会回滚其他写入。例如 AIP-233 的同步批量创建要求原子性，异步版本可以在长任务元数据中按输入索引报告失败。另一个可选接口是[返回 `202` 和任务地址](/posts/api-engineering/boundaries-design-principles/#成功语义201204-与-202-异步闭环)，让客户端查询执行结果[^batch-create]。

下一篇[《API 工程（四）：OIDC 登录、PKCE 与订单访问控制》](/posts/api-engineering/authentication-authorization-sessions/)沿同一笔订单展开：客服从甲店切到乙店之后，服务器如何判断旧地址和旧游标还能读到什么？

[^limit]: [PostgreSQL：LIMIT 与 OFFSET](https://www.postgresql.org/docs/current/queries-limit.html) 说明确定性排序与所取子集之间的关系。
[^row]: [SQLite：Row Values](https://www.sqlite.org/rowvalue.html) 给出行值比较、空值、滚动窗口查询及版本要求。
[^page]: [Google AIP-158：Pagination](https://google.aip.dev/158) 定义参数一致性、页大小、空结束令牌、不透明性及独立鉴权。
[^crypto]: [RFC 2104](https://www.rfc-editor.org/rfc/rfc2104.html) 定义 HMAC 的消息认证用途。[RFC 5116 §2](https://www.rfc-editor.org/rfc/rfc5116.html#section-2) 描述 AEAD 的机密性、完整性及 nonce 要求。
[^filter]: [Google AIP-160：Filtering](https://google.aip.dev/160) 定义过滤语法、逻辑运算符优先级和校验规则。
[^plan]: [SQLite：EXPLAIN QUERY PLAN](https://www.sqlite.org/eqp.html) 解释索引查找、扫描和临时排序树，注明输出格式可能演进。
[^batch]: [Google AIP-231：Batch Get](https://google.aip.dev/231) 说明一致读取时点、整批成败和结果顺序。
[^batch-create]: [Google AIP-233：Batch Create](https://google.aip.dev/233) 分别规定同步原子写入和异步部分成功。
[^webdav]: [RFC 4918 §13](https://www.rfc-editor.org/rfc/rfc4918.html#section-13) 定义多状态响应及其默认 XML 表达。
