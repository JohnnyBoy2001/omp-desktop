/**
 * Pure skill grouping engine (no React, no host): deterministic local classifier, quick-fact
 * trimmer, and sticky-section builder that keeps category headers intact while filtering.
 */
import type { BridgeCommand, SkillGroupEntry } from "../host/types";
import type { SlashCommandSpec, SlashCompletion } from "./slashCompletion";

const SKILL_NAMESPACE = "skill:";

const MAX_QUICK_FACT_CHARS = 92;

export interface SkillSection<C extends SlashCommandSpec = BridgeCommand> {
	category: string;
	colorIndex: number;
	items: Array<{
		item: SlashCompletion<C>;
		flatIndex: number;
		bareName: string;
		quickFact: string;
		source: "llm" | "local";
	}>;
}

export interface BuiltSkillSections<C extends SlashCommandSpec = BridgeCommand> {
	sections: SkillSection<C>[];
	flatItems: SlashCompletion<C>[];
}

export function bareSkillName(name: string): string {
	return name.startsWith(SKILL_NAMESPACE) ? name.slice(SKILL_NAMESPACE.length) : name;
}

export function trimQuickFact(description: string | null | undefined): string {
	const cleaned = (description ?? "").replace(/\s+/g, " ").trim();
	if (!cleaned) return "";
	let stripped = cleaned;
	for (const p of [
		"Use when the user asks to ",
		"Use when the user wants to ",
		"Use whenever the user asks to ",
		"Use whenever the user wants to ",
		"Use when ",
		"Use whenever ",
	]) {
		if (stripped.startsWith(p) && stripped.length > p.length) {
			stripped = stripped.slice(p.length);
			break;
		}
	}
	const dot = stripped.indexOf(". ");
	const sentence = (dot >= 0 ? stripped.slice(0, dot) : stripped).replace(/\.$/, "");
	if (sentence.length <= MAX_QUICK_FACT_CHARS) return sentence;
	const cut = sentence.slice(0, MAX_QUICK_FACT_CHARS - 1);
	const space = cut.lastIndexOf(" ");
	if (space > MAX_QUICK_FACT_CHARS / 2) return `${cut.slice(0, space)}…`;
	return `${cut}…`;
}

function classifyByKeywords(bare: string, desc: string): string | null {
	const nameL = bare.toLowerCase();
	const hay = `${nameL} ${desc.toLowerCase()}`;

	if (
		nameL.startsWith("omp-") ||
		nameL.startsWith("session-") ||
		hay.includes("omp desktop") ||
		hay.includes("omp cli") ||
		hay.includes("~/.omp")
	) {
		return "OMP & Desktop";
	}
	if (
		["release", "deploy", "pulse", "cdn", "csp", "rollout"].some(n => nameL.includes(n)) ||
		["release train", "production pipeline", "csp.json"].some(n => hay.includes(n))
	) {
		return "Releases & Deploy";
	}
	if (
		["pr-", "commit", "worktree", "git-", "pipeline", "full-send"].some(n => nameL.includes(n)) ||
		["pull request", "azure devops pipeline", "git worktree"].some(n => hay.includes(n))
	) {
		return "Git & PRs";
	}
	if (
		["test", "repro", "debug", "validator", "eval", "lint"].some(n => nameL.includes(n)) ||
		["reproduce", "validate, test, eval"].some(n => hay.includes(n))
	) {
		return "Testing & Debug";
	}
	if (
		["database", "kusto", "sql", "query", "icm"].some(n => nameL.includes(n)) ||
		["kusto", "dataverse", "telemetry"].some(n => hay.includes(n))
	) {
		return "Data & Queries";
	}
	if (
		["doc", "podcast", "meeting", "bookmark", "messaging", "wiki", "plan"].some(n => nameL.includes(n)) ||
		["docx/pdf", "meeting transcript", "browser bookmarks", "teams"].some(n => hay.includes(n))
	) {
		return "Docs & Comms";
	}
	return null;
}

function firstHyphenPrefix(bare: string): string | null {
	const idx = bare.indexOf("-");
	return idx >= 2 ? bare.slice(0, idx).toLowerCase() : null;
}

function titleCasePrefix(prefix: string): string {
	if (prefix.length <= 3 && /^[a-z]+$/.test(prefix)) return prefix.toUpperCase();
	return `${prefix[0]!.toUpperCase()}${prefix.slice(1)}`;
}

