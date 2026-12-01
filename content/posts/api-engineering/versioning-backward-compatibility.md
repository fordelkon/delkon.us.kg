---
title: "API 工程（六）：版本演进、向后兼容与下线治理"
description: "从收银台把 49 元打印成 49 分的故障出发，区分三层兼容性，并用版本门控与 HTTP 弃用信号迁移接口。"
publishDate: "2027-01-06T12:00:00+08:00"
tags: ["api"]
---

订单 `ord_1001` 应收 49 元。旧收银台把 `total_cents: 4900` 当作 4,900 分。服务端重构后，同一个字段变成了 `49`。它仍是整数，Schema 检查能通过，旧收银台却把 49 分印在小票上。

滚动升级时，新旧客户端和服务端会同时运行。除了检查消息能否解码，还要核对各版本是否对金额有相同的解释。回滚也要过这一关。

## 兼容性的两个方向与三层模型（Google AIP-180）

**向后兼容**（backward compatibility）要求新代码能处理旧数据或旧请求。**向前兼容**（forward compatibility）要求旧代码能处理新代码产生的数据或响应[^ddia]。假设服务端先升级，它的请求解析要兼容旧客户端，返回的响应也要能被旧客户端正确解释。

Google AIP-180 从线格式、源码和语义三个层面检查兼容性。同一变更可能通过其中一项，却破坏另一项[^aip180]。

| 兼容层级 | 核心定义 | 常见「看似安全实则破坏」的反例 |
| :--- | :--- | :--- |
| **线级兼容**（wire compatibility） | 旧客户端与新服务端能无错完成序列化与反序列化 | 把 `int32` 改成 `int64` 在 Protobuf 二进制线级兼容，却破坏下一层的源码兼容[^aip180] |
| **源码兼容**（source compatibility） | 针对旧版契约编写的业务代码升级 SDK 后仍能编译运行 | 仅重命名 Protobuf 字段、跨 `.proto` 移动消息、或把已有字段移入/移出 `oneof`（破坏 Go/Java 生成代码签名）[^aip180] |
| **语义兼容**（semantic compatibility） | 旧客户端调用新服务后仍得到合理预期的业务行为 | 保持字段类型为整数却把分改成元；把可选字段的默认币种从人民币悄悄改成按商户所在地推断 |

### 二进制线格式 vs ProtoJSON 兼容性对照

