/*
 * Ported from oh-my-pi `packages/collab-web/src/components/transcript/Markdown.tsx`
 * (https://github.com/can1357/oh-my-pi @ 2a2c6dcbbb558c0f8145f67f28b3370984f2bf60).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: fenced code is syntax-highlighted (bundled highlight.js); rendered HTML of settled
 * text is kept in a bounded LRU so remounting a session pane does not re-parse its history;
 * settled ```mermaid / ```svg fences hydrate into sanitized inline SVG figures (`diagrams.ts`); `file:` links to
 * omp session journals stay links (`session/sessionLink.ts`), which open that session in OMP Desktop; tables are
 * wrapped in a horizontal scroll area.
 */
import type { ReactNode } from "react";
import { memo, useEffect, useMemo, useRef } from "react";
import { escapeHtml } from "../lib/format";
import { hljs } from "../lib/highlight";
import { Marked, type Tokens } from "../vendor/marked";
import { DIAGRAM_SLOT, diagramKind, diagramSlot, hydrateDiagrams } from "./diagrams";
import { sessionLinkPath } from "../../session/sessionLink";
import { mathExtension } from "./math";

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

const md = new Marked({
	gfm: true,
	renderer: {
		// Raw HTML tokens (block + inline both arrive here) are escaped, never emitted.
		html({ text }) {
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
	},
	breaks: true,
});
md.use(mathExtension, {
	// Every table gets its own horizontal scroll area (transcript.css `.tr-table-scroll`), so a wide table keeps its
	// natural column widths instead of squeezing words apart. The built-in renderer has no table override hook.
	extensions: [
		{
			name: "table",
			renderer(token) {
				return `<div class="tr-table-scroll">${this.parser.renderer.table(token as Tokens.Table)}</div>\n`;
			},
		},
	],
});

/** Settled-text HTML cache (LRU by insertion order); streaming partials bypass it. */
const HTML_CACHE_MAX_ENTRIES = 800;
const HTML_CACHE_MAX_TEXT = 64 * 1024;
const htmlCache = new Map<string, string>();

function renderMarkdown(text: string, cache: boolean): string {
	const hit = htmlCache.get(text);
	if (hit !== undefined) {
		htmlCache.delete(text);
		htmlCache.set(text, hit);
		return hit;
	}
	let html: string;
	try {
		html = md.parse(text, { async: false });
	} catch {
		html = escapeHtml(text);
	}
	if (cache && text.length <= HTML_CACHE_MAX_TEXT) {
		htmlCache.set(text, html);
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
 */
export const Markdown = memo(function Markdown({ text, cache = true }: { text: string; cache?: boolean }): ReactNode {
	const html = useMemo(() => renderMarkdown(text, cache), [text, cache]);
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const root = ref.current;
		if (!cache || !root || !html.includes(DIAGRAM_SLOT)) return;
		return hydrateDiagrams(root);
	}, [html, cache]);
	return <div ref={ref} className="tr-md" dangerouslySetInnerHTML={{ __html: html }} />;
});
