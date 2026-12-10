---
title: "第 K 大元素与前 K 个高频元素：小顶堆、快速选择与频次桶"
publishDate: "2026-12-09T12:00:00+08:00"
description: "合并解析 LeetCode 215 数组中的第 K 个最大元素与 LeetCode 347 前 K 个高频元素：对比大小为 K 的小顶堆、三路快速选择与频次桶，避免重复元素导致的快速选择退化。"
tags: ["algorithm", "heap", "python", "cpp"]
---

Hot 100 中有两道经典的 Top-K 问题：

- [LeetCode 215. 数组中的第 K 个最大元素](https://leetcode.cn/problems/kth-largest-element-in-an-array/description/?envType=study-plan-v2&envId=top-100-liked)：给定整数数组 `nums` 和整数 `k`，返回数组中排序后的第 `k` 个最大元素（注意需要的是第 `k` 大，而不是第 `k` 个互异元素）。题目保证 $1 \le k \le n \le 10^5$。
- [LeetCode 347. 前 K 个高频元素](https://leetcode.cn/problems/top-k-frequent-elements/description/?envType=study-plan-v2&envId=top-100-liked)：给定整数数组 `nums` 和整数 `k`，返回出现频率前 `k` 高的元素，顺序任意，要求时间复杂度优于 $O(n \log n)$。

LC 215 按元素值排名，重复出现的值占多个名次。LC 347 按不同值的最终频次排名，因此作为候选的是“值与频次”这一对。两题都能省掉完整排序，但把原始数据流直接送进同一个堆，会回答不同的问题。

这三种方法维护的对象不同。流式读入时，小顶堆直接保留当前的前 K 项；就地找第 K 大时，快速选择缩小候选区间；按频次取前 K 项时，也可从最高频次的桶向下收集。各方法的适用条件见[方案对比](#方案对比)。

## 路径一：用小顶堆保留排名靠前的候选

在[《合并 K 个升序链表：小顶堆与两两归并》](/posts/algorithm/merge-k-sorted-lists/)中，小顶堆用来在 $k$ 路有序序列的当前头部中快速摘取最小值；而在 Top-K 问题里，小顶堆的堆顶充当**前 $k$ 名门槛**：

1. 保持堆中最多只有 $k$ 个元素，堆顶是这 $k$ 个候选里**最小**的那个（第 $k$ 名守门员）。
2. 新元素到达时，若堆大小不足 $k$ 直接入堆；若已满且新元素**严格大于堆顶**，则弹出堆顶并压入新元素（在 Python 中 `heapq.heapreplace` 或 `heappushpop` 一次调整即可完成）[^py-heapq]。
3. 对 LC 215，扫描完整个数组后，堆顶就是第 $k$ 大的数。对 LC 347，先统计每个不同值的最终频次，再把每个 `(frequency, value)` 送进按频次比较的堆；最后收集堆中的 $k$ 个值。

LC 215 可以边读边维护值的排名，整次扫描耗时 $O(n\log(k+1))$，辅助空间为 $O(k)$。LC 347 还要保存 $m$ 个不同值的计数。下方 C++ 实现为计数表按 $n$ 预留桶，辅助空间为 $O(n+k)$；在平均散列条件下，计数与堆选择合计耗时 $O(n+m\log(k+1))$。当 $m$ 和 $k$ 都与 $n$ 同阶，堆方案不能保证满足 LC 347 关于优于全排序的要求；下文的频次桶能在平均散列条件下做到线性时间。

## 路径二：三路快速选择（LC 215 原地线性期望）

把长度为 $n$ 的数组按升序排列，第 $k$ 大元素的下标就是 `target = n - k`。如果允许原地重排数组，可以用**快速选择**（Quickselect）逐轮缩小包含这个下标的区间[^clrs-select]。

每轮先调用 `_partition3`。它在当前区间中随机选一个基准值 `pivot`，按[《颜色分类：荷兰国旗三路划分》](/posts/algorithm/sort-colors/)中的方法把较小值移到左边，较大值移到右边，返回中间等值段的首尾下标 `lt, gt`。例如在 `[5, 3, 5, 2, 5]` 中选到基准值 `5`，两个较小值占下标 0 和 1，三个 `5` 占下标 2 到 4。求第 2 大时，目标下标是 3，落在等值段内，答案就是 `5`。

`findKthLargest` 只看这两个边界。`target < lt` 时在左侧继续找，`target > gt` 时在右侧继续找，落在两端之间（含端点）就返回 `nums[target]`。基准取自当前区间，等值段至少含一个元素，因此每次继续查找时区间都会缩短。即使十万个数都相同，一轮分区也能找到答案。

随机选择基准时，期望时间为 $O(n)$[^clrs-select]。若每轮都只排除一个元素，最坏时间仍为 $O(n^2)$。两个方法都使用迭代，辅助空间为 $O(1)$。

## 路径三：频次桶与哈希计数（LC 347）

在 LC 347 中，先用哈希表统计每个元素的出现次数 $f_x$。由于任何元素的出现次数必然满足 $1 \le f_x \le n$，频次的值域天然被限制在 $[1, n]$ 之间！

建立长度为 $n+1$ 的桶数组，把频次为 $f$ 的元素放入 `buckets[f]`，从高频向下收集前 $k$ 项。建桶和扫描总共用 $O(n)$ 时间；此前的 `Counter(nums)` 依赖字典查找，两阶段合计在平均散列条件下耗时 $O(n)$，辅助空间为 $O(n)$。若按大小为 $U$ 的整数值域直接寻址计数，可得到确定性的 $O(n+U)$ 时间和空间。

## Python：三路快速选择（LC 215）与频次桶（LC 347）

```python
from collections import Counter
from random import randint


class Solution:
    def findKthLargest(self, nums: list[int], k: int) -> int:
        target = len(nums) - k
        left, right = 0, len(nums) - 1

        while True:
            lt, gt = self._partition3(nums, left, right)
            if target < lt:
                right = lt - 1
            elif target > gt:
                left = gt + 1
            else:
                return nums[target]

    @staticmethod
    def _partition3(nums: list[int], left: int, right: int) -> tuple[int, int]:
        """Partition in place and return the inclusive bounds of the equal values."""
        pivot = nums[randint(left, right)]
        lt, i, gt = left, left, right

        # [left, lt) < pivot     [lt, i) == pivot
        # [i, gt] unexamined     (gt, right] > pivot
        while i <= gt:
            if nums[i] < pivot:
                nums[lt], nums[i] = nums[i], nums[lt]
                lt += 1
                i += 1
            elif nums[i] > pivot:
                nums[i], nums[gt] = nums[gt], nums[i]
                gt -= 1  # Inspect the value swapped into i on the next iteration.
            else:
                i += 1

        return lt, gt

    def topKFrequent(self, nums: list[int], k: int) -> list[int]:
        # LeetCode 347 — O(n) time under average-case hashing, O(n) auxiliary space (bucket sort by frequency)
        counts = Counter(nums)
        buckets: list[list[int]] = [[] for _ in range(len(nums) + 1)]
        for val, freq in counts.items():
            buckets[freq].append(val)

        result: list[int] = []
        for freq in range(len(nums), 0, -1):
            for val in buckets[freq]:
                result.append(val)
                if len(result) == k:
                    return result
        return result
```

## C++：基于 `std::priority_queue` 的通用小顶堆模板

C++ 标准库也提供基于 introsort/quickselect 变体的 `std::nth_element`[^cpp-nth-element]；下面展示更具流式通用性的 `std::priority_queue` 小顶堆实现（配合 `std::greater<>` 构成小顶堆[^cpp-pq]），两题结构几乎完全对称：

```cpp
#include <functional>
#include <queue>
#include <unordered_map>
#include <utility>
#include <vector>

class Solution {
public:
    // LeetCode 215: O(n log(k + 1)) time, O(k) auxiliary space.
    int findKthLargest(const std::vector<int>& nums, int k) const {
        std::priority_queue<int, std::vector<int>, std::greater<int>> min_heap;
        for (int num : nums) {
            if (static_cast<int>(min_heap.size()) < k) {
                min_heap.push(num);
            } else if (num > min_heap.top()) {
                min_heap.pop();
                min_heap.push(num);
            }
        }
        return min_heap.top();
    }

    // LeetCode 347 — Average-hash time: O(n + m log(k + 1)); O(n + k) space including reserved buckets
    std::vector<int> topKFrequent(const std::vector<int>& nums, int k) const {
        std::unordered_map<int, int> counts;
        counts.reserve(nums.size());
        for (int num : nums) {
            ++counts[num];
        }

        using Pair = std::pair<int, int>; // (frequency, value)
        std::priority_queue<Pair, std::vector<Pair>, std::greater<Pair>> min_heap;
        for (const auto& [val, freq] : counts) {
            if (static_cast<int>(min_heap.size()) < k) {
                min_heap.emplace(freq, val);
            } else if (freq > min_heap.top().first) {
                min_heap.pop();
                min_heap.emplace(freq, val);
            }
        }

        std::vector<int> result;
        result.reserve(static_cast<std::size_t>(k));
        while (!min_heap.empty()) {
            result.push_back(min_heap.top().second);
            min_heap.pop();
        }
        return result;
    }
};
```

## 方案对比

| 方法 | 时间复杂度 | 辅助空间 | 抗重复元素退化 | 是否支持在线数据流 |
| :--- | :--------- | :------- | :------------- | :----------------- |
| 容量为 $k$ 的小顶堆 | LC 215 为 $O(n\log(k+1))$；LC 347 平均为 $O(n+m\log(k+1))$ | LC 215 为 $O(k)$；本文 LC 347 按输入长度预留哈希桶，为 $O(n+k)$ | 重复值不影响堆高 | LC 215 可在线维护；LC 347 先计数 |
| 三路快速选择（迭代） | 期望 $O(n)$，最坏 $O(n^2)$ | $O(1)$（原地重排输入） | 整段等于基准的值一起处理 | 否（需全量内存随机访问） |
| 频次桶排序（LC 347） | 平均散列条件下 $O(n)$ | $O(n)$ | 完全免疫 | 否（需先统计全部频次） |

当在线流式需求从“保留最大的 $k$ 个元素”升级为“随时查询整个数据流的中位数（动态 $k = n / 2$）”时，单个小顶堆不再够用，需要大顶堆与小顶堆对顶协作，见[《数据流的中位数：用对顶堆维护左右两半》](/posts/algorithm/find-median-from-data-stream/)。

[^py-heapq]: [Python 文档：`heapq` — Heap queue algorithm](https://docs.python.org/3/library/heapq.html)——提供基于列表的小顶堆原语，`heappush` 与 `heappop` 耗时 $O(\log k)$。

[^clrs-select]: [C. A. R. Hoare (1961): _Algorithm 65: FIND_](https://web.eecs.umich.edu/~weimerw/2008-615/reading/HoareFind.pdf)（*Communications of the ACM*, 4(7), p. 321）与 [_Introduction to Algorithms_ (4th ed., Section 9.2)](https://mitpress.mit.edu/9780262046305/introduction-to-algorithms/)——提出快速选择算法并证明随机化选择的期望时间复杂度为 $\Theta(n)$。

[^cpp-nth-element]: [cppreference：`std::nth_element`](https://en.cppreference.com/w/cpp/algorithm/nth_element.html)——标准库提供的部分排序选择算法，平均时间复杂度为线性 $O(n)$。

[^cpp-pq]: [cppreference：`std::priority_queue`](https://en.cppreference.com/w/cpp/container/priority_queue.html)——容器适配器，默认构建大顶堆，传入 `std::greater<>` 比较器即转为小顶堆。
