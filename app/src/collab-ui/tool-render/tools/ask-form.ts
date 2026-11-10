/*
 * `htmlText`, `formOutline` and `formAnswersOf` are ported from oh-my-pi
 * `packages/collab-web/src/tool-render/tools/ask.tsx` (https://github.com/can1357/oh-my-pi @ v18.18.3).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../../LICENSE-oh-my-pi.
 * Changes: exported from a DOM-free module; `formChoiceGroups` added for `AskPanel`'s recommended mark.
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
