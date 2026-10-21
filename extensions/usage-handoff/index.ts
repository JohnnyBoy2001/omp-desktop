/**
 * usage-handoff — when the account a session uses reaches the usage threshold (default 80 %) of any applicable usage
 * window, freeze the work, write a handoff document into every git worktree the session and its subagents worked
 * in, stop all subagents and background jobs, start a new session pinned to the least-used pooled account (or a
 * fallback-chain model with one) and tell it to read the documents and continue.
 *
 * Detection runs in the main session and in every subagent (the factory is rebound per session; module state is
 * shared through `globalThis`, keyed by the root agent id). Orchestration never runs inside an agent-loop event
 * handler: a trigger schedules `live.prompt("/usage-handoff-run <token>")`, and extension commands run outside the
 * loop with a command context that can `newSession()`.
 *
 * Status events: `pi.events` channel `usage-handoff:status` (contract in README.md). Log:
 * `%LOCALAPPDATA%\OmpUsageHandoff\logs\`. Nothing here reads or logs tokens.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { OAuthAccountSummary, OAuthCredential, SessionRestrictionLease } from "@oh-my-pi/pi-ai";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { resolveCredentialIdentityKey } from "@oh-my-pi/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	getRetryFallbackChains,
	isRetryFallbackWildcardKey,
	parseRetryFallbackSelector,
	parseRetryFallbackWildcard,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import * as piUtils from "@oh-my-pi/pi-utils";
import { type HandoffConfig, type LoadedConfig, loadConfig } from "./config";
import {
	CONTINUATION_MARKER,
	cleanGenerated,
	continuationMessage,
	deterministicDoc,
	factsAppendix,
	generationPrompt,
	type HandoffFacts,
	type IndexEntry,
	indexMarkdown,
	type SandboxCapture,
	type WorktreeWork,
} from "./docs";
import { ensureExcluded, existingDir, pathKey, snapshotWorktree, worktreeRoot } from "./git";
import { DATA_DIR, errorText, log, logFilePath } from "./log";
import { transcriptCwd, transcriptExcerpt, subTranscripts } from "./transcript";
import { type AccountUsage, type WindowUsage, accountLabel, accountUsage, formatPercent, identityOf, usageFromHeaders } from "./usage";

export const STATUS_CHANNEL = "usage-handoff:status";
const STATUS_KEY = "usage-handoff";
const RUN_COMMAND = "usage-handoff-run";
const ABORT_REASON = "Usage-limit handoff";
const BROKER_VAULT_PROFILE = "auth-broker";
/** Tools that host or wait on other work; the freeze does not wait for them to finish. */
const LONG_WAIT_TOOLS: Record<string, true> = { task: true, wait: true, ask: true, await: true };
const MUTATING_TOOL = /edit|write|bash|eval|patch|shell|python|notebook|move|rename|delete|mkdir|replace/i;
const PATH_KEYS: Record<string, true> = {
	path: true,
	file_path: true,
	filePath: true,
	file: true,
	cwd: true,
	dir: true,
	directory: true,
	target: true,
	destination: true,
	paths: true,
	files: true,
};
const LEDGER_MAX_DIRS = 500;
const LEDGER_MAX_FILES = 80;

export type HandoffPhase =
	| "armed"
	| "triggered"
	| "freezing"
	| "writing"
	| "killing"
	| "switching"
	| "switched"
	| "exhausted"
	| "failed";

export interface HandoffStatus {
	v: 1;
	phase: HandoffPhase;
	rootAgentId: string;
	sessionId?: string;
	provider: string;
	window?: string;
	usedFraction?: number;
	threshold: number;
	fromAccount?: string;
	toAccount?: string;
	toModel?: string;
	worktrees?: Array<{ root: string; doc: string }>;
	indexPath?: string;
	error?: string;
	ts: number;
}

interface Trigger {
	reason: "threshold" | "manual";
	window?: string;
	usedFraction?: number;
	source?: "headers" | "reports" | "command";
	agentId?: string;
}

interface LedgerEntry {
	dir: string;
	agents: Set<string>;
	files: Set<string>;
}

interface RootState {
	rootId: string;
	api?: ExtensionAPI;
	ctx?: ExtensionContext;
	loaded: LoadedConfig;
	disabledReason?: string;
	generation: number;
	latched: boolean;
	running: boolean;
	frozen: boolean;
	pendingToken?: string;
	pendingTrigger?: Trigger;
	ledger: Map<string, LedgerEntry>;
	usage: Map<string, WindowUsage>;
	lastReportCheckAt: number;
	reportCheckInFlight: boolean;
	inFlightTools: Map<string, string>;
	leases: Array<{ provider: string; sessionId: string; lease: SessionRestrictionLease }>;
	handoffTimes: number[];
	lastHandoff?: { at: string; phase: HandoffPhase; indexPath?: string; toAccount?: string; error?: string };
	continuation?: { text: string; docs: string[]; delivered: boolean; read: Set<string>; sessionId: string };
	statusClearTimer?: ReturnType<typeof setTimeout>;
}

type AuthStorage = ExtensionContext["modelRegistry"]["authStorage"];
type SessionModel = NonNullable<AgentSession["model"]>;
type JobManager = NonNullable<AgentSession["asyncJobManager"]>;

function extensionDir(): string {
	const meta = import.meta as ImportMeta & { dir?: string };
	if (typeof meta.dir === "string" && meta.dir) return meta.dir;
	return path.dirname(fileURLToPath(import.meta.url));
}

const EXTENSION_DIR = extensionDir();

// Module instances differ between a root and isolated subagents that re-import the extension; the state map must not.
const holder = globalThis as typeof globalThis & { __ompUsageHandoffStates?: Map<string, RootState> };
holder.__ompUsageHandoffStates ??= new Map<string, RootState>();
const states = holder.__ompUsageHandoffStates;

function newState(rootId: string): RootState {
	return {
		rootId,
		loaded: loadConfig(EXTENSION_DIR),
		generation: 0,
		latched: false,
		running: false,
		frozen: false,
		ledger: new Map(),
		usage: new Map(),
		lastReportCheckAt: 0,
		reportCheckInFlight: false,
		inFlightTools: new Map(),
		leases: [],
		handoffTimes: [],
	};
}

function stateFor(rootId: string): RootState {
	let state = states.get(rootId);
	if (!state) {
		state = newState(rootId);
		states.set(rootId, state);
	}
	return state;
}

function cfg(state: RootState): HandoffConfig {
	return state.loaded.config;
}

function isDisabled(state: RootState): boolean {
	return cfg(state).disabled || state.disabledReason !== undefined;
}

function registry(): AgentRegistry {
	return AgentRegistry.global();
}

function liveOf(agentId: string): AgentSession | undefined {
	try {
		return registry().get(agentId)?.session ?? undefined;
	} catch {
		return undefined;
	}
}

/** Root (main) agent id of the session tree `ctx` belongs to. */
function rootIdOf(ctx: ExtensionContext): string {
	if (ctx.agent.kind === "main") return ctx.agent.id;
	let id = ctx.agent.parentId;
	let last = ctx.agent.id;
	for (let guard = 0; id && guard < 64; guard++) {
		const ref = registry().get(id);
		if (!ref) return id;
		if (ref.kind === "main") return ref.id;
		last = id;
		id = ref.parentId;
	}
	return last;
}

