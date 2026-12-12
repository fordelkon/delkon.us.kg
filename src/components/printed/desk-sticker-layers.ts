export const fallbackDensity = 3;
export const densities = [1, 1.5, 2, fallbackDensity] as const;

export interface StickerLayer {
	src: string;
	origin?: readonly [number, number];
	rotate?: number;
	scaleY?: number;
	suspended?: boolean;
	child?: StickerLayer;
	gaze?: readonly [number, number];
}

type StickerId = "deepseek" | "doubao" | "gemini" | "grok" | "kimi" | "qianwen";

// Iris travel is in source pixels. The fixed lash rims cover the moving ink.
function eyes(x: number, y: number): StickerLayer[] {
	return [
		{ src: "sclera" },
		{ src: "left-iris", gaze: [x, y] },
		{ src: "right-iris", gaze: [x, y] },
		{ src: "lashes" },
	];
}

// Back to front. Pivots are percentages of the common canvas, including its transparent margin.
export const stickerLayers: Record<StickerId, readonly StickerLayer[]> = {
	deepseek: [
		{ src: "loop", origin: [19.35, 29.96], rotate: -6 },
		{ src: "left-hair", origin: [41.37, 20.24], rotate: -1.8, scaleY: 0.009 },
		{ src: "whale-tail", origin: [78.87, 70.44], rotate: 3.5, scaleY: 0.011 },
		{ src: "right-curl", origin: [72.92, 36.9], rotate: 8, scaleY: 0.006 },
		{ src: "side-lock", origin: [63.39, 19.05], rotate: -4, scaleY: 0.007 },
		{ src: "wing", origin: [62.5, 14.88], rotate: 5.3, scaleY: 0.006 },
		{ src: "halo", origin: [47.32, 4.56], rotate: -3.5, scaleY: 0.005 },
		{ src: "body" },
		...eyes(1.65, 0.7),
	],
	doubao: [
		{ src: "left-panel", origin: [27.08, 53.57], rotate: -2.5, scaleY: 0.007 },
		{ src: "right-panel", origin: [59.23, 52.58], rotate: 2.45, scaleY: 0.006 },
		{ src: "spark", origin: [85.42, 19.44], rotate: -6.25, suspended: true },
		{ src: "ponytail", origin: [58.33, 7.94], rotate: -1.75, scaleY: 0.01 },
		{ src: "marks", origin: [30.65, 10.91], rotate: 7, scaleY: 0.02 },
		{ src: "body" },
		...eyes(1.4, 0.6),
		{ src: "badge", origin: [52.08, 28.37], rotate: -6, suspended: true },
	],
	gemini: [
		{ src: "left-sparkle", origin: [31.85, 27.98], rotate: -5, suspended: true },
		{ src: "right-sparkle", origin: [70.83, 22.22], rotate: 5, suspended: true },
		{ src: "forelock", origin: [46.13, 6.15], rotate: 5 },
		{ src: "tail", origin: [37.5, 70.24], rotate: -3.6, scaleY: 0.006 },
		{ src: "left-star-ribbon", origin: [12.5, 61.71], rotate: -3.65, suspended: true },
		{ src: "star-ribbon", origin: [82.14, 62.5], rotate: 3.2, suspended: true },
		{ src: "body" },
		...eyes(1.5, 0.65),
	],
	grok: [
		{ src: "left-curls", origin: [24.7, 34.72], rotate: -2.35, scaleY: 0.006 },
		{ src: "curls", origin: [73.21, 20.24], rotate: -1.95, scaleY: 0.006 },
		{ src: "forelock", origin: [51.49, 10.91], rotate: 7.5, scaleY: 0.018 },
		{ src: "right-wing", origin: [74.11, 17.66], rotate: 4, scaleY: 0.013 },
		{ src: "body" },
		...eyes(1.15, 0.42),
		{ src: "left-wing", origin: [46.13, 21.43], rotate: -4.5, scaleY: 0.015 },
		{ src: "pendant", origin: [55.36, 32.54], rotate: 8, suspended: true },
	],
	kimi: [
		{ src: "left-hair", origin: [34.23, 24.8], rotate: -2.25, scaleY: 0.008 },
		{ src: "right-hair", origin: [73.51, 31.75], rotate: 2.5, scaleY: 0.01 },
		{ src: "trail", origin: [82.44, 22.82], rotate: 8, suspended: true },
		{ src: "notes", origin: [83.04, 18.65], rotate: -8, suspended: true },
		{ src: "lower-notes", origin: [81.55, 23.21], rotate: -6.5, suspended: true },
		{ src: "ribbon", origin: [58.93, 14.48], rotate: -4.8, scaleY: 0.009 },
		{ src: "bow", origin: [58.63, 13.1], rotate: 6.5, scaleY: 0.008 },
		{ src: "body" },
		...eyes(1.35, 0.6),
	],
	qianwen: [
		{ src: "left-curls", origin: [28.57, 35.32], rotate: -2.8, scaleY: 0.008 },
		{ src: "right-curls", origin: [66.96, 28.17], rotate: 2.35, scaleY: 0.006 },
		{ src: "body" },
		...eyes(1.22, 0.5),
		{ src: "hat-charm", origin: [36.31, 18.65], rotate: 8, suspended: true },
		{ src: "fan", origin: [30.95, 31.94], rotate: -3.5 },
		{
			src: "lantern",
			origin: [75.3, 51.39],
			rotate: 3.6,
			suspended: true,
			child: { src: "tassel", origin: [75.3, 65.67], rotate: 3 },
		},
		{ src: "grip" },
	],
};
