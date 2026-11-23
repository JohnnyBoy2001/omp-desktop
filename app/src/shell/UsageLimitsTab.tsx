/**
 * Settings → Usage limits: the 5-hour and 7-day quota windows of every account of every omp profile (`usage.accounts`,
 * refreshed when the tab mounts while connected and on **Refresh**), either each distinct account once (Accounts) or
 * grouped by profile (Profiles).
 */
import { LoaderCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { AccountUsage, ProfileUsage, UsageAccountsResult, UsageWindowValue } from "../host";
import { formatReset } from "../session/UsageMeter";
import {
  groupUsageByAccount,
  refreshUsageLimits,
  setUsageView,
  useHostStatus,
  useUsageLimits,
} from "../state";
import type { DistinctAccount, UsageView } from "../state";
import { relativeTime } from "./format";

const VIEWS: { id: UsageView; label: string; title: string }[] = [
  { id: "accounts", label: "Accounts", title: "Each account once, with the profiles signed into it" },
  { id: "profiles", label: "Profiles", title: "Every profile's accounts" },
];

/** Repaint cadence for "Updated …" and reset countdowns (also the New session dialog's). */
export const TICK_MS = 30_000;
/** A report fetched longer ago than this (omp's stale last-good) shows "as of …". */
const STALE_MS = 10 * 60_000;

function WindowCell({ win, resetUnit, now }: { win: UsageWindowValue | null; resetUnit: "m" | "h"; now: number }) {
  if (!win) return <span className="faint">—</span>;
  const fill = Math.min(Math.max(win.usedPercent, 0), 100);
  // Same thresholds as the composer's usage meter (`session/UsageMeter.tsx`).
  const tone = win.usedPercent >= 80 ? " is-danger" : win.usedPercent >= 50 ? " is-warn" : "";
  return (
    <div className={`st-usage-win${tone}`}>
      <div className="st-usage-win-top">
        <span className="st-usage-pct">{Math.round(win.usedPercent)}%</span>
        {win.resetsAt !== null && (
          <span className="st-hint" title={new Date(win.resetsAt).toLocaleString()}>
            resets in {formatReset(win.resetsAt - now, resetUnit)}
          </span>
        )}
      </div>
      <div className="st-usage-bar" aria-hidden>
        <div className="st-usage-fill" style={{ width: `${fill}%` }} />
      </div>
    </div>
  );
}

/** Account name + provider, the first line of an account cell. */
function AccountName({ provider, label }: { provider: string; label: string | null }) {
  return (
    <div className="st-usage-account">
      <span className="st-usage-label">{label ?? "Unnamed account"}</span>
      <span className="st-hint">{provider}</span>
    </div>
  );
}

/** "as of …" when the shown report is omp's stale last-good. */
function StaleHint({ fetchedAt, now }: { fetchedAt: number | null; now: number }) {
  if (fetchedAt === null || now - fetchedAt <= STALE_MS) return null;
  return <div className="st-hint">as of {relativeTime(fetchedAt, now)}</div>;
}

/** One table row: the account cell, then the 5-hour and 7-day windows. */
function UsageRow({
  account,
  windows,
  now,
}: {
  account: ReactNode;
  windows: { fiveHour: UsageWindowValue | null; sevenDay: UsageWindowValue | null };
  now: number;
}) {
  return (
    <tr>
      <td>{account}</td>
      <td>
        <WindowCell win={windows.fiveHour} resetUnit="m" now={now} />
      </td>
      <td>
        <WindowCell win={windows.sevenDay} resetUnit="h" now={now} />
      </td>
    </tr>
  );
}

function UsageTable({ children }: { children: ReactNode }) {
  return (
    <table className="st-usage-table">
      <thead>
        <tr>
          <th>Account</th>
          <th>5 hours</th>
          <th>7 days</th>
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}

function AccountRow({ account, now }: { account: AccountUsage; now: number }) {
  const { provider, label, fetchedAt, disabled } = account;
  return (
    <UsageRow
      account={
        <>
          <AccountName provider={provider} label={label} />
          {disabled !== null && <div className="st-hint st-invalid">Disabled: {disabled}</div>}
          <StaleHint fetchedAt={fetchedAt} now={now} />
        </>
      }
      windows={account}
      now={now}
    />
  );
}

/** Disabled lines: one "Disabled: …" when disabled everywhere for one cause, else one line per disabled profile. */
function DisabledLines({ account }: { account: DistinctAccount }) {
  const disabled = account.profiles.filter((p) => p.disabled !== null);
  const causes = new Set(disabled.map((p) => p.disabled));
  if (account.fullyDisabled && causes.size === 1) {
    return <div className="st-hint st-invalid">Disabled: {disabled[0].disabled}</div>;
  }
  return (
    <>
      {disabled.map((p) => (
        <div key={p.profile} className="st-hint st-invalid">
          Disabled in {p.profile}: {p.disabled}
        </div>
      ))}
    </>
  );
}

function DistinctAccountRow({ account, now }: { account: DistinctAccount; now: number }) {
  return (
    <UsageRow
      account={
        <>
          <AccountName provider={account.provider} label={account.label} />
          <div className="st-hint st-usage-profiles">{account.profiles.map((p) => p.profile).join(" · ")}</div>
          <DisabledLines account={account} />
          <StaleHint fetchedAt={account.fetchedAt} now={now} />
        </>
      }
      windows={account}
      now={now}
    />
  );
}

function AccountsView({ result, now }: { result: UsageAccountsResult; now: number }) {
  const { accounts, failed } = useMemo(() => groupUsageByAccount(result), [result]);
  return (
    <>
      {failed.map(({ profile, error }) => (
        <div key={profile} className="ns-error">
          {profile}: {error}
        </div>
      ))}
      {accounts.length === 0 ? (
        <div className="st-hint st-usage-empty">No accounts</div>
      ) : (
        <UsageTable>
          {accounts.map((account) => (
            <DistinctAccountRow key={account.key} account={account} now={now} />
          ))}
        </UsageTable>
      )}
    </>
  );
}

/** One profile's accounts as a usage table (Settings → Profiles, and the New session dialog). */
export function ProfileAccountsTable({ accounts, now }: { accounts: AccountUsage[]; now: number }) {
  return (
    <UsageTable>
      {accounts.map((account, i) => (
        <AccountRow key={`${account.provider}:${account.label ?? ""}:${i}`} account={account} now={now} />
      ))}
    </UsageTable>
  );
}

function ProfileSection({ usage, now }: { usage: ProfileUsage; now: number }) {
  return (
    <>
      <div className="st-sub">{usage.profile}</div>
      {usage.error !== null ? (
        <div className="ns-error">{usage.error}</div>
      ) : usage.accounts.length === 0 ? (
        <div className="st-hint st-usage-empty">No accounts</div>
      ) : (
        <ProfileAccountsTable accounts={usage.accounts} now={now} />
      )}
    </>
  );
}

export function UsageLimitsTab() {
  const status = useHostStatus();
  const { result, loading, error, view } = useUsageLimits();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (status.state === "connected") void refreshUsageLimits();
  }, [status.state]);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((tick) => tick + 1), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const now = Date.now();
  return (
    <div className="st-section">
      <div className="st-row">
        <div className="st-usage-views" role="radiogroup" aria-label="Show usage by">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              type="button"
              role="radio"
              aria-checked={view === v.id}
              className={view === v.id ? "is-active" : ""}
              title={v.title}
              onClick={() => setUsageView(v.id)}
            >
              {v.label}
            </button>
          ))}
        </div>
        <div className="st-usage-actions">
          <span className="st-hint">{result ? `Updated ${relativeTime(result.generatedAt, now)}` : ""}</span>
          <button type="button" className="btn" disabled={loading} onClick={() => void refreshUsageLimits()}>
            {loading && <LoaderCircle size={14} className="spin" />}
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>
      {error && <div className="ns-error">{error}</div>}
      {result ? (
        view === "accounts" ? (
          <AccountsView result={result} now={now} />
        ) : (
          result.profiles.map((usage) => <ProfileSection key={usage.profile} usage={usage} now={now} />)
        )
      ) : (
        !error && <div className="st-hint">Loading…</div>
      )}
    </div>
  );
}
