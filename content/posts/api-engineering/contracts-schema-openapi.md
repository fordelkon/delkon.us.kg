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

下面是替换备注的 OpenAPI 片段。留意 `204` 响应的 `ETag` 定义，以及网关将缺少 `If-Match` 的请求转发给应用的约定。

```yaml
paths:
  /orders/{id}/note:
    put:
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string }
        - name: If-Match
          in: header
          # Kept false in OpenAPI so generic gateway validators do not preempt
          # with 400 before the handler can return RFC 6585 428.
          required: false
          description: Strong ETag required for optimistic concurrency; omitting returns 428.
          schema: { type: string }
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/Note' }
      responses:
        '204':
          description: Note replaced without response body
          headers:
            ETag:
              description: Updated strong entity tag for the stored representation
              required: true
              schema: { type: string }
        '400':
          description: Malformed JSON or invalid syntax
          content:
            application/problem+json:
              schema: { $ref: '#/components/schemas/Problem' }
        '412':
          description: The If-Match condition evaluated to false
          content:
            application/problem+json:
              schema: { $ref: '#/components/schemas/Problem' }
        '422':
          description: Valid JSON that violates Note schema
          content:
            application/problem+json:
              schema: { $ref: '#/components/schemas/Problem' }
        '428':
          description: Missing required If-Match precondition header
          content:
            application/problem+json:
              schema: { $ref: '#/components/schemas/Problem' }
```

`204` 没有正文，更新后的标签放在 `ETag` 响应头。RFC 9110 §15.3.5 允许在 `204` 中携带操作后的资源元数据，RFC 5789 §2.1 也给出了含新标签的例子[^if-match]。把它写在 `headers` 下，生成客户端时才有依据暴露这个值。

RFC 6585 §3 用 `428 Precondition Required` 表示缺少服务端要求的条件[^precondition]。如果网关按 `required: true` 拦截缺少 `If-Match` 的请求并返回 `400`，应用便没有机会返回 `428`。示例让网关放行，再由处理器返回文档声明的 `428`。也可以让网关直接按同一契约映射到 `428`。

## JSON Schema Draft 2020-12 的三个隐蔽陷阱

下面是 `components.schemas.Note` 的定义。看似简单的几行 JSON Schema，在 OpenAPI 3.1（Draft 2020-12）下有三处常见误区值得单独拆开：

```json
{
  "type": "object",
  "required": ["text"],
  "properties": {
    "text": { "type": "string", "minLength": 1, "maxLength": 200 },
    "label": { "type": ["string", "null"] },
    "updated_at": { "type": "string", "format": "date-time" }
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

很多团队在 OpenAPI 3.1 里写了 `"format": "date-time"` 或 `"format": "email"`，就以为运行时校验器会自动拦截 `"not-a-date"`。实际上，JSON Schema Draft 2020-12 将 `format` 拆分为 `format-annotation`（默认启用）与 `format-assertion`（可选）两个词汇表，明确规定默认模式下 `format` 仅作非校验注解，断言行为必须默认关闭[^json][^oas]。

:::caution[写下 `format` 不等于开启运行时拦截]
OpenAPI 3.1.2 沿用这一默认行为。若业务必须强校验日期、邮箱或 URI 格式，必须在校验器中显式开启 format assertion（如 Ajv 加载 `ajv-formats`），或同时提供 `pattern` 并用非法格式测试兜底。
:::

### 3. `allOf` 组合下的 `additionalProperties` vs `unevaluatedProperties`

`additionalProperties: false` 可以拒绝拼错的字段。它只认同一子 Schema 中的 `properties` 和 `patternProperties`，因此在基类里使用它，会拒绝 `allOf` 中另一子 Schema 引入的字段[^json]。

`unevaluatedProperties: false` 可以放在组合的外层。它会参考成功分支已评估的属性，仅拒绝尚未评估的属性[^json]。写端可用它及早发现拼写错误。读端是否接受新响应字段，参见[第六篇的宽容读取器](/posts/api-engineering/versioning-backward-compatibility/)。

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

如果比较版本后允许另一请求先写，两个请求仍可能基于同一个旧版本通过检查。多实例部署时，要把比较与更新合到一个[线性化点](/posts/concurrency/deadlock-livelock-correctness/#线性化点完整操作何时生效)。例如以订单编号和旧版本号为 `WHERE` 条件执行 `UPDATE`，再检查是否更新了一行。收到 `412` 后，客户端重新读取备注，并让用户决定怎样合并。

RFC 9110 §9.3.4 规定，成功的 `PUT` 只有原样保存请求表述，才可以直接返回对应的 `ETag`。如果保存前重排了 JSON 字段或补填了默认值，客户端需要重新 `GET` 才能拿到新表述的标签[^put]。

## 防止契约漂移：从静态文档到 CDC 与 CI 门禁

开发时用手写 Mock 模拟备注接口，前端测试可能全部通过，但真实服务已经换了错误码或响应字段。这类差异称为**模拟响应漂移**（mock drift）。

CI 可以分别检查 OpenAPI 定义是否发生破坏性变更，以及真实服务是否履行客户端依赖的交互。

```mermaid mobile-direction="TB" title="OpenAPI Diff 与消费者驱动契约（CDC）双层门禁" description="消费端单测生成 Pact 契约，提供端 CI 同时执行 OpenAPI 破坏性变更检查（oasdiff）与 Pact 契约回放验证，双向阻断 Mock 漂移。"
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

