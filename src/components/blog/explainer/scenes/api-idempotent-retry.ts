import { label, mark } from "./examples.ts";
import { type Edge, edge, type Frame, type Scene } from "./types.ts";

function retry(retryKey: "K1" | "K2"): Frame[] {
	const orders = new Map<string, string>();
	const request = edge("request", "M151 75 H190", true);
	const response = edge("response", "M190 75 H151", true);

	function observe(event: string, note: string, key: string, receipt: string, arrow?: Edge): Frame {
		const rows = Array.from(orders, ([savedKey, order], index) =>
			mark(`row-${savedKey}`, 199, 43 + 36 * index, 150, 30, `${savedKey} → 订单 ${order}`, "cell"),
		);

		return {
			readout: event,
			note,
			edges: arrow ? [arrow] : [],
			boxes: [
				label("client-title", 77, 19, "收银台", 138),
				{ id: "client", x: 8, y: 39, width: 138, height: 72, lines: [`请求键 ${key}`, receipt] },
				label("db-title", 274, 19, `订单表 · ${orders.size} 行`, 158),
				mark("db", 194, 38, 160, 76, "", "cell"),
				...(rows.length ? rows : [label("empty", 274, 76, "尚无订单", 150)]),
			],
		};
	}

	const frames = [
		observe("首次发送", "顾客只确认过一次购买，收银台为它生成键 K1。", "K1", "等待回执", request),
	];

	orders.set("K1", "A");
	frames.push(
		observe("订单提交", "订单 A 和键 K1 已经一起提交，收银台还在等结果。", "K1", "等待回执"),
		observe("回执丢失", "收银台超时。订单 A 留在库里，顾客还没有拿到订单号。", "K1", "已超时"),
		observe("再次发送", "收银台再次发送相同商品和数量。", retryKey, "等待回执", request),
	);

	const saved = orders.get(retryKey);
	const order = saved ?? "B";

	if (!saved) orders.set(retryKey, order);
	frames.push(
		observe(
			"收到回执",
			saved
				? "K1 命中订单 A。服务端重放 A 的回执，订单表仍只有一行。"
				: "K2 尚未登记。服务端创建订单 B 并返回它的回执，订单 A 也仍在库里。",
			retryKey,
			`拿到订单 ${order}`,
			response,
		),
	);

	return frames;
}

export const scene: Scene = {
	title: "收银台超时后，库里会有几张订单？",
	caption: "同一收银台在键的保留期内重发相同参数。订单和键一起提交，两次请求都通过鉴权。",
	description:
		"第一次提交产生订单 A，回执丢失。沿用键 K1 会取回 A，库里只有一行。换成 K2 会再建订单 B，收银台只收到 B 的回执，库里已有两行。",
	diagramHeight: 122,
	control: { label: "重试用键", options: ["沿用 K1", "换成 K2"], stepLabel: "事件" },
	frames: [...retry("K1"), ...retry("K2")],
};
