# Known bugs and cleanup items

Found while the documentation was written (docs pass, commit `ad6e38d`). Each item was checked against the code; line
numbers are as of that commit. Fix an item → delete it here, update the matching doc in [`docs/`](../docs/README.md) in the
same commit (see [`AGENTS.md`](../AGENTS.md)).

## Summary

| # | Priority | Item | Area |
|---|---|---|---|
| 1 | P1 | Failed host requests are re-sent after a reconnect | GUI host client |
| 2 | P1 | Sending a slash command drops the selected snippets | Session composer |
| 3 | P1 | A test GUI deletes the real app's browser-pane profiles | Browser panes |
| 4 | P1 | Test hosts take over toast-click registration | Host integration |
| 5 | P1 | Compacts longer than 60 s show as a timeout in the GUI | GUI host client |
| 6 | P1 | Toast-click handler reads any `.json` path, including network paths | Host activation |
| 7 | P2 | Building GUI + host in one cargo command gives a host that won't start (`0xC0000139`) | Build |
| 8 | P2 | `host-e2e.mjs` runs a host that lists the user's real sessions | Bridge tests |
| 9 | P2 | Test GUIs write `window-<suffix>.json` into the real data dir | GUI window state |
| 10 | P2 | Sessions on a custom `collab.relayUrl` can't be opened (CSP) | GUI CSP |
| 11 | P3 | Dead code and unused dependency | Several |
| 12 | P3 | TypeScript types out of date with what the host/bridge send | GUI types |
| 13 | P3 | Contradictory comments in `pipe-harness.mjs` | Bridge tests |
| 14 | — | Unverified: host relaunch while the window is hidden to the tray | GUI host bootstrap |

## P1 — can affect daily use

### 1. Failed host requests are re-sent after a reconnect
- **Where:** `app/src/host/client.ts` — requests made while disconnected go to `#outbox` (line 124) and are flushed on
  connect (lines 214–216). When the call is rejected (`disconnected`, or the 60 s timeout), its frame stays in `#outbox`.
- **Impact:** the UI reports a failure, but the request still runs once the host is back — e.g. a "failed" New Session
  (`pty.spawnOmp`) can spawn a session later; a "failed" prompt can be delivered later.
- **Fix direction:** remove the frame from `#outbox` when its promise rejects (key outbox entries by request id).
- **Docs:** `docs/gui.md` (Host client, Known limitations).

### 2. Sending a slash command drops the selected snippets
- **Where:** `app/src/session/LiveSessionPane.tsx` `send` — `setDraft(EMPTY_DRAFT)` (line 179) clears text, images and
  snippets before the slash-command branch (line 181), which never applies snippets.
- **Impact:** snippets picked with Alt+S are silently lost when the next send is a `/command`.
- **Fix direction:** on the command path, clear only the text and keep `draft.snippets` for the next prompt (including in
  `restore`).
- **Docs:** `docs/gui.md` (Composer), `docs/bridge.md#snippets` if behavior text changes.

### 3. A test GUI deletes the real app's browser-pane profiles
- **Where:** `app/src-tauri/src/browser_pane.rs` `prune_browser_profiles` (line 390) deletes every profile folder under
  `%LOCALAPPDATA%\OmpDesktop\browser` not in the caller's keep-list; the profile root has no per-instance folder, and the
  frontend prunes once per GUI process: `adoptExisting` in `app/src/panes/browser/manager.ts` (line 149) runs the first
  time the browser-pane manager starts (Browser tab mounted) after the session list loads.
- **Impact:** a test GUI (`OMP_DESKTOP_INSTANCE=…`) that opens its Browser tab wipes the real app's embedded-browser
  profiles — cookies and logins inside the Browser tab. Test GUIs that exercised the Browser tab ran on 2026-10-05.
