import { label, mark } from "./examples.ts";
import { heapTid, orderExample, orderKey, pageSize, region } from "./order-pages.ts";
import { edge, type Frame, type Scene } from "./types.ts";

const firstOffset = 8152;
const secondOffset = 8040;
const tupleLength = 80;
const compactedOffset = firstOffset - tupleLength;
const windowStart = secondOffset - tupleLength;
const lower = 24 + 3 * 4;

function position(offset: number) {
	return 20 + ((offset - windowStart) * 320) / (pageSize - windowStart);
}

function lookup(compacted: boolean): Frame[] {
	const offset = compacted ? compactedOffset : windowStart;
	const end = offset + tupleLength;
	const gapStart = compacted ? windowStart : secondOffset;
	const gapEnd = compacted ? offset : firstOffset;
	const address = position(offset);

	const steps = [
		[
			"读取缓冲帧",
			`这里取主键叶页分裂前的缓存快照。主键块 2 的叶项给出堆 TID ${heapTid}。图示三页均已驻留。缓冲管理器按关系、分支和块号找到堆块 0 所在的帧。`,
			[
				label("files", 180, 13, "磁盘 · 三个独立关系，各块 8 KiB", 344),
				region("pk", 8, 31, 112, ["主键索引", "叶块 2"], true),
				region("heap", 124, 31, 112, ["订单堆文件", "堆块 0"], true),
				region("other", 240, 31, 112, ["次级索引", "叶块 1"]),
				label("pool", 180, 98, "同一共享缓冲池 · 示例驻留帧", 340),
				mark("pk-frame", 8, 114, 112, 25, "帧 1 · 主键", "bar"),
				mark("heap-frame", 124, 114, 112, 25, "帧 0 · 堆", "bar", true),
				mark("other-frame", 240, 114, 112, 25, "帧 2 · 次级", "bar"),
			],
		],
		[
			"定位行指针",
			`槽号从 1 起算，每槽占 4 B。槽 3 在页内 [32,36)，它记录的 lp_off = ${offset}、lp_len = 80 指向下面的元组。`,
			[
				label("lookup", 180, 17, "索引叶项 → 堆块号 → 槽位号", 342),
				region("index-item", 10, 40, 151, [`键 ${orderKey}`, `TID ${heapTid}`]),
				region("line-pointer", 198, 40, 152, ["堆块 0 · 槽 3", `偏移 ${offset}`], true),
				label("pointer", 180, 119, "位宽：偏移 15 · 状态 2 · 长度 15", 356),
			],
		],
		[
			"对照紧缩",
			compacted
				? `回收槽 2 的旧元组后，槽 3 的元组搬到 [${offset},${end})。连续空闲区新增 [${windowStart},${offset})，净增 ${offset - windowStart} B。索引中的 ${heapTid} 仍然有效。`
				: `槽 3 的元组占 [${offset},${end})，待回收的元组 2 占 [${secondOffset},${firstOffset})。切换到紧缩后，对照空闲区上界和元组 3 的起点。`,
			[
				label("move", 180, 16, "同一堆块内搬运元组", 344),
				region("old-offset", 10, 40, 145, ["紧缩前 · 槽 3", String(windowStart)], !compacted),
				region("new-offset", 205, 40, 145, ["紧缩后 · 槽 3", String(compactedOffset)], compacted),
				label("stable", 180, 119, `索引中保持：${orderKey} → ${heapTid}`, 344),
			],
		],
		[
			"解码行字段",
			`沿用正文的 (id integer, note text)，为第 3 行取 id = ${orderKey}、51 字节的 ASCII 备注。23 B 固定头含 xmin、xmax 与 t_ctid。两列均有值，省略 NULL 位图。t_hoff = 24，页内偏移 ${offset + 24} 处开始存 id。`,
			[
				label("record", 180, 15, "放大槽 3 的堆元组 · 相对偏移", 344),
				region("mvcc", 8, 34, 114, ["堆元组头", "0–22"]),
				region("pad", 122, 34, 56, ["填充", "23"]),
				region("id", 178, 34, 76, ["id", "24–27"], true),
				region("note", 254, 34, 98, ["短头 + 文本", "28–79"]),
				label("value", 180, 113, `id = ${orderKey}　·　note = 51 个 ASCII 字节`, 346),
			],
		],
	] as const;

	return steps.map(([readout, note, detail], step) => {
		return {
			readout,
			note,
			boxes: [
				...detail,
				label("heap-block", 180, 164, "堆块 0 · 页首与行指针目录", 340),
				mark("header", 8, 181, 103, 34, "页头 24 B", "bar"),
				mark("slot-1", 111, 181, 65, 34, "槽 1", "cell"),
				mark("slot-2", 176, 181, 87, 34, compacted ? "槽 2 留位" : "槽 2", "cell"),
				mark("slot-3", 263, 181, 89, 34, "槽 3", "cell", step === 1 || step === 2),
				mark("free", 8, 222, 344, 27, `空闲区 [${lower}, ${offset}) · ${offset - lower} B`, "area"),
				label("zoom", 180, 267, "页尾放大 · 按实际占用比例", 340),
				mark("tuple-3", address, 295, position(end) - address, 33, "元组 3", "cell", step >= 1),
				mark(
					"reclaimed",
					position(gapStart),
					295,
					position(gapEnd) - position(gapStart),
					33,
					compacted ? "新增空闲 112 B" : "待回收元组 2",
					compacted ? "area" : "bar",
				),
				mark(
					"tuple-1",
					position(firstOffset),
					295,
					position(pageSize) - position(firstOffset),
					33,
					"#1",
					"cell",
				),
				...[windowStart, compacted ? offset : secondOffset, firstOffset, pageSize].map((boundary) =>
					label(`offset-${boundary}`, position(boundary), 347, String(boundary), 40),
				),
			],
			edges: [
				edge("slot-bytes", `M353 198 H357 V283 H${address} V292`, step === 1 || step === 2),
				...(step === 1 ? [edge("index-slot", "M163 65 H195", true)] : []),
				...(step === 2 ? [edge("move", "M158 65 H201", true)] : []),
			],
		};
	});
}

export const scene: Scene = {
	title: "同一个堆地址怎样找到搬过的订单？",
	introduction: `${orderExample} 前两个元组的偏移取自正文实验，第三条记录和两棵索引用于推演。`,
	caption:
		"下半图固定在堆块 0，底部按比例放大最后 232 B。停在“对照紧缩”切换布局，可比较同一槽指向的字节。",
	description:
		"主键 40907 的叶项指向堆块 0 的槽 3。回收第二条记录后，第三条从 7960 移到 8072，槽号和行内容保持稳定。",
	diagramHeight: 364,
	control: { label: "堆页布局", options: ["紧缩前", "紧缩后"], stepLabel: "寻址步骤" },
	frames: [...lookup(false), ...lookup(true)],
};
