/** Typed wrappers for the RightPanes Tauri commands (app/src-tauri/src/panes, browser_pane.rs, lsp). */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";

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

export type FileDiff = { original: DiffSide; modified: DiffSide; version: string | null; review?: ReviewIdentity };

/** One file of the branch diff (merge base → working tree). */
export type BranchEntry = {
  path: string;
  origPath: string | null;
  /** A added, M modified, D deleted, R renamed, T type changed, U unmerged. */
  status: "A" | "M" | "D" | "R" | "T" | "U";
  added: number | null;
  deleted: number | null;
  binary: boolean;
  untracked: boolean;
  submodule: boolean;
};

export type ReviewEntry = { path: string; origPath: string | null; status: BranchEntry["status"] };
export type ReviewIdentity =
  | { kind: "token"; token: string }
  | { kind: "unavailable"; reason: "binary" | "tooLarge" | "symlink" | "submodule" }
  | { kind: "error"; message: string };
export type BranchReviewToken = { entry: ReviewEntry; identity: ReviewIdentity | { kind: "deferred" } };

export type BaseSource = "override" | "pullRequest" | "remoteHead" | "default";

export type BranchChanges = {
  /** Current branch, null when HEAD is detached. */
  head: string | null;
  headOid: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Commits not pushed (vs upstream, or vs every remote branch without one); null = unknown. */
  unpushed: number | null;
  remote: string | null;
  base: { name: string; source: BaseSource; oid: string; mergeBase: string } | null;
  /** Override / PR target that has no local remote-tracking ref (fallback base used instead). */
  requestedMissing: string | null;
  problem: { code: "unborn" | "noRemote" | "noBase" | "noMergeBase"; message: string } | null;
  files: BranchEntry[];
  total: number;
  truncated: boolean;
  statsSkipped: boolean;
};

/** `draft` is an open PR not yet ready for review. */
export type PrState = "open" | "draft" | "merged" | "closed";
export type PullRequest = {
  number: number;
  url: string;
  title: string;
  baseBranch: string;
  headBranch: string;
  state: PrState;
};
/** `pr` in any state; `pr: null` without a `note` = the branch has no PR. */
export type PrLookup = { provider: "github" | "azure" | null; pr: PullRequest | null; note: string | null };

/** Repository facts of one folder (left-pane nesting); `toplevel` null = not in a git work tree. */
export type WorktreeInfo = { toplevel: string | null; mainRoot: string | null; linked: boolean };

/** Sparse layout of a placement rule: `/`-separated paths relative to the repository; `productRoot` "" = the root. */
export type WorktreeSparseRule = { productRoot: string; requiredProducts: string[]; directories: string[] };
/** Effective rule of a placement folder; without a rule file: no prefix, full checkout. */
export type WorktreeRule = { branchPrefix: string; sparse: WorktreeSparseRule | null };
/** A folder New worktree can create into. `rule` is null exactly when `ruleError` is set (creating there is refused). */
export type WorktreePlacement = {
  path: string;
  label: string;
  isDefault: boolean;
  rule: WorktreeRule | null;
  ruleError: string | null;
};
export type WorktreePlacements = { mainRoot: string; placements: WorktreePlacement[] };
/**
 * Product folders at the local `baseRef` (`<remote>/<main branch>`, or the local default branch without a remote),
 * sorted case-insensitively.
 */
export type WorktreeProducts = { baseRef: string; products: string[] };
/**
 * `products`: checked-out products of a sparse placement, `null` for a full checkout. `warning`: why it started from a
 * local branch (`baseRef`) instead of the freshly fetched remote main (no remote, or the fetch failed); else `null`.
 */
