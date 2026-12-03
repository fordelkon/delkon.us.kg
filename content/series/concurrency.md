---
tags: [concurrency]
order:
  - stage: 执行单元与调度
    members:
      - post/concurrency/parallelism-execution-units
  - stage: 共享状态、内存顺序与正确性
    members:
      - post/concurrency/locks-condvars-shared-memory-sync
      - post/concurrency/atomics-memory-model
      - post/concurrency/deadlock-livelock-correctness
  - stage: 消息流与任务生命周期
    members:
      - post/concurrency/message-passing-workers-backpressure
      - post/concurrency/async-concurrency-task-lifecycle
title: "并发编程系列"
description: "从线程交错到任务收束，用可运行的实验追踪共享状态、消息交付与取消。"
---

遇到计数少加，先从[执行与交错](/posts/concurrency/parallelism-execution-units/#数据竞争一个可以精确定义的问题)判断有无数据竞争，再到[操作的线性化点](/posts/concurrency/deadlock-livelock-correctness/#线性化点完整操作何时生效)检查一次扣款是否被拆开。遇到队列积压，可以从执行单元直接跳到第五篇的[背压与队列容量](/posts/concurrency/message-passing-workers-backpressure/#背压与队列容量)。图中箭头表示前一篇的哪个概念会在后一篇再用到。

```mermaid mobile-direction="TB" title="并发编程系列的知识依赖" description="① 的执行模型是 ② 共享状态和 ⑤ 消息协作的共同起点。③ 解释 ② 的同步顺序，④ 用 ② 的访问协议分析操作历史和等待关系。⑥ 用到 ① 的调度模型与 ⑤ 的工作交付约定。消息协作不以原子内存序为先修。"
flowchart LR
 execution["① 执行与调度"] --> locks["② 共享状态"]
 locks --> memory["③ 内存模型"]
 locks --> correctness["④ 正确性"]
 execution --> messages["⑤ 消息协作"]
 execution --> lifecycle["⑥ 任务收束"]
 messages --> lifecycle
```

Rust 示例用借用、原子操作和 Future 展示跨线程访问与任务唤醒。条件变量一节用 C++ 对照等待谓词，任务池用 Go 通道追踪任务分发和结果回收。对照教材时，OSTEP 第 26 章用共享计数器解释线程交错，第 28、30 章分别讨论互斥和条件等待，第 32 章用实际缺陷区分原子性违规、顺序违规与死锁。[OSTEP 分章目录](https://pages.cs.wisc.edu/~remzi/OSTEP/)

复现实验可直接查 [loom 模型的运行方式](/posts/concurrency/deadlock-livelock-correctness/#并发缺陷的排查)和 [Tokio 依赖配置](/posts/concurrency/async-concurrency-task-lifecycle/#综合示例失败或超时后收束任务)。
