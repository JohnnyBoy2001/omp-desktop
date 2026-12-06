/**
 * Self-update: compares this GUI build with the source checkout's `origin/main` (Tauri `update_check`), prepares a
 * newer commit in the background (`update_prepare`, followed with `update_prepare_state`), applies the staged update
 * on request (`update_apply`) and follows the apply (`update_status`, `<dataDir>\updates\status.json`). Checks once
 * `host.info` is first available, then every 30 min; every check that finds a commit not yet staged or being prepared
 * starts preparing it. Polls every 3 s while preparing or applying.
 */
import { create } from "zustand";
import type { HostInfo, UpdateMode, UpdatePrepareState, UpdateRunStatus, UpdateStatus } from "../host";
import { updateApply, updateCheck, updatePrepare, updatePrepareState, updateStatus } from "../host/platform";
import { errorMessage } from "../panes/api";
import { notify } from "./notify";
import { useSettingsStore } from "./settings";

/** "Update when ready": the commit and mode the user confirmed while it was still being prepared. */
export type PendingApply = { commit: string; mode: UpdateMode };

type UpdatesState = {
  /** Last `update_check` result; null before the first check finishes. */
  status: UpdateStatus | null;
  checking: boolean;
  /** Last `update_prepare_state`/`update_prepare` result; null before the first read. */
  prepare: UpdatePrepareState | null;
  /** `update_prepare` refused or could not start (shown with Retry). */
  prepareError: string | null;
  /** Last update run; null when none was ever applied. */
  run: UpdateRunStatus | null;
  /** `update_apply` in flight. */
  applying: boolean;
  applyError: string | null;
  /** Applied automatically once the stage is ready, while this GUI lives. */
  pendingApply: PendingApply | null;
};

const CHECK_INTERVAL_MS = 30 * 60_000;
const POLL_MS = 3_000;
/** How long an apply whose applier has not written `status.json` yet is shown as starting. */
const APPLY_REPORT_MS = 60_000;
/** Applier exit code for an invalid or stale stage (nothing changed): prepared again. */
const EXIT_STALE_STAGE = 5;
/** `logFile` of the last finished run already announced with a notice (shown once, also across restarts). */
const SEEN_RUN_KEY = "omp.updates.seenRun";

export const useUpdates = create<UpdatesState>(() => ({
  status: null,
  checking: false,
  prepare: null,
  prepareError: null,
  run: null,
  applying: false,
  applyError: null,
  pendingApply: null,
}));

/** Whether an applier is running. */
export function updateRunActive(run: UpdateRunStatus | null): boolean {
  return run?.state === "running";
}

/**
 * Whether a Full update is being applied: it ends by restarting the host, so the host opens new sessions in their own
 * terminal window until then (docs/host.md#full-update-gate).
 */
export function fullUpdateRunning(run: UpdateRunStatus | null): boolean {
  return updateRunActive(run) && run?.mode === "Full";
}

/** First 7 characters of a commit sha. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** "Updated to abc1234 in 2.3 s" (the time from the confirmation until the new version was up), or without the time. */
export function updatedText(run: UpdateRunStatus): string {
  const to = run.toCommit ? ` to ${shortSha(run.toCommit)}` : "";
  const ready = run.timings?.readyMs;
  return `Updated${to}${ready != null ? ` in ${(ready / 1000).toFixed(1)} s` : ""}`;
}

function dataDir(): string | null {
  return useSettingsStore.getState().hostInfo?.dataDir ?? null;
}

let pollTimer: number | undefined;
let pollInFlight = false;
/** While an apply has not reported yet: the previous run's `logFile` (a read still showing it is ignored) and when. */
let awaitingApply: { previousLog: string | null; since: number } | null = null;

