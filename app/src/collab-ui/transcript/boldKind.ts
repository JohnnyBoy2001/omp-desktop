/**
 * Semantic kind of a Markdown `<strong>` in agent replies (Settings → Bold colors), decided while rendering from the
 * token tree; transcript.css colours each `tr-b-<kind>` class from the chat palette. DOM-free so `node --test` covers it
 * (boldKind.test.ts).
 */
export type BoldKind = "danger" | "warn" | "ok" | "num" | "label" | "default";

/** A Markdown token as far as classification needs it (the vendored marked tokens match this shape). */
export interface BoldToken {
	type: string;
	text?: string;
	tokens?: readonly BoldToken[];
}

/** Status words, whole words, case-insensitive; checked in this order. */
const STATUS: ReadonlyArray<readonly [RegExp, BoldKind]> = [
	[/\b(?:fail|failed|failing|error|errors|broken|blocked|crash)\b/i, "danger"],
	[/\b(?:risk|warning|caution|breaking|deprecated)\b/i, "warn"],
	[/\b(?:done|pass|passed|passes|fixed|works|working|success|succeeded|resolved)\b/i, "ok"],
];

/** A quantity: the text starts with a digit, optionally after `~`, `$`, `+` or `-`. */
const QUANTITY = /^[~$+-]?\d/;

/**
 * Kind of a bold with this (raw Markdown) text. Precedence: status word → quantity → label (the bold opens its
 * paragraph or list item, `leading`) → default.
 */
export function boldKind(text: string, leading: boolean): BoldKind {
	const value = text.trim();
	for (const [pattern, kind] of STATUS) if (pattern.test(value)) return kind;
	if (QUANTITY.test(value)) return "num";
	return leading ? "label" : "default";
}

/**
 * The `strong` token that is the first content of a paragraph's or list item's tokens, if any. Blank text and a task
 * checkbox do not count as content; a tight list item's text token and a loose one's first paragraph are looked into.
 */
export function leadingStrong(tokens: readonly BoldToken[]): BoldToken | undefined {
	for (const token of tokens) {
		if (token.type === "checkbox" || token.type === "space") continue;
		if (token.type === "text" && !token.tokens?.length && !token.text?.trim()) continue;
		if (token.type === "strong") return token;
		if ((token.type === "text" || token.type === "paragraph") && token.tokens) return leadingStrong(token.tokens);
		return undefined;
	}
	return undefined;
}

/** Opening tag of a rendered bold: `<strong class="tr-b-<kind>">` in agent replies, a bare `<strong>` in user messages. */
export function strongOpenTag(text: string, leading: boolean, classify: boolean): string {
	return classify ? `<strong class="tr-b-${boldKind(text, leading)}">` : "<strong>";
}
