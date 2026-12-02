import { label } from "./examples.ts";
import { type Box, edge, type Frame, type Scene } from "./types.ts";

const drafts = [
	{ editor: "客服甲", text: "放在门口", version: 1 },
	{ editor: "客服乙", text: "到货打电话", version: 1 },
] as const;

function replay(conditional: boolean): Frame[] {
	let current = { version: 1, text: "原备注" };
	const responses: (204 | 412)[] = [];

	function observe(readout: string, note: string, writer?: number): Frame {
		const boxes = drafts.flatMap((draft, index): Box[] => {
			const x = index * 178 + 7;
			const response = responses[index];

			return [
				label(`response-${index}`, x + 84, 15, response ? `HTTP ${response}` : "待保存", 168),
				{
					id: `draft-${index}`,
					x,
					y: 31,
					width: 168,
					height: 59,
					glyph: "cell",
					lines: [`${draft.editor} · 读到 v${draft.version}`, draft.text],
					active: index === writer,
				},
			];
		});

		boxes.push({
			id: "stored",
			x: 63,
			y: 126,
			width: 234,
			height: 64,
			glyph: "cell",
			lines: [`当前备注 · v${current.version}`, current.text],
			active: writer !== undefined && responses[writer] === 204,
		});

		const edges =
			writer === undefined
				? []
				: [edge("write", writer === 0 ? "M91 93 V122" : "M269 93 V122", true)];

		return { readout, note, boxes, edges };
	}

	const frames = [
		observe("两人编辑", "两人都从 v1 打开备注。两份草稿均符合 Schema，数据库仍保存原备注。"),
	];

	for (const [index, draft] of drafts.entries()) {
		const previous = current.version;
		const matched = !conditional || previous === draft.version;

		if (matched) current = { version: previous + 1, text: draft.text };
		responses.push(matched ? 204 : 412);

		const action = conditional
			? `在更新时比较 v${draft.version} 与库中 v${previous}，命中 ${matched ? 1 : 0} 行。`
			: `只按订单编号更新，直接替换库中的 v${previous}。`;

		const result = matched
			? `提交后返回 204，读者看到「${current.text}」（v${current.version}）。`
			: `返回 412，读者仍看到「${current.text}」（v${current.version}）。`;

		frames.push(observe(`${draft.editor}提交`, action + result, index));
	}

	return frames;
}

export const scene: Scene = {
	title: "两份合法的备注，最后留下哪一份？",
	diagramHeight: 198,
	caption:
		"上排是两人基于同一版本编辑的草稿，下排是其他人此刻能读到的备注。切换写入规则，对照乙提交后的结果。",
	description:
		"两人都读到 v1。甲先保存后，备注变为 v2。乙随后提交时，条件更新返回 412 并保留甲的备注。无条件更新返回 204，乙的备注覆盖甲的内容并成为 v3。",
	control: { label: "写入规则", options: ["比较 ETag", "无条件覆盖"], stepLabel: "操作" },
	frames: [...replay(true), ...replay(false)],
};
