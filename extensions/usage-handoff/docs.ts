/**
 * Handoff document text: the side-turn prompt, the deterministic fallback, the git-facts appendix every document
 * ends with, the index and the continuation message for the next session.
 */
import { type WorktreeSnapshot, truncate } from "./git";
import { formatPercent } from "./usage";

export interface SandboxCapture {
	agentId: string;
	root: string;
	patchFile?: string;
	diffStat: string;
}

export interface WorktreeWork {
	root: string;
	/** Where the document is written: `<root>/.omp/handoff.md`. */
	docPath: string;
	snapshot: WorktreeSnapshot;
	isSessionCwd: boolean;
	agents: string[];
	files: string[];
	excerpts: Array<{ agentId: string; text: string }>;
	sandboxes: SandboxCapture[];
	/** Full uncommitted patch written next to the document, when there was one. */
	patchPath?: string;
}

export interface HandoffFacts {
	reason: string;
	provider: string;
	window?: string;
	usedFraction?: number;
	soft: number;
	hard: number;
	fromAccount?: string;
	model?: string;
	oldSessionFile?: string;
	startedAt: string;
	allRoots: string[];
}

function fence(text: string, lang = ""): string {
	const body = text.trim() || "(empty)";
	const ticks = body.includes("```") ? "````" : "```";
	return `${ticks}${lang}\n${body}\n${ticks}`;
}

function triggerLine(facts: HandoffFacts): string {
	if (facts.window)
		return `account ${facts.fromAccount ?? "?"} reached ${formatPercent(facts.usedFraction)} of its ${facts.window} usage window (soft ${formatPercent(facts.soft)}, hard ${formatPercent(facts.hard)})`;
	return facts.reason;
}

function factsBlock(work: WorktreeWork, diffMaxBytes: number): string {
	const s = work.snapshot;
	const parts: string[] = [];
	parts.push(`Worktree root: ${work.root}${work.isSessionCwd ? " (the session's working directory)" : ""}`);
	if (!s.isGit) {
		parts.push("Not a git repository.");
	} else {
		parts.push(`Branch: ${s.branch ?? "?"}`);
		parts.push(`HEAD: ${s.head ?? "?"} ${s.headSubject ?? ""}`.trim());
		if (s.upstream) parts.push(`Upstream: ${s.upstream} (${s.aheadBehind ?? "?"})`);
		if (s.linkedWorktree) parts.push(`Linked worktree of: ${s.mainWorktree ?? "?"}`);
		parts.push(`git status:\n${fence(s.status)}`);
		parts.push(`Diffstat vs HEAD:\n${fence(s.diffStat || "(no tracked changes)")}`);
		if (s.untracked.length > 0) parts.push(`Untracked files (${s.untracked.length}):\n${fence(s.untracked.slice(0, 100).join("\n"))}`);
		parts.push(`Recent commits:\n${fence(s.recentCommits)}`);
		if (s.diff) {
			const diff = truncate(s.diff, diffMaxBytes);
			parts.push(`Uncommitted diff${diff.truncated ? ` (first ${diffMaxBytes} of ${diff.bytes} bytes)` : ""}:\n${fence(diff.text, "diff")}`);
		}
	}
	if (work.agents.length > 0) parts.push(`Agents that worked here: ${work.agents.join(", ")}`);
	if (work.files.length > 0) parts.push(`Paths touched by tool calls:\n${fence(work.files.slice(0, 80).join("\n"))}`);
	for (const sandbox of work.sandboxes) {
		parts.push(
			`Isolated sandbox of subagent ${sandbox.agentId} (${sandbox.root}, deleted when the subagent was killed). ` +
				`Its uncommitted work was saved as ${sandbox.patchFile ?? "(no changes)"}:\n${fence(sandbox.diffStat || "(no changes)")}`,
		);
	}
	for (const excerpt of work.excerpts) parts.push(`Recent transcript of subagent ${excerpt.agentId}:\n${fence(excerpt.text)}`);
	return parts.join("\n\n");
}

/** Prompt for the tool-less side turn that writes one worktree's document. */
export function generationPrompt(work: WorktreeWork, facts: HandoffFacts, diffMaxBytes: number): string {
	const others = facts.allRoots.filter(root => root !== work.root);
	return [
		"STOP ALL OTHER WORK. Do not call tools. This is a usage-limit handoff.",
		`The session is being frozen because ${triggerLine(facts)}. A brand-new session on a different account will continue the work. That session will NOT see this conversation: it gets only the document you write now, the repository itself and the old transcript file for reference.`,
		`Write the handoff document for ONE worktree: ${work.root}${others.length ? ` (other worktrees get their own documents: ${others.join(", ")})` : ""}.`,
		"Use everything you know from this conversation plus the facts below (they were captured with git just now and are authoritative about the files). Be specific and concrete: name files, functions, commands, branch names, error messages and decisions. Do not invent facts; when something is unknown, say so. The work was interrupted mid-flight, so say exactly what was in progress and what state it was left in.",
		"Output ONLY the Markdown document, no preamble. Use exactly these headings, in this order, written exactly as shown (the text after each heading says what the section must contain; do not copy it into the heading):",
		"# Handoff: <short title of the work>",
		"## Goal\n(the user's actual request and acceptance criteria, quoted or paraphrased precisely)",
		"## What was done\n(completed work, with files and commits)",
		"## Current state\n(what is in progress, what is half-done, what was running when the session froze: subagents, builds, tests)",
		"## Uncommitted changes\n(what each changed or untracked file contains and whether it is finished, broken or experimental)",
		"## Decisions and constraints\n(choices made with the user, rules to keep following, approaches already rejected and why)",
		"## Open problems\n(known bugs, failing checks, unanswered questions, risks)",
		"## Next steps\n(a numbered, imperative, ordered list a new agent can execute directly)",
		"## How to verify\n(exact commands to build, test and check this worktree, and what success looks like)",
		"## Files of interest\n(paths, one line each on why they matter)",
		"",
		"Facts for this worktree:",
		factsBlock(work, diffMaxBytes),
	].join("\n");
}

