---
title: "数据库内核系列"
description: "十篇主线从关系模型、ER 设计讲到存储索引、查询优化、事务恢复与分布式数据库，另设一篇读模型应用专题。"
tags: [database]
order:
  - stage: 关系模型与数据库设计
    members:
      - post/database-internals/relational-architecture-query-lifecycle
      - post/database-internals/relational-modeling-normalization
  - stage: 存储引擎与查询处理
    members:
      - post/database-internals/storage-pages-tuples-heap-files
      - post/database-internals/indexes-btree-lsm-concurrency
      - post/database-internals/query-processing-execution
  - stage: 并发与崩溃恢复
    members:
      - post/database-internals/transactions-isolation-anomalies
      - post/database-internals/mvcc-snapshot-isolation-ssi
      - post/database-internals/wal-aries-crash-recovery
  - stage: 分布式数据库
    members:
      - post/database-internals/replication-ha-consensus-foundations
      - post/database-internals/partitioning-sharding-distributed-txn
  - stage: 应用专题 · 反规范化与读模型
    members:
      - post/database-internals/denormalization-query-oriented-modeling
---

同一笔订单有四个值得追问的问题。客户改名时，哪些记录需要更新？查询订单列表时，索引能省掉哪些读页？两个会话同时扣库存，哪些结果允许提交？主库提交后，备库什么时候能显示新状态？四个主线模块依次从关系设计、存储与查询、事务与恢复、复制与分片回答这些问题，最后以应用专题收束反规范化与读写模型权衡。

```mermaid title="从关系模型到分布式事务的章节依赖" description="箭头从基础章节指向用到它的章节。查询优化依赖页与索引，复制依赖日志与恢复，读模型专题把规范化设计与变更日志连起来。"
flowchart TB
  rel["① 关系与架构"] --> norm["② ER 设计<br/>与规范化"]
  rel --> storage["③ 数据页<br/>与缓冲池"]
  storage --> idx["④ B+ 树<br/>与 LSM 树"]
  idx --> qp["⑤ 查询优化<br/>用③的数据页"]
  storage --> txn["⑥ 事务隔离<br/>锁与死锁"]
  txn --> mvcc["⑦ MVCC<br/>与 SSI"]
  mvcc --> wal["⑧ WAL / ARIES<br/>用③的缓冲池"]
  wal --> repl["⑨ 复制与共识"]
  repl --> shard["⑩ 分片与<br/>分布式事务"]
  norm --> model["⑪ 读模型<br/>与对账"]
  wal --> model
  class storage resource
```

## 选读应用专题

要设计订单看板，先用[第②章的函数依赖](/posts/database-internals/relational-modeling-normalization/#函数依赖公理与属性闭包)确定一笔金额应在哪里更正，再到[第⑪章的读模型预算](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)比较每次重算和维护汇总的成本。核对账目时会用到两个不同的边界：源库上一次已提交的更改进入哪段[WAL](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)，异步消费者又已[处理到哪个位置](/posts/database-internals/denormalization-query-oriented-modeling/#对账基准新鲜度与恢复路径)。

## 实验与复现

想先观察数据库的真实行为，可以从第①篇的 SQLite 内存库开始，看一个空值怎样改变查询结果；再用第⑤篇的 PostgreSQL 18 实验比较估计行数与实际行数，第⑥、⑦篇则需要两个会话交错执行 SQL。

想单步跟踪算法，可以从第②篇的 Python 属性闭包、第③篇的 Rust 时钟替换或第⑨篇的 Go 多数派提交判定中选一个。第④篇直接通过 RocksDB 的 C++ 接口观察合并。读实验结果时要区分三类量：模型里计算的页数、引擎报告的缓冲区访问次数，以及在给定负载和机器上测得的耗时。

## 配套教材与延伸阅读

| 阅读目标 | 对应章节与材料 |
| --- | --- |
| 从关系语义到执行计划（①–⑤） | 《Database System Concepts》第七版第 2–4、6–7 章讲关系语言与设计，第 12–14 章讲页与索引，第 15–16 章讲执行与优化，第 24 章补充高级索引。[分章讲义](https://db-book.com/slides-dir/index.html) |
| 实现缓冲池、索引与事务（③–⑧） | CMU 15-445 将缓冲池、B+ 树、查询执行与并发控制分成不同项目。讲义与作业可以按实现部件选读。[2025 秋课程表](https://15445.courses.cs.cmu.edu/fall2025/schedule.html) |
| 对照单节点引擎与分布式系统（③–④、⑨–⑩） | Petrov《Database Internals》上半部从 B 树布局、并发与日志结构型引擎切入，下半部转入故障检测、复制与共识。[作者的章节介绍](https://www.databass.dev/) |
| 从日志走到跨节点派生状态（⑧–⑪） | 《Database System Concepts》第 20–23 章讲系统架构及并行、分布式存储和事务。《Designing Data-Intensive Applications》第 3 章（第一版）补充引擎设计，第 5–9、11 章可对照复制、分区、事务、协调与流处理（2026 年已出版第二版，此处章号沿用第一版）。[教材目录](https://db-book.com/slides-dir/index.html) · [DDIA 第一版目录](https://www.oreilly.com/library/view/designing-data-intensive-applications/9781491903063/) |
