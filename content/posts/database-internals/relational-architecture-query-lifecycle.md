---
title: "数据库内核（一）：关系模型、SQL 语义与系统架构"
description: "跟踪一条订单查询，先用关系代数、三值逻辑和视图区分哪些结果合法，再对照 PostgreSQL 的查询处理阶段与 SQLite 的字节码执行轨迹。"
publishDate: "2026-12-30T12:00:00+08:00"
tags: ["database", "python"]
---

用户 7 打开订单页，想要查看订单号最大的三笔待支付订单。应用向数据库提交了一条声明式查询，规定“要什么结果”，却没有指定“按哪条路径去读”：

```sql
SELECT id, status
FROM orders
WHERE customer_id = 7 AND status = 'pending'
ORDER BY id DESC
LIMIT 3;
```

数据库既可以沿主键逆序扫表并跳过其他客户的订单，也可以先借二级索引定位用户 7 再回表过滤状态。应用只写同一条 SQL，背后依靠引擎在两层边界上守住契约：**查询语义必须严格遵守关系模型、求值顺序与三值逻辑**，而进程模型、内存预算与物理访问路径只改变执行代价。作为[数据库内核系列](/series/database-internals/)的开篇，本文先建立这套逻辑语义与系统架构坐标系。

## 关系模型与数据独立性

### 关系模式、关系实例与属性域

1970 年 Codd 提出关系模型，目标是把逻辑数据结构与底层物理表示解耦[^codd]。形式上，**关系模式**（relation schema）写为 $R(A_1: D_1, \dots, A_n: D_n)$，其中 $R$ 是关系名，$A_i$ 是**属性**（attribute），$D_i$ 是其取值**域**（domain），属性数 $n$ 称为**元数**（arity）。库中某刻实际存有的元组集合称为**关系实例**（relation instance）：

$$
r(R) \subseteq D_1 \times D_2 \times \dots \times D_n
$$

