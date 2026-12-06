/**
 * Context and main-question display split for `AskPanel`.
 *
 * omp's Collab host converts HTML-form `ask` calls (`{ html }`) into per-field select/editor
 * requests whose `title` carries only the field's `<legend>` or `<label>`, dropping the form's
 * surrounding context (`<p>`, `<ul>`, `<table>`, `<pre>`, etc.). `askDisplayFromArgs` recovers
 * that context from the pending `ask` tool call so `AskPanel` can show the full context in muted
 * text above the bold main question, matching omp's TUI hierarchy.
 */
import type { CollabUiRequest } from "@omp-desktop/collab-client";
import { formContextHtml, formMatchesRequest } from "../tool-render/tools/ask-form.ts";
import { isRecord } from "../tool-render/util.ts";

export type AskContext = { kind: "html"; html: string } | { kind: "text"; text: string };

export interface AskDisplay {
	/** Muted background context shown above the main question, or null when none applies. */
	context: AskContext | null;
	/** Primary question shown in bold above the choices or editor. */
	question: string;
}

/**
 * Split a multi-paragraph plain `request.title` into muted context + bold main question when
 * earlier paragraphs are background and the final paragraph is the question (ends with `?`,
 * while the opening paragraph is not itself a heading ending in `:` or `?`).
 */
export function splitTitleContext(title: string): AskDisplay {
	const paragraphs = title
		.split(/\r?\n[ \t]*\r?\n+/)
		.map(p => p.trim())
		.filter(Boolean);
	if (paragraphs.length < 2) return { context: null, question: title };
	const first = paragraphs[0]!;
	const last = paragraphs[paragraphs.length - 1]!;
	if (!last.endsWith("?") || first.endsWith(":") || first.endsWith("?")) {
		return { context: null, question: title };
	}
	return {
		context: { kind: "text", text: paragraphs.slice(0, -1).join("\n\n") },
		question: last,
	};
}

/**
 * Resolve the muted context and bold main question for `request` from pending `ask` tool args.
 */
export function askDisplayFromArgs(request: CollabUiRequest, askArgs: readonly unknown[]): AskDisplay {
	const optionLabels =
		request.kind === "select"
			? request.options.map(option => (typeof option === "string" ? option : option.label))
			: [];
	const forms: string[] = [];
	for (const args of askArgs) {
		if (isRecord(args) && typeof args.html === "string") forms.push(args.html);
	}
	const matched =
		forms.find(html => formMatchesRequest(html, request.title, optionLabels)) ??
		(forms.length === 1 ? forms[0] : undefined);
	if (matched !== undefined) {
		const html = formContextHtml(matched, request.title, optionLabels);
		if (html !== null) return { context: { kind: "html", html }, question: request.title };
	}
	return splitTitleContext(request.title);
}
