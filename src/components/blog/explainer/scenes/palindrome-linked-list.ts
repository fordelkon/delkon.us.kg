import { dot, example, frame, label } from "./examples.ts";
import { type Edge, edge } from "./types.ts";

type Suffix = "forward" | "separate" | "reversed";

type NodeIndex = 0 | 1 | 2 | 3 | 4;

type Target = NodeIndex | "None";

type Pointers = Partial<
	Record<"slow" | "fast" | "prev" | "curr" | "next_node" | "p1" | "p2", Target>
>;

const nodes: NodeIndex[] = [0, 1, 2, 3, 4];
const x = (index: NodeIndex) => 42 + 69 * index;

const prefix = [
	edge("first", "M61 115 H91"),
	edge("second", "M130 115 H160"),
	edge("middle", "M199 115 H229"),
];

const rightward = edge("inner-to-tail", "M268 115 H298");
const leftward = edge("tail-to-inner", "M299 115 H269");
const innerEnd = edge("inner-to-none", "M254 133 L277 174");
const tailEnd = edge("tail-to-none", "M313 133 L291 174");

const suffixEdges: Record<Suffix, Edge[]> = {
	forward: [rightward, tailEnd],
	separate: [innerEnd, tailEnd],
	reversed: [innerEnd, leftward],
};

function movement(from: NodeIndex, to: Target): Edge {
	const start = x(from);
	let path: string;

	if (to === "None") {
		const side = from === 3 ? -1 : 1;
		path = `M${start} 135 Q${start + side * 22} 177 ${284 + side * 25} 185`;
	} else {
		const end = x(to);
		const side = Math.sign(end - start);
		path = `M${start + side * 16} 101 Q${(start + end) / 2} 73 ${end - side * 16} 101`;
	}

	return { ...edge(`move-${from}-${to}`, path, true), dashed: true };
}