每个元素 $t \in r(R)$ 是**元组**（tuple），总数 $\lvert r(R) \rvert$ 为**基数**（cardinality）。纯关系模型里元组是“属性名到原子域值”的无序映射，不允许在单元格内嵌套重复列表——这一前提也是[第一范式设计约束](/posts/database-internals/relational-modeling-normalization/#从第一范式到第四范式)的出发点[^codd][^algebra]。

落到具体引擎，域约束转为列类型，但严格程度各异：PostgreSQL 在编译与绑定阶段严格校验类型（如 `INTEGER`、`TEXT`、`NUMERIC`）[^pg-constraints]；SQLite 默认使用动态**类型亲和**（type affinity），允许把文本存入 `INTEGER` 列，自 3.37.0 起可声明 `STRICT` 表。对其中的 `INTEGER` 列，文本 `'123'` 可无损转换并以整数存储，`'abc'` 则触发类型约束错误[^sqlite-types]。

此外，纯关系模型与 SQL 在**集合语义**（set semantics）和**多重集语义**（multiset / bag semantics）上存在一处根本分叉：

| 关系模型概念 | SQL 对应形式 | 语义差异与常见误区 |
| --- | --- | --- |
| 关系模式 $R(A_1, \dots, A_n)$ | `CREATE TABLE` | SQL 列具有固定位置序，`SELECT *` 受列序变化影响 |
| 关系实例 $r(R)$ | 当前表内行集合 | 数学关系无重复元组；SQL 无主键表允许完全相同的行 |
| 投影去重 $\pi$ | `SELECT DISTINCT` | 默认 `SELECT` 实为 `SELECT ALL`，保留重复以省去去重代价[^pg-select] |
| 元组无序 | 仅 `ORDER BY` 确立顺序 | 无 `ORDER BY` 时，“第一行”或 `LIMIT 3` 均属未定义顺序[^pg-select] |

因此 `SELECT status FROM orders` 即使底层有主键也会输出大量重复 `'pending'`，只有写 `DISTINCT` 或使用默认去重的 `UNION` / `EXCEPT` 才会消重[^pg-select]。同理，没有 `ORDER BY` 就没有任何顺序承诺；即便写了 `ORDER BY created_at DESC LIMIT 3`，只要可能同微秒下单，仍须用唯一列打破并列（`ORDER BY created_at DESC, id DESC`），否则翻页就可能漏行或重行。

### 键约束与参照完整性动作

数据库靠**键**（key）与**参照完整性**（referential integrity）把唯一性和跨表归属下沉到引擎内部：

- **超键**（superkey）是能唯一标识元组的属性集；**候选键**（candidate key）是不含多余属性的极小超键。设计者从中选定**主键**（primary key），其余候选键应同时保证唯一且非空，例如声明 `UNIQUE NOT NULL`[^algebra][^pg-constraints]。
- `PRIMARY KEY` 等价于 `UNIQUE` 加 `NOT NULL`。单独声明 `UNIQUE` 时，标准 SQL 与 PostgreSQL 默认把 `NULL` 视作互不相等，允许出现多个 `NULL`；PostgreSQL 15 起可写 `UNIQUE NULLS NOT DISTINCT` 将多个空值视为冲突[^pg-constraints]。
- **外键**（foreign key）要求子表非空引用列值必须在父表候选键中存在；删改父表键时的联动规则由参照动作裁决[^pg-constraints][^sqlite-fk]：

| 参照动作 | 父表 `UPDATE`/`DELETE` 触发时的行为 | 工程语义与时机边界 |
| --- | --- | --- |
| `RESTRICT` | 只要存在子行引用，立即拒绝操作 | 不可延迟校验，适合严格审计链路[^pg-constraints] |
| `NO ACTION` | 默认动作；检查时刻仍存在悬空引用则拒绝 | PostgreSQL 声明 `DEFERRABLE` 后可推迟到 `COMMIT` 校验[^pg-constraints] |
| `CASCADE` | 自动级联删除子行或同步改写子表外键值 | 删除主记录可能静默抹除大批历史关联行 |
| `SET NULL` | 将子表外键列置为 `NULL` | 要求子表外键列允许为空 |
| `SET DEFAULT` | 将子表外键列重置为列默认值 | 非空的单列默认值仍须匹配父行；在默认的 MATCH SIMPLE 下，可空外键取 NULL 时无需匹配[^pg-constraints] |

### 物理数据独立性与逻辑数据独立性

Codd 区分了两级数据独立性（对应 ANSI/SPARC 内、概念、外三层模式）[^codd]：

- **物理数据独立性**（physical data independence）指改变索引、页格式或分区方式时，应用 SQL 无需修改且逻辑结果不变——底层结构将在[存储布局与缓冲池](/posts/database-internals/storage-pages-tuples-heap-files/#为什么按页访问存储介质与行列布局)和[索引组织与访问路径](/posts/database-internals/indexes-btree-lsm-concurrency/#索引组织分类与访问路径选择)展开。
- **逻辑数据独立性**（logical data independence）指表结构演进（如将宽表拆为规范化多表）后，通过视图向上保留兼容列与连接关系[^codd][^pg-view]。

**物理数据独立性高度透明，逻辑数据独立性却存在明确的写入边界**。视图能无损恢复多表连接的只读形状，但若应用向多表连接视图发来 `INSERT` 或 `UPDATE`，引擎通常无法自动判定应当修改哪张基表及如何传递约束与权限[^pg-view]。

:::note[集合直觉与 SQL 实现的日常摩擦]
数学集合天然无重复、无顺序；SQL 为了避免每次查询都付出排序或哈希去重代价，选择了多重集作为默认语义[^pg-select]。不要依赖物理插入顺序代替 `ORDER BY`，也不要假设普通 `SELECT` 会自动去重。
:::

## 关系代数、三值逻辑与 SQL 求值顺序

### 关系代数算子与代数查询树

查询编译器先把 SQL 转为内部代数树，再依据等价规则重排算子。**关系代数**（relational algebra）以关系为输入与输出，具备封闭性[^algebra]：

| 算子 | 记号 | 数学定义 | 对应 SQL 结构 |
| --- | --- | --- | --- |
| 选择 | $\sigma_P(R)$ | 筛选满足谓词 $P$ 的元组：$\{t \in R \mid P(t)\}$ | `WHERE` 过滤 |
| 投影 | $\pi_L(R)$ | 保留属性子集 $L$ 并去重（多重集 $\pi^b_L$ 不去重） | `SELECT DISTINCT L`（或 `SELECT L`） |
| 笛卡尔积 | $R \times S$ | 拼接 $R$ 与 $S$ 全部元组对 | `CROSS JOIN` |
| 重命名 | $\rho_{S}(R)$ | 重命名关系或属性以消解自连接歧义 | `FROM R AS S` |
| 连接 | $R \bowtie_\theta S$ | 等价 $\sigma_\theta(R \times S)$；自然连接按同名属性等值合并 | `INNER JOIN ... ON` |
| 并 / 差 | $R \cup S,\; R - S$ | 要求元数相同且域相容的集合运算 | `UNION`、`EXCEPT` |
| 除法 | $R \div S$ | 找出在 $R$ 中与 $S$ 全部元组皆配对的键 | 双重 `NOT EXISTS` 或分组计数相等 |
| 广义聚合 | ${}_G\gamma_F(R)$ | 按 $G$ 分组并计算聚合函数 $F$ | `GROUP BY G` + `COUNT/SUM` |

**关系除法**（relational division）$R \div S$ 尤为紧凑。设 $R(\text{customer\_id}, \text{sku})$ 为已购清单，要找出买齐礼包 $S(\text{sku})$ 全部商品的客户，可用两次集合差表达[^derived-algebra]：

$$
R \div S = \pi_{\text{customer\_id}}(R) - \pi_{\text{customer\_id}}\bigl((\pi_{\text{customer\_id}}(R) \times S) - R\bigr)
$$

括号内算出“本应购买却缺失的配对”，外层减掉“至少缺一件的客户”，恰好对应双重否定 `NOT EXISTS`（不存在一件礼包商品是该客户没买过的）。同理，“统计 `L` 开头客户的待支付订单数”可表为如下代数查询树：

$$
{}_{c.\text{id}}\gamma_{\text{COUNT}(o.\text{id})}\Bigl(\sigma_{c.\text{name}\text{ LIKE }\text{'L\%'}}(C) \bowtie_{c.\text{id} = o.\text{customer\_id}} \sigma_{o.\text{status} = \text{'pending'}}(O)\Bigr)
$$

先执行下推选择 $\sigma$ 再做 $\bowtie$，能大幅压低中间元组数而不改变结果——这类等价规则正是[查询逻辑重写与等价变换](/posts/database-internals/query-processing-execution/#逻辑查询重写与等价变换)的理论基础[^algebra][^pg-query]。

### SQL 的逻辑求值顺序

SQL 语法把 `SELECT` 写在最前，而逻辑求值却从数据源层层推进[^pg-select]：

1. `FROM` / `JOIN`：对数据源做笛卡尔配对。
2. `ON`：筛选连接对；外连接（如 `LEFT JOIN`）中右表无匹配的左行予以保留，右列补 `NULL`[^pg-select]。
3. `WHERE`：对虚拟中间表逐行过滤，仅留 `TRUE`。此时尚未分组，不能写聚合函数，也看不到 `SELECT` 列别名。
4. `GROUP BY` 与聚合：按分组键折叠行并计算 `COUNT`、`SUM` 等聚合值。
5. `HAVING`：仅留使条件为 `TRUE` 的分组。
6. 窗口函数：按 `OVER (...)` 窗口帧计算，不折叠行数。
7. `SELECT`：计算投影表达式并绑定 `AS alias` 别名。
8. `DISTINCT`：对投影结果去重。
9. `ORDER BY`：按排序键重排，可用 `SELECT` 别名，也可引用基表未投影列——除非使用了 `DISTINCT`（去重后未投影列归属已丢失）[^pg-select]。
10. `LIMIT` / `OFFSET`：截取输出窗口。

### 三值逻辑与 NULL 陷阱

`NULL` 表示未知或缺失。普通标量比较（如 `=`、`<>`、`<`）有一侧为 `NULL` 时得到 `UNKNOWN`。测试空值使用 `IS NULL`，空值安全的相等比较使用 `IS NOT DISTINCT FROM`。成员测试 `IN` 相当于对多个等值比较取 OR：`1 IN (1,NULL)` 为真，`2 IN (1,NULL)` 为未知，`2 IN (1,3)` 为假。`NOT IN` 对这三个结果分别取反，得到假、未知、真[^pg-subquery][^sqlite-null]。

| $A$ | $B$ | $A \text{ AND } B$ | $A \text{ OR } B$ | $\text{NOT } A$ |
| --- | --- | --- | --- | --- |
| `TRUE` | `TRUE` | `TRUE` | `TRUE` | `FALSE` |
| `TRUE` | `FALSE` | `FALSE` | `TRUE` | `FALSE` |
| `TRUE` | `UNKNOWN` | `UNKNOWN` | `TRUE` | `FALSE` |
| `FALSE` | `FALSE` | `FALSE` | `FALSE` | `TRUE` |
| `FALSE` | `UNKNOWN` | `FALSE` | `UNKNOWN` | `TRUE` |
| `UNKNOWN` | `UNKNOWN` | `UNKNOWN` | `UNKNOWN` | `UNKNOWN` |

关键陷阱在于 **SQL 不同子句对待 `UNKNOWN` 的截断方式并不一致**[^pg-constraints][^pg-logical][^sqlite-null]：

- **`WHERE`、`HAVING`、`JOIN ON`**：只放行 `TRUE`，丢弃 `FALSE` 与 `UNKNOWN`。
- **`CHECK` 约束**：仅拒绝 `FALSE`，**当条件求值为 `UNKNOWN` 时直接放行**[^pg-constraints]。
- **`GROUP BY`、`DISTINCT`、`UNION`、`ORDER BY`**：把所有 `NULL` 视为等价同类归入同一组或同一排序位[^pg-select][^sqlite-null]。

用客户 `(7, 8, 9)` 和订单 `(41, 7, 'pending')`、`(42, 7, 'pending')`、`(43, 8, 'paid')`、`(44, 9, NULL)` 即可看清三个高频误区：

```sql
WITH customers(id) AS (VALUES (7), (8), (9)),
     orders(id, customer_id, status) AS (
         VALUES (41, 7, 'pending'), (42, 7, 'pending'),
                (43, 8, 'paid'),    (44, 9, NULL)
     )
SELECT c.id, COUNT(o.id) AS cnt_id, COUNT(*) AS cnt_star
FROM customers AS c
LEFT JOIN orders AS o ON o.customer_id = c.id AND o.status = 'pending'
GROUP BY c.id
ORDER BY c.id;
```

- **`ON` 与 `WHERE` 错位**：把 `o.status = 'pending'` 留在 `ON` 中时，客户 8 和 9（`NULL = 'pending'` 为 `UNKNOWN`）在右表无匹配仍被保留补空，返回 `(7, 2, 2)`、`(8, 0, 1)`、`(9, 0, 1)`。若将该条件移到 `WHERE`，第 3 步过滤会把补空行全部丢弃，外连接退化成内连接[^pg-select]。
- **`COUNT(o.id)` 与 `COUNT(*)` 分歧**：`COUNT(*)` 计入补空行（客户 8、9 各得 `1`），`COUNT(o.id)` 只数非空值（各得 `0`）[^pg-select]。
- **`NOT IN (NULL)` 静默归零**：若争议单表含 `(1, 8)` 和 `(2, NULL)`，`WHERE c.id NOT IN (SELECT customer_id FROM disputed_orders)` 等价于 `c.id <> 8 AND c.id <> NULL`，客户 8 的合取为假，其他客户的合取为未知，因此没有客户通过 WHERE；改用 `NOT EXISTS` 才能安全还原差集[^pg-subquery]。

### EXISTS、IN 与 JOIN 的语义边界

| 写法 | 代数对应 | 1:N 关联时的行数行为 | 子查询含 `NULL` 时 |
| --- | --- | --- | --- |
| `INNER JOIN` | $R \bowtie S$ | **乘法放大**：左行匹配 $k$ 条右行即输出 $k$ 行 | 两侧 `NULL` 不匹配，直接丢弃 |
| `IN` / `NOT IN` | 半连接 / 反半连接 | **不放大行数**：命中即保留左行 1 次 | 匹配非空值时 IN 为真；无匹配且至少有一项比较为未知时，IN 与 NOT IN 都为未知[^pg-subquery] |
| `EXISTS` / `NOT EXISTS` | 半连接 / 反半连接 | **不放大行数**：首条命中即可短路 | `FALSE` 或 `UNKNOWN` 均视作不成立，`NOT EXISTS` 安全[^pg-subquery] |

## 视图、约束与访问权限边界

### 声明式约束的检查范围与时机

把约束只放在应用层，会在并发请求在 `READ COMMITTED` 下“先查重后写入”（详见[并发异常谱系与隔离级别](/posts/database-internals/transactions-isolation-anomalies/#并发异常谱系与隔离级别对照)）或后台脚本直接修数时失效。把 `NOT NULL`、`CHECK`、`UNIQUE`、`PRIMARY KEY` 与 `FOREIGN KEY` 下沉到引擎时须注意两点：第一，业务禁止空状态必须把 `CHECK` 与 `NOT NULL` 并列，以防 `NULL` 借 `UNKNOWN` 绕过检查[^pg-constraints]；第二，PostgreSQL 支持对唯一键和外键声明 `DEFERRABLE INITIALLY DEFERRED`，允许同事务内先交换键值再于 `COMMIT` 校验（`CHECK` 与 `NOT NULL` 不可延迟）[^pg-constraints]，而 SQLite 外键默认关闭，必须每条新连接显式执行 `PRAGMA foreign_keys = ON`[^sqlite-fk]。

### 视图、可更新性与 WITH CHECK OPTION

普通**视图**（view）是不物化存储的命名查询宏，会在重写阶段展开并与外层查询联合优化（预计算与刷新见[物化视图与写热点分桶](/posts/database-internals/denormalization-query-oriented-modeling/#物化视图增量维护与写热点分桶)）[^pg-view]。两类引擎在**可更新性**（updatability）上差异明显：

- **PostgreSQL 自动可更新视图与 `WITH CHECK OPTION`**：若视图 `FROM` 仅引用单一基表（或可更新视图），且无 `GROUP BY`、`HAVING`、`DISTINCT`、`LIMIT`、集合运算、聚合或窗口函数，PostgreSQL 允许直接增删改并映射到底表[^pg-view]。对于带 `WHERE status = 'pending'` 的过滤视图，附加 `WITH CHECK OPTION`（可选 `LOCAL` 或 `CASCADED`）能防止插入 `'paid'` 后数据落库却从视图中“隐身”的越界写入[^pg-view]。
- **SQLite 原生只读视图**：SQLite 所有原生视图一律拒绝直接修改，如需写入须编写 `INSTEAD OF` 触发器手动拦截校验并写入底表[^sqlite-view]。

### 角色权限、模式隔离与参数化绑定

PostgreSQL 通过**角色**（role）、**模式**（schema）和对象权限共同划界[^pg-rbac]：访问视图不仅需要视图上的 `SELECT`，还需所在模式的 `USAGE` 权限；自 PostgreSQL 15 起还默认收回了 `PUBLIC` 在 `public` 模式上的 `CREATE` 权限以防命名空间阴影劫持[^pg-rbac]。此外，PostgreSQL 视图默认以**视图所有者**身份校验基表权限（方便隐藏明细表、仅暴露汇总视图），但若基表启用了行级安全策略（RLS）且需按实际调用者过滤，应为视图设置 `WITH (security_invoker = true)`[^pg-view]。

授权之外，客户端通过**预处理语句**（prepared statement）与参数占位符（`$1` 或 `?`）向驱动传递模板与绑定值[^pg-prepare][^py-bind]。引擎在 `Parse` 阶段仅见占位符，参数值在独立 `Bind` 阶段作为标量装入槽位，即便传入 `"7 OR 1=1"` 也绝不会重入词法解析改写语法树。

```mermaid title="Extended Query 协议中 Parse 与 Bind 的结构隔离" description="在 PostgreSQL Extended Query 或 SQLite prepare-bind-step 管线中，Parse 阶段仅解析带占位符的 SQL 模板，Bind 阶段送入的参数值只能绑定为标量，无法改写语法结构。"
sequenceDiagram
 participant C as 客户端驱动
 participant S as 服务端后端
 C->>S: Parse（SQL 文本含参数占位符 $1）
 Note over S: 词法与语法解析、类型推导，生成预处理语句
 C->>S: Bind（绑定具体参数值，如 7 或 7 OR 1=1）
 Note over S: 参数仅作标量值绑定，不重入语法解析；规划并生成计划
 C->>S: Execute（执行绑定后的门户）
 S-->>C: DataRow / CommandComplete
```

:::important[对象授权与参数绑定各守一道门]
参数绑定防的是“输入篡改 SQL 语法”，拦不住拥有过高权限的角色合法执行 `DELETE`；反之，即使角色只能查某视图，字符串拼接仍会让 `'7 OR 1=1'` 拖出全视图数据。**最小权限 RBAC/视图控制“能碰谁”，参数绑定确保“输入只是值”，两者不可互相替代**[^pg-rbac][^pg-prepare][^py-bind]。
:::

## 数据库系统架构与查询生命周期

### 进程模型：每连接进程、线程池与嵌入式引擎

客户端连上数据库时，后端运行载体决定隔离边界与并发内存成本[^db-arch]：

- **每连接进程模型**：PostgreSQL 主进程 `postmaster` 在[传输层建连](/posts/networking/transport-tcp-udp-socket-quic/#连接建立三次握手)并认证后，为每个连接派生独立后端进程，各自拥有私有地址空间并通过共享内存协同访问缓冲池、锁表与预写日志缓冲[^pg-arch][^db-arch]。隔离强但千级空闲连接会抬高私有内存与上下文切换成本，生产常借助 PgBouncer 连接池复用连接[^db-arch]。
- **线程池模型**：MySQL（InnoDB）等引擎在单进程内以[多线程](/posts/concurrency/parallelism-execution-units/#线程)服务连接，内存共享轻便，但依赖互斥锁、闩锁与线程池排队控制共享结构争用[^db-arch]。
- **嵌入式进程内引擎**：SQLite 不设独立守护进程，编译器、字节码虚拟机与页缓存全部链接进宿主[进程地址空间](/posts/concurrency/parallelism-execution-units/#进程)，靠操作系统文件锁协调跨进程读写[^sqlite-arch]，省去网络/IPC 序列化却将写锁竞争留在本地文件锁边界。

### 查询生命周期与核心子系统协作

SQL 文本进入引擎后依次经过解析、语义分析、重写、代价规划、执行算子并与事务和缓冲存储子系统协同[^db-arch][^pg-query]：

```mermaid title="从 SQL 到结果集的执行路径" description="认证后的 SQL 依次经过解析、分析、重写和规划。执行器按计划访问数据页并返回结果；快照与锁约束可见性，写入路径还受 WAL 先写规则约束。"
flowchart TB
 client["连接与认证"] --> parse["解析 SQL 语法树"]
 parse --> analyze["查系统目录<br/>解析名称与类型"]
 analyze --> rewrite["重写查询<br/>展开视图"]
 rewrite --> plan["结合统计信息<br/>选择物理计划"]
 plan --> exec["执行器运行算子<br/>使用快照与锁"]
 exec --> access["访问方法<br/>堆扫描或索引扫描"]
 access --> buffer["缓冲池读写数据页"]
 buffer -->|脏页写回前| wal["确保相应 WAL 已持久化"]
 wal --> disk["写回数据文件"]
 exec --> result["向客户端返回行或状态"]
 class client actor
 class analyze,plan,exec state
 class buffer,disk resource
 class result result
```

PostgreSQL 与 SQLite 在五阶段上的具体对应如下[^pg-query][^pg-planner][^sqlite-opcode]：

| 阶段 | PostgreSQL 实现 | SQLite 实现 | 核心产出 |
| --- | --- | --- | --- |
| 词法语法解析 | Parser | Tokenizer + Lemon Parser | 抽象语法树 |
| 语义分析 | Analyzer | Code Generator 符号解析 | 绑定目录对象与列类型 |
| 规则重写 | Rewriter（展开视图与规则） | 视图内联展开为子查询 | 消解视图后的查询树 |
| 代价规划 | Planner | Query Planner | 扫描路径、连接序与算子选择 |
| 计划执行 | Executor（拉取式火山算子树） | VDBE 字节码寄存器机 | 流式返回结果行或状态 |

执行器之下的各层机制将由本系列后续文章逐一剖析：[火山与向量化执行](/posts/database-internals/query-processing-execution/#查询执行模型从-volcano-到向量化)、[槽位页与堆元组布局](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)、[B+ 树分裂与并发闩锁](/posts/database-internals/indexes-btree-lsm-concurrency/#索引并发控制b-link-与闩锁耦合)、[两阶段封锁](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)、[MVCC 快照判定](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)以及[WAL 先写规则与崩溃恢复](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)。

### 共享缓冲与工作内存预算

看清架构后就能理解 PostgreSQL 两类核心内存参数的设计分工[^pg-memory]：

- **`shared_buffers`**（共享缓冲区）：实例级共享内存页缓存，所有后端共同读写磁盘页缓存；因同时存在操作系统页缓存，常从物理内存约四分之一起步再做基准调优，写回策略详见[缓冲池管理与写回边界](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)[^pg-memory][^db-arch]。
- **`work_mem`**（工作内存）：单个排序或哈希算子（连接、聚合）可用的私有内存上限，超限后溢写临时文件（见[外部排序与三大连接算子](/posts/database-internals/query-processing-execution/#外部排序聚合与三大连接算子)）[^pg-memory]。

关键预算陷阱在于 **`work_mem` 按算子实例计数而非按连接计数**[^pg-memory]：一条含 3 个哈希连接和 1 次排序的查询在一个会话内即可并发开辟多份 `work_mem`，开启并行工作进程时还会成倍放大。未用连接池约束并发查询数而盲目调大 `work_mem`，极易在并发分析查询下触及 OOM killer 杀停实例。

## 实验：在 SQLite 中验证三值逻辑与字节码执行

以下 Python 3 + `sqlite3` 脚本无需外部服务，兼容 Python 3.9 及以上版本，在同一内存库内顺序验证：三值逻辑（`CHECK`、`LEFT JOIN`、`NOT IN`）、视图只读与 `INSTEAD OF` 写守卫、参数绑定防注入以及 SQLite VDBE 字节码执行[^py-bind][^sqlite-opcode]。保存为 `query_lifecycle_3vl.py` 后运行 `python3 query_lifecycle_3vl.py`：

```python title="query_lifecycle_3vl.py"
import platform
import sqlite3

print("Python:", platform.python_version(), "| SQLite:", sqlite3.sqlite_version)

db = sqlite3.connect(":memory:")
try:
    db.execute("PRAGMA foreign_keys = ON")
    assert db.execute("PRAGMA foreign_keys").fetchone() == (1,)

    db.executescript("""
        CREATE TABLE customers (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL
        );
        CREATE TABLE orders (
            id INTEGER PRIMARY KEY,
            customer_id INTEGER NOT NULL REFERENCES customers(id),
            status TEXT CHECK (status IN ('pending', 'paid'))
        );
        CREATE TABLE disputed_orders (
            id INTEGER PRIMARY KEY,
            customer_id INTEGER
        );

        INSERT INTO customers VALUES (7, 'Lin'), (8, 'Wu'), (9, 'Zhou');
        INSERT INTO orders VALUES
            (41, 7, 'pending'),
            (42, 7, 'pending'),
            (43, 8, 'paid'),
            (44, 9, NULL);
        INSERT INTO disputed_orders VALUES (1, 8), (2, NULL);
    """)

    # 1. CHECK passes UNKNOWN (NULL), rejects FALSE ('cancelled')
    null_row = db.execute("SELECT id, status FROM orders WHERE id = 44").fetchone()
    assert null_row == (44, None)
    print("CHECK passed NULL:", null_row)
    try:
        db.execute("INSERT INTO orders VALUES (45, 9, 'cancelled')")
    except sqlite3.IntegrityError as err:
        err_name = getattr(err, "sqlite_errorname", type(err).__name__)
        print("CHECK rejected 'cancelled':", err_name)

    # 2. LEFT JOIN: filter in ON vs WHERE, and COUNT(col) vs COUNT(*)
    on_rows = db.execute("""
        SELECT c.id, COUNT(o.id) AS cnt_id, COUNT(*) AS cnt_star
        FROM customers AS c
        LEFT JOIN orders AS o
          ON o.customer_id = c.id AND o.status = 'pending'
        GROUP BY c.id
        ORDER BY c.id
    """).fetchall()
    where_rows = db.execute("""
        SELECT c.id, COUNT(o.id) AS cnt_id
        FROM customers AS c
        LEFT JOIN orders AS o ON o.customer_id = c.id
        WHERE o.status = 'pending'
        GROUP BY c.id
        ORDER BY c.id
    """).fetchall()
    assert on_rows == [(7, 2, 2), (8, 0, 1), (9, 0, 1)]
    assert where_rows == [(7, 2)]
    print("LEFT JOIN filter in ON:", on_rows)
    print("LEFT JOIN filter in WHERE:", where_rows)

    # 3. NOT IN (with NULL) vs NOT EXISTS
    not_in_rows = db.execute("""
        SELECT id FROM customers
        WHERE id NOT IN (SELECT customer_id FROM disputed_orders)
        ORDER BY id
    """).fetchall()
    not_exists_rows = db.execute("""
        SELECT c.id FROM customers AS c
        WHERE NOT EXISTS (
            SELECT 1 FROM disputed_orders AS d WHERE d.customer_id = c.id
        )
        ORDER BY c.id
    """).fetchall()
    assert not_in_rows == []
    assert not_exists_rows == [(7,), (9,)]
    print("NOT IN (with NULL):", not_in_rows)
    print("NOT EXISTS:", not_exists_rows)

    # 4. Views: native read-only rejection + INSTEAD OF trigger guard
    db.executescript("""
        CREATE VIEW pending_orders AS
        SELECT id, customer_id, status FROM orders WHERE status = 'pending';

        CREATE VIEW pending_summary AS
        SELECT customer_id, COUNT(*) AS pending_cnt
        FROM orders WHERE status = 'pending'
        GROUP BY customer_id;
    """)
    for view_name, sql in [
        ("pending_orders", "INSERT INTO pending_orders VALUES (46, 8, 'pending')"),
        ("pending_summary", "INSERT INTO pending_summary VALUES (8, 1)"),
    ]:
        try:
            db.execute(sql)
        except sqlite3.OperationalError as err:
            print(f"Read-only view ({view_name}):", err)

    db.executescript("""
        CREATE TRIGGER pending_orders_insert
        INSTEAD OF INSERT ON pending_orders
        BEGIN
            SELECT RAISE(ABORT, 'WITH CHECK OPTION violated: status must be pending')
            WHERE NEW.status IS NOT 'pending';
            INSERT INTO orders (id, customer_id, status)
            VALUES (NEW.id, NEW.customer_id, NEW.status);
        END;
    """)
    try:
        db.execute("INSERT INTO pending_orders VALUES (46, 8, 'paid')")
    except sqlite3.IntegrityError as err:
        print("Guarded view rejected 'paid':", err)

    db.execute("INSERT INTO pending_orders VALUES (46, 8, 'pending')")
    summary = db.execute("SELECT * FROM pending_summary ORDER BY customer_id").fetchall()
    assert summary == [(7, 2), (8, 1)]
    print("pending_summary after valid insert:", summary)

    # 5. Parameter binding vs unsafe interpolation
    untrusted = "7 OR 1=1"
    unsafe_rows = db.execute(
        f"SELECT id FROM orders WHERE customer_id = {untrusted} ORDER BY id"
    ).fetchall()
    bound_rows = db.execute(
        "SELECT id FROM orders WHERE customer_id = ? ORDER BY id",
        (untrusted,),
    ).fetchall()
    valid_rows = db.execute(
        "SELECT id FROM orders WHERE customer_id = ? ORDER BY id",
        (7,),
    ).fetchall()
    assert len(unsafe_rows) == 5 and bound_rows == [] and valid_rows == [(41,), (42,)]
    print("Unsafe interpolation rows:", unsafe_rows)
    print("Bound parameter rows:", bound_rows)
    print("Legitimate bound param (7):", valid_rows)

    # 6. Compiled VDBE bytecode (EXPLAIN)
    print("\nVDBE bytecode:")
    target_sql = "SELECT id, status FROM orders WHERE customer_id = ? AND status = 'pending'"
    for addr, opcode, p1, p2, p3, p4, p5, comment in db.execute("EXPLAIN " + target_sql, (7,)):
        print(f"{addr:>2}  {opcode:<12} p1={p1:<2} p2={p2:<2} p3={p3:<2} p4={str(p4)}")
finally:
    db.close()
```

下面是一组运行结果。字节码以 SQLite 3.51.2 为例，指令与跳转位置可能随 SQLite 版本变化。

```text
Python: 3.14.0 | SQLite: 3.51.2
CHECK passed NULL: (44, None)
CHECK rejected 'cancelled': SQLITE_CONSTRAINT_CHECK
LEFT JOIN filter in ON: [(7, 2, 2), (8, 0, 1), (9, 0, 1)]
LEFT JOIN filter in WHERE: [(7, 2)]
NOT IN (with NULL): []
NOT EXISTS: [(7,), (9,)]
Read-only view (pending_orders): cannot modify pending_orders because it is a view
Read-only view (pending_summary): cannot modify pending_summary because it is a view
Guarded view rejected 'paid': WITH CHECK OPTION violated: status must be pending
pending_summary after valid insert: [(7, 2), (8, 1)]
Unsafe interpolation rows: [(41,), (42,), (43,), (44,), (46,)]
Bound parameter rows: []
Legitimate bound param (7): [(41,), (42,)]

VDBE bytecode:
 0  Init         p1=0  p2=12 p3=0  p4=None
 1  OpenRead     p1=0  p2=3  p3=0  p4=3
 2  Rewind       p1=0  p2=11 p3=0  p4=None
 3  Column       p1=0  p2=1  p3=1  p4=None
 4  Ne           p1=2  p2=10 p3=1  p4=BINARY-8
 5  Column       p1=0  p2=2  p3=1  p4=None
 6  Ne           p1=3  p2=10 p3=1  p4=BINARY-8
 7  Rowid        p1=0  p2=4  p3=0  p4=None
 8  Column       p1=0  p2=2  p3=5  p4=None
 9  ResultRow    p1=4  p2=2  p3=0  p4=None
10  Next         p1=0  p2=3  p3=0  p4=None
11  Halt         p1=0  p2=0  p3=0  p4=None
12  Transaction  p1=0  p2=0  p3=6  p4=0
13  Variable     p1=1  p2=2  p3=0  p4=None
14  String8      p1=0  p2=3  p3=0  p4=pending
15  Goto         p1=0  p2=1  p3=0  p4=None
```

运行输出与底部字节码完整串起了前文机制：
- **三值逻辑与视图守卫**：订单 `44` 凭借 `NULL` 通过 `CHECK`，`'cancelled'` 触发 `SQLITE_CONSTRAINT_CHECK`；`NOT IN` 遇 `NULL` 返回 `[]`，`NOT EXISTS` 精准找出客户 `7` 和 `9`；原生视图拒绝直接写入，加装 `INSTEAD OF` 触发器后既拦住 `'paid'`，也让合法写入汇入 `pending_summary`[^sqlite-view]。
- **VDBE 寄存器机与编译防注入**：不同于 PostgreSQL 算子计划树，SQLite 把查询编译为指令 `0..15` 的字节码程序[^sqlite-opcode]。`0 Init` 跳到 `12 Transaction` 开事务，`13 Variable` 将第 1 个 `?` 参数装入寄存器 `2`，`14 String8` 将 `'pending'` 装入寄存器 `3`，`15 Goto` 跳回 `1 OpenRead`；循环体 `3..10` 逐行比对列与寄存器 `2`、`3`，不等（`4 Ne`/`6 Ne`）即跳至 `10 Next`，命中时由 `9 ResultRow` 吐出。因 `?` 已编译成运行时加载参数槽的 `Variable` 指令，`"7 OR 1=1"` 只在寄存器 `2` 参与标量比较，绝不改写字节码控制流[^py-bind]。

Python 3.11 之前的版本会回退输出 `IntegrityError`。以 SQLite 3.54.0 为例，同一查询可能多出一条标注 `SCAN orders` 的 `Explain` 指令，后续指令编号和跳转位置也会改变。

:::caution[SQLite 方言与内部字节码的稳定边界]
不要把 `EXPLAIN` 的具体指令号写进测试断言：SQLite 声明字节码操作码属内部实现，会随版本微调[^sqlite-opcode]。验收应锚定查询输出、约束报错以及每连接开启的 `PRAGMA foreign_keys = ON`[^sqlite-fk]。
:::

## 总结

- 关系模型隔离逻辑语义与物理访问路径：底层索引和存储演化不改写逻辑结果，而视图维持逻辑独立性受限于自动可更新条件。
- SQL 默认采用多重集语义且不承诺隐式顺序：去重靠 `DISTINCT` 或去重集合算子，确定顺序靠带打破并列键的 `ORDER BY`。
- SQL 逻辑求值顺序（`FROM -> ON -> WHERE -> GROUP BY -> HAVING -> 窗口 -> SELECT -> DISTINCT -> ORDER BY -> LIMIT`）与三值逻辑解释多数语义陷阱：`WHERE`/`ON` 丢弃 `UNKNOWN` 而 `CHECK` 放行 `UNKNOWN`，右侧含 NULL 时，作为单独 WHERE 条件的标量 NOT IN 无法筛出任何行。
- 声明式约束、最小权限 RBAC/视图与参数化分别守住库内不变式、对象授权与输入语法边界，进程模型与按算子计量的 `work_mem` 决定并发内存上限。

下一篇[《数据库内核（二）：ER 建模、函数依赖与规范化》](/posts/database-internals/relational-modeling-normalization/)回到设计起点：如何从业务规则抽取 ER 模型、通过属性闭包求解候选键，并在无损连接与依赖保持之间做出可验证的拆表取舍？

## 延伸阅读

- Joseph M. Hellerstein、Michael Stonebraker、James Hamilton，[Architecture of a Database System](https://people.eecs.berkeley.edu/~prabal/teaching/resources/eecs582/hellerstein01dbarch.pdf)（*Foundations and Trends in Databases*, 2007）——进程模型、查询优化、事务并发与存储缓冲区的系统架构综述
- Avi Silberschatz、Henry F. Korth、S. Sudarshan，[Database System Concepts（第七版，第 2–4 章讲义）](https://www.db-book.com/slides-dir/index.html)——关系代数、SQL 语义与完整性约束的系统化讲义
- [PostgreSQL 18 文档：The Path of a Query](https://www.postgresql.org/docs/18/query-path.html) 与 [SQLite VDBE 字节码引擎说明](https://www.sqlite.org/opcode.html)——分别对照服务器进程火山执行器与嵌入式字节码寄存器机

[^codd]: [A Relational Model of Data for Large Shared Data Banks](https://research.ibm.com/publications/a-relational-model-of-data-for-large-shared-data-banks)——提出关系的集合抽象、无序性以及物理与逻辑数据独立性的划分。

[^algebra]: [Database System Concepts 第七版第 2 章讲义](https://db-book.com/slides-dir/PDF-dir/ch2.pdf)介绍关系模式、键、选择、投影、笛卡尔积与集合运算。

[^pg-select]: [PostgreSQL 18: SELECT](https://www.postgresql.org/docs/18/sql-select.html)——定义 `ALL`/`DISTINCT` 多重集行为、`FROM/JOIN` 补空、逻辑求值阶段、`GROUP BY` 空值等价归组及 `ORDER BY` 排序契约（相关细节另见 [Table Expressions](https://www.postgresql.org/docs/18/queries-table-expressions.html) 与 [Sorting Rows](https://www.postgresql.org/docs/18/queries-order.html)）。

[^pg-constraints]: [PostgreSQL 18: Constraints](https://www.postgresql.org/docs/18/ddl-constraints.html)——阐明 `PRIMARY KEY`、`UNIQUE`（含 `NULLS NOT DISTINCT`）、`CHECK` 放行 `UNKNOWN` 的语义，以及参照动作与 `DEFERRABLE` 时机。

[^sqlite-types]: [SQLite: Datatypes In SQLite](https://www.sqlite.org/datatype3.html)——说明动态类型亲和（type affinity）机制以及 `CREATE TABLE ... STRICT` 表的强类型检查（建表语法另见 [CREATE TABLE](https://www.sqlite.org/lang_createtable.html)）。 [STRICT Tables §2](https://sqlite.org/stricttables.html)说明无损类型转换条件。

[^sqlite-fk]: [SQLite: Foreign Key Support](https://sqlite.org/foreignkeys.html)——说明外键约束默认按连接关闭、须由 `PRAGMA foreign_keys = ON` 启用及参照动作行为。

[^pg-logical]: [PostgreSQL 18: Logical Operators](https://www.postgresql.org/docs/18/functions-logical.html)——给出 `AND`、`OR`、`NOT` 在 `TRUE`/`FALSE`/`UNKNOWN` 下的三值逻辑真值表。

[^sqlite-null]: [SQLite: NULL Handling](https://sqlite.org/nulls.html)——说明 DISTINCT 与 UNION 的去重行为。普通比较和 IN 的三值逻辑见 [SQLite 表达式](https://www.sqlite.org/lang_expr.html#the_in_and_not_in_operators)，分组键中 NULL 的处理见 [SELECT 的聚合规则](https://www.sqlite.org/lang_select.html#resultset)。

[^pg-subquery]: [PostgreSQL 18: Subquery Expressions](https://www.postgresql.org/docs/18/functions-subquery.html)——定义 `EXISTS`/`NOT EXISTS` 与 `IN`/`NOT IN` 的语义及右端含 NULL 时，匹配与无匹配两种情况下的不同结果。

[^pg-view]: [PostgreSQL 18: CREATE VIEW](https://www.postgresql.org/docs/18/sql-createview.html)——规定视图展开、自动可更新条件、`WITH CHECK OPTION`（`LOCAL`/`CASCADED`）及 `security_invoker` 属性（重写机制另见 [Views and the Rule System](https://www.postgresql.org/docs/18/rules-views.html)）。

[^sqlite-view]: [SQLite: CREATE VIEW](https://www.sqlite.org/lang_createview.html)——说明 SQLite 原生视图只读，需通过 `INSTEAD OF` 触发器实现可更新逻辑。

[^pg-rbac]: [PostgreSQL 18: Privileges](https://www.postgresql.org/docs/18/ddl-priv.html)——定义对象权限模型，配合 [Database Roles](https://www.postgresql.org/docs/18/user-manag.html) 与 [Schemas](https://www.postgresql.org/docs/18/ddl-schemas.html) 说明角色继承、模式 `USAGE` 及 PostgreSQL 15 起默认收回 `PUBLIC` 建表权的边界。

[^pg-prepare]: [PostgreSQL 18: PREPARE](https://www.postgresql.org/docs/18/sql-prepare.html)——说明预处理语句将 SQL 编译与参数绑定解耦；协议层 `Parse`/`Bind`/`Execute` 流程见 [Extended Query Message Flow](https://www.postgresql.org/docs/18/protocol-flow.html)。

[^py-bind]: [Python 3: sqlite3 Placeholders](https://docs.python.org/3/library/sqlite3.html#how-to-use-placeholders-to-bind-values-in-sql-queries)——说明通过 `?` 占位符绑定标量参数而非字符串拼接。

[^db-arch]: [Architecture of a Database System](https://people.eecs.berkeley.edu/~prabal/teaching/resources/eecs582/hellerstein01dbarch.pdf)——比较每连接进程与线程池模型，并梳理查询、事务、锁与缓冲存储组件的协同架构。

[^pg-arch]: [PostgreSQL 18: Architectural Fundamentals](https://www.postgresql.org/docs/18/tutorial-arch.html)——说明主守护进程 `postmaster` 与每连接后端进程模型（连接上限配置见 [Connections and Authentication](https://www.postgresql.org/docs/18/runtime-config-connection.html)）。

[^sqlite-arch]: [SQLite: Serverless](https://sqlite.org/serverless.html)——描述嵌入式库在同一应用进程地址空间内直接操作存储文件的边界。

[^pg-query]: [PostgreSQL 18: The Path of a Query](https://www.postgresql.org/docs/18/query-path.html)——阐述 `Parse -> Analyze -> Rewrite -> Plan -> Execute` 五阶段查询生命周期。

[^pg-planner]: [PostgreSQL 18: Planner/Optimizer](https://www.postgresql.org/docs/18/planner-optimizer.html)——概述规划器基于统计信息评估访问路径、连接顺序与计划代价的机制。

[^pg-memory]: [PostgreSQL 18: Resource Consumption](https://www.postgresql.org/docs/18/runtime-config-resource.html#RUNTIME-CONFIG-RESOURCE-MEMORY)——定义集群共享的 `shared_buffers` 与按单个排序/哈希算子分配的 `work_mem` 预算语义。

[^sqlite-opcode]: [SQLite: The SQLite Bytecode Engine](https://www.sqlite.org/opcode.html)——说明 VDBE 寄存器与游标指令集；`EXPLAIN` 格式随版本演进的兼容性声明见 [EXPLAIN](https://www.sqlite.org/lang_explain.html)。
[^derived-algebra]: [Georgia Tech CS 4420，Relational Model，第 48 页](https://faculty.cc.gatech.edu/~jarulraj/courses/4420-f21/slides/02-relational-model.pdf#page=48)列出除法与聚合；本文的双重差集由除法的“对所有商品都成立”条件推得。
