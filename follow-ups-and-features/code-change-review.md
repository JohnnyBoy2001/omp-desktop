# Branch review: view modes and Viewed tracking

**Status:** implemented in this working tree, based on `92bd290`. The sections below preserve the approved design and its original evidence, not a second current-behavior reference. Current behavior, commands, limits and verification guidance are owned by [docs/right-panel.md](../docs/right-panel.md#changes). Implementation verification is recorded at the end of this document.

## Decision

- **Comparison stays the same.** Branch still compares `merge-base(base, HEAD)` with the working tree: one changed-file list, one selected-file viewer, no commit selector.
- **Three explicit modes.** Side by side (the default), Inline and Current file all render one shared `FileDiff`.
- **Viewed is explicit, local and content-aware.**
  - Marks are stored per worktree, branch and base name.
  - Each mark keeps a **review token**: a SHA-256 over entry metadata, the base side's Git mode and blob ID, and the working-tree raw bytes.
  - No file contents are persisted, and mtime+size is never treated as proof.
- **Viewed covers renderable text comparisons only (user-confirmed).** Binary, oversized, symlink and submodule entries stay listed with a clear reason, and Viewed is unavailable for them.

**Out of scope:** stacked accordions or one editor per row; automatic Viewed or auto-advance; remote or provider sync, PR approval and telemetry; binary rendering; editing in review; a Git scheduling rewrite; host or bridge changes; Viewed in Uncommitted.

## Evidence

| # | Fact (VERIFIED) | Sources |
|---|---|---|
| E1 | Branch compares the merge base with the working tree, including staged, unstaged and non-ignored untracked files. It renders one selected file, falling back to `files[0]`, in a `DiffView` keyed by `path\|mergeBase`. Submodules get a notice instead. | [right-panel.md](../docs/right-panel.md?plain=1#L121), [branch.rs#L396-L410](../app/src-tauri/src/panes/branch.rs#L396-L410), [BranchView.tsx#L100](../app/src/panes/changes/BranchView.tsx#L100), [BranchView.tsx#L155-L217](../app/src/panes/changes/BranchView.tsx#L155-L217) |
| E2 | A `FileDiff` side is `text`, `binary`, `missing` or `tooLarge` (cap 5 MiB). `version` is only `mtime:size`. The refetch equality check compares binary and tooLarge sides by size and keeps `prev` when sides and version match. | [git.rs#L206-L232](../app/src-tauri/src/panes/git.rs#L206-L232), [fs.rs#L21](../app/src-tauri/src/panes/fs.rs#L21), [fs.rs#L132-L140](../app/src-tauri/src/panes/fs.rs#L132-L140), [DiffView.tsx#L70-L75](../app/src/panes/changes/DiffView.tsx#L70-L75), [DiffView.tsx#L121-L125](../app/src/panes/changes/DiffView.tsx#L121-L125) |
| E3 | Fidelity gaps: any failed `cat-file` becomes `Missing`; the working-tree read follows symlinks to their in-root target, and a directory reads as `Missing`; the decoder normalizes CRLF, keeps only the majority EOL and decodes BOM/UTF-16/Windows-1252. Decoded text therefore does not identify the raw bytes. | [git.rs#L241-L257](../app/src-tauri/src/panes/git.rs#L241-L257), [git.rs#L270-L293](../app/src-tauri/src/panes/git.rs#L270-L293), [paths.rs#L100-L131](../app/src-tauri/src/panes/paths.rs#L100-L131), [text.rs#L52-L87](../app/src-tauri/src/panes/text.rs#L52-L87) |
| E4 | The renderer is read-only, falls back to inline below 700 px and hides unchanged regions. A binary or tooLarge notice on either side hides the editor. A failed refetch keeps the old diff under an error banner, and a failed branch refresh keeps the old list. Text models are disposed when content changes. | [DiffView.tsx#L145-L161](../app/src/panes/changes/DiffView.tsx#L145-L161), [DiffView.tsx#L193-L208](../app/src/panes/changes/DiffView.tsx#L193-L208), [DiffView.tsx#L277](../app/src/panes/changes/DiffView.tsx#L277), [DiffView.tsx#L315-L323](../app/src/panes/changes/DiffView.tsx#L315-L323), [branch.ts#L152-L162](../app/src/panes/branch.ts#L152-L162) |
| E5 | The list holds at most 3000 files. Raw modes and OIDs are parsed and then dropped. Refs, status and the speculative diff run in parallel, so the list and the merge base can disagree when refs move during a refresh. | [branch.rs#L32](../app/src-tauri/src/panes/branch.rs#L32), [branch.rs#L235-L278](../app/src-tauri/src/panes/branch.rs#L235-L278), [branch.rs#L485-L525](../app/src-tauri/src/panes/branch.rs#L485-L525), [branch.rs#L602-L606](../app/src-tauri/src/panes/branch.rs#L602-L606) |
| E6 | `repoRoot` is the canonicalized `--show-toplevel`; `cwdKey` only normalizes separators and lowercases. Panel state is per session (50 kept) and the base override is per repository. Watcher events carry `paths`, `overflow` and `git`. | [git.rs#L64-L79](../app/src-tauri/src/panes/git.rs#L64-L79), [sessions.ts#L343-L345](../app/src/state/sessions.ts#L343-L345), [store.ts#L60-L84](../app/src/panes/store.ts#L60-L84), [branch.ts#L16-L37](../app/src/panes/branch.ts#L16-L37), [watch.ts#L11-L20](../app/src/panes/watch.ts#L11-L20) |
| E7 | Existing surfaces:<br>- `sha2` is already a dependency.<br>- A new command is registered in three places: manifest, handler and capability.<br>- The Branch diff is called as `branchDiff(repoRoot, mergeBase, path, origPath)`.<br>- `npm test` runs `src/**/*.test.ts`; the doc's "no automated tests" line is stale.<br>- Hunk discard writes with `expectedVersion`. | [Cargo.toml#L42](../app/src-tauri/Cargo.toml#L42), [build.rs#L47-L48](../app/src-tauri/build.rs#L47-L48), [lib.rs#L137-L138](../app/src-tauri/src/lib.rs#L137-L138), [default.json#L54-L55](../app/src-tauri/capabilities/default.json#L54-L55), [api.ts#L165-L166](../app/src/panes/api.ts#L165-L166), [DiffView.tsx#L117](../app/src/panes/changes/DiffView.tsx#L117), [package.json#L9](../app/package.json#L9), [right-panel.md](../docs/right-panel.md?plain=1#L769), [DiffView.tsx#L261-L274](../app/src/panes/changes/DiffView.tsx#L261-L274) |
| E8 | Observed Git and Monaco behavior, summarized in the next subsection. These are library and Git results, not app integration. | throwaway runs at `92bd290` |

### Observed behavior (library and Git only; not Rust, Tauri or the Changes pane)

**Git** (throwaway repositories, `core.autocrlf=false`):

- `git merge-base` returned the base commit.
- The diff with `--raw --numstat --merge-base` listed the tracked change; its working-tree OID was all zeros.
- Status listed the untracked file.
- The merge-base patch contained the committed, staged and unstaged lines.
- The file on disk differed from `HEAD` by exactly the local edits.
- `git ls-tree -z <commit> -- ':(literal)a[1].txt'` and the same command for `x?.txt` each exited 0 and returned exactly the one requested blob.

Limitation: the literal-path check covered root-level ASCII names only. Nested and Unicode paths remain regression checks.

**Monaco 0.57.0** (headless Chromium, real ESM, the app's diff options):

- With the current options, the editor rendered inline at 600 px and split at 800 px.
- `renderSideBySide:true` with `useInlineViewWhenSpaceIsLimited:false` stayed split at 600 px and 420 px.
- `renderSideBySide:false` rendered inline.
- One instance switched both ways through `updateOptions` and kept the same model.
- A standalone `readOnly` editor sharing the modified model:
  - showed every line;
  - had no diff or hidden-region nodes;
  - kept its language;
  - rejected edits;
  - kept its own view state.

Not established by these runs: the React lifecycle, model disposal in `DiffView`, theme, `automaticLayout` inside panels, WebView2 and accessibility.

## Current path (VERIFIED)

1. `BranchController.refresh()` calls `git_branch_changes`, which returns `{head, headOid, base{name,oid,mergeBase}, files, total, truncated}` ([branch.ts#L143-L170](../app/src/panes/branch.ts#L143-L170), [api.ts#L60-L92](../app/src/panes/api.ts#L60-L92)).
2. `BranchView` selects an entry.
3. `DiffView` calls `git_branch_diff_file`. That command reads `<mergeBase>:<origPath ?? path>` with `cat-file` and reads the working tree through `read_file` ([branch.rs#L655-L678](../app/src-tauri/src/panes/branch.rs#L655-L678)).
4. `DiffView` refetches on each branch generation and on watcher hits for its own path, and cancels superseded responses ([DiffView.tsx#L114-L139](../app/src/panes/changes/DiffView.tsx#L114-L139)).

## Options

| | A. Frontend-only | **B. Backend review token (recommended)** | C. Generalized or provider tracking |
|---|---|---|---|
| Identity | Hash of decoded text plus EOL/encoding; size only for binary | SHA-256 over entry metadata, base mode and blob ID, and raw working-tree bytes | Blob IDs stored in Git notes, or the provider's per-file "viewed" API |
| Correctness | Misses EOL rearrangements, swallowed Git errors, symlinks and same-size binary edits (E3) | Exact for renderable text; errors stay errors | Provider state describes the remote PR head, not local bytes (E1) |
| Change | No backend change | One extended command plus an absent/error split | Repository writes, or provider auth and network |

**B** is the smallest option without false Viewed marks.

**Revalidating marked files that are not selected:**

- **B1: reuse the token-extended `FileDiff`, one call per file.** No new command, but each check returns up to 2×5 MiB of text over IPC only to read a hash.
- **B2: a token-only batch command.** It returns hashes only.

Recommended: **B2**, to cut payload volume. This is an IPC and performance choice; correctness does not depend on it.

## Proposed contracts

### Entry metadata and token

`ReviewEntry = {path, origPath, status}` is passed **identically** to both token producers. Status cannot be derived from the two sides alone (for example `U` vs `M`).

`token = hex(SHA-256(length-prefixed fields))`, with these fields in order:

1. `"omp-review-v1"`.
2. `status`, `path`, `origPath`.
3. **Base side**, from `git ls-tree -z --full-tree <mergeBase> -- :(literal)<origPath ?? path>`:
   - `absent`: exit 0 with empty output;
   - `blob <mode> <oid>`: modes `100644` and `100755`.
4. **Working-tree side:**
   - `absent`: only on `NotFound`;
   - `file <execBit where the platform has one> <SHA-256 of raw bytes>`.

Both producers keep the existing `paths::resolve` confinement, which also checks ancestors ([paths.rs#L103-L131](../app/src-tauri/src/panes/paths.rs#L103-L131)). They additionally call `symlink_metadata` on the lexical path ([paths.rs#L74](../app/src-tauri/src/panes/paths.rs#L74)) to detect a final-component symlink.

What the token covers:

- Raw bytes cover EOL, BOM, encoding and the final newline.
- The merge-base OID is excluded, so a base advance that leaves this file's blob and bytes unchanged keeps the mark.
- `untracked` is excluded because it does not change merge-base→worktree content.

| Result | When |
|---|---|
| `unavailable: symlink` | Base mode `120000`, or the working-tree path is a symlink |
| `unavailable: submodule` | Base mode `160000`, or a directory in the working tree |
| `unavailable: binary` | NUL sniff ([text.rs#L59](../app/src-tauri/src/panes/text.rs#L59)) |
| `unavailable: tooLarge` | Either side is over 5 MiB, judged by size alone without reading the file |
| `error` | `ls-tree` exits non-zero; I/O error; `outside_root`; or `cat-file` fails for an entry that `ls-tree` listed |

### Responses

```ts
type ReviewEntry = { path: string; origPath: string | null; status: BranchEntry["status"] };
type ReviewIdentity =
  | { kind: "token"; token: string }
  | { kind: "unavailable"; reason: "binary" | "tooLarge" | "symlink" | "submodule" }
  | { kind: "error"; message: string };
// Branch only; Uncommitted omits it (serde skip_serializing_if) and is otherwise unchanged.
type FileDiff = { original: DiffSide; modified: DiffSide; version: string | null; review?: ReviewIdentity };
```

**`git_branch_diff_file(repoRoot, mergeBase, path, origPath, status)`** (signature change):

- `gitApi.branchDiff(repoRoot, mergeBase, entry)` replaces [api.ts#L165-L166](../app/src/panes/api.ts#L165-L166).
- `DiffSource.branch` gains `status`.
- Call sites: [DiffView.tsx#L12-L16](../app/src/panes/changes/DiffView.tsx#L12-L16), [DiffView.tsx#L117](../app/src/panes/changes/DiffView.tsx#L117) and [BranchView.tsx#L207-L215](../app/src/panes/changes/BranchView.tsx#L207-L215).
- `ls-tree` runs first:
  - `absent` → the base side is `Missing`, with no `cat-file`;
  - blob → `cat-file`, and a failure there is a command error, not `Missing`.
- This error split lives in `branch_diff` only; `blob_side` stays unchanged for Uncommitted.
- The working-tree digest is computed over the **same buffer** that is decoded for `modified`, through a `read_file` variant that also returns the digest.
- `DiffView`'s keep-`prev` rule (E2) must also compare `review`.

**`git_branch_review_tokens(repoRoot, mergeBase, entries: ReviewEntry[])`** (new):

- Returns `{entry, identity | {kind:"deferred"}}[]`.
- It shares the token function with the selected-file command.
- It never decodes and never returns text.
- Initial internal limits, to be tuned rather than treated as optimal: 200 entries and 64 MiB read per call, `ls-tree` chunks of 100 paths.

### Review store (`app/src/panes/reviewCore.ts` pure, `review.ts` wiring)

**Context key:** `cwdKey(repoRoot)`, then the branch name (or `detached:<headOid>`), then `base.name`, joined by `"\n"`.

- `repoRoot` is already canonical (E6).
- Different worktrees, branches and base names get separate contexts.
- Switching A→B→A restores A's marks, which are then revalidated.

**Persisted under `omp-desktop:panes:review:v1`:** `{contexts: {[key]: {touched, marks: {[path]: token}}}}`.

- Marks are bounded by the current list (at most 3000), so every listed file can be marked.
- Contexts are bounded by an initial limit of 20 and a serialized size budget, starting at 1 MiB.
- The least recently touched context is evicted first, and the next Branch view says "Older review progress was cleared."
- Marks for unlisted paths are pruned only when the list is complete (not truncated).
- Stored data is paths and opaque tokens only. Tokens are hashes, so a guessed content could be confirmed against one; contents are never stored.

**Validation queue (in memory):** one coalescing queue per context.

- At most one batch is in flight.
- The next batch takes the latest set of triggered marked entries.
- Per-path sequence numbers, together with the context key and `mergeBase`, drop late responses.

### UX

**Mode selector:** an `rp-segmented` radio group ([ChangesTab.tsx#L184](../app/src/panes/changes/ChangesTab.tsx#L184)) stored as `changes.view: "split" | "inline" | "file"`, default `"split"`, applied in both scopes.

- Split: `renderSideBySide:true` with `useInlineViewWhenSpaceIsLimited:false`; narrow widths scroll.
- Inline: `renderSideBySide:false`.
- Use public options only.

**Current file:** a lazy standalone read-only editor.

- It shares the diff's modified model, or owns a model built from `modified.text` when the base side is binary or tooLarge.
- It must switch to the new model, or `null`, **before** `DiffView` disposes old models (E4).
- It shows no decorations and hides no regions, and keeps its own view state.
- Chips show EOL, encoding, and "No final newline" when non-empty text does not end in `\n`.
- A missing modified side shows "Deleted on this branch". Binary or tooLarge shows the existing notice.
- No discard: entering this mode clears `pendingHunk`, and gutter actions exist only in the diff editor.

**Viewed (Branch):** an `aria-pressed` toggle in the diff header, plus a row icon labelled "Viewed".

- Marking hides the code area. The header and mode selector stay, and Prev/Next are disabled.
- Selection is unchanged and nothing advances.
- "Show code" (`aria-expanded`) or a row click reveals the code, **even on the already-selected row**; the mark is kept.
- Unmark reveals the code. "Hide code" collapses without marking.
- `DiffView` stays mounted while hidden, so refetches continue.

**Progress:** "N of M viewed", with optional suffixes "· K checking", "· E couldn't verify" and "· first M of {total}". Only verified marks count toward N. Unavailable rows show their reason, and their toggle is disabled.

## States and transitions

| State | Counts | Shown |
|---|---|---|
| `unmarked` | no | — |
| `checking` (mark exists, validation pending) | no | dimmed check with spinner |
| `viewed` (mark matches the latest accepted token) | yes | check |
| `changed` (token differs; mark deleted, note kept for the session) | no | "Changed since viewed" |
| `verifyError` (mark kept, not trusted) | no | warning with Retry |
| `unavailable` | no | reason |

Mark is enabled only when **all** of these hold:

1. The Branch context is current: no refresh is pending, no `branch.error`, and the request's `mergeBase` and context key match the current ones.
2. The latest `FileDiff` request was accepted and no refetch is pending for that path.
3. `review.kind === "token"` and the entry is not `checking`.
4. The active mode has rendered this snapshot:
   - Split or Inline: the diff `phase === "ready"` for it;
   - Current file: the file editor has this snapshot's model attached. This is independent of diff computation.

| Event | Effect |
|---|---|
| Mark | Stores the displayed token; state becomes `viewed`; code hidden |
| Unmark | Deletes the mark; state becomes `unmarked`; code shown |
| Watcher hit on a marked path | Immediately `checking` |
| `overflow` or `git` event, merge-base change, list-entry metadata change, Refresh, remount or context entry | All listed marks become `checking` |
| Branch refresh error | All marks stay `checking` until a refresh succeeds |
| Validation result | Selected file: from its next `FileDiff`. Others: from the queue. Equal token → `viewed`. Different token or `unavailable` → `changed`, code shown. `error` → `verifyError`. `deferred` → re-queued. |

Work per trigger covers only the selected entry plus triggered marked entries; the full list is never hashed on refresh.

**Residual risk:** a write that produces no watcher event and leaves the list metadata unchanged (for example a tracked file that is also gitignored) is caught only at the next broad trigger. No atomicity against outside writers is claimed.

## Edge cases

| Case | Diff modes | Current file | Viewed |
|---|---|---|---|
| Added (absent confirmed by `ls-tree`) | empty base | full text | yes |
| Deleted (`NotFound` only) | base vs empty | "Deleted on this branch" | yes |
| Renamed | base read from `origPath`; header `orig → path` | text at `path` | yes |
| Symlink or type change on either side | existing content plus a "Symbolic link — target contents" banner | same | unavailable |
| Submodule or nested repository | existing notice; no fetch | — | unavailable |
| Binary or tooLarge base, text modified | notice | modified text | unavailable |
| Binary or tooLarge modified side | notice | notice | unavailable |
| EOL-, encoding- or final-newline-only change | existing "Only line endings changed" | chips | yes |
| Git or I/O error, `outside_root` | error banner; never shown as Added | error | disabled; marks become `verifyError` |
| List truncated | rows beyond 3000 not listed | — | progress says "first M of total" |

## Scenarios

1. **Edit after viewing:** a viewed file is edited. The watcher hit sets `checking`, the token differs, so the file becomes `changed` and expands. Reverting to the exact bytes later leaves it unmarked.
2. **Commit only:** committing a viewed file without changing it keeps the same context and token, so it stays `viewed`.
3. **Base advances:** `origin/main` advances and the merge base moves. Files with unchanged blob and bytes return to `viewed`; others become `changed`.
4. **Context switch:** changing base, branch or worktree selects another context. Marks never cross contexts.
5. **Race or error:**
   - Mark is disabled while a refetch or validation is pending.
   - A stale `mergeBase` response is dropped.
   - A file locked on Windows gives `verifyError`, which is not counted, with Retry.

## Work packages

| WP | Files | Depends on |
|---|---|---|
| **WP1 Token backend:** token function, `ls-tree` absent/error split, digest-returning read, extended selected command, batch command | new `panes/review.rs`; `branch.rs`; `fs.rs`; `build.rs`, `lib.rs`, `capabilities/default.json`; `api.ts` | — |
| **WP2 Review state:** context key, bounded persistence, queue, state machine | new `reviewCore.ts`, `review.ts` | WP1 types |
| **WP3 Renderer:** modes, Current file, view states, hidden code area, discard guard, `changes.view` | `DiffView.tsx`, `store.ts`, `panes.css` | — |
| **WP4 Branch UI:** status passed through, toggle, row icon, progress, row-click reveal, reasons | `BranchView.tsx`, `ChangesTab.tsx` | WP2, WP3 |
| **WP5 Docs** | `docs/right-panel.md` | WP1–WP4 |

WP1 and WP3 can proceed in parallel. One owner integrates `api.ts` and `DiffView.tsx`.

**WP5** updates [right-panel.md](../docs/right-panel.md) in these places:

- the persisted-state table: `omp-desktop:panes:review:v1` and `changes.view`;
- the Branch scope section: Viewed, the token, triggers, residual risk, eviction, and that `missing` now means confirmed absent;
- the diff view section: the three modes and the removal of the automatic inline fallback;
- the Testing section, replacing the stale "no automated tests" line;
- the last-verified commit.

No `protocol.md` change.

## Validation contract

### Rust

Extend the `branch.rs` throwaway fixture and run `cargo test -p omp-desktop --lib panes` in `app/src-tauri`. Cases:

- The selected and batch tokens are equal for the same entry.
- A one-byte edit with size and mtime restored (`File::set_modified`) changes the token.
- A CRLF rearrangement and a BOM-only change each change the token.
- A base advance with unchanged sides keeps the token.
- A status change (`M` vs `U`) changes the token.
- Confirmed-absent and `ls-tree` failure differ (use a well-formed but missing commit ID).
- Symlink and submodule are unavailable, and an escaping intermediate symlink is rejected.
- Renames use `origPath`.
- Nested, Unicode and glob-character literal paths resolve exactly.
- Existing `branch_diff` expectations are updated for `review` and the `cat-file` error.

### Frontend

Add `app/src/panes/reviewCore.test.ts` and run `npm test` plus `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.test.json` in `app`. Cases:

- Context isolation.
- Eviction bounds and the eviction notice.
- Every transition in the table above.
- Mark disabled while computing, pending, on a refresh error or on a stale context.
- Late and cross-context responses dropped.
- `checking` and `verifyError` never counted.
- A row click reveals a hidden, already-selected file; unmark reveals.

### GUI smoke

Follow [development.md#isolated-test-host](../docs/development.md#isolated-test-host) and [#tauri-dev-normal-loop](../docs/development.md#tauri-dev-normal-loop) with a throwaway repository. The test host may index real history and the registry read-only ([AGENTS.md](../AGENTS.md?plain=1#L104-L109)). Do not interact with or modify real sessions, and do not open Settings → Usage limits.

| # | Scope | Check |
|---|---|---|
| G1 | both | All three modes at about 600 px and about 900 px. Split stays two-pane, and the mode survives a refetch, a file switch and a remount. |
| G2 | both | Current file shows full text with no hidden regions, including a binary-base/text-modified file. |
| G3 | Branch | Mark hides the code, the selection holds and nothing advances. A row click reveals the code and Viewed persists. Unavailable rows show their reason. |
| G4 | Branch | Editing a viewed file clears the mark and reveals the code. Switching the base selects a separate context. |
| G5 | Uncommitted for discard; both for Current file | Hunk discard and its conflict banner work as before. Current file shows no discard. |

### Acceptance

- Every Decision bullet holds.
- The WP1 and WP2 tests show no false `viewed`.
- The Uncommitted response is unchanged.
- No file contents in localStorage.
- No full-list hashing on refresh.

**Blocking questions:** none.

## Implementation verification

- **Native:** 83 pane tests passed under Rust 1.90; GUI all-target Clippy passed with warnings denied. The installed default `stable` toolchain could not launch its compiler/formatter, so verification used the repository-supported 1.90 toolchain. Formatting was checked only for changed native files; unrelated formatter churn was removed.
- **Frontend:** all three TypeScript configurations passed; all 131 Node tests passed, including validation-epoch races and truncated-list persistence boundaries.
- **Actual isolated GUI (G1–G5):** exercised in WebView2 with a throwaway Git repository and synthetic previous-session journal, without model calls. All three views were observed at approximately 602 px and 906 px in both scopes. Verified full modified text, read-only enforcement, binary-base/text-modified viewing, unsupported/deleted notices, collapse/reopen without unmarking, edit invalidation, base-context isolation, reload persistence, keyboard mode selection, and a delayed real Branch request keeping Viewed disabled.
- **Discard safety:** an actual gutter discard rejected a concurrently changed file with the conflict banner. Reloading and confirming a fresh hunk then removed local additions while preserving committed content. Current file exposed no discard action.
- **Integration repairs:** runtime smoke found a WebView2 receiver-binding error in the default microtask scheduler; the fixed scheduler subsequently restored saved progress and remounted both scopes successfully. Native regression coverage also caught a Git-for-Windows pathspec exclusion that hid gitlinks; literal bracket-class exclusions corrected the shared lookup.
- **Implementation refinements:** current Git modes identify emulated symlinks; base directories replaced by files count as absent file sides; renderer callbacks carry collision-free validation epochs. Truncated-list off-list marks may exceed the current 3000-row list within the byte budget; byte-pressure eviction is reported rather than silently dropping new marks.
- **Limits:** physical filesystem symlink/ancestor-escape regressions are Unix-only and were not exercised on this Windows workstation. Unreported external writes remain subject to the residual revalidation limitation described in the owning documentation.
