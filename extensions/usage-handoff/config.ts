/**
 * Settings for the usage-limit handoff, read on every root session start so an edited config applies to the next
 * session. Precedence: built-in defaults < `usage-handoff.config.json` next to this file < environment variables.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "@oh-my-pi/pi-coding-agent";

export const CONFIG_FILE_NAME = "usage-handoff.config.json";

export interface HandoffConfig {
	/** Used fraction (0..1) of the current account's 5-hour window at which it hands off to an account below it, else keeps going in reserve. */
	soft: number;
	/** Used fraction (0..1) of the 5-hour window at which the work stops: hand off to an account below it, else wait for a reset. */
	hard: number;
	/** Longest wait for a 5-hour reset; a later reset ends in `exhausted`. */
	maxWaitMs: number;
	/** Added to the reset time before resuming. */
	resumeBufferMs: number;
	/** Kill switch: nothing is tracked or triggered. */
	disabled: boolean;
	/** Minimum interval between usage-report confirmations (`authStorage.usage.reports()`), on turn ends. */
	reportIntervalMs: number;
	/** How long the freeze waits for tool calls that were already running to finish before aborting. */
	drainTimeoutMs: number;
	/** Budget of one handoff-document side turn. */
	generationTimeoutMs: number;
	/** Side turns generated at once. */
	generationConcurrency: number;
	/** Uncommitted diff bytes fed to the document generator per worktree. */
	promptDiffMaxBytes: number;
	/** Uncommitted diff bytes quoted in a deterministic (fallback) document. */
	docDiffMaxBytes: number;
	/** Deadline for cancelled background jobs to settle. */
	killDeadlineMs: number;
	/** Safety valve against handoff loops: at most this many handoffs per process per hour. */
	maxHandoffsPerHour: number;
}

export const DEFAULT_CONFIG: HandoffConfig = {
	soft: 0.8,
	hard: 0.98,
	maxWaitMs: 6 * 3_600_000,
	resumeBufferMs: 60_000,
	disabled: false,
	reportIntervalMs: 60_000,
	drainTimeoutMs: 20_000,
	generationTimeoutMs: 180_000,
	generationConcurrency: 2,
	promptDiffMaxBytes: 40_000,
	docDiffMaxBytes: 12_000,
	killDeadlineMs: 15_000,
	maxHandoffsPerHour: 3,
};

export interface LoadedConfig {
	config: HandoffConfig;
	/** Where non-default values came from, for `/usage-handoff-status`. */
	sources: string[];
	/** Problems with the file or environment; the affected values keep their defaults. */
	warnings: string[];
}

/** Accepts `0.8`, `80` or `80%`; anything outside (0, 1] after scaling is rejected. Used for `soft` and `hard`. */
export function parseThreshold(raw: unknown): number | undefined {
	let value: number;
	if (typeof raw === "number") value = raw;
	else if (typeof raw === "string" && raw.trim()) value = Number(raw.trim().replace(/%$/, ""));
	else return undefined;
	if (!Number.isFinite(value)) return undefined;
	if (value > 1) value /= 100;
	return value > 0 && value <= 1 ? value : undefined;
}

const positive = z.number().positive();
const ConfigFile = z
	.object({
		$comment: z.string().optional(),
		soft: z.union([z.number(), z.string()]).optional(),
		hard: z.union([z.number(), z.string()]).optional(),
		maxWaitMs: positive.optional(),
		resumeBufferMs: z.number().nonnegative().optional(),
		disabled: z.boolean().optional(),
		reportIntervalMs: positive.optional(),
		drainTimeoutMs: positive.optional(),
		generationTimeoutMs: positive.optional(),
		generationConcurrency: positive.optional(),
		promptDiffMaxBytes: positive.optional(),
		docDiffMaxBytes: positive.optional(),
		killDeadlineMs: positive.optional(),
		maxHandoffsPerHour: positive.optional(),
	})
	.strict();

export function loadConfig(extensionDir: string, env: NodeJS.ProcessEnv = process.env): LoadedConfig {
	const config: HandoffConfig = { ...DEFAULT_CONFIG };
	const sources: string[] = [];
	const warnings: string[] = [];
	const file = path.join(extensionDir, CONFIG_FILE_NAME);
	let raw: string | undefined;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`${file}: ${String(error)}`);
	}
	if (raw !== undefined) {
		let json: unknown;
		try {
			json = JSON.parse(raw);
		} catch (error) {
			warnings.push(`${file}: invalid JSON (${String(error)}); file ignored`);
		}
		const parsed = json === undefined ? undefined : ConfigFile.safeParse(json);
		if (parsed && !parsed.success) {
			const issues = parsed.error.issues.map(issue => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
			warnings.push(`${file}: ${issues.join("; ")}; file ignored`);
		} else if (parsed?.success) {
			const { $comment: _comment, soft, hard, ...rest } = parsed.data;
			for (const [key, raw] of [
				["soft", soft],
				["hard", hard],
			] as const) {
				if (raw === undefined) continue;
				const value = parseThreshold(raw);
				if (value === undefined) warnings.push(`${file}: ${key} must be in (0, 1] or a percent`);
				else config[key] = value;
			}
			for (const [key, value] of Object.entries(rest)) {
				if (value === undefined) continue;
				if (key === "disabled") config.disabled = value === true;
				else config[key as Exclude<keyof HandoffConfig, "soft" | "hard" | "disabled">] = Math.floor(Number(value));
			}
			sources.push(file);
		}
	}
	for (const [key, name] of [
		["soft", "OMP_USAGE_HANDOFF_SOFT"],
		["hard", "OMP_USAGE_HANDOFF_HARD"],
	] as const) {
		const raw = env[name];
		if (raw === undefined || raw.trim() === "") continue;
		const value = parseThreshold(raw);
		if (value === undefined) warnings.push(`${name}=${raw} is not in (0, 1] or a percent`);
		else {
			config[key] = value;
			sources.push(`env ${name}`);
		}
	}
	if (config.soft > config.hard) {
		warnings.push(`soft ${config.soft} is above hard ${config.hard}; using soft = hard`);
		config.soft = config.hard;
	}
	const envDisabled = env.OMP_USAGE_HANDOFF_DISABLED?.trim().toLowerCase();
	if (envDisabled && envDisabled !== "0" && envDisabled !== "false") {
		config.disabled = true;
		sources.push("env OMP_USAGE_HANDOFF_DISABLED");
	}
	return { config, sources, warnings };
}
