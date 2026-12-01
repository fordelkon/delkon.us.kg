---
title: "API 工程（四）：OIDC 登录、PKCE 与订单访问控制"
description: "跟随客服读取一张订单，区分浏览器会话、OIDC 登录结果与 API 访问令牌，用本地合成凭证对照受众错误、缺少权限和跨租户读取。"
publishDate: "2027-01-04T12:00:00+08:00"
tags: ["api", "networking"]
---

客服登录工作台后，可以在甲店看到订单 `ord_1001`。切换到乙店时，旧地址和此前签发的[分页游标](/posts/api-engineering/pagination-filtering-batch-queries/#不透明游标hmac-签名-vs-aead-加密与鉴权闭环)可能仍在浏览器里。服务器收到这些请求时，要按当前的乙店权限判断这张订单是否可见。

沿请求往下看，工作台先关联登录态，订单服务再验证访问令牌，最后对具体订单、动作和字段做权限检查。

## 认证、授权与会话：三条不同的信任链

**认证**（authentication）确认操作者是谁。**授权**（authorization）检查该操作者能否在当前上下文中执行某一动作。**会话**（session）把浏览器的后续请求关联到已建立的登录态。

在**面向前端的后端**（Backend for Frontend，BFF）模式中，浏览器只保存工作台的会话 Cookie。工作台后端以机密客户端身份管理访问令牌，再调用订单 API[^rfc10017]。

OpenID Connect（OIDC）在 OAuth 2.0 上提供认证层。工作台用 ID Token 验证登录。向订单 API 发请求时，工作台使用颁发给该 API 的 Access Token[^oidc]。

### 有状态会话 vs 无状态 JWT 四维权衡

两个选择可以独立考虑。第一，浏览器通过 Cookie 还是 `Authorization` 发送凭证。第二，服务端通过会话句柄查询状态，还是从自包含的 JWT 读取声明。下表比较的是第二个选择。

| 维度 | 有状态会话 / 不透明令牌 | 无状态自包含 JWT |
| :--- | :--- | :--- |
| 吊销 | 删除会话记录即可拒绝后续查询。若使用本地缓存，还要考虑失效延迟 | 离线验签的 JWT 默认可以用到 `exp`。需要提前拒绝时，加入撤销状态或内省[^revoke] |
| 查询开销 | 每次请求查询会话存储或本地缓存 | 签名与声明可以在本地检查，公钥仍需按签发者更新 |
| 载荷 | 只传随机会话标识 | 未加密的签名 JWT 载荷可读，通常也比会话标识长 |
| 更新凭证 | 登录或提权后可轮换会话标识并使旧值失效 | 可使用短期访问令牌。公共客户端的刷新令牌需轮换或做发送方约束[^bcp] |

### Bearer Token vs Cookie 与 CSRF 防线

| 对比项 | `Authorization: Bearer <token>` | 浏览器会话 Cookie（BFF 推荐） |
| :--- | :--- | :--- |
| 浏览器自动携带 | 通常由脚本显式附加 | 浏览器按 Cookie 的主机、路径及 `SameSite` 规则发送 |
| XSS | 脚本可读到存放在 `localStorage` 或 `sessionStorage` 的令牌 | `HttpOnly` 阻止脚本直接读取 Cookie，页面里的恶意脚本仍可以发请求[^cookie] |
| CSRF | 跨站表单不会自动附加 `Authorization` 头 | 状态变更请求需要独立的 CSRF 防护 |

RFC 10017 §6.1.3 要求 BFF 会话 Cookie 启用 `Secure` 和 `HttpOnly`，并建议用 `SameSite=Strict`、`Path=/` 和不设置 `Domain` 的主机限定范围。规范建议采用能表明由 HTTP 设置的前缀，例如 `__Host-Http-`[^cookie][^rfc10017]。

如果产品流程需要 `SameSite=Lax`，仍须对状态变更请求做 CSRF 检查，例如验证令牌，或按 Fetch Metadata 制定同源策略。`GET` 应保持只读[^csrf]。

## OAuth 2.0 安全基线（RFC 9700）与 PKCE

**授权码交换证明密钥**（Proof Key for Code Exchange，PKCE）把换码请求绑定到本次授权。RFC 9700 要求公共客户端使用 PKCE，并推荐机密客户端也启用。这里采用 `S256`。授权服务器要防止降级并精确匹配 `redirect_uri`，本机回环重定向有端口例外。应避免隐式授权，禁止资源所有者密码模式。公共客户端的刷新令牌还要做发送方约束，或在刷新时轮换[^bcp]。

```mermaid title="BFF 授权码 + PKCE 登录与访问订单 API" description="工作台后端生成并保存 code_verifier、state 与 nonce。浏览器仅接触授权码与 HttpOnly 会话 Cookie，访问令牌留在后端调用订单 API。"
sequenceDiagram
 participant B as 浏览器
 participant C as 工作台 BFF
 participant A as 授权服务器
 participant R as 订单 API
 B->>C: 打开工作台
 C-->>B: 302 跳转至授权端点（含 code_challenge, state, nonce）
 B->>A: 完成登录与同意
 A-->>B: 302 回调至精确匹配的 redirect_uri（含 code, state）
 B->>C: 携带 code 与 state 访问回调
 C->>A: 后端提交 code + code_verifier + 客户端认证
 A-->>C: 返回 Access Token (typ: at+jwt) 与 ID Token
 C-->>B: 校验 ID Token 与 nonce，设置会话 Cookie
 C->>R: GET /orders/ord_1001（Authorization: Bearer + mTLS）
```

| 防护参数 | 保存与校验方 | 拦截的攻击面 |
| :--- | :--- | :--- |
| `state` | BFF 绑定到当前浏览器登录事务，回调时比对并一次性消费 | 登录 CSRF（防止把攻击者账号强绑到受害者浏览器） |
| `code_verifier` / `code_challenge` | BFF 保密原值，授权端点存 `BASE64URL(SHA256(verifier))` | 授权码截获注入（即便拿到 `code` 也换不到令牌）[^pkce] |
| `nonce` | BFF 发往 OIDC 授权请求，验签后与 ID Token 内 `nonce` 比对 | ID Token 重放攻击[^oidc] |

## JWT 验签防线：RFC 9068 与 RFC 8725

订单服务需要确认令牌的签名、用途和有效范围。下面针对采用 RFC 9068 JWT 格式的订单访问令牌[^rfc9068]。

1. 签名算法使用服务端配置的允许列表，并把每把密钥限定在一种算法。校验器应拒绝未配置的算法及无签名令牌[^jwt]。
2. 用 `typ` 检查令牌类型。RFC 9068 要求资源服务器接受 `at+jwt` 或 `application/at+jwt`，并拒绝其他类型，以免将 ID Token 当作访问令牌[^rfc9068]。
3. 检查必需声明。RFC 9068 列出 `iss`、`exp`、`aud`、`sub`、`client_id`、`iat` 和 `jti`。签发者必须是服务端所信任的一方，受众必须包含订单 API 的标识[^rfc9068]。
4. 检查 `exp` 与出现时的 `nbf`。验证器可以保留少量**时钟偏移容差**（leeway），以处理服务间时钟差[^rfc7519]。
5. 在受信签发者的密钥集中按 `kid` 查找。把头里的标识与 URL 视作不可信输入，密钥位置由服务端配置[^jwt]。

:::important[签名有效不等于有权访问订单]
签名通过后，还要按令牌类型、受众和时效决定是否接受凭证。订单是否可读，由当前操作者和目标对象的关系决定。
:::

<span id="对象级访问控制"></span>

## 访问控制三元组：BOLA、BFLA、BOPLA 与游标鉴权闭环

OWASP API Security Top 10 将权限检查分为对象、功能和属性三个层面[^owasp-api]。

| OWASP 编号与名称 | 漏洞本质 | 订单系统中的典型反例 | 防御策略 |
| :--- | :--- | :--- | :--- |
| API1:2023 BOLA | 对象级授权 | 甲店的订单只能在有相应权限的租户上下文里读取 | 用请求的可信租户与公开编号一起查找订单。可用 `404` 隐藏不可见资源[^http] |
| API5:2023 BFLA | 功能级授权 | 强制退款只向管理员开放 | 每个管理动作独立校验角色。无权时返回 `403` |
| API3:2023 BOPLA | 属性级授权 | 收银台可以读取总价，客服只可更新备注 | 对读与写分别定义字段白名单。备注的写接口遇到未允许的字段返回 `422` |

[第三篇的分页游标](/posts/api-engineering/pagination-filtering-batch-queries/#不透明游标hmac-签名-vs-aead-加密与鉴权闭环)同样要结合当前租户检查。验签通过后，订单服务还要对照游标内的租户与当前身份，确保查询只返回当前租户可见的记录。

缺少令牌时返回 `401`，并附 `WWW-Authenticate: Bearer`。过期令牌可在质询中附 `error="invalid_token"`。令牌有效但缺少读取权限时返回 `403`。本接口对跨租户订单和不存在的订单统一返回 `404`，响应正文也使用相同的公开信息[^http][^bearer]。

## 服务间认证衔接：mTLS 与 DPoP

工作台调用[内部 gRPC 服务](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/)时，令牌可以和发送方的密钥绑定。**发送方约束令牌**（sender-constrained token）要求调用方同时证明自己持有配套私钥。RFC 9700 建议使用这种机制减小访问令牌泄露后的重放风险[^bcp]。

- mTLS 在传输层验证调用方的 X.509 证书。资源服务器将证书指纹与令牌的 `cnf.x5t#S256` 比对。BFF 与内部服务可以用这种方式绑定令牌[^mtls]。
- DPoP 在应用层绑定令牌与公钥。客户端为请求附加由该私钥签名的 `DPoP` 证明；资源服务器校验签名、请求方法和 URI、时效以及令牌绑定。在访问资源时，还要校验 `ath` 指定的令牌哈希。该机制可用于浏览器或移动应用[^dpop]。

## 实验：覆盖验签绕过、BOLA/BFLA/BOPLA 与游标鉴权闭环

生产环境应使用成熟的 JWT 库，并明确配置允许的算法、签发者、受众、必需声明与时钟偏移容差。例如，PyJWT 的 `jwt.decode` 提供这些校验入口[^pyjwt]。

下面的本地脚本用 Python 标准库模拟订单服务的判定。先检查只有有效且类型匹配的访问令牌能读取订单，再分别检查对象、功能、字段和租户权限。为单独观察权限结果，脚本直接传入游标所属租户，拒绝时返回 `403`。第三篇则对外部游标统一报 `400`，将查询上下文不匹配与令牌损坏一起处理。

保存为 `authz_lab.py`，运行 `python3 authz_lab.py`。脚本兼容 Python 3.9 及以上版本。

```python title="authz_lab.py"
import base64
import hashlib
import hmac
import json
import secrets

# Demo-only symmetric key; production MUST use vetted libraries (e.g. PyJWT 2.10.1) + RS256/ES256 JWKS.
KEY = secrets.token_bytes(32)
ISSUER = "https://auth.example.com"
AUDIENCE = "https://orders.example.com"
NOW = 1_700_000_000
LEEWAY = 30

USER_TENANT = {"clerk_a": "shop_A", "admin_a": "shop_A"}
ORDERS = {
    "ord_1001": {"id": "ord_1001", "tenant": "shop_A", "status": "paid", "total_cents": 59800, "cost_cents": 32000, "note": "Leave at door"},
    "ord_1002": {"id": "ord_1002", "tenant": "shop_B", "status": "paid", "total_cents": 29900, "cost_cents": 15000, "note": "Call first"},
}


def b64u_enc(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64u_dec(text: str) -> bytes:
    return base64.urlsafe_b64decode((text + "=" * (-len(text) % 4)).encode("ascii"))


def mint_jwt(claims: dict, header: dict = None, sign: bool = True) -> str:
    hdr = {"alg": "HS256", "typ": "at+jwt"}
    if header:
        hdr.update(header)
    signing_input = f"{b64u_enc(json.dumps(hdr).encode())}.{b64u_enc(json.dumps(claims).encode())}"
    if not sign:
        return f"{signing_input}."
    sig = hmac.new(KEY, signing_input.encode("ascii"), hashlib.sha256).digest()
    return f"{signing_input}.{b64u_enc(sig)}"


def verify_access_token(token: str):
    parts = token.split(".")
    if len(parts) != 3:
        return None
    try:
        hdr = json.loads(b64u_dec(parts[0]))
        claims = json.loads(b64u_dec(parts[1]))
        sig = b64u_dec(parts[2])
    except Exception:
        return None
    # RFC 8725 §3.1: enforce explicit server-side algorithm allowlist (blocks alg:none & key confusion)
    if hdr.get("alg") != "HS256":
        return None
    # RFC 9068 §4: enforce explicit access-token typ (blocks OIDC ID Token confusion)
    if hdr.get("typ") not in ("at+jwt", "application/at+jwt"):
        return None
    expected = hmac.new(KEY, f"{parts[0]}.{parts[1]}".encode("ascii"), hashlib.sha256).digest()
    if not hmac.compare_digest(sig, expected):
        return None
    if claims.get("iss") != ISSUER or claims.get("aud") != AUDIENCE:
        return None
    # RFC 7519 §4.1.4: exp check with bounded clock-skew leeway
    if NOW > claims.get("exp", 0) + LEEWAY:
        return None
    return claims


def read_order(token: str, order_id: str):
    c = verify_access_token(token)
    if not c:
        return 401, None
    if "orders:read" not in c.get("scope", "").split():
        return 403, None
    tenant = USER_TENANT.get(c["sub"])
    ord_row = ORDERS.get(order_id)
    # API1 BOLA: bind tenant from trusted context; hide cross-tenant existence as 404
    if not ord_row or ord_row["tenant"] != tenant:
        return 404, None
    # API3 BOPLA (Read): explicit DTO whitelist drops internal cost_cents
    public_dto = {k: ord_row[k] for k in ("id", "status", "total_cents", "note")}
    return 200, public_dto


def update_order_note(token: str, order_id: str, payload: dict):
    c = verify_access_token(token)
    if not c:
        return 401
    if "orders:write" not in c.get("scope", "").split():
        return 403
    ord_row = ORDERS.get(order_id)
    if not ord_row or ord_row["tenant"] != USER_TENANT.get(c["sub"]):
        return 404
    # API3 BOPLA (Write / Mass Assignment): only allow 'note'
    if any(k != "note" for k in payload):
        return 422
    ord_row["note"] = payload["note"]
    return 200


def force_refund(token: str, order_id: str):
    c = verify_access_token(token)
    if not c:
        return 401
    # API5 BFLA: enforce admin role explicitly
    if c.get("role") != "admin":
        return 403
    return 200


def resume_cursor(token: str, cursor_tenant: str):
    c = verify_access_token(token)
    if not c:
        return 401
    # Part 3 cursor closure: holding a cursor never grants cross-tenant access
    if USER_TENANT.get(c["sub"]) != cursor_tenant:
        return 403
    return 200


base_claims = {"iss": ISSUER, "aud": AUDIENCE, "sub": "clerk_a", "role": "clerk", "scope": "orders:read orders:write", "exp": NOW + 300}
valid_tok = mint_jwt(base_claims)
alg_none_tok = mint_jwt(base_claims, header={"alg": "none"}, sign=False)
alg_conf_tok = mint_jwt(base_claims, header={"alg": "RS256"})
id_tok_misuse = mint_jwt(base_claims, header={"typ": "JWT"})
within_leeway = mint_jwt({**base_claims, "exp": NOW - 20})
past_leeway = mint_jwt({**base_claims, "exp": NOW - 31})

s_ok, dto = read_order(valid_tok, "ord_1001")
assert s_ok == 200 and "cost_cents" not in dto
assert read_order(alg_none_tok, "ord_1001")[0] == 401
assert read_order(alg_conf_tok, "ord_1001")[0] == 401
assert read_order(id_tok_misuse, "ord_1001")[0] == 401
assert read_order(within_leeway, "ord_1001")[0] == 200
assert read_order(past_leeway, "ord_1001")[0] == 401
assert read_order(valid_tok, "ord_1002")[0] == 404  # BOLA
assert force_refund(valid_tok, "ord_1001") == 403  # BFLA
assert update_order_note(valid_tok, "ord_1001", {"note": "Ring bell", "total_cents": 1}) == 422  # BOPLA
assert resume_cursor(valid_tok, cursor_tenant="shop_B") == 403  # Cross-tenant cursor

print("read own:", s_ok, "fields:", sorted(dto.keys()))
print("jwt hardening: alg_none=401 alg_confusion=401 id_token_as_at=401 leeway_ok=200 leeway_expired=401")
print("owasp & cursor: bola=404 bfla=403 bopla_mass_assign=422 cross_tenant_cursor=403")
```

实测输出如下：

```text
read own: 200 fields: ['id', 'note', 'status', 'total_cents']
jwt hardening: alg_none=401 alg_confusion=401 id_token_as_at=401 leeway_ok=200 leeway_expired=401
owasp & cursor: bola=404 bfla=403 bopla_mass_assign=422 cross_tenant_cursor=403
```

## 总结

切换到乙店后，甲店订单对当前租户不可见。工作台会话、令牌校验和查询权限各自回答不同的问题，续页和单查都必须检查当前的身份与租户。下一篇[《API 工程（五）：Protobuf、HTTP/2 与 gRPC 契约设计》](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/)继续看工作台怎样调用内部服务。

## 延伸阅读

- [RFC 9700: Best Current Practice for OAuth 2.0 Security](https://www.rfc-editor.org/rfc/rfc9700)——2025 年发布的 OAuth 2.0 安全权威基线。
- [RFC 10017: OAuth 2.0 for Browser-Based Applications](https://www.rfc-editor.org/info/rfc10017/)——2026 年发布的浏览器端 OAuth 架构（BFF、SPA 与 Cookie/DPoP 边界）。
- [OWASP API Security Top 10 (2023)](https://api-security.owasp.org/editions/2023/en/0x11-t10/)——API 安全风险全景清单。

[^bcp]: [RFC 9700（BCP 240）](https://www.rfc-editor.org/rfc/rfc9700) 规定公共客户端的 PKCE、授权回调地址匹配和刷新令牌保护要求。
[^rfc10017]: [RFC 10017 §6.1.3](https://www.rfc-editor.org/info/rfc10017/) 规定 BFF 会话 Cookie 的 `Secure` 和 `HttpOnly` 要求，以及 `SameSite=Strict`、主机和路径范围与前缀建议。
[^pkce]: [RFC 7636 §4](https://www.rfc-editor.org/rfc/rfc7636.html#section-4) 定义 `S256` 挑战值计算与换码校验。
[^oidc]: [OpenID Connect Core 1.0 §2, §3.1, §5.3](https://openid.net/specs/openid-connect-core-1_0.html) 区分用于认证的 ID Token（含 `nonce`）与用于授权访问资源的 Access Token。
[^rfc9068]: [RFC 9068 §2.1, §2.2, §4, §5](https://www.rfc-editor.org/rfc/rfc9068) 定义 OAuth 2.0 JWT Access Token 的 `typ: "at+jwt"`、七项必需声明及防跨 JWT 混淆要求。
[^jwt]: [RFC 8725 §2.1, §3.1–3.2, §3.10](https://www.rfc-editor.org/info/rfc8725/) 规定算法白名单防 `alg: none` 与公钥混淆，以及 `kid`/`jku`/`x5u` 的不可信输入防护。
[^rfc7519]: [RFC 7519 §4.1.4–4.1.5](https://www.rfc-editor.org/info/rfc7519/) 定义 `exp`/`nbf` 校验及小幅时钟偏移 `leeway` 容忍。
[^cookie]: [`draft-ietf-httpbis-rfc6265bis-22` §4.1.2–4.1.3](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22)（准标准草案）定义 `Secure`、`HttpOnly`、`SameSite` 与 `__Host-` 前缀。
[^csrf]: [OWASP CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) 说明为何 `SameSite=Lax` 不能单独替代 Anti-CSRF 防线。
[^revoke]: [RFC 7009](https://www.rfc-editor.org/rfc/rfc7009.html) 与 [RFC 7662](https://www.rfc-editor.org/rfc/rfc7662.html) 定义令牌撤销与内省。
[^owasp-api]: [OWASP API1:2023 BOLA](https://api-security.owasp.org/editions/2023/en/0xa1-broken-object-level-authorization/)、[API3:2023 BOPLA](https://api-security.owasp.org/editions/2023/en/0xa3-broken-object-property-level-authorization/) 与 [API5:2023 BFLA](https://api-security.owasp.org/editions/2023/en/0xa5-broken-function-level-authorization/) 构成对象、属性、功能三元访问控制风险定义。
[^http]: [RFC 9110 §15.5](https://httpwg.org/specs/rfc9110.html) 区分 `401`、`403` 及用 `404` 隐藏私有资源存在性。
[^mtls]: [RFC 8705 §2–§3](https://www.rfc-editor.org/info/rfc8705/) 定义基于 X.509 证书的双向 TLS 客户端认证与 `cnf.x5t#S256` 证书绑定令牌。
[^dpop]: [RFC 9449 §4.2, §6](https://www.rfc-editor.org/info/rfc9449/) 定义应用层 `DPoP` 证明头、`ath` 与 `cnf.jkt` 绑定。
[^bearer]: [RFC 6750 §§3–3.1](https://www.rfc-editor.org/rfc/rfc6750.html#section-3) 定义缺少 Bearer 凭证、令牌无效和权限不足时的质询。
[^pyjwt]: [PyJWT 2.10.1 API Reference](https://pyjwt.readthedocs.io/en/2.10.1/api.html) 说明生产环境 `decode` 的算法白名单、声明要求与 `leeway` 参数。
