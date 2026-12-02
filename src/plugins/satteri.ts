import { z } from "astro/zod";
import { h } from "hastscript";
import type { Image, Nodes, Parents } from "mdast";
import { toString as mdastToString } from "mdast-util-to-string";
import getReadingTime from "reading-time";
import type { HastPluginDefinition, MdastPluginDefinition } from "satteri";

// HAST properties can contain numbers, booleans, or arrays; only nonempty strings are link values.
const linkValueSchema = z.string().min(1);

export function satteriAutolinkHeadingsPlugin(): HastPluginDefinition {
	return {
		name: "cactus-autolink-headings",
		element: {
			filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
			visit(node) {
				const parsedId = linkValueSchema.safeParse(node.properties?.id);

				if (!parsedId.success) return;
				const id = parsedId.data;

				return {
					...node,
					children: [
						{
							type: "element",
							tagName: "a",
							properties: { href: `#${id}`, className: ["not-prose"] },
							children: [...node.children],
						},
					],
				};
			},
		},
	};
}

export function satteriReadingTimePlugin(): () => MdastPluginDefinition {
	return () => {
		let done = false;

		return {
			name: "cactus-reading-time",
			text(node, ctx) {
				if (done) return;

				let root: Readonly<Nodes> = node;
				let parent: Readonly<Parents> | undefined = ctx.parent(root);

				while (parent) {
					root = parent;
					parent = ctx.parent(root);
				}

				done = true;
				const textOnPage = mdastToString(root);
				const readingTime = getReadingTime(textOnPage);
				const minutes = Math.max(1, Math.round(readingTime.minutes));

				const astro = ctx.data.astro;

				if (!astro) {
					throw new Error("Reading time requires Astro frontmatter context.");
				}

				astro.frontmatter.readingTime = `约 ${minutes} 分钟`;
			},
		};
	};
}

export function satteriPostLinksPlugin(): HastPluginDefinition {
	const destinations: string[] = [];

	return {
		name: "cactus-post-links",
		element: {
			filter: ["a"],
			visit(node, ctx) {
				const astro = ctx.data.astro;
				const href = linkValueSchema.safeParse(node.properties?.href);

				if (!astro || !href.success) return;

				destinations.push(href.data);
				astro.frontmatter.postLinkDestinations = destinations;

				// Keep the title marks clickable while decorating only the words between them.
				const [label] = node.children;

				if (
					!href.data.startsWith("/posts/") ||
					node.children.length !== 1 ||
					label?.type !== "text"
				)
					return;

				const title = /^《([^《》]+)》(.*)$/u.exec(label.value);

				if (!title) return;

				const [, name, suffix] = title;

				return {
					...node,
					properties: { ...node.properties, "data-quoted-title": true },
					children: [
						{ type: "text", value: "《" },
						h("span", name),
						{ type: "text", value: "》" },
						...(suffix ? [h("span", suffix)] : []),
					],
				};
			},
		},
	};
}

export function satteriUnwrapImagesPlugin(): MdastPluginDefinition {
	return {
		name: "cactus-unwrap-images",
		paragraph(node): Image | undefined {
			const child = node.children[0];

			if (node.children.length === 1 && child?.type === "image") {
				return child;
			}

			return;
		},
	};
}

export function satteriFootnoteLabelPlugin(): HastPluginDefinition {
	return {
		name: "cactus-footnote-label",
		element: {
			filter: ["h2"],
			visit(node, ctx) {
				if (node.properties?.id !== "footnote-label") return;
				ctx.setProperty(node, "className", [""]);
			},
		},
	};
}

export function satteriExternalLinksPlugin(): HastPluginDefinition {
	return {
		name: "cactus-external-links",
		element: {
			filter: ["a"],
			visit(node, ctx) {
				const parsedHref = linkValueSchema.safeParse(node.properties?.href);

				if (!parsedHref.success) return;
				const href = parsedHref.data;

				let url: URL;

				try {
					url = new URL(href);
				} catch {
					return; // relative path or fragment, not "external"
				}

				if (url.protocol !== "http:" && url.protocol !== "https:") return;

				ctx.setProperty(node, "rel", ["noreferrer", "noopener"]);
				ctx.setProperty(node, "target", "_blank");
			},
		},
	};
}
