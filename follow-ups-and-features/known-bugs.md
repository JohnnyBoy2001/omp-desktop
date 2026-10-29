# Known bugs and cleanup items

Found in live checks or code review. Each item was checked against the code; items name functions and files, and the
commit an item was last checked against.
Fix an item → delete it here, update the matching doc in [`docs/`](../docs/README.md) in the same commit
(see [`AGENTS.md`](../AGENTS.md)).

## Summary

| # | Priority | Item | Area |
|---|---|---|---|
| 1 | P1 | With a browser pane open, a hidden window can't be shown and bounds aren't saved | GUI window |
| 2 | P2 | Saved PR-status tab falls back to Changes during lookup | Right panel |
| 3 | P2 | Pane eviction recency is creation order | Browser / PR panes |
| 4 | P2 | PR pane close before adoption is not retried after reconnect | PR panes |
| 5 | P2 | CSP blocks `ws://[::1]` Collab relays that collab-client accepts | GUI / Collab |
| 6 | P3 | VSCodium executable name is inferred, not confirmed | Right panel (Files) |
| 7 | P3 | `pty.moveToTerminal` through an omp launcher script is not smoke-tested | Host PTYs |
| 8 | P3 | Real npm/bun `omp` shims are not tested, only hand-written ones | Host / omp discovery |
| 9 | P3 | A live connection to a custom `collab.relayUrl` relay was not exercised end to end | GUI / Collab |
| 10 | P3 | The bridge's `inactive` warning was not triggered live | Bridge |
| 11 | P2 | TUI `/rename` does not push the new bridge title on omp 18.11.1 | Bridge |
| 12 | P2 | `win-probe.ps1 -Action capture` crops screenshots at display scaling above 100 % | Dev tooling |
| 13 | P1 | Raw OMP repaints the omp live region on new rows at Windows Text size 110% (user report, not reproduced) | Right panel (Raw OMP) |
| 14 | P2 | omp keeps an ask/approval terminal-only after its Collab room is recreated (omp-side) | omp / Collab |
| 15 | P3 | Full updates via the NSIS installer (packaging changes) are not timed or run end to end | Updates |
| 16 | P3 | The preparing banner never shows `prepare.json`'s progress message | GUI / Updates |
| 17 | P2 | Antivirus/endpoint protection intermittently holds an update's exe rename for seconds (1 of 50 applies 10.5 s) | Updates |
| 18 | P2 | omp's Collab relay link to `my.omp.sh` drops every few minutes (cause unverified) | GUI / Collab |

## P1 — can affect daily use

### 1. With a browser pane open, a hidden window can't be shown and bounds aren't saved
- **Where:** `app/src-tauri/src/window.rs` `show_main` and `save_now` look the main window up with
  `app.get_webview_window(MAIN)`. In the locked Tauri (2.12.1 in `Cargo.lock`) that returns `None` once the window
  holds a webview with another label (`Window::is_webview_window`), and browser panes are added to it with
  `window.add_child` (`browser_pane.rs` `open_browser_pane`, label `browser-pane-<paneId>` from `pane_label`). Both
  functions then return without doing anything. Checked against `7175a92`.
  PR-status panes (`kind: "pr"`, label `browser-pane-pr-<…>`) are created by the same `open_browser_pane` →
  `add_child` call, so they trigger it too [INFERENCE: same code path; observed only with a Browser pane]. A PR pane
  stays open (parked) after its tab is hidden, until eviction, a no-PR/detached lookup or session end closes it.
- **Impact:** while any browser pane exists, tray Open and toast clicks (`ui.show` / `ui.openSession` →
  `show_main_window`) and a second launch (`on_second_instance`) do not bring back a GUI hidden to the tray, and window
  bounds are not saved on move/resize, close or quit. Observed in a test GUI on one dev box: with a pane open and the
  window hidden, `show_main_window` returned ok but the window stayed hidden (3 of 3 tries), while
  `plugin:window|show` showed it; without a pane it showed the window. With a pane open a resize did not update
  `window.json`; after closing the pane the next resize did.
