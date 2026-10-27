/*
 * Desktop-only. Diagram figures for transcript Markdown: the `code` renderer wraps ```mermaid / ```svg fences
 * in a slot (the normal code block inside, so streaming text and failures read as code), and
 * `hydrateDiagrams` swaps settled slots for sanitized inline SVG. Everything heavy (DOMPurify, both Mermaid
 * renderers) lives in `diagrams-render.ts`, loaded with `import()` on the first slot.
 */
import { escapeHtml } from "../lib/format";
import type * as Render from "./diagrams-render";
import "./diagrams.css";

export type DiagramKind = "mermaid" | "svg";

/** Marker class of a diagram slot; `Markdown` skips hydration when the HTML has none. */
export const DIAGRAM_SLOT = "tr-diagram-slot";

export function diagramKind(language: string): DiagramKind | null {
	const lower = language.toLowerCase();
	return lower === "mermaid" || lower === "svg" ? lower : null;
}

/** Slot markup: the fence source rides in `data-dg-src`, the already-rendered code block is the fallback body. */
export function diagramSlot(kind: DiagramKind, source: string, codeBlock: string): string {
	return `<div class="${DIAGRAM_SLOT}" data-dg-kind="${kind}" data-dg-src="${escapeHtml(source)}">${codeBlock}</div>\n`;
}

type Outcome = { svg: string } | { error: string };

let renderModule: Promise<typeof Render> | null = null;

/**
 * Raw renderer output per (engine, theme, source), LRU by insertion order. Sanitizing is per figure (each
 * needs its own id scope), so only the expensive render is shared; in-flight renders are shared too.
 */
const RENDER_CACHE_MAX = 64;
const renderCache = new Map<string, Promise<Outcome>>();

function memoRender(key: string, render: () => Promise<string>): Promise<Outcome> {
	const hit = renderCache.get(key);
	if (hit) {
		renderCache.delete(key);
		renderCache.set(key, hit);
		return hit;
	}
	const outcome = render().then(
		svg => ({ svg }),
		(err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }),
	);
	renderCache.set(key, outcome);
	if (renderCache.size > RENDER_CACHE_MAX) {
		const oldest = renderCache.keys().next();
		if (!oldest.done) renderCache.delete(oldest.value);
	}
	return outcome;
}

/** First line of a renderer error (plus mermaid's trailing "Expecting …" line), capped for the inline note. */
function shortError(message: string): string {
	const lines = message
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
	const first = lines[0] ?? "unknown error";
	const last = lines.length > 1 ? lines[lines.length - 1] : "";
	const text = first.endsWith(":") && last ? `${first} ${last}` : first;
	return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

// ---- official mermaid theme (hex only: its theming engine cannot take var()) ----

const THEME_VARS = [
	"--dg-bg",
	"--dg-fg",
	"--dg-muted",
	"--dg-line",
	"--dg-surface",
	"--accent",
	"--success",
	"--warning",
	"--error",
	"--c1",
	"--c2",
	"--c3",
	"--c4",
	"--c5",
	"--c6",
] as const;
type ThemeVar = (typeof THEME_VARS)[number];

/** `rgb()/rgba()/color(srgb …)` computed colour → `#rrggbb`; null when transparent or unparseable. */
function computedHex(css: string): string | null {
	const rgb = /^rgba?\(([^)]+)\)$/.exec(css);
	const srgb = rgb ? null : /^color\(srgb\s+([^)]+)\)$/.exec(css);
	const parts = (rgb ?? srgb)?.[1].split(/[\s,/]+/).filter(Boolean).map(Number);
	if (!parts || parts.length < 3 || parts.some(Number.isNaN)) return null;
	if (parts.length > 3 && parts[3] === 0) return null;
	const scale = srgb ? 255 : 1;
	return `#${parts
		.slice(0, 3)
		.map(v => Math.round(Math.min(255, Math.max(0, v * scale))).toString(16).padStart(2, "0"))
		.join("")}`;
}

