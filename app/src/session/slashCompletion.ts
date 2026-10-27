/**
 * Composer slash-command completion, pure (no React, no host): the leading `/command` token, ranking ported from
 * omp's TUI (`packages/tui/src/autocomplete.ts` @ 18.11.1: `subsequenceScore`, `scoreCommandTextMatch`,
 * `buildSlashCommandCompletions`, `collapseSkillNamespace`), and the recently-used list. Desktop differences: equal
 * scores order by recency (most recently sent first) instead of omp's usage counter, a bare `/` lists recent commands
 * first, and short match lists are padded with non-matching commands (see {@link rankSlashCommands}).
 */

/** The part of a bridge `commands.list` entry ranking reads. */
export interface SlashCommandSpec {
	name: string;
	aliases: readonly string[];
	description: string | null;
	source: string;
	inlineHint?: string;
}

/** One popup row, best first. */
export interface SlashCompletion<C extends SlashCommandSpec = SlashCommandSpec> {
	/** Inserted after `/`: the command name, the matched alias, or `skill:` for the collapsed skill group. */
	value: string;
	description: string;
	/** The catalog entry; null for the collapsed `skill:` group row. */
	command: C | null;
	score: number;
}

/** The leading `/token` being typed: `start` = index of `/`, `end` = end of the token, `query` = token text before the caret. */
export interface SlashContext {
	start: number;
	end: number;
	query: string;
}

export const SKILL_NAMESPACE = "skill:";
/** Recently used command names kept (most recent first). */
export const SLASH_RECENT_LIMIT = 50;
/** Match lists shorter than this are padded with non-matching commands (the popup's visible-row budget). */
export const SLASH_MIN_ROWS = 10;

/**
 * The command-name token under the caret, or null: the text (after leading whitespace) starts with `/`, contains no
 * whitespace after it yet (typing a space enters arguments), and the caret sits after the `/`.
 */
export function slashContext(text: string, caret: number): SlashContext | null {
	const start = text.length - text.trimStart().length;
	if (text[start] !== "/") return null;
	if (/\s/.test(text.slice(start + 1))) return null;
	if (caret <= start || caret > text.length) return null;
	return { start, end: text.length, query: text.slice(start + 1, caret) };
}

/** Replaces the command token with `/<value> ` (`/skill:` without the space, so the skills expand), caret after it. */
export function applySlashCompletion(text: string, ctx: SlashContext, value: string): { text: string; caret: number } {
	const insert = value === SKILL_NAMESPACE ? `/${value}` : `/${value} `;
	return { text: text.slice(0, ctx.start) + insert + text.slice(ctx.end), caret: ctx.start + insert.length };
}

/** The canonical name of the command `token` names (name or alias, exact), or null when it is not in the catalog. */
export function canonicalSlashCommand(commands: readonly SlashCommandSpec[], token: string): string | null {
	if (!token) return null;
	return (
		commands.find(c => c.name === token)?.name ?? commands.find(c => c.aliases.includes(token))?.name ?? null
	);
}

/** `recent` with `name` moved to the front, capped at {@link SLASH_RECENT_LIMIT}. */
export function pushRecent(recent: readonly string[], name: string): string[] {
	return [name, ...recent.filter(entry => entry !== name)].slice(0, SLASH_RECENT_LIMIT);
}

function subsequenceMatch(query: string, target: string): boolean {
	if (query.length === 0) return true;
	if (query.length > target.length) return false;
	let qi = 0;
	for (let ti = 0; ti < target.length && qi < query.length; ti++) {
		if (query[qi] === target[ti]) qi++;
	}
	return qi === query.length;
}

/** Tiered match (lower-cased inputs): exact 100, prefix 80, substring 60, ordered subsequence 40 − 5·gaps (min 1), else 0. */
export function subsequenceScore(query: string, target: string): number {
	if (query.length === 0) return 1;
	if (target === query) return 100;
	if (target.startsWith(query)) return 80;
	if (target.includes(query)) return 60;
	// gaps = matched pairs that are not adjacent in the target (not the number of skipped characters).
	let qi = 0;
	let gaps = 0;
	let lastMatchIdx = -1;
	for (let ti = 0; ti < target.length && qi < query.length; ti++) {
		if (query[qi] === target[ti]) {
			if (lastMatchIdx >= 0 && ti - lastMatchIdx > 1) gaps++;
			lastMatchIdx = ti;
			qi++;
		}
	}
	if (qi !== query.length) return 0;
	return Math.max(1, 40 - gaps * 5);
}

