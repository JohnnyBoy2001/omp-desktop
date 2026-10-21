/**
 * The rotation policy as pure functions (no OMP imports, so `bun test` runs it standalone).
 *
 * Per account of the current model's provider: `short` is the 5-hour window (Anthropic `anthropic:5h`, Codex
 * `openai-codex:primary` when it is the 5-hour window), `long` the weekly windows (Anthropic `anthropic:7d` and the
 * model- or tier-scoped weeklies that apply to the model, Codex `openai-codex:secondary`). An account is usable
 * while every long window is below 100 % (OMP does not list disabled accounts). Only the current account's short
 * window (or its long window filling up) triggers anything:
 *
 * - short >= soft: hand off to the other usable account with the lowest short when one is below soft, else keep
 *   working on the current account (reserve);
 * - short >= hard, or the current account is unusable: hand off to the other usable account with the lowest short
 *   when one is below hard, else wait for the earliest 5-hour reset among the usable accounts (exhausted when there
 *   is none, or when it is further away than the wait limit).
 */

export type WindowClass = "short" | "long";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const SHORT_WINDOW_MS = 5 * HOUR_MS;
/** Tolerance around the 5-hour length (providers report minutes or seconds). */
const SHORT_TOLERANCE_MS = 30 * MINUTE_MS;
/** Windows of at least a day count as long (Codex free plans report a 7-day primary window). */
const LONG_MIN_MS = 24 * HOUR_MS;

/**
 * Short or long by window length when known (`durationMs`), else by the limit id: `…:5h` and Codex `…:primary` are
 * short, `…:7d`/`…:7d:<scope>` and Codex `…:secondary` are long. Anything else (monthly, hourly, …) is ignored.
 */
export function classifyWindow(id: string, durationMs?: number): WindowClass | undefined {
	if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
		if (Math.abs(durationMs - SHORT_WINDOW_MS) <= SHORT_TOLERANCE_MS) return "short";
		if (durationMs >= LONG_MIN_MS) return "long";
		return undefined;
	}
	const parts = id.toLowerCase().split(":");
	if (parts.includes("5h")) return "short";
	if (parts.includes("7d")) return "long";
	if (parts[0] === "openai-codex") {
		const key = parts[parts.length - 1];
		if (key === "primary") return "short";
		if (key === "secondary") return "long";
	}
	return undefined;
}

export interface ClassifiableWindow {
	window: string;
	usedFraction: number;
	resetsAt?: number;
	durationMs?: number;
}

export interface ShortLong {
	/** Highest used fraction of the short windows; undefined when none was reported. */
	short?: number;
	/** Highest used fraction of the long windows; undefined when none was reported. */
	long?: number;
	/** When the short windows have all reset (the latest reset among them). */
	shortResetsAt?: number;
	/** Id of the fullest short window (the trigger window). */
	shortWindow?: string;
	/** Id of the fullest long window. */
	longWindow?: string;
}

/** Reduces the applicable windows of one account to its short and long usage. */
export function shortLong(windows: readonly ClassifiableWindow[]): ShortLong {
	const out: ShortLong = {};
	for (const window of windows) {
		const kind = classifyWindow(window.window, window.durationMs);
		if (kind === "short") {
			if (out.short === undefined || window.usedFraction > out.short) {
				out.short = window.usedFraction;
				out.shortWindow = window.window;
			}
			if (window.resetsAt !== undefined && (out.shortResetsAt === undefined || window.resetsAt > out.shortResetsAt)) {
				out.shortResetsAt = window.resetsAt;
			}
		} else if (kind === "long") {
			if (out.long === undefined || window.usedFraction > out.long) {
				out.long = window.usedFraction;
				out.longWindow = window.window;
			}
		}
	}
	return out;
}

export interface AccountState {
	/** Stable key (credential id). */
	key: string;
	/** Display label (email, never a token). */
	label: string;
	short?: number;
	long?: number;
	shortResetsAt?: number;
}

export interface PolicyThresholds {
	soft: number;
	hard: number;
	/** Longest wait for a reset before giving up (`exhausted`). */
	maxWaitMs: number;
	/** Added to a reset time before resuming, so the provider has rolled the window over. */
	resumeBufferMs: number;
}

