/** Left pane: header, live session tree, previous sessions, host and auth broker status footer. */
import { ArrowLeft, ArrowRight, Command, KeyRound, Plus, Settings } from "lucide-react";
import {
  formatCombo,
  navigateSessions,
  openModal,
  runAction,
  updateRunActive,
  useBrokerStatus,
  useCanNavigate,
  useHostStatus,
  useKeybindings,
  useLiveSessions,
  useUpdates,
} from "../state";
import { PreviousSessions } from "./PreviousSessions";
import { SessionTree } from "./SessionTree";

function HostIndicator() {
  const status = useHostStatus();
  const label =
    status.state === "connected"
      ? "Host connected"
      : status.state === "unavailable"
        ? "Host unavailable"
        : status.state === "reconnecting"
          ? "Reconnecting…"
          : "Connecting…";
  return (
    <button
      type="button"
      className="lp-host"
      title={status.error ? `${label}: ${status.error}` : label}
      onClick={() => openModal("settings")}
    >
      <span className={`lp-host-dot is-${status.state}`} />
      <span className="lp-host-label">{label}</span>
    </button>
  );
}

const normalizeUrl = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();

/** Auth broker reachability (host `broker.status`); hidden when monitoring is off or the host predates it. */
function BrokerIndicator() {
  const status = useBrokerStatus();
  if (!status?.enabled) return null;
  const state = status.reachable === null ? "unknown" : status.reachable ? "up" : "down";
  const watched = normalizeUrl(status.url);
  const users = status.profiles.filter((p) => normalizeUrl(p.url) === watched).map((p) => p.profile);
  const elsewhere = status.profiles.filter((p) => normalizeUrl(p.url) !== watched);
  const lines = [
    state === "up"
      ? `Auth broker reachable${status.version ? ` (v${status.version})` : ""}`
      : state === "down"
        ? `Auth broker unreachable${status.error ? `: ${status.error}` : ""}`
        : "Auth broker: checking…",
    status.url,
    status.checkedAt ? `Last checked ${new Date(status.checkedAt).toLocaleTimeString()}` : null,
    users.length > 0 ? `Used by: ${users.join(", ")}` : "No profile uses this broker",
    ...elsewhere.map((p) => `${p.profile} uses ${p.url}`),
  ];
  const title = lines.filter((line) => line !== null).join("\n");
  return (
    <button
      type="button"
      className="icon-btn lp-broker"
      title={title}
      aria-label={lines[0]!}
      onClick={() => openModal("settings")}
    >
      <KeyRound size={15} />
      <span className={`lp-broker-dot is-${state}`} aria-hidden />
    </button>
  );
}

export function LeftPane() {
  const keys = useKeybindings();
  const count = useLiveSessions().length;
  const updateAvailable = useUpdates((s) => s.status?.state === "available");
  const updating = useUpdates((s) => updateRunActive(s.run));
  const settingsLabel = updating
    ? "Settings — update in progress"
    : updateAvailable
      ? "Settings — update available"
      : "Settings";
  const hint = (id: string, title: string) => (keys[id] ? `${title} (${formatCombo(keys[id]!)})` : title);
  const canBack = useCanNavigate(-1);
  const canForward = useCanNavigate(1);
  return (
    <aside className="lp">
      <header className="lp-head">
        <span className="lp-brand">
          <span className="lp-logo" aria-hidden>
            π
          </span>
          OMP Desktop
        </span>
        <span className="lp-head-actions">
          <button type="button" className="icon-btn" title={hint("session.back", "Back")} disabled={!canBack} onClick={() => navigateSessions(-1)}>
            <ArrowLeft size={15} />
          </button>
          <button type="button" className="icon-btn" title={hint("session.forward", "Forward")} disabled={!canForward} onClick={() => navigateSessions(1)}>
            <ArrowRight size={15} />
          </button>
          <button type="button" className="icon-btn" title={hint("palette.open", "Command palette")} onClick={() => runAction("palette.open")}>
            <Command size={15} />
          </button>
        </span>
      </header>
      <button type="button" className="lp-new" onClick={() => openModal("newSession")} title={hint("session.new", "New session")}>
        <Plus size={15} />
        <span>New session</span>
        {keys["session.new"] && <span className="kbd">{formatCombo(keys["session.new"])}</span>}
      </button>
      <div className="lp-section-head">
        <span>Sessions</span>
        {count > 0 && <span className="faint lp-count">{count}</span>}
      </div>
      <div className="lp-scroll">
        <SessionTree />
      </div>
      <PreviousSessions />
      <footer className="lp-foot">
        <HostIndicator />
        <span className="lp-foot-actions">
          <BrokerIndicator />
          <button
            type="button"
            className="icon-btn lp-gear"
            title={hint("settings.open", settingsLabel)}
            aria-label={settingsLabel}
            onClick={() => openModal("settings")}
          >
            <Settings size={15} />
            {(updating || updateAvailable) && <span className="lp-gear-dot" aria-hidden />}
          </button>
        </span>
      </footer>
    </aside>
  );
}
