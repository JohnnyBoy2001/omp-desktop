/**
 * Settings → Usage limits: every omp profile's accounts with their 5-hour and 7-day windows, fetched on demand with
 * `usage.accounts` (docs/protocol.md#usage-accounts). The host runs `omp usage` per profile (up to 45 s each, in
 * parallel), so the call gets a longer deadline than the client default.
 */
import { create } from "zustand";
import { host } from "../host";
import type { UsageAccountsResult } from "../host";
import { describeError } from "./notify";

type UsageLimitsState = { result: UsageAccountsResult | null; loading: boolean; error: string | null };

/** Above the host's 45 s per-profile `omp usage` deadline (profiles run concurrently). */
const USAGE_TIMEOUT_MS = 90_000;

export const useUsageLimits = create<UsageLimitsState>(() => ({ result: null, loading: false, error: null }));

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
