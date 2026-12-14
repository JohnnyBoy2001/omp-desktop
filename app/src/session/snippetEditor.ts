/** Pure state/validation helpers for creating, editing, and customizing prompt snippets. */
import type { SnippetsSaveParams } from "./bridge.ts";
import type { PromptSnippet } from "./composerSubmission.ts";

export const DEFAULT_SNIPPET_ORDER = 9999;

export type SnippetEditorMode = "create" | "edit" | "customize";

export interface SnippetDraft {
	mode: SnippetEditorMode;
	/** Existing file path when editing a user/project snippet in place; omitted for new/customize. */
	path?: string;
	/** Original snippet id (for preserving selection when overriding a built-in or moving scope). */
	sourceId?: string;
	/** Source label when customizing a read-only snippet. */
	sourceKind?: "builtin" | "inherited";
	scope: "user" | "project";
	name: string;
	description: string;
	placement: "prepend" | "append";
	orderText: string;
	body: string;
}


export function filterVisibleSnippets(snippets: readonly PromptSnippet[], disableDefaults: boolean): PromptSnippet[] {
	return disableDefaults ? snippets.filter(s => s.source !== "builtin") : [...snippets];
}
export function canEditSnippetInPlace(snippet: PromptSnippet): boolean {
	return snippet.source === "user" || snippet.source === "project";
}

export function createEmptySnippetDraft(placement: "prepend" | "append" = "prepend"): SnippetDraft {
	return {
		mode: "create",
		scope: "user",
		name: "",
		description: "",
		placement,
		orderText: "",
		body: "",
	};
}

export function draftFromSnippet(snippet: PromptSnippet): SnippetDraft {
	const editable = canEditSnippetInPlace(snippet);
	return {
		mode: editable ? "edit" : "customize",
		path: editable ? snippet.path : undefined,
		sourceId: snippet.id,
		sourceKind: editable ? undefined : (snippet.source as "builtin" | "inherited"),
		scope: snippet.scope === "project" ? "project" : "user",
		name: snippet.name,
		description: snippet.description,
		placement: snippet.placement,
		orderText: snippet.order === DEFAULT_SNIPPET_ORDER ? "" : String(snippet.order),
		body: snippet.body,
	};
}

export function validateSnippetDraft(
	draft: SnippetDraft,
): { ok: true; params: SnippetsSaveParams } | { ok: false; error: string } {
	const name = draft.name.trim();
	if (!name) return { ok: false, error: "Name is required." };
	if (name.length > 120 || /[\r\n]/.test(name)) return { ok: false, error: "Name must be a single line (max 120 chars)." };
	const description = draft.description.trim();
	if (description.length > 300 || /[\r\n]/.test(description)) {
		return { ok: false, error: "Description must be a single line (max 300 chars)." };
	}
	const body = draft.body.trim();
	if (!body) return { ok: false, error: "Snippet body is required." };
	const rawOrder = draft.orderText.trim();
	let order: number | undefined;
	if (rawOrder !== "") {
		if (!/^[+-]?\d+$/.test(rawOrder)) return { ok: false, error: "Order must be a whole number." };
		const parsed = Number.parseInt(rawOrder, 10);
		if (!Number.isSafeInteger(parsed)) return { ok: false, error: "Order is out of range." };
		order = parsed;
	}
	return {
		ok: true,
		params: {
			...(draft.path ? { path: draft.path } : {}),
			scope: draft.scope,
			name,
			...(description ? { description } : { description: "" }),
			placement: draft.placement,
			...(order !== undefined ? { order } : {}),
			body,
		},
	};
}

export function reconcileSelectionAfterSave(
	enabled: ReadonlySet<string>,
	previousId: string | undefined,
	saved: PromptSnippet,
	available: readonly PromptSnippet[],
): Set<string> {
	const valid = new Set(available.map(s => s.id));
	const next = new Set<string>();
	for (const id of enabled) {
		if (previousId && id === previousId && valid.has(saved.id)) {
			next.add(saved.id);
		} else if (valid.has(id)) {
			next.add(id);
		}
	}
	return next;
}