- **Fix direction:** per-instance profile root (e.g. `browser\<instance>\…` or under the test host's data dir) and prune
  only inside the caller's own root.
- **Docs:** `docs/right-panel.md` (#pane-lifecycle, #testing, #limitations), `docs/development.md`.

### 4. Test hosts take over toast-click registration
- **Where:** `crates/omp-desktop-host/src/integration.rs` `register_toast_app` (line 35) runs on every host start, test
  hosts included, re-pointing `HKCU\Software\Classes\AppUserModelId\OmpDesktop.Host` and the `omp-desktop-host:` protocol
  handler at the running exe.
- **Impact:** after a test host runs, clicking a real toast launches the test/dev exe until the real host restarts
  (the 2026-10-05 upgrade restarted it, so the installed app is currently correct).
- **Fix direction:** skip registration in test mode (`OMP_DESKTOP_HOST_FILE` set / `--test-only-own` / `--test-spawn-dir`).
- **Docs:** `docs/host.md` (#toasts, #gui-activation), `docs/development.md`.

### 5. Compacts longer than 60 s show as a timeout in the GUI
- **Where:** `app/src/host/client.ts` `DEFAULT_TIMEOUT_MS = 60_000` (line 11) applies to `bridge.call`; the host allows
  `compact` 300 s (`crates/omp-desktop-host/src/ws.rs` line 491).
- **Impact:** a long compact reports "timeout" in the GUI even though it completes.
- **Fix direction:** pass a per-call `timeoutMs` ≥ the host deadline for `compact` (and keep the two values in one place).
- **Docs:** `docs/protocol.md` (bridge-call timeouts), `docs/gui.md`.

### 6. Toast-click handler reads any `.json` path, including network paths
- **Where:** `crates/omp-desktop-host/src/activation.rs` `parse_uri` accepts `hostFile=<path>` for any path ending in
  `.json` (line 42); the activation process then reads that file. Only test hosts put `hostFile` in toast URIs
  (`hub.rs` line 713).
- **Impact:** any page or app that can open an `omp-desktop-host:` URI can make the handler read an arbitrary local or UNC
  (`\\server\share\x.json`) path; a UNC read can make Windows authenticate to that server [INFERENCE: not exercised].
- **Fix direction:** reject UNC/device paths; require an absolute local path named `host.json`; or drop `hostFile` from the
  URI and resolve test hosts another way.
- **Docs:** `docs/host.md#gui-activation`, `docs/architecture.md#security-model`.

## P2 — development and edge cases

### 7. GUI + host built in one cargo command → host fails with `0xC0000139`
- **Where:** workspace build, e.g. `cargo build -p omp-desktop -p omp-desktop-host`. Building each package in its own
  invocation works (that's what `scripts/build-release.ps1` does).
- **Impact:** dev trap — a host built alongside the GUI exits immediately (`STATUS_ENTRYPOINT_NOT_FOUND`). Cause not
  confirmed; likely Cargo feature unification pulling a Windows API (e.g. Common Controls v6) into the host without a
  matching manifest.
- **Fix direction:** reproduce, confirm the missing entry point, then embed the needed manifest in the host
  (`crates/omp-desktop-host/build.rs`) or stop the feature leak; check whether `cargo test --workspace` is also affected.
- **Docs:** `docs/development.md#build-quirks`, `AGENTS.md`.

### 8. `host-e2e.mjs` runs a host that lists the user's real sessions
- **Where:** `bridge/test/host-e2e.mjs` line 58 starts the real host with `--headless --test-spawn-dir` but without
  `--test-only-own`.
- **Impact:** the test host lists (read-only) every live session on the machine; a future test step could act on them.
- **Fix direction:** add `--test-only-own` (and any other test-isolation flags).
- **Docs:** `docs/bridge.md#testing`, `docs/development.md#test-tools`.

### 9. Test GUIs write `window-<suffix>.json` into the real data dir
- **Where:** `app/src-tauri/src/window.rs` — window bounds for `OMP_DESKTOP_INSTANCE=<suffix>` go to
  `%LOCALAPPDATA%\OmpDesktop\window-<suffix>.json`.
- **Impact:** leftover files in the real data dir after testing (harmless, but breaks test isolation).
- **Fix direction:** store test-instance window state next to the test host file.
- **Docs:** `docs/gui.md#window-lifecycle`, `docs/architecture.md#runtime-locations`.

### 10. Sessions on a custom `collab.relayUrl` can't be opened
- **Where:** `app/src-tauri/tauri.conf.json` CSP `connect-src` allows only `wss://my.omp.sh` (plus loopback).
- **Impact:** such sessions appear in the list, but the GUI can't join them. Not hit today (all profiles use the default
  relay).
- **Fix direction:** if a custom relay is ever used, derive allowed relays from `collab.relayUrl` or widen the CSP
  deliberately.
- **Docs:** `docs/architecture.md#known-limitations`.

## P3 — cleanup

### 11. Dead code and unused dependency
- `set_browser_pane_visible` — command in `app/src-tauri/src/browser_pane.rs` (line 265), registered in `lib.rs`
  (line 108) and permitted in `capabilities/default.json`, never called (panes are parked off-screen instead).
- `onBridgeEvent` — `app/src/session/bridge.ts` (line 139), no consumers.
- `[data-keyscope="native"]` — selector in `app/src/state/keys.ts` (line 232); no element sets it.
- `CostTracker.moduleError` getter — `bridge/omp-desktop-bridge.ts` (line 352), never read.
- `OMP_DESKTOP_BRIDGE_PIPE` — still stripped from spawned omp env in `crates/omp-desktop-host/src/hub.rs` (line 417);
  the variable was removed from the bridge.
- `@monaco-editor/react` — listed in `app/package.json`, never imported.

### 12. TypeScript types out of date
- `app/src/host/types.ts` `BridgeState`: `bridge.editor` is a boolean (typed string); `agentDir`, `bridge.pipe`,
  `thinking.effective`, `thinking.configured`, `model.name` can be `null`. Bridge `cost` payload also sends
  `unknownCount`, `sinceClear`, `source`; `ask`/`approval` also carry `toolCallId`, `agentId`, optional `reason`.
- `HostInfo.ompPath` / `bridgePath` are `null` when not found (typed string).
- `app/src/panes/api.ts` `BranchEntry.status` allows `C` and `X`, which the Rust side never produces (diff uses `-M`,
  not `-C`).
- **Docs:** `docs/protocol.md` already documents the real shapes; fix the types to match.

### 13. Contradictory comments in `pipe-harness.mjs`
- `bridge/test/pipe-harness.mjs` — two comments disagree on whether compaction calls a model. Align them with the code.

## Unverified

### 14. Host relaunch while the window is hidden to the tray
- **Where:** `app/src/host/client.ts` launches a missing host only when `document.visibilityState === "visible"`; per the
  unread-dot QA, WebView2 stays `visible` while the window is hidden to the tray.
- **Open question:** whether a hidden GUI relaunches a host that was quit from the tray. Needs a live check.
