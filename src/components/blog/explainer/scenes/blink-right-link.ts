import { label, mark } from "./examples.ts";
import { heapTid, orderExample, orderKey, pageSize, region } from "./order-pages.ts";
import { type Box, edge, type Frame, type Scene } from "./types.ts";

const highKey = 40900;
const special = pageSize - 16;

function leafLayout(page: string, active: readonly string[]): Box[] {
	const areas = [
		["header", 6, 50, "页头"],
		["slots", 56, 72, "槽目录"],
		["free", 128, 67, "空闲"],
		["items", 195, 85, "索引项"],
		["opaque", 280, 74, "专用区"],
	] as const;

	return [
		label("leaf-layout", 180, 251, `${page} 叶页 · 从低地址到高地址`, 344),
		...areas.map(([id, x, w, title]) =>
			mark(id, x, 269, w, 30, title, id === "free" ? "area" : "cell", active.includes(id)),
		),
	];
}

function lookup(splitBeforeRead: boolean): Frame[] {
	const leaf = splitBeforeRead ? "P4" : "P2";

	const stages = [
		{
			id: "root",
			readout: "记下子页号",
			location: "读者从 P3 记下子页 P2",
			note: `元页 P0 记载根块号 3。目标 ${orderKey} 落在 P3 中通往 P2 的分支。读者记下 P2 后释放根页闩锁，此刻还未读取叶页。`,
			detail: [
				region("pivot", 8, 273, 163, ["根页中的分隔键", "40800"]),
				region("child", 189, 273, 163, ["同项的子页号", "P2"], true),
			],
		},
		{
			id: "writer",
			readout: "抵达叶页前",
			location: "读者手中仍是 P2 · 尚未读叶页",
			note: splitBeforeRead
				? "写者分裂 P2，先建立右页与右链，再向根页补下行指针。图中是写者完成后的状态。虚线是新增的根指针，读者继续使用先前记下的页号。"
				: "这段时间内树形保持原状。读者沿根页交给它的页号继续，P2 仍是最右叶页。",
			detail: [
				region("writer-state", 8, 273, 163, [
					"根页变化",
					splitBeforeRead ? "新增指向 P4" : "指针保持原状",
				]),
				region("saved-child", 189, 273, 163, ["读者保存的页号", "P2"], true),
			],
		},
		{
			id: "bound",
			readout: "检查 P2 边界",
			location: "读者在 P2 · 检查叶页边界",
			note: splitBeforeRead
				? `P2 已有右邻。第一个槽指向高键索引项，读出 ${highKey}。本次正向点查的目标 ${orderKey} 严格大于高键，下一步需要向右。`
				: "P2 是最右页，页尾 next = 0，没有高键。第一个槽可以直接指向普通数据项。",
			detail: [
				...leafLayout("P2", splitBeforeRead ? ["slots", "items"] : ["opaque"]),
				label(
					"boundary",
					180,
					322,
					splitBeforeRead ? `槽 1 → 高键 ${highKey}` : "页尾 next = 0 · 最右页",
					344,
				),
				label(
					"compare",
					180,
					347,
					splitBeforeRead ? `${orderKey} > ${highKey}，需向右` : "可在 P2 内查找目标键",
					344,
				),
			],
		},
		{
			id: "link",
			readout: "确定目标叶页",
			location: splitBeforeRead ? "读者沿 P2 的右链去 P4" : "读者留在 P2",
			note: splitBeforeRead
				? "读者从 P2 页尾的 btpo_next 读到块号 4，沿同层右链进入 P4。P4 是最右页，可以在这里查找目标键。"
				: "P2 已是目标叶页。读者继续在本页的有序槽目录里查找，无需访问兄弟页。",
			detail: splitBeforeRead
				? [
						...leafLayout("P2", ["opaque"]),
						label("tail", 180, 319, `P2 页尾 [${special}, ${pageSize}) · 16 B`, 344),
						mark("links", 6, 336, 165, 26, "prev 1 · next 4", "cell", true),
						mark("level", 171, 336, 75, 26, "层级 0", "cell"),
						mark("flags", 246, 336, 108, 26, "标志 / 周期", "cell"),
					]
				: [
						...leafLayout("P2", ["slots"]),
						label("search", 180, 319, "按槽位顺序比较索引键", 344),
						label("ordered-keys", 180, 347, `…　40880　${highKey}　${orderKey}`, 344),
					],
		},
		{
			id: "item",
			readout: "解码叶项",
			location: `读者在 ${leaf} · 命中键 ${orderKey}`,
			note: `用有序槽定位 ${leaf} 中的普通 int4 叶项。8 字节对齐时，这一项长 16 B。头部的 t_info 占 2 B，前 6 B 保存的 ${heapTid} 指向堆块 0 的槽 3。`,
			detail: [
				...leafLayout(leaf, ["items"]),
				label("entry", 180, 319, "放大普通叶项 · 字节数", 344),
				mark("tid", 6, 336, 125, 27, `${heapTid} · 6 B`, "cell", true),
				mark("info", 131, 336, 80, 27, "信息 2 B", "cell"),
				mark("key", 211, 336, 75, 27, "键 4 B", "cell"),
				mark("pad", 286, 336, 68, 27, "补 4 B", "bar"),
			],
		},
		{
			id: "heap",
			readout: "按 TID 回表",
			location: "读者在堆块 0 · 访问槽 3",
			note: `缓冲管理器用堆关系、主分支和块号 0 定位缓冲帧。沿堆槽 3 找到行版本并检查快照可见性。两种分支交付的都是 ${heapTid}。`,
			detail: [
				region("leaf-frame", 8, 273, 148, [`索引帧 · ${leaf}`, `TID ${heapTid}`]),
				region("heap-frame", 203, 273, 149, ["堆帧 · 块 0", "槽 3 → 元组"], true),
				label("visibility", 180, 348, "同一共享缓冲池 · 两个不同关系", 344),
			],
		},
	] as const;

	return stages.map(({ id, readout, location, note, detail }) => {
		const split = splitBeforeRead && id !== "root";
		const blocks = ["元页", "叶页", "叶页", "根页", ...(split ? ["新叶"] : [])];
		const atLeft = id === "bound" || id === "link" || (id === "item" && !split);
		const atRight = id === "item" && split;

		return {
			readout,
			note,
			boxes: [
				label("file", 180, 13, "索引文件 · 每块 8 KiB", 344),
				...blocks.map((role, block) =>
					mark(`block-${block}`, 5 + 70 * block, 30, 70, 27, `P${block} ${role}`, "cell"),
				),
				label("root-page", 180, 77, "P0 记录 root = 3　·　P3 根页下行指针", 350),
				mark("first-pivot", 6, 94, 84, 26, "−∞ → P1", "cell"),
				mark("old-pivot", 90, 94, 132, 26, "40800 → P2", "cell", id === "root"),
				...(split ? [mark("new-pivot", 222, 94, 132, 26, `${highKey} → P4`, "cell")] : []),
				region(
					"left",
					7,
					150,
					158,
					[
						split ? `P2 · 高键 ${highKey}` : "P2 · 最右叶页",
						split ? "… 40880" : `… ${highKey}　${orderKey}`,
					],
					atLeft,
				),
				...(split
					? [
							region(
								"right",
								200,
								150,
								153,
								["P4 · 最右叶页", `${highKey}　${orderKey} …`],
								atRight,
							),
						]
					: []),
				label("reader", 180, 226, location, 350),
				...detail,
			],
			edges: [
				edge("down-left", "M156 121 L87 147"),
				...(split
					? [
							{ ...edge("new-downlink", "M288 121 V147"), dashed: true },
							edge("right-link", "M167 175 H197", id === "link"),
						]
					: []),
				...(id === "heap" ? [edge("heap-tid", "M158 298 H200", true)] : []),
			],
		};
	});
}

export const scene: Scene = {
	title: "叶页分裂后，怎样沿旧页号找到订单？",
	introduction: `${orderExample} 这里用整数主键做点查。先在根页记下 P2，再选择读叶页之前发生的事。`,
	caption:
		"上排按文件块号排列，中间按树指针排列。虚线表示写者补入的下行指针。只画出与本次查找有关的键，页内区段宽度为示意。",
	description: "目标 40907 超过分裂后 P2 的高键 40900。读者沿右链到 P4，得到堆块 0 的槽 3。",
	diagramHeight: 374,
	control: {
		label: "读者记下 P2 之后",
		options: ["写者分裂 P2", "保持原页"],
		stepLabel: "查找步骤",
	},
	frames: [...lookup(true), ...lookup(false)],
};
