import { dot, example, frame, label } from "./examples.ts";
import { edge } from "./types.ts";

function walk(shared: boolean) {
	const positions = {
		A1: [44, 72],
		A2: [148, 72],
		B1: [148, 160],
		C: [248, 116],
		A3: [248, 72],
		B2: [248, 160],
		None: [315, 211],
	} as const;

	type Position = keyof typeof positions;

	const aTail = shared ? "C" : "A3";
	const bTail = shared ? "C" : "B2";

	const ids: Position[] = shared
		? ["A1", "A2", "B1", "C", "None"]
		: ["A1", "A2", "B1", "A3", "B2", "None"];

	const edges = [
		edge("a-prefix", "M63 72 H128"),
		edge("a-tail", shared ? "M165 80 L230 108" : "M167 72 H228"),
		edge("b-tail", shared ? "M165 152 L230 124" : "M167 160 H228"),
		...(shared
			? [edge("c-end", "M248 135 V181 Q248 211 292 211")]
			: [
					edge("a-end", "M267 72 Q350 72 350 137 V192 Q350 211 337 211"),
					edge("b-end", "M248 179 Q248 211 292 211"),
				]),
	];

	function snapshot(step: number, p: Position, q: Position, note: string) {
		return frame(
			note,
			[
				label("step", 180, 18, `对照第 ${step} 步${p === q ? ` · 已返回 ${p}` : ""}`, 316),
				...ids.flatMap((id) => {
					const [x, y] = positions[id];
					const pointers = [p === id ? "p" : "", q === id ? "q" : ""].filter(Boolean).join("、");
					const node = id === "None" ? label(id, x, y, id, 68) : dot(id, x, y, id, !!pointers);

					return pointers ? [node, label(`at-${id}`, x, y - 32, pointers, 62)] : [node];
				}),
			],
			edges,
		);
	}

	return [
		snapshot(0, "A1", "B1", "p 从 A1 出发，q 从 B1 出发。每次进入循环前，先比较它们指向的对象。"),
		snapshot(1, "A2", bTail, `各自沿 next 走一步。p 到 A2，q 到 B 的尾节点 ${bTail}。`),
		snapshot(2, aTail, "None", `q 已走过 B 的尾节点，停在 None。p 仍指向 ${aTail}，还需推进。`),
		snapshot(3, "None", "A1", "q 从 None 换到 A1，同一轮 p 才到 None。换头本身占一次更新。"),
		snapshot(4, "B1", "A2", "p 从 None 换到 B1，q 已走到 A2。现在两者离各自的尾节点都只差一步。"),
		snapshot(
			5,
			bTail,
			aTail,
			shared
				? "两个指针都到达公共节点 C。循环条件为假，立即返回 C。"
				: "p 到达 B2，q 到达 A3。两个尾节点是不同对象，循环还会执行一次。",
		),
		shared
			? snapshot(
					6,
					"C",
					"C",
					"共享尾部时，算法已在第 5 步返回 C，图中保留退出时的位置。切换到独立尾部，观察多走的一步。",
				)
			: snapshot(
					6,
					"None",
					"None",
					"从各自的尾节点再推进一步，p 和 q 同时为 None。循环条件为假，返回 None。",
				),
	];
}

export const scene = {
	...example(
		"两个指针在哪里停下？",
		"箭头表示 next。A1、B1 是两个表头，右下角的 None 表示空指针。可切换尾部是否共享。",
		233,
		...walk(true),
		...walk(false),
	),
	control: { label: "链表尾部", options: ["共享节点 C", "各自独立"] },
};
