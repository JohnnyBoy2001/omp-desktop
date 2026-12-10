/** Live sessions (host `sessions.list` + `sessions.changed` + `bridge.state`) and the current selection. */
import { create } from "zustand";
import { bridgeCall, host, HostError } from "../host";
import type { BridgeState, LiveSession, PreviousSession, RestoreReport, SessionRef } from "../host";
import { tempFolder } from "../host/platform";
import { movePanel } from "../panes/store";
import { rememberPrevious, useHistory } from "./history";
import { planOpenLiveSession } from "./activationCore";
import { navPush, navTarget, type NavHistory } from "./navHistory";
import { notify } from "./notify";
import { afterRestore } from "./restore";

type SessionsState = {
  live: LiveSession[];
  loaded: boolean;
  selected: SessionRef | null;
  /** Back/Forward history of selections; every selection change is recorded unless it repeats the current entry. */
  nav: NavHistory<SessionRef>;
  /**
   * Select the row matching this ptyId / instanceId / pid as soon as it appears (resume, new session,
   * --open-session, a session launched in its own terminal during a Full update). A pid follow lapses at
   * `pidDeadline` (the pid may be a launcher's, then reused) or when the user selects a session.
   */
  follow: { ptyId?: number; instanceId?: string; pid?: number; pidDeadline?: number } | null;
};

const SELECTED_KEY = "omp.selected";
const NAV_KEY = "omp.nav";

/** Selection survives UI reloads; a previous ref carries its record so its cwd/title are known without a list. */
function storedSelection(): SessionRef | null {
  try {
    const raw = sessionStorage.getItem(SELECTED_KEY);
    if (!raw) return null;
    const { ref, record } = JSON.parse(raw) as { ref: SessionRef; record?: PreviousSession };
    if (record) rememberPrevious(record);
    return ref;
  } catch {
    return null;
  }
}

function storedNav(): NavHistory<SessionRef> {
  try {
    const raw = sessionStorage.getItem(NAV_KEY);
    if (raw) return JSON.parse(raw) as NavHistory<SessionRef>;
  } catch {
    // Missing or malformed: start a new history.
  }
  return { entries: [], index: -1 };
}

export const useSessions = create<SessionsState>(() => ({
  live: [],
  loaded: false,
  selected: storedSelection(),
  nav: storedNav(),
  follow: null,
}));

function sameRef(a: SessionRef | null, b: SessionRef | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === "live" ? a.instanceId === (b as typeof a).instanceId : a.path === (b as typeof a).path;
}

/** User selection: also cancels a pending pid follow. */
export function selectSession(ref: SessionRef | null): void {
  if (useSessions.getState().follow?.pid !== undefined) useSessions.setState({ follow: null });
  setSelected(ref);
}

function setSelected(ref: SessionRef | null): void {
  if (sameRef(useSessions.getState().selected, ref)) return;
  if (ref) {
    const record = ref.kind === "previous" ? useHistory.getState().known[ref.path] : undefined;
    sessionStorage.setItem(SELECTED_KEY, JSON.stringify({ ref, record }));
  } else {
    sessionStorage.removeItem(SELECTED_KEY);
  }
  const { nav } = useSessions.getState();
  const nextNav = ref ? navPush(nav, ref, sameRef) : nav;
  if (nextNav !== nav) sessionStorage.setItem(NAV_KEY, JSON.stringify(nextNav));
  useSessions.setState({ selected: ref, nav: nextNav });
}

/** Index of the Back (-1) / Forward (1) target; a transcript can always be shown, a live session only while listed. */
function navTargetIndex(state: SessionsState, delta: 1 | -1): number {
  return navTarget(state.nav, delta, (ref) => ref.kind === "previous" || state.live.some((s) => s.instanceId === ref.instanceId));
}

/** Selects the previous (-1) / next (1) session in the selection history; `false` when there is none. */
export function navigateSessions(delta: 1 | -1): boolean {
  const state = useSessions.getState();
  const index = navTargetIndex(state, delta);
  if (index < 0) return false;
  const nav = { ...state.nav, index };
  sessionStorage.setItem(NAV_KEY, JSON.stringify(nav));
  useSessions.setState({ nav });
  selectSession(nav.entries[index]!);
  return true;
}

export function useCanNavigate(delta: 1 | -1): boolean {
  return useSessions((s) => navTargetIndex(s, delta) >= 0);
}

