/** Tauri-or-browser platform adapter. In a plain browser (dev URL) Tauri-only features degrade gracefully. */
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { tempDir } from "@tauri-apps/api/path";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { UpdateApplyResult, UpdateMode, UpdatePrepareState, UpdateRunStatus, UpdateStatus } from "./types";

export const inTauri = isTauri();

export type HostEndpoint = { pid: number; port: number; token: string; startedAt: number };

async function devJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `${url}: HTTP ${res.status}`);
  return body;
}

/**
 * Live host endpoint. In Tauri this starts the host sidecar when none is running (≤5 s), but only while the window is
 * on screen (shown, not minimized); the browser dev endpoint never launches one.
 */
export function resolveEndpoint(): Promise<HostEndpoint> {
  return inTauri ? invoke<HostEndpoint>("host_endpoint") : devJson<HostEndpoint>("/__omp/host-endpoint");
}

export function listProfiles(): Promise<string[]> {
  return inTauri ? invoke<string[]>("list_profiles") : devJson<string[]>("/__omp/profiles");
}

/** Long (non-8.3) spelling of each folder, same order; unchanged outside the desktop app. */
export function longPaths(paths: string[]): Promise<string[]> {
  return inTauri && paths.length ? invoke<string[]>("long_paths", { paths }) : Promise.resolve(paths);
}

/** OS temp folder (`std::env::temp_dir`) in its long spelling, without a trailing separator; falls back to dev endpoint in browser. */
export async function tempFolder(): Promise<string | null> {
  if (!inTauri) {
    return devJson<{ path?: string }>("/__omp/temp-dir")
      .then((res) => (res.path?.trim() ? res.path.trim() : null))
      .catch(() => null);
  }
  const raw = await tempDir();
  const trimmed = raw.replace(/[\\/]+$/, "");
  const dir = /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
  if (!dir) return null;
  const [long] = await longPaths([dir]);
  return long ?? dir;
}

/** Native folder picker; null when cancelled or unavailable (browser). */
export async function pickFolder(defaultPath?: string): Promise<string | null> {
  if (!inTauri) return null;
  const picked = await openDialog({
    directory: true,
    multiple: false,
    defaultPath,
    title: "Choose a folder for the session",
  });
  return typeof picked === "string" ? picked : null;
}

export type ShowMainResult = { found: boolean; visible: boolean; minimized: boolean; focused: boolean };

export async function showMainWindow(): Promise<ShowMainResult | void> {
  if (inTauri) return invoke<ShowMainResult>("show_main_window");
  window.focus();
}

/** Exits the GUI process (closing the window only hides it). */
export async function quitApp(): Promise<void> {
  if (inTauri) await invoke("app_quit");
  else window.close();
}

/** How `show_terminal` found the window: own console, pseudo-console owner (Windows Terminal), ancestor process. */
export type ShowTerminalResult = {
  focused: boolean;
  method: "console" | "console-owner" | "ancestor" | "none";
  exe: string | null;
};

/** Brings the terminal window hosting process `pid` to the foreground (desktop app only). */
export async function showTerminalWindow(pid: number): Promise<ShowTerminalResult> {
  if (!inTauri) return { focused: false, method: "none", exe: null };
  return invoke<ShowTerminalResult>("show_terminal", { pid });
}

/** `--open-session <instanceId>` from the initial launch or a second launch (single-instance forwarding). */
export function onOpenSessionRequest(cb: (instanceId: string) => void): () => void {
  if (!inTauri) return () => {};
  let disposed = false;
  const consume = () =>
    void invoke<string | null>("take_pending_open_session").then((id) => {
      if (id && !disposed) cb(id);
    });
  const unlisten = listen<string>("open-session", () => consume());
  consume();
  return () => {
    disposed = true;
    void unlisten.then((fn) => fn());
  };
}

export type FileDrop = {
  dropId: string;
  paths: string[];
  /** Main-webview-relative physical pixels; divide by devicePixelRatio for DOM hit testing. */
  position: { x: number; y: number };
};

/** Native file drops are delivered only to the main webview; browsers have no absolute-path drop API. */
export function onFileDrop(cb: (drop: FileDrop) => void): () => void {
  if (!inTauri) return () => {};
  let disposed = false;
  const unlisten = getCurrentWebview().listen<FileDrop>("composer-file-drop", ({ payload }) => {
    if (!disposed) cb(payload);
  });
  return () => {
    disposed = true;
    void unlisten.then((fn) => fn());
  };
}

