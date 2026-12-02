---
title: "API 工程（二）：OpenAPI 契约、Schema 校验与条件写"
description: "用 OpenAPI 3.1 和 JSON Schema 描述订单备注，再用 ETag 和 If-Match 防止两个合法请求互相覆盖。"
publishDate: "2026-12-29T12:00:00+08:00"
tags: ["api"]
---

两名客服同时打开订单 `"ord_1001"` 的备注。甲把备注改成「放在门口」并保存。乙还在旧页面上，输入「到货打电话」也点了保存。两份 JSON 都有合法的 `text` 字段，服务器怎样判断乙看到的版本已经过期？

[第一篇的订单资源](/posts/api-engineering/boundaries-design-principles/#写入哪些字段读取哪些字段)可以继续细分为可独立替换的备注 `/orders/ord_1001/note`。OpenAPI 描述请求、响应和[问题详情](/posts/api-engineering/boundaries-design-principles/#客户端错误分层与-rfc-9457-问题详情)，`If-Match` 则把乙读取时的版本带回服务器。

<span id="用-openapi-描述可观察行为"></span>

## 用 OpenAPI 3.1 描述可观察行为

**接口契约**（interface contract）约定调用方实际能观察到的行为。读取备注时返回 JSON 正文和强 `ETag`。替换备注时，客户端要发送合法 JSON 和 `If-Match`。成功响应是带新 `ETag` 的 `204`，失败响应用 `application/problem+json` 说明原因[^problem]。

OpenAPI 3.1 的 `Schema Object` 基于 JSON Schema Draft 2020-12。可空字符串写成 `type: ["string", "null"]`，这是从 OpenAPI 3.0 的 `nullable: true` 迁移时需要调整的地方[^oas]。

**契约先行**（contract-first）先评审 OpenAPI 文档，双方据此开发和联调。**代码先行**（code-first）从处理器生成文档，并在 CI 中检查差异。两种流程都要指定哪份定义是准则，再用测试核查服务行为。

下面的 OpenAPI 片段描述已有备注的更新。路径和请求体均为必填，`If-Match` 也是必填参数。错误共用 RFC 9457 的媒体类型；各状态码的含义写在响应说明中。

```yaml
paths:
  /orders/{id}/note:
    put:
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
        - name: If-Match
          in: header
          required: true
          schema: { type: string }
          description: Send the strong ETag from the last read to prevent a lost update.
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/Note' }
      responses:
        '204':
          description: Stored the submitted bytes unchanged
          headers:
            ETag:
              required: true
              schema: { type: string }
              description: Strong entity tag of the stored representation
        '400': { $ref: '#/components/responses/Problem' }
        '412': { $ref: '#/components/responses/Problem' }
        '422': { $ref: '#/components/responses/Problem' }
        '428': { $ref: '#/components/responses/Problem' }
components:
  responses:
    Problem:
      description: >
        400 for malformed syntax, 412 for a false precondition,
        422 for invalid content, 428 for a missing precondition.
      content:
        application/problem+json:
          schema:
            type: object
            properties:
              type: { type: string, format: uri-reference }
              title: { type: string }
              status: { type: integer }
```

`components.schemas.Note` 见下节。这里的 `204` 没有正文，更新后的标签放在响应头里[^if-match]。如果网关对所有缺失的必填参数都返回 `400`，就要给条件头配置单独的错误映射，或让应用负责这项校验。两处都应兑现文档里的 `428`；RFC 6585 还要求缓存不得存储该响应[^precondition]。

## JSON Schema Draft 2020-12 的三个隐蔽陷阱

下面是 `components.schemas.Note` 的定义。以下三个例子分别检验字段缺失、格式错误和对象扩展。

```json
{
  "type": "object",
  "required": ["text"],
  "properties": {
    "text": { "type": "string", "minLength": 1, "maxLength": 200 },
    "label": { "type": ["string", "null"] },
    "remind_at": { "type": "string", "format": "date-time" }
  },
  "additionalProperties": false
}
```

### 1. 可选、可空与默认值的边界

`required` 只回答「键能否省略」，`type` 只回答「键出现时允许什么类型」[^json]：

| 提交的完整备注 | 是否通过 | 原因 |
| :--- | :--- | :--- |
| `{"text":"Leave at door"}` | 是 | `label` 未列入 `required`，省略合法。 |
| `{"text":"Leave at door","label":null}` | 是 | `label` 显式存在且 `null` 在联合类型中。 |
| `{"label":"urgent"}` | 否 | 缺少必填 `text`，返回 `422`。 |
| `{"text":"Leave at door","lable":"urgent"}` | 否 | 拼写错误触发未声明属性拒绝，返回 `422`。 |

同时要留意 `default` 关键字在 JSON Schema 中仅作为注解，校验器不会替你把缺失字段补进请求对象[^json]。

### 2. `format` 默认是注解（Annotation），不是断言（Assertion）

`{"text":"Call me","remind_at":"not-a-date"}` 的时间戳是字符串。采用默认的 2020-12 方言时，`format` 提供注解，单凭 `format: date-time` 无法保证校验失败[^json][^oas]。

如果接口承诺拒绝非法时间戳，就要在运行时选择支持 `date-time` 断言的校验器或单独解析日期，并把非法日期加入负向测试。仅检查「四位年、两位月、两位日」的正则表达式也会接受 2 月 30 日。

### 3. `allOf` 组合下的 `additionalProperties` vs `unevaluatedProperties`

`additionalProperties: false` 可以拒绝拼错的字段。它只认同一子 Schema 中的 `properties` 和 `patternProperties`，因此在基类里使用它，会拒绝 `allOf` 中另一子 Schema 引入的字段[^json]。

要扩展这个基类，先移除基类里的 `additionalProperties: false`，再在包含 `allOf` 的外层声明 `unevaluatedProperties: false`。外层会参考各成功分支已评估的属性，仅拒绝仍未由任何分支处理的字段。若保留内层的封闭约束，基类就会先拒绝新增字段[^json]。写端可用它及早发现拼写错误。读端是否接受新响应字段，参见[第六篇的宽容读取器](/posts/api-engineering/versioning-backward-compatibility/)。

<span id="条件写把版本带到更新点"></span>

## 条件写：把版本号带到原子更新点

**实体标签**（entity tag，ETag）标识资源选定表述的特定版本。客户端先 `GET` 拿到强标签 `ETag: "v1"`，更新时带上 `If-Match: "v1"`。RFC 9110 §8.8.3.2 规定 **`If-Match` 必须采用强比较函数**：哪怕弱标签 `W/"v1"` 与强标签 `"v1"` 的主体字符相同，强比较也一律判定不匹配[^if-match]。`If-Match` 也可以列出多个标签，其中任一个与当前强标签匹配即可。`*` 单独使用时只检查资源是否有当前表述。要避免覆盖其他客服刚保存的备注，应发送读取时取得的具体标签。读缓存常用的 `If-None-Match` 与 `304 Not Modified` 则采用弱比较，见[HTTP 缓存与 Cookie](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)。

```mermaid title="两名客服基于同一 ETag 发起并发写" description="甲和乙都读到 v1。甲携带 If-Match v1 成功写入并推进到 v2；乙随后携带旧的 v1 提交，服务端返回 412 而不覆盖甲的备注。"
sequenceDiagram
 participant A as 客服甲
 participant S as 备注服务
 participant B as 客服乙
 A->>S: GET /orders/ord_1001/note
 S-->>A: 200 OK, ETag: "v1"
 B->>S: GET /orders/ord_1001/note
 S-->>B: 200 OK, ETag: "v1"
 A->>S: PUT /orders/ord_1001/note, If-Match: "v1"
 S-->>A: 204 No Content, ETag: "v2"
 B->>S: PUT /orders/ord_1001/note, If-Match: "v1"
 S-->>B: 412 Precondition Failed (Problem Details)
```

如果比较版本后允许另一请求先写，两个请求仍可能基于同一个旧版本通过检查。多实例部署时，要把比较与更新合到一个[线性化点](/posts/concurrency/deadlock-livelock-correctness/#线性化点完整操作何时生效)。例如以订单编号和旧版本号为 `WHERE` 条件执行 `UPDATE`，再检查是否更新了一行。鉴权、请求语法和资源定位等常规检查先于前置条件求值；存在性或权限错误要走各自的响应流程[^if-match]。本例中甲和乙要求写入不同内容，乙收到 `412` 后应重新读取备注，决定怎样合并。若重复请求所要的变更已经生效，RFC 9110 也允许服务端直接报告成功[^if-match]。

这里的版本号由存储层分配，每次改变表述都推进。若同一资源提供不同编码的表述，强标签还得区分这些变体[^if-match]。RFC 9110 §9.3.4 规定，成功的 `PUT` 只有原样保存请求表述，才可以直接返回对应的 `ETag`。如果保存前重排了 JSON 字段或补填了默认值，客户端需要重新 `GET` 才能拿到新表述的标签[^put]。

## 防止契约漂移：从静态文档到 CDC 与 CI 门禁

开发时用手写 Mock 模拟备注接口，前端测试可能全部通过，但真实服务已经换了错误码或响应字段。这类差异称为**模拟响应漂移**（mock drift）。

CI 可以分别检查 OpenAPI 定义是否发生破坏性变更，以及真实服务是否履行客户端依赖的交互。

```mermaid mobile-direction="TB" title="OpenAPI Diff 与消费者驱动契约（CDC）双层门禁" description="消费端单测生成 Pact 契约，提供端 CI 同时执行 OpenAPI 破坏性变更检查（oasdiff）与 Pact 契约回放验证，分别检验文档变更与已记录交互。"
flowchart LR
 consumer["消费端单测<br/>(客服前端)"] -->|生成实际交互契约| broker["Pact Broker /<br/>契约仓库"]
 spec["OpenAPI 3.1 PR"] -->|oasdiff 静态检查| gate["提供端 CI 门禁"]
 broker -->|回放消费者预期交互| gate
 provider["备注服务真实实现"] --> gate
 gate -->|两项全过| deploy["允许合并与发布"]
 class consumer,provider actor
 class broker,spec resource
 class gate state
 class deploy result
```

- OpenAPI 静态破坏性检查（如 `oasdiff`）：在 Pull Request 阶段对比基准与新版本 OpenAPI 文档，自动拦截删除端点、新增必填请求字段、删除必填响应字段或收窄请求枚举等破坏性变更[^oasdiff]。
- **消费者驱动契约测试**（consumer-driven contract testing，CDC）。以 Pact 为例，前端测试运行调用并记录实际依赖的请求和响应，例如 `412` 正文有哪些字段。服务端 CI 对真实实现回放这些交互[^pact]。
- **双向契约测试**（bi-directional contract testing，BDCT）。服务端用自己的测试验证实现符合 OpenAPI，PactFlow 再比较消费者契约与提供端 OpenAPI 是否相容；比较结果依赖服务端自验能否覆盖实际行为[^pact]。

<span id="实验错在版本还是错在内容"></span>

### 实验：过期写入是否改变了备注？

用 Python 标准库的 SQLite 内存数据库，可以直接观察条件更新影响的行数。实验只含一个已存在、已授权的备注，使用一种表述。甲和乙都持有从同一强标签解析出的版本号 1。先提交甲，再提交乙，正好重现时序图里的顺序。保存为 `note.py`，运行 `python note.py`。

```python title="note.py"
import sqlite3

db = sqlite3.connect(":memory:")
db.execute("CREATE TABLE notes (id TEXT PRIMARY KEY, rev INTEGER, body BLOB)")
db.execute("INSERT INTO notes VALUES (?, ?, ?)", ("ord_1001", 1, b'{"text":"Original"}'))
db.commit()


def replace(expected, body):
    with db:
        change = db.execute(
            "UPDATE notes SET body = ?, rev = rev + 1 WHERE id = ? AND rev = ?",
            (body, "ord_1001", expected),
        )
    return change.rowcount


first = b'{ "text": "Leave at door" }'
assert replace(1, first) == 1
assert replace(1, b'{"text":"Call me"}') == 0
rev, stored = db.execute("SELECT rev, body FROM notes WHERE id = 'ord_1001'").fetchone()
assert (rev, stored) == (2, first)
print(f'"v{rev}"', stored.decode())
db.close()
```

```text
"v2" { "text": "Leave at door" }
```

甲的更新命中一行并提交，可以返回 `204` 和新标签。乙的更新命中零行，在本例中说明版本过期，应返回 `412`。从 `WHERE` 去掉版本条件并删去最后一个绑定参数，乙的更新就会覆盖甲，第二条断言会失败。最后一条断言还检查了原始字节（包括空格），与成功 `PUT` 返回标签的前提相符[^sqlite][^put]。

## 总结

甲、乙提交的 JSON 都可以通过 Schema，乙的写入仍会因为旧的 `If-Match` 返回 `412`。验证契约时，既要检查接受哪些字段，也要确认比较与更新在同一步发生。下一篇[《API 工程（三）：分页游标、过滤排序与批量查询》](/posts/api-engineering/pagination-filtering-batch-queries/)讨论集合变化后如何继续翻页。

## 延伸阅读

- Arnaud Lauret 的 [*The Design of Web APIs* 第 2 版](https://www.manning.com/books/the-design-of-web-apis-second-edition) 讨论如何用 OpenAPI 和 JSON Schema 记录接口设计。

[^oas]: [OpenAPI Specification v3.1.2，Schema Object](https://spec.openapis.org/oas/v3.1.2.html#schema-object) 定义本文使用的 OAS 方言与 JSON Schema Draft 2020-12 的关系。

[^json]: [JSON Schema Validation Draft 2020-12 §7.1–§7.2](https://json-schema.org/draft/2020-12/json-schema-validation) 规定 `format` 默认作为 annotation 且断言默认必须关闭；[JSON Schema Core Draft 2020-12 §10.3.2.3, §11.3](https://json-schema.org/draft/2020-12/json-schema-core) 对比 `additionalProperties` 与 `unevaluatedProperties` 的作用域差异。
[^problem]: [RFC 9457 §3](https://www.rfc-editor.org/rfc/rfc9457.html) 定义 `application/problem+json` 媒体类型与标准成员。
[^if-match]: [RFC 9110 §8.8.3.2, §13.1.1, §15.3.5](https://httpwg.org/specs/rfc9110.html) 定义强弱 `ETag` 比较、`If-Match` 强比较要求与 `204` 元数据头；[§13.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.2) 规定前置条件的求值时机；另见 [RFC 9110 §8.8.3.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3.3) 的内容编码示例。
[^precondition]: [RFC 6585 §3](https://www.rfc-editor.org/rfc/rfc6585) 定义服务端强制要求条件头时返回 `428 Precondition Required` 且禁止缓存。
[^put]: [RFC 9110 §9.3.4](https://httpwg.org/specs/rfc9110.html) 规定 `PUT` 成功响应携带强 `ETag` 须满足原样存储表示的前提。
[^pact]: [How Pact works](https://docs.pact.io/getting_started/how_pact_works) 与 [PactFlow 双向契约测试](https://pactflow.io/bi-directional-contract-testing/) 说明消费者驱动契约测试（CDC）与双向契约测试（BDCT）防止 Mock 漂移的机制。
[^oasdiff]: [oasdiff Breaking Changes](https://www.oasdiff.com/docs/breaking-changes) 列出按请求、响应与变更方向区分的规则。
[^sqlite]: [SQLite UPDATE](https://www.sqlite.org/lang_update.html) 与 [Python sqlite3.Cursor.rowcount](https://docs.python.org/3/library/sqlite3.html#sqlite3.Cursor.rowcount) 说明条件更新和受影响行数。