- OpenAPI 静态破坏性检查（如 `oasdiff`）：在 Pull Request 阶段对比基准与新版本 OpenAPI 文档，自动拦截删除端点、新增必填请求字段、删除响应字段或收窄枚举等破坏性变更[^oasdiff]。
- **消费者驱动契约测试**（consumer-driven contract testing，CDC）。以 Pact 为例，前端测试运行调用并记录实际依赖的请求和响应，例如 `412` 正文有哪些字段。服务端 CI 对真实实现回放这些交互[^pact]。
- **双向契约测试**（bi-directional contract testing，BDCT）。服务端用自己的测试验证实现符合 OpenAPI，Pact Broker 再检查前端契约和 OpenAPI 是否相容[^pact]。

<span id="实验错在版本还是错在内容"></span>

### 实验：过期写入是否改变了备注？

下面的 Node.js 程序只模拟一个已经存在的备注。不启动 HTTP 服务，也不重新实现 JSON Schema 校验器：两个输入都是符合上面 Schema 的 UTF-8 字节。函数参数接收 HTTP 层已经解析的标签列表（保留弱标记和引号），或单独的通配符。保存为 `note.cjs`，运行 `node note.cjs`。

```js title="note.cjs"
const assert = require('node:assert/strict');

let version = 1;
let body = Buffer.from('{"text":"Original"}');
const tag = () => '"v' + version + '"';

function matchesCurrent(condition) {
  // This resource exists and its current tag is always strong.
  return condition === '*' || condition.includes(tag());
}

function replace(condition, bytes) {
  if (!matchesCurrent(condition)) return 412;
  body = Buffer.from(bytes);
  version++;
  return 204;
}

const a = tag();
const b = tag();
const first = Buffer.from('{ "text": "Leave at door" }');
assert.equal(matchesCurrent(['W/"v1"']), false);
assert.equal(matchesCurrent(['"older"', a]), true);
assert.equal(matchesCurrent('*'), true);
assert.equal(replace([a], first), 204);
assert.equal(replace([b], Buffer.from('{"text":"Call me"}')), 412);
assert.deepEqual(body, first);
assert.equal(tag(), '"v2"');
console.log(tag(), body.toString());
```

```text
"v2" { "text": "Leave at door" }
```

把 `if (!matchesCurrent(condition)) return 412;` 去掉再运行，第二次写入就会返回 `204`，原本预期 `412` 的断言会失败。反过来，如果先覆盖正文再返回 `412`，状态码看起来没错，比较 `body` 的断言却会失败。两个断言各防一种错。这里验证的是更新逻辑；实际 HTTP 接口还要让第二个客户端重新 `GET`，核对响应头和正文。

## 总结

甲、乙提交的 JSON 都可以通过 Schema，乙的写入仍会因为旧的 `If-Match` 返回 `412`。验证契约时，既要检查接受哪些字段，也要确认比较与更新在同一步发生。下一篇[《API 工程（三）：分页游标、过滤排序与批量查询》](/posts/api-engineering/pagination-filtering-batch-queries/)讨论集合变化后如何继续翻页。

## 延伸阅读

- [OpenAPI Specification v3.1.2](https://spec.openapis.org/oas/v3.1.2.html) 与 [v3.2.1](https://spec.openapis.org/oas/v3.2.1.html)——查阅 OpenAPI 方言与最新主线演进。
- Arnaud Lauret，《*The Design of Web APIs*》（第 2 版，2025，第 6–7 章与第 17–18 章）——系统讲解用 OpenAPI 与 JSON Schema 描述接口及规范自动化治理。
- JJ Geewax，《*API Design Patterns*》（2021，第 27–28 章）——深入请求校验与资源版本控制模式。

[^oas]: [OpenAPI Specification v3.1.2 §4.4, §4.8.24](https://spec.openapis.org/oas/v3.1.2.html) 定义 `Schema Object` 与 JSON Schema Draft 2020-12 的对齐关系及 `format` 的非校验注解行为；最新主线见 [v3.2.1](https://spec.openapis.org/oas/v3.2.1.html)。
[^json]: [JSON Schema Validation Draft 2020-12 §7.1–§7.2](https://json-schema.org/draft/2020-12/json-schema-validation) 规定 `format` 默认作为 annotation 且断言默认必须关闭；[JSON Schema Core Draft 2020-12 §10.3.2.3, §11.3](https://json-schema.org/draft/2020-12/json-schema-core) 对比 `additionalProperties` 与 `unevaluatedProperties` 的作用域差异。
[^problem]: [RFC 9457 §3](https://www.rfc-editor.org/rfc/rfc9457) 定义 `application/problem+json` 媒体类型与标准成员。
[^if-match]: [RFC 9110 §8.8.3.2, §13.1.1, §15.3.5](https://httpwg.org/specs/rfc9110.html) 定义强弱 `ETag` 比较、`If-Match` 强比较要求与 `204` 元数据头；[§13.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.2) 规定前置条件的求值时机；另见 [RFC 5789 §2.1](https://httpwg.org/specs/rfc5789.html)。
[^precondition]: [RFC 6585 §3](https://www.rfc-editor.org/rfc/rfc6585) 定义服务端强制要求条件头时返回 `428 Precondition Required` 且禁止缓存。
[^put]: [RFC 9110 §9.3.4](https://httpwg.org/specs/rfc9110.html) 规定 `PUT` 成功响应携带强 `ETag` 须满足原样存储表示的前提。
[^pact]: [How Pact works](https://docs.pact.io/getting_started/how_pact_works) 与 [Pact Blog](https://docs.pact.io/blog) 说明消费者驱动契约测试（CDC）与双向契约测试（BDCT）防止 Mock 漂移的机制。
[^oasdiff]: [oasdiff Breaking Changes](https://github.com/oasdiff/oasdiff/blob/main/docs/BREAKING-CHANGES.md) 列出 CI 中自动拦截 OpenAPI 破坏性变更的检查项。