/** Name match (lower-cased inputs): empty query 1, exact 1000, prefix 900, else {@link subsequenceScore}. */
export function nameScore(query: string, target: string): number {
	if (query.length === 0) return 1;
	if (query === target) return 1000;
	if (target.startsWith(query)) return 900;
	return subsequenceMatch(query, target) ? subsequenceScore(query, target) : 0;
}

/** Exact/leading-prefix tier of an ordinary command name or alias. */
function commandBreakoutTier(query: string, target: string): number {
	if (query === target) return 1000;
	if (target.startsWith(query)) return 900;
	return 0;
}

/** Bare skill name matched from its start or from the start of any hyphen-delimited segment. */
function skillBareNameBreakoutTier(query: string, bareName: string): number {
	if (query.length === 0) return 0;
	if (query === bareName) return 1000;
	if (bareName.startsWith(query)) return 900;
	let segmentStart = 0;
	while (segmentStart < bareName.length) {
		while (segmentStart < bareName.length && bareName.charCodeAt(segmentStart) !== 45) segmentStart += 1;
		segmentStart += 1;
		if (segmentStart >= bareName.length) break;
		if (bareName.startsWith(query, segmentStart)) {
			let segmentEnd = segmentStart;
			while (segmentEnd < bareName.length && bareName.charCodeAt(segmentEnd) !== 45) segmentEnd += 1;
			return query.length === segmentEnd - segmentStart ? 1000 : 900;
		}
	}
	return 0;
}

interface Candidate<C> {
	name: string;
	aliases: readonly string[];
	description: string;
	command: C | null;
	order: number;
}

/**
 * Unless the query is inside the `skill:` namespace, skills collapse into the `skill:` `group` row (shown while the
 * query is a prefix of `skill:`, the empty query included). A skill breaks out only when its bare name (or a hyphen
 * segment) matches at a tier strictly above every ordinary command name/alias's exact/prefix tier.
 */
function collapseSkills<C>(candidates: Candidate<C>[], query: string, group: Candidate<C> | null): Candidate<C>[] {
	if (group === null || query.startsWith(SKILL_NAMESPACE)) return candidates;
	const approachesNamespace = SKILL_NAMESPACE.startsWith(query);
	let commandTier = 0;
	if (!approachesNamespace) {
		for (const c of candidates) {
			if (c.name.startsWith(SKILL_NAMESPACE)) continue;
			commandTier = Math.max(commandTier, commandBreakoutTier(query, c.name.toLowerCase()));
			for (const alias of c.aliases) commandTier = Math.max(commandTier, commandBreakoutTier(query, alias.toLowerCase()));
			if (commandTier === 1000) break;
		}
	}
	const rest = candidates.filter(
		c =>
			!c.name.startsWith(SKILL_NAMESPACE) ||
			(!approachesNamespace &&
				skillBareNameBreakoutTier(query, c.name.slice(SKILL_NAMESPACE.length).toLowerCase()) > commandTier),
	);
	if (approachesNamespace) rest.push(group);
	return rest;
}

/** Display description: a file command's argument hint is prefixed like the TUI (`<hint> - <description>`). */
function displayDescription(command: SlashCommandSpec): string {
	const description = command.description ?? "";
	if (command.source !== "file" || !command.inlineHint) return description;
	return description ? `${command.inlineHint} - ${description}` : command.inlineHint;
}

