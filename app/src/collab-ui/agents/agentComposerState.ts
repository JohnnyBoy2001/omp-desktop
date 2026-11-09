import type { ImageContent } from "@omp-desktop/collab-client";

export interface AgentDraft {
	text: string;
	images: readonly ImageContent[];
}

export interface AgentComposerState {
	draft: AgentDraft;
	/** A unique payload snapshot per admission attempt, retained until admission or failure. */
	submission: AgentDraft | null;
	error: string | null;
}

export type AgentComposerAction =
	| { type: "text"; text: string }
	| { type: "images"; images: readonly ImageContent[] }
	| { type: "remove"; index: number }
	| { type: "error"; error: string | null }
	| { type: "submit"; canWrite: boolean; canAttach: boolean }
	| { type: "settled"; submission: AgentDraft; error?: string };

export function createAgentComposerState(): AgentComposerState {
	return { draft: { text: "", images: [] }, submission: null, error: null };
}

/** Keep edits/ingestion made during admission, and ignore completions belonging to an older submission. */
export function reduceAgentComposer(state: AgentComposerState, action: AgentComposerAction): AgentComposerState {
	switch (action.type) {
		case "text":
			return { ...state, draft: { ...state.draft, text: action.text } };
		case "images":
			return action.images.length === 0 ? state : {
				...state, draft: { ...state.draft, images: [...state.draft.images, ...action.images] },
			};
		case "remove":
			return { ...state, draft: { ...state.draft, images: state.draft.images.filter((_, i) => i !== action.index) } };
		case "error":
			return { ...state, error: action.error };
		case "submit":
			if (state.submission !== null) return state;
			if (!action.canWrite) return { ...state, error: "This conversation is not writable." };
			if (state.draft.images.length > 0 && !action.canAttach) {
				return { ...state, error: "Images need a live, writable OMP Desktop bridge connection." };
			}
			if (!state.draft.text.trim() && state.draft.images.length === 0) return state;
			return { ...state, submission: { ...state.draft }, error: null };
		case "settled": {
			if (state.submission !== action.submission) return state;
			let draft = state.draft;
			if (action.error === undefined) {
				const submittedImages = new Set(action.submission.images);
				draft = {
					text: draft.text === action.submission.text ? "" : draft.text,
					images: draft.images.filter(image => !submittedImages.has(image)),
				};
			}
			return { draft, submission: null, error: action.error ?? null };
		}
	}
}