/** Resolve the slot's diagram colours through a probe (custom properties may hold var()/color-mix()). */
function readThemeColors(slot: HTMLElement): Partial<Record<ThemeVar, string>> {
	const probe = document.createElement("span");
	probe.style.display = "none";
	slot.append(probe);
	const colors: Partial<Record<ThemeVar, string>> = {};
	for (const name of THEME_VARS) {
		probe.style.color = `var(${name}, transparent)`;
		const hex = computedHex(getComputedStyle(probe).color);
		if (hex) colors[name] = hex;
	}
	probe.remove();
	return colors;
}

function isDark(hex: string): boolean {
	const [r, g, b] = [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

/** mermaid `base` themeVariables from the palette; unset colours fall back to mermaid's derivation. */
function officialTheme(c: Partial<Record<ThemeVar, string>>): Record<string, string | boolean> {
	const bg = c["--dg-bg"];
	const fg = c["--dg-fg"];
	const line = c["--dg-line"];
	const surface = c["--dg-surface"];
	const scale = [c["--c1"], c["--c2"], c["--c3"], c["--c4"], c["--c5"], c["--c6"]];
	const vars: Record<string, string | boolean | undefined> = {
		darkMode: bg ? isDark(bg) : undefined,
		background: bg,
		primaryColor: surface,
		primaryTextColor: fg,
		primaryBorderColor: line,
		secondaryColor: surface,
		secondaryTextColor: fg,
		secondaryBorderColor: line,
		tertiaryColor: bg,
		tertiaryTextColor: fg,
		tertiaryBorderColor: line,
		mainBkg: surface,
		nodeBorder: line,
		clusterBkg: bg,
		clusterBorder: line,
		lineColor: line,
		textColor: fg,
		titleColor: fg,
		edgeLabelBackground: bg,
		noteBkgColor: surface,
		noteTextColor: fg,
		noteBorderColor: line,
		// pie / gantt / timeline / mindmap / git: categorical colours; labels on them use the page bg (>=4.5:1).
		pieTitleTextColor: fg,
		pieLegendTextColor: fg,
		pieSectionTextColor: bg,
		pieStrokeColor: bg,
		pieOuterStrokeColor: line,
		taskBkgColor: surface,
		taskBorderColor: c["--accent"],
		taskTextColor: fg,
		taskTextLightColor: fg,
		taskTextOutsideColor: fg,
		taskTextDarkColor: fg,
		activeTaskBkgColor: surface,
		activeTaskBorderColor: c["--success"],
		doneTaskBkgColor: bg,
		doneTaskBorderColor: c["--dg-muted"],
		critBkgColor: surface,
		critBorderColor: c["--error"],
		gridColor: line,
		sectionBkgColor: bg,
		sectionBkgColor2: bg,
		altSectionBkgColor: surface,
		todayLineColor: c["--warning"],
		excludeBkgColor: bg,
	};
	scale.forEach((color, i) => {
		vars[`pie${i + 1}`] = color;
		vars[`pie${i + 7}`] = color;
		vars[`cScale${i}`] = color;
		vars[`cScale${i + 6}`] = color;
		vars[`cScaleLabel${i}`] = bg;
		vars[`cScaleLabel${i + 6}`] = bg;
		vars[`git${i}`] = color;
	});
	return Object.fromEntries(Object.entries(vars).filter((e): e is [string, string | boolean] => e[1] !== undefined));
}

// ---- figures ----

let scopeSeq = 0;

/** Bubbles from a slot whenever hydration changed its height; `Transcript` re-follows its tail on it. */
export const DIAGRAM_RESIZED = "tr-diagram-resized";

/** Class of the hover-visible button beside each figure that opens the diagram viewer (`diagram-viewer.tsx`). */
export const DIAGRAM_EXPAND = "tr-diagram-expand";

/** lucide `maximize-2`; static markup for the injected expand button. */
const EXPAND_ICON =
	'<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/><path d="M9 21H3v-6"/></svg>';

/** Sanitize `markup` into the slot's figure (created on first mount, its SVG swapped on re-theme). */
function mountFigure(slot: HTMLElement, kind: DiagramKind, markup: string, render: typeof Render): boolean {
	const scopeId = `dg${++scopeSeq}`;
	const svg = render.sanitizeSvg(markup, scopeId);
	if (!svg) return false;
	const existing = slot.querySelector<HTMLElement>(":scope > figure.tr-diagram");
	if (existing) {
		existing.dataset.dg = scopeId;
		existing.replaceChildren(svg);
	} else {
		const fig = document.createElement("figure");
		fig.className = `tr-diagram tr-diagram--${kind}`;
		fig.dataset.dg = scopeId;
		fig.append(svg);
		const expand = document.createElement("button");
		expand.type = "button";
		expand.className = DIAGRAM_EXPAND;
		expand.title = "Expand diagram";
		expand.setAttribute("aria-label", "Expand diagram");
		expand.innerHTML = EXPAND_ICON;
		const details = document.createElement("details");
		details.className = "tr-diagram-src";
		const summary = document.createElement("summary");
		summary.textContent = "Show source";
		details.append(summary, ...slot.childNodes);
		slot.replaceChildren(fig, expand, details);
	}
	slot.dispatchEvent(new Event(DIAGRAM_RESIZED, { bubbles: true }));
	return true;
}

function showError(slot: HTMLElement, message: string): void {
	const note = document.createElement("div");
	note.className = "tr-diagram-err";
	note.textContent = `Mermaid render failed: ${shortError(message)}`;
	slot.append(note);
	slot.dispatchEvent(new Event(DIAGRAM_RESIZED, { bubbles: true }));
}

/** The slot's current official-mermaid theme as the string the render cache keys on. */
function themeKeyOf(slot: HTMLElement): string {
	return JSON.stringify(officialTheme(readThemeColors(slot)));
}

type MermaidOutcome = { error: string } | { svg: string; official?: undefined } | { svg: string; official: string };

/**
 * Official mermaid's parser decides validity (beautiful-mermaid lays out some invalid sources); then
 * beautiful-mermaid first, and any failure there (unsupported header such as pie/gantt/mindmap, or syntax it
 * lacks) → official mermaid, whose result carries the theme key it was rendered with in `official`.
 */
async function renderMermaid(slot: HTMLElement, source: string, render: typeof Render): Promise<MermaidOutcome> {
	const [syntax, primary] = await Promise.all([
		memoRender(`parse\0${source}`, () => render.parseOfficialMermaid(source).then(() => "")),
		memoRender(`beautiful\0${source}`, () => render.renderBeautifulMermaid(source)),
	]);
	if ("error" in syntax) return syntax;
	if ("svg" in primary) return primary;
	const theme = officialTheme(readThemeColors(slot));
	const themeKey = JSON.stringify(theme);
	const fallback = await memoRender(`official\0${themeKey}\0${source}`, () =>
		render.renderOfficialMermaid(source, theme),
	);
	return "svg" in fallback ? { svg: fallback.svg, official: themeKey } : fallback;
}

// Official-mermaid figures bake hex colours, so they re-render when the theme or chat palette changes.
// `renderedTheme`: theme key each official figure was rendered with. `themedSlots`: the figures of mounted
// Markdown roots (registered on hydration, released by the effect cleanup); value = re-theme generation, so
// a slower render for an older theme never overwrites a newer one.
const renderedTheme = new WeakMap<HTMLElement, string>();
const themedSlots = new Map<HTMLElement, number>();
let themeObserver: MutationObserver | null = null;
let rethemeQueued = false;

function queueRetheme(): void {
	if (rethemeQueued) return;
	rethemeQueued = true;
	requestAnimationFrame(retheme);
}

function retheme(): void {
	rethemeQueued = false;
	for (const [slot, previous] of themedSlots) {
		if (!slot.isConnected) {
			themedSlots.delete(slot);
			continue;
		}
		// Bump even when skipping: an in-flight render for a theme switched away from must not land.
		const generation = previous + 1;
		themedSlots.set(slot, generation);
		if (renderedTheme.get(slot) === themeKeyOf(slot)) continue;
		const source = slot.dataset.dgSrc ?? "";
		void (async () => {
			const render = await (renderModule ??= import("./diagrams-render"));
			const out = await renderMermaid(slot, source, render);
			// On failure keep the previous figure; it is still the right diagram, just in the old colours.
			if (!("svg" in out) || out.official === undefined) return;
			if (!slot.isConnected || themedSlots.get(slot) !== generation) return;
			if (mountFigure(slot, "mermaid", out.svg, render)) renderedTheme.set(slot, out.official);
		})();
	}
	releaseThemeObserver();
}

/** Register an official figure; a switch during its first render (or while its pane was hidden) re-renders it. */
function trackTheme(slot: HTMLElement): void {
	if (!themedSlots.has(slot)) themedSlots.set(slot, 0);
	if (!themeObserver) {
		themeObserver = new MutationObserver(queueRetheme);
		themeObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme", "data-chat-palette"],
		});
	}
	if (renderedTheme.get(slot) !== themeKeyOf(slot)) queueRetheme();
}

