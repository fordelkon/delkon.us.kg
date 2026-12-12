import {
	densities,
	fallbackDensity,
	type StickerLayer,
	stickerLayers,
} from "./desk-sticker-layers";

const decals = new Map(Object.entries(stickerLayers));

function resize(canvas: HTMLCanvasElement, width: number, height: number): void {
	if (canvas.width !== width) canvas.width = width;

	if (canvas.height !== height) canvas.height = height;
}

interface Part {
	layer: StickerLayer;
	image: HTMLImageElement;
	left: number;
	top: number;
	width: number;
	height: number;
	child: Part | undefined;
}

async function decodePart(id: string, layer: StickerLayer, bounds: string[]): Promise<Part> {
	const image = new Image();
	const [left = 0, top = 0, width, height] = bounds.shift()?.split(",").map(Number) ?? [];

	image.src = `/stickers/${id}/${layer.src}.webp`;

	const [child] = await Promise.all([
		layer.child && decodePart(id, layer.child, bounds),
		image.decode(),
	]);

	return {
		layer,
		image,
		child,
		left,
		top,
		width: width ?? image.naturalWidth,
		height: height ?? image.naturalHeight,
	};
}

function drawPart(
	context: CanvasRenderingContext2D,
	part: Part,
	x: number,
	y: number,
	swing: number,
	trail: number,
): void {
	const { layer, image, child, left, top, width, height } = part;

	context.save();

	if (layer.origin) {
		const cx = (layer.origin[0] * image.naturalWidth) / 100;
		const cy = (layer.origin[1] * image.naturalHeight) / 100;
		const turn = layer.suspended ? swing : x;

		context.translate(cx, cy);
		context.rotate(((layer.rotate ?? 0) * turn * Math.PI) / 180);
		context.scale(1, 1 + (layer.scaleY ?? 0) * y);
		context.translate(-cx, -cy);
	}

	if (layer.gaze) context.translate(layer.gaze[0] * x, layer.gaze[1] * y);
	context.drawImage(image, left, top, width, height, left, top, width, height);

	// The tassel's pivot moves with the lantern, even on a fast reversal.
	if (child) drawPart(context, child, trail, y, trail, trail);
	context.restore();
}