- **Fix direction:** look the window up with `app.get_window(MAIN)` in `show_main` and `save_now`, as `main_on_screen`
  already does. `Window` has every method they use (`show`, `unminimize`, `set_focus`, `is_minimized`, `is_visible`,
  `is_maximized`, `outer_position`, `inner_size`).
- **Docs:** `docs/gui.md` (#window-lifecycle Show and Bounds file rows, #known-limitations).

### 13. Raw OMP repaints the omp live region on new rows at Windows Text size 110% (user report, not reproduced)
- **Where:** `app/src/panes/terminal/PtyTerminal.ts` (`@xterm/xterm` 6.0.0 with `@xterm/addon-webgl` 0.19.0, loaded in
  `#loadWebgl`; fit in `#fitNow`, PTY resize in `#queueResize`). Checked against `88959c7`.
- **Impact (user's machine, Text size 110%):** after dragging the right-panel splitter, every frame of omp's live
  region lands on new rows instead of overwriting: stacked copies of the shimmering `Waiting for …` line, several copies
  of the status line, and streaming text re-rendered one row lower per frame (`first no` / `first now th` / …). The user
  reports that scrolling or copying shows a clean buffer. Tab switch, window resize and minimize do not clear it; a pane
  about 40 px wide sometimes does. Never seen at Text size 100%.
- **Not reproduced** on the dev VM (monitor 125 %, Text size 110 %, `devicePixelRatio` 1.375, WebGL renderer active):
  `gpt-4.1` test sessions streaming numbers, prose and a 150–200 s `ping` tool run (spinner + status line), with 100+
  splitter drags between 38 and 176 columns. CDP screenshots of the canvas matched the xterm buffer row for row (no
  ink on rows the buffer has empty), and the buffer had no prefix-duplicated lines. `Emulation.setDeviceMetricsOverride`
  at ratios 1.1–1.925 is not a faithful substitute: the WebGL renderer kept its previous ratio and CDP captures were
  rescaled. Separate observation: after drags to very narrow widths the xterm viewport once stayed at `viewportY 0`
  while `baseY` grew to 2131, so Raw OMP stopped following output until scrolled.
- **Fix direction:** reproduce on the affected machine first. While it is broken, capture `term.cols/rows`, the PTY
  size last sent (`#sentSize`), `buffer.active.viewportY/baseY/cursorY`, the WebGL renderer's `dimensions` and
  `devicePixelRatio`, and the buffer text of the visible rows; then dispose the WebGL addon (DOM renderer) to tell a
  stale-paint renderer fault from rows that really are in the buffer.
- **Docs:** `docs/right-panel.md` (#raw-omp, #limitations).

## P2 — development and edge cases

### 14. omp keeps an ask/approval terminal-only after its Collab room is recreated (omp-side)
- **Where:** omp 18.11.1 (installed `omp/18.11.1`; source `packages/coding-agent/src/collab/host.ts`
  `#handleRoomRecreated`): when omp's relay connection drops and reconnects, the relay recreates the room and omp
  settles every pending guest dialog as `unavailable`; `extension-ui-controller.ts` `#raceCollabDialog` then leaves
  only the local TUI dialog and never re-poses it to guests. Checked against `6cae4d9`.
- **Seen live:** isolated test host, host-spawned omp (Haiku 4.5), ask pending with the GUI showing `AskPanel`. omp
  logged `collab: relay still holds this host's dropped connection; retrying` (attempts 0–5); the registry row went
  `relayConnected` false → true and `inputRequired` true → false; the GUI fell back to the composer while the ask
  stayed open in Raw OMP for 9+ minutes. Such drops recurred every few minutes in that run (item 18).
- **Impact:** the question can only be answered in the terminal. The GUI now shows a notice with **Show terminal**
  (bridge `input`, [gui.md](../docs/gui.md#live-session-pane)); the notice was exercised live with the GUI's Collab
  guest held disconnected, not through a real room recreation.
  Not fixable in this repo: no omp API answers or re-poses a pending ask or approval for an extension.
- **Fix direction:** upstream omp: re-pose still-pending local dialogs to the recreated room instead of settling them.
- **Docs:** `docs/gui.md` (#live-session-pane), `docs/bridge.md` (#state-and-events).

### 18. omp's Collab relay link to `my.omp.sh` drops every few minutes (cause unverified)
- **Where:** omp 18.11.1's Collab host connection to `wss://my.omp.sh` (installed `omp/18.11.1`), not code in this
  repo. GUI side: `app/src/session/runtimeCore.ts` (recovery without rejoin) and `LiveSessionPane.tsx`
  `useDisplayStatus` (banner delay); drops show in `logs\gui.log` as `collab.close` / `registry.relay` lines
  ([gui.md](../docs/gui.md#runtime-log-events)). Checked against `e2d3b5a`.
- **Seen live:**
  - The user's omp logs over 24 h (about 50 omp processes, many sessions at once): 1,468 refused host reconnects.
    omp's socket closes with 1006, then the relay refuses its reconnect with 4009 "room exists" for about 5–90 s, so
    the relay never saw the close. Guests get `room-closed` and 4001 about 16–40 s after the host drop, then 4004
    until the room returns.
  - `npm run watch-relay` runs on 2026-10-29: the throwaway host link dropped with 1006 while none of the four
    control WebSockets (2 Cloudflare, 2 non-Cloudflare) dropped within ±5 s, i.e. class `relay-side`.
  - That machine (an Azure VM, DNS suffix `reddog.microsoft.com`) has a transparent in-path TCP proxy for port 443: a
    TCP connect to any address on 443, even the unroutable TEST-NET `192.0.2.1`, completes in about 4 ms while port
    444 times out, and TLS certificates are genuine (no interception CA). So `relay-side` cannot exclude a middlebox
    that cuts only the relay connection, and the watcher's TCP timings say nothing about the path. **Cause
    unverified:** relay/Cloudflare vs. the in-path port-443 proxy.
  - With the current GUI runtime, a 50-minute live smoke saw 5 natural drops: no `session.link` during an outage, no
    duplicate guests, no banner for a 2.5 s outage, otherwise the banner 3.0 s after `reconnecting` began, cleared
    about 10 ms after `live`.
- **Impact:** for each outage (seconds up to about 1.5 min) the pane is read-only: the composer locks at once, and the
  "Reconnecting" banner shows once the outage passes 3 s. The GUI no longer amplifies a drop: no link fetch while
  omp's relay link is down, no rejoin while the existing guest recovers
  ([gui.md](../docs/gui.md#collab-join-rejoin-and-lru)). A pending ask or approval can become terminal-only (item 14).
- **Residual (GUI, P3):** the reconnect grace (`RECONNECT_GRACE_MS` = 4 s, `runtimeCore.ts` `#syncGrace`) arms when
  the row reports `relayConnected` again, but the old guest socket may only then get 4001 and re-hello. In one smoke
  drop the welcome arrived 0.16 s before the grace would have fired an unnecessary rejoin (an extra `session.link`
  and guest, later cancelled as a redundant recovery join). Fix direction: restart the grace when the current guest's
  socket reopens, or arm it only after the guest's first reconnect following the `relayConnected` flip.
- **Fix direction:** first separate path from relay: run `npm run watch-relay`
  ([development.md](../docs/development.md#relay-watch)) from a network without a transparent port-443 proxy (a TCP
  connect to `192.0.2.1:443` must fail). Report upstream to omp: log the host link's close codes and reasons, and
  have the relay detect a dead host connection instead of holding the room (the 4009 window). In this repo: a local
  relay through omp `collab.relayUrl` (item 9) keeps the Collab path on the machine; or render the session over the
  local bridge instead of a Collab guest.
- **Docs:** `docs/gui.md` (#collab-join-rejoin-and-lru, #live-session-pane, #runtime-log-events, #known-limitations),
  `docs/development.md` (#relay-watch).

### 2. Saved PR-status tab falls back to Changes during lookup
- **Where:** `app/src/panes/RightPanel.tsx` `PanelBody` only adds PR status when `branch.pr?.pr` is known; otherwise
  its available-tab fallback selects `"changes"`. `branch.ts` clears the PR snapshot when the branch/upstream key
  changes. Checked against `7175a92`.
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
  `7175a92`.
- **Impact:** both Browser and PR pools evict by creation order rather than recent use. A just-shown older pane can be
  evicted by opening a third pane of that kind, losing its page; a Browser eviction also releases its OMP target.
- **Fix direction:** update recency when a pane becomes visible, without bumping parked panes or every resize frame.
- **Docs:** `docs/right-panel.md` (#pane-lifecycle, #limitations), `docs/architecture.md` (#known-limitations).

### 4. PR pane close before adoption is not retried after reconnect
- **Where:** `app/src/panes/browser/manager.ts` `closePrPane` starts the manager and waits for adoption if it exists.
  When the host is disconnected, `onSessions` does not start adoption; the close finds no frontend pane and returns.
  Later `adoptExisting` checks live ownership, not PR eligibility. `RightPanel.tsx`'s no-PR close effect depends only
  on `instanceId` and `prGone`, so reconnect/adoption alone does not rerun it. Checked against `7175a92`.
- **Impact:** [INFERENCE: code path, not exercised] after a frontend reload, a no-PR/detached session whose close runs
  before reconnection can retain its surviving native PR pane once it is adopted. It lasts until another close-effect
  trigger/session revisit, same-pool eviction, or session end. Connected cleanup does not require mounting a pane
  tab, and adopted PR panes navigate to the current PR unless their page is that PR or one of its sub-pages.
- **Fix direction:** retain a pending PR-close intent until adoption completes, or reconcile PR eligibility when panes
  are adopted after reconnect.
- **Docs:** `docs/right-panel.md` (#pane-lifecycle, #pr-status, #limitations), `docs/architecture.md` (#known-limitations).

### 5. CSP blocks `ws://[::1]` Collab relays that collab-client accepts
- **Where:** `packages/collab-client/src/link.ts` `normalizeRelayOrigin` allows plain `ws://` for the
  `LOCAL_HOSTNAMES` `localhost`, `127.0.0.1`, `::1` and `[::1]`. The GUI's `connect-src` (`csp` and `devCsp` in
  `app/src-tauri/tauri.conf.json`) lists `ws://127.0.0.1:*` and `ws://localhost:*`, but no `[::1]` source. Checked
  against `7175a92`.
- **Impact:** [INFERENCE: from the CSP, not exercised] joining a session whose `collab.relayUrl` is
  `ws://[::1]:<port>` passes link validation, then the webview refuses the WebSocket connection.
- **Fix direction:** add `ws://[::1]:*` to both `connect-src` lists, or reject `::1` in `normalizeRelayOrigin` so the
  error is explicit.
- **Docs:** `docs/gui.md` (CSP), `docs/architecture.md` (#security-model, #known-limitations).

### 11. TUI `/rename` does not push the new bridge title on omp 18.11.1
- **Where:** `bridge/test/pipe-harness.mjs` `renameMethods` fails the `state push: title = Bridge Harness` check
  with `omp/18.11.1`. The bridge listens through the `onSessionNameChanged` handler in
  `bridge/omp-desktop-bridge.ts` `#observeLiveSession`. Checked against `7175a92`.
- **Impact:** `bridge/test/pipe-harness.mjs --skip-prompts` fails this one check identically at baseline commit
  `b46d640` (2/2 runs) and with the current tree (2/2), so the failure is pre-existing. Typing
  `/rename Bridge Harness` in the TUI submits, but no state push with the new title arrives within 5 s. The bridge's
  own `rename` method path passes.
- **Fix direction:** investigate omp 18.11.1's TUI `/rename` handling. [INFERENCE: unconfirmed] it may no longer fire
  `onSessionNameChanged`, or may no longer set the name from the argument. The bridge was last verified against
  `omp/18.6.1`; confirm the newer contract before changing the bridge or harness.
- **Docs:** `docs/bridge.md` (#lifecycle, #cap-rename, #testing).

### 12. `win-probe.ps1 -Action capture` crops screenshots at display scaling above 100 %
- **Where:** `app/scripts/win-probe.ps1` `capture` sizes its bitmap from `GetWindowRect` (`SpikeWin.Size`) and fills
  it with `PrintWindow(…, PW_RENDERFULLCONTENT)`. The script never declares DPI awareness, so `GetWindowRect` returns
  DPI-virtualized (scaled-down) bounds while `PrintWindow` renders the window at its physical size. `resize` has the
  same logical/physical mix. Checked against `e4e3869`.
- **Impact:** on a monitor scaled above 100 %, the PNG holds only the top-left part of the window. Observed on a
  test GUI: a window the probe reported as `1454x938` was cut off below the session list and to the right of the
  centre pane, and after `-Action resize -Width 960 -Height 620` the capture was still cropped. A DPI-aware capture of
  the same window (`SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)` before `GetWindowRect`) was `1200x775`
  and complete.
- **Fix direction:** call `SetProcessDpiAwarenessContext(-4)` (per-monitor aware v2) in the `Add-Type` block before
  any window call, so `windows`, `capture` and `resize` all use physical pixels.
- **Docs:** `docs/development.md` (Window probe row).

## P3 — implemented but not exercised

These paths are implemented and unit-tested where noted, but nobody has run them against the real thing. Delete an
item once it has been exercised (and fix what that finds).

### 6. VSCodium executable name is inferred, not confirmed
- **Where:** `app/src-tauri/src/panes/vscode.rs` looks for `VSCodium.exe` in the `VSCodium` install folders and in
  the folders above a `codium.cmd` launcher on `PATH`. The folder and the `codium` launcher name come from VSCodium's
  build configuration; the exe name `VSCodium.exe` is inferred from them, not taken from a VSCodium install or its
  docs. The unit test uses the same inferred name. Checked against `7175a92`.
- **Impact:** if the real exe is named differently, VSCodium is not detected: "Open in <editor>" falls through to the
  next editor or fails with `vscode_missing`.
- **Fix direction:** confirm the exe name on a VSCodium install (user and system setup) and adjust `vscode.rs`.
- **Docs:** `docs/right-panel.md` (#open-in-vs-code).

### 7. `pty.moveToTerminal` through an omp launcher script is not smoke-tested
- **Where:** `crates/omp-desktop-host/src/hub.rs` `Hub::move_to_terminal` reopens the journal in a console through
  `crates/omp-pty/src/launch.rs` `omp_command` (a `.cmd`/`.bat` runs through `cmd.exe` with
  `OMP_DESKTOP_LAUNCH_LINE`, a `.ps1` through PowerShell). Checked against `7175a92`.
- **Impact:** unknown: the move has only been exercised with `omp.exe`. A launcher-specific failure would end the
  host-owned session without reopening it in a console.
- **Fix direction:** run a move against an isolated test host whose `ompPath` is a `.cmd` and a `.ps1` launcher.
- **Docs:** `docs/host.md` (launcher scripts, `pty.moveToTerminal`).

### 8. Real npm/bun `omp` shims are not tested, only hand-written ones
- **Where:** `crates/omp-pty/src/launch.rs` (`find_omp`, `omp_command`) and the PID join through
  `PtyManager::find_in_tree`. The tests use hand-written `.cmd`/`.ps1` forwarders. Checked against `7175a92`.
- **Impact:** unknown for the shims npm and bun actually generate (argument forwarding, extra intermediate
  processes, exe shims): a mismatch would break spawning or leave a session unjoined to its PTY.
- **Fix direction:** install omp through npm and through bun and run host smoke `--omp-session` and
  `omp-test-session` with each shim as `ompPath` / `--omp`.
- **Docs:** `docs/host.md` (omp discovery, launcher scripts), `docs/development.md` (#prerequisites).

### 9. A live connection to a custom `collab.relayUrl` relay was not exercised end to end
- **Where:** `app/src-tauri/tauri.conf.json` `connect-src` now allows any `wss:` and `ws://localhost:*`;
  `packages/collab-client/src/link.ts` accepts the session's relay origin. Checked against `7175a92`.
- **Impact:** joining a session on a self-hosted relay is expected to work, but no session on a non-default relay has
  been joined from the GUI.
- **Fix direction:** run an omp session with `collab.relayUrl` set to a local relay (for example the collab-client
  `loopback` setup or a self-hosted relay) and join it from an isolated test GUI.
- **Docs:** `docs/gui.md` (CSP, relay), `docs/architecture.md` (#known-limitations).

### 10. The bridge's `inactive` warning was not triggered live
- **Where:** `bridge/omp-desktop-bridge.ts` logs `inactive: neither OMP_DESKTOP_HOST_FILE nor LOCALAPPDATA is set, so
  host.json cannot be located` once per omp process when no host file path resolves. Checked against `7175a92`.
- **Impact:** the message's appearance in omp's log is unverified; the bridge stays inactive either way.
- **Fix direction:** start a throwaway omp session with the bridge and both variables removed, then check omp's log.
- **Docs:** `docs/bridge.md` (#activation).

### 15. Full updates via the NSIS installer (packaging changes) are not timed or run end to end
- **Where:** `crates/omp-desktop-host/src/apply.rs` `run_installer` (`via: "installer"`), chosen by
  `scripts/update-plan.ps1` when `tauri.release.conf.json`, `nsis/` or an installer-relevant `tauri.conf.json` key
  changed since the installed commit. Checked against `d34a313`.
- **Impact:** the < 5 s apply was measured for GuiOnly and Full via swap only (`scripts/measure-update-speed.ps1`); an
  installer apply also runs NSIS (antivirus scan, Restart Manager, registry writes) and was never run, because a real
  installer targets the real install.
- **Fix direction:** time one installer apply on a disposable Windows user or VM.
- **Docs:** `docs/host.md` (#apply-update), `docs/release-and-install.md` (#prepare-and-apply-stage).

### 16. The preparing banner never shows `prepare.json`'s progress message
- **Where:** `app/src-tauri/src/updates.rs` drops `message` for the `preparing` state, so Settings → Updates shows only
  "Preparing update… (building in the background)". Checked against `aa85f1d`.
- **Impact:** no build-stage progress while a prepare runs; the log path is shown.
- **Fix direction:** pass the message through for `preparing` and show it under the banner.
- **Docs:** `docs/gui.md` (Updates).

### 17. Antivirus/endpoint protection intermittently holds an update's exe rename for seconds
- **Where:** `crates/omp-desktop-host/src/apply.rs` `swap`: the rename of `<dest>.update-new` over the installed exe.
  Checked against `af17088`.
- **Impact:** `scripts/measure-update-speed.ps1` (25 + 25 applies) had 49 under 5 s; one Full apply took 10.5 s, 9 s of
  it in that single rename, and a few others spent 1.2–2.3 s there. Renaming, replacing or deleting executables in the
  install dir showed the same intermittent latency in throwaway experiments (hard-link backup, kill-then-rename and
  rename-while-running all affected); the cause is outside the app (real-time scanning of executable renames).
- **Fix direction:** avoid replacing exe files at apply time altogether, e.g. versioned exe names behind a launcher
  or shortcut, so apply only switches a pointer that is not an executable.
- **Docs:** `docs/development.md` (#measuring-update-speed), `docs/host.md` (#apply-update).
