/**
 * Self-update: compares this GUI build with the source checkout's `origin/main` (Tauri `update_check`), starts the
 * detached updater (`update_start`) and follows its run (`update_status`, `<dataDir>\updates\status.json`). Checks
 * once `host.info` is first available, then every 30 min; polls the run every 3 s while it is scheduled or running.
 */
import { create } from "zustand";
import type { HostInfo, UpdateMode, UpdateRunStatus, UpdateStatus } from "../host";
import { updateCheck, updateStart, updateStatus } from "../host/platform";
import { errorMessage } from "../panes/api";
import { notify } from "./notify";
import { useSettingsStore } from "./settings";

type UpdatesState = {
  /** Last `update_check` result; null before the first check finishes. */
  status: UpdateStatus | null;
  checking: boolean;
  /** Last update run; null when none was ever started. */
  run: UpdateRunStatus | null;
  starting: boolean;
  startError: string | null;
};

const CHECK_INTERVAL_MS = 30 * 60_000;
const RUN_POLL_MS = 3_000;
/** `logFile` of the last finished run already announced with a notice (shown once, also across restarts). */
const SEEN_RUN_KEY = "omp.updates.seenRun";

export const useUpdates = create<UpdatesState>(() => ({
  status: null,
  checking: false,
  run: null,
  starting: false,
  startError: null,
}));

/** Whether the run is still waiting for or inside its scheduled task. */
export function updateRunActive(run: UpdateRunStatus | null): boolean {
  return run?.state === "scheduled" || run?.state === "running";
}

/**
 * Whether a real Full update is running: it ends by restarting the host, so the host opens new sessions in their own
 * terminal window until then (docs/host.md#full-update-gate).
 */
export function fullUpdateRunning(run: UpdateRunStatus | null): boolean {
  return updateRunActive(run) && run?.mode === "Full" && !run.dryRun;
}

/** First 7 characters of a commit sha. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

let checkInFlight: Promise<void> | null = null;

/** Runs `update_check` with `host.info.commit` (never rejects; a failed call is kept as an `error` status). */
export function checkForUpdates(): Promise<void> {
  if (checkInFlight) return checkInFlight;
  useUpdates.setState({ checking: true });
  const hostCommit = useSettingsStore.getState().hostInfo?.commit ?? null;
  checkInFlight = updateCheck(hostCommit)
    .then(
      (status) => useUpdates.setState({ status }),
      (err) =>
        useUpdates.setState({
          status: {
            state: "error",
            reason: errorMessage(err),
            checkout: null,
            installedCommit: null,
            installedDirty: null,
            latestCommit: null,
            behind: null,
            commits: [],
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

let pollTimer: number | undefined;
let pollInFlight = false;

function announceFinished(run: UpdateRunStatus): void {
  if (localStorage.getItem(SEEN_RUN_KEY) === run.logFile) return;
  localStorage.setItem(SEEN_RUN_KEY, run.logFile);
  if (run.state === "failed") {
    notify("error", run.dryRun ? "Update dry run failed" : "Update failed", run.message ?? undefined);
  } else if (run.dryRun) {
    notify("info", "Update dry run finished", "Nothing was built, stopped or installed.");
  } else {
    notify("info", "OMP Desktop updated", run.toCommit ? `Now at ${shortSha(run.toCommit)}.` : undefined);
  }
}

function applyRun(run: UpdateRunStatus | null): void {
  useUpdates.setState({ run });
  if (run && !updateRunActive(run)) announceFinished(run);
  const active = updateRunActive(run);
  if (active && pollTimer === undefined) pollTimer = window.setInterval(pollRun, RUN_POLL_MS);
  else if (!active && pollTimer !== undefined) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

/** Re-reads the run status; a failed read keeps the last one (the next poll retries). */
function pollRun(): void {
  const dataDir = useSettingsStore.getState().hostInfo?.dataDir;
  if (!dataDir || pollInFlight) return;
  pollInFlight = true;
  updateStatus(dataDir)
    .then(applyRun, () => {})
    .finally(() => {
      pollInFlight = false;
    });
}

/**
 * Pulls `origin/main` into the checkout and schedules the updater with `update.ps1 -Mode <mode>` (`dryRun`: `-WhatIf`,
 * nothing is built, stopped or installed). Resolves true once scheduled; a refusal is kept as `startError`.
 */
export async function startUpdate(dryRun: boolean, mode: UpdateMode): Promise<boolean> {
  const dataDir = useSettingsStore.getState().hostInfo?.dataDir;
  if (!dataDir) {
    useUpdates.setState({ startError: "Not connected to the host yet." });
    return false;
  }
  if (useUpdates.getState().starting) return false;
  useUpdates.setState({ starting: true, startError: null });
  try {
    const { logFile } = await updateStart(dataDir, dryRun, mode);
    // The script wrote `scheduled` before returning; if that read fails, show it as scheduled and let polling correct it.
    const run = await updateStatus(dataDir).catch(() => null);
    applyRun(
      run ?? {
        state: "scheduled",
        dryRun,
        mode,
        fromCommit: null,
        toCommit: null,
        exitCode: null,
        message: null,
        logFile,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    );
    return true;
  } catch (err) {
    // Tauri commands reject with `{code, message}`.
    useUpdates.setState({ startError: errorMessage(err) });
    return false;
  } finally {
    useUpdates.setState({ starting: false });
  }
}

let initialized = false;

/** Starts the update checks and reads the last run once `host.info` is available. Idempotent. */
export function initUpdates(): void {
  if (initialized) return;
  initialized = true;
  let seenDataDir: string | null = null;
  const onHostInfo = (info: HostInfo | null) => {
    if (!info || info.dataDir === seenDataDir) return;
    const first = seenDataDir === null;
    seenDataDir = info.dataDir;
    // Shows a run that finished while the app was closed (or restarted by it).
    updateStatus(info.dataDir).then(applyRun, () => {});
    if (!first) return;
    void checkForUpdates();
    window.setInterval(() => void checkForUpdates(), CHECK_INTERVAL_MS);
  };
  useSettingsStore.subscribe((s) => onHostInfo(s.hostInfo));
  onHostInfo(useSettingsStore.getState().hostInfo);
}
