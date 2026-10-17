/** Middle pane when nothing is selected (or the host is unreachable). */
import { Command, Plus, RotateCcw } from "lucide-react";
import { host } from "../host";
import { formatCombo, openModal, runAction, useHostStatus, useKeybindings, useLiveSessions } from "../state";

export function EmptyState() {
  const status = useHostStatus();
  const keys = useKeybindings();
  const count = useLiveSessions().length;
  const down = status.state === "unavailable";
  return (
    <div className="empty">
      <div className="empty-logo" aria-hidden>
        π
      </div>
      {down ? (
        <>
          <h1>OMP Desktop host is not reachable</h1>
          <p className="muted">{status.error ?? "Waiting for the host…"} Retrying automatically.</p>
          <button type="button" className="btn" onClick={() => host.reconnect()}>
            <RotateCcw size={14} /> Retry now
          </button>
        </>
      ) : (
        <>
          <h1>{count > 0 ? "Select a session" : "No live sessions"}</h1>
          <p className="muted">
            {count > 0
              ? `${count} live OMP session${count === 1 ? "" : "s"} on this machine. Pick one on the left or start a new one.`
              : "Start an OMP session here. Sessions started in a terminal show up on the left when omp's collab.autoStart is on; the OMP Desktop bridge extension adds full controls."}
          </p>
          <div className="empty-actions">
            <button type="button" className="btn btn-primary" onClick={() => openModal("newSession")}>
              <Plus size={14} /> New session
              {keys["session.new"] && <span className="kbd kbd-on-primary">{formatCombo(keys["session.new"])}</span>}
            </button>
            <button type="button" className="btn" onClick={() => runAction("palette.open")}>
              <Command size={14} /> Command palette
              {keys["palette.open"] && <span className="kbd">{formatCombo(keys["palette.open"])}</span>}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
