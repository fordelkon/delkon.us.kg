import type { Texture } from "vgpu";
import type { StickerRenderer } from "./sticker-peel-gpu";

export function bindStickerParallax(
	root: HTMLElement,
	signal: AbortSignal,
	canvas: HTMLCanvasElement,
	getRenderer: () => Promise<StickerRenderer | undefined>,
	canHover: () => boolean,
): void {
	const enabled = matchMedia(
		"(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)",
	);

	let button: HTMLButtonElement | undefined;
	let rotation = new DOMMatrixReadOnly();
	let frame = 0;
	let hoverTimer = 0;
	let x = 0;
	let y = 0;
	let targetX = 0;
	let targetY = 0;
	let lastTime = 0;
	let leaving = false;
	let loaded: { renderer: StickerRenderer; artwork: Texture; relief: Texture } | undefined;

	function reset(): void {
		window.clearTimeout(hoverTimer);
		cancelAnimationFrame(frame);
		frame = 0;
		x = y = targetX = targetY = lastTime = 0;

		if (button && canvas.parentElement === button) canvas.remove();
		loaded = undefined;
		button = undefined;
	}

	async function load(sticker: HTMLButtonElement): Promise<void> {
		const srcset = sticker.dataset.stickerSrcset;
		const renderer = await getRenderer();

		if (!renderer || !srcset || button !== sticker) return;

		try {
			const [artwork, relief] = await renderer.loadHover(
				srcset,
				`/stickers/${sticker.dataset.stickerId}-depth.svg`,
			);

			if (button !== sticker || signal.aborted || !canHover()) return;
			loaded = { renderer, artwork, relief };
			schedule();
		} catch {
			// Leave the printed face visible if either texture cannot be decoded.
		}
	}

	function paint(time: number): void {
		frame = 0;

		if (!button || !loaded || !canHover()) return;

		const blend = 1 - Math.exp(-(lastTime ? time - lastTime : 16) / 45);
		lastTime = time;
		x += (targetX - x) * blend;
		y += (targetY - y) * blend;

		try {
			loaded.renderer.hover(
				loaded.artwork,
				loaded.relief,
				[button.offsetWidth, button.offsetHeight],
				[x, y],
			);

			if (canvas.parentElement !== button) {
				canvas.removeAttribute("style");
				button.append(canvas);
			}
		} catch {
			reset();

			return;
		}

		if (Math.max(Math.abs(targetX - x), Math.abs(targetY - y)) > 0.002) schedule();
		else if (leaving) reset();
		else lastTime = 0;
	}

	function schedule(): void {
		if (!frame) frame = requestAnimationFrame(paint);
	}

	const options = { signal };

	for (const sticker of root.querySelectorAll<HTMLButtonElement>("button")) {
		sticker.addEventListener(
			"pointermove",
			(event) => {
				if (!enabled.matches || event.pointerType === "touch" || event.buttons || !canHover())
					return;

				if (button !== sticker) {
					reset();
					button = sticker;
					rotation = new DOMMatrixReadOnly(getComputedStyle(sticker).transform);
					// A pointer crossing the desk shouldn't start the GPU and decode two textures.
					hoverTimer = window.setTimeout(() => void load(sticker), 180);
				}

				leaving = false;
				const rect = sticker.getBoundingClientRect();
				const dx = event.clientX - rect.left - rect.width / 2;
				const dy = event.clientY - rect.top - rect.height / 2;
				const localX = rotation.a * dx + rotation.b * dy;
				const localY = rotation.c * dx + rotation.d * dy;

				const nextX = Math.max(-1, Math.min(1, (2 * localX) / sticker.clientWidth));
				const nextY = Math.max(-1, Math.min(1, (2 * localY) / sticker.clientHeight));

				if (targetX === nextX && targetY === nextY) return;
				targetX = nextX;
				targetY = nextY;

				if (loaded) schedule();
			},
			options,
		);
		sticker.addEventListener(
			"pointerleave",
			() => {
				if (button !== sticker) return;

				if (!loaded) {
					reset();

					return;
				}

				targetX = targetY = 0;
				leaving = true;
				schedule();
			},
			options,
		);
	}

	root.addEventListener("pointerdown", reset, options);
	root.addEventListener("keydown", reset, options);
	enabled.addEventListener("change", reset, options);
	signal.addEventListener("abort", reset, { once: true });
}
