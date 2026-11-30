---
title: "数据库内核（二）：ER 建模、函数依赖与规范化"
description: "从业务规则建立 ER 模型与七步关系映射，借助 Armstrong 公理、属性闭包与正则覆盖推导 1NF 至 4NF 边界，并分析无损连接、依赖保持权衡及 SQLite 验证。"
publishDate: "2026-12-31T12:00:00+08:00"
tags: ["database", "python"]
---

订单 41 和 42 都购买了商品 `P7`。今天目录把 `P7` 从「青杯（Blue）」改名为「海青杯（Sea Blue）」，运营只在订单 41 的宽表记录里改了字，结果按 `P7` 检索同时搜出两个名字。判定这是否属于脏数据，先要回答领域语义问题：宽表这一列存的是商品**当前的目录名**，还是**下单瞬间收据上的历史快照**？若指后者，两笔不同时间的收据本就允许各写各的名字；若指前者，每卖一单都抄一遍目录名就会制造多份冲突副本。

在[《数据库内核（一）：关系模型、SQL 语义与系统架构》](/posts/database-internals/relational-architecture-query-lifecycle/#关系模型与数据独立性)中，我们看到主键与外键能够守住表内与跨表约束，却无法自动制止“把多类实体揉进同一张宽表”的冗余拷贝。本文假定商品名表示当前目录名、成交单价 `unit_price` 表示下单时刻的历史事实，从 ER 建模一路走到形式化规范化理论，并用 SQLite 验证无损重构、虚假元组与 3NF/BCNF 的权衡。

## 从业务规则建立 ER 模型

### 实体集、属性分类与候选键

**实体—联系模型**（entity–relationship model，ER 模型）由 Chen 于 1976 年提出，用于在建表前先划定业务事实的边界[^chen]。现实中可独立辨识的对象集合称为**实体集**（entity set），如买家（`Buyer`）、订单（`Order`）与商品（`Product`）；描述实体性质的字段称为**属性**（attribute），可分成三组结构特征[^chen][^er]：

- **简单属性与复合属性**：`buyer_id` 不可再分；收货地址由省、市、街道与邮编组成，映射关系表时通常按查询需要拆为平铺列。
- **单值属性与多值属性**：一笔订单仅有一个下单时间 `created_at`，但一位买家可以登记多个联系电话 `phone`。多值属性不可塞进逗号拼接串或横铺 `phone1, phone2` 列，应拆出独立表[^er]。
- **存储属性与派生属性**：单价 `unit_price` 与数量 `qty` 显式存储；订单总额可由明细 $\sum (\text{qty} \times \text{unit\_price})$ 算出（PostgreSQL 支持 `GENERATED ALWAYS AS` 生成列，但跨行聚合通常按需计算或走物化读模型）[^pg-gen]。基础库默认不冗余保存跨行派生总额，何时用冗余换读取见[反规范化建模预算](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)。

能够唯一标识实体的最小属性集称为**候选键**（candidate key），从中择一作主键；即便另外加了自增或 UUID 代理键，天然业务候选键（如 `sku`）仍须声明 `UNIQUE`，避免同一商品被录入两次[^pg-constraints]。

### 基数、参与度与弱实体建模

实体集间的关联抽象为**联系集**（relationship set），每条边同时约定**基数比**（cardinality ratio，1:1、1:N 或 M:N）与**参与度**（participation）[^er]：

- **完全参与**（total participation）：实体集内每个成员都必须至少参与一次该联系，如每笔订单必有一位买家（对应外键 `NOT NULL`）。
- **部分参与**（partial participation）：允许实体暂不参与该联系，如新注册买家尚未下单、商品尚未售出，或订单尚未开票（`1 : 0..1`）[^er]。

在订单模型中还存在一类依附关系：**订单明细**（`OrderLine`）。同一笔订单允许同一款商品因分批或不同折扣拆成两行发货，故 `(order_id, sku)` 不一定唯一；系统给每单明细从 1 开始局部编号 `line_no`。脱离所属订单，单独一个 `line_no = 1` 无法识别行身份——这类没有独立全局主键、靠**标识联系**（identifying relationship）依附于强实体的集合称为**弱实体集**（weak entity set），其局部编号 `line_no` 称为**部分键**（partial key）[^er]。

```mermaid title="订单领域的概念 ER 模型" description="矩形表示强实体集，双边矩形表示弱实体集订单明细，菱形表示联系集，胶囊节点表示多值属性。粗箭头表示完全参与或存在依赖，细实线表示部分参与，并标注 1:N 与 N:1 基数。"
flowchart TB
 buyer["买家 Buyer<br/>PK: buyer_id · label"]
 order["订单 Order<br/>PK: order_id · created_at"]
 line[["订单明细（弱实体）<br/>部分键 line_no<br/>数量与单价"]]
 product["商品 Product<br/>PK: sku · name"]
 phone(["联系电话 Phone（多值）<br/>phone"])
 places{"下单<br/>1 : N"}
 contains{"包含明细（标识联系）<br/>1 : N"}
 refers{"指向商品<br/>N : 1"}
 buyer ---|1 · 部分参与| places
 places ==>|N · 完全参与| order
 buyer ---|1 : N| phone
 order ---|1 · 部分参与| contains
 contains ==>|N · 存在依赖| line
 line ==>|N · 完全参与| refers
 refers ---|1 · 部分参与| product
 class buyer actor
 class order,product,phone resource
 class places,contains,refers state
 class line result
```

### ISA 继承层次与关系模式七步映射

当业务出现子类分化（如支付 `Payment` 特化为银行卡 `CardPayment` 与对公转账 `BankTransfer`），需在 **ISA 继承层次**上显式约定**不相交/重叠**（一条父实体至多属一子类还是可兼属多子类）以及**完全/部分覆盖**（是否必须归入某子类）[^er]。由 ER 模型落地为关系表的标准**七步映射法**依次处理[^er]：

1. 强实体：每类强实体建表，展平复合属性，选定主键并为其余候选键加 `UNIQUE`。
2. 弱实体：建表并引入所属强实体主键作非空外键，与部分键组成复合主键，例如 `PRIMARY KEY (order_id, line_no)`[^er][^pg-constraints]。
3. 1:1 联系：将外键与 `UNIQUE` 约束置于完全参与的一端（如 `invoice.order_id UNIQUE NOT NULL`）；若两侧均稀疏部分参与可另建联系表[^er]。
4. 1:N 联系：在 `N` 端表中存 `1` 端外键；`N` 端完全参与则加 `NOT NULL`（如 `orders.buyer_id`）。
5. M:N 联系：独立建关联表，以两端主键组成外键及复合主键并存放联系属性。
6. 多值属性：单独建表存放“所有者主键 + 属性值”，例如 `buyer_phone(buyer_id, phone)`，以两列之和作主键[^er]。
7. 多元联系与 ISA 继承：三元及以上联系单独建表；ISA 继承通常在三种映射策略中权衡落地[^er]：

| ISA 映射方案 | 表结构组织 | 约束与查询取舍 |
| --- | --- | --- |
| 类表继承（ER 分表） | 父表存公共列，各子类表以 `父类 PK` 兼作 PK 与 FK | 无空值浪费、子类约束清楚；查全貌需 `LEFT JOIN` 子类 |
| 具体表继承（仅子类建表） | 不建父表，将公共列复制进每张子类表 | 查单子类零连接；难以用单一外键指向全体父类记录 |
| 单表继承（STI） | 合并为一张大表，加鉴别列 `kind` 与全部子类可空列 | 查询零连接；需靠条件 `CHECK` 防止错填无关子类列[^pg-constraints] |

:::note[历史快照属性与实时引用属性的分界]
建模关键在于辨清事实寿命：`unit_price` 存下单瞬间的成交价，目录改价时绝不能倒改历史订单；而 `product_name` 若定义为当前目录名，则只随 `Product` 变化。**保留成交快照是业务规则要求，而非规范化失误**。
:::

## 函数依赖、公理与属性闭包

### 函数依赖定义与三类异常

**函数依赖**（functional dependency，FD）用来形式化检验一张表是否混装了多类事实[^codd][^codd2][^design]。设 $R$ 为关系模式，$X, Y \subseteq R$。称 **$X \to Y$ 在 $R$ 上成立**，当且仅当对 $R$ 的**每个合法实例** $r(R)$，任意元组 $t_1, t_2 \in r$ 若满足 $t_1[X] = t_2[X]$，则必有 $t_1[Y] = t_2[Y]$：

$$
\forall t_1, t_2 \in r(R),\quad t_1[X] = t_2[X] \implies t_1[Y] = t_2[Y]
$$

**函数依赖代表跨越全体合法状态的不变式，而非样本数据里的偶然相关**[^design]：今天库里只有一位买家叫 `Lin`，绝不意味着 $\text{buyer\_name} \to \text{buyer\_id}$ 成立。

看开头未拆分的宽表 $R(o, n, b, \text{buyer}, s, \text{name}, \text{price})$（订单号、行号、买家编号、买家名、商品号、商品名、成交价），其核心依赖集 $F$ 为：$(o, n) \to (s, \text{price})$、$o \to b$、$b \to \text{buyer}$、$s \to \text{name}$。把四类事实塞进一张表会同时引发三类异常[^design]：

- **修改异常**：`P7` 每卖出一次就复制一份商品名，漏改一行便造成名称分裂。
- **插入异常**：尚未售出过的新品 `P9` 因明细主键 `(o, n)` 非空，不伪造假订单就无法录入目录。
- **删除异常**：删除 `P7` 最后一笔明细会顺带抹去该商品的目录档案。

### Armstrong 公理与导出规则

从显式规则 $F$ 逻辑蕴含的全体依赖构成**闭包**（closure）$F^+$。1974 年 Armstrong 证明只需三条公理即可**可靠且完备**地推出全部 $F^+$[^armstrong][^design]：

- **自反律**：若 $Y \subseteq X \subseteq R$，则 $X \to Y$（这类由包含关系成立的依赖称为**平凡函数依赖**，trivial FD）。
- **增广律**：若 $X \to Y$，则对任意 $Z \subseteq R$ 有 $XZ \to YZ$。
- **传递律**：若 $X \to Y$ 且 $Y \to Z$，则 $X \to Z$。

由此可立即导出三条常用推导规则[^design]：

- **合并律**：$X \to Y$ 且 $X \to Z \implies X \to YZ$（增广得 $X \to XY$ 与 $XY \to YZ$ 再传递）。
- **分解律**：$X \to YZ \implies X \to Y$ 且 $X \to Z$（自反 $YZ \to Y$ 接传递）。
- **伪传递律**：$X \to Y$ 且 $WY \to Z \implies WX \to Z$（增广 $W$ 得 $WX \to WY$ 再传递）。

### 属性闭包、候选键求解与正则覆盖

为了避免直接构造指数级膨胀的 $F^+$，算法转而计算属性集 $X$ 在 $F$ 下的**属性闭包**（attribute closure）$X^+$——即由 $X$ 决定的全体属性[^design]。不动点求解步骤如下：

1. 令 $\text{result} := X$。
2. 遍历 $F$ 中每条 $\alpha \to \beta$：若 $\alpha \subseteq \text{result}$，则令 $\text{result} := \text{result} \cup \beta$。
3. 重复第 2 步直至不再有新属性加入，返回 $X^+ = \text{result}$。

该过程至多循环 $\lvert R \rvert$ 轮即可停机；判定 $X \to Y \in F^+$ 只需检验 $Y \subseteq X^+$，判定 $X$ 是否超键只需检验 $X^+ = R$[^design]。

对宽表 $R(o, n, b, \text{buyer}, s, \text{name}, \text{price})$ 逐步求解候选键：

1. **分类筛选核心属性**：从未出现在任何依赖右部的属性（包括两侧都未出现的属性）必属于**每一个**候选键（无外力能推出它们）；只在右部出现的 `R` 类属性不进入任何候选键；左右均现为 `B` 类。这里把必选属性记为 `L = {o, n}`、`B = {b, s}`、`R = {buyer, name, price}`。
2. **逐步计算 $(o, n)^+$**：初始 `{o, n}` $\xrightarrow{o \to b}$ `{o, n, b}` $\xrightarrow{b \to \text{buyer}}$ `{o, n, b, buyer}` $\xrightarrow{(o,n) \to (s, \text{price})}$ `{o, n, b, buyer, s, price}` $\xrightarrow{s \to \text{name}}$ `{o, n, b, buyer, s, name, price} = R`。
3. **得出结论**：必选核心 `{o, n}` 的闭包已覆满 $R$，故 `{o, n}` 是宽表唯一的候选键[^design]。

在用依赖集指导模式合成前，还需把它化简为等价且极小的**正则覆盖**（canonical cover）$F_c$：满足 $F_c^+ = F^+$、左部互不相同（同左部右部已合并），且任何依赖的左右两侧都不含**无关属性**（extraneous attribute，剔除后闭包不变）[^design]。例如对 $\{A \to B,\; B \to C,\; AB \to C\}$：检查 $AB \to C$ 中左部属性 $B$ 是否多余，只需算 $(AB - \{B\})^+ = A^+$；因 $A \to B \to C$ 使 $A^+ = \{A, B, C\}$ 已含 $C$，故 $B$ 为无关属性，简化为 $A \to C$；再检验去除 $A \to C$ 后其余两式下 $A^+$ 仍包含 $C$，遂删去整条冗余依赖，得到最小正则覆盖 $\{A \to B,\; B \to C\}$[^design]。

## 从第一范式到第四范式

### 第一范式（1NF）与原子域边界

**第一范式**（1NF）要求属性在所用关系模型中取原子值。订单的每一项商品都需独立查询、计数并引用商品目录时，可以拆成“一行一项明细”[^codd]。PostgreSQL 允许在数组或 `jsonb` 列中保存结构化值，也允许 `CHECK` 用表达式检查其中的内容，例如对 `payload jsonb NOT NULL` 声明 `CHECK (jsonb_typeof(payload) = 'object')`。需要逐项保证商品号存在于另一张表时，把商品号放到明细列才能直接声明逐项外键；文档字段的读取代价见[JSONB 写放大权衡](/posts/database-internals/denormalization-query-oriented-modeling/#jsonb半结构化文档与物理写放大)[^pg-constraints][^pg-json][^pg-arrays]。

### 第二范式（2NF）与部分依赖

定义 2NF 与 3NF 前先强调：**主属性**（prime attribute）指属于**任意一个候选键**的属性，并不局限于所选主键[^design]。**第二范式**（2NF）要求满足 1NF 且**非主属性不得部分依赖于任何候选键**[^codd2][^design]。宽表中候选键为 `(o, n)`，而 `o -> b -> buyer` 使 `b` 与 `buyer` 只依赖 `o` 这一真子集，故须先把订单头 `header` 拆出。

:::tip[自增代理主键不能自动满足 2NF 或 3NF]
给宽表增加 `id BIGSERIAL PRIMARY KEY` 后，虽表面上看所有列都“依赖单列 `id`”，但业务天然组合 `(o, n)` 依然是候选键[^design]。2NF 与 3NF 检查的是全体候选键，加代理主键既消不掉 `o -> b` 部分依赖，也消除不了商品名重复副本。
:::

### 第三范式（3NF）与 BCNF

订单头 `header(o, b, buyer)` 仍残留 `o -> b` 与 `b -> buyer`（`b` 非超键、`buyer` 非主属性）的传递依赖；明细表也残留 `(o, n) -> s -> name`。**第三范式**（3NF）规定：对 $F^+$ 中每条非平凡依赖 $X \to A$（单属性 $A$），必须满足 $X$ 是超键**或** $A$ 是主属性[^codd2][^design]。拆出 `buyer(b, buyer)` 和 `product(s, name)` 后，四张表的决定项全部是各自的键。

更严格的 **巴斯—科德范式**（Boyce–Codd Normal Form，BCNF）删掉了“$A$ 为主属性”这一豁免：对 $F^+$ 中每条非平凡依赖 $X \to Y$，**$X$ 必须无条件是超键**[^design]。只要存在违例 $X \to Y$（常见做法取 $Y = X^+ - X$），**BCNF 分解算法**便把 $R$ 拆为 $(X \cup Y)$ 与 $R - (Y - X)$ 直至全部子模式达标。若希望系统性地保证依赖保持且自动合成 3NF，**Bernstein 3NF 合成算法**则基于正则覆盖 $F_c$ 为每条依赖 $X \to Y$ 建子表 $XY$、合并子集表，并在尚无子表包含原候选键时补建一张候选键表以保证无损连接[^bernstein][^design]。

### 第四范式（4NF）与多值依赖

即便到了 BCNF，仍然存在另一类冗余。假设 `buyer_contact(buyer_id, phone, delivery_address)` 记录买家电话与收货地址：买家 `7` 有 2 个电话和 3 个互不绑定的常用地址，表里被迫存满 $2 \times 3 = 6$ 行笛卡尔积。由于 `buyer_id` 既不决定唯一电话也不决定唯一地址，整张表没有非平凡函数依赖，**天然满足 BCNF**，却在增删任一电话时牵连所有地址行[^fagin]。

这种由两个独立多值属性交叉产生的膨胀称为**多值依赖**（multivalued dependency，MVD），记作 $X \twoheadrightarrow Y$：令 $Z=R\setminus(X\cup Y)$。若两行 $t_1, t_2$ 拥有相同的 $X$ 值，则将它们的 $Y$ 分量互换构造的交叉行 $t_3, t_4$ 也必属于合法实例[^fagin][^design]：

$$
t_3[X] = t_4[X] = t_1[X],\quad t_3[Y] = t_1[Y],\; t_3[Z] = t_2[Z],\quad t_4[Y] = t_2[Y],\; t_4[Z] = t_1[Z]
$$

**第四范式**（4NF）要求每条非平凡多值依赖 $X \twoheadrightarrow Y$（$Y \nsubseteq X$ 且 $X \cup Y \neq R$）的决定项 $X$ 必须是超键[^fagin]。按 `buyer_id ->> phone` 将上表拆为 `buyer_phone(buyer_id, phone)` 与 `buyer_address(buyer_id, delivery_address)`，存储量立即从乘积 $m \times k$ 降回和 $m + k$。

| 范式级别 | 形式化准入条件 | 仍可能残留的冗余来源 |
| --- | --- | --- |
| 1NF | 属性域原子化，无重复组 | 部分函数依赖、传递依赖 |
| 2NF | 1NF 且无非主属性对候选键的部分依赖 | 传递依赖 |
| 3NF | 非平凡 $X \to A$ 满足 $X$ 为超键或 $A$ 为主属性 | 非超键决定主属性造成的冗余 |
| BCNF | 一切非平凡 $X \to Y$ 的决定项 $X$ 皆为超键 | 独立多值属性交叉膨胀 |
| 4NF | 一切非平凡多值依赖 $X \twoheadrightarrow Y$ 的 $X$ 皆为超键 | 多元连接依赖（5NF 范畴） |

## 无损连接与依赖保持的分解权衡

拆表必须回答两道验证题：**拼回去会不会凭空多出假行**（无损连接），以及**单表约束还能不能挡住坏写入**（依赖保持）[^design]。

### 无损连接判据与 Chase 检验直觉

无空值模型下，二元分解 $(R_1, R_2)$ 满足**无损连接**（lossless join）的充要条件是交集至少函数决定一侧全属性[^design][^ahu]：

$$
(R_1 \cap R_2) \to R_1 \in F^+ \quad \text{或} \quad (R_1 \cap R_2) \to R_2 \in F^+
$$

来看**虚假元组**（spurious tuples）的反例：取 $R(o, b, s)$ 表示“买家 $b$ 的订单 $o$ 买了商品 $s$”，唯一依赖 $o \to b$，合法事实只有 `(41, 7, 'P7')` 和 `(43, 7, 'P8')`。若按非键属性 `b` 误拆成 $R_1(o, b)$ 和 $R_2(b, s)$，交集 $\{b\}$ 不是任一表的超键；自然连接 $R_1 \bowtie R_2$ 会把 `b = 7` 的订单与商品交叉配对，吐出 4 行结果，多出 `(41, 7, 'P8')` 与 `(43, 7, 'P7')` 两行从未发生的假交易！若按决定项 `o` 拆成 $(o, b)$ 与 $(o, s)$，交集 $\{o\}$ 是 $(o, b)$ 的超键，连接精确还原原两行。同样，四表分拆每一步的交集（`sku`、`buyer_id`、`order_id`）皆为拆出表主键，配以非空外键防止内连接丢行，即可在全部合法数据上保无损[^pg-constraints]。

```mermaid title="自然连接能否还原两行订单" description="两笔订单 41、43 的买家都是 7，商品分别是 P7、P8。用买家 b 重连会得到四种组合；用订单号 o 重连，每笔订单只配回自己的商品。"
flowchart TB
 rows["原始订单、买家、商品<br/>(41, 7, P7)<br/>(43, 7, P8)"]
 rows --> buyer["共用买家号 b<br/>订单与买家<br/>买家与商品"]
 rows --> ord["共用订单号 o<br/>订单与买家<br/>订单与商品"]
 buyer --> bad["重连得 4 行<br/>多出 41–P8、43–P7"]
 ord --> good["重连得 2 行<br/>还原 41–P7、43–P8"]
 class rows resource
 class bad risk
 class good result
```

面对一次性拆出三张以上表 $(R_1, \dots, R_k)$ 的情况，可使用 **$n$ 元 Chase 检验**[^design][^ahu]：构造 $k \times \lvert R \rvert$ 表格，第 $i$ 行含属性 $A_j$ 时填确定符号 $a_j$、否则填下标符号 $b_{i,j}$；反复应用 $F$ 中依赖 $X \to Y$，每当两行在 $X$ 列同号就把它们在 $Y$ 列归并成同号（优先留 $a_j$）。只要归并停机时出现**至少一整行全为 $a_1, \dots, a_m$**，分解即全局无损[^ahu]。

### 依赖保持与依赖集投影

记 $F^+$ 投影到子表 $R_i$ 上的局部依赖集合为 $\pi_{R_i}(F) = \{X \to Y \in F^+ \mid XY \subseteq R_i\}$。当且仅当所有子表的局部依赖闭包之和等于全集：

$$
\left(\bigcup_{i=1}^{k} \pi_{R_i}(F)\right)^+ = F^+
$$

分解才满足**依赖保持**（dependency preservation）——意味着每一条业务规则都能用单表主键、`UNIQUE` 或行约束拦截，无需跨表连接才能发现坏写入[^design]。

### 3NF 与 BCNF 的经典取舍：(customer, sku, specialist)

无损与依赖保持并非总能连同 BCNF 一并拿到。假设售后派单表 $R(\text{customer}, \text{sku}, \text{specialist})$ 遵守两条业务规则[^design]：
1. $(\text{customer}, \text{sku}) \to \text{specialist}$（同一客户同一商品至多分配一名专员）
2. $\text{specialist} \to \text{sku}$（每位专员只专精一款商品）

它的候选键是 $(\text{customer}, \text{sku})$ 与 $(\text{customer}, \text{specialist})$。由于第二条右侧 `sku` 属于主属性，整张表**过得了 3NF**；但 `specialist` 非超键，**过不了 BCNF**[^design]。若按 `specialist -> sku` 拆成 `specialist_sku(specialist PK, sku)` 和 `customer_specialist(customer, specialist, PK(customer, specialist))` 两张 BCNF 表，连接固然无损、专员到商品也不重复，却把第一条依赖的三个属性撕进了两张表！只要把专精 `P7` 的两名专员 `Alice` 与 `Bob` 同时分给 `Cust-7`，两张表的单表主键都会顺利放行，直到两表连接才暴露同一 `(Cust-7, P7)` 竟对应了两名专员[^design]。

实际落库通常二选一：或**留守 3NF 并以复合外键联动锁死**——先建 `specialist_sku(specialist PK, sku, UNIQUE(specialist, sku))`，再在 `assignment_3nf(customer, sku, specialist, PRIMARY KEY(customer, sku), FOREIGN KEY(specialist, sku) REFERENCES specialist_sku(specialist, sku))` 上同时守住两条规则（容忍 `sku` 受控冗余但写入单步拒绝）[^pg-constraints]；或**采用 BCNF**，并在写入事务中借助[显式锁或可串行化隔离](/posts/database-internals/transactions-isolation-anomalies/#幻读防护与-postgresql-显式锁模式)跨表检查后提交。

:::important[无损连接不可妥协，依赖保持按写入代价取舍]
**无损连接是语义等价的底线**。当 BCNF 与依赖保持冲突时，任何关系模式一定能无损且依赖保持地分解至 3NF[^bernstein]，但未必存在同样两全的 BCNF 分解[^design]。若未来因读性能需要刻意添加冗余列，也应先把规范化基准立稳，再按[对账与事实基准](/posts/database-internals/denormalization-query-oriented-modeling/#对账基准新鲜度与恢复路径)管理读副本。
:::

## 实验：无损重构、虚假元组与约束验证

下面用自包含的 Python 3 + `sqlite3` 脚本（兼容 Python 3.9 及以上版本）在同一内存库上实测三组结论：订单宽表异常与四表无损重构、有损分解造出的虚假元组反例，以及 BCNF 与 3NF 在 `(customer, sku, specialist)` 上的约束差异[^sqlite-fk][^sqlite-pragma][^sqlite-savepoint][^sqlite-rescode]。保存为 `normalization_lab.py` 并运行 `python3 normalization_lab.py`：

```python title="normalization_lab.py"
import platform
import sqlite3

print("Python:", platform.python_version(), "| SQLite:", sqlite3.sqlite_version)

db = sqlite3.connect(":memory:")
try:
    db.execute("PRAGMA foreign_keys = ON")
    assert db.execute("PRAGMA foreign_keys").fetchone() == (1,)

    # 1. Wide table update anomaly & 4-table lossless reconstruction
    db.executescript("""
        CREATE TABLE wide (
            o INT, n INT, b INT, buyer TEXT, s TEXT, name TEXT, price INT,
            PRIMARY KEY (o, n)
        );
        INSERT INTO wide VALUES
            (41, 1, 7, 'Lin', 'P7', 'Blue', 1200),
            (41, 2, 7, 'Lin', 'P8', 'Tray', 500),
            (42, 1, 8, 'Wu',  'P7', 'Blue', 1000);
        SAVEPOINT mistake;
        UPDATE wide SET name = 'Sea Blue' WHERE o = 41 AND s = 'P7';
    """)
    print(
        "Wide P7 names after partial update:",
        db.execute("SELECT DISTINCT name FROM wide WHERE s = 'P7' ORDER BY name").fetchall(),
    )
    db.execute("ROLLBACK TO mistake")
    db.execute("RELEASE mistake")

    db.executescript("""
        CREATE TABLE buyer (b INTEGER PRIMARY KEY, label TEXT NOT NULL);
        CREATE TABLE product (s TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE header (o INTEGER PRIMARY KEY, b INT NOT NULL REFERENCES buyer(b));
        CREATE TABLE line (
            o INT NOT NULL REFERENCES header(o),
            n INT NOT NULL,
            s TEXT NOT NULL REFERENCES product(s),
            price INT NOT NULL CHECK (price >= 0),
            PRIMARY KEY (o, n)
        );
        INSERT INTO buyer   SELECT DISTINCT b, buyer FROM wide;
        INSERT INTO product SELECT DISTINCT s, name  FROM wide;
        INSERT INTO header  SELECT DISTINCT o, b     FROM wide;
        INSERT INTO line    SELECT o, n, s, price    FROM wide;
    """)
    joined_sql = """
        SELECT l.o, l.n, h.b, b.label, l.s, p.name, l.price
        FROM line AS l
        JOIN header AS h  ON l.o = h.o
        JOIN buyer AS b   ON h.b = b.b
        JOIN product AS p ON l.s = p.s
        ORDER BY l.o, l.n
    """
    reconstructed = db.execute(joined_sql).fetchall()
    assert reconstructed == db.execute("SELECT * FROM wide ORDER BY o, n").fetchall()
    print("Lossless reconstructed rows:", len(reconstructed))

    for bad_row in [(41, 1, "P7", 100), (41, 3, "absent", 100), (41, 3, "P7", -1)]:
        try:
            db.execute("INSERT INTO line VALUES (?, ?, ?, ?)", bad_row)
        except sqlite3.IntegrityError as err:
            err_name = getattr(err, "sqlite_errorname", type(err).__name__)
            print("Rejected bad write", bad_row, "->", err_name)
        else:
            raise AssertionError(bad_row)

    db.execute("UPDATE product SET name = 'Sea Blue' WHERE s = 'P7'")
    print(
        "P7 receipts after catalog rename:",
        [(r[0], r[5], r[6]) for r in db.execute(joined_sql) if r[4] == "P7"],
    )
    assert not db.execute("PRAGMA foreign_key_check").fetchall()

    # 2. Lossy decomposition producing spurious tuples vs lossless split
    db.executescript("""
        CREATE TABLE order_buyer_sku (
            o INT NOT NULL,
            b INT NOT NULL,
            s TEXT NOT NULL,
            PRIMARY KEY (o, s)
        );
        INSERT INTO order_buyer_sku VALUES (41, 7, 'P7'), (43, 7, 'P8');

        -- Lossy split on non-key attribute b: (o, b) and (b, s)
        CREATE TABLE r_ob AS SELECT DISTINCT o, b FROM order_buyer_sku;
        CREATE TABLE r_bs AS SELECT DISTINCT b, s FROM order_buyer_sku;
        -- Lossless split on o (since o -> b): (o, b) and (o, s)
        CREATE TABLE r_os AS SELECT DISTINCT o, s FROM order_buyer_sku;
    """)
    orig = set(db.execute("SELECT o, b, s FROM order_buyer_sku").fetchall())
    lossy = set(
        db.execute("SELECT r_ob.o, r_ob.b, r_bs.s FROM r_ob JOIN r_bs ON r_ob.b = r_bs.b").fetchall()
    )
    lossless = set(
        db.execute("SELECT r_ob.o, r_ob.b, r_os.s FROM r_ob JOIN r_os ON r_ob.o = r_os.o").fetchall()
    )
    spurious = sorted(lossy - orig)
    assert lossless == orig and len(spurious) == 2
    print("Original rows:", sorted(orig))
    print("Spurious tuples from lossy join:", spurious)
    print("Lossless join matches original:", lossless == orig)

    # 3. 3NF vs BCNF dependency-preservation trade-off
    db.executescript("""
        -- BCNF decomposition of (customer, sku, specialist)
        CREATE TABLE specialist_sku (
            specialist TEXT PRIMARY KEY,
            sku TEXT NOT NULL
        );
        CREATE TABLE customer_specialist (
            customer TEXT NOT NULL,
            specialist TEXT NOT NULL REFERENCES specialist_sku(specialist),
            PRIMARY KEY (customer, specialist)
        );
        INSERT INTO specialist_sku VALUES ('Alice', 'P7'), ('Bob', 'P7');
        INSERT INTO customer_specialist VALUES ('Cust-7', 'Alice'), ('Cust-7', 'Bob');

        -- 3NF single table enforces (customer, sku) -> specialist via PK
        CREATE TABLE assignment_3nf (
            customer TEXT NOT NULL,
            sku TEXT NOT NULL,
            specialist TEXT NOT NULL,
            PRIMARY KEY (customer, sku)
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
    try:
        db.execute("INSERT INTO assignment_3nf VALUES ('Cust-7', 'P7', 'Bob')")
    except sqlite3.IntegrityError as err:
        err_name = getattr(err, "sqlite_errorname", type(err).__name__)
        print("3NF PK rejected duplicate (customer, sku):", err_name)
finally:
    db.close()
```

一组运行结果如下。关注分解前后的行集合，以及各项约束是否拒绝了相应写入。

```text
Python: 3.14.0 | SQLite: 3.51.2
Wide P7 names after partial update: [('Blue',), ('Sea Blue',)]
Lossless reconstructed rows: 3
Rejected bad write (41, 1, 'P7', 100) -> SQLITE_CONSTRAINT_PRIMARYKEY
Rejected bad write (41, 3, 'absent', 100) -> SQLITE_CONSTRAINT_FOREIGNKEY
Rejected bad write (41, 3, 'P7', -1) -> SQLITE_CONSTRAINT_CHECK
P7 receipts after catalog rename: [(41, 'Sea Blue', 1200), (42, 'Sea Blue', 1000)]
Original rows: [(41, 7, 'P7'), (43, 7, 'P8')]
Spurious tuples from lossy join: [(41, 7, 'P8'), (43, 7, 'P7')]
Lossless join matches original: True
BCNF joined rows (violates (customer, sku) -> specialist): [('Cust-7', 'P7', 'Alice'), ('Cust-7', 'P7', 'Bob')]
3NF PK rejected duplicate (customer, sku): SQLITE_CONSTRAINT_PRIMARYKEY
```

Python 3.11 起可通过 `sqlite_errorname` 显示 SQLite 的错误名称[^py-err]。较早的版本会回退显示 `IntegrityError`，仍可核对同样的断言与行集合。根据这些结果，可以检查三条设计结论。

1. **脏数据先撤销再迁移**：`SAVEPOINT` 回滚说明拆表不能替业务决定冲突名称谁真谁假[^sqlite-savepoint]；拆表后主键、外键与 `CHECK` 分别拦截三类非法写入[^sqlite-rescode]，只改一行 `product` 即可让两条收据同步读取 `Sea Blue` 而保留各自的成交单价 `1200` 与 `1000`。
2. **样本无误不等于通解成立**：第 2 段代码即便从真实的两行数据出发，错按非键 `b` 拆分也会在连接后产生两条虚假元组；第 1 段四表重构在所有合法数据集上都无损，依据的是各步交集均覆盖拆出表主键的代数性质，而非这 3 行相等。
3. **BCNF 与 3NF 的写入边界差异真实存在**：BCNF 子表各自放行 `'Alice'` 与 `'Bob'`，连接后才显现违例；3NF 表在第二次写入时立刻被 `PRIMARY KEY (customer, sku)` 驳回。

## 总结

- 从 ER 模型到关系七步映射：区分强实体、带部分键的弱实体、多值属性以及 ISA 继承（不相交/重叠、完全/部分）的三种建表法，先按事实生命周期划清边界再写 DDL。
- 函数依赖与属性闭包：$X \to Y$ 描述跨越一切合法状态的业务规则；靠 Armstrong 公理、属性闭包 $X^+$ 和正则覆盖 $F_c$ 求解全部候选键与无关属性，不能靠增加自增 `id` 掩盖部分依赖。
- 1NF 到 4NF 的演进主线：1NF 消除重复组，2NF 消除部分依赖，3NF 消除传递依赖，BCNF 要求所有决定项皆为超键，4NF 借助多值依赖 $X \twoheadrightarrow Y$ 拆解独立多值集的笛卡尔膨胀。
- 以无损连接为底线权衡依赖保持：保证交集函数决定一侧全属性（或通过 $n$ 元 Chase 检验）避免虚假元组；当 BCNF 与依赖保持不可兼得时，根据写入约束成本选择 3NF（可加复合外键）或 BCNF 配合事务内跨表锁。

逻辑表结构定型后，接下来有两条互补的阅读路线：顺着存储与执行引擎继续向下，可在[存储页、元组与堆文件布局](/posts/database-internals/storage-pages-tuples-heap-files/#槽位页与堆元组的物理布局)与[查询处理与执行](/posts/database-internals/query-processing-execution/#查询执行模型从-volcano-到向量化)观察这些规范化表如何装入数据页并经连接算子拼回；若面临频繁连接带来的读取延迟，则可先跳至专题篇[《反规范化与面向查询的建模》](/posts/database-internals/denormalization-query-oriented-modeling/#什么时候用冗余换读取建模与预算)，以本篇规范化模型作基准安全维护读副本。

## 延伸阅读

- Peter P. S. Chen，[The Entity-Relationship Model—Toward a Unified View of Data](http://hdl.handle.net/1721.1/47432)（*ACM TODS*, 1976）——ER 概念建模与弱实体抽象的奠基论文
- Avi Silberschatz、Henry F. Korth、S. Sudarshan，[Database System Concepts（第七版，第 6–7 章讲义）](https://www.db-book.com/slides-dir/index.html)——覆盖 ER 映射、Armstrong 公理、正则覆盖、3NF 合成与 Chase 检验的完整例题与证明
- Ronald Fagin，[Multivalued Dependencies and a New Normal Form for Relational Databases](https://doi.org/10.1145/320557.320571)（*ACM TODS*, 1977）与 Philip A. Bernstein，[Synthesizing Third Normal Form Relations from Functional Dependencies](https://doi.org/10.1145/320493.320489)（*ACM TODS*, 1976）——分别确立 4NF/多值依赖理论与依赖保持 3NF 合成算法

[^chen]: [The Entity-Relationship Model—Toward a Unified View of Data](http://hdl.handle.net/1721.1/47432)——提出实体集、联系集、属性域与参与约束的概念建模框架。

[^er]: [Database System Concepts 第七版第 6 章讲义](https://www.db-book.com/slides-dir/PDF-dir/ch6.pdf)——详述基数比、完全/部分参与度、弱实体集与部分键、ISA 继承的三类建表策略及 ER 到关系模式的七步映射流程。

[^codd]: [A Relational Model of Data for Large Shared Data Banks](https://research.ibm.com/publications/a-relational-model-of-data-for-large-shared-data-banks)——奠定关系模型、键与第一范式（原子域消除嵌套重复组）的理论基础。

[^codd2]: [Further Normalization of the Data Base Relational Model (DBLP Codd71a)](https://dblp.org/rec/persons/Codd71a)——形式化定义函数依赖以及第二范式（2NF）和第三范式（3NF）。

[^armstrong]: [Dependency Structures of Data Base Relationships (DBLP Armstrong74)](https://dblp.org/rec/conf/ifip/Armstrong74)——提出自反律、增广律与传递律三条 Armstrong 公理，证明其对函数依赖推导的可靠性与完备性。

[^design]: [Database System Concepts 第七版第 7 章讲义](https://www.db-book.com/slides-dir/PDF-dir/ch7.pdf)——系统梳理三类更新异常、属性闭包 $X^+$ 算法、正则覆盖 $F_c$、2NF/3NF/BCNF 形式化定义、无损连接判据与依赖保持投影。

[^bernstein]: [Synthesizing Third Normal Form Relations from Functional Dependencies](https://doi.org/10.1145/320493.320489)——证明了基于正则覆盖的 3NF 合成算法，保证同时满足无损连接与依赖保持。

[^fagin]: [Multivalued Dependencies and a New Normal Form for Relational Databases](https://doi.org/10.1145/320557.320571)——定义多值依赖 $X \twoheadrightarrow Y$、第四范式（4NF）准入条件以及基于 MVD 的二元无损连接充要判据。

[^ahu]: [The Theory of Joins in Relational Databases](https://doi.org/10.1145/320083.320091)——证明连接无损性的充要判定条件并提出检验任意多元分解无损性的 Chase 算法。

[^pg-constraints]: [PostgreSQL 18: Constraints](https://www.postgresql.org/docs/18/ddl-constraints.html)——说明主键、复合主键、唯一约束、复合外键以及条件 `CHECK` 约束的声明语法与校验语义。

[^pg-gen]: [PostgreSQL 18: Generated Columns](https://www.postgresql.org/docs/18/ddl-generated-columns.html)——描述仅能引用同表当前行确定性表达式的生成列机制及其与跨行聚合派生属性的区别。

[^pg-json]: [PostgreSQL 18: JSON Types](https://www.postgresql.org/docs/18/datatype-json.html)——说明 `json` 与 `jsonb` 半结构化列类型的语义边界及不直接承载列级外键参照的特征。

[^pg-arrays]: [PostgreSQL 18: Arrays](https://www.postgresql.org/docs/18/arrays.html)——介绍数组类型对多值存储的支持及其无法像规范化子表那样对单元素施加外键约束的限制。

[^sqlite-fk]: [SQLite: Foreign Key Support](https://sqlite.org/foreignkeys.html)——说明外键检查按连接隔离及 `PRAGMA foreign_keys = ON` 的启用要求。

[^sqlite-pragma]: [SQLite: PRAGMA foreign_key_check](https://www.sqlite.org/pragma.html#pragma_foreign_key_check)——说明巡检全库或指定表是否存在悬空外键引用的诊断指令。

[^sqlite-savepoint]: [SQLite: SAVEPOINT](https://www.sqlite.org/lang_savepoint.html)——定义命名保存点 `SAVEPOINT`、`ROLLBACK TO` 与 `RELEASE` 的局部回滚语义。

[^sqlite-rescode]: [SQLite: Result and Error Codes](https://www.sqlite.org/rescode.html)——列出 `SQLITE_CONSTRAINT_PRIMARYKEY`、`SQLITE_CONSTRAINT_FOREIGNKEY` 与 `SQLITE_CONSTRAINT_CHECK` 等约束扩展错误码。

[^py-err]: [Python 3: sqlite3.Error.sqlite_errorname](https://docs.python.org/3/library/sqlite3.html#sqlite3.Error.sqlite_errorname)——说明自 Python 3.11 起异常对象暴露 SQLite 扩展错误码符号名的属性。
