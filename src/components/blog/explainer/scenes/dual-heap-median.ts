import { dot, example, frame, label, line } from "./examples.ts";
import { edge } from "./types.ts";

function heapRow(side: "small" | "large", values: number[], active?: number) {
	const left = side === "small";
	const sorted = [...values].sort((a, b) => (left ? b - a : a - b));

	return sorted.map((value, index) =>
		dot(
			`${side}-${index}`,
			left ? 145 - index * 39 : 215 + index * 39,
			91,
			value,
			value === active,
		),
	);
}

function insertPair(first: number, second: number) {
	const small = [2, 5];
	const large = [7, 10];

	function draw(note: string, action: string, result: string, transfer?: "min" | "max") {
		const leftTop = Math.max(...small);
		const rightTop = Math.min(...large);
		const showLeft = transfer !== "min";
		const showRight = transfer === "min" || (!transfer && small.length === large.length);

		const edges = [
			line("left-tray", "M163 66 H5 V116 H163"),
			line("right-tray", "M197 66 H355 V116 H197"),
		];

		if (transfer) {
			edges.push(edge("transfer", transfer === "min" ? "M193 91 H167" : "M167 91 H193", true));
		}

		return frame(
			note,
			[
				label("action", 180, 16, action, 340),
				label("small", 83, 48, `大顶堆 · ${small.length} 个`, 160),
				label("large", 277, 48, `小顶堆 · ${large.length} 个`, 160),
				...heapRow("small", small, showLeft ? leftTop : undefined),
				...heapRow("large", large, showRight ? rightTop : undefined),
				label("left-top", 141, 131, "左最大"),
				label("right-top", 219, 131, "右最小"),
				label("result", 180, 168, result, 340),
			],
			edges,
		);
	}

	function readMedian(note: string, action: string) {
		const left = Math.max(...small);
		const right = Math.min(...large);

		const result =
			small.length === large.length
				? `中位数 = (${left} + ${right}) / 2 = ${(left + right) / 2}`
				: `中位数 = ${left}`;

		return draw(note, action, result);
	}

	const frames = [
		readMedian(
			`左边保存 2、5，右边保存 7、10。中间两个数是 5 和 7，平均值为 6。接下来依次插入 ${first} 和 ${second}。`,
			"插入前 · 两堆等长",
		),
	];

	large.push(first);
	const min = Math.min(...large);

	frames.push(
		draw(
			`这次左堆要多一个数。把 ${first} 放入右堆，在右堆的三个数中选出最小的 ${min} 移到左边。`,
			`插入 ${first} · 先放入右堆`,
			`右堆弹出最小值 ${min}`,
			"min",
		),
	);

	large.splice(large.indexOf(min), 1);
	small.push(min);
	frames.push(
		readMedian(
			`${first === min ? "新数直接跨到左边" : `新数 ${first} 留在右边，原堆顶 ${min} 跨到左边`}。现在左堆有三个数，左堆最大值 ${Math.max(...small)} 排在五个数的正中间。`,
			"五个数 · 读左堆顶",
		),
	);

	small.push(second);
	const max = Math.max(...small);

	frames.push(
		draw(
			`这次右堆要补一个数。把 ${second} 放入左堆，在左堆的四个数中选出最大的 ${max} 移到右边。`,
			`插入 ${second} · 先放入左堆`,
			`左堆弹出最大值 ${max}`,
			"max",
		),
	);

	small.splice(small.indexOf(max), 1);
	large.push(max);
	frames.push(
		readMedian(
			`${second === max ? "新数直接跨到右边" : `新数 ${second} 留在左边，原堆顶 ${max} 跨到右边`}。两边各有三个数，取左堆顶 5 和右堆顶 7 的平均值，得到 6。`,
			"六个数 · 读两个堆顶",
		),
	);

	return frames;
}

export const scene = {
	...example(
		"插入两个数，哪一个会跨过两堆的边界？",
		"左堆保存较小的一半，右堆保存较大的一半。图中按值排列，两个堆顶紧邻中线；堆在内存中只保持父子间的大小关系。",
		190,
		...insertPair(8, 3),
		...insertPair(3, 8),
	),
	control: { label: "插入顺序", options: ["先 8 后 3", "先 3 后 8"] },
};