interface TreeMember {
	ref: AgentRef;
	depth: number;
}

/** Every registered descendant of `rootId` (advisors excluded), with nesting depth. */
function descendants(rootId: string): TreeMember[] {
	const all = registry().list();
	const children = new Map<string, AgentRef[]>();
	for (const ref of all) {
		if (!ref.parentId || ref.kind === "advisor") continue;
		const list = children.get(ref.parentId) ?? [];
		list.push(ref);
		children.set(ref.parentId, list);
	}
	const out: TreeMember[] = [];
	const queue: TreeMember[] = (children.get(rootId) ?? []).map(ref => ({ ref, depth: 1 }));
	const seen = new Set<string>([rootId]);
	while (queue.length > 0) {
		const member = queue.shift();
		if (!member || seen.has(member.ref.id)) continue;
		seen.add(member.ref.id);
		out.push(member);
		for (const child of children.get(member.ref.id) ?? []) queue.push({ ref: child, depth: member.depth + 1 });
	}
	return out;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	const { promise: timeout, resolve } = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => resolve(undefined), ms);
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

function stamp(date = new Date()): string {
	return date.toISOString().replace(/[:.]/g, "-");
}

// ---------------------------------------------------------------------------------------------------------------------
// Status, notifications
// ---------------------------------------------------------------------------------------------------------------------

function activeAccount(auth: AuthStorage, provider: string, sessionId: string | undefined): OAuthAccountSummary | undefined {
	if (!provider || !sessionId) return undefined;
	try {
		return auth.oauth.accounts(provider, sessionId).find(account => account.active);
	} catch {
		return undefined;
	}
}

function emit(state: RootState, phase: HandoffPhase, fields: Partial<Omit<HandoffStatus, "v" | "phase" | "rootAgentId" | "ts">> = {}): void {
	const live = liveOf(state.rootId);
	const payload: HandoffStatus = {
		v: 1,
		phase,
		rootAgentId: state.rootId,
		sessionId: live?.sessionId,
		provider: live?.model?.provider ?? "",
		threshold: cfg(state).threshold,
		...fields,
		ts: Date.now(),
	};
	try {
		state.api?.events.emit(STATUS_CHANNEL, payload);
	} catch (error) {
		log("warn", "status emit failed", { error: errorText(error) });
	}
	log(phase === "failed" ? "error" : "info", `phase ${phase}`, { status: payload });
	const ui = state.ctx?.ui;
	if (!ui) return;
	const text = statusLine(payload);
	try {
		clearTimeout(state.statusClearTimer);
		ui.setStatus(STATUS_KEY, text);
		if (phase === "switched" || phase === "exhausted" || phase === "failed") {
			state.statusClearTimer = setTimeout(() => {
				try {
					ui.setStatus(STATUS_KEY, undefined);
				} catch {
					// UI gone.
				}
			}, 120_000);
			state.statusClearTimer.unref?.();
		}
	} catch {
		// UI unavailable in this mode.
	}
}

function statusLine(status: HandoffStatus): string | undefined {
	switch (status.phase) {
		case "armed":
			return undefined;
		case "triggered":
			return status.window ? `usage handoff: ${status.window} at ${formatPercent(status.usedFraction)}` : "usage handoff: manual trigger";
		case "freezing":
			return "usage handoff: freezing work…";
		case "writing":
			return "usage handoff: writing handoff docs…";
		case "killing":
			return "usage handoff: stopping subagents and jobs…";
		case "switching":
			return "usage handoff: choosing the next account…";
		case "switched":
			return `usage handoff: continued on ${status.toAccount ?? "?"}${status.toModel ? ` (${status.toModel})` : ""}`;
		case "exhausted":
			return "usage handoff: no account under the threshold; work stopped";
		case "failed":
			return `usage handoff failed: ${status.error ?? "?"}`;
	}
}

function notify(state: RootState, message: string, level: "info" | "warning" | "error" = "info"): void {
	const ctx = state.ctx;
	try {
		ctx?.ui.notify(message, level);
	} catch {
		// UI unavailable.
	}
	if (ctx && !ctx.hasUI && (ctx.mode === "print" || ctx.mode === "json")) {
		try {
			process.stderr.write(`[usage-handoff] ${message}\n`);
		} catch {
			// stderr closed.
		}
	}
}

