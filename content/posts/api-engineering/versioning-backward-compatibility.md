---
title: "API 工程（六）：版本演进、向后兼容与下线治理"
description: "从收银台把 49 元打印成 49 分的故障出发，区分三层兼容性，并用版本门控与 HTTP 弃用信号迁移接口。"
publishDate: "2027-01-06T12:00:00+08:00"
tags: ["api"]
---

订单 `ord_704` 应收 49 元。旧收银台把 `total_cents: 4900` 当作 4,900 分。服务端重构后，同一个字段变成了 `49`。它仍是整数，Schema 检查能通过，旧收银台却把 49 分印在小票上。

滚动升级时，新旧客户端和服务端会同时运行。除了检查消息能否解码，还要核对各版本是否对金额有相同的解释。回滚也要过这一关。

## 兼容性的两个方向与三层模型（Google AIP-180）

**向后兼容**（backward compatibility）要求新代码能处理旧数据或旧请求。**向前兼容**（forward compatibility）要求旧代码能处理新代码产生的数据或响应[^ddia]。假设服务端先升级，它的请求解析要兼容旧客户端，返回的响应也要能被旧客户端正确解释。

升级服务端时，可以先列一张清单：旧请求省略新增字段能否成功？旧客户端能否处理新响应？如果还要允许回滚，则应再检查新客户端发出的请求和已写入的数据能否被旧服务端读取。已经落库的外币订单，会比一次仍在传输中的新请求保留得更久。

Google AIP-180 从线格式、源码和语义三个层面检查兼容性。同一变更可能通过其中一项，却破坏另一项[^aip180]。

| 层级 | 检查什么 | 订单接口中的反例 |
| :--- | :--- | :--- |
| **线级兼容**（wire compatibility） | 旧、新端能否互相解码 | Protobuf 的 `int32` 扩为 `int64` 后仍可解码，但旧读者遇到超出 32 位范围的金额会丢失高位[^proto-update]。 |
| **源码兼容**（source compatibility） | 升级 SDK 后，已有业务代码能否继续编译 | 移动消息定义可能破坏 C++ 的头文件引用；把已有字段移入 `oneof` 会改变 Go 生成代码的访问方式[^aip180]。 |
| **语义兼容**（semantic compatibility） | 旧客户端依赖的行为是否成立 | 保持整数类型却把金额从分改成元，或把历史默认币种从人民币改为按商户所在地推断。 |

### 二进制线格式 vs ProtoJSON 兼容性对照