内部服务可能使用[Protobuf 二进制传输](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/#线格式tagvarintzigzag-与未知字段保留)，网关则向浏览器输出 ProtoJSON。两个入口要各自检查兼容性[^protojson]。

| 变更操作 | Protobuf 二进制线格式 | ProtoJSON（JSON Mapping） |
| :--- | :--- | :--- |
| 重命名字段 | 字段号和类型保持不变时可解码 | 默认 JSON 键是 `lowerCamelCase`。改名时需要保留原有键名或迁移调用方 |
| 重命名枚举值 | 整数编号保持不变时可解码 | 默认输出枚举名。可借助 `allow_alias = true` 分阶段迁移 |
| `int64` 与 `uint64` | 使用 Varint | 输出十进制字符串，例如 `"59800"`。JavaScript 的 `Number` 从 $2^{53}$ 起不能保证区分相邻整数 |
| 未知字段 | 解析后可保留并重新输出 | 默认解析报错。启用忽略未知字段时，这些字段会丢失 |

删除 Protobuf 字段时，务必在同一消息中用 `reserved` 同时封存旧字段号与旧字段名，防止未来复用旧编号导致旧字节被按新含义误读[^proto-update]。

## 宽容读取器与 RFC 9413 的现代边界

传统接口演进常引用 Postel 定律衍生出的**宽容读取器**（Tolerant Reader）：消费方读取响应时应忽略自己不认识的新增字段，以便服务端可以安全地做增量扩展。

RFC 9413 指出，如果实现悄悄接受协议禁止的输入，调用方可能开始依赖这种行为。等多个实现都受影响后，修正错误就会更难[^rfc9413]。

- 读取响应时，允许契约承诺的新增字段。若状态枚举出现未知值，收银台可以显示「状态未知」，并停止据此发起扣款或退款。
- 写入时拒绝不符合契约的输入。这个原则称为**良性不容忍**（virtuous intolerance）。例如 JSON 无法解码时返回 `400`，内容未通过 Schema 校验时按[第二篇的约定](/posts/api-engineering/contracts-schema-openapi/#json-schema-draft-2020-12-的三个隐蔽陷阱)返回 `422`[^rfc9413]。

## 零停机演进：Expand-and-Contract 与版本策略

要给金额加入币种，可以新增 `money` 对象，分别包含 `amount_cents` 和 `currency`。采用**扩展再收缩**（Expand-and-Contract）时，先由同一份计价结果生成新旧响应，再迁移调用方。确认旧响应不再被使用后，才移除它。

```mermaid mobile-direction="TB" title="Expand-and-Contract 四阶段零停机迁移" description="先扩展新结构并从同一份核心计价双出新旧表述，验证账务一致并引导全部调用方迁移满完整业务周期后，再下线旧字段或旧版本。"
flowchart LR
 s1["1. Expand 扩展<br/>保留 total_cents，新增 v2 money"] --> s2["2. Dual-Serve 双出<br/>同一份核心计价生成新旧表述"]
 s2 --> s3["3. Migrate 迁移<br/>按版本与调用方观测流量，覆盖完整账期"]
 s3 --> s4["4. Contract 收缩<br/>发送 Deprecation/Sunset，演练回退后下线旧版"]
 class s1 resource
 class s2,s3 state
 class s4 result
```

在多版本路由与演进策略上，工业界主要有三种模式：

1. 路径版本。`/v1/orders/ord_1001` 和 `/v2/orders/ord_1001` 分别路由和记录，同一订单因此有两个地址和缓存键。
2. 请求头协商。先约定请求未带版本信息时使用哪一版。若按 `Accept` 或 `API-Version` 返回不同表述，缓存也应区分相应请求头。例如返回 `Vary: Accept`，避免共享缓存把 v2 的表述交给 v1 调用方[^vary]。
3. **按调用方固定版本**（version pinning）。Stripe 允许账号固定 API 版本，也能用 `Stripe-Version` 覆盖单次请求。服务端从当前模型生成结果，再按版本转换为调用方约定的结构[^stripe-ver]。从 `2024-09-30.acacia` 起，同一主版本每月发布向后兼容的更新，破坏性变更随半年一次的主版本发布[^stripe-release]。

收银台应在确认对端未提供新版时才选择旧版。超时、`403` 或响应格式错误各有独立含义，遇到它们时应按对应的失败流程处理。

## 弃用、下线信号与 OWASP API9 资产治理

决定退役 `/v1/` 或某个旧兼容门控时，必须通过标准化 HTTP 响应头向自动化客户端发出清晰信号，同时严格区分条款职责：

```http
Deprecation: @1798761600
Sunset: Wed, 30 Jun 2027 23:59:59 GMT
Link: </guides/orders-v2>; rel="deprecation", </guides/orders-v2-sunset>; rel="sunset"
Vary: API-Version
```

- `Deprecation` 表示资源已经或计划弃用。RFC 9745 用 `@` 后的 Unix 秒数表示时间。示例中的 `@1798761600` 是 2027 年 1 月 1 日零时 UTC。`rel="deprecation"` 可指向迁移说明。若同时发送 `Sunset`，后者不得早于弃用日期[^deprecation]。
- `Sunset` 用 HTTP 日期给出预计停止服务的时间，`rel="sunset"` 可链接更详细的说明。到期后具体返回什么状态，由服务自己的退役策略决定[^sunset]。

:::caution[OWASP API9:2023：别留下无人维护的僵尸旧版本]
从文档删除版本后，也要检查生产网关是否还在接收它的流量。旧版本可能访问同一生产库，却缺少后来新增的[对象级鉴权](/posts/api-engineering/authentication-authorization-sessions/#访问控制三元组bolabflabopla-与游标鉴权闭环)和[限流规则](/posts/api-engineering/reliability-idempotency-rate-limiting/)[^owasp-api9]。退役前用版本清单核对调用方和流量，观测期要覆盖月底批处理等低频调用。
:::

<span id="多版本客户端回归实验"></span>

## 实验：多版本回归矩阵与 Stripe 风格兼容门控（Python 3.9+）

这个脚本先把字段新增、枚举新增和金额单位错误交给两种旧收银台处理，再用同一份核心计价生成两版响应。旧版本读 `total_cents`，新版本读 `money.amount_cents`，最后核对两版小票金额相同。

保存为 `version_gate_lab.py`，运行 `python3 version_gate_lab.py`（实测于 Python 3.14.0 / Python 3.9.6）：

```python title="version_gate_lab.py"
# Requires Python 3.9+ (uses dict merge operator |).
EXPECTED_CENTS = 2 * 2450
BASE_V1 = {"id": "ord_1001", "total_cents": 4900, "state": "paid"}
V1_SCHEMA = {
    "id": {"type": "string"},
    "total_cents": {"type": "integer"},
    "state": {"enum": ["paid"]},
}


def schema_delta(candidate: dict) -> str:
    if candidate.keys() != V1_SCHEMA.keys():
        return "fields"
    if candidate["state"] != V1_SCHEMA["state"]:
        return "enum"
    return "none"


def old_cashier_reader(body: dict, strict: bool) -> str:
    if strict and body.keys() != V1_SCHEMA.keys():
        return "unknown-field"
    if strict and body["state"] not in V1_SCHEMA["state"]["enum"]:
        return "unknown-state"
    if body["total_cents"] != EXPECTED_CENTS:
        return "wrong-total"
    return "ok" if body["state"] == "paid" else "display-unknown"


# Part 1: Additive field vs enum expansion vs silent semantic unit change
cases = [
    ("add_field", V1_SCHEMA | {"tracking": {"type": "string"}}, BASE_V1 | {"tracking": "T1"}),
    ("add_enum", V1_SCHEMA | {"state": {"enum": ["paid", "refunded"]}}, BASE_V1 | {"state": "refunded"}),
    ("unit_bug", V1_SCHEMA, BASE_V1 | {"total_cents": 49}),
]
for label, sch, body in cases:
    out = (schema_delta(sch), old_cashier_reader(body, False), old_cashier_reader(body, True))
    print(f"matrix {label:9s} -> schema={out[0]:6s} tolerant={out[1]:15s} strict={out[2]}")

# Part 2: Canonical v2 model + date-pinned compatibility gate (Stripe style)
CANONICAL_ORDER = {
    "id": "ord_1001",
    "money": {"amount_cents": 4900, "currency": "CNY"},
    "state": "paid",
}


def render_for_version(order: dict, api_version: str):
    headers = {"Vary": "API-Version"}
    if api_version >= "2026-09-30.acacia":
        return order, headers
    # Walk back from canonical v2 -> legacy v1 shape without duplicating pricing logic
    downgraded = {
        "id": order["id"],
        "total_cents": order["money"]["amount_cents"],
        "state": order["state"],
    }
    headers["Deprecation"] = "@1798761600"
    headers["Sunset"] = "Wed, 30 Jun 2027 23:59:59 GMT"
    return downgraded, headers


v1_body, v1_hdrs = render_for_version(CANONICAL_ORDER, "2026-01-01")
v2_body, v2_hdrs = render_for_version(CANONICAL_ORDER, "2026-09-30.acacia")

assert old_cashier_reader(v1_body, strict=True) == "ok"
assert v1_body["total_cents"] == v2_body["money"]["amount_cents"] == EXPECTED_CENTS
assert "Deprecation" in v1_hdrs and v1_hdrs["Vary"] == "API-Version"
assert "Deprecation" not in v2_hdrs and v2_hdrs["Vary"] == "API-Version"

# Part 3: Request backward compatibility & rollback safety
def parse_create_order_v2(req: dict):
    # Additive optional field 'currency' MUST default to historical 'CNY' so old clients stay valid
    currency = req.get("currency", "CNY")
    if currency not in ("CNY", "USD"):
        return 422, None
    return 201, {"sku": req["sku"], "quantity": req["quantity"], "currency": currency}

assert parse_create_order_v2({"sku": "KB-01", "quantity": 2}) == (201, {"sku": "KB-01", "quantity": 2, "currency": "CNY"})
assert parse_create_order_v2({"sku": "KB-01", "quantity": 2, "currency": "EUR"}) == (422, None)

print("gate v1:", v1_body, v1_hdrs)
print("gate v2:", v2_body, v2_hdrs)
print("request compat: omit_currency=201(CNY) unknown_currency=422")
```

实测输出如下：

```text
matrix add_field -> schema=fields tolerant=ok              strict=unknown-field
matrix add_enum  -> schema=enum   tolerant=display-unknown strict=unknown-state
matrix unit_bug  -> schema=none   tolerant=wrong-total     strict=wrong-total
gate v1: {'id': 'ord_1001', 'total_cents': 4900, 'state': 'paid'} {'Vary': 'API-Version', 'Deprecation': '@1798761600', 'Sunset': 'Wed, 30 Jun 2027 23:59:59 GMT'}
gate v2: {'id': 'ord_1001', 'money': {'amount_cents': 4900, 'currency': 'CNY'}, 'state': 'paid'} {'Vary': 'API-Version'}
request compat: omit_currency=201(CNY) unknown_currency=422
```

`unit_bug` 一行里，两台旧收银台都算错了，Schema 差异却是 `none`。`gate v1` 和 `gate v2` 从同一份计价得到各自的响应。回归测试按分对账，再检查旧版本才会收到弃用信号。

## 总结

给金额新增币种时，可以保留旧的整数分表述，由同一份计价结果供给两版响应。版本测试要检查收银台最终打印的金额。下一篇[《API 工程（七）：超时预算、幂等重试与限流过载保护》](/posts/api-engineering/reliability-idempotency-rate-limiting/)处理另一个订单问题，客户端超时后怎样确认是否可以重发。

## 延伸阅读

- [Google AIP-180: Backwards compatibility](https://aip.dev/180)——三层兼容性框架与允许/禁止变更全表。
- [Stripe Blog: APIs as infrastructure](https://stripe.com/blog/api-versioning) 与 [New API Release Process](https://stripe.com/blog/introducing-stripes-new-api-release-process)——工业界日期版本门控与半年主版本节奏的经典实践。
- Martin Kleppmann，《*Designing Data-Intensive Applications*》（第 1 版第 4 章，*Encoding and Evolution*）——滚动升级中的前向/后向兼容理论。

[^ddia]: Martin Kleppmann，[*Designing Data-Intensive Applications* Ch. 4](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch04.html) 阐述滚动升级中向后兼容与向前兼容的方向差异。
[^aip180]: [Google AIP-180: Backwards compatibility](https://aip.dev/180) 定义源码、线级与语义三层兼容性，并列出同主版本内禁止的字段类型与 `oneof` 变更。
[^protojson]: [Protobuf: ProtoJSON Format](https://protobuf.dev/programming-guides/json/) 对比二进制线格式与 ProtoJSON 在字段/枚举重命名、`int64` 字符串化与未知字段上的兼容差异。
[^proto-update]: [Protobuf Language Guide (proto3)](https://protobuf.dev/programming-guides/proto3/) 说明删除字段时用 `reserved` 保留字段号与字段名的要求。
[^rfc9413]: [RFC 9413 §2, §4–§5](https://www.rfc-editor.org/info/rfc9413/) 分析静默容忍畸形输入导致的协议腐化与僵化，提倡主动维护与良性不容忍。
[^vary]: [RFC 9110 §12.5.5](https://httpwg.org/specs/rfc9110.html) 与 [RFC 9111 §4.1](https://httpwg.org/specs/rfc9111.html) 规定内容协商必须通过 `Vary` 将协商头纳入共享缓存键。
[^stripe-ver]: [Stripe API Versions](https://docs.stripe.com/api-versions) 与 [Stripe Blog: API Versioning](https://stripe.com/blog/api-versioning) 说明账号固定版本、`Stripe-Version` 覆盖与向后回溯兼容转换模块。
[^stripe-release]: [Introducing Stripe's new API release process](https://stripe.com/blog/introducing-stripes-new-api-release-process) 说明自 `2024-09-30.acacia` 起的月度无破坏版本与半年主版本节奏。
[^deprecation]: [RFC 9745 §2.1, §3.1, §4](https://www.rfc-editor.org/info/rfc9745/)（2025-03）定义 `Deprecation` 的 `@<unix-timestamp>` 语法、`rel="deprecation"` 链接，以及 `Sunset` 不得早于 `Deprecation` 的约束。
[^sunset]: [RFC 8594 §3, §5, §6](https://www.rfc-editor.org/info/rfc8594/) 定义 `Sunset` HTTP-date 格式、作用域与 `rel="sunset"` 链接关系。
[^owasp-api9]: [OWASP API9:2023 Improper Inventory Management](https://api-security.owasp.org/editions/2023/en/0xa9-improper-inventory-management/) 指出未下线的旧版本与文档/数据流盲区带来的安全风险。
