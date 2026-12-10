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

收银台发出下单请求，等了两秒就超时了。订单服务可能还没收到请求，也可能正在处理，甚至已经提交了订单。如果丢失的只是成功响应，客户端手里连订单号都没有，怎样找回已经创建的那一单？

收银台在第一次发送前选定幂等键。服务端若把订单和这个键的处理结果一起提交，下次就能按调用方和键找回原来的订单号。从下单到修改备注，客户端会用到三个标识。

| 标识 | 什么时候取得 | 下一次请求怎样用 |
| --- | --- | --- |
| 幂等键 | 收银台准备下单时 | 结果未知且仍在保留期内，用同一键重试同一次下单。 |
| 订单号 | 服务端创建订单后 | 客服用它查询订单，服务端按当前权限决定是否返回。 |
| 备注的强 `ETag` | 客服读取备注时 | 保存时用 `If-Match` 带回读到的标签，防止覆盖别人的修改。 |

[第七篇的事务时序图](/posts/api-engineering/reliability-idempotency-rate-limiting/#一次提交还是先登记在途请求)画出了回执丢失发生在哪一步。如果订单还要调用外部支付服务，本地事务只能说明订单库已经提交，扣款结果需要单独确认。

## 按问题选读

- 两名客服先后保存备注，为什么第二次会失败？先读[资源建模与 HTTP 状态](/posts/api-engineering/boundaries-design-principles/)，再看[条件写](/posts/api-engineering/contracts-schema-openapi/#条件写把版本号带到原子更新点)如何在数据库更新时核对版本。两份请求都可以符合 Schema。
- 翻到下一页时，列表和权限都变了怎么办？[键集分页](/posts/api-engineering/pagination-filtering-batch-queries/)解释下一页从哪条记录继续，[对象级访问控制](/posts/api-engineering/authentication-authorization-sessions/#访问控制三元组bolabflabopla-与游标鉴权闭环)解释这一刻调用方还能看哪些订单。
- 流里已经收到一条订单，整次调用成功了吗？[gRPC 调用生命周期](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/)区分单条消息和最终状态。[超时与幂等重试](/posts/api-engineering/reliability-idempotency-rate-limiting/)继续讨论客户端停止等待后，怎样处理结果未知的写入。
- 旧客户端能解码新响应，为什么小票金额仍然有错？用[多版本客户端回归实验](/posts/api-engineering/versioning-backward-compatibility/#实验旧收银台还能打印正确金额吗)核对旧收银台实际读到的单位和金额。

## 本地实验

要观察数据库里的行为，可以从第二、三篇开始。第二篇用 Python 标准库调用 SQLite，检查条件更新实际命中几行。第三篇直接执行 SQL，在两次翻页之间插入或移动一张订单，对照返回的编号。两篇都可以在空数据库中运行。

第一篇的 Go 示例观察补丁失败后读到的备注。第四、六、七篇的 Python 示例分别检查撤权后的读取、旧收银台打印的金额，以及重试后生成的订单数。第五篇另有可选的 [gRPC 回环实验](/posts/api-engineering/rpc-grpc-protobuf-http2-contracts/#实验二本地-grpc-一元流式not_found-与截止时间取消)，需要安装文中指定版本的运行库和代码生成工具。
