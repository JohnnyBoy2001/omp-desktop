// Unit tests of condensed transcript projection (`condensed.ts`): `npm test` in app/ (node --test).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AssistantContent, AssistantMessage, SessionEntry, StopReason } from "@omp-desktop/collab-client";
import { type CondensedReply, type CondensedRow, condenseEntries, condenseLive, isUserPrompt } from "./condensed.ts";

const USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { total: 0 },
};

let seq = 0;

function userEntry(text: string, options: { id?: string; synthetic?: boolean } = {}): SessionEntry {
	const id = options.id ?? `u${++seq}`;
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-12-09T12:00:00.000Z",
		message: {
			role: "user",
			content: text,
			synthetic: options.synthetic,
			timestamp: 1,
		},
	};
}

function assistantMsg(
	content: AssistantContent[],
	stopReason: StopReason = "stop",
	errorMessage?: string,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		model: "test-model",
		usage: USAGE,
		stopReason,
		errorMessage,
		timestamp: 2,
	};
}

function assistantEntry(
	text: string | null,
	stopReason: StopReason = "stop",
	options: { id?: string; toolName?: string; errorMessage?: string } = {},
): SessionEntry {
	const id = options.id ?? `a${++seq}`;
	const content: AssistantContent[] = [];
	if (text !== null) content.push({ type: "text", text });
	if (options.toolName !== undefined) {
		content.push({ type: "toolCall", id: `tc-${id}`, name: options.toolName, arguments: {} });
	}
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-12-09T12:00:01.000Z",
		message: assistantMsg(content, stopReason, options.errorMessage),
	};
}

function toolResultEntry(toolCallId: string, toolName: string): SessionEntry {
	return {
		type: "message",
		id: `tr${++seq}`,
		parentId: null,
		timestamp: "2026-12-09T12:00:02.000Z",
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		},
	};
}

function replyTexts(rows: readonly CondensedRow[]): string[] {
	return rows
		.filter((row): row is CondensedReply => row.kind === "reply")
		.map(row => row.text.map(block => block.text).join("\n"));
}

describe("isUserPrompt", () => {
	test("recognizes non-synthetic user messages and collab-prompt custom messages", () => {
		assert.equal(isUserPrompt(userEntry("hello")), true);
		assert.equal(isUserPrompt(userEntry("reminder", { synthetic: true })), false);
		assert.equal(
			isUserPrompt({
				type: "custom_message",
				id: "c1",
				parentId: null,
				timestamp: "2026-12-09T12:00:00.000Z",
				customType: "collab-prompt",
				content: "guest prompt",
				display: true,
			}),
			true,
		);
	});
});

