---
title: "API 工程（六）：版本演进、向后兼容与下线治理"
description: "把订单金额从分改成元，两份整数响应都能通过类型检查，旧收银台却会少收一百倍。用新旧客户端矩阵验证字段、枚举和金额含义，再决定什么时候可以停掉旧接口。"
publishDate: "2027-01-06T12:00:00+08:00"
tags: ["api"]
---

一张订单应收 49 元。旧接口返回 `{"total":4900,"state":"paid"}`，`total` 的单位一直是分。新接口换算好再返回 `49`，还叫 `total`，类型也仍是整数。服务器的 JSON 校验全绿，旧收银台却把 49 分印在了小票上。哪一项承诺被改了？如果今晚回滚服务端，刚升级过的收银台又会读到什么？

## 界定新旧客户端与服务端组合

谈**向后兼容**（backward compatibility），要先说清方向：这里指新服务端仍能服务已部署的旧客户端。滚动发布期间还有相反方向，新客户端也可能碰到旧实例；只有等所有实例升级完再启用新能力，才可以不让这对组合承载新功能[^aip]。

| | 旧服务端：只返回整数分 | 过渡服务端：保留整数分，另有新版表述 |
| --- | --- | --- |
| 旧收银台 | 基线：同一订单显示 49 元 | 继续请求旧版，应该仍显示 49 元 |
| 新收银台 | 能否回退到整数分？不能就暂不放量 | 显式选新版，读到金额与币种，显示 49 元 |

