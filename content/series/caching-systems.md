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

同一件商品刚改完价，缓存也删了，为什么详情页又读到了旧价格？先从[失效与回填的先后顺序](/posts/caching-systems/cache-database-consistency-patterns/#旁路缓存的失效竞态与延迟双删)看一条旧读怎样赶在删键后回填。如果问题出在大批请求同时未命中，读[同键在途加载](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#合并同键在途加载singleflight-与取消隔离)，检查数据库究竟收到几次加载请求。

```mermaid mobile-direction="TB" title="缓存系统系列的知识依赖" description="箭头从先介绍的机制指向会使用它的篇章。两级命中口径和条目生命周期是读写分析的基础。第六篇把单节点机制扩展到集群，第七篇结合回源与路由证据做诊断。"
flowchart LR
  read["① 两级缓存"] --> eviction["② 淘汰与准入"]
  read --> invalidation["③ 失效与回填"]
  eviction --> coalescing["④ 并发回源"]
  invalidation --> coalescing
  eviction --> redis["⑤ Redis 单节点"]
  invalidation --> redis
  redis --> cluster["⑥ 分片与高可用"]
  coalescing --> cluster
  coalescing --> metrics["⑦ 压测与诊断"]
  cluster --> metrics
  class read,eviction resource
  class invalidation,coalescing state
  class redis,cluster,metrics result
```

命中率很高但请求仍慢时，从[请求账本与直方图](/posts/caching-systems/caching-observability-benchmarking-troubleshooting/#全链路观测口径请求账本条件命中与直方图)开始，对齐应用、缓存和源站的统计口径。若长延迟只出现在扩容期间，可回查[迁槽时的 MOVED 与 ASK](/posts/caching-systems/distributed-caching-sharding-ha/#在线扩缩容与六节点实验分清-moved-与-ask)。

## 本地实验

先用 Python 重放[固定的商品读取序列](/posts/caching-systems/caching-observability-benchmarking-troubleshooting/#实验固定访问轨迹隔离工作集容量)，只改缓存容量，看查库次数怎样变化。第三篇用[两条读写顺序](/posts/caching-systems/cache-database-consistency-patterns/#代次拦截旧请求水位拦截旧数据)复演旧价回填；第四篇用 [Go 的 `singleflight`](/posts/caching-systems/cache-failures-thundering-herd-hotkeys/#合并同键在途加载singleflight-与取消隔离)演示两个请求共享一次仍在执行的查询。涉及对象编码、持久化和[六节点迁槽](/posts/caching-systems/distributed-caching-sharding-ha/#在线扩缩容与六节点实验分清-moved-与-ask)的实验以 Redis Open Source 7.2.4 为基准，在独立测试实例上运行。

## 延伸阅读

- 从时间与空间局部性理解工作集，可读《Computer Systems: A Programmer's Perspective》第 6 章，再用《Computer Architecture: A Quantitative Approach》附录 B 对照命中率、缺失代价与 3C 缺失模型。[CS:APP 课程主页](https://csapp.cs.cmu.edu/)
- 用固定引用串比较替换策略，可读《Operating Systems: Three Easy Pieces》第 21 至 22 章。频次准入与单队列淘汰可对照两篇论文。[OSTEP 教材](https://pages.cs.wisc.edu/~remzi/OSTEP/) · [TinyLFU](https://arxiv.org/abs/1512.00727) · [SIEVE](https://www.usenix.org/conference/nsdi24/presentation/zhang-yazhuo)
- 从租约和复制进度理解旧读，可读 Facebook 的 Memcache 论文，以及《Designing Data-Intensive Applications》第一版第 5、11 章。[Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf) · [DDIA 书籍主页](https://dataintensive.net/)
- 查阅 Redis 的内存、淘汰和延迟诊断细节，可从相应命令或配置项入手。[Redis 官方文档](https://redis.io/docs/latest/)
