# Right panel

The right panel holds the tools for the selected session in up to seven tabs: **Changes** (git review and discard), **Files** (tree, editor and code navigation), **Terminal** (PowerShell by default, or the `terminalShell` setting), **Todos** (the session's todo plan), **Raw OMP** (the session's own omp TUI), **Browser** (an embedded browser the session's OMP browser tool drives) and **PR status** (the branch's open pull request in a separate embedded pane). This page covers the frontend under `app/src/panes/` and the native code behind it: the `panes::*` Tauri commands (including the Files tab's language servers, `panes::lsp`) and `browser_pane.rs`. It also explains how the panel uses the host's PTYs and the bridge's browser target. The host side of those features is documented elsewhere and only linked here. The panes backend also serves the left pane's [worktree commands](#left-pane-worktree-commands); their UI is in [gui.md#live-sessions](gui.md#live-sessions).

**Source of truth**

| Area | Paths |
|---|---|
| Panel shell, state | `app/src/panes/RightPanel.tsx`, `store.ts`, `index.ts`, `PaneEmpty.tsx`, `panes.css` |
| Typed command wrappers | `app/src/panes/api.ts` |
| Git and file-change state | `app/src/panes/repo.ts`, `branch.ts`, `watch.ts`, `gitStatus.ts`, `paths.ts` |
| Changes tab and review state | `app/src/panes/changes/{ChangesTab,BranchView,BasePicker,DiffView}.tsx`, `app/src/panes/{review,reviewCore}.ts` |
| Files tab, editor | `app/src/panes/files/{FilesTab,FileTree}.tsx`, `files/actions.ts`, `app/src/panes/editor/{documents.ts,CodeEditor.tsx,monaco.ts,monaco-setup.ts}` |
| Files code navigation | `app/src/panes/files/{lsp.ts,ReferencesPanel.tsx}`, `app/src/panes/editor/lsp-monaco.ts`, `app/src-tauri/src/panes/lsp/{mod,config,server,rpc,spawn,locations,uri}.rs` |
| Terminal / Raw OMP | `app/src/panes/terminal/{TerminalTab,RawTab,TerminalView}.tsx`, `PtyTerminal.ts`, `pool.ts`, `ptys.ts`, `keys.ts` |
| Todos tab | `app/src/panes/todos/TodosTab.tsx`; the shared plan model and tree `app/src/collab-ui/todos/{todos.ts,TodoTree.tsx,todo-tree.css}` |
| Browser / PR status | `app/src/panes/browser/{BrowserTab.tsx,PrTab.tsx,PaneSlot.tsx,manager.ts}`, `app/src-tauri/src/browser_pane.rs` |
| Native panes backend | `app/src-tauri/src/panes/{mod,paths,fs,text,git,branch,review,pr,process,watch,vscode,worktree,worktree_rule,error}.rs` |
| Registration, ACL | `app/src-tauri/src/lib.rs` (`generate_handler!`), `app/src-tauri/build.rs` (app manifest), `app/src-tauri/capabilities/default.json` |

Last verified against commit `fd10d6f` (PR status toolbar updated; all color palettes update `:root` app tokens for Monaco and terminals as of `51a1147`; other sections as of `320673c` / `17f1e4c` / `b4bb964`).

- [How it fits together](#how-it-fits-together)
- [Panel shell](#panel-shell)
- [Changes](#changes)
- [Files](#files)
- [Terminal](#terminal)
- [Raw OMP](#raw-omp)
- [Todos](#todos)
- [Browser](#browser)
- [PR status](#pr-status)
- [Left-pane worktree commands](#left-pane-worktree-commands)
- [Path confinement](#path-confinement)
- [File watching](#file-watching)
- [Tauri commands](#tauri-commands)
- [Limits](#limits)
- [Testing](#testing)
- [Limitations](#limitations)

## How it fits together

```mermaid
flowchart LR
  subgraph GUI["omp-desktop.exe (Tauri)"]
    UI["App UI webview 'main'<br/>app/src/panes"]
    RS["Rust: panes::*, browser_pane"]
    BP["Browser pane WebView2<br/>own profile + CDP port"]
    PR["PR pane WebView2<br/>shared profile, no CDP"]
  end
  LS["Language servers<br/>typescript-language-server, roslyn-language-server"]
  Host["omp-desktop-host<br/>ConPTY: shells, omp TUI"]
  Tools["git, gh, az, VS Code-family editor"]
  FS[("Workspace files")]
  OMP["omp process + bridge"]
  UI -- "invoke (Tauri commands)" --> RS
  RS -- "panes:fs-changed, browser-pane:*, lsp-status" --> UI
  RS -- "argv, no shell" --> Tools
  RS -- "read / atomic write / watch" --> FS
  RS -- "create / place / close" --> BP
  RS -- "create / place / close" --> PR
  RS -- "LSP over stdio, job object" --> LS
  LS -- "read project, run its build logic" --> FS
  UI -- "WebSocket: pty.*, binary frames, bridge.call" --> Host
  Host -- "named pipe" --> OMP
  OMP -- "CDP http://127.0.0.1:port" --> BP
```

- **Changes, Files, Browser, PR status** call Tauri commands in the GUI process. Nothing goes through the host for those native operations.
- **Files code navigation** runs language servers as children of the GUI process, started on the first navigation request ([Code navigation](#code-navigation)).
- **Terminal and Raw OMP** are xterm.js views of host-owned ConPTYs, reached over the host WebSocket ([protocol](protocol.md#host-gui-websocket)). They keep running across GUI reloads and restarts.
- **Todos** reads the session's transcript: the session view's Collab replica for a live session, host [`history.transcript`](protocol.md#history-transcript) for a previous one. No Tauri command is involved.
- **Browser** uses a child WebView2 owned by the GUI. The bridge points the session's OMP browser at the pane's CDP endpoint ([bridge](bridge.md#browser-target)).
- **PR status** uses another child WebView2 with a shared persistent profile, no CDP endpoint and no bridge browser target.

## Panel shell

`Shell.tsx` mounts `RightPanel` for the selected session. It keeps the last shown session mounted while nothing is selected, and shows `RightPanelEmpty` (a list of all seven tabs) instead. Collapsing, resizing and the toggle shortcut are covered in [gui.md#layout](gui.md#layout). A collapsed panel stays mounted at 0 px.

### Tabs

| Tab | Shown when | Needs Tauri | Backend |
|---|---|---|---|
| Changes | always | yes | `git_*` commands |
| Files | always | yes | `fs_*`, `open_in_vscode`, `find_vscode_editor`, `lsp_*` |
| Terminal | always | no | host `pty.spawnShell` / `pty.*` |
| Todos | always | no | live: `sessionRuntimes` (Collab replica); previous: host `history.transcript` |
| Raw OMP | live session with `ptyId !== null` (started from OMP Desktop) | no | host `pty.attach` on the session's PTY |
| Browser | live sessions | yes | `browser_pane::*` + `bridge.call browser.setTarget` |
| PR status | live session whose cwd repository branch has an open or draft PR | yes | `git_pull_request` + `browser_pane::*` (no bridge target) |

- In a plain browser (Vite dev without Tauri, `inTauri === false`), the Tauri tabs render a "Needs the desktop app" placeholder.
- If the persisted tab is not available for the session (for example Raw OMP on a terminal-started session), the panel falls back to **Changes** without overwriting the stored selection. A persisted `"pr"` also falls back while the PR lookup is pending after startup or a branch switch, mounting Changes and starting its diff work; it returns to PR status once an open or draft PR is known.
- A tab mounts on its first visit, then stays mounted but `hidden` until the session changes. `PanelBody` is keyed by session, so switching sessions remounts it. Conditional tabs unmount when their eligibility disappears; PR status unmounts while its PR is unknown or absent.
  - Heavy objects live in module-level caches and survive the remount: Monaco documents, xterm terminals, browser panes, and the repo and branch controllers.
- The **Changes badge** counts what the Changes tab shows: `BranchChanges.total` in Branch scope once it has been computed, otherwise the number of `git_status` entries.
- The left pane's **Show terminal** item on a GUI-started session calls `showPanelTab(ref, "raw")`, expands the panel and selects the session ([gui.md#session-context-menu](gui.md#session-context-menu)).
- The session view's todo strip calls `showPanelTab(ref, "todos")` and expands the panel ([gui.md#live-session-pane](gui.md#live-session-pane)). No tab switches on its own.

### Session inputs

- **cwd:** for a live session, `live.bridge?.cwd ?? live.cwd`. For a previous session, `previous.cwd`. Without a cwd, Changes, Files and Terminal show "No working folder".
- **Watched roots:** `[repoRoot, cwd]` for the shown session, or `[cwd]` outside a repository. Only one session's roots are watched at a time. The set is cleared when `RightPanel` unmounts. See [File watching](#file-watching).
- **Agent turn end:** a `bridge.event` with `event.name === "agent_end"` for the session refreshes git status immediately ([protocol](protocol.md#event-bridge-event)).

### Persisted UI state

Stored in the localStorage of the app UI webview.

| Key | Content | Code |
|---|---|---|
| `omp-desktop:panes:v1` | Per-session `SessionPanelState`, keyed `live:<instanceId>` or `prev:<transcript path>` (`panelKey`): active tab; Files tabs, tree and selection; Changes (`base` head/index, selected path, `scope`, optional `view`: `split`/`inline`/`file`, default split); Terminal (`ptyIds`, active). Pruned to the 50 most recently touched sessions. | `store.ts` |
| `omp-desktop:panes:bases:v1` | Branch-scope base override per repository (`cwdKey(repoRoot)` → `origin/develop`). | `branch.ts` |
| `omp-desktop:panes:review:v1` | Branch Viewed marks per canonical worktree, branch (or detached HEAD) and base name. Stores paths and opaque content tokens, never file contents. Bounded to 20 contexts and 1 MiB; eviction is reported in the Branch view. | `reviewCore.ts`, `review.ts` |

## Changes

The Changes tab reviews the session repository's changes, rooted at `git rev-parse --show-toplevel` of the cwd. It has two scopes, chosen with the header switch and remembered per session in `changes.scope`.

| Scope | Compares | Discard | Recomputed by |
|---|---|---|---|
| **Uncommitted** | Working tree vs `HEAD` (all changes) or vs the index (unstaged only), using the "Compare with HEAD/Index" switch | File and per-hunk | `git_status`, `git_diff_file` |
| **Branch** | `merge-base(base, HEAD)` vs the working tree: commits, staged, unstaged and untracked-but-not-ignored files. This is the net diff the PR will contain. | No (read-only) | `git_branch_changes`, `git_branch_diff_file` |

- **Default scope:** decided once per session from the first branch result (`autoScope`). It is Branch when a base resolves and `mergeBase !== headOid`, otherwise Uncommitted. It is also Uncommitted when the branch computation fails without a result.
- **Header:**
  - the branch name, or `detached at <sha7>`;
  - `↑ahead ↓behind` vs `@{upstream}`, from `git_status`;
  - an **N unpushed** badge, shown as `1000+` at the cap: ahead of upstream, or, without an upstream, commits on no remote branch (`git rev-list --count HEAD --not --remotes`);
  - a **no upstream** badge;
  - a Refresh button, which re-runs `git_status` and, outside Uncommitted, re-queries the PR while bypassing the cache.
- **Outside a repository:** "Not a git repository" with a "Browse files" action.

### Uncommitted scope

- **Status:** `git status --porcelain=v2 -z --branch --untracked-files=all`, parsed by `git::parse_status`. Each entry has `path`, `origPath` (renames), `kind` (`ordinary|renamed|unmerged|untracked`), the porcelain `index`/`worktree` codes and `submodule`.
- **Index base:** the list shows only entries with a worktree change or that are untracked.
- **Letters** (`gitStatus.ts statusCode`):
  - `U` untracked, `!` conflict, `R` renamed (HEAD base only);
  - otherwise `D`/`A`/`T`/`M` from the X+Y codes (HEAD base) or the Y code (Index base).
- **Discard** is confirmed by a banner and cannot be undone:

| Target | HEAD base | Index base |
|---|---|---|
| Untracked file | delete the file | delete the file |
| Tracked file (`git_discard_file`) | For `path` and `origPath`: if present in HEAD, `git restore --source=HEAD --staged --worktree -- :(literal)<p>`; otherwise `git rm --cached --force --quiet --ignore-unmatch` and delete the worktree file | If the index has the path, `git restore --worktree -- :(literal)<p>`; if it is staged as deleted, delete the worktree file |
| One hunk (gutter `↶`) | Rewrite the working-tree file with that hunk reverted to the HEAD text | Same, using the index text |

- **Hunk discard** is computed in the UI (`DiffView.revertHunk`) and written with `fs_write`. It uses the modified side's EOL and encoding, and passes `expectedVersion = FileDiff.version`. If the file changed since the diff loaded, the write fails with `conflict` and the error banner shows.

### Branch scope

`git_branch_changes(repoRoot, base?, prBase?)` runs one parallel round of git processes. Each git spawn has a noticeable fixed cost (about 0.2 s measured on one Windows dev machine; it varies with antivirus and disk), so the round includes:
- `status` (untracked list, `--ignore-submodules=all --no-renames`);
- `for-each-ref` for the candidate bases;
- `remote`;
- `rev-list` (unpushed);
- a **speculative** merge base plus diff against the likely base, assuming `origin`.

A second diff round runs only when the resolved base differs from that guess. The diff is `git diff --no-ext-diff --no-textconv --ignore-submodules=dirty -z -M --raw --numstat --merge-base <base> --`. Untracked files are appended with line counts computed in Rust (`count_lines`).

**Base resolution** (`pick_base`; the remote is `origin` if it exists, else the first remote):

| Order | Source (`BaseSource`) | Ref |
|---|---|---|
| 1 | `override`: picked in the base picker, persisted per repo | `refs/remotes/<override>` |
| 2 | `pullRequest`: target branch of the open PR | `refs/remotes/<remote>/<prBase>` |
| 3 | `remoteHead`: the remote's default branch | symref of `refs/remotes/<remote>/HEAD` |
| 4 | `default` | `<remote>/main`, then `<remote>/master` |

- If a requested override or PR base has no local ref, it is reported as `requestedMissing` and the next source is used. The UI shows a banner offering Fetch.
- When there is no diff, `problem.code` explains why, with a "Show uncommitted changes" action:
  - `unborn`: no commits yet;
  - `noRemote`;
  - `noBase`: no candidate ref exists locally;
  - `noMergeBase`: unrelated history, with a `git fetch --unshallow` hint when the clone is shallow.
- Base names are validated by `valid_ref_fragment`: no globs, option look-alikes or revision syntax. An invalid override is an `invalid` error. An invalid PR target is ignored.
- **Base picker** (`BasePicker.tsx`):
  - `git_remote_branches` lists `refs/remotes/*`, excluding `*/HEAD`;
  - names ending in `main|master|develop` come first;
  - filter box; 200 rows are rendered at a time; Enter picks the first match;
  - **Automatic** clears the override.
- **Fetch** (`git_fetch_base`) is the tab's only network operation and runs only when clicked. It fetches `requestedMissing ?? base.name`:
  - command: `git fetch --no-tags --no-write-fetch-head --quiet <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>`, with a 120 s timeout;
  - the longest matching remote name wins (remote names may contain `/`);
  - credentials embedded in URLs are masked (`redact_urls`) before error text reaches the UI.
- **File entries** (`BranchEntry`): `status` is one of `A M D R T U`. The diff runs with `-M` and no `-C` (an explicit `-M` also overrides `diff.renames=copies`), so git reports no copies; any other letter (git's `X`, "unknown") is reported as `M` (`parse_diff`).
  - `added`/`deleted` are `null` when unknown;
  - other flags: `binary`, `untracked` (shown as "not yet committed"), `submodule`;
  - an untracked path that the base has (for example after `git rm --cached`) is reported as `M`, untracked;
  - a nested repository is listed as `A`, submodule, with no diff.
- **Caps:** past 1500 tracked files, the `--numstat` run is killed mid-stream and re-run as `--raw` only (`statsSkipped`). At most 3000 files are listed (`total`, `truncated`). See [Limits](#limits).

### Pull request lookup

`git_pull_request(repoRoot, refresh)` (`pr.rs`) is best-effort and cached per `(repo, branch, upstream)`. It returns the branch's PR in any state, `pr.state` = `open`, `draft`, `merged` or `closed`. Only an open or draft PR (`openPr` in `branch.ts`) feeds the branch diff's base, the **PR #n** link and the [PR status](#pr-status) tab; merged and closed PRs only reach the left pane's [session-row status icon](gui.md#live-sessions). The diff renders with the fallback base first. When an open PR's target differs from the base the diff used, `BranchController` recomputes while a Changes view keeps the diff current, or invalidates it for the next active sync. The status-only lookup for [PR status](#pr-status) and the session rows' lookup share the same controller and deduplication without requiring a branch diff.

- **Remote:** the upstream's remote, else `origin`, else the first remote. Local-path and `file://` remotes skip the lookup (no PR, no note).
- **Azure DevOps** (the URL contains `dev.azure.com` or `visualstudio.com`; `parse_azure` reads org/project/repo, including `:v3/` SSH forms):
  - command: `az repos pr list --organization https://dev.azure.com/<org> --project … --repository … --source-branch refs/heads/<pushed branch> --status all --detect false --output json`;
  - pick (`az_pr`): the first active PR (`draft` when `isDraft`, else `open`); else the completed PR with the latest `closedDate` (`merged`); else the latest abandoned one (`closed`);
  - `find_az` walks `PATH`: in a directory with the MSI's `az.cmd` and a `python.exe` one level up, it runs that `python.exe -IBm azure.cli`, so no `cmd.exe` is involved; otherwise a standalone `az.exe` in that directory is accepted;
  - timeout 30 s.
- **Anything else** is treated as GitHub or GitHub Enterprise:
  - command: `gh pr view --json number,url,title,baseRefName,headRefName,state,isDraft` in the repo (`gh` picks the branch's open PR, else its most recent merged or closed one); `gh_pr` maps `OPEN` + `isDraft` → `draft`, `OPEN` → `open`, `MERGED` → `merged`, `CLOSED` → `closed`, and drops any other state (no PR);
  - timeout 15 s.
- **Errors** (CLI missing, signed out, timeout, detached HEAD) become `note`. The UI shows "no PR info" with the note as tooltip. Both CLIs use the user's existing login.
- **Cache TTL:** 5 min with a PR (any state), 2 min without, 1 min with a note. Refresh bypasses it.
- **Concurrency:** at most 2 `gh`/`az` lookups run at once (`MAX_CLI_LOOKUPS`, a process-wide slot count). The others wait for a slot; a non-refresh one then re-reads the cache, so a lookup of the same branch that finished meanwhile answers it. CLI timeouts start at spawn, so the wait never counts against them. Unbounded, several sessions starting together slowed each CLI toward its timeout.
- **Retry:** `BranchController` retries a lookup that ended with a note or a rejected request after 5 s, 15 s and 45 s (`PR_RETRY_MS`), with `refresh=true` so the backend's cached note is not served again. A retry keeps a known PR if it fails, and a newer lookup or recheck replaces the pending retry. A no-PR answer (no note) is never retried.
- The **PR #n** link opens in the default browser (`openExternal` in `session/links.ts`, opener `openUrl`; [gui.md#live-session-pane](gui.md#live-session-pane)).

### Viewed files (Branch only)

- **Viewed** explicitly marks the selected, successfully rendered comparison and collapses its code area. The header, mode selector and checked file-list row remain. Selection stays put; nothing advances automatically.
- **Show code** or selecting the same row reopens it without clearing Viewed. Unmarking clears the mark and opens the code. **Hide code** collapses without marking. These controls are keyboard-operable; Viewed exposes `aria-pressed` and the code toggle exposes `aria-expanded`.
- **Trust:** a mark requires a current Branch context, no refresh/error, and a ready renderer for the latest file request. Validation epochs fence superseded fetches and cached mode/collapse callbacks. Checking and failed verification never count toward the displayed `N of M viewed` progress; truncated lists say which subset is shown.
- **Identity:** both selected-file and token-only validation use the same SHA-256 construction over path/status/rename metadata, the immutable base mode/blob ID, current Git/file mode and exact raw working-tree bytes. Timestamp and size alone are not proof. Raw bytes cover BOM, encoding, mixed line endings and final-newline changes. In Branch only, an absent base is confirmed with `ls-tree`; Git read failures remain errors rather than looking like added files.
- **Invalidation:** path watcher events suspend affected marks immediately; Git/overflow events, Branch refreshes, base/entry changes and remounts revalidate listed marks. Only the selected file and affected marked files are checked, not every listed file. Changed comparisons lose their mark and reopen; unchanged comparisons in the same context retain it even when HEAD or the same base ref advances. Different worktrees, branches and base names have separate progress.
- **Unsupported:** binary, oversized, symlink (including Git-emulated symlink) and submodule/nested-repository entries stay visible with a reason; Viewed is unavailable. Added, deleted and renamed renderable text comparisons can be marked. Current file can show readable modified text even when the base is binary, but the unsupported comparison remains unmarkable.
- **Storage bounds:** absent paths are pruned only for complete lists. Truncated-list overflow may retain off-list marks within the byte budget. Older contexts, then retained off-list overflow, are evicted before current listed progress; any eviction says “Older review progress was cleared.” A context that cannot fit is evicted with the same notice. A storage failure is also shown.
- **Residual risk:** an external write with no watcher event and unchanged list metadata is caught at the next broad revalidation trigger. Review state is local progress, not a provider approval or merge gate; it does not promise atomicity against outside writers. Content-derived hashes can confirm guessed content and should be treated as local metadata, not secrets suitable for publication.

### Diff view

`DiffView.tsx` renders one selected file in three explicit modes, remembered per session and shared by Branch and Uncommitted:

| Mode | Rendering |
|---|---|
| **Side by side** (default) | Read-only base on the left and working tree on the right. Stays split below 700 px; narrow panes scroll rather than silently switching modes. |
| **Inline** | Read-only unified additions and deletions. |
| **Current file** | Complete read-only modified working-tree snapshot, including unchanged code; not HEAD, an unsaved Files buffer or a remote PR snapshot. No diff decorations or hunk-discard actions. |

- The base is HEAD/index (Uncommitted) or the merge-base blob (Branch). Both sides are capped at 5 MiB and use the Files decoder. Current file shows EOL/encoding and a no-final-newline chip when applicable; a missing modified side shows a deletion/missing notice, not an empty editable file.
- Diff modes hide unchanged regions with 3 context lines, show whitespace-only changes (`ignoreTrimWhitespace: false`), have no overview ruler, and expose Prev/Next. Navigation is disabled in Current file or while collapsed, loading or failed.
- Binary/too-large sides replace the diff with a notice. Current file needs only a readable modified side, even if the base is nontext. Symlinks and submodules show an unsupported notice. Equal decoded text with different EOL or encoding retains the metadata-change notice.
- **Ownership:** one diff editor and a lazily created standalone file editor share the modified text model when possible, without copying text. Editors detach/swap before old view/text models are disposed. Each mode keeps independent view state; collapsed code stays mounted and refreshes continue.
- **Reliability:** loading and errors make retained content visibly untrusted. Diff computation gets 8 s and one fresh-view-model retry, then a real Retry banner; Current-file readiness does not depend on the diff worker. Identical accepted content retains models and scroll, but review identity and validation epoch must still match.
- **Refetch:** repo/Branch generations, file watcher events and selected-review invalidation request fresh snapshots. Superseded responses cannot restore trust. Uncommitted hunk discard keeps its confirmation and version-conflict protection; entering Current file clears any pending hunk confirmation.
- **Open in Files** opens relative to the session cwd when possible, otherwise the repo root, and remains disabled for branch-deleted files.

### Refresh flow

```mermaid
sequenceDiagram
  participant W as fs watcher (Rust)
  participant H as host bridge.event agent_end
  participant R as RepoController (repo.ts)
  participant B as BranchController (branch.ts)
  participant D as DiffView
  W->>R: panes:fs-changed under root (debounced 400 ms)
  H->>R: refresh() now
  R->>R: git_status → generation+1 (concurrent requests coalesce)
  R->>B: sync(generation) while Branch/undecided → git_branch_changes
  B->>B: branch/upstream changed → git_pull_request → recompute if PR target changed
  R-->>D: refreshKey (Uncommitted) → git_diff_file
  B-->>D: refreshKey (Branch) → git_branch_diff_file
```

`RepoController` instances are keyed by lower-cased cwd and `BranchController` instances by `cwdKey(repoRoot)`. A controller with no subscribers stops listening to the watcher and refreshes again on its next subscription.

## Files

### Tree

- **Root:** the session cwd, which may be a subfolder of the repository. `fs_list(root, dir, showIgnored)` lists one level at a time.
  - It honours `.gitignore`, `.git/info/exclude` and the global excludes unless **show ignored** is on.
  - `.git` is never listed. At most 5000 entries are returned (`truncated`).
  - Directories come first, sorted case-insensitively. Symlinks and junctions are flagged (`link`) and followed for their kind.
- Expanded directories are persisted per session. Loaded directories are re-listed 250 ms after watcher changes, or all of them on `overflow`.
- **Git marks** (`treeMarks`): the status letter for each changed file vs HEAD. Folders get a dot and tint for the most severe change below them (conflict > edit > rename > new).
- The tree width is resizable, from 120 px to 70 % of the tab, and persisted.

### Editor documents

`editor/documents.ts` holds one `EditorDocument` per absolute path (`cwdKey`), shared across sessions, with one Monaco model per file (URI `file:///<abs>`). `CodeEditor.tsx` is a single Monaco editor that swaps models and remembers each document's view state.

- **Load:** `fs_read` returns `text` (≤ 5 MiB), `binary` (NUL in the first 8000 bytes) or `tooLarge`, plus a `version` token (mtime ns + size).
  - Text is decoded from UTF-8, UTF-8 BOM, UTF-16 LE/BE (BOM) or, as a fallback, Windows-1252 (`text.rs`).
  - Line endings are normalised to `\n`. The on-disk EOL is detected as CRLF when CRLF is the majority.
  - Binary and too-large files show a placeholder with **Open in <editor>** (see [Open in VS Code](#open-in-vs-code)).
- **Save:** Ctrl+S (a Monaco command) or the status-bar button.
  - It calls `fs_write(root, path, text, eol, encoding, expectedVersion)`, which restores the original EOL and encoding.
  - Windows-1252 text that gained unmappable characters is written as UTF-8, and the status bar updates.
  - The write is atomic: a synced sibling temp file `.<name>.<pid>-<nanos>.omp-desktop.tmp` is renamed over the target. Read-only files fail with `permission_denied`.
- **Conflicts:**

| Situation | Behaviour |
|---|---|
| Disk changed, buffer clean | Silent reload (undoable edit) |
| Disk changed to identical text | New version accepted, stays clean |
| Disk changed, buffer dirty | Banner: **Reload from disk** / **Keep my edits** (keep = take the disk version as the new save base) |
| Save finds a different disk version (`conflict`) | Banner: **Reload from disk** / **Overwrite** (`save(true)` = no `expectedVersion`) |
| File deleted, buffer dirty | Banner; **OK** keeps the buffer, marked deleted |
| File deleted, buffer clean | Marked deleted; Ctrl+S recreates it |

- **Closing:** a dirty tab asks **Save / Don't save / Cancel**. A model is disposed only when no session's panel state still lists the file; the language server then gets `lsp_close` ([Code navigation](#code-navigation)).
- **Open at a position:** `openFileInFiles(sessionKey, root, path, target?)` (`files/actions.ts`) takes an optional 0-based line/character (UTF-16) or range. It calls `EditorDocument.requestReveal(target)`; `CodeEditor` selects and reveals the target at once when it shows the document, or as soon as the model is shown.
- **Status bar:** path, Ln/Col, encoding, EOL, Save, and **Open in <editor>** at the cursor. The tree toolbar's icon button is "Open folder in <editor>".
- **Editor label:** on mount the Files tab calls `find_vscode_editor`; `<editor>` is "VS Code" until the lookup returns a name, and stays "VS Code" when none is installed or the lookup fails. A failed launch shows the error notice "Could not open <editor>".

### Monaco

`monaco-setup.ts` is loaded lazily (`monaco.ts loadMonaco`) the first time Files or Changes needs an editor.
- It uses the locally installed `monaco-editor` 0.57 (`^0.57.0` in `app/package.json`), never a CDN, with Vite `?worker` workers (editor, json, css, html, ts).
- TypeScript and JavaScript semantic validation is off, because files open without their project.
- The bundled TS worker's definitions, references and rename are off (`setModeConfiguration`, keeping the other providers): definitions come from the [language servers](#code-navigation).
- Theme `omp` takes its background from the panel surface and follows `data-theme`, `data-chat-palette` (all 7 [color themes](gui.md#chat-palettes) update the `:root` app tokens) and `prefers-color-scheme`. Its context-menu colors come from the app tokens the app's own menus use (`--surface-raised`, `--text`, `--border-strong`, `--border`, `--accent-soft` for the hovered item); only hex (including `#rrggbbaa`) and `rgb()`/`rgba()` values are understood, so the app tokens stay in those forms.
- The Files editor uses `fixedOverflowWidgets`, so Monaco puts its context menu's shadow root in the editor container (`.rp-monaco`), outside `.monaco-editor`. That container carries `monaco-component`, the class Monaco scopes its `--vscode-*` theme variables to; without it the menu has no background, border or separators. `.rp-monaco` also defines `--vscode-strokeThickness: 1px` (unset in standalone Monaco; the menu border uses it).
- Editor containers carry `data-keyscope="local"`, so app shortcuts treat them like terminals ([gui.md#focus-scopes](gui.md#focus-scopes)).

### Code navigation

Go to Definition, Find All References, Go to Implementation and **Find files that use this file**, answered by language servers that the GUI process runs (`app/src-tauri/src/panes/lsp/`). Frontend: `editor/lsp-monaco.ts` (Monaco wiring), `files/lsp.ts` (state, requests, settings sync), `files/ReferencesPanel.tsx` (panel, notices, install dialog). Navigation depends only on the session's Files root (the cwd) and panel key, never on the bridge, so it also works for previous sessions.

#### Servers and configuration

| `id` | Name | Command | Extensions → languageId | Root markers (tiers in order) | Install command |
|---|---|---|---|---|---|
| `typescript` | TypeScript language server | `typescript-language-server --stdio` | `ts`, `mts`, `cts` → `typescript`; `tsx` → `typescriptreact`; `js`, `mjs`, `cjs` → `javascript`; `jsx` → `javascriptreact` | `[tsconfig.json, jsconfig.json, package.json]` | `npm install -g typescript-language-server typescript@6` (TypeScript 7, npm `latest`, has no `tsserver.js`) |
| `csharp` | C# language server | `roslyn-language-server --stdio --autoLoadProjects` | `cs` → `csharp` | `[*.sln, *.slnx]`, then `[*.csproj]` | `dotnet tool install --global roslyn-language-server --prerelease` |

- **Settings:** the [`lsp.servers`](protocol.md#settings-json) setting overrides fields of a built-in (same `id`), disables it, or adds servers. There is no Settings UI for it. The Rust side cannot read `settings.json`, so the UI pushes the value with `lsp_configure` once settings have loaded and again whenever `settings.lsp` changes (`files/lsp.ts initLsp`). Navigation requests wait for that first push, at most 5 s. An invalid list fails with `invalid` (notice "Invalid language server settings") and the backend keeps its previous list. Running servers whose definition changed are stopped (`lsp-status` `idle`); the next request starts them with the new definition.
- **Server for a file** (`config.rs for_file`): the first enabled server whose `extensions` contains the file's lower-cased extension. Servers added by the setting come before the built-ins, so they win an extension.
- **Project root** (`config.rs project_root`): for each root-marker tier in order, walk up from the file's folder to the drive root; the nearest folder holding a match of that tier wins. The walk does not stop at the Files root, so a session whose cwd is a subfolder of a project still gets that project (typescript-language-server passes its workspace root to tsserver as the limit of the `tsconfig.json` search, and Roslyn only loads the solution/projects under its root). Without any match the Files root is used. A tier is a list of alternatives: plain names match any entry (a `.git` folder or file), also in a tier that mixes them with patterns; patterns with `*`/`?` match file names case-insensitively. A folder with a `.sln`/`.slnx` therefore beats a nearer `.csproj`.
- **Program lookup** (`spawn.rs find_program`): an absolute `command` is used as given (`PATHEXT` extensions are tried). A bare name is looked for on the GUI's `PATH` (honouring `PATHEXT`, so npm `.cmd` shims are found), then in `%USERPROFILE%\.dotnet\tools` (and `$HOME\.dotnet\tools`), `%APPDATA%\npm`, and finally the folder printed by `npm prefix -g` (asked once, cached, and forgotten after an install). The extra folders cover tools installed after the GUI started with an older `PATH`. A command with a relative folder part is never found. A resolved `.cmd`/`.bat` runs through `cmd.exe` with the Rust standard library's batch-file argument escaping.

#### Server lifecycle

- **One server per `(server id, project root)`** (`mod.rs Lsp`), started lazily by the first `lsp_request` or `lsp_file_references` for it; that request blocks until the server is ready. `lsp_status` and `lsp_close` never start a server, and opening or browsing files sends nothing.
- **Spawn** (`server.rs Server::start`, `spawn.rs spawn_in_job`): working directory = project root, stdio piped, no console window, inside a new `KILL_ON_JOB_CLOSE` job object. The process starts suspended and is resumed only after it joins the job, so none of its children (`cmd.exe` → `node`, Roslyn's build hosts) can escape. stderr is drained continuously; its last 4 KiB are appended to start and crash errors.
- **Handshake:** `initialize` (60 s; `processId`, the project root as the single workspace folder, UTF-16 positions, link support, hierarchical document symbols), then `initialized`. The `typescript` server also gets `initializationOptions: {tsserver: {useSyntaxServer: "never"}}`: while tsserver loads the project, typescript-language-server's syntax-only server knows only the open files (a JSX tag's definition lands on its import, references miss unopened files), so requests wait for the semantic server instead. Requests from the server (`rpc.rs server_request`): `workspace/configuration` gets one `null` per item; capability (un)registration, progress creation, refresh requests and `window/showMessageRequest` get `null`; `workspace/workspaceFolders` gets the folder; `workspace/applyEdit` gets `applied: false`; anything else gets "method not found".
- **C# project load:** after `initialized` the backend waits up to 120 s for Roslyn's `workspace/projectInitializationComplete` notification, which Roslyn sends once its auto-loaded solution or projects finish loading. The state stays `starting` ("<name>: loading projects…") meanwhile. On timeout it becomes `ready` with "Project loading did not finish within 120s; results may be incomplete."
- **States** (`LspState`): `unsupported` (no server for the extension), `missing` (program not found), `idle`, `starting`, `ready`, `error`. Every transition emits [`lsp-status`](#tauri-commands) `{serverId, root, state, message?}` to the `main` webview; `root` is the project root.
- **End:** the server's job closes, killing its whole process tree, when the GUI exits or crashes, when `lsp_configure` changes its definition, or when a crashed server is replaced. A server that exits on its own is reported `error` ("<name> exited unexpectedly" plus the stderr tail); the next request starts a new one. There is no idle shutdown and no cap on the number of servers.
- **Stalled input** (`rpc.rs Connection`): a writer thread owns the server's stdin. A sync or request waits at most 60 s for its own message to be written (a request's write and answer share those 60 s); a cancellation (`$/cancelRequest` after a timeout) and the replies to server requests are only queued, so the stdout reader never blocks. A message still unwritten after 60 s means the server stopped reading: the connection closes, the server's process tree is killed, the state becomes `error` ("<name> stopped reading its input and was stopped; …"), and the next request starts a new server.
- **Documents** (`mod.rs`, `server.rs sync`): the UI sends the editor's buffer (unsaved text included) when the file is open in an editor at the moment the request is sent, else `null`. With a buffer, the first use sends `didOpen` and later requests a full-text `didChange` (version + 1) only when the text differs from what the server last got; the document stays open. Without one, the backend reads the file from disk (≤ 5 MiB, same decoder as Files), syncs that text even over older text the server still holds, and closes the document after the query. Every request holds the document's operation lock (`Lsp::with_document`, per URI) from server start through sync and its last LSP request, including the C# `documentSymbol` → `references` fan-out, so no other sync or close of that document interleaves.
- **Closing** (`files/lsp.ts closeNavDocument`): when a Files tab closes and no session's panel still lists the file, the UI calls `lsp_close(path)` after the requests already issued for that path have settled, and skips it if the file was opened again meanwhile. `lsp_close` takes the document's lock (so it waits for a request that is still starting its server) and sends `didClose` in every running server that has the document open: one file can be open in servers of several project roots.

#### Requests and results

- **`lsp_request`:** `textDocument/definition`, `textDocument/references` (`includeDeclaration: false`) or `textDocument/implementation` at a 0-based UTF-16 position. Every request has a 60 s timeout (`lsp_timeout`), which covers writing it.
- **`lsp_file_references`** (Find files that use this file), chosen by server id:
  - `typescript`: `workspace/executeCommand` `typescript.tsserverRequest` with `["fileReferences", {file: <abs path>}]`, i.e. tsserver's importers of the module; `body.refs` positions are 1-based and converted;
  - `csharp`: `textDocument/documentSymbol`, then `textDocument/references` (`includeDeclaration: false`) at the name of every class, interface, enum and struct the file declares, nested types included, merged;
  - any other server: `unsupported`.

  The document is synced as for `lsp_request` (a file without buffer text is read from disk and closed again). Hits inside the queried file are dropped.
- **Results** (`locations.rs`): `Location` and `LocationLink` results (a link points at its `targetSelectionRange`). Non-`file:` URIs, such as Roslyn's source-generated or metadata documents, are dropped. Duplicates are removed and results sorted by path, then position. `preview` is the trimmed line (≤ 240 characters) from tsserver's `lineText`, the server's open document, or the file on disk. `inRoot` says whether the path is inside the Files root (case-insensitive, `paths::is_within`). URIs are written the way VS Code writes them (`file:///c%3A/dir/a%20b.ts`).

#### Editor

- **Definition provider** (`lsp-monaco.ts`, registered once) for the `typescript`, `javascript` and `csharp` Monaco languages, `file:` models only, so the Changes diff editors are unaffected. It serves F12, Ctrl+click, Ctrl+hover and Peek Definition through `lsp_request`. A Ctrl+hover followed by a click on the same word reuses one request (10 s).
- **Preview models:** definition targets without an open document get read-only Monaco models, so Peek Definition and the Ctrl+hover preview show real code. At most 20 files per result get one; 30 are kept, oldest disposed first.
- **Editor opener:** cross-file jumps (definition targets, peek double-clicks) go to the Files tab through `openNavTarget`. A file already open in a tab of that session, or one inside the Files root, opens at the position. Any other file is not opened; the notice "Outside the Files folder" says so.
- **Several definitions:** the editor goes to the first one (`gotoLocation.multipleDefinitions: "goto"`) and the full list opens in the References panel.
- **Context menu:** **Go to Implementation** (Ctrl+F12) and **Find All References** (Shift+F12), shown only when a configured server handles the file's extension (context key `ompNavSupported`, from `navSupported`). Their results go to the References panel. Monaco's own reference commands have no provider and do not appear. Go to Definition is F12 only: Monaco's browser-only Ctrl+F12 binding for it is removed (`addKeybindingRule` with `-editor.action.revealDefinition`).
- **Notice banner** above the editor when an explicit Go to Definition fails: a missing server with the install offer, or "Go to Definition failed: <message>". Explicit means F12 or Ctrl/Cmd+click within the last 3 s (window-level capture listeners, so peek editors count) or the editor's context menu (until the mouse moves over the text again). Monaco asks the same provider for the Ctrl+hover link preview; that request still starts the server and its result is reused by a click, but its failure shows nothing. **Dismiss** clears the banner, and so does the next successful definition.
- **Status bar:** while a server whose project contains the active file is starting, the backend's message as-is ("Starting C# language server…", "C# language server: loading projects…"; "Starting <name>…" when there is none) with a spinner; after it failed, "<name>: <message>". The most specific project root wins.

#### References panel

`ReferencesPanel.tsx`, at the bottom of the Files editor column. Each session has one panel holding its last query; it is not persisted.
- **Header:** the title ("References of 'x'", "Implementations of 'x'", "Definitions of 'x'", "Files that use <file>"), "N results in M files", **Search again** and **Close**. **Search again** sends the file's current buffer if it is open in an editor, else nothing (the backend reads the disk), never the text captured by the first run.
- **Flow:** the panel first calls `lsp_status`. `unsupported` shows an error and `missing` the install offer; otherwise the query runs. While it runs the panel shows the server's starting message from `lsp-status` events if the server is starting (as in the status bar), else "Searching…". Errors show with **Retry**; an empty result shows "No results."
- **Results:** grouped by file, files inside the Files root first (by relative path), then the others (by absolute path). File headers collapse and show a count; rows show the line number and preview. Clicking a row opens the file at the result's range. Results outside the Files root are greyed out and tagged "outside folder"; each row has an **Open in <editor>** button (`open_in_vscode`).

#### Files tree menu

Right-click, the context-menu key or Shift+F10 on a file that a configured server handles opens a menu (`shell/ContextMenu`) with **Find files that use this file**. It calls `lsp_file_references` with the open buffer text when the file is open in an editor, else `null`. Folders and other files get no menu from the Files tab.

#### Missing server and install

- A missing program (`lsp_status` state `missing`, or `lsp_missing` from a request) shows "<name> is not installed. Install command: <command>" and an **Install <name>…** button. A server without an install command shows "Install it and make sure it is on PATH." and no button.
- The button opens a confirmation dialog that repeats the exact command. Only **Install** there calls `lsp_install(serverId)`, which runs `cmd /d /s /c "<installCommand>"` in `%USERPROFILE%` inside its own kill-on-close job (`spawn.rs run_install`; stdin null, stdout and stderr interleaved, 15 min timeout, output ≤ 1 MiB). A timeout or too much output kills the command with every process it started, and closing the job when the run ends (or the GUI exiting meanwhile) kills anything still running. `ok` needs exit code 0, neither limit hit and the program found afterwards; otherwise a note is appended to the output.
- A failed install shows its output with **Try again**. A successful one notifies "<name> installed" and re-runs the original action (the panel query, or Go to Definition at the same position).
- The built-in install commands install globally for the user (`npm install -g`, `dotnet tool install --global`).

### Open in VS Code

`open_in_vscode(root, path?, line?, column?)` (`vscode.rs`) launches the first installed VS Code-family editor, checked in this order: **VS Code, VS Code Insiders, Cursor, VSCodium, Windsurf**. For each editor in turn (first hit wins, then the next editor):
1. Its launcher on `PATH`: `code.cmd`, `code-insiders.cmd`, `cursor.cmd`, `codium.cmd`, `windsurf.cmd`. The executable (`Code.exe`, `Code - Insiders.exe`, `Cursor.exe`, `VSCodium.exe`, `Windsurf.exe`) is looked for in the 1–3 folders above the launcher's folder (`<install>\bin` for most; `<install>\resources\app\bin` for Cursor). A launcher with no matching executable above it is skipped; Cursor also installs a `code.cmd` in its bin folder, which therefore does not count as VS Code.
2. Its default user-setup folder `%LOCALAPPDATA%\Programs\<folder>\<exe>`, then the system-setup folder `%ProgramFiles%\<folder>\<exe>`. Folders: `Microsoft VS Code`, `Microsoft VS Code Insiders`, `cursor`, `VSCodium`, `Windsurf`.
3. It runs `<exe> <root> [--goto <file>[:line[:col]]]` directly: no shell, `ELECTRON_RUN_AS_NODE` removed, stdio null. If no editor is found it fails with `vscode_missing` ("No VS Code-compatible editor found").

`find_vscode_editor()` runs the same lookup and returns the editor's name (`"VS Code"`, `"VS Code Insiders"`, `"Cursor"`, `"VSCodium"`, `"Windsurf"`) or `null`; the Files tab uses it for its button labels. Portable installs not on `PATH` and other install folders are not found.

## Terminal

The Terminal tab runs shells in the session cwd, hosted by the host's ConPTY (`pty.spawnShell`, [protocol](protocol.md#pty-spawnshell)). The shell comes from the host setting `terminalShell` (Settings → General → Terminal → Shell; [protocol](protocol.md#settings-json)). When it is absent or empty the host picks `pwsh.exe`, then `powershell.exe`, then `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`; `-NoLogo` is passed to PowerShell only ([host.md#terminal-shell](host.md#terminal-shell)). The setting is read at each spawn: existing terminals keep their shell, only new ones use the new value. An unresolvable `terminalShell` makes `pty.spawnShell` fail; the tab shows its "Could not start a terminal" notice with the host's message.

- **Labels:** each subtab is labelled `<shell> <n>` from the shell it runs: `shellName(PtyInfo.program)` (the file name without `.exe`: `pwsh`, `powershell`, `cmd`, …), so changing `terminalShell` never relabels existing tabs. Against hosts without `PtyInfo.program` the label falls back to `shellName(host.info.shellPath)` (the shell the next terminal starts, shared by all tabs), then to `shell <n>`. The empty panel's launcher list (`RightPanelEmpty`) describes Terminal as "<shellName(host.info.shellPath)> in the session folder", falling back to "A shell in the session folder".
- **Spawn:** the first visit with no terminal opens one automatically. **+** opens more (`cols 120, rows 30`).
  - After the spawn response, the UI awaits `refreshPtys()` before activating the new id. The host's `pty.list` push can trail the response, and without the wait reconciliation would drop the unknown id.
- **Kill:** the tab's ✕ sends `pty.kill` (unless already exited) and frees the xterm.
- **Persistence and reconciliation** (`TerminalTab.tsx`, `ptys.ts`): each session persists its `ptyIds`. On every inventory change (`pty.list` reply/event, `pty.exit`), it:
  - forgets ids the host no longer has, or that are not shells;
  - adopts live shells that no session claims and whose cwd equals the session cwd. This covers a cleared localStorage after a reload.
- Shells are host processes. They survive GUI reloads and restarts, and end when the host exits.

### xterm.js terminals

Shared by Terminal and Raw OMP.

`PtyTerminal.ts` binds one `@xterm/xterm` 6 terminal to a host PTY:
- addons: fit, WebGL (falls back to the DOM renderer on context loss), `@xterm/addon-unicode-graphemes` 0.4 (experimental upstream; needs `allowProposedApi`). Loading it registers the unicode versions `15` and `15-graphemes`; `PtyTerminal` activates `15-graphemes`, which clusters graphemes: VS16 emoji (🏷️, ⚠️) are 2 cells, ZWJ sequences, skin tones and flags one 2-cell glyph. These widths match omp (`Bun.stringWidth`) and the host's [bundled ConPTY](host.md#bundled-conpty), so omp's full-width rows end exactly in the last column (unicode11 left VS16 rows one cell short and ZWJ rows wrapping);
- 10,000 lines of scrollback;
- `windowsPty: { backend: "conpty" }`;
- `linkHandler`: OSC 8 hyperlinks open through `openExternal` (`session/links.ts`) in the default browser, instead of xterm.js's default `confirm()` + `window.open`. Plain-text URLs are not linkified (no web-links addon).

The terminal and its DOM element outlive React mounts. Switching tabs or sessions moves the element instead of replaying output.

- **Pool** (`pool.ts`): at most 8 live terminals, which also bounds WebGL contexts.
  - Beyond that, the least recently shown *unmounted* terminal is disposed, which sends `pty.detach`. Its process keeps running.
  - The next mount re-attaches and the host replays its scrollback ring ([host.md#scrollback](host.md#scrollback)).
- **Attach:** `term.reset()`, subscribe to binary frames (`host.onPty`), then `pty.attach {ptyId, cols, rows}`. The host queues the scrollback snapshot before the response ([protocol](protocol.md#pty-attach), [binary frames](protocol.md#binary-pty-frames)).
- **Replay guard:** while the snapshot is being parsed, terminal reports that xterm.js would emit (CPR, DA, DSR, DECRQM, window, OSC and DCS replies; `TERMINAL_REPORT`) are dropped.
  - The replay ends after the attach response plus a `term.write("", cb)` drain, with an epoch guard.
  - Without the guard, a second reply to conhost's startup `CSI 6n` reaches conhost as **F3**. PSReadLine binds F3 to CharacterSearch, which swallows the next typed character.
- **Reconnect:** the host client re-attaches every attached PTY. `onReattach` resets the screen, and `onReattached` ends the replay.
- **Resize:** fit on container resize (rAF), then `pty.resize` debounced by 60 ms, sent only when the size changed.
- **Exit:** `pty.exit` writes `[process exited with code N]`. Input is no longer sent.
- **Input:** `host.ptyInput` sends binary frames, which are dropped while disconnected. Clipboard follows Windows Terminal:
  - Ctrl+C copies when text is selected and otherwise goes to the PTY;
  - Ctrl+Shift+C copies;
  - Ctrl+V pastes (bracketed paste through the native paste event);
  - Ctrl+Insert copies when text is selected.
  - Key records are covered in [Key encoding](#key-encoding).
- **Theme:** follows the app theme (`--bg`/`--text`), re-read when `data-theme` or `data-chat-palette` changes. The `omp` kind always uses a dark theme (`--rp-omp-bg/fg` in `panes.css`); see [Raw OMP](#raw-omp).
- **Focus scope:** terminal hosts carry `data-keyscope="local"`, so only `global`-scope app shortcuts (for example the Ctrl+K palette) fire inside terminals ([gui.md#focus-scopes](gui.md#focus-scopes)).

## Raw OMP

Raw OMP shows the omp TUI of a session started from OMP Desktop. It attaches xterm.js to the session's own ConPTY (`LiveSession.ptyId`). Sessions started in another terminal have no host PTY, because their console belongs to that terminal, so the tab is hidden for them. The left pane's **Show terminal** focuses their window instead ([gui.md#session-context-menu](gui.md#session-context-menu)).

- **Hint bar:** Esc interrupt, Ctrl+P model, Shift+Tab effort, Ctrl+C copy selection. Keys go straight to omp, except `global` app shortcuts.
- **Repaint nudge:** a raw ring replay is a faithful screen only while it holds the last full repaint. After attach, and after every host reconnect (`onReattached`), the terminal resizes to `cols−1` and back. That makes omp and conhost repaint the whole screen.
- **Always dark:** omp cannot learn this terminal's background. It only queries OSC 11 under Windows Terminal, and the host strips `WT_*` and `COLORFGBG` ([host.md#tui-environment](host.md#tui-environment)). omp therefore renders its dark theme, and the xterm stays dark in the light app theme.
- **Headless answers:** while no xterm is attached, the host answers terminal queries itself so ConPTY startup does not stall: the startup `CSI 6n`, and the bundled OpenConsole's DA1 `CSI c`, which otherwise holds output for about 3 s ([host.md#headless-query-answering](host.md#headless-query-answering)). This is why the replay guard above exists.
- **No footer pile-up:** with the [bundled ConPTY](host.md#bundled-conpty) and the graphemes width provider, omp's full-width footer no longer wraps on the bottom row. Under the Windows 10 inbox conhost (bundled files missing) every footer/spinner redraw leaves a copy in the scrollback when the footer holds emoji such as 🏷️ or ZWJ sequences.

### Key encoding

`keys.ts`. conhost requests **win32-input-mode** (`CSI ?9001h`) and then accepts key records `CSI Vk;Sc;Uc;Kd;Cs;Rc _` next to VT text. Two keys do not survive legacy encoding: a lone ESC byte never reaches omp, and Ctrl+Shift+P is indistinguishable from Ctrl+P. Therefore:

- `PtyTerminal` tracks `CSI ?9001h`/`l` from the output. The mode is on by default.
- While the mode is on, these keys are sent as **press on keydown and release on keyup**, and the trailing keypress is suppressed (`needsWin32Record`):
  - Esc;
  - every Ctrl, Alt or Meta combination;
  - Shift+Tab and Shift+Enter.
- `encodeWin32Key` fills in:
  - VK from `keyCode`;
  - the set-1 scan code from `KeyboardEvent.code` (US physical layout);
  - the Windows character, including Ctrl+letter control codes, Ctrl+Backspace `0x7f` and Ctrl+`[ \ ] -`;
  - `dwControlKeyState` (left/right Ctrl and Alt, Shift, NumLock, ScrollLock, CapsLock, `ENHANCED_KEY` for navigation keys, right Ctrl/Alt and NumpadEnter/Divide).
- Unmodified typing, IME composition, dead keys and **AltGr** (which arrives as Ctrl+Alt) stay on xterm.js's own encoding.
- The same encoder runs for shell terminals. conhost handles key records for PowerShell as well.

## Todos

Code: `todos/TodosTab.tsx`; the plan model and tree are shared with the session view in `app/src/collab-ui/todos/` ([gui.md#ported-collab-ui](gui.md#ported-collab-ui)).

The tab shows the session's todo plan: the **latest canonical snapshot** in the transcript, as omp's own todo HUD picks it (`latestTodoPhases`): `details.phases` of a successful `todo` tool result whose `details.op` is not `view`, or `data.phases` of a `custom` entry with `customType` `user_todo_edit` (the user edited the list), whichever is newer. omp's single-active-task rule is applied to it (`normalizeActiveTask`): only the first in-progress task stays in progress, and with none, the first pending task is the active one. A muted **Tasks** header with the overall `done/total` (abandoned tasks excluded) sits above the `TodoTree`, which scrolls within the pane.

- **Tree:** each phase is a status node with its name and `done/total`; its tasks hang beneath it, indented, on a rail joining the circles. Task status: completed (filled green check), in progress (accent dot, emphasized text), pending (hollow circle), blocked (warning alert, the `blocker` text as a muted second line), abandoned (muted ✕, struck-through text). A phase (`phaseStatus`) is completed when every non-abandoned task is, in progress only when it holds the active task (so at most one phase is current), blocked when a task is blocked and none is in progress, else pending: a partly done phase without the active task is pending, its `done/total` showing the progress. Every node carries its status as `aria-label`/`title`; the plan is nested `ul`/`li` lists. Unknown statuses render as pending.
- **Activity:** while the agent is working (`TodoTree working`), the in-progress task and its phase (`.tt-node--working`) show a spinning accent loader instead of the still dot. Under `prefers-reduced-motion` (Windows *Settings → Accessibility → Visual effects → Animation effects* off) they show a filled accent circle whose glow breathes (`tt-glow`, a `drop-shadow` filter) instead of the rotating, partly drawn loader; both icons render and CSS picks one. When the agent is idle, nothing animates. Previous sessions and the `todo` tool cards in the transcript never animate: they are past snapshots.
- **Collapse:** a completed or abandoned phase starts collapsed (its row and `done/total` stay), every other phase expanded, so the current phase is always open. A phase row with tasks is a `role="button"` toggle ([selectable text](gui.md#text-selection-and-copy)) with a chevron and `aria-expanded`; the user's toggle overrides the automatic state for that phase while the tree stays mounted. The `todo` tool cards collapse the same way.
- **Live session:** reads the entries the session view already holds, `sessionRuntimes.runtimeFor(instanceId)` through `useSyncExternalStore`, and calls `sessionRuntimes.acquire` like the session pane. There is no second Collab connection. The tree follows each committed `todo` result. omp's Collab feed carries no `custom` entries, so a user's own edit shows in a live session once the next `todo` result commits. `working` is the session pane's `busy`: Collab `snapshot.working` or the bridge's `busy` (`useLiveSession`). Until the snapshot is live it shows "Joining session…"; without a snapshot, **No plan yet**.
- **Previous session:** fetched when the tab is first shown (tabs mount lazily) with [`history.transcript`](protocol.md#history-transcript) `{path, limit: 300}`, the newest page. Its journal entries include user edits. Without a snapshot in it, it fetches earlier pages with `{before: start}` until one turns up or the page starts at 0. It shows "Loading the plan…" meanwhile, **This session had no plan** when none was found, and "Couldn't load the plan" with the error otherwise (`not_found`: "The session's journal no longer exists."). The result is not refetched while the tab stays mounted.
- It uses no Tauri command, so a plain browser (Vite dev) renders it too.

## Browser

Each live session can have a Browser-tab pane: a **child WebView2** inside the main window, with its own user-data folder and its own `--remote-debugging-port`. The bridge makes that CDP endpoint the default target of the session's OMP browser tool. Target semantics are in [bridge.md#browser-target](bridge.md#browser-target), and wire shapes in [protocol](protocol.md#bridge-methods) and [BridgeState](protocol.md#bridgestate). The same native backend and frontend manager also own the separate [PR status](#pr-status) panes, which never become an OMP browser target.

### Process and isolation model

Code: `browser_pane.rs`.

- **Kinds:** `open_browser_pane` takes `kind: "browser" | "pr"`; its result and `list_browser_panes` report that kind. Browser panes have a `cdpUrl`; PR panes report `cdpUrl: null`.

- **Browser isolation:** a distinct data folder `<profile root>\<paneId>\` gives each Browser pane its own WebView2 browser process. Its CDP endpoint therefore exposes only pane content, never the app UI webview or a PR pane. The profile root (`profiles_dir`) is `%LOCALAPPDATA%\OmpDesktop\browser\`; a test GUI (`OMP_DESKTOP_INSTANCE`) uses `browser\` in its own state folder ([gui.md](gui.md#window-lifecycle)).
  - The app UI webview is created without debugging arguments. `lib.rs::run` removes `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, `WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER` and `WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER` at startup.
  - Exception: debug test instances (`OMP_DESKTOP_INSTANCE`) keep them so automation can drive the UI. They still drop `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` after the main webview exists, before any pane is created.
- **Shared PR profile:** every PR pane uses `%LOCALAPPDATA%\OmpDesktop\pr-browser\` (a test GUI uses `pr-browser\` in its own state folder), so GitHub/Azure DevOps sign-ins and cookies are shared across sessions. It is persistent: `close_browser_pane` ignores `purge` for `kind: "pr"`, and `prune_browser_profiles` scans only the Browser profile root, never `pr-browser\`.
  - Every webview sharing this profile must use **identical `additional_browser_args`**. Mixing arguments on one WebView2 profile makes `add_child` fail with `0x8007139F`. PR panes explicitly use `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`, with no remote-debugging port; creation errors include an incompatible-profile-settings hint.
  - PR panes have no CDP endpoint, do not call `browser.setTarget`, and have no relay toggle. Their navigation and lifecycle cannot retarget the session's OMP browser.
- **Pane ids:** Browser uses `s-<instanceId sanitized>` (`paneIdFor`), PR uses `pr-<instanceId sanitized>` (`prPaneIdFor`). Sanitization replaces `[^A-Za-z0-9_-]` with `_`; the complete id is capped at 64 characters and validated in Rust. Both kinds use the webview label `browser-pane-<paneId>`.
- **Browser CDP endpoint:** a port picked by binding and releasing `127.0.0.1:0`. The endpoint is `cdpUrl = http://127.0.0.1:<port>`.
  - Browser args are `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=<port>`. The first part re-adds wry's defaults, which wry drops once custom args are set.
- **No IPC for pane content:**
  - `capabilities/default.json` grants every permission to the `main` webview only;
  - `build.rs` declares an app manifest, so custom commands are capability-gated;
  - pane navigation to app origins (`tauri|ipc|asset` schemes or `*.localhost` hosts, and the dev-server origin in debug builds) is cancelled (`is_app_origin`);
  - pane and watcher events are emitted to the `main` webview only.
- **Popups:** `target=_blank` and `window.open` navigate the pane itself, and the new window is denied.
- **Commands must stay `async`** where they create a webview. Creating one from a synchronous command deadlocks on Windows.

### Pane lifecycle

Code: `browser/manager.ts`, `BrowserTab.tsx`, `PrTab.tsx`, `PaneSlot.tsx`. `PaneSlot` owns lazy creation, placement and offscreen parking for both kinds.

| Event | Action |
|---|---|
| Browser tab first shown (slot > 1 px, no overlay) | `ensurePane`: evict within the Browser pool so at most **2** live (`MAX_LIVE_PANES`), then `open_browser_pane(paneId, bounds, "browser")`, then switch the OMP browser to the pane (unless the user chose relay or the session has no bridge) |
| PR status first shown (same slot rules) | `ensurePrPane`: evict within the separate PR pool so at most **2** live (`MAX_PR_PANES`), then open with `kind: "pr"` and navigate to the PR URL; no bridge call |
| Tab visible | Pane follows the slot via `set_browser_pane_bounds` (ResizeObserver + window resize + a `(resolution: <dpr>dppx)` media-query change, rAF). Bounds are **physical px**: the slot's `getBoundingClientRect` × `devicePixelRatio`, rounded edge by edge. WebView2's `devicePixelRatio` includes the Windows **Text size** (monitor scale × text scale), which Tauri's logical units (`GetDpiForWindow` / 96) ignore, so logical bounds would shrink and shift the pane toward the top-left by 1/text scale. |
| Tab hidden, panel collapsed, session switched, or any palette/dialog/menu open (`useOverlayActive`, [gui.md#overlays](gui.md#overlays)) | **Park** at physical `x = −20000`, sized to an 800×600 CSS viewport (800×600 × `devicePixelRatio` physical px). Never hidden: a hidden WebView2 stops producing frames (`visibilityState = hidden`) and CDP screenshots hang. Parked panes stay capturable. |
| Pool eviction (third pane of that kind opens) | `close_browser_pane(purge=false)`; only a Browser pane can make its bridge target fall back to OMP's default. Neither pool evicts the other kind. |
| Session no longer live (judged only while the host is connected) | Close both kinds. Browser profiles are purged in the background (retries 20 × 500 ms while WebView2 releases files); the shared PR profile remains. |
| GUI reload | `list_browser_panes` re-adopts live owners by `kind` and the matching `s-`/`pr-` id. Browser panes keep the same CDP endpoint. PR panes start with unknown `prUrl`; async `followPr` waits for adoption, preserves the current PR/sub-page, or navigates to the session's PR if the page does not match. Adoption checks live ownership; the session's no-PR/detached lookup closes its surviving PR pane even when no pane tab mounted. Orphans close, with purge only for Browser panes. Reconcile Browser targets, then prune leftover Browser profiles using the live `s-` ids. |

- **Profiles are per GUI instance.** `prune_browser_profiles` removes every valid-id folder under the caller's own Browser profile root that is neither in its `keep` list nor open in that process. A test GUI prunes only its own root, never the real GUI's profiles. The shared PR profile sits next to that root (`pr-browser\`, also per GUI instance) and is never pruned.
- **Recency limitation:** eviction sorts `lastUsed`, but showing an existing pane through `PaneSlot` only places it and does not bump that value. In normal UI use recency is creation order; adopted panes start at `0`. See [known bugs](../follow-ups-and-features/known-bugs.md#3-pane-eviction-recency-is-creation-order).

- **Reconciliation** (`reconcile`) runs on every live-session list change. It brings each session's bridge target (`bridge.browser`) in line with its **Browser** pane only; PR panes never participate:
  - `embedded@pane` when a pane exists;
  - `default` when the target points at a pane that no longer exists.
  - Each request is recorded (`requested`) so it is never repeated in a loop.
- **Relay toggle** ("Your Chrome (relay)"):
  - On: `browser.setTarget {mode:"relay"}`, and reconciliation leaves the session alone.
  - Off: back to `embedded@pane`, or `default` without a pane.
  - A relay choice made elsewhere (TUI `/browser`) is respected, unless it is a stale state pushed before the bridge applied a newer request from the GUI (`confirmed` set).
- **Status line:** "OMP browser → this pane / your Chrome (relay) / OMP's default browser". "(relay forced by environment)" is added when `browser.relay` is set while the mode is not relay. Without a bridge it reads "No OMP Desktop bridge in this session — OMP will not use this pane." Errors from `setTarget`/`open` show as a banner.
- **Toolbar:**
  - Back and Forward run `history.back()/forward()` in the pane; Reload; Stop runs `window.stop()` (`browser_pane_go`).
  - The address bar fills from `browser-pane:load`, and the title from `browser-pane:title`.
  - Address input (`navigatePane`):
    - text with a scheme is passed through;
    - host-like text gets `https://`, or `http://` for `localhost`/`127.*`;
    - anything else becomes a search via `searchUrl()` (`state/settings.ts`): the `browser.searchUrl` setting (Settings → General → Browser → Search URL; every `%s` = the encoded query), or Bing (`https://www.bing.com/search?q=%s`) when unset or invalid (no `%s`, not http/https).
  - `navigate_browser_pane` accepts only `http`/`https` and refuses app origins.

## PR status

Code: `browser/PrTab.tsx`, `browser/manager.ts`, `branch.ts`, `RightPanel.tsx`.

- **Visibility:** only a live session with an open or draft PR (`openPr`) for the branch checked out in its cwd repository gets the tab. Previous sessions, detached HEAD, no PR, a merged or closed PR, and an initial lookup failure do not. The tab tooltip shows `PR #N: title`. The lookup uses the existing GitHub/GitHub Enterprise `gh` or Azure DevOps `az` path, not a new service; provider rules and cache TTLs are owned by [Pull request lookup](#pull-request-lookup).
- **Requirements:** the matching CLI must be on `PATH` and signed in with the user's account: `gh` (`gh auth login`) for GitHub remotes, the Azure CLI for Azure DevOps remotes (the MSI install's `az.cmd`, or a standalone `az.exe`; `az login`). Without it the lookup returns only a note, so the tab never appears.
- **Lookup triggers:** `PanelBody` calls `useBranchPr` using git status's `head` and `upstream`, even before Changes is visited. `ensurePr` runs when the repository, head or upstream changes and deduplicates with the Changes lookup. Detached HEAD clears the PR snapshot. This path does not compute a branch diff; the temporary Changes fallback described under [Tabs](#tabs) is a separate limitation.
  - When `upstream !== null`, `useBranchPr` also registers with the controller's `watchPr`, which rechecks on mount, window focus and every **2 minutes while the document is visible**. Visibility changes start/stop the interval; they do not themselves recheck. Branches without an upstream still get `ensurePr`, but no focus/periodic rechecks from the panel.
  - Left-pane session rows (`useSessionPr(toplevel)`, [gui.md#live-sessions](gui.md#live-sessions)) also call `watchPr` on the controller of their folder's repository toplevel (from `git_worktree_info`), so the PR is looked up without the right panel or git status. Every watcher of a repository shares one focus listener and interval. With no branch key yet, `watchPr` looks up whatever branch is checked out (a sentinel key); the first `ensurePr` or branch-diff key then replaces it without clearing the PR.
  - Rechecks use `refresh=false`, so backend caching bounds CLI calls; they join a pending lookup and discard results superseded by a newer branch key. A recheck with a CLI note or rejected request preserves a known PR. Manual Refresh in Changes can bypass the cache.
- **Per-session page state:** opening the tab lazily creates `pr-<instanceId sanitized>` in the separate two-pane PR pool and navigates a new pane to the PR URL. Re-showing the same PR preserves the user's current page (files, sign-in, scroll state); switching to a different PR URL navigates the pane to that PR. Pool eviction loses the page, but retains the shared sign-in profile.
  - After a frontend reload, async `followPr` starts the manager and waits for adoption before reconciling a pane whose former `prUrl` is unknown. It normalizes the session's PR URL with `new URL(prUrl).href` and keeps the current page when it exactly matches that URL or begins with it followed by `/`, `?` or `#` (a PR sub-page, query or fragment, not another PR with a longer number). Otherwise it navigates to the session's PR. Pages outside that URL family, including a sign-in page, are therefore not preserved across a frontend reload; once the PR identity is known, re-showing the same PR still preserves arbitrary browsing.
- **Toolbar:** Back, Forward, `PR #N` plus title (tooltip includes `headBranch → baseBranch`), **Back to the pull request**, **Refresh** (**Stop** while loading), **Open in your browser**, and **Copy the pull request link**. Back to PR explicitly navigates to the known PR URL, while Refresh reloads the current pane page (`browser_pane_go`). External open uses the current pane URL when it is HTTP(S), otherwise the PR URL. Copy always writes the PR URL (never the current pane page) with `navigator.clipboard.writeText` and confirms with an info notice; a failed write shows an error notice. There is no address bar, OMP-target status line or relay control.
- **Close conditions:** `PanelBody` closes the session's PR pane when a completed lookup has no open or draft PR (none, merged, closed, or only a note) or git status reports detached HEAD, not merely while a new lookup is pending. `closePrPane` starts the manager, waits for any adoption and in-flight creation, then closes the pane; a surviving pane can thus be adopted and closed after a frontend reload without mounting either pane tab. The manager also closes it on same-pool eviction, session disappearance while the host is connected, or orphan adoption; GUI exit ends its native webview. Hiding the tab/panel, opening an overlay or switching sessions parks it rather than closing it. None of these closes purges the shared PR profile or changes an OMP browser target.
  - If the first no-PR close runs while the host is disconnected and adoption has not started, it finds no frontend pane and does nothing. Later adoption does not retry that PR-specific close unless the session's close effect runs again ([known bug](../follow-ups-and-features/known-bugs.md#4-pr-pane-close-before-adoption-is-not-retried-after-reconnect)).

## Left-pane worktree commands

`panes/worktree.rs` backs the left pane's worktree nesting and its folder menu's **New worktree** submenu and dialog and **Remove worktree** dialog ([gui.md#live-sessions](gui.md#live-sessions), [gui.md#new-worktree](gui.md#new-worktree), [gui.md#remove-worktree](gui.md#remove-worktree)). Placement rule files are parsed and validated in `panes/worktree_rule.rs`.

- **`git_worktree_info(paths)`:** for each folder, in input order and at most 8 folders at a time in parallel:
  - `git rev-parse --path-format=absolute --show-toplevel --git-dir --git-common-dir`. All three are canonicalised. `linked` = the git dir differs from the common dir.
  - The main working tree: the toplevel itself when not linked; otherwise the first record of `git worktree list --porcelain -z`. `mainRoot` is `null` when that record is `bare`, its folder no longer exists, or the list fails.
  - If `rev-parse` fails (missing folder, no git, not a repository, inside `.git` or a bare repository), the result is `{toplevel: null, mainRoot: null, linked: false}`.
- **`git_worktree_placements(cwd)`:** read-only, no network. `cwd` goes through `canonical_root`; `not_repo` outside a work tree, `no_main_worktree` for a bare repository's worktree. Returns `{mainRoot, placements}`. The placements are deduplicated by canonical path (case-insensitive), in this order:
  1. `<main working tree>\.worktrees`, with `isDefault: true`. It is listed even before it exists.
  2. Sibling folders of the main working tree whose name starts with `<main folder name>-worktrees` (any case), sorted by name. For example `my-repo-worktrees` and `my-repo-worktrees-sparse` next to `my-repo`.
  3. The parent folders of the linked worktrees in `git worktree list --porcelain -z`, sorted by path. The main record, `bare` and `prunable` records and worktrees whose folder is gone are skipped. A record that ends in `\.git` (git keeps that suffix when the worktree's `gitdir` file was written with `\` separators) names the folder above it. The main working tree and its ancestors are never placements, so a worktree created next to the repository does not offer the projects folder.

  Apart from the default, only existing folders are listed. Each placement is `{path, label, isDefault, rule, ruleError}`:
  - `label` is the rule file's `label`, else the folder name.
  - `rule` is `{branchPrefix, sparse: {productRoot, requiredProducts, directories} | null}`. Without a rule file it is `{branchPrefix: "", sparse: null}`.
  - `rule` is `null` exactly when `ruleError` says why the [rule file](#placement-rule-files) was refused. The placement is still listed, but creating there fails with `bad_rule`.
- **`git_worktree_products(cwd, placement)`:** no network. Resolves `placement` like `git_worktree_create` does. `invalid` if the placement's rule has no `sparse`; `bad_rule` if its rule file was refused. The remote and base branch are chosen as in create step 5, but nothing is fetched. With a remote `<remote>` it reads the local `refs/remotes/<remote>/<branch>` (`no_base` when that ref doesn't exist yet) and returns `baseRef: "<remote>/<branch>"`. Without a remote it lists at the local default branch (`main`, else `master`, else the main working tree's HEAD) and `baseRef` is that branch name. Returns `{baseRef, products}`: the names of the folders (tree entries) directly under `productRoot` at that commit (`git ls-tree -z <commit>:<productRoot>`), sorted case-insensitively.
- **`git_worktree_create(cwd, placement, name, extraProducts)`**, in order:
  1. **Repository:** as for `git_worktree_placements`.
  2. **Placement:** `placement` must be, by canonical path (case-insensitive), one of the placements discovered for this repository; otherwise `invalid`. The UI path only selects one, so nothing is created anywhere else. A placement with a `ruleError` is refused with `bad_rule`.
  3. **Names:** a blank `name` is `invalid`. The branch is `branchPrefix + name`. It must not be empty or start with `-`, and `git check-ref-format --branch <branch>` must succeed and echo it unchanged (so `@{-N}` is refused); otherwise `invalid`. The folder is `name` with `/`, `\`, control characters and `: < > " | ? *` replaced by `-`, and must pass `join_relative` (device names → `invalid`). The target is `<placement>\<folder>`.
  4. **Conflicts:** `exists` when anything is already at the target path or `refs/heads/<branch>` exists.
  5. **Base, the latest main of the repository's remote.** The remote (`base_remote`, evaluated in the main working tree) is:
     1. the upstream remote of the main working tree's current branch (`git config branch.<branch>.remote`), if it names an existing remote (`.` and unknown names are ignored);
     2. else `origin`, if it exists;
     3. else the only remote, if there is exactly one;
     4. else none (no remotes, or several and none chosen above).

     With a remote `<remote>`: the branch is the target of `refs/remotes/<remote>/HEAD`; else `main` if `refs/remotes/<remote>/main` exists; else `master` if `refs/remotes/<remote>/master` exists; else `main`. Then `git fetch --quiet --prune <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>` runs in the main working tree, with a 10-minute deadline; credentials in URLs are redacted from its errors. `baseCommit` is `git rev-parse --verify refs/remotes/<remote>/<branch>^{commit}`, `baseRef` is `<remote>/<branch>`, and `warning` is `null`.

     **Local fallback**, when there is no remote or the fetch fails for any reason (offline, bad URL, timeout, branch missing on the remote): the base is the local default branch, `refs/heads/main`, else `refs/heads/master`, else the main working tree's `HEAD` (named by its current branch, `HEAD` when detached). `baseRef` is that local name and `warning` says why: `No git remote to fetch the latest main from; started from the local branch <ref> instead`, or `Couldn't fetch <remote>/<branch> (<git error, URLs redacted>); started from the local branch <ref> instead`. A failed fetch is therefore not an error of this command. With no commit at all the error is `no_base` ("The repository has no commit to start a worktree from"). The new branch starts at the base commit id, so it has no upstream.
  6. **Sparse products** (sparse rule only): `requiredProducts`, then `extraProducts`, matched case-insensitively against the product folders at `baseCommit` and spelled as there. A leading `<productRoot>/` (or `\`) is accepted and blank names are ignored. Duplicates are dropped. Names that match nothing fail with `unknown_products`, which lists all of them. Nothing has been created yet.
  7. **Ignore rule** (default placement only): unless `git check-ignore -q .worktrees/` (run in the main working tree) says it is ignored, `.worktrees/` is appended on its own line to `<git common dir>\info\exclude` (created if missing). Tracked files such as `.gitignore` are never edited. The rule is added before `worktree add`, so it stays even if that fails. `git worktree add` creates a missing `.worktrees`. Other placements exist already, since only existing folders are discovered.
  8. **Checkout:** these commands run with the rule's `env` added to git's environment.
     - **Full:** `git worktree add --quiet -b <branch> <target> <baseCommit>` in the main working tree. Its failures return `git_failed` with git's message.
     - **Sparse:** first `git worktree add --quiet --no-checkout -b <branch> <target> <baseCommit>`. Then, in the new worktree, `git sparse-checkout set --cone -- <directories…> <productRoot>/<product>…` and `git read-tree -mu HEAD`. Cone mode also checks out the files at the repository root and directly in `productRoot`. Git stores the sparse settings in the worktree's `config.worktree` and turns on `extensions.worktreeConfig` in the repository config. If either of the last two steps fails, the error is `incomplete` and names the worktree's folder. The worktree is left in place; nothing is deleted.
  9. Returns `{path, branch, baseRef, baseCommit, products, warning}`: the canonical new folder, `products: null` for a full checkout, and `warning: null` when it started at the fetched remote main (otherwise why it started from a local branch).

- **`git_worktree_remove(path, force)`**, in order (the UI first ends every session and PTY in the worktree; this command does not):
  1. **Target:** `path` goes through `canonical_root`, then the repository is opened as for `git_worktree_placements` (`not_repo`, `no_main_worktree`). A main working tree is refused with `not_linked`; a folder inside a linked worktree (not its toplevel) with `invalid`. The toplevel must also be one of the linked records of `git worktree list --porcelain -z` in the main working tree, compared by canonical path (case-insensitive), else `not_linked`. That record's `branch` (without `refs/heads/`) is remembered.
  2. **Watchers:** every `fs_watch` watcher whose root is the worktree or inside it is stopped ([File watching](#file-watching)); an open watch handle would keep the folder from being deleted.
  3. **Remove:** `git worktree remove [--force] -- <toplevel>` in the main working tree. Without `force` git refuses a worktree with uncommitted changes or untracked files (`dirty`); ignored files are deleted with the folder either way. Git also refuses locked worktrees and worktrees with submodules (`git_failed` with git's message). A refusal deletes nothing.
  4. **Leftovers:** if git failed but no longer lists the worktree (it unregisters it once deletion has started, even when a file is still held open), or succeeded, whatever remains of the folder is deleted with `remove_dir_all`, retried every 250 ms for up to 10 s while a just-exited process still holds something. Still failing: `partially_removed`, naming the folder.
  5. Returns `{path, branch}`: the canonical removed folder and its branch, or `branch: null` for a detached HEAD. The branch and its commits are never deleted.

### Placement rule files

A placement folder may contain `.omp-worktree.json`, written by the user. The app only reads it.

```json
{
  "version": 1,
  "label": "Sparse checkouts",
  "branchPrefix": "users/<alias>/",
  "env": { "SKIP_GIT_HOOKS": "1" },
  "sparse": {
    "productRoot": "src",
    "requiredProducts": ["core"],
    "directories": [".github", "build"]
  }
}
```

This example puts new branches under `users/<alias>/` (replace `<alias>`), passes `SKIP_GIT_HOOKS=1` to the creating git commands (an example; use whatever variable your repository's hooks read), and checks out only the files at the repository root and directly in `src\`, plus `.github\`, `build\`, `src\core\` and any extra `src\` folders picked in the dialog.

| Field | Default | Meaning |
|---|---|---|
| `version` | required | Must be `1`. |
| `label` | folder name | Menu label; blank counts as missing. |
| `branchPrefix` | `""` | Prepended to the typed name to form the branch. The result is validated as a branch name. |
| `env` | `{}` | Extra environment variables for the git commands that create and check out the worktree (step 8), not for the fetch. Names must be non-empty without `=`; names and values must not contain NUL. |
| `sparse` | absent = full checkout | Cone-mode sparse checkout. All three fields below are optional. |
| `sparse.productRoot` | `""` (repository root) | Folder whose subfolders are the products. |
| `sparse.requiredProducts` | `[]` | Products always checked out. Each is a single folder name; a leading `<productRoot>/` is stripped. Duplicates (any case) are dropped. |
| `sparse.directories` | `[]` | Folders always checked out. |

- **Validation:** unknown fields (at either level) and wrong types are errors. Paths accept `/` or `\` and are stored `/`-separated without empty components. They must be relative and contain no `.`/`..` component, control character or `: < > " | ? *`; a `directories` entry must not be empty.
- **Size and encoding:** the file must be UTF-8 (a BOM is allowed) and at most 64 KiB.
- **Tracked files are refused:** `git ls-files` run in the placement folder must not list the rule file. A rule file committed to a repository came with cloned content, and its `env` could make git run programs. Outside any repository the check passes.
- **Errors** become the placement's `ruleError`: `<file path>: <reason>`.

## Path confinement

Every `fs_*`, `git_*` and `open_in_vscode` command receives an explicit root from the UI and confines all paths to it (`panes/paths.rs`); `find_vscode_editor` takes no paths. The exceptions are `git_worktree_create` and `git_worktree_remove` ([Left-pane worktree commands](#left-pane-worktree-commands)). `git_worktree_create` writes one new folder, `<placement>\<folder>`, in a placement folder the backend discovers from the repository itself; the UI's path only selects among them. It also writes git's own state in the common git dir: the branch, the worktree metadata, `info\exclude`, and for sparse placements the repository config. Its git commands also get the placement rule's `env`. `git_worktree_remove` deletes one folder, and only when it is the toplevel of a linked worktree that `git worktree list` names (never a main working tree), plus that worktree's metadata in the common git dir.

1. **`canonical_root`:** the root must be absolute, exist and be a directory. It is canonicalised and the `\\?\` prefix is stripped (`simplify`).
2. **`join_relative`:** the relative path is `/`- or `\`-separated and must not start with a separator. Each component is rejected if it:
   - is `.` or `..`;
   - contains a control character or `: < > " | ? *` (which also blocks drive and ADS syntax);
   - has a stem (before the first `.`, trailing spaces trimmed) that is a device name: `CON PRN AUX NUL COM1–9 LPT1–9`.
3. **`resolve`:** links are followed and the canonical target must stay under the root. A path that does not exist yet (new or deleted file) is checked through its nearest existing ancestor. Violations return `outside_root`.

Paths passed to git use `:(literal)<path>` pathspecs. Every git run uses `process::git_command`:
- argv only, never a shell;
- `-c core.quotepath=off --no-optional-locks`, with `GIT_OPTIONAL_LOCKS=0` and `GIT_TERMINAL_PROMPT=0`;
- `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` removed;
- `CREATE_NO_WINDOW`, stdin null, stdout capped per call, stderr capped at 64 KiB.

Read-only refreshes never take `.git/index.lock` or rewrite the index, so they cannot race the agent's own git commands. Blocking work runs on `tauri::async_runtime::spawn_blocking` (`fs::blocking`), never on the main thread. The wider security model is in [architecture.md#security-model](architecture.md#security-model).

**Code navigation is not confined.** The `lsp_*` commands take the canonical Files root plus an absolute file path that may lie outside it. The root is only the project-root fallback when no marker is found and the reference for `inRoot`; the project root itself may lie above it. The backend itself only reads: the queried file when no buffer text is sent, and lines of result files for previews. The language servers read and evaluate the project on their own ([architecture.md#security-model](architecture.md#security-model)). Language servers and `lsp_install` are also the panes backend's only shell use: npm `.cmd` shims run through `cmd.exe` (the standard library's batch-file escaping), and a confirmed install command runs through `cmd /d /s /c`.

## File watching

- **Rust** (`panes/watch.rs`):
  - `fs_watch(roots)` replaces the watched set idempotently and returns the canonical roots. Each root gets one recursive `notify` watcher (`ReadDirectoryChangesW`) plus a debounce thread, `panes-fs-watch`. `fs_unwatch` drops them all. `git_worktree_remove` stops the watchers on or inside the worktree it deletes (`Watchers::stop_where`).
  - The debounce thread coalesces bursts with a 200 ms quiet period, bounded by a 2 s window, and drops `Access` events.
  - Paths matched by the **root** `.gitignore` or `.git/info/exclude` are dropped. The matcher is rebuilt when a `.gitignore` or `exclude` file changes.
  - Inside `.git`, only `index`, `HEAD`, `packed-refs`, `MERGE_HEAD` and `refs/*` count, and they set `git: true`.
  - More than 256 paths, a rescan request, or a watcher error sets `overflow: true`.
  - It emits `panes:fs-changed {root, paths (root-relative, /), overflow, git}` to the `main` webview. An idle workspace costs no CPU.
- **UI hub** (`watch.ts`):
  - `setWatchedRoots` dedups roots by `cwdKey`, collapses nested roots, and serialises `fs_watch` calls. `redeclareWatchedRoots` sends the last declared set again (after `git_worktree_remove`, which stops watchers behind the hub's back).
  - `subscribeFs` fans each event out with absolute paths to its consumers:
    - `RepoController`: status refresh, debounced 400 ms;
    - `FileTree`: relist, debounced 250 ms;
    - `EditorDocument.checkDisk`;
    - `DiffView`: refetch for its own file.

## Tauri commands

All of these are registered in `lib.rs` (`generate_handler!`), declared in `build.rs` (app manifest) and allowed for the `main` webview in `capabilities/default.json` as `allow-<kebab-name>`. The JS wrappers are in `app/src/panes/api.ts`. The app-level commands (`host_endpoint`, `show_terminal`, …) are in [gui.md#tauri-commands](gui.md#tauri-commands).

| Command | Args (JS names) | Returns | Notes |
|---|---|---|---|
| `fs_list` | `root, dir, showIgnored` | `{entries: {name, path, kind: dir\|file, link, size}[], truncated}` | One level; `dir ""` = root |
| `fs_read` | `root, path` | `{kind:"text", text, eol, encoding, size, version}` \| `{kind:"binary", size, version}` \| `{kind:"tooLarge", size, limit, version}` | `eol`: `lf\|crlf`; `encoding`: `utf8\|utf8bom\|utf16le\|utf16be\|windows1252` |
| `fs_write` | `root, path, text, eol, encoding, expectedVersion` | `{version, size, encoding}` | Atomic; `conflict` if changed/deleted since `expectedVersion` |
| `fs_watch` | `roots` | canonical `string[]` | Replaces the watched set |
| `fs_unwatch` | — | — | Stops all watching |
| `git_status` | `cwd` | `{repoRoot, branch: {head, oid, upstream, ahead, behind}\|null, files: StatusEntry[], truncated}` | `repoRoot: null` outside a work tree |
| `git_diff_file` | `repoRoot, path, origPath, base: head\|index` | `{original: DiffSide, modified: DiffSide, version}` | `DiffSide`: `text{text,eol,encoding}` \| `binary{size}` \| `missing` \| `tooLarge{size,limit}`; `version` = worktree token or `null` |
| `git_discard_file` | `repoRoot, path, origPath, base, untracked` | — | Destructive; see [Uncommitted scope](#uncommitted-scope) |
| `git_branch_changes` | `repoRoot, base, prBase` | `BranchChanges {head, headOid, upstream, ahead, behind, unpushed, remote, base: {name, source, oid, mergeBase}\|null, requestedMissing, problem, files: BranchEntry[], total, truncated, statsSkipped}` | Read-only, no network |
| `git_branch_diff_file` | `repoRoot, mergeBase, path, origPath, status` | `FileDiff` plus `review: token{token}\|unavailable{reason}` | Branch-only content identity; confirmed base absence differs from Git errors; `mergeBase` is 4–64 hex chars |
| `git_branch_review_tokens` | `repoRoot, mergeBase, entries: {path,origPath,status}[]` | `{entry, identity: token{token}\|unavailable{reason}\|error{message}\|deferred}[]` | No text returned; shared selected/batch identity; at most 200 entries and 64 MiB per call, one coalescing frontend queue |
| `git_remote_branches` | `repoRoot` | `{branches, truncated}` | `refs/remotes/*` minus `*/HEAD` |
| `git_fetch_base` | `repoRoot, base` | — | The only network call; 120 s timeout |
| `git_pull_request` | `repoRoot, refresh` | `{provider: github\|azure\|null, pr: {number, url, title, baseBranch, headBranch, state: open\|draft\|merged\|closed}\|null, note}` | Cached; `refresh` bypasses |
| `git_worktree_info` | `paths` | `{toplevel, mainRoot, linked}[]` (input order) | Left pane; failures read as "not a repository" ([details](#left-pane-worktree-commands)) |
| `git_worktree_placements` | `cwd` | `{mainRoot, placements: {path, label, isDefault, rule: {branchPrefix, sparse: {productRoot, requiredProducts, directories}\|null}\|null, ruleError}[]}` | Left pane; read-only, no network; codes `invalid`, `not_repo`, `no_main_worktree` ([details](#left-pane-worktree-commands)) |
| `git_worktree_products` | `cwd, placement` | `{baseRef, products}` | Sparse placements only; the local copy of the remote main (the local default branch without a remote), no network; codes `invalid`, `not_repo`, `no_main_worktree`, `bad_rule`, `no_base`, `git_failed` |
| `git_worktree_create` | `cwd, placement, name, extraProducts` | `{path, branch, baseRef, baseCommit, products\|null, warning\|null}` | Left pane; fetches the chosen remote's main (falls back to the local default branch with `warning` when there is no remote or the fetch fails), creates branch + linked worktree in the placement; codes `invalid`, `not_repo`, `no_main_worktree`, `bad_rule`, `exists`, `no_base`, `unknown_products`, `incomplete`, `git_failed` |
| `git_worktree_remove` | `path, force` | `{path, branch\|null}` | Left pane; deletes a linked worktree (its toplevel) and unregisters it, keeps the branch, stops watchers inside it; codes `not_found`, `not_repo`, `no_main_worktree`, `not_linked`, `invalid`, `dirty`, `partially_removed`, `git_failed` |
| `open_in_vscode` | `root, path?, line?, column?` | — | Launches the first installed VS Code-family editor ([Open in VS Code](#open-in-vs-code)); `vscode_missing` if none is found |
| `find_vscode_editor` | — | `string \| null` (editor name) | Same lookup as `open_in_vscode`; takes no paths; Files tab button labels |
| `lsp_status` | `root, path` | `{server: {id, name, installCommand?}\|null, state, message?, root?}` | Never starts a server; `state`: `unsupported\|missing\|idle\|starting\|ready\|error`; `root` = project root ([Code navigation](#code-navigation)) |
| `lsp_request` | `root, path, text\|null, op: definition\|references\|implementation, line, character` | `{locations: LspLocation[]}` | `LspLocation {path, line, character, endLine, endCharacter, preview?, inRoot}`, 0-based UTF-16; `text` = the editor buffer when open, `null` = read from disk; starts the server on first use |
| `lsp_file_references` | `root, path, text\|null` | `{locations: LspLocation[]}` | `typescript` and `csharp` only; hits inside `path` dropped |
| `lsp_close` | `path` | — | `didClose` in every running server holding `path`; waits for a request on it that is starting its server; never starts a server |
| `lsp_install` | `serverId` | `{ok, output}` | Runs the server's configured install command; the UI confirms first |
| `lsp_configure` | `servers` (the `lsp.servers` value or `null`) | — | Replaces the server list; `invalid` keeps the previous one; stops servers whose definition changed |
| `open_browser_pane` | `paneId, bounds {x,y,width,height}, kind: browser\|pr` | `{paneId, kind, cdpUrl, dataDir, url}` (`cdpUrl: null` for PR) | Async (webview creation); fails if already open; bounds are integer physical px, window client area |
| `list_browser_panes` | — | `PaneInfo[]` (kind and current `url`, nullable `cdpUrl`) | Used for re-adoption after reload |
| `set_browser_pane_bounds` | `paneId, bounds` | — | Integer physical px (`x`,`y` i32, `width`,`height` u32), window client area |
| `navigate_browser_pane` | `paneId, url` | — | `http(s)` only; app origins refused |
| `browser_pane_go` | `paneId, action: back\|forward\|reload\|stop` | — | |
| `close_browser_pane` | `paneId, purge?` | — | `purge` deletes Browser profiles only; ignored for PR panes |
| `prune_browser_profiles` | `keep` | number removed | Browser root only; skips open panes and invalid ids, never touches `pr-browser` |

**Events** (Rust → `main` webview only):

| Event | Payload | Source |
|---|---|---|
| `panes:fs-changed` | `{root, paths, overflow, git}` | `watch.rs` |
| `browser-pane:load` | `{paneId, url, title: null, loading}`: `true` on navigation start, `false` on finish | `browser_pane.rs` `on_page_load` |
| `browser-pane:title` | `{paneId, url: null, title, loading: null}` | `on_document_title_changed` |
| `lsp-status` | `{serverId, root, state, message?}` (`root` = project root) | `panes/lsp/mod.rs set_state` |

**Errors.** Panes commands reject with `{code, message}` (`panes/error.rs`). The UI branches on `code` (`errorCode` in `api.ts`). Browser-pane commands reject with a plain string.

| Code | Meaning |
|---|---|
| `invalid` | Bad argument (relative root, directory as file, invalid ref/commit id, invalid `lsp.servers`) |
| `outside_root` | Path rejected by [confinement](#path-confinement) |
| `not_found`, `permission_denied`, `io` | Filesystem error by `io::ErrorKind` |
| `conflict` | `fs_write` version mismatch or file deleted since load |
| `git_missing` | `git` not on `PATH` |
| `git_failed` | git exited non-zero (stderr first lines; URLs redacted for fetch) |
| `timeout` | Deadline passed (`git_fetch_base`) |
| `watch_failed` | Watcher could not start |
| `vscode_missing` | "No VS Code-compatible editor found" (none of VS Code, VS Code Insiders, Cursor, VSCodium, Windsurf) |
| `unsupported` | No language server handles the file, or file references were asked of a server other than `typescript`/`csharp` |
| `lsp_missing` | Language server program not found; the message names the install command |
| `lsp_failed` | Language server could not start, exited, or answered with an error |
| `lsp_timeout` | Language server request unanswered within 60 s |
| `internal` | Blocking task panicked |

**Adding a command:**
1. Write the `#[tauri::command]`, `async` with `fs::blocking` for blocking work.
2. Add it to `generate_handler!` in `lib.rs`.
3. Add its name to `build.rs` `AppManifest::commands`.
4. Add `allow-<kebab-name>` to `capabilities/default.json`.
5. Add a typed wrapper to `api.ts`.

Without steps 3–4, the call is denied at runtime.

## Limits

| Constant | Value | Where |
|---|---|---|
| Directory entries per listing | 5000 | `fs.rs MAX_DIR_ENTRIES` |
| Editable / diffable text size | 5 MiB | `fs.rs MAX_TEXT_BYTES` |
| Binary sniff window | first 8000 bytes | `text.rs`, `branch.rs` |
| `git status` output / entries | 16 MiB / 5000 | `git.rs` |
| Branch files listed / line-counted | 3000 / 1500 | `branch.rs MAX_FILES`, `MAX_STAT_FILES` |
| Untracked line count per file / per refresh | 4 MiB / 64 MiB | `MAX_COUNT_BYTES`, `COUNT_BUDGET` |
| Unpushed commit count cap | 1000 | `MAX_UNPUSHED` |
| Fetch / gh / az timeouts | 120 s / 15 s / 30 s | `branch.rs`, `pr.rs` |
| PR cache TTL (found / none / note) | 5 min / 2 min / 1 min | `pr.rs` |
| Watcher debounce / max window / paths | 200 ms / 2 s / 256 | `watch.rs` |
| Status refresh debounce / tree relist | 400 ms / 250 ms | `repo.ts`, `FileTree.tsx` |
| Diff computation timeout | 8 s (+1 retry) | `DiffView.tsx` |
| Base picker rows rendered | 200 | `BasePicker.tsx` |
| Live xterm terminals / scrollback | 8 / 10,000 lines | `pool.ts`, `PtyTerminal.ts` |
| PTY resize debounce | 60 ms | `PtyTerminal.ts` |
| Live Browser / PR panes (separate pools) | 2 / 2 | `manager.ts MAX_LIVE_PANES` / `MAX_PR_PANES` |
| Remembered sessions in panel state | 50 | `store.ts` |
| Review validation entries / byte budget / tree chunk | 200 / 64 MiB / 100 paths | `review.rs` (also bounds argument/output size) |
| Persisted review contexts / serialized budget | 20 / 1 MiB | `reviewCore.ts` |
| Todos tab `history.transcript` page | 300 entries | `TodosTab.tsx PAGE` |
| Language server `initialize` / request (writing included) or one document sync / C# project load | 60 s / 60 s / 120 s | `lsp/server.rs` |
| Install command timeout / output | 15 min / 1 MiB | `lsp/spawn.rs` |
| `npm prefix -g` lookup | 15 s | `lsp/spawn.rs` |
| Reference preview length | 240 characters | `lsp/locations.rs MAX_PREVIEW_CHARS` |
| Definition preview models: files per result / kept | 20 / 30 | `lsp-monaco.ts` |
| Wait for the first `lsp_configure` | 5 s | `files/lsp.ts` |

## Testing

- **Rust unit tests** for the panes backend: `cargo test -p omp-desktop --lib panes`, run in `app/src-tauri`.
  - Coverage: confinement (`paths.rs`), codec round-trips (`text.rs`), atomic write and conflicts, gitignore listing (`fs.rs`), porcelain parsing (`git.rs`), watcher classification (`watch.rs`), Azure remote parsing (`pr.rs`), end-to-end branch diffs (`branch.rs`), worktree lookups, placements and creation (`worktree.rs`), placement rule files (`worktree_rule.rs`), and code navigation (`lsp/`, also runnable alone with `cargo test -p omp-desktop --lib lsp`): settings merge and root-marker tiers (including literal folder markers in mixed tiers), `file:` URI encoding, LSP framing, a server that stops reading stdin (connection closed by the deadline, reader not blocked), closing a document in every server holding it and a close sent while a request starts the server (in-memory servers over pipes), result parsing, dedupe and sorting, tsserver and C# symbol handling, and on Windows `.cmd` shim launch, job-object tree kill and a timed-out install run killing its grandchildren. No test starts a real language server.
  - The `branch.rs` tests cover commits, index, worktree and untracked files, base resolution order and overrides, upstream and problem cases, and huge diffs.
  - `review.rs` covers selected/batch parity, raw-byte changes despite identical size/mtime, EOL/BOM/final-newline boundaries, stable unchanged base movement, rename/status/mode identity, confirmed absence versus read errors, literal nested/Unicode/bracket paths, unsupported kinds, confinement and deferred/budget boundaries. Physical symlink/ancestor-escape tests require Unix; Git-emulated symlink and gitlink tests also run on Windows.
  - The `worktree.rs` tests cover main vs linked-worktree subfolder vs non-repository facts, `git worktree list` parsing (including `\.git` records), placement discovery order, deduplication and skipped folders, refused and tracked rule files, base-branch resolution (`<remote>/HEAD`, `main`, `master`), remote choice (the current branch's upstream remote, then `origin`, then the only remote; none with several unchosen), full creation at the fetched remote main with the rule's prefix and `env` (seen by a `post-checkout` hook), creation from a non-`origin` only remote (`upstream/main`, including product listing), creation without a remote from local `main` with a warning (plus the local `master` → current branch → detached `HEAD` fallback order and product listing at the local branch), fetch failure (remote URL pointing at a missing path) falling back to local `main` with a warning, sparse creation (cone contents, product listing before and after the fetch, unknown products), the `info/exclude` entry being added once or not at all when already ignored, and refused names, existing folders and branches, unknown placements and non-repositories.
  - The `worktree_rule.rs` tests cover rule parsing and defaults, unknown fields, bad versions and unsafe paths or env names, rule file loading, product name normalisation, case-insensitive product resolution and sparse paths.
  - They need `git` on `PATH`. They create temporary repositories (`%TEMP%\omp-panes-branch-*` and `%TEMP%\omp-panes-worktree-*`, each with a local bare `origin` where needed), so they use no network and touch no real repo. The worktree fixtures pin `core.autocrlf=false` (on fixture git calls via `-c`, and in the fixture repositories' own config: `git config core.autocrlf false` in `main`, `git clone -c core.autocrlf=false` for `repo`), so the code under test also ignores a system/global `core.autocrlf` such as Git for Windows' default `true`.
- `browser_pane.rs` has a unit test (`pr_panes_share_a_profile_without_cdp`) for the shared PR path, its exclusion from the pruning root, and browser arguments with/without a CDP port. Run `cargo test -p omp-desktop --lib browser_pane`; it does not exercise native WebView2 creation/navigation.
- **Frontend:** `npm test` runs the existing Node test suite, including `reviewCore.test.ts` for context isolation, readiness/validation-epoch fencing, queue races, collapse/reopen transitions, verified progress and bounded persistence with truncated-list churn. Type-check the app and tests as described in [development.md#checks](development.md#checks). Three-mode rendering and Uncommitted discard still require actual isolated GUI smoke, not option-echo tests.
- **Live checks** must use an isolated test host and GUI instance, never the user's sessions ([development.md#isolated-test-host](development.md#isolated-test-host), [development.md#testing-safety-rules](development.md#testing-safety-rules)). Rules that matter here:
  - Changes and Files tests write and discard files: run them only in throwaway repos.
  - `git_fetch_base` and `git_pull_request` reach the network or CLIs: use read-only targets.
  - **Browser:** check `list_browser_panes`, the session's `bridge.browser` state, and the pane's `http://127.0.0.1:<port>/json/list`. `app/scripts/win-probe.ps1 -Action usage|ports` samples the memory and listening ports of the GUI process tree ([development.md#test-tools](development.md#test-tools)). A test GUI's pane profiles live in its own state folder, so testing the Browser tab leaves the real GUI's logins alone.
  - **PR status:** a test GUI's PR panes use `pr-browser\` in its own state folder, so tests never see or change the real GUI's PR sign-ins and cookies.
  - **Raw OMP keys:** compare the bridge's model and thinking state before and after Ctrl+P, Shift+Tab and Esc on a host-spawned test session.
  - **Code navigation:** use fixture projects under `.spike-tmp\`, because the language servers run the project's build logic, and servers installed into temp folders with `lsp.servers` pointing at them ([development.md#language-servers](development.md#language-servers)), never global installs.

## Limitations

- **Renames:** a move made without `git add` shows as **D + A**. Detecting it would require intent-to-add writes to the index, which the panel never makes.
- **Watcher ignores:** only the root `.gitignore` and `.git/info/exclude` filter watcher events. Changes under paths ignored by nested `.gitignore` files still produce events. They are harmless, but they trigger status refreshes.
- **Watched roots:** only the shown session's roots are watched. Other sessions refresh when they are shown again.
- **Branch scope** is read-only: there is no discard against the merge base.
- **PR lookup** needs `gh` or `az` (MSI `az.cmd` or a standalone `az.exe`) on `PATH` and signed in. Other hosts get a note from `gh`. For Azure DevOps, only the first active PR from the pushed branch is used.
- **Browser CDP endpoint:** each Browser pane's endpoint is unauthenticated loopback CDP. Any local process that finds the port can drive that pane, but not the app UI or a PR pane. The port is chosen by bind-and-release, so another process could take it before WebView2 binds it. PR panes have no endpoint.
- **Pane memory:** each pane costs roughly 100–130 MB (estimates, not enforced in code: about 100 MB measured on one dev machine; the `manager.ts` comment says ~130 MB). The cap is 2 Browser panes plus 2 PR panes in separate pools. An evicted Browser session's OMP browser falls back to OMP's default until the tab is shown again; PR eviction never retargets it. Recency is effectively creation order, not last show ([Pane lifecycle](#pane-lifecycle)).
- **PR status:** a persisted `pr` selection temporarily falls back to Changes during initial/branch-switch lookup. After a frontend reload, PR/sub-pages are preserved and other pages navigate back to the PR; a no-PR close issued while disconnected before adoption is not retried on reconnect. Detailed findings and fix directions are in [known bugs](../follow-ups-and-features/known-bugs.md).
- **Raw OMP:** only available for sessions started from OMP Desktop. A user-reported repeated live-region paint at Windows Text size 110% is not yet reproduced ([known bugs](../follow-ups-and-features/known-bugs.md)).
- **Shells:** terminals end when the host exits ([host.md#ptys](host.md#ptys)). App-wide limitations are in [architecture.md#known-limitations](architecture.md#known-limitations).
- **Code navigation:**
  - Go to Definition is wired only for the `typescript`, `javascript` and `csharp` Monaco languages. A server added through `lsp.servers` for another extension gets Find All References and Go to Implementation, but not Go to Definition.
  - Find files that use this file is implemented only for the `typescript` and `csharp` server ids.
  - Targets outside the Files root cannot be opened in the Files tab (only listed, or opened in the external editor).
  - Servers keep running until the GUI exits or their settings change; there is no idle shutdown.
  - The first C# request waits for Roslyn's project load (up to 120 s).
  - Results in non-`file:` documents (Roslyn source-generated or metadata files) are dropped.