export type CreatedWorktree = {
  path: string;
  branch: string;
  baseRef: string;
  baseCommit: string;
  products: string[] | null;
  warning: string | null;
};
/** `branch`: the removed worktree's branch (kept), null when its HEAD was detached. */
export type RemovedWorktree = { path: string; branch: string | null };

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
  /** Net branch diff; `base` overrides the base (`origin/x`), `prBase` is the open PR's target branch. */
  branchChanges: (repoRoot: string, base: string | null, prBase: string | null) =>
    invoke<BranchChanges>("git_branch_changes", { repoRoot, base, prBase }),
  branchDiff: (repoRoot: string, mergeBase: string, entry: ReviewEntry) =>
    invoke<FileDiff>("git_branch_diff_file", { repoRoot, mergeBase, entry }),
  branchReviewTokens: (repoRoot: string, mergeBase: string, entries: ReviewEntry[]) =>
    invoke<BranchReviewToken[]>("git_branch_review_tokens", { repoRoot, mergeBase, entries }),
  remoteBranches: (repoRoot: string) =>
    invoke<{ branches: string[]; truncated: boolean }>("git_remote_branches", { repoRoot }),
  /** `git fetch <remote> <branch>` for one base (explicit user action; the only network call). */
  fetchBase: (repoRoot: string, base: string) => invoke<void>("git_fetch_base", { repoRoot, base }),
  pullRequest: (repoRoot: string, refresh: boolean) => invoke<PrLookup>("git_pull_request", { repoRoot, refresh }),
  /** Repository facts per folder, in input order (failures read as "not a repository"). */
  worktreeInfo: (paths: string[]) => invoke<WorktreeInfo[]>("git_worktree_info", { paths }),
  /** Placement folders for New worktree on `cwd`'s repository (read-only, no network). */
  worktreePlacements: (cwd: string) => invoke<WorktreePlacements>("git_worktree_placements", { cwd }),
  /** Products a sparse placement can add, listed at the local remote main (no network). */
  worktreeProducts: (cwd: string, placement: string) =>
    invoke<WorktreeProducts>("git_worktree_products", { cwd, placement }),
  /**
   * Fetches the repository remote's main branch (falling back to the local default branch, with `warning`, without a
   * remote or when the fetch fails), then creates branch `<rule prefix><name>` at it, checked out in
   * `<placement>\<name as folder name>` (sparse with the rule's products plus `extraProducts`).
   */
  createWorktree: (args: { cwd: string; placement: string; name: string; extraProducts: string[] }) => {
    const { cwd, placement, name, extraProducts } = args;
    return invoke<CreatedWorktree>("git_worktree_create", { cwd, placement, name, extraProducts });
  },
  /**
   * Deletes linked worktree `path` (its toplevel) and unregisters it; its branch stays. Stops file watchers inside it.
   * Without `force`, uncommitted changes or untracked files fail with code `dirty`.
   */
  removeWorktree: (path: string, force: boolean) => invoke<RemovedWorktree>("git_worktree_remove", { path, force }),
};

/** Opens `root` (and `path` at `line`/`column`) in the first installed VS Code-family editor. */
export const openInVsCode = (root: string, path?: string, line?: number, column?: number) =>
  invoke<void>("open_in_vscode", { root, path: path ?? null, line: line ?? null, column: column ?? null });
/** Name of the editor `openInVsCode` launches ("VS Code", "VS Code Insiders", "Cursor", "VSCodium", "Windsurf"), or null when none is installed. */
export const findVsCodeEditor = () => invoke<string | null>("find_vscode_editor");

