/*
 * Ported from oh-my-pi `packages/collab-web/src/components/transcript/Markdown.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: fenced code is syntax-highlighted (bundled highlight.js); rendered HTML of settled
 * text is kept in a bounded LRU so remounting a session pane does not re-parse its history;
 * settled ```mermaid / ```svg fences hydrate into sanitized inline SVG figures (`diagrams.ts`); `file:` links to
 * omp session journals stay links (`session/sessionLink.ts`), which open that session in OMP Desktop; tables are
 * wrapped in a horizontal scroll area; bold in agent replies is classified by meaning (`boldKind.ts`).
 * OMP tree blocks render as nested file lists. Image embeds hydrate only once text settles.
 */
import type { ReactNode } from "react";
import { memo, useContext, useEffect, useMemo, useRef } from "react";
import { ChatWorkspace, hydrateImages } from "./chatImages";
import { IMAGE_SLOT, imageSlot, imageTag } from "./imageMarkup";
import { escapeHtml } from "../lib/format";
import { hljs } from "../lib/highlight";
import { Marked, type Tokens } from "../vendor/marked";
import { DIAGRAM_SLOT, diagramKind, diagramSlot, hydrateDiagrams } from "./diagrams";
import { sessionLinkPath } from "../../session/sessionLink";
import { mathExtension } from "./math";
import { treeBlock } from "./tree";
import { type BoldToken, leadingStrong, strongOpenTag } from "./boldKind";

function unescapeHtml(raw: string): string {
	const parseCodePoint = (value: number): string => {
		if (Number.isFinite(value) && value >= 0 && value <= 0x10ffff) {
			try {
				return String.fromCodePoint(value);
			} catch {}
		}
		return "";
	};

	return raw.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);/gi, (match, entity) => {
		const lower = entity.toLowerCase();
		switch (lower) {
			case "nbsp":
				return " ";
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
				return "'";
			case "amp":
				return "&";
			default: {
				if (lower.startsWith("#x")) {
					return parseCodePoint(Number.parseInt(lower.slice(2), 16));
				}
				if (lower.startsWith("#")) {
					return parseCodePoint(Number(lower.slice(1)));
				}
				return match;
			}
		}
	});
}
function safeHref(href: string): string | null {
	const trimmed = href.trim();
	let protocol: string;
	try {
		// Resolve the scheme exactly as the browser will: the URL parser strips leading
		// C0 controls and embedded tab/newline that a text check would carry through.
		({ protocol } = new URL(trimmed, "https://relative.invalid/"));
	} catch {
		return null;
	}
	if (protocol === "https:" || protocol === "http:" || protocol === "mailto:") return trimmed;
	if (sessionLinkPath(trimmed) !== null) return trimmed;
	return null; // unknown scheme (javascript:, data:, …)
}

/** `<strong>` tokens that open their paragraph or list item, marked by the block renderers before their inline pass. */
const leadingStrongs = new WeakSet<object>();

function markLeadingStrong(tokens: readonly BoldToken[]): void {
	const strong = leadingStrong(tokens);
	if (strong) leadingStrongs.add(strong);
}

/**
 * `classifyBold`: agent replies get `<strong class="tr-b-<kind>">` (boldKind.ts; transcript.css colours the kinds per
 * Settings → Bold colors, so a setting change never invalidates cached HTML); user messages keep a bare `<strong>`.
 */
