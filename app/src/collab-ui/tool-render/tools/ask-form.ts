/*
 * `htmlText`, `formOutline` and `formAnswersOf` are ported from oh-my-pi
 * `packages/collab-web/src/tool-render/tools/ask.tsx` (https://github.com/can1357/oh-my-pi @ v18.18.3).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../../LICENSE-oh-my-pi.
 * Changes: exported from a DOM-free module; `formChoiceGroups` added for `AskPanel`'s recommended mark;
 * `formMatchesRequest` and `formContextHtml` added for `AskPanel`'s context section.
 */
/**
 * omp ≥ 18.18.3 `ask` calls carry one HTML `<form>` (`{ html }`) and are answered with
 * `details.answers[]`; older `{ questions[] }` calls are handled in `ask.tsx`.
 */
import { isRecord, normalizeWs, str } from "../util.ts";

/** One named field's question and its answer text, as omp records them. */
export interface FormAnswer {
	question: string;
	answer: string;
}

/** A radio group or single `<select>`: enabled option labels in order and the explicitly preselected one. */
export interface FormChoiceGroup {
	labels: string[];
	checked: number | null;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Text content of an HTML fragment: tags dropped, common entities decoded, whitespace folded. */
export function htmlText(fragment: string): string {
	const decoded = fragment
		.replace(/<[^>]*>?/g, " ")
		.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
			if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? entity;
			const point = code[1] === "x" || code[1] === "X" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
			return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
		});
	return normalizeWs(decoded);
}

/** Value of attribute `name` in a tag's attribute text; null when absent. */
function attr(attrs: string, name: string): string | null {
	const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs);
	return match ? (match[1] ?? match[2] ?? match[3] ?? "") : null;
}

