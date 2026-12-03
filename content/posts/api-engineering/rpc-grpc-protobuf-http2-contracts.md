---
title: "API 工程（五）：Protobuf、HTTP/2 与 gRPC 契约设计"
description: "从一次订单查询和一次状态订阅出发，拆开 Protobuf 字段、gRPC 消息和 HTTP/2 流，验证流的结束状态、截止时间与重试边界。"
publishDate: "2027-01-05T12:00:00+08:00"
tags: ["api", "networking"]
---

调度台打开订单 `ord_1001`，一次查询就能拿到当前状态。仓库大屏却需要先显示 `paid`，等发货后再收到 `shipped`。如果大屏只收到第一条更新，接着连接断了，这次订阅算成功吗？

沿用[工作台与内部服务的认证边界](/posts/api-engineering/authentication-authorization-sessions/#服务间认证衔接mtls-与-dpop)。先看服务承诺返回什么，再追踪一条消息如何抵达客户端。

## Protobuf 线格式与契约演进基础

`Get` 返回当前订单。`Watch` 按顺序回放历史；若 `follow` 为真，回放完仍保持订阅。把这份接口描述保存为 `orders.proto`，后面的回环实验会由它生成客户端和服务端代码。

```proto
syntax = "proto3";
package warehouse.v1;

message OrderKey {
  string id = 1;
}

message OrderUpdate {
  reserved 4;
  reserved "legacy_status_code";

  string id = 1;
  string state = 2;
  int64 total_cents = 3;
  optional string note = 5;
}

message WatchRequest {
  string id = 1;
  bool follow = 2;
}

service Orders {
  rpc Get(OrderKey) returns (OrderUpdate);
  rpc Watch(WatchRequest) returns (stream OrderUpdate);
}
```

### 线格式：Tag、Varint、ZigZag 与未知字段保留

在 Protobuf 二进制消息中，一条字段记录由**字段标签**（tag）和字段值组成。标签按无符号变长整数（varint）写入，值为 `(field_number << 3) | wire_type`。接收方从低 3 位读出编码方式，从其余位读出字段号，再用自己的消息定义解释字段含义[^wire-encoding]。

| 常用线类型 | 例子 | 接收方如何找到下一条记录 |
| --- | --- | --- |
| 0，VARINT | 整数、布尔值、枚举 | 每字节携带 7 位，从低位组开始，直到最高位为 0 |
| 1，I64 或 5，I32 | `double`、`float` 以及对应定宽整数 | 消耗 8 或 4 字节，小端序 |
| 2，LEN | 字符串、字节串、嵌套消息、打包的数值序列 | 先读 varint 长度，再跳过指定字节数 |

例如 `OrderKey{id: "ord_1001"}` 有一个字符串字段。编号 1、线类型 2 得标签 `0a`，UTF-8 内容长 8 字节，所以下一个字节是 `08`。即使旧程序不知道编号 5 的 `note` 是什么，也能用它的线类型跳到下一条记录。proto3 消息在二进制解析再序列化时可保留未知字段；逐字段拼装新对象或转成 JSON 会丢失这项信息。见[二进制与 ProtoJSON 的兼容差异](/posts/api-engineering/versioning-backward-compatibility/#二进制线格式-vs-protojson-兼容性对照)[^proto3]。

线类型相同，也可能解释出不同数值。例如 `int32(-1)` 先符号扩展为 64 位，值占 10 字节；`sint32(-1)` 用 ZigZag 映射到无符号整数 1，值只占 1 字节。新建经常出现小负数的「库存变化量」时可以选 `sint32`。已部署的 `int32` 字段原位改成 `sint32`，旧字节会读出不同的数[^wire-encoding]。

### `optional`、`oneof`、`FieldMask` 与 `reserved`

- **字段存在性**（field presence）。`optional string note` 让接收方区分没传备注和显式传入空字符串。业务约定「传空字符串清空备注」后，这两种请求才对应不同动作[^presence]。
- `oneof` 用于互斥的选择，例如配送方式只能是快递或自提。同一条二进制消息若出现不同分支，解析器保留最后看到的分支；多次出现同一个消息型分支时，子消息可以合并。移动已有字段前，还要检查生成代码及旧数据中曾同时出现的值[^proto3]。
- `FieldMask` 把「要更新哪些路径」独立于字段值表达。接口可以要求掩码；若约定省略掩码表示更新全部字段，旧客户端写回时可能重置自己不认识的新字段。见[局部更新](/posts/api-engineering/boundaries-design-principles/#merge-patch-与-json-patch以及-patch-原子性)[^wkt]。
- 删除字段后，用 `reserved` 防止再次分配旧编号和旧名字。编号关系到二进制解码；保留名字防止将来误用同名字段，但不能让旧 JSON 自动通过新模式的校验[^proto3]。

<span id="调用生命周期流与截止时间"></span>

## gRPC 消息如何经过 HTTP/2

gRPC over HTTP/2 的一次调用尝试占一条 HTTP/2 流。每个方向可以发送一条消息，也可以是一串消息，因此有一元、服务端流、客户端流和双向流四种方法。同一次调用中，每个方向的消息保序；订阅中断后从哪条事件接着读，要由应用约定[^core][^wire]。

每条 gRPC 消息带 5 字节前缀：1 字节压缩标志、4 字节大端序无符号长度，随后才是消息内容。若标志为 1，长度表示压缩后内容的字节数，该消息按 `grpc-encoding` 指定的算法解压。HTTP/2 的 `DATA` 帧可以承载半条、一条或多条带前缀的消息。应用据前缀切消息；传输层独立切帧[^wire]。

以实验中的 `OrderKey` 为例，假设发送端恰好在字符串之前切帧。第一帧到达时，接收端已经知道消息有多长，但还读不出订单号。

```mermaid title="一个 OrderKey 如何跨两个 HTTP/2 DATA 帧" description="两帧属于同一条流。首帧的 gRPC 前缀声明载荷长 10 字节，随后只有 Protobuf 标签 0a 和字符串长度 08。次帧补上 8 字节订单号，接收端才收齐这一条消息。"
flowchart TB
  first["首帧载荷 · 7 字节<br/>5 字节前缀 + 0a 08<br/>消息体已收 2 / 10 字节"]
  second["次帧载荷 · 8 字节<br/>ord_1001<br/>消息体收齐 10 字节"]
  first --> second
  second --> decoded["解出 OrderKey<br/>id = ord_1001"]
  class first,second resource
  class decoded result
```

`HEADERS` 中的字段通过 HPACK 编码。`DATA` 负载另受流窗口和连接窗口约束；窗口耗尽后，发送方要等对端用 `WINDOW_UPDATE` 补足额度才能继续。慢读者可能使发送停顿。即使其他流还有自己的窗口，各流仍共享有序 TCP 字节流，丢包重传也可能延迟它们[^http2][^hpack]。

在 `Watch` 调用中，客户端发完请求就能结束自己的发送方向，服务端仍可陆续发回订单状态。HTTP `200` 初始响应头只表示服务端开始响应。即使已经读到部分状态，最后仍可能收到非零 `grpc-status`。也可能在一开始便收到同时携带最终状态的头字段（Trailers-Only），例如服务端立即发现订单不存在。连接异常关闭且最终状态缺失时，客户端必须将调用视为失败[^wire]。

## 截止时间、错误与重试

**截止时间**（deadline）约束整次调用，流中的每条消息共用这个预算。HTTP/2 上的 `grpc-timeout` 表示剩余时长，例如 `500m` 表示 500 毫秒。服务 A 调 B 已耗掉一部分时间，B 再调 C 时应继续传剩余预算。不同语言对自动传播的支持不同。客户端收到 `DEADLINE_EXCEEDED` 时，远端写入可能已经完成；服务端需要主动让工作响应取消[^deadline][^cancel][^core]。

不存在的订单可用 `NOT_FOUND`。需要说明哪个输入字段出错时，支持丰富错误模型的实现可以在尾部元数据 `grpc-status-details-bin` 中传递 `google.rpc.Status`，由其 `details` 携带 `BadRequest` 等消息。Google AIP-193 还要求遵循这套设计规范的 API 在错误细节中提供 `ErrorInfo`[^wire][^aip193]。

**重试**（retry）等待一次尝试失败再发，**对冲**（hedging）可能在前一次仍进行时发起下一次。gRFC A6 对一个方法的两种策略互斥，配置里的 `maxAttempts` 包含首次调用。机制及对冲支持依赖具体运行库；无显式策略时，只在库能确定服务端应用尚未处理等受限条件下进行透明重试。收到普通初始响应头后，客户端就选定这次尝试；流已交付部分消息时，后续断连需要由应用恢复订阅。若事件不可遗漏，可让每条更新带单调序号，并约定序号的保留期限与过期后的全量同步方式[^grfc-a6]。

对冲尤其可能让两个副本同时执行。对可重试的写请求，服务端需要识别同一个写入意图，详见[重试与幂等键](/posts/api-engineering/reliability-idempotency-rate-limiting/)。

## 实验一：在十六进制输出中找到两层长度

用 Python 标准库组装上文的 `OrderKey`。固定的标签 `0a` 和长度 `08` 只适用于这条输入。把代码保存为 `wire.py`，运行 `python wire.py`。

```python title="wire.py"
import struct

record = bytes.fromhex("0a 08") + b"ord_1001"
prefix = struct.pack(">BI", 0, len(record))
print(prefix.hex(" "), "|", record.hex(" "))
```

输出为 `00 00 00 00 0a | 0a 08 6f 72 64 5f 31 30 30 31`。竖线左侧表示未压缩、消息长 10 字节。右侧第一个 `0a` 是 Protobuf 字段标签；第二字节 `08` 才是字符串长度。这 15 字节可放在同一个 `DATA` 帧里，也可被拆开[^wire-encoding][^wire]。

## 实验二：本地 gRPC 一元、流式、`NOT_FOUND` 与截止时间取消

在同一目录放入 `orders.proto` 和下面的 `watch_orders.py`。在 Python 3.12 的独立环境中执行三条命令。版本固定是为了复现实验。客户端和服务端仅通过本地回环地址通信[^python]。

```text
python -m pip install grpcio==1.76.0 grpcio-tools==1.76.0
python -m grpc_tools.protoc -I. --python_out=. --grpc_python_out=. orders.proto
python watch_orders.py
```

```python title="watch_orders.py"
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import grpc
import orders_pb2 as pb
import orders_pb2_grpc as rpc

history = {"ord_1001": ("paid", "shipped")}
released = Event()


def updates(order_id, context):
    if order_id not in history:
        context.abort(grpc.StatusCode.NOT_FOUND, "unknown order")
    return [pb.OrderUpdate(id=order_id, state=s, total_cents=59800)
            for s in history[order_id]]


class Orders(rpc.OrdersServicer):
    def Get(self, request, context):
        return updates(request.id, context)[-1]

    def Watch(self, request, context):
        yield from updates(request.id, context)
        if request.follow:
            done = Event()
            if context.add_callback(done.set):
                done.wait()
            released.set()


def expect_error(code, call):
    try:
        call()
    except grpc.RpcError as error:
        assert error.code() == code, error
        print(code.name)
    else:
        raise AssertionError(f"expected {code.name}")


with ThreadPoolExecutor(max_workers=2) as pool:
    server = grpc.server(pool)
    rpc.add_OrdersServicer_to_server(Orders(), server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    try:
        with grpc.insecure_channel(f"127.0.0.1:{port}") as channel:
            client = rpc.OrdersStub(channel)
            key = pb.OrderKey(id="ord_1001")
            assert key.SerializeToString() == bytes.fromhex("0a 08") + b"ord_1001"
            print(client.Get(key, timeout=3).state)
            missing = pb.OrderKey(id="unknown")
            expect_error(grpc.StatusCode.NOT_FOUND,
                         lambda: client.Get(missing, timeout=3))

            request = pb.WatchRequest(id=key.id)
            print([u.state for u in client.Watch(request, timeout=3)])
            request.follow = True
            expect_error(grpc.StatusCode.DEADLINE_EXCEEDED,
                         lambda: list(client.Watch(request, timeout=1)))
            assert released.wait(3), "handler still running"
    finally:
        server.stop(0).wait()
```

预期依次输出 `shipped`、`NOT_FOUND`、`['paid', 'shipped']`、`DEADLINE_EXCEEDED`。第一次订阅回放后正常结束；第二次等待新事件，本实验不会再发布更新。一秒后客户端的截止时间到达，服务端的终止回调唤醒等待的处理函数。最后一个断言检查它是否退出等待。若真实服务已经把工作提交给数据库或队列，还要单独处理那些工作的取消和提交语义[^cancel]。

## 何时选择其他接口

| 调用方需要什么 | 可选接口与需要承担的约定 |
| --- | --- |
| 多语言内部服务共享类型和方法，有一元或流式调用 | gRPC 使用生成代码。浏览器端若用 gRPC-Web，要确认所需的流式模式和中间层支持；它用单独的线协议适配浏览器可用的网络 API[^grpc-web]。 |
| 客户端按页面选择字段 | GraphQL 选择集能表达要取哪些字段。服务端仍须组织批量读取，并检查每个受限字段的访问权限[^graphql]。 |
| 浏览器只需从服务端接收状态变化 | SSE 的 `EventSource` 可在断线后重连，有事件 ID 时可带 `Last-Event-ID`。若要补齐历史，服务端需要保存事件并按 ID 回放[^sse]。 |
| 双方都要随时发送消息 | WebSocket 提供全双工消息通道。若要把回复与某次请求关联，或在重连后恢复会话，需要应用层约定[^ws]。 |

回到仓库大屏：拿到 `paid` 足以更新显示；要宣布这次有限回放已完整结束，还得等最终成功状态。下一篇[《API 工程（六）：版本演进、向后兼容与下线治理》](/posts/api-engineering/versioning-backward-compatibility/)继续检查另一种风险：调用成功了，旧客户端读到的金额还对吗？

[^wire-encoding]: [Protobuf Encoding](https://protobuf.dev/programming-guides/encoding/) 定义标签、线类型、varint 与 ZigZag。
[^proto3]: [Protobuf Language Guide (proto3)](https://protobuf.dev/programming-guides/proto3/) 说明未知字段、`oneof` 解析及保留字段号与名称的规则。
[^presence]: [Protobuf Field Presence](https://protobuf.dev/programming-guides/field_presence/) 对照标量的显式存在性与隐式默认值。
[^wkt]: [FieldMask](https://protobuf.dev/reference/protobuf/google.protobuf/#field-mask) 定义更新掩码，并说明省略时的演进风险。
[^core]: [gRPC Core Concepts](https://grpc.io/docs/what-is-grpc/core-concepts/) 定义四种方法、消息顺序和两端独立决定的调用结果。
[^wire]: [gRPC over HTTP/2](https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-HTTP2.md) 规定消息前缀、超时字段、最终状态、状态缺失及 Trailers-Only 响应。
[^http2]: [RFC 9113 §5.2](https://www.rfc-editor.org/rfc/rfc9113.html#section-5.2) 定义流和连接的流控；§1 说明 TCP 队头阻塞。
[^hpack]: [RFC 7541](https://www.rfc-editor.org/rfc/rfc7541.html) 定义 HPACK 头字段压缩。
[^deadline]: [gRPC Deadlines](https://grpc.io/docs/guides/deadlines/) 说明截止时间、剩余预算与传播差异。
[^cancel]: [gRPC Cancellation](https://grpc.io/docs/guides/cancellation/) 说明服务端处理取消的责任；[Python RpcContext.add_callback](https://grpc.github.io/grpc/python/grpc.html#grpc.RpcContext.add_callback) 定义终止回调及其注册结果。
[^aip193]: [Google AIP-193：Errors](https://google.aip.dev/193) 定义 Google API 丰富错误模型及其错误细节约束。
[^grfc-a6]: [gRFC A6：Client Retries](https://github.com/grpc/proposal/blob/master/A6-client-retries.md) 说明尝试次数、实现支持、调用选定和透明重试条件。
[^python]: [gRPC Python Basics](https://grpc.io/docs/languages/python/basics/) 说明代码生成与一元和流式调用。
[^grpc-web]: [gRPC-Web 协议说明](https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-WEB.md) 解释对浏览器的适配及尾部元数据的编码。
[^graphql]: [GraphQL Specification：Selection Sets](https://spec.graphql.org/September2025/#sec-Selection-Sets) 定义查询字段选择。
[^sse]: [HTML Standard：Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html) 定义事件 ID 和自动重连。
[^ws]: [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455.html) 定义 WebSocket 消息和子协议协商。
