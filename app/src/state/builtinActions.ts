/** Built-in action handlers: navigation, shell UI, and bridge fallbacks for the selected live session. */
import { bridgeCall, host } from "../host";
import { quitApp } from "../host/platform";
import { orderedSessions } from "./groups";
import { setHistoryExpanded, useHistory } from "./history";
import { registerAction } from "./keys";
import type { ActionResult } from "./keys";
import { describeError, notify } from "./notify";
import { endSession, launchTempSession, navigateSessions, selectSession, selectedLiveSession, sessionBusy, useSessions } from "./sessions";
import { closeModal, openEndSession, openModal, openRenameSession, toggleRightPanel, toggleTranscriptCondensed, useUi } from "./ui";
import { startWalkthrough } from "./walkthrough";

/** Runs a bridge method on the selected live session; `false` (not handled) when no live session is selected. */
function onSelectedBridge(title: string, method: string, params?: unknown): ActionResult {
  const session = selectedLiveSession();
  if (!session) return false;
  if (!session.bridge) {
    notify("info", title, "This session has no OMP Desktop bridge connected.");
    return true;
  }
  return bridgeCall(session.instanceId, method, params).catch((err) => notify("error", title, describeError(err)));
}

function stepSession(delta: number): ActionResult {
  const ordered = orderedSessions();
  if (ordered.length === 0) return false;
  const selected = useSessions.getState().selected;
  const current = selected?.kind === "live" ? ordered.findIndex((s) => s.instanceId === selected.instanceId) : -1;
  const next = current < 0 ? (delta > 0 ? 0 : ordered.length - 1) : (current + delta + ordered.length) % ordered.length;
  selectSession({ kind: "live", instanceId: ordered[next].instanceId });
}

export function registerBuiltinActions(): void {
  registerAction("palette.open", () => {
    if (useUi.getState().modal === "palette") closeModal();
    else openModal("palette");
  });
  registerAction("session.new", () => openModal("newSession"));
  registerAction("session.newTemp", (event) => {
    // Holding the shortcut must never spawn multiple temp sessions.
    if (event?.repeat) return true;
    if (host.status.state !== "connected") {
      notify("error", "New temp session", "Host is not connected.");
      return true;
    }
    return launchTempSession().catch((err) => notify("error", "New temp session", describeError(err)));
  });
  registerAction("settings.open", () => openModal("settings"));
  registerAction("session.next", () => stepSession(1));
  registerAction("session.prev", () => stepSession(-1));
  registerAction("session.back", () => navigateSessions(-1));
  registerAction("session.forward", () => navigateSessions(1));
  for (let n = 1; n <= 9; n++) {
    registerAction(`session.goto${n}`, () => {
      const target = orderedSessions()[n - 1];
      if (!target) return false;
      selectSession({ kind: "live", instanceId: target.instanceId });
    });
  }
  registerAction("model.cycleForward", () => onSelectedBridge("Cycle model", "model.cycle", { direction: "forward" }));
  registerAction("model.cycleBackward", () => onSelectedBridge("Cycle model", "model.cycle", { direction: "backward" }));
  registerAction("thinking.cycle", () => onSelectedBridge("Cycle thinking level", "thinking.cycle"));
  registerAction("session.interrupt", () => {
    const session = selectedLiveSession();
    // Esc on an idle session passes through (closes popups, clears inputs, …).
    if (!session || !sessionBusy(session)) return false;
    return onSelectedBridge("Interrupt", "abort");
  });
  registerAction("session.compact", () => onSelectedBridge("Compact", "compact", {}));
  registerAction("session.rename", () => {
    const session = selectedLiveSession();
    if (!session) return false;
    if (!session.bridge) {
      notify("info", "Rename session", "This session has no OMP Desktop bridge connected.");
      return true;
    }
    openRenameSession(session);
  });
  registerAction("session.end", (event) => {
    // Holding the shortcut must never end another session after selection changes.
    if (event?.repeat) return true;
    const session = selectedLiveSession();
    if (!session) return false;
    if (!session.bridge && session.ptyId == null) {
      notify("info", "End session", "This session has no OMP Desktop bridge connected.");
      return true;
    }
    if (sessionBusy(session)) openEndSession(session);
    else return endSession(session);
  });
  registerAction("history.toggle", () => setHistoryExpanded(!useHistory.getState().expanded));
  registerAction("layout.toggleRight", () => toggleRightPanel());
  registerAction("transcript.toggleCondensed", toggleTranscriptCondensed);
  registerAction("app.walkthrough", () => startWalkthrough("manual"));
  registerAction("host.reconnect", () => host.reconnect());
  registerAction("app.reload", () => location.reload());
  registerAction("app.quit", () => quitApp());
}