内部服务可能使用[Protobuf 二进制传输](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/#线格式tagvarintzigzag-与未知字段保留)，网关则向浏览器输出 ProtoJSON。两个入口要各自检查兼容性[^protojson]。

| 场景 | Protobuf 二进制线格式 | ProtoJSON（JSON Mapping） |
| :--- | :--- | :--- |
| 重命名字段 | 字段号和类型保持不变时可解码 | 默认 JSON 键是 `lowerCamelCase`。改名时需要保留原有键名或迁移调用方 |
| 重命名枚举值 | 整数编号保持不变时可解码 | 默认输出枚举名。先保留旧名为首选、把新名加为别名；等读者都认识新名，再切换输出[^protojson] |
| `int64` 与 `uint64` | 使用 Varint | 输出十进制字符串，例如 `"59800"`。JavaScript 的 `Number` 从 $2^{53}$ 起不能保证区分相邻整数 |
| 未知字段 | 解析后可保留并重新输出 | 默认解析报错。启用忽略未知字段时，这些字段会丢失 |

删除 Protobuf 字段时，务必在同一消息中用 `reserved` 同时封存旧字段号与旧字段名，防止未来复用旧编号导致旧字节被按新含义误读[^proto-update]。

## 宽容读取器与 RFC 9413 的现代边界

传统接口演进常引用 Postel 定律衍生出的**宽容读取器**（Tolerant Reader）：消费方读取响应时应忽略自己不认识的新增字段，以便服务端可以安全地做增量扩展。

RFC 9413 指出，如果实现悄悄接受协议禁止的输入，调用方可能开始依赖这种行为。等多个实现都受影响后，修正错误就会更难[^rfc9413]。

- 读取响应时，允许契约承诺的新增字段。若状态枚举出现未知值，收银台可以显示「状态未知」，并停止据此发起扣款或退款。
- 写入端可对协议明确禁止的输入给出错误，避免调用方误以为这些输入受支持[^rfc9413]。例如订单接口把无效 JSON 映射为 `400`，把合法 JSON 的 Schema 错误映射为 `422`，具体见[第二篇的校验约定](/posts/api-engineering/contracts-schema-openapi/#json-schema-draft-2020-12-的三个隐蔽陷阱)。

## 零停机演进：Expand-and-Contract 与版本策略

原接口只服务以人民币计价的订单，`total_cents` 明确以分为单位。现在要让计价结果带上币种。采用**扩展再收缩**（expand and contract）时，先从同一份计价结果生成两版响应，旧收银台继续使用 v1，新收银台开始读取 v2 的 `money`。引入外币是另一次行为变更。旧收银台只认人民币，给它一个没有币种的 `4900`，不能无损地表示 49 美元。

两种表述如何路由，取决于调用方能否显式选择版本。

1. 路径版本。`/v1/orders/ord_704` 和 `/v2/orders/ord_704` 分别路由，缓存也能按 URI 区分。
2. 请求头协商。若按 `Accept` 或约定的 `API-Version` 产生不同表述，应告知可复用响应的缓存哪些请求头参与选择，例如 `Vary: API-Version`。省略版本时使用哪一版，也要写入契约[^vary]。
3. **按调用方固定版本**（version pinning）。例如 Stripe 的 HTTP API 支持账户默认版本和请求头覆盖。某些 SDK 则按自身发布版本固定 API 版本。升级前还需确认接收 webhook 的端点使用哪一版[^stripe-ver]。

回滚时也要检查存量数据。假设新服务已经上线，月底批处理仍使用 v1。分别在第一笔美元订单写入前、写入后切回旧读者，看看它收到的 `4900` 各代表什么。

```mermaid title="第一笔美元订单怎样改变回滚条件" description="只存有人民币订单时，v1 仍能把 4900 分打印成 CNY 49.00。一旦写入 4900 美分，停写新订单也无法改变这条记录。读取它时必须保留币种，向 v1 转换应当拒绝。"
flowchart TB
 rollout["新版已上线"] --> rmb["只写入人民币<br/>4900 分"]
 rollout --> usd["放开外币写入<br/>存入 4900 美分"]
 rmb --> ok["v1 可读<br/>CNY 49.00"]
 usd --> stop["拒绝转给 v1<br/>由 v2 保留 USD"]
 class rmb,usd resource
 class ok result
 class stop risk
```

在旧版仍有可能接管流量的窗口内，应限制外币写入，或保留能够正确处理外币的服务。

收银台应在确认对端未提供新版时才选择旧版。超时、`403` 或响应格式错误各有独立含义，遇到它们时应按对应的失败流程处理。

## 弃用、下线信号与 OWASP API9 资产治理

决定退役 v1 后，可以在旧表述的响应里同时公布弃用时间、预计下线时间和迁移指南，使仍在发请求的调用方尽早收到通知。这里以路径带版本的 `/v1/orders/ord_704` 为例。弃用头默认作用于该响应所指的资源，如果整套 v1 都要退役，迁移指南须写清范围[^deprecation]。

```http
Deprecation: @1798761600
Sunset: Wed, 30 Jun 2027 23:59:59 GMT
Link: </guides/orders-v2>; rel="deprecation", </guides/orders-v2-sunset>; rel="sunset"
```

- `Deprecation` 表示资源已经或计划弃用。RFC 9745 用 `@` 后的 Unix 秒数表示时间。示例中的 `@1798761600` 是 2027 年 1 月 1 日零时 UTC。`rel="deprecation"` 可指向迁移说明。若同时发送 `Sunset`，后者不得早于弃用日期[^deprecation]。
- `Sunset` 用 HTTP 日期给出预计停止服务的时间，`rel="sunset"` 可链接更详细的说明。到期后具体返回什么状态，由服务自己的退役策略决定[^sunset]。

:::caution[OWASP API9:2023：别留下无人维护的僵尸旧版本]
从文档删除版本后，也要检查生产网关是否还在接收它的流量。旧版本可能访问同一生产库，却缺少后来新增的[对象级鉴权](/posts/api-engineering/authentication-authorization-sessions/#访问控制三元组bolabflabopla-与游标鉴权闭环)和[限流规则](/posts/api-engineering/reliability-idempotency-rate-limiting/)[^owasp-api9]。退役前用版本清单核对调用方和流量，观测期要覆盖月底批处理等低频调用。
:::

<span id="多版本客户端回归实验"></span>

## 实验：旧收银台还能打印正确金额吗？

这里用 Python 字典表示已经解码的 JSON。两版响应都从上游已校验的计价结果生成：金额是非负整数，币种限于 `CNY` 或 `USD`，最小单位分别是分和美分。旧收银台按契约把每个整数分打印为人民币。测试预期来自商品单价 24.50 元和数量 2，独立于生成响应的代码。保存为 `receipt.py`，运行 `python receipt.py`。

```python title="receipt.py"
def render(version, cents, currency):
    if version == "v2":
        return {"money": {"amount_cents": cents, "currency": currency}}
    if version == "v1" and currency == "CNY":
        return {"total_cents": cents}
    raise ValueError("Unsupported version or currency for this reader")


def old_receipt(body):
    yuan, fen = divmod(body["total_cents"], 100)
    return f"CNY {yuan}.{fen:02d}"


expected = "CNY 49.00"
cents = 2 * 2450
v1 = render("v1", cents, "CNY")
v2 = render("v2", cents, "CNY")
assert old_receipt(v1) == expected
assert old_receipt(dict(v1, tracking="T1")) == expected
assert v2["money"] == {"amount_cents": 4900, "currency": "CNY"}
assert render("v2", cents, "USD")["money"] == {"amount_cents": 4900, "currency": "USD"}
try:
    render("v1", cents, "USD")
except ValueError:
    pass
else:
    raise AssertionError("v1 cannot represent USD")

wrong_unit = {"total_cents": 49}
assert isinstance(wrong_unit["total_cents"], int)
assert old_receipt(wrong_unit) == "CNY 0.49"
print(old_receipt(v1), old_receipt(wrong_unit), sep=" / ")
```

```text
CNY 49.00 / CNY 0.49
```

新增 `tracking` 后，按需读取字段的小票仍打印 49.00 元。把分改成元后，整数检查仍然通过，打印结果却变成 0.49 元。美元的断言还检验了降级边界：v2 能保留币种，v1 必须拒绝转换。若扩展到其他币种，新契约还需要约定它们的最小单位。

回归矩阵还应对请求方向做同样的核对。例如创建请求新增可选 `currency` 字段时，让旧客户端提交没有该字段的历史样本，核对新服务仍以人民币计价。再让新客户端向待回滚版本提交外币请求，检验它能显式拒绝或正确处理，避免验收只覆盖响应方向。

## 总结

给金额新增币种时，可以保留旧的整数分表述，由同一份计价结果供给两版响应。版本测试要检查收银台最终打印的金额。下一篇[《API 工程（七）：超时预算、幂等重试与限流过载保护》](/posts/api-engineering/reliability-idempotency-rate-limiting/)处理另一个订单问题，客户端超时后怎样确认是否可以重发。



[^ddia]: Martin Kleppmann，[*Designing Data-Intensive Applications* Ch. 4](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/ch04.html) 阐述滚动升级中向后兼容与向前兼容的方向差异。
[^aip180]: [Google AIP-180: Backwards compatibility](https://google.aip.dev/180) 定义源码、线级与语义三层兼容性，并列出同主版本内禁止的字段类型与 `oneof` 变更。
[^protojson]: [Protobuf: ProtoJSON Format](https://protobuf.dev/programming-guides/json/) 对比二进制线格式与 ProtoJSON 在字段/枚举重命名、`int64` 字符串化与未知字段上的兼容差异。
[^proto-update]: [Protobuf Language Guide (proto3)](https://protobuf.dev/programming-guides/proto3/) 说明整数扩宽的取值边界，以及删除字段时如何保留字段号与名称。
[^rfc9413]: [RFC 9413 §2, §4–§5](https://www.rfc-editor.org/info/rfc9413/) 分析静默容忍畸形输入导致的协议腐化与僵化，提倡主动维护与良性不容忍。
[^vary]: [RFC 9110 §12.5.5](https://httpwg.org/specs/rfc9110.html) 与 [RFC 9111 §4.1](https://httpwg.org/specs/rfc9111.html) 说明 `Vary` 如何指示表述选择维度，以及缓存何时能复用已存响应。
[^stripe-ver]: [Stripe API Versions](https://docs.stripe.com/api/versioning) 说明账户默认版本、逐请求版本选择、SDK 与 webhook 的版本边界。
[^deprecation]: [RFC 9745 §2.1, §3.1, §4](https://www.rfc-editor.org/info/rfc9745/)（2025-03）定义 `Deprecation` 的 `@<unix-timestamp>` 语法、`rel="deprecation"` 链接，以及 `Sunset` 不得早于 `Deprecation` 的约束。
[^sunset]: [RFC 8594 §3, §5, §6](https://www.rfc-editor.org/info/rfc8594/) 定义 `Sunset` HTTP-date 格式、作用域与 `rel="sunset"` 链接关系。
[^owasp-api9]: [OWASP API9:2023 Improper Inventory Management](https://api-security.owasp.org/editions/2023/en/0xa9-improper-inventory-management/) 指出未下线的旧版本与文档/数据流盲区带来的安全风险。
