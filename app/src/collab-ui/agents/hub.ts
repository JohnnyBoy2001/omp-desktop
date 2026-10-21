/*
 * Agent Hub projection and formatting, ported from oh-my-pi
 * `packages/tui/src/overlays/{agent-hub,agent-hub-renderer,agent-hub-projection}.ts`,
 * `packages/coding-agent/src/config/model-roles.ts`, `packages/tui/src/thinking.ts`,
 * `packages/tui/src/theme/symbols.ts` (unicode set), `packages/tui/src/chrome/local-date.ts` and
 * `packages/utils/src/format.ts` (https://github.com/can1357/oh-my-pi @ v18.11.1,
 * 7cc912940b107eb2d771b0d106c640a8eddc9edf).
 * Copyright (c) 2025 Mario Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc.
 * MIT License — see ../LICENSE-oh-my-pi.
 * Changes: rows are collab `AgentSnapshot`s keyed by id (not registry records); metrics come only from
 * the task progress payload; role metadata is the built-in table (the guest has no role settings);
 * width fitting is left to CSS except the child-name preview.
 */
import type { AgentProgress, AgentSnapshot } from "@omp-desktop/collab-client";

export type AgentStatus = AgentSnapshot["status"];

/** Identity of the ambient main session in the omp agent roster. */
export const MAIN_AGENT_ID = "Main";

/** Status order of the roster sort and of the header counts. */
export const STATUSES = ["running", "idle", "parked", "aborted"] as const satisfies readonly AgentStatus[];
const STATUS_ORDER: Record<AgentStatus, number> = { running: 0, idle: 1, parked: 2, aborted: 3 };

/** Status glyph per roster status (filled = live session, hollow = parked). */
export const STATUS_GLYPH: Record<AgentStatus, string> = { running: "●", idle: "●", parked: "○", aborted: "■" };

/** Child names the inspector previews before summarizing the rest. */
const CHILD_PREVIEW = 12;

// ── Ordering ────────────────────────────────────────────────────────────

function compareRosterAgents(a: AgentSnapshot, b: AgentSnapshot): number {
	return STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.lastActivity - a.lastActivity || a.id.localeCompare(b.id);
}

/**
 * Rank memory of an open hub: the first non-empty roster is ranked by status, then recency, then id, and that
 * order stays fixed so rows do not jump on heartbeats; each later batch of newcomers is ranked the same way and
 * placed above every row already on screen (negative ranks).
 */
export interface RosterRank {
	order: Map<string, number> | null;
	next: number;
}

/** Theme tone per roster status (`agent-hub-renderer.ts` `STATUS_TONE`). */
export const STATUS_TONE: Record<AgentStatus, RoleColor> = {
	running: "accent",
	idle: "success",
	parked: "muted",
	aborted: "error",
};

