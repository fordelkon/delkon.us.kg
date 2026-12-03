---
title: "API 工程（四）：OIDC 登录、PKCE 与订单访问控制"
description: "跟随一次客服查单，区分浏览器会话、ID Token 和访问令牌，用可运行的权限检查验证切店、字段可见性与撤权后的结果。"
publishDate: "2027-01-04T12:00:00+08:00"
tags: ["api", "networking"]
---

客服在甲店打开订单 `ord_1001`，随后切换到乙店。旧标签页还开着，刷新时仍带着甲店的订单号。订单服务从哪里拿到当前店铺？谁来确认这位客服还能看这张单？

## 登录态、访问令牌与订单权限

**认证**（authentication）确认操作者的身份。**授权**（authorization）决定该操作者在当前上下文中可以执行哪些动作。**会话**（session）让后续请求关联到已建立的登录态。

这个工作台采用**面向前端的后端**（Backend for Frontend，BFF）。浏览器保存随机会话标识，工作台后端保存会话及 OAuth 令牌。OIDC（OpenID Connect）在 OAuth 2.0 上提供认证层。BFF 用 ID Token 核实登录结果，订单 API 收到的则是签发给它的访问令牌（access token）。BFF 把访问令牌作为不透明值转发，令牌的具体格式由签发方与订单 API 约定[^rfc10017][^oidc][^rfc9068]。

浏览器如何携带凭证，与服务端如何验证凭证，是两个独立的选择。

| 选择 | 对订单请求的影响 |
| :--- | :--- |
| 浏览器会话 Cookie | 浏览器依 Cookie 的作用域和 `SameSite` 规则自动发送。`HttpOnly` 限制脚本读取 Cookie，页面内的脚本仍能发请求。BFF 须为状态变更请求部署 CSRF 防护[^rfc10017]。 |
| `Authorization: Bearer` | 本例由 BFF 显式附加到发往订单 API 的请求，浏览器脚本无需保存访问令牌[^bearer]。 |
| 服务端会话或令牌内省 | 可查询当前状态。若采用缓存，撤销生效时间也受缓存有效期影响[^revoke]。 |
| 离线校验自包含 JWT | 本地验证签名和声明可省去逐次查询。只做离线校验时，有效令牌通常能使用到 `exp`。提前撤权需另查当前状态，或接受短期令牌带来的延迟[^rfc9068][^revoke]。 |

BFF 会话 Cookie 必须启用 `Secure` 和 `HttpOnly`。RFC 10017 还建议 `SameSite=Strict`、`Path=/`、省略 `Domain`，以及使用 `__Host-Http-` 这类前缀。CSRF 防护要考虑部署中是否有其他同站但不同源的应用。可以对状态变更请求校验绑定到会话的防伪令牌，`GET` 保持只读[^rfc10017][^csrf]。

## 用 PKCE 绑定一次授权码交换

BFF 为每次登录生成随机 `code_verifier`，只把它的 `S256` 挑战值随授权请求发给授权服务器。换码时服务器重算挑战值，并与给这一授权码登记的值比对。RFC 9700 要求公共客户端使用 **PKCE**（Proof Key for Code Exchange），并推荐机密客户端也启用。重定向 URI 须精确匹配预登记值，原生应用的本机回环 URI 有端口例外[^pkce][^bcp]。

跟踪同一次登录的两条路线：授权请求和回调经过浏览器，原始 `code_verifier` 留在 BFF，直到后端直接换码时才发送。

```mermaid title="PKCE 的挑战值和原始 verifier 各走哪条路" description="BFF 经浏览器发送 S256 挑战值，授权服务器将它绑定到授权码。回调通过 state 校验后，BFF 直接提交授权码和原始 verifier，并完成客户端认证。授权服务器重新计算挑战值，匹配后才签发令牌。"
sequenceDiagram
 participant C as BFF
 participant A as 授权服务器
 C->>A: 经浏览器送挑战值
 A-->>C: 回调：code、state
 Note over C: 校验回调
 C->>A: 换码：code、verifier
 Note over A: 重算挑战值
 A-->>C: ID Token 与访问令牌
```

BFF 把 `state`、`code_verifier` 和 `nonce` 存在与发起登录的浏览器绑定的短期事务中。回调时先核对 `state`，再用原 `code_verifier` 换码。收到 ID Token 后，核对签名、签发者、包含 BFF 客户端 ID 的受众、过期时间，以及本次发送的 `nonce`。完整规则还覆盖多个受众和 `azp` 的处理。跨站回调需要能关联到原浏览器的短期事务，部署时要按回调方法核对关联 Cookie 的 `SameSite` 行为。登录成功后创建新的会话标识，登出时使服务端会话失效[^pkce][^oidc][^rfc10017]。

## 订单 API 如何校验 JWT