describe("condenseEntries", () => {
	test("hides intermediate toolUse narration once a completed reply arrives", () => {
		const entries: SessionEntry[] = [
			userEntry("Summarize the repo", { id: "p1" }),
			assistantEntry("Let me read the files first.", "toolUse", { toolName: "read" }),
			toolResultEntry("tc-1", "read"),
			assistantEntry("Here is the summary.", "stop"),
		];
		const rows = condenseEntries(entries);
		assert.equal(rows.length, 2);
		assert.equal(rows[0].kind, "prompt");
		assert.equal(rows[1].kind, "reply");
		assert.equal(rows[1].id, "p1:reply");
		assert.equal(rows[1].provisional, undefined);
		assert.deepEqual(replyTexts(rows), ["Here is the summary."]);
	});

	test("preserves an earlier completed answer when a synthetic reminder triggers todo done and a short sign-off", () => {
		const entries: SessionEntry[] = [
			userEntry("Give me 5 OMP Desktop improvements", { id: "p1" }),
			assistantEntry("Checking usage logs...", "toolUse", { toolName: "read" }),
			toolResultEntry("tc-1", "read"),
			assistantEntry("1. Improvement A\n2. Improvement B\n3. Improvement C\n4. Improvement D\n5. Improvement E", "stop"),
			userEntry("You still have an open todo item.", { synthetic: true }),
			assistantEntry(null, "toolUse", { toolName: "todo" }),
			toolResultEntry("tc-2", "todo"),
			assistantEntry("Reply 1-5 to implement one of the five OMP Desktop improvements above (checklist 4/4 complete).", "stop"),
		];
		const rows = condenseEntries(entries);
		assert.equal(rows.length, 3);
		assert.equal(rows[0].kind, "prompt");
		assert.equal(rows[1].kind, "reply");
		assert.equal(rows[1].id, "p1:reply");
		assert.equal(rows[2].kind, "reply");
		assert.equal(rows[2].id, "p1:reply:1");
		assert.deepEqual(replyTexts(rows), [
			"1. Improvement A\n2. Improvement B\n3. Improvement C\n4. Improvement D\n5. Improvement E",
			"Reply 1-5 to implement one of the five OMP Desktop improvements above (checklist 4/4 complete).",
		]);
	});

	test("drops toolUse narration even if it occurs between two completed replies in the same turn", () => {
		const entries: SessionEntry[] = [
			userEntry("Audit skills", { id: "p1" }),
			assistantEntry("Full audit report here.", "stop"),
			userEntry("Close your todo list.", { synthetic: true }),
			assistantEntry("Marking todo done now.", "toolUse", { toolName: "todo" }),
			toolResultEntry("tc-1", "todo"),
			assistantEntry("Checklist 3/3 complete.", "stop"),
		];
		const rows = condenseEntries(entries);
		assert.deepEqual(replyTexts(rows), ["Full audit report here.", "Checklist 3/3 complete."]);
	});

	test("keeps both parts when a length-truncated reply is auto-continued", () => {
		const entries: SessionEntry[] = [
			userEntry("Write a long guide", { id: "p1" }),
			assistantEntry("Part 1 of the guide.", "length"),
			userEntry("Continue.", { synthetic: true }),
			assistantEntry("Part 2 of the guide.", "stop"),
		];
		const rows = condenseEntries(entries);
		assert.deepEqual(replyTexts(rows), ["Part 1 of the guide.", "Part 2 of the guide."]);
	});

	test("falls back to provisional toolUse narration when no completed reply exists yet", () => {
		const entries: SessionEntry[] = [
			userEntry("Fix bug", { id: "p1" }),
			assistantEntry("Reading the parser...", "toolUse", { toolName: "read" }),
		];
		const rows = condenseEntries(entries);
		assert.equal(rows.length, 2);
		assert.equal(rows[1].kind, "reply");
		assert.equal(rows[1].provisional, true);
		assert.deepEqual(replyTexts(rows), ["Reading the parser..."]);
	});

	test("attaches error/aborted stop chip to the last completed reply or alone when turn has no text", () => {
		const withPrior = condenseEntries([
			userEntry("Run task", { id: "p1" }),
			assistantEntry("Completed first part.", "stop"),
			userEntry("Finish remaining todo.", { synthetic: true }),
			assistantEntry(null, "aborted"),
		]);
		assert.equal(withPrior.length, 2);
		assert.equal(withPrior[1].kind, "reply");
		assert.deepEqual(withPrior[1].stop, { reason: "aborted", errorMessage: undefined });
		assert.deepEqual(replyTexts(withPrior), ["Completed first part."]);

		const bareError = condenseEntries([
			userEntry("Run task", { id: "p2" }),
			assistantEntry(null, "error", { errorMessage: "rate limit" }),
		]);
		assert.equal(bareError.length, 2);
		assert.equal(bareError[1].kind, "reply");
		assert.deepEqual(bareError[1].text, []);
		assert.deepEqual(bareError[1].stop, { reason: "error", errorMessage: "rate limit" });
		assert.equal(bareError[1].provisional, true);
	});
});

describe("condenseLive", () => {
	test("replaces a provisional toolUse fallback while the real answer streams", () => {
		const settled = condenseEntries([
			userEntry("Fix bug", { id: "p1" }),
			assistantEntry("Reading files...", "toolUse", { toolName: "read" }),
		]);
		const live = condenseLive(settled, assistantMsg([{ type: "text", text: "Here is the fix." }], "stop"), false, true);
		assert.equal(live.length, 2);
		assert.equal(live[1].kind, "reply");
		assert.equal(live[1].id, "p1:reply");
		assert.equal(live[1].pending, true);
		assert.deepEqual(replyTexts(live), ["Here is the fix."]);
	});

	test("keeps an already-completed reply visible and appends the follow-up stream below it", () => {
		const settled = condenseEntries([
			userEntry("Give me 5 improvements", { id: "p1" }),
			assistantEntry("Here are the 5 improvements.", "stop"),
			userEntry("Close open todo.", { synthetic: true }),
			assistantEntry(null, "toolUse", { toolName: "todo" }),
		]);
		const live = condenseLive(
			settled,
			assistantMsg([{ type: "text", text: "Reply 1-5 to implement one above." }], "stop"),
			false,
			true,
		);
		assert.equal(live.length, 3);
		assert.equal(live[1].kind, "reply");
		assert.equal(live[1].id, "p1:reply");
		assert.equal(live[2].kind, "reply");
		assert.equal(live[2].id, "p1:reply:1");
		assert.equal(live[2].pending, true);
		assert.deepEqual(replyTexts(live), ["Here are the 5 improvements.", "Reply 1-5 to implement one above."]);
	});

	test("does not append a finished toolUse stream after a completed reply", () => {
		const settled = condenseEntries([
			userEntry("Audit", { id: "p1" }),
			assistantEntry("Full audit.", "stop"),
			userEntry("Close todo.", { synthetic: true }),
		]);
		const live = condenseLive(
			settled,
			assistantMsg([{ type: "text", text: "Marking todo done." }], "toolUse"),
			true,
			true,
		);
		assert.equal(live, settled);
	});
});
