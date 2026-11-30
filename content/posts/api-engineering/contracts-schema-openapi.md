---
title: "API 工程（二）：OpenAPI 契约、Schema 校验与条件写"
description: "用 OpenAPI 3.1 和 JSON Schema 描述订单备注，再让两个客户端拿同一 ETag 修改它：检查第一次写入的 204、过期写入的 412，以及最终留下的字节。"
publishDate: "2026-12-29T12:00:00+08:00"
tags: ["api"]
---

两名客服读到同一张订单的备注。甲把它改成「放在门口」，乙还停在旧页面上，输入「到货打电话」后也点了保存。这两份 JSON 都合法。服务器该把谁的内容留下来，光看 JSON 能判断吗？

这里把备注作为可独立替换的资源 `/orders/ord_1001/note`。我们用 OpenAPI 写下它接受的字段、响应的状态码和[问题详情](/posts/api-engineering/boundaries-design-principles/#rfc-9457机器可读的错误契约)，再让两个客户端读同一版本、依次写入。关键的检查在最后：乙收到错误后，甲写下的内容还在不在？

## 用 OpenAPI 描述可观察行为

从客户端看，这份**接口契约**（interface contract）有两半。先看读取操作：读备注成功时，正文是 JSON，响应头里有 `ETag`。再看替换操作：替换备注要交哪种正文、带哪个请求头，成功有没有正文，失败又是什么格式？OpenAPI 把操作写在 `paths` 下，用 `parameters` 描述参数，用 `requestBody.content` 和 `responses` 描述收发的媒体类型与数据。3.1 的 Schema Object 采用基于 JSON Schema Draft 2020-12 的 OpenAPI 方言[^oas]。

如果先写这份文档再实现服务，就是**契约先行**（contract-first）：客户端可以先根据 `412` 设计冲突提示。反过来，从处理函数和注解生成文档，是**代码先行**（code-first）：可在 CI 重新生成并审查差异。两种做法都要说明哪份是源文件；两种做法也都不能仅凭「文档已生成」证明服务真的会保留先提交的改动。

下面摘出 OpenAPI 3.1 文档中最有用的两处，不是一份可独立部署的描述文件。第一处是 `paths` 下备注资源的写操作：接受 JSON，需要 `If-Match`，返回 `204` 就没有响应体。旧标签得到 `412`，错误正文沿用前一篇的 `application/problem+json`。本接口承诺错误包含 `type`、`title` 和值为 412 的 `status`；这些必填项由服务自己约定。下面只列成功与标签过期两种响应[^problem]。

```yaml
put:
  parameters:
    - name: If-Match
      in: header
      required: true
      schema: { type: string }
  requestBody:
    required: true
    content:
      application/json:
        schema: { $ref: '#/components/schemas/Note' }
  responses:
    '204': { description: Note replaced }
    '412':
      description: The If-Match condition evaluated to false
      content:
        application/problem+json:
          schema:
            type: object
            required: [type, title, status]
            properties:
              type: { type: string, format: uri-reference }
              title: { type: string }
              status: { type: integer, const: 412 }
```

第二处是上面引用的 `components.schemas.Note`。注意 `required` 里只有一个字段名。

```json
{
  "type": "object",
  "required": ["text"],
  "properties": {
    "text": { "type": "string" },
    "label": { "type": ["string", "null"] }
  },
  "additionalProperties": false
}
```

### 可选、可空与未知字段

`required` 回答「字段能否不出现」，`type` 回答「出现时能填什么」。用同一份 `Note` 结构约束来校验下面几份请求，区别就很清楚[^json]：

| 提交的完整备注 | 是否通过 | 原因 |
| --- | --- | --- |
| `{"text":"Leave at door"}` | 是 | 未要求 `label`，替换后的表述没有这个字段。 |
| `{"text":"Leave at door","label":null}` | 是 | `label` 出现了，显式空值是允许的类型。 |
| `{"label":"urgent"}` | 否 | 缺少必填的 `text`。 |
| `{"text":"Leave at door","lable":"urgent"}` | 否 | `lable` 拼错了，它属于未声明字段。 |

把 `label` 加入 `required`，第一行就会失败，第二行不受影响。反过来，写一个 `default` 只提供注解，不保证校验时补上缺失值[^json]。`additionalProperties: false` 可以在写入时发现拼写错误，但旧客户端若拿同样严格的规则检查响应，将来也会拒绝服务端新增加的字段。本例读写共用一份 Schema，因为 `PUT` 存入的正是 `GET` 读出的完整表述；实际服务可以分别定义读和写的结构，让响应更容易扩展。

`oneOf` 适合互斥的结构变体，它要求恰好一个分支匹配。多个分支共用同样的必填形状时，输入可能同时匹配而失败。用稳定的类型字段配合各分支的 `const` 可以消除重叠。OpenAPI 的 `discriminator` 提供分支选择提示，校验结果仍由各个 Schema 决定[^oas][^json]。

Schema 适合形状、长度和取值范围。订单能否编辑、调用方能否访问它、更新是否基于当前版本，都取决于运行时状态。编码、解析和业务验证也各有独立失败分支。本例选择 `415` 表示不支持的媒体类型，`413` 表示内容超过 4096 字节，`400` 表示无法解析的 JSON，`422` 表示已解析但不符合备注 Schema 的文档。这些是示例的接口约定[^http]。

## 条件写把版本带到更新点

**实体标签**（entity tag，ETag）标识选定表述的特定版本。服务器为这份备注的不同表述分配不同的强标签。客户端从 `GET` 取得 `ETag: "v1"` 后，在写请求中发送 `If-Match: "v1"`。HTTP 对 `If-Match` 使用强比较。即使两个标签的字符串主体相同，`W/"v1"` 也不能通过强比较。`If-Match` 可以列出多个标签，其中任何一个与当前强标签匹配，条件就成立。`*` 单独使用时只检查资源是否有当前表述；要防止覆盖别人刚改过的备注，编辑客户端应带上自己读到的具体标签[^if-match]。

服务端先完成常规请求校验，再检查前置条件。如果请求有效但标签已过期，本例返回 `412 Precondition Failed`。如果标记前置条件的请求头缺失，本例按接口策略返回 `428 Precondition Required`。相比之下，读缓存常用 `If-None-Match` 和 `304 Not Modified`，见网络系列的 [HTTP 缓存](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)[^if-match][^precondition]。

```mermaid title="两个调用方基于同一份备注写入" description="A 和 B 都读到 v1。A 的条件写推进到 v2，随后 B 带 v1 的写入收到 412。B 可以重新读取并核对两次改动。"
sequenceDiagram
 participant A as 客户端 A
 participant S as 备注服务
 participant B as 客户端 B
 A->>S: GET /orders/ord_1001/note
 S-->>A: 200，ETag v1
 B->>S: GET /orders/ord_1001/note
 S-->>B: 200，ETag v1
 A->>S: PUT，If-Match v1
 S-->>A: 204，ETag v2
 B->>S: PUT，If-Match v1
 S-->>B: 412，已有较新版本
```

如果把「比较版本」和「写入备注」拆成两个互不保护的步骤，两个请求都可能通过检查：甲查到 `v1` 后暂时让出执行权，乙也查到了 `v1`。要防的是这段间隙。比较与替换必须像[同一个不可分割的操作](/posts/concurrency/deadlock-livelock-correctness/#线性化点完整操作何时生效)一样生效。下面的单进程示例在这两步之间没有 `await`；多进程服务则可以让数据库执行一条带版本条件的 `UPDATE notes SET body = ?, version = version + 1 WHERE id = ? AND version = ?`，并检查是否更新了一行。乙收到 `412` 后应读取最新备注，再合并或请人决定取舍。只换新标签、原样重发旧内容，仍会覆盖甲的改动。

RFC 9110 对 `PUT` 还有一条约束。成功响应发送新 ETag 的前提是服务端原样保存请求表述，且标签对应保存后的版本。若服务端重新排序字段、改变编码或补上缺省字段，这次成功的 `PUT` 响应就不能带校验器，客户端可再次 `GET` 取得当前标签。下面的示例保留请求的原始字节，不再解析后重新序列化[^put]。版本号只在这一轮内存实验中有效；长期运行的服务若用计数器生成强标签，就不能在重启后让同一个标签指向不同内容。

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

回到两名客服：Schema 能分别证明甲、乙提交的备注都有 `text`，却不能证明乙仍在编辑最新版本。`If-Match` 把这一条件带到更新处；失败后的一次 `GET` 才能检验服务有没有兑现承诺。只断言 `412` 而不读取最终内容，会漏掉「报了错，但仍把旧内容写进去了」的实现。

当多个独立客户端依赖这份接口时，还可以采用**消费者驱动契约测试**（consumer-driven contract testing，CDC）：例如客服界面把「旧标签写入应返回 `412` 和约定的问题类型」记录为它依赖的一次交互，由提供方回放验证。它检验的是某个消费者实际用到的行为，不是把整份 OpenAPI 文档又校验一遍[^pact]。

[^oas]: [OpenAPI Specification v3.1.1](https://spec.openapis.org/oas/v3.1.1.html)说明 Operation、Parameter、Request Body、Responses 和 Schema Object 的含义，并定义 discriminator 对校验的边界。

[^json]: [JSON Schema Validation Draft 2020-12](https://json-schema.org/draft/2020-12/json-schema-validation)定义 `type`、`required`、`const` 和 `default`。[JSON Schema Core Draft 2020-12](https://json-schema.org/draft/2020-12/json-schema-core)定义 `additionalProperties` 和 `oneOf`。

[^problem]: [RFC 9457 §3](https://www.rfc-editor.org/rfc/rfc9457.html#section-3)定义问题详情的媒体类型、标准成员及扩展成员。

[^http]: [RFC 9110 §15.5](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5)给出 `400`、`415` 和 `422` 的通用语义。

[^if-match]: [RFC 9110 §8.8.3.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3.2) 定义实体标签的强弱比较；[§13.1.1](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1) 给出标签列表、通配符及条件失败的语义，[§13.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.2) 规定何时求值。

[^precondition]: [RFC 6585 §3](https://www.rfc-editor.org/rfc/rfc6585.html#section-3)定义服务端要求条件请求时的 `428` 响应。

[^put]: [RFC 9110 §9.3.4](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.3.4)限定成功 `PUT` 响应返回校验器所需的条件。


[^pact]: [How Pact works](https://docs.pact.io/getting_started/how_pact_works)说明消费者测试记录交互和提供方回放验证的过程。
