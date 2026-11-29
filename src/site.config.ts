import type { AstroExpressiveCodeOptions } from "astro-expressive-code";
import type { SiteConfig } from "@/types";

export const siteConfig: SiteConfig = {
	// ! Please remember to replace the following site property with your own domain, used in astro.config.ts
	url: "https://delkon.us.kg/",
	/*
		- Used to construct the meta title property found in src/components/BaseHead.astro L:11
		- The webmanifest name found in astro.config.ts L:42
		- The link value found in src/components/printed/PrinterHousing.astro (header logo link)
		- In the footer found in src/components/layout/Footer.astro L:12
	*/
	title: "Delkon's Blog",
	// Used as both a meta property (src/components/BaseHead.astro L:31 + L:49) & the generated satori png (src/pages/og-image/[...slug].png.ts)
	author: "Delkon",
	// Used as the default description meta property and webmanifest description
	description: "Delkon 的个人博客",
	// HTML lang property, found in src/layouts/Base.astro L:30 & astro.config.ts L:54
	lang: "zh-CN",
	// Meta property, found in src/components/BaseHead.astro L:57
	ogLocale: "zh_CN",
	// Determines whether to show the logo in the templates header
	showLogo: true,
	// Default numeric receipt date options consumed by src/utils/date.ts.
	date: {
		options: {
			day: "2-digit",
			month: "2-digit",
			year: "numeric",
		},
	},
};

// Used to generate links in both the Header & Footer.
export const menuLinks: { path: string; title: string }[] = [
	{
		path: "/",
		title: "Home",
	},
	{
		path: "/about/",
		title: "About",
	},
	{
		path: "/series/",
		title: "Blog",
	},
	{
		path: "/notes/",
		title: "Notes",
	},
];

// https://expressive-code.com/reference/configuration/
export const expressiveCodeOptions: AstroExpressiveCodeOptions = {
	styleOverrides: {
		borderRadius: "2px",
		borderWidth: "1px",
		codeBackground: ({ theme }) => (theme.type === "dark" ? "#262521" : "#f3f0e7"),
		borderColor: ({ theme }) => (theme.type === "dark" ? "#3f3d37" : "#dfd9cc"),
		codeFontFamily:
			'"JetBrains Mono", "SF Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
		codeFontSize: "0.875rem",
		codeLineHeight: "1.7142857rem",
		codePaddingInline: "1.125rem",
		uiFontFamily:
			'"JetBrains Mono", "PingFang SC", "Noto Sans Mono CJK SC", ui-monospace, monospace',
		uiLineHeight: "inherit",
		frames: {
			frameBoxShadowCssValue: "none",
			editorActiveTabBackground: ({ theme }) => (theme.type === "dark" ? "#262521" : "#f3f0e7"),
			editorActiveTabIndicatorBottomColor: ({ theme }) =>
				theme.type === "dark" ? "#efa479" : "#ff6b35",
			editorTabBarBackground: ({ theme }) => (theme.type === "dark" ? "#1f1e1b" : "#ebe7dc"),
			editorTabBarBorderBottomColor: ({ theme }) => (theme.type === "dark" ? "#3f3d37" : "#dfd9cc"),
			terminalBackground: ({ theme }) => (theme.type === "dark" ? "#262521" : "#f3f0e7"),
			terminalTitlebarBackground: ({ theme }) => (theme.type === "dark" ? "#1f1e1b" : "#ebe7dc"),
			terminalTitlebarBorderBottomColor: ({ theme }) =>
				theme.type === "dark" ? "#3f3d37" : "#dfd9cc",
		},
	},
	themeCssSelector(theme, { styleVariants }) {
		// If one dark and one light theme are available
		// generate theme CSS selectors compatible with cactus-theme dark mode switch
		if (styleVariants.length >= 2) {
			const baseTheme = styleVariants[0]?.theme;
			const altTheme = styleVariants.find((v) => v.theme.type !== baseTheme?.type)?.theme;

			if (theme === baseTheme || theme === altTheme) return `[data-theme='${theme.type}']`;
		}

		// return default selector
		return `[data-theme="${theme.name}"]`;
	},
	// One dark, one light theme => https://expressive-code.com/guides/themes/#available-themes
	themes: ["vitesse-light", "vitesse-dark"],
	useThemedScrollbars: false,
};