/** Selects `instanceId` now if listed (clearing any stale follow), otherwise follows it and refreshes if connected. */
export function openLiveSession(instanceId: string): void {
  const plan = planOpenLiveSession(useSessions.getState().live, instanceId);
  if (plan.kind === "select") {
    if (useSessions.getState().follow !== null) useSessions.setState({ follow: null });
    setSelected({ kind: "live", instanceId: plan.instanceId });
  } else {
    useSessions.setState({ follow: { instanceId: plan.instanceId } });
    if (host.connected) void refreshSessions().catch(() => {});
  }
}

/** Follows a GUI-started PTY session: selects its `starting` row, then its live row. */
export function followPty(ptyId: number): void {
  useSessions.setState({ follow: { ptyId } });
  applyLive(useSessions.getState().live);
}

export type LaunchOptions = { cwd: string; profile: string; resume?: string };

/** `pty.spawnOmp` result: a host PTY, or (during a Full update) an omp in its own console window. */
type SpawnOmpResult = { ptyId: number | null; pid?: number; external?: boolean };

/** How long a pid follow waits for its row; a launcher (.cmd/.ps1) pid never gets one. */
const PID_FOLLOW_MS = 30_000;

/**
 * Starts an omp TUI in a host ConPTY (new or `--resume <path>`) and selects it once it is listed. While a Full update
 * runs the host opens it in its own terminal window instead; that session is followed by its pid.
 */
export async function launchSession(options: LaunchOptions): Promise<void> {
  const result = await host.call<SpawnOmpResult>("pty.spawnOmp", options);
  if (result.ptyId != null) {
    followPty(result.ptyId);
    return;
  }
  if (result.external && result.pid) {
    useSessions.setState({ follow: { pid: result.pid, pidDeadline: Date.now() + PID_FOLLOW_MS } });
    applyLive(useSessions.getState().live);
    notify(
      "info",
      "Opened in a terminal window",
      "An OMP Desktop update is in progress, so this session runs in its own terminal window and keeps running when OMP Desktop restarts.",
    );
  }
}

let launchingTemp = false;

/** Starts a new default-profile session in the OS temp folder and selects it once listed. */
export async function launchTempSession(): Promise<void> {
  if (launchingTemp) return;
  launchingTemp = true;
  try {
    const cwd = await tempFolder();
    if (!cwd) throw new Error("Could not resolve the system temp folder.");
    await launchSession({ cwd, profile: "default" });
  } finally {
    launchingTemp = false;
  }
}

/** Resumes a previous session under its own profile and cwd in a host ConPTY; selects it once live. */
export async function resumePrevious(ref: { path: string; profile: string }): Promise<void> {
  let cwd: string | undefined = useHistory.getState().known[ref.path]?.cwd;
  if (!cwd) {
    const transcript = await host.call<{ header?: { cwd?: string } }>("history.transcript", { path: ref.path });
    cwd = transcript.header?.cwd;
  }
  if (!cwd) throw new Error("The session's working directory is unknown.");
  return launchSession({ cwd, profile: ref.profile, resume: ref.path });
}

/**
 * Ends the omp process. The bridge's `session.shutdown` exits omp cleanly (interrupting a running turn), so the row
 * leaves the live list and the transcript stays in Previous sessions; a GUI-started session the bridge can't end has
 * its PTY killed instead.
 */
export async function endSession(session: LiveSession): Promise<void> {
  if (session.bridge) {
    try {
      await bridgeCall(session.instanceId, "session.shutdown");
      return;
    } catch (err) {
      if (session.ptyId == null) {
        if (err instanceof HostError && err.code === "unknown_method") {
          throw new Error("This session runs an older OMP Desktop bridge. Exit it from its terminal instead.");
        }
        throw err;
      }
    }
  }
  if (session.ptyId == null) throw new Error("The session has no OMP Desktop bridge connected.");
  await host.call("pty.kill", { ptyId: session.ptyId });
}

/**
 * Swaps a live session to another OMP profile by ending the current session and starting a new one in the same
 * working directory under `targetProfile`. OMP profiles isolate auth, settings, and sessions, so live context cannot
 * carry over; the previous transcript stays in Previous sessions under the old profile.
 */
export async function swapSessionProfile(session: LiveSession, targetProfile: string): Promise<void> {
  const cwd = session.bridge?.cwd ?? session.cwd;
  if (!cwd) throw new Error("The session's working directory is unknown.");
  if (targetProfile === session.profile) return;
  await endSession(session);
  await launchSession({ cwd, profile: targetProfile });
}