function schedulePolling(): void {
  const { prepare, run } = useUpdates.getState();
  const poll = prepare?.state === "preparing" || prepare?.applying === true || updateRunActive(run);
  if (poll && pollTimer === undefined) pollTimer = window.setInterval(pollAll, POLL_MS);
  else if (!poll && pollTimer !== undefined) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

/** Re-reads the prepare state and the run; a failed read keeps the last one (the next poll retries). */
function pollAll(): void {
  const dir = dataDir();
  if (!dir || pollInFlight) return;
  pollInFlight = true;
  Promise.all([
    updatePrepareState(dir).then(applyPrepare, () => {}),
    updateStatus(dir).then(applyRun, () => {}),
  ]).finally(() => {
    pollInFlight = false;
  });
}

function announceFinished(run: UpdateRunStatus): void {
  if (localStorage.getItem(SEEN_RUN_KEY) === run.logFile) return;
  localStorage.setItem(SEEN_RUN_KEY, run.logFile);
  if (run.state === "failed") {
    const detail = `${run.message ?? "See log."}${run.rolledBack ? " The previous version was restored." : ""}`;
    notify("error", "Update failed", detail);
    // The stage no longer matches the installed app: prepare the latest commit again.
    const latest = useUpdates.getState().status?.latestCommit;
    if (run.exitCode === EXIT_STALE_STAGE && latest) void prepareUpdate(latest, true);
  } else {
    notify("info", "OMP Desktop updated", `${updatedText(run)}.`);
  }
}

function applyRun(run: UpdateRunStatus | null): void {
  if (awaitingApply) {
    const stale = !run || run.logFile === awaitingApply.previousLog;
    if (stale && Date.now() - awaitingApply.since < APPLY_REPORT_MS) return;
    awaitingApply = null;
    if (stale) {
      useUpdates.setState({ run, applyError: "The updater did not report; see the apply logs in the updates folder." });
      schedulePolling();
      return;
    }
  }
  useUpdates.setState({ run });
  if (run && !updateRunActive(run)) announceFinished(run);
  schedulePolling();
}

function applyPrepare(prepare: UpdatePrepareState): void {
  useUpdates.setState({ prepare });
  schedulePolling();
  const { pendingApply } = useUpdates.getState();
  if (!pendingApply) return;
  if (prepare.state === "ready" && prepare.targetCommit === pendingApply.commit) {
    useUpdates.setState({ pendingApply: null });
    if (prepare.mode === pendingApply.mode) void applyUpdate(pendingApply.commit, pendingApply.mode);
    else {
      const staged = prepare.mode === "Full" ? "Full" : "GUI-only";
      useUpdates.setState({ applyError: `The update turned out to be a ${staged} update; confirm it again.` });
    }
  } else if (
    prepare.state === "failed" ||
    (prepare.state !== "preparing" && prepare.targetCommit !== pendingApply.commit)
  ) {
    useUpdates.setState({ pendingApply: null });
  }
}

let prepareInFlight: Promise<void> | null = null;

/**
 * Starts preparing `commit` unless it is being prepared, another commit is being prepared, or an update is being
 * applied. Without `force` (automatic, after a check) a commit that is staged or failed to prepare (also a failure
 * before any target was known) is left alone; `force` (Retry, or a stage the applier found stale) prepares it again,
 * replacing a ready stage. Never rejects; a refusal is kept as `prepareError`.
 */
export function prepareUpdate(commit: string, force = false): Promise<void> {
  const dir = dataDir();
  if (!dir) return Promise.resolve();
  if (prepareInFlight) return prepareInFlight;
  prepareInFlight = (async () => {
    try {
      const current = await updatePrepareState(dir);
      applyPrepare(current);
      if (current.state === "preparing") return;
      if (current.applying || updateRunActive(useUpdates.getState().run)) {
        // A finished applier can still hold its lock for a moment: a forced re-prepare tries again shortly.
        if (force) window.setTimeout(() => void prepareUpdate(commit, true), POLL_MS);
        return;
      }
      const failedEarly = current.state === "failed" && current.targetCommit === null;
      if (!force && (current.targetCommit === commit || failedEarly)) return;
      useUpdates.setState({ prepareError: null });
      applyPrepare(await updatePrepare(dir, commit, force));
    } catch (err) {
      // Tauri commands reject with `{code, message}`.
      useUpdates.setState({ prepareError: errorMessage(err) });
    } finally {
      prepareInFlight = null;
    }
  })();
  return prepareInFlight;
}

let checkInFlight: Promise<void> | null = null;

/**
 * Runs `update_check` with `host.info.commit` (never rejects; a failed call is kept as an `error` status), then starts
 * preparing an available commit ([`prepareUpdate`]).
 */
export function checkForUpdates(): Promise<void> {
  if (checkInFlight) return checkInFlight;
  useUpdates.setState({ checking: true });
  const hostCommit = useSettingsStore.getState().hostInfo?.commit ?? null;
  checkInFlight = updateCheck(hostCommit)
    .then(
      (status) => {
        useUpdates.setState({ status });
        if (status.state === "available" && status.latestCommit) void prepareUpdate(status.latestCommit);
      },
      (err) =>
        useUpdates.setState({
          status: {
            state: "error",
            reason: errorMessage(err),
            checkout: null,
            installedCommit: null,
            installedDirty: null,
            installedVersion: null,
            latestCommit: null,
            latestVersion: null,
            behind: null,
            commits: [],
            releases: [],
            hostChanged: null,
            checkedAt: Date.now(),
          },
        }),
    )
    .finally(() => {
      checkInFlight = null;
      useUpdates.setState({ checking: false });
    });
  return checkInFlight;
}

/**
 * Applies the staged `commit` in the confirmed `mode` (`update_apply`), then follows its `status.json`. Resolves true
 * once the applier started; a refusal is kept as `applyError`.
 */
export async function applyUpdate(commit: string, mode: UpdateMode): Promise<boolean> {
  const dir = dataDir();
  if (!dir) {
    useUpdates.setState({ applyError: "Not connected to the host yet." });
    return false;
  }
  if (useUpdates.getState().applying) return false;
  useUpdates.setState({ applying: true, applyError: null, pendingApply: null });
  const previousLog = useUpdates.getState().run?.logFile ?? null;
  try {
    const { logFile } = await updateApply(dir, commit, mode);
    const run = await updateStatus(dir).catch(() => null);
    if (logFile && run && run.logFile === logFile) {
      applyRun(run);
    } else {
      // Not reported yet: show it as running and let polling pick up the applier's status.
      awaitingApply = { previousLog, since: Date.now() };
      useUpdates.setState({
        run: {
          state: "running",
          mode,
          fromCommit: null,
          toCommit: commit,
          exitCode: null,
          message: null,
          logFile: logFile ?? "",
          startedAt: new Date().toISOString(),
          finishedAt: null,
          timings: null,
          rolledBack: false,
        },
      });
      schedulePolling();
    }
    return true;
  } catch (err) {
    useUpdates.setState({ applyError: errorMessage(err) });
    return false;
  } finally {
    useUpdates.setState({ applying: false });
  }
}

/** "Update when ready": applies `commit` in `mode` as soon as its prepare finishes (null cancels). */
export function setPendingApply(pending: PendingApply | null): void {
  useUpdates.setState({ pendingApply: pending, applyError: null });
  const { prepare } = useUpdates.getState();
  if (pending && prepare) applyPrepare(prepare);
}

let initialized = false;

/** Starts the update checks and reads the last run and the prepare state once `host.info` is available. Idempotent. */
export function initUpdates(): void {
  if (initialized) return;
  initialized = true;
  let seenDataDir: string | null = null;
  const onHostInfo = (info: HostInfo | null) => {
    if (!info || info.dataDir === seenDataDir) return;
    const first = seenDataDir === null;
    seenDataDir = info.dataDir;
    // Shows a run that finished while the app was closed (or restarted by it), and a prepare running in the background.
    updateStatus(info.dataDir).then(applyRun, () => {});
    updatePrepareState(info.dataDir).then(applyPrepare, () => {});
    if (!first) return;
    void checkForUpdates();
    window.setInterval(() => void checkForUpdates(), CHECK_INTERVAL_MS);
  };
  useSettingsStore.subscribe((s) => onHostInfo(s.hostInfo));
  onHostInfo(useSettingsStore.getState().hostInfo);
}
