/**
 * Settings → Usage limits: 5-hour and 7-day quota windows and prepaid balances across every signed-in OMP profile
 * (`usage.accounts`, refreshed when the tab mounts while connected and force-refreshed with cache invalidation on
 * **Refresh**). Uses a left provider rail paired with separated, sticky-gutter provider sections (S3).
 */
import { LoaderCircle } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { AccountUsage, UsageAccountsResult, UsageBalance, UsageWindowValue } from "../host";
import { formatReset } from "../session/UsageMeter";
import { groupUsageByAccount, refreshUsageLimits, useHostStatus, useUsageLimits } from "../state";
import type { DistinctAccount } from "../state";
import { relativeTime } from "./format";

/** Repaint cadence for "Updated …" and reset countdowns (also the New session dialog's). */
export const TICK_MS = 30_000;
/** A report fetched longer ago than this (omp's stale last-good) shows "as of …". */
const STALE_MS = 10 * 60_000;
/** Remaining quota at or below 20% (≥80% used) turns red. */
const LOW_USED_PERCENT = 80;

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  "openai-codex": "OpenAI Codex",
  openai: "OpenAI",
  "github-copilot": "GitHub Copilot",
  "google-gemini": "Google Gemini",
  gemini: "Google Gemini",
  google: "Google Gemini",
  venice: "Venice",
  opencode: "OpenCode",
  deepseek: "DeepSeek",
  kimi: "Kimi",
};

function formatProviderName(provider: string): string {
  const known = PROVIDER_NAMES[provider.toLowerCase()];
  if (known) return known;
  return provider
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function isLowWindow(win: UsageWindowValue | null): boolean {
  return win !== null && win.usedPercent >= LOW_USED_PERCENT;
}

function isLowAccount(account: DistinctAccount): boolean {
  return (
    isLowWindow(account.fiveHour) ||
    isLowWindow(account.sevenDay) ||
    account.balances.some((b) => b.remaining <= 0)
  );
}

/** Local clock time for a reset timestamp (includes weekday when not today). */
function formatResetClock(resetsAt: number, now: number): string {
  const d = new Date(resetsAt);
  const today = new Date(now);
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (sameDay) return time;
  const day = d.toLocaleDateString(undefined, { weekday: "short" });
  return `${day} ${time}`;
}

/** `$0.10` for USD, else the amount with its unit (`0 credits`). */
function formatBalance({ remaining, unit }: UsageBalance): string {
  if (unit?.toLowerCase() === "usd") {
    return remaining.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 });
  }
  const amount = remaining.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return unit ? `${amount} ${unit}` : amount;
}

/* ---- Shared table exported for NewSessionDialog ---- */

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

function AccountName({ provider, label }: { provider: string; label: string | null }) {
  return (
    <div className="st-usage-account">
      <span className="st-usage-label">{label ?? "Unnamed account"}</span>
      <span className="st-hint">{provider}</span>
    </div>
  );
}

function StaleHint({ fetchedAt, now }: { fetchedAt: number | null; now: number }) {
  if (fetchedAt === null || now - fetchedAt <= STALE_MS) return null;
  return <div className="st-hint">as of {relativeTime(fetchedAt, now)}</div>;
}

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

/** One profile's accounts as a usage table (used by the New session dialog). */
export function ProfileAccountsTable({ accounts, now }: { accounts: AccountUsage[]; now: number }) {
  return (
    <UsageTable>
      {accounts.map((account, i) => (
        <AccountRow key={`${account.provider}:${account.label ?? ""}:${i}`} account={account} now={now} />
      ))}
    </UsageTable>
  );
}

/* ---- Redesigned S3 Usage Limits Tab ---- */

/** Disabled notices: one line when disabled everywhere for one cause, else one per disabled profile. */
function DisabledLines({ account }: { account: DistinctAccount }) {
  const disabled = account.profiles.filter((p) => p.disabled !== null);
  if (disabled.length === 0) return null;
  const causes = new Set(disabled.map((p) => p.disabled));
  if (account.fullyDisabled && causes.size === 1) {
    return <div className="st-ul-disabled">Disabled: {disabled[0].disabled}</div>;
  }
  return (
    <>
      {disabled.map((p) => (
        <div key={p.profile} className="st-ul-disabled">
          Disabled in <strong>{p.profile}</strong>: {p.disabled}
        </div>
      ))}
    </>
  );
}

