import { label, mark } from "./examples.ts";
import type { Frame, Scene } from "./types.ts";

const updates = ["paid", "shipped"];

function replay(receivedTrailers: boolean): Frame[] {
	const events = ["HTTP 200", ...updates, receivedTrailers ? "状态 0" : "连接中断"];

	const steps = [
		["收到响应头", "大屏收到 HTTP 200。订单服务已开始响应，此刻还没有交付订单状态。"],
		["收到 paid", "paid 已交付给大屏，可以显示「已付款」。订阅仍在继续。"],
		["收到 shipped", "shipped 也已交付。大屏已经显示「已发货」，客户端仍在等本次回放的最终状态。"],
		[
			"调用结束",
			receivedTrailers
				? "尾部带来 grpc-status: 0。客户端现在可以把这次有限回放记为成功。"
				: "连接先断开，客户端没有收到最终状态，调用以失败结束。此前交付的 paid 和 shipped 仍在大屏上。",
		],
	] as const;

	return steps.map(([readout, note], step) => {
		const ended = step === steps.length - 1;
		const delivered = updates.slice(0, step);
		const status = receivedTrailers ? "成功 · OK" : "失败 · 断线";

		const boxes = [
			label("wire", 180, 18, "服务端流式回放 · 客户端接收顺序", 342),
			...events.map((event, index) => ({
				...mark(`event-${index}`, 6 + 88 * index, 38, 82, 44, event, "cell", index === step),
				muted: index > step,
			})),
			label("delivered", 108, 114, "已交付给大屏", 200),
			label("rpc", 281, 114, "调用结果", 130),
			mark("updates", 6, 132, 203, 42, delivered.join(" → ") || "尚无消息", "cell"),
			mark("result", 218, 132, 136, 42, ended ? status : "等待终态", "cell", ended),
		];

		return { boxes, note, readout };
	});
}

export const scene: Scene = {
	title: "两条订单消息都到了，为什么回放仍可能失败？",
	caption:
		"同一次订单回放先后交付 paid 和 shipped。切换最后的收尾方式，对照大屏收到的消息和客户端记录的调用结果。",
	description:
		"正常收尾时，客户端从尾部读到 grpc-status 为 0。若在尾部到达前断线，两条消息都已交付，调用却会失败。",
	diagramHeight: 186,
	control: {
		label: "回放如何结束",
		options: ["收到成功状态", "尾部到达前断线"],
		stepLabel: "接收进度",
	},
	frames: [...replay(true), ...replay(false)],
};
