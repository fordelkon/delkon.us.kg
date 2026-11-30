---
title: "API 工程系列"
description: "用订单服务串起资源、契约与分页，检查访问权限、RPC 交互、兼容性以及失败重试的承诺。"
tags: [api]
order:
  - stage: 资源、契约与查询
    members:
      - post/api-engineering/boundaries-design-principles
      - post/api-engineering/contracts-schema-openapi
      - post/api-engineering/pagination-filtering-batch-queries
  - stage: 身份与调用方式
    members:
      - post/api-engineering/authentication-authorization-sessions
      - post/api-engineering/rpc-grpc-protobuf-http2-contracts
  - stage: 兼容与失败处理
    members:
      - post/api-engineering/versioning-backward-compatibility
      - post/api-engineering/reliability-idempotency-rate-limiting
---

一个订单请求怎样才算成功？前两章从状态码和条件写入读懂服务的承诺，第三章把问题扩展到多次请求：翻下一页时，即使有新订单插入，游标还能从哪里接着走？

从中间读也可以。拿着游标不等于有权查看下一页，权限判断放在[认证与授权](/posts/api-engineering/authentication-authorization-sessions/)；客户端超时也不等于服务端撤销了订单，见[幂等重试与限流](/posts/api-engineering/reliability-idempotency-rate-limiting/)。如果想知道列表查询究竟扫了多少行，再看[数据库的执行计划](/posts/database-internals/query-processing-execution/)。
