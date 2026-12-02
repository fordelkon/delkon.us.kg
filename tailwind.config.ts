import type { Config } from "tailwindcss";

export default {
	plugins: [require("@tailwindcss/typography")],
	theme: {
		extend: {
			typography: () => ({
				DEFAULT: {
					css: {
						/* Serif headings with lining figures (printer receipt style) */
						"h1, h2, h3, h4, h5, h6": {
							fontFamily: "var(--font-serif)",
							fontVariantNumeric: "lining-nums",
						},
						"h1, h2": {
							letterSpacing: "0",
						},
						"h3, h4, h5, h6": {
							letterSpacing: "normal",
						},
						h1: {
							fontSize: "1.5rem",
							marginBottom: "1rem",
						},
						h2: {
							fontSize: "1.25rem",
							marginTop: "2.5rem",
							marginBottom: "0.875rem",
						},
						h3: {
							fontSize: "1.125rem",
							marginTop: "1.875rem",
							marginBottom: "0.625rem",
						},
						p: {
							marginTop: "1.25em",
							marginBottom: "1.25em",
							lineHeight: "1.8",
							fontVariantNumeric: "lining-nums",
							color: "var(--prose-ink)",
						},
						/* Prose anchor style (receipt link). Kept here because the
						   typography plugin re-emits its own default `a` rule
						   (font-weight 500, --tw-prose-links colour, bare underline)
						   into the utilities layer whenever this key is absent, and
						   utilities outrank any components-layer equivalent in
						   src/styles/components/receipt.css — so the receipt-link
						   look cannot be single-sourced from CSS alone. */
						a: {
							fontWeight: "400",
							color: "inherit",
							textDecoration: "underline",
							textUnderlineOffset: "2px",
							textDecorationThickness: "1px",
							textDecorationColor: "color-mix(in oklab, var(--color-printer-ink) 30%, transparent)",
							transition:
								"text-decoration-color 150ms, text-decoration-thickness 150ms, text-underline-offset 150ms",
							"&:hover": {
								"@media (hover: hover)": {
									textDecorationColor:
										"color-mix(in oklab, var(--color-printer-ink) 85%, transparent)",
									textDecorationThickness: "2px",
									textUnderlineOffset: "4px",
								},
							},
						},
						/* Internal cross-references: wavy accent underline, like a
						   hand-drawn pen squiggle on the paper — visually distinct
						   from the straight ink underline of external citations.
						   Selector excludes absolute http(s) and same-page anchors,
						   so every relative or root-relative href counts as internal. */
						'a:not([href^="http"]):not([href^="#"])': {
							textDecorationStyle: "wavy",
							textDecorationColor:
								"color-mix(in oklab, var(--color-printer-accent) 55%, transparent)",
							textUnderlineOffset: "0.16em",
							"&[data-quoted-title]": {
								textDecorationLine: "none",
								"& > span": {
									textDecoration: "inherit",
									textDecorationLine: "underline",
									textUnderlineOffset: "inherit",
								},
							},
							"&:hover": {
								"@media (hover: hover)": {
									textDecorationColor: "var(--color-printer-accent)",
									textDecorationThickness: "1px",
									textUnderlineOffset: "0.16em",
								},
							},
						},
						strong: {
							fontWeight: "700",
							color: "var(--color-printer-ink)",
							/* Highlighter band behind key text (shallow accent
							   strip). `box-decoration-break: clone` repeats the band
							   per line when a strong phrase wraps, instead of only
							   highlighting the last fragment. */
							backgroundImage: "linear-gradient(var(--prose-highlight), var(--prose-highlight))",
							backgroundRepeat: "no-repeat",
							backgroundSize: "100% 32%",
							backgroundPosition: "left bottom",
							borderRadius: "0.125em",
							boxDecorationBreak: "clone",
						},
						"strong:has(a), a strong": {
							backgroundImage: "none",
						},
						"ul, ol": {
							marginTop: "1.25rem",
							marginBottom: "1.25rem",
						},
						li: {
							marginTop: "0.375rem",
							marginBottom: "0.375rem",
							lineHeight: "1.8",
							fontVariantNumeric: "lining-nums",
							color: "var(--prose-ink)",
						},
						blockquote: {
							fontWeight: "400",
							fontStyle: "normal",
							quotes: "none",
							borderInlineStartWidth: "2px",
							borderColor: "color-mix(in oklab, var(--color-printer-ink) 20%, transparent)",
							color: "color-mix(in oklab, var(--color-printer-ink) 75%, transparent)",
							paddingTop: "0.25rem",
							paddingBottom: "0.25rem",
						},
						pre: {
							border: "1px solid var(--receipt-rule-subtle)",
							borderRadius: "0.125rem",
							backgroundColor: "color-mix(in oklab, var(--color-printer-ink) 3%, transparent)",
							paddingInline: "1rem",
							paddingBlock: "0.75rem",
						},
						/* Inline-code chip: a faint ink block with a hairline border,
						   echoing the receipt look of pre blocks and table rules.
						   Excludes code inside pre so Expressive Code blocks keep
						   their own background. */
						code: {
							fontWeight: "400",
							color: "inherit",
							"&:not(pre code)": {
								backgroundColor: "color-mix(in oklab, var(--color-printer-ink) 4.5%, transparent)",
								border: "1px solid color-mix(in oklab, var(--color-printer-ink) 9%, transparent)",
								borderRadius: "0.125rem",
								paddingInline: "0.35em",
								paddingBlock: "0.06em",
								fontSize: "0.84em",
							},
						},
						/* Removing the plugin's decorative backticks requires these
						   keys at the top level: nested "&::before" inside the code
						   key does not outrank the plugin's own code::before rule. */
						"code::before": {
							content: "none",
						},
						"code::after": {
							content: "none",
						},
						img: {
							marginTop: "1.5rem",
							marginBottom: "1.5rem",
							borderRadius: "0.125rem",
							border: "1px solid var(--receipt-rule-subtle)",
						},
						hr: {
							borderStyle: "dashed",
							borderColor: "var(--receipt-rule-subtle)",
						},
						kbd: {
							"&:where([data-theme='dark'], [data-theme='dark'] *)": {
								background: "var(--color-printer-ink)",
							},
						},
						sup: {
							marginInlineStart: "calc(var(--spacing) * 0.5)",
							a: {
								"&:after": {
									content: "']'",
								},
								"&:before": {
									content: "'['",
								},
								"&:hover": {
									"@media (hover: hover)": {
										color: "var(--color-printer-accent)",
									},
								},
							},
						},
						/* Table */
						table: {
							fontVariantNumeric: "tabular-nums lining-nums",
						},
						"table th, table td": {
							paddingBlock: "0.625em",
							verticalAlign: "top",
							/* Let the existing table scroller absorb overflow instead of
							   squeezing CJK comparison columns into one-character lines. */
							"@media (max-width: 639px)": {
								minWidth: "9rem",
							},
						},
						"table :is(th, td):first-child:not(:where(.algorithm-table *))": {
							"@media (min-width: 640px)": {
								minInlineSize: "6.5em",
								textWrap: "balance",
							},
						},
						"tbody td:first-child:not(:where(.algorithm-table *))": {
							fontWeight: "500",
						},
						".algorithm-table table :is(th, td)": {
							"@media (max-width: 639px)": {
								minWidth: "0",
								paddingInline: "0.25em",
							},
						},
						"table .katex": {
							display: "inline-block",
							whiteSpace: "nowrap",
						},
						"table:focus-visible": {
							outline: "2px solid var(--color-printer-accent)",
							outlineOffset: "2px",
						},
						"tbody tr": {
							borderBottomWidth: "0",
						},
						"tbody tr + tr": {
							borderTop: "1px dotted var(--receipt-rule-subtle)",
						},
						"tbody tr:hover": {
							"@media (hover: hover)": {
								backgroundColor: "color-mix(in oklab, var(--color-printer-ink) 3%, transparent)",
							},
						},
						tfoot: {
							borderTop:
								"1px dashed color-mix(in oklab, var(--color-printer-ink) 30%, transparent)",
						},
						thead: {
							borderBottomWidth: "none",
						},
						"thead th": {
							borderBottom:
								"1px dashed color-mix(in oklab, var(--color-printer-ink) 30%, transparent)",
							fontWeight: "700",
						},
						'th[align="center"], td[align="center"]': {
							"text-align": "center",
						},
						'th[align="right"], td[align="right"]': {
							"text-align": "right",
						},
						'th[align="left"], td[align="left"]': {
							"text-align": "left",
						},
						".expressive-code, .admonition, .github-card": {
							marginTop: "1.5rem",
							marginBottom: "1.5rem",
						},
					},
				},
				base: {
					css: {
						h1: {
							fontSize: "1.5rem",
							marginBottom: "1rem",
						},
						h2: {
							fontSize: "1.25rem",
							marginTop: "2.5rem",
							marginBottom: "0.875rem",
						},
						h3: {
							fontSize: "1.125rem",
							marginTop: "1.875rem",
							marginBottom: "0.625rem",
						},
						p: {
							lineHeight: "1.8",
						},
						li: {
							marginTop: "0.375rem",
							marginBottom: "0.375rem",
							lineHeight: "1.8",
						},
						pre: {
							borderRadius: "0.125rem",
						},
						img: {
							marginTop: "1.5rem",
							marginBottom: "1.5rem",
						},
					},
				},
				sm: {
					css: {
						h1: {
							fontSize: "1.375rem",
							marginBottom: "0.875rem",
						},
						h2: {
							fontSize: "1.125rem",
							marginTop: "2rem",
							marginBottom: "0.75rem",
						},
						h3: {
							fontSize: "1rem",
							marginTop: "1.5rem",
							marginBottom: "0.5rem",
						},
						p: {
							lineHeight: "1.8",
						},
						li: {
							marginTop: "0.375rem",
							marginBottom: "0.375rem",
							lineHeight: "1.8",
						},
						pre: {
							borderRadius: "0.125rem",
						},
						img: {
							marginTop: "1.5rem",
							marginBottom: "1.5rem",
						},
					},
				},
			}),
		},
	},
} satisfies Config;