function createMarked(classifyBold: boolean): Marked {
	const md = new Marked({
		gfm: true,
		renderer: {
			image({ href, text }) {
				return imageSlot(href, text);
			},
			// Rebuild recognized images from data only. Never emit the original HTML.
			html({ text }) {
				const image = imageTag(text, unescapeHtml);
				if (image !== null) return image;
				const cleaned = text.replace(/<\/?(?:advisory|span|text)\b(?:\s[^>]*)?\s*\/?>/gi, "");
				if (cleaned === "") return "";
				return escapeHtml(unescapeHtml(cleaned));
			},
			link({ href, title, tokens }) {
				const inner = this.parser.parseInline(tokens);
				const url = safeHref(href);
				if (url === null) return inner;
				const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
				return `<a href="${escapeHtml(url)}"${titleAttr} target="_blank" rel="noopener">${inner}</a>`;
			},
			code({ text, lang }) {
				const language = (lang ?? "").match(/^\S*/)?.[0] ?? "";
				const highlighted = language !== "" && hljs.getLanguage(language) !== undefined;
				const diagram = diagramKind(language);
				if (!highlighted && !diagram) return false;
				const body = highlighted ? hljs.highlight(text, { language, ignoreIllegals: true }).value : escapeHtml(text);
				const block = `<pre><code class="${highlighted ? "hljs " : ""}language-${escapeHtml(language)}">${body}${text.endsWith("\n") ? "" : "\n"}</code></pre>\n`;
				// Diagram fences keep the code block as the slot body: it is what streaming text and render failures show.
				return diagram ? diagramSlot(diagram, text, block) : block;
			},
			// Mark a leading bold, then let the built-in renderer emit the block.
			paragraph({ tokens }) {
				markLeadingStrong(tokens);
				return false;
			},
			listitem({ tokens }) {
				markLeadingStrong(tokens);
				return false;
			},
			strong(token) {
				const open = strongOpenTag(token.text, leadingStrongs.has(token), classifyBold);
				return `${open}${this.parser.parseInline(token.tokens)}</strong>`;
			},
		},
		breaks: true,
	});
	md.use(mathExtension, {
		// Every table gets its own horizontal scroll area (transcript.css `.tr-table-scroll`), so a wide table keeps its
		// natural column widths instead of squeezing words apart. The built-in renderer has no table override hook.
		extensions: [
			{
				name: "tree",
				level: "block",
				tokenizer: treeBlock,
				renderer: token => token.html as string,
			},
			{
				name: "table",
				renderer(token) {
					return `<div class="tr-table-scroll">${this.parser.renderer.table(token as Tokens.Table)}</div>\n`;
				},
			},
		],
	});
	return md;
}

/**
 * Settled-text HTML cache (LRU by insertion order, one 800-entry budget); streaming partials bypass it. Keys carry the
 * bold mode, because the same text renders differently in a user bubble and an agent reply.
 */
const HTML_CACHE_MAX_ENTRIES = 800;
const HTML_CACHE_MAX_TEXT = 64 * 1024;
const htmlCache = new Map<string, string>();

/** One parser per bold mode. */
const classifiedMarked = createMarked(true);
const plainMarked = createMarked(false);

function renderMarkdown(text: string, cache: boolean, classifyBold: boolean): string {
	const key = `${classifyBold ? "a" : "u"}:${text}`;
	const hit = htmlCache.get(key);
	if (hit !== undefined) {
		htmlCache.delete(key);
		htmlCache.set(key, hit);
		return hit;
	}
	let html: string;
	try {
		html = (classifyBold ? classifiedMarked : plainMarked).parse(text, { async: false });
	} catch {
		html = escapeHtml(text);
	}
	if (cache && text.length <= HTML_CACHE_MAX_TEXT) {
		htmlCache.set(key, html);
		if (htmlCache.size > HTML_CACHE_MAX_ENTRIES) {
			const oldest = htmlCache.keys().next();
			if (!oldest.done) htmlCache.delete(oldest.value);
		}
	}
	return html;
}

/**
 * `cache` doubles as "settled": only settled text is cached and only settled text hydrates diagram slots,
 * so a streaming fence stays a plain code block. Hydration mutates children of the innerHTML-owned div;
 * React re-applies `__html` only when the string changes, which also resets the slots for a new pass.
 * `classifyBold` = false for user messages, whose bold stays weight-only.
 */
export const Markdown = memo(function Markdown({
	text,
	cache = true,
	classifyBold = true,
}: {
	text: string;
	cache?: boolean;
	classifyBold?: boolean;
}): ReactNode {
	const html = useMemo(() => renderMarkdown(text, cache, classifyBold), [text, cache, classifyBold]);
	const ref = useRef<HTMLDivElement>(null);
	const cwd = useContext(ChatWorkspace);
	useEffect(() => {
		if (cache && ref.current && html.includes(IMAGE_SLOT)) return hydrateImages(ref.current, cwd);
	}, [html, cache, cwd]);
	useEffect(() => {
		const root = ref.current;
		if (!cache || !root || !html.includes(DIAGRAM_SLOT)) return;
		return hydrateDiagrams(root);
	}, [html, cache]);
	return <div ref={ref} className="tr-md" dangerouslySetInnerHTML={{ __html: html }} />;
});
