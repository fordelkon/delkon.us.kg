import { label, mark } from "./examples.ts";
import { edge, type Frame, type Scene } from "./types.ts";

const pageEnd = 8192;
const firstOffset = 8152;
const secondOffset = 8040;
const tupleLength = 80;
const windowStart = secondOffset - tupleLength;

function position(offset: number) {
	return 20 + ((offset - windowStart) * 320) / (pageEnd - windowStart);
}

function lookup(compacted: boolean): Frame[] {
	const offset = (compacted ? firstOffset : secondOffset) - tupleLength;

	const steps = [
		["读索引", "索引项给出的地址是 (0,3)。先到堆文件的第 0 块，再在行指针数组中找第 3 个槽。"],
		[
			"读槽位",
			`槽 #3 保存起点 ${offset} 和长度 ${tupleLength}。从页首数到这个偏移，就到了元组的第一个字节。`,
		],
		[
			"取元组",
			compacted
				? "回收 #2 后，#3 向页尾移动了 112 字节，占用 [8072, 8152)。同一个索引地址 (0,3) 仍能取到它。"
				: "元组 #3 占用 [7960, 8040)，紧挨着等待回收的 #2。保持这一步，切换到紧缩后，再沿箭头读一次。",
		],
	] as const;

	return steps.map(([readout, note], step) => {
		const gapStart = compacted ? windowStart : secondOffset;
		const gapEnd = compacted ? offset : firstOffset;

		return {
			readout,
			note,
			boxes: [
				{
					id: "index",
					x: 16,
					y: 8,
					width: 118,
					height: 57,
					lines: ["索引项", "(0,3)"],
					active: step === 0,
				},
				{
					id: "slot",
					x: 192,
					y: 8,
					width: 152,
					height: 57,
					lines: ["槽 #3", `偏移 ${offset}`],
					active: step === 1,
				},
				mark(
					"tuple",
					position(offset),
					105,
					position(offset + tupleLength) - position(offset),
					39,
					"元组 #3",
					"cell",
					step === 2,
				),
				mark(
					"gap",
					position(gapStart),
					105,
					position(gapEnd) - position(gapStart),
					39,
					compacted ? "连续空闲" : "待回收 #2",
					compacted ? "area" : "bar",
				),
				mark(
					"first",
					position(firstOffset),
					105,
					position(pageEnd) - position(firstOffset),
					39,
					"#1",
					"cell",
				),
				...[windowStart, compacted ? offset : secondOffset, firstOffset, pageEnd].map((boundary) =>
					label(`offset-${boundary}`, position(boundary), 158, String(boundary), 40),
				),
			],
			edges: [
				edge("index-slot", "M136 36 H189", step === 1),
				edge("slot-tuple", `M268 67 V82 H${position(offset)} V102`, step === 2),
			],
		};
	});
}

export const scene: Scene = {
	title: "页内紧缩后，索引怎样找到原来的元组？",
	caption:
		"下排放大第 0 块的最后 232 字节，区段宽度按对齐后的占用绘制。切换页内布局，观察索引地址和槽中偏移。",
	description:
		"回收槽 #2 的元组后，同一页上的 80 字节元组从偏移 7960 搬到 8072。索引项始终记录第 0 块的槽 #3，由槽内偏移定位它。",
	diagramHeight: 174,
	control: { label: "页内布局", options: ["紧缩前", "紧缩后"], stepLabel: "查找步骤" },
	frames: [...lookup(false), ...lookup(true)],
};
