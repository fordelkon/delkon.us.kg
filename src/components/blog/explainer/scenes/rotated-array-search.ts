import { example, frame, label, line, mark } from "./examples.ts";
import { columnWidth, columnX } from "./histogram-layout.ts";

const values = [4, 5, 6, 0, 1, 2, 3];
const baseline = 152;
const x = (index: number) => columnX(values.length, index);

function columns(lo: number, hi: number, mid?: number) {
	return values.flatMap((value, i) => {
		const height = 24 + 10 * value;
		const center = x(i) + columnWidth / 2;
		const top = baseline - height;

		return [
			{
				...mark(
					`value-${i}`,
					x(i) + 3,
					top,
					columnWidth - 6,
					height,
					String(value),
					"bar",
					i === mid,
				),
				muted: i < lo || i > hi,
			},
			label(`index-${i}`, center, baseline + 14, String(i), columnWidth),
			...(i === mid ? [label("mid", center, top - 13, "mid", columnWidth)] : []),
		];
	});
}

function bracket(from: number, to: number, upper: boolean, text: string) {
	const left = x(from) + 3;
	const right = x(to) + columnWidth - 3;
	const y = upper ? 32 : 188;
	const tip = upper ? y + 7 : y - 7;

	return {
		label: label(text, (left + right) / 2, upper ? 14 : 204, text, 88),
		line: line(text, `M${left} ${tip} V${y} H${right} V${tip}`, !upper),
	};
}

function compare(lo: number, hi: number, keepLeft: boolean, note: string) {
	const mid = Math.floor((lo + hi) / 2);
	const first = values[lo];
	const middle = values[mid];

	if (first === undefined || middle === undefined) throw new RangeError("Invalid search interval");

	const sorted =
		first <= middle ? bracket(lo, mid, true, "左半有序") : bracket(mid, hi, true, "右半有序");

	const next = keepLeft
		? bracket(lo, mid - 1, false, "下一轮")
		: bracket(mid + 1, hi, false, "下一轮");

	return frame(note, [...columns(lo, hi, mid), sorted.label, next.label], [sorted.line, next.line]);
}

function found(index: number, note: string) {
	return frame(note, [
		...columns(index, index, index),
		label("result", 180, 204, `返回 ${index}`, 120),
	]);
}

export const scene = {
	...example(
		`旋转数组二分查找，数组 [${values.join(", ")}]，初始区间 [0, ${values.length - 1}]`,
		"上方括线标出本轮判定有序的半边，下方括线标出下一轮保留的下标。柱内是元素值，柱下是原数组下标。",
		220,
		compare(
			0,
			6,
			true,
			"中点是下标 3 的 0。左端的 4 大于 0，断点在左半边，右半边从 0 升到 3。目标 4 超过右端的 3，保留下标 [0, 2]。",
		),
		compare(
			0,
			2,
			true,
			"中点值为 5，左半边从 4 升到 5。目标恰好等于左端的 4，满足 4 ≤ 目标 < 5，只剩下标 0。",
		),
		found(0, "下标 0 的值等于目标 4，返回 0。"),
		compare(
			0,
			6,
			false,
			"左端的 4 大于中点的 0，右半边有序。目标 3 满足 0 < 目标 ≤ 3，保留下标 [4, 6]，包括右端点。",
		),
		compare(4, 6, false, "中点值为 2，左半边从 1 升到 2。目标 3 超出这段值域，下一轮只查下标 6。"),
		found(6, "下标 6 的值等于目标 3，返回 6。"),
		compare(
			0,
			6,
			true,
			"左端的 4 大于中点的 0，右半边有序。目标 7 超过右端的 3，排除右半边及中点，留下下标 [0, 2]。",
		),
		compare(0, 2, false, "中点值为 5，左半边从 4 升到 5。目标 7 超出这段值域，下一轮只查下标 2。"),
		frame("最后比较下标 2 的值 6。目标 7 更大，lo 移到 3，越过 hi = 2。区间已空，返回 -1。", [
			...columns(3, 2),
			label("result", 180, 204, "lo = 3 > hi = 2，返回 -1", 300),
		]),
	),
	control: { label: "目标值", options: ["4", "3", "7"] },
};
