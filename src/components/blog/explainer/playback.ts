const frameDuration = 3000;

class ExplainerElement extends HTMLElement {
	#events: AbortController | undefined;

	connectedCallback() {
		this.#events?.abort();
		this.#events = new AbortController();
		const { signal } = this.#events;
		const controls = this.querySelector<HTMLElement>(".explainer-controls");
		const previous = this.querySelector<HTMLButtonElement>("[data-previous]");
		const next = this.querySelector<HTMLButtonElement>("[data-next]");
		const play = this.querySelector<HTMLButtonElement>("[data-play]");
		const restart = this.querySelector<HTMLButtonElement>("[data-restart]");
		const status = this.querySelector<HTMLElement>('[role="status"]');
		const position = this.querySelector<HTMLElement>("[data-position]");
		const currentNote = this.querySelector<HTMLElement>("[data-current-note]");
		const choices = this.querySelector<HTMLFieldSetElement>("[data-choices]");
		const setting = this.querySelector<HTMLOutputElement>("[data-setting]");
		const seek = this.querySelector<HTMLInputElement>("[data-seek]");
		const reading = this.querySelector<HTMLOutputElement>("[data-reading]");
		const frames = Array.from(this.querySelectorAll<HTMLElement>(".step-explainer-frame"));

		if (!controls || !status || !currentNote || frames.length < 2) return;

		const steps = Number(this.dataset.steps);
		const last = steps - 1;
		let activeFrame = frames.find((frame) => !frame.inert);
		let option = 0;
		let index = 0;
		let playing = false;
		let visible = false;
		let timer: number | undefined;

		const render = () => {
			status.setAttribute("aria-live", playing ? "off" : "polite");
			const current = frames[option * steps + index];

			if (current && current !== activeFrame) {
				if (activeFrame) {
					activeFrame.inert = true;
					activeFrame.setAttribute("aria-hidden", "true");
				}

				current.inert = false;
				current.removeAttribute("aria-hidden");
				activeFrame = current;
			}

			previous?.setAttribute("aria-disabled", String(index === 0));
			next?.setAttribute("aria-disabled", String(index === last));

			if (play) {
				play.textContent = playing ? "暂停" : index === last ? "重播" : index > 0 ? "继续" : "播放";
			}

			if (restart) {
				const atEndpoint = index === 0 || index === last;

				if (atEndpoint && document.activeElement === restart) play?.focus();
				restart.hidden = atEndpoint;
			}

			if (position) position.textContent = `${index + 1} / ${steps}`;
			currentNote.textContent = current?.querySelector(".explainer-note")?.textContent ?? "";

			if (setting) {
				setting.value = current?.dataset.condition ?? "";
				choices?.querySelector("[type=range]")?.setAttribute("aria-valuetext", setting.value);
			}

			if (seek && reading) {
				seek.value = String(index);
				reading.value = current?.dataset.readout ?? "";
				seek.setAttribute("aria-valuetext", reading.value);
			}
		};

		const schedule = () => {
			window.clearTimeout(timer);

			if (!playing || !visible || document.hidden) return;

			timer = window.setTimeout(() => {
				index++;
				playing = index < last;
				render();
				schedule();
			}, frameDuration);
		};

		const show = (target: number) => {
			if (target < 0 || target > last) return;

			playing = false;
			index = target;
			render();
			schedule();
		};

		choices?.addEventListener(
			"input",
			(event) => {
				if (!(event.target instanceof HTMLInputElement)) return;
				option = Number(event.target.value);
				show(index);
			},
			{ signal },
		);
		seek?.addEventListener("input", () => show(seek.valueAsNumber), { signal });
		previous?.addEventListener("click", () => show(index - 1), { signal });
		next?.addEventListener("click", () => show(index + 1), { signal });

		const togglePlayback = (fromStart: boolean) => {
			if (fromStart || index === last) index = 0;
			playing = fromStart || !playing;
			render();
			schedule();
		};

		restart?.addEventListener("click", () => togglePlayback(true), { signal });
		play?.addEventListener("click", () => togglePlayback(false), { signal });

		controls.addEventListener(
			"keydown",
			(event) => {
				if (
					event.target instanceof HTMLInputElement ||
					event.altKey ||
					event.ctrlKey ||
					event.metaKey ||
					event.shiftKey
				)
					return;

				if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;

				event.preventDefault();
				show(event.key === "ArrowLeft" ? index - 1 : index + 1);
			},
			{ signal },
		);

		// Suspend the clock while the printer housing or another tab hides the figure.
		const header = document.getElementById("main-header")?.getBoundingClientRect().bottom ?? 0;
		const inset = Math.min(Math.max(header, 0), window.innerHeight / 2);

		const observer = new IntersectionObserver(
			([entry]) => {
				visible = Boolean(entry?.isIntersecting);
				schedule();
			},
			{ rootMargin: `-${inset}px 0px 0px 0px` },
		);

		observer.observe(this);
		signal.addEventListener(
			"abort",
			() => {
				observer.disconnect();
				window.clearTimeout(timer);
			},
			{ once: true },
		);

		document.addEventListener("visibilitychange", schedule, { signal });
		window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener(
			"change",
			(event) => {
				if (event.matches && playing) show(index);
			},
			{ signal },
		);
		render();

		if (choices) choices.hidden = false;
		controls.hidden = false;
	}

	disconnectedCallback() {
		this.#events?.abort();
	}
}

if (!customElements.get("step-explainer"))
	customElements.define("step-explainer", ExplainerElement);

export {};