/**
 * Last bridge state seen per live instance. A quitting omp drops its bridge before its registry row, so the row that
 * finally vanishes may carry `bridge: null`; this keeps its transcript path.
 */
const lastBridge = new Map<string, BridgeState>();

/** A live row that vanished becomes a read-only previous session when its transcript file is known. */
function asPrevious(row: LiveSession): PreviousSession | null {
  const bridge = row.bridge ?? lastBridge.get(row.instanceId);
  const file = bridge?.sessionFile;
  const sessionId = row.sessionId ?? bridge?.sessionId;
  if (!file || !sessionId) return null;
  return {
    profile: row.profile,
    path: file,
    sessionId,
    title: bridge?.title ?? row.name,
    cwd: bridge?.cwd ?? row.cwd,
    mtime: Date.now(),
    size: 0,
  };
}

/** A selected session that vanishes stays selected this long before it counts as ended (registry rows can flap). */
const VANISH_GRACE_MS = 3000;
let vanished: { row: LiveSession; timer: number } | null = null;

function clearVanished(): void {
  if (vanished) clearTimeout(vanished.timer);
  vanished = null;
}

/** Grace expired: an ended session becomes its read-only transcript when the file is known, else no selection. */
function endVanished(row: LiveSession): void {
  vanished = null;
  const { live, selected } = useSessions.getState();
  if (selected?.kind !== "live" || selected.instanceId !== row.instanceId) return;
  if (live.some((s) => s.instanceId === row.instanceId)) return;
  const previous = asPrevious(row);
  lastBridge.delete(row.instanceId);
  if (previous) rememberPrevious(previous);
  setSelected(previous ? { kind: "previous", path: previous.path, profile: previous.profile } : null);
}

function applyLive(next: LiveSession[]): void {
  const { live: prev, selected, follow } = useSessions.getState();
  let nextSelected = selected;
  const pidExpired = follow?.pid !== undefined && Date.now() >= (follow.pidDeadline ?? 0);
  let nextFollow = pidExpired ? null : follow;

  if (follow && !pidExpired) {
    const match =
      follow.ptyId !== undefined
        ? next.find((s) => s.ptyId === follow.ptyId)
        : follow.pid !== undefined
          ? next.find((s) => s.pid === follow.pid)
          : next.find((s) => s.instanceId === follow.instanceId);
    if (match) {
      nextSelected = { kind: "live", instanceId: match.instanceId };
      if (match.status === "live") nextFollow = null;
    }
  }

  if (nextSelected?.kind === "live") {
    const id = nextSelected.instanceId;
    if (next.some((s) => s.instanceId === id)) {
      if (vanished?.row.instanceId === id) clearVanished();
    } else {
      const gone = prev.find((s) => s.instanceId === id) ?? (vanished?.row.instanceId === id ? vanished.row : undefined);
      // `starting` rows are replaced by the registered row (same ptyId, new instanceId).
      const successor = gone?.ptyId != null ? next.find((s) => s.ptyId === gone.ptyId) : undefined;
      if (successor) {
        clearVanished();
        nextSelected = { kind: "live", instanceId: successor.instanceId };
      } else if (gone) {
        if (vanished?.row.instanceId !== id) {
          clearVanished();
          vanished = { row: gone, timer: window.setTimeout(() => endVanished(gone), VANISH_GRACE_MS) };
        }
      } else if (follow?.instanceId !== id && (follow?.ptyId === undefined || id !== `pty:${follow.ptyId}`)) {
        // Restored after a reload but no longer running. A followed session selected ahead of its row (upgrade
        // restore) stays selected until it is listed.
        nextSelected = null;
      }
    }
  } else {
    clearVanished();
  }

  // A registered row replaces its `starting` row (`pty:<ptyId>`); the panel state moves along before it is shown.
  for (const row of next) {
    if (row.status === "live" && row.ptyId !== null) {
      movePanel(`live:pty:${row.ptyId}`, `live:${row.instanceId}`, { overwrite: false });
    }
  }
  for (const row of next) if (row.bridge) lastBridge.set(row.instanceId, row.bridge);
  for (const id of lastBridge.keys()) {
    if (id !== vanished?.row.instanceId && !next.some((s) => s.instanceId === id)) lastBridge.delete(id);
  }
  useSessions.setState({ live: next, loaded: true, follow: nextFollow });
  setSelected(nextSelected);
}

