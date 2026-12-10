---
title: "数据流的中位数：用对顶堆维护左右两半"
publishDate: "2026-12-10T12:00:00+08:00"
description: "LeetCode 295 数据流的中位数：用大顶堆维护较小一半、小顶堆维护较大一半，通过固定顺序转运维持数量与大小双不变式，实现摊还 O(log(n + 1)) 插入与 O(1) 查询。"
tags: ["algorithm", "heap", "python", "cpp"]
---

[LeetCode 295. 数据流的中位数](https://leetcode.cn/problems/find-median-from-data-stream/description/?envType=study-plan-v2&envId=top-100-liked)（Hot 100，困难）要求设计一个支持动态添加整数并随时查询当前所有元素中位数的数据结构 `MedianFinder`：

- `addNum(num)`：从数据流中添加一个整数到数据结构中；
- `findMedian()`：返回目前所有元素的中位数。

题目保证数据流中的元素范围在 $[-10^5, 10^5]$，总操作次数不超过 $5 \times 10^4$，且 `findMedian` 仅在至少已添加一个元素后调用。

## 从静态切分到动态对顶堆

在[《寻找两个正序数组的中位数：在短数组上二分切分点》](/posts/algorithm/median-of-two-sorted-arrays/)中，我们把有序数据切成数量相等（或左半多 1 个）且满足 $\max(\text{左半}) \le \min(\text{右半})$ 的两段，从而只靠两个端点值就确定了中位数。

当元素逐个到达时，用二分查找可以很快找到新数在有序数组里的位置，但为它腾出位置最多要移动 $O(n)$ 个元素。求中位数只用到分界处的值，可以用一对**对顶堆**保存左右两半。把左半放进大顶堆 `small`，堆顶就是左半的最大值。把右半放进小顶堆 `large`，堆顶就是右半的最小值。两个堆顶恰好对应分界线两侧相邻的数[^heap-diagram]。

我们约定两条核心不变式：

1. **数量不变式**：`len(small) == len(large)` 或 `len(small) == len(large) + 1`（即总数为奇数时，多出来的那 1 个元素固定放在左半大顶堆 `small`）；
2. **有序不变式**：`small` 中的所有元素都不大于 `large` 中的所有元素，两堆均非空时，等价于 $\text{top}(\text{small}) \le \text{top}(\text{large})$。

### 为什么只需比较两堆的元素个数？

假设已经读入 `2, 5, 7, 10`。左堆顶是 5，右堆顶是 7，中位数是 6。如果下一个数是 8，按数量左边该多一个，但直接把 8 放在左边就会超过右堆顶 7。先把 8 放进右边，再从右边取最小值，就能同时满足数量和大小关系。

1. **两堆等长，给左边补一个。** 插入 8 后，右边的候选是 7、8、10。把最小的 7 移到左边，8 留在右边。现在左边有 2、5、7，五个数正中的第 3 个数就是左堆顶 7。
2. **左堆多一个，给右边补一个。** 接着插入 3，先放入左堆，再把其中最大的 7 移到右边。现在两边各有三个数，第 3 个数是左堆顶 5，第 4 个数是右堆顶 7，中位数回到 6。

在开头的图解中切换为「先 3 后 8」，两次跨堆的都是新数。两次操作的方向与前例相同：堆的大小决定哪边需要补一个，堆顶决定补过去的是哪个值。两个堆起初都为空时也适用等长分支，第一个数经过右堆后进入左堆。

## Python：取反模拟大顶堆与 `heappushpop`

这里使用 Python 标准库 `heapq` 的小顶堆接口。将存入 `small` 的数值取负（`-x`），即可等价实现大顶堆；配合 `heapq.heappushpop(heap, val)` 在单次堆调整内完成“先压入后弹出极值”[^py-heapq]：

```python
import heapq


class MedianFinder:
    def __init__(self) -> None:
        # `small` is a max-heap simulated by storing negated values.
        self._small: list[int] = []
        # `large` is a standard min-heap.
        self._large: list[int] = []

    def addNum(self, num: int) -> None:
        # Time complexity: O(log(n + 1)) amortized
        if len(self._small) == len(self._large):
            # Push into `large` first, then move its minimum to `small`.
            moved = heapq.heappushpop(self._large, num)
            heapq.heappush(self._small, -moved)
        else:
            # Push into `small` first, then move its maximum to `large`.
            moved = -heapq.heappushpop(self._small, -num)
            heapq.heappush(self._large, moved)

    def findMedian(self) -> float:
        # Time complexity: O(1)
        if len(self._small) > len(self._large):
            return float(-self._small[0])
        return (-self._small[0] + self._large[0]) / 2.0
```

## C++：原生双 `std::priority_queue` 实现

C++ 的 `std::priority_queue<int>` 默认就是大顶堆，搭配 `std::priority_queue<int, std::vector<int>, std::greater<int>>` 即可直接构成小顶堆[^cpp-pq]，无需取反：

```cpp
#include <functional>
#include <queue>
#include <vector>

class MedianFinder {
    std::priority_queue<int> small_;
    std::priority_queue<int, std::vector<int>, std::greater<int>> large_;

public:
    MedianFinder() = default;

    void addNum(int num) {
        // Time complexity: O(log(n + 1)) amortized
        if (small_.size() == large_.size()) {
            large_.push(num);
            small_.push(large_.top());
            large_.pop();
        } else {
            small_.push(num);
            large_.push(small_.top());
            small_.pop();
        }
    }

    double findMedian() const {
        // Time complexity: O(1)
        if (small_.size() > large_.size()) {
            return static_cast<double>(small_.top());
        }
        return (static_cast<double>(small_.top()) + static_cast<double>(large_.top())) / 2.0;
    }
};
```

注意在求偶数中位数时先转换为 `double` 再相加，避免在更大整型范围下出现两 `int` 求和溢出。

## 复杂度分析与进阶场景对照

- **时间复杂度**：令 $n$ 为插入后的元素数。`addNum` 做常数次堆顶调整，比较次数为 $O(\log(n+1))$。Python 列表和默认 C++ 优先队列的底层动态数组可能扩容，故计入元素搬移后，插入摊还 $O(\log(n+1))$，一次扩容可能耗时 $O(n)$。`findMedian` 只读取一至两个堆顶，单次 $O(1)$。
- **空间复杂度**：两个堆共同保存已到达的全部 $n$ 个元素，辅助空间为 $O(n)$。

| 场景拓展 | 推荐策略 | 原因 |
| :--- | :------- | :--- |
| 数据流值域固定在 `[0, 100]`（极小稠密值域） | 101 长度计数数组 + 双指针/计数定位 | 插入 $O(1)$，查询 $O(100) = O(1)$，省去堆分配 |
| 99% 的数落在 `[0, 100]`，极少数越界 | `[0, 100]` 计数数组 + 左右溢出计数/有序结构 | 绝大多数中位数查询直接命中内部计数数组 |
| 两个静态已排序数组求中位数 | [短数组切分点二分](/posts/algorithm/median-of-two-sorted-arrays/) | 无需额外空间，$O(1+\log(\min(m,n)+1))$ |

[^heap-diagram]: 图解参考 [Krahets：数据流的中位数（堆，清晰图解）](https://leetcode.cn/problems/find-median-from-data-stream/solutions/2361972/295-shu-ju-liu-de-zhong-wei-shu-dui-qing-gmdo/)。原题解让保存较大一半的小顶堆在奇数时多一个，本文的图和代码统一让左侧大顶堆多一个。

[^py-heapq]: [Python 文档：`heapq` — Heap queue algorithm](https://docs.python.org/3/library/heapq.html)——`heappushpop` 比先 `heappush` 再 `heappop` 少一次堆化调整。

[^cpp-pq]: [cppreference：`std::priority_queue`](https://en.cppreference.com/w/cpp/container/priority_queue.html)——默认模板参数使用 `std::less<T>` 构造大顶堆，传入 `std::greater<T>` 构造小顶堆。
