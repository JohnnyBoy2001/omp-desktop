/** Pure selection for the New session dialog's usage limits (`NewSessionDialog.tsx`). */
import type { AccountUsage, UsageAccountsResult } from "../host/types";

/**
 * Every account of `profile` when at least one has a 5-hour or 7-day window, else null: no result yet, a profile the
 * result does not list, a failed `omp usage` (no accounts), or only accounts without such limits.
 */
export function profileLimits(result: UsageAccountsResult | null, profile: string): AccountUsage[] | null {
  const accounts = result?.profiles.find((p) => p.profile === profile)?.accounts ?? [];
  return accounts.some((a) => a.fiveHour !== null || a.sevenDay !== null) ? accounts : null;
}
