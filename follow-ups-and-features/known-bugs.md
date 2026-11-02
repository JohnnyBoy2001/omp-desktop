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
| 6 | P3 | VSCodium executable name is inferred, not confirmed | Right panel (Files) |
| 7 | P3 | `pty.moveToTerminal` through an omp launcher script is not smoke-tested | Host PTYs |
| 8 | P3 | Real npm/bun `omp` shims are not tested, only hand-written ones | Host / omp discovery |
| 9 | P3 | A self-hosted `wss://` relay and a host-spawned session on the local relay were not exercised end to end | GUI / Collab |
| 10 | P3 | The bridge's `inactive` warning was not triggered live | Bridge |
| 11 | P2 | TUI `/rename` does not push the new bridge title on omp 18.11.1 or 18.15.0 | Bridge |
| 12 | P2 | `win-probe.ps1 -Action capture` crops screenshots at display scaling above 100 % | Dev tooling |
| 13 | P1 | Raw OMP repaints the omp live region on new rows at Windows Text size 110% (user report, not reproduced) | Right panel (Raw OMP) |
| 14 | P2 | omp keeps an ask/approval terminal-only after its Collab room is recreated (omp-side) | omp / Collab |
| 15 | P3 | Full updates via the NSIS installer (packaging changes) are not timed or run end to end | Updates |
| 16 | P3 | The preparing banner never shows `prepare.json`'s progress message | GUI / Updates |
| 17 | P2 | Antivirus/endpoint protection intermittently holds an update's exe rename for seconds (1 of 50 applies 10.5 s) | Updates |
| 18 | P2 | omp's Collab relay link to `my.omp.sh` drops every few minutes (cause unverified); the GUI is immune only on the local relay | GUI / Collab |
| 19 | P2 | A local process can degrade the local relay's admission (no client authentication) | Host / local relay |
| 20 | P2 | Another process can take port 47862 while OMP Desktop is down | Host / local relay |
| 21 | P3 | `PhoneLinkDialog`'s rotation cancel and Copy re-check have only helper-level tests | GUI / Collab |
| 22 | P3 | `guest-watch` live-time accounting and redaction have no automated test | Dev tooling |
| 23 | P2 | Model hub's role menu extends behind the sidebar in a narrow session pane | GUI / Model hub |
| 24 | P2 | The default cheap test model is rejected by the current Copilot integrator | Dev tooling / omp |
| 25 | P2 | Bridge reconnect occasionally misses the harness's 1.5-second target | Bridge / Dev tooling |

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
  repo. For sessions on the host's [local relay](../docs/host.md#local-collab-relay) that link is the relay's own
  upstream bridge (`crates/omp-relay/src/upstream.rs`). GUI side for sessions still on `my.omp.sh`:
  `app/src/session/runtimeCore.ts` (recovery without rejoin) and `LiveSessionPane.tsx` `useDisplayStatus` (banner
  delay); drops show in `logs\gui.log` as `collab.close` / `registry.relay` lines
  ([gui.md](../docs/gui.md#runtime-log-events)). Checked against `5a6932e`.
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
  - Local relay end to end (2026-11-02, isolated test host + GUI, `omp-test-session --relay-url
    ws://127.0.0.1:<port>`, a `guest-watch` phone guest on the `my.omp.sh` link; archived in
    `.spike-tmp/e2e-relay-logs-2/report.txt`): through two forced upstream drops 122 s apart (`relay drop-upstream`),
    a 5-minute soak and upstream off/on, the desktop pane stayed live with no `collab.close` or `runtime.status`
    lines. The phone got 4001 at each drop and was live again 2.1–2.7 s later. The soak had no natural drops.
- **Impact:** the drops themselves are not fixed; who sees them depends on the session's relay:
  - **Sessions on the local relay** — omp the host launches with its `--config` overlay while the relay runs:
    `pty.spawnOmp` (new and resumed), [upgrade restore](../docs/host.md#upgrade-restore), `pty.moveToTerminal`
    relaunches and [Full-update-gate](../docs/host.md#full-update-gate) console launches
    ([overlay](../docs/host.md#spawning-omp)). The GUI's guest stays on loopback and is not affected. Only the relay's
    upstream drops, so phone and other `my.omp.sh` viewers see an outage until the bridge reconnects: 2.1–2.7 s after
    a forced drop; after a real drop `my.omp.sh` may refuse it with 4009 while it holds the dead socket (about
    16–27 s, retries capped at 5 s, [host.md](../docs/host.md#local-collab-relay)) [INFERENCE: no natural upstream
    drop observed yet].
  - **Sessions not on the local relay** — omp started in a terminal, whose profile has no `collab.relayUrl` until
    `~/.omp` profiles are pointed at `ws://127.0.0.1:47862`
    ([release-and-install.md](../docs/release-and-install.md#omp-config-rollout); that rollout has not been done),
    and every session while the host runs without its relay: unchanged. For each outage (seconds up to about
    1.5 min) the pane is read-only: the composer locks at once, and the "Reconnecting" banner shows once the outage
    passes 3 s. The GUI does not amplify a drop: no link fetch while omp's relay link is down, no rejoin while the
    existing guest recovers ([gui.md](../docs/gui.md#collab-join-rejoin-and-lru)). A pending ask or approval can
    become terminal-only (item 14).
- **Residual (GUI, P3, sessions not on the local relay):** the reconnect grace (`RECONNECT_GRACE_MS` = 4 s,
  `runtimeCore.ts` `#syncGrace`) arms when the row reports `relayConnected` again, but the old guest socket may only
  then get 4001 and re-hello. In one smoke drop the welcome arrived 0.16 s before the grace would have fired an
  unnecessary rejoin (an extra `session.link` and guest, later cancelled as a redundant recovery join). Fix
  direction: restart the grace when the current guest's socket reopens, or arm it only after the guest's first
  reconnect following the `relayConnected` flip.
- **Fix direction:** for the GUI, roll `collab.relayUrl: ws://127.0.0.1:47862` out to the terminal profiles
  ([release-and-install.md](../docs/release-and-install.md#omp-config-rollout); see item 20 first). For the drops,
  first separate path from relay: run `npm run watch-relay`
  ([development.md](../docs/development.md#relay-watch)) from a network without a transparent port-443 proxy (a TCP
  connect to `192.0.2.1:443` must fail). Report upstream to omp: log the host link's close codes and reasons, and
  have the relay detect a dead host connection instead of holding the room (the 4009 window).
- **Docs:** `docs/gui.md` (#collab-join-rejoin-and-lru, #live-session-pane, #runtime-log-events, #known-limitations),
  `docs/host.md` (#local-collab-relay), `docs/architecture.md` (#known-limitations), `docs/release-and-install.md`
  (#omp-config-rollout), `docs/development.md` (#relay-watch).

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

### 11. TUI `/rename` does not push the new bridge title on omp 18.11.1 or 18.15.0
- **Where:** `bridge/test/pipe-harness.mjs` `renameMethods` fails the `state push: title = Bridge Harness` check
  with `omp/18.11.1`. The bridge listens through the `onSessionNameChanged` handler in
  `bridge/omp-desktop-bridge.ts` `#observeLiveSession`. Checked against `7175a92`.
- **Impact:** `bridge/test/pipe-harness.mjs --skip-prompts` fails this one check identically at baseline commit
  `b46d640` (2/2 runs) and with the current tree (2/2), so the failure is pre-existing. Typing
  `/rename Bridge Harness` in the TUI submits, but no state push with the new title arrives within 5 s. The bridge's
  own `rename` method path passes.
- **Observed again:** on 2026-11-02 with `omp/18.15.0`, `node bridge/test/pipe-harness.mjs --skip-prompts --skip-profile`
  failed the same intermediate-title push check while the direct bridge `rename` persistence check passed.
  Checked against `92bd290` plus the model-visibility changes.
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

### 19. A local process can degrade the local relay's admission (no client authentication)
- **Where:** `crates/omp-relay/src/handshake.rs` (`MAX_PENDING` = 64 pending handshakes, the oldest evicted when
  full; `HANDSHAKE_TIMEOUT` 2 s) and `lib.rs` (`MAX_SOCKETS` = 512 established sockets, `MAX_ROOMS` = 256). Any
  loopback client without an `Origin` header is admitted; there is no token
  ([host.md](../docs/host.md#local-collab-relay), Socket and admission). Checked against `5a6932e`.
- **Impact:** [INFERENCE: code review, not exercised] a local process that churns connections faster than omp or the
  GUI finish their upgrades can keep evicting their pending handshakes; one that holds 512 valid room sockets (hosts
  of made-up rooms, or guests) gets every later upgrade, omp's and the GUI's included, refused with 503 `relay busy`
  until it lets go. It cannot read sessions (frames are sealed end to end).
- **Fix direction:** admit only clients that present a per-host secret, e.g. one the overlays put into
  `collab.relayUrl` and the GUI reads from `host.json`; first check that omp keeps a path or query in
  `collab.relayUrl` when it appends `/r/<roomId>?role=…`.
- **Docs:** `docs/host.md` (#local-collab-relay), `docs/architecture.md` (#security-model).

### 20. Another process can take port 47862 while OMP Desktop is down
- **Where:** `crates/omp-desktop-host/src/main.rs` `bind_relay` (`DEFAULT_RELAY_PORT` = 47862, fixed so terminal
  profiles can name it). Described in [architecture.md](../docs/architecture.md#known-limitations) ("Local relay
  needs port 47862") and the [security model](../docs/architecture.md#security-model)'s Local Collab relay row.
  Checked against `5a6932e`.
- **Impact:** see those sections: terminal profiles pointed at the relay (and the GUI joining their sessions) would
  talk to whatever holds the port; content stays end-to-end encrypted. Host-spawned sessions are not affected. No
  profile points at the port yet (item 18).
- **Fix direction:** omp would need a way to authenticate the relay. Until then, point profiles at it only where
  OMP Desktop runs at login ([release-and-install.md](../docs/release-and-install.md#omp-config-rollout)).
- **Docs:** `docs/architecture.md` (#security-model, #known-limitations).

### 23. Model hub's role menu extends behind the sidebar in a narrow session pane
- **Where:** `app/src/session/model-hub.css` `.sv-mh-rolemenu` is 660 px wide and right-aligned to the role-pill anchor.
  Checked against `92bd290` plus the model-visibility changes.
- **Seen live:** browser-mode GUI at a 1440 × 1000 viewport with the right panel open; the menu's left edge was
  −197.8 px, and the sidebar intercepted clicks on the default-role option. Home then Enter still selected it.
- **Fix direction:** clamp the menu to the visible session pane or viewport rather than the pill's right edge.

### 24. The default cheap test model is rejected by the current Copilot integrator
- **Where:** `crates/omp-desktop-host/src/hub.rs` test-launch defaults and `bridge/test/session-kit.mjs` use
  `github-copilot/gpt-5-mini`. Checked against `92bd290` plus the model-visibility changes.
- **Seen live:** on 2026-11-02 with `omp/18.15.0`, a throwaway prompt returned HTTP 400: the requested model is not
  available for integrator `copilot-developer-cli`. Catalog reads, skill discovery and direct tool execution worked.
- **Fix direction:** verify an available inexpensive test model or the upstream integration contract before changing
  the default; do not infer availability or price from generation numbers. No credential/config changes were made.

### 25. Bridge reconnect occasionally misses the harness's 1.5-second target
- **Where:** `bridge/test/pipe-harness.mjs` restart-cycle check. Checked against `92bd290` plus the model-visibility changes.
- **Seen live:** on 2026-11-02 with `omp/18.15.0`, three authenticated reconnects completed in 7661, 117 and 119 ms;
  the first missed the 1500 ms assertion. Every cycle authenticated successfully, and the real host e2e run passed
  all 27 checks. Cause unverified; no timeout was loosened and no reconnect behavior was changed.
- **Fix direction:** trace the slow cycle's watcher, retry and pipe-connect timing before changing production code.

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

### 9. A self-hosted `wss://` relay and a host-spawned session on the local relay were not exercised end to end
- **Where:** `app/src-tauri/tauri.conf.json` `connect-src` (any `wss:`, `ws://127.0.0.1:*`, `ws://localhost:*`);
  `packages/collab-client/src/link.ts` accepts the session's relay origin; `crates/omp-desktop-host/src/main.rs`
  `omp_overlay` adds `collab.relayUrl` for host-launched omp (only its text is unit-tested,
  `overlays_name_the_relay_only_when_it_runs`). Checked against `5a6932e`.
- **Exercised:** a session on a custom `ws://127.0.0.1` relay (the test host's local relay, via `omp-test-session
  --relay-url`) joined from an isolated test GUI and stayed live through upstream drops (item 18;
  `.spike-tmp/e2e-relay-logs-2/report.txt`).
- **Impact:** joining a session on a self-hosted TLS relay (`wss://`, not `my.omp.sh`) is expected to work but was
  never done from the GUI. A session the GUI starts (overlay with `collab.relayUrl`) was not run on the relay end to
  end.
- **Fix direction:** on an isolated test host, start a session from the GUI and check it joins over the loopback
  link; join a session whose `collab.relayUrl` is a self-hosted `wss://` relay.
- **Docs:** `docs/gui.md` (CSP, relay), `docs/host.md` (#spawning-omp, #local-collab-relay),
  `docs/architecture.md` (#known-limitations).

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

### 21. `PhoneLinkDialog`'s rotation cancel and Copy re-check have only helper-level tests
- **Where:** `app/src/shell/PhoneLinkDialog.tsx`: the `session.link` effect (keyed by `identityKey`; a rotation,
  access change or close cancels it and drops the old link) and `copy` (re-checks `linkIsCurrent` against
  `liveIdentity` at click time). `phoneLinkView.test.ts` tests only the helpers (`linkIsCurrent`, `phoneLinkView`);
  the app has no DOM test setup. Checked against `5a6932e`.
- **Impact:** a regression that shows or copies a link for a previous room would not fail `npm test`. The live E2E
  copied a view link without a rotation during the dialog.
- **Fix direction:** add a DOM test environment and cover a rotation while `session.link` is pending and between
  render and Copy.
- **Docs:** `docs/gui.md` (#open-on-phone).

### 22. `guest-watch` live-time accounting and redaction have no automated test
- **Where:** `packages/collab-client/scripts/guest-watch.ts`: the `liveSince`/`liveMs` accounting in the `onChange`
  handler (summarized by `stop`) and `scrub`, which replaces the link, key, write token, combined secret and room id,
  then any 32+ character base64url run. No collab-client test covers the script. Checked against `5a6932e`.
- **Impact:** only the E2E runs checked them: their phone logs had no link, key or room-id matches; live-time totals
  were not compared with the logged phases.
- **Fix direction:** move the accounting and `scrub` into importable functions and unit-test them (a phase sequence
  with reconnects; a control link's key, write token and combined secret).
- **Docs:** `docs/development.md` (#guest-watch).