function StackedMeterRow({
  label,
  win,
  resetUnit,
  now,
}: {
  label: string;
  win: UsageWindowValue | null;
  resetUnit: "m" | "h";
  now: number;
}) {
  if (!win) {
    return (
      <div className="st-ul-meter">
        <div className="st-ul-meter-top">
          <span className="st-ul-meter-name">{label}</span>
          <span className="faint st-ul-mono">—</span>
        </div>
      </div>
    );
  }
  const used = Math.round(win.usedPercent);
  const left = Math.max(0, 100 - used);
  const fill = Math.min(Math.max(win.usedPercent, 0), 100);
  const low = isLowWindow(win);
  return (
    <div className={`st-ul-meter${low ? " is-low" : ""}`}>
      <div className="st-ul-meter-top">
        <div className="st-ul-meter-left">
          <span className="st-ul-meter-name">{label}</span>
          {win.resetsAt !== null && (
            <span className="st-ul-meter-reset" title={new Date(win.resetsAt).toLocaleString()}>
              Resets in {formatReset(win.resetsAt - now, resetUnit)} ({formatResetClock(win.resetsAt, now)})
            </span>
          )}
        </div>
        <div className="st-ul-meter-right">
          <span className="st-ul-meter-rem st-ul-mono">{left}% left</span>
          <span className="st-ul-meter-pct st-ul-mono">{used}%</span>
        </div>
      </div>
      <div className="st-ul-bar" aria-hidden>
        <div className="st-ul-fill" style={{ width: `${fill}%` }} />
      </div>
    </div>
  );
}

