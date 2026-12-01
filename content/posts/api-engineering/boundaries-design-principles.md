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

假设表里的 `internal_id = 42` 用来关联明细，`status_code = 2` 表示已付款。一旦客户端依赖 `status_code == 2`，重排内部枚举也会变成接口变更。创建接口同样要守住定价权，避免让客户端提交服务端应计算的 `total_cents`。即使公开编号不易猜测，也要做[对象级访问检查](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)。

这里用字符串 `"ord_1001"` 作为公开编号，金额用整数分表示。编号和存储主键可以独立演进，资源是否可读则由[对象级访问控制](/posts/api-engineering/authentication-authorization-sessions/#访问控制三元组bolabflabopla-与游标鉴权闭环)决定。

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

表结构拆开后，详情响应仍可以聚合相关字段。先查一页 $N$ 张订单，再逐张请求明细，共需 $N+1$ 次往返，客户端还要分别处理失败。单张订单的条目数通常有上限，可以把同一快照的 `items` 和 `total_cents` 一起返回。一个账户的历史账单会持续增长，适合建成独立集合并[分页查询](/posts/api-engineering/pagination-filtering-batch-queries/)。

### 取消是删除、补丁，还是自定义动作？

为「取消订单」选 HTTP 映射，核心是看业务语义而非死套增删改查：

- `DELETE /orders/ord_1001` 解除目标 URI 与当前功能的关联，请求体没有通用语义[^methods]。取消后仍要在原地址查询退款，因而不适用。
- `PATCH /orders/ord_1001` 适合修改普通可变属性，例如收货备注。取消涉及状态迁移和退款，需要单独定义谁能操作以及什么状态允许执行。
- `POST /orders/ord_1001/cancel` 把取消定义为有独立输入和权限的动作。若取消需要审批和进度追踪，也可以用 `POST /orders/ord_1001/cancellations` 创建子资源。Google AIP-136 用 `POST /orders/ord_1001:cancel` 表达自定义动作，这是 Google 的路径约定[^aip136]。

本系列采用 `POST /orders/{id}/cancel`：客户端提交取消原因，服务端在受保护的状态迁移中校验订单当前是否为 `pending` 或 `paid`，从不向外部开放直接改写 `status` 的入口。

## HTTP 方法的三维语义与 PATCH 补丁协议

RFC 9110 §9.2 分别定义方法的**安全性**（safety）、**幂等性**（idempotency）和**可缓存性**（cacheability）[^methods]。安全方法的调用方没有请求修改服务端状态。幂等方法重复执行时，其预期资源效果和一次执行相同，响应可以不同。方法还可以定义响应缓存的条件。

| 方法 | 安全（Safe） | 幂等（Idempotent） | 可缓存（Cacheable） | 订单接口中的工程边界 |
| :--- | :--- | :--- | :--- | :--- |
| `GET` / `HEAD` | 是 | 是 | 是（默认） | 只读查询绝不能触发状态变更，否则浏览器预取或爬虫就会误改订单。 |
| `OPTIONS` / `TRACE` | 是 | 是 | 否 | 方法定义未声明可缓存性。 |
| `PUT` | 否 | 是 | 否 | 全量替换目标表述；重复提交同一份备注得到相同状态，成功响应触发缓存失效[^caching]。 |
| `DELETE` | 否 | 是 | 否 | 首次删除返回 `200`/`204`，二次删除返回 `404` 仍符合幂等性，成功响应触发缓存失效[^caching]。 |
| `POST` | 否 | 否 | 有条件可缓存 | 仅当响应含显式新鲜度信息（如 `Cache-Control: max-age`）且 `Content-Location` 与目标 URI 一致时才可缓存，且缓存结果只能满足后续 `GET`/`HEAD`，绝不能直接满足后续 `POST`[^methods]。写订单超时后不可盲目重试，需配合[幂等键](/posts/api-engineering/reliability-idempotency-rate-limiting/)。 |
| `PATCH` | 否 | 默认不保证 | 有条件可缓存 | 缓存需要显式新鲜度信息及与请求 URI 一致的 `Content-Location`，仅供后续读取。并发更新应配合[条件请求 `If-Match`](/posts/api-engineering/contracts-schema-openapi/#条件写把版本号带到原子更新点)[^patch]。 |

:::note[2026 年标准补充：HTTP `QUERY` 方法]
复杂检索条件有时放不进 `GET` URL。RFC 10008 定义的 `QUERY` 方法允许携带请求体，并规定了安全性、幂等性和响应缓存规则[^query]。本系列继续用 `GET` 和查询参数演示订单列表。
:::

### Merge Patch 与 JSON Patch，以及 PATCH 原子性

如果订单允许局部修改收货地址、标签或备注，就需要明确 `PATCH` 请求体遵循哪一种标准补丁格式，并在不支持的媒体类型上返回 `415 Unsupported Media Type` 及 `Accept-Patch` 响应头[^patch]。工程上最常用的是以下两份 RFC：

| 维度 | RFC 7396 JSON Merge Patch | RFC 6902 JSON Patch |
| :--- | :--- | :--- |
| 媒体类型 | `application/merge-patch+json` | `application/json-patch+json` |
| 表达方式 | 类似目标 JSON 的局部对象，递归合并 | 显式指令数组（`add`/`remove`/`replace`/`move`/`copy`/`test`），路径采用 JSON Pointer |
| `null` 语义 | **`null` 表示删除该键**，无法区分「把字段显式设为 `null`」与「删除该字段」[^merge-patch] | `{"op":"replace","path":"/note","value":null}` 与 `{"op":"remove","path":"/note"}` 语义完全分离[^json-patch] |
| 数组修改 | **数组只能整体替换**，无法局部增删单个元素[^merge-patch] | 可精确操作指定下标或用 `/-` 末尾追加（因此对数组 `add`/`remove` 非幂等）[^json-patch] |
| 原子前置断言 | 不内置断言，依赖 HTTP `If-Match` | 内置 `{"op":"test","path":...,"value":...}` 可在补丁内校验前置值[^json-patch] |

**原子性**（atomicity）要求服务端应用整份 `PATCH` 文档或保留原状态。任何一步失败，包括 JSON Patch 的 `test` 断言不通过，都不得提交部分修改，也不能让并发读取看到中间状态[^patch][^json-patch]。下方实验先在副本替换备注，再执行一个会失败的 `test`，最后检查备注是否仍为旧值。

## 成功语义：201、204 与 202 异步闭环

同为 `2xx` 成功响应，不同状态码向调用方宣告的是「此刻已经完成的事实」：

- `201 Created` 表示资源已经创建。本例用 `Location: /orders/ord_1001` 指向新订单，并附上订单表述[^success][^location]。
- `204 No Content` 表示操作已完成。按 RFC 9110，响应不带消息体，也不发送 `Content-Length`。响应头仍可携带资源元数据，例如[条件写返回的新 `ETag`](/posts/api-engineering/contracts-schema-openapi/#用-openapi-31-描述可观察行为)[^success]。
- `202 Accepted` 表示订单服务已接收导出请求。作业尚未完成，最终可能失败。RFC 9110 §15.3.3 建议响应说明当前状态，并指向**状态监视器**（status monitor）[^success]。本例在 `Location` 和响应字段 `status_url` 给出 `/exports/exp_2001`，供客户端轮询。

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

为了在整个订单系列中避免状态码语义漂移，本系列严格统一客户端错误分层边界：

| 状态码 | 统一触发边界 | 调用方的下一步 |
| :--- | :--- | :--- |
| `400 Bad Request` | 语法或线级解码错误（JSON 截断、字段类型不匹配、畸形请求头） | 修正报文编码与语法结构 |
| `401 Unauthorized` | 缺少或无效的身份凭证，响应必须附带 `WWW-Authenticate` 质询 | 获取或刷新有效凭证后重试 |
| `403 Forbidden` | 身份已识别，但无权执行该功能或动作 | 检查权限配置，不盲目重试 |
| `404 Not Found` | 资源不存在，或服务端刻意隐藏跨租户私有资源的存在性 | 核对公开编号与归属上下文 |
| `409 Conflict` | 请求本身合法，但与资源当前业务状态冲突（如取消已发货订单、JSON Patch `test` 断言不匹配，或[第 7 篇](/posts/api-engineering/reliability-idempotency-rate-limiting/)中的并发在途锁冲突） | 重新读取最新状态再决策 |
| `412` / `428` | 条件写前置校验失败（`If-Match` 过期返回 `412`，强制条件写缺失 `If-Match` 返回 `428`） | 读取最新 `ETag` 后合并重试 |
| `422 Unprocessable Content` | 语法可解析，但业务语义、Schema 约束或[幂等指纹](/posts/api-engineering/reliability-idempotency-rate-limiting/)校验失败（RFC 9110 §15.5.21 正式更名，取代旧称 `Unprocessable Entity`） | 按字段级错误提示修正输入 |

## 客户端错误分层与 RFC 9457 问题详情

仅靠状态码很难定位哪个字段出错。**问题详情**（Problem Details）使用 `application/problem+json` 提供通用错误结构，现行定义见 RFC 9457[^problem]。

```json
{
  "type": "https://api.example.com/problems/invalid-state-transition",
  "title": "Invalid Order State Transition",
  "status": 409,
  "detail": "Order ord_1001 cannot be cancelled from status shipped.",
  "instance": "/orders/ord_1001/cancel",
  "current_status": "shipped",
  "allowed_from": ["pending", "paid"]
}
```

`type` 用 URI 引用区分问题类别，省略时默认为 `about:blank`，不赋予超出状态码的分类含义。`title` 是这类问题的简短摘要；`detail` 向人解释这一次为什么失败。若生成方附上 `status`，其值必须与生成时的 HTTP 状态码一致。第五个标准成员 `instance` 可标识某次具体出错，本例没有生成这个标识，便不返回它[^problem]。

`detail` 写本次失败的具体原因，给人阅读。`instance` 标识本次错误事件。客户端需要定位字段时，可约定一个 `errors` 扩展数组，用每项的 JSON Pointer `pointer` 指向错误字段。接收方忽略未知扩展成员，服务端应把内部约束名和堆栈留在日志里[^problem][^problem-sec]。

## 实验：用 Go `net/http` 验证资源契约与 PATCH 原子性

下面的程序用 `net/http/httptest` 调用订单处理器。先检查创建、取消和删除的状态码，再让一条 JSON Patch 在改写备注之后故意失败，检查原值是否保留。导出部分模拟提交后首次轮询，验证 `202` 提供的地址确实可查。

将代码保存为 `orders_boundary.go`，用 Go 1.22 或更新版本运行 `go run orders_boundary.go`。文件开头的指令显式启用新版 `ServeMux` 匹配规则，让方法和路径参数在模块外运行时也生效[^go-mux]。

```go title="orders_boundary.go"
//go:debug httpmuxgo121=0

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
)

type Order struct {
	ID         string  `json:"id"`
	Status     string  `json:"status"`
	TotalCents int64   `json:"total_cents"`
	Note       *string `json:"note,omitempty"`
}

type Problem struct {
	Type          string   `json:"type"`
	Title         string   `json:"title"`
	Status        int      `json:"status"`
	Detail        string   `json:"detail"`
	Instance      string   `json:"instance,omitempty"`
	CurrentStatus string   `json:"current_status,omitempty"`
	AllowedFrom   []string `json:"allowed_from,omitempty"`
}

type Server struct {
	mu      sync.Mutex
	orders  map[string]*Order
	exports map[string]string
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeProblem(w http.ResponseWriter, p Problem) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	_ = json.NewEncoder(w).Encode(p)
}

func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /orders", s.createOrder)
	mux.HandleFunc("POST /orders/{id}/cancel", s.cancelOrder)
	mux.HandleFunc("PATCH /orders/{id}", s.patchOrder)
	mux.HandleFunc("DELETE /orders/{id}/note", s.deleteNote)
	mux.HandleFunc("POST /exports", s.createExport)
	mux.HandleFunc("GET /exports/{id}", s.getExport)
	return mux
}

func (s *Server) createOrder(w http.ResponseWriter, r *http.Request) {
	var req struct {
		SKU      string `json:"sku"`
		Quantity int64  `json:"quantity"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeProblem(w, Problem{
			Type: "https://api.example.com/problems/malformed-json", Title: "Bad Request",
			Status: http.StatusBadRequest, Detail: "Request body must be valid JSON.", Instance: r.URL.Path,
		})
		return
	}
	if req.SKU != "KB-01" || req.Quantity < 1 || req.Quantity > 1000 {
		writeProblem(w, Problem{
			Type: "https://api.example.com/problems/validation-failed", Title: "Unprocessable Content",
			Status: http.StatusUnprocessableEntity, Detail: "sku must be KB-01 and quantity in [1, 1000].", Instance: r.URL.Path,
		})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ord := &Order{ID: "ord_1003", Status: "pending", TotalCents: req.Quantity * 29900}
	s.orders[ord.ID] = ord
	w.Header().Set("Location", "/orders/"+ord.ID)
	writeJSON(w, http.StatusCreated, ord)
}

func (s *Server) cancelOrder(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Reason string `json:"reason"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeProblem(w, Problem{
			Type: "https://api.example.com/problems/malformed-json", Title: "Bad Request",
			Status: http.StatusBadRequest, Detail: "Request body must be valid JSON.", Instance: r.URL.Path,
		})
		return
	}
	if strings.TrimSpace(req.Reason) == "" {
		writeProblem(w, Problem{
			Type: "https://api.example.com/problems/validation-failed", Title: "Unprocessable Content",
			Status: http.StatusUnprocessableEntity, Detail: "reason must not be blank.", Instance: r.URL.Path,
		})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ord, ok := s.orders[r.PathValue("id")]
	if !ok {
		writeProblem(w, Problem{
			Type: "about:blank", Title: "Not Found", Status: http.StatusNotFound, Detail: "Order not found.",
		})
		return
	}
	if ord.Status != "pending" && ord.Status != "paid" {
		writeProblem(w, Problem{
			Type: "https://api.example.com/problems/invalid-state-transition", Title: "Conflict",
			Status: http.StatusConflict, Detail: "Order cannot be cancelled from current status.",
			Instance: r.URL.Path, CurrentStatus: ord.Status, AllowedFrom: []string{"pending", "paid"},
		})
		return
	}
	ord.Status = "cancelled"
	writeJSON(w, http.StatusOK, ord)
}

func (s *Server) patchOrder(w http.ResponseWriter, r *http.Request) {
	ct := strings.Split(r.Header.Get("Content-Type"), ";")[0]
	s.mu.Lock()
	defer s.mu.Unlock()
	ord, ok := s.orders[r.PathValue("id")]
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	switch ct {
	case "application/merge-patch+json":
		var raw map[string]json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
			writeProblem(w, Problem{Type: "about:blank", Title: "Bad Request", Status: 400, Detail: "Invalid merge patch."})
			return
		}
		if v, exists := raw["note"]; exists {
			if string(v) == "null" {
				ord.Note = nil // RFC 7396: null removes the member
			} else {
				var note string
				if err := json.Unmarshal(v, &note); err != nil {
					writeProblem(w, Problem{Type: "about:blank", Title: "Unprocessable Content", Status: 422, Detail: "note must be string or null."})
					return
				}
				ord.Note = &note
			}
		}
		writeJSON(w, http.StatusOK, ord)
	case "application/json-patch+json":
		var ops []struct {
			Op    string `json:"op"`
			Path  string `json:"path"`
			Value string `json:"value"`
		}
		if err := json.NewDecoder(r.Body).Decode(&ops); err != nil {
			writeProblem(w, Problem{Type: "about:blank", Title: "Bad Request", Status: 400, Detail: "Invalid JSON Patch array."})
			return
		}
		// Apply on a copy first to guarantee RFC 5789 §2 atomicity.
		candidate := *ord
		if ord.Note != nil {
			cp := *ord.Note
			candidate.Note = &cp
		}
		for _, op := range ops {
			switch op.Op {
			case "replace":
				if op.Path == "/note" {
					v := op.Value
					candidate.Note = &v
				}
			case "test":
				if op.Path == "/status" && candidate.Status != op.Value {
					writeProblem(w, Problem{
						Type: "https://api.example.com/problems/patch-test-failed", Title: "Conflict",
						Status: http.StatusConflict, Detail: "JSON Patch test operation failed; no changes applied.",
						Instance: r.URL.Path, CurrentStatus: candidate.Status,
					})
					return
				}
			}
		}
		*ord = candidate
		writeJSON(w, http.StatusOK, ord)
	default:
		w.Header().Set("Accept-Patch", "application/merge-patch+json, application/json-patch+json")
		writeProblem(w, Problem{Type: "about:blank", Title: "Unsupported Media Type", Status: 415, Detail: "Use merge-patch+json or json-patch+json."})
	}
}

func (s *Server) deleteNote(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ord, ok := s.orders[r.PathValue("id")]; ok {
		ord.Note = nil
	}
	w.WriteHeader(http.StatusNoContent) // RFC 9110 §15.3.5: no body, no Content-Length
}

func (s *Server) createExport(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.exports["exp_2001"] = "queued"
	w.Header().Set("Location", "/exports/exp_2001")
	writeJSON(w, http.StatusAccepted, map[string]string{
		"id": "exp_2001", "status": "queued", "status_url": "/exports/exp_2001",
	})
}

func (s *Server) getExport(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.exports[r.PathValue("id")]
	writeJSON(w, http.StatusOK, map[string]string{"id": r.PathValue("id"), "status": st})
}

func do(h http.Handler, method, path, ct, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func main() {
	note := "Leave at door"
	srv := &Server{
		orders: map[string]*Order{
			"ord_1001": {ID: "ord_1001", Status: "paid", TotalCents: 59800, Note: &note},
			"ord_1002": {ID: "ord_1002", Status: "shipped", TotalCents: 29900},
		},
		exports: map[string]string{},
	}
	h := srv.routes()

	r1 := do(h, "POST", "/orders", "application/json", `{"sku":"KB-01","quantity":2}`)
	fmt.Printf("create: %d Location=%s body=%s\n", r1.Code, r1.Header().Get("Location"), bytes.TrimSpace(r1.Body.Bytes()))

	r2 := do(h, "POST", "/orders/ord_1001/cancel", "application/json", `{bad`)
	r3 := do(h, "POST", "/orders/ord_1001/cancel", "application/json", `{"reason":"  "}`)
	r4 := do(h, "POST", "/orders/ord_1002/cancel", "application/json", `{"reason":"duplicate"}`)
	fmt.Printf("cancel errors: malformed=%d(%s) blank=%d shipped=%d\n", r2.Code, r2.Header().Get("Content-Type"), r3.Code, r4.Code)

	// JSON Patch: replace note THEN fail test on status -> note must remain unchanged (RFC 5789 §2)
	r5 := do(h, "PATCH", "/orders/ord_1001", "application/json-patch+json",
		`[{"op":"replace","path":"/note","value":"Call me"},{"op":"test","path":"/status","value":"pending"}]`)
	fmt.Printf("json-patch atomic fail: %d note=%q\n", r5.Code, *srv.orders["ord_1001"].Note)

	// Merge Patch: null removes note
	r6 := do(h, "PATCH", "/orders/ord_1001", "application/merge-patch+json", `{"note":null}`)
	fmt.Printf("merge-patch null: %d note_is_nil=%v\n", r6.Code, srv.orders["ord_1001"].Note == nil)

	// 204 No Content must have empty body
	r7 := do(h, "DELETE", "/orders/ord_1001/note", "", "")
	b7, _ := io.ReadAll(r7.Body)
	fmt.Printf("delete note: %d body_len=%d\n", r7.Code, len(b7))

	// 202 Accepted + status monitor polling
	r8 := do(h, "POST", "/exports", "application/json", `{}`)
	r9 := do(h, "GET", r8.Header().Get("Location"), "", "")
	fmt.Printf("export: submit=%d Location=%s poll=%d body=%s\n", r8.Code, r8.Header().Get("Location"), r9.Code, bytes.TrimSpace(r9.Body.Bytes()))
}
```

下列输出来自 Go 1.25.4：

```text
create: 201 Location=/orders/ord_1003 body={"id":"ord_1003","status":"pending","total_cents":59800}
cancel errors: malformed=400(application/problem+json) blank=422 shipped=409
json-patch atomic fail: 409 note="Leave at door"
merge-patch null: 200 note_is_nil=true
delete note: 204 body_len=0
export: submit=202 Location=/exports/exp_2001 poll=200 body={"id":"exp_2001","status":"queued"}
```

第三行里，JSON Patch 先在副本上把 `note` 改为 `"Call me"`，随后 `test` 检查订单状态时失败。服务端返回 `409`，原备注仍为 `"Leave at door"`。第四行对应另一个请求，确认 Merge Patch 使用 `{"note":null}` 删除了备注字段。生产服务应在存储层[原子比较版本并更新](/posts/api-engineering/contracts-schema-openapi/#条件写把版本号带到原子更新点)，避免检查之后又被别的事务修改。

## 总结

一次取消、一次补丁和一次异步导出分别约定了资源能否继续访问、更新在哪一步生效，以及客户端怎样查询后续进度。下一篇[《API 工程（二）：OpenAPI 契约、Schema 校验与条件写》](/posts/api-engineering/contracts-schema-openapi/)把订单备注的请求与响应写进 OpenAPI，再用条件写处理并发覆盖。

## 延伸阅读

- Roy T. Fielding，[*Architectural Styles and the Design of Network-based Software Architectures* Ch. 5](https://www.ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm)——理解资源、标识与表述分离的理论源头。
- Arnaud Lauret，《*The Design of Web APIs*》（第 2 版，2025，第 3–5 章与第 8–11 章）——面向真实业务场景的 REST 操作、数据建模与错误设计方法。
- JJ Geewax，《*API Design Patterns*》（2021，第 4、7、8、10 章）——资源层级、标准方法、部分更新与长任务模式的系统梳理。
- [Google API Design Guide](https://google.aip.dev/general)——大规模服务集群保持资源与错误约定一致的工程范本。

[^fielding]: [Fielding，REST §5.2.1](https://www.ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm) 区分可命名的资源、资源标识符和传递状态的表述。
[^methods]: [RFC 9110 §9.2–§9.3](https://httpwg.org/specs/rfc9110.html) 定义方法的安全性、幂等性、可缓存性，`POST` 有条件可缓存的边界，以及 `DELETE` 的语义。
[^query]: [RFC 10008 §2](https://www.rfc-editor.org/rfc/rfc10008.html#section-2) 定义 `QUERY` 的语义、请求内容与缓存规则。
[^caching]: [RFC 9111 §4.4](https://httpwg.org/specs/rfc9111.html) 规定不安全方法的 `2xx`/`3xx` 响应必须使目标 URI 缓存失效，且禁止跨源失效。
[^aip136]: [Google AIP-136: Custom methods](https://google.aip.dev/136) 说明自定义方法何时映射为 `POST`，以及冒号路径约定。
[^patch]: [RFC 5789 §2](https://httpwg.org/specs/rfc5789.html) 规定 `PATCH` 的强制原子性（MUST be atomic）、非幂等性原因、`Accept-Patch` 与错误码映射。
[^merge-patch]: [RFC 7396 §1–§2](http://www.hjp.at/doc/rfc/rfc7396.html) 定义 JSON Merge Patch（`application/merge-patch+json`）的递归合并、`null` 删除语义与数组整体替换规则。
[^json-patch]: [RFC 6902 §3–§5](https://www.hjp.at/doc/rfc/rfc6902.html) 定义 JSON Patch（`application/json-patch+json`）的六种操作及 `test` 失败时的整体终止语义。
[^success]: [RFC 9110 §8.6, §15.3.3, §15.3.5](https://httpwg.org/specs/rfc9110.html) 规定 `204 No Content` 禁止包含消息体和 `Content-Length`，以及 `202 Accepted` 的非承诺性与状态监视器建议。
[^location]: [RFC 9110 §10.2.2](https://httpwg.org/specs/rfc9110.html) 说明 `Location` 在 `201` 响应中指向新建资源。
[^problem]: [RFC 9457 §3–§4](https://www.rfc-editor.org/rfc/rfc9457) 废止 RFC 7807，定义 `application/problem+json`、五个标准成员及扩展成员命名与忽略规则。
[^problem-sec]: [RFC 9457 §5](https://www.rfc-editor.org/rfc/rfc9457) 说明面向调用方的错误说明与内部调试信息的安全边界。
[^go-mux]: [Go GODEBUG 文档](https://go.dev/doc/godebug) 说明模块外运行及 `//go:debug` 的设置规则。[Go ServeMux 文档](https://pkg.go.dev/net/http#ServeMux) 说明 `httpmuxgo121` 对路由匹配的影响。
