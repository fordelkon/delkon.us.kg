import { label, mark } from "./examples.ts";
import type { Frame, Scene } from "./types.ts";

const stages = [
	{ name: "开始迁移", card: "A", price: "A", owner: "A" },
	{ name: "卡片已搬", card: "B", price: "A", owner: "A" },
	{ name: "两键已搬", card: "B", price: "B", owner: "A" },
	{ name: "槽已交割", card: "B", price: "B", owner: "B" },
] as const;

type Stage = (typeof stages)[number];

type Command = "GET" | "MGET";

function readFromA(stage: Stage, command: Command) {
	const both = command === "MGET";
	const values = both ? "v1、42" : "v1";

	if (stage.owner === "B") {
		return {
			reply: "MOVED 6797 B",
			note: `槽 6797 已交给 B。按旧路由请求 A 会收到 MOVED；更新槽表后，直接向 B 发送 ${command} 得到 ${values}。`,
		};
	}

	if (stage.card === "A") {
		return {
			reply: values,
			note: `两个键都在 A，槽也归 A。即使已经开始迁移，A 仍能直接执行 ${command} 并返回 ${values}。`,
		};
	}

	if (both && stage.price === "A") {
		return {
			reply: "TRYAGAIN",
			note: "卡片在 B，价格在 A。MGET 要一起读两个键，A 返回 TRYAGAIN。客户端稍后重试整条命令。",
		};
	}

	return {
		reply: "ASK 6797 B",
		note: `${stage.price === "A" ? "卡片在 B，价格仍在 A" : "两键都已搬到 B"}，槽仍归 A。A 返回 ASK；在 B 的同一连接先发 ASKING，再发 ${command} 得到 ${values}。此时保留原槽表。`,
	};
}

function migration(command: Command): Frame[] {
	return stages.map((stage) => {
		const { reply, note } = readFromA(stage, command);

		return {
			note,
			readout: stage.name,
			boxes: [
				label("owner", 180, 15, `槽 6797 归 ${stage.owner}`, 200),
				mark("node-a", 8, 37, 162, 103, "", "cell"),
				mark("node-b", 190, 37, 162, 103, "", "cell"),
				label("source", 89, 53, "源节点 A", 144),
				label("target", 271, 53, "目标节点 B", 144),
				mark("card", stage.card === "A" ? 17 : 199, 72, 144, 26, "card:{A17}", "cell", true),
				mark(
					"price",
					stage.price === "A" ? 17 : 199,
					102,
					144,
					26,
					"price:{A17}",
					"cell",
					command === "MGET",
				),
				label("reply", 180, 163, `A 的答复：${reply}`, 340),
			],
		};
	});
}

export const scene: Scene = {
	title: "槽里的键搬到哪里，旧节点会怎么答？",
	caption: "每次都先请求源节点 A。粗框标出这次要读的键；切换读取命令，可以在同一迁移阶段比较答复。",
	description:
		"卡片先搬、价格后搬，槽最后交给 B。两键分居时，向 A 读卡片得到 ASK，同时读两键得到 TRYAGAIN。交割后两种读取都会收到 MOVED。",
	diagramHeight: 182,
	control: { label: "读取命令", options: ["GET 卡片", "MGET 卡片和价格"], stepLabel: "迁移阶段" },
	frames: [...migration("GET"), ...migration("MGET")],
};
