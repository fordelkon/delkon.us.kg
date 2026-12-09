interface StickerLayer {
	src: string;
	origin?: readonly [number, number];
	rotate?: number;
	scaleY?: number;
	suspended?: boolean;
}

type StickerId = "deepseek" | "doubao" | "gemini" | "grok" | "kimi" | "qianwen";

// Back to front. Pivots are percentages of the common canvas, including its transparent margin.
export const stickerLayers: Record<StickerId, readonly StickerLayer[]> = {
	deepseek: [
		{ src: "left-hair", origin: [41.67, 19.44], rotate: -1.05, scaleY: 0.008 },
		{ src: "whale-tail", origin: [78.57, 70.63], rotate: 2.5, scaleY: 0.01 },
		{ src: "right-curl", origin: [72.62, 36.9], rotate: 7, scaleY: 0.008 },
		{ src: "body" },
	],
	doubao: [
		{ src: "left-panel", origin: [29.17, 53.97], rotate: -1.9, scaleY: 0.004 },
		{ src: "right-panel", origin: [60.71, 52.58], rotate: 1.9, scaleY: 0.004 },
		{ src: "body" },
	],
	gemini: [
		{ src: "tail", origin: [37.5, 70.44], rotate: -2.8, scaleY: 0.005 },
		{ src: "star-ribbon", origin: [80.06, 61.71], rotate: 2.8, suspended: true },
		{ src: "body" },
	],
	grok: [{ src: "curls", origin: [71.73, 19.84], rotate: 1.65, scaleY: 0.0035 }, { src: "body" }],
	kimi: [
		{ src: "left-hair", origin: [33, 24], rotate: -1.5, scaleY: 0.005 },
		{ src: "right-hair", origin: [68, 31], rotate: 1.85, scaleY: 0.006 },
		{ src: "notes", origin: [81, 23.4], rotate: -6, suspended: true },
		{ src: "body" },
	],
	qianwen: [
		{ src: "fan", origin: [30.95, 31.75], rotate: -2.5 },
		{ src: "body" },
		{ src: "lantern", origin: [75.3, 51.59], rotate: 2.8, suspended: true },
		{ src: "grip" },
	],
};
