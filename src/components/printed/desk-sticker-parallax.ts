import type { Texture } from "vgpu";
import type { StickerRenderer } from "./sticker-peel-gpu";

export function bindStickerParallax(
	root: HTMLElement,
	signal: AbortSignal,
	canvas: HTMLCanvasElement,
	getRenderer: () => Promise<StickerRenderer | undefined>,
	canHover: () => boolean,
): () => void {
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

		button?.style.removeProperty("--sticker-view");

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

			if (button !== sticker || leaving || signal.aborted || !canHover()) return;
			loaded = { renderer, artwork, relief };
			schedule();
		} catch {
			// Leave the printed face visible if either texture cannot be decoded.
		}
	}

	function paint(time: number): void {
		frame = 0;

		if (!button || !canHover()) return;

		const blend = 1 - Math.exp(-(lastTime ? time - lastTime : 16) / 45);
		lastTime = time;
		x += (targetX - x) * blend;
		y += (targetY - y) * blend;
		// Tilt only the print. Keep the hit target and peel coordinates on the desk.
		button.style.setProperty(
			"--sticker-view",
			`perspective(240px) rotateX(${-y * 7}deg) rotateY(${x * 9}deg)`,
		);

		if (loaded) {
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
				canvas.remove();
				loaded = undefined;
			}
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

				const entered = button !== sticker || leaving;

				if (button !== sticker) {
					reset();
					button = sticker;
					rotation = new DOMMatrixReadOnly(getComputedStyle(sticker).transform);
				}

				if (entered && !loaded && navigator.gpu) {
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

				schedule();
			},
			options,
		);
		sticker.addEventListener(
			"pointerleave",
			() => {
				if (button !== sticker) return;

				window.clearTimeout(hoverTimer);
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

	return () => {
		loaded = undefined;
	};
}
