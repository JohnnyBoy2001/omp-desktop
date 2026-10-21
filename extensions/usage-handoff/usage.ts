/**
 * Usage observation: rate-limit response headers and `authStorage.usage.reports()` limits, reduced to per-window
 * used fractions for one OAuth account and one model, and to the short/long view the policy works on.
 */
import type { OAuthAccountIdentity, OAuthAccountSummary, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { resolveUsedFraction } from "@oh-my-pi/pi-ai";
import { limitMatchesActiveAccount } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/active-oauth-account";
import { type AccountState, type ShortLong, shortLong } from "./policy";

export interface WindowUsage {
	/** Limit id as OMP names it: `anthropic:5h`, `anthropic:7d`, `anthropic:7d:fable`, `openai-codex:primary`, … */
	window: string;
	usedFraction: number;
	resetsAt?: number;
	/** Window length when the provider states it (decides short vs. long, see `classifyWindow`). */
	durationMs?: number;
	source: "headers" | "reports";
	at: number;
}

const HOUR_MS = 3_600_000;
const ANTHROPIC_HEADER_WINDOWS: ReadonlyArray<{ header: string; window: string; durationMs: number; tier?: string }> = [
	{ header: "5h", window: "anthropic:5h", durationMs: 5 * HOUR_MS },
	{ header: "7d", window: "anthropic:7d", durationMs: 168 * HOUR_MS },
	// OMP's own header parser files `7d_oi` under the model-scoped Fable tier (pi-ai usage/claude.ts).
	{ header: "7d_oi", window: "anthropic:7d:fable", durationMs: 168 * HOUR_MS, tier: "fable" },
];

function headerNumber(headers: Record<string, string>, name: string): number | undefined {
	const raw = headers[name] ?? headers[name.toLowerCase()];
	if (raw === undefined || raw.trim() === "") return undefined;
	const value = Number(raw);
	return Number.isFinite(value) ? value : undefined;
}

/**
 * Windows reported by one provider response. Anthropic sends utilization as a fraction, Codex as a percent. Only
 * windows that apply to `modelId` are returned.
 */
export function usageFromHeaders(
	provider: string,
	headers: Record<string, string> | undefined,
	modelId: string,
	now = Date.now(),
): WindowUsage[] {
	if (!headers) return [];
	const out: WindowUsage[] = [];
	if (provider === "anthropic") {
		for (const entry of ANTHROPIC_HEADER_WINDOWS) {
			if (entry.tier && !modelId.toLowerCase().includes(entry.tier)) continue;
			const utilization = headerNumber(headers, `anthropic-ratelimit-unified-${entry.header}-utilization`);
			if (utilization === undefined) continue;
			const reset = headerNumber(headers, `anthropic-ratelimit-unified-${entry.header}-reset`);
			out.push({
				window: entry.window,
				usedFraction: utilization,
				resetsAt: reset && reset > 0 ? reset * 1000 : undefined,
				durationMs: entry.durationMs,
				source: "headers",
				at: now,
			});
		}
	} else if (provider === "openai-codex") {
		for (const key of ["primary", "secondary"] as const) {
			const percent = headerNumber(headers, `x-codex-${key}-used-percent`);
			if (percent === undefined) continue;
			const reset = headerNumber(headers, `x-codex-${key}-reset-at`);
			const minutes = headerNumber(headers, `x-codex-${key}-window-minutes`);
			out.push({
				window: `openai-codex:${key}`,
				usedFraction: percent / 100,
				resetsAt: reset && reset > 0 ? reset * 1000 : undefined,
				durationMs: minutes && minutes > 0 ? minutes * 60_000 : undefined,
				source: "headers",
				at: now,
			});
		}
	}
	return out;
}

/**
 * Whether a limit gates `modelId`: provider-wide limits always do; a model- or tier-scoped limit (`7d:opus`,
 * `7d:fable`, …) only when the model id names it.
 */
export function limitAppliesToModel(limit: UsageLimit, modelId: string): boolean {
	const model = modelId.toLowerCase();
	const scopedModel = limit.scope.modelId?.toLowerCase();
	if (scopedModel) return model === scopedModel || model.includes(scopedModel) || scopedModel.includes(model);
	const tier = limit.scope.tier?.toLowerCase();
	if (tier) return model.includes(tier);
	return true;
}

export function identityOf(account: OAuthAccountSummary): OAuthAccountIdentity {
	return {
		email: account.email,
		accountId: account.accountId,
		projectId: account.projectId,
		orgId: account.orgId,
		orgName: account.orgName,
	};
}

/** Email when known, else the credential id; never a token. */
export function accountLabel(account: Pick<OAuthAccountSummary, "email" | "credentialId" | "accountId"> | undefined): string | undefined {
	if (!account) return undefined;
	return account.email || account.accountId || `credential ${account.credentialId}`;
}

export interface AccountUsage extends ShortLong {
	account: OAuthAccountSummary;
	windows: WindowUsage[];
}

/** Applicable windows of one account in a report set. */
export function accountUsage(
	reports: readonly UsageReport[],
	provider: string,
	account: OAuthAccountSummary,
	modelId: string,
): AccountUsage {
	const identity = identityOf(account);
	const byWindow = new Map<string, WindowUsage>();
	for (const report of reports) {
		if (report.provider !== provider) continue;
		for (const limit of report.limits) {
			if (!limitMatchesActiveAccount(report, limit, identity)) continue;
			if (!limitAppliesToModel(limit, modelId)) continue;
			const used = resolveUsedFraction(limit);
			if (used === undefined || !Number.isFinite(used)) continue;
			const previous = byWindow.get(limit.id);
			if (previous && previous.usedFraction >= used) continue;
			byWindow.set(limit.id, {
				window: limit.id,
				usedFraction: used,
				resetsAt: limit.window?.resetsAt,
				durationMs: limit.window?.durationMs,
				source: "reports",
				at: report.fetchedAt,
			});
		}
	}
	const windows = [...byWindow.values()];
	return { account, windows, ...shortLong(windows) };
}

/** Policy view of one account. */
export function accountState(usage: AccountUsage): AccountState {
	return {
		key: String(usage.account.credentialId),
		label: accountLabel(usage.account) ?? `credential ${usage.account.credentialId}`,
		short: usage.short,
		long: usage.long,
		shortResetsAt: usage.shortResetsAt,
	};
}

export function formatPercent(fraction: number | undefined): string {
	return fraction === undefined ? "?" : `${Math.round(fraction * 1000) / 10}%`;
}