/** Command output: the UI when there is one, else stdout (print/RPC). */
function report(ctx: ExtensionContext, text: string): void {
	try {
		ctx.ui.notify(text, "info");
	} catch {
		// UI unavailable.
	}
	if (!ctx.hasUI) {
		try {
			process.stdout.write(`${text}\n`);
		} catch {
			// stdout closed.
		}
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Arming
// ---------------------------------------------------------------------------------------------------------------------

function arm(pi: ExtensionAPI, ctx: ExtensionContext, why: string): void {
	const state = stateFor(ctx.agent.id);
	state.api = pi;
	state.ctx = ctx;
	state.loaded = loadConfig(EXTENSION_DIR);
	let profile: string | null | undefined;
	try {
		profile = piUtils.getActiveProfile?.();
	} catch {
		profile = undefined;
	}
	state.disabledReason = profile === BROKER_VAULT_PROFILE ? `profile ${BROKER_VAULT_PROFILE} is the broker vault` : undefined;
	state.generation++;
	state.latched = false;
	state.frozen = false;
	state.pendingToken = undefined;
	state.pendingTrigger = undefined;
	state.ledger.clear();
	state.usage.clear();
	state.inFlightTools.clear();
	state.lastReportCheckAt = 0;
	for (const warning of state.loaded.warnings) log("warn", "config", { warning });
	log("info", "armed", {
		why,
		rootId: state.rootId,
		mode: ctx.mode,
		profile: profile ?? null,
		cwd: ctx.cwd,
		threshold: cfg(state).threshold,
		disabled: isDisabled(state),
		disabledReason: state.disabledReason,
		sources: state.loaded.sources,
		extensionDir: EXTENSION_DIR,
	});
	if (isDisabled(state) || state.running) return;
	// Deferred so status listeners bound in other extensions' session_start handlers are subscribed first.
	const generation = state.generation;
	const timer = setTimeout(() => {
		if (state.generation === generation && !state.running) emit(state, "armed");
	}, 250);
	timer.unref?.();
}

// ---------------------------------------------------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------------------------------------------------

function sameIdentity(a: { email?: string; orgId?: string; accountId?: string }, b: { email?: string; orgId?: string; accountId?: string }): boolean {
	const norm = (value: string | undefined) => value?.trim().toLowerCase() || undefined;
	if (norm(a.orgId) !== norm(b.orgId)) return false;
	if (norm(a.email) && norm(b.email)) return norm(a.email) === norm(b.email);
	if (norm(a.accountId) && norm(b.accountId)) return norm(a.accountId) === norm(b.accountId);
	return true;
}

/** Records windows; returns the in-handler pipeline when a single-shot trigger must be awaited by the caller. */
function observe(state: RootState, windows: WindowUsage[], agentId: string): Promise<void> | undefined {
	const threshold = cfg(state).threshold;
	let worst: WindowUsage | undefined;
	for (const window of windows) {
		state.usage.set(window.window, window);
		if (!worst || window.usedFraction > worst.usedFraction) worst = window;
	}
	if (worst && worst.usedFraction >= threshold) {
		return trigger(state, { reason: "threshold", window: worst.window, usedFraction: worst.usedFraction, source: worst.source, agentId });
	}
	return undefined;
}

function onProviderResponse(ctx: ExtensionContext, headers: Record<string, string> | undefined): Promise<void> | undefined {
	const state = states.get(rootIdOf(ctx));
	if (!state || isDisabled(state) || state.latched || state.running) return undefined;
	const root = liveOf(state.rootId);
	const rootModel = root?.model;
	const provider = ctx.model?.provider;
	if (!root || !rootModel || provider !== rootModel.provider) return undefined;
	if (ctx.agent.kind !== "main") {
		// A subagent's quota is the root's only when it bills the same account.
		const sub = liveOf(ctx.agent.id);
		const auth = ctx.modelRegistry.authStorage;
		const subIdentity = sub ? auth.oauth.identity(provider, sub.sessionId) : undefined;
		const rootIdentity = auth.oauth.identity(provider, root.sessionId);
		if (subIdentity && rootIdentity && !sameIdentity(subIdentity, rootIdentity)) return undefined;
	}
	return observe(state, usageFromHeaders(provider, headers, rootModel.id), ctx.agent.id);
}

function maybeCheckReports(ctx: ExtensionContext): void {
	const state = states.get(rootIdOf(ctx));
	if (!state || isDisabled(state) || state.latched || state.running || state.reportCheckInFlight) return;
	const now = Date.now();
	if (now - state.lastReportCheckAt < cfg(state).reportIntervalMs) return;
	state.lastReportCheckAt = now;
	state.reportCheckInFlight = true;
	const generation = state.generation;
	void (async () => {
		try {
			const root = liveOf(state.rootId);
			const model = root?.model;
			if (!root || !model) return;
			const reports = (await root.fetchUsageReports(AbortSignal.timeout(30_000))) ?? [];
			if (state.generation !== generation) return;
			const account = activeAccount(root.modelRegistry.authStorage, model.provider, root.sessionId);
			if (!account) return;
			void observe(state, accountUsage(reports, model.provider, account, model.id).windows, state.rootId);
		} catch (error) {
			log("warn", "usage report check failed", { error: errorText(error) });
		} finally {
			state.reportCheckInFlight = false;
		}
	})();
}

function trigger(state: RootState, cause: Trigger): Promise<void> | undefined {
	if (state.latched || state.running || isDisabled(state)) return undefined;
	state.latched = true;
	const budget = handoffBudgetError(state);
	if (budget) {
		fail(state, `${budget}; automatic handoff suppressed for this session`, { window: cause.window, usedFraction: cause.usedFraction });
		return undefined;
	}
	state.frozen = true;
	const live = liveOf(state.rootId);
	const fromAccount = live?.model
		? accountLabel(activeAccount(live.modelRegistry.authStorage, live.model.provider, live.sessionId))
		: undefined;
	emit(state, "triggered", { window: cause.window, usedFraction: cause.usedFraction, fromAccount });
	notify(
		state,
		`Usage handoff: ${cause.window ?? "manual trigger"} at ${formatPercent(cause.usedFraction)} (threshold ${formatPercent(cfg(state).threshold)}). Freezing work and writing handoff docs.`,
		"warning",
	);
	if (isSingleShot(state.ctx?.mode) && cause.source === "headers") {
		// The process exits when the root prompt ends: run inside the awaited response handler (see PipelineHost).
		return runPipeline(state, { mode: state.ctx?.mode ?? "print", inHandler: true }, cause);
	}
	// Never orchestrate inside an agent-loop handler: hand off to a command, run outside the loop.
	const timer = setTimeout(() => void launchRun(state, cause), 0);
	timer.unref?.();
	return undefined;
}

/** Non-empty when {@link HandoffConfig.maxHandoffsPerHour} is used up (loop guard for both trigger paths). */
function handoffBudgetError(state: RootState): string | undefined {
	const recent = state.handoffTimes.filter(time => Date.now() - time < 3_600_000);
	const limit = cfg(state).maxHandoffsPerHour;
	return recent.length >= limit ? `${recent.length} handoffs in the last hour (limit ${limit})` : undefined;
}

async function launchRun(state: RootState, cause: Trigger): Promise<void> {
	const live = liveOf(state.rootId);
	if (!live) {
		fail(state, "root session is not live");
		return;
	}
	const token = crypto.randomBytes(12).toString("hex");
	state.pendingToken = token;
	state.pendingTrigger = cause;
	try {
		await live.prompt(`/${RUN_COMMAND} ${token}`);
	} catch (error) {
		if (state.pendingToken === token) fail(state, `could not start the handoff command: ${errorText(error)}`);
	}
	if (state.pendingToken === token) {
		// The command never ran (not routed as an extension command).
		state.pendingToken = undefined;
		fail(state, "the handoff command was not executed");
	}
}

function fail(state: RootState, error: string, fields: Partial<HandoffStatus> = {}): void {
	state.frozen = false;
	state.lastHandoff = { at: new Date().toISOString(), phase: "failed", error, indexPath: fields.indexPath };
	emit(state, "failed", { ...fields, error });
	notify(state, `Usage handoff failed: ${error}`, "error");
}

// ---------------------------------------------------------------------------------------------------------------------
// Worktree ledger
// ---------------------------------------------------------------------------------------------------------------------

function collectPaths(value: unknown, depth: number, out: string[], key?: string): void {
	if (depth > 3 || out.length > 40) return;
	if (typeof value === "string") {
		if (key && PATH_KEYS[key] && value.length < 1_000 && !value.includes("://") && !value.includes("\n")) out.push(value);
		// Hashline/patch-style edit payloads name files in headers.
		if (value.length < 2_000_000 && (key === undefined || !PATH_KEYS[key])) {
			for (const match of value.matchAll(/^\[([^\]\r\n#]+)#[0-9A-F]{4}\]/gm)) out.push(match[1].trim());
			for (const match of value.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) out.push(match[1].trim());
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectPaths(item, depth + 1, out, key && PATH_KEYS[key] ? key : undefined);
		return;
	}
	if (typeof value === "object" && value !== null) {
		for (const [childKey, child] of Object.entries(value)) collectPaths(child, depth + 1, out, childKey);
	}
}

function bashDirs(command: string): string[] {
	const dirs: string[] = [];
	for (const match of command.matchAll(/(?:^|[;&|(]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g)) dirs.push(match[1] ?? match[2] ?? match[3]);
	for (const match of command.matchAll(/\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/g)) dirs.push(match[1] ?? match[2] ?? match[3]);
	return dirs.filter(dir => dir && !dir.startsWith("$") && !dir.startsWith("~") && dir !== "-");
}

function recordTouch(state: RootState, agentId: string, cwd: string, toolName: string, input: unknown): void {
	const add = (dir: string, file?: string): void => {
		const key = pathKey(dir);
		let entry = state.ledger.get(key);
		if (!entry) {
			if (state.ledger.size >= LEDGER_MAX_DIRS) return;
			entry = { dir: path.resolve(dir), agents: new Set(), files: new Set() };
			state.ledger.set(key, entry);
		}
		entry.agents.add(agentId);
		if (file && entry.files.size < LEDGER_MAX_FILES) entry.files.add(file);
	};
	add(cwd);
	if (!MUTATING_TOOL.test(toolName)) return;
	const raw: string[] = [];
	collectPaths(input, 0, raw);
	if (typeof input === "object" && input !== null && "command" in input && typeof input.command === "string") {
		raw.push(...bashDirs(input.command));
	}
	for (const candidate of raw) {
		const resolved = path.resolve(cwd, candidate);
		add(path.dirname(resolved), resolved);
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------------------------------------------------

async function drainTools(state: RootState, timeoutMs: number): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	const pending = (): number => [...state.inFlightTools.values()].filter(tool => !LONG_WAIT_TOOLS[tool]).length;
	while (pending() > 0 && Date.now() < deadline) await sleep(200);
	return pending();
}

const ISOLATION_DIR = /^t[0-9a-f]+[\\/]m(?:[\\/]|$)/i;

function isTaskSandbox(root: string): boolean {
	try {
		const base = path.dirname(piUtils.getWorktreeDir("x"));
		const relative = path.relative(base, root);
		return !relative.startsWith("..") && !path.isAbsolute(relative) && ISOLATION_DIR.test(relative);
	} catch {
		return false;
	}
}

interface AgentPlace {
	agentId: string;
	cwd: string;
	sessionFile?: string;
}

interface CollectedWork {
	works: WorktreeWork[];
	sandboxes: SandboxCapture[];
	nonGitPaths: string[];
}

async function collectWork(
	state: RootState,
	sessionCwd: string,
	places: AgentPlace[],
	indexDir: string,
): Promise<CollectedWork> {
	const dirs = new Map<string, { dir: string; agents: Set<string>; files: Set<string> }>();
	const addDir = (dir: string, agents: Iterable<string>, files: Iterable<string> = []): void => {
		const key = pathKey(dir);
		const entry = dirs.get(key) ?? { dir, agents: new Set<string>(), files: new Set<string>() };
		for (const agent of agents) entry.agents.add(agent);
		for (const file of files) entry.files.add(file);
		dirs.set(key, entry);
	};
	addDir(sessionCwd, [state.rootId]);
	for (const entry of state.ledger.values()) addDir(entry.dir, entry.agents, entry.files);
	for (const place of places) addDir(place.cwd, [place.agentId]);

	const byRoot = new Map<string, { root: string; agents: Set<string>; files: Set<string>; isSessionCwd: boolean }>();
	const nonGit = new Set<string>();
	const sessionKey = pathKey(sessionCwd);
	for (const entry of dirs.values()) {
		const dir = existingDir(entry.dir);
		const root = dir ? await worktreeRoot(dir) : null;
		const isSessionCwd = pathKey(entry.dir) === sessionKey;
		if (!root) {
			if (isSessionCwd) byRoot.set(sessionKey, { root: sessionCwd, agents: entry.agents, files: entry.files, isSessionCwd: true });
			else if (entry.files.size > 0) nonGit.add(entry.dir);
			continue;
		}
		const key = pathKey(root);
		const target = byRoot.get(key) ?? { root, agents: new Set<string>(), files: new Set<string>(), isSessionCwd: false };
		for (const agent of entry.agents) target.agents.add(agent);
		for (const file of entry.files) target.files.add(file);
		if (isSessionCwd) target.isSessionCwd = true;
		byRoot.set(key, target);
	}

	const works: WorktreeWork[] = [];
	const sandboxes: SandboxCapture[] = [];
	const sandboxOrigins = new Map<SandboxCapture, string | undefined>();
	for (const group of byRoot.values()) {
		const snapshot = await snapshotWorktree(group.root);
		const agents = [...group.agents];
		if (snapshot.isGit && isTaskSandbox(group.root)) {
			const agentId = agents.find(agent => agent !== state.rootId) ?? agents[0] ?? "subagent";
			const capture: SandboxCapture = { agentId, root: group.root, diffStat: snapshot.diffStat };
			if (snapshot.diff) {
				capture.patchFile = path.join(indexDir, `sandbox-${agentId.replace(/[^\w.-]+/g, "_")}.patch`);
				fs.mkdirSync(indexDir, { recursive: true });
				fs.writeFileSync(capture.patchFile, `${snapshot.diff}\n`);
			}
			sandboxes.push(capture);
			sandboxOrigins.set(capture, snapshot.mainWorktree);
			continue;
		}
		const excerpts: Array<{ agentId: string; text: string }> = [];
		for (const place of places) {
			if (excerpts.length >= 3 || !place.sessionFile || !group.agents.has(place.agentId)) continue;
			const text = transcriptExcerpt(place.sessionFile, 4_000);
			if (text) excerpts.push({ agentId: place.agentId, text });
		}
		works.push({
			root: group.root,
			docPath: path.join(group.root, ".omp", "handoff.md"),
			snapshot,
			isSessionCwd: group.isSessionCwd,
			agents,
			files: [...group.files].map(file => path.relative(group.root, file) || file),
			excerpts,
			sandboxes: [],
		});
	}
	works.sort((a, b) => Number(b.isSessionCwd) - Number(a.isSessionCwd) || a.root.localeCompare(b.root));
	for (const [capture, origin] of sandboxOrigins) {
		const home = (origin && works.find(work => pathKey(work.root) === pathKey(origin))) || works[0];
		home?.sandboxes.push(capture);
	}
	return { works, sandboxes, nonGitPaths: [...nonGit] };
}

function archiveExisting(file: string): void {
	try {
		const stat = fs.statSync(file);
		const ext = path.extname(file);
		fs.renameSync(file, `${file.slice(0, -ext.length)}-${stamp(stat.mtime)}${ext}`);
	} catch {
		// Nothing to archive.
	}
}

/** A side-turn document body, or why there is none. */
interface GeneratedDoc {
	body?: string;
	error?: string;
}

async function generateDoc(
	live: AgentSession,
	work: WorktreeWork,
	facts: HandoffFacts,
	config: HandoffConfig,
): Promise<GeneratedDoc> {
	let diffBytes = config.promptDiffMaxBytes;
	let toolsOff = true;
	let lastError: string | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const result = await live.runEphemeralTurn({
				promptText: generationPrompt(work, facts, diffBytes),
				...(toolsOff ? { tools: false as const } : {}),
				signal: AbortSignal.timeout(config.generationTimeoutMs),
				replyMaxBytes: Number.POSITIVE_INFINITY,
				minimizeEffort: true,
			});
			const body = cleanGenerated(result.replyText ?? "");
			if (body.length >= 200) return { body };
			lastError = `generated document too short (${body.length} chars)`;
		} catch (error) {
			lastError = errorText(error);
			if (/tools:\s*false/i.test(lastError)) toolsOff = false;
			else if (/context|too long|exceed|token/i.test(lastError)) diffBytes = Math.min(diffBytes, 6_000);
			else if (/abort|timed? ?out/i.test(lastError)) break;
		}
	}
	return { error: lastError };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		for (;;) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await fn(items[index]);
		}
	});
	await Promise.all(workers);
	return results;
}

interface WrittenHandoff {
	entries: IndexEntry[];
	indexDir: string;
	indexPath: string;
	collected: CollectedWork;
}

async function writeHandoffs(
	state: RootState,
	live: AgentSession,
	facts: HandoffFacts,
	places: AgentPlace[],
	generate: boolean,
): Promise<WrittenHandoff> {
	const config = cfg(state);
	const oldFile = facts.oldSessionFile;
	const indexDir = oldFile?.endsWith(".jsonl")
		? path.join(oldFile.slice(0, -".jsonl".length), `usage-handoff-${stamp()}`)
		: path.join(DATA_DIR, "handoffs", stamp());
	fs.mkdirSync(indexDir, { recursive: true });
	const sessionCwd = live.sessionManager.getCwd();
	const collected = await collectWork(state, sessionCwd, places, indexDir);
	facts.allRoots = collected.works.map(work => work.root);
	const rootExcerpt = oldFile ? transcriptExcerpt(oldFile, 6_000) : "";

	const generated = await mapLimit(collected.works, config.generationConcurrency, async (work): Promise<GeneratedDoc> =>
		generate ? generateDoc(live, work, facts, config) : { error: "single-shot mode: no side turn" },
	);

	const entries: IndexEntry[] = [];
	for (const [i, work] of collected.works.entries()) {
		const ompDir = path.join(work.root, ".omp");
		try {
			fs.mkdirSync(ompDir, { recursive: true });
			if (work.snapshot.diff) {
				const patch = path.join(ompDir, "handoff.patch");
				archiveExisting(patch);
				fs.writeFileSync(patch, `${work.snapshot.diff}\n`);
				work.patchPath = patch;
			}
			const result = generated[i];
			const body = result.body ?? deterministicDoc(work, facts, result.error, work.isSessionCwd ? rootExcerpt : "");
			const doc = `${body}\n\n${factsAppendix(work, facts, config.docDiffMaxBytes)}`;
			archiveExisting(work.docPath);
			fs.writeFileSync(work.docPath, doc);
			if (work.snapshot.isGit) {
				const excluded = await ensureExcluded(work.root);
				log("info", "exclude", { root: work.root, file: excluded?.file, added: excluded?.added });
			}
			fs.copyFileSync(work.docPath, path.join(indexDir, `${String(i + 1).padStart(2, "0")}-${path.basename(work.root).replace(/[^\w.-]+/g, "_")}-handoff.md`));
			entries.push({ root: work.root, doc: work.docPath, generated: result.body !== undefined, error: result.error });
		} catch (error) {
			log("error", "writing handoff doc failed", { root: work.root, error: errorText(error) });
			entries.push({ root: work.root, doc: work.docPath, generated: false, error: `write failed: ${errorText(error)}` });
		}
	}
	const indexPath = path.join(indexDir, "index.md");
	return { entries, indexDir, indexPath, collected };
}

function writeIndex(
	written: WrittenHandoff,
	facts: HandoffFacts,
	extra: { toAccount?: string; toModel?: string; outcome: string; continuation?: string },
): void {
	try {
		fs.writeFileSync(
			written.indexPath,
			indexMarkdown(facts, written.entries, {
				...extra,
				nonGitPaths: written.collected.nonGitPaths,
				sandboxes: written.collected.sandboxes,
			}),
		);
		fs.writeFileSync(
			path.join(written.indexDir, "index.json"),
			`${JSON.stringify({ facts, entries: written.entries, sandboxes: written.collected.sandboxes, nonGitPaths: written.collected.nonGitPaths, ...extra }, null, 2)}\n`,
		);
		if (extra.continuation) fs.writeFileSync(path.join(written.indexDir, "continue.md"), `${extra.continuation}\n`);
	} catch (error) {
		log("error", "writing index failed", { error: errorText(error) });
	}
}

interface KillReport {
	cancelledOwners: number;
	released: string[];
	runningJobsAfter: number;
	liveSubagentsAfter: string[];
}

function runningJobs(managers: JobManager[], owners: string[]): number {
	let count = 0;
	for (const manager of managers) {
		for (const owner of owners) {
			try {
				count += manager.getRunningJobs({ ownerId: owner }).length;
			} catch {
				// Manager disposed.
			}
		}
	}
	return count;
}

async function killTree(state: RootState, live: AgentSession, tree: TreeMember[]): Promise<KillReport> {
	const deadlineAt = Date.now() + cfg(state).killDeadlineMs;
	const owners = [state.rootId, ...tree.map(member => member.ref.id)];
	const managers = [...new Set([live.asyncJobManager, ...tree.map(member => member.ref.session?.asyncJobManager)].filter((m): m is JobManager => m !== undefined))];
	const before = runningJobs(managers, owners);
	await Promise.allSettled(
		managers.flatMap(manager => owners.map(owner => withTimeout(manager.cancelAndReapOwnerJobs(owner, deadlineAt), cfg(state).killDeadlineMs + 2_000))),
	);
	const released: string[] = [];
	const lifecycle = AgentLifecycleManager.global();
	for (const member of [...tree].sort((a, b) => b.depth - a.depth)) {
		const current = registry().get(member.ref.id);
		if (!current || current.status === "aborted") continue;
		try {
			const ok = await withTimeout(lifecycle.release(member.ref.id, undefined, { tombstone: true }), 10_000);
			if (ok) released.push(member.ref.id);
		} catch (error) {
			log("warn", "subagent release failed", { id: member.ref.id, error: errorText(error) });
		}
	}
	const liveSubagentsAfter = descendants(state.rootId)
		.filter(member => member.ref.session !== null && member.ref.status !== "aborted")
		.map(member => member.ref.id);
	const report = { cancelledOwners: owners.length, released, runningJobsAfter: runningJobs(managers, owners), liveSubagentsAfter };
	log("info", "kill report", { runningJobsBefore: before, ...report });
	return report;
}

interface Target {
	provider: string;
	model: SessionModel;
	modelChanged: boolean;
	thinkingLevel?: ThinkingLevel;
	usage: AccountUsage;
}

async function evaluateProvider(
	state: RootState,
	live: AgentSession,
	provider: string,
	modelId: string,
	excludeCredentialId: number | undefined,
): Promise<AccountUsage | undefined> {
	const auth = live.modelRegistry.authStorage;
	const threshold = cfg(state).threshold;
	try {
		await withTimeout(auth.usage.invalidate(provider, AbortSignal.timeout(20_000)), 25_000);
	} catch (error) {
		log("warn", "usage invalidate failed", { provider, error: errorText(error) });
	}
	const reports = (await live.fetchUsageReports(AbortSignal.timeout(45_000))) ?? [];
	let accounts: OAuthAccountSummary[] = [];
	try {
		accounts = auth.oauth.accounts(provider, live.sessionId);
	} catch (error) {
		log("warn", "listing accounts failed", { provider, error: errorText(error) });
	}
	const evaluated = accounts
		.filter(account => account.credentialId !== excludeCredentialId)
		.map(account => accountUsage(reports, provider, account, modelId));
	log("info", "candidate accounts", {
		provider,
		modelId,
		candidates: evaluated.map(entry => ({ account: accountLabel(entry.account), worst: entry.worst, windows: entry.windows.map(w => `${w.window}=${formatPercent(w.usedFraction)}`) })),
	});
	return evaluated
		.filter(entry => entry.worst !== undefined && entry.worst < threshold)
		.sort((a, b) => (a.worst ?? 1) - (b.worst ?? 1))[0];
}

interface FallbackCandidate {
	model: SessionModel;
	thinkingLevel?: ThinkingLevel;
	selector: string;
}

/** Models after `model` in `retry.fallbackChains` (exact key, provider wildcards, then roles assigned to `model`). */
function fallbackCandidates(live: AgentSession, model: SessionModel): FallbackCandidate[] {
	const modelRegistry = live.modelRegistry;
	const chains = getRetryFallbackChains(live.settings);
	const current = `${model.provider}/${model.id}`;
	const keys: string[] = [];
	if (chains[current]) keys.push(current);
	for (const key of Object.keys(chains)) {
		if (!isRetryFallbackWildcardKey(key)) continue;
		const wildcard = parseRetryFallbackWildcard(key, provider => modelRegistry.hasProvider(provider));
		if (wildcard.provider === model.provider && (!wildcard.idPrefix || model.id.startsWith(wildcard.idPrefix))) keys.push(key);
	}
	for (const key of Object.keys(chains)) {
		if (key.includes("/")) continue;
		const roleValue = live.settings.getModelRole(key);
		const selector = roleValue ? parseRetryFallbackSelector(roleValue, modelRegistry) : undefined;
		if (selector && selector.provider === model.provider && selector.id === model.id) keys.push(key);
	}
	const out: FallbackCandidate[] = [];
	const seen = new Set<string>([current]);
	for (const key of keys) {
		for (const entry of chains[key] ?? []) {
			if (isRetryFallbackWildcardKey(entry)) continue;
			const selector = parseRetryFallbackSelector(entry, modelRegistry);
			if (!selector) continue;
			const candidate = modelRegistry.find(selector.provider, selector.id);
			const id = `${selector.provider}/${selector.id}`;
			if (!candidate || seen.has(id)) continue;
			seen.add(id);
			out.push({ model: candidate, thinkingLevel: selector.thinkingLevel, selector: entry });
		}
	}
	return out;
}

async function chooseTarget(state: RootState, live: AgentSession, model: SessionModel, from: OAuthAccountSummary | undefined): Promise<Target | undefined> {
	const same = await evaluateProvider(state, live, model.provider, model.id, from?.credentialId);
	if (same) return { provider: model.provider, model, modelChanged: false, usage: same };
	let candidates: FallbackCandidate[] = [];
	try {
		candidates = fallbackCandidates(live, model);
	} catch (error) {
		log("warn", "reading retry.fallbackChains failed", { error: errorText(error) });
	}
	log("info", "fallback candidates", { candidates: candidates.map(c => c.selector) });
	for (const candidate of candidates) {
		const exclude = candidate.model.provider === model.provider ? from?.credentialId : undefined;
		const usage = await evaluateProvider(state, live, candidate.model.provider, candidate.model.id, exclude);
		if (usage) {
			return { provider: candidate.model.provider, model: candidate.model, modelChanged: true, thinkingLevel: candidate.thinkingLevel, usage };
		}
	}
	return undefined;
}

function restrictAndPin(state: RootState, live: AgentSession, target: Target): { restricted: boolean; pinned: boolean; active?: string } {
	const auth = live.modelRegistry.authStorage;
	const sessionId = live.sessionId;
	const account = target.usage.account;
	let restricted = false;
	const credential = {
		type: "oauth",
		access: "",
		refresh: "",
		expires: 0,
		email: account.email,
		accountId: account.accountId,
		projectId: account.projectId,
		orgId: account.orgId,
	} satisfies OAuthCredential;
	const identityKey = resolveCredentialIdentityKey(target.provider, credential);
	if (identityKey) {
		const lease = auth.sessions.restrict(target.provider, sessionId, [identityKey]);
		if (auth.sessions.permits(target.provider, sessionId, account.credentialId)) {
			restricted = true;
			state.leases.push({ provider: target.provider, sessionId, lease });
		} else {
			auth.sessions.unrestrict(target.provider, sessionId, lease);
			log("warn", "restriction does not admit the chosen account; pin only", { account: accountLabel(account) });
		}
	} else {
		log("warn", "no identity key for the chosen account; pin only", { account: accountLabel(account) });
	}
	const pinned = auth.sessions.pin(target.provider, sessionId, account.credentialId);
	const active = accountLabel(activeAccount(auth, target.provider, sessionId));
	return { restricted, pinned, active };
}

function releaseLeases(state: RootState, keepSessionId?: string): void {
	const auth = liveOf(state.rootId)?.modelRegistry.authStorage ?? state.ctx?.modelRegistry.authStorage;
	state.leases = state.leases.filter(entry => {
		if (entry.sessionId === keepSessionId) return true;
		try {
			auth?.sessions.unrestrict(entry.provider, entry.sessionId, entry.lease);
		} catch {
			// Store gone.
		}
		return false;
	});
}

/**
 * Where the pipeline runs. Normally an extension command (`newSession` available, outside the agent loop). In
 * single-shot modes an automatic trigger runs it inside the `after_provider_response` handler instead, because the
 * process exits as soon as the root prompt ends: the awaited handler holds the prompt open until the documents are
 * written, and everything that would wait on an agent loop (aborts, releases) is deferred to a timer.
 */
interface PipelineHost {
	mode: ExtensionContext["mode"];
	newSession?: ExtensionCommandContext["newSession"];
	inHandler: boolean;
}

function isSingleShot(mode: ExtensionContext["mode"] | undefined): boolean {
	return mode === "print" || mode === "json";
}

async function runPipeline(state: RootState, host: PipelineHost, cause: Trigger): Promise<void> {
	const pi = state.api;
	const live = liveOf(state.rootId);
	const model = live?.model;
	if (!pi || !live || !model) {
		fail(state, "root session, extension API or model unavailable");
		return;
	}
	state.running = true;
	state.frozen = true;
	state.handoffTimes.push(Date.now());
	const config = cfg(state);
	const auth = live.modelRegistry.authStorage;
	const singleShot = isSingleShot(host.mode);
	const oldSessionId = live.sessionId;
	const from = activeAccount(auth, model.provider, oldSessionId);
	const fromAccount = accountLabel(from);
	const facts: HandoffFacts = {
		reason: cause.reason === "manual" ? "a manual /usage-handoff-now" : "the usage threshold was reached",
		provider: model.provider,
		window: cause.window,
		usedFraction: cause.usedFraction,
		threshold: config.threshold,
		fromAccount,
		model: `${model.provider}/${model.id}`,
		oldSessionFile: live.sessionFile,
		startedAt: new Date().toISOString(),
		allRoots: [],
	};
	const base = { window: cause.window, usedFraction: cause.usedFraction, fromAccount };
	let written: WrittenHandoff | undefined;
	try {
		emit(state, "freezing", base);
		const stillRunning = await drainTools(state, host.inHandler ? Math.min(config.drainTimeoutMs, 3_000) : config.drainTimeoutMs);
		if (stillRunning > 0) log("warn", "tool calls still running at abort", { count: stillRunning });
		const tree = descendants(state.rootId);
		const describeTree = (): Array<{ id: string; status: string; live: boolean }> =>
			descendants(state.rootId).map(member => ({ id: member.ref.id, status: member.ref.status, live: member.ref.session !== null }));
		log("info", "agent tree at freeze", { tree: describeTree(), runningJobs: runningJobs(live.asyncJobManager ? [live.asyncJobManager] : [], [state.rootId, ...tree.map(member => member.ref.id)]) });
		const places: AgentPlace[] = [];
		for (const member of tree) {
			const cwd = member.ref.session?.sessionManager.getCwd() ?? (member.ref.sessionFile ? transcriptCwd(member.ref.sessionFile) : undefined);
			if (cwd) places.push({ agentId: member.ref.id, cwd, sessionFile: member.ref.sessionFile ?? undefined });
		}
		const known = new Set(places.map(place => place.agentId));
		for (const file of subTranscripts(live.sessionFile)) {
			const agentId = path.basename(file, ".jsonl");
			const cwd = transcriptCwd(file);
			if (cwd && !known.has(agentId)) places.push({ agentId, cwd, sessionFile: file });
		}
		if (!host.inHandler) {
			await Promise.allSettled(
				tree
					.filter(member => member.ref.session && member.ref.status === "running")
					.map(member => withTimeout(member.ref.session?.abort({ reason: ABORT_REASON }) ?? Promise.resolve(), 15_000)),
			);
			// Single-shot modes end the process when the root prompt ends, so the root keeps its (frozen) turn until
			// the documents are on disk.
			if (!singleShot) await withTimeout(live.abort({ reason: ABORT_REASON }), 30_000);
			log("info", "agent tree after abort", { tree: describeTree() });
		}

		emit(state, "writing", base);
		written = await writeHandoffs(state, live, facts, places, !singleShot);
		const worktrees = written.entries.map(entry => ({ root: entry.root, doc: entry.doc }));
		const indexPath = written.indexPath;
		writeIndex(written, facts, { outcome: "in progress" });
		state.lastHandoff = { at: facts.startedAt, phase: "writing", indexPath };

		emit(state, "killing", { ...base, worktrees, indexPath });
		const stopAll = async (): Promise<KillReport> => {
			const report = await killTree(state, live, tree);
			if (singleShot) await withTimeout(live.abort({ reason: ABORT_REASON }), 30_000);
			return report;
		};
		if (singleShot) {
			const continueFile = path.join(written.indexDir, "continue.md");
			writeIndex(written, facts, { outcome: "stopped (single-shot mode)", continuation: continuationMessage(facts, written.entries, { indexPath }) });
			if (host.inHandler) {
				const timer = setTimeout(() => void stopAll().catch(error => log("warn", "deferred stop failed", { error: errorText(error) })), 0);
				timer.unref?.();
			} else {
				await stopAll();
			}
			fail(
				state,
				`${host.mode} mode is single-shot: handoff docs are written (${indexPath}) and work is stopped, but no continuation session can be opened in this process. Start a new session with the prompt in ${continueFile}.`,
				{ ...base, worktrees, indexPath },
			);
			return;
		}
		const kill = await stopAll();

		emit(state, "switching", { ...base, worktrees, indexPath });
		const target = await chooseTarget(state, live, model, from);
		if (!target) {
			writeIndex(written, facts, { outcome: "exhausted: no pooled account under the threshold for this model or its fallback chain" });
			state.frozen = false;
			state.lastHandoff = { at: facts.startedAt, phase: "exhausted", indexPath };
			emit(state, "exhausted", { ...base, worktrees, indexPath });
			notify(
				state,
				`Usage handoff: no other account is under ${formatPercent(config.threshold)} for ${model.provider}/${model.id} or its fallback chain. Work is stopped; handoff docs: ${indexPath}`,
				"error",
			);
			return;
		}

		const toAccount = accountLabel(target.usage.account);
		const toModel = target.modelChanged ? `${target.model.provider}/${target.model.id}` : undefined;
		if (!host.newSession) throw new Error("no command context to start a new session from");
		const result = await host.newSession({ parentSession: facts.oldSessionFile });
		if (result.cancelled) throw new Error("starting the new session was cancelled (session_before_switch)");
		if (target.modelChanged) {
			const ok = await pi.setModel(target.model);
			if (!ok) throw new Error(`could not switch to ${toModel} (no credentials)`);
			if (target.thinkingLevel) {
				try {
					pi.setThinkingLevel(target.thinkingLevel);
				} catch (error) {
					log("warn", "setting thinking level failed", { error: errorText(error) });
				}
			}
		}
		const newSessionId = live.sessionId;
		const pin = restrictAndPin(state, live, target);
		releaseLeases(state, newSessionId);
		log("info", "new session pinned", {
			oldSessionId,
			newSessionId,
			newSessionFile: live.sessionFile,
			from: fromAccount,
			to: toAccount,
			active: pin.active,
			restricted: pin.restricted,
			pinned: pin.pinned,
			toModel,
			kill,
		});
		if (!pin.pinned && !pin.restricted) throw new Error(`could not pin the new session to ${toAccount}`);

		const continuation = continuationMessage(facts, written.entries, { toAccount, toModel, indexPath });
		writeIndex(written, facts, { toAccount, toModel, outcome: `switched; new session ${live.sessionFile ?? newSessionId}`, continuation });
		state.lastHandoff = { at: facts.startedAt, phase: "switched", indexPath, toAccount };
		state.continuation = { text: continuation, docs: written.entries.map(entry => entry.doc), delivered: false, read: new Set(), sessionId: newSessionId };
		emit(state, "armed");
		emit(state, "switched", { ...base, toAccount, toModel, worktrees, indexPath });
		notify(state, `Usage handoff: continuing on ${toAccount}${toModel ? ` with ${toModel}` : ""}. Docs: ${indexPath}`, "info");
		const deliver = setTimeout(() => {
			try {
				pi.sendUserMessage(continuation);
				log("info", "continuation sent", { sessionId: newSessionId });
			} catch (error) {
				fail(state, `sending the continuation message failed: ${errorText(error)}`, { indexPath });
			}
			const check = setTimeout(() => {
				if (state.continuation && !state.continuation.delivered && state.continuation.sessionId === newSessionId) {
					log("warn", "continuation not observed as delivered after 30 s", { sessionId: newSessionId });
					notify(state, `Usage handoff: the continuation message was not delivered. Paste it from ${path.join(written?.indexDir ?? "", "continue.md")}.`, "warning");
				}
			}, 30_000);
			check.unref?.();
		}, 250);
		deliver.unref?.();
	} catch (error) {
		log("error", "pipeline failed", { error: errorText(error), stack: error instanceof Error ? error.stack : undefined });
		if (written) writeIndex(written, facts, { outcome: `failed: ${errorText(error)}` });
		fail(state, errorText(error), { ...base, indexPath: written?.indexPath, worktrees: written?.entries.map(entry => ({ root: entry.root, doc: entry.doc })) });
	} finally {
		state.running = false;
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------------------

async function statusText(state: RootState, ctx: ExtensionContext): Promise<string> {
	const config = cfg(state);
	const lines: string[] = [];
	lines.push(`usage-handoff: ${isDisabled(state) ? `DISABLED (${state.disabledReason ?? "config/env"})` : "armed"}${state.running ? " — handoff running" : state.latched ? " — triggered for this session" : ""}`);
	lines.push(`threshold: ${formatPercent(config.threshold)}${state.loaded.sources.length ? ` (from ${state.loaded.sources.join(", ")})` : " (default)"}`);
	for (const warning of state.loaded.warnings) lines.push(`config warning: ${warning}`);
	const live = liveOf(state.rootId);
	const model = live?.model;
	if (live && model) {
		const auth = live.modelRegistry.authStorage;
		const active = activeAccount(auth, model.provider, live.sessionId);
		lines.push(`model: ${model.provider}/${model.id}; account: ${accountLabel(active) ?? "(not resolved yet)"}`);
		for (const window of state.usage.values()) {
			lines.push(`  observed ${window.window}: ${formatPercent(window.usedFraction)} (${window.source}, ${new Date(window.at).toLocaleTimeString()})`);
		}
		try {
			const reports = (await live.fetchUsageReports(AbortSignal.timeout(30_000))) ?? [];
			for (const account of auth.oauth.accounts(model.provider, live.sessionId)) {
				const usage = accountUsage(reports, model.provider, account, model.id);
				const windows = usage.windows.map(w => `${w.window} ${formatPercent(w.usedFraction)}`).join(", ") || "no usage reported";
				lines.push(`  ${account.active ? "*" : " "} ${accountLabel(account)}: ${windows}`);
			}
		} catch (error) {
			lines.push(`  usage reports unavailable: ${errorText(error)}`);
		}
	}
	const roots = new Map<string, string>();
	for (const entry of state.ledger.values()) {
		const dir = existingDir(entry.dir);
		const root = dir ? await worktreeRoot(dir) : null;
		if (root) roots.set(pathKey(root), root);
	}
	const cwd = live?.sessionManager.getCwd() ?? ctx.cwd;
	const cwdRoot = await worktreeRoot(existingDir(cwd) ?? cwd);
	roots.set(pathKey(cwdRoot ?? cwd), cwdRoot ?? cwd);
	lines.push(`worktrees (ledger + session cwd): ${[...roots.values()].join("; ")}`);
	if (state.lastHandoff) {
		const last = state.lastHandoff;
		lines.push(`last handoff: ${last.phase} at ${last.at}${last.toAccount ? ` → ${last.toAccount}` : ""}${last.indexPath ? `; index ${last.indexPath}` : ""}${last.error ? `; error: ${last.error}` : ""}`);
	}
	lines.push(`log: ${logFilePath()}`);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------------------------------------------------

export default function usageHandoff(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent.kind === "main") arm(pi, ctx, "session_start");
	});

	pi.on("session_switch", (event, ctx) => {
		if (ctx.agent.kind === "main") arm(pi, ctx, `session_switch:${event.reason}`);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const state = states.get(ctx.agent.id);
		if (!state) return;
		releaseLeases(state);
		clearTimeout(state.statusClearTimer);
	});

	pi.on("after_provider_response", async (event, ctx) => {
		try {
			await onProviderResponse(ctx, event.headers);
		} catch (error) {
			log("warn", "after_provider_response failed", { error: errorText(error) });
		}
	});

	pi.on("turn_end", (_event, ctx) => {
		try {
			maybeCheckReports(ctx);
		} catch (error) {
			log("warn", "turn_end check failed", { error: errorText(error) });
		}
	});

	pi.on("tool_call", (event, ctx) => {
		const state = stateFor(rootIdOf(ctx));
		if (isDisabled(state)) return undefined;
		if (state.frozen) {
			return { block: true, reason: "Usage-limit handoff in progress: all work is frozen. Do not retry; end your turn now." };
		}
		try {
			recordTouch(state, ctx.agent.id, ctx.cwd, event.toolName, event.input);
			const continuation = state.continuation;
			if (continuation && ctx.agent.kind === "main" && event.toolName === "read") {
				const target = typeof event.input === "object" && event.input !== null && "path" in event.input ? String(event.input.path) : "";
				// `read` paths may carry a `:selector` suffix; a prefix match on the resolved path covers both forms.
				const resolved = target ? pathKey(path.resolve(ctx.cwd, target)) : "";
				const doc = resolved ? continuation.docs.find(file => resolved.startsWith(pathKey(file))) : undefined;
				if (doc && !continuation.read.has(doc)) {
					continuation.read.add(doc);
					log("info", "new session read handoff doc", { doc, read: continuation.read.size, of: continuation.docs.length });
				}
			}
		} catch (error) {
			log("warn", "ledger update failed", { error: errorText(error) });
		}
		return undefined;
	});

	pi.on("tool_execution_start", (event, ctx) => {
		stateFor(rootIdOf(ctx)).inFlightTools.set(`${ctx.agent.id}:${event.toolCallId}`, event.toolName);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		stateFor(rootIdOf(ctx)).inFlightTools.delete(`${ctx.agent.id}:${event.toolCallId}`);
	});

	pi.on("before_subagent_spawn", (_event, ctx) => {
		const state = states.get(rootIdOf(ctx));
		if (state?.frozen) return { block: true, reason: "Usage-limit handoff in progress: no new subagents." };
		return undefined;
	});

	pi.on("message_start", (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.message.role !== "user") return;
		const state = states.get(ctx.agent.id);
		const continuation = state?.continuation;
		if (!continuation || continuation.delivered) return;
		const content = event.message.content;
		const text = typeof content === "string" ? content : Array.isArray(content) ? content.map(part => ("text" in part && typeof part.text === "string" ? part.text : "")).join("") : "";
		if (text.includes(CONTINUATION_MARKER)) {
			continuation.delivered = true;
			log("info", "continuation delivered", { sessionId: liveOf(ctx.agent.id)?.sessionId });
		}
	});

	pi.registerCommand(RUN_COMMAND, {
		description: "Internal: runs a scheduled usage-limit handoff (use /usage-handoff-now to trigger one).",
		handler: async (args, ctx) => {
			const state = states.get(ctx.agent.id);
			const token = args.trim();
			if (!state || !state.pendingToken || token !== state.pendingToken) {
				report(ctx, "usage-handoff: /usage-handoff-run is internal; use /usage-handoff-now to hand off manually.");
				return;
			}
			const cause = state.pendingTrigger ?? { reason: "threshold" };
			state.pendingToken = undefined;
			state.pendingTrigger = undefined;
			await runPipeline(state, { mode: ctx.mode, newSession: options => ctx.newSession(options), inHandler: false }, cause);
		},
	});

	pi.registerCommand("usage-handoff-now", {
		description: "Hand off now: freeze, write handoff docs, stop subagents, continue in a new session on another account.",
		handler: async (_args, ctx) => {
			if (ctx.agent.kind !== "main") return;
			const state = stateFor(ctx.agent.id);
			state.api ??= pi;
			state.ctx ??= ctx;
			if (isDisabled(state)) {
				report(ctx, `usage-handoff is disabled (${state.disabledReason ?? "config/env"}).`);
				return;
			}
			if (state.running) {
				report(ctx, "usage-handoff: a handoff is already running.");
				return;
			}
			const budget = handoffBudgetError(state);
			if (budget) {
				report(ctx, `usage-handoff: ${budget}; refusing to start another.`);
				return;
			}
			state.latched = true;
			state.frozen = true;
			const live = liveOf(state.rootId);
			const fromAccount = live?.model ? accountLabel(activeAccount(live.modelRegistry.authStorage, live.model.provider, live.sessionId)) : undefined;
			emit(state, "triggered", { fromAccount });
			await runPipeline(state, { mode: ctx.mode, newSession: options => ctx.newSession(options), inHandler: false }, { reason: "manual", source: "command" });
		},
	});

	pi.registerCommand("usage-handoff-status", {
		description: "Show usage-limit handoff state: threshold, usage per window and account, tracked worktrees.",
		handler: async (_args, ctx) => {
			const state = stateFor(rootIdOf(ctx));
			report(ctx, await statusText(state, ctx));
		},
	});
}
