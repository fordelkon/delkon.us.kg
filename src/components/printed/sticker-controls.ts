type BindControls = (root: HTMLElement) => (() => void) | undefined;

// The static artwork remains visible even when the optional controls cannot load.
export function defineStickerControls(
	name: string,
	query: string,
	load: () => Promise<BindControls>,
): void {
	if (customElements.get(name)) return;

	class StickerControls extends HTMLElement {
		private visible = matchMedia(query);
		private unbind: (() => void) | undefined;

		private sync = async () => {
			if (!this.visible.matches) {
				this.disable();

				return;
			}

			try {
				const bind = await load();

				if (this.isConnected && this.visible.matches) this.unbind ??= bind(this);
			} catch {
				// Keep the buttons decorative and out of the tab order.
			}
		};

		private disable() {
			this.unbind?.();
			this.unbind = undefined;
		}

		connectedCallback() {
			this.visible.addEventListener("change", this.sync);
			void this.sync();
		}

		disconnectedCallback() {
			this.visible.removeEventListener("change", this.sync);
			this.disable();
		}
	}

	customElements.define(name, StickerControls);
}