/** Language server state for a file (`unsupported`: no server handles its extension). */
export type LspState = "unsupported" | "missing" | "idle" | "starting" | "ready" | "error";
export type LspServerInfo = { id: string; name: string; installCommand?: string };
/** `root`: the server's project root (its key with `server.id`), when a server handles the file. */
export type LspStatus = { server: LspServerInfo | null; state: LspState; message?: string; root?: string };
/** A result location: 0-based LSP line/character (UTF-16); `path` absolute; `inRoot`: inside the queried Files root. */
export type LspLocation = {
  path: string;
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
  preview?: string;
  inRoot: boolean;
};
export type LspOp = "definition" | "references" | "implementation";
export type LspLocations = { locations: LspLocation[] };
export type LspInstallResult = { ok: boolean; output: string };
/** `lsp-status` event: a server (`serverId`, project `root`) changed state. */
export type LspStatusEvent = { serverId: string; root: string; state: LspState; message?: string };
/**
 * A language server entry of the `lsp.servers` setting; an `id` of a built-in (`typescript`, `csharp`) overrides its
 * fields. `extensions`: extension without the dot → languageId. `rootMarkers`: priority tiers (an array = alternatives).
 */
export type LspServerConfig = {
  id: string;
  name?: string;
  command?: string;
  args?: string[];
  extensions?: Record<string, string>;
  rootMarkers?: (string | string[])[];
  installCommand?: string;
  disabled?: boolean;
};

/** Code navigation through language servers run by the app (rejections are `PanesError`s; `lsp_missing` = not installed). */
export const lspApi = {
  /** Never starts a server. */
  status: (root: string, path: string) => invoke<LspStatus>("lsp_status", { root, path }),
  /** Runs the server's install command (the caller confirms first). */
  install: (serverId: string) => invoke<LspInstallResult>("lsp_install", { serverId }),
  /** `text`: the editor buffer (may be unsaved) when `path` is open in one, else null (read from disk). Starts the server on first use. */
  request: (root: string, path: string, text: string | null, op: LspOp, line: number, character: number) =>
    invoke<LspLocations>("lsp_request", { root, path, text, op, line, character }),
  /** Locations in other files that use `path` (its exports / declared types); `text` as for `request`. */
  fileReferences: (root: string, path: string, text: string | null) =>
    invoke<LspLocations>("lsp_file_references", { root, path, text }),
  /** The last Files editor tab of `path` closed: every server holding it drops it. */
  close: (path: string) => invoke<void>("lsp_close", { path }),
  /** Replaces the configured server list (`null` = built-in defaults only). */
  configure: (servers: LspServerConfig[] | null) => invoke<void>("lsp_configure", { servers }),
  onStatus: (handler: (event: LspStatusEvent) => void): Promise<UnlistenFn> =>
    listen<LspStatusEvent>("lsp-status", ({ payload }) => handler(payload)),
};

/** Physical px relative to the window client area (CSS px × `devicePixelRatio`, rounded). */
export type PaneBounds = { x: number; y: number; width: number; height: number };
/** `browser`: the session's OMP browser target (own profile, CDP endpoint). `pr`: the PR status tab (shared profile, no CDP). */
export type PaneKind = "browser" | "pr";
export type PaneInfo = { paneId: string; dataDir: string; url: string | null } & (
  | { kind: "browser"; cdpUrl: string }
  | { kind: "pr"; cdpUrl: null }
);
export type PaneEvent = { paneId: string; url: string | null; title: string | null; loading: boolean | null };

export const browserApi = {
  open: (paneId: string, bounds: PaneBounds, kind: PaneKind) =>
    invoke<PaneInfo>("open_browser_pane", { paneId, bounds, kind }),
  list: () => invoke<PaneInfo[]>("list_browser_panes"),
  setBounds: (paneId: string, bounds: PaneBounds) => invoke<void>("set_browser_pane_bounds", { paneId, bounds }),
  /** `purge` also deletes a Browser pane's profile; the shared PR profile is never purged. */
  close: (paneId: string, purge: boolean) => invoke<void>("close_browser_pane", { paneId, purge }),
  navigate: (paneId: string, url: string) => invoke<void>("navigate_browser_pane", { paneId, url }),
  go: (paneId: string, action: "back" | "forward" | "reload" | "stop") =>
    invoke<void>("browser_pane_go", { paneId, action }),
  prune: (keep: string[]) => invoke<number>("prune_browser_profiles", { keep }),
};
