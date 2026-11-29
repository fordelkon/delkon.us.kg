---
tags: [concurrency]
order:
  - stage: 执行起点
    members:
      - post/concurrency/parallelism-execution-units
  - stage: 共享状态
    members:
      - post/concurrency/locks-condvars-shared-memory-sync
      - post/concurrency/atomics-memory-model
      - post/concurrency/deadlock-livelock-correctness
  - stage: 任务协作
    members:
      - post/concurrency/message-passing-workers-backpressure
      - post/concurrency/async-concurrency-task-lifecycle
title: "并发编程系列"
description: "用 Rust 追踪任务如何执行、等待与收束，理解共享状态和消息协作。"
---

如果正在排查队列积压，读完执行与调度就可以跳到第五篇，看[消息与背压](/posts/concurrency/message-passing-workers-backpressure/)。图中箭头从先介绍的概念指向会用到它的篇章。

```mermaid mobile-direction="TB" title="并发编程系列的知识依赖" description="① 的执行模型是 ② 共享状态和 ⑤ 消息协作的共同起点。③ 解释 ② 的同步顺序，④ 用 ② 的访问协议分析操作历史和等待关系。⑥ 用到 ① 的调度模型与 ⑤ 的工作交付约定。消息协作不以原子内存序为先修。"
flowchart LR
 execution["① 执行与调度"] --> locks["② 共享状态"]
 locks --> memory["③ 内存模型"]
 locks --> correctness["④ 正确性"]
 execution --> messages["⑤ 消息协作"]
 execution --> lifecycle["⑥ 任务收束"]
 messages --> lifecycle
```

示例以 Rust 为主，默认读者熟悉所有权、借用和闭包。复现实验时可直接查 [loom 模型的运行方式](/posts/concurrency/deadlock-livelock-correctness/#并发缺陷的排查)和 [Tokio 依赖配置](/posts/concurrency/async-concurrency-task-lifecycle/#综合示例失败或超时后收束任务)。