订单 API 若约定接收 RFC 9068 格式的 JWT 访问令牌，应由成熟的验证库处理编码、签名和声明，并由服务端配置受信签发者、密钥来源、算法和预期受众[^rfc9068][^jwt]。

1. 只用受信签发者的密钥及允许的算法验证签名，每把密钥限定一种算法。`kid` 仅用于从该密钥集中选择候选密钥[^jwt]。
2. 验证受签名保护的 `typ` 为 `at+jwt` 或 `application/at+jwt`，防止把同一签发者发给 BFF 的 ID Token 当作订单凭证[^rfc9068]。
3. 要求 `iss`、`exp`、`aud`、`sub`、`client_id`、`iat` 和 `jti`。`iss` 要与预期值精确相等，`aud` 可以是单个值或数组，但必须包含本服务的标识。对代表用户的调用，以签发者和 `sub` 一起识别人。客户端凭证流程中的 `sub` 可能代表应用本身[^rfc9068][^rfc7519]。
4. 无时钟容差时，当前时间到达 `exp` 就应拒绝。若存在 `nbf`，还需等到它指定的时刻才可接受。多机时钟存在偏差时，可配置小而有界的容差[^rfc7519]。

<span id="对象级访问控制"></span>

## 访问控制三元组：BOLA、BFLA、BOPLA 与游标鉴权闭环

