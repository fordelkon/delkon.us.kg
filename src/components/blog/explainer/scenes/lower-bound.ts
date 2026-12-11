import { cells, example, frame, label, line } from "./examples.ts";
import { edge, type Frame } from "./types.ts";

const values = [1, 3, 5, 5, 5, 8, 9];
const targets = [5, 6, 10];
const size = 42;
const start = (360 - values.length * size) / 2;
const boundary = (index: number) => start + index * size;

function trace(target: number) {
	const frames: Frame[] = [];
	let lo = 0;
	let hi = values.length;

	while (true) {
		const left = boundary(lo);
		const right = boundary(hi);

		const boxes = values.map((_, i) =>
			label(`index-${i}`, boundary(i) + size / 2, 95, String(i), size),
		);

		const edges = [];
		let note: string;

		if (lo === hi) {
			boxes.push(
				...cells("value", values, 42, [], size),
				label("result", 180, 119, `lo = hi = ${lo}`, 180),
			);
			edges.push(edge("boundary", `M${left} 12 V40`, true));

			if (lo === values.length) {
				note = `所有元素都小于 ${target}，返回数组长度 ${lo}。这个插入位置在最后一个元素之后。`;
			} else if (values[lo] === target) {
				note = `边界停在第一个 ${target} 前面，返回下标 ${lo}。这就是第 34 题所求的起点。`;
			} else {
				note = `${values[lo - 1]} < ${target} < ${values[lo]}，返回下标 ${lo}。在这里插入 ${target}，数组仍然有序。`;
			}

			frames.push(frame(note, boxes, edges));

			return frames;
		}

		const mid = lo + Math.floor((hi - lo) / 2);
		const value = values[mid];

		if (value === undefined) throw new RangeError("Midpoint outside the search interval");
		boxes.push(
			...cells("value", values, 42, [mid], size),
			label("lo", left, 16, "lo", 36),
			label("hi", right, 16, "hi", 36),
			label("mid", boundary(mid) + size / 2, 119, "mid", size),
		);
		edges.push(line("interval", `M${left} 39 V30 H${right} V39`, true));

		if (value < target) {
			note = `下标 ${mid} 处的 ${value} < ${target}，它和左侧元素都太小。下一步令 lo = mid + 1 = ${mid + 1}。`;
			lo = mid + 1;
		} else {
			const reason = mid === lo ? "它左侧的值都已确认小于目标值" : "所求边界在 mid 或它的左侧";
			note = `下标 ${mid} 处的 ${value} ${value === target ? "=" : ">"} ${target}，${reason}。下一步令 hi = mid = ${mid}。`;
			hi = mid;
		}

		frames.push(frame(note, boxes, edges));
	}
}

export const scene = {
	...example(
		"lower_bound 怎样找到第一个大于等于目标值的位置？",
		"括线覆盖本轮要检查的元素 [lo, hi)，方格下方是下标。最后一帧的箭头指向插入位置。",
		136,
		...targets.flatMap(trace),
	),
	introduction:
		"数组为 [1, 3, 5, 5, 5, 8, 9]，初始区间为 [0, 7)。查找 5 时，中点恰好是第二个 5。换成 6 或 10，最后会停在哪个插入位置？",
	control: { label: "目标值", options: targets.map(String) },
};
