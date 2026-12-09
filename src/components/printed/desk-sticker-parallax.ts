async function decodeLayers(stack: HTMLElement): Promise<void> {
	const template = stack.querySelector("template");

	if (!template) return;

	const layers = document.importNode(template.content, true);
	await Promise.all(Array.from(layers.querySelectorAll("img"), (image) => image.decode()));
	template.replaceWith(layers);
}

export function bindStickerParallax(
	root: HTMLElement,
	signal: AbortSignal,
	canHover: () => boolean,
): void {
	const enabled = matchMedia(
		"(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)",
	);

	let activeStack: HTMLElement | undefined;
	let rotation = new DOMMatrixReadOnly();
	let frame = 0;
	let hoverTimer = 0;
	let x = 0;
	let y = 0;
	let targetX = 0;
	let targetY = 0;
	let swingX = 0;
	let hasSuspendedParts = false;
	let lastTime = 0;
	let leaving = false;

	function reset(): void {
		window.clearTimeout(hoverTimer);
		cancelAnimationFrame(frame);
		frame = 0;
		x = y = targetX = targetY = swingX = lastTime = 0;
		hasSuspendedParts = false;

		if (!activeStack) return;

		activeStack.hidden = true;
		activeStack.style.removeProperty("--look-x");
		activeStack.style.removeProperty("--look-y");
		activeStack.style.removeProperty("--swing-x");
		activeStack = undefined;
	}

	function paint(time: number): void {
		frame = 0;

		if (!activeStack || activeStack.hidden || !canHover()) return;

		const elapsed = lastTime ? time - lastTime : 16;
		const blend = 1 - Math.exp(-elapsed / 85);
		lastTime = time;
		x += (targetX - x) * blend;
		y += (targetY - y) * blend;

		activeStack.style.setProperty("--look-x", String(x));
		activeStack.style.setProperty("--look-y", String(y));

		let remaining = Math.max(Math.abs(targetX - x), Math.abs(targetY - y));

		if (hasSuspendedParts) {
			swingX += (targetX - swingX) * (1 - Math.exp(-elapsed / 150));
			activeStack.style.setProperty("--swing-x", String(swingX));
			remaining = Math.max(remaining, Math.abs(targetX - swingX));
		}

		if (remaining > 0.002) schedule();
		else if (leaving) reset();
		else lastTime = 0;
	}

	function schedule(): void {
		if (!frame && activeStack && !activeStack.hidden) frame = requestAnimationFrame(paint);
	}

	const options = { signal };

	for (const sticker of root.querySelectorAll<HTMLButtonElement>("button")) {
		const stack = sticker.querySelector<HTMLElement>(".desk-sticker-layers");

		if (!stack) continue;

		let decoded: Promise<void> | undefined;

		const reveal = async (): Promise<void> => {
			const visit = hoverTimer;

			try {
				decoded ??= decodeLayers(stack);
				await decoded;

				if (visit !== hoverTimer || activeStack !== stack || !enabled.matches || !canHover())
					return;
				hasSuspendedParts = stack.querySelector("[data-suspended]") !== null;
				stack.hidden = false;
				schedule();
			} catch {
				// A later visit can retry while the complete printed face stays visible.
				decoded = undefined;
			}
		};

		sticker.addEventListener(
			"pointermove",
			(event) => {
				if (!enabled.matches || event.pointerType === "touch" || event.buttons || !canHover())
					return;

				if (activeStack !== stack) {
					reset();
					activeStack = stack;
					rotation = new DOMMatrixReadOnly(getComputedStyle(sticker).transform);
					// Decode extra artwork only when the pointer dwells on the sticker.
					hoverTimer = window.setTimeout(reveal, 180);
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
				if (activeStack !== stack) return;

				if (stack.hidden) {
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
	root.addEventListener("click", reset, options);
	enabled.addEventListener("change", reset, options);
	signal.addEventListener("abort", reset, { once: true });
}
