---
title: "API 工程系列"
description: "沿订单接口追踪资源、契约与分页，理解授权、gRPC 调用、版本兼容和失败重试。"
tags: [api]
order:
  - stage: 资源、契约与查询
    members:
      - post/api-engineering/boundaries-design-principles
      - post/api-engineering/contracts-schema-openapi
      - post/api-engineering/pagination-filtering-batch-queries
  - stage: 访问控制与流式调用
    members:
      - post/api-engineering/authentication-authorization-sessions
      - post/api-engineering/rpc-grpc-protobuf-http2-contracts
  - stage: 版本迁移与故障重试
    members:
      - post/api-engineering/versioning-backward-compatibility
      - post/api-engineering/reliability-idempotency-rate-limiting
---

下单请求超时后，客户端能原样重发吗？先看[资源与状态语义](/posts/api-engineering/boundaries-design-principles/)中服务端何时承诺操作完成，再读[超时与幂等重试](/posts/api-engineering/reliability-idempotency-rate-limiting/)中服务如何识别上一次写入。各篇用同一套订单接口，公开编号用 `ord_1001` 这样的字符串，金额用 `total_cents` 记录整数分。

```mermaid mobile-direction="TB" title="API 工程系列的知识依赖" description="箭头从先介绍的机制指向会使用它的篇章。第二篇的条件写是版本演进和写入重试的基础。第三篇的游标绑定要和第四篇的每次访问授权一起使用。第五篇的截止时间也用于第七篇的超时预算。"
flowchart LR
  resources["① 资源与状态"] --> contracts["② 契约与条件写"]
  resources --> pagination["③ 分页与批处理"]
  pagination --> auth["④ 身份与权限"]
  auth --> rpc["⑤ gRPC 契约"]
  contracts --> versioning["⑥ 兼容与下线"]
  rpc --> versioning
  contracts --> retry["⑦ 重试与限流"]
  rpc --> retry
  class resources,contracts,pagination resource
  class auth,rpc state
  class versioning,retry result
```

列表翻页时遇到重复或漏项，可从[游标分页](/posts/api-engineering/pagination-filtering-batch-queries/)追踪排序与边界，再查[数据库执行计划](/posts/database-internals/query-processing-execution/)实际读了多少数据。需要判断旧客户端能否读取新响应时，用[收银台回归实验](/posts/api-engineering/versioning-backward-compatibility/#多版本客户端回归实验)核对最终金额。续页也要[重查订单权限](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)，流式调用则要等[最终状态](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/#调用生命周期流与截止时间)才能确认成功。

## 本地实验

第一篇用 Go 1.22 或更新版本的 `net/http` 和 `httptest`。第二篇用 Node.js 的 `node:assert/strict` 验证条件写。其余各篇的基础实验使用 Python 3.9 或更新版本的标准库。第五篇还有一个可选的 [gRPC 回环实验](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/#实验二本地-grpc-一元流式not_found-与截止时间取消)，需要安装 `grpcio` 和 `grpcio-tools`，版本都固定为 1.76.0。

想沿调用继续追踪底层传输或写入的并发顺序，可以读[一次 HTTPS 访问](/posts/networking/http-evolution-tls-handshake-https/)和[并发正确性](/posts/concurrency/deadlock-livelock-correctness/)。
