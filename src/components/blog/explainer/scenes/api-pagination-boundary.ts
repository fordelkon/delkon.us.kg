import { label, line } from "./examples.ts";
import type { Box, Frame, Scene } from "./types.ts";

const before = [
	{ id: "1004", stamp: 30 },
	{ id: "1003", stamp: 20 },
	{ id: "1002", stamp: 20 },
	{ id: "1001", stamp: 10 },
] as const;

const after = [{ id: "1005", stamp: 40 }, ...before];
const pageSize = 2;
const cursor = before[1];

function pages(method: "offset" | "keyset"): Frame[] {
	const byKey = method === "keyset";

	const steps = [
		{
			readout: "读第一页",
			note: "读到 1004、1003。下一张 1002 和 1003 都是时刻 20 的订单。",
		},
		{
			readout: "队首插入",
			note: byKey
				? "1005 插入队首。续页线跟着末行键 (20, 1003)，仍在 1003 与 1002 之间。"
				: "1005 插入队首。跳过两行的边界仍在第二格后，1003 已经移到线右侧。",
		},
		{
			readout: "读第二页",
			note: byKey
				? "返回 1002、1001。同为时刻 20 的 1002 编号较小，恰好是续页的第一行。"
				: "返回 1003、1002。1003 出现在两页里，尽管这张订单本身没有变化。",
		},
	];

	return steps.map(({ readout, note }, step) => {
		const rows = step === 0 ? before : after;

		const boundary = byKey
			? rows.findIndex(
					(row) => row.stamp < cursor.stamp || (row.stamp === cursor.stamp && row.id < cursor.id),
				)
			: pageSize;

		const start = step === 0 ? 0 : boundary;
		const selected = step === 1 ? [] : rows.slice(start, start + pageSize);
		const boundaryX = 43 + 62 * boundary - 4;

		const boxes: Box[] = [
			label("id", 20, 48, "编号", 40),
			label("stamp", 20, 73, "时刻", 40),
			label("boundary", boundaryX, 112, "续页线", 76),
		];

		for (const [index, order] of rows.entries()) {
			const x = 43 + 62 * index;
			boxes.push({
				id: order.id,
				x,
				y: 31,
				width: 54,
				height: 60,
				lines: [order.id, String(order.stamp)],
				glyph: "cell",
				active: selected.includes(order),
			});

			if (step === 1 && index === 0) boxes.push(label("new", x + 27, 15, "新增", 54));

			if (step === 2 && !byKey && order.id === cursor.id) {
				boxes.push(label("repeat", x + 27, 15, "重复", 54));
			}
		}

		return {
			readout,
			note,
			boxes,
			edges: [line("boundary", `M${boundaryX} 26 V99`, true)],
		};
	});
}

export const scene: Scene = {
	title: "插入一张新订单后，第二页从哪里开始？",
	diagramHeight: 132,
	caption: "每页两张订单，编号省略 ord_。粗框标出本页返回的订单，竖线右侧是续读范围。",
	description:
		"列表按时刻和编号降序。读完 1004、1003 后，1005 插入队首。跳过两行会再次读到 1003；按时刻与编号续读会从 1002 开始。",
	control: { label: "续页方式", options: ["跳过两行", "按末行键"], stepLabel: "读写顺序" },
	frames: [...pages("offset"), ...pages("keyset")],
};
