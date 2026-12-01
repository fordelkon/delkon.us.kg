---
title: "API 工程（五）：Protobuf、HTTP/2 与 gRPC 契约设计"
description: "用仓库的订单查询与订阅说明 Protobuf 编码、HTTP/2 流控和 gRPC 的截止时间、错误与重试。"
publishDate: "2027-01-05T12:00:00+08:00"
tags: ["api", "networking"]
---

调度台打开订单 `ord_1001`，一次查询就能拿到当前状态。仓库大屏却需要先显示 `paid`，等发货后再收到 `shipped`。同一张订单需要两种调用方式。

[第四篇的 BFF 与 mTLS](/posts/api-engineering/authentication-authorization-sessions/#服务间认证衔接mtls-与-dpop)说明了工作台怎样进入内部服务。这里让调用方分别发起一次查询和一次订阅，跟踪 Protobuf 消息怎样经过 HTTP/2，以及订阅何时成功结束、超时或失败。

## Protobuf 线格式与契约演进基础

`Watch` 回放已有状态。`follow` 为真时，回放结束后继续等待。本地实验用这段等待验证取消，测试期间没有新的状态发布。

下面是一个面向仓库子系统的 `orders.proto` 契约，沿用全系列的字符串公开编号（如 `"ord_1001"`）与整数分金额 `total_cents`：

```proto
syntax = "proto3";
package warehouse.v1;

import "google/protobuf/field_mask.proto";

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

message PatchOrderRequest {
  OrderUpdate order = 1;
  google.protobuf.FieldMask update_mask = 2;
}

service Orders {
  rpc Get(OrderKey) returns (OrderUpdate);
  rpc Watch(WatchRequest) returns (stream OrderUpdate);
}
```

### 线格式：Tag、Varint、ZigZag 与未知字段保留

Protobuf 二进制线上不传字段名，每条记录由一个变长整数 **Tag** 开头，计算公式为 `tag = (field_number << 3) | wire_type`——低 3 位存放线类型，右移 3 位还原字段号[^wire-encoding]：

| Wire Type | 名称 | 适用类型 | 编码方式 |
| :--- | :--- | :--- | :--- |
| `0` | `VARINT` | `int32`、`int64`、`uint32`、`uint64`、`sint32`、`sint64`、`bool`、`enum` | Base 128 变长编码（每字节最高位为延续位，低 7 位小端排列），占 1–10 字节[^wire-encoding] |
| `1` | `I64` | `fixed64`、`sfixed64`、`double` | 固定 8 字节小端序 |
| `2` | `LEN` | `string`、`bytes`、嵌套消息、packed 重复字段 | Varint 长度前缀 + 原始字节负载 |
| `5` | `I32` | `fixed32`、`sfixed32`、`float` | 固定 4 字节小端序（`3`/`4` 对应已废弃的 Group） |

两个常被忽视的线编码细节直接影响带宽与兼容性：

1. **ZigZag 编码**把小负数映射为较小的无符号整数。普通 `int32` 的 `-1` 会符号扩展到 64 位再编码，Varint 要用 10 字节。`sint32` 用 `(n << 1) ^ (n >> 31)` 将它映射为 `1`，只需 1 字节。`sint64` 的右移量为 63 位。库存增减量或退款差额常有负数，定义新字段时可选这两种类型[^wire-encoding]。
2. **未知字段**（unknown fields）可以在二进制中保留。旧解析器根据 Tag 的线类型跳过不认识的字段，重新序列化时仍可以带上原值[^proto3]。[第六篇的 ProtoJSON 对照](/posts/api-engineering/versioning-backward-compatibility/#二进制线格式-vs-protojson-兼容性对照)说明了转为 JSON 时会丢失哪些保证。

### `optional`、`oneof`、`FieldMask` 与 `reserved`

- **显式字段存在性**（explicit presence）让应用区分「明确把 `note` 清空」和「没有传 `note`」。在 proto3 可以用 `optional` 声明。在 Protobuf Editions 中，标量默认采用显式存在性。已有普通标量不能直接换成 `StringValue` 包装消息，因为线格式会变化[^presence]。
- `oneof`：多个互斥分支在线上共享普通字段编码，若同一流里意外出现多个成员则按「Last One Wins」保留最后一个；注意切勿把已有字段移入或移出 `oneof`，否则会破坏生成代码的源码兼容性[^proto3]。
- `google.protobuf.FieldMask` 用字段路径列出要更新的位置，可用来表达[局部更新](/posts/api-engineering/boundaries-design-principles/#merge-patch-与-json-patch以及-patch-原子性)。如果接口在未提供掩码时更新全部字段，旧客户端可能把它不认识的新字段重置为默认值。接口也可以要求调用方显式提供掩码[^wkt]。
- 删除字段时，用 `reserved` 保留旧字段号和字段名。字段号防止旧字节被按新字段解读，字段名关系到文本格式和 ProtoJSON。编号和名称应写在两条 `reserved` 语句里[^proto3]。

<span id="调用生命周期流与截止时间"></span>

## gRPC over HTTP/2：帧结构、流控与队头阻塞

gRPC 将一次 RPC 映射到一条 HTTP/2 流。请求和响应各自可以只有一条消息，也可以是消息流，因此形成一元、服务端流、客户端流和双向流四种组合[^core]。

每条消息前有 **5 字节长度前缀**。第一字节是压缩标志，后四字节是大端序的无符号消息长度。标志为 `1` 时，按 `grpc-encoding` 解压这一条消息。HTTP/2 `DATA` 帧承载这些字节，一帧可包含多条消息，一条消息也能跨帧[^wire]。

```mermaid title="gRPC 服务端流在 HTTP/2 帧上的完整生命周期" description="客户端在 HEADERS 中携带路径、HPACK 压缩头与 grpc-timeout，经 5 字节长度前缀 DATA 帧发送请求；服务端受 WINDOW_UPDATE 流控约束推送多条 Update，最后在带 END_STREAM 的尾部 HEADERS 中发送 grpc-status。"
sequenceDiagram
 participant C as 仓库客户端
 participant S as Orders gRPC 服务
 C->>S: HEADERS (:path /warehouse.v1.Orders/Watch, grpc-timeout: 3S, HPACK)
 C->>S: DATA [1B flag=0 | 4B len | WatchRequest] + END_STREAM
 S-->>C: HEADERS (:status 200, content-type: application/grpc)
 S-->>C: DATA [1B flag=0 | 4B len | Update(paid)]
 C->>S: WINDOW_UPDATE (流级/连接级信用补充，仅计 DATA 负载)
 S-->>C: DATA [1B flag=0 | 4B len | Update(shipped)]
 S-->>C: Trailers HEADERS (grpc-status: 0, grpc-message: "") + END_STREAM
```

上图所示的 HEADERS、DATA 与结束信号可以分开观察。

- HPACK 压缩头字段。静态表有 61 项，动态表默认容量为 4,096 字节。发送方可用 `Never Indexed` 表示敏感头字段不应进入动态表[^hpack]。
- `WINDOW_UPDATE` 补充发送窗口。每条流和整条连接的初始窗口都是 65,535 字节。只有 `DATA` 帧的负载消耗额度。接收方可以暂缓补充，向发送方施加背压[^http2]。
- 服务端在发送初始响应头之前便发现订单不存在时，可用 `Trailers-Only` 在一组头字段中直接给出 `grpc-status` 并结束流[^wire]。

多条 HTTP/2 流仍共享 TCP 的有序字节流。如果某段 TCP 数据丢失，后续数据即使已到达，也要等缺失数据补齐后才能交付。这同样会拖住连接上的其他 RPC[^http2]。

| 方向 | HEADERS | DATA 中的消息字节 | 如何结束 |
| --- | --- | --- | --- |
| 客户端 → 服务端 | 方法、路径与调用元数据 | 一条带前缀的 `WatchRequest` | 最后一个请求 DATA 帧设置 `END_STREAM` |
| 服务端 → 客户端 | 响应元数据 | 本例为两条带前缀的 `Update` | 尾部 HEADERS 携带 `grpc-status` 并设置 `END_STREAM` |

## 截止时间传播、`google.rpc.Status` 与重试/对冲边界

1. **截止时间**（deadline）约束整次 RPC，包括服务端流的所有消息。在线上，`grpc-timeout` 传递剩余时间，例如 `3S` 或 `500m`[^wire][^deadline]。服务 A 调用服务 B 时应沿用剩余预算，并在收到取消后停止尚在执行的工作[^cancel]。
2. 客户端先读 `grpc-status`。例如订单不存在用 `NOT_FOUND`，超过截止时间用 `DEADLINE_EXCEEDED`。需要结构化细节时，`google.rpc.Status` 的 `details` 可承载 `ErrorInfo`、`BadRequest` 或 `RetryInfo`。Google AIP-193 要求遵循该规范的 API 在错误中带上 `ErrorInfo`[^aip193]。
3. **重试**（retry）在收到可重试错误后再发，**对冲**（hedging）可以在前一个尝试仍未结束时发出副本。按 gRFC A6，每个方法只能选择其中一种策略。默认客户端上限为 5 次尝试，包含首次调用。收到初始响应头，或重试缓冲超出上限时，客户端会选定当前尝试，停止发起新尝试[^grfc-a6]。

若调用尚未到达服务端应用逻辑，gRPC 库可以做**透明重试**（transparent retry）。例如收到 `REFUSED_STREAM`，或 `GOAWAY` 报告的最后流编号小于当前流编号，库可以判定这个条件[^grfc-a6]。

:::caution[gRPC 重试与对冲不自带幂等保证]
gRFC A6 由服务所有者判断哪些调用可安全重复执行。对冲会让多个副本同时在途，适合先用于无副作用的只读方法。若写请求需要跨网络重试，要让服务端识别同一笔写入意图，见[第七篇的幂等键](/posts/api-engineering/reliability-idempotency-rate-limiting/)。
:::

## 实验一：Protobuf 线编码、ZigZag 与 5 字节 gRPC 帧（零依赖可运行）

下面的脚本用 Python 3.9 及以上版本的标准库编码和解析一条订单消息。它先对比 `int32(-1)` 和 `sint32(-1)` 的字节数，再把订单编号和金额装进带长度前缀的 gRPC 消息。旧解析器跳过 `#99` 后，检查其原始字节还在。

保存为 `proto_wire_lab.py`，运行 `python3 proto_wire_lab.py`（实测于 Python 3.14.0 / Python 3.9.6）：

```python title="proto_wire_lab.py"
import struct


def encode_varint(n: int) -> bytes:
    out = bytearray()
    while True:
        byte = n & 0x7F
        n >>= 7
        if n:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def decode_varint(buf: bytes, pos: int):
    result, shift = 0, 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7


def zigzag_encode_32(n: int) -> int:
    return ((n << 1) ^ (n >> 31)) & 0xFFFFFFFF


def encode_tag(field_number: int, wire_type: int) -> bytes:
    return encode_varint((field_number << 3) | wire_type)


# 1. Negative int32 (64-bit two's complement -> 10 bytes) vs ZigZag sint32 (-1 -> 1 byte)
int32_neg1 = encode_varint(-1 & 0xFFFFFFFFFFFFFFFF)
sint32_neg1 = encode_varint(zigzag_encode_32(-1))
print(f"int32(-1): {len(int32_neg1)} bytes | sint32(-1) ZigZag: {len(sint32_neg1)} byte (hex={sint32_neg1.hex()})")

# 2. Encode OrderUpdate(id="ord_1001" [#1 LEN], total_cents=59800 [#3 VARINT], unknown #99 LEN="v2-meta")
msg = (
    encode_tag(1, 2) + encode_varint(8) + b"ord_1001"
    + encode_tag(3, 0) + encode_varint(59800)
    + encode_tag(99, 2) + encode_varint(7) + b"v2-meta"
)

# 3. Wrap into a 5-byte gRPC Length-Prefixed-Message (flag=0, big-endian uint32 length)
grpc_frame = struct.pack(">BI", 0, len(msg)) + msg
flag, frame_len = struct.unpack(">BI", grpc_frame[:5])
payload = grpc_frame[5 : 5 + frame_len]
assert flag == 0 and len(payload) == len(msg)

# 4. Old parser decodes known fields (#1, #3) and preserves unknown field (#99) verbatim
pos = 0
known = {}
unknown_raw = bytearray()
while pos < len(payload):
    start = pos
    tag, pos = decode_varint(payload, pos)
    fno, wtype = tag >> 3, tag & 0x07
    if wtype == 0:
        val, pos = decode_varint(payload, pos)
    elif wtype == 2:
        length, pos = decode_varint(payload, pos)
        val = payload[pos : pos + length]
        pos += length
    else:
        raise ValueError(f"unsupported wire type {wtype}")
    if fno == 1:
        known["id"] = val.decode("utf-8")
    elif fno == 3:
        known["total_cents"] = val
    else:
        unknown_raw.extend(payload[start:pos])

print("grpc_frame_bytes:", len(grpc_frame), "payload_bytes:", frame_len)
print("decoded known:", known, "preserved_unknown_bytes:", len(unknown_raw))
```

实测输出如下：

```text
int32(-1): 10 bytes | sint32(-1) ZigZag: 1 byte (hex=01)
grpc_frame_bytes: 29 payload_bytes: 24
decoded known: {'id': 'ord_1001', 'total_cents': 59800} preserved_unknown_bytes: 10
```

## 实验二：本地 gRPC 一元、流式、`NOT_FOUND` 与截止时间取消

在独立虚拟环境中装好 `grpcio==1.76.0` 与 `grpcio-tools==1.76.0`，用上面的 `orders.proto` 生成桩代码[^python]。回环实验分别调用已有订单、缺失订单和历史订阅。最后一次订阅等待超时，观察客户端收到 `DEADLINE_EXCEEDED` 后，服务端能否退出等待。

```bash
python3 -m pip install grpcio==1.76.0 grpcio-tools==1.76.0
python3 -m grpc_tools.protoc -I. --python_out=. --grpc_python_out=. orders.proto
python3 watch_orders.py
```

```python title="watch_orders.py"
from concurrent import futures
from threading import Event
import grpc
import orders_pb2 as pb
import orders_pb2_grpc as rpc

released = Event()
history = {"ord_1001": [("paid", 59800), ("shipped", 59800)]}


def lookup(order_id, ctx):
    if order_id not in history:
        ctx.abort(grpc.StatusCode.NOT_FOUND, f"order {order_id} not found")
    return history[order_id]


class Orders(rpc.OrdersServicer):
    def Get(self, req, ctx):
        state, cents = lookup(req.id, ctx)[-1]
        return pb.OrderUpdate(id=req.id, state=state, total_cents=cents)

    def Watch(self, req, ctx):
        for state, cents in lookup(req.id, ctx):
            yield pb.OrderUpdate(id=req.id, state=state, total_cents=cents)
        if req.follow:
            stop = Event()
            try:
                if ctx.add_callback(stop.set):
                    stop.wait(5)
            finally:
                released.set()


server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
rpc.add_OrdersServicer_to_server(Orders(), server)
port = server.add_insecure_port("127.0.0.1:0")
server.start()
try:
    with grpc.insecure_channel(f"127.0.0.1:{port}") as ch:
        stub = rpc.OrdersStub(ch)
        one = stub.Get(pb.OrderKey(id="ord_1001"), timeout=3)
        print("Get:", one.id, one.state, one.total_cents)

        try:
            stub.Get(pb.OrderKey(id="ord_9999"), timeout=3)
        except grpc.RpcError as exc:
            assert exc.code() == grpc.StatusCode.NOT_FOUND
            print("Missing:", exc.code().name)

        batch = list(stub.Watch(pb.WatchRequest(id="ord_1001"), timeout=3))
        print("Watch:", [x.state for x in batch])

        try:
            list(stub.Watch(pb.WatchRequest(id="ord_1001", follow=True), timeout=1))
        except grpc.RpcError as exc:
            assert exc.code() == grpc.StatusCode.DEADLINE_EXCEEDED
            assert released.wait(2)
            print("Timeout:", exc.code().name, "handler released")
finally:
    server.stop(0).wait()
```

安装 `grpcio==1.76.0` 后预期输出：

```text
Get: ord_1001 shipped 59800
Missing: NOT_FOUND
Watch: ['paid', 'shipped']
Timeout: DEADLINE_EXCEEDED handler released
```

## 选型边界：gRPC、GraphQL、SSE 与 WebSocket

选择协议时，可以先问客户端要几次响应、是否需要双向发送，以及哪些约定要由工具生成与检查。

| 协议 / 范式 | 核心通信模型 | 强契约与生态优势 | 典型盲区与工程代价 |
| :--- | :--- | :--- | :--- |
| gRPC over HTTP/2 | 四种流形（一元/单向流/双向流） | 二进制紧凑、强类型 IDL、原生截止时间与流控，适合内部微服务互联 | 浏览器原生不支持 HTTP/2 Trailers，需经 BFF 或 gRPC-Web 代理 |
| **GraphQL** | 客户端自定义选择集的图查询 | 解决多端字段裁剪与聚合（订单页要金额、大屏只要状态）[^graphql] | 少回传字段不等于少查库，须独立防 N+1（DataLoader）、查询深度爆炸与字段级授权 |
| **SSE**（Server-Sent Events） | HTTP 文本单向推送（`text/event-stream`） | 浏览器原生 `EventSource` 自动重连并携带 `Last-Event-ID`，穿透代理容易[^sse] | 仅支持服务端到客户端单向文本流，服务端不存历史日志时重连仍会丢事件 |
| **WebSocket** | 升级后的全双工消息帧（RFC 6455） | 双向低延迟交互（如扫码枪与调度台实时互发）[^ws] | 握手成功不提供请求-响应关联、超时、重试或断点续传，须自建应用子协议 |

## 总结

调度台的一元查询返回一条消息后结束。大屏订阅在同一条流里陆续收到状态更新，结束时仍需判断最终的 `grpc-status`。如果要改变消息字段，还要同时考虑已经部署的客户端。下一篇[《API 工程（六）：版本演进、向后兼容与下线治理》](/posts/api-engineering/versioning-backward-compatibility/)从金额字段出发检查这种演进。

## 延伸阅读

- [Protocol Buffers Encoding Guide](https://protobuf.dev/programming-guides/encoding/) 与 [Implicit Presence Design Decision](https://protobuf.dev/design-decisions/implicit-presence/)——深入理解线格式字节布局与 Protobuf Editions 演进。
- [gRPC over HTTP/2 Protocol Specification](https://grpc.github.io/grpc/core/md_doc__p_r_o_t_o_c_o_l-_h_t_t_p2.html) 与 [gRFC A6: Client Retries](https://github.com/grpc/proposal/blob/master/A6-client-retries.md)——核查帧格式、Trailers-Only、重试与对冲边界。
- Martin Kleppmann，《*Designing Data-Intensive Applications*》（第 1 版第 4 章，*Encoding and Evolution*）——从数据流视角比较 JSON、Protobuf 与 Avro 的模式演进。

[^wire-encoding]: [Protobuf Encoding](https://protobuf.dev/programming-guides/encoding/) 定义 `tag = (field_number << 3) | wire_type`、6 种 wire type、Base 128 Varint 以及 `int32` 负数 10 字节与 `sint32` ZigZag 编码差异。
[^proto3]: [Protobuf Language Guide (proto3)](https://protobuf.dev/programming-guides/proto3/) 说明未知字段保留、`oneof`（Last One Wins）与 `reserved` 字段号/字段名规则。
[^presence]: [Protobuf Design Decisions: Implicit Presence](https://protobuf.dev/design-decisions/implicit-presence/) 说明 Protobuf Editions 恢复默认 `EXPLICIT` 存在性以及 `Wrappers` 的额外开销与线级不兼容问题。
[^wkt]: [Protobuf Well-Known Types](https://protobuf.dev/reference/protobuf/google.protobuf/) 定义 `google.protobuf.FieldMask` 用于投影与部分更新。
[^core]: [gRPC Core Concepts](https://grpc.io/docs/what-is-grpc/core-concepts/) 定义四种 RPC 形状与单流内顺序保证。
[^wire]: [gRPC over HTTP/2 (`PROTOCOL-HTTP2.md`)](https://grpc.github.io/grpc/core/md_doc__p_r_o_t_o_c_o_l-_h_t_t_p2.html) 规定 5 字节 `Length-Prefixed-Message`、`grpc-timeout`、`grpc-status`、`grpc-message` 与 `Trailers-Only` 响应。
[^http2]: [RFC 9113 §1, §5.2, §6.9](https://www.rfc-editor.org/rfc/rfc9113.html) 定义 HTTP/2 流级与连接级 `WINDOW_UPDATE` 流控（仅计 `DATA` 负载）并明确 HTTP/2 未解决 TCP 队头阻塞。
[^hpack]: [RFC 7541 §2.3, §4.1, §6.2.3](https://httpwg.org/specs/rfc7541.html) 定义 HPACK 静态表、动态表与防长度探测的 `Never Indexed` 机制。
[^deadline]: [gRPC Deadlines](https://grpc.io/docs/guides/deadlines/) 说明显式截止时间与剩余预算传播。
[^cancel]: [gRPC Python Cancellation Example](https://github.com/grpc/grpc/tree/master/examples/python/cancellation) 说明服务端通过回调响应取消以释放线程。
[^aip193]: [Google AIP-193: Errors](https://google.aip.dev/193) 与 [`google/rpc/error_details.proto`](https://github.com/googleapis/googleapis/blob/master/google/rpc/error_details.proto) 定义 `google.rpc.Status`、必需的 `ErrorInfo` 及 `BadRequest`/`RetryInfo`。
[^grfc-a6]: [gRFC A6: Client Retries](https://github.com/grpc/proposal/blob/master/A6-client-retries.md) 规范 `retryPolicy`、`hedgingPolicy`、committed RPC 状态与透明重试边界。
[^graphql]: [GraphQL Specification: Selection Sets](https://spec.graphql.org/October2021/#sec-Selection-Sets) 定义字段选择与查询形态。
[^sse]: [HTML Standard: Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) 定义 `text/event-stream` 与 `Last-Event-ID`。
[^ws]: [RFC 6455 §1.9, §5](https://www.rfc-editor.org/rfc/rfc6455.html#section-1.9) 定义 WebSocket 子协议协商与全双工帧传输。
[^python]: [gRPC Python Basics](https://grpc.io/docs/languages/python/basics/) 说明桩代码生成与服务端流调用。
