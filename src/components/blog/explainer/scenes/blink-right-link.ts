import { label, mark } from "./examples.ts";
import { edge, type Frame, type Scene } from "./types.ts";

const target = 40907;
const highKey = 40900;

function lookup(splitBeforeRead: boolean): Frame[] {
	const stages = [
		["记下子页号", `查找 ${target}。读者从父页取得子页号 L，释放父页闩锁，此时还没有读取 L。`],
		[
			"读者抵达叶页前",
			splitBeforeRead
				? `写者完成分裂，将 ${highKey} 和 ${target} 搬到右页 R，并补上父页指针。读者手里仍是 L。`
				: `此时叶页没有分裂，${target} 仍留在 L。`,
		],
		[
			"检查左页",
			splitBeforeRead
				? `读者访问 L，发现 ${target} 严格大于高键 ${highKey}，于是沿页内记录的右链访问 R。`
				: `L 是最右页，没有高键限制。读者直接在 L 中查找 ${target}。`,
		],
		[
			"返回索引项",
			splitBeforeRead
				? `在 R 中命中 ${target}。这次查找读过两个叶页，无需返回父页重新定位。`
				: `在 L 中命中 ${target}。这次查找只读了一个叶页。`,
		],
	] as const;

	return stages.map(([stage, note], step) => {
		const split = splitBeforeRead && step > 0;
		const found = step === 3;
		const leftKeys = split ? [40880] : [40880, highKey, target];
		const rightKeys = split ? [highKey, target] : [];

		return {
			note,
			readout: stage,
			boxes: [
				mark("parent", 91, 5, 178, 32, "父页", "cell", step === 0),
				mark("left", 4, 82, 166, 87, "", "cell", step === 2 || (found && !split)),
				label("left-title", 87, 99, "叶页 L", 130),
				...leftKeys.map((key, i) =>
					mark(`key-${key}`, 9 + 52 * i, 116, 52, 24, String(key), "cell", found && key === target),
				),
				label("left-bound", 87, 154, split ? `高键 ${highKey}` : "最右页", 150),
				...(split
					? [
							mark("right", 209, 82, 147, 87, "", "cell", found),
							label("right-title", 282, 99, "叶页 R", 130),
							...rightKeys.map((key, i) =>
								mark(
									`key-${key}`,
									223 + 60 * i,
									116,
									60,
									24,
									String(key),
									"cell",
									found && key === target,
								),
							),
							label("right-bound", 282, 154, "最右页", 130),
						]
					: []),
				label(
					"reader",
					180,
					191,
					found ? `命中 ${target} · ${split ? "R" : "L"}` : "读者记下的页号：L",
					300,
				),
			],
			edges: [
				edge("down-left", "M 133 37 L 87 80", step === 0),
				...(split
					? [
							edge("down-right", "M 226 37 L 282 80"),
							edge("right-link", "M 170 127 H 207", step >= 2),
						]
					: []),
			],
		};
	});
}

export const scene: Scene = {
	title: "叶页分裂后，旧页号怎样找到键 40907？",
	caption: "两次查找都从父页记下 L。切换读叶页前发生的事，对照 40907 所在的页和读者走过的路径。",
	description:
		"没有分裂时，读者直接在 L 命中。分裂后，40907 超过 L 的高键 40900，沿右链到 R 命中。",
	diagramHeight: 208,
	control: { label: "读取叶页前", options: ["发生分裂", "保持原页"], stepLabel: "查找步骤" },
	frames: [...lookup(true), ...lookup(false)],
};
