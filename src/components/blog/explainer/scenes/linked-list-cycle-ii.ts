import { dot, example, frame, label } from "./examples.ts";
import { edge } from "./types.ts";

const nodes = [
	{ value: 3, x: 58, y: 89 },
	{ value: 2, x: 167, y: 89 },
	{ value: 0, x: 298, y: 89 },
	{ value: -4, x: 232, y: 181 },
];

const edges = [
	edge("head-entry", "M77 89 H147"),
	edge("entry-zero", "M186 89 H278"),
	edge("zero-tail", "M287 105 L244 164"),
	edge("tail-entry", "M221 165 L179 106"),
];

function position(
	phase: string,
	slow: number,
	other: number,
	pointer: "fast" | "entry",
	note: string,
) {
	return frame(
		note,
		[
			label("phase", 180, 20, phase, 320),
			...nodes.flatMap(({ value, x, y }) => {
				const names = [slow === value ? "slow" : "", other === value ? pointer : ""]
					.filter(Boolean)
					.join(" / ");

				const node = dot(String(value), x, y, value, !!names);

				return names
					? [node, label(`at-${value}`, x, value === -4 ? y + 32 : y - 32, names, 110)]
					: [node];
			}),
		],
		edges,
	);
}

export const scene = example(
	"从相遇点再走几步能回到入口？",
	"尾节点 -4 的 next 指回 2。环长为 3，从表头到入口只需 1 步。",
	235,
	position("判环 · 出发", 3, 3, "fast", "两个指针都从表头 3 出发。先移动，再检查是否相遇。"),
	position("判环 · 第 1 轮", 2, 0, "fast", "slow 从 3 走到 2；fast 连走两步，经过 2 到达 0。"),
	position("判环 · 第 2 轮", 0, 2, "fast", "slow 到 0。fast 从 0 经 -4 回到 2，已经绕过回边。"),
	position(
		"判环 · 第 3 轮",
		-4,
		-4,
		"fast",
		"两者第一次在 -4 相遇。slow 走了 3 步，fast 走了 6 步，路程差恰好是一圈。",
	),
	position(
		"找入口 · 重置",
		-4,
		3,
		"entry",
		"让 slow 留在 -4，另设 entry 指向表头 3。从 -4 沿回边走一步，与从 3 沿前缀走一步，都会到 2。",
	),
	position(
		"找入口 · 同走 1 步",
		2,
		2,
		"entry",
		"entry 和 slow 同时指向 2，返回这个节点。一般地，若前缀长 a，相遇点再走 a 步正好补齐整圈。",
	),
);