/** Synchronous local fallback matching the host's rules so the popup renders grouped on frame 1. */
export function classifySkillsLocal(
	skills: readonly { name: string; description?: string | null }[],
): Record<string, SkillGroupEntry> {
	const prelim = new Map<string, { category: string | null; quickFact: string }>();
	const prefixCounts = new Map<string, number>();

	for (const skill of skills) {
		const bare = bareSkillName(skill.name);
		const desc = skill.description ?? "";
		const category = classifyByKeywords(bare, desc);
		if (!category) {
			const prefix = firstHyphenPrefix(bare);
			if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
		}
		prelim.set(skill.name, { category, quickFact: trimQuickFact(desc) });
	}

	const out: Record<string, SkillGroupEntry> = {};
	for (const skill of skills) {
		const bare = bareSkillName(skill.name);
		const row = prelim.get(skill.name);
		let category = row?.category ?? null;
		if (!category) {
			const prefix = firstHyphenPrefix(bare);
			category = prefix && (prefixCounts.get(prefix) ?? 0) >= 2 ? titleCasePrefix(prefix) : "General";
		}
		out[skill.name] = {
			category,
			quickFact: row?.quickFact ?? "",
			source: "local",
		};
	}
	return out;
}

function stableCategoryColor(category: string): number {
	let hash = 0;
	for (let i = 0; i < category.length; i++) {
		hash = (hash * 31 + category.charCodeAt(i)) | 0;
	}
	return Math.abs(hash) % 6;
}

/**
 * Groups ranked slash skill completions into sticky sections while preserving match ordering.
 * When `isFiltered` is true, the section containing the highest-scoring match floats to the top.
 */
export function buildSkillSections<C extends SlashCommandSpec>(
	items: readonly SlashCompletion<C>[],
	entries: Readonly<Record<string, SkillGroupEntry>>,
	preferredCategories: readonly string[],
	isFiltered: boolean,
): BuiltSkillSections<C> {
	if (items.length === 0) return { sections: [], flatItems: [] };

	const localFallback = classifySkillsLocal(
		items.map(i => ({ name: i.value, description: i.command?.description ?? i.description })),
	);

	const byCategory = new Map<
		string,
		{
			bestScore: number;
			rows: Array<{ item: SlashCompletion<C>; bareName: string; quickFact: string; source: "llm" | "local" }>;
		}
	>();

	for (const item of items) {
		const meta = entries[item.value] ?? entries[item.command?.name ?? ""] ?? localFallback[item.value];
		const category = meta?.category || "General";
		const quickFact = meta?.quickFact || trimQuickFact(item.command?.description ?? item.description);
		const source = meta?.source ?? "local";
		let bucket = byCategory.get(category);
		if (!bucket) {
			bucket = { bestScore: item.score, rows: [] };
			byCategory.set(category, bucket);
		} else if (item.score > bucket.bestScore) {
			bucket.bestScore = item.score;
		}
		bucket.rows.push({
			item,
			bareName: bareSkillName(item.value),
			quickFact,
			source,
		});
	}

	const preferredRank = new Map<string, number>();
	preferredCategories.forEach((cat, idx) => {
		if (!preferredRank.has(cat)) preferredRank.set(cat, idx);
	});

	const orderedCategories = [...byCategory.keys()].sort((a, b) => {
		if (isFiltered) {
			const scoreDiff = (byCategory.get(b)?.bestScore ?? 0) - (byCategory.get(a)?.bestScore ?? 0);
			if (scoreDiff !== 0) return scoreDiff;
		}
		const aPref = preferredRank.get(a);
		const bPref = preferredRank.get(b);
		if (aPref !== undefined && bPref !== undefined) return aPref - bPref;
		if (aPref !== undefined) return -1;
		if (bPref !== undefined) return 1;
		if (a === "General" && b !== "General") return 1;
		if (b === "General" && a !== "General") return -1;
		return a.localeCompare(b);
	});

	const sections: SkillSection<C>[] = [];
	const flatItems: SlashCompletion<C>[] = [];
	let flatIndex = 0;

	for (const category of orderedCategories) {
		const bucket = byCategory.get(category);
		if (!bucket || bucket.rows.length === 0) continue;
		const sectionItems = bucket.rows.map(row => {
			flatItems.push(row.item);
			return { ...row, flatIndex: flatIndex++ };
		});
		sections.push({
			category,
			colorIndex: stableCategoryColor(category),
			items: sectionItems,
		});
	}

	return { sections, flatItems };
}
