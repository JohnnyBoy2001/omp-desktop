/** Frontend state (zustand) and the action/keybinding registry. Call {@link initState} once at startup. */
import { useSyncExternalStore } from "react";
import { host } from "../host";
import { guiLog } from "../host/guiLog";
import type { HostStatus } from "../host";
import { onOpenSessionRequest, onWindowFocus, quitApp, showMainWindow } from "../host/platform";
import { initBroker, refreshBrokerStatus } from "./broker";
import { initHandoff } from "./handoff";
import { registerBuiltinActions } from "./builtinActions";
import { initDictation } from "./dictation";
import { initWorktreeInfo } from "./groups";
import { refreshHistory, reloadHistory, useHistory } from "./history";
import { installKeyDispatcher } from "./keys";
import { initModelVisibility, refreshModelVisibility } from "./modelVisibility";
import { notify } from "./notify";
import { restoreGate } from "./restore";
import { initSessions, openLiveSession, refreshSessions, useSessions } from "./sessions";
import { loadSettings } from "./settings";
import { closeModal } from "./ui";
import { initUpdates } from "./updates";
export * from "./activationCore";

export * from "./sessions";
export * from "./groups";
export * from "./groupStatusCore";
export * from "./folderFocusCore";
export * from "./folderFocus";
export * from "./history";
export * from "./settings";
export * from "./combo";
export * from "./keys";
export * from "./ui";
export * from "./notify";
export * from "./updates";
export * from "./broker";
export * from "./usageLimits";
export * from "./dictation";
export * from "./modelVisibility";
export * from "./walkthroughCore";
export * from "./walkthrough";

const subscribeStatus = (cb: () => void) => host.onStatus(cb);
const getStatus = () => host.status;

export function useHostStatus(): HostStatus {
  return useSyncExternalStore(subscribeStatus, getStatus);
}

let initialized = false;

/** Wires host events, keybindings and launch requests, then connects to the host. Idempotent. */
export function initState(): void {
  if (initialized) return;
  initialized = true;
  initSessions();
  initWorktreeInfo();
  registerBuiltinActions();
  installKeyDispatcher();
  initUpdates();
  initBroker();
  initHandoff();
  initDictation();
  initModelVisibility();

  let wasConnected = false;
  host.onStatus((status) => {
    const connected = status.state === "connected";
    if (connected && !wasConnected) {
      // The restore gate (upgrade restore remap) runs first on every connection; session lists apply after it.
      restoreGate()
        .then(refreshSessions)
        .catch((err) => notify("error", "Could not list sessions", String(err?.message ?? err)));
      loadSettings().catch((err) => notify("error", "Could not load settings", String(err?.message ?? err)));
      void refreshBrokerStatus();
      void refreshModelVisibility();
      if (useHistory.getState().expanded) void reloadHistory();
    }
    wasConnected = connected;
  });

  let liveSessionIds = "";
  let historyTimer: number | undefined;
  useSessions.subscribe(({ live }) => {
    const ids = live
      .map((row) => row.sessionId ?? "")
      .sort()
      .join();
    if (ids === liveSessionIds) return;
    liveSessionIds = ids;
    clearTimeout(historyTimer);
    historyTimer = window.setTimeout(refreshHistory, 500);
  });

  const focusMain = (reason: string) => {
    void showMainWindow()
      .then((r) => {
        if (r) guiLog(`ui.activate reason=${reason} found=${r.found} vis=${r.visible} min=${r.minimized} fg=${r.focused}`);
      })
      .catch((err) => guiLog(`ui.activate.err reason=${reason} err=${String(err)}`));
  };
  const openSessionFromActivation = (instanceId: string) => {
    closeModal();
    focusMain(`openSession:${instanceId}`);
    openLiveSession(instanceId);
  };
  host.on("ui.openSession", ({ instanceId }) => openSessionFromActivation(instanceId));
  host.on("ui.show", () => focusMain("show"));
  host.on("ui.quit", () => void quitApp());
  onOpenSessionRequest(openSessionFromActivation);

  // Unread marks: the host clears a session's mark while this window shows it focused and visible, and marks a turn
  // that ends while it doesn't (selection elsewhere, window blurred, minimized or hidden to the tray).
  let windowFocused = document.hasFocus();
  const reportViewing = () => {
    const { selected } = useSessions.getState();
    host.setViewing({
      instanceId: selected?.kind === "live" ? selected.instanceId : null,
      focused: windowFocused && document.visibilityState === "visible",
    });
  };
  onWindowFocus((focused) => {
    windowFocused = focused;
    reportViewing();
  });
  document.addEventListener("visibilitychange", reportViewing);
  useSessions.subscribe(reportViewing);

  host.start();
}
