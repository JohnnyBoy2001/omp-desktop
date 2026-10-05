# Host: omp-desktop-host and its crates

`omp-desktop-host.exe` is the per-user background process behind OMP Desktop. It discovers live omp sessions (Collab
registry), authenticates the `omp-desktop-bridge` extension inside each omp over a named pipe, owns ConPTY sessions
(GUI-started omp TUIs and shell tabs), indexes previous sessions, raises Windows toasts, tracks unread state, and
serves all of it to GUI windows over a local WebSocket. This document explains how the host works and where to change
it; message shapes are in [protocol.md](protocol.md), the system overview in [architecture.md](architecture.md).

**Source of truth**

| Path | Contents |
|---|---|
| `crates/omp-desktop-host/src/` | The host binary (module map in [Crates](#crates)) |
| `crates/omp-registry/src/` | Read-only Collab registry client and poller |
| `crates/omp-history/src/` | Previous-session index and transcript reader |
| `crates/omp-pty/src/` | ConPTY manager, scrollback, terminal-query responder, TUI environment |
| `crates/omp-desktop-host/build.rs`, `assets/` | Exe icon/version resource and Common-Controls v6 manifest ([development.md](development.md#build-quirks)); embedded tray (32 px) and toast (128 px) PNGs |
| `crates/omp-desktop-host/smoke/host-smoke.mjs` | Live smoke test against an isolated host |

Last verified against commit `ba00017`.

## Crates

| Crate | Kind | Role | Key items |
|---|---|---|---|
| `omp-desktop-host` | bin | The host process | `Hub` (`hub.rs`) |
| `omp-registry` | lib | Watches `~/.omp/run/collab-hosts`, polls each endpoint's `snapshot`, requests `link`s | `Registry`, `RegistryOptions`, `LiveHost`, `Snapshot`, `LinkError` |
| `omp-history` | lib | Indexes `*.jsonl` journals of every profile; reads a journal's active branch | `HistoryIndex`, `PreviousSession`, `read_transcript`, `Transcript` |
| `omp-pty` | lib | Host-owned ConPTYs with scrollback and detachable subscribers | `PtyManager`, `PtySpec`, `PtyEvent`, `omp_tui_env`, `TermQuery` |
| `omp-devtools` | bin | Developer tool `omp-test-session` (not used by the host) | see [development.md](development.md#test-tools) |

Host modules (`crates/omp-desktop-host/src/`):

| Module | Responsibility |
|---|---|
| `main.rs` | Entry point: argument handling, logging, startup, `host.json`, overlays, first-run autostart, shutdown |
| `config.rs` | CLI parsing (`Args`, `USAGE`), data-dir resolution (`Paths`), path search helpers |
| `hub.rs` | Shared state (`Hub`): event fan-out, session merger, omp/shell spawning, bridge routing, toasts, GUI activation |
| `ws.rs` | WebSocket server: handshake, request dispatch, PTY attach/forwarding, binary frames |
| `bridge.rs` | Bridge pipe server: handshake, `Bridges` registry, `bridge.call` correlation |
| `sessions.rs` | `LiveSession` wire type; `merge` and `retain_own` |
| `ptys.rs` | `PtyHost`: records/attachments on top of `omp_pty::PtyManager`; `PtyInfo` wire type |
| `unread.rs` | Unread marks, `ui.viewing` state, `unread.json` |
| `settings.rs` | `settings.json` load/store, toast prefs, path settings |
| `toast.rs` | WinRT toast thread and toast XML |
| `tray.rs` | Tray icon, menu and the main-thread Win32 message loop |
| `activation.rs` | Second-process entry points: `--activate`, `--open` forwarding, `--quit` |
| `integration.rs` | HKCU integration: login autostart, toast AUMID, `omp-desktop-host:` protocol handler |
| `secrets.rs` | Random secrets, HMAC, constant-time compare, atomic and private file writes |
| `win.rs` | Win32 helpers: instance mutex, user-only security descriptor, registry values, detached spawn |

## Lifecycle

```mermaid
flowchart TD
  A["parse args + resolve data dir<br/>exit 2 on error"] --> Q{"--quit?"}
  Q -- yes --> QQ["connect to running host, host.quit,<br/>wait up to 10 s for its pid, no logging"]
  Q -- no --> L["init logging"]
  L --> ACT{"--activate URI?"}
  ACT -- yes --> AA["forward host.activate or launch GUI, exit"]
  ACT -- no --> M{"instance mutex free?"}
  M -- no --> MO["--open: forward host.activate, exit 0"]
  M -- yes --> S1["create data dir, overlays;<br/>real host only: toast icon, register AUMID +<br/>protocol handler, first-run autostart"]
  S1 --> S2["load settings, generate token / pipe / secret"]
  S2 --> S3["bind WS 127.0.0.1:0, first bridge pipe instance,<br/>start registry poller + toast thread, Hub::new"]
  S3 --> S4["spawn merger, WS server, bridge server, write host.json"]
  S4 --> RUN{"--headless?"}
  RUN -- no --> T[tray message loop on main thread]
  RUN -- yes --> H[wait for shutdown<br/>Ctrl+C, console close, stdin quit]
  T --> SD[shutdown]
  H --> SD
  SD --> SD2[kill all PTYs, delete host.json if ours,<br/>drain WebSockets up to 1 s, runtime stop up to 2 s]
```

- Startup order matters: `host.json` is written only after the WebSocket listener and the first bridge pipe exist,
  so any reader of a fresh `host.json` can connect (`main.rs` `start`).
- Threads: main thread = Win32 message loop (tray) or idle wait (headless); Tokio multi-thread runtime with 2 workers
  and up to 16 blocking threads; one WinRT toast thread; two threads per PTY (`pty-<id>-wait`, `pty-<id>-read`); a
  stdin thread in headless mode; history refresh fans out to at most 16 scoped threads.
- Shutdown triggers: tray Quit, `host.quit` ([protocol](protocol.md#host-quit)), Ctrl+C, console close, a `quit` line on
  stdin (headless). All set `Hub::shutdown`; tray Quit and `host.quit` additionally set `quit_gui`, so each GUI
  connection receives [`ui.quit`](protocol.md#event-ui-quit) before it is closed.
- Shutdown kills every host-owned PTY (`PtyHost::kill_all`); their job objects (`KILL_ON_JOB_CLOSE`) would kill them on
  a crash too. **Any host stop, restart or upgrade ends all GUI-started omp sessions.**
- Exit codes: `2` bad arguments or data-dir path; `1` host failure, single-instance check failure, failed
  activation, failed `--quit`; `0` otherwise, including "another host already runs" and `--quit` with no host running.
- Release binaries use the Windows GUI subsystem (`#![windows_subsystem = "windows"]` in non-debug builds): no
  console window; stdio works only when the parent passes pipes (as `host-smoke.mjs` does with a debug build).

## Single instance

`win.rs` `InstanceLock` creates a named mutex; if it already exists, another host serves this data dir.

| Mode | Mutex name |
|---|---|
| Real host | `Local\OmpDesktopHost` (one per user session) |
| `OMP_DESKTOP_HOST_FILE` set | `Local\OmpDesktopHost-<FNV-1a 64-bit hex of the lowercased host.json path>` |

A second instance logs "another host is running for this data dir"; with `--open` it forwards `host.activate`
(no instance id) to the running host over the WebSocket (`client=activation`), then exits 0. Test hosts therefore run
next to the real host, one per `host.json` path.

## Tray and autostart

`tray.rs` runs on the main thread: a `tray-icon` icon (tooltip "OMP Desktop", embedded `assets/icon-32.png`) and a
`GetMessageW` loop that blocks with zero CPU. Menu callbacks post `WM_APP+1` thread messages back to that loop.

| Input | Action |
|---|---|
| Left click (button up) or "Open OMP Desktop" | `Hub::activate(None)` ([GUI activation](#gui-activation)) |
| "Start at login" (checkbox) | Toggle the HKCU Run value; disabled for test hosts |
| "Quit" | `request_gui_quit`, leave the loop → shutdown |

If the tray cannot be created the host logs the error and continues headless until a console signal.

Windows integration written to HKCU (`integration.rs`):

| Key / value | Data | Written when |
|---|---|---|
| `Software\Microsoft\Windows\CurrentVersion\Run` → `OmpDesktopHost` | `"<host exe>" --background` | First run of the real host (no `autostartInitialized` in [`host-state.json`](protocol.md#host-state-json)); tray toggle adds/deletes it |
| `Software\Classes\AppUserModelId\OmpDesktop.Host` | `DisplayName` "OMP Desktop", `IconUri` `<data dir>\omp-desktop.png`, `IconBackgroundColor` `FF1F2328` | Every start of the real host (not in test mode) |
| `Software\Classes\omp-desktop-host` | `URL:OMP Desktop Host`, `URL Protocol`, `DefaultIcon` `"<exe>",0`, `shell\open\command` `"<exe>" --activate "%1"` | Every start of the real host (not in test mode) |

`main.rs` `run_host` writes `omp-desktop.png` and calls `register_toast_app` only when `OMP_DESKTOP_HOST_FILE` is
unset. A test host's toasts still use the AUMID; their clicks run the exe the real host registered
([GUI activation](#gui-activation)). A host started without the override is a real host even from a dev build, so it
re-points the AUMID icon and the protocol handler at its own exe and data dir until the installed host starts again.
Uninstall cleanup of these keys is described in
[release-and-install.md](release-and-install.md#install-upgrade-uninstall).

## Data directory

`config.rs` `Paths`: the data dir is `%LOCALAPPDATA%\OmpDesktop\` (`LOCALAPPDATA` must be absolute), or the parent
directory of `OMP_DESKTOP_HOST_FILE` when that variable is set (must be an absolute file path; anything else exits 2,
which prevents a shell-mangled `C:jx…` path from scattering files into the current directory).

| File | Owner | Purpose |
|---|---|---|
| `host.json` | host | Endpoint + secrets; user-only DACL ([schema](protocol.md#host-json)) |
| `settings.json` | GUI (host stores) | Settings object ([schema](protocol.md#settings-json)) |
| `unread.json` | host | Persisted unread marks ([schema](protocol.md#unread-json)) |
| `host-state.json` | host | `autostartInitialized` flag (real host only; [schema](protocol.md#host-state-json)) |
| `omp-overlay.yml`, `omp-overlay-new.yml` | host | `--config` overlays for spawned omp ([content](protocol.md#overlays)) |
| `omp-desktop.png` | host | Toast icon (embedded `assets/icon-128.png`, rewritten when it differs); real host only |
| `logs\host.log`, `logs\host.log.1` | host | Host log ([Logging](#logging)) |
| `logs\activation.log` | host | Log of `--activate` processes |
| `window.json` | GUI | Window bounds of the normal GUI ([gui.md](gui.md#window-lifecycle)) |
| `browser\` | GUI | WebView2 data of the normal GUI's Browser panes ([right-panel.md](right-panel.md#browser)) |
| `pr-browser\` | GUI | Shared persistent WebView2 profile of the normal GUI's PR-status panes ([right-panel.md](right-panel.md#pr-status)) |
| `gui-<suffix>\` | test GUI | State of a test GUI (`OMP_DESKTOP_INSTANCE=<suffix>`) whose `OMP_DESKTOP_HOST_FILE` names this directory's `host.json`: `webview\`, `browser\`, `pr-browser\`, `window.json` ([gui.md](gui.md#window-lifecycle)) |

`--quit` resolves the data dir but does not initialize logging, so an uninstaller's `--quit` never recreates the
directory.

## Logging

`main.rs` `init_logging`: `tracing` with `OMP_DESKTOP_LOG` as an `EnvFilter` (default `info`), no ANSI, written to
`logs\host.log` (or `logs\activation.log` for `--activate`); `--headless` also logs to stderr. Rotation happens only
at startup: a file over 5 MiB is renamed to `<name>.1` (replacing the previous one). Secrets (`token`, bridge secret,
registry tokens, link URLs) are never logged; keep it that way when adding log lines.

## Registry polling

`omp-registry` (`registry.rs` `Registry::spawn`) keeps a change-notified list of live Collab hosts for the hub. Wire
format of metadata files and requests: [protocol.md](protocol.md#collab-usage).

- Directory: `<USERPROFILE>\<PI_CONFIG_DIR or .omp>\run\collab-hosts\*.json` (`*.json.tmp` is ignored). A
  non-recursive `notify` watcher triggers a forced rescan + poll of all endpoints (events coalesced for 30 ms); a full
  rescan also runs every 10 s as a safety net, and every 1 s tick while no watcher exists (directory missing).
- Changed files (by mtime + size) are re-read; foreign `version` or unparsable files are never queried until they
  change. A valid publication that suddenly fails to parse is treated as a torn read and keeps its last snapshot.
- Poll cadence (`RegistryOptions::default`): busy or input-waiting hosts every 1 s, idle hosts (`busy: false` and no
  `inputRequired`) every 3 s; snapshot deadline 800 ms; link deadline 1.5 s; at most 8 queries at once.
- Liveness: an endpoint whose pipe does not exist is marked dead and hidden until its file changes; other failures
  hide a host only after more than 3 consecutive failed polls. A snapshot whose `instanceId`/`pid` disagree with the
  file is discarded.
- Output: one host per `instanceId` (highest `generation`, then newest `createdAt` wins during room rotation), sorted
  by `startedAt`, `pid`, `instanceId`; published through a `watch` channel only when it changed.
- `Registry::link` refuses a generation that no longer matches (`stale_generation`) and forces a rescan when the
  endpoint is gone.

## Sessions merge

The hub's merger task (`hub.rs` `run_merger`) wakes on a registry change, `Hub::mark_dirty`, or a 60 s tick; it sleeps
40 ms (debounce) and calls `recompute`:

```mermaid
flowchart LR
  R[registry hosts] --> MG["sessions::merge"]
  B[authenticated bridges] --> MG
  P[host PTY records] --> MG
  MG --> O{"--test-only-own?"}
  O -- yes --> RO["retain_own"] --> U
  O -- no --> U["Unread::observe<br/>sets unread flags"]
  U --> C{JSON changed?}
  C -- yes --> E["sessions.changed<br/>+ inputRequired toasts<br/>+ replay unrouted bridge events"]
  C -- no --> PL["pty.list if changed"]
  E --> PL
```

Merge rules (`sessions.rs` `merge`; field-by-field table in [protocol.md](protocol.md#livesession)):

- Each registry host becomes a `live` row. Its bridge is the most recently authenticated bridge with the same `pid`
  and `sessionId`; its `ptyId` is the running host omp PTY with the same child pid.
- Bridge values win for fast-changing fields (`busy`, `model`) because the bridge pushes while the registry is polled;
  the registry wins for `name`; `profile` comes from the bridge, else the spawning PTY, else `default`.
- Each running host omp PTY whose pid has no registry row yet becomes a `starting` row `pty:<ptyId>` (joined to a bridge
  by pid only). Exited PTYs and shell PTYs never become rows.
- `--test-only-own` (`retain_own`) keeps only rows with a `ptyId` or whose pid has a bridge authenticated to this host.
  Because `session.link` and `bridge.call` look rows up in this filtered list, the user's other sessions cannot be
  linked or called either.

## Bridge server

`bridge.rs` (wire format: [protocol.md](protocol.md#host-bridge-named-pipe); bridge semantics:
[bridge.md](bridge.md)).

- Pipe name `omp-desktop-bridge-<16 random hex>` per host start, user-only DACL, remote clients rejected. The accept
  loop creates the next pipe instance after each connection; if that fails the bridge server stops (logged as an
  error).
- Per connection: challenge → hello (10 s deadline, HMAC verify) → welcome → `Bridges::register` (needs `pid` and
  `sessionId`) → `Hub::bridge_state_changed`. A writer task drains an unbounded queue; the read loop handles `state`,
  `event`, `response`. On disconnect the bridge is removed, pending calls fail with `bridge_closed`, and the merger
  reruns.
- Several bridges may share a pid (session switches) or a sessionId (reconnects); the merger and `select_bridge` pick
  the highest authentication sequence for the pid (+ sessionId).
- Row mapping for state/events (`Hub::instance_for_bridge`): the registry row with the bridge's pid and sessionId;
  else, if the pid is not registered at all, the `starting` row of the host PTY with that pid; else none.
- `state` → stored, `bridge.state` event (if mapped), merger rerun. `event` → [unread](#unread) turn-end check (by
  sessionId, even when unmapped), then either `bridge.event` + [toast](#toasts), or, when unmapped, held in a per-bridge
  queue (16 entries, latest per name) that is replayed as `bridge.event` after the next list change that joins the
  bridge. Replayed events do not raise toasts.
- `Bridges::call` assigns increasing request ids, waits with the per-method deadline chosen in `ws.rs`
  (`compact` 300 s, `prompt`/`command.run` 60 s, else 30 s) and maps failures to `no_bridge`, `bridge_closed`,
  `timeout`.

## PTYs

`ptys.rs` `PtyHost` wraps `omp_pty::PtyManager` (`omp-pty/src/manager.rs`) and adds the wire record (`kind`,
`profile`, `exited`, `remove_on_exit`) plus a per-PTY count of GUI attachments across all WebSocket connections.
GUI-side terminal handling: [right-panel.md](right-panel.md).

- Each spawn opens a ConPTY via `portable-pty` (default 120×32), assigns the child to a new job object with
  `KILL_ON_JOB_CLOSE` (`omp-pty/src/job.rs`), and starts a wait thread and a read thread. After the child exits the
  wait thread closes the console handles so ConPTY flushes; the read thread then publishes `PtyEvent::Exit` after the
  final output, and the exit watch fires.
- Kill (`pty.kill`, shutdown) terminates the whole job (exit code 1), falling back to the child killer.
- After exit (`hub.rs` `watch_exit`): `pty.exit` event; a PTY with a pending `pty.kill` is forgotten immediately,
  otherwise the record stays listed (scrollback still attachable) for 5 min, then is forgotten.
- Subscribers: `subscribe` returns a scrollback snapshot and a broadcast receiver (capacity 1024 chunks) atomically,
  so attach has no gap or overlap ([`pty.attach`](protocol.md#pty-attach)).

### Spawning omp

`Hub::spawn_omp` (validation errors become `spawn_failed`):

```
<omp.exe> launch --profile <profile> --cwd <cwd> --config <data dir>\omp-overlay[-new].yml
          [-e <omp-desktop-bridge.ts>] [--resume <file or id>]
          [test host only: --no-extensions --no-skills --thinking off --model <test model> --session-dir <dir>]
```

- `omp.exe`: `--omp`, else settings `ompPath` (must exist), else `%LOCALAPPDATA%\omp\omp.exe`, else `omp.exe` on
  `PATH`.
- Bridge: first existing of `--bridge`, settings `bridgePath`, `<exe dir>\omp-desktop-bridge.ts`,
  `<exe dir>\bridge\omp-desktop-bridge.ts` (installed layout), `<each exe ancestor>\bridge\omp-desktop-bridge.ts`
  (dev: `<repo>\target\debug\…` → `<repo>\bridge\`). If none exists omp starts without `-e` (logged warning).
- Overlay: `omp-overlay.yml` when resuming, `omp-overlay-new.yml` (adds `autoResume: false`) for new sessions.
- Environment: the [TUI environment](#tui-environment); plus `OMP_DESKTOP_HOST_FILE=<this host's host.json>` so the
  bridge finds this host; removes `OMPCODE`, `CLAUDECODE`, `AGENT`, `OMP_PROFILE`, `PI_PROFILE`,
  `PI_CODING_AGENT_SESSION_DIR`. With `--test-spawn-dir`, every inherited `OMP_*`/`PI_*` variable is removed as well.
- `--test-spawn-dir D`: new sessions get `--session-dir D\pty-<epoch ms>`; `resume` must name an existing file under
  `D` or a `--test-history-dir`, and that file's directory becomes `--session-dir`; anything else is refused so a test
  host never writes into a real session.

Shell tabs (`Hub::spawn_shell`): `pwsh.exe` on `PATH`, else `powershell.exe` on `PATH`, else
`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`, argument `-NoLogo`, TUI environment, 1 MiB scrollback.

### Scrollback

`omp-pty/src/scrollback.rs`: a byte ring keeping the newest N bytes (2 MiB for omp, 1 MiB for shells), grown on
demand. Eviction is byte-based, so a replayed snapshot of a full ring can begin in the middle of an escape sequence
or UTF-8 character. `total()` counts every byte ever written. GUI terminal handling: [right-panel.md](right-panel.md).

### Headless query answering

ConPTY (created with cursor inheritance by `portable-pty`) emits `CSI 6n` at startup and holds all client output until
it receives a cursor-position report, and TUIs probe terminal capabilities. `omp-pty/src/query.rs` scans output
incrementally (sequences split across reads are reassembled; partial state capped at 512 bytes) and, **while no GUI
emulator is attached**, answers like xterm:

| Query | Reply |
|---|---|
| `CSI 6n` cursor position | `CSI 1;1R` |
| `CSI 5n` status | `CSI 0n` |
| `CSI c` / `CSI 0c` primary DA | `CSI ?1;2c` |
| `CSI >c` secondary DA | `CSI >0;276;0c` |
| `CSI ?<n>$p` DEC private mode | `CSI ?<n>;0$y` (not recognized) |
| `OSC 10/11/12 ;?` colors | `rgb:cccc/cccc/cccc` / `rgb:1e1e/1e1e/1e1e` / `rgb:cccc/cccc/cccc` |
| `CSI ?u`, `CSI >q`, `CSI 14/16/18 t` | recognized, not answered |

`PtyHost::attach`/`detach` toggle `set_emulator_attached` on the first attach / last detach, so the attached xterm.js
is the only responder while a GUI shows the terminal.

### TUI environment

`omp-pty/src/env.rs` `omp_tui_env()` (used for omp and shells):

- Sets `TERM=xterm-256color`, `COLORTERM=truecolor`, `TERM_PROGRAM=omp-desktop`, a fresh UUID-shaped
  `TERM_SESSION_ID`, and `PI_FORCE_IMAGE_PROTOCOL=none`.
- Removes markers of the terminal the host was started from: `WT_SESSION`, `WT_PROFILE_ID`, `TERM_PROGRAM_VERSION`,
  `TERM_FEATURES`, `COLORFGBG`, `LC_TERMINAL*`, `TERMINAL_EMULATOR`, kitty/ghostty/wezterm/iTerm/VS Code/alacritty
  markers, `TMUX*`, `STY`, `ZELLIJ*`, `PASEO_TERMINAL_ID`, `HERDR_PANE_ID`, `CMUX_SURFACE_ID`, `SSH_TTY`,
  `SSH_CONNECTION`, `SSH_CLIENT`, `LINES`, `COLUMNS`, plus any variable starting with `WT_`, `VSCODE_`, `KITTY_`,
  `GHOSTTY_`, `WEZTERM_`, `ITERM_`, `ALACRITTY_`, `TMUX_`, `ZELLIJ_`.

## Toasts

`hub.rs` decides, `toast.rs` shows (WinRT on a dedicated MTA thread, AUMID `OmpDesktop.Host`).

| Trigger | Category | Body | Default |
|---|---|---|---|
| Live row `inputRequired` false→true (a row first seen with `true` counts) | Ask (needs-input) | "Needs your input" | on |
| Bridge `ask` | Ask (needs-input) | "Needs input: <title>" | on |
| Bridge `approval` | Approval (needs-input) | "Approval needed: <tool>" | on |
| Bridge `prompt_error` | Error | "Error: <message>" | on |
| Bridge `agent_end` with `error` or `stopReason: "error"` | Error | "Error: <error>" | on |
| Bridge `agent_end` without error and `willContinue` not true | Completion | "Finished" | off |

- Enabled per category by `settings.toasts.{ask,approval,error,completion}` ([schema](protocol.md#settings-json)).
- Collapsing: at most one toast per (instance, category) within 5 s; Windows also replaces an earlier toast with the
  same tag (instance id) and group (`needs-input`, `error`, `completion`).
- Title: session name, else the cwd's last path component, else "OMP session"; body truncated to 200 characters + `…`.
- Click: protocol activation `omp-desktop-host:open?instanceId=<id>` (test hosts append `&hostFile=<percent-encoded
  host.json path>`), which launches the registered handler `omp-desktop-host --activate <uri>` even after the toast's
  creator exited ([GUI activation](#gui-activation)). Only the real host registers that handler, so a test host's
  toast click runs the real host's exe, which reaches the test host through `hostFile`.
- A test host (`OMP_DESKTOP_HOST_FILE` set) toasts only for rows it owns (`ptyId`) or whose pid has a bridge connected
  to it.
- If Windows notifications are disabled for "OMP Desktop" the host only logs a warning.

## GUI activation

`Hub::activate(instance_id)` (tray Open, `--open`, `host.activate`):

- If any GUI WebSocket is connected: emit [`ui.openSession`](protocol.md#event-ui-opensession) or
  [`ui.show`](protocol.md#event-ui-show).
- Otherwise launch the GUI detached (`win.rs` `spawn_detached`, breaking away from the host's job when allowed) with
  `--open-session <instanceId>` when given. GUI exe: settings `guiPath`, else `<exe dir>\omp-desktop.exe`, else dev
  builds under each exe ancestor (`target\{debug,release}\` and `app\src-tauri\target\{debug,release}\`).

`--activate <uri>` (`activation.rs`, runs in a short-lived second process launched by the protocol handler):

1. Parse `omp-desktop-host:open?instanceId=<id>[&hostFile=<path>]` (also `omp-desktop-host://open/?…`); ids longer
   than 128 chars are ignored; other actions are rejected. Any page or app can open this URI, so `hostFile`
   (`local_host_file`) must be `<drive>:\` plus plain components ending in `host.json` (case-insensitive; `/`
   separators accepted after the drive root). UNC (`\\server\…`, `//server/…`), device and verbatim (`\\.\`, `\\?\`),
   rooted or drive-relative paths, `..` and `:` inside a component are rejected, and a rejected `hostFile` fails the
   whole activation (logged in `activation.log`, exit code 1, nothing opens) instead of falling back to the default
   host. A drive letter mapped to a network share still passes.
2. Allow any process to take the foreground (the toast click granted this process the right).
3. Pick the host file: `hostFile` from the URI, else this process's `OMP_DESKTOP_HOST_FILE`, else the default.
4. Connect with `client=activation` (3 s timeouts) and call `host.activate`.
5. If no host answers, launch the GUI directly (default data dir's `guiPath`, else `<exe dir>\omp-desktop.exe`); the
   GUI starts the host itself.

`--quit` reads `host.json`, calls `host.quit` and waits up to 10 s for the host pid to exit; an absent or stale
`host.json` (nothing listening) counts as "not running" (exit 0). Installer usage:
[release-and-install.md](release-and-install.md).

## Unread

`unread.rs` maintains `LiveSession.unread`: the agent finished a turn that no GUI has shown yet.

- Turn end: bridge `agent_end` with `willContinue` not true (bridged sessions); for unbridged rows the registry `busy`
  edge true→false (a row that loses its bridge starts a fresh baseline). Signals for one session within 2 s count as
  one turn. Only edges count, so nothing is marked at startup.
- Viewed: some GUI connection's latest [`ui.viewing`](protocol.md#ui-viewing) names the row's instance with
  `focused: true`. A turn that ends while viewed stays read; becoming viewed clears the mark. A closed connection
  views nothing.
- Marks are keyed by `sessionId` (they survive room rotation and instance churn), persisted to
  [`unread.json`](protocol.md#unread-json) on change, and dropped after the session has been absent from the live list
  for 5 min (checked at least every 60 s by the merger tick).

## History index

`omp-history` (`lib.rs` `HistoryIndex`, `scan.rs`, `transcript.rs`) ports OMP's session listing (OMP @ `2a2c6dcb`:
`session-listing.ts`, `session-loader.ts`, `session-title-slot.ts`, `blob-store.ts`). It never writes, migrates or
repairs journals.

- Stores: `<base>\agent` (profile `default`) and every `<base>\profiles\<name>\agent` with a `sessions` dir, where
  `<base>` is the OMP base config root; test hosts add `--test-spawn-dir` and each `--test-history-dir` (profile
  `default`).
- Files: `<sessions>\<bucket>\*.jsonl`, direct bucket directories only (subagent journals in artifact dirs never
  appear), no dot names, no symlinked buckets.
- Per file (cached by mtime + size + profile): the first 4 KiB give the header, title slot and first prompt, the last
  32 KiB the status; a full scan for an assistant record runs only when both windows show none. 0-turn stubs that OMP's
  picker hides (`isEmptySession`) are excluded. More than 64 files are scanned in parallel (≤16 threads).
- Refresh: once when the first GUI connects (on a blocking thread), then on `history.list` when the last scan is ≥2 s
  old. `history.transcript` validates paths against the stores found by the last refresh.
- Listing order: mtime descending, then path. Exclusion of live sessions and filtering: see
  [`history.list`](protocol.md#history-list).
- Transcript (`read_transcript`): pass 1 indexes `id`/`parentId`/byte range of every line; the active branch is the
  last entry walked up through `parentId` (journal version < 2: all entries in order); pass 2 parses only the branch
  (or the requested page) and resolves blob images ([Transcript](protocol.md#transcript)).
- Lenient parsing (`record.rs`): records with invalid UTF-8 or lone surrogate escapes are repaired and parsed again,
  matching `JSON.parse` behavior.

## Settings

`settings.rs` loads `settings.json` once at startup and keeps the object in memory; `settings.set` writes the file then
swaps the cache. The host reads the cached values live: `toasts.*` per toast, `ompPath`/`bridgePath` per spawn and
`host.info`, `guiPath` per GUI launch. `--activate` without a running host reads the default data dir's file directly.
Schema: [protocol.md](protocol.md#settings-json).

## CLI flags

| Flag | Effect |
|---|---|
| `--background` | Default mode (used by the login Run entry and GUI bootstrap); no-op |
| `--open` | Open or focus the GUI once the host runs; forwarded to an already-running host |
| `--headless` | No tray; also log to stderr; quit with Ctrl+C or a `quit` line on stdin |
| `--omp PATH` | omp executable (made absolute) |
| `--bridge PATH` | `omp-desktop-bridge.ts` (made absolute) |
| `--test-spawn-dir DIR` | TEST ONLY: spawned omp gets `--no-extensions --no-skills --thinking off --model <test model> --session-dir DIR\pty-<ms>`; DIR is indexed as a history store |
| `--test-model MODEL` | Model for `--test-spawn-dir` launches (default `github-copilot/gpt-5-mini`) |
| `--test-history-dir DIR` | TEST ONLY, repeatable: extra history store (root of bucket dirs) |
| `--test-only-own` | TEST ONLY: list, link, call and toast only host-owned omp PTYs and sessions bridged to this host |
| `--activate URI` | Toast protocol activation ([GUI activation](#gui-activation)) |
| `--quit` | Stop the running host like tray Quit and wait for it to exit |
| `-h`, `--help` | Print usage and exit 0 |

Without `--test-spawn-dir`, `pty.spawnOmp` launches **real** omp sessions (real profile, extensions, model, session
dir), even on a test host. Safe test-host recipes: [development.md](development.md#isolated-test-host).

## Environment variables

| Variable | Read by | Effect |
|---|---|---|
| `OMP_DESKTOP_HOST_FILE` | host, GUI, bridge | Absolute `host.json` path; isolates a test host (data dir = its directory, per-path mutex, no login autostart, no autostart toggle, no toast AUMID or protocol handler registration, toasts only for own sessions). The GUI never launches a host when it is set, and a test GUI (`OMP_DESKTOP_INSTANCE`) keeps its state in `gui-<suffix>\` next to it |
| `OMP_DESKTOP_LOG` | host | `tracing` filter (default `info`) |
| `LOCALAPPDATA` | host | Default data dir and `%LOCALAPPDATA%\omp\omp.exe`; must be absolute |
| `USERPROFILE`, `PI_CONFIG_DIR` | omp-registry, omp-history | OMP base config root `%USERPROFILE%\<PI_CONFIG_DIR or .omp>` |
| `PATH`, `SystemRoot` | host | Locate `omp.exe`, `pwsh.exe`/`powershell.exe` |

Set on spawned omp: `OMP_DESKTOP_HOST_FILE` (always this host's file) and the [TUI environment](#tui-environment).
`OMP_DESKTOP_INSTANCE` is GUI-only ([development.md](development.md#isolated-test-host)).

## Tests

| Test | What it touches |
|---|---|
| `cargo test -p omp-desktop-host` | Unit tests; temp files only, except `integration::tests::autostart_toggle_roundtrip`, which creates and deletes the HKCU Run value `OmpDesktopHostTest<pid>` (never `OmpDesktopHost`) |
| `cargo test -p omp-registry` | Unit tests + `tests/registry_live.rs` against mock pipe endpoints |
| `cargo test -p omp-history` | Unit tests + `tests/history.rs` on temp dirs |
| `cargo run -p omp-history --example history_smoke` | Read-only scan of the real `%USERPROFILE%\.omp` |
| `cargo test -p omp-pty` | Unit tests + `tests/conpty.rs` with `cmd.exe` children |
| `node crates/omp-desktop-host/smoke/host-smoke.mjs [--omp-session] [--toast] [--idle-seconds N]` | Starts an isolated debug host (`--headless --test-spawn-dir`) and drives the WebSocket and bridge pipe; real sessions are only listed |

Rules for running hosts and sessions safely: [development.md](development.md#testing-safety-rules).

## Changing the host

- New or changed WebSocket method/event, bridge message, or data-file field: update `ws.rs`/`hub.rs`/`bridge.rs`,
  the GUI types in `app/src/host/types.ts`, and [protocol.md](protocol.md) in the same change.
- New file in the data dir: add it to [Data directory](#data-directory) and, if it has a schema,
  [protocol.md](protocol.md#data-files).
- Anything that kills or restarts the host (installer, tests against the real host) ends every GUI-started omp
  session; check `pty.list` first.

## Known limitations

- Host-owned PTYs die with the host (see [Lifecycle](#lifecycle)); there is no PTY reattach across host restarts.
- A host started without `OMP_DESKTOP_HOST_FILE` (for example a dev build launched by a dev GUI) is a real host and
  re-registers the HKCU toast protocol handler and AUMID icon to itself; test hosts never register
  ([Tray and autostart](#tray-and-autostart)).
- Bridge events that arrive before their row exists are replayed without toasts, and only after the next list change.
- A lagging WebSocket connection loses broadcast events other than `sessions.changed`
  ([protocol.md](protocol.md#envelope)).
- Binary input frames are not checked against the connection's attachments; any authenticated client can type into
  any PTY.
- `settings.set` reports write failures as `bad_request`.
- Log rotation happens only at startup.
