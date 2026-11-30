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
  - stage: 关联应用专题 · 读模型
    members:
      - post/database-internals/denormalization-query-oriented-modeling
---

同一笔订单有四个值得追问的问题。客户改名时，哪些记录需要更新？查询订单列表时，索引能省掉哪些读页？两个会话同时扣库存，哪些结果允许提交？主库提交后，备库什么时候能显示新状态？四个主线模块依次从关系设计、存储与查询、事务与恢复、复制与分片回答这些问题，最后以应用专题收束反规范化与读写模型权衡。

```mermaid title="从关系模型到分布式事务的章节依赖" description="箭头从基础章节指向用到它的章节。从第③章开始，左支沿索引读到查询优化，右支沿事务读到复制与分片。第⑤章和第⑧章直接用到的第③章知识标在节点内。"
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
  class storage resource
```

沿主线读到第十章，就能从 SQL 的结果语义一路追到跨分片提交。做应用架构取舍时，还有一条短路线：读完[关系设计与规范化](/posts/database-internals/relational-modeling-normalization/)，直接打开[反规范化、CDC 与查询驱动读模型](/posts/database-internals/denormalization-query-oriented-modeling/)，比较一份事实和两份副本各自需要维护哪些约束。若尚不熟悉 CDC 位点和提交日志，先回读第八章的 WAL 与第九章的复制进度，再阅读专题中的投影及对账实验；再回到[查询处理与优化](/posts/database-internals/query-processing-execution/)估算读取代价，到[复制与共识](/posts/database-internals/replication-ha-consensus-foundations/)和[分区与分布式事务](/posts/database-internals/partitioning-sharding-distributed-txn/)检查跨节点读取的新鲜度与路由成本。

```mermaid title="哪些章节支撑第⑪章的读模型设计" description="第⑪章用规范化识别事实源，用查询计划估算读取代价，再用复制进度和分片路由判断读模型能提供多新的数据、需要访问哪些节点。"
flowchart LR
  norm["② ER 与规范化"] --> readm["⑪ 反规范化<br/>与读模型"]
  qp["⑤ 查询执行与优化<br/>也用到③的数据页"] --> readm
  repl["⑨ 复制与共识"] --> readm
  shard["⑩ 分片与分布式事务"] --> readm
  class readm result
```

## 实验与复现

各章提供完整的实验步骤。Python 模拟使用标准库，SQLite 的错误名称演示包含旧版 Python 的回退写法。PostgreSQL 18 实验使用隔离测试库或临时实例，便于回滚与清理。RocksDB 实验的编译和运行方法见第四章的[合并策略实验](/posts/database-internals/indexes-btree-lsm-concurrency/#实验二rocksdb-合并策略与选项边界)。

## 配套教材与延伸阅读

配套阅读可按问题选章。《Database System Concepts》第七版第 2–4、6–7 章对应关系语言和设计，第 13–19 章覆盖存储、查询和事务，第 20–24 章对应并行分布式与 LSM 索引。要动手实现缓冲池、B+ 树与并发控制，可对照 CMU 15-445 课程讲义与实验项目；另可对读 Petrov《Database Internals》的存储引擎与分布式系统部分，以及 Kleppmann《Designing Data-Intensive Applications》第一版第 3、5–9、11 章关于存储结构、复制、分区、共识与派生数据的讨论。[教材作者的分章讲义](https://db-book.com/slides-dir/index.html) · [CMU 2025 秋课程与实验](https://15445.courses.cs.cmu.edu/fall2025/schedule.html)