令牌有效，只能确定可供决策的身份和授权范围。工作台把用户选中的店铺关联到会话，订单服务再用当前成员关系核实身份、店铺和操作。来自 URL、请求体或[分页游标](/posts/api-engineering/pagination-filtering-batch-queries/#不透明游标hmac-签名-vs-aead-加密与鉴权闭环)的店铺编号都要经过同一套检查。

| 检查 | 读取订单时要回答的问题 |
| :--- | :--- |
| 功能级授权，防止 BFLA | 令牌是否有读取权限？此人在这家店目前是否还能查单？强制退款应有单独的操作权限。 |
| 对象级授权，防止 BOLA | 用已核实的租户和公开订单号一起查找，是否能找到可见的订单？管理员执行退款也要回答这个问题。 |
| 对象属性级授权，防止 BOPLA | 客服可以看售价，内部成本只向财务开放。返回哪些字段？若有更新接口，也须单独限定可写字段。 |

BFLA、BOLA、BOPLA 分别是 OWASP 对上述三类**授权失效**的简称。若同一店内还有门店、团队或订单负责人的可见范围，查询也应加入相应条件[^owasp-api]。

缺少凭证时，订单 API 返回 `401` 并附 `WWW-Authenticate: Bearer`。RFC 9068 令牌验证失败时，在质询中给出 `error="invalid_token"`。权限范围不足用 `403`；本例用相同的 `404` 正文处理不可见和不存在的订单，避免通过单查响应区分它们[^http][^bearer][^rfc9068]。续页同样重查当前权限，再将查询上下文与游标比对。

## 服务间认证衔接：mTLS 与 DPoP

工作台作为[内部服务](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/)的调用者，还可以使用**发送方约束令牌**（sender-constrained token），要求提交令牌的一方同时证明持有配套私钥[^bcp]。

- 使用双向 TLS（mTLS）时，订单服务从受信的 TLS 层获得本次连接的客户端证书，并将其 SHA-256 指纹与令牌绑定的 `cnf.x5t#S256` 比对。单独建立 mTLS 连接只证明连接对端持有证书私钥，绑定比对才把证明关联到这枚令牌[^mtls]。
- 使用 DPoP 时，客户端以 `Authorization: DPoP` 提交令牌，另用 `DPoP` 头提交一次请求的签名证明。资源服务器验证证明签名、方法、目标 URI、时效、证明公钥与令牌的绑定，以及 `ath` 中的访问令牌摘要。证明重放的处理见 RFC 9449 §11.1[^dpop]。

## 实验：同一张订单对谁可见

下面从认证中间件**已经验证**的身份和 scope 开始。示例只信任一个签发者，`subject` 是该签发者的 `sub`。Python 字典模拟当前成员关系和按租户建立的订单索引。客服能查甲、乙两店的订单，财务在甲店还可以读到成本。保存为 `authz_lab.py`，用 Python 3.9 或以上版本运行。预期所有断言通过，最后打印 `policy checks passed`。

```python title="authz_lab.py"
roles = {("mei", "A"): "support", ("mei", "B"): "support", ("li", "A"): "finance"}
orders = {
    ("A", "ord_1001"): {"total_cents": 59800, "cost_cents": 32000},
    ("B", "ord_2001"): {"total_cents": 29900, "cost_cents": 15000},
}
fields = {"support": ("total_cents",), "finance": ("total_cents", "cost_cents")}


def read_order(subject, scopes, shop, order_id):
    role = roles.get((subject, shop))
    if "orders:read" not in scopes or role not in fields:
        return 403, None
    order = orders.get((shop, order_id))
    if order is None:
        return 404, None
    return 200, {name: order[name] for name in fields[role]}


read = {"orders:read"}
assert read_order("mei", read, "A", "ord_1001") == (200, {"total_cents": 59800})
assert read_order("li", read, "A", "ord_1001") == (200, orders["A", "ord_1001"])
assert read_order("mei", read, "B", "ord_1001") == (404, None)
assert read_order("mei", read, "B", "ord_2001") == (200, {"total_cents": 29900})
assert read_order("mei", set(), "A", "ord_1001") == (403, None)
del roles["mei", "A"]
assert read_order("mei", read, "A", "ord_1001") == (403, None)
print("policy checks passed")
```

固定客服、读取 scope 和订单号，只改变当前店铺或成员关系。下面两次读取都会失败，沿各自的分支可以看到请求在哪一步停止。

```mermaid title="同一张甲店订单为什么一次返回 404，一次返回 403？" description="切到乙店后，客服仍有乙店的查单权，但用乙店和 ord_1001 一起查不到订单，返回 404。若仍选甲店却已被移出甲店，成员检查就返回 403，无需查询订单。"
flowchart TB
 request["客服读 ord_1001"] --> switched["切到乙店<br/>有查单权"]
 request --> revoked["仍选甲店<br/>成员资格已撤销"]
 switched --> absent["乙店查无此单<br/>404"]
 revoked --> denied["无权查甲店<br/>403"]
 class request actor
 class absent,denied result
```

实验逐次查成员表。真实服务若缓存角色，就要把缓存失效所需的时间计入撤权承诺。

[^bcp]: [RFC 9700（BCP 240）](https://www.rfc-editor.org/rfc/rfc9700) 规定公共客户端的 PKCE、授权回调地址匹配和刷新令牌保护要求。
[^rfc10017]: [RFC 10017 §6.1.3](https://www.rfc-editor.org/info/rfc10017/) 规定 BFF 会话 Cookie 的 `Secure` 和 `HttpOnly` 要求，以及 `SameSite=Strict`、主机和路径范围与前缀建议。
[^pkce]: [RFC 7636 §4](https://www.rfc-editor.org/rfc/rfc7636.html#section-4) 定义 `S256` 挑战值计算与换码校验。
[^oidc]: [OpenID Connect Core 1.0 §2, §3.1, §5.3](https://openid.net/specs/openid-connect-core-1_0.html) 区分用于认证的 ID Token（含 `nonce`）与用于授权访问资源的 Access Token。
[^rfc9068]: [RFC 9068 §2.1, §2.2, §4, §5](https://www.rfc-editor.org/rfc/rfc9068) 定义 OAuth 2.0 JWT Access Token 的 `typ: "at+jwt"`、七项必需声明及防跨 JWT 混淆要求。
[^jwt]: [RFC 8725 §2.1, §3.1–3.2, §3.10](https://www.rfc-editor.org/info/rfc8725/) 规定算法白名单防 `alg: none` 与公钥混淆，以及 `kid`/`jku`/`x5u` 的不可信输入防护。
[^rfc7519]: [RFC 7519 §4.1.3–4.1.5](https://www.rfc-editor.org/info/rfc7519/) 定义 `exp`/`nbf` 校验及小幅时钟偏移 `leeway` 容忍。
[^csrf]: [OWASP CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) 说明为何 `SameSite=Lax` 不能单独替代 Anti-CSRF 防线。
[^revoke]: [RFC 7009](https://www.rfc-editor.org/rfc/rfc7009.html) 与 [RFC 7662](https://www.rfc-editor.org/rfc/rfc7662.html) 定义令牌撤销与内省。
[^owasp-api]: [OWASP API1:2023 BOLA](https://api-security.owasp.org/editions/2023/en/0xa1-broken-object-level-authorization/)、[API3:2023 BOPLA](https://api-security.owasp.org/editions/2023/en/0xa3-broken-object-property-level-authorization/) 与 [API5:2023 BFLA](https://api-security.owasp.org/editions/2023/en/0xa5-broken-function-level-authorization/) 构成对象、属性、功能三元访问控制风险定义。
[^http]: [RFC 9110 §15.5](https://httpwg.org/specs/rfc9110.html) 区分 `401`、`403` 及用 `404` 隐藏私有资源存在性。
[^mtls]: [RFC 8705 §2–§3](https://www.rfc-editor.org/info/rfc8705/) 定义基于 X.509 证书的双向 TLS 客户端认证与 `cnf.x5t#S256` 证书绑定令牌。
[^dpop]: [RFC 9449 §4, §7, §11.1](https://www.rfc-editor.org/info/rfc9449/) 定义应用层 `DPoP` 证明头、`ath` 与 `cnf.jkt` 绑定。
[^bearer]: [RFC 6750 §§3–3.1](https://www.rfc-editor.org/rfc/rfc6750.html#section-3) 定义缺少 Bearer 凭证、令牌无效和权限不足时的质询。
