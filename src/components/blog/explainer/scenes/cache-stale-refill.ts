import { type Box, type Edge, edge, type Frame, type Scene } from "./types.ts";

const original = { version: 1, price: 99 };
const updated = { version: 2, price: 79 };

function card(
	id: string,
	x: number,
	y: number,
	title: string,
	value: string,
	active: boolean,
): Box {
	return { id, x, y, width: 148, height: 66, lines: [title, value], active, glyph: "cell" };
}

function priceLabel(item: typeof original): string {
	return `${item.price} 元 · v${item.version}`;
}

function replay(policy: "lease" | "watermark"): Frame[] {
	let generation = 1;
	let floor = original.version;
	let cached: typeof original | undefined = original;
	let snapshot: typeof original | undefined;
	let ticket: number | undefined;

	function observe(readout: string, note: string, active: string[], edges: Edge[] = []): Frame {
		const guard = policy === "lease" ? `代次 g${generation}` : `水位 v${floor}`;
		const reader = ticket === undefined ? "读者" : `读者 · 令牌 g${ticket}`;

		return {
			readout,
			note,
			edges,
			boxes: [
				card("replica", 10, 8, "异步副本", priceLabel(original), active.includes("replica")),
				card("primary", 202, 8, "主库", priceLabel(updated), active.includes("primary")),
				card(
					"reader",
					10,
					118,
					reader,
					snapshot ? priceLabel(snapshot) : "尚未读取",
					active.includes("reader"),
				),
				card(
					"cache",
					202,
					118,
					`缓存 · ${guard}`,
					cached ? priceLabel(cached) : "键为空",
					active.includes("cache"),
				),
			],
		};
	}

	const frames = [
		observe("调价提交", "主库已把 A17 调到 79 元。副本尚未重放调价，缓存也仍保存 99 元。", [
			"primary",
		]),
	];

	generation++;
	floor = updated.version;
	cached = undefined;
	frames.push(
		observe(
			"失效送达",
			policy === "lease"
				? "缓存删掉旧价，代次升至 g2。此前发出的令牌失效。"
				: "缓存删掉旧价，并记住最低可接受版本 v2。",
			["cache"],
			[edge("invalidate", "M276 77 V114", true)],
		),
	);

	if (policy === "lease") ticket = generation;
	snapshot = original;
	frames.push(
		observe(
			"查询副本",
			policy === "lease"
				? "新请求未命中，领到当前令牌 g2，却从副本读到旧价 v1。"
				: "新请求未命中，从同一个副本读到 99 元，连同版本 v1 一起带回。",
			["replica", "reader"],
			[edge("read", "M84 77 V114", true)],
		),
	);

	const accepted = policy === "lease" ? ticket === generation : snapshot.version >= floor;

	if (accepted) cached = snapshot;
	frames.push(
		observe(
			"尝试回填",
			accepted
				? "令牌 g2 与当前代次相同，缓存接受了旧价。下一位读者命中 99 元。"
				: "v1 低于水位 v2，缓存拒绝旧价。键仍为空，下一位读者可以查主库。",
			["reader", "cache"],
			[edge("refill", "M161 151 H198", true)],
		),
	);

	return frames;
}

export const scene: Scene = {
	title: "新领的令牌能挡住副本里的旧价吗？",
	diagramHeight: 192,
	caption: "上排是同一商品的两份数据库记录，下排是读者与缓存。切换回填规则可对照同一步的结果。",
	description:
		"主库已提交 79 元，副本仍是 99 元。失效送达后，读者未命中并从副本取得旧版本。租约接受持有新令牌的回填，版本水位拒绝低于 v2 的数据。",
	control: { label: "回填规则", options: ["租约代次", "版本水位"], stepLabel: "事件" },
	frames: [...replay("lease"), ...replay("watermark")],
};
