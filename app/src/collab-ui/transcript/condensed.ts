/*
 * Desktop-only. Condensed transcript (the composer's eye toggle): only the user's prompts and each turn's final
 * reply text. Pure, so `Transcript` windows the derived rows (not the raw entries) and the rules stay testable.
 *
 * A turn starts at a prompt: a non-synthetic user message or a `collab-prompt` custom message. Entries before the
 * first prompt form a turn of their own. Each turn shows one reply: the text blocks of its last assistant message
 * with non-blank text, plus the stop chip when the turn's last assistant message ended in `error`/`aborted` (the
 * chip alone when the turn has no text). Everything else (thinking, tool calls and results, intermediate replies,
 * synthetic user messages, other custom messages, dividers, markers) is hidden.
 */
import type { AssistantMessage, SessionEntry, StopReason, TextContent } from "@omp-desktop/collab-client";

export interface CondensedStop {
	reason: Extract<StopReason, "error" | "aborted">;
	errorMessage?: string;
}

export interface CondensedPrompt {
	kind: "prompt";
	/** The prompt entry's id. */
	id: string;
	/** Rendered exactly like the full transcript's row for it. */
	entry: SessionEntry;
}

export interface CondensedReply {
	kind: "reply";
	/** `<prompt id>:reply`, or `head:reply` before the first prompt; stable while the turn's reply changes. */
	id: string;
	/** Timestamp of the entry the text came from; absent for streamed text. */
	timestamp?: string;
	/** Non-blank text blocks of the reply; empty when only the stop chip shows. */
	text: readonly TextContent[];
	/** Shown under the text; null while the turn is in progress. */
	stop: CondensedStop | null;
	/** Text is still streaming (Markdown skips its cache). */
	pending: boolean;
}

export type CondensedRow = CondensedPrompt | CondensedReply;

function replyText(message: AssistantMessage): TextContent[] {
	return message.content.filter(
		(block): block is TextContent => block.type === "text" && block.text.trim().length > 0,
	);
}

/** A prompt the user (or a collab guest) typed: a non-synthetic user message or a `collab-prompt` custom message. */
export function isUserPrompt(entry: SessionEntry): boolean {
	return (
		(entry.type === "message" && entry.message.role === "user" && entry.message.synthetic !== true) ||
		(entry.type === "custom_message" && entry.customType === "collab-prompt")
	);
}

/** Rows for the committed entries; every turn's reply is settled (see `condenseLive` for the running turn). */
export function condenseEntries(entries: readonly SessionEntry[]): CondensedRow[] {
	const rows: CondensedRow[] = [];
	let turn = "head";
	let text: { blocks: TextContent[]; timestamp: string } | null = null;
	let last: AssistantMessage | null = null;
	const closeTurn = (): void => {
		const stop: CondensedStop | null =
			last !== null && (last.stopReason === "error" || last.stopReason === "aborted")
				? { reason: last.stopReason, errorMessage: last.errorMessage }
				: null;
		if (text === null && stop === null) return;
		rows.push({
			kind: "reply",
			id: `${turn}:reply`,
			timestamp: text?.timestamp,
			text: text?.blocks ?? [],
			stop,
			pending: false,
		});
	};
	for (const entry of entries) {
		if (isUserPrompt(entry)) {
			closeTurn();
			rows.push({ kind: "prompt", id: entry.id, entry });
			turn = entry.id;
			text = null;
			last = null;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			last = entry.message;
			const blocks = replyText(last);
			if (blocks.length > 0) text = { blocks, timestamp: entry.timestamp };
		}
	}
	closeTurn();
	return rows;
}

/**
 * Applies the running turn (a stream, or `working`) to `condenseEntries` rows: its reply is the stream's text when
 * that is non-blank, else the turn's last committed text, with no stop chip. Returns `rows` itself when that
 * changes nothing.
 */
export function condenseLive(
	rows: readonly CondensedRow[],
	stream: AssistantMessage | null,
	streamDone: boolean,
	working: boolean,
): readonly CondensedRow[] {
	if (stream === null && !working) return rows;
	const tail = rows.at(-1);
	// A reply row always belongs to the last turn: it follows its own prompt, and a later prompt would come after it.
	const committed = tail?.kind === "reply" ? tail : null;
	const head = committed === null ? rows : rows.slice(0, -1);
	const streamed = stream === null ? [] : replyText(stream);
	if (streamed.length > 0) {
		const id = committed?.id ?? `${tail?.id ?? "head"}:reply`;
		return [...head, { kind: "reply", id, text: streamed, stop: null, pending: !streamDone }];
	}
	if (committed === null || committed.stop === null) return rows;
	if (committed.text.length === 0) return head;
	return [...head, { ...committed, stop: null }];
}
