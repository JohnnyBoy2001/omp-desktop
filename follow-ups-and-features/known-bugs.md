# Known bugs and cleanup items

Found in live checks or code review. Each item was checked against the code; line numbers are as of the commit that
added the item. Fix an item → delete it here, update the matching doc in [`docs/`](../docs/README.md) in the same commit
(see [`AGENTS.md`](../AGENTS.md)).

## Summary

| # | Priority | Item | Area |
|---|---|---|---|
| 1 | P1 | With a browser pane open, a hidden window can't be shown and bounds aren't saved | GUI window |
| 2 | P2 | Saved PR-status tab falls back to Changes during lookup | Right panel |
| 3 | P2 | Pane eviction recency is creation order | Browser / PR panes |
| 4 | P2 | PR pane close before adoption is not retried after reconnect | PR panes |

## P1 — can affect daily use

### 1. With a browser pane open, a hidden window can't be shown and bounds aren't saved
- **Where:** `app/src-tauri/src/window.rs` `show_main` (line 289) and `save_now` (line 229) look the main window up with
  `app.get_webview_window(MAIN)`. In Tauri 2.12.1 that returns `None` once the window holds a webview with another
  label (`Window::is_webview_window`), and browser panes are added to it with `window.add_child`
  (`browser_pane.rs` line 204, label `browser-pane-<paneId>`). Both functions then return without doing anything.
  PR-status panes (`kind: "pr"`, label `browser-pane-pr-<…>`) are created by the same `open_browser_pane` →
  `add_child` call, so they trigger it too [INFERENCE: same code path; observed only with a Browser pane]. A PR pane
  stays open (parked) after its tab is hidden, until eviction, a no-PR/detached lookup or session end closes it.
- **Impact:** while any browser pane exists, tray Open and toast clicks (`ui.show` / `ui.openSession` →
  `show_main_window`) and a second launch (`on_second_instance`) do not bring back a GUI hidden to the tray, and window
  bounds are not saved on move/resize, close or quit. Observed 2026-10-05 in a test GUI: with a pane open and the window
  hidden, `show_main_window` returned ok but the window stayed hidden (3 of 3 tries), while `plugin:window|show` showed
  it; without a pane it showed the window. With a pane open a resize did not update `window.json`; after closing the
  pane the next resize did.
- **Fix direction:** look the window up with `app.get_window(MAIN)` in `show_main` and `save_now`, as `main_on_screen`
  already does. `Window` has every method they use (`show`, `unminimize`, `set_focus`, `is_minimized`, `is_visible`,
  `is_maximized`, `outer_position`, `inner_size`).
- **Docs:** `docs/gui.md` (#window-lifecycle Show and Bounds file rows, #known-limitations).

## P2 — development and edge cases

### 2. Saved PR-status tab falls back to Changes during lookup
- **Where:** `app/src/panes/RightPanel.tsx` `PanelBody` only adds PR status when `branch.pr?.pr` is known; otherwise
  its available-tab fallback selects `"changes"`. `branch.ts` clears the PR snapshot when the branch/upstream key
  changes. Checked against `ba00017` and the PR-status changes.
- **Impact:** a persisted `"pr"` selection briefly shows Changes after startup or a branch switch while PR lookup is
  pending. This mounts Changes and computes its diff (including the branch diff for an unset/Branch scope), despite
  the status-only PR lookup not needing it. Changes remains mounted after PR status becomes available again.
- **Fix direction:** distinguish pending PR eligibility from confirmed absence, preserving a saved PR-status selection
  with a lookup-pending view instead of mounting Changes.
- **Docs:** `docs/right-panel.md` (#tabs, #pr-status, #limitations).

### 3. Pane eviction recency is creation order
- **Where:** `app/src/panes/browser/manager.ts` `evictFor` sorts each kind's pool by `lastUsed`; `openPane` initializes
  it on creation (adoption uses `0`). Showing an existing pane through `PaneSlot.tsx` calls `placePane`, which never
  updates recency. The existing-pane timestamp update in `openPane` is not the normal show path. Checked against
  `ba00017` and the PR-status changes.
- **Impact:** both Browser and PR pools evict by creation order rather than recent use. A just-shown older pane can be
  evicted by opening a third pane of that kind, losing its page; a Browser eviction also releases its OMP target.
- **Fix direction:** update recency when a pane becomes visible, without bumping parked panes or every resize frame.
- **Docs:** `docs/right-panel.md` (#pane-lifecycle, #limitations), `docs/architecture.md` (#known-limitations).

### 4. PR pane close before adoption is not retried after reconnect
- **Where:** `app/src/panes/browser/manager.ts` `closePrPane` starts the manager and waits for adoption if it exists.
  When the host is disconnected, `onSessions` does not start adoption; the close finds no frontend pane and returns.
  Later `adoptExisting` checks live ownership, not PR eligibility. `RightPanel.tsx`'s no-PR close effect depends only
  on `instanceId` and `prGone`, so reconnect/adoption alone does not rerun it. Checked against `ba00017` and the
  PR-status changes.
- **Impact:** [INFERENCE: code path, not exercised] after a frontend reload, a no-PR/detached session whose close runs
  before reconnection can retain its surviving native PR pane once it is adopted. It lasts until another close-effect
  trigger/session revisit, same-pool eviction, or session end. Connected cleanup does not require mounting a pane
  tab, and adopted PR panes navigate to the current PR unless their page is that PR or one of its sub-pages.
- **Fix direction:** retain a pending PR-close intent until adoption completes, or reconcile PR eligibility when panes
  are adopted after reconnect.
- **Docs:** `docs/right-panel.md` (#pane-lifecycle, #pr-status, #limitations), `docs/architecture.md` (#known-limitations).
