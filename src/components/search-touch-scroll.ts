export function containSearchTouch(dialog: HTMLDialogElement): void {
	const listeners = new AbortController();
	const options = { capture: true, signal: listeners.signal };
	let previousY = 0;

	document.addEventListener(
		"touchstart",
		(event) => {
			// A page swap or a Pagefind rerender can detach the dialog without a close event.
			if (!dialog.matches(":modal")) {
				listeners.abort();

				return;
			}

			previousY = event.touches.item(0)?.clientY ?? 0;
		},
		{ ...options, passive: true },
	);

	// Install before the first touch so the browser can still cancel the gesture.
	document.addEventListener(
		"touchmove",
		(event) => {
			const touch = event.touches.item(0);

			if (!touch || !event.cancelable || event.touches.length !== 1) return;

			const y = touch.clientY;
			const delta = y - previousY;
			previousY = y;

			if (!delta || !(event.target instanceof Element)) return;

			const results = event.target.closest<HTMLElement>(".pf-modal-body");

			if (results) {
				const { scrollTop, scrollHeight, clientHeight } = results;
				const canScroll = delta < 0 ? scrollTop < scrollHeight - clientHeight - 1 : scrollTop > 0;

				if (canScroll) return;
			}

			event.preventDefault();
		},
		{ ...options, passive: false },
	);

	dialog.addEventListener("close", () => listeners.abort(), { once: true });
}
