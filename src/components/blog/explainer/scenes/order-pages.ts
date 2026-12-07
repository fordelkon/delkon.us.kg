import type { Box } from "./types.ts";

export const orderKey = 40907;
export const heapTid = "(0,3)";
export const pageSize = 8192;
export const orderExample = `图例中，订单 ${orderKey} 位于堆块 0 的槽 3，主键树还收录了其他订单。`;

export function region(
	id: string,
	x: number,
	y: number,
	width: number,
	lines: [string, string],
	active = false,
): Box {
	return { id, x, y, width, height: 50, lines, glyph: "cell", active };
}