export function bindStickerParallax(
	root: HTMLElement,
	signal: AbortSignal,
	canHover: () => boolean,
): void {
	const enabled = matchMedia(
		"(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)",
	);

	const composite = document.createElement("canvas");
	const half = document.createElement("canvas");
	let activeStack: HTMLCanvasElement | undefined;
	let parts: Part[] = [];
	let hasSwing = false;
	let hasTrail = false;
	let frame = 0;
	let hoverTimer = 0;
	let x = 0;
	let y = 0;
	let targetX = 0;
	let targetY = 0;
	let swingX = 0;
	let trailX = 0;
	let lastTime = 0;
	let leaving = false;

	function reset(): void {
		window.clearTimeout(hoverTimer);
		cancelAnimationFrame(frame);
		frame = 0;
		x = y = targetX = targetY = swingX = trailX = lastTime = 0;
		parts = [];

		if (!activeStack) return;

		activeStack.hidden = true;
		activeStack = undefined;
	}

	function paint(time: number): void {
		frame = 0;

		if (!activeStack || !parts.length || !canHover()) return;
		const display = activeStack.getContext("2d");
		const context = activeStack.width === composite.width ? display : composite.getContext("2d");

		if (!context || !display) return;

		const elapsed = lastTime ? time - lastTime : 16;
		const blend = 1 - Math.exp(-elapsed / 85);
		lastTime = time;
		x += (targetX - x) * blend;
		y += (targetY - y) * blend;

		if (hasSwing) swingX += (targetX - swingX) * (1 - Math.exp(-elapsed / 140));

		if (hasTrail) trailX += (swingX - trailX) * (1 - Math.exp(-elapsed / 95));

		// Composite before downsampling so adjacent masks share a pixel grid.
		context.clearRect(0, 0, composite.width, composite.height);

		for (const part of parts) drawPart(context, part, x, y, swingX, trailX);

		// Downsample in two passes at 1x so fine lines don't shimmer at a 3:1 scale.
		const intermediate = activeStack.width < half.width ? half.getContext("2d") : null;

		if (intermediate) {
			intermediate.clearRect(0, 0, half.width, half.height);
			intermediate.drawImage(composite, 0, 0, half.width, half.height);
		}

		if (context !== display) {
			display.clearRect(0, 0, activeStack.width, activeStack.height);
			display.imageSmoothingQuality = "high";
			display.drawImage(
				intermediate ? half : composite,
				0,
				0,
				activeStack.width,
				activeStack.height,
			);
		}

		if (activeStack.hidden) activeStack.hidden = false;

		const remaining = Math.max(
			Math.abs(targetX - x),
			Math.abs(targetY - y),
			hasSwing ? Math.abs(targetX - swingX) : 0,
			hasTrail ? Math.abs(targetX - trailX) : 0,
		);

		if (remaining > 0.002) schedule();
		else if (leaving) reset();
		else lastTime = 0;
	}

	function schedule(): void {
		if (!frame && parts.length) frame = requestAnimationFrame(paint);
	}

	const options = { signal };

	for (const sticker of root.querySelectorAll<HTMLButtonElement>("button")) {
		const stack = sticker.querySelector<HTMLCanvasElement>(".desk-sticker-layers");
		const id = sticker.dataset.stickerId;
		const layers = id && decals.get(id);

		if (!stack || !id || !layers) continue;

		let decoded: Promise<Part[]> | undefined;

		const reveal = async (): Promise<void> => {
			const visit = hoverTimer;

			try {
				if (!decoded) {
					const bounds = stack.dataset.layerBounds?.split(";") ?? [];

					decoded = Promise.all(layers.map((layer) => decodePart(id, layer, bounds)));
				}

				const ready = await decoded;

				const source = ready[0]?.image;

				if (
					!source ||
					visit !== hoverTimer ||
					activeStack !== stack ||
					!enabled.matches ||
					!canHover()
				)
					return;

				// Match the flat print's density before CSS applies the sticker tilt.
				const density =
					densities.find((value) => value >= window.devicePixelRatio) ?? fallbackDensity;

				resize(composite, source.naturalWidth, source.naturalHeight);
				resize(half, composite.width / 2, composite.height / 2);
				resize(
					stack,
					(composite.width * density) / fallbackDensity,
					(composite.height * density) / fallbackDensity,
				);
				parts = ready;
				hasTrail = parts.some((part) => part.child);
				hasSwing = hasTrail || parts.some((part) => part.layer.suspended);
				schedule();
			} catch {
				// A later visit can retry while the complete printed face stays visible.
				decoded = undefined;
			}
		};

		const leave = (): void => {
			if (activeStack !== stack || leaving) return;

			if (stack.hidden) {
				reset();

				return;
			}

			targetX = targetY = 0;
			leaving = true;
			schedule();
		};

		sticker.addEventListener(
			"pointermove",
			(event) => {
				if (!enabled.matches || event.pointerType === "touch" || event.buttons || !canHover())
					return;

				if (activeStack !== stack) {
					reset();
					activeStack = stack;
					// Decode extra artwork only when the pointer dwells on the sticker.
					hoverTimer = window.setTimeout(reveal, 180);
				}

				leaving = false;
				const nextX = (2 * event.offsetX) / sticker.clientWidth - 1;
				const nextY = (2 * event.offsetY) / sticker.clientHeight - 1;

				if (targetX === nextX && targetY === nextY) return;
				targetX = nextX;
				targetY = nextY;

				schedule();
			},
			options,
		);
		sticker.addEventListener("pointerleave", leave, options);
	}

	root.addEventListener("pointerdown", reset, options);
	root.addEventListener("keydown", reset, options);
	root.addEventListener("click", reset, options);
	enabled.addEventListener("change", reset, options);
	signal.addEventListener("abort", reset, { once: true });
}
