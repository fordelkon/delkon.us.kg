import type { CollectionEntry } from "astro:content";
import { toString as mdastToString } from "mdast-util-to-string";
import { type MdastNode, markdownToMdast, mdxToMdast } from "satteri";

function containsMdx(node: MdastNode): boolean {
	return node.type.startsWith("mdx") || ("children" in node && node.children.some(containsMdx));
}

function hasRichContent(node: MdastNode): boolean {
	if (["text", "inlineCode", "break"].includes(node.type)) return false;

	if (["paragraph", "emphasis", "strong", "delete"].includes(node.type) && "children" in node) {
		return node.children.some(hasRichContent);
	}

	return true;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function getNoteSummary(note: CollectionEntry<"note">) {
	const description = note.data.description?.trim();

	const parse = note.filePath?.endsWith(".mdx") ? mdxToMdast : markdownToMdast;
	const tree = parse(note.body ?? "", { features: { directive: true, math: true } });

	const blocks = tree.type === "root" ? tree.children : [];
	let paragraph = "";

	for (const block of blocks) {
		if (block.type !== "paragraph" || containsMdx(block)) continue;
		paragraph = mdastToString(block, { includeHtml: false, includeImageAlt: false }).trim();

		if (paragraph) break;
	}

	const text = description || paragraph;
	let length = 0;

	for (const { index } of graphemes.segment(text)) {
		if (length === 150)
			return { text: `${text.slice(0, index).trimEnd()}…`, hasMore: blocks.length > 0 };
		length++;
	}

	return {
		text,
		hasMore:
			blocks.length > 0 && (blocks.length > 1 || blocks.some(hasRichContent) || text !== paragraph),
	};
}
