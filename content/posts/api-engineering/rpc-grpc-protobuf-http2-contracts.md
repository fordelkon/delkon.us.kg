---
title: "API 工程（五）：Protobuf、HTTP/2 与 gRPC 契约设计"
description: "把查询订单和订阅订单状态写成两个 RPC，沿同一次调用区分 Protobuf 消息、HTTP/2 帧与最终状态，再用截止时间让等待下一条消息的服务端退出。"
publishDate: "2027-01-05T12:00:00+08:00"
tags: ["api", "networking"]
---

仓库屏幕上有一张 42 号订单。打开页面时要查它现在的状态；留在页面上，还想看它何时发货。对数据库来说都在读订单，对客户端却是两种承诺：第一个操作交回一个结果就结束，第二个即使交回第一个结果，调用仍可能继续，甚至以错误告终。

## 资源约定与方法约定

`GET /orders/42` 把目标写在 URI 里，语义沿用 [HTTP 资源与方法的约定](/posts/api-engineering/boundaries-design-principles/#请求方法语义与状态码契约)。远程过程调用（RPC）则可以直接给动作命名：`Orders.Get` 读当前状态，`Orders.Watch` 回放已有状态，调用方也可以请求继续等待。用同一种 `Update` 类型返回 `paid` 并不意味着两个方法可以互换。`Get` 返回后就能释放这次调用的资源；`Watch` 还需要规定客户端离开、服务端出错和长时间没变化时怎么办。

选协议前，先问前端究竟要什么。如果页面偶尔刷新一次即可，普通 HTTP 查询就够了；若内部仓库屏幕要按照一致的消息类型持续接收状态变化，并且两端都能部署生成的代码，再引入流式 RPC 才有明确收益。

## Protobuf 消息与 gRPC 服务描述

下面把接口保存为 `orders.proto`。请求里的 `follow` 只用于订阅：为假时回放当前测试历史后结束；为真时回放后进入等待。本地实验用这段等待验证取消，测试期间没有新的状态发布。

```proto
syntax = "proto3";
package warehouse;

message OrderKey { string id = 1; }
message WatchRequest { string id = 1; bool follow = 2; }
message Update { string id = 1; string state = 2; }

service Orders {
  rpc Get(OrderKey) returns (Update);
  rpc Watch(WatchRequest) returns (stream Update);
}
```

`Update.state = 2` 的 `2` 是字段号，不是默认值。二进制线上格式按字段号与 wire type 标识数据；客户端通过生成的描述符把它解释成 `state`。不要把旧字段号分配给新含义。`stream` 修饰哪一边也属于契约，不能只看消息是否能解码[^proto][^core]。

| 调用形状 | 请求方向 | 响应方向 | 订单里的例子 |
| --- | --- | --- | --- |
| 一元 | 一条后关闭发送端 | 一条结果，随后最终状态 | 读取订单当前状态 |
| 服务端流 | 一条后关闭发送端 | 零到多条，随后最终状态 | 订阅状态变化 |
| 客户端流 | 多条，客户端结束发送 | 服务端汇总后回复一次 | 上传一批盘点行，取得汇总结果 |
| 双向流 | 客户端独立发送并可半关闭 | 服务端也独立发送，最后结束调用 | 扫码与仓库回执不必一问一答 |

同一次 RPC 内，每个方向的消息各自有序；双向流的两侧不共用一条全局序列。断线再订阅是新的调用，若必须从断点接上，要另定事件编号、保留窗口以及重复事件的处理方式[^core]。

## 调用生命周期、流与截止时间

按 gRPC over HTTP/2 的映射看，一次 `Watch` 占一个 HTTP/2 流。请求头带路径 `/warehouse.Orders/Watch`、内容类型和本次调用的元数据；可选的 `grpc-timeout` 表达时间预算。每条消息有一个压缩标记和四字节长度前缀，然后才是消息字节。一次 `DATA` 帧不等于一条消息：一个消息可以跨帧，一帧也可以装进多条消息的字节。分帧与多路复用由 [HTTP/2](/posts/networking/http-evolution-tls-handshake-https/#http11-到-http3-的连接与复用) 处理，消息边界由这层长度前缀恢复[^wire]。

| 方向 | HEADERS | DATA 中的消息字节 | 如何结束 |
| --- | --- | --- | --- |
| 客户端 → 服务端 | 方法、路径与调用元数据 | 一条带前缀的 `WatchRequest` | 最后一个请求 DATA 帧设置 `END_STREAM` |
| 服务端 → 客户端 | 响应元数据 | 本例为两条带前缀的 `Update` | 尾部 HEADERS 携带 `grpc-status` 并设置 `END_STREAM` |

正常完成时尾部状态为 `grpc-status: 0`。服务端也可能发了 `paid` 后就失败；读到 `paid` 或底层 HTTP `200` 都不能证明整个订阅成功。立即失败还可能只有包含状态的头部。远端未能交付尾部状态时，客户端也可能在本地生成终止状态[^wire]。

**截止时间**（deadline）给整次调用划定最晚结束时间，不是每来一条消息就重新计时。客户端超时后看到 `DEADLINE_EXCEEDED`；服务端能获知调用已终止，却不会因此自动回滚已提交的动作或强杀正在工作的线程。若还要查下游，要传递剩余预算而不是原始预算，并在等待、分批工作之间响应取消[^deadline][^cancel]。

## 本地一元和流式调用实验

选择 Python 3.12、`grpcio==1.76.0` 和同版 `grpcio-tools`。在独立环境中生成消息类与服务桩，后面的程序以回环连接让真实客户端调用真实服务，不依赖外部订单系统[^python]。

```bash
python -m pip install grpcio==1.76.0 grpcio-tools==1.76.0
python -m grpc_tools.protoc -I. --python_out=. --grpc_python_out=. orders.proto
python watch_orders.py
```

把下列程序与生成的两个模块放在同一目录，命名为 `watch_orders.py`。测试数据仅有 42 号订单；两条历史已确定，不靠两个线程碰巧睡够某个时长来决定发送顺序。无限等待的分支改用可被取消唤醒的 `Event`，另一个事件 `released` 专门观察处理函数确实退出。

```python
from concurrent import futures
from threading import Event
import grpc
import orders_pb2 as pb
import orders_pb2_grpc as rpc

released = Event()
history = {"42": ["paid", "shipped"]}

def states(key, ctx):
    if key not in history:
        ctx.abort(grpc.StatusCode.NOT_FOUND, "order not found")
    return history[key]

class Orders(rpc.OrdersServicer):
    def Get(self, req, ctx):
        return pb.Update(id=req.id, state=states(req.id, ctx)[-1])

    def Watch(self, req, ctx):
        for state in states(req.id, ctx):
            yield pb.Update(id=req.id, state=state)
        if req.follow:
            stop = Event()
            try:
                if ctx.add_callback(stop.set):
                    stop.wait(5)  # Local cap, longer than the client's deadline.
            finally:
                released.set()

server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
rpc.add_OrdersServicer_to_server(Orders(), server)
port = server.add_insecure_port("127.0.0.1:0")
server.start()
try:
    with grpc.insecure_channel(f"127.0.0.1:{port}") as channel:
        stub = rpc.OrdersStub(channel)
        one = stub.Get(pb.OrderKey(id="42"), timeout=3)
        assert isinstance(one, pb.Update) and one.state == "shipped"
        print("Get", one.state)
        batch = list(stub.Watch(pb.WatchRequest(id="42"), timeout=3))
        assert all(isinstance(x, pb.Update) for x in batch)
        assert [x.state for x in batch] == ["paid", "shipped"]
        print("Watch", [x.state for x in batch])
        try:
            list(stub.Watch(pb.WatchRequest(id="42", follow=True), timeout=1))
        except grpc.RpcError as exc:
            assert exc.code() == grpc.StatusCode.DEADLINE_EXCEEDED
            assert released.wait(2)
            print(exc.code().name, "handler released")
        else:
            raise AssertionError("subscription unexpectedly completed")
finally:
    server.stop(0).wait()
```

生成服务桩并通过回环地址运行示例后，预期输出如下。

```text
Get shipped
Watch ['paid', 'shipped']
DEADLINE_EXCEEDED handler released
```

第二行是一次正常结束的有限历史回放，第三行才是订阅超时。断言等的是服务端退出信号，不只是客户端抛出异常。这里没有另一个下游服务，所以没有演示跨服务自动传递 deadline；也没有证明断线后的事件能重放。示例的明文通道仅监听回环地址，不能作为生产身份验证方案。

## GraphQL、SSE 与 WebSocket 的接口取舍

让浏览器显示这张订单，还有几种不同的选择。判断依据不是哪一种更新，而是哪个缺口确实需要填：

- 订单页要金额、仓库页只要状态：GraphQL 用 Schema 给对象和字段定型，客户端通过选择集决定取回哪些字段。少回传字段不等于少查数据库；解析器的批量读取、授权与查询成本仍由服务实现。普通查询也不会因为选了 `state` 就自动订阅它[^graphql]。
- 浏览器只需接收单向更新：服务端发送事件（SSE）用 `text/event-stream` 连续发送文本事件。连接重建时，`EventSource` 可带上先前事件的 `Last-Event-ID`；服务端若既不保存历史、也不识别这个编号，自动重连仍可能漏掉发货事件[^sse]。
- 扫码枪和调度台都要随时主动发消息：WebSocket 提供一条可双向收发消息的连接。哪一条是请求的回执、超时后能否重发、恢复游标放在哪里，都得由应用子协议规定；升级握手成功并没有规定这些语义[^ws]。

[^proto]: [Protobuf proto3 guide](https://protobuf.dev/programming-guides/proto3/) 说明字段号、消息类型与生成代码。
[^core]: [gRPC 核心概念](https://grpc.io/docs/what-is-grpc/core-concepts/) 定义四种 RPC 及单次流的消息顺序。
[^wire]: [gRPC over HTTP/2 协议](https://grpc.github.io/grpc/core/md_doc__p_r_o_t_o_c_o_l-_h_t_t_p2.html) 规定消息前缀、元数据和尾部状态，与 DATA 分帧边界无关。
[^deadline]: [gRPC deadlines](https://grpc.io/docs/guides/deadlines/) 说明显式截止时间、超时与预算传播。
[^cancel]: [gRPC Python 服务端取消示例](https://github.com/grpc/grpc/tree/master/examples/python/cancellation) 解释用终止回调通知应用线程停止工作的原因。
[^graphql]: [GraphQL 规范：Selection Sets](https://spec.graphql.org/October2021/#sec-Selection-Sets) 定义字段选择与响应形状。
[^sse]: [HTML 标准：Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html) 定义事件流、重连与 Last-Event-ID。
[^ws]: [RFC 6455 §§1.9、5](https://www.rfc-editor.org/rfc/rfc6455.html#section-1.9) 说明子协议与 WebSocket 消息传输。
[^python]: [gRPC Python basics](https://grpc.io/docs/languages/python/basics/) 说明消息与桩的生成、服务注册和流式调用。
