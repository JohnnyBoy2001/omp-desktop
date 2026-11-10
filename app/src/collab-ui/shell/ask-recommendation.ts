/**
 * Which row of a Collab `ask` select request is the recommended option.
 *
 * omp's rich-ask → Collab conversion carries no recommendation (single-select only sends the
 * recommended index as the cursor, which defaults to 0; multi-select sends nothing), so it is
 * recovered from the still-pending `ask` tool call's `questions[].recommended`. omp's degraded
 * select path appends {@link RECOMMENDED_SUFFIX} to the recommended label itself; option labels
 * may also end with that text literally, so a label suffix is trusted only when no pending
 * question matches the request. omp ≥ 18.18.3 asks with an HTML form instead: a radio group's or
 * single select's explicitly preselected option is the recommendation ({@link formRecommendation}).
 */
import type { CollabUiRequest, GuestSnapshot } from "@omp-desktop/collab-client";
import { type AskQuestion, questionsOf, RECOMMENDED_SUFFIX } from "../tool-render/tools/ask";
import { formChoiceGroups } from "../tool-render/tools/ask-form";
import { isRecord, normalizeWs } from "../tool-render/util";

/** omp's guest action rows (extension-ui-controller.ts); option labels colliding with them get " (n)". */
const ASK_ACTION_ROWS = ["Other (type your own)", "Chat about this", "Next →"];
/** omp's degraded select (tools/ask.ts) only reserves its Other row. */
const DEGRADED_RESERVED_ROWS = ["Other (type your own)"];
/** omp's guest form select (extension-ui-controller.ts `#runGuestFormChoice`) reserves Other and Next. */
const FORM_RESERVED_ROWS = ["Other (type your own)", "Next →"];

/** Where the recommended row of a select request comes from. */
export type AskRecommendation =
	/** A pending `ask` question matched: its `recommended` is the only mark (null: none, or matches disagree). */
	| { source: "ask"; index: number | null }
	/** No pending `ask` question matched (degraded/legacy select, subagent ask): omp's label suffix is the mark. */
	| { source: "label" };

const FROM_LABEL: AskRecommendation = { source: "label" };

export interface OptionLabelParts {
	/** Label text without the recommendation suffix. */
	text: string;
	recommended: boolean;
}

/** Same normalization omp applies to model-authored ask text before sending it to guests. */
function sanitizeCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text.replaceAll("\r\n", "\n").replace(/\r+/g, " ");
}

