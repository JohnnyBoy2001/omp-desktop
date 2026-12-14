/** Prepare the command/prompt text and one-shot draft consumption before a composer send. */
import { type ComposerDraft, EMPTY_DRAFT } from "./drafts.ts";

export interface PromptSnippet {
	id: string;
	name: string;
	description: string;
	placement: "prepend" | "append";
	order: number;
	body: string;
	scope: "builtin" | "user" | "project";
	source: "builtin" | "inherited" | "user" | "project";
	path: string;
}

/**
 * Apply selected snippets around a message exactly like the prompt-snippets extension:
 * prepends (list order) → text → appends, joined by a blank line.
 */
function applyPromptSnippets(text: string, snippets: readonly PromptSnippet[]): string {
	if (snippets.length === 0) return text;
	const prepends = snippets.filter(snippet => snippet.placement === "prepend").map(snippet => snippet.body);
	const appends = snippets.filter(snippet => snippet.placement === "append").map(snippet => snippet.body);
	return [...prepends, text, ...appends].join("\n\n");
}

export function prepareComposerSubmission(current: ComposerDraft, bridgeConnected: boolean): {
	/** Raw trimmed input, for recall and slash-command recency. */
	text: string;
	message: string;
	command: boolean;
	cleared: ComposerDraft;
} {
	const text = current.text.trim();
	const skillMatch = /^\/skill:\S+(?=\s|$)/u.exec(text);
	// Bridged non-skill slash commands still run when images are attached (preserving the images in the draft);
	// `/skill:*` with images stays on the prompt path so attached images are sent alongside the skill text.
	const command = text.startsWith("/") && (current.images.length === 0 || (bridgeConnected && skillMatch === null));
	// Only bridge-backed skill commands consume snippets; other slash commands keep the selection.
	const skill = command && bridgeConnected ? skillMatch : null;
	const cleared = command ? (skill ? { ...EMPTY_DRAFT } : { ...current, text: "" }) : EMPTY_DRAFT;
	let message = text;
	if (!command || (skill && current.snippets.length > 0)) {
		if (skill) {
			// Keep the command token first so OMP expands the skill and receives all combined arguments.
			const args = text.slice(skill[0].length).trim();
			message = `${skill[0]} ${applyPromptSnippets(args, current.snippets)}`;
		} else message = applyPromptSnippets(text, current.snippets);
	}
	return { text, message, command, cleared };
}
