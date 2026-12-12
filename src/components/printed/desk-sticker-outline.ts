import { resolve } from "node:path";
import sharp from "sharp";
import { outlineDirections, outlineHeight, outlineWidth } from "./sticker-peel-geometry";

interface Outline {
	edge: string;
	hitPath: string;
}

const outlines = new Map<string, Promise<Outline>>();

async function readOutline(filename: string): Promise<Outline> {
	const alpha = await sharp(resolve("public", "stickers", filename))
		.ensureAlpha()
		.resize(outlineWidth, outlineHeight)
		.extractChannel(3)
		.raw()
		.toBuffer();

	// Mark only transparent pixels connected to the outside, not holes in the art.
	const width = outlineWidth + 2;
	const height = outlineHeight + 2;
	const grid = new Uint8Array(width * height);
	let hitPath = "";

	for (let y = 0; y < outlineHeight; y++) {
		let start = -1;

		// Trace solid runs, including partly covered tips. The extra column
		// closes any run that reaches the right edge.
		for (let x = 0; x <= outlineWidth; x++) {
			const coverage = coverageAt(x, y);

			if (coverage >= 92) grid[(y + 1) * width + x + 1] = 1;

			if (coverage >= 28) {
				if (start < 0) start = x;
			} else if (start >= 0) {
				hitPath += `M${start} ${y}H${x}v1H${start}Z`;
				start = -1;
			}
		}
	}

	grid[0] = 2;
	const pending = [0];

	while (pending.length) {
		const at = pending.pop();

		if (at === undefined) break;

		const x = at % width;
		const adjacent = [x > 0 ? at - 1 : -1, x + 1 < width ? at + 1 : -1, at - width, at + width];

		for (const next of adjacent) {
			if (grid[next] !== 0) continue;
			grid[next] = 2;
			pending.push(next);
		}
	}

	function coverageAt(x: number, y: number): number {
		if (x < 0 || x >= outlineWidth) return 0;

		return alpha[y * outlineWidth + x] ?? 0;
	}

	let encoded = "";

	for (let y = 0; y < outlineHeight; y++) {
		for (let x = 0; x < outlineWidth; x++) {
			const at = (y + 1) * width + x + 1;

			if (grid[at] !== 1) continue;

			if (
				grid[at - width] !== 2 &&
				grid[at + width] !== 2 &&
				grid[at - 1] !== 2 &&
				grid[at + 1] !== 2
			)
				continue;

			// A Sobel gradient preserves diagonal pulls on thin, angled ornaments.
			const diagonal = coverageAt(x + 1, y + 1) - coverageAt(x - 1, y - 1);
			const opposite = coverageAt(x + 1, y - 1) - coverageAt(x - 1, y + 1);
			const nx = 2 * (coverageAt(x + 1, y) - coverageAt(x - 1, y)) + diagonal + opposite;
			const ny = 2 * (coverageAt(x, y + 1) - coverageAt(x, y - 1)) + diagonal - opposite;
			const turns = Math.atan2(ny, nx) / (2 * Math.PI);

			const angle =
				Math.hypot(nx, ny) < 96
					? outlineDirections
					: Math.round((turns + 1) * outlineDirections) % outlineDirections;

			encoded += x.toString(36) + y.toString(36) + angle.toString(36);
		}
	}

	return { edge: encoded, hitPath };
}

export function stickerOutline(filename: string): Promise<Outline> {
	const cached = outlines.get(filename);

	if (cached) return cached;

	const result = readOutline(filename);

	outlines.set(filename, result);

	return result;
}
