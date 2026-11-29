import type { Properties } from "hastscript";
import type { Nodes, PhrasingContent, RootContent } from "mdast";
import { directiveToMarkdown } from "mdast-util-directive";
import { toMarkdown } from "mdast-util-to-markdown";
import type { MdastPluginDefinition } from "satteri";
import { h } from "../utils/remark";

const ADMONITION_TYPES = new Set(["note", "tip", "important", "caution", "warning"]);

function serializeDirective(node: Readonly<Nodes>): string {
	// SAFETY: toMarkdown only reads the AST and does not mutate the supplied directive node.
	return toMarkdown(node as Nodes, { extensions: [directiveToMarkdown()] }).trimEnd();
}

export function satteriAdmonitionsPlugin(): MdastPluginDefinition {
	return {
		name: "cactus-admonitions",
		containerDirective(node, ctx) {
			if (node.data !== undefined) return;

			if (!ADMONITION_TYPES.has(node.name)) {
				return {
					type: "paragraph",
					children: [{ type: "text", value: serializeDirective(node) }],
				};
			}

			if (ctx.data.astro) {
				ctx.data.astro.frontmatter.hasAdmonition = true;
			}

			const firstChild = node.children[0];

			const hasCustomTitle =
				firstChild?.type === "paragraph" &&
				firstChild.data?.directiveLabel === true &&
				firstChild.children.length > 0;

			const titleChildren: PhrasingContent[] = hasCustomTitle
				? firstChild.children
				: [{ type: "text", value: node.name.toUpperCase() }];

			const bodyChildren: RootContent[] = hasCustomTitle ? node.children.slice(1) : node.children;

			const attrs: Properties = {
				class: "admonition",
				"data-admonition-type": node.name,
			};

			if (hasCustomTitle) {
				attrs["data-custom-title"] = "";
			}

			return h("aside", attrs, [
				h("p", { class: "admonition-title" }, titleChildren),
				h("div", { class: "admonition-content" }, bodyChildren),
			]);
		},
		leafDirective(node) {
			if (node.data !== undefined) return;

			return {
				type: "paragraph",
				children: [{ type: "text", value: serializeDirective(node) }],
			};
		},
		textDirective(node) {
			if (node.data !== undefined) return;

			return {
				type: "text",
				value: serializeDirective(node),
			};
		},
	};
}