/** omp's `disambiguateDisplayLabels`: sanitized labels made unique against `reserved` and each other. */
function displayLabels(labels: string[], reserved: readonly string[]): string[] {
	const taken = new Set<string>(reserved);
	return labels.map(raw => {
		const base = sanitizeCarriageReturns(raw);
		let candidate = base;
		for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${base} (${suffix})`;
		taken.add(candidate);
		return candidate;
	});
}

function validRecommended(question: AskQuestion): number | undefined {
	const index = question.recommended;
	return index !== undefined && Number.isInteger(index) && index >= 0 && index < question.options.length ? index : undefined;
}

/** Degraded select title: `question`, optionally ` (i/n)` progress, and for multi a `(n selected) ` prefix. */
function degradedTitleMatches(title: string, question: string, multi: boolean): boolean {
	const candidates = multi ? [title, title.replace(/^\(\d+ selected\) /, "")] : [title];
	return candidates.some(
		candidate => candidate.startsWith(question) && /^(?: \(\d+\/\d+\))?$/.test(candidate.slice(question.length)),
	);
}

/** Option rows omp's degraded select shows: multi sends the labels as-is, single badges and de-duplicates them. */
function degradedLabels(question: AskQuestion): string[] {
	const labels = question.options.map(option => sanitizeCarriageReturns(option.label));
	if (question.multi) return labels;
	const recommended = validRecommended(question);
	const badged = labels.map((label, index) =>
		index === recommended && !label.endsWith(RECOMMENDED_SUFFIX) ? label + RECOMMENDED_SUFFIX : label,
	);
	return displayLabels(badged, DEGRADED_RESERVED_ROWS);
}

/**
 * True when omp turned `question` into `request`, through the rich guest dialog or the degraded
 * select: same title and the same leading option rows.
 */
function matches(question: AskQuestion, title: string, labels: string[], markableCount: number | undefined): boolean {
	if (markableCount !== undefined && markableCount !== question.options.length) return false;
	if (labels.length < question.options.length) return false;
	const sameRows = (expected: string[]): boolean => expected.every((label, index) => labels[index] === label);
	const text = sanitizeCarriageReturns(question.question);
	if (title === text && sameRows(displayLabels(question.options.map(option => option.label), ASK_ACTION_ROWS))) return true;
	return degradedTitleMatches(title, text, question.multi) && sameRows(degradedLabels(question));
}

/**
 * Recommendation for a radio select from pending HTML-form asks: a radio group or single select whose
 * option rows are the request's rows (plus omp's trailing Other row) marks its explicitly preselected
 * option (null: none, or matches disagree).
 * Undefined when no group matches.
 */
function formRecommendation(labels: string[], askArgs: readonly unknown[]): AskRecommendation | undefined {
	let index: number | null | undefined;
	for (const args of askArgs) {
		if (!isRecord(args) || typeof args.html !== "string") continue;
		for (const group of formChoiceGroups(args.html)) {
			const rows = displayLabels(group.labels, FORM_RESERVED_ROWS);
			const extra = labels.length - rows.length;
			if (rows.length === 0 || extra < 0 || extra > 1) continue;
			if (!rows.every((row, i) => normalizeWs(labels[i]!) === row)) continue;
			if (index !== undefined && index !== group.checked) return { source: "ask", index: null };
			index = group.checked;
		}
	}
	return index === undefined ? undefined : { source: "ask", index };
}

/**
 * Recommendation for `request` derived from pending `ask` call arguments. When questions match,
 * the index is their `recommended`, or null when one has none or they disagree (never guessed
 * from `initialIndex`); appended action rows (Other/Chat/Next/Done) lie beyond the question's
 * options and are never returned. With no match the label suffix decides.
 */
export function recommendationFromAskArgs(request: CollabUiRequest, askArgs: readonly unknown[]): AskRecommendation {
	if (request.kind !== "select") return FROM_LABEL;
	const labels = request.options.map(option => (typeof option === "string" ? option : option.label));
	let matched = false;
	let found: number | null = null;
	for (const args of askArgs) {
		if (!isRecord(args)) continue;
		for (const question of questionsOf(args)) {
			if (!matches(question, request.title, labels, request.markableCount)) continue;
			const index = validRecommended(question);
			// A matching question without a usable recommendation, or one disagreeing with another match: unknown.
			if (index === undefined || (matched && found !== index)) return { source: "ask", index: null };
			matched = true;
			found = index;
		}
	}
	if (matched) return { source: "ask", index: found };
	return (request.selectionMarker === "radio" ? formRecommendation(labels, askArgs) : undefined) ?? FROM_LABEL;
}

/** Arguments of `ask` calls still awaiting a result: running tools, the stream ghost, and unanswered transcript calls. */
export function pendingAskArgs(snapshot: GuestSnapshot): unknown[] {
	const out: unknown[] = [];
	const seen = new Set<string>();
	for (const tool of snapshot.activeTools.values()) {
		if (tool.toolName !== "ask") continue;
		seen.add(tool.toolCallId);
		out.push(tool.args);
	}
	const answered = new Set<string>();
	const assistants = snapshot.stream ? [...snapshot.messages, snapshot.stream] : snapshot.messages;
	for (let i = assistants.length - 1; i >= 0; i--) {
		const message = assistants[i]!;
		if (message.role === "toolResult") {
			answered.add(message.toolCallId);
			continue;
		}
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type !== "toolCall" || part.name !== "ask") continue;
			if (answered.has(part.id) || seen.has(part.id)) continue;
			seen.add(part.id);
			out.push(part.arguments);
		}
	}
	return out;
}

/** Recommendation for `request` from the snapshot's pending `ask` calls. */
export function askRecommendation(request: CollabUiRequest, snapshot: GuestSnapshot | null): AskRecommendation {
	if (request.kind !== "select" || snapshot === null) return FROM_LABEL;
	return recommendationFromAskArgs(request, pendingAskArgs(snapshot));
}

/**
 * Display split of one option label; the label sent back to omp is never altered.
 * - Matched `ask`: only the recommended row is badged. A literal " (Recommended)" ending on that
 *   row becomes the badge (not doubled); on any other row it stays visible as plain label text.
 * - No match: a label ending with " (Recommended)" (omp's degraded/legacy select) shows it as the badge.
 */
export function optionLabelParts(label: string, index: number, recommendation: AskRecommendation): OptionLabelParts {
	const recommended = recommendation.source === "ask" ? index === recommendation.index : label.endsWith(RECOMMENDED_SUFFIX);
	if (recommended && label.endsWith(RECOMMENDED_SUFFIX)) return { text: label.slice(0, -RECOMMENDED_SUFFIX.length), recommended };
	return { text: label, recommended };
}
