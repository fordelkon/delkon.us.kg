import { cells, example, frame, label, line } from "./examples.ts";

const input = [3, 5, 4, 5, 3, 3];
const k = 2;
const target = input.length - k;
const size = 46;
const left = (360 - size * input.length) / 2;

function span(name: string, start: number, end: number) {
	const x = left + start * size;
	const right = left + (end + 1) * size;

	return {
		label: label(name, (x + right) / 2, 27, name, right - x),
		edge: line(name, `M${x + 2} 53 V45 H${right - 2} V53`),
	};
}

function partitionStep(
	note: string,
	values: number[],
	lo: number,
	groups: ReturnType<typeof span>[],
) {
	const targetX = left + (target + 0.5) * size;

	return frame(
		note,
		[
			...groups.map((group) => group.label),
			...cells("value", values, 61, [target], size).map((cell, index) => ({
				...cell,
				muted: index < lo,
			})),
			label("target", targetX, 145, `下标 ${target}`, 72),
		],
		[
			...groups.map((group) => group.edge),
			{ id: "target", path: `M${targetX} 132 V113`, active: true },
		],
	);
}

const firstPartition = [3, 3, 3, 5, 4, 5];

const quickselect = [
	partitionStep(
		"第 2 大对应升序下标 6 − 2 = 4。箭头指向这个位置，格中现在是 3。本轮选 3 作基准。",
		input,
		0,
		[span("待划分 · 基准 3", 0, 5)],
	),
	partitionStep(
		"按 3 划分后，三个 3 占据下标 0 到 2，右边三个数都比 3 大。下标 4 落在右段。",
		firstPartition,
		0,
		[span("= 3", 0, 2), span("> 3", 3, 5)],
	),
	partitionStep(
		"只在下标 3 到 5 之间继续。选 5 作基准，接下来把 4 移到两个 5 的左侧。",
		firstPartition,
		3,
		[span("已排除", 0, 2), span("待划分 · 基准 5", 3, 5)],
	),
	partitionStep(
		"两个 5 占据下标 4 和 5，分别对应第 2 大和第 1 大。目标落在等值段，返回 5。",
		[3, 3, 3, 4, 5, 5],
		3,
		[span("已排除", 0, 2), span("< 5", 3, 3), span("= 5", 4, 5)],
	),
];

const counts = new Map<number, number>();

for (const value of input) {
	counts.set(value, (counts.get(value) ?? 0) + 1);
}

const buckets = Array.from({ length: input.length + 1 }, (): number[] => []);

for (const [value, count] of counts) {
	buckets[count]?.push(value);
}

const occupied = buckets
	.map((values, count) => ({ count, values }))
	.filter(({ values }) => values.length)
	.reverse();

function bucketStep(selected: number, note: string) {
	const result = occupied.slice(0, selected + 1).flatMap(({ values }) => values);

	const contents = cells(
		"bucket",
		occupied.map(({ values }) => values.join("、")),
		61,
		[selected],
		64,
	);

	return frame(note, [
		...contents.map((cell, index) =>
			label(
				`frequency-${index}`,
				cell.x + cell.width / 2,
				36,
				`${occupied[index]?.count} 次`,
				cell.width,
			),
		),
		...contents,
		label("result", 180, 145, `已取 [${result.join(", ")}]`, 230),
	]);
}

export const scene = {
	...example(
		"同一组数，按大小和按频次各会选出什么？",
		`两题的输入都是 [${input.join(", ")}]。按大小排名时，重复值各占一个名次。按频次排名时，同一个值只入桶一次。`,
		165,
		...quickselect,
		frame("先数每个值出现了几次。三个 3 合在一起计数，最后只占一个候选名额。", [
			label("input", 180, 29, "输入数组", 130),
			...cells(
				"value",
				input,
				61,
				input.flatMap((value, index) => (value === 3 ? [index] : [])),
				size,
			),
			label("count", 180, 145, "3 出现了 3 次", 220),
		]),
		frame("扫完整个数组：3 出现 3 次，5 出现 2 次，4 出现 1 次。下一步按次数入桶。", [
			...cells("key", [...counts.keys()], 30, [], 48),
			...cells("count", [...counts.values()], 83, [], 48),
			label("keys", 63, 54, "元素", 60),
			label("counts", 63, 107, "次数", 60),
		]),
		bucketStep(0, "图中只画非空桶。从左到右扫，第一个是 3 次桶，取出元素 3，还差一个。"),
		bucketStep(1, "接着从 2 次桶取出 5。已经收齐两个不同的值，结果是 [3, 5]，顺序任意。"),
	),
	control: { label: "查找目标", options: ["第 2 大元素", "前 2 个高频元素"] },
};
