/** Typed wrappers for the RightPanes Tauri commands (app/src-tauri/src/panes, browser_pane.rs). */
import { invoke } from "@tauri-apps/api/core";

export type Eol = "lf" | "crlf";
export type Encoding = "utf8" | "utf8bom" | "utf16le" | "utf16be" | "windows1252";

/** Error shape of every panes command (`code` is stable). */
export type PanesError = { code: string; message: string };

export function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) return String(err.message);
  return String(err);
}

export function errorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) return String(err.code);
  return undefined;
}

export type DirEntry = { name: string; path: string; kind: "dir" | "file"; link: boolean; size: number | null };
export type DirListing = { entries: DirEntry[]; truncated: boolean };

export type FileContent =
  | { kind: "text"; text: string; eol: Eol; encoding: Encoding; size: number; version: string }
  | { kind: "binary"; size: number; version: string }
  | { kind: "tooLarge"; size: number; limit: number; version: string };

export type WriteResult = { version: string; size: number; encoding: Encoding };

export type StatusEntry = {
  path: string;
  origPath: string | null;
  kind: "ordinary" | "renamed" | "unmerged" | "untracked";
  index: string;
  worktree: string;
  submodule: boolean;
};

export type GitStatus = {
  repoRoot: string | null;
  branch: { head: string; oid: string | null; upstream: string | null; ahead: number; behind: number } | null;
  files: StatusEntry[];
  truncated: boolean;
};

export type DiffBase = "head" | "index";

export type DiffSide =
  | { kind: "text"; text: string; eol: Eol; encoding: Encoding }
  | { kind: "binary"; size: number }
  | { kind: "missing" }
  | { kind: "tooLarge"; size: number; limit: number };

export type FileDiff = { original: DiffSide; modified: DiffSide; version: string | null };

export type FsChanged = { root: string; paths: string[]; overflow: boolean; git: boolean };

export const fsApi = {
  list: (root: string, dir: string, showIgnored: boolean) =>
    invoke<DirListing>("fs_list", { root, dir, showIgnored }),
  read: (root: string, path: string) => invoke<FileContent>("fs_read", { root, path }),
  write: (root: string, path: string, text: string, eol: Eol, encoding: Encoding, expectedVersion: string | null) =>
    invoke<WriteResult>("fs_write", { root, path, text, eol, encoding, expectedVersion }),
  /** Replaces the watched set; returns canonical roots in input order. */
  watch: (roots: string[]) => invoke<string[]>("fs_watch", { roots }),
  unwatch: () => invoke<void>("fs_unwatch"),
};

export const gitApi = {
  status: (cwd: string) => invoke<GitStatus>("git_status", { cwd }),
  diff: (repoRoot: string, path: string, origPath: string | null, base: DiffBase) =>
    invoke<FileDiff>("git_diff_file", { repoRoot, path, origPath, base }),
  discard: (repoRoot: string, path: string, origPath: string | null, base: DiffBase, untracked: boolean) =>
    invoke<void>("git_discard_file", { repoRoot, path, origPath, base, untracked }),
};

export const openInVsCode = (root: string, path?: string, line?: number, column?: number) =>
  invoke<void>("open_in_vscode", { root, path: path ?? null, line: line ?? null, column: column ?? null });

export type PaneBounds = { x: number; y: number; width: number; height: number };
export type PaneInfo = { paneId: string; cdpUrl: string; dataDir: string; url: string | null };
export type PaneEvent = { paneId: string; url: string | null; title: string | null; loading: boolean | null };

export const browserApi = {
  open: (paneId: string, bounds: PaneBounds) => invoke<PaneInfo>("open_browser_pane", { paneId, bounds }),
  list: () => invoke<PaneInfo[]>("list_browser_panes"),
  setBounds: (paneId: string, bounds: PaneBounds) => invoke<void>("set_browser_pane_bounds", { paneId, bounds }),
  close: (paneId: string, purge: boolean) => invoke<void>("close_browser_pane", { paneId, purge }),
  navigate: (paneId: string, url: string) => invoke<void>("navigate_browser_pane", { paneId, url }),
  go: (paneId: string, action: "back" | "forward" | "reload" | "stop") =>
    invoke<void>("browser_pane_go", { paneId, action }),
  prune: (keep: string[]) => invoke<number>("prune_browser_profiles", { keep }),
};