/** Appended to every document, generated or not, so the git facts are always exact. */
export function factsAppendix(work: WorktreeWork, facts: HandoffFacts, diffMaxBytes: number): string {
	return [
		"---",
		"",
		"## Appendix: state captured at handoff (auto-generated)",
		"",
		`- Captured: ${facts.startedAt}`,
		`- Trigger: ${triggerLine(facts)}`,
		facts.model ? `- Model: ${facts.model}` : undefined,
		facts.oldSessionFile ? `- Previous session transcript (read-only reference): ${facts.oldSessionFile}` : undefined,
		work.patchPath ? `- Full uncommitted patch: ${work.patchPath}` : undefined,
		"",
		factsBlock(work, diffMaxBytes),
		"",
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
}

/** Used when the side turn is unavailable or fails: git facts and transcript excerpts only. */
export function deterministicDoc(work: WorktreeWork, facts: HandoffFacts, generationError: string | undefined, rootExcerpt: string): string {
	return [
		`# Handoff: work in ${work.root}`,
		"",
		"> This document was assembled automatically from git and transcript excerpts because the model could not write it" +
			(generationError ? ` (${generationError.replace(/\s+/g, " ").slice(0, 300)})` : "") +
			". Read the previous session transcript for the full context before continuing.",
		"",
		"## Goal",
		"",
		"Unknown from git alone: see the transcript excerpt below and the previous session transcript.",
		"",
		"## Current state",
		"",
		"The session was frozen by the usage-limit handoff; running subagents and background jobs were stopped. The appendix lists the exact repository state.",
		"",
		rootExcerpt ? `## Recent main-session transcript\n\n${fence(rootExcerpt)}\n` : "",
		"## Next steps",
		"",
		"1. Read the previous session transcript named in the appendix, from the end backwards, to recover the goal and the open task.",
		"2. Inspect the uncommitted changes (`git status`, `git diff`) and decide whether each is finished.",
		"3. Continue the interrupted task; re-run the project's checks before committing.",
		"",
	].join("\n");
}

/** Removes a wrapping ```markdown fence some models add around the whole reply. */
export function cleanGenerated(text: string): string {
	const trimmed = text.trim();
	const match = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
	return (match ? match[1] : trimmed).trim();
}

export interface IndexEntry {
	root: string;
	doc: string;
	generated: boolean;
	error?: string;
}

export function indexMarkdown(
	facts: HandoffFacts,
	entries: IndexEntry[],
	extra: { toAccount?: string; outcome: string; nonGitPaths: string[]; sandboxes: SandboxCapture[] },
): string {
	return [
		"# Usage-limit handoff index",
		"",
		`- Captured: ${facts.startedAt}`,
		`- Trigger: ${triggerLine(facts)}`,
		`- Provider: ${facts.provider}`,
		`- From account: ${facts.fromAccount ?? "?"}`,
		`- To account: ${extra.toAccount ?? "(none)"}`,
		`- Outcome: ${extra.outcome}`,
		facts.oldSessionFile ? `- Previous session: ${facts.oldSessionFile}` : undefined,
		"",
		"## Worktrees",
		"",
		...entries.map(entry => `- ${entry.root}\n  - document: ${entry.doc}${entry.generated ? "" : `\n  - deterministic fallback${entry.error ? `: ${entry.error.replace(/\s+/g, " ").slice(0, 200)}` : ""}`}`),
		"",
		extra.sandboxes.length ? "## Isolated subagent sandboxes" : undefined,
		...extra.sandboxes.map(s => `- ${s.agentId}: ${s.root} → ${s.patchFile ?? "(no changes)"}`),
		extra.nonGitPaths.length ? "\n## Non-git paths touched\n" : undefined,
		...extra.nonGitPaths.map(p => `- ${p}`),
		"",
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
}

export const CONTINUATION_MARKER = "[usage-handoff]";

/** First two characters of an account label followed by `...`, so the header never spells out an email. */
export function abbreviateAccount(label: string | undefined): string | undefined {
	return label ? `${label.slice(0, 2)}...` : undefined;
}

export function continuationMessage(
	facts: HandoffFacts,
	entries: IndexEntry[],
	extra: { toAccount?: string; indexPath: string },
): string {
	const accounts = [abbreviateAccount(facts.fromAccount), abbreviateAccount(extra.toAccount)];
	const route = accounts.every(Boolean) ? accounts.join(" -> ") : (accounts.find(Boolean) ?? "");
	return [
		`${CONTINUATION_MARKER} You are continuing work from a previous session that was stopped automatically. Previous subagents and background jobs were stopped; nothing is running.${route ? ` ${route}` : ""}`,
		"",
		"Before doing anything else:",
		"1. Read each handoff document below in full:",
		...entries.map(entry => `   - ${entry.doc}  (worktree ${entry.root})`),
		"2. Verify the real state of every worktree with git (`git -C <worktree> status`, `git -C <worktree> log --oneline -5`, `git -C <worktree> diff --stat`) and compare it with its document; where they disagree, trust git.",
		"3. Then continue the work from the documents' \"Next steps\", re-creating subagents as needed, and keep following the decisions and constraints they record.",
		"",
		`Handoff index: ${extra.indexPath}`,
		facts.oldSessionFile ? `Previous session transcript (read-only reference, do not resume it): ${facts.oldSessionFile}` : undefined,
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
}
