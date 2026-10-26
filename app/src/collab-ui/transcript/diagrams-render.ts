/*
 * Desktop-only. Lazy half of transcript diagrams (loaded by `diagrams.ts` through `import()` on the first
 * ```mermaid / ```svg fence): the hardened SVG sanitizer, official mermaid's parser as the syntax gate, and the
 * two Mermaid renderers. Both libraries are themselves dynamic imports so beautiful-mermaid (+ ELK) and official
 * mermaid stay in separate chunks.
 */
import type * as BeautifulMermaid from "beautiful-mermaid";
import DOMPurify from "dompurify";
import type { Mermaid, MermaidConfig } from "mermaid";

/** Dedicated DOMPurify instance so these hooks never leak into other sanitize() callers. */
const purify = DOMPurify(window);

const IMPORT_RULE = /@import\s+(?:url\((?:'[^']*'|"[^"]*"|[^)]*)\)|'[^']*'|"[^"]*")[^;]*;?/gi;
/** `url(…)` with its argument double-quoted, single-quoted or bare (also unterminated at the end: CSS accepts that). */
const URL_FN = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*?))\s*(?:\)|$)/gi;

/** The id of a same-document `url(#id)` argument; null for anything else (fail-safe: escapes, quotes, schemes). */
function urlFragment(dq: string | undefined, sq: string | undefined, bare: string | undefined): string | null {
	const arg = (dq ?? sq ?? bare ?? "").trim();
	return arg.startsWith("#") ? arg.slice(1) : null;
}

/** Drop `@import` and every non-fragment `url(...)` (becomes `none`); only same-document `#id` refs survive. */
function stripExternalUrls(css: string): string {
	return css
		.replace(IMPORT_RULE, "")
		.replace(URL_FN, (m, dq?: string, sq?: string, bare?: string) => (urlFragment(dq, sq, bare) === null ? "none" : m));
}

/**
 * Values that can fetch without a literal `url(`: CSS escapes (`u\72l(…)` is `url(…)`, also inside custom
 * properties) and `image-set("…")` strings. Their attribute or declaration is dropped whole.
 */