/** Consume one image authorized by a native drop; never accepts an arbitrary filesystem path. */
export async function readDroppedImage(dropId: string, index: number): Promise<ArrayBuffer> {
  if (!inTauri) throw new Error("Dropped images need the desktop app.");
  return invoke<ArrayBuffer>("read_dropped_image", { dropId, index });
}

/**
 * Reports whether this window has focus: now, then on every change. In the desktop app this is the native window's
 * focus (still true while a browser pane inside it has focus; false once hidden to the tray or minimized).
 */
export function onWindowFocus(cb: (focused: boolean) => void): () => void {
  if (!inTauri) {
    const report = () => cb(document.hasFocus());
    window.addEventListener("focus", report);
    window.addEventListener("blur", report);
    report();
    return () => {
      window.removeEventListener("focus", report);
      window.removeEventListener("blur", report);
    };
  }
  const win = getCurrentWindow();
  let disposed = false;
  let changed = false;
  const unlisten = win.onFocusChanged(({ payload }) => {
    changed = true;
    if (!disposed) cb(payload);
  });
  void win.isFocused().then((focused) => {
    // A focus event that arrived first is newer than this answer.
    if (!disposed && !changed) cb(focused);
  });
  return () => {
    disposed = true;
    void unlisten.then((fn) => fn());
  };
}

export async function revealPath(path: string): Promise<void> {
  if (!inTauri) return;
  await revealItemInDir(path);
}

/**
 * Fetches the source checkout's `origin/main` and compares it with this GUI build (`hostCommit`: `host.info.commit`,
 * for `hostChanged`). In a browser it reports `unavailable`.
 */
export function updateCheck(hostCommit: string | null): Promise<UpdateStatus> {
  if (!inTauri) {
    return Promise.resolve({
      state: "unavailable",
      reason: "Updates need the desktop app.",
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
    });
  }
  return invoke<UpdateStatus>("update_check", { hostCommit });
}

/** The background prepare and the staged update (`<dataDir>\updates`); `none` in a browser. */
export function updatePrepareState(dataDir: string): Promise<UpdatePrepareState> {
  if (!inTauri) {
    return Promise.resolve({
      state: "none",
      targetCommit: null,
      mode: null,
      via: null,
      startedAt: null,
      finishedAt: null,
      message: null,
      logFile: null,
      applying: false,
    });
  }
  return invoke<UpdatePrepareState>("update_prepare_state", { dataDir });
}

/**
 * Prepares `commit` in the background: checks it out in the stage worktree and starts its `prepare-update.ps1`
 * (detached, below-normal priority), which builds it into `<dataDir>\updates\stage`. Resolves the resulting state (no
 * new start when that commit is being prepared, or already staged unless `force`). Rejects in a browser.
 */
export async function updatePrepare(dataDir: string, commit: string, force: boolean): Promise<UpdatePrepareState> {
  if (!inTauri) throw new Error("Updating needs the desktop app.");
  return invoke<UpdatePrepareState>("update_prepare", { dataDir, commit, force });
}

/**
 * Starts the staged applier for `commit` in the confirmed `mode` (refused when the stage differs); its progress lands
 * in `<dataDir>\updates\status.json`. Rejects in a browser.
 */
export async function updateApply(dataDir: string, commit: string, mode: UpdateMode): Promise<UpdateApplyResult> {
  if (!inTauri) throw new Error("Updating needs the desktop app.");
  return invoke<UpdateApplyResult>("update_apply", { dataDir, commit, mode });
}

/** The last applied update (`<dataDir>\updates\status.json`); null when none (always in a browser). */
export function updateStatus(dataDir: string): Promise<UpdateRunStatus | null> {
  return inTauri ? invoke<UpdateRunStatus | null>("update_status", { dataDir }) : Promise.resolve(null);
}

/** Creates a public GitHub feedback issue via `gh` CLI; returns the created (or existing matching) issue number. */
export async function feedbackCreate(text: string, requestId: string, count: number): Promise<number> {
  if (!inTauri) throw new Error("Sending feedback needs the desktop app.");
  return invoke<number>("feedback_create", { text, requestId, count });
}

/** Uploads one raw PNG/JPEG screenshot comment (1-based `index`) for an existing feedback issue. */
export async function feedbackScreenshot(
  issueNumber: number,
  index: number,
  requestId: string,
  bytes: ArrayBuffer,
): Promise<void> {
  if (!inTauri) throw new Error("Sending feedback needs the desktop app.");
  return invoke<void>("feedback_screenshot", bytes, {
    headers: {
      "x-feedback-issue": String(issueNumber),
      "x-feedback-index": String(index),
      "x-feedback-id": requestId,
    },
  });
}
