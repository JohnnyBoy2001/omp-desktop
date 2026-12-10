/*
 * Desktop-only. Condensed transcript (the composer's eye toggle): only the user's prompts and each turn's completed
 * reply text. Pure, so `Transcript` windows the derived rows (not the raw entries) and the rules stay testable.
 *
 * A turn starts at a prompt: a non-synthetic user message or a `collab-prompt` custom message. Entries before the
 * first prompt form a turn of their own. Within a turn, every assistant message that ended without requesting tools
 * (`stopReason !== "toolUse"`) and has non-blank text is kept in order, so synthetic continuations (for example, an
 * out-of-order `todo done` reminder after a finished answer) do not overwrite earlier answers. Intermediate
 * `toolUse` narration is hidden once any completed reply exists; before then, the turn falls back to its latest
 * non-blank `toolUse` text. When the turn's last assistant message ended in `error`/`aborted`, the stop chip shows
 * under the turn's last reply (or alone when the turn has no text). Everything else (thinking, tool calls and
 * results, synthetic user messages, other custom messages, dividers, markers) is hidden.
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
	/** `<prompt id>:reply` for the turn's first reply (`head:reply` before the first prompt), then `<prompt id>:reply:<n>`. */
	id: string;
	/** Timestamp of the entry the text came from; absent for streamed text. */
	timestamp?: string;
	/** Non-blank text blocks of the reply; empty when only the stop chip shows. */
	text: readonly TextContent[];
	/** Shown under the text; null while the turn is in progress. */
	stop: CondensedStop | null;
	/** Text is still streaming (Markdown skips its cache). */
	pending: boolean;
	/** True when this row is only a `toolUse` fallback or bare stop chip, replaceable by the live stream. */
	provisional?: boolean;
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
	let completed: Array<{ blocks: TextContent[]; timestamp: string }> = [];
	let fallback: { blocks: TextContent[]; timestamp: string } | null = null;
	let last: AssistantMessage | null = null;
	const closeTurn = (): void => {
		const stop: CondensedStop | null =
			last !== null && (last.stopReason === "error" || last.stopReason === "aborted")
				? { reason: last.stopReason, errorMessage: last.errorMessage }
				: null;
		if (completed.length > 0) {
			for (let i = 0; i < completed.length; i++) {
				const item = completed[i];
				rows.push({
					kind: "reply",
					id: i === 0 ? `${turn}:reply` : `${turn}:reply:${i}`,
					timestamp: item.timestamp,
					text: item.blocks,
					stop: i === completed.length - 1 ? stop : null,
					pending: false,
				});
			}
			return;
		}
		if (fallback === null && stop === null) return;
		rows.push({
			kind: "reply",
			id: `${turn}:reply`,
			timestamp: fallback?.timestamp,
			text: fallback?.blocks ?? [],
			stop,
			pending: false,
			provisional: true,
		});
	};
	for (const entry of entries) {
		if (isUserPrompt(entry)) {
			closeTurn();
			rows.push({ kind: "prompt", id: entry.id, entry });
			turn = entry.id;
			completed = [];
			fallback = null;
			last = null;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			last = entry.message;
			const blocks = replyText(last);
			if (blocks.length > 0) {
				if (last.stopReason === "toolUse") {
					fallback = { blocks, timestamp: entry.timestamp };
				} else {
					completed.push({ blocks, timestamp: entry.timestamp });
				}
			}
		}
	}
	closeTurn();
	return rows;
}

/**
 * Applies the running turn (a stream, or `working`) to `condenseEntries` rows: a provisional `toolUse` fallback is
 * replaced by the stream's non-blank text, whereas already-completed replies stay visible and a new stream appends
 * below them. Returns `rows` itself when that changes nothing.
 */
export function condenseLive(
	rows: readonly CondensedRow[],
	stream: AssistantMessage | null,
	streamDone: boolean,
	working: boolean,
): readonly CondensedRow[] {
	if (stream === null && !working) return rows;
	const tail = rows.at(-1);
	// Trailing reply rows always belong to the last turn: any later prompt would come after them.
	const committed = tail?.kind === "reply" ? tail : null;
	const head = committed === null ? rows : rows.slice(0, -1);
	const streamed = stream === null ? [] : replyText(stream);
	if (streamed.length > 0) {
		// A completed turn reply (`!provisional`) stays visible while a synthetic continuation streams below it.
		if (committed !== null && committed.provisional !== true) {
			if (streamDone && stream?.stopReason === "toolUse") {
				return committed.stop === null ? rows : [...head, { ...committed, stop: null }];
			}
			let turnReplies = 0;
			for (let i = rows.length - 1; i >= 0 && rows[i].kind === "reply"; i--) turnReplies++;
			const promptRow = rows[rows.length - 1 - turnReplies];
			const turnId = promptRow?.kind === "prompt" ? promptRow.id : "head";
			const base = committed.stop === null ? rows : [...head, { ...committed, stop: null }];
			return [
				...base,
				{ kind: "reply", id: `${turnId}:reply:${turnReplies}`, text: streamed, stop: null, pending: !streamDone },
			];
		}
		const id = committed?.id ?? `${tail?.id ?? "head"}:reply`;
		return [...head, { kind: "reply", id, text: streamed, stop: null, pending: !streamDone }];
	}
	if (committed === null || committed.stop === null) return rows;
	if (committed.text.length === 0) return head;
	return [...head, { ...committed, stop: null }];
}
