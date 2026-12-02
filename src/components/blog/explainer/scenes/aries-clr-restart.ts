import { label } from "./examples.ts";
import { type Box, edge, type Frame, type Scene } from "./types.ts";

const stages = ["重启读页", "重做检查", "沿撤销链", "补偿更新 2"] as const;

function card(
	id: string,
	x: number,
	y: number,
	width: number,
	lines: string[],
	active: boolean,
): Box {
	return { id, x, y, width, height: 54, lines, glyph: "cell", active };
}

function restart(pageFlushed: boolean): Frame[] {
	const diskLSN = pageFlushed ? 5 : 4;
	const diskValue = pageFlushed ? 8 : 7;
	let pageLSN = diskLSN;
	let value = diskValue;

	return stages.map((stage) => {
		const following = stage === "沿撤销链";
		const finishing = stage === "补偿更新 2";
		let note: string;

		switch (stage) {
			case "重启读页":
				note = `CLR 5 已持久化。第二次崩溃后，从磁盘读入 Q=${diskValue}，页上记录的 pageLSN 为 ${diskLSN}。`;
				break;
			case "重做检查":
				if (pageLSN < 5) {
					value = 8;
					pageLSN = 5;
					note = "4 < 5，页上还没有 CLR 5 的效果。重做这条补偿记录，缓冲页变成 Q=8、pageLSN=5。";
				} else {
					note = "5 = 5，页上已经包含 CLR 5 的效果。跳过这条记录，缓冲页仍是 Q=8、pageLSN=5。";
				}

				break;
			case "沿撤销链":
				note =
					"进入撤销阶段。CLR 5 已补偿更新 4，其 undoNextLSN 指向更新 2，下一次撤销从那里继续。";
				break;
			case "补偿更新 2":
				value = 10;
				pageLSN = 6;
				note = "追加 CLR 6，把 Q 恢复到更新 2 之前的 10。更新 2 没有前驱，B 的撤销链到此结束。";
				break;
		}

		const boxes = [
			label("log-label", 180, 14, "事务 B 的日志", 160),
			card("update-2", 8, 33, 80, ["更新 2", "10 → 8"], following),
			card("update-4", 96, 33, 80, ["更新 4", "8 → 7"], false),
			card("clr-5", 184, 33, 80, ["CLR 5", "7 → 8"], stage === "重做检查" || following),
			label("disk-label", 90, 151, "重启时的磁盘页", 168),
			label("buffer-label", 270, 151, "恢复中的缓冲页", 168),
			card(
				"disk",
				12,
				170,
				156,
				[`Q = ${diskValue}`, `pageLSN = ${diskLSN}`],
				stage === "重启读页",
			),
			card(
				"buffer",
				192,
				170,
				156,
				[`Q = ${value}`, `pageLSN = ${pageLSN}`],
				stage === "重做检查" || finishing,
			),
		];

		if (following) boxes.push(label("undo-next", 136, 128, "undoNextLSN = 2", 156));

		if (finishing) boxes.push(card("clr-6", 272, 33, 80, ["CLR 6", "8 → 10"], true));

		return {
			readout: stage,
			note,
			boxes,
			edges: following ? [edge("undo-next", "M224 89 V110 H48 V90", true)] : [],
		};
	});
}

export const scene: Scene = {
	title: "第二次崩溃后，还要撤销哪条更新？",
	caption:
		"固定已经持久化的 CLR 5，切换崩溃前的页写回情况。左下保留重启时的磁盘页，右下跟踪恢复程序正在修改的缓冲页。",
	description:
		"磁盘页的 pageLSN 为 4 时重做 CLR 5，为 5 时跳过。两条路径都沿 undoNextLSN 撤销更新 2，使 Q 回到 10。",
	diagramHeight: 236,
	control: { label: "补偿后的 Q 页", options: ["尚未写回", "已经写回"], stepLabel: "恢复阶段" },
	frames: [...restart(false), ...restart(true)],
};
