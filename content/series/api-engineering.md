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
  - stage: 访问控制与流式调用
    members:
      - post/api-engineering/authentication-authorization-sessions
      - post/api-engineering/rpc-grpc-protobuf-http2-contracts
  - stage: 版本迁移与故障重试
    members:
      - post/api-engineering/versioning-backward-compatibility
      - post/api-engineering/reliability-idempotency-rate-limiting
---

前两章界定一次写请求的结果：创建和接纳返回不同的状态码，修改已有备注还要验证客服读到的版本。第三章把同一问题放到列表上：两次读取之间有人插单，客户端靠什么继续翻页？

续页令牌只标记读到哪里，每次取数仍要检查[调用者能否读取这张订单](/posts/api-engineering/authentication-authorization-sessions/#对象级访问控制)。持续订阅把一次读取延长成一串消息，[收到第一条更新和整个调用成功](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/#调用生命周期流与截止时间)也有不同的判据。

最后两章都从客户端验证服务承诺：升级之后，旧收银台还能否[开出相同金额的小票](/posts/api-engineering/versioning-backward-compatibility/#多版本客户端回归实验)？创建成功却丢了回执，再提交时能否[找回同一笔订单](/posts/api-engineering/reliability-idempotency-rate-limiting/#本地响应丢失和并发重试实验)？