function compare(innerRight: number) {
	const values = [1, 2, 3, innerRight, 1] as const;
	const matches = innerRight === 2;

	function step(
		stage: string,
		operation: string,
		topology: Suffix,
		pointers: Pointers,
		note: string,
		changed?: Edge,
		moves: Edge[] = [],
	) {
		const boxes = [
			label("operation", 180, 27, operation, 352),
			label("null", 284, 189, "None", 50),
		];

		const targets: Target[] = [...nodes, "None"];

		for (const target of targets) {
			const names = Object.entries(pointers).flatMap(([name, at]) => (at === target ? [name] : []));
			const cx = target === "None" ? 284 : x(target);

			if (target !== "None")
				boxes.push(dot(`node-${target}`, cx, 115, values[target], names.length > 0));

			if (names.length)
				boxes.push(label(`at-${target}`, cx, target === "None" ? 215 : 79, names.join("/"), 84));
		}

		const links = [...prefix, ...suffixEdges[topology]].map((link) =>
			link === changed ? { ...link, active: true } : link,
		);

		return { ...frame(note, boxes, [...links, ...moves]), readout: stage };
	}

	return [
		step(
			"找中点",
			"slow = fast = head",
			"forward",
			{ slow: 0, fast: 0 },
			"slow 和 fast 从表头出发。圆固定在原位，指针名标出它现在指向的节点。",
		),
		step(
			"快慢各走一轮",
			"slow 走 1 步，fast 走 2 步",
			"forward",
			{ slow: 1, fast: 2 },
			"第一轮后 slow 指向左边的 2，fast 指向中心 3。fast 前方还有两个节点，可以再走一轮。",
		),
		step(
			"确定切分点",
			"从 slow.next 开始反转",
			"forward",
			{ slow: 2, fast: 4 },
			`第二轮后 fast 到达表尾，slow 留在中心 3。后半段从它右边的 ${innerRight} 开始。`,
		),
		step(
			"反转 · 保存后继",
			"next_node = curr.next",
			"forward",
			{ prev: "None", curr: 3, next_node: 4 },
			`第一轮从右侧的 ${innerRight} 开始。prev 为空，先用 next_node 记住尾节点 1，下一步才能改写 curr.next。`,
		),
		step(
			"反转 · 改写第一条边",
			"curr.next = prev",
			"separate",
			{ prev: "None", curr: 3, next_node: 4 },
			`把 ${innerRight} 的 next 改为 None，通向尾节点的边断开。next_node 仍指向尾节点 1。`,
			innerEnd,
		),
		step(
			"反转 · 移动指针",
			"prev, curr = curr, next_node",
			"separate",
			{ prev: 3, curr: 4 },
			`prev 接过刚处理的 ${innerRight}；curr 借助保存的 next_node 移到尾节点 1。这次移动只改变指针的位置。`,
			undefined,
			[movement(3, 4)],
		),
		step(
			"反转 · 保存尾后位置",
			"next_node = curr.next",
			"separate",
			{ prev: 3, curr: 4, next_node: "None" },
			"第二轮开始，curr 已到原来的表尾。它的后继为空，这次保存的 next_node 是 None。",
		),
		step(
			"反转 · 改写第二条边",
			"curr.next = prev",
			"reversed",
			{ prev: 3, curr: 4, next_node: "None" },
			`把尾节点 1 的 next 改为左边的 ${innerRight}。现在从 1 出发，能沿实线走到 ${innerRight}，再到 None。`,
			leftward,
		),
		step(
			"反转 · 返回新表头",
			"prev, curr = curr, next_node",
			"reversed",
			{ prev: 4, curr: "None" },
			"prev 移到原尾节点 1，curr 移到 None，反转循环结束。返回 prev，作为后半段的新表头。",
			undefined,
			[movement(4, "None")],
		),
		step(
			"比对 · 第一对",
			"p1.val == p2.val",
			"reversed",
			{ p1: 0, p2: 4 },
			"p1 指向原表头，p2 指向后半段的新表头。第一对节点的值都是 1，可以继续移动。",
		),
		step(
			"比对 · 同步移动",
			"p1, p2 = p1.next, p2.next",
			"reversed",
			{ p1: 1, p2: 3 },
			`p1 沿左半段向右走到 2，p2 沿刚反转的边向左走到 ${innerRight}。两者各走一步，正好对齐第二对节点。`,
			undefined,
			[movement(0, 1), movement(4, 3)],
		),
		matches
			? step(
					"比对 · 退出循环",
					"2 == 2，继续一步",
					"reversed",
					{ p1: 2, p2: "None" },
					"第二对相等。p1 走到中心 3，p2 同时走到 None，比对结束。中心节点无需配对。",
					undefined,
					[movement(1, 2), movement(3, "None")],
				)
			: step(
					"比对 · 退出循环",
					`2 != ${innerRight}，break`,
					"reversed",
					{ p1: 1, p2: 3 },
					`第二对的值为 2 和 ${innerRight}。记录 False 后立即退出比对，p1 和 p2 都停在当前节点。`,
				),
		step(
			"复原 · 断开反向边",
			"再次反转：curr.next = prev",
			"separate",
			{ prev: "None", curr: 4, next_node: 3 },
			`从原尾节点 1 再做一次反转。先保存后继 ${innerRight}，再把 1 的 next 改回 None。`,
			tailEnd,
		),
		step(
			"复原 · 接回正向边",
			"curr.next = prev",
			"forward",
			{ prev: 4, curr: 3, next_node: "None" },
			`prev 移到 1，curr 移到 ${innerRight}。保存空后继，再让 ${innerRight} 指回右边的 1，后半段恢复原方向。`,
			rightward,
		),
		step(
			"复原 · 返回结果",
			"slow.next = 恢复后的段首",
			"forward",
			{ slow: 2 },
			`反转返回右侧的 ${innerRight}，将它赋给 slow.next。五个节点的连接已恢复，返回 ${matches ? "True" : "False"}。`,
			prefix[2],
		),
	];
}

export const scene = {
	...example(
		"反转后半段时，哪条边改变？指针又往哪里走？",
		"实线表示节点的 next。虚线在反转时追踪 curr，在比对时追踪 p1 和 p2。切换输入可对照第二对节点相等与不等时的停点。",
		234,
		...compare(2),
		...compare(8),
	),
	control: {
		label: "输入链表",
		options: ["1 → 2 → 3 → 2 → 1", "1 → 2 → 3 → 8 → 1"],
		stepLabel: "跳至",
	},
};
