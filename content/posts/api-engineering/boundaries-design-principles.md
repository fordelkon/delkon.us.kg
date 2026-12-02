---
title: "API 工程（一）：接口边界、资源建模与状态语义"
description: "从订单取消、局部更新和异步导出出发，设计 HTTP 资源、成功状态与问题详情，并用 Go 验证 PATCH 的原子性。"
publishDate: "2026-12-28T12:00:00+08:00"
tags: ["api", "networking", "go"]
---

一张订单已经发货。客服点了「取消」，客户端会删除订单、改写 `status`，还是提交一次取消申请？客服还要能查看退款记录，因此订单应留在原地址。服务器则需要判断这张订单当前能不能取消，并把原因告诉调用方。

[HTTP 的方法与状态码](/posts/networking/http-evolution-tls-handshake-https/#一组-http-请求与响应)负责表达请求结果。订单服务要进一步约定哪些字段可写、允许哪些状态迁移，以及失败后客户端可以做什么。这些外部承诺构成**接口边界**（API boundary）。

## 为什么不能把数据库表直接暴露成 API

**资源**（resource）是由标识指向、可随时间变化的概念，**表述**（representation）是某次请求或响应传递的内容与元数据。Fielding 在 REST 论文中区分了两者。`/orders/ord_1001` 始终指向同一张订单。订单可以从 `pending` 变为 `paid`，存储也可以从单表拆成订单表和明细表，资源标识仍然有效[^fielding]。

假设表里的 `internal_id = 42` 关联明细，`status_code = 2` 表示已付款。一旦客户端依赖 `status_code == 2`，重排内部枚举也会变成接口变更。这里用公开编号 `"ord_1001"` 与客户端交互，由服务端将状态码翻译成 `paid`。创建订单时，客户端提交商品和数量，金额由服务端查价计算。每次通过公开编号访问订单，还要做[对象级访问检查](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)。

```mermaid mobile-direction="TB" title="订单表怎样映射成一个资源" description="客户端只提交币种、商品和数量；服务端查价并把订单与明细映射为公开表述。内部主键与状态编码不进入响应。"
flowchart LR
 input["创建请求<br/>currency, sku<br/>quantity"] --> service["订单服务<br/>校验数量、查价、换算状态"]
 orders[("orders<br/>internal_id<br/>status_code")] --> service
 items[("order_items<br/>order_internal_id<br/>unit_price_cents")] --> service
 service --> view["订单表述<br/>id: ord_1001, status<br/>total_cents, items"]
 class service actor
 class orders,items resource
 class view result
```

### 写入哪些字段，读取哪些字段

创建订单时，客户端提交币种、商品编码与数量。服务端查到单价为 29,900 分，数量为 2，算出 `total_cents` 为 59,800 分，再生成公开编号 `"ord_1001"` 与初始状态 `pending`。显式的**数据传输对象**（Data Transfer Object，DTO）列出接口可读、可写的字段。给数据库加审计列时，响应字段因此无需跟着变。

表结构拆开后，详情响应仍可以聚合相关字段。先查一页 $N$ 张订单，再逐张请求明细，共需 $N+1$ 个请求，客户端还要分别处理失败。单张订单的条目数通常有上限，可以把同一快照的 `items` 和 `total_cents` 一起返回。一个账户的历史账单会持续增长，适合建成独立集合并[分页查询](/posts/api-engineering/pagination-filtering-batch-queries/)。

### 取消是删除、补丁，还是自定义动作？

选择取消接口时，先问两个问题：取消之后订单还存在吗？调用方是否需要单独查询这次取消的进度？

- `DELETE /orders/ord_1001` 解除目标 URI 与当前功能的关联，请求体没有通用语义[^methods]。取消后仍要在原地址查询退款，因而不适用。
- `PATCH /orders/ord_1001` 适合修改普通可变属性，例如收货备注。取消涉及状态迁移和退款，需要单独定义谁能操作以及什么状态允许执行。
- `POST /orders/ord_1001/cancel` 把取消定义为有独立输入和权限的动作。若取消需要审批和进度追踪，也可以用 `POST /orders/ord_1001/cancellations` 创建子资源。Google AIP-136 用 `POST /orders/ord_1001:cancel` 表达自定义动作，这是 Google 的路径约定[^aip136]。

本系列采用 `POST /orders/{id}/cancel`：客户端提交取消原因，服务端在受保护的状态迁移中校验订单当前是否为 `pending` 或 `paid`，从不向外部开放直接改写 `status` 的入口。

## HTTP 方法的三维语义与 PATCH 补丁协议

RFC 9110 §9.2 分别定义方法的**安全性**（safety）、**幂等性**（idempotency）和**可缓存性**（cacheability）[^methods]。安全方法的调用方没有请求修改服务端状态。幂等方法重复执行时，其预期资源效果和一次执行相同，响应可以不同。方法还可以定义响应缓存的条件。

| 方法 | 安全 | 幂等 | 响应能否缓存 |
| :--- | :--- | :--- | :--- |
| `GET` / `HEAD` | 是 | 是 | 可以，仍需满足缓存控制等条件。 |
| `OPTIONS` / `TRACE` | 是 | 是 | 不可以。 |
| `PUT` / `DELETE` | 否 | 是 | 不可以。重复删除同一资源先后得到 `204` 和 `404`，也符合幂等性。 |
| `POST` / `PATCH` | 否 | 无通用保证 | 有条件。响应须含显式新鲜度信息，且 `Content-Location` 与目标 URI 一致。这样的响应可用于后续 `GET` 或 `HEAD`[^methods][^patch]。 |

`GET` 可以触发访问日志等附带效果，但调用方执行 `GET` 时不能被视为请求取消订单。缓存若收到不安全方法的非错误响应（`2xx` 或 `3xx`），必须使目标 URI 对应的已存响应失效。链路上没经过的缓存不会因此收到通知[^methods][^caching]。写订单后遇到超时，能否重试还取决于接口是否提供[幂等键](/posts/api-engineering/reliability-idempotency-rate-limiting/)。

:::note[2026 年标准补充：HTTP `QUERY` 方法]
复杂检索条件有时放不进 `GET` URL。RFC 10008 定义的 `QUERY` 方法允许携带请求体，并规定了安全性、幂等性和响应缓存规则[^query]。本系列继续用 `GET` 和查询参数演示订单列表。
:::

### Merge Patch 与 JSON Patch，以及 PATCH 原子性

如果订单允许局部修改收货地址、标签或备注，就需要明确 `PATCH` 请求体遵循哪一种标准补丁格式。收到不支持的补丁格式时，可返回 `415 Unsupported Media Type`，并通过 `Accept-Patch` 列出支持的媒体类型[^patch]。

| 维度 | RFC 7396 JSON Merge Patch | RFC 6902 JSON Patch |
| :--- | :--- | :--- |
| 媒体类型 | `application/merge-patch+json` | `application/json-patch+json` |
| 表达方式 | 对象按成员递归合并；非对象补丁整体替换目标 | 显式指令数组（`add`/`remove`/`replace`/`move`/`copy`/`test`），路径采用 JSON Pointer |
| `null` 语义 | 对象成员的 `null` 表示删除该键，无法区分「把字段显式设为 `null`」与「删除该字段」[^merge-patch] | `{"op":"replace","path":"/note","value":null}` 与 `{"op":"remove","path":"/note"}` 语义完全分离[^json-patch] |
| 数组修改 | **数组只能整体替换**，无法局部增删单个元素[^merge-patch] | 可操作指定下标或用 `/-` 追加；重复追加会多出一项[^json-patch] |
| 原子前置断言 | 不内置断言，依赖 HTTP `If-Match` | 内置 `{"op":"test","path":...,"value":...}` 可在补丁内校验前置值[^json-patch] |

**原子性**（atomicity）要求服务端应用整份 `PATCH` 文档或保留原状态。任何一步失败，包括 JSON Patch 的 `test` 断言不通过，都不得提交部分修改，也不能让并发读取看到中间状态[^patch][^json-patch]。下方实验先在副本替换备注，再执行一个会失败的 `test`，最后检查备注是否仍为旧值。

## 成功语义：201、204 与 202 异步闭环

同为 `2xx` 成功响应，不同状态码向调用方宣告的是「此刻已经完成的事实」：

- `201 Created` 表示资源已经创建。本例用 `Location: /orders/ord_1001` 指向新订单，并附上订单表述[^success][^location]。
- `204 No Content` 表示操作已完成。按 RFC 9110，响应不带消息体，也不发送 `Content-Length`。响应头仍可携带资源元数据，例如[条件写返回的新 `ETag`](/posts/api-engineering/contracts-schema-openapi/#用-openapi-31-描述可观察行为)[^success]。
- `202 Accepted` 表示订单服务已接收导出请求。作业尚未完成，最终可能失败。RFC 9110 §15.3.3 建议响应说明当前状态，并指向**状态监视器**（status monitor）[^success]。本例通过响应头 `Location` 给出 `/exports/exp_2001`，供客户端轮询。

```mermaid title="202 Accepted 与导出作业状态监视闭环" description="POST /exports 返回 202 与状态监视地址 Location；客户端后续轮询 GET /exports/exp_2001，查询成功即返回 200，作业自身状态在 queued、running 与终态之间推进。"
stateDiagram-v2
 [*] --> Queued : POST /exports 返回 202 + Location
 Queued --> Running : worker 领取作业
 Running --> Succeeded : 生成文件，GET 返回 200 与下载地址
 Running --> Failed : 作业失败，GET 返回 200 与失败详情
 Succeeded --> [*]
 Failed --> [*]
```

`GET /exports/exp_2001` 返回 HTTP `200 OK` 而正文里写 `"status":"failed"` 并不矛盾：`200` 表达的是「查询作业状态这次读操作成功了」，作业本身是否成功则由资源表述承载。

对照两个成功响应里的 `Location`，可以看出客户端下一次请求的是哪种资源。以下省略其余头字段。

```http
HTTP/1.1 201 Created
Location: /orders/ord_1001
Content-Type: application/json

{"id":"ord_1001","status":"pending","total_cents":59800}
```

```http
HTTP/1.1 202 Accepted
Location: /exports/exp_2001
Content-Type: application/json

{"id":"exp_2001","status":"queued"}
```

第一个地址指向已经创建的订单，第二个地址供调用方查询导出进度。轮询时若直接看到 `succeeded`，不用为了「补看」`running` 再提交一次；那将请求另一项任务。

### 字段不合法与订单状态冲突

同一条取消请求可能失败在解码、权限或订单状态检查。下表给出订单服务的映射。HTTP 允许 `400` 描述更广泛的客户端错误，这里选择用 `422` 单列已解码内容的校验错误[^errors]。

| 状态码 | 统一触发边界 | 调用方的下一步 |
| :--- | :--- | :--- |
| `400 Bad Request` | 语法或线级解码错误（JSON 截断、请求头语法错误） | 修正报文编码与语法结构 |
| `401 Unauthorized` | 缺少或无效的身份凭证，响应必须附带 `WWW-Authenticate` 质询 | 获取或刷新有效凭证后重试 |
| `403 Forbidden` | 本例中调用方身份已识别，但无权执行该操作 | 检查权限配置，不盲目重试 |
| `404 Not Found` | 资源不存在，或服务端刻意隐藏跨租户私有资源的存在性 | 核对公开编号与归属上下文 |
| `409 Conflict` | 请求本身合法，但与资源当前业务状态冲突（如取消已发货订单、JSON Patch `test` 断言不匹配，或[第 7 篇](/posts/api-engineering/reliability-idempotency-rate-limiting/)中的并发在途锁冲突） | 重新读取最新状态再决策 |
| `412` / `428` | 条件写前置校验失败（`If-Match` 过期返回 `412`，强制条件写缺失 `If-Match` 返回 `428`） | 读取最新 `ETag` 后合并重试 |
| `422 Unprocessable Content` | 语法可解析，但业务语义、Schema 约束或[幂等指纹](/posts/api-engineering/reliability-idempotency-rate-limiting/)校验失败（RFC 9110 §15.5.21 正式更名，取代旧称 `Unprocessable Entity`） | 检查请求字段和操作标识，再决定是否提交 |

## 客户端错误分层与 RFC 9457 问题详情

仅靠状态码很难定位哪个字段出错。**问题详情**（Problem Details）使用 `application/problem+json` 提供通用错误结构，五个标准成员都可以省略，具体问题类型可以另作要求[^problem]。

```json
{
  "type": "https://api.example.com/problems/invalid-state-transition",
  "title": "Invalid Order State Transition",
  "status": 409,
  "detail": "Order ord_1001 cannot be cancelled from status shipped.",
  "instance": "/problems/events/evt_704",
  "current_status": "shipped",
  "allowed_from": ["pending", "paid"]
}
```

`type` 用 URI 引用区分问题类别，省略时默认为 `about:blank`。`title` 概括这类问题，`detail` 解释这一次失败。客户端应根据 `type` 和约定好的扩展字段（如 `current_status`）决定下一步，接收方必须忽略未知扩展。若生成方附上 `status`，其值必须与生成时的 HTTP 状态码一致[^problem]。

可选的 `instance` 标识这一次出错，客服可以用它关联日志。另一次取消同一张订单也可能失败，此时可分配另一个事件标识。响应里给出可操作的原因，内部堆栈留在日志里[^problem-sec]。

## 实验：一条补丁失败后，哪份备注可见？

订单当前处于 `paid`。客户端依次替换备注、检查状态，故意让第二步失败。

```json
[
  {"op":"replace","path":"/note","value":"Call me"},
  {"op":"test","path":"/status","value":"pending"}
]
```

下面的 Go 函数执行这份补丁已经解码的两个步骤。订单的两个成员都已存在，都是字符串，因此复制结构体就能得到独立的候选值。若有多个 goroutine 共享订单，读写方都需使用同一把锁。这里的 `main` 只在 `patchNote` 返回后读取备注，进程里没有其他 goroutine 访问它。保存为 `patch.go`，运行 `go run patch.go`。

```go title="patch.go"
package main

import (
	"fmt"
	"sync"
)

type Order struct {
	Status string
	Note   string
}

type Store struct {
	mu    sync.Mutex
	order Order
}

func (s *Store) patchNote(note, expectedStatus string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	next := s.order
	next.Note = note
	if next.Status != expectedStatus {
		return false
	}
	s.order = next
	return true
}

func main() {
	store := Store{order: Order{Status: "paid", Note: "Leave at door"}}
	for _, expected := range []string{"pending", "paid"} {
		applied := store.patchNote("Call me", expected)
		fmt.Printf("applied=%t note=%q\n", applied, store.order.Note)
	}
}
```

```text
applied=false note="Leave at door"
applied=true note="Call me"
```

第一次提交的 `test` 期望 `pending`，失败后服务端仍读得到旧备注，可按上表返回 `409`。第二次期望 `paid`，验证成功才发布候选值。若把 `next.Note = note` 改成直接改写 `s.order.Note`，第一行就会读到错误的新备注。示例按顺序复现这条路径；完整 JSON Patch 处理器还要解释其他操作、解析 JSON Pointer 并检查目标是否存在[^json-patch]。多个服务实例写同一资源时，需要由共享存储[原子比较版本并更新](/posts/api-engineering/contracts-schema-openapi/#条件写把版本号带到原子更新点)。

## 总结

一次取消、一次补丁和一次异步导出分别约定了资源能否继续访问、更新在哪一步生效，以及客户端怎样查询后续进度。下一篇[《API 工程（二）：OpenAPI 契约、Schema 校验与条件写》](/posts/api-engineering/contracts-schema-openapi/)把订单备注的请求与响应写进 OpenAPI，再用条件写处理并发覆盖。

## 延伸阅读

- Arnaud Lauret 的 [*The Design of Web APIs* 第 2 版](https://www.manning.com/books/the-design-of-web-apis-second-edition) 用购物和银行接口说明如何把业务需求映射为资源和操作。
- JJ Geewax 的 [*API Design Patterns*](https://www.manning.com/books/api-design-patterns) 讨论资源层级、标准方法和长时间运行的操作。

[^fielding]: [Fielding，REST §5.2.1](https://www.ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm) 区分可命名的资源、资源标识符和传递状态的表述。
[^methods]: [RFC 9110 §9.2–§9.3](https://httpwg.org/specs/rfc9110.html) 定义方法的安全性、幂等性、可缓存性，`POST` 有条件可缓存的边界，以及 `DELETE` 的语义。
[^errors]: [RFC 9110 §15.5](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5) 定义客户端错误状态，包括 `400`、`401` 的质询要求、`409` 和 `422`。
[^query]: [RFC 10008 §2](https://www.rfc-editor.org/rfc/rfc10008.html#section-2) 定义 `QUERY` 的语义、请求内容与缓存规则。
[^caching]: [RFC 9111 §4.4](https://httpwg.org/specs/rfc9111.html) 规定不安全方法的 `2xx`/`3xx` 响应必须使目标 URI 缓存失效，且禁止跨源失效。
[^aip136]: [Google AIP-136: Custom methods](https://google.aip.dev/136) 说明自定义方法何时映射为 `POST`，以及冒号路径约定。
[^patch]: [RFC 5789 §2](https://httpwg.org/specs/rfc5789.html) 规定 `PATCH` 的强制原子性（MUST be atomic）、非幂等性原因、`Accept-Patch` 与错误码映射。
[^merge-patch]: [RFC 7396 §1–§2](https://www.rfc-editor.org/rfc/rfc7396.html) 定义 JSON Merge Patch（`application/merge-patch+json`）的递归合并、`null` 删除语义与数组整体替换规则。
[^json-patch]: [RFC 6902 §3–§5](https://www.rfc-editor.org/rfc/rfc6902.html) 定义 JSON Patch（`application/json-patch+json`）的六种操作及 `test` 失败时的整体终止语义。
[^success]: [RFC 9110 §8.6, §15.3.3, §15.3.5](https://httpwg.org/specs/rfc9110.html) 规定 `204 No Content` 禁止包含消息体和 `Content-Length`，以及 `202 Accepted` 的非承诺性与状态监视器建议。
[^location]: [RFC 9110 §10.2.2](https://httpwg.org/specs/rfc9110.html) 说明 `Location` 在 `201` 响应中指向新建资源。
[^problem]: [RFC 9457 §3–§4](https://www.rfc-editor.org/rfc/rfc9457.html) 废止 RFC 7807，定义 `application/problem+json`、五个标准成员及扩展成员命名与忽略规则。
[^problem-sec]: [RFC 9457 §5](https://www.rfc-editor.org/rfc/rfc9457.html) 说明面向调用方的错误说明与内部调试信息的安全边界。