/** True when the tag has boolean attribute `name` (quoted values are ignored). */
function hasAttr(attrs: string, name: string): boolean {
	return new RegExp(`(?:^|\\s)${name}(?=[\\s=/]|$)`, "i").test(attrs.replace(/"[^"]*"|'[^']*'/g, '""'));
}

/**
 * Coarse outline of a (possibly still streaming) form without a DOM: fieldset
 * legends, else the captions and labels before its first control, plus how
 * many distinct named controls it has.
 */
export function formOutline(html: string): { headings: string[]; fields: number } {
	const names = new Set<string>();
	for (const match of html.matchAll(/<(input|select|textarea)\b([^>]*)>?/gi)) {
		const attrs = match[2] ?? "";
		if (/\btype\s*=\s*["']?(hidden|submit|button|reset|image)\b/i.test(attrs)) continue;
		const name = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
		const value = name?.[1] ?? name?.[2] ?? name?.[3];
		if (value) names.add(value);
	}
	const legends = [...html.matchAll(/<legend\b[^>]*>([\s\S]*?)(?:<\/legend>|$)/gi)]
		.map(match => htmlText(match[1] ?? ""))
		.filter(Boolean);
	if (legends.length > 0) return { headings: legends, fields: names.size };
	const first = /<(?:p|label|h[1-6])\b[^>]*>([\s\S]*?)(?:<(?:input|select|textarea|\/p|\/label|\/h[1-6])\b|$)/i.exec(
		html,
	);
	const caption = first ? htmlText(first[1] ?? "") : "";
	return { headings: caption ? [caption] : [], fields: names.size };
}

/** Answers from `result.details`; null when the result carries none (error, cancel, `questions[]` asks). */
export function formAnswersOf(details: Record<string, unknown> | null): FormAnswer[] | null {
	if (!details || !Array.isArray(details.answers)) return null;
	const out: FormAnswer[] = [];
	for (const entry of details.answers) {
		if (!isRecord(entry)) continue;
		const question = str(entry.question);
		const answer = str(entry.answer);
		if (question !== null && answer !== null) out.push({ question, answer });
	}
	return out;
}

/**
 * Radio groups and single `<select>`s of a form, labelled the way omp's Collab select rows are:
 * a radio's wrapping `<label>`, else `<label for>`, `aria-label`, `title`, then its value; an
 * option's text, else its value. Disabled options are dropped. `checked` is only an explicit
 * `checked`/`selected` (the last one wins), never a single select's implicit first option.
 */
export function formChoiceGroups(html: string): FormChoiceGroup[] {
	const labels = [...html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)];
	const labelFor = new Map<string, string>();
	for (const label of labels) {
		const id = attr(label[1] ?? "", "for");
		if (id && !labelFor.has(id)) labelFor.set(id, htmlText(label[2] ?? ""));
	}
	const groups: FormChoiceGroup[] = [];
	const radios = new Map<string, FormChoiceGroup>();
	for (const input of html.matchAll(/<input\b([^>]*)>/gi)) {
		const attrs = input[1] ?? "";
		if (attr(attrs, "type")?.toLowerCase() !== "radio" || hasAttr(attrs, "disabled")) continue;
		const name = attr(attrs, "name") ?? "";
		const at = input.index ?? 0;
		const wrap = labels.find(label => (label.index ?? 0) < at && at < (label.index ?? 0) + label[0].length);
		const id = attr(attrs, "id");
		const text =
			(wrap ? htmlText(wrap[2] ?? "") : "") ||
			(id ? (labelFor.get(id) ?? "") : "") ||
			normalizeWs(attr(attrs, "aria-label") ?? attr(attrs, "title") ?? "") ||
			(attr(attrs, "value") ?? "on");
		let group = radios.get(name);
		if (!group) {
			group = { labels: [], checked: null };
			radios.set(name, group);
			groups.push(group);
		}
		if (hasAttr(attrs, "checked")) group.checked = group.labels.length;
		group.labels.push(text);
	}
	for (const select of html.matchAll(/<select\b([^>]*)>([\s\S]*?)(?:<\/select>|$)/gi)) {
		if (hasAttr(select[1] ?? "", "multiple")) continue;
		const group: FormChoiceGroup = { labels: [], checked: null };
		for (const option of (select[2] ?? "").matchAll(/<option\b([^>]*)>([\s\S]*?)(?=<option\b|<\/option>|$)/gi)) {
			const attrs = option[1] ?? "";
			if (hasAttr(attrs, "disabled")) continue;
			if (hasAttr(attrs, "selected")) group.checked = group.labels.length;
			group.labels.push(htmlText(option[2] ?? "") || (attr(attrs, "value") ?? ""));
		}
		groups.push(group);
	}
	return groups;
}

/** Strip omp's Collab progress/selection decorators from a request title for comparison against form headings. */
function baseRequestTitle(title: string): string {
	return normalizeWs(title.replace(/^\(\d+ selected\) /, "").replace(/ \(\d+\/\d+\)$/, ""));
}

/** Strip script/style blocks from an HTML fragment before context extraction. */
function stripNonContent(html: string): string {
	return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
}

/** Strip interactive form controls and labels wrapping controls (or with `for=`) from an HTML fragment. */
function stripControls(html: string, stripAllLabels: boolean): string {
	return html
		.replace(/<label\b([^>]*)>[\s\S]*?<\/label>/gi, (full, attrs: string) => {
			if (stripAllLabels || /<(?:input|select|textarea)\b/i.test(full) || attr(attrs, "for") !== null) return "";
			return full;
		})
		.replace(/<(select|textarea|button)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/<input\b[^>]*>/gi, "");
}

/** Drop top-level heading/paragraph/div blocks whose plain text duplicates `normalizedTitle`. */
function dropDuplicateTitleBlock(html: string, normalizedTitle: string): string {
	if (!normalizedTitle) return html;
	return html.replace(/<(p|h[1-6]|div)\b[^>]*>([\s\S]*?)<\/\1>/gi, (full, _tag: string, inner: string) =>
		htmlText(inner) === normalizedTitle ? "" : full,
	);
}

/** True when a form's choice group labels match the leading rows of `optionLabels`. */
function choiceGroupsMatchOptions(html: string, optionLabels: readonly string[]): boolean {
	if (optionLabels.length === 0) return false;
	for (const group of formChoiceGroups(html)) {
		if (group.labels.length === 0 || optionLabels.length < group.labels.length) continue;
		if (group.labels.every((label, i) => normalizeWs(optionLabels[i]!) === label)) return true;
	}
	return false;
}

/** Find the `<fieldset>` matching `normalizedTitle` (by `<legend>`) or `optionLabels`, returning its inner HTML. */
function findMatchingFieldset(body: string, normalizedTitle: string, optionLabels: readonly string[]): string | null {
	const fieldsets = [...body.matchAll(/<fieldset\b[^>]*>([\s\S]*?)<\/fieldset>/gi)].map(m => m[1] ?? "");
	for (const inner of fieldsets) {
		const legend = /<legend\b[^>]*>([\s\S]*?)<\/legend>/i.exec(inner);
		if (legend && htmlText(legend[1] ?? "") === normalizedTitle) return inner;
	}
	if (optionLabels.length > 0) {
		for (const inner of fieldsets) {
			if (choiceGroupsMatchOptions(inner, optionLabels)) return inner;
		}
	}
	return null;
}

/** Find a `<card>` inside `<booldeck>` whose first `<p>` or heading matches `normalizedTitle`. */
function findMatchingCard(body: string, normalizedTitle: string): string | null {
	for (const deck of body.matchAll(/<booldeck\b[^>]*>([\s\S]*?)<\/booldeck>/gi)) {
		for (const card of (deck[1] ?? "").matchAll(/<card\b[^>]*>([\s\S]*?)<\/card>/gi)) {
			const inner = card[1] ?? "";
			const first = /<(?:p|h[1-6])\b[^>]*>([\s\S]*?)<\/(?:p|h[1-6])>/i.exec(inner);
			if (first && htmlText(first[1] ?? "") === normalizedTitle) return inner;
		}
	}
	return null;
}

/** True when `html` appears to be the `<form>` that produced a Collab request with `requestTitle` / `optionLabels`. */
export function formMatchesRequest(html: string, requestTitle: string, optionLabels: readonly string[] = []): boolean {
	const normalizedTitle = baseRequestTitle(requestTitle);
	const body = stripNonContent(html);
	if (normalizedTitle && findMatchingFieldset(body, normalizedTitle, optionLabels) !== null) return true;
	if (choiceGroupsMatchOptions(body, optionLabels)) return true;
	if (normalizedTitle && findMatchingCard(body, normalizedTitle) !== null) return true;
	if (normalizedTitle) {
		for (const label of body.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)) {
			if (htmlText(label[1] ?? "") === normalizedTitle) return true;
		}
	}
	return false;
}

/**
 * Extract non-control context HTML from an `ask` `<form>` for the active Collab request:
 * top-level prose/lists/tables/code blocks outside `<fieldset>`/`<booldeck>`, plus any
 * prose/context inside the matched `<fieldset>` (excluding `<legend>` and controls) or
 * matched `<booldeck>` `<card>` (excluding the card's title block). Blocks duplicating
 * `requestTitle` are omitted. Returns null when no context remains.
 */
export function formContextHtml(
	html: string,
	requestTitle: string,
	optionLabels: readonly string[] = [],
): string | null {
	const normalizedTitle = baseRequestTitle(requestTitle);
	const stripped = stripNonContent(html);
	const formMatch = /<form\b[^>]*>([\s\S]*?)(?:<\/form>|$)/i.exec(stripped);
	const body = formMatch ? (formMatch[1] ?? "") : stripped;

	const formLevelRaw = stripControls(
		body
			.replace(/<fieldset\b[^>]*>[\s\S]*?<\/fieldset>/gi, "")
			.replace(/<booldeck\b[^>]*>[\s\S]*?<\/booldeck>/gi, ""),
		false,
	);
	const formLevel = dropDuplicateTitleBlock(formLevelRaw, normalizedTitle).trim();

	let localLevel = "";
	const matchedFieldset = findMatchingFieldset(body, normalizedTitle, optionLabels);
	if (matchedFieldset !== null) {
		const withoutLegend = matchedFieldset.replace(/<legend\b[^>]*>[\s\S]*?<\/legend>/gi, "");
		localLevel = dropDuplicateTitleBlock(stripControls(withoutLegend, true), normalizedTitle).trim();
	} else if (normalizedTitle) {
		const matchedCard = findMatchingCard(body, normalizedTitle);
		if (matchedCard !== null) {
			let droppedFirst = false;
			const withoutCardTitle = matchedCard.replace(/<(p|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/i, (full, _t: string, inner: string) => {
				if (!droppedFirst && htmlText(inner) === normalizedTitle) {
					droppedFirst = true;
					return "";
				}
				return full;
			});
			localLevel = stripControls(withoutCardTitle, true).trim();
		}
	}

	const combined = [formLevel, localLevel].filter(Boolean).join("\n").trim();
	if (!combined) return null;
	if (!htmlText(combined) && !/<(?:table|pre|hr)\b/i.test(combined)) return null;
	return combined;
}