矩阵里的「通过」不是 HTTP 返回 `200`。判据是两台收银台对同一张订单开出相同金额的小票。先在已部署的旧程序上保存这样的测试，再用候选响应运行一次；只重新生成客户端，会丢掉真正需要保护的读法。这是[契约测试与行为测试](/posts/api-engineering/contracts-schema-openapi/#用-openapi-描述可观察行为)需要互相补充的地方。

## 结构、语义与生成代码兼容性

给响应增加 `tracking` 字段，忽略未知字段的旧读取器仍能拆包；禁止未知属性的旧读取器却会报错。在请求方向，给服务端增加一个必填 `currency` 会拒绝过去合法的请求；改成可选也不一定安全，原来缺省表示人民币，现在改成按商户所在地推断，同样的请求可能按另一种货币计价[^aip]。

枚举也有两个问题：`refunded` 在新 Schema 中可以是合法状态，旧程序的穷尽分支却不认识它；能把它呈现为「未知」只证明程序没崩，不能用它决定能否重新扣款。对金额从分变元的改动，哪怕把所有已知字段写死，形状校验也不会报警——它仍在读整数。

[Protobuf 的字段号](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/#protobuf-消息与-grpc-服务描述)又引出第三层。保留字段号和类型、仅将 `total_cents` 改名，二进制一般仍可按原编号解码，重新生成代码后原访问器却消失了；JSON 映射也会受字段名影响。要删除字段，可像下面这样在同一消息中保留旧号和旧名，避免以后把旧字节解释成新含义。`reserved` 不是数据转换，也不会替旧客户端补回已删除字段[^proto]。

```proto
message Receipt {
  reserved 3;
  reserved "legacy_discount";
  int64 total_cents = 1;
}
```

## 版本与迁移策略

最便宜的改法是保持 `total` 的单位不变。如果确实要同时表达币种和金额精度，本例发布 `/v2/orders/42`，把金额改成 `{"currency":"CNY","minor":4900}`，而 `/v1/orders/42` 继续返回原形状。从同一份以分计价的订单生成两种表述，不做两套计价；尤其别在旧表述里顺手多塞一份 `money`，我们已经知道有客户端会拒绝它。

另一种方案是同一 URI 用不同媒体类型表达版本。若服务按请求中的 `Accept` 选择可缓存的表述，应约定缺省版本，并在响应中用 `Vary: Accept` 告知缓存复用时要匹配该字段[^vary]。版本写在 URL 比较容易分别观察访问量，但 URL 换了并不会让金额单位自动变对。新收银台只能在确定对端未提供新版的条件下选择旧版，不该把一次超时、`403` 或坏数据都当成「请回退到旧接口」。

### 弃用、下线和迁移证据

**弃用**（deprecation）表示不再推荐使用，不等于端点已经停服。下面是过渡期 `/v1/orders/42` 的示意响应头，换成具体部署时应使用自己承诺的日期[^deprecation][^sunset]。

```http
Deprecation: @1798761600
Sunset: Wed, 30 Jun 2027 23:59:59 GMT
Link: </guides/orders-v2>; rel="deprecation"
```

`Deprecation` 是结构化字段日期，这里是 2027-01-01 00:00:00 UTC；`Sunset` 用 HTTP 日期给出预计停止响应的时间。收到前者不要求客户端立刻停止，收到后者也不能推断届时一定返回 `410`。迁移说明要写明如何选版本、如何换算旧金额以及找谁核对回归，不要只发一个日期。

发布顺序可以倒着检查：停止旧路由前，要先有一段同时提供两种表述的重叠期；重叠之前先在同一份订单上比对两种小票。按接口版本、客户端版本汇总调用数、活跃调用方和失败类型，不记录令牌或订单明细。比如日流量 99.9% 已升级，剩下 0.1% 也可能是一家月底才跑一次的大客户；至少观察一个完整业务周期，和仍使用旧版或无法识别版本的调用方核实，再演练回退。发过通知不是完成迁移的证据。

## 多版本客户端回归实验

用一张可独立核账的测试订单：两件，每件 2450 分。下面的 Python 3 程序把差异分成两列。第一列直接比较这组响应 Schema 中的属性集合与 `state` 枚举（只处理这两类改动，不是通用 diff 工具）；第二列让两种旧读法真的算一遍小票。旧客户端本来就使用不同的解码策略，不能拿宽松读法的通过替严格读法签字。

```python
base = {"total": 4900, "state": "paid"}
original = {"total": {"type": "integer"}, "state": {"enum": ["paid"]}}
expected_cents = 2 * 2450

def schema_delta(candidate):
    if candidate.keys() != original.keys():
        return "fields"
    if candidate["state"] != original["state"]:
        return "enum"
    return "none"

def old_receipt(body, strict):
    if strict and body.keys() != original.keys():
        return "unknown-field"
    if strict and body["state"] not in original["state"]["enum"]:
        return "unknown-state"
    if body["total"] != expected_cents:
        return "wrong-total"
    return "ok" if body["state"] == "paid" else "display-unknown"

cases = [
    ("field", original | {"tracking": {"type": "string"}}, base | {"tracking": "T1"},
     ("fields", "ok", "unknown-field")),
    ("state", original | {"state": {"enum": ["paid", "refunded"]}}, base | {"state": "refunded"},
     ("enum", "display-unknown", "unknown-state")),
    ("unit", original, base | {"total": 49}, ("none", "wrong-total", "wrong-total")),
]
for label, schema, body, expected in cases:
    result = schema_delta(schema), old_receipt(body, False), old_receipt(body, True)
    assert result == expected
    print(label, *result)

v2 = {"money": {"currency": "CNY", "minor": 4900}, "state": "paid"}
def new_receipt(version, body):
    if version == "v1":
        return body["total"]
    assert body["money"]["currency"] == "CNY"
    return body["money"]["minor"]

assert old_receipt(base, True) == "ok"
assert new_receipt("v1", base) == new_receipt("v2", v2) == expected_cents
print("overlap", expected_cents, "cents")
```

```text
field fields ok unknown-field
state enum display-unknown unknown-state
unit none wrong-total wrong-total
overlap 4900 cents
```

第三行把两种证据分得最清楚：Schema 没变（`none`），两个旧读法却都算错。最后一行才是重叠迁移的最小验收：新版没有重新定义旧字段，旧读法仍能对账，新读法在两种已知表述里取出的也都是 4900 分。它验证的是这张订单的读路径，不是对整套接口兼容性的证明。

[^aip]: [Google AIP-180：Backwards compatibility](https://google.aip.dev/180) 区分源代码、传输与语义兼容，并说明字段新增、缺省行为等约束。
[^proto]: [Protobuf：Updating a Message Type](https://protobuf.dev/programming-guides/proto3/#updating) 讨论二进制安全变化、生成代码的差异和保留已删字段编号。
[^vary]: [RFC 9110 §12.5.5](https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.5) 定义 `Vary`，[RFC 9111 §4.1](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.1) 规定缓存匹配请求头后才可直接复用相应表述。
[^deprecation]: [RFC 9745 §§2–3](https://www.rfc-editor.org/rfc/rfc9745.html#section-2) 定义 Deprecation 的结构化日期与 `deprecation` 链接关系。
[^sunset]: [RFC 8594 §3](https://www.rfc-editor.org/rfc/rfc8594.html#section-3) 定义 Sunset 的日期格式、适用范围及提示性质。
