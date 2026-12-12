export type Vector = readonly [number, number];

export const outlineWidth = 24;
export const outlineHeight = 36;

// One base-36 digit per normal, with a spare value for an ambiguous tip.
export const outlineDirections = 32;

export interface Grip {
	point: Vector;
	inward: Vector;
	outline: readonly Vector[];
}

export interface Fold {
	direction: Vector;
	crease: number;
	depth: number;
	span: number;
	radius: number;
	carry: Vector;
}

const rest: Vector = [0, 0];

export function dot([x, y]: Vector, [nx, ny]: Vector): number {
	return x * nx + y * ny;
}

function unit(x: number, y: number): Vector {
	const length = Math.hypot(x, y);

	return length > 0 ? [x / length, y / length] : [0, -1];
}

export function peelGrip(
	encoded: string,
	size: Vector,
	pointer: Vector,
	preview = false,
): Grip | null {
	const [width, height] = size;
	const [px, py] = pointer;
	const points: Vector[] = [];
	let nearest: Vector | undefined;
	let normal = outlineDirections;
	let distance = preview ? Number.POSITIVE_INFINITY : Math.min(12, width * 0.18) ** 2;

	for (let i = 0; i < encoded.length; i += 3) {
		const x = ((Number.parseInt(encoded.charAt(i), 36) + 0.5) * width) / outlineWidth;
		const y = ((Number.parseInt(encoded.charAt(i + 1), 36) + 0.5) * height) / outlineHeight;
		const point: Vector = [x, y];
		const squared = (px - x) ** 2 + (py - y) ** 2;

		points.push(point);

		if (squared > distance) continue;

		distance = squared;
		nearest = point;
		normal = Number.parseInt(encoded.charAt(i + 2), 36);
	}

	if (!nearest) return null;

	const [cx, cy] = unit(width / 2 - nearest[0], height / 2 - nearest[1]);
	const angle = (normal * 2 * Math.PI) / outlineDirections;

	const inward =
		normal === outlineDirections
			? unit(cx, cy)
			: unit(Math.cos(angle) + cx * 0.7, Math.sin(angle) + cy * 0.7);

	return { point: nearest, inward, outline: points };
}

function foldExtent(grip: Grip, direction: Vector): number {
	let furthest = dot(grip.point, direction);

	for (const point of grip.outline) furthest = Math.max(furthest, dot(point, direction));

	// Extend past the last sampled pixel center to release its whole footprint.
	return Math.max(3, furthest - dot(grip.point, direction) + 2.5);
}

function curlRadius(depth: number, span: number): number {
	// Start with a tight bend. A full-size cylinder would advance the crease
	// several pixels before the gripped edge moved even one.
	return Math.max(0.01, Math.min(span * 0.17, depth / 2.35));
}

export function foldAt(grip: Grip, direction: Vector, depth: number, span: number): Fold {
	return {
		direction,
		crease: dot(grip.point, direction) + depth,
		depth,
		span,
		radius: curlRadius(depth, span),
		carry: rest,
	};
}

export function gripTravel(depth: number, radius: number): number {
	const turn = Math.PI * radius;

	return depth <= turn ? depth - radius * Math.sin(depth / radius) : 2 * depth - turn;
}

export function pullFold(grip: Grip, drag: Vector, previous: Fold): Fold {
	const [dx, dy] = drag;
	const distance = Math.hypot(dx, dy);
	const aim = unit(dx, dy);

	if (distance < 0.5 || dot(aim, grip.inward) < -0.12) {
		return foldAt(grip, previous.direction, 0, previous.span);
	}

	const [ix, iy] = grip.inward;
	const blend = Math.min(1, distance / 17);

	const isCarried =
		previous.depth === previous.span &&
		dot(drag, previous.direction) >=
			gripTravel(previous.span, curlRadius(previous.span, previous.span));

	const direction = isCarried
		? previous.direction
		: unit(ix * (1 - blend) + aim[0] * blend, iy * (1 - blend) + aim[1] * blend);

	const span = isCarried ? previous.span : foldExtent(grip, direction);
	const radius = curlRadius(span, span);
	const travel = Math.max(0, dot(drag, direction));
	const end = gripTravel(span, radius);

	if (travel >= end) {
		const tension = Math.min(1, (travel - end) / span);
		const straightened = radius * (1 - 0.72 * tension);
		const projected = gripTravel(span, straightened);

		return {
			...foldAt(grip, direction, span, span),
			radius: straightened,
			carry: [dx - direction[0] * projected, dy - direction[1] * projected],
		};
	}

	// Solve the inverse of the same projection used to shade the sheet.
	let lower = 0;
	let upper = span;

	for (let i = 0; i < 14; i++) {
		const depth = (lower + upper) / 2;

		if (gripTravel(depth, curlRadius(depth, span)) < travel) lower = depth;
		else upper = depth;
	}

	return foldAt(grip, direction, (lower + upper) / 2, span);
}

export function restingFold(grip: Grip): Fold {
	return foldAt(grip, grip.inward, 0, foldExtent(grip, grip.inward));
}

// Each strip spans the sheet perpendicular to the pull. Its two edges land
// on the same cylinder as the GPU path. A small bleed hides subpixel seams.
export function clipBand(size: Vector, fold: Fold, start: number, end: number): string {
	const [nx, ny] = fold.direction;
	const extent = Math.hypot(...size);

	const point = (depth: number, side: number): string => {
		const offset = fold.crease - depth;

		return `${offset * nx - side * ny}px ${offset * ny + side * nx}px`;
	};

	const a = start - 0.45;
	const b = end + 0.45;

	return `polygon(${point(a, -extent)}, ${point(a, extent)}, ${point(b, extent)}, ${point(b, -extent)})`;
}
