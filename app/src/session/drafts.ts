/**
 * Per-session composer drafts (text, pasted images, one-shot snippet selection). Module-level so
 * a draft survives the session pane being evicted from keep-alive or the view switching away.
 */
import type { ImageContent } from "@omp-desktop/collab-client";
import type { PromptSnippet } from "./composerSubmission";

export interface ComposerDraft {
	text: string;
	images: readonly ImageContent[];
	/** Selected snippets for the next send, in picker (application) order. */
	snippets: readonly PromptSnippet[];
}

export const EMPTY_DRAFT: ComposerDraft = { text: "", images: [], snippets: [] };

const drafts = new Map<string, ComposerDraft>();

export function loadDraft(instanceId: string): ComposerDraft {
	return drafts.get(instanceId) ?? EMPTY_DRAFT;
}

export function saveDraft(instanceId: string, draft: ComposerDraft): void {
	if (draft.text === "" && draft.images.length === 0 && draft.snippets.length === 0) drafts.delete(instanceId);
	else drafts.set(instanceId, draft);
}
