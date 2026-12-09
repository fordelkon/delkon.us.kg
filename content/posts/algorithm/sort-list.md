---
title: "排序链表：递归归并与自底向上归并"
publishDate: "2026-10-30T20:00:00+08:00"
description: "LeetCode 148：用 Python 递归归并理解链表排序，再用 C++ 自底向上归并实现 O(n log n) 时间与 O(1) 辅助空间。"
tags: ["algorithm", "linked-list", "python", "cpp"]
---

[LeetCode 148. 排序链表](https://leetcode.cn/problems/sort-list/description/?envType=study-plan-v2&envId=top-100-liked)（Hot 100）要求将链表按升序排列，进阶要求是 $O(n \log n)$ 时间和 $O(1)$ 辅助空间。归并排序适合这道题：切分链表只需断开指针，合并时可以复用节点，无需为节点值准备额外数组。

设节点数为 $n$。输入的 `next` 链须有限且无环，并允许独占改写链接。两版都会永久重排原节点，调用方应使用返回的新头；它们不复制数据节点，C++ 也不分配或释放这些节点，所有权仍由调用方管理。

## Python：先切分，再递归合并

自顶向下的分治递归遵循标准的**分解与合并**模式：先把大链表平分为两个独立子链表分别递归排序，再将有序子链表组合为全局有序链表（详见[《从调用栈理解递归》中的分解与合并](/posts/understanding-recursion/#分解与合并用子问题结果求当前答案)）。具体步骤比较直接：

1. 用快慢指针找到前半段的末尾，保存后半段入口，再断开连接。
2. 分别排序左右两段。
3. 用[《合并 K 个升序链表：小顶堆与两两归并》](/posts/algorithm/merge-k-sorted-lists/)中的双路归并合并两条有序链表。

让 `fast` 从 `head.next` 出发，可以保证长度为 2 时，`slow` 停在第一个节点。断链后两个子问题都比原问题短，递归才能结束。

```python
from typing import Optional


class Solution:
    def sortList(self, head: Optional[ListNode]) -> Optional[ListNode]:
        if head is None or head.next is None:
            return head

        slow = head
        fast = head.next
        while fast is not None and fast.next is not None:
            slow = slow.next
            fast = fast.next.next

        # Both recursive inputs must be shorter and share no nodes.
        right_head = slow.next
        slow.next = None

        left = self.sortList(head)
        right = self.sortList(right_head)
        return self._merge(left, right)

    def _merge(
        self, left: Optional[ListNode], right: Optional[ListNode]
    ) -> Optional[ListNode]:
        dummy = ListNode(0)
        tail = dummy

        while left is not None and right is not None:
            if left.val <= right.val:
                tail.next = left
                left = left.next
            else:
                tail.next = right
                right = right.next
            tail = tail.next

        tail.next = left if left is not None else right
        return dummy.next
```

每层递归中，切分与合并的总耗时为 $O(n)$，递归深度为 $O(\log n)$，因此总时间为 $O(n \log n)$。合并函数是迭代实现，辅助空间为 $O(1)$；整个排序还要计入递归栈，辅助空间为 $O(\log n)$，没有满足进阶要求。哨兵虽然在各次合并时累计创建 $O(n)$ 个，但不会同时被算法持有：一个合并结束后，其哨兵不属于返回链表，成为可回收对象，所以不能把累计分配量当作峰值辅助空间。Python 仍有解释器递归深度限制[^python-recursion-limit]；这里深度是对数级，不是链表长度级。

合并时遇到相等值优先选左侧节点，能保持相同值节点的原始相对顺序，因此排序是稳定的[^stable-sort]。

## C++：按段长翻倍，省去递归栈

自底向上版本从长度为 1 的有序段开始，每轮合并相邻两段，段长依次为 $1, 2, 4, 8, \dots$。每轮开始时，链表由长度为 `width` 的有序段组成（最后一段可以更短）；合并后便得到下一轮的有序段。先扫描一次得到链表长度，就能确定何时结束。这里的段长不变式说明了本实现为何可逐轮排序；一般的迭代改写思路见[《从调用栈理解递归》](/posts/understanding-recursion/#从递归改写为迭代)。

```text
原始:   4 -> 2 -> 1 -> 3
段长 1: [4] + [2] -> [2 -> 4]; [1] + [3] -> [1 -> 3]
段长 2: [2 -> 4] + [1 -> 3] -> [1 -> 2 -> 3 -> 4]
```

`split` 从入口切出至多 `width` 个节点，并返回下一段入口。内层循环先保存尚未处理的部分，再合并当前两段，避免重连指针时丢失后续节点。

```cpp
#include <cstddef>

class Solution {
public:
    ListNode* sortList(ListNode* head) {
        std::size_t length = 0;
        for (ListNode* node = head; node != nullptr; node = node->next) {
            ++length;
        }

        ListNode dummy(0);
        dummy.next = head;

        for (std::size_t width = 1; width < length; width *= 2) {
            ListNode* tail = &dummy;
            ListNode* current = dummy.next;

            // Each pass merges adjacent sorted runs of the current width.
            while (current != nullptr) {
                ListNode* left = current;
                ListNode* right = split(left, width);
                current = split(right, width);
                tail = mergeAfter(tail, left, right);
            }
        }
        return dummy.next;
    }

private:
    static ListNode* split(ListNode* head, std::size_t width) {
        if (head == nullptr) {
            return nullptr;
        }
        for (std::size_t i = 1; i < width && head->next != nullptr; ++i) {
            head = head->next;
        }
        ListNode* next = head->next;
        head->next = nullptr;
        return next;
    }

    static ListNode* mergeAfter(
        ListNode* tail, ListNode* left, ListNode* right
    ) {
        while (left != nullptr && right != nullptr) {
            if (left->val <= right->val) {
                tail->next = left;
                left = left->next;
            } else {
                tail->next = right;
                right = right->next;
            }
            tail = tail->next;
        }
        tail->next = left != nullptr ? left : right;

        // Find the tail so the next merged pair can be appended.
        while (tail->next != nullptr) {
            tail = tail->next;
        }
        return tail;
    }
};
```

一轮中，`split` 扫描各段，`mergeAfter` 合并并找到结果尾部。虽然部分节点会被再次访问，但每个节点每轮只被访问常数次，因此每轮仍为 $O(n)$，总时间为 $O(n \log n)$。最后不足 `width` 个节点的一段也能正常处理；如果没有右段，就直接接回左段。

实现只维护固定数量的指针、计数器和一个局部哨兵，不使用递归，也不在每次合并时堆分配哨兵，辅助空间为 $O(1)$[^cpp-storage-duration]。它同样在值相等时优先选择左段，保持稳定性[^stable-sort]。

这两种写法的主要取舍是控制流程：递归便于理解拆分与合并，自底向上迭代则通过显式管理段长省去调用栈。[《随机链表的复制：哈希表与交织节点》](/posts/algorithm/copy-list-with-random-pointer/)也会利用指针重连节省辅助空间，但复制完成后还需要恢复原链表。

[^stable-sort]: [C++ 工作草案：稳定算法要求](https://eel.is/c++draft/algorithm.stable)——这里只引用稳定性的定义：等价元素保持原有相对次序。本文链表归并的稳定性来自切分保持顺序、相等时优先取左侧，不依赖该库函数的实现或复杂度。

[^cpp-storage-duration]: [C++ 工作草案：自动存储期](https://eel.is/c++draft/basic.stc.auto)——说明普通块作用域局部变量具有自动存储期，存储持续到所在块退出；不规定必须使用物理调用栈，也不意味着指针成员所指对象会被自动释放。

[^python-recursion-limit]: [Python 文档：`sys.getrecursionlimit`](https://docs.python.org/3/library/sys.html#sys.getrecursionlimit)——返回解释器栈的递归深度上限；该限制与算法的渐近栈空间分析是不同层面的约束。
