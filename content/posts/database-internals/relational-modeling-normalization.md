---
title: "数据库内核（二）：ER 建模、函数依赖与规范化"
description: "用订单宽表说明 ER 建模、函数依赖与第一到第五范式，结合 PostgreSQL 18 DDL 与 SQLite 实验验证无损连接和依赖保持的取舍。"
publishDate: "2026-12-31T12:00:00+08:00"
tags: ["database", "python"]
---

订单 41 和 42 都买了商品 `P7`。商品目录把 `P7` 的名称从「青杯」（`'Blue Cup'`）改名为「海青杯」（`'Sea Blue Cup'`），运营只更新了订单 41 的宽表记录。按商品号查询时，两笔订单显示了不同名称。判定数据是否有误，得先问这列存的是什么：如果存的是成交时写在收据上的快照名，两笔记录可以不同；如果存的是当前目录名，两笔都应随目录改变。

在[《数据库内核（一）：关系模型、SQL 语义与系统架构》](/posts/database-internals/relational-architecture-query-lifecycle/#关系模型与数据独立性)中，我们看到主键与外键能够守住表内与跨表约束，却无法自动制止把多类实体揉进同一张宽表的冗余拷贝。本文假定 `product_name` 表示当前目录名、成交单价 `unit_price` 表示下单时刻的历史事实，从 ER 建模走到形式化规范化理论，再用 PostgreSQL 18 DDL 语法对照与 Python + SQLite 实验验证无损重构、虚假元组与 3NF/BCNF 的权衡。

## 从业务规则建立 ER 模型

### 实体集、属性分类与候选键

**实体—联系模型**（entity–relationship model，ER 模型）由 Chen 于 1976 年提出，用于在建表前划定业务事实的边界[^chen]。现实中可独立辨识的对象集合称为**实体集**（entity set），如买家（`Buyer`）、订单（`Order`）与商品（`Product`）；描述实体性质的字段称为**属性**（attribute），可分成三组结构特征[^chen][^er]：

- 简单属性与复合属性：`buyer_id` 不可再分；收货地址由省、市、街道与邮编组成，映射关系表时通常按查询需要拆为平铺列。
- 单值属性与多值属性：一笔订单仅有一个下单时间 `created_at`，但一位买家可以登记多个联系电话 `phone`。多值属性不可塞进逗号拼接串或横铺 `phone1, phone2` 列，应拆出独立表[^elmasri]。
- 存储属性与派生属性：单价 `unit_price` 与数量 `qty` 显式存储；订单总额是跨多行明细求和 $\sum_{n} (\text{qty}_{o,n} \times \text{unit\_price}_{o,n})$（求和索引 $n$ 遍历订单 $o$ 的全部行号）。PostgreSQL 18 的生成列（`GENERATED ALWAYS AS (...)`）默认类型已改为读时求值的 `VIRTUAL`（不占存储、不可直接建索引），显式声明 `STORED` 才会在写入时落盘并支持索引；两者表达式都必须仅使用 `IMMUTABLE` 函数并只引用同一行内的列，不能直接做跨行聚合[^pg-gen]。基础库默认不冗余保存跨行派生总额，何时用冗余换读取见[反规范化建模预算](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)。

能够唯一标识实体的属性集称为**超键**（superkey），不含多余属性的极小超键（minimal superkey，删去任一属性即失去唯一性）称为**候选键**（candidate key）——注意极小性考察的是属性集合不可再缩减，而非列数最少（minimum cardinality），同一张表完全可以同时存在单列代理键与多列天然复合候选键[^pg-constraints]。从中择一作主键时，天然键（natural key，如 `sku` 或 `(order_id, line_no)`）自带语义、减少额外索引与回表连接，但业务编码一旦允许改写就会波及子表外键；自增整数或 UUID 等代理键（surrogate key）稳定且外键较窄，却不能替天然候选键兜底——引入代理键后仍须对 `sku` 声明 `UNIQUE`，否则同一商品仍会被重复录入。键约束、空值判重（如 `UNIQUE NULLS NOT DISTINCT`）与外键参照动作细节见[键约束与参照完整性动作](/posts/database-internals/relational-architecture-query-lifecycle/#键约束与参照完整性动作)[^pg-constraints]。

若业务采用 `deleted_at` 软删除，直接在 `product(sku)` 上加 `UNIQUE` 会阻止重建同名商品；而写成 `UNIQUE (sku, deleted_at)` 又会因为 SQL 默认把多个 `NULL` 视作互异，放行多条 `deleted_at IS NULL` 的在售记录。PostgreSQL 中更稳妥的做法是建部分唯一索引（partial unique index），仅对活跃行强制唯一：`CREATE UNIQUE INDEX product_active_sku_uidx ON product (sku) WHERE deleted_at IS NULL`[^pg-partial]。

### 基数、参与度与弱实体建模

实体集间的关联抽象为**联系集**（relationship set），每条边同时约定**基数比**（cardinality ratio，1:1、1:N 或 M:N）与**参与度**（participation）[^er]：

- **完全参与**（total participation）：实体集内每个成员都必须至少参与一次该联系，如每笔订单必有一位买家（映射为非空外键 `NOT NULL`）。
- **部分参与**（partial participation）：允许实体暂不参与该联系，如新注册买家尚未下单、商品尚未售出，或订单尚未开票（`1 : 0..1`）[^er]。

订单域还包含一类依附关系：`OrderLine`（订单明细）。同一笔订单允许同一款商品因分批或不同折扣拆成两行发货，因此 `(order_id, sku)` 不一定唯一；系统为每笔订单的明细从 1 开始局部编号 `line_no`。脱离所属订单，单独一个 `line_no = 1` 无法识别行身份——这类没有独立全局主键、靠**标识联系**（identifying relationship）依附于强实体的集合称为**弱实体集**（weak entity set），其局部编号 `line_no` 称为**部分键**（partial key）[^er]。

遵循 Silberschatz 等人的 ER 记法，完全参与与存在依赖使用无箭头粗实线表示，避免箭头在 `1` 端与 `N` 端之间产生语义倒置；所有 `1:N` 联系统一按“1 端 → 联系 → N 端”方向连接，多值属性则直接附着在所有者实体旁而不标注会引发外键矛盾的 `1:N` 基数比[^er]：

```mermaid mobile-direction="TB" title="订单领域的概念 ER 模型" description="矩形表示强实体集，双边矩形表示弱实体集订单明细，菱形表示统一按 1:N 方向连接的联系集，胶囊节点表示多值属性。无箭头粗实线表示完全参与或存在依赖，无箭头细实线表示部分参与与属性连接；实体内首行为主键（或部分键），次行为非键属性。"
flowchart LR
 buyer["买家 Buyer<br/>PK: buyer_id<br/>buyer_name"]
 phone(["联系电话（多值）<br/>phone"])
 order["订单 Order<br/>PK: order_id<br/>created_at"]
 line[["订单明细 OrderLine（弱实体）<br/>部分键: line_no<br/>qty · unit_price"]]
 product["商品 Product<br/>PK: sku<br/>product_name"]
 places{"下单<br/>1 : N"}
 contains{"包含明细<br/>标识 · 1 : N"}
 refers{"对应明细<br/>1 : N"}
 buyer ---|多值属性| phone
 buyer ---|1 · 部分| places
 places ===|N · 完全| order
 order ---|1 · 部分| contains
 contains ===|N · 存在依赖| line
 product ---|1 · 部分| refers
 refers ===|N · 完全| line
 class buyer actor
 class order,product,phone resource
 class places,contains,refers state
 class line result
```

### ISA 继承层次、七步映射与 PostgreSQL 18 DDL

当业务出现子类分化（如支付 `Payment` 特化为银行卡 `CardPayment` 与对公转账 `BankTransfer`），需在 ISA 继承层次上显式约定不相交/重叠（一条父实体至多属一子类还是可兼属多子类）以及完全/部分覆盖（是否必须归入某子类）[^er]。由 ER 模型落地为关系表的标准七步映射法按以下顺序转换[^elmasri]：

1. 强实体：每类强实体建表，展平复合属性，选定主键并为其余候选键加 `UNIQUE`。
2. 弱实体：建表并引入所属强实体主键作非空外键，与部分键组成复合主键，例如 `PRIMARY KEY (order_id, line_no)`[^elmasri][^pg-constraints]。
3. 1:1 联系：将外键与 `UNIQUE` 约束置于完全参与的一端（如 `invoice.order_id UNIQUE NOT NULL`）；若两侧均稀疏部分参与可另建联系表[^elmasri]。
4. 1:N 联系：在 `N` 端表中存 `1` 端外键；`N` 端完全参与则加 `NOT NULL`（如 `orders.buyer_id`）。
5. M:N 联系：独立建关联表，以两端主键组成外键及复合主键并存放联系属性。
6. 多值属性：单独建表存放“所有者主键 + 属性值”，例如 `buyer_phone(buyer_id, phone)`，将两列联合作为复合主键[^elmasri]。
7. 多元联系与 ISA 继承：三元及以上联系单独建表；ISA 继承通常在三种映射策略中权衡落地[^elmasri][^fowler-inh]：

| ISA 映射方案 | 表结构组织 | 约束与查询取舍 |
| --- | --- | --- |
| 类表继承（ER 分表） | 父表存公共列，各子类表以 `父类 PK` 兼作 PK 与 FK | 无空值浪费、子类约束清楚；查全貌需 `LEFT JOIN` 子类[^fowler-inh] |
| 具体表继承（仅子类建表） | 不建父表，将公共列复制进每张子类表 | 查单子类零连接；难以用单一外键指向全体父类记录[^elmasri] |
| 单表继承（STI） | 合并为一张大表，加鉴别列 `kind` 与全部子类可空列 | 查询零连接；需靠条件 `CHECK` 防止错填无关子类列[^pg-constraints][^fowler-inh] |

单表继承把所有子类字段平铺在一张表里，密集出现的 `NULL` 值与列顺序还会放大空值位图和结构体对齐填充开销，底层布局见[堆元组头、空值位图与内存对齐填充](/posts/database-internals/storage-pages-tuples-heap-files/#堆元组头空值位图与内存对齐填充)。

下面的 PostgreSQL 18 DDL 片段仅用于对照语法语义（不附带虚构运行输出），展示软删除部分唯一索引与默认 `VIRTUAL` vs `STORED` 生成列的边界[^pg-gen][^pg-partial]：

```sql title="pg18_ddl_semantics.sql"
CREATE TABLE product (
    sku text PRIMARY KEY,
    product_name text NOT NULL,
    deleted_at timestamptz
);
CREATE UNIQUE INDEX product_active_sku_uidx
    ON product (sku) WHERE deleted_at IS NULL;

CREATE TABLE order_line (
    order_id bigint NOT NULL,
    line_no integer NOT NULL,
    sku text NOT NULL REFERENCES product (sku),
    qty integer NOT NULL CHECK (qty > 0),
    unit_price integer NOT NULL CHECK (unit_price >= 0),
    -- PG 18 defaults GENERATED ALWAYS AS to VIRTUAL (no storage, not indexable).
    line_amount bigint GENERATED ALWAYS AS (qty::bigint * unit_price) VIRTUAL,
    -- STORED persists in the heap tuple (adds tuple width) and supports indexes.
    line_amount_stored bigint GENERATED ALWAYS AS (qty::bigint * unit_price) STORED,
    PRIMARY KEY (order_id, line_no)
);
```

:::note[历史快照属性与实时引用属性的分界]
建模关键在于辨清事实寿命：`unit_price` 存下单瞬间的成交价，目录改价时绝不能倒改历史订单；而 `product_name` 若定义为当前目录名，则只随 `product` 变化。保留成交快照是业务规则要求，而非规范化失误。
:::

## 函数依赖、公理与属性闭包

### 函数依赖定义、空值边界与三类异常

**函数依赖**（functional dependency，FD）用来形式化检验一张表是否混装了多类事实[^codd][^codd2][^design]。古典函数依赖理论建立在无空值关系模型之上（每个属性均取自确定的非空域）。设 $R$ 为关系模式，$X, Y \subseteq R$。称 $X \to Y$ 在 $R$ 上成立，当且仅当对 $R$ 的每个合法实例 $r(R)$，任意元组 $t_1, t_2 \in r$ 若满足 $t_1[X] = t_2[X]$，则必有 $t_1[Y] = t_2[Y]$：

$$
t_1[X] = t_2[X] \implies t_1[Y] = t_2[Y].
$$

函数依赖代表跨越全体合法状态的不变式，而非样本数据里的偶然相关[^design]：今天库里只有一位买家叫 `Lin`，绝不意味着 $\text{buyer\_name} \to \text{buyer\_id}$ 成立。工程上把函数依赖翻译为 SQL 约束时，还须堵住 `NULL` 的两处语义缺口：其一，标准 SQL 与 PostgreSQL 默认 `UNIQUE` 把多个 `NULL` 视为互不相等，除非显式声明 `UNIQUE NULLS NOT DISTINCT` 或将决定项列设为 `NOT NULL`；其二，复合外键默认采用 `MATCH SIMPLE`——只要外键各列中出现任意一个 `NULL`，引擎就直接放行而不再匹配父表（要求全有或全无空值须声明 `MATCH FULL`），详见[键约束与参照完整性动作](/posts/database-internals/relational-architecture-query-lifecycle/#键约束与参照完整性动作)[^pg-constraints]。

回到订单宽表 $R$。把七个统一列记为：$o = \text{order\_id}$、$n = \text{line\_no}$、$b = \text{buyer\_id}$、$\text{bn} = \text{buyer\_name}$、$s = \text{sku}$、$\text{pn} = \text{product\_name}$、$p = \text{unit\_price}$。这四类业务事实给出依赖集 $F$：

$$
\begin{aligned}
\{o, n\} &\to \{s, p\} \\
o &\to b \\
b &\to \text{bn} \\
s &\to \text{pn}
\end{aligned}
$$

当四类事实共用一张宽表时，修改、插入与删除一类事实都会牵连其他事实[^design]：

- 修改异常：`P7` 每卖出一次就复制一份 `product_name`，漏改一行便造成名称分裂。
- 插入异常：尚未售出过的新品 `P9` 因明细主键 `(order_id, line_no)` 非空，不伪造假订单就无法录入目录。
- 删除异常：删除 `P7` 最后一笔明细会顺带抹去该商品的目录档案。

### Armstrong 公理与导出规则

从显式规则 $F$ 逻辑蕴含的全体依赖构成**闭包**（closure）$F^+$。1974 年 Armstrong 证明只需三条公理即可可靠且完备地推出全部 $F^+$[^armstrong][^design]：

- 自反律：若 $Y \subseteq X \subseteq R$，则 $X \to Y$（这类由包含关系成立的依赖称为**平凡函数依赖**，trivial FD）。
- 增广律：若 $X \to Y$，则对任意 $Z \subseteq R$ 有 $XZ \to YZ$。
- 传递律：若 $X \to Y$ 且 $Y \to Z$，则 $X \to Z$。

这组公理之所以可靠（sound），是因为三条规则在任何满足 $F$ 的关系实例上都恒真，不会凭空造出假依赖；之所以完备（complete），是因为对于任意不在公理闭包中的 $X \to Y$，总能构造一张仅含两行的反例表——两行在属性集 $X^+$ 上取值全相同、在 $R \setminus X^+$ 上全不同——该表满足 $F$ 中每一条规则却唯独违反 $X \to Y$，从而证明语义蕴含与公理推导等价[^armstrong][^design]。由此还可直接导出三条常用规则[^design]：

- 合并律：$X \to Y$ 且 $X \to Z \implies X \to YZ$（增广得 $X \to XY$ 与 $XY \to YZ$ 再传递）。
- 分解律：$X \to YZ \implies X \to Y$ 且 $X \to Z$（自反 $YZ \to Y$ 接传递）。
- 伪传递律：$X \to Y$ 且 $WY \to Z \implies WX \to Z$（增广 $W$ 得 $WX \to WY$ 再传递）。

### 属性闭包、候选键求解与正则覆盖

为了避免直接构造指数级膨胀的 $F^+$，算法转而计算属性集 $X$ 在 $F$ 下的**属性闭包**（attribute closure）$X^+$——即由 $X$ 决定的全体属性[^design]。不动点求解步骤如下：

1. 令 $\text{result} := X$。
2. 遍历 $F$ 中每条 $\alpha \to \beta$：若 $\alpha \subseteq \text{result}$，则令 $\text{result} := \text{result} \cup \beta$。
3. 重复第 2 步直至不再有新属性加入，返回 $X^+ = \text{result}$。

该过程至多循环 $\lvert R \rvert$ 轮即可停机；判定 $X \to Y \in F^+$ 只需检验 $Y \subseteq X^+$，判定 $X$ 是否超键只需检验 $X^+ = R$[^design]。

接下来用 $L / B / \text{RO}$ 划分法求解宽表 $R$ 的全部候选键（用 $\text{RO}$ 命名仅出现在右部的集合，避免与关系模式 $R$ 混淆）：

1. 先消去平凡部分并划分属性：对 $F$ 中每条 $\alpha \to \beta$，令 $\beta := \beta \setminus \alpha$ 并丢弃 $\beta = \emptyset$ 的规则（防止 $AB \to A$ 这样的平凡右部把 $A$ 误踢出必选集）。随后将 $R$ 划分为：从未出现在任何非平凡右部的集合 $L$（必属于每一个候选键）、仅出现在非平凡右部的集合 $\text{RO}$（不进入任何候选键）、两侧均出现的集合 $B$。本例中 $L = \{o, n\}$，$B = \{b, s\}$，$\text{RO} = \{\text{bn}, \text{pn}, p\}$。
2. 逐步计算 $\{o, n\}^+$：
   $$
   \{o, n\} \xrightarrow{o \to b} \{o, n, b\} \xrightarrow{b \to \text{bn}} \{o, n, b, \text{bn}\} \xrightarrow{\{o, n\} \to \{s, p\}} \{o, n, b, \text{bn}, s, p\} \xrightarrow{s \to \text{pn}} R.
   $$
3. 得出结论：当 $L^+ = R$ 时，$L = \{o, n\}$ 是唯一的候选键；若 $L^+ \neq R$，则按规模 $k = 1, 2, \dots, \lvert B \rvert$ 递增枚举子集 $S \subseteq B$，跳过任何已是已发现候选键超集的组合，凡满足 $(L \cup S)^+ = R$ 者即为候选键[^design]。

模式合成前，可以先化简依赖集。**正则覆盖**（canonical cover）$F_c$ 是与原集合 $F$ 逻辑等价（$F_c^+ = F^+$）、左部已合并且不含**无关属性**（extraneous attribute）的极简依赖集[^design]。检验某条 $\alpha \to \beta \in F$ 中属性 $A$ 是否无关时，左部与右部的测试方法并不对称：

- 左部无关（$A \in \alpha$）：用原依赖集 $F$ 检查 $\beta \subseteq (\alpha \setminus \{A\})^+_F$，若成立则 $A$ 在左部无关（其余规则足以补回 $A$）。
- 右部无关（$A \in \beta$）：必须先构造删去 $A$ 的新依赖集 $F' = (F \setminus \{\alpha \to \beta\}) \cup \{\alpha \to (\beta \setminus \{A\})\}$（若 $\beta \setminus \{A\} = \emptyset$ 则整条移除），再检查 $A \in \alpha^+_{F'}$；不能在原 $F$ 下测 $\alpha^+$，否则 $\alpha \to \beta$ 本身总能平凡推出 $A$[^design]。

注意正则覆盖并不唯一：消除无关属性的顺序不同，可能得到不同的极小依赖集（例如 $\{A \to B, B \to A, A \to C, B \to C\}$ 既可以保留 $A \to C$ 也可以保留 $B \to C$）。以 $A \to B$、$B \to C$ 与 $AB \to C$ 为例：在原集下 $\{A\}^+_F = \{A, B, C\} \supseteq \{C\}$，故 $AB \to C$ 左部可删去 $B$ 得 $A \to C$；接着在 $F' = \{A \to B, B \to C\}$ 下 $\{A\}^+_{F'} = \{A, B, C\} \ni C$，故 $A \to C$ 右部的 $C$ 也无关，整条移除，最终保留 $F_c = \{A \to B, B \to C\}$[^design]。

## 从第一范式到第四范式

### 第一范式（1NF）与原子域边界

**第一范式**（1NF）要求属性在所用关系模型中取原子值。订单的每一项商品都需独立查询、计数并引用商品目录时，应拆成“一行一项明细”[^codd]。PostgreSQL 允许在数组或 `jsonb` 列中保存结构化值，也允许 `CHECK` 用表达式检查其中的内容，例如对 `payload jsonb NOT NULL` 声明 `CHECK (jsonb_typeof(payload) = 'object')`。但需要逐项保证商品号存在于另一张表时，只有把 `sku` 放到明细列才能直接声明外键；半结构化文档字段的读写代价见[JSONB 写放大权衡](/posts/database-internals/denormalization-query-oriented-modeling/#jsonb半结构化文档与物理写放大)[^pg-constraints][^pg-json][^pg-arrays]。

### 第二范式（2NF）与部分依赖

定义 2NF 与 3NF 前先明确：**主属性**（prime attribute）指属于任意一个候选键的属性，并不局限于所选主键[^design]。**第二范式**（2NF）要求满足 1NF 且非主属性不得部分依赖于任何候选键[^codd2][^design]。订单宽表中候选键为 $\{o, n\}$，而 $o \to b \to \text{bn}$ 使 `buyer_id` 与 `buyer_name` 只依赖 $\{o, n\}$ 的真子集 $\{o\}$，故须先把订单主表 `orders` 拆出。

:::tip[自增代理主键不能自动满足 2NF 或 3NF]
给宽表增加 `id BIGSERIAL PRIMARY KEY` 后，表面上所有列都“依赖单列 `id`”，但业务天然组合 `(order_id, line_no)` 依然是候选键[^design]。2NF 与 3NF 检查的是全体候选键，加代理主键既消不掉 `order_id -> buyer_id` 的部分依赖，也消除不了商品名称的重复副本。
:::

### 第三范式（3NF）、BCNF 与投影检验

拆出订单主表后，`orders(o, b, bn)` 仍残留 $o \to b$ 与 $b \to \text{bn}$（$b$ 非超键、$\text{bn}$ 非主属性）的传递依赖；明细表也残留 $\{o, n\} \to s \to \text{pn}$。**第三范式**（3NF）规定：对 $F^+$ 中每条非平凡依赖 $X \to A$（单属性 $A \notin X$），必须满足 $X$ 是超键，或者 $A$ 是主属性[^codd2][^design]。拆出 `buyer(buyer_id, buyer_name)` 和 `product(sku, product_name)` 后，四张表的非平凡决定项全部是各自的键。

更严格的**巴斯—科德范式**（Boyce–Codd Normal Form，BCNF）删掉了“$A$ 为主属性”的豁免：对 $F^+$ 中每条非平凡依赖 $X \to Y$，$X$ 必须无条件是超键[^design]。BCNF 分解算法对当前子模式 $R_i$ 在投影依赖集 $\pi_{R_i}(F) = \{X \to Y \in F^+ \mid XY \subseteq R_i\}$ 中寻找违例 $X \to Y$（即 $X$ 不是 $R_i$ 的超键），常取 $Y = (X^+ \cap R_i) \setminus X$，把 $R_i$ 拆分为 $R_{i1} = X \cup Y$ 与 $R_{i2} = R_i \setminus Y$，递归直至所有子模式在各自投影依赖下均无违例。需特别留意：不能只扫描原始 $F$ 中恰好落入 $R_i$ 的规则——例如 $R=\{A,B,C,D\}$、$F=\{A \to B, B \to C\}$ 中，若只拆走 $\{A,B\}$ 留下 $\{A,C,D\}$，原始规则都不在 $\{A,C,D\}$ 内，但投影 $\pi_{\{A,C,D\}}(F)$ 仍隐藏传递违例 $A \to C$；一般地，判定投影子模式 $R_i$ 是否满足 BCNF 属于 co-NP-完全问题[^beeri][^design]。

若希望以多项式时间系统合成 3NF，Bernstein（1976）给出基于正则覆盖 $F_c$ 为每条依赖 $\alpha \to \beta$ 建表 $\alpha \cup \beta$ 并合并子集表的算法，保证 3NF 与依赖保持[^bernstein]；Biskup、Dayal 与 Bernstein（1979）进一步补上“若尚无合成表包含原模式超键，则额外追加一张候选键表”的步骤，使 3NF 合成同时严格满足无损连接[^biskup][^design]。

### 第四范式（4NF）与第五范式边界

即便到了 BCNF，仍然存在另一类冗余。假设 `buyer_contact(buyer_id, phone, delivery_address)` 记录买家电话与收货地址：买家 `7` 有 2 个电话和 3 个互不绑定的常用地址，表里被迫存满 $2 \times 3 = 6$ 行笛卡尔积。由于 `buyer_id` 既不决定唯一电话也不决定唯一地址，整张表没有非平凡函数依赖，天然满足 BCNF，却在增删任一电话时牵连所有地址行[^fagin]。

这种由两个独立多值属性交叉产生的膨胀称为**多值依赖**（multivalued dependency，MVD），记作 $X \twoheadrightarrow Y$：令 $Z = R \setminus (X \cup Y)$。若两行 $t_1, t_2$ 拥有相同的 $X$ 值，则将它们的 $Y$ 分量互换构造的交叉行 $t_3, t_4$ 也必属于合法实例[^fagin][^design]：

$$
\begin{aligned}
t_3[X] &= t_4[X] = t_1[X], \\
t_3[Y] &= t_1[Y], \\
t_3[Z] &= t_2[Z], \\
t_4[Y] &= t_2[Y], \\
t_4[Z] &= t_1[Z].
\end{aligned}
$$

**第四范式**（4NF）要求每条非平凡多值依赖 $X \twoheadrightarrow Y$ 的决定项 $X$ 都是超键，其中非平凡指 $Y \not\subseteq X$ 且 $X \cup Y \neq R$[^fagin]。按 $\text{buyer\_id} \twoheadrightarrow \text{phone}$ 拆为 `buyer_phone(buyer_id, phone)` 和 `buyer_address(buyer_id, delivery_address)` 后，拥有 $m$ 个电话与 $k$ 个地址的买家只需存 $m + k$ 行而非 $m \times k$ 行。

再往前一步是**第五范式**（5NF，又称投影—连接范式 PJ/NF）[^fagin5]。若关系 `supplier_part_project(supplier, part, project)` 没有任何非平凡函数依赖或多值依赖（全体三列构成唯一候选键），但业务存在循环规则“只要供应商 $s$ 供货零件 $p$、$s$ 服务项目 $j$ 且项目 $j$ 使用零件 $p$，则 $s$ 必向 $j$ 供货 $p$”，就形成了无法靠二元拆表消除、只能拆为三张投影 `(supplier, part)`、`(supplier, project)`、`(part, project)` 的**连接依赖**（join dependency，JD）。5NF 要求所有非平凡连接依赖都由候选键逻辑蕴含[^fagin5]。

| 范式级别 | 形式化准入条件 | 仍可能残留的冗余来源 |
| --- | --- | --- |
| 1NF | 属性域原子化，无重复组 | 部分函数依赖、传递依赖 |
| 2NF | 1NF 且无非主属性对候选键的部分依赖 | 传递依赖 |
| 3NF | 非平凡 $X \to A$ 满足 $X$ 为超键或 $A$ 为主属性 | 非超键决定主属性造成的冗余 |
| BCNF | 一切非平凡 $X \to Y$ 的决定项 $X$ 皆为超键 | 独立多值属性交叉膨胀 |
| 4NF | 一切非平凡多值依赖 $X \twoheadrightarrow Y$ 的 $X$ 皆为超键 | 三元及以上循环连接依赖 |
| 5NF | 一切非平凡连接依赖均由候选键蕴含 | 语义等价范围内已无投影冗余 |

## 无损连接与依赖保持的分解权衡

拆表必须回答两道验证题：拼回去会不会凭空多出假行（无损连接），以及单表约束还能不能挡住坏写入（依赖保持）[^design]。

### 无损连接判据与 Chase 检验

无空值模型且满足全属性覆盖 $R_1 \cup R_2 = R$ 时，二元分解 $(R_1, R_2)$ 满足**无损连接**（lossless join）的充要条件是交集至少函数决定一侧全属性[^design][^ahu]：

$$
\begin{aligned}
 &(R_1 \cap R_2) \to R_1 \in F^+ \\
 &\text{或}\quad (R_1 \cap R_2) \to R_2 \in F^+
\end{aligned}
$$

来看**虚假元组**（spurious tuples）的反例：取 $R(\text{order\_id}, \text{buyer\_id}, \text{sku})$ 遵守 $o \to b$（候选键为 `(order_id, sku)`），合法事实只有 `(41, 7, 'P7')` 和 `(43, 7, 'P8')`。若按非键属性 `buyer_id` 误拆成 `r_ob(order_id, buyer_id)` 和 `r_bs(buyer_id, sku)`，交集 `{buyer_id}` 不是任一表的超键；自然连接会把 `buyer_id = 7` 的订单与商品交叉配对，吐出 4 行结果，凭空多出 `(41, 7, 'P8')` 与 `(43, 7, 'P7')` 两行假交易。若按决定项 `order_id` 拆成 `r_ob` 与 `r_os(order_id, sku)`，交集 `{order_id}` 是 `r_ob` 的超键，连接精确还原原两行。四表分拆每一步的交集（`sku`、`buyer_id`、`order_id`）皆为拆出表主键，配以非空外键防止内连接丢行，即可在全部合法数据上保无损[^pg-constraints]。

```mermaid title="自然连接能否还原两行订单" description="两笔订单 41、43 的买家都是 7，商品分别是 P7、P8。用买家 buyer_id 重连会得到四种组合；用订单号 order_id 重连，每笔订单只配回自己的商品。"
flowchart TB
 rows["原始订单、买家、商品<br/>(41, 7, P7)<br/>(43, 7, P8)"]
 rows --> buyer["共用 buyer_id<br/>(order_id, buyer_id)<br/>(buyer_id, sku)"]
 rows --> ord["共用 order_id<br/>(order_id, buyer_id)<br/>(order_id, sku)"]
 buyer --> bad["重连得 4 行<br/>多出 41–P8、43–P7"]
 ord --> good["重连得 2 行<br/>还原 41–P7、43–P8"]
 class rows resource
 class bad risk
 class good result
```

面对一次性拆出多张表 $(R_1, \dots, R_k)$（前提仍为属性并集覆满全模式，即 $\bigcup_{i=1}^{k} R_i = R$）时，可使用 $n$ 元 **Chase 检验**[^ahu]：记 $m = \lvert R \rvert$ 并将属性排为 $A_1, \dots, A_m$，构造 $k \times m$ 表格，第 $i$ 行含属性 $A_j$ 时填确定符号 $a_j$、否则填下标符号 $b_{i,j}$；反复应用 $F$ 中依赖 $X \to Y$，每当两行在 $X$ 列全同号时就把它们在 $Y$ 列的符号归并（只要其一为 $a_j$ 就统一为 $a_j$，若均为下标符号 $b_{r_1,j}$ 与 $b_{r_2,j}$ 则确定性地统一替换为 $b_{\min(r_1, r_2), j}$ 以保证汇流停机）。在函数依赖下，分解 $(R_1, \dots, R_k)$ 全局无损，当且仅当归并停机时表格中出现至少一整行全为 $a_1, \dots, a_m$[^ahu]。

### 依赖保持与多项式时间判定

记 $F^+$ 投影到子表 $R_i$ 上的局部依赖集合为 $\pi_{R_i}(F) = \{X \to Y \in F^+ \mid XY \subseteq R_i\}$。当且仅当所有局部投影并集的闭包等于原依赖闭包：

$$
\left(\bigcup_{i=1}^{k} \pi_{R_i}(F)\right)^+ = F^+
$$

分解才满足**依赖保持**（dependency preservation）——意味着每条业务规则都能用单表主键、`UNIQUE` 或行约束拦截，无需跨表连接才发现坏写入[^design]。实操检验并不需要真正构造指数大小的 $F^+$ 或 $\pi_{R_i}(F)$，而是对原集 $F$ 中每条 $\alpha \to \beta$ 执行如下多项式时间不动点迭代：

1. 令 $\text{result} := \alpha$。
2. 对每个子模式 $R_i$，计算 $t := (\text{result} \cap R_i)^+_F \cap R_i$，并令 $\text{result} := \text{result} \cup t$。
3. 重复第 2 步直到 $\text{result}$ 不再增长；若对 $F$ 中每条依赖都有 $\beta \subseteq \text{result}$，则分解保持全部依赖[^design]。

### 3NF 与 BCNF 的经典取舍：(customer, sku, specialist)

无损与依赖保持并非总能连同 BCNF 一并拿到。假设售后派单表 $R(\text{customer}, \text{sku}, \text{specialist})$ 遵守两条业务规则[^design]：
1. $(\text{customer}, \text{sku}) \to \text{specialist}$（同一客户同一商品至多分配一名专员）
2. $\text{specialist} \to \text{sku}$（每位专员只专精一款商品）

它的两个候选键分别是 $(\text{customer}, \text{sku})$ 与 $(\text{customer}, \text{specialist})$。由于第二条右侧 `sku` 属于主属性，整张表满足 3NF；但 `specialist` 非超键，不满足 BCNF[^design]。若按 `specialist -> sku` 拆成 `specialist_sku(specialist PK, sku)` 与 `customer_specialist(customer, specialist, PK(customer, specialist))` 两张 BCNF 表，连接固然无损、专员到商品也不重复，却把第一条依赖的三个属性撕进了两张表：只要把专精 `P7` 的两名专员 `Alice` 与 `Bob` 同时分给 `Cust-7`，两张表的单表主键都会顺利放行，直到两表连接才暴露同一 `(Cust-7, P7)` 竟对应了两名专员[^design]。

实际落库通常二选一：

- 留守 3NF 并用复合外键联动锁死：先建 `specialist_sku(specialist PK, sku, UNIQUE(specialist, sku))`，再在 `assignment_3nf` 上声明 `PRIMARY KEY (customer, sku)` 守住规则 1，并用 `FOREIGN KEY (specialist, sku) REFERENCES specialist_sku (specialist, sku)` 守住规则 2（同时由 `specialist -> sku` 与 `(customer, sku)` 唯一性连带保住 `(customer, specialist)` 唯一），以受控的 `sku` 冗余换取单表写入即时拒绝[^pg-constraints]。
- 采用 BCNF 并补齐跨表并发串行化：要注意在 PostgreSQL 中，针对尚不存在的 `(customer, sku)` 执行裸 `SELECT ... FOR UPDATE` 并不能拦住并发违例——PostgreSQL 的行锁不设间隙锁，在 `READ COMMITTED` 下扫描不到行就会锁定 0 行、两个会话双双插入；在 `REPEATABLE READ`（快照隔离）下双双读取同一旧快照且写入不同主键 `(Cust-7, Alice)` 与 `(Cust-7, Bob)`，同样直接放行并提交，酿成典型写偏差（Write Skew）。正确做法是改为锁定已存在的父表 `customer` 行（`SELECT 1 FROM customer WHERE customer = ... FOR UPDATE`）、使用事务级咨询锁 `pg_advisory_xact_lock`，或启用 `SERIALIZABLE` 隔离级别由 SSI 检测 `rw`-反依赖并触发 `40001` 重试，具体机制见[幻读防护与 PostgreSQL 显式锁模式](/posts/database-internals/transactions-isolation-anomalies/#幻读防护与-postgresql-显式锁模式)与[快照隔离的写偏差与 SSI 反依赖机制](/posts/database-internals/mvcc-snapshot-isolation-ssi/#快照隔离的写偏差与-ssi-反依赖机制)[^pg-lock][^pg-iso]。

:::important[无损连接不可妥协，依赖保持按写入代价取舍]
**无损连接是语义等价的底线**。当 BCNF 与依赖保持冲突时，任何关系模式一定能无损且依赖保持地分解至 3NF[^biskup]，但未必存在同样两全的 BCNF 分解[^design]。若未来因读性能需要刻意添加冗余列，也应先把规范化基准立稳，再按[对账与事实基准](/posts/database-internals/denormalization-query-oriented-modeling/#对账基准新鲜度与恢复路径)管理读副本。
:::

## 实验：无损重构、虚假元组与约束验证

下面用自包含的 Python 3 + `sqlite3` 脚本（兼容 Python 3.9 及以上版本）在同一脚本内完成两组验证：先用 `frozenset` 有限集合代数实现属性闭包、候选键、多项式时间依赖保持检验与基于投影 $\pi_{R_i}(F)$ 的 BCNF 分解，并断言两类经典反例与 `(customer, sku, specialist)` 的双候选键性质；随后在 SQLite 内存库中验证宽表异常（含显式 `NOT NULL` 防止 `NULL` 绕过复合主键）、四表无损重构、有损连接虚假元组，以及带复合外键的 `assignment_3nf` 对两类非法写入的拦截[^sqlite-fk][^sqlite-pragma][^sqlite-savepoint][^sqlite-rescode]。保存为 `normalization_lab.py` 并运行 `python3 normalization_lab.py`：

```python title="normalization_lab.py"
from __future__ import annotations

from itertools import combinations
import platform
import sqlite3
from typing import Any, Callable

AttrSet = frozenset[str]
FD = tuple[AttrSet, AttrSet]


def fd(lhs: str, rhs: str) -> FD:
    """Build a functional dependency from space-separated attributes."""
    return frozenset(lhs.split()), frozenset(rhs.split())


def fmt_attrs(attrs: AttrSet) -> str:
    """Format an attribute frozenset deterministically for display."""
    return "{" + ", ".join(sorted(attrs)) + "}"


def fmt_schema(decomp: list[AttrSet]) -> str:
    """Format a list of sub-schemas deterministically."""
    return "[" + ", ".join(sorted(fmt_attrs(s) for s in decomp)) + "]"


def closure(attrs: AttrSet, fds: list[FD]) -> AttrSet:
    """Compute the attribute closure X+ under FDs."""
    res = set(attrs)
    changed = True
    while changed:
        changed = False
        for lhs, rhs in fds:
            if lhs.issubset(res) and not rhs.issubset(res):
                res.update(rhs)
                changed = True
    return frozenset(res)


def candidate_keys(rel: AttrSet, fds: list[FD]) -> list[AttrSet]:
    """Find all candidate keys via L/B/RO partitioning and subset search."""
    non_trivial = [(lhs, rhs - lhs) for lhs, rhs in fds if rhs - lhs]
    rhs_all = frozenset().union(*(rhs for _, rhs in non_trivial))
    lhs_all = frozenset().union(*(lhs for lhs, _ in non_trivial))
    left_only = rel - rhs_all
    both = sorted((lhs_all & rhs_all) & rel)
    if closure(left_only, non_trivial) == rel:
        return [left_only]

    keys: list[AttrSet] = []
    for size in range(1, len(both) + 1):
        for sub in combinations(both, size):
            cand = left_only | frozenset(sub)
            if any(key.issubset(cand) for key in keys):
                continue
            if closure(cand, non_trivial) == rel:
                keys.append(cand)
    return keys


def preserves_deps(decomp: list[AttrSet], fds: list[FD]) -> bool:
    """Test dependency preservation in polynomial time without building F+."""
    for lhs, rhs in fds:
        res = set(lhs)
        changed = True
        while changed:
            changed = False
            for sub in decomp:
                proj = closure(frozenset(res) & sub, fds) & sub
                if not proj.issubset(res):
                    res.update(proj)
                    changed = True
        if not rhs.issubset(res):
            return False
    return True


def find_bcnf_violation(
    sub: AttrSet, fds: list[FD]
) -> tuple[AttrSet, AttrSet] | None:
    """Find (X, Y) in pi_sub(F) violating BCNF, with Y = (X+ & sub) - X."""
    ordered = sorted(sub)
    for size in range(1, len(ordered)):
        for cols in combinations(ordered, size):
            x = frozenset(cols)
            proj_closure = closure(x, fds) & sub
            y = proj_closure - x
            if y and proj_closure != sub:
                return x, y
    return None


def bcnf_decompose(rel: AttrSet, fds: list[FD]) -> list[AttrSet]:
    """Decompose relation into BCNF using projected dependencies pi_Ri(F)."""
    result: list[AttrSet] = []
    stack = [rel]
    while stack:
        sub = stack.pop()
        viol = find_bcnf_violation(sub, fds)
        if viol is None:
            result.append(sub)
        else:
            x, y = viol
            stack.append(sub - y)
            stack.append(x | y)
    return result


def expect_integrity_error(fn: Callable[..., Any], *args: Any) -> str:
    """Assert SQLite raises IntegrityError and return its error code name."""
    try:
        fn(*args)
    except sqlite3.IntegrityError as err:
        return getattr(err, "sqlite_errorname", type(err).__name__)
    raise AssertionError(f"Expected IntegrityError for args: {args!r}")


def verify_algebra() -> None:
    """Verify closure, candidate keys, BCNF, and tricky counterexamples."""
    wide_rel = frozenset(
        "order_id line_no buyer_id buyer_name sku product_name unit_price".split()
    )
    wide_fds = [
        fd("order_id line_no", "sku unit_price"),
        fd("order_id", "buyer_id"),
        fd("buyer_id", "buyer_name"),
        fd("sku", "product_name"),
    ]
    wide_keys = candidate_keys(wide_rel, wide_fds)
    assert wide_keys == [frozenset({"order_id", "line_no"})]
    wide_bcnf = bcnf_decompose(wide_rel, wide_fds)
    assert all(find_bcnf_violation(s, wide_fds) is None for s in wide_bcnf)
    assert preserves_deps(wide_bcnf, wide_fds)
    print("Wide table keys:", [fmt_attrs(k) for k in wide_keys])
    print("Wide BCNF preserves FDs:", preserves_deps(wide_bcnf, wide_fds))

    # Counterexample 1: R={A,B,C,D}, F={A->B, B->C}; pi_{ACD}(F) hides A->C.
    r_abcd = frozenset("A B C D".split())
    f_chain = [fd("A", "B"), fd("B", "C")]
    assert candidate_keys(r_abcd, f_chain) == [frozenset({"A", "D"})]
    viol_acd = find_bcnf_violation(frozenset("ACD"), f_chain)
    assert viol_acd == (frozenset({"A"}), frozenset({"C"}))
    decomp_chain = bcnf_decompose(r_abcd, f_chain)
    assert all(find_bcnf_violation(s, f_chain) is None for s in decomp_chain)
    assert preserves_deps(decomp_chain, f_chain)
    print(
        "Hidden pi_{ACD}(F) violation on {A->B, B->C}:",
        fmt_attrs(viol_acd[0]),
        "->",
        fmt_attrs(viol_acd[1]),
    )

    # Counterexample 2: R={A,B,C,D}, F={A->B, B->D, BC->A}; loses BC->A.
    f_nonpres = [fd("A", "B"), fd("B", "D"), fd("B C", "A")]
    keys_nonpres = candidate_keys(r_abcd, f_nonpres)
    assert set(keys_nonpres) == {frozenset({"A", "C"}), frozenset({"B", "C"})}
    assert find_bcnf_violation(frozenset("ACD"), f_nonpres) == (
        frozenset({"A"}),
        frozenset({"D"}),
    )
    decomp_nonpres = bcnf_decompose(r_abcd, f_nonpres)
    assert all(find_bcnf_violation(s, f_nonpres) is None for s in decomp_nonpres)
    assert not preserves_deps(decomp_nonpres, f_nonpres)
    print("BCNF on {A->B, B->D, BC->A}:", fmt_schema(decomp_nonpres))
    print("Preserves BC->A:", preserves_deps(decomp_nonpres, f_nonpres))

    # Two-candidate-key analysis on (customer, sku, specialist)
    assign_rel = frozenset("customer sku specialist".split())
    assign_fds = [fd("customer sku", "specialist"), fd("specialist", "sku")]
    assign_keys = candidate_keys(assign_rel, assign_fds)
    assert set(assign_keys) == {
        frozenset({"customer", "sku"}),
        frozenset({"customer", "specialist"}),
    }
    assign_bcnf = bcnf_decompose(assign_rel, assign_fds)
    assert all(find_bcnf_violation(s, assign_fds) is None for s in assign_bcnf)
    assert not preserves_deps(assign_bcnf, assign_fds)
    print(
        "Assignment keys:",
        sorted(fmt_attrs(k) for k in assign_keys),
        "| BCNF preserves:",
        preserves_deps(assign_bcnf, assign_fds),
    )


def verify_wide_and_four_tables(db: sqlite3.Connection) -> None:
    """Demonstrate wide-table update anomaly and 4-table lossless join."""
    db.executescript("""
        CREATE TABLE wide (
            order_id INT NOT NULL,
            line_no INT NOT NULL,
            buyer_id INT NOT NULL,
            buyer_name TEXT NOT NULL,
            sku TEXT NOT NULL,
            product_name TEXT NOT NULL,
            unit_price INT NOT NULL,
            PRIMARY KEY (order_id, line_no)
        );
        INSERT INTO wide VALUES
            (41, 1, 7, 'Lin', 'P7', 'Blue Cup', 1200),
            (41, 2, 7, 'Lin', 'P8', 'Tray', 500),
            (42, 1, 8, 'Wu',  'P7', 'Blue Cup', 1000);
    """)
    null_pk_err = expect_integrity_error(
        db.execute,
        "INSERT INTO wide VALUES (?, 1, 7, 'Lin', 'P7', 'Blue Cup', 1200)",
        (None,),
    )
    print("Rejected NULL in wide PK:", null_pk_err)

    db.executescript("""
        SAVEPOINT mistake;
        UPDATE wide SET product_name = 'Sea Blue Cup'
        WHERE order_id = 41 AND sku = 'P7';
    """)
    print(
        "Wide P7 names after partial update:",
        db.execute(
            "SELECT DISTINCT product_name FROM wide WHERE sku = 'P7' ORDER BY 1"
        ).fetchall(),
    )
    db.execute("ROLLBACK TO mistake")
    db.execute("RELEASE mistake")

    db.executescript("""
        CREATE TABLE buyer (
            buyer_id INTEGER PRIMARY KEY,
            buyer_name TEXT NOT NULL
        );
        CREATE TABLE product (
            sku TEXT PRIMARY KEY,
            product_name TEXT NOT NULL
        );
        CREATE TABLE orders (
            order_id INTEGER PRIMARY KEY,
            buyer_id INT NOT NULL REFERENCES buyer(buyer_id)
        );
        CREATE TABLE order_line (
            order_id INT NOT NULL REFERENCES orders(order_id),
            line_no INT NOT NULL,
            sku TEXT NOT NULL REFERENCES product(sku),
            unit_price INT NOT NULL CHECK (unit_price >= 0),
            PRIMARY KEY (order_id, line_no)
        );
        INSERT INTO buyer      SELECT DISTINCT buyer_id, buyer_name FROM wide;
        INSERT INTO product    SELECT DISTINCT sku, product_name    FROM wide;
        INSERT INTO orders     SELECT DISTINCT order_id, buyer_id   FROM wide;
        INSERT INTO order_line SELECT order_id, line_no, sku, unit_price FROM wide;
    """)
    joined_sql = """
        SELECT l.order_id, l.line_no, o.buyer_id, b.buyer_name,
               l.sku, p.product_name, l.unit_price
        FROM order_line AS l
        JOIN orders AS o  ON l.order_id = o.order_id
        JOIN buyer AS b   ON o.buyer_id = b.buyer_id
        JOIN product AS p ON l.sku = p.sku
        ORDER BY l.order_id, l.line_no
    """
    reconstructed = db.execute(joined_sql).fetchall()
    assert reconstructed == db.execute(
        "SELECT * FROM wide ORDER BY order_id, line_no"
    ).fetchall()
    print("Lossless reconstructed rows:", len(reconstructed))

    for bad_row in [(41, 1, "P7", 100), (41, 3, "absent", 100), (41, 3, "P7", -1)]:
        err = expect_integrity_error(
            db.execute, "INSERT INTO order_line VALUES (?, ?, ?, ?)", bad_row
        )
        print("Rejected bad write", bad_row, "->", err)

    db.execute("UPDATE product SET product_name = 'Sea Blue Cup' WHERE sku = 'P7'")
    print(
        "P7 receipts after catalog rename:",
        [(r[0], r[5], r[6]) for r in db.execute(joined_sql) if r[4] == "P7"],
    )
    assert not db.execute("PRAGMA foreign_key_check").fetchall()


def verify_lossy_vs_lossless(db: sqlite3.Connection) -> None:
    """Compare spurious tuples from a lossy join against a lossless split."""
    db.executescript("""
        CREATE TABLE order_buyer_sku (
            order_id INT NOT NULL,
            buyer_id INT NOT NULL,
            sku TEXT NOT NULL,
            PRIMARY KEY (order_id, sku)
        );
        INSERT INTO order_buyer_sku VALUES (41, 7, 'P7'), (43, 7, 'P8');

        -- Lossy split on non-key buyer_id: (order_id, buyer_id) and (buyer_id, sku)
        CREATE TABLE r_ob AS SELECT DISTINCT order_id, buyer_id FROM order_buyer_sku;
        CREATE TABLE r_bs AS SELECT DISTINCT buyer_id, sku      FROM order_buyer_sku;
        -- Lossless split on order_id (order_id -> buyer_id)
        CREATE TABLE r_os AS SELECT DISTINCT order_id, sku      FROM order_buyer_sku;
    """)
    orig = set(db.execute("SELECT order_id, buyer_id, sku FROM order_buyer_sku"))
    lossy = set(
        db.execute(
            "SELECT r_ob.order_id, r_ob.buyer_id, r_bs.sku "
            "FROM r_ob JOIN r_bs ON r_ob.buyer_id = r_bs.buyer_id"
        )
    )
    lossless = set(
        db.execute(
            "SELECT r_ob.order_id, r_ob.buyer_id, r_os.sku "
            "FROM r_ob JOIN r_os ON r_ob.order_id = r_os.order_id"
        )
    )
    spurious = sorted(lossy - orig)
    assert lossless == orig and len(spurious) == 2
    print("Original rows:", sorted(orig))
    print("Spurious tuples from lossy join:", spurious)


def verify_3nf_vs_bcnf(db: sqlite3.Connection) -> None:
    """Contrast BCNF split vs 3NF table with composite FK enforcement."""
    db.executescript("""
        CREATE TABLE specialist_sku (
            specialist TEXT PRIMARY KEY,
            sku TEXT NOT NULL,
            UNIQUE (specialist, sku)
        );
        CREATE TABLE customer_specialist (
            customer TEXT NOT NULL,
            specialist TEXT NOT NULL REFERENCES specialist_sku(specialist),
            PRIMARY KEY (customer, specialist)
        );
        INSERT INTO specialist_sku VALUES ('Alice', 'P7'), ('Bob', 'P7');
        INSERT INTO customer_specialist VALUES
            ('Cust-7', 'Alice'), ('Cust-7', 'Bob');

        CREATE TABLE assignment_3nf (
            customer TEXT NOT NULL,
            sku TEXT NOT NULL,
            specialist TEXT NOT NULL,
            PRIMARY KEY (customer, sku),
            FOREIGN KEY (specialist, sku)
                REFERENCES specialist_sku (specialist, sku)
        );
    """)
    bcnf_joined = db.execute("""
        SELECT cs.customer, ss.sku, cs.specialist
        FROM customer_specialist AS cs
        JOIN specialist_sku AS ss ON cs.specialist = ss.specialist
        ORDER BY cs.customer, ss.sku, cs.specialist
    """).fetchall()
    print("BCNF joined rows (violates (customer, sku) -> specialist):", bcnf_joined)

    db.execute("INSERT INTO assignment_3nf VALUES ('Cust-7', 'P7', 'Alice')")
    dup_err = expect_integrity_error(
        db.execute, "INSERT INTO assignment_3nf VALUES ('Cust-7', 'P7', 'Bob')"
    )
    fk_err = expect_integrity_error(
        db.execute, "INSERT INTO assignment_3nf VALUES ('Cust-8', 'P8', 'Alice')"
    )
    print("3NF PK rejected ('Cust-7', 'P7', 'Bob'):", dup_err)
    print("3NF composite FK rejected ('Cust-8', 'P8', 'Alice'):", fk_err)


def main() -> None:
    print("Python:", platform.python_version(), "| SQLite:", sqlite3.sqlite_version)
    verify_algebra()
    db = sqlite3.connect(":memory:")
    try:
        db.execute("PRAGMA foreign_keys = ON")
        assert db.execute("PRAGMA foreign_keys").fetchone() == (1,)
        verify_wide_and_four_tables(db)
        verify_lossy_vs_lossless(db)
        verify_3nf_vs_bcnf(db)
    finally:
        db.close()


if __name__ == "__main__":
    main()
```

一组实测运行结果如下（已在 Python 3.14.0 + SQLite 3.51.2 上运行，并在 Python 3.9.6 + SQLite 3.54.0 上核对全部断言通过）：

```text
Python: 3.14.0 | SQLite: 3.51.2
Wide table keys: ['{line_no, order_id}']
Wide BCNF preserves FDs: True
Hidden pi_{ACD}(F) violation on {A->B, B->C}: {A} -> {C}
BCNF on {A->B, B->D, BC->A}: [{A, B}, {A, C}, {B, D}]
Preserves BC->A: False
Assignment keys: ['{customer, sku}', '{customer, specialist}'] | BCNF preserves: False
Rejected NULL in wide PK: SQLITE_CONSTRAINT_NOTNULL
Wide P7 names after partial update: [('Blue Cup',), ('Sea Blue Cup',)]
Lossless reconstructed rows: 3
Rejected bad write (41, 1, 'P7', 100) -> SQLITE_CONSTRAINT_PRIMARYKEY
Rejected bad write (41, 3, 'absent', 100) -> SQLITE_CONSTRAINT_FOREIGNKEY
Rejected bad write (41, 3, 'P7', -1) -> SQLITE_CONSTRAINT_CHECK
P7 receipts after catalog rename: [(41, 'Sea Blue Cup', 1200), (42, 'Sea Blue Cup', 1000)]
Original rows: [(41, 7, 'P7'), (43, 7, 'P8')]
Spurious tuples from lossy join: [(41, 7, 'P8'), (43, 7, 'P7')]
BCNF joined rows (violates (customer, sku) -> specialist): [('Cust-7', 'P7', 'Alice'), ('Cust-7', 'P7', 'Bob')]
3NF PK rejected ('Cust-7', 'P7', 'Bob'): SQLITE_CONSTRAINT_PRIMARYKEY
3NF composite FK rejected ('Cust-8', 'P8', 'Alice'): SQLITE_CONSTRAINT_FOREIGNKEY
```

Python 3.11 起可通过 `sqlite_errorname` 显示 SQLite 的扩展错误码名称[^py-err]。在更早版本（如 Python 3.9.6）上会回退显示 `IntegrityError`，所有断言仍会照常通过。结合实验结果，可以总结出三条设计结论：

1. 脏数据先撤销再迁移：`SAVEPOINT` 回滚说明拆表不能替业务决定冲突名称谁真谁假[^sqlite-savepoint]；显式 `NOT NULL` 防止 SQLite 非 `STRICT` 表下 `NULL` 绕过复合主键；拆表后主键、外键与 `CHECK` 分别拦截各类非法写入[^sqlite-rescode]，只改一行 `product` 即可让两条收据同步读取 `'Sea Blue Cup'` 而保留各自的成交单价 `1200` 与 `1000`。
2. 样本无误不等于通解成立：`verify_lossy_vs_lossless` 从真实的两行数据出发，错按非键 `buyer_id` 拆分也会在连接后产生两条虚假元组；而四表重构在所有合法数据集上无损，依据的是各步交集覆满拆出表主键的代数性质，而非样本行数刚好相等。
3. BCNF 与 3NF 的写入边界差异真实存在：BCNF 子表各自放行 `'Alice'` 与 `'Bob'`，连接后才显现违例；3NF 表则由 `PRIMARY KEY (customer, sku)` 驳回重复派单，同时靠复合外键 `FOREIGN KEY (specialist, sku) REFERENCES specialist_sku (specialist, sku)` 立即拦截违背 `specialist -> sku` 的 `('Cust-8', 'P8', 'Alice')`。

## 总结

- 从 ER 模型到关系七步映射：区分强实体、带部分键的弱实体、多值属性以及 ISA 继承（不相交/重叠、完全/部分）的三种建表法，结合软删除部分唯一索引与 PostgreSQL 18 生成列语义先划清边界再写 DDL。
- 函数依赖与属性闭包：在无空值假设下定义 $X \to Y$（留意 SQL `UNIQUE` 空值与复合外键 `MATCH SIMPLE` 的缺口），用 Armstrong 公理、属性闭包 $X^+$、消去平凡依赖后的 $L/B/\text{RO}$ 划分及非对称正则覆盖 $F_c$ 求解候选键与无关属性，不能靠增加自增 `id` 掩盖部分依赖。
- 1NF 到 5NF 的演进主线：1NF 消除重复组，2NF 消除部分依赖，3NF 消除传递依赖，BCNF 要求所有投影决定项 $\pi_{R_i}(F)$ 皆为超键，4NF 拆解独立多值依赖 $X \twoheadrightarrow Y$ 的笛卡尔膨胀，5NF 处理无法靠二元拆表消除的连接依赖。
- 以无损连接为底线权衡依赖保持：保证属性并集覆满 $R$、交集决定一侧或通过 $n$ 元 Chase 检验避免虚假元组；当 BCNF 与依赖保持冲突时，根据写入约束成本选择 3NF 复合外键或 BCNF 配合父行锁、咨询锁与 `SERIALIZABLE` 重试。

逻辑表结构定型后，接下来有两条互补的阅读路线：顺着存储与执行引擎继续向下，可在[存储页、元组与堆文件布局](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)与[查询处理与执行](/posts/database-internals/query-processing-execution/#查询执行模型从-volcano-到向量化)观察这些规范化表如何装入数据页并经连接算子拼回；若面临频繁连接带来的读取延迟，则可先跳至专题篇[《反规范化与面向查询的建模》](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)，以本篇规范化模型作基准安全维护读副本。

## 延伸阅读

- Peter P. S. Chen，[The Entity-Relationship Model—Toward a Unified View of Data](https://doi.org/10.1145/320434.320440)（*ACM TODS*, 1976）——ER 概念建模与弱实体抽象的奠基论文
- Ramez Elmasri、Shamkant B. Navathe，[Fundamentals of Database Systems（DBLP 书目记录）](https://dblp.org/rec/books/bc/ElmasriN94)——系统给出 ER/EER 模型到关系模式的七步映射算法与继承层次转换策略
- Avi Silberschatz、Henry F. Korth、S. Sudarshan，[Database System Concepts（第七版，第 6–7 章讲义）](https://www.db-book.com/slides-dir/index.html)——覆盖 ER 记法、Armstrong 公理、正则覆盖、BCNF 分解、3NF 合成与多值依赖的完整例题
- Ronald Fagin，[Multivalued Dependencies and a New Normal Form for Relational Databases](https://doi.org/10.1145/320557.320571)（*ACM TODS*, 1977）与 Philip A. Bernstein，[Synthesizing Third Normal Form Relations from Functional Dependencies](https://doi.org/10.1145/320493.320489)（*ACM TODS*, 1976）——分别确立 4NF/多值依赖理论与依赖保持 3NF 合成算法

[^chen]: [The Entity-Relationship Model—Toward a Unified View of Data](https://doi.org/10.1145/320434.320440)——提出实体集、联系集、属性域与参与约束的概念建模框架。

[^er]: [Database System Concepts 第七版第 6 章讲义](https://www.db-book.com/slides-dir/PDF-dir/ch6.pdf)——详述 ER 模型的基数比、完全/部分参与度（无箭头双实线表示完全参与）、弱实体集与部分键，以及特化/概括层次的约束表示。

[^elmasri]: [Fundamentals of Database Systems (Elmasri & Navathe, DBLP)](https://dblp.org/rec/books/bc/ElmasriN94)——系统阐述由 ER/EER 模型向关系表落地的七步映射算法以及父类/子类继承的多表与单表映射方案。

[^fowler-inh]: [Patterns of Enterprise Application Architecture: Single Table Inheritance](https://www.martinfowler.com/eaaCatalog/singleTableInheritance.html)——命名并对比单表继承（STI）与类表继承（[Class Table Inheritance](https://www.martinfowler.com/eaaCatalog/classTableInheritance.html)）的鉴别列及空值权衡。

[^codd]: [A Relational Model of Data for Large Shared Data Banks](https://research.ibm.com/publications/a-relational-model-of-data-for-large-shared-data-banks)——奠定关系模型、键与第一范式（原子域消除嵌套重复组）的理论基础。

[^codd2]: [Further Normalization of the Data Base Relational Model (DBLP Codd71a)](https://dblp.org/rec/persons/Codd71a)——形式化定义函数依赖以及第二范式（2NF）和第三范式（3NF）。

[^armstrong]: [Dependency Structures of Data Base Relationships (DBLP Armstrong74)](https://dblp.org/rec/conf/ifip/Armstrong74)——提出自反律、增广律与传递律三条 Armstrong 公理，证明其对函数依赖推导的可靠性与完备性。

[^design]: [Database System Concepts 第七版第 7 章讲义](https://www.db-book.com/slides-dir/PDF-dir/ch7.pdf)——系统梳理三类更新异常、属性闭包 $X^+$ 算法、正则覆盖 $F_c$ 及其非对称无关属性检验、2NF/3NF/BCNF 定义、二元无损连接判据与多项式时间依赖保持检验算法。

[^beeri]: [Computational Problems Related to the Design of Normal Form Relational Schemas](https://doi.org/10.1145/320064.320066)——证明检验投影子模式 $\pi_{R_i}(F)$ 是否满足 BCNF 属于 co-NP-完全问题。

[^bernstein]: [Synthesizing Third Normal Form Relations from Functional Dependencies](https://doi.org/10.1145/320493.320489)——提出基于覆盖化简的 3NF 合成算法，保证 3NF 与依赖保持（未包含为无损连接补建候选键表的步骤）。

[^biskup]: [Synthesizing Independent Database Schemas](https://doi.org/10.1145/582095.582118)——在 Bernstein 合成算法中补入候选键表步骤，证明合成模式可同时保证无损连接与依赖保持。

[^fagin]: [Multivalued Dependencies and a New Normal Form for Relational Databases](https://doi.org/10.1145/320557.320571)——定义多值依赖 $X \twoheadrightarrow Y$、第四范式（4NF）准入条件以及基于 MVD 的二元无损连接充要判据。

[^fagin5]: [Normal Forms and Relational Database Operators](https://doi.org/10.1145/582095.582120)——定义投影—连接范式（PJ/NF，即 5NF），刻画无法由二元投影重构替代的三元及以上连接依赖。

[^ahu]: [The Theory of Joins in Relational Databases](https://doi.org/10.1145/320083.320091)——证明连接无损性的充要判定条件并提出在函数依赖下判定任意多元分解无损性的 Chase 算法。

[^pg-constraints]: [PostgreSQL 18: Constraints](https://www.postgresql.org/docs/18/ddl-constraints.html)——说明主键、复合主键、唯一约束（含默认 `NULL` 互异与 `NULLS NOT DISTINCT`）、复合外键（含默认 `MATCH SIMPLE` 与 `MATCH FULL`）以及条件 `CHECK` 约束语义。

[^pg-gen]: [PostgreSQL 18: Generated Columns](https://www.postgresql.org/docs/18/ddl-generated-columns.html)——说明 PostgreSQL 18 默认生成列为 `VIRTUAL`（读时计算且不可直接建索引），`STORED` 列落盘并支持索引，且表达式须为仅引用当前行的 `IMMUTABLE` 表达式。

[^pg-partial]: [PostgreSQL 18: Partial Indexes](https://www.postgresql.org/docs/18/indexes-partial.html)——说明带 `WHERE` 谓词的部分唯一索引可用于仅对未软删除活跃行强制唯一性。

[^pg-lock]: [PostgreSQL 18: Explicit Locking](https://www.postgresql.org/docs/18/explicit-locking.html)——说明 `SELECT ... FOR UPDATE` 仅锁定扫描命中的已存在行，不提供间隙锁。

[^pg-iso]: [PostgreSQL 18: Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)——说明 `READ COMMITTED` 与 `REPEATABLE READ`（快照隔离）下由并发写入引发的写偏差边界，以及 `SERIALIZABLE`（SSI）的串行化异常报错（SQLSTATE `40001`）。

[^pg-json]: [PostgreSQL 18: JSON Types](https://www.postgresql.org/docs/18/datatype-json.html)——说明 `json` 与 `jsonb` 半结构化列类型的语义边界及不直接承载列级外键参照的特征。

[^pg-arrays]: [PostgreSQL 18: Arrays](https://www.postgresql.org/docs/18/arrays.html)——介绍数组类型对多值存储的支持及其无法像规范化子表那样对单元素施加外键约束的限制。

[^sqlite-fk]: [SQLite: Foreign Key Support](https://sqlite.org/foreignkeys.html)——说明外键检查按连接隔离及 `PRAGMA foreign_keys = ON` 的启用要求。

[^sqlite-pragma]: [SQLite: PRAGMA foreign_key_check](https://www.sqlite.org/pragma.html#pragma_foreign_key_check)——说明巡检全库或指定表是否存在悬空外键引用的诊断指令。

[^sqlite-savepoint]: [SQLite: SAVEPOINT](https://sqlite.org/lang_savepoint.html)——定义命名保存点 `SAVEPOINT`、`ROLLBACK TO` 与 `RELEASE` 的局部回滚语义。

[^sqlite-rescode]: [SQLite: Result and Error Codes](https://sqlite.org/rescode.html)——列出 `SQLITE_CONSTRAINT_NOTNULL`、`SQLITE_CONSTRAINT_PRIMARYKEY`、`SQLITE_CONSTRAINT_FOREIGNKEY` 与 `SQLITE_CONSTRAINT_CHECK` 等约束扩展错误码。

[^py-err]: [Python 3: sqlite3.Error.sqlite_errorname](https://docs.python.org/3/library/sqlite3.html#sqlite3.Error.sqlite_errorname)——说明自 Python 3.11 起异常对象暴露 SQLite 扩展错误码符号名的属性。
