---
title: "API 工程（四）：OIDC 登录、PKCE 与订单访问控制"
description: "跟随客服读取一张订单，区分浏览器会话、OIDC 登录结果与 API 访问令牌，用本地合成凭证对照受众错误、缺少权限和跨租户读取。"
publishDate: "2027-01-04T12:00:00+08:00"
tags: ["api", "networking"]
---

客服登录工作台，在甲店可以读 42 号订单。切换到乙店，地址栏里还是同一张订单，页面该返回什么？重新登录只会再次确认「这个人是谁」，不会把甲店的订单划到乙店。要给出正确的响应，要一路分清：浏览器向谁证明了身份，订单 API 接受哪种凭证，最后又是谁判断这张订单可不可以读。

## 认证、授权与会话

**认证**（authentication）确认主体是谁；**授权**（authorization）判断某个主体能否在当前条件下执行某个动作；**会话**（session）把后续请求关联到先前建立的登录状态。工作台采用有后端的 Web 客户端：浏览器持有该站的随机会话标识，后端保管访问令牌。浏览器请求工作台时发送 Cookie，后端向订单 API 发请求时才带访问令牌。这是两条不同的信任关系。

OAuth 解决委托访问。订单 API 收到 `orders:read`，含义是这次授权覆盖读订单这个动作，不是「持有人能读库里任何一行」。如果工作台还要知道登录用户的身份，可用 OAuth 之上的 OpenID Connect（OIDC）；不要从拿到了某个 API 的访问令牌直接推导出登录身份[^oidc]。

## 授权码流程与 PKCE

客服首次打开工作台时还没有会话。授权服务器精确匹配预登记的回调地址，原生应用的回环重定向端口有特定例外。**授权码交换证明密钥**（Proof Key for Code Exchange，PKCE）把换码请求绑定到本次授权。RFC 9700 要求公共客户端使用 PKCE，也推荐本例这样的机密客户端使用。下面画的是使用 `S256` 的 OIDC 登录，省略了同意页面和客户端在令牌端点的身份认证细节[^bcp][^pkce]。

```mermaid title="授权码经过浏览器，访问令牌交给后端" description="后端保存本次事务的 verifier、state 和 nonce。浏览器带授权码回到工作台；授权服务器验证换码证明后，后端才拿到不同用途的两种令牌。"
sequenceDiagram
 participant B as 浏览器
 participant C as 工作台后端
 participant A as 授权服务器
 participant R as 订单 API
 B->>C: 打开工作台
 C-->>B: 跳转地址含 challenge、state、nonce
 B->>A: 发起授权，完成登录和同意
 A-->>B: 跳转到登记的回调地址，带 code 和 state
 B->>C: 回调，后端校验 state
 C->>A: 提交 code、verifier 与回调地址
 A-->>C: 访问令牌及 ID 令牌
 C-->>B: 验证 ID 令牌后建立本地会话
 C->>R: 读取订单，带访问令牌
```

三个看起来像随机字符串的值，失败时拦的是三件不同的事：

| 值 | 谁保存或比较 | 本次流程检验的关系 |
| --- | --- | --- |
| `state` | 后端把一次性值绑定到发起登录的浏览器事务，回调时比较并消费 | 这个回调是不是该浏览器刚才发起的那次授权？ |
| `code_verifier` | 后端保留高熵原值；授权服务器先记下 `BASE64URL(SHA256(verifier))`（无填充），换码时重算 | 来换这张授权码的，是不是持有本次证明的客户端？ |
| `nonce` | 后端在 OIDC 请求中发送，验证签名等条件后与 ID 令牌里的声明比较 | 这个登录结果是不是为本次登录事务签发的？ |

`state` 匹配不等于访问令牌有效；PKCE 也不替代机密客户端自己的身份认证。工作台若发现回调事务已过期、值不一致或重复使用，就不建立会话。`verifier` 不随授权请求送给浏览器，授权服务器校验时还要核对授权码绑定的客户端等条件[^pkce][^bcp][^oidc]。

## OIDC、令牌与浏览器会话

ID 令牌的受众是工作台客户端。工作台用配置的签发方、可信密钥、预期受众、时间条件和本次 `nonce` 验证登录结果，必要时检查 `azp`。访问令牌的受众则是订单 API；它可以是不透明句柄，也可以采用约定的 JWT 格式。订单 API 若接收 JWT，应固定允许的算法，从受信签发方取得验证密钥，并检查受众、有效期与令牌用途；不能因为签名在数学上成立，就把工作台的 ID 令牌也当作订单访问凭证[^oidc][^jwt]。

