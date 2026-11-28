import type { CollectionEntry } from "astro:content";
import { toString as mdastToString } from "mdast-util-to-string";
import { type MdastNode, markdownToMdast, mdxToMdast } from "satteri";

function containsMdx(node: MdastNode): boolean {
	return node.type.startsWith("mdx") || ("children" in node && node.children.some(containsMdx));
}

export function getNoteSummary(note: CollectionEntry<"note">): string {
	const description = note.data.description?.trim();

	if (description || !note.body) return description ?? "";

	const parse = note.filePath?.endsWith(".mdx") ? mdxToMdast : markdownToMdast;
	const tree = parse(note.body, { features: { directive: true, math: true } });

	if (tree.type === "root") {
		for (const block of tree.children) {
			if (block.type !== "paragraph" || containsMdx(block)) continue;
			const text = mdastToString(block, { includeHtml: false, includeImageAlt: false }).trim();

			if (text) return text;
		}
	}

	return "";
}
