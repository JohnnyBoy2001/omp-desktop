/**
 * Settings → Usage limits: every omp profile's accounts with their 5-hour and 7-day windows, fetched on demand with
 * `usage.accounts` (docs/protocol.md#usage-accounts). The host runs `omp usage` per profile (up to 45 s each, in
 * parallel), so the call gets a longer deadline than the client default. Also holds the tab's view (by account or by
 * profile, remembered in localStorage) and the by-account grouping.
 */
import { create } from "zustand";
import { host } from "../host";
import type { AccountUsage, UsageAccountsResult, UsageBalance, UsageWindowValue } from "../host";
import { describeError } from "./notify";

/** The Usage limits tab's view: each distinct account once, or every profile's accounts. */
export type UsageView = "accounts" | "profiles";

type UsageLimitsState = {
  result: UsageAccountsResult | null;
  loading: boolean;
  error: string | null;
  view: UsageView;
};

/** Above the host's 45 s per-profile `omp usage` deadline (profiles run concurrently). */
const USAGE_TIMEOUT_MS = 90_000;

const VIEW_KEY = "omp.usageLimits.view";

export const useUsageLimits = create<UsageLimitsState>(() => ({
  result: null,
  loading: false,
  error: null,
  view: localStorage.getItem(VIEW_KEY) === "profiles" ? "profiles" : "accounts",
}));

/**
 * Re-reads `usage.accounts` (never rejects; ignored while a request is in flight). A failure keeps the previous result
 * and sets `error` (an older host answers `unknown_method`).
 */
export function refreshUsageLimits(): Promise<void> {
  if (useUsageLimits.getState().loading) return Promise.resolve();
  useUsageLimits.setState({ loading: true });
  return host
    .call<UsageAccountsResult>("usage.accounts", {}, { timeoutMs: USAGE_TIMEOUT_MS })
    .then((result) => useUsageLimits.setState({ result, loading: false, error: null }))
    .catch((err) => useUsageLimits.setState({ loading: false, error: describeError(err) }));
}

export function setUsageView(view: UsageView): void {
  localStorage.setItem(VIEW_KEY, view);
  useUsageLimits.setState({ view });
}

/** One profile a distinct account is signed into; `disabled` is the cause when it is disabled there. */
export type AccountProfile = { profile: string; disabled: string | null };

/** One distinct account across every profile (see {@link groupUsageByAccount}). */
export type DistinctAccount = {
  /** Stable React key: provider + identity. */
  key: string;
  provider: string;
  label: string | null;
  /** `fetchedAt`, windows and balances of the most recently fetched non-disabled entry; null / [] when none was fetched. */
  fetchedAt: number | null;
  fiveHour: UsageWindowValue | null;
  sevenDay: UsageWindowValue | null;
  balances: UsageBalance[];
  /** Profiles that have this account, in the result's profile order. */
  profiles: AccountProfile[];
  /** Disabled in every profile that has it. */
  fullyDisabled: boolean;
};

export type FailedProfile = { profile: string; error: string };

export type UsageByAccount = { accounts: DistinctAccount[]; failed: FailedProfile[] };

/**
 * Identity of an account within its provider: its email (case- and space-insensitive), else its account id, else its
 * credential (one stored credential that several profiles read through the same auth broker); null when it has none
 * (never merged). Email wins because a ChatGPT/Codex account id can be a shared workspace id.
 */
function identity(account: AccountUsage): string | null {
  const email = account.email?.trim().toLowerCase();
  if (email) return `email:${email}`;
  if (account.accountId) return `id:${account.accountId}`;
  return account.credential ? `cred:${account.credential}` : null;
}

/** Host order: provider, then label (no label last); plain code-unit comparison like the host's. */
function compareAccounts(a: DistinctAccount, b: DistinctAccount): number {
  if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
  if (a.label === b.label) return 0;
  if (a.label === null) return 1;
  if (b.label === null) return -1;
  return a.label < b.label ? -1 : 1;
}

/**
 * Each distinct account of a `usage.accounts` result once (same provider and same {@link identity}), with the
 * profiles that have it, plus every profile whose `omp usage` failed (its accounts may be missing).
 */
export function groupUsageByAccount(result: UsageAccountsResult): UsageByAccount {
  const groups = new Map<string, { entries: AccountUsage[]; profiles: AccountProfile[] }>();
  const failed: FailedProfile[] = [];
  let anonymous = 0;
  for (const { profile, error, accounts } of result.profiles) {
    if (error !== null) failed.push({ profile, error });
    for (const account of accounts) {
      const id = identity(account);
      const key = `${account.provider}\u0000${id ?? `anon:${anonymous++}`}`;
      let group = groups.get(key);
      if (!group) {
        group = { entries: [], profiles: [] };
        groups.set(key, group);
      }
      group.entries.push(account);
      const seen = group.profiles.find((p) => p.profile === profile);
      if (!seen) group.profiles.push({ profile, disabled: account.disabled });
      else if (account.disabled === null) seen.disabled = null;
    }
  }
  const accounts: DistinctAccount[] = [];
  for (const [key, { entries, profiles }] of groups) {
    const active = entries.filter((e) => e.disabled === null);
    let shown: AccountUsage | null = null;
    for (const e of active) {
      if (e.fetchedAt !== null && (shown === null || e.fetchedAt > (shown.fetchedAt ?? -1))) shown = e;
    }
    accounts.push({
      key,
      provider: entries[0].provider,
      label: (shown ?? active[0] ?? entries[0]).label,
      fetchedAt: shown?.fetchedAt ?? null,
      fiveHour: shown?.fiveHour ?? null,
      sevenDay: shown?.sevenDay ?? null,
      balances: shown?.balances ?? [],
      profiles,
      fullyDisabled: active.length === 0,
    });
  }
  accounts.sort(compareAccounts);
  return { accounts, failed };
}
