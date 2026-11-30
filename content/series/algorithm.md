---
tags: [algorithm]
order:
  # 哈希表与查找
  - post/algorithm/two-sum
  - post/algorithm/group-anagrams
  - post/algorithm/longest-consecutive-sequence
  - post/algorithm/subarray-sum-equals-k
  - post/algorithm/lru
  # 双指针
  - post/algorithm/move-zeroes
  - post/algorithm/container-with-most-water
  - post/algorithm/three-sum
  - post/algorithm/four-sum
  - post/algorithm/trapping-rain-water
  - post/algorithm/longest-palindromic-substring
  # 滑动窗口
  - post/algorithm/find-all-anagrams-in-a-string
  - post/algorithm/longest-substring-without-repeating-characters
  - post/algorithm/minimum-window-substring
  - post/algorithm/sliding-window-maximum
  # 区间
  - post/algorithm/merge-intervals
  - post/algorithm/insert-interval
  - post/algorithm/data-stream-as-disjoint-intervals
  # 链表
  - post/algorithm/linked-list-intersection
  - post/algorithm/palindrome-linked-list
  - post/algorithm/linked-list-cycle-ii
  - post/algorithm/add-two-numbers
  - post/algorithm/remove-nth-node-from-end
  - post/algorithm/copy-list-with-random-pointer
  - post/algorithm/reverse-nodes-in-k-group
  - post/algorithm/sort-list
  - post/algorithm/merge-k-sorted-lists
  # 二叉树
  - post/algorithm/maximum-depth-of-binary-tree
  - post/algorithm/binary-tree-inorder-traversal
  - post/algorithm/binary-tree-level-order-traversal
  - post/algorithm/invert-binary-tree
  - post/algorithm/symmetric-tree
  - post/algorithm/binary-tree-right-side-view
  - post/algorithm/diameter-of-binary-tree
  - post/algorithm/binary-tree-maximum-path-sum
  - post/algorithm/lowest-common-ancestor-of-a-binary-tree
  - post/algorithm/validate-binary-search-tree
  - post/algorithm/kth-smallest-element-in-a-bst
  - post/algorithm/convert-sorted-array-to-binary-search-tree
  - post/algorithm/construct-binary-tree-from-preorder-and-inorder-traversal
  - post/algorithm/flatten-binary-tree-to-linked-list
  - post/algorithm/path-sum-iii
  # 动态规划
  - post/algorithm/climbing-stairs
  - post/algorithm/pascals-triangle
  - post/algorithm/house-robber
  - post/algorithm/maximum-subarray
  - post/algorithm/maximum-product-subarray
  - post/algorithm/coin-change
  - post/algorithm/perfect-squares
  - post/algorithm/partition-equal-subset-sum
  - post/algorithm/word-break
  - post/algorithm/longest-increasing-subsequence
  - post/algorithm/unique-paths
  - post/algorithm/minimum-path-sum
  - post/algorithm/longest-common-subsequence
  - post/algorithm/edit-distance
  - post/algorithm/longest-valid-parentheses
  # 回溯
  - post/algorithm/permutations
  - post/algorithm/subsets
  - post/algorithm/letter-combinations-of-a-phone-number
  - post/algorithm/combination-sum
  - post/algorithm/generate-parentheses
  - post/algorithm/palindrome-partitioning
  - post/algorithm/word-search
  - post/algorithm/n-queens
  # 图遍历与前缀树
  - post/algorithm/number-of-islands
  - post/algorithm/rotting-oranges
  - post/algorithm/course-schedule
  - post/algorithm/implement-trie-prefix-tree
  # 有序查找
  - post/algorithm/find-first-and-last-position-of-element-in-sorted-array
  - post/algorithm/search-a-2d-matrix
  - post/algorithm/search-a-2d-matrix-ii
  - post/algorithm/search-in-rotated-sorted-array
  - post/algorithm/median-of-two-sorted-arrays
  # 栈
  - post/algorithm/valid-parentheses
  - post/algorithm/min-stack
  - post/algorithm/decode-string
  - post/algorithm/daily-temperatures
  - post/algorithm/largest-rectangle-in-histogram
  # 堆
  - post/algorithm/top-k-elements
  - post/algorithm/find-median-from-data-stream
  # 贪心
  - post/algorithm/best-time-to-buy-and-sell-stock
  - post/algorithm/jump-game
  - post/algorithm/partition-labels
  # 矩阵与数组
  - post/algorithm/product-of-array-except-self
  - post/algorithm/first-missing-positive
  - post/algorithm/rotate-array-and-matrix
  - post/algorithm/set-matrix-zeroes
  - post/algorithm/spiral-matrix
  # 技巧
  - post/algorithm/linear-cancellation-tricks
  - post/algorithm/sort-colors
  - post/algorithm/next-permutation
  - post/algorithm/find-the-duplicate-number
sections:
  - tag: hash-table
    title: 哈希表与查找
    route: 数组与扫描
  - tag: two-pointer
    title: 双指针
    route: 数组与扫描
  - tag: sliding-window
    title: 滑动窗口
    route: 数组与扫描
  - tag: interval
    title: 区间
    route: 数组与扫描
  - tag: linked-list
    title: 链表
    route: 链表、树与图
  - tag: binary-tree
    title: 二叉树
    route: 链表、树与图
  - tag: dynamic-programming
    title: 动态规划
    route: 搜索与决策
  - tag: backtracking
    title: 回溯
    route: 搜索与决策
  - tag: graph
    title: 图遍历与前缀树
    route: 链表、树与图
  - tag: binary-search
    title: 有序查找：二分与阶梯搜索
    route: 查找与进阶技巧
  - tag: stack
    title: 栈
    route: 查找与进阶技巧
  - tag: heap
    title: 堆
    route: 查找与进阶技巧
  - tag: greedy
    title: 贪心
    route: 搜索与决策
  - tag: matrix
    title: 矩阵与数组
    route: 数组与扫描
  - tag: tricks
    title: 抵消、划分、排列与判环
    route: 查找与进阶技巧
title: "算法题解与思考"
description: "从两数之和到动态规划，按解题方法选读 LeetCode Hot 100 及相关题解。"
---

示例主要使用 Python 和 C++。遇到长得相似的题，可以先比较输入保证。两篇有序矩阵查找相邻排列：[行与行也有序](/posts/algorithm/search-a-2d-matrix/)时能展平二分，[只保证各行各列有序](/posts/algorithm/search-a-2d-matrix-ii/)时，右上角的一次比较能排除一行或一列。

初读递归与回溯，可以先从[调用栈与状态恢复](/posts/understanding-recursion/)入手。读完链表的快慢指针，再试试用同一思路解[《寻找重复数》](/posts/algorithm/find-the-duplicate-number/)；比较贪心与动态规划时，可以从[《零钱兑换》](/posts/algorithm/coin-change/)看局部选择何时失效。
