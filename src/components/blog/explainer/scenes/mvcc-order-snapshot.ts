import { label, mark } from "./examples.ts";
import { edge, type Frame, type Scene } from "./types.ts";

const events = [
	{ id: "first", name: "首次查询", x: 60 },
	{ id: "payment", name: "付款提交", x: 180 },
	{ id: "second", name: "再次查询", x: 300 },
] as const;

type Isolation = "READ COMMITTED" | "REPEATABLE READ";

function readOrder(isolation: Isolation): Frame[] {
	const repeatable = isolation === "REPEATABLE READ";

	const notes = {
		first: "财务在事务中第一次执行 SELECT，此时取得快照 S1，订单 42 的已提交状态是 pending。",
		payment: repeatable
			? "收银员将订单改为 paid 并提交。新版已写入，财务事务仍保留第一次查询的快照 S1。"
			: "收银员将订单改为 paid 并提交。财务的第一条查询已经结束，下一条查询会重新取快照。",
		second: repeatable
			? "第二条 SELECT 沿用 S1。付款是在 S1 之后提交的，这次查询仍读到旧版 pending。"
			: "第二条 SELECT 开始时取得 S2。付款已经提交，这次查询读到新版 paid。",
	};

	return events.map((event) => {
		const querying = event.id !== "payment";
		const hasPaidVersion = event.id !== "first";
		const newSnapshot = event.id === "second" && !repeatable;
		const snapshotX = newSnapshot ? events[2].x : events[0].x;
		const visibleVersion = newSnapshot ? "paid" : "pending";

		const boxes = events.map(({ id, name, x }) =>
			mark(id, x - 51, 8, 102, 32, name, "cell", id === event.id),
		);

		if (querying || repeatable) {
			boxes.push(label("snapshot", snapshotX, 70, newSnapshot ? "快照 S2" : "快照 S1", 110));
		}

		boxes.push(mark("pending", 12, 114, 152, 40, "v1 · pending", "cell", querying && !newSnapshot));

		if (hasPaidVersion) {
			boxes.push(mark("paid", 196, 114, 152, 40, "v2 · paid", "cell", newSnapshot));
		}

		boxes.push(
			label("result", 180, 181, querying ? `财务读到 ${visibleVersion}` : "收银员已提交付款", 312),
		);

		const versionX = newSnapshot ? 272 : 88;

		return {
			readout: event.name,
			note: notes[event.id],
			boxes,
			edges: querying ? [edge("visible", `M${snapshotX} 83 V94 H${versionX} V110`, true)] : [],
		};
	});
}

export const scene: Scene = {
	title: "同一笔付款，第二次查询读到哪个版本？",
	caption: "上排依次是两次查询和它们之间的提交。快照标在取得它的时刻，箭头指向查询返回的行版本。",
	description:
		"财务在同一只读事务中两次查询订单 42，收银员在两次查询之间提交付款。两种隔离级别首次都读到 pending。第二次查询时，READ COMMITTED 取得新快照并读到 paid，REPEATABLE READ 沿用旧快照并读到 pending。",
	diagramHeight: 199,
	control: {
		label: "财务事务的隔离级别",
		options: ["READ COMMITTED", "REPEATABLE READ"],
		stepLabel: "事件",
	},
	frames: [...readOrder("READ COMMITTED"), ...readOrder("REPEATABLE READ")],
};
