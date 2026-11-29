import { createHash } from "node:crypto";
import type { MdastPluginDefinition } from "satteri";
import { renderDiagram } from "../utils/mermaid.ts";

const ATTRIBUTE_PATTERN = /(?:^|\s)([a-zA-Z0-9-]+)="([^"]*)"/g;
const FLOWCHART_HEADER_PATTERN = /^(\s*(?:flowchart|graph)\s+)(?:TB|TD|BT|RL|LR)\b/;
const VALID_DIRECTIONS = new Set(["TB", "TD", "BT", "RL", "LR"]);

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function parseMeta(meta: string | null | undefined): Map<string, string> {
	const attrs = new Map<string, string>();

	if (!meta) return attrs;

	for (const match of meta.matchAll(ATTRIBUTE_PATTERN)) {
		const key = match[1];
		const value = match[2];

		if (key !== undefined && value !== undefined) {
			attrs.set(key, value);
		}
	}

	return attrs;
}

export function satteriMermaidPlugin(): () => MdastPluginDefinition {
	return () => {
		let diagramIndex = 0;

		return {
			name: "cactus-mermaid",
			code(node, ctx) {
				if (node.lang !== "mermaid") return;

				const attrs = parseMeta(node.meta);
				const title = attrs.get("title")?.trim();
				const description = attrs.get("description")?.trim();

				if (!title || !description) {
					throw new Error('Mermaid diagrams require title="..." and description="..." metadata.');
				}

				if (ctx.data.astro) {
					ctx.data.astro.frontmatter.hasMermaid = true;
				}

				const id = createHash("sha256")
					.update(`${ctx.fileURL?.href ?? ""}:${diagramIndex++}:${node.value}`)
					.digest("hex")
					.slice(0, 16);

				const prefix = `mermaid-diagram-${id}`;
				const captionId = `${prefix}-caption`;
				const mobileDirection = attrs.get("mobile-direction")?.trim();

				if (
					mobileDirection &&
					(!VALID_DIRECTIONS.has(mobileDirection) || !FLOWCHART_HEADER_PATTERN.test(node.value))
				) {
					throw new Error(
						"Mermaid mobile-direction requires a flowchart and one of TB, TD, BT, RL, or LR.",
					);
				}

				const narrowSource = mobileDirection
					? node.value.replace(FLOWCHART_HEADER_PATTERN, `$1${mobileDirection}`)
					: node.value;

				const isResponsive = narrowSource !== node.value;
				const wideSvg = renderDiagram(node.value, prefix);
				let diagramMarkup = `<div class="mermaid-diagram">${wideSvg}</div>`;

				if (isResponsive) {
					const narrowSvg = renderDiagram(narrowSource, `${prefix}-narrow`);

					diagramMarkup = `<div class="mermaid-diagram prose-diagram-wide">${wideSvg}</div><div class="mermaid-diagram prose-diagram-narrow">${narrowSvg}</div>`;
				}

				const figureClasses = isResponsive
					? "not-prose prose-diagram prose-diagram-responsive"
					: "not-prose prose-diagram";

				const hintMarkup = isResponsive
					? ""
					: '<p class="prose-diagram-hint" aria-hidden="true" data-pagefind-ignore="all">左右滑动查看完整图示；键盘聚焦后可用方向键。</p>';

				const html = `<figure class="${figureClasses}">${hintMarkup}<div class="prose-diagram-viewport" tabindex="0" role="img" aria-label="${escapeHtml(title)}" aria-describedby="${captionId}" data-pagefind-ignore="all">${diagramMarkup}</div><figcaption id="${captionId}">${escapeHtml(description)}</figcaption></figure>`;

				return {
					type: "html",
					value: html,
				};
			},
		};
	};
}
