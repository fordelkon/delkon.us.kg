import { cells, example, label, mark } from "./examples.ts";

const requests = [..."ABABACDAC"];

function touch(keys: string[], key: string, capacity: number) {
	const previous = keys.indexOf(key);

	if (previous >= 0) keys.splice(previous, 1);
	keys.push(key);

	return keys.length > capacity ? keys.shift() : undefined;
}

function tier(name: string, keys: string[], capacity: number, y: number, touched?: string) {
	const boxes = [label(name, 75, y + 17, name, 58)];

	if (capacity === 0) return [...boxes, label("disabled", 171, y + 17, "未启用", 100)];

	for (let i = 0; i < capacity; i++) {
		const key = keys[i];
		boxes.push(
			mark(
				`${name}-${i}`,
				115 + i * 55,
				y,
				51,
				34,
				key ?? "·",
				"cell",
				key !== undefined && key === touched,
			),
		);
	}

	return boxes;
}

function replay(localCapacity: number) {
	const local: string[] = [];
	const shared: string[] = [];
	let originReads = 0;

	return requests.map((key, index) => {
		const localHit = local.includes(key);
		const sharedHit = !localHit && shared.includes(key);
		const evicted = localHit ? undefined : touch(shared, key, 3);

		if (localCapacity > 0) touch(local, key, localCapacity);

		if (!localHit && !sharedHit) originReads++;

		const source = localHit ? "L1 命中" : sharedHit ? "L2 命中" : "回源";
		const result = evicted ? `L2 淘汰 ${evicted}。` : "";
		const localOrder = localCapacity ? `L1 顺序为 ${local.join("、")}，` : "";

		return {
			readout: `第 ${index + 1} 次 · ${key}`,
			note: `读 ${key}，${source}。${result}${localOrder}L2 从旧到新为 ${shared.join("、")}。累计回源 ${originReads} 次。`,
			boxes: [
				...cells("request", requests, 10, [index], 32),
				label("order", 196, 70, "最旧 → 最新", 170),
				...tier("L1", local, localCapacity, 90, key),
				...tier("L2", shared, 3, 139, localHit ? undefined : key),
				label("result", 180, 201, `${source} · 累计回源 ${originReads} 次`, 325),
			],
		};
	});
}

export const scene = {
	...example(
		"加一层缓存，为什么反而多查一次数据库？",
		"两种配置使用相同的九次读取。上排粗框标出当前请求。第七次读 D 时切换配置，观察 L2 淘汰谁，以及下一次读 A 从哪一层取回。",
		224,
		...replay(0),
		...replay(2),
	),
	control: { label: "缓存配置", options: ["仅 L2", "L1 + L2"], stepLabel: "读取位置" },
};
