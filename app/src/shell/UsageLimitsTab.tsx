/**
 * Settings → Usage limits: every omp profile's accounts with their 5-hour and 7-day quota windows (`usage.accounts`,
 * refreshed when the tab mounts while connected and on **Refresh**).
 */
import { LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import type { AccountUsage, ProfileUsage, UsageWindowValue } from "../host";
import { formatReset } from "../session/UsageMeter";
import { refreshUsageLimits, useHostStatus, useUsageLimits } from "../state";
import { relativeTime } from "./format";

/** Repaint cadence for "Updated …" and reset countdowns. */
const TICK_MS = 30_000;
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

function AccountRow({ account, now }: { account: AccountUsage; now: number }) {
  const { provider, label, fetchedAt, disabled } = account;
  return (
    <tr>
      <td>
        <div className="st-usage-account">
          <span className="st-usage-label">{label ?? "Unnamed account"}</span>
          <span className="st-hint">{provider}</span>
        </div>
        {disabled !== null && <div className="st-hint st-invalid">Disabled: {disabled}</div>}
        {fetchedAt !== null && now - fetchedAt > STALE_MS && (
          <div className="st-hint">as of {relativeTime(fetchedAt, now)}</div>
        )}
      </td>
      <td>
        <WindowCell win={account.fiveHour} resetUnit="m" now={now} />
      </td>
      <td>
        <WindowCell win={account.sevenDay} resetUnit="h" now={now} />
      </td>
    </tr>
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
        <table className="st-usage-table">
          <thead>
            <tr>
              <th>Account</th>
              <th>5 hours</th>
              <th>7 days</th>
            </tr>
          </thead>
          <tbody>
            {usage.accounts.map((account, i) => (
              <AccountRow key={`${account.provider}:${account.label ?? ""}:${i}`} account={account} now={now} />
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function UsageLimitsTab() {
  const status = useHostStatus();
  const { result, loading, error } = useUsageLimits();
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
        <span className="st-hint">{result ? `Updated ${relativeTime(result.generatedAt, now)}` : ""}</span>
        <button type="button" className="btn" disabled={loading} onClick={() => void refreshUsageLimits()}>
          {loading && <LoaderCircle size={14} className="spin" />}
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {error && <div className="ns-error">{error}</div>}
      {result
        ? result.profiles.map((usage) => <ProfileSection key={usage.profile} usage={usage} now={now} />)
        : !error && <div className="st-hint">Loading…</div>}
    </div>
  );
}
