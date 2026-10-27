/**
 * Up-arrow recall in an empty composer (CLI editor-history parity): the text last sent from this composer,
 * else (e.g. after an app reload) the session's latest user prompt in the transcript. Module-level so the
 * record survives the pane being evicted from keep-alive or the view switching away.
 */
import type { SessionEntry } from "@omp-desktop/collab-client";
import { isUserPrompt } from "../collab-ui/transcript/condensed";

/** Raw composer text (before snippet wrapping, slash commands included) last dispatched, per instanceId. */
const lastSent = new Map<string, string>();

export function rememberSent(instanceId: string, text: string): void {
	if (text.trim().length > 0) lastSent.set(instanceId, text);
}

/** Text blocks of the latest user prompt in `entries` (images dropped), or null when there is none with text. */
export function lastPromptText(entries: readonly SessionEntry[]): string | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!isUserPrompt(entry)) continue;
		const content =
			entry.type === "custom_message" ? entry.content : entry.type === "message" ? entry.message.content : null;
		if (content === null || typeof content === "string") return content?.trim() ? content : null;
		const text = content
			.flatMap(block => (block.type === "text" ? [block.text] : []))
			.join("\n")
			.trim();
		return text.length > 0 ? text : null;
	}
	return null;
}

export function recallLast(instanceId: string, entries: readonly SessionEntry[]): string | null {
	return lastSent.get(instanceId) ?? lastPromptText(entries);
}