const HIDDEN_FETCH = /\\[\s\S]*\(|\([\s\S]*\\|image-set\(/i;

/** Inline-style and `<style>` declarations: drop hidden fetches, strip external url(), remap fragment ids. */
function cleanDeclarations(style: CSSStyleDeclaration, remap: (value: string) => string): void {
	for (const name of Array.from(style)) {
		const value = style.getPropertyValue(name);
		if (HIDDEN_FETCH.test(value)) {
			style.removeProperty(name);
			continue;
		}
		if (!/url\(/i.test(value)) continue;
		const next = remap(stripExternalUrls(value));
		if (next !== value) style.setProperty(name, next, style.getPropertyPriority(name));
		// A list the property rejects with `none` in it (cursor: url(…), auto) keeps the old value: drop it.
		const kept = style.getPropertyValue(name);
		if (stripExternalUrls(kept) !== kept) style.removeProperty(name);
	}
}

/** Every declaration block under `rules`: style rules, nested rules and declarations, keyframes. */
function eachDeclarationBlock(rules: CSSRuleList, visit: (style: CSSStyleDeclaration) => void): void {
	for (const rule of rules) {
		if ("style" in rule) visit((rule as CSSStyleRule).style);
		if ("cssRules" in rule) eachDeclarationBlock((rule as CSSGroupingRule).cssRules, visit);
	}
}

purify.addHook("uponSanitizeElement", (node, data) => {
	if (data.tagName === "style" && node.textContent) node.textContent = stripExternalUrls(node.textContent);
});
purify.addHook("afterSanitizeAttributes", node => {
	// <a>/<image>/<pattern>… may only point inside the SVG; external, data: and javascript: refs are dropped.
	for (const name of ["href", "xlink:href"]) {
		const value = node.getAttribute(name);
		if (value !== null && !value.trim().startsWith("#")) node.removeAttribute(name);
	}
	for (const attr of Array.from(node.attributes)) {
		if (HIDDEN_FETCH.test(attr.value)) {
			node.removeAttribute(attr.name);
		} else if (/url\(/i.test(attr.value)) {
			const cleaned = stripExternalUrls(attr.value);
			if (cleaned !== attr.value) node.setAttribute(attr.name, cleaned);
		}
	}
});

const SVG_CONFIG = {
	USE_PROFILES: { svg: true, svgFilters: true },
	RETURN_DOM_FRAGMENT: true,
} as const;

const SVG_NS = "http://www.w3.org/2000/svg";

/** Below this many px a wide diagram stops shrinking with the column and the figure scrolls instead. */
const MIN_SHRINK_WIDTH = 480;

/**
 * Sanitize SVG markup into a detached `<svg>` for a figure carrying `data-dg="<scopeId>"`: DOMPurify SVG
 * profile + hooks above, ids prefixed with `scopeId` (several diagrams share one document), and every
 * `<style>` re-serialized through the CSS parser inside `@scope ([data-dg=…])` so bare `text {}` / `svg {}`
 * rules cannot leak into the app. Returns null when the top-level element is not an `<svg>`.
 */
export function sanitizeSvg(markup: string, scopeId: string): SVGSVGElement | null {
	const frag = purify.sanitize(markup, SVG_CONFIG) as unknown as DocumentFragment;
	const svg = frag.firstElementChild;
	if (!(svg instanceof SVGSVGElement) || svg.namespaceURI !== SVG_NS) return null;

	// viewBox-only SVGs would stretch to the column: give them their intrinsic size (CSS max-width shrinks it).
	// Fixed-size SVGs without a viewBox would be clipped when shrunk: give them one.
	const box = svg.viewBox.baseVal;
	const px = (attr: string): number | null => {
		const value = svg.getAttribute(attr);
		return value !== null && /^\s*\d+(?:\.\d+)?(?:px)?\s*$/.test(value) ? Number.parseFloat(value) : null;
	};
	const width = px("width");
	const height = px("height");
	if (box && box.width > 0) {
		if (!svg.hasAttribute("width")) {
			svg.setAttribute("width", String(box.width));
			svg.setAttribute("height", String(box.height));
		}
	} else if (width && height) {
		svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
	}
	const intrinsic = width ?? (box && box.width > 0 ? box.width : 0);
	if (intrinsic > 0) svg.style.setProperty("--dg-min", `${Math.min(intrinsic, MIN_SHRINK_WIDTH)}px`);

	const ids = new Map<string, string>();
	for (const el of svg.querySelectorAll("[id]")) {
		const next = `${scopeId}-${el.id}`;
		ids.set(el.id, next);
		el.id = next;
	}
	if (svg.id) {
		const next = `${scopeId}-${svg.id}`;
		ids.set(svg.id, next);
		svg.id = next;
	}
	const remapUrls = (value: string): string =>
		value.replace(URL_FN, (m, dq?: string, sq?: string, bare?: string) => {
			const id = urlFragment(dq, sq, bare);
			const next = id === null ? undefined : ids.get(id);
			return next === undefined ? m : `url("#${CSS.escape(next)}")`;
		});
	if (ids.size > 0) {
		// The root too: <svg filter="url(#f)"> / <svg style="mask: url(#m)">.
		for (const el of [svg, ...svg.querySelectorAll("*")]) {
			for (const attr of Array.from(el.attributes)) {
				if ((attr.name === "href" || attr.name === "xlink:href") && attr.value.startsWith("#")) {
					const next = ids.get(attr.value.slice(1));
					if (next !== undefined) el.setAttribute(attr.name, `#${next}`);
				} else if (/url\(/i.test(attr.value)) {
					el.setAttribute(attr.name, remapUrls(attr.value));
				}
			}
		}
	}
	const sheets: [Element, CSSStyleSheet][] = [];
	for (const style of svg.querySelectorAll("style")) {
		const sheet = new CSSStyleSheet();
		try {
			sheet.replaceSync(style.textContent ?? "");
		} catch {
			style.remove();
			continue;
		}
		sheets.push([style, sheet]);
	}
	// @keyframes names stay global inside @scope (CSS Cascade 6 "Scoped Styles"), so an SVG could redefine the
	// app's own animations (omp-spin, sv-pulse…): give every keyframes rule a figure-private name and follow it
	// in animation-name references (rules, nested rules and inline style attributes).
	const keyframes = new Map<string, string>();
	const renameKeyframes = (rules: CSSRuleList): void => {
		for (const rule of rules) {
			if (rule instanceof CSSKeyframesRule) {
				let next = keyframes.get(rule.name);
				if (next === undefined) {
					next = `${scopeId}-kf${keyframes.size}`;
					keyframes.set(rule.name, next);
				}
				rule.name = next;
			} else if (rule instanceof CSSMediaRule) {
				renameKeyframes(rule.cssRules);
			}
		}
	};
	for (const [, sheet] of sheets) renameKeyframes(sheet.cssRules);
	const renameAnimation = (style: CSSStyleDeclaration): void => {
		const names = style.animationName;
		if (!names) return;
		const next = names
			.split(",")
			.map(n => keyframes.get(n.trim().replace(/^(['"])(.*)\1$/, "$2")) ?? n.trim())
			.join(", ");
		if (next !== names) style.animationName = next;
	};
	if (keyframes.size > 0) {
		for (const el of [svg, ...svg.querySelectorAll<SVGElement>("[style]")]) renameAnimation(el.style);
	}
	// Declaration level, after the CSS parser resolved escapes; the cssText pass below is a backstop.
	for (const [, sheet] of sheets) {
		eachDeclarationBlock(sheet.cssRules, style => {
			cleanDeclarations(style, remapUrls);
			if (keyframes.size > 0) renameAnimation(style);
		});
	}
	const collect = (rules: CSSRuleList, out: string[]): void => {
		for (const rule of rules) {
			if (rule instanceof CSSStyleRule) {
				// Official mermaid scopes every rule as `#<render id> …`; follow the id rename.
				if (ids.size > 0) {
					rule.selectorText = rule.selectorText.replace(/#((?:[\w-]|\\.)+)/g, (m, id: string) => {
						const next = ids.get(id.replace(/\\(.)/g, "$1"));
						return next === undefined ? m : `#${CSS.escape(next)}`;
					});
				}
				out.push(stripExternalUrls(rule.cssText));
			} else if (rule instanceof CSSMediaRule) {
				const inner: string[] = [];
				collect(rule.cssRules, inner);
				out.push(`@media ${rule.conditionText} {\n${inner.join("\n")}\n}`);
			} else if (rule instanceof CSSKeyframesRule) {
				out.push(stripExternalUrls(rule.cssText));
			}
		}
	};
	for (const [style, sheet] of sheets) {
		const rules: string[] = [];
		collect(sheet.cssRules, rules);
		style.textContent = `@scope ([data-dg="${scopeId}"]) {\n${rules.join("\n")}\n}`;
	}
	return svg;
}

let beautiful: Promise<typeof BeautifulMermaid> | null = null;

/**
 * Colours are var() references to the figure's `--dg-*` (diagrams.css) so a theme/palette switch restyles
 * without re-rendering. Not `var(--fg)` etc.: the renderer writes `--fg:<value>` on the `<svg>` root itself,
 * which would make `var(--fg)` self-referential.
 */
const BEAUTIFUL_OPTIONS = {
	bg: "var(--dg-bg)",
	fg: "var(--dg-fg)",
	line: "var(--dg-line)",
	accent: "var(--dg-arrow)",
	muted: "var(--dg-muted)",
	surface: "var(--dg-surface)",
	border: "var(--dg-line)",
	padding: 16,
	font: "Segoe UI Variable Text",
	transparent: true,
} satisfies BeautifulMermaid.RenderOptions;

/** beautiful-mermaid (flowchart, state, sequence, class, ER, xychart). Throws on other headers or bad syntax. */
export async function renderBeautifulMermaid(source: string): Promise<string> {
	// Dynamic on purpose: beautiful-mermaid + ELK is ~545 KB gz and stays out of the main chunk.
	const { renderMermaidSVG } = await (beautiful ??= import("beautiful-mermaid"));
	return renderMermaidSVG(source, BEAUTIFUL_OPTIONS);
}

let official: Promise<Mermaid> | null = null;
/** mermaid's config is global; initialize + parse/render run one at a time. */
let officialQueue: Promise<unknown> = Promise.resolve();
let renderSeq = 0;

const FONT_FAMILY = '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';

/**
 * Keys `%%{init}%%` directives and frontmatter `config:` may not override (mermaid deletes them at any depth),
 * on top of mermaid's own defaults (securityLevel, maxTextSize…). `themeCSS`/`fontFamily` land in the
 * <style> of the live measurement SVG before our sanitizer sees anything, and @keyframes there are global;
 * `htmlLabels: true` would emit <foreignObject> labels the SVG profile then drops.
 */
const LOCKED_KEYS = ["htmlLabels", "themeCSS", "fontFamily", "altFontFamily", "dompurifyConfig"];

/** Run `task` once official mermaid is initialized (locked config + `themeVariables`), after every earlier task. */
function withOfficial<T>(themeVariables: Record<string, string | boolean>, task: (mermaid: Mermaid) => Promise<T>): Promise<T> {
	const run = async (): Promise<T> => {
		// Dynamic on purpose: official mermaid is ~1.5 MB gz split into per-diagram chunks.
		const mermaid = await (official ??= import("mermaid").then(m => m.default));
		const config: MermaidConfig = {
			startOnLoad: false,
			securityLevel: "strict",
			secure: [...(mermaid.mermaidAPI.defaultConfig.secure ?? []), ...LOCKED_KEYS],
			theme: "base",
			htmlLabels: false,
			flowchart: { htmlLabels: false },
			suppressErrorRendering: true,
			fontFamily: FONT_FAMILY,
			themeVariables: { ...themeVariables, fontFamily: FONT_FAMILY },
		};
		mermaid.initialize(config);
		return task(mermaid);
	};
	const result = officialQueue.then(run, run);
	officialQueue = result.catch(() => undefined);
	return result;
}

/**
 * Syntax gate: beautiful-mermaid also lays out sources official mermaid rejects (`A[unclosed --> B`), which
 * would show a wrong diagram instead of the code block and error note. Throws on syntax errors.
 */
export async function parseOfficialMermaid(source: string): Promise<void> {
	await withOfficial({}, mermaid => mermaid.parse(source));
}

/** Official mermaid with the given `base` theme variables (hex only). Throws on syntax errors. */
export function renderOfficialMermaid(source: string, themeVariables: Record<string, string | boolean>): Promise<string> {
	return withOfficial(themeVariables, async mermaid => {
		// mermaid lays text out in the live document; give it a private offscreen host and always remove it.
		const host = document.createElement("div");
		host.setAttribute("aria-hidden", "true");
		host.style.cssText = "position:fixed;left:-10000px;top:0;width:1200px;visibility:hidden;pointer-events:none";
		document.body.append(host);
		try {
			const { svg } = await mermaid.render(`omp-mmd-${++renderSeq}`, source, host);
			return svg;
		} finally {
			host.remove();
		}
	});
}