/** Flat roster order. Mutates `rank` (idempotent for an unchanged roster). */
export function rankRoster(agents: readonly AgentSnapshot[], rank: RosterRank): AgentSnapshot[] {
	const refs = [...agents];
	if (rank.order === null) {
		refs.sort(compareRosterAgents);
		if (refs.length > 0) rank.order = new Map(refs.map((ref, index) => [ref.id, index]));
		return refs;
	}
	const order = rank.order;
	const ids = new Set(refs.map(ref => ref.id));
	for (const id of [...order.keys()]) if (!ids.has(id)) order.delete(id);
	const newcomers = refs.filter(ref => !order.has(ref.id)).sort(compareRosterAgents);
	for (let i = newcomers.length - 1; i >= 0; i--) order.set(newcomers[i].id, --rank.next);
	return refs.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

export interface AgentTree {
	rows: AgentSnapshot[];
	depthById: Map<string, number>;
	parentById: Map<string, string>;
	lastSiblingById: Map<string, boolean>;
	maxDepth: number;
}

/** Parent-before-child projection preserving initial subtree rank and prepending new siblings. */
export function projectAgentTree(refs: readonly AgentSnapshot[], rank: ReadonlyMap<string, number> | null): AgentTree {
	const ids = new Set<string>();
	const operationalIndex = new Map<string, number>();
	for (let i = 0; i < refs.length; i++) {
		ids.add(refs[i].id);
		operationalIndex.set(refs[i].id, i);
	}

	const parentById = new Map<string, string>();
	const children = new Map<string, AgentSnapshot[]>();
	for (const ref of refs) {
		const parent = ref.parentId && ref.parentId !== MAIN_AGENT_ID && ids.has(ref.parentId) ? ref.parentId : MAIN_AGENT_ID;
		parentById.set(ref.id, parent);
		const siblings = children.get(parent);
		if (siblings) siblings.push(ref);
		else children.set(parent, [ref]);
	}

	// A tree group occupies the position of its earliest operational row (iterative: stack-safe on deep lineage).
	const subtreeOrder = new Map<string, number>();
	const visiting = new Set<string>();
	const ranked = new Set<string>();
	for (const start of refs) {
		if (ranked.has(start.id)) continue;
		const stack: Array<{ ref: AgentSnapshot; expanded: boolean }> = [{ ref: start, expanded: false }];
		while (stack.length > 0) {
			const current = stack.pop();
			if (!current) continue;
			if (current.expanded) {
				let order = operationalIndex.get(current.ref.id) ?? Number.MAX_SAFE_INTEGER;
				const parentRank = rank?.get(current.ref.id);
				for (const child of children.get(current.ref.id) ?? []) {
					const childRank = rank?.get(child.id);
					// A child spawned later cannot move an existing parent's group.
					if (parentRank !== undefined && childRank !== undefined && childRank < 0 && childRank < parentRank) continue;
					order = Math.min(order, subtreeOrder.get(child.id) ?? Number.MAX_SAFE_INTEGER);
				}
				subtreeOrder.set(current.ref.id, order);
				visiting.delete(current.ref.id);
				ranked.add(current.ref.id);
				continue;
			}
			if (ranked.has(current.ref.id) || visiting.has(current.ref.id)) continue;
			visiting.add(current.ref.id);
			stack.push({ ref: current.ref, expanded: true });
			const descendants = children.get(current.ref.id);
			if (!descendants) continue;
			for (let i = descendants.length - 1; i >= 0; i--) {
				const child = descendants[i];
				if (!ranked.has(child.id) && !visiting.has(child.id)) stack.push({ ref: child, expanded: false });
			}
		}
	}
	const max = Number.MAX_SAFE_INTEGER;
	for (const siblings of children.values()) {
		siblings.sort(
			(a, b) =>
				(subtreeOrder.get(a.id) ?? max) - (subtreeOrder.get(b.id) ?? max) ||
				(operationalIndex.get(a.id) ?? max) - (operationalIndex.get(b.id) ?? max),
		);
	}

	const lastSiblingById = new Map<string, boolean>();
	for (const siblings of children.values()) {
		for (let i = 0; i < siblings.length; i++) lastSiblingById.set(siblings[i].id, i === siblings.length - 1);
	}

	const rows: AgentSnapshot[] = [];
	const visited = new Set<string>();
	const depthById = new Map<string, number>();
	let maxDepth = 0;
	const visit = (root: AgentSnapshot, rootDepth: number): void => {
		const stack: Array<{ ref: AgentSnapshot; depth: number }> = [{ ref: root, depth: rootDepth }];
		while (stack.length > 0) {
			const current = stack.pop();
			if (!current || visited.has(current.ref.id)) continue;
			visited.add(current.ref.id);
			depthById.set(current.ref.id, current.depth);
			maxDepth = Math.max(maxDepth, current.depth);
			rows.push(current.ref);
			const descendants = children.get(current.ref.id);
			if (!descendants) continue;
			for (let i = descendants.length - 1; i >= 0; i--) stack.push({ ref: descendants[i], depth: current.depth + 1 });
		}
	};
	for (const root of children.get(MAIN_AGENT_ID) ?? []) visit(root, 0);
	// Parent cycles remain visible as roots instead of disappearing.
	for (const ref of refs) visit(ref, 0);
	return { rows, depthById, parentById, lastSiblingById, maxDepth };
}

const TREE_SEGMENT_WIDTH = 4;
const TREE_DETAIL_BASE_INDENT = 4;

/**
 * `tree`-style ancestry prefix for a row. The identity line carries the node's branch (`├── ` / `└── `);
 * continuation lines replace it with a rail only while a later sibling still needs it. A bare top-level parent
 * has no rail column, so its children's connectors sit directly under its glyph.
 */
export function treePrefix(id: string, tree: AgentTree, continuation: boolean): string {
	if ((tree.depthById.get(id) ?? 0) === 0) return "";
	const last = tree.lastSiblingById.get(id);
	const segments = [continuation ? (last ? "    " : "│   ") : last ? "└── " : "├── "];
	const ancestry = new Set<string>();
	let parent = tree.parentById.get(id);
	while (parent && parent !== MAIN_AGENT_ID && !ancestry.has(parent)) {
		const grandparent = tree.parentById.get(parent);
		if (!grandparent || grandparent === MAIN_AGENT_ID) break;
		ancestry.add(parent);
		segments.push(tree.lastSiblingById.get(parent) ? "    " : "│   ");
		parent = grandparent;
	}
	return segments.reverse().join("");
}

/** One roster-wide column origin for the metrics line, independent of tree depth. */
export function treeMetadataIndent(maxDepth: number): number {
	return TREE_DETAIL_BASE_INDENT + Math.max(0, maxDepth) * TREE_SEGMENT_WIDTH;
}

// ── Metrics ─────────────────────────────────────────────────────────────

export interface AgentMetrics {
	tokens: number;
	requests: number;
	tools: number;
	cost: number;
	durationMs: number;
	contextTokens?: number;
	contextWindow?: number;
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** Exact progress usage for one agent; legacy snapshots missing a counter report none. */
export function progressMetrics(progress: AgentProgress | undefined): AgentMetrics | undefined {
	if (!progress) return undefined;
	const { tokens, requests, toolCount, cost, durationMs } = progress;
	if (!finite(tokens) || !finite(requests) || !finite(toolCount) || !finite(cost) || !finite(durationMs)) return undefined;
	return {
		tokens,
		requests,
		tools: toolCount,
		cost,
		durationMs,
		contextTokens: finite(progress.contextTokens) ? progress.contextTokens : undefined,
		contextWindow: finite(progress.contextWindow) ? progress.contextWindow : undefined,
	};
}

export interface AggregateMetrics extends AgentMetrics {
	/** Rows that reported usage (`N` of `N/M measured`). */
	reportedAgents: number;
}

export function aggregateMetrics(metrics: readonly (AgentMetrics | undefined)[]): AggregateMetrics {
	const total: AggregateMetrics = { tokens: 0, requests: 0, tools: 0, cost: 0, durationMs: 0, reportedAgents: 0 };
	for (const m of metrics) {
		if (!m) continue;
		total.reportedAgents++;
		total.tokens += m.tokens;
		total.requests += m.requests;
		total.tools += m.tools;
		total.cost += m.cost;
		total.durationMs += m.durationMs;
	}
	return total;
}

// ── Formatting ──────────────────────────────────────────────────────────

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "123ms", "1.5s", "30m15s", "2h30m", "3d2h". */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0ms";
	if (ms < SEC) return `${Math.floor(ms)}ms`;
	if (ms < MIN) {
		const tenths = Math.round(ms / 100);
		return tenths < 600 ? `${(tenths / 10).toFixed(1)}s` : "1m";
	}
	if (ms < HOUR) {
		const mins = Math.floor(ms / MIN);
		const secs = Math.floor((ms % MIN) / SEC);
		return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
	}
	if (ms < DAY) {
		const hours = Math.floor(ms / HOUR);
		const mins = Math.floor((ms % HOUR) / MIN);
		return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
	}
	const days = Math.floor(ms / DAY);
	const hours = Math.floor((ms % DAY) / HOUR);
	return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

function trim1(n: number): string {
	const s = n.toFixed(1);
	return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/** "999", "1.5K", "25K", "1.9M", "1.5B". */
export function formatNumber(n: number): string {
	if (n < 1_000) return n.toString();
	if (n < 10_000) return `${trim1(n / 1_000)}K`;
	if (n < 1_000_000) return `${Math.round(n / 1_000)}K`;
	if (n < 10_000_000) return `${trim1(n / 1_000_000)}M`;
	if (n < 1_000_000_000) return `${Math.round(n / 1_000_000)}M`;
	if (n < 10_000_000_000) return `${trim1(n / 1_000_000_000)}B`;
	return `${Math.round(n / 1_000_000_000)}B`;
}

/** "$0.0042", "$0.682", "$21.59". */
export function formatCost(cost: number): string {
	const amount = finite(cost) ? cost : 0;
	if (amount < 0.01) return `$${amount.toFixed(4)}`;
	if (amount < 1) return `$${amount.toFixed(3)}`;
	return `$${amount.toFixed(2)}`;
}

/** "14m27s active"; undefined when no time was measured. */
export function formatMetricDuration(durationMs: number): string | undefined {
	return finite(durationMs) && durationMs > 0 ? `${formatDuration(durationMs)} active` : undefined;
}

/** Relative age of an epoch-ms timestamp: "just now", "2m ago", "5h ago", "3d ago", "2w ago", "1mo ago". */
export function formatAge(timestamp: number, now: number): string {
	const ageSeconds = Math.max(1, Math.round((now - timestamp) / 1000));
	const mins = Math.floor(ageSeconds / 60);
	const hours = Math.floor(mins / 60);
	const days = Math.floor(hours / 24);
	const weeks = Math.floor(days / 7);
	const months = Math.floor(days / 30);
	if (months > 0) return `${months}mo ago`;
	if (weeks > 0) return `${weeks}w ago`;
	if (days > 0) return `${days}d ago`;
	if (hours > 0) return `${hours}h ago`;
	if (mins > 0) return `${mins}m ago`;
	return "just now";
}

/** "2026-10-21 14:03 +02:00". */
export function formatLocalDateTimeWithOffset(date: Date): string {
	const pad2 = (value: number): string => String(value).padStart(2, "0");
	const offsetMinutes = date.getTimezoneOffset();
	const sign = offsetMinutes <= 0 ? "+" : "-";
	const absolute = Math.abs(offsetMinutes);
	const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
	return `${day} ${pad2(date.getHours())}:${pad2(date.getMinutes())} ${sign}${pad2(Math.floor(absolute / 60))}:${pad2(absolute % 60)}`;
}

const ACTIVITY_CLOCK = new Intl.DateTimeFormat(undefined, {
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hour12: false,
});

/** "00:31:12" (local, 24h). */
export function activityClock(timestamp: number): string {
	return ACTIVITY_CLOCK.format(timestamp);
}

/** Collapses line breaks and tabs so a value renders on one line. */
export function oneLine(text: string): string {
	return text.replace(/[\r\n\t]+/g, " ").trim();
}

const ASSIGNMENT_PREFIX = /^\s*Complete assignment thoroughly:\s*/i;

/** One-line task summary: the subagent prompt's fixed assignment preamble is not part of the task. */
export function taskSummary(task: string): string {
	return oneLine(task.replace(ASSIGNMENT_PREFIX, ""));
}

function truncateChars(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Child-name preview fitted to `width` characters: "Alpha, Beta, … +3". */
export function formatChildNames(names: readonly string[], width: number): string {
	const max = Math.max(1, width);
	const children = names.slice(0, CHILD_PREVIEW);
	let shown = 0;
	let text = "";
	while (shown < children.length) {
		const name = truncateChars(oneLine(children[shown]), max);
		const candidate = text ? `${text}, ${name}` : name;
		const remaining = names.length - shown - 1;
		const suffix = remaining > 0 ? `, … +${remaining}` : "";
		if ((candidate + suffix).length > max) {
			const includesCurrent = text.length === 0;
			const omitted = names.length - shown - Number(includesCurrent);
			return truncateChars(`${includesCurrent ? name : text}${omitted > 0 ? `, … +${omitted}` : ""}`, max);
		}
		text = candidate;
		shown++;
	}
	const omitted = names.length - shown;
	return omitted > 0 ? truncateChars(`${text}, … +${omitted}`, max) : text;
}

/** Keeps the tail of a path within `width` characters: "…/sessions/01a15b.jsonl". */
export function fitPathTail(path: string, width: number): string {
	const max = Math.max(2, width);
	return path.length <= max ? path : `…${path.slice(path.length - (max - 1))}`;
}

// ── Role / model / thinking ─────────────────────────────────────────────

/** Theme color names used by omp's role metadata. */
export type RoleColor = "success" | "warning" | "accent" | "error" | "muted" | "dim";

/** Built-in model roles (`MODEL_ROLES`): tag + color. Unknown roles fall back to the raw name, muted. */
const MODEL_ROLES: Readonly<Record<string, { tag: string; color: RoleColor }>> = {
	default: { tag: "DEFAULT", color: "success" },
	smol: { tag: "SMOL", color: "warning" },
	slow: { tag: "SLOW", color: "accent" },
	vision: { tag: "VISION", color: "error" },
	plan: { tag: "PLAN", color: "muted" },
	commit: { tag: "COMMIT", color: "dim" },
	tiny: { tag: "TINY", color: "dim" },
	memory: { tag: "MEMORY", color: "dim" },
	task: { tag: "TASK", color: "muted" },
	advisor: { tag: "ADVISOR", color: "accent" },
	image: { tag: "IMAGE", color: "accent" },
	web: { tag: "WEB", color: "success" },
	speech: { tag: "SPEECH", color: "warning" },
	dictation: { tag: "DICTATION", color: "warning" },
	judge: { tag: "JUDGE", color: "muted" },
};

const THINKING_LEVELS = ["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Unicode-set thinking labels (`theme.thinking[level]`). */
const THINKING_LABEL: Readonly<Record<Exclude<ThinkingLevel, "off" | "inherit">, string>> = {
	minimal: "○ min",
	low: "◔ low",
	medium: "◑ med",
	high: "◒ high",
	xhigh: "◕ xhigh",
	max: "◉ max",
};

/** Exact level, or an unambiguous abbreviation of at least two characters (`xhi`, `med`). */
function parseThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
	if (value === undefined) return undefined;
	const exact = THINKING_LEVELS.find(level => level === value);
	if (exact !== undefined) return exact;
	if (value.length < 2) return undefined;
	const matches = THINKING_LEVELS.filter(level => level.startsWith(value));
	return matches.length === 1 ? matches[0] : undefined;
}

export interface ModelChipData {
	/** Role tag (`SMOL`), present when the run was spawned through a role alias. */
	role?: { text: string; color: RoleColor };
	/** Model label: provider stripped, unless a fallback model is serving. */
	model?: string;
	/** Thinking label (`◒ high`), when the model reasons. */
	thinking?: string;
	fallback: boolean;
}

/** Role + model + thinking chip of an agent row, from its task progress. */
export function modelChip(progress: AgentProgress | undefined): ModelChipData {
	const chip: ModelChipData = { fallback: false };
	if (!progress) return chip;
	if (progress.modelRole) {
		const builtIn = Object.hasOwn(MODEL_ROLES, progress.modelRole) ? MODEL_ROLES[progress.modelRole] : undefined;
		chip.role = { text: oneLine(builtIn?.tag ?? progress.modelRole), color: builtIn?.color ?? "muted" };
	}
	const resolved = progress.resolvedModel ? oneLine(progress.resolvedModel) : "";
	if (!resolved) return chip;
	// The host serializes the full AgentProgress; the wire mirror does not declare the fallback flag.
	const fallback = "resolvedModelIsFallback" in progress && progress.resolvedModelIsFallback === true;
	// Model ids may themselves contain colons (`qwen3:14b`): only a suffix that parses as a level is one.
	const colon = resolved.lastIndexOf(":");
	const explicit = colon >= 0 ? parseThinkingLevel(resolved.slice(colon + 1)) : undefined;
	const selector = explicit !== undefined ? resolved.slice(0, colon) : resolved;
	const level = explicit ?? parseThinkingLevel(progress.resolvedThinkingLevel);
	chip.model = fallback ? selector : selector.slice(selector.indexOf("/") + 1);
	chip.fallback = fallback;
	if (level !== undefined && level !== "off" && level !== "inherit") chip.thinking = THINKING_LABEL[level];
	return chip;
}