export type PolicyDecision =
	| { action: "none" }
	| { action: "reserve"; level: "soft" }
	| { action: "switch"; level: "soft" | "hard"; target: AccountState }
	| { action: "wait"; level: "hard"; resumeAt: number; target: AccountState }
	| { action: "exhausted"; level: "hard"; reason: string };

/** Every long window below 100 % (a weekly window may run up to 100 %; only a full one excludes the account). */
export function isUsable(account: AccountState): boolean {
	return account.long === undefined || account.long < 1;
}

/** Usable accounts with a known short usage, lowest short first (ties: lowest long). */
export function rankAccounts(accounts: readonly AccountState[]): AccountState[] {
	return accounts
		.filter(account => isUsable(account) && account.short !== undefined)
		.sort((a, b) => (a.short ?? 1) - (b.short ?? 1) || (a.long ?? 0) - (b.long ?? 0));
}

export type TriggerLevel = "soft" | "hard";

/** Which threshold the current account has reached, if any. */
export function triggerLevel(current: AccountState, thresholds: Pick<PolicyThresholds, "soft" | "hard">): TriggerLevel | undefined {
	if (!isUsable(current)) return "hard";
	if (current.short === undefined) return undefined;
	if (current.short >= thresholds.hard) return "hard";
	if (current.short >= thresholds.soft) return "soft";
	return undefined;
}

/**
 * Waiting target among `accounts`: the usable account whose 5-hour window resets first. A reset already in the past
 * (stale usage data) counts as now.
 */
export function waitDecision(accounts: readonly AccountState[], thresholds: PolicyThresholds, now: number): PolicyDecision {
	const usable = accounts.filter(isUsable);
	if (usable.length === 0) return { action: "exhausted", level: "hard", reason: "every account's weekly limit is used up" };
	let target: AccountState | undefined;
	for (const account of usable) {
		if (account.shortResetsAt === undefined) continue;
		if (!target || account.shortResetsAt < (target.shortResetsAt ?? Number.POSITIVE_INFINITY)) target = account;
	}
	if (!target || target.shortResetsAt === undefined) {
		return { action: "exhausted", level: "hard", reason: "no 5-hour reset time is known for any usable account" };
	}
	const resumeAt = Math.max(target.shortResetsAt, now) + thresholds.resumeBufferMs;
	if (resumeAt - now > thresholds.maxWaitMs) {
		return {
			action: "exhausted",
			level: "hard",
			reason: `the earliest 5-hour reset (${target.label}) is ${formatDuration(resumeAt - now)} away, beyond the ${formatDuration(thresholds.maxWaitMs)} wait limit`,
		};
	}
	return { action: "wait", level: "hard", resumeAt, target };
}

export interface PolicyInput {
	current: AccountState;
	/** The provider's other accounts (the current one excluded). */
	others: readonly AccountState[];
	thresholds: PolicyThresholds;
	now: number;
	/** Decide as if the hard threshold were reached (manual trigger, or re-deciding after the work was stopped). */
	forceHard?: boolean;
}

export function decide(input: PolicyInput): PolicyDecision {
	const { current, others, thresholds, now } = input;
	const level = input.forceHard ? "hard" : triggerLevel(current, thresholds);
	if (!level) return { action: "none" };
	const ranked = rankAccounts(others);
	const best = ranked[0];
	if (level === "soft") {
		return best && (best.short ?? 1) < thresholds.soft ? { action: "switch", level, target: best } : { action: "reserve", level };
	}
	if (best && (best.short ?? 1) < thresholds.hard) return { action: "switch", level, target: best };
	return waitDecision([current, ...others], thresholds, now);
}

/**
 * After a wait: the best account among all of them (the previous one included), or another wait when none has come
 * under the hard threshold yet.
 */
export function decideResume(accounts: readonly AccountState[], thresholds: PolicyThresholds, now: number): PolicyDecision {
	const best = rankAccounts(accounts)[0];
	if (best && (best.short ?? 1) < thresholds.hard) {
		return { action: "switch", level: (best.short ?? 1) < thresholds.soft ? "soft" : "hard", target: best };
	}
	return waitDecision(accounts, thresholds, now);
}

export function formatDuration(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / MINUTE_MS));
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return hours > 0 ? `${hours}h ${String(rest).padStart(2, "0")}m` : `${rest}m`;
}
