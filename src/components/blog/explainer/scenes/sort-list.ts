import { dot, example, frame, label } from "./examples.ts";
import { edge } from "./types.ts";

function chains(stage: string, rows: number[][], note: string, compared: number[] = []) {
	const boxes = [label("stage", 180, 19, stage, 328)];
	const edges = [];

	for (const [row, values] of rows.entries()) {
		const y = 116 + (row - (rows.length - 1) / 2) * 50;

		for (const [index, value] of values.entries()) {
			const x = 180 + (index - (values.length - 1) / 2) * 80;
			boxes.push(dot(String(value), x, y, value, compared.includes(value)));

			if (index > 0) edges.push(edge(`to-${value}`, `M${x - 61} ${y} H${x - 20}`));
		}
	}

	return frame(note, boxes, edges);
}

const input = [[4, 2, 1, 3]];
const sorted = [[1, 2, 3, 4]];

const mergeHeads = chains(
	"已接入 1、2 · 比较 4 和 3",
	[[1, 2, 4], [3]],
	"先从右段取 1，再从左段取 2。输出尾指针停在 2，它的 next 暂时仍指向 4。现在比较两段剩余的头节点 4 和 3。",
	[4, 3],
);

export const scene = {
	...example(
		"四个节点如何拆开再接回？",
		"每行沿 next 读出当前的连接，粗框标出正在比较的两个段首。切换归并方式，可以对照同一批节点何时断开、何时接回。",
		193,
		chains("递归 · 原链", input, "从 4 → 2 → 1 → 3 出发，快慢指针找到前半段末尾的 2。"),
		chains(
			"断开中点",
			[
				[4, 2],
				[1, 3],
			],
			"保存右半段头节点 1，再断开 2 → 1。先递归处理左半段。",
		),
		chains(
			"拆开左半段",
			[[4], [2], [1, 3]],
			"断开 4 → 2，得到两条单节点链。此时右半段 1 → 3 仍保持连接。",
		),
		chains(
			"左半段返回，拆开右半段",
			[[2, 4], [1], [3]],
			"左半段合并后返回 2 → 4。接着递归处理右半段，在 1 后断开，得到 1 和 3 两条单节点链。",
		),
		chains(
			"两次递归分别返回",
			[
				[2, 4],
				[1, 3],
			],
			"右半段合并后返回 1 → 3。两段都已有序，先比较它们的头节点 2 和 1。",
			[2, 1],
		),
		mergeHeads,
		chains(
			"合并两条有序链",
			sorted,
			"3 小于 4，让 2 指向 3，再把剩下的 4 接到 3 后面。递归返回新表头 1。",
		),
		chains("迭代 · 原链", input, "从同一条原链出发。长度为 1 的段天然有序，第一轮令 width = 1。"),
		chains(
			"width = 1 · 切出第一对",
			[[4], [2], [1, 3]],
			"先后切出 4 和 2，保存余链的头节点 1。当前只合并切出的这两段。",
		),
		chains(
			"width = 1 · 处理第二对",
			[[2, 4], [1], [3]],
			"第一对接成 2 → 4。现在从余链切出 1 和 3，准备合并第二对。",
		),
		chains(
			"width = 1 · 第一轮接回整链",
			[[2, 4, 1, 3]],
			"第二对合并为 1 → 3，接到 4 后面。此时沿 next 能读完整条链，每两个节点各自有序。",
		),
		chains(
			"width = 2 · 切出两段",
			[
				[2, 4],
				[1, 3],
			],
			"段长翻倍，在 4 后断开。两条有序链分别从 2 和 1 开始，接下来比较这两个段首。",
			[2, 1],
		),
		mergeHeads,
		chains(
			"合并完成 · 段长达到 4",
			sorted,
			"把 2 改接到较小的 3，再接上余下的 4。下一段长达到链表长度，迭代结束。",
		),
	),
	control: { label: "归并方式", options: ["递归", "自底向上"] },
};