export async function refreshSessions(): Promise<void> {
  const { live } = await host.call<{ live: LiveSession[] }>("sessions.list");
  await afterRestore(() => applyLive(live));
}

/**
 * Upgrade restore: moves a selection of a session from the previous host run (kept across a reconnect, or the host's
 * `selected` after an app restart) to what replaced it, so it never goes through the vanished → transcript grace.
 */
export function restoreSelection(report: RestoreReport): void {
  const vanishedId = vanished?.row.instanceId;
  if (vanishedId && report.entries.some((e) => e.oldInstanceId === vanishedId)) clearVanished();
  const { selected, follow, live } = useSessions.getState();
  // Without a selection the host's `selected` applies, unless an open request (toast, `--open-session`) is pending.
  const oldId = selected ? (selected.kind === "live" ? selected.instanceId : null) : follow ? null : report.selected;
  const entry = oldId ? report.entries.find((e) => e.kind === "omp" && e.oldInstanceId === oldId) : undefined;
  if (!entry) return;
  if (entry.outcome === "resumed" && entry.newPtyId !== null) {
    // Not listed yet: `applyLive` keeps a followed `pty:<id>` selected until its row appears.
    useSessions.setState({ follow: { ptyId: entry.newPtyId } });
    setSelected({ kind: "live", instanceId: `pty:${entry.newPtyId}` });
  } else if (entry.outcome === "alreadyLive" && entry.instanceId) {
    useSessions.setState({ follow: { instanceId: entry.instanceId } });
    setSelected({ kind: "live", instanceId: entry.instanceId });
  } else if ((entry.outcome === "skipped" || entry.outcome === "failed") && entry.sessionFile) {
    // A GUI that survived the host restart still lists the old row, which knows the transcript's cwd and title.
    const row = live.find((s) => s.instanceId === entry.oldInstanceId);
    const previous = row ? asPrevious(row) : null;
    if (previous?.path === entry.sessionFile) rememberPrevious(previous);
    setSelected({ kind: "previous", path: entry.sessionFile, profile: entry.profile ?? "default" });
  } else {
    // Nothing to show (e.g. skipped without a journal).
    setSelected(null);
  }
}

/** Wires host events into the store; call once. Session state is applied only after the connection's restore gate. */
export function initSessions(): void {
  host.on("sessions.changed", ({ live }) => void afterRestore(() => applyLive(live)));
  host.on("bridge.state", ({ instanceId, state }) =>
    void afterRestore(() => {
      lastBridge.set(instanceId, state);
      useSessions.setState((s) => ({
        live: s.live.map((row) => (row.instanceId === instanceId ? { ...row, bridge: state } : row)),
      }));
    }),
  );
}

export function useLiveSessions(): LiveSession[] {
  return useSessions((s) => s.live);
}

export function useLiveSession(instanceId: string | null | undefined): LiveSession | undefined {
  return useSessions((s) => (instanceId ? s.live.find((row) => row.instanceId === instanceId) : undefined));
}

export function useSelectedSession(): SessionRef | null {
  return useSessions((s) => s.selected);
}

/** The selected live session row, if the selection is live. */
export function selectedLiveSession(): LiveSession | undefined {
  const { selected, live } = useSessions.getState();
  return selected?.kind === "live" ? live.find((s) => s.instanceId === selected.instanceId) : undefined;
}

// ---- presentation helpers shared by the left pane, palette and navigation ----

/** Left-pane / palette label; matches the session header's fallback. */
export function sessionTitle(s: LiveSession): string {
  return s.bridge?.title || s.name || (s.status === "starting" ? "Starting…" : "Untitled session");
}

export function sessionModel(s: LiveSession): string | null {
  return s.bridge?.model?.id ?? s.model?.id ?? null;
}

export function sessionBusy(s: LiveSession): boolean {
  return s.bridge?.busy ?? s.busy ?? false;
}

/** A dialog awaits the user: mirrored to Collab guests, or open only in the omp terminal (bridge `input`). */
export function sessionNeedsInput(s: LiveSession): boolean {
  return s.inputRequired || (s.bridge?.input?.length ?? 0) > 0;
}

/** Last path segment of a Windows or POSIX path. */
export function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return (idx >= 0 ? trimmed.slice(idx + 1) : trimmed) || path;
}

/** Grouping key: exact folder, compared case-insensitively with normalized separators (Windows semantics). */
export function cwdKey(path: string): string {
  return path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}