function releaseThemeObserver(): void {
	if (themedSlots.size > 0 || !themeObserver) return;
	themeObserver.disconnect();
	themeObserver = null;
}

async function hydrateSlot(slot: HTMLElement, run: { cancelled: boolean }): Promise<void> {
	const kind = slot.dataset.dgKind;
	const source = slot.dataset.dgSrc ?? "";
	let failure: string | null = null;
	try {
		const render = await (renderModule ??= import("./diagrams-render"));
		if (kind === "svg") {
			// Not an <svg> root after sanitizing → the code block stays as is.
			if (!run.cancelled && slot.isConnected) mountFigure(slot, "svg", source, render);
		} else if (kind === "mermaid") {
			const out = await renderMermaid(slot, source, render);
			if (run.cancelled || !slot.isConnected) return;
			if (!("svg" in out)) failure = out.error;
			else if (!mountFigure(slot, "mermaid", out.svg, render)) failure = "sanitized SVG was empty";
			else if (out.official !== undefined) {
				renderedTheme.set(slot, out.official);
				trackTheme(slot);
			}
		}
	} catch (err) {
		// e.g. a lazy chunk failed to load; the transcript keeps the code block.
		failure = kind === "mermaid" ? (err instanceof Error ? err.message : String(err)) : null;
	}
	if (run.cancelled || !slot.isConnected) return;
	if (failure !== null) showError(slot, failure);
	slot.dataset.dgState = "done";
}

/**
 * Replace the un-hydrated diagram slots under `root` with figures, one at a time, and register its official
 * figures for re-theming. Returns the effect cleanup: a cancelled pass never touches the DOM and leaves its
 * slots for the next pass, and the root's figures are released (re-registered when the effect runs again,
 * e.g. an Activity-hidden pane shown again).
 */
export function hydrateDiagrams(root: HTMLElement): () => void {
	const run = { cancelled: false };
	for (const slot of root.querySelectorAll<HTMLElement>(`.${DIAGRAM_SLOT}[data-dg-state]`)) {
		if (renderedTheme.has(slot)) trackTheme(slot);
	}
	const slots = root.querySelectorAll<HTMLElement>(`.${DIAGRAM_SLOT}:not([data-dg-state])`);
	void (async () => {
		for (const slot of slots) {
			if (run.cancelled) return;
			await hydrateSlot(slot, run);
		}
	})();
	return () => {
		run.cancelled = true;
		for (const slot of themedSlots.keys()) {
			if (!slot.isConnected || root.contains(slot)) themedSlots.delete(slot);
		}
		releaseThemeObserver();
	};
}
