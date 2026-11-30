---
title: "API 工程（一）：接口边界、资源建模与状态语义"
description: "用订单取消和异步导出区分资源状态与 HTTP 请求结果，对照 201 与 202 的资源地址，再用 Go 检查取消成功、状态冲突和字段无效三种结果。"
publishDate: "2026-12-28T12:00:00+08:00"
tags: ["api", "networking", "go"]
---

一张订单已经发货。客户端点「取消」，应该删除订单、把 `status` 改成 `cancelled`，还是向服务器提交一次取消请求？三种请求可以指向同一行数据，给调用方的承诺却不同。尤其是取消失败时，客户端需要知道：改一下输入就能再试，还是这张订单已经不能取消了？

[HTTP 的方法与状态码](/posts/networking/http-evolution-tls-handshake-https/#一组-http-请求与响应)规定了双方表达请求结果的共同语言，但不会替订单系统决定哪些字段可写、哪些状态允许取消。这些调用方可以依赖的约定构成**接口边界**（API boundary）。我们先确定订单资源长什么样，再看同样是成功响应，为什么创建订单返回 `201`，提交导出却返回 `202`。

## 为什么不能把数据库表直接暴露成 API

**资源**（resource）是一个可识别的概念，**表述**（representation）是双方传递的、描述当前或期望状态的数据。Fielding 在 REST 的定义中区分了这两者：`/orders/ord_1001` 可以一直指向同一张订单，即使今天返回 `paid`，明天返回 `shipped`，后台存储也从一张表拆成了两张[^fielding]。

假设 `orders` 表用 `internal_id = 42` 做连接，用 `status_code = 2` 表示已付款。把这两列原样返回后，只要有客户端写下 `status_code == 2`，重排内部状态编码就会改变订单页的行为。反方向也一样：允许创建订单的人写 `total_cents`，就等于把「谁来定价」交给了请求方。换成不易猜到的订单编号也要做[对象级访问检查](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)。

```mermaid mobile-direction="TB" title="订单表怎样映射成一个资源" description="客户端只提交币种、商品和数量；服务端取价并把订单和明细映射为公开视图。内部主键与状态编码不进入响应。"
flowchart LR
 input["创建请求<br/>currency, sku<br/>quantity"] --> service["订单服务<br/>校验数量、查价、换算状态"]
 orders[("orders<br/>internal_id<br/>status_code")] --> service
 items[("order_items<br/>order_internal_id<br/>unit_price_cents")] --> service
 service --> view["订单表述<br/>id, status<br/>total_cents, items"]
 class service actor
 class orders,items resource
 class view result
```

### 写入哪些字段，读取哪些字段

创建订单时，客户端提交币种、商品编号和数量。服务端从价目表找到单价：`KB-01` 每件 `29900` 分，两件就是 `59800` 分。响应给出计算后的 `total_cents`、公开编号 `id` 和初始状态 `pending`。用**数据传输对象**（Data Transfer Object，DTO）明确列出可返回的字段后，存储层多加一列，序列化器不会自动把它送出去。

订单与明细分表存放，不意味着客户端也该分两次读取。如果先取一页 $N$ 张订单，再对每张订单各请求一次明细，显示一页就需要 $N+1$ 次请求。即使并行发送，客户端仍要处理某一份明细没取到的情况。订单详情可以在一次响应里给出金额和据以计价的 `items`；服务端负责让它们来自一致的视图。这个做法适合每单条目数有上限的场景。一个账户的全部账单流水则适合独立分页，不宜随每次订单查询返回。

### 取消是删除、局部修改，还是一次独立操作？

- `DELETE /orders/{id}` 请求解除目标 URI 与其当前功能的关联，并不要求物理删除数据库行；`DELETE` 的请求内容也没有通用语义。如果取消后仍应在原 URI 查到订单和取消原因，删除就没说准这件事[^methods]。
- `PATCH /orders/{id}` 可以用补丁描述局部修改。它适合编辑收货地址，但允许改地址的人未必有权取消并触发退款。即使采用补丁，服务端也要核对允许的字段和状态迁移；「增加一件」这样的相对修改重复执行会产生不同效果[^patch]。
- 如果取消申请本身需要审批、编号或查询进度，可向 `/orders/{id}/cancellations` 提交 `POST`，返回 `201` 和新申请的 URI。如果服务当场决定能否取消，可以直接 `POST /orders/{id}/cancel`，成功后返回更新后的订单。Google AIP-136 对有副作用的自定义方法采用 `POST /orders/{id}:cancel`；冒号是那套 API 的路径约定，不是 HTTP 的要求[^aip136]。

本例采用最后一种动作路径。取消原因属于请求；订单当前是否处于 `pending` 或 `paid`，由服务端在更新时判断。客户端没有直接写 `status` 的入口。

## 请求方法语义与状态码契约

**安全方法**（safe method）表示调用方没有请求改变资源；服务端仍可记访问日志。**幂等方法**（idempotent method）比较的是重复相同请求的预期效果，而非响应是否逐字相同[^methods]。

| 方法 | 调用方可以据此推断什么 |
| --- | --- |
| `GET` / `HEAD` | 安全且幂等。查询订单不应触发取消，否则仅仅预取链接就可能改变订单。能否复用响应还要看[缓存条件](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie)。 |
| `PUT` | 不安全但幂等。以提交的表述创建或替换目标状态，不是「把这项数量再加一」。 |
| `DELETE` | 不安全但幂等。第一次移除关联后，再请求可能得到 `404`，并不抵触幂等性。 |
| `POST` | 方法本身不保证安全或幂等。创建订单后若响应丢失，不能因为没见到 `201` 就认定订单没建成；自动重试需要额外约定，例如由服务端识别同一次创建的幂等键。 |
| `PATCH` | 方法本身也不保证安全或幂等。若补丁依赖读到的旧版本，可用条件请求避免在另一版本上误用它[^patch]。 |

### 创建订单与接纳导出

同步创建订单返回 `201 Created`。本例用 `Location: /orders/ord_1003` 标识新订单，响应体同时给出订单表述。同步取消则可返回 `200 OK` 和更新后的订单；若契约只承诺操作完成、不传回内容，可以用 `204 No Content`，此时不能再附上 JSON 正文[^success][^location]。

导出走的是另一条路径。和任务池的[消息交付与处理完成](/posts/concurrency/message-passing-workers-backpressure/#消息交付与处理完成)一样，队列接下任务，不代表 worker 已经领取，更不代表结果可用。`POST /exports` 返回 `202 Accepted` 只表示已接纳处理；HTTP 不保证任务最终成功。RFC 9110 建议接纳响应描述当前状态并指向监视进度的位置。本例选择把状态资源的 URI 放在 `Location` 中，并非每个 `202` 都必须有这个头[^success]。

```mermaid title="一次导出可以跨越多次 HTTP 请求" description="提交返回 202。后续 GET 查询状态成功就返回 200；查询时任务可能已从排队进入运行，甚至已经结束。"
stateDiagram-v2
 [*] --> Queued : POST 被接纳
 Queued --> Running : worker 领取
 Running --> Succeeded : 结果已保存
 Running --> Failed : 执行失败
 Succeeded --> [*]
 Failed --> [*]
```

`GET /exports/exp_2001` 返回 `200`，正文里却是 `"status":"running"`，两者并不矛盾：查询已完成，导出未完成。图中画出了成功和失败两种终态。即使任务确实经过 `running`，两次轮询之间也可能错过它。

对照两个成功响应里的 `Location`，可以看出客户端下一次请求的是哪种资源。以下省略其余头字段。

```http
HTTP/1.1 201 Created
Location: /orders/ord_1003
Content-Type: application/json

{"id":"ord_1003","status":"pending","total_cents":59800}
```

```http
HTTP/1.1 202 Accepted
Location: /exports/exp_2001
Content-Type: application/json

{"id":"exp_2001","status":"queued"}
```

第一个地址指向已经创建的订单，第二个地址供调用方查询导出进度。轮询时若直接看到 `succeeded`，不用为了「补看」`running` 再提交一次；那将请求另一项任务。

### 字段不合法与订单状态冲突

| 状态 | 在订单接口里怎样区分 | 调用方的下一步 |
| --- | --- | --- |
| `400 Bad Request` | JSON 被截断；本例也把未知字段、字段类型解码失败归入这一类 | 修正请求格式 |
| `401 Unauthorized` | 缺少有效身份凭证，响应必须含适用的 `WWW-Authenticate` 质询 | 按质询提供有效凭证 |
| `403 Forbidden` | 服务理解请求，但拒绝执行 | 检查权限，不要用同一凭证反复重试 |
| `404 Not Found` | 没有这张订单，或服务不愿透露它是否存在 | 核对资源标识；不能据此断定他人的私有订单存在或不存在 |
| `409 Conflict` | 取消原因合法，但订单已经 `shipped` | 读取当前状态，不再按已付款订单处理 |
| `422 Unprocessable Content` | 内容类型和语法可理解，但数量为零或取消原因为空 | 提示具体字段，改好再提交 |

这些是 RFC 9110 的状态语义与本例的映射，而不是 HTTP 规定所有 API 都应以 `400` 拒绝未知字段。尤其要区分最后两行：给已发货订单换一条取消原因不能解决 `409`；重新读取订单也不会把请求中的零改成合法数量。客户端判断数字状态码，不依赖 HTTP/1.1 状态行里可能不同的原因短语[^client-errors]。

## RFC 9457：机器可读的错误契约

两个请求都可能得到 `422`，一个要标红数量，另一个要标红取消原因。客户端从哪里知道该标哪个输入框？RFC 9457 定义的**问题详情**（Problem Details）使用 `application/problem+json`。下面是取消已发货订单时的一份响应体[^problem]：

```json
{
  "type": "https://api.example.com/problems/invalid-state-transition",
  "title": "Conflict",
  "status": 409,
  "detail": "Order cannot be cancelled from its current status.",
  "current_status": "shipped",
  "allowed_from": ["pending", "paid"]
}
```

`type` 用 URI 引用区分问题类别，省略时默认为 `about:blank`，不赋予超出状态码的分类含义。`title` 是这类问题的简短摘要；`detail` 向人解释这一次为什么失败。若生成方附上 `status`，其值必须与生成时的 HTTP 状态码一致。第五个标准成员 `instance` 可标识某次具体出错，本例没有生成这个标识，便不返回它[^problem]。

`current_status` 和 `allowed_from` 是此问题类型的扩展成员。字段校验失败则使用另一种 `type`，并附 `errors`，例如 `{"field":"items[0].quantity","message":"must be between 1 and 1000"}`。客户端按 `type` 和已约定的字段分支，忽略不认识的扩展，不解析 `detail` 的措辞。Google AIP-193 虽然采用 `google.rpc.Status` 和 `ErrorInfo`，同样把机器使用的 `domain`、`reason` 与给人看的文字分开[^problem][^aip193]。

状态仍应写在 HTTP 响应上。把失败包装成 `200` 和 `{"success":false}`，只看协议状态的组件就无法区分成功与失败。另一方面，把数据库错误或 Go 解码错误原样塞进 `detail`，可能暴露约束名、结构体名甚至内部路径。对外返回调用方能据以修正请求的信息，把必要的诊断细节留在受控日志里[^problem-sec]。

## 同一项取消操作，为什么会返回三种状态

把 HTTP 路由留在示例外面，只看处理函数必须做的决定。下面的 Go 程序假定身份、订单归属和 JSON 格式已经检查完毕，返回下一状态和 HTTP 状态码。运行 `go run main.go`，可以直接比较失败前后订单有没有变化。

```go title="main.go"
package main

import (
	"fmt"
	"strings"
)

func cancel(state, reason string) (string, int) {
	if strings.TrimSpace(reason) == "" {
		return state, 422
	}
	if state != "pending" && state != "paid" {
		return state, 409
	}
	return "cancelled", 200
}

func main() {
	fmt.Println(cancel("paid", "duplicate order"))
	fmt.Println(cancel("shipped", "duplicate order"))
	fmt.Println(cancel("paid", ""))
}
```

```text
cancelled 200
shipped 409
paid 422
```

前两次给的是同一条原因，只有当前状态不同。最后一次订单允许取消，但请求没有说清原因。在真实服务里，[读取当前版本并有条件地更新](/posts/api-engineering/contracts-schema-openapi/#条件写把版本带到更新点)要在存储层原子完成；这个纯函数只演示决策，不能防止另一笔事务在检查之后发货。

## 总结

订单没有因为取消而消失，导出也没有因为返回 `202` 而完成。把这两个例子放在一起看，选资源和状态码时可以分开问：客户端操作的是哪一个对象？这一次 HTTP 请求结束时，服务端已经做成了什么？前一问决定 URI 和可读写字段，后一问决定返回新资源、进度地址，还是能指导下一步的问题详情。

## 延伸阅读

- [Google API Design Guide](https://google.aip.dev/general)——对照标准方法、自定义动作和长时间运行的操作，看看一套资源导向 API 如何在服务间保持约定一致。

[^fielding]: [Fielding，REST §5.2.1](https://ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm#sec_5_2_1) 区分可命名的资源、资源标识符和传递状态的表述。

[^methods]: [RFC 9110 §9.2–9.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2) 定义方法的安全性、幂等性以及 `GET`、`HEAD`、`POST`、`PUT`、`DELETE` 的语义。

[^patch]: [RFC 5789 §2](https://www.rfc-editor.org/rfc/rfc5789.html#section-2) 规定补丁语义，并建议依赖已有表述的修改使用条件请求。

[^aip136]: [Google AIP-136: Custom methods](https://google.aip.dev/136) 说明自定义方法何时映射为 `POST`，以及如何用冒号分隔资源名和动词。

[^success]: [RFC 9110 §15.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.3) 区分 `200`、`201`、`202`、`204`；其中 §15.3.3 说明 `202` 不承诺最终完成，并建议返回任务状态信息。

[^location]: [RFC 9110 §10.2.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.2) 说明 `Location` 在 `201` 响应中指向新建的主要资源；若无该字段，`201` 以请求目标 URI 标识主要资源（§15.3.2）。

[^client-errors]: [RFC 9110 §15.5](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5) 定义这些客户端错误、`401` 的质询要求，以及用 `404` 隐藏资源存在性的选择。[RFC 9112 §4](https://www.rfc-editor.org/rfc/rfc9112.html#section-4) 说明 HTTP/1.1 客户端应忽略原因短语。

[^problem]: [RFC 9457 §3](https://www.rfc-editor.org/rfc/rfc9457.html#section-3) 定义问题详情的标准成员和扩展成员，以及接收方忽略未知扩展的要求；[§4.2.1](https://www.rfc-editor.org/rfc/rfc9457.html#section-4.2.1) 说明 `about:blank`。

[^problem-sec]: [RFC 9457 §5](https://www.rfc-editor.org/rfc/rfc9457.html#section-5) 说明面向调用方的错误信息与服务内部调试信息的边界。

[^aip193]: [Google AIP-193: Errors](https://google.aip.dev/193) 区分 `google.rpc.Status` 的消息、`ErrorInfo` 的机器标识以及附加的结构化元数据。
