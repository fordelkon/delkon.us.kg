import { example, frame, label, line, mark } from "./examples.ts";

const arrivals = [0, 100, 200, 300, 400];
const recovery = 500;
const x = (ms: number) => 68 + ms * 0.52;

function timeline(starts: number[], note: string) {
	const boxes = [
		label("axis-title", 180, 15, "服务暂停的 500 毫秒", 220),
		...[...arrivals, recovery].map((ms) => label(`tick-${ms}`, x(ms), 43, String(ms), 46)),
	];

	for (const [index, start] of starts.entries()) {
		const y = 62 + index * 30;
		boxes.push(
			label(`request-${index}`, 31, y + 12, `请求 ${index + 1}`, 60),
			mark(
				`wait-${index}`,
				x(start),
				y,
				x(recovery) - x(start),
				24,
				String(recovery - start),
				"water",
			),
		);
	}

	return frame(note, boxes, [
		line("axis", `M${x(0)} 54 H${x(recovery)}`),
		line("recovery", `M${x(recovery)} 54 V211`),
	]);
}

export const scene = {
	...example(
		"同一次停顿，压测器记录了几条慢请求？",
		"横轴与条内数字的单位都是毫秒。每条从请求到达画到服务恢复；假设恢复后能立即处理积压。",
		218,
		timeline(
			arrivals,
			"每 100 毫秒到达一条。服务恢复时，五条请求分别等了 500、400、300、200、100 毫秒。",
		),
		timeline([0], "单个客户端等到回复才发下一条。这 500 毫秒里只发出一条，延迟记录里也只有它。"),
	),
	control: { label: "请求何时发出", options: ["每 100 毫秒", "收到回复后"] },
};