浏览器的 Cookie 只保存会话标识。后端在登录或权限提升后换一个新标识，限制空闲时间和绝对生存期；登出时使服务端记录失效，而不是只让浏览器把 Cookie 删掉。[`Secure`、`HttpOnly`](/posts/networking/http-evolution-tls-handshake-https/#http-缓存与-cookie) 分别限制 Cookie 的发送通道和脚本读取。[`SameSite`](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#samesite-attribute) 控制哪些跨站请求可以携带会话 Cookie。写请求仍要考虑 CSRF；这些浏览器侧的保护都不代替服务端的权限判断[^session]。

三种失效也有不同时间：关闭工作台会话不自动撤回一枚已签发的访问令牌；短有效期限制它还能用多久，需要立即撤销时还需撤销状态检查或内省等机制。刷新令牌留在客户端后端，轮换时作废旧值并检测重复使用；签名密钥轮换则要给仍在有效期内的正常令牌留出验证窗口。不要用一条「用户已退出」日志证明三种状态都已失效[^bcp][^revoke]。

## 对象级访问控制

先确认凭证可用于订单 API，再检查动作权限，最后把身份带进对象查询。角色「客服」包含读订单动作，属于**基于角色的访问控制**（RBAC）；同时要求客服当前归属和订单 `tenant` 相等，是使用主体与对象属性的 **基于属性的访问控制**（ABAC）。店铺归属用服务端可信记录取得，不能采信请求随手填的租户名。可把两个条件写成 `WHERE tenant_id = ? AND public_id = ?`，两值分别绑定来自授权上下文的租户和待查编号。详情、批量读取、导出都要做这项检查[^object]。

缺少或没有有效凭证返回 `401` 并带 `WWW-Authenticate: Bearer`；有效身份缺少 `orders:read` 返回 `403`；同样具备读权限时，找不到或者不属于该租户统一返回 `404`。例如给过期访问令牌发出 `Bearer error="invalid_token"` 质询；完全没提供凭证时，发出 Bearer 质询即可。对跨租户编号和不存在的编号，响应正文也应采用相同的公开信息[^http][^bearer]。

### 本地访问决策测试

下面只有本地测试账户和两条虚构订单，没有真实令牌或外部身份服务。用 Python 和 PyJWT 的 `decode` 做签名、签发方、受众和时间校验，不自己实现 JWT 解析器[^pyjwt]。示例签发器与验证器在同一进程，共享每次运行新生成的测试密钥；不把共享签名能力分发给生产中的各个资源服务。`use` 是这个小型令牌配置的专用声明，不是通用 OAuth 字段。

```python
import secrets
import time
import jwt

key = secrets.token_bytes(32)
issuer, audience = "urn:test:issuer", "urn:test:orders"
shops = {"clerk-a": "A"}
orders = {"42": "A", "43": "B"}

def issue(**changes):
    claims = dict(iss=issuer, aud=audience, sub="clerk-a", use="access",
                  exp=int(time.time()) + 300, scope="orders:read")
    return jwt.encode(claims | changes, key, algorithm="HS256")

def read_order(token, order_id):
    try:
        c = jwt.decode(token, key, algorithms=["HS256"], issuer=issuer,
                       audience=audience, options={"require": ["exp", "sub", "use"]})
    except jwt.InvalidTokenError:
        return 401
    if c["use"] != "access":
        return 401
    if "orders:read" not in c.get("scope", "").split():
        return 403
    tenant = shops.get(c["sub"])
    return 200 if tenant is not None and orders.get(order_id) == tenant else 404

for label, token, oid, expected in [
    ("own", issue(), "42", 200), ("other", issue(), "43", 404),
    ("absent", issue(), "44", 404), ("no scope", issue(scope=""), "42", 403),
    ("expired", issue(exp=1), "42", 401),
    ("audience", issue(aud="urn:test:reports"), "42", 401),
    ("purpose", issue(use="identity"), "42", 401),
]:
    status = read_order(token, oid)
    assert status == expected
    print(label, status)
```

在 Python 3.12 的独立环境中安装 `PyJWT==2.10.1`，将程序保存为 `access.py`，用 `python access.py` 运行。七组输入应得到以下结果。

```text
own 200
other 404
absent 404
no scope 403
expired 401
audience 401
purpose 401
```

把这个测试留在访问决策层有一个好处：换掉登录页面或会话存储，也不能让 `other` 从 `404` 变成 `200`。它没有验证完整的重定向、Cookie 设置或密钥发现；这些要在登录集成测试中另行核对。真正的 HTTP 适配层还应检查 `401` 是否发送了质询，而不能仅断言整数状态码。

[^bcp]: [RFC 9700：OAuth 2.0 Security Best Current Practice](https://www.rfc-editor.org/rfc/rfc9700.html) 给出重定向、PKCE 和刷新令牌保护的安全基线。
[^pkce]: [RFC 7636 §4](https://www.rfc-editor.org/rfc/rfc7636.html#section-4) 定义 S256 的计算以及换码时的验证。
[^oidc]: [OpenID Connect Core §3.1](https://openid.net/specs/openid-connect-core-1_0.html#CodeFlowAuth) 说明授权码登录、ID 令牌验证和 nonce。
[^jwt]: [RFC 8725 §§3.1、3.9–3.12](https://www.rfc-editor.org/rfc/rfc8725.html#section-3) 说明算法、受众以及不同种类 JWT 的验证规则。
[^session]: [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) 说明会话 Cookie、标识更新与过期策略。
[^revoke]: [RFC 7009 §2](https://www.rfc-editor.org/rfc/rfc7009.html#section-2) 描述令牌撤销及传播延迟；[RFC 7662](https://www.rfc-editor.org/rfc/rfc7662.html) 定义令牌内省。
[^object]: [OWASP API1:2023](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/) 说明每个接收对象标识的操作都需要对象级授权。
[^http]: [RFC 9110 §15.5](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5) 区分 401、403 以及用 404 隐藏资源存在性。
[^bearer]: [RFC 6750 §§3–3.1](https://www.rfc-editor.org/rfc/rfc6750.html#section-3) 定义 Bearer 质询以及缺少凭证、令牌无效、权限不足时的错误信息。
[^pyjwt]: [PyJWT 2.10.1 API Reference](https://pyjwt.readthedocs.io/en/2.10.1/api.html) 说明 `decode` 的算法列表、声明校验及异常类型。
