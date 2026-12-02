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

数据库可以沿主键逆序读取，也可以先用二级索引找出用户 7 的订单，再回表检查状态。两条路径访问的页数可能相差很多，返回结果仍须满足同一条 SQL 的筛选、排序和条数要求。这是[数据库内核系列](/series/database-internals/)的起点：先看查询承诺返回什么，再看引擎怎样兑现这个承诺。

## 关系模型与数据独立性

### 关系模式、关系实例与属性域

1970 年，Codd 提出关系模型，把逻辑数据结构与底层存储组织、记录顺序及索引路径分开[^codd]。关系名为 $R$，含 $n$ 个属性（attribute）。第 $i$ 个属性 $A_i$ 的取值范围 $D_i$ 称为域（domain），$n$ 称为元数（arity）。这些信息构成**关系模式**（relation schema）。把属性固定为序列 $(A_1, \dots, A_n)$ 时，数据库在某一时刻实际存有的元组集合 $r(R)$ 常记作有序笛卡尔积的子集：

$$
r(R) \subseteq D_1 \times D_2 \times \dots \times D_n
$$

每个元素 $t \in r(R)$ 是元组（tuple），总数 $\lvert r(R) \rvert$ 为基数（cardinality）。上式只是按固定列序记写的数学便利；在纯关系模型中，元组本质上是“属性名到原子域值”的无序映射 $\{A_i \mapsto v_i \mid v_i \in D_i\}$（不依赖属性排列顺序），也不允许在单元格内嵌套重复列表——这一前提也是[第一范式设计约束](/posts/database-internals/relational-modeling-normalization/#从第一范式到第四范式)的出发点[^codd][^algebra]。

落到具体引擎，域约束转为列类型，但严格程度各异：PostgreSQL 在解析分析（Parse/Analyze）与绑定阶段按静态列类型严格校验输入（如 `INTEGER`、`TEXT`、`NUMERIC`）[^pg-types]；SQLite 默认使用动态**类型亲和**（type affinity），允许把文本存入 `INTEGER` 列，自 3.37.0 起可声明 `STRICT` 表。对其中的 `INTEGER` 列，文本 `'123'` 可无损转换并以整数存储，`'abc'` 则触发类型约束错误[^sqlite-types]。

此外，纯关系模型与 SQL 在**集合语义**（set semantics）和**多重集语义**（multiset / bag semantics）上存在一处根本分叉：

| 关系模型概念 | SQL 对应形式 | 语义差异与常见误区 |
| --- | --- | --- |
| 关系模式 $R(A_1, \dots, A_n)$ | `CREATE TABLE` | SQL 列具有固定位置序，`SELECT *` 受列序变化影响 |
| 关系实例 $r(R)$ | 当前表内行集合 | 数学关系无重复元组；SQL 无主键表允许完全相同的行 |
| 投影去重 $\pi$ | `SELECT DISTINCT` | 默认 `SELECT` 实为 `SELECT ALL`，保留重复以省去去重代价[^pg-select] |
| 元组无序 | 仅 `ORDER BY` 确立顺序 | 无 `ORDER BY` 时，“第一行”或 `LIMIT 3` 均属未定义顺序[^pg-select] |

表有主键时，`SELECT status FROM orders` 仍可能返回多条相同的 `'pending'`。投影要去重，可写 `SELECT DISTINCT`。`UNION`、`INTERSECT` 和 `EXCEPT` 默认也会去重（若需保留重复行，须显式写 `UNION ALL` 等 `ALL` 变体）[^pg-select]。

同样，`LIMIT 3` 只限制行数，返回顺序由 `ORDER BY` 决定。若多笔订单的创建时间可能相同，可以用唯一的 `id` 打破并列，写作 `ORDER BY created_at DESC, id DESC`。[游标分页](/posts/api-engineering/pagination-filtering-batch-queries/)会用这两个排序键确定下一页从哪里继续。

### 键约束与参照完整性动作

数据库靠键（key）与参照完整性（referential integrity）把唯一性和跨表归属下沉到引擎内部：

- 超键（superkey）是能唯一标识元组的属性集；**候选键**（candidate key）是不含多余属性的极小超键。设计者从中选定**主键**（primary key），其余候选键应同时保证唯一且非空，例如声明 `UNIQUE NOT NULL`[^algebra][^pg-constraints]。
- `PRIMARY KEY` 等价于 `UNIQUE` 加 `NOT NULL`。单独声明 `UNIQUE` 时，标准 SQL 与 PostgreSQL 默认把 `NULL` 视作互不相等，允许出现多个 `NULL`；PostgreSQL 15 起可写 `UNIQUE NULLS NOT DISTINCT` 将多个空值视为冲突——此时表中最多仍允许存在 1 个 `NULL`（第二个 `NULL` 会冲突；若要彻底禁止空值，仍须配合 `NOT NULL`）[^pg-constraints]。
- **外键**（foreign key）要求子表非空引用列值必须在父表候选键中存在；删改父表键时的联动规则由参照动作裁决[^pg-constraints][^sqlite-fk]：

| 参照动作 | 父表 `UPDATE`/`DELETE` 触发时的行为 | 工程语义与时机边界 |
| --- | --- | --- |
| `RESTRICT` | 只要存在子行引用，立即拒绝操作 | 不可延迟校验，适合严格审计链路[^pg-constraints] |
| `NO ACTION` | 默认动作；检查时刻仍存在悬空引用则拒绝 | PostgreSQL 声明 `DEFERRABLE` 后可推迟到 `COMMIT` 校验[^pg-constraints] |
| `CASCADE` | 自动级联删除子行或同步改写子表外键值 | 删除主记录可能静默抹除大批历史关联行 |
| `SET NULL` | 将子表外键列置为 `NULL` | 要求子表外键列允许为空 |
| `SET DEFAULT` | 将子表外键列重置为列默认值 | 重置后仍须满足外键规则；在默认 `MATCH SIMPLE` 下，复合外键只要任一列为 `NULL` 即跳过匹配检查（`MATCH FULL` 则要求全空或全非空且匹配父行）[^pg-constraints] |

### 物理数据独立性与逻辑数据独立性

Codd 在 1970 年提出了屏蔽内部存储布局、记录顺序与访问路径变化的数据独立性思想[^codd]；随后的 ANSI/X3/SPARC 三层模式框架（1975 年草案、1978 年正式报告）将其体系化为内模式、概念模式与外模式三层抽象，并明确区分了两级数据独立性[^ansi-sparc]：

- **物理数据独立性**（physical data independence）指改变索引、页格式或分区方式时，应用 SQL 无需修改且逻辑结果不变[^ansi-sparc]——底层结构将在[存储布局与缓冲池](/posts/database-internals/storage-pages-tuples-heap-files/#为什么按页访问存储介质与行列布局)和[索引组织与访问路径](/posts/database-internals/indexes-btree-lsm-concurrency/#索引组织分类与访问路径选择)展开。
- **逻辑数据独立性**（logical data independence）指概念表结构演进（如将宽表拆为规范化多表）后，通过视图外模式向上保留兼容列与连接关系[^ansi-sparc][^pg-view]。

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
| 并 / 交 / 差 | $R \cup S,\; R \cap S,\; R - S$ | 要求元数相同且域相容的集合运算 | `UNION`、`INTERSECT`、`EXCEPT` |
| 除法 | $R \div S$ | 找出在 $R$ 中与 $S$ 全部元组皆配对的键 | 双重 `NOT EXISTS` 或分组计数相等 |
| 广义聚合 | ${}_G\gamma_F(R)$ | 按 $G$ 分组并计算聚合函数 $F$ | `GROUP BY G` + `COUNT/SUM` |

**关系除法**（relational division）可以找出买齐礼包全部条目的客户。设已购清单 $R$ 的两列是客户编号 $c$ 和商品编号，礼包 $S$ 只存商品编号。先从 $R$ 取出客户集合 $K$，再求出尚未购买的配对 $M$[^algebra]：

$$
\begin{aligned}
K &= \pi_c(R), \\
M &= (K \times S) - R, \\
R \div S &= K - \pi_c(M).
\end{aligned}
$$

最后减去至少缺一件商品的客户，对应 SQL 中的双重 `NOT EXISTS`（不存在该客户没买过的礼包商品）。注意两点边界：第一，$K = \pi_c(R)$ 只覆盖至少买过一件商品的客户，零订单客户不会进入 $K$；第二，若除数礼包为空集 $S = \emptyset$，则 $K \times S = \emptyset$、$M = \emptyset$，数学除法退化为整个 $K$（而在 SQL 中对 `customers` 表写双重 `NOT EXISTS` 时，因空集全称量词恒真，会返回全部客户，包括零订单客户）。

再看如何统计每位姓名以 `L` 开头的客户有多少笔待支付订单。设 $C_L = \sigma_{\text{name LIKE 'L\%'}}(\rho_c(\text{customers}))$ 为姓名以 `L` 开头的客户集合，$O_p = \sigma_{\text{status = 'pending'}}(\rho_o(\text{orders}))$ 为待支付订单集合，$\theta$ 为连接条件 $c.\text{id} = o.\text{customer\_id}$，将连接结果记为 $J$，再按客户编号统计订单数：

$$
\begin{gathered}
J = C_L \bowtie_\theta O_p, \\
{}_{c.\text{id}}\gamma_{\text{COUNT}(o.\text{id})}(J).
\end{gathered}
$$

这里采用内连接 $\bowtie_\theta$，因此待支付订单数为 0 的 `L` 开头客户会被 $J$ 丢弃；若要保留并计为 `0`，须改用 `LEFT JOIN` 配合 `COUNT(o.id)`。先执行下推选择 $\sigma$ 再做 $\bowtie$，能大幅压低中间元组数而不改变结果——这类等价规则正是[查询逻辑重写与等价变换](/posts/database-internals/query-processing-execution/#逻辑查询重写与等价变换)的理论基础[^opt-equiv][^pg-planner]。

### SQL 的逻辑求值顺序

SQL 语法把 `SELECT` 写在最前，而逻辑求值却从上下文定义与数据源层层推进[^pg-select]：

0. `WITH`（公共表表达式，CTE）：先绑定非递归或递归子查询名称，作为后续 `FROM` 的虚拟输入[^pg-select]。
1. `FROM` / `JOIN`：按从左到右的左结合顺序（或显式括号）配对数据源；多表连续 `JOIN ... ON` 时，外连接不能与内连接或过滤条件随意跨界重结合，否则会破坏补空语义[^pg-select]。
2. `ON`：筛选当前连接对；外连接（如 `LEFT JOIN`）中右表无匹配的左行予以保留，右列补 `NULL`[^pg-select]。
3. `WHERE`：对虚拟中间表逐行过滤，仅留 `TRUE`。此时尚未分组，不能写聚合函数，也看不到 `SELECT` 列别名。
4. `GROUP BY` 与聚合：按分组键折叠行并计算 `COUNT`、`SUM` 等聚合值。
5. `HAVING`：仅留使条件为 `TRUE` 的分组。
6. 窗口函数：按 `OVER (...)` 窗口帧计算，不折叠行数。
7. `SELECT`：计算投影表达式并绑定 `AS alias` 别名。
8. `DISTINCT`：对投影结果去重。
9. `UNION` / `INTERSECT` / `EXCEPT`：合并各分支结果集；`INTERSECT` 优先级高于 `UNION` 与 `EXCEPT`，不带 `ALL` 时跨分支去重[^pg-select]。
10. `ORDER BY`：按排序键重排输出。可用独立的 `SELECT` 列别名（如 `ORDER BY alias`），但标准 SQL 与 PostgreSQL 不允许把别名写进表达式（如 `ORDER BY alias + 1`）；在 `GROUP BY` 查询中只能按分组键、聚合或函数依赖列排序；在集合运算后，PostgreSQL 只允许按输出列名或列序号排序而不接受任意表达式[^pg-select]。若使用了 `DISTINCT`，PostgreSQL 严格要求所有 `ORDER BY` 表达式都出现在 `SELECT` 列表里（如 `SELECT DISTINCT status FROM orders ORDER BY id` 会报错），而 SQLite 仍允许按未投影列 `id` 排序[^pg-select][^sqlite-null]。
11. `LIMIT` / `OFFSET`（或 `FETCH FIRST`）：截取输出窗口。

### 三值逻辑与 NULL 陷阱

`NULL` 表示未知或缺失。普通标量比较（如 `=`、`<>`、`<`）有一侧为 `NULL` 时得到 `UNKNOWN`。测试空值使用 `IS NULL`，空值安全的相等比较使用 `IS NOT DISTINCT FROM`。成员测试 `IN` 相当于对多个等值比较取 `OR`：`1 IN (1, NULL)` 为真，`2 IN (1, NULL)` 为未知，`2 IN (1, 3)` 为假；`NOT IN` 对这三个结果分别取反，得到假、未知、真[^pg-subquery][^sqlite-null]。

| $A$ | $B$ | $A \text{ AND } B$ | $A \text{ OR } B$ | $\text{NOT } A$ |
| --- | --- | --- | --- | --- |
| `TRUE` | `TRUE` | `TRUE` | `TRUE` | `FALSE` |
| `TRUE` | `FALSE` | `FALSE` | `TRUE` | `FALSE` |
| `TRUE` | `UNKNOWN` | `UNKNOWN` | `TRUE` | `FALSE` |
| `FALSE` | `FALSE` | `FALSE` | `FALSE` | `TRUE` |
| `FALSE` | `UNKNOWN` | `FALSE` | `UNKNOWN` | `TRUE` |
| `UNKNOWN` | `UNKNOWN` | `UNKNOWN` | `UNKNOWN` | `UNKNOWN` |

关键陷阱在于 **SQL 不同子句将三值逻辑折叠为二值放行的方式并不一致**[^pg-constraints][^pg-logical][^sqlite-null]：

- `WHERE`、`HAVING`、`JOIN ON`：只放行 `TRUE`，丢弃 `FALSE` 与 `UNKNOWN`。
- `CHECK` 约束：仅拒绝 `FALSE`，当条件求值为 `UNKNOWN` 时直接放行[^pg-constraints]。
- `GROUP BY`、`DISTINCT`、`UNION`、`ORDER BY`：把所有 `NULL` 视为等价同类归入同一组或同一排序位[^pg-select][^sqlite-null]。其中 `ORDER BY` 的默认空值位置因引擎而异：PostgreSQL 把 `NULL` 视作大于一切非空值（`ASC` 默认 `NULLS LAST`，`DESC` 默认 `NULLS FIRST`）[^pg-select]；SQLite 把 `NULL` 视作小于一切非空值（`ASC` 默认 `NULLS FIRST`，`DESC` 默认 `NULLS LAST`），两者均可用 `NULLS FIRST` / `NULLS LAST` 显式覆盖[^sqlite-null]。

用客户 `(7, 8, 9, 10)` 和订单 `(41, 7, 'pending')`、`(42, 7, 'pending')`、`(43, 8, 'paid')`、`(44, 9, NULL)`（客户 10 无任何订单）即可看清三个高频误区：

```sql
WITH customers(id) AS (VALUES (7), (8), (9), (10)),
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

- `ON` 与 `WHERE` 错位：把 `o.status = 'pending'` 留在 `ON` 中时，客户 8 因 `'paid' = 'pending'` 为 `FALSE` 落选，客户 9 因 `NULL = 'pending'` 为 `UNKNOWN` 落选，客户 10 本身没有任何订单行；三者在右表均无匹配却都保留补空行，返回 `(7, 2, 2)`、`(8, 0, 1)`、`(9, 0, 1)`、`(10, 0, 1)`。若将该条件移到 `WHERE`，第 3 步过滤会把补空行全部丢弃（`o.status` 均为 `NULL`），外连接退化成只返回 `(7, 2)` 的内连接[^pg-select]。
- `COUNT(o.id)` 与 `COUNT(*)` 分歧：`COUNT(*)` 计入补空行（客户 8、9、10 各得 `1`），`COUNT(o.id)` 只数非空值（各得 `0`）[^pg-select]。
- `NOT IN (NULL)` 静默归零与空集边界：若争议单表含 `(1, 8)` 和 `(2, NULL)`，`WHERE c.id NOT IN (SELECT customer_id FROM disputed_orders)` 等价于 `c.id <> 8 AND c.id <> NULL`——客户 8 的合取为 `FALSE`，客户 7、9、10 的合取为 `UNKNOWN`，因此没有客户通过 `WHERE`；反之，若右端子查询结果为空集，空合取使 `NULL NOT IN (empty)` 也求值为 `TRUE`，左行全部放行。改用 `NOT EXISTS` 才能安全还原差集[^pg-subquery]。

### EXISTS、IN 与 JOIN 的语义边界

把**半连接**（semijoin，$R \ltimes S$）记为“保留在 $S$ 中存在匹配行的 $R$ 元组”，**反半连接**（anti-semijoin，$R \triangleright S$）记为“保留在 $S$ 中不存在匹配行的 $R$ 元组”[^algebra]。在含 `NULL` 的 SQL 里，三类子查询与连接的代数对应并不相同：

| 写法 | 代数对应 | 1:N 关联时的行数行为 | 子查询含 `NULL` 或为空集时 |
| --- | --- | --- | --- |
| `INNER JOIN` | $R \bowtie S$ | 乘法放大：左行匹配 $k$ 条右行即输出 $k$ 行 | 两侧 `NULL` 不匹配，直接丢弃 |
| `IN` / `NOT IN` | `IN` 近半连接；可空 `NOT IN` 不等价 $R \triangleright S$ | 不放大行数：命中即保留左行 1 次 | 命中非空值时 `IN` 为 `TRUE`；无命中且含 `NULL` 时 `IN` 与 `NOT IN` 均为 `UNKNOWN`（`NOT IN` 归零）；右侧为空集时 `NULL NOT IN (empty)` 为 `TRUE`[^pg-subquery] |
| `EXISTS` / `NOT EXISTS` | $R \ltimes S$ / $R \triangleright S$ | 不放大行数：首条命中即可短路 | 子查询谓词的 `FALSE` 与 `UNKNOWN` 均视作不成立，`NOT EXISTS` 安全[^pg-subquery] |

## 视图、约束与访问权限边界

### 声明式约束的检查范围与时机

把约束只放在应用层，不仅会在后台脚本直接修数时失效，在并发请求下也无法守住唯一性：无论是在 `READ COMMITTED` 下“先查重后写入”，还是在 PostgreSQL 的 `REPEATABLE READ`（基于快照隔离 Snapshot Isolation）下各自读到旧快照再插入互不冲突的物理新行，都会发生写偏斜（详见[并发异常谱系与隔离级别对照](/posts/database-internals/transactions-isolation-anomalies/#并发异常谱系与隔离级别对照)），除非在引擎层声明 `UNIQUE` 约束或升级到 `SERIALIZABLE`[^pg-constraints][^pg-iso]。把 `NOT NULL`、`CHECK`、`UNIQUE`、`PRIMARY KEY` 与 `FOREIGN KEY` 下沉到引擎时须注意两点：第一，业务禁止空状态必须把 `CHECK` 与 `NOT NULL` 并列，以防 `NULL` 借 `UNKNOWN` 绕过检查[^pg-constraints]；第二，PostgreSQL 支持对唯一键和外键声明 `DEFERRABLE INITIALLY DEFERRED`，允许同事务内先交换键值再于 `COMMIT` 校验（`CHECK` 与 `NOT NULL` 不可延迟）[^pg-constraints]，而 SQLite 外键默认关闭，必须每条新连接显式执行 `PRAGMA foreign_keys = ON`[^sqlite-fk]。

### 视图、可更新性与 WITH CHECK OPTION

普通**视图**（view）给查询命名。PostgreSQL 在重写阶段展开视图，再与外层查询一起优化[^pg-view]。若要预先存下查询结果，可使用[物化视图](/posts/database-internals/denormalization-query-oriented-modeling/#物化视图增量维护与写热点分桶)，并另行规定刷新时机。普通视图能否直接写入，取决于引擎和视图定义。

- PostgreSQL 自动可更新视图与 `WITH CHECK OPTION`：若视图 `FROM` 仅引用单一基表（或可更新视图），且无 `GROUP BY`、`HAVING`、`DISTINCT`、`LIMIT`、集合运算、聚合或窗口函数，PostgreSQL 允许直接增删改并映射到底表[^pg-view]。对于带 `WHERE status = 'pending'` 的过滤视图，附加 `WITH CHECK OPTION`（可选 `LOCAL` 或 `CASCADED`）能防止插入 `'paid'` 后数据落库却从视图中“隐身”的越界写入[^pg-view]。
- SQLite 原生只读视图：SQLite 所有原生视图一律拒绝直接修改，如需写入须编写 `INSTEAD OF` 触发器手动拦截校验并写入底表[^sqlite-view]。

### 角色权限、模式隔离与参数化绑定

PostgreSQL 通过角色（role）、模式（schema）和对象权限落实**基于角色的访问控制**（role-based access control, RBAC）[^pg-rbac]：访问视图不仅需要视图上的 `SELECT`，还需所在模式的 `USAGE` 权限；自 PostgreSQL 15 起还默认收回了 `PUBLIC` 在 `public` 模式上的 `CREATE` 权限以防命名空间对象遮蔽（object shadowing）劫持[^pg-rbac]。此外，PostgreSQL 视图默认以视图所有者（view owner）身份校验基表权限（方便隐藏明细表、仅暴露汇总视图），但若基表启用了**行级安全策略**（row-level security, RLS）且需按实际调用者过滤，应为视图设置 `WITH (security_invoker = true)`[^pg-view]。

授权之外，客户端通过**预处理语句**（prepared statement）与参数占位符（`$1` 或 `?`）向驱动传递模板与绑定值[^pg-prepare][^py-bind]。以 PostgreSQL 的 Extended Query 协议为例，`Parse` 阶段仅解析带占位符的 SQL 模板并结合列类型推导 `$1` 类型[^pg-types]，`Bind` 阶段把参数作为标量装入槽位并选定执行计划，即便传入 `"7 OR 1=1"` 也绝不会重入词法解析改写语法树[^pg-prepare]。

```mermaid title="PostgreSQL Extended Query 中 Parse 与 Bind 的结构隔离" description="在 PostgreSQL Extended Query 协议（Parse -> Bind -> Execute）中，Parse 仅解析带占位符的 SQL 模板，Bind 将参数作为标量写入门户并选定 Generic 或 Custom 计划，无法改写语法结构。"
sequenceDiagram
 participant C as 客户端驱动
 participant S as PostgreSQL 后端
 C->>S: Parse（SQL 模板含占位符 $1）
 Note over S: Parse/Analyze 解析语法树并推导 $1 静态类型
 C->>S: Bind（绑定标量参数，如 7 或 '7 OR 1=1'）
 Note over S: 参数仅作标量绑定；选定 Generic 或 Custom 计划生成门户
 C->>S: Execute（执行已绑定的门户）
 S-->>C: DataRow / CommandComplete
```

需要把 PostgreSQL 与 SQLite 的预处理边界区分开：SQLite 的 `sqlite3_prepare_v2()` 在 `prepare` 阶段就直接把整条 SQL 编译成完整的字节码程序，后续 `sqlite3_bind_*()` 只往既定槽位填标量值并由 `sqlite3_step()` 推进，没有按每次绑定重新选计划的步骤[^sqlite-capi][^sqlite-opcode]。而在 PostgreSQL 中，默认 `plan_cache_mode = auto` 时，前 5 次执行会按实参生成专用计划（Custom Plan），第 6 次起若通用计划（Generic Plan）的估算代价不高于平均专用计划，便会复用参数无关的通用计划[^pg-prepare]。遇到极度倾斜的列（如 99% `'paid'`、1% `'pending'`）时，通用计划可能因按平均选择率估算而退化为全表扫描，此时可显式设置 `plan_cache_mode = force_custom_plan`[^pg-prepare]。

:::important[对象授权与参数绑定各守一道门]
参数绑定防的是“输入篡改 SQL 语法”，拦不住拥有过高权限的角色合法执行 `DELETE`；反之，即使角色只能查某视图，字符串拼接仍会让 `'7 OR 1=1'` 拖出全视图数据。**最小权限 RBAC/视图控制“能碰谁”，参数绑定确保“输入只是值”，两者不可互相替代**[^pg-rbac][^pg-prepare][^py-bind]。
:::

## 数据库系统架构与查询生命周期

### 进程模型：每连接进程、线程池与嵌入式引擎

客户端连上数据库时，后端运行载体决定隔离边界与并发内存成本[^db-arch]：

- **每连接进程模型**（process-per-connection model）：PostgreSQL 主进程 `postmaster` 在[传输层建连](/posts/networking/transport-tcp-udp-socket-quic/#连接建立三次握手)并认证后，为每个连接派生独立后端进程，各自拥有私有地址空间并通过共享内存协同访问缓冲池、锁表与预写日志缓冲[^pg-arch][^db-arch]。隔离强但千级空闲连接会抬高私有内存与上下文切换成本，生产常借助 PgBouncer 在事务池（`transaction` pooling）模式下复用后端连接。须注意，事务池会在事务边界把同一客户端切到不同后端进程，传统上会打断会话级命名预处理语句；PgBouncer 1.21.0 起设置 `max_prepared_statements > 0` 可透明追踪协议级命名预处理语句，但 SQL 显式 `PREPARE`/`EXECUTE` 仍受限于单个后端会话[^pgbouncer]。
- **线程池模型**（thread-pool model）：MySQL（InnoDB）等引擎在单进程内以[多线程](/posts/concurrency/parallelism-execution-units/#线程)服务连接，内存共享轻便，但依赖互斥锁、闩锁与线程池排队控制共享结构争用[^db-arch]。
- **嵌入式进程内引擎**（embedded in-process engine）：SQLite 不设独立守护进程，编译器、字节码虚拟机与页缓存全部链接进宿主[进程地址空间](/posts/concurrency/parallelism-execution-units/#进程)，靠操作系统文件锁协调跨进程读写[^sqlite-arch]，省去网络/IPC 序列化却将写锁竞争留在本地文件锁边界。

### 查询生命周期与核心子系统协作

SQL 文本进入引擎后依次经过解析、语义分析、重写、代价规划、执行算子并与事务和缓冲存储子系统协同[^db-arch][^pg-query]。其中语义分析阶段查询的元数据（表、列、索引与约束定义）就存放在**系统目录**（system catalog）中——无论 PostgreSQL 的 `pg_class` 还是 SQLite 的 `sqlite_schema`，其本质都是可用关系操作与 SQL 查询的关系表[^pg-catalog][^sqlite-schema]：

```mermaid title="从 SQL 到结果集的执行路径" description="认证后的 SQL 依次经过解析、分析、重写和规划；执行器经访问方法向缓冲池读写页帧（缺页时从磁盘读入）并逐层返回结果。COMMIT 前同步落盘 WAL 后再返回客户端，脏页则由后台异步写回数据文件。"
flowchart TB
 client["连接与认证"] --> parse["解析 SQL 语法树"]
 parse --> analyze["查系统目录（pg_class / sqlite_schema）<br/>解析名称与类型"]
 analyze --> rewrite["重写查询<br/>展开视图"]
 rewrite --> plan["结合统计信息<br/>选择物理计划"]
 plan --> exec["执行器运行算子<br/>使用快照与锁"]
 exec -->|发起扫描或修改| access["访问方法<br/>堆扫描或索引扫描"]
 access -->|请求页帧| buffer["缓冲池读写数据页"]
 disk["数据文件"] -.->|缺页读入| buffer
 buffer -->|返回页帧| access
 access -->|返回元组| exec
 exec -->|只读查询返回| result["向客户端返回行或状态"]
 buffer -->|修改页先记日志| wal["WAL 缓冲与日志文件"]
 wal -->|COMMIT 同步 fsync| result
 wal -.->|异步检查点与后台刷脏<br/>确保 WAL 先于脏页落盘| disk
 class client actor
 class analyze,plan,exec state
 class buffer,wal,disk resource
 class result result
```

PostgreSQL 与 SQLite 在五阶段上的具体对应如下[^pg-query][^pg-types][^pg-planner][^sqlite-opcode]：

| 阶段 | PostgreSQL 实现 | SQLite 实现 | 核心产出 |
| --- | --- | --- | --- |
| 词法语法解析 | Parser | Tokenizer + Lemon Parser | 抽象语法树 |
| 语义分析 | Analyzer（解析目录与类型推导） | Code Generator 符号解析 | 绑定目录对象与列类型 |
| 规则重写 | Rewriter（展开视图与规则） | 视图内联展开为子查询 | 消解视图后的查询树 |
| 代价规划 | Planner | Query Planner | 扫描路径、连接序与算子选择 |
| 计划执行 | Executor（拉取式火山算子树） | **虚拟数据库引擎**（Virtual Database Engine, VDBE）字节码寄存器机 | 流式返回结果行或状态 |

执行器之下的各层机制将由本系列后续文章逐一剖析：[火山与向量化执行](/posts/database-internals/query-processing-execution/#查询执行模型从-volcano-到向量化)、[槽位页与堆元组布局](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)、[B+ 树分裂与并发闩锁](/posts/database-internals/indexes-btree-lsm-concurrency/#索引并发控制b-link-与闩锁耦合)、[两阶段封锁](/posts/database-internals/transactions-isolation-anomalies/#锁管理器多粒度封锁与两阶段协议)、[MVCC 快照判定](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照结构与元组可见性判定)以及[WAL 先写规则与崩溃恢复](/posts/database-internals/wal-aries-crash-recovery/#wal-先写规则日志格式与组提交)。

### 共享缓冲与工作内存预算

看清架构后就能理解 PostgreSQL 两类核心内存参数的设计分工[^pg-memory]：

- `shared_buffers`（共享缓冲区）：实例级共享内存页缓存，所有后端共同读写磁盘页缓存；因同时存在操作系统页缓存，PostgreSQL 文档建议 1 GB 以上专用服务器可从系统物理内存的 25% 起步再做基准调优，写回策略详见[缓冲池管理与写回边界](/posts/database-internals/storage-pages-tuples-heap-files/#缓冲池管理替换策略与写回边界)[^pg-memory]。
- `work_mem` 是排序或哈希等操作开始写临时文件前的基本预算。哈希操作的预算还要乘以 `hash_mem_multiplier`，见[外部排序与连接算子](/posts/database-internals/query-processing-execution/#外部排序聚合与三大连接算子)[^pg-memory]。

关键预算陷阱在于 **`work_mem` 按算子实例计数而非按连接计数**[^pg-memory]：一条含 3 个哈希连接和 1 次排序的查询在一个会话内即可并发开辟多份 `work_mem`，开启并行工作进程时还会成倍放大。未用连接池约束并发查询数而盲目调大 `work_mem`，极易在并发分析查询下触及**内存溢出杀手**（OOM killer）杀停实例。

## 实验：在 SQLite 与 PostgreSQL 18 中验证语义边界

### SQLite 内存库验证：三值逻辑、STRICT 与 VDBE

以下 Python 3 + `sqlite3` 脚本无需外部服务，兼容 Python 3.9 及以上版本与 SQLite 3.37.0+（`STRICT` 表特性），在同一内存库内顺序验证：`CHECK` 三值逻辑与 `STRICT`/外键约束、`LEFT JOIN`（含零订单客户 10）、`GROUP BY` 空值归组、`NOT IN` 含 `NULL` 与空子查询边界、视图只读与 `INSTEAD OF` 写守卫、`DISTINCT ... ORDER BY` 方言差异、参数绑定以及 VDBE 字节码 `p5` 标记[^py-bind][^sqlite-opcode]。保存为 `query_lifecycle_3vl.py` 后运行 `python3 query_lifecycle_3vl.py`：

```python title="query_lifecycle_3vl.py"
from __future__ import annotations

from contextlib import closing
import platform
import sqlite3

SCHEMA_SQL = """
    CREATE TABLE customers (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id),
        status TEXT CHECK (status IN ('pending', 'paid'))
    ) STRICT;
    CREATE TABLE disputed_orders (
        id INTEGER PRIMARY KEY,
        customer_id INTEGER
    ) STRICT;
    CREATE TABLE empty_disputed (
        customer_id INTEGER
    ) STRICT;

    INSERT INTO customers VALUES
        (7, 'Lin'),
        (8, 'Wu'),
        (9, 'Zhou'),
        (10, 'Chen');
    INSERT INTO orders VALUES
        (41, 7, 'pending'),
        (42, 7, 'pending'),
        (43, 8, 'paid'),
        (44, 9, NULL);
    INSERT INTO disputed_orders VALUES (1, 8), (2, NULL);
"""


def format_sqlite_error(err: sqlite3.Error) -> str:
    """Format SQLite error consistently across Python 3.9+ and 3.11+."""
    name = getattr(err, "sqlite_errorname", None)
    if name and name != "unknown":
        return f"{name}: {err}"
    return f"{type(err).__name__}: {err}"


def verify_constraints_and_strict(db: sqlite3.Connection) -> None:
    """Verify STRICT typing, FK enforcement, and CHECK 3VL pass-on-UNKNOWN."""
    # CHECK rejects FALSE ('cancelled') while passing UNKNOWN (NULL)
    null_row = db.execute("SELECT id, status FROM orders WHERE id = 44").fetchone()
    assert null_row == (44, None)
    print("CHECK passed NULL:", null_row)
    try:
        db.execute("INSERT INTO orders VALUES (45, 9, 'cancelled')")
    except sqlite3.IntegrityError as err:
        print("CHECK rejected 'cancelled':", format_sqlite_error(err))

    # STRICT performs lossless conversion ('10' -> 10) inside a temporary savepoint
    db.execute("SAVEPOINT strict_probe")
    db.execute("INSERT INTO orders VALUES (45, '10', 'paid')")
    coerced = db.execute(
        "SELECT typeof(customer_id), customer_id FROM orders WHERE id = 45"
    ).fetchone()
    db.execute("ROLLBACK TO strict_probe")
    db.execute("RELEASE strict_probe")
    assert coerced == ("integer", 10)
    print("STRICT lossless coercion ('10'):", coerced)

    # STRICT rejects non-numeric text into INTEGER; FK rejects missing parent
    cases = [
        ("STRICT rejected 'abc'", "INSERT INTO orders VALUES (45, 'abc', 'pending')"),
        ("FK rejected missing parent", "INSERT INTO orders VALUES (45, 999, 'pending')"),
    ]
    for label, sql in cases:
        try:
            db.execute(sql)
        except sqlite3.IntegrityError as err:
            print(f"{label}:", format_sqlite_error(err))


def verify_three_valued_logic(db: sqlite3.Connection) -> None:
    """Verify LEFT JOIN ON vs WHERE, GROUP BY NULLs, and NOT IN vs NOT EXISTS."""
    # Customer 8 fails ON with FALSE, 9 with UNKNOWN, 10 has zero orders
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
    assert on_rows == [(7, 2, 2), (8, 0, 1), (9, 0, 1), (10, 0, 1)]
    assert where_rows == [(7, 2)]
    print("LEFT JOIN filter in ON:", on_rows)
    print("LEFT JOIN filter in WHERE:", where_rows)

    # GROUP BY folds multiple NULLs into one group (using temporary second NULL row)
    db.execute("SAVEPOINT group_probe")
    db.execute("INSERT INTO orders VALUES (45, 9, NULL)")
    grouped_nulls = db.execute("""
        SELECT status, COUNT(*) FROM orders
        GROUP BY status
        ORDER BY status NULLS FIRST
    """).fetchall()
    db.execute("ROLLBACK TO group_probe")
    db.execute("RELEASE group_probe")
    assert grouped_nulls == [(None, 2), ("paid", 1), ("pending", 2)]
    print("GROUP BY NULL grouping:", grouped_nulls)

    # NOT IN with NULL returns [], empty subquery makes NULL NOT IN (empty) TRUE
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
    empty_not_in = db.execute(
        "SELECT NULL NOT IN (SELECT customer_id FROM empty_disputed)"
    ).fetchone()
    assert not_in_rows == []
    assert not_exists_rows == [(7,), (9,), (10,)]
    assert empty_not_in == (1,)
    print("NOT IN (with NULL):", not_in_rows)
    print("NOT EXISTS:", not_exists_rows)
    print("NULL NOT IN (empty):", empty_not_in)


def verify_views_and_dialect(db: sqlite3.Connection) -> None:
    """Verify read-only native views, INSTEAD OF guards, and DISTINCT ordering."""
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
        print("Guarded view rejected 'paid':", format_sqlite_error(err))

    db.execute("INSERT INTO pending_orders VALUES (46, 8, 'pending')")
    summary = db.execute("SELECT * FROM pending_summary ORDER BY customer_id").fetchall()
    assert summary == [(7, 2), (8, 1)]
    print("pending_summary after valid insert:", summary)

    # SQLite allows DISTINCT + ORDER BY on unprojected column (PostgreSQL rejects this)
    distinct_statuses = db.execute(
        "SELECT DISTINCT status FROM orders ORDER BY id"
    ).fetchall()
    print("SQLite DISTINCT ORDER BY unprojected id:", distinct_statuses)


def verify_binding_and_vdbe(db: sqlite3.Connection) -> None:
    """Verify parameter binding isolation and inspect compiled VDBE bytecode."""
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

    print("\nVDBE bytecode:")
    target_sql = (
        "SELECT id, status FROM orders WHERE customer_id = ? AND status = 'pending'"
    )
    for addr, opcode, p1, p2, p3, p4, p5, comment in db.execute(
        "EXPLAIN " + target_sql, (7,)
    ):
        note = f"  # {comment}" if comment else ""
        print(
            f"{addr:>2}  {opcode:<11} p1={p1:<2} p2={p2:<2} p3={p3:<3} "
            f"p4={str(p4):<11} p5={p5:<2} ({p5:#04x}){note}"
        )


def main() -> None:
    print("Python:", platform.python_version(), "| SQLite:", sqlite3.sqlite_version)
    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("PRAGMA foreign_keys = ON")
        assert db.execute("PRAGMA foreign_keys").fetchone() == (1,)
        db.executescript(SCHEMA_SQL)
        verify_constraints_and_strict(db)
        verify_three_valued_logic(db)
        verify_views_and_dialect(db)
        verify_binding_and_vdbe(db)


if __name__ == "__main__":
    main()
```

下面是在 macOS 上实测得到的输出（以 Python 3.14.0 + SQLite 3.51.2 为例；字节码编号与操作码随 SQLite 版本微调）：

```text
Python: 3.14.0 | SQLite: 3.51.2
CHECK passed NULL: (44, None)
CHECK rejected 'cancelled': SQLITE_CONSTRAINT_CHECK: CHECK constraint failed: status IN ('pending', 'paid')
STRICT lossless coercion ('10'): ('integer', 10)
STRICT rejected 'abc': IntegrityError: cannot store TEXT value in INTEGER column orders.customer_id
FK rejected missing parent: SQLITE_CONSTRAINT_FOREIGNKEY: FOREIGN KEY constraint failed
LEFT JOIN filter in ON: [(7, 2, 2), (8, 0, 1), (9, 0, 1), (10, 0, 1)]
LEFT JOIN filter in WHERE: [(7, 2)]
GROUP BY NULL grouping: [(None, 2), ('paid', 1), ('pending', 2)]
NOT IN (with NULL): []
NOT EXISTS: [(7,), (9,), (10,)]
NULL NOT IN (empty): (1,)
Read-only view (pending_orders): cannot modify pending_orders because it is a view
Read-only view (pending_summary): cannot modify pending_summary because it is a view
Guarded view rejected 'paid': SQLITE_CONSTRAINT_TRIGGER: WITH CHECK OPTION violated: status must be pending
pending_summary after valid insert: [(7, 2), (8, 1)]
SQLite DISTINCT ORDER BY unprojected id: [('pending',), ('paid',), (None,)]
Unsafe interpolation rows: [(41,), (42,), (43,), (44,), (46,)]
Bound parameter rows: []
Legitimate bound param (7): [(41,), (42,)]

VDBE bytecode:
 0  Init        p1=0  p2=12 p3=0   p4=None        p5=0  (0x00)
 1  OpenRead    p1=0  p2=3  p3=0   p4=3           p5=0  (0x00)
 2  Rewind      p1=0  p2=11 p3=0   p4=None        p5=0  (0x00)
 3  Column      p1=0  p2=1  p3=1   p4=None        p5=0  (0x00)
 4  Ne          p1=2  p2=10 p3=1   p4=BINARY-8    p5=84 (0x54)
 5  Column      p1=0  p2=2  p3=1   p4=None        p5=0  (0x00)
 6  Ne          p1=3  p2=10 p3=1   p4=BINARY-8    p5=82 (0x52)
 7  Rowid       p1=0  p2=4  p3=0   p4=None        p5=0  (0x00)
 8  Column      p1=0  p2=2  p3=5   p4=None        p5=0  (0x00)
 9  ResultRow   p1=4  p2=2  p3=0   p4=None        p5=0  (0x00)
10  Next        p1=0  p2=3  p3=0   p4=None        p5=1  (0x01)
11  Halt        p1=0  p2=0  p3=0   p4=None        p5=0  (0x00)
12  Transaction p1=0  p2=0  p3=7   p4=0           p5=1  (0x01)
13  Variable    p1=1  p2=2  p3=0   p4=None        p5=0  (0x00)
14  String8     p1=0  p2=3  p3=0   p4=pending     p5=0  (0x00)
15  Goto        p1=0  p2=1  p3=0   p4=None        p5=0  (0x00)
```

运行输出与底部字节码完整串起了前文机制：

- 三值逻辑、STRICT 与视图守卫：订单 `44` 凭借 `NULL` 通过 `CHECK`，`'cancelled'` 触发约束报错；`STRICT` 表无损转换 `'10'` 为整数，拒绝 `'abc'` 与不存在的外键 `999`；`LEFT JOIN` 在 `ON` 保留了 `8`（`FALSE`）、`9`（`UNKNOWN`）和零订单客户 `10`，移到 `WHERE` 后全部退化丢弃；`GROUP BY` 将两行 `NULL` 归入同一组；`NOT IN` 遇 `NULL` 返回 `[]`，而空子查询上 `NULL NOT IN (empty)` 求值为 `1`（`TRUE`）；原生视图拒绝写入，加装 `INSTEAD OF` 触发器后拦住 `'paid'` 并让合法写入汇入 `pending_summary`[^sqlite-view]。
- VDBE 寄存器机与动态/静态类型差异：不同于 PostgreSQL 算子计划树，SQLite 把查询编译为指令 `0..15` 的字节码程序[^sqlite-opcode]。`0 Init` 跳到 `12 Transaction` 开事务，`13 Variable` 把第 1 个 `?` 参数装入寄存器 `2`，`14 String8` 把 `'pending'` 装入寄存器 `3`，`15 Goto` 跳回 `1 OpenRead`；循环体逐行比对列与寄存器 `2`、`3`，不相等或遇到 `NULL` 时通过 `Ne` 跳至 `Next`。注意两条 `Ne` 的 `p5` 标志位：`84`（`0x54` = `SQLITE_JUMPIFNULL | SQLITE_AFF_INTEGER`）与 `82`（`0x52` = `SQLITE_JUMPIFNULL | SQLITE_AFF_TEXT`）分别携带目标列的比较亲和与空值跳转控制[^sqlite-opcode]。传入 `"7 OR 1=1"` 时，`Variable` 仅把它作为标量装入寄存器 `2`；在 SQLite 中，该文本无法无损转为整数，按动态存储类顺序 `INTEGER < TEXT` 判定不等并返回 `[]`（不会报错）[^py-bind]；而在 PostgreSQL 中，`$1` 已在 `Parse`/`Analyze` 阶段推导为静态 `integer` 类型，传入 `"7 OR 1=1"` 会直接因整数输入语法无效而拒绝执行[^pg-types]。

同一脚本在 Python 3.9.6 + SQLite 3.54.0 下也能直接运行通过：Python 3.11 之前的 `sqlite3` 尚未提供 `sqlite_errorname`，错误前缀会回退输出 `IntegrityError`（在 Python 3.14 中 `SQLITE_CONSTRAINT_DATATYPE` 的 `sqlite_errorname` 返回 `'unknown'`，同样由 `format_sqlite_error` 回退到 `IntegrityError`）；而 SQLite 3.54.0 在 `OpenRead` 之后会多出一行 `2 Explain ... p4=SCAN orders`，使后续指令地址顺延 +1。

:::caution[SQLite 方言与内部字节码的稳定边界]
不要把 `EXPLAIN` 的具体指令号写进测试断言：SQLite 声明字节码操作码属内部实现，会随版本微调[^sqlite-opcode]。验收应锚定查询输出、约束报错以及每连接开启的 `PRAGMA foreign_keys = ON`[^sqlite-fk]。
:::

### PostgreSQL 18 对照验证脚本（psql）

下面这段可在 `psql` 中直接执行的脚本包裹在 `BEGIN; ... ROLLBACK;` 事务内，并用 `SAVEPOINT` 隔离预期报错语句，不会在库中留下测试对象（需注意若当前登录账号并非超级用户，创建 `demo_alice` 需具备 `CREATEROLE` 与 `SET ROLE` 权限，或改用已有低权限角色）：

```sql title="pg18_semantics_check.sql"
BEGIN;

CREATE SCHEMA demo_pg18;
SET LOCAL search_path TO demo_pg18;

-- 1. UNIQUE NULLS NOT DISTINCT allows one NULL, rejects the second NULL
CREATE TABLE coupons (
    id INT PRIMARY KEY,
    code TEXT UNIQUE NULLS NOT DISTINCT
);
INSERT INTO coupons VALUES (1, NULL);
SAVEPOINT sp_unique_null;
INSERT INTO coupons VALUES (2, NULL);  -- Expected error: 23505 unique_violation
ROLLBACK TO SAVEPOINT sp_unique_null;

-- 2. DEFERRABLE INITIALLY DEFERRED defers uniqueness check until swap finishes
CREATE TABLE queue_slots (
    id INT PRIMARY KEY,
    slot_no INT,
    CONSTRAINT uq_slot UNIQUE (slot_no) DEFERRABLE INITIALLY DEFERRED
);
INSERT INTO queue_slots VALUES (1, 10), (2, 20);
UPDATE queue_slots SET slot_no = 20 WHERE id = 1;  -- Transient duplicate allowed
UPDATE queue_slots SET slot_no = 10 WHERE id = 2;  -- Restores uniqueness
SET CONSTRAINTS uq_slot IMMEDIATE;                 -- Passes deferred check

-- 3. Updatable view + WITH CHECK OPTION + security_invoker = true with RLS
CREATE ROLE demo_alice NOLOGIN;
GRANT USAGE ON SCHEMA demo_pg18 TO demo_alice;

CREATE TABLE items (
    id INT PRIMARY KEY,
    owner_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'paid'))
);
ALTER TABLE items ENABLE ROW LEVEL SECURITY;
CREATE POLICY items_owner ON items
    FOR SELECT USING (owner_name = current_user);

CREATE VIEW pending_items
    WITH (security_invoker = true) AS
    SELECT id, owner_name, status FROM items
    WHERE status = 'pending'
    WITH LOCAL CHECK OPTION;

INSERT INTO items VALUES (1, 'demo_alice', 'pending'), (2, 'demo_bob', 'pending');
GRANT SELECT ON items, pending_items TO demo_alice;

SAVEPOINT sp_check_opt;
INSERT INTO pending_items VALUES (3, 'demo_alice', 'paid');  -- Expected: 44000
ROLLBACK TO SAVEPOINT sp_check_opt;

SET LOCAL ROLE demo_alice;
SELECT id, owner_name FROM pending_items;  -- Sees only id = 1 under invoker RLS
RESET ROLE;

-- 4. SELECT DISTINCT + ORDER BY unprojected column (rejected in PG, allowed in SQLite)
SAVEPOINT sp_distinct_order;
SELECT DISTINCT status FROM items ORDER BY id;  -- Expected error: 42P10
ROLLBACK TO SAVEPOINT sp_distinct_order;

-- 5. PREPARE / EXECUTE: inferred $1 integer type rejects string payload
PREPARE find_item AS
    SELECT id, status FROM items WHERE id = $1;
EXECUTE find_item(1);
SAVEPOINT sp_bad_param;
EXECUTE find_item('1 OR 1=1');  -- Expected error: 22P02 invalid integer syntax
ROLLBACK TO SAVEPOINT sp_bad_param;
DEALLOCATE find_item;

ROLLBACK;
```

上述五段语句分别对应前文讨论的 PostgreSQL 18 语义契约（本地未安装 `psql` 实跑，行为依据 PostgreSQL 18 官方文档）：

1. `UNIQUE NULLS NOT DISTINCT`：第 1 行 `(1, NULL)` 成功写入，第 2 行 `(2, NULL)` 触发唯一键冲突（SQLSTATE `23505`），证明“空值不区分”依然最多容纳 1 个 `NULL`[^pg-constraints]。
2. `DEFERRABLE INITIALLY DEFERRED`：两条 `UPDATE` 在中间状态曾同时出现 `slot_no = 20`，交换完成后通过 `SET CONSTRAINTS ... IMMEDIATE` 触发延后校验并放行[^pg-constraints]。
3. 自动可更新视图与隔离边界：`pending_items` 插入 `'paid'` 时因违反 `WITH LOCAL CHECK OPTION` 报错（SQLSTATE `44000`）[^pg-view]；切至 `demo_alice` 查询时，因开启了 `security_invoker = true`，基表权限与 RLS 策略按调用者 `demo_alice` 校验而仅返回 `id = 1`（若保留默认 `false`，则会绕过调用者身份按视图属主评估）[^pg-view]。
4. `SELECT DISTINCT ... ORDER BY` 严格校验：排序键 `id` 未出现在 `SELECT` 去重列中，PostgreSQL 拒绝执行（SQLSTATE `42P10`），与前文 SQLite 放行该查询形成直接对照[^pg-select]。
5. `PREPARE` / `EXECUTE` 与静态类型检查：即使未显式写出 `(INT)`，`Parse`/`Analyze` 也会根据 `id = $1` 推导出 `$1` 为 `integer`；传入 `1` 正常返回，传入 `'1 OR 1=1'` 则直接因整数输入格式错误被拒（SQLSTATE `22P02`），不同于 SQLite 按动态类型比对返回空集[^pg-prepare][^pg-types]。

## 总结

- 关系模型隔离逻辑语义与物理访问路径：底层索引和存储演化不改写逻辑结果，而视图维持逻辑独立性受限于自动可更新条件与调用者安全上下文。
- SQL 默认采用多重集语义且不承诺隐式顺序：去重靠 `DISTINCT` 或去重集合算子（`UNION`、`INTERSECT`、`EXCEPT`），确定顺序靠带打破并列键的 `ORDER BY`。
- SQL 逻辑求值顺序（`WITH -> FROM -> ON -> WHERE -> GROUP BY -> HAVING -> 窗口 -> SELECT -> DISTINCT -> 集合运算 -> ORDER BY -> LIMIT`）与三值逻辑解释多数语义陷阱：`WHERE`/`ON` 丢弃 `UNKNOWN` 而 `CHECK` 放行 `UNKNOWN`，右侧含 `NULL` 时，作为单独 `WHERE` 条件的 `NOT IN` 子查询无法筛出任何行（而右侧为空集时 `NULL NOT IN (empty)` 为 `TRUE`）。
- 声明式约束、最小权限 RBAC/视图与参数化分别守住库内不变式、对象授权与输入语法边界，进程模型、连接池事务复用策略与按算子计量的 `work_mem` 决定并发内存与计划缓存行为。

下一篇[《数据库内核（二）：ER 建模、函数依赖与规范化》](/posts/database-internals/relational-modeling-normalization/)回到设计起点：如何从业务规则抽取 ER 模型、通过属性闭包求解候选键，并在无损连接与依赖保持之间做出可验证的拆表取舍？

## 延伸阅读

- Joseph M. Hellerstein、Michael Stonebraker、James Hamilton，[Architecture of a Database System](https://dsf.berkeley.edu/papers/fntdb07-architecture.pdf)（*Foundations and Trends in Databases*, 2007）——进程模型、查询优化、事务并发与存储缓冲区的系统架构综述
- Avi Silberschatz、Henry F. Korth、S. Sudarshan，[Database System Concepts（第七版，讲义目录）](https://www.db-book.com/slides-dir/index.html)——关系代数、SQL 语义、查询优化与完整性约束的系统化讲义
- [PostgreSQL 18 文档：The Path of a Query](https://www.postgresql.org/docs/18/query-path.html) 与 [SQLite VDBE 字节码引擎说明](https://www.sqlite.org/opcode.html)——分别对照服务器进程火山执行器与嵌入式字节码寄存器机

[^codd]: [A Relational Model of Data for Large Shared Data Banks](https://research.ibm.com/publications/a-relational-model-of-data-for-large-shared-data-banks)——Codd (1970) 提出关系的无序集合抽象、原子域及访问路径与记录顺序的数据独立性原则。

[^algebra]: [Database System Concepts 第七版第 2 章讲义](https://www.db-book.com/slides-dir/PDF-dir/ch2.pdf)——介绍关系模式、键、基本关系代数算子以及关系除法（含双重差集等价式）与聚合扩展算子。

[^pg-types]: [PostgreSQL 18: Data Types](https://www.postgresql.org/docs/18/datatype.html)、[Type Conversion](https://www.postgresql.org/docs/18/typeconv.html) 与 [The Parser Stage](https://www.postgresql.org/docs/18/parser-stage.html)——说明静态列类型、解析分析（Parse/Analyze）阶段的类型推导及参数类型校验。

[^sqlite-types]: [SQLite: Datatypes In SQLite](https://www.sqlite.org/datatype3.html) 与 [STRICT Tables §2](https://sqlite.org/stricttables.html)——说明动态类型亲和（type affinity）机制、`CREATE TABLE ... STRICT` 强类型检查及无损类型转换条件（建表语法见 [CREATE TABLE](https://www.sqlite.org/lang_createtable.html)）。

[^pg-select]: [PostgreSQL 18: SELECT](https://www.postgresql.org/docs/18/sql-select.html)——定义 `WITH`、`ALL`/`DISTINCT`、`FROM/JOIN` 补空、逻辑求值阶段、`GROUP BY` 空值等价归组及 `ORDER BY`（含空值默认序、独立别名与 `DISTINCT`/集合运算排序限制），另见 [Table Expressions](https://www.postgresql.org/docs/18/queries-table-expressions.html)、[Combining Queries](https://www.postgresql.org/docs/18/queries-union.html) 与 [Sorting Rows](https://www.postgresql.org/docs/18/queries-order.html)。

[^pg-constraints]: [PostgreSQL 18: Constraints](https://www.postgresql.org/docs/18/ddl-constraints.html) 与 [SET CONSTRAINTS](https://www.postgresql.org/docs/18/sql-set-constraints.html)——阐明 `PRIMARY KEY`、`UNIQUE`（含 `NULLS NOT DISTINCT`）、`CHECK` 放行 `UNKNOWN` 的语义，以及复合外键 `MATCH SIMPLE`/`MATCH FULL` 与 `DEFERRABLE` 延迟校验时机。

[^sqlite-fk]: [SQLite: Foreign Key Support](https://sqlite.org/foreignkeys.html)——说明外键约束默认按连接关闭、须由 `PRAGMA foreign_keys = ON` 启用及参照动作行为。

[^ansi-sparc]: [The ANSI/X3/SPARC DBMS Framework Report of the Study Group on Database Management Systems](https://doi.org/10.1016/0306-4379(78)90001-7)（Tsichritzis & Klug, *Information Systems*, 1978，汇总 1975 年草案）——确立内、概念、外三层模式架构以及物理与逻辑两级数据独立性划分。

[^pg-view]: [PostgreSQL 18: CREATE VIEW](https://www.postgresql.org/docs/18/sql-createview.html)——规定视图展开、自动可更新条件、`WITH CHECK OPTION`（`LOCAL`/`CASCADED`）及 `security_invoker` 属性（重写机制另见 [Views and the Rule System](https://www.postgresql.org/docs/18/rules-views.html)）。

[^opt-equiv]: [Database System Concepts 第七版第 16 章讲义：Query Optimization](https://www.db-book.com/slides-dir/PDF-dir/ch16.pdf)——系统梳理关系代数等价变换规则，包括选择下推 $\sigma$ 与连接重排。

[^pg-planner]: [PostgreSQL 18: Planner/Optimizer](https://www.postgresql.org/docs/18/planner-optimizer.html)——概述规划器基于统计信息评估访问路径、连接顺序与计划代价及谓词下推优化的机制。

[^sqlite-null]: [SQLite: NULL Handling](https://sqlite.org/nulls.html)——说明 `DISTINCT`、`UNION` 及 `ORDER BY` 默认空值排序行为（`ASC` 默认 `NULLS FIRST`）；普通比较和 `IN` 的三值逻辑见 [SQLite 表达式](https://www.sqlite.org/lang_expr.html#the_in_and_not_in_operators)，分组键中 `NULL` 的处理与 `ORDER BY` 规则见 [SELECT](https://www.sqlite.org/lang_select.html)。

[^pg-subquery]: [PostgreSQL 18: Subquery Expressions](https://www.postgresql.org/docs/18/functions-subquery.html)——定义 `EXISTS`/`NOT EXISTS` 与 `IN`/`NOT IN` 的语义及右端含 `NULL` 或为空集时的不同结果。

[^pg-logical]: [PostgreSQL 18: Logical Operators](https://www.postgresql.org/docs/18/functions-logical.html)——给出 `AND`、`OR`、`NOT` 在 `TRUE`/`FALSE`/`UNKNOWN` 下的三值逻辑真值表。

[^pg-iso]: [PostgreSQL 18: Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)——说明 `READ COMMITTED` 的语句级快照与 `REPEATABLE READ`（快照隔离）下的写偏斜边界及 `SERIALIZABLE` 保障。

[^sqlite-view]: [SQLite: CREATE VIEW](https://www.sqlite.org/lang_createview.html)——说明 SQLite 原生视图只读，需通过 `INSTEAD OF` 触发器实现可更新逻辑。

[^pg-rbac]: [PostgreSQL 18: Privileges](https://www.postgresql.org/docs/18/ddl-priv.html)——定义对象权限模型，配合 [Database Roles](https://www.postgresql.org/docs/18/user-manag.html) 与 [Schemas](https://www.postgresql.org/docs/18/ddl-schemas.html) 说明角色继承、模式 `USAGE` 及 PostgreSQL 15 起默认收回 `PUBLIC` 建表权的边界。

[^pg-prepare]: [PostgreSQL 18: PREPARE](https://www.postgresql.org/docs/18/sql-prepare.html)——说明预处理语句的模板编译、前 5 次专用计划与第 6 次起的通用计划切换（`plan_cache_mode`）；协议层 `Parse`/`Bind`/`Execute` 流程见 [Extended Query Message Flow](https://www.postgresql.org/docs/18/protocol-flow.html)。

[^py-bind]: [Python 3: sqlite3 Placeholders](https://docs.python.org/3/library/sqlite3.html#how-to-use-placeholders-to-bind-values-in-sql-queries)——说明通过 `?` 占位符绑定标量参数而非字符串拼接。

[^sqlite-capi]: [SQLite C API: Compiling An SQL Statement (`sqlite3_prepare_v2`)](https://www.sqlite.org/c3ref/prepare.html) 与 [Binding Values (`sqlite3_bind_*`)](https://www.sqlite.org/c3ref/bind_blob.html)——说明 SQLite 在 `prepare` 阶段即生成完整字节码、`bind` 阶段仅向参数槽写入标量。

[^sqlite-opcode]: [SQLite: The SQLite Bytecode Engine](https://www.sqlite.org/opcode.html)——说明 VDBE 寄存器、游标与 `p5` 比较标记（如 `SQLITE_JUMPIFNULL` 与类型亲和标志）；`EXPLAIN` 格式随版本演进的兼容性声明见 [EXPLAIN](https://www.sqlite.org/lang_explain.html)。

[^db-arch]: [Architecture of a Database System](https://dsf.berkeley.edu/papers/fntdb07-architecture.pdf)（Hellerstein, Stonebraker & Hamilton, 2007）——比较每连接进程与线程池模型，并梳理查询、事务、锁与缓冲存储组件的协同架构。

[^pg-arch]: [PostgreSQL 18: Architectural Fundamentals](https://www.postgresql.org/docs/18/tutorial-arch.html)——说明主守护进程 `postmaster` 与每连接后端进程模型（连接上限配置见 [Connections and Authentication](https://www.postgresql.org/docs/18/runtime-config-connection.html)）。

[^pgbouncer]: [PgBouncer Documentation: Features](https://www.pgbouncer.org/features.html) 与 [Configuration (`max_prepared_statements`)](https://www.pgbouncer.org/config.html#max_prepared_statements)——说明事务池模式下连接复用的状态边界，以及 1.21.0 起仅追踪协议级命名预处理语句而 SQL 级 `PREPARE` 仍绑定后端会话的限制。

[^sqlite-arch]: [SQLite: Serverless](https://sqlite.org/serverless.html)——描述嵌入式库在同一应用进程地址空间内直接操作存储文件的边界。

[^pg-query]: [PostgreSQL 18: The Path of a Query](https://www.postgresql.org/docs/18/query-path.html)——阐述 `Parse -> Analyze -> Rewrite -> Plan -> Execute` 五阶段查询生命周期。

[^pg-catalog]: [PostgreSQL 18: `pg_class`](https://www.postgresql.org/docs/18/catalog-pg-class.html)——说明 PostgreSQL 将表、索引、视图等关系对象元数据存放在可按关系表查询的系统目录中。

[^sqlite-schema]: [SQLite: The Schema Table (`sqlite_schema`)](https://www.sqlite.org/schematab.html)——说明 SQLite 以内部关系表 `sqlite_schema` 存储库内表、索引、视图和触发器定义。

[^pg-memory]: [PostgreSQL 18: Resource Consumption](https://www.postgresql.org/docs/18/runtime-config-resource.html#RUNTIME-CONFIG-RESOURCE-MEMORY)——定义集群共享的 `shared_buffers`（1 GB 以上专用服务器建议 25% 起步）与按单个排序/哈希算子分配的 `work_mem` 预算语义。