function AccountSectionRow({ account, now }: { account: DistinctAccount; now: number }) {
  const balances = account.balances ?? [];
  const showWindows = account.fiveHour !== null || account.sevenDay !== null || balances.length === 0;
  const low = isLowAccount(account);
  const stale = account.fetchedAt !== null && now - account.fetchedAt > STALE_MS;
  return (
    <article className={`st-ul-row${low ? " is-low" : ""}`}>
      <div className="st-ul-row-head">
        <div className="st-ul-email">
          <span>{account.label ?? "Unnamed account"}</span>
          {stale && account.fetchedAt !== null && (
            <span className="st-ul-stale">as of {relativeTime(account.fetchedAt, now)}</span>
          )}
        </div>
        <div className="st-ul-profiles">
          <span className="st-ul-prof-cap">Profiles</span>
          {account.profiles.map((p, i) => (
            <Fragment key={p.profile}>
              {i > 0 && (
                <span className="st-ul-prof-sep" aria-hidden>
                  /
                </span>
              )}
              <span
                className={`st-ul-prof-item${p.disabled !== null ? " is-disabled" : ""}`}
                title={p.disabled !== null ? `Disabled in ${p.profile}: ${p.disabled}` : `Active in ${p.profile}`}
              >
                {p.profile}
              </span>
            </Fragment>
          ))}
        </div>
      </div>
      <DisabledLines account={account} />
      {showWindows && (
        <div className="st-ul-meters">
          <StackedMeterRow label="5-hour limit" win={account.fiveHour} resetUnit="m" now={now} />
          <StackedMeterRow label="7-day limit" win={account.sevenDay} resetUnit="h" now={now} />
        </div>
      )}
      {balances.length > 0 && (
        <div className="st-ul-balances">
          {balances.map((balance) => (
            <div key={balance.label} className={`st-ul-balance${balance.remaining <= 0 ? " is-low" : ""}`}>
              <span className="st-ul-balance-lbl">{balance.label}</span>
              <span className="st-ul-balance-val st-ul-mono">{formatBalance(balance)}</span>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

type ProviderGroup = {
  provider: string;
  name: string;
  accounts: DistinctAccount[];
  lowCount: number;
  railSummary: string;
};

function buildProviderGroups(accounts: DistinctAccount[]): ProviderGroup[] {
  const map = new Map<string, DistinctAccount[]>();
  for (const acct of accounts) {
    let list = map.get(acct.provider);
    if (!list) {
      list = [];
      map.set(acct.provider, list);
    }
    list.push(acct);
  }
  const groups: ProviderGroup[] = [];
  for (const [provider, items] of map) {
    const lowCount = items.filter(isLowAccount).length;
    const withFive = items.filter((a) => a.fiveHour !== null);
    let railSummary: string;
    if (withFive.length > 0) {
      const best = Math.min(...withFive.map((a) => Math.round(a.fiveHour!.usedPercent)));
      railSummary = `${best}%`;
    } else {
      const firstBal = items.find((a) => a.balances.length > 0)?.balances[0];
      railSummary = firstBal ? formatBalance(firstBal) : String(items.length);
    }
    groups.push({
      provider,
      name: formatProviderName(provider),
      accounts: items,
      lowCount,
      railSummary,
    });
  }
  return groups;
}

function UsageLimitsContent({
  result,
  selectedProfile,
  now,
}: {
  result: UsageAccountsResult;
  selectedProfile: string;
  now: number;
}) {
  const [selectedProvider, setSelectedProvider] = useState<string>("all");
  const [onlyLow, setOnlyLow] = useState(false);
  const [query, setQuery] = useState("");

  const { accounts, failed } = useMemo(() => groupUsageByAccount(result), [result]);

  const visibleFailed = useMemo(
    () => (selectedProfile === "all" ? failed : failed.filter((f) => f.profile === selectedProfile)),
    [failed, selectedProfile],
  );

  const baseFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return accounts.filter((a) => {
      if (selectedProfile !== "all" && !a.profiles.some((p) => p.profile === selectedProfile)) return false;
      if (onlyLow && !isLowAccount(a)) return false;
      if (q) {
        const hay = `${a.label ?? ""} ${a.provider} ${formatProviderName(a.provider)} ${a.profiles
          .map((p) => p.profile)
          .join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [accounts, selectedProfile, onlyLow, query]);

  const lowCount = useMemo(() => baseFiltered.filter(isLowAccount).length, [baseFiltered]);
  const railGroups = useMemo(() => buildProviderGroups(baseFiltered), [baseFiltered]);

  const activeProvider =
    selectedProvider === "all" || railGroups.some((g) => g.provider === selectedProvider) ? selectedProvider : "all";

  const visibleGroups = useMemo(
    () => (activeProvider === "all" ? railGroups : railGroups.filter((g) => g.provider === activeProvider)),
    [railGroups, activeProvider],
  );

  return (
    <>
      {visibleFailed.map(({ profile, error }) => (
        <div key={profile} className="ns-error">
          {profile}: {error}
        </div>
      ))}

      {accounts.length === 0 ? (
        <div className="st-card">
          <div className="st-card-row">
            <div className="st-hint">No accounts</div>
          </div>
        </div>
      ) : (
        <>
          <div className="st-ul-toolbar">
            <input
              type="search"
              className="st-ul-search"
              placeholder="Filter by email, provider, or profile…"
              aria-label="Filter accounts"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="button"
              className={`st-ul-low-btn${onlyLow ? " is-active" : ""}`}
              aria-pressed={onlyLow}
              onClick={() => setOnlyLow((v) => !v)}
            >
              <span className="st-ul-red-dot" aria-hidden />
              <span>Low (≤20% left) · {lowCount}</span>
            </button>
          </div>

          <div className="st-ul-layout">
            <nav className="st-ul-rail" aria-label="Providers">
              <div className="st-ul-rail-head">Providers</div>
              <button
                type="button"
                className={`st-ul-rail-item${activeProvider === "all" ? " is-active" : ""}`}
                onClick={() => setSelectedProvider("all")}
              >
                <span className="st-ul-rail-name">All providers</span>
                <span className="st-ul-rail-right st-ul-mono">{baseFiltered.length}</span>
              </button>
              {railGroups.length > 0 && <div className="st-ul-rail-sep" />}
              {railGroups.map((g) => {
                const active = activeProvider === g.provider;
                const hasLow = g.lowCount > 0;
                return (
                  <button
                    key={g.provider}
                    type="button"
                    className={`st-ul-rail-item${active ? " is-active" : ""}${hasLow ? " has-low" : ""}`}
                    onClick={() => setSelectedProvider(active ? "all" : g.provider)}
                  >
                    <span className="st-ul-rail-name">{g.name}</span>
                    <span className="st-ul-rail-right">
                      <span className="st-ul-mono">{g.railSummary}</span>
                      {hasLow && <span className="st-ul-red-dot" title="An account has ≤20% left" />}
                    </span>
                  </button>
                );
              })}
            </nav>

            <div className="st-ul-sections">
              {visibleGroups.length === 0 ? (
                <div className="st-hint st-ul-empty">No accounts match this filter.</div>
              ) : (
                visibleGroups.map((group) => (
                  <section key={group.provider} className="st-ul-section">
                    <header className="st-ul-gutter">
                      <div className="st-ul-gutter-title">{group.name}</div>
                      <div className="st-ul-gutter-meta">
                        {group.lowCount > 0 && (
                          <span className="st-ul-gutter-low">
                            <span className="st-ul-red-dot" aria-hidden />
                            {group.lowCount} low
                          </span>
                        )}
                        <span>
                          {group.accounts.length} account{group.accounts.length === 1 ? "" : "s"}
                        </span>
                      </div>
                    </header>
                    <div className="st-ul-rows">
                      {group.accounts.map((account) => (
                        <AccountSectionRow key={account.key} account={account} now={now} />
                      ))}
                    </div>
                  </section>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}

export function UsageLimitsTab() {
  const status = useHostStatus();
  const { result, loading, error } = useUsageLimits();
  const [selectedProfile, setSelectedProfile] = useState<string>("all");
  const [, setTick] = useState(0);

  useEffect(() => {
    if (status.state === "connected") void refreshUsageLimits();
  }, [status.state]);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((tick) => tick + 1), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const profileNames = useMemo(() => result?.profiles.map((p) => p.profile) ?? [], [result]);
  const activeProfile =
    selectedProfile === "all" || profileNames.includes(selectedProfile) ? selectedProfile : "all";
  const now = Date.now();

  return (
    <div className="st-view st-ul-view">
      <div className="st-page-head st-ul-page-head">
        <div>
          <h1 className="st-page-title">Usage limits</h1>
          <p className="st-page-desc">
            5-hour and 7-day quota windows across every signed-in OMP profile.
            {result ? ` Updated ${relativeTime(result.generatedAt, now)}.` : ""}
          </p>
        </div>
        <div className="st-usage-actions">
          {profileNames.length > 1 && (
            <div className="st-seg st-ul-profile-seg" role="radiogroup" aria-label="Filter by profile">
              <button
                type="button"
                role="radio"
                aria-checked={activeProfile === "all"}
                className={activeProfile === "all" ? "is-active" : ""}
                onClick={() => setSelectedProfile("all")}
              >
                All profiles
              </button>
              {profileNames.map((profile) => (
                <button
                  key={profile}
                  type="button"
                  role="radio"
                  aria-checked={activeProfile === profile}
                  className={activeProfile === profile ? "is-active" : ""}
                  onClick={() => setSelectedProfile(profile)}
                >
                  {profile}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="btn"
            disabled={loading}
            title="Invalidate cached usage reports and fetch live limits"
            onClick={() => void refreshUsageLimits({ force: true })}
          >
            {loading && <LoaderCircle size={14} className="spin" />}
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>
      {error && <div className="ns-error">{error}</div>}
      {result ? (
        <UsageLimitsContent result={result} selectedProfile={activeProfile} now={now} />
      ) : (
        !error && <div className="st-hint">Loading…</div>
      )}
    </div>
  );
}
