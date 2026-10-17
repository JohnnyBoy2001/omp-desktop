/** Left pane: header, live session tree, previous sessions, host status footer. */
import { Command, Plus, Settings } from "lucide-react";
import { formatCombo, openModal, runAction, useHostStatus, useKeybindings, useLiveSessions, useUpdates } from "../state";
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

export function LeftPane() {
  const keys = useKeybindings();
  const count = useLiveSessions().length;
  const updateAvailable = useUpdates((s) => s.status?.state === "available");
  const settingsLabel = updateAvailable ? "Settings — update available" : "Settings";
  const hint = (id: string, title: string) => (keys[id] ? `${title} (${formatCombo(keys[id]!)})` : title);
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
        <button
          type="button"
          className="icon-btn lp-gear"
          title={hint("settings.open", settingsLabel)}
          aria-label={settingsLabel}
          onClick={() => openModal("settings")}
        >
          <Settings size={15} />
          {updateAvailable && <span className="lp-gear-dot" aria-hidden />}
        </button>
      </footer>
    </aside>
  );
}
