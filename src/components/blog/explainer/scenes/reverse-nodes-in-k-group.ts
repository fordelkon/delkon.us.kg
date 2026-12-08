import { dot, example, frame, label } from "./examples.ts";
import { edge, type Frame } from "./types.ts";

const nodes = [0, 1, 2, 3, 4, 5] as const;

type NodeId = (typeof nodes)[number];

type Target = NodeId | null;

type Pointer = [name: string, target: Target];

const positions = [
	[36, 124],
	[121, 88],
	[121, 162],
	[221, 88],
	[221, 162],
	[322, 124],
] as const;

const end = [322, 195] as const;

function link(from: NodeId, to: Target, active: boolean) {
	const [x, y] = positions[from];
	const [tx, ty] = to === null ? end : positions[to];
	const length = Math.hypot(tx - x, ty - y);
	const dx = (tx - x) / length;
	const dy = (ty - y) / length;
	const inset = to === null ? 14 : 20;

	return edge(
		`next-${from}`,
		`M${x + 19 * dx} ${y + 19 * dy} L${tx - inset * dx} ${ty - inset * dy}`,
		active,
	);
}

function pairs() {
	const next: Record<NodeId, Target> = { 0: 1, 1: 2, 2: 3, 3: 4, 4: 5, 5: null };
	const frames: Frame[] = [];

	function snapshot(title: string, note: string, pointers: Pointer[], highlight?: NodeId) {
		const boxes = [
			label("stage", 180, 19, title, 344),
			label("null", end[0], end[1], "None", 50),
			...nodes.map((id) => {
				const [x, y] = positions[id];

				return dot(
					`node-${id}`,
					x,
					y,
					id === 0 ? "哨兵" : id,
					pointers.some(([, target]) => target === id),
				);
			}),
			...pointers.map(([name, target]) => {
				const [x, y] = target === null ? end : positions[target];
				const below = target === 2 || target === 4 || target === null;

				return label(`pointer-${name}`, x, y + (below ? 32 : -33), name, 68);
			}),
		];

		frames.push(
			frame(
				note,
				boxes,
				nodes.map((id) => link(id, next[id], id === highlight)),
			),
		);
	}

	snapshot(
		"k = 2 · 从哨兵出发",
		"从哨兵沿箭头读，原链为 1 → 2 → 3 → 4 → 5。组前指针 group_prev 从哨兵开始，每次先向后探测两步。",
		[["组前", 0]],
	);

	let before: NodeId = 0;

	for (const [first, last, after] of [
		[1, 2, 3],
		[3, 4, 5],
	] as const) {
		const group = first === 1 ? "第一组" : "第二组";
		const predecessor = before === 0 ? "哨兵" : String(before);

		snapshot(
			`${group} · 探测 1 / 2`,
			`探针 group_end 从${predecessor}沿 next 走到 ${first}。还差一个节点，此时所有链接保持原样。`,
			[
				["组前", before],
				["探针", first],
			],
			before,
		);
		snapshot(
			`${group} · 探测 2 / 2`,
			`第二步到达 ${last}，本组完整。组头是 ${first}，组尾是 ${last}，记住组尾的后继 next_group = ${after}。`,
			[
				["组前", before],
				["组头", first],
				["组尾", last],
				["组后", after],
			],
			first,
		);
		snapshot(
			`${group} · 保存后继`,
			`curr 从 ${first} 开始，prev 先指向组后的 ${after}。把 curr.next 的 ${last} 存入 next_node，然后才能改写这条边。`,
			[
				["curr", first],
				["暂存", last],
				["prev", after],
			],
		);

		next[first] = after;
		snapshot(
			`${group} · 原组头接向组后`,
			`执行 curr.next = prev，${first} 改为指向 ${after}。原组头已经接上后续链表，暂存的 ${last} 仍可访问。`,
			[
				["curr", first],
				["暂存", last],
				["prev", after],
			],
			first,
		);
		snapshot(
			`${group} · 推进两个指针`,
			`prev 移到刚处理的 ${first}，curr 移到暂存的 ${last}。再保存 curr.next，也就是 ${after}。`,
			[
				["prev", first],
				["curr", last],
				["暂存", after],
			],
		);

		next[last] = first;
		snapshot(
			`${group} · 翻转组内边`,
			`把 ${last} 的 next 改为 ${first}，得到 ${last} → ${first} → ${after}。随后 curr 到达组后边界 ${after}，组内反转结束。`,
			[
				["prev", last],
				["curr", after],
			],
			last,
		);

		next[before] = last;
		snapshot(
			`${group} · 接回新组头`,
			`将${predecessor}的 next 改为新组头 ${last}。原组头 ${first} 已成为这一组的尾节点，group_prev 移到这里，准备探测下一组。`,
			[["组前", first]],
			before,
		);
		before = first;
	}

	snapshot(
		"尾部 · 探测 1 / 2",
		"从上一组的尾节点 3 出发，第一步到达 5。还要再走一步才能确认这组是否完整。",
		[
			["组前", before],
			["探针", 5],
		],
		before,
	);
	snapshot(
		"尾部 · 第二步到达 None",
		"从 5 再走一步到达 None，尾部只有一个节点，直接返回哨兵的后继 2。沿箭头读出结果 2 → 1 → 4 → 3 → 5。",
		[
			["组前", before],
			["探针", null],
		],
		5,
	);

	return frames;
}

export const scene = example(
	"每两个节点翻转一次，哪些 next 会改变？",
	"图中采用正文的 C++ 半开区间写法。上下排列的两个节点组成一组，箭头表示当前的 next。从哨兵出发可以读出链表顺序。",
	245,
	...pairs(),
);
