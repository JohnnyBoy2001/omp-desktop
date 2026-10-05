# Known bugs and cleanup items

Found while the documentation was written (docs pass, commit `ad6e38d`) or in later live checks. Each item was checked
against the code; line numbers are as of the commit that added the item. Fix an item → delete it here, update the
matching doc in [`docs/`](../docs/README.md) in the same commit (see [`AGENTS.md`](../AGENTS.md)). Items keep their
original numbers; fixed ones (1–9, 11–14) were removed.

## Summary

| # | Priority | Item | Area |
|---|---|---|---|
| 15 | P1 | With a browser pane open, a hidden window can't be shown and bounds aren't saved | GUI window |
| 10 | P2 | Sessions on a custom `collab.relayUrl` can't be opened (CSP) | GUI CSP |

## P1 — can affect daily use

### 15. With a browser pane open, a hidden window can't be shown and bounds aren't saved
- **Where:** `app/src-tauri/src/window.rs` `show_main` (line 289) and `save_now` (line 229) look the main window up with
  `app.get_webview_window(MAIN)`. In Tauri 2.12.1 that returns `None` once the window holds a webview with another
  label (`Window::is_webview_window`), and browser panes are added to it with `window.add_child`
  (`browser_pane.rs` line 204, label `browser-pane-<paneId>`). Both functions then return without doing anything.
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

### 10. Sessions on a custom `collab.relayUrl` can't be opened
- **Where:** `app/src-tauri/tauri.conf.json` CSP `connect-src` allows only `wss://my.omp.sh` (plus loopback).
- **Impact:** such sessions appear in the list, but the GUI can't join them. Not hit today (all profiles use the default
  relay).
- **Fix direction:** if a custom relay is ever used, derive allowed relays from `collab.relayUrl` or widen the CSP
  deliberately.
- **Docs:** `docs/architecture.md#known-limitations`.
