import { example, frame, grid, label } from "./examples.ts";

type Cell = [number, number];

const land = [
	[1, 1, 0],
	[1, 1, 0],
	[0, 0, 1],
];

const queue: Cell[] = [];
let islands = 0;

function snapshot(note: string) {
	const frontier = land.map((_, row) => queue.flatMap(([r, c]) => (r === row ? [c] : [])));
	const contents = queue.map(([r, c]) => `(${r},${c})`).join(" ");

	return frame(note, [
		label("count", 180, 18, `已发现 ${islands} 座岛`, 260),
		...grid(land, 56, frontier, 42),
		...[0, 1, 2].flatMap((index) => [
			label(`col-${index}`, 138 + index * 42, 40, String(index), 30),
			label(`row-${index}`, 98, 77 + index * 42, String(index), 30),
		]),
		label("queue", 180, 207, `队列  [${contents}]`, 338),
	]);
}

const frames = [
	snapshot("左上角四块陆地共边相连。右下角的 1 只和它们对角相邻，四邻域无法跨过去。"),
];

for (const [r, row] of land.entries()) {
	for (const [c, value] of row.entries()) {
		if (value === 0) continue;
		islands++;
		row[c] = 0;
		queue.push([r, c]);
		frames.push(
			snapshot(`逐行扫描遇到陆地 (${r},${c})，计数加到 ${islands}。把它写成 0，同时入队。`),
		);

		while (queue.length) {
			const current = queue.shift();

			if (!current) break;
			const [i, j] = current;
			const added: string[] = [];

			for (const [nr, nc] of [
				[i - 1, j],
				[i + 1, j],
				[i, j - 1],
				[i, j + 1],
			] as const) {
				const neighborRow = land[nr];

				if (neighborRow?.[nc] !== 1) continue;
				neighborRow[nc] = 0;
				queue.push([nr, nc]);
				added.push(`(${nr},${nc})`);
			}

			const result = added.length
				? `把四邻域中的新陆地 ${added.join("、")} 写成 0 并入队。`
				: i === 0 && j === 1
					? "(1,1) 已在队中，格值为 0，跳过它。"
					: islands === 1
						? "队列已空，第一座岛遍历完毕。继续逐行扫描。"
						: "队列已空，网格也已扫完，两座岛各计数一次。";

			frames.push(snapshot(`(${i},${j}) 出队。${result}`));
		}
	}
}

export const scene = example(
	"同一格陆地为什么只入队一次？",
	"格内数字是当前网格值，行列均从 0 开始。粗框标出队列中的格子，它们在等待出队时就已经是 0。",
	230,
	...frames,
);
