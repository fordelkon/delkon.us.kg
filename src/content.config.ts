import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

function removeDupsAndLowerCase(array: string[]) {
	return [...new Set(array.map((str) => str.toLowerCase()))];
}

const tagsSchema = z.array(z.string()).default([]).transform(removeDupsAndLowerCase);

const titleSchema = z.string().max(60);

const baseSchema = z.object({
	title: titleSchema,
});

const post = defineCollection({
	loader: glob({ base: "./content/posts", pattern: "**/*.{md,mdx}" }),
	schema: ({ image }) =>
		baseSchema.extend({
			description: z.string(),
			coverImage: z
				.object({
					alt: z.string(),
					src: image(),
				})
				.optional(),
			draft: z.boolean().default(false),
			ogImage: z.string().optional(),
			tags: tagsSchema,
			publishDate: z
				.string()
				.or(z.date())
				.transform((val) => new Date(val)),
			updatedDate: z
				.string()
				.optional()
				.transform((str) => (str ? new Date(str) : undefined)),
			pinned: z.boolean().default(false),
		}),
});

const note = defineCollection({
	loader: glob({ base: "./content/notes", pattern: "**/*.{md,mdx}" }),
	schema: baseSchema.extend({
		tags: tagsSchema,
		description: z.string().optional(),
		publishDate: z.iso
			.datetime({ offset: true }) // Ensures ISO 8601 format with offsets allowed (e.g. "2024-01-01T00:00:00Z" and "2024-01-01T00:00:00+02:00")
			.transform((val) => new Date(val)),
	}),
});

const tag = defineCollection({
	loader: glob({ base: "./content/tags", pattern: "**/*.{md,mdx}" }),
	schema: z.object({
		group: z.enum(["topic", "concept", "language"]).default("concept"),
		featured: z.number().int().nonnegative().optional(),
		title: titleSchema.optional(),
		description: z.string().optional(),
	}),
});

const series = defineCollection({
	loader: glob({ base: "./content/series", pattern: "*.md" }),
	schema: z.object({
		tags: tagsSchema,
		order: z
			.union([
				z.array(z.string()).transform((members) => ({ members, stages: [] })),
				z
					.array(z.object({ stage: titleSchema, members: z.array(z.string()).min(1) }))
					.transform((stages) => ({ members: stages.flatMap((stage) => stage.members), stages })),
			])
			.default({ members: [], stages: [] }),
		sections: z
			.array(z.object({ tag: z.string(), title: titleSchema, route: titleSchema.optional() }))
			.default([]),
		title: titleSchema.optional(),
		description: z.string().optional(),
	}),
});

export const collections = { post, note, tag, series };
