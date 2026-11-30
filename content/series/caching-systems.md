---
title: "缓存系统系列"
description: "沿商品读写追踪命中、淘汰、失效与并发回源，再看 Redis 节点、集群及线上诊断。"
tags: [caching]
order:
  - stage: 读路径与条目生命周期
    members:
      - post/caching-systems/caching-taxonomy-access-patterns
      - post/caching-systems/eviction-policies-memory-layout
  - stage: 数据更新与并发回源
    members:
      - post/caching-systems/cache-database-consistency-patterns
      - post/caching-systems/cache-failures-thundering-herd-hotkeys
  - stage: Redis 节点、集群与诊断
    members:
      - post/caching-systems/redis-internals-event-loop-persistence
      - post/caching-systems/distributed-caching-sharding-ha
      - post/caching-systems/caching-observability-benchmarking-troubleshooting
---

先追踪一个商品键：这次命中究竟省了共享缓存的往返，还是少查了一次数据库？接下来让读取请求与改价请求交错，检查一个刚填进去的值为什么已经过时。前两组讨论的机制，不要求服务使用 Redis。

如果症状是「价格不对」，先排查[失效与回填的先后顺序](/posts/caching-systems/cache-database-consistency-patterns/#删除成功之后谁又写了一次)；如果症状是「命中率不错，源站仍有尖峰」，先按键区分[同键争抢和批量失效](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#把那一秒的请求重新排开)。最后一组才引入具体的节点与集群：看懂命令在哪个节点执行后，再用[请求与源站指标](/posts/caching-systems/caching-observability-benchmarking-troubleshooting/#一次商品读取要记几本账)检验猜测。