/**
 * The popup rows for `query` (the token after `/`, before the caret), best first.
 * - Empty query: recently used commands (`recent`, canonical names, most recent first), then the `skill:` group, then
 *   the rest in catalog order.
 * - Otherwise every positive match: score descending, then recency, then catalog order. An exact match does not hide
 *   the rest. Each command yields one row; an alias replaces it only when the alias scores strictly higher.
 * - 1 to {@link SLASH_MIN_ROWS} − 1 matches are padded (score 0) with commands not shown yet, recent first, then
 *   catalog order: ordinary commands and the `skill:` group, or the other skills inside the `skill:` namespace.
 *   No match stays empty, so Enter sends an unknown `/token` as typed instead of running an unrelated command.
 */
export function rankSlashCommands<C extends SlashCommandSpec>(
	commands: readonly C[],
	query: string,
	recent: readonly string[] = [],
): SlashCompletion<C>[] {
	const q = query.toLowerCase();
	const recency = new Map<string, number>();
	recent.forEach((name, index) => {
		if (!recency.has(name)) recency.set(name, index);
	});
	const all: Candidate<C>[] = commands.map((command, order) => ({
		name: command.name,
		aliases: command.aliases.filter(alias => alias.length > 0),
		description: command.description ?? "",
		command,
		order,
	}));
	const skillCount = all.filter(c => c.name.startsWith(SKILL_NAMESPACE)).length;
	const group: Candidate<C> | null =
		skillCount === 0
			? null
			: {
					name: SKILL_NAMESPACE,
					aliases: [],
					description: `${skillCount} skill${skillCount === 1 ? "" : "s"}`,
					command: null,
					order: all.length,
				};
	type Row = SlashCompletion<C> & { recency: number; order: number };
	const toRow = (c: Candidate<C>, value: string, score: number): Row => ({
		value,
		description: c.command ? displayDescription(c.command) : c.description,
		command: c.command,
		score,
		// Not recently used ranks after every recent entry (a finite value keeps the comparator subtraction-safe).
		recency: (c.command && recency.get(c.name)) ?? recent.length,
		order: c.order,
	});
	const rows: Row[] = [];
	for (const c of collapseSkills(all, q, group)) {
		const lowerName = c.name.toLowerCase();
		const isSkill = lowerName.startsWith(SKILL_NAMESPACE);
		const byName =
			q.length === 0 && isSkill
				? 950
				: isSkill
					? Math.max(nameScore(q, lowerName), skillBareNameBreakoutTier(q, lowerName.slice(SKILL_NAMESPACE.length)))
					: nameScore(q, lowerName);
		const lowerDesc = c.description.toLowerCase();
		const byDescription = lowerDesc && subsequenceMatch(q, lowerDesc) ? subsequenceScore(q, lowerDesc) * 0.5 : 0;
		let score = Math.max(byName, byDescription);
		let value = c.name;
		if (q.length > 0) {
			for (const alias of c.aliases) {
				if (alias === c.name) continue;
				const aliasScore = nameScore(q, alias.toLowerCase());
				if (aliasScore === 0 || aliasScore <= score) continue;
				score = aliasScore;
				value = alias;
			}
		}
		if (score > 0) rows.push(toRow(c, value, score));
	}
	// Desktop deviation: on a bare `/` recently used commands lead (above the `skill:` group's 950).
	const recentFirst = (row: Row): number => (q.length === 0 && row.recency < recent.length ? 1 : 0);
	rows.sort(
		(a, b) => recentFirst(b) - recentFirst(a) || b.score - a.score || a.recency - b.recency || a.order - b.order,
	);
	if (rows.length > 0 && rows.length < SLASH_MIN_ROWS) {
		const shown = new Set(rows.map(row => row.command));
		const pool = q.startsWith(SKILL_NAMESPACE)
			? all.filter(c => c.name.startsWith(SKILL_NAMESPACE))
			: [...all.filter(c => !c.name.startsWith(SKILL_NAMESPACE)), ...(group ? [group] : [])];
		const padding = pool
			.filter(c => !shown.has(c.command))
			.map(c => toRow(c, c.name, 0))
			.sort((a, b) => a.recency - b.recency || a.order - b.order);
		rows.push(...padding.slice(0, SLASH_MIN_ROWS - rows.length));
	}
	return rows.map(({ recency: _recency, order: _order, ...row }) => row);
}
