import { getInstanceManager, type PagefindInput, type PagefindModal } from "@pagefind/component-ui";
import { containSearchTouch } from "./search-touch-scroll";

function trackSearchViewport(dialog: HTMLDialogElement): void {
	const viewport = window.visualViewport;

	if (!viewport) return;

	const listeners = new AbortController();
	const { signal } = listeners;
	let frame = 0;

	const fit = () => {
		frame = 0;

		if (!dialog.matches(":modal")) {
			listeners.abort();

			return;
		}

		// A software keyboard can shrink and pan the viewport in the same frame.
		const { offsetTop, offsetLeft, width, height } = viewport;
		dialog.style.setProperty("--search-view-top", `${offsetTop}px`);
		dialog.style.setProperty("--search-view-center", `${offsetLeft + width / 2}px`);
		dialog.style.setProperty("--search-view-width", `${width}px`);
		dialog.style.setProperty("--search-view-height", `${height}px`);
	};

	const schedule = () => {
		if (!frame) frame = requestAnimationFrame(fit);
	};

	viewport.addEventListener("resize", schedule, { signal });
	viewport.addEventListener("scroll", schedule, { signal });
	dialog.addEventListener("focusin", schedule, { signal });
	dialog.addEventListener(
		"close",
		() => {
			listeners.abort();
			cancelAnimationFrame(frame);
		},
		{ once: true },
	);
	schedule();
}

export function openSearch(button: HTMLButtonElement, touch: boolean) {
	const modal = document.querySelector<PagefindModal>("pagefind-modal");
	const dialog = modal?.dialogEl;

	if (!modal || !dialog || dialog.open) return;

	const pageY = window.scrollY;
	const pageUrl = location.href;

	// The dialog restores the active element on close, including a trigger focused by a tap.
	if (touch) {
		button.blur();
	} else {
		button.focus({ preventScroll: true });
	}

	const header = touch ? dialog.querySelector<HTMLElement>(".pf-modal-header") : null;
	const input = dialog.querySelector<PagefindInput>("pagefind-input");

	if (input) input.debounce = 180;

	// Give showModal() a non-editable first target; Pagefind also focuses the input next frame.
	if (header) header.tabIndex = -1;

	if (touch && input) input.inert = true;
	containSearchTouch(dialog);
	modal.open();

	if (touch && input) {
		requestAnimationFrame(() => {
			input.inert = false;
		});
	}

	trackSearchViewport(dialog);

	button.setAttribute("aria-controls", dialog.id);
	button.setAttribute("aria-expanded", "true");
	dialog.addEventListener(
		"close",
		() => {
			header?.removeAttribute("tabindex");
			button.setAttribute("aria-expanded", "false");

			// Safari can shift the document when the user taps the input to raise the keyboard.
			if (touch && button.isConnected && location.href === pageUrl) {
				window.scrollTo({ top: pageY, behavior: "instant" });
			}
		},
		{ once: true },
	);
}

export function releaseSearch() {
	// Release the old page’s search components before the new ones register.
	document.querySelector<PagefindModal>("pagefind-modal")?.close();
	getInstanceManager().removeInstance("site-search");
}
