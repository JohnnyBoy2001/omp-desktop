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
| `crates/omp-relay/src/` | [Local Collab relay](#local-collab-relay) with its `my.omp.sh` upstream bridge |
| `crates/omp-history/src/` | Previous-session index and transcript reader |
| `crates/omp-pty/src/`, `build.rs` | ConPTY manager, scrollback, terminal-query responder, TUI environment, omp/PowerShell discovery and launcher commands (`launch.rs`); `build.rs` copies the [bundled ConPTY](#bundled-conpty) next to the built exes |
| `crates/omp-pty-holder/src/` | Out-of-process `omp-pty-holder-v1.exe` daemon, `v1` named-pipe protocol, `UserOnlySecurity` ACL + `<dataDir>\holder-v1.json` HMAC auth, and `HolderClient` |
| `crates/omp-desktop-host/build.rs`, `assets/` | Exe icon/version resource and Common-Controls v6 manifest ([development.md](development.md#build-quirks)); embedded tray (32 px) and toast (128 px) PNGs |
| `crates/omp-desktop-host/smoke/` | Live host and upgrade-restore smoke tests, with shared `lib.mjs` |

Last verified against commit `c1075ef` (`usage.rs`: optional `force` cache invalidation via `omp usage invalidate`).

## Crates

| Crate | Kind | Role | Key items |
|---|---|---|---|
| `omp-desktop-host` | bin | The host process | `Hub` (`hub.rs`) |
| `omp-registry` | lib | Watches `~/.omp/run/collab-hosts`, polls each endpoint's `snapshot`, requests `link`s | `Registry`, `RegistryOptions`, `LiveHost`, `Snapshot`, `LinkError` |
| `omp-relay` | lib | [Local Collab relay](#local-collab-relay) on `127.0.0.1` plus a per-room upstream bridge to `wss://my.omp.sh` | `Relay`, `RelayConfig`, `RelayHandle`, `RelayStatus`, `DEFAULT_UPSTREAM` |
| `omp-history` | lib | Indexes `*.jsonl` journals of every profile; reads a journal's active branch and bounded live-session image blobs | `HistoryIndex`, `PreviousSession`, `read_transcript`, `Transcript`, `read_image_blob`, `ImageBlob` |
| `omp-pty` | lib | Host-owned ConPTYs with scrollback and detachable subscribers; finding omp and the command that runs it | `PtyManager`, `PtySpec`, `PtyEvent`, `omp_tui_env`, `TermQuery`, `find_omp`, `omp_command`, `powershell` |
| `omp-devtools` | bin | Developer tool `omp-test-session` (not used by the host) | see [development.md](development.md#test-tools) |

Host modules (`crates/omp-desktop-host/src/`):

| Module | Responsibility |
|---|---|
| `main.rs` | Entry point: argument handling, logging, startup (local relay bind), `host.json`, overlays, first-run autostart, headless stdin, shutdown |
| `config.rs` | CLI parsing (`Args`, `USAGE`), data-dir resolution (`Paths`), path helpers |
| `hub.rs` | Shared state (`Hub`): event fan-out, session merger, omp/shell spawning, bridge routing, toasts, GUI activation |
| `ws.rs` | WebSocket server: handshake and client kinds (GUI, `client=activation`, `client=skill`), request dispatch, `models.*` handlers, PTY attach/forwarding, binary frames |
| `bridge.rs` | Bridge pipe server: handshake, `Bridges` registry, `bridge.call` correlation |
| `sessions.rs` | `LiveSession` wire type; `merge` and `retain_own` |
| `ptys.rs` | `PtyHost`: records/attachments on top of `omp_pty::PtyManager`; `PtyInfo` wire type |
| `restore.rs` | Upgrade capture/consume, shell scrollback seed, journal resume and restore report |
| `unread.rs` | Unread marks, `ui.viewing` state, `unread.json` |
| `handoff.rs` | Latest usage-limit handoff status per omp pid, its toasts ([Usage-limit handoff](#usage-limit-handoff)) |
| `settings.rs` | `settings.json` load/store, toast prefs, path settings, `terminalShell`, `authBrokerUrl`/`authBrokerMonitor`, `localRelay.*` |
| `visibility.rs` | [Model visibility](#model-visibility): `modelVisibility` policy validation, GPT/Claude generation classifier, catalog evaluation, pending proposals |
| `broker.rs` | OMP auth broker: per-profile broker URL resolution, `/v1/healthz` probes, pre-launch start of the `OMP Auth Broker` scheduled task, `broker.status` poller |
| `usage.rs` | `usage.accounts`: runs `omp usage --json` per profile, normalizes each account's 5-hour/7-day windows ([Usage limits](#usage-limits)) |
| `update_gate.rs` | `full_update_active`: whether a Full apply holds `full-update.lock` ([Full-update gate](#full-update-gate)) |
| `apply.rs` | `--apply-update`: validate a prepared update, stop, rename swap, start, readiness, rollback ([Applying an update](#apply-update)) |
| `toast.rs` | WinRT toast thread and toast XML |
| `tray.rs` | Tray icon, menu and the main-thread Win32 message loop |
| `activation.rs` | Second-process entry points: `--activate`, `--open` forwarding, `--quit` |
| `integration.rs` | HKCU integration: login autostart, toast AUMID, `omp-desktop-host:` protocol handler |
| `secrets.rs` | Random secrets, HMAC, constant-time compare, atomic and private file writes |
| `win.rs` | Win32 helpers: instance mutex, user-only security descriptor, registry values, detached spawn |

## Lifecycle

```mermaid
flowchart TD
  A["parse args; help/version exit 0<br/>resolve data dir; exit 2 on error"] --> Q{"--quit?"}
  Q -- yes --> QQ["optional idle wait, host.quit,<br/>wait up to 10 s for its pid, no logging"]
  Q -- no --> AU{"--apply-update?"}
  AU -- yes --> AP["apply the staged update,<br/>no host log or mutex"]
  AU -- no --> L["init logging"]
  L --> ACT{"--activate URI?"}
  ACT -- yes --> AA["forward host.activate or launch GUI, exit"]
  ACT -- no --> M{"instance mutex free?"}
  M -- no --> MO["--open: forward host.activate, exit 0"]
  M -- yes --> S1["create data dir, consume restore, load settings,<br/>build runtime, bind local relay (or run without it)"]
  S1 --> S1B["overlays (collab.relayUrl when the relay runs);<br/>real host only: toast icon, register AUMID +<br/>protocol handler, first-run autostart"]
  S1B --> S2["generate token / pipe / secret"]
  S2 --> S3["bind WS 127.0.0.1:0, first bridge pipe instance,<br/>start registry poller + toast thread,<br/>Hub::new (spawns the relay)"]
  S3 --> S4["spawn servers; reserve restored PTY ids,<br/>write host.json"]
  S4 --> REST["spawn startup restore task if present"]
  REST --> RUN{"--headless?"}
  RUN -- no --> T[tray message loop on main thread]
  RUN -- yes --> H[wait for shutdown<br/>Ctrl+C, console close, stdin quit]
  T --> SD[shutdown]
  H --> SD
  SD --> SD2[kill all PTYs, delete host.json if ours,<br/>wait up to 2.5 s for the local relay to close,<br/>drain WebSockets up to 1 s, runtime stop up to 2 s]
```

- Startup order matters: the [local relay](#local-collab-relay) binds before the overlays are written, because they
  name its port; `host.json` is written only after the WebSocket listener, the first bridge pipe and the relay exist,
  so any reader of a fresh `host.json` can connect (`main.rs` `run_host`, `bind_relay`, `start`).
- Local relay wiring (`main.rs` `bind_relay`): skipped when `localRelay.enabled` is `false`. The real host binds
  `127.0.0.1:47862` (`DEFAULT_RELAY_PORT`, fixed so terminal profiles can name it), retrying up to 10 times 300 ms
  apart because a host being replaced may still hold the port; a test host binds an ephemeral port once. On failure
  the host runs without the relay: overlays omit `collab.relayUrl`, `host.json` `relayPort` and `host.info`
  `localRelay` are `null`, and omp sessions use their default relay. The relay allows the installed GUI's `Origin`s
  (`tauri.localhost`, `tauri://localhost`); debug builds also allow the dev-server origins the WebSocket handshake
  accepts (`http://localhost:1420`, `OMP_DESKTOP_DEV_PORT`), release builds never (`ws.rs` `relay_origins`), so a dev
  GUI joins relay-hosted sessions only through a debug host. It starts with `localRelay.upstream` and runs on the
  host's shutdown watch (`Hub::new` spawns it; `Hub::relay` keeps the `RelayHandle`). `settings.set`
  (`Hub::set_settings`) saves the settings and re-applies `localRelay.upstream` under one lock, so concurrent sets leave
  the relay matching the last saved value. A relay port change (test host, or a real host that ran without it) reaches
  only omp launched afterwards.
- Threads: main thread = Win32 message loop (tray) or idle wait (headless); Tokio multi-thread runtime with 2 workers
  and up to 16 blocking threads; one WinRT toast thread; two threads per PTY (`pty-<id>-wait`, `pty-<id>-read`); a
  stdin thread in headless mode; history refresh fans out to at most 16 scoped threads. The local relay's tasks run on
  the same runtime.
- Shutdown triggers: tray Quit, `host.quit` ([protocol](protocol.md#host-quit)), Ctrl+C, console close, a `quit` line on
  stdin (headless; [stdin lines](protocol.md#headless-stdin)). All set `Hub::shutdown`, which also stops the local
  relay (`main.rs` `shutdown` then waits up to 2.5 s for `RelayHandle::closed`, so its close frames go out before the
  runtime stops); tray Quit and `host.quit` additionally set `quit_gui`, so each GUI
  connection receives [`ui.quit`](protocol.md#event-ui-quit) before it is closed.
- By default, the host connects to (or spawns detached) `omp-pty-holder-v1.exe` next to `omp-desktop-host.exe`, scoped
  to `<dataDir>` (`<dataDir>\holder-v1.json`, `Local\OmpPtyHolder-v1-<hash>`). On startup, `PtyHost::with_holder`
  re-adopts surviving PTYs before publishing `sessions.changed` or writing `host.json`. Explicit shutdown (tray Quit,
  plain `--quit`, Ctrl+C, console close, stdin `quit`) calls `PtyHost::shutdown_holder` to terminate the holder and all
  PTYs. Upgrade detach (`--quit --detach`, `host.quit {detach: true}`, headless stdin `detach`) disconnects from the
  holder without killing PTYs, letting the replacement host re-adopt the exact same PIDs. If `omp-pty-holder-v1.exe` is
  absent or unavailable, the host falls back to an in-process `PtyManager` and [Upgrade restore](#upgrade-restore).
- Exit codes: `0` success (including help/version, another host already running, or no host for `--quit`); `1`
  failure (startup, mutex, activation or quit); `2` usage/environment error; `3` busy-abort with the host untouched;
  `4` restore save failed with the host left running ([CLI flags](#cli-flags)); `--apply-update` adds `5` and `6`
  ([Applying an update](#apply-update)).
- Release binaries use the Windows GUI subsystem (`#![windows_subsystem = "windows"]` in non-debug builds): no
  console window; stdio works only when the parent passes pipes (as `host-smoke.mjs` does with a debug build).

## Upgrade restore

Only `--quit --restore` / the restore-enabled [`host.quit`](protocol.md#host-quit) captures running host-owned omp
and shell PTYs. Capture occurs in the request handler before shutdown, while GUI viewing state is still available.
Tray Quit, Ctrl+C, console close, stdin `quit`, plain `--quit`, and uninstall do not create a restore. Exited PTYs and
terminal-started omp sessions are not captured. Save acknowledgement/report/file schemas live only in
[protocol.md#host-quit](protocol.md#host-quit), [#host-restore](protocol.md#host-restore) and
[#restore-manifest](protocol.md#restore-manifest).

**A failed save does not quit.** The manifest is written last (atomic rename), so a failed save never commits one.
The handler then removes the partial `restore\` directory (best effort; the next startup deletes any manifest-less
leftovers too), answers `saved: false`, and neither signals shutdown nor sends `ui.quit`: every PTY and GUI keeps
running. The CLI exits `4` ([CLI flags](#cli-flags)).

Startup (`main.rs`, `restore.rs`):

1. After acquiring the data-directory mutex and before `start()`, read the restore and saved shell output into
   memory, then delete `restore\`. Missing/unreadable manifests clean up leftovers. Reject malformed/unsupported,
   foreign-host-file or test-mode-mismatched restores, saves over 7 days old, and saves over 5 minutes in the future.
   If deletion fails, do not restore on this startup. Exact guards: [manifest reference](protocol.md#restore-manifest).
2. Before publishing `host.json`, reserve ids above the saving host's allocated ids (also checking every saved id).
   This prevents persisted terminal tabs from attaching to unrelated PTYs with recycled numbers during the remap.
3. Run restore asynchronously after `start()`. Reopen shells first. Use their saved spawn cwd and terminal size
   (zero dimensions become 1); a missing/invalid shell cwd falls back to an existing absolute `%USERPROFILE%`, or
   fails if no usable home exists.
4. For omp, wait up to 3 s for the registry's first scan, then avoid re-spawning a saved session already live there.
   Resolve its journal from the saved absolute file path if it exists, otherwise through a once-refreshed history
   index by session id (including empty stubs; newest file wins). **No journal means skip, not a fresh session.**
   Deduplicate journal paths case-insensitively, require the saved cwd to exist, and launch with the saved profile,
   size and `--resume` through the normal `spawn_omp` path. The first entry claims a journal even if its cwd later
   proves unusable. A registry scan exceeding 3 s can miss an already-live session and allow a duplicate resume.
5. Force a session/PTY recompute, retain the report in memory, and release [`host.restore`](protocol.md#host-restore)
   waiters. Successful spawning does not wait for the new omp bridge/registry row to become live. Log the restore
   summary and individual skip/failure reasons to `logs\host.log`.

A crash after consume loses this restore; it is deliberately not replayed. A failed save leaves the host running.
The GUI maps selection and right-panel terminal ownership before using the new inventory
([gui.md#upgrade-restore](gui.md#upgrade-restore)). Upgrade tooling and installer caveats:
[release-and-install.md#updating-from-a-checkout](release-and-install.md#updating-from-a-checkout).

<a id="apply-update"></a>
## Applying an update

`omp-desktop-host --apply-update <stage dir>` (`apply.rs`) applies an update that `scripts/prepare-update.ps1` or
`scripts/update.ps1` prepared in `<data dir>\updates\stage\` ([release-and-install.md](release-and-install.md#updating-from-a-checkout)).
The GUI's Update button runs the stage's own copy, `stage\applier\omp-desktop-host.exe`, detached; `update.ps1` runs it
synchronously. Like `--quit` it is handled before logging and the instance mutex. File formats (manifest,
`status.json`, `apply.lock`, `prev\`) are only in [protocol.md#update-files](protocol.md#update-files).

Flags: required `--expect-commit <40 hex>` and `--expect-mode GuiOnly|Full`, the update the user confirmed (the GUI and
`update.ps1` pass them; the stage could be replaced between that confirmation and `apply.lock`); `--wait-idle SECS`
(default `600`) and `--if-busy quit|abort` (default `abort`) for the Full restore quit; TEST ONLY (exit 2 unless
`OMP_DESKTOP_HOST_FILE` names a test host file) `--install-dir DIR` and repeatable `--host-arg ARG`. Without
`--install-dir` the install dir is HKCU `Software\Microsoft\Windows\CurrentVersion\Uninstall\OMP Desktop`
`InstallLocation` (quotes trimmed), else `%LOCALAPPDATA%\OMP Desktop`, as in `update.ps1`.

Steps:

1. Take `updates\apply.lock` (a sharing violation is retried for 1 s, then exit 6), open
   `updates\apply-<yyyyMMdd-HHmmss>.log` (UTC; newest 5 kept), write `status.json` `running`.
2. Validate the stage: manifest checks, its `commit`/`mode` equal to `--expect-commit`/`--expect-mode`, every
   staged file's size and SHA-256, `installDir` equal to the resolved
   install dir, and the installed `omp-desktop-host.exe`'s SHA-256 equal to `baseline.hostExeSha256` (the stage is
   stale once the installed host exe changed after the prepare; a replaced GUI alone does not count). Any failure
   exits 5 with nothing changed. Files are hashed in parallel; a staged file equal to its installed file is logged as
   unchanged and left alone.
3. Pre-stage, before any downtime: empty `updates\prev\`, **move** each changed `files\<dest>` to
   `<install>\<dest>.update-new` (copy only across volumes). Moving keeps the file the prepare already started once,
   so Windows Defender does not scan it again at its first start; with a copy that scan (seconds for the 40 MB GUI
   exe) would land inside `CreateProcessW` during the downtime.
4. Stop.
   - GuiOnly: note the pids of every process whose image is exactly `<install>\omp-desktop.exe` (`win.rs`
     `processes_with_image`; other copies never match) and their WebView2 processes, back up the installed GUI (step
     5's backup, while it still runs), then `TerminateProcess` those pids and wait up to 5 s; a GUI that cannot be
     stopped fails the apply (exit 1, backup removed). After the swap, read `host.info.guiConnects` from the running
     host: after the old GUI is gone, so its own reconnect cannot pass for the new GUI's. No host answering means a
     baseline of 0 (the new GUI starts one); a host without the field fails the apply (exit 1, files put back,
     previous GUI restarted). The host and its sessions keep running.
   - Full: hold [`full-update.lock`](#full-update-gate), run the restore quit in-process (`activation::run_quit` with
     `restore`, `--wait-idle`, `--if-busy`; busy → exit 3, save failed → exit 4, host and GUI left running), then wait up
     to 5 s for processes running `<install>\omp-desktop.exe` or `<install>\omp-desktop-host.exe` and terminate the
     rest. OpenConsole is not waited for (see step 5). Then copy the saved restore (`restore\`) to
     `updates\restore-backup\` (`restore::copy_saved`, user-only files, manifest last); a failed copy exits 1 before
     anything is replaced, with the previous version restarted.
5. Swap. Backup: each existing `<install>\<dest>` gets a second name `prev\<dest>` (a hard link; a copy across volumes
   or when linking fails), so the installed file is never renamed: renaming an executable that has run took up to 8 s
   in measurements (antivirus/EDR inspection), a hard link and the replace usually 1–3 ms (the replace too can
   intermittently wait seconds: [known bug 17](../follow-ups-and-features/known-bugs.md)). Then rename
   `<dest>.update-new` over `<dest>`; a destination a running process still maps (an OpenConsole of a killed PTY) cannot
   be replaced and is renamed aside to `prev\<dest>.in-use` first. A failure puts every done file back, returns the new
   files to the stage's `files\`, restarts what ran before when it was already stopped (Full: host and GUI, which
   restore the saved sessions) and exits 1.
   `via: "installer"` instead runs `stage\<installer> /S` (no `/R`) from the installer's own directory, in a job
   object of its own. A nonzero exit restarts the app and exits 1 (no file rollback). After 10 min the job (installer
   and every process it started) is terminated and awaited (up to 10 s) before the app restarts and the locks are
   released.
6. Start, detached with `CREATE_BREAKAWAY_FROM_JOB` (retried without), no inherited handles (a parent reading the
   applier's stdout pipe is not held open), working dir = install dir. `OMP_DESKTOP_HOST_FILE` is removed from their
   environment unless the applier runs against a test host file. Full: `omp-desktop-host.exe --background
   [--host-arg…]` and `omp-desktop.exe`, created from two threads at once; GuiOnly: the GUI. The applier runs at the
   high priority class for its whole run, and the processes it starts run above normal until they are ready (back to
   normal afterwards, also on failure), so other busy processes on the machine cannot starve the restart. The new GUI
   starts only once the old GUI's `msedgewebview2.exe` processes (its WebView2 browser and renderers, noted before the
   stop; `win.rs` `webview_descendants`) have exited, waiting up to 2 s and then terminating the rest: a GUI started
   while that browser is still shutting down attaches to it and stalled for 5–12 s in measurements, one started after a
   forced kill needs 2.4–3.4 s, after the natural exit (0–1 s) 1.1–1.6 s. The Full host start does not wait for it.
7. Ready, polled every 50 ms for up to 60 s (each poll is a fresh `client=activation` `host.info` connection): Full
   first needs `host.json` to name a host other than the old pid that answers `host.info` (then `full-update.lock` is
   released); both need `host.info.guiConnects` above the baseline (Full: above 0; a host without the field never
   passes), then a visible, unowned top-level window of the new GUI process that answers
   `SendMessageTimeoutW(WM_NULL, SMTO_ABORTIFHUNG, 1000)`. That moment is `readyMs`. A new GUI that exits, or a
   timeout, rolls back: terminate the new GUI (Full: and the new host, without a restore quit: its startup restore may
   still be pending, so a save could be partial), Full: copy `restore-backup\` back to `restore\` (the new host
   consumed the original), put the files back, start the previous version (Full: host and GUI, which restore the
   original snapshot), exit 1. After an installer there is nothing to put back: the installed version restarts with
   the snapshot.
8. GuiOnly crash watch: the new GUI must stay up 5 s more; if it exits, roll back as above.
9. Rename the stage's `manifest.json` to `applied.json` (the stage is consumed; best effort: a failed rename is only
   logged), delete `restore-backup\`, write `status.json` `succeeded` with the timings and release `apply.lock`. Then,
   when the manifest names a `checkout` that is on `main`, clean, and whose HEAD is an ancestor of the commit,
   `git merge --ff-only --quiet <commit>` there (no console window; each git command is killed after 30 s). The
   outcome is only logged.

Output: one `[+N.NNs] <stage>` line per step on stdout and in the log (the release host is GUI-subsystem, so only a
parent's pipe receives stdout), ending with `ready in N.NN s (readyMs=N)` or `FAILED (exit N): <reason>`.

Exit codes: `0` ready; `1` error (rolled back when possible: `status.json` `rolledBack`); `2` usage or TEST ONLY
refusal; `3` busy sessions with `--if-busy abort` (nothing changed); `4` the restore could not be saved (nothing
changed, host left running); `5` stage invalid or stale (nothing changed); `6` another apply holds `apply.lock`.

## Single instance

`win.rs` `InstanceLock` creates a named mutex; if it already exists, another host serves this data dir.

| Mode | Mutex name |
|---|---|
| Real host | `Local\OmpDesktopHost` (one per user session) |
| `OMP_DESKTOP_HOST_FILE` set to another file (test host) | `Local\OmpDesktopHost-<FNV-1a 64-bit hex of the lowercased host.json path>` |

A second instance logs "another host is running for this data dir"; with `--open` it forwards `host.activate`
(no instance id) to the running host over the WebSocket (`client=activation`), then exits 0. Test hosts therefore run
next to the real host, one per `host.json` path.

Two startup guards keep a second host off a running host's `host.json`:
- An `OMP_DESKTOP_HOST_FILE` that names the real host file (`%LOCALAPPDATA%\OmpDesktop\host.json`, compared
  case-insensitively after normalization) is the real host, not a test host (`config.rs` `Paths::from_env`). Every
  host-spawned omp, and so every shell an agent runs inside it, inherits that value. Such a host contends for
  `Local\OmpDesktopHost` and exits while the real host runs; with a per-path test mutex it overwrote the live host's
  `host.json`, moved every bridge to itself, and on exit left the GUI unable to reach the still-running real host
  ("host did not start within 5 s"). TEST ONLY flags (`--test-spawn-dir`, `--test-model`, `--test-history-dir`,
  `--test-only-own`) on that value exit `2` before any logging, mutex or file work (`config.rs` `test_flag_refusal`).
- Before consuming a restore manifest or writing anything, `run_host` refuses to start (exit `1`, "belongs to running
  host pid N") when `host.json` names another process that is alive and whose port accepts a connection
  (`main.rs` `live_owner`). This covers a second spelling of the same file (junction, short name) that gets another
  mutex. A stale file of a dead host, or a reused pid without the port, does not block a start.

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

`main.rs` `run_host` writes `omp-desktop.png` and calls `register_toast_app` only for the real host
(`OMP_DESKTOP_HOST_FILE` unset or naming the real host file). A test host's toasts still use the AUMID; their clicks
run the exe the real host registered ([GUI activation](#gui-activation)). A real host started from a dev build
re-points the AUMID icon and the protocol handler at its own exe and data dir until the installed host starts again.
Uninstall cleanup of these keys is described in
[release-and-install.md](release-and-install.md#install-upgrade-uninstall).

## Data directory

`config.rs` `Paths`: the data dir is `%LOCALAPPDATA%\OmpDesktop\` (`LOCALAPPDATA` must be absolute), or the parent
directory of `OMP_DESKTOP_HOST_FILE` when that variable names another file (must be an absolute file path; anything
else exits 2, which prevents a shell-mangled `C:jx…` path from scattering files into the current directory). A value
naming the real host file is the real host ([Single instance](#single-instance)).

| File | Owner | Purpose |
|---|---|---|
| `host.json` | host | Endpoint + secrets; user-only DACL ([schema](protocol.md#host-json)) |
| `settings.json` | GUI (host stores) | Settings object ([schema](protocol.md#settings-json)) |
| `unread.json` | host | Persisted unread marks ([schema](protocol.md#unread-json)) |
| `host-state.json` | host | `autostartInitialized` flag (real host only; [schema](protocol.md#host-state-json)) |
| `omp-overlay.yml`, `omp-overlay-new.yml` | host | `--config` overlays for spawned omp ([content](protocol.md#overlays)) |
| `restore\` | host | One-shot upgrade capture: manifest and optional shell output; user-only files ([schema and guards](protocol.md#restore-manifest)) |
| `full-update.lock` | applier (`--apply-update`) | Held during a Full apply; while held, `pty.spawnOmp` launches in a console window ([Full-update gate](#full-update-gate); [contract](protocol.md#full-update-lock)) |
| `updates\` | prepare scripts, applier | Prepared update (`stage\`), `prepare.json`, `status.json`, `apply.lock`, `prev\`, prepare/apply logs ([files](protocol.md#update-files); [Applying an update](#apply-update)) |
| `omp-desktop.png` | host | Toast icon (embedded `assets/icon-128.png`, rewritten when it differs); real host only |
| `logs\host.log`, `logs\host.log.1` | host | Host log ([Logging](#logging)) |
| `logs\activation.log` | host | Log of `--activate` processes |
| `window.json` | GUI | Window bounds of the normal GUI ([gui.md](gui.md#window-lifecycle)) |
| `browser\` | GUI | WebView2 data of the normal GUI's Browser panes ([right-panel.md](right-panel.md#browser)) |
| `pr-browser\` | GUI | Shared persistent WebView2 profile of the normal GUI's PR-status panes ([right-panel.md](right-panel.md#pr-status)) |
| `gui-<suffix>\` | test GUI | State of a test GUI (`OMP_DESKTOP_INSTANCE=<suffix>`) whose `OMP_DESKTOP_HOST_FILE` names this directory's `host.json`: `webview\`, `browser\`, `pr-browser\`, `window.json` ([gui.md](gui.md#window-lifecycle)) |

`--quit` resolves the data dir but does not initialize logging or create it. Plain quit therefore does not recreate
an uninstalled data directory; restore quit can ask a running host to write `restore\` there.

## Logging

`main.rs` `init_logging`: `tracing` with `OMP_DESKTOP_LOG` as an `EnvFilter` (default `info`), no ANSI, written to
`logs\host.log` (or `logs\activation.log` for `--activate`); `--headless` also logs to stderr. Rotation happens only
at startup: a file over 5 MiB is renamed to `<name>.1` (replacing the previous one). Secrets (`token`, bridge secret,
registry tokens, link URLs) are never logged; keep it that way when adding log lines.

Startup logs the [local relay](#local-collab-relay) result before the overlays are written: `INFO local relay listening
port=<port> upstream=<bool>`, or `WARN local relay disabled: settings localRelay.enabled is false` / `WARN local relay
disabled: bind 127.0.0.1:<port> failed (<n> attempts): <error>` (each failed retry is a `DEBUG` line). Relay and
upstream lines use targets under `omp_relay` (`omp_relay::room`, `omp_relay::upstream`, …), so
`OMP_DESKTOP_LOG=info,omp_relay=debug` turns on their debug output.

Startup (`main.rs` `log_bundled_conpty`, before the WebSocket and `listening` lines) logs one line about the
[bundled ConPTY](#bundled-conpty) next to the host exe: `INFO bundled ConPTY present (conpty.dll + OpenConsole.exe)
dir=<exe dir>`, or `WARN bundled ConPTY missing next to the host exe; PTYs fall back to the Windows inbox conhost
dir=<exe dir> conpty_dll=<bool> open_console=<bool>` (`OpenConsole.exe` also counts in an `x64\` subfolder, where
`conpty.dll` looks too).

## Registry polling

`omp-registry` (`registry.rs` `Registry::spawn`) keeps a change-notified list of live Collab hosts for the hub. Wire
format of metadata files and requests: [protocol.md](protocol.md#collab-usage).

- Directory: `<home>\<PI_CONFIG_DIR or .omp>\run\collab-hosts\*.json` (`*.json.tmp` is ignored). `<home>` is
  `std::env::home_dir()` (`omp-registry/src/paths.rs`): `USERPROFILE`, else the profile folder Windows reports. There
  is no fallback to the working directory: without an absolute home the host panics with `cannot determine the
  user's home directory`. A
  non-recursive `notify` watcher triggers a forced rescan + poll of all endpoints (events coalesced for 30 ms); a full
  rescan also runs every 10 s as a safety net, and every 1 s tick while no watcher exists (directory missing).
- Changed files (by mtime + size) are re-read; foreign `version` or unparsable files are never queried until they
  change. A valid publication that suddenly fails to parse is treated as a torn read and keeps its last snapshot.
- Poll cadence (`RegistryOptions::default`): busy or input-waiting hosts every 1 s, idle hosts (`busy: false` and no
  `inputRequired`) every 3 s; snapshot deadline 800 ms; link deadline 1.5 s; at most 8 queries at once.
- Liveness: an endpoint whose pipe does not exist is marked dead and hidden until its file changes; a removed file
  hides its host. Any other failure (timeout, busy pipe, I/O error, malformed or `{ok:false}` response) keeps the last
  good snapshot, however many polls fail: omp answers on its JS main thread, which can stall for seconds while the
  process, pipe and file stay alive. A snapshot whose `instanceId`/`pid` disagree with the file is discarded and hides
  the host.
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
  O -- yes --> RO["retain_own"] --> H
  O -- no --> H["Handoffs::apply<br/>sets handoff, prunes gone pids"]
  H --> U["Unread::observe<br/>sets unread flags"]
  U --> C{JSON changed?}
  C -- yes --> E["sessions.changed<br/>+ inputRequired toasts<br/>+ replay unrouted bridge events"]
  C -- no --> PL["pty.list if changed"]
  E --> PL
```

Merge rules (`sessions.rs` `merge`; field-by-field table in [protocol.md](protocol.md#livesession)):

- Each registry host becomes a `live` row. Its bridge is the most recently authenticated bridge with the same `pid`
  and `sessionId`; its `ptyId` is the running host omp PTY whose omp pid matches (the PTY child, or the omp a launcher
  started; see [PID join](#launcher-scripts)).
- Bridge values win for fast-changing fields (`busy`, `model`) because the bridge pushes while the registry is polled;
  the registry wins for `name`; `profile` comes from the bridge, else the spawning PTY, else `default`.
- Each running host omp PTY whose pid has no registry row yet becomes a `starting` row `pty:<ptyId>` (joined to a bridge
  by pid only). Exited PTYs and shell PTYs never become rows.
- `--test-only-own` (`retain_own`) keeps only rows with a `ptyId` or whose pid has a bridge authenticated to this host.
  Because `session.link` and `bridge.call` look rows up in this filtered list, the user's other sessions cannot be
  linked or called either.

### Usage-limit handoff

`handoff.rs` `Handoffs` keeps the latest [HandoffStatus](protocol.md#handoffstatus) per omp **pid**, from the bridge
`handoff` event (`Hub::bridge_handoff`). Keying by pid, not sessionId, is deliberate: the handoff starts a new session
in the same process, so the `sessionId` changes (and the old main binding's bridge may be replaced) mid-handoff.

- `record` accepts only `v == 1` with one of the 12 contract phases and ignores an identical repeat; a new status
  marks the merger dirty, emits [`handoff.status`](protocol.md#event-handoff-status) when the bridge maps to a row
  (else the row carries it once listed), and raises the [toast](#toasts) for `reserve`, `waiting`, `cancelled`,
  `switched`, `exhausted` and `failed` (`toast_for`; the `waiting` countdown is `resumeAt` minus now).
- `apply` (every merge) copies it to `LiveSession.handoff` of each row with that pid and forgets pids no longer listed.
- Session tracking across the switch needs nothing extra: the new bridge `state` updates the row's sessionId, the
  registry row follows, and a bridge event in between is held and replayed ([Bridge server](#bridge-server)).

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
  else, if the pid is not registered at all, the `starting` row of the host PTY with that pid (first resolving
  launcher PTYs' omp pids, [PID join](#launcher-scripts)); else none.
- `state` → stored, `bridge.state` event (if mapped), merger rerun. `event` → [unread](#unread) turn-end check (by
  sessionId, even when unmapped), then either `bridge.event` + [toast](#toasts), or, when unmapped, held in a per-bridge
  queue (16 entries, latest per name) that is replayed as `bridge.event` after the next list change that joins the
  bridge. Replayed events raise the same toasts (`bridge_event_toast`) as routed ones.
- `Bridges::call` assigns increasing request ids, waits with the per-method deadline chosen in `ws.rs`
  (`compact` 300 s, `prompt`/`command.run` 60 s, else 30 s) and maps failures to `no_bridge`, `bridge_closed`,
  `timeout`.

<a id="model-visibility"></a>
## Model visibility

An app-wide, Desktop-only, opt-in filter over the models the GUI offers as candidates (wire shapes:
[protocol.md](protocol.md#visibility-types)). `visibility.rs` holds the policy, the classifier and the evaluation; it is
the only generation classifier (the GUI only filters the exact `hidden` pairs). Nothing here changes omp: no
`enabledModels`, role, Task or session model write, no `omp models` discovery, no provider call.

- **Policy** (`Policy`): `rules` (at most one per family `gpt`/`claude`, `minimumGeneration` 1–99) and `overrides`
  (one per exact `provider` + `id` pair, `hide` or `keep`). No default rules: an absent policy hides nothing.
  `Policy::parse` rejects anything ambiguous and sorts into canonical order, so equal policies compare equal.
- **Catalog**: `models.catalog`/`preview`/`propose` call the named session's bridge `model.list` (omp's cached
  `getAvailableModels()`). The session is `instanceId`, or `pid` (+ optional `sessionId`) for the skill tool, which
  knows only its own process. A result without a `models` array is `catalog_unavailable`, never an empty catalog.
- **Evaluation** (`evaluate`), per catalog row: an override decides alone (`keep` beats every rule; `hide` hides any
  model, including unclassifiable ones). Otherwise a row is hidden when some rule's family classifies it with a
  generation below that rule's minimum. Rows a rule's family might cover but whose generation is unknown go to
  `uncertain` with a reason and stay visible; families without a rule are not examined. Favorites play no part.
- **Classifier** (`classify`): the id is authoritative. It looks for `gpt` (also `chatgpt`) or `claude` starting a word
  anywhere in the lowercased id (so `openai/gpt-5`, `us.anthropic.claude-…` match; the id is never split back into
  provider/id), and reads the first token after it. GPT: a single digit with an optional `o` (`gpt-4o` → 4, `gpt-4.1`
  → 4, `gpt-5.1-codex` → 5, `gpt-3.5-turbo` → 3). Claude: a single digit after optional tier words
  `opus`/`sonnet`/`haiku`/`instant` (`claude-3-5-sonnet-…` → 3, `claude-sonnet-4-5` → 4, `claude-opus-4-1@…` → 4,
  `claude-3.7-sonnet` → 3). Uncertain: GPT-OSS, multi-digit numbers (dates, Azure `gpt-35`, a future two-digit
  generation), non-numeric suffixes (`gpt-image-1`, `claude-sonnet-latest`), ids whose generation appears only in the
  display name, an id naming two generations, a name naming any generation other than the id's (`GPT-4o / GPT-5`
  for `gpt-4o`; an unversioned `GPT Codex` is no conflict), and models of the family's vendor (`vendor` `openai`/`gpt-oss`,
  `anthropic`) without a family generation, such as the o-series. Not members: everything else (`gptq-…`, `o3-mini`
  from a non-OpenAI vendor class). A rule therefore also hides future catalog entries whose ids follow these
  patterns; an override covers exactly one pair.
- **Proposals** (`Proposals`, `Hub::visibility`): `propose` freezes a preview (`basePolicy`, proposed policy,
  catalog, decisions) in memory, at most 16, lost on restart. A new override must name a row of that session's
  catalog; approved overrides for other profiles' models may be kept, changed or dropped. Proposals from
  `client=skill` connections are marked `origin: "skill"` and activate the GUI (`Hub::activate(None)`: `ui.show` to a
  connected GUI, else a [GUI launch](#gui-activation) whose start-up `models.visibility.get` finds the proposal).
- **Approval** (`Hub::approve_visibility`, GUI connections only): under the settings commit lock, if the approved
  policy still equals the proposal's `basePolicy`, the proposal's policy is written as `modelVisibility` with every
  other key preserved; otherwise the proposal is discarded with `stale_proposal`. Dismissal
  (`Hub::dismiss_visibility`) removes without a write under the same lock, so a dismissal and an approval of one
  proposal never both succeed. Each change emits `models.visibility.changed` (`Hub::emit_visibility`, after the lock
  is released; snapshot and send under one lock).
- **Ownership**: `modelVisibility` is the one host-owned settings key. `Hub::set_settings` (`settings.set`) replaces
  an incoming value with the stored one (`visibility::keep_stored`), so a GUI save from a stale settings copy, or any
  other whole-object writer, cannot roll back or bypass an approval. An invalid stored value is ignored (default
  policy) and reported as `policyError`; the next approval replaces it.
- **Skill client**: the bridge's `desktop_models` tool connects with `client=skill` and may only call
  `models.catalog`, `models.visibility.get` and `models.visibility.propose`; it gets no broadcast events.

## Local Collab relay

`omp-relay` (`crates/omp-relay/src/`) is a loopback Collab relay that follows the reference relay
(oh-my-pi `packages/collab-web/scripts/local-relay.ts`) plus a per-room upstream bridge to `wss://my.omp.sh`. omp
sessions host their rooms on it (`collab.relayUrl`), the GUI joins over loopback, and phones keep joining through
`my.omp.sh`. Host wiring (port, retries, settings, shutdown): [Lifecycle](#lifecycle). Files: `lib.rs` (public API),
`handshake.rs` (HTTP validation), `room.rs` (rooms, routing, peer mapping), `conn.rs` (per-socket queues),
`upstream.rs` (bridge).

- **Endpoint**: `ws://127.0.0.1:<port>/r/<roomId>?role=host|guest`; `roomId` matches `[A-Za-z0-9_-]{10,64}`
  (case-sensitive, opaque); `role` is the first `role` query value and must be exactly `host` or `guest`; other query
  parameters are ignored. A bad path or role gets HTTP 404 `not found`. An `Origin` header that is not exactly one of
  the allowed values gets 403 `origin not allowed`; that includes `null`, a different case or port, and an empty
  value. A request without `Origin`, as from omp, is allowed. A valid path without a complete WebSocket upgrade gets
  426 `websocket upgrade required`. That covers a non-GET or pre-1.1 request, a missing `Upgrade: websocket` or
  `Connection: upgrade`, a `Sec-WebSocket-Version` other than 13, a missing `Sec-WebSocket-Key`, and bytes after the
  head. `handshake.rs` reads and checks the request head itself because tungstenite closes those requests without
  a response. It then replays the head into `accept_hdr_async`, whose header callback repeats the path, role and
  Origin checks. A head over 16 KiB, counted through its blank line, gets 431 `request header too large`; reads stop
  one byte past the limit. After any HTTP error response the relay discards unread request bytes (at most 64 KiB,
  for up to 500 ms), so closing does not reset the connection before the client reads the response.
- **Socket and admission**: the listener binds `127.0.0.1` only, with `SO_EXCLUSIVEADDRUSE` on Windows, so no other
  process can bind the port alongside it. Non-loopback peers are dropped. Admission has two separate pools:
  - **Pending handshakes**: at most 64. A connection must complete its upgrade within 2 s of being accepted. When
    the pool is full, a new connection evicts the oldest pending one instead of being refused, so idle sockets cannot
    lock out omp or the GUI, which send their request at once.
  - **Established sockets**: at most 512 upgraded sockets. A validated upgrade beyond that gets 503 `relay busy`.

  A rejected join (4004/4009/4029/1013/1001) waits at most 500 ms for the client's close reply.
- **Rooms**: the first host creates the room (no acknowledgement). A second host is closed with 4009 `a host is already
  connected for this room`; the existing room is kept. A guest without a room gets 4004 `no such room`. A joining guest
  gets the next room-scoped peer id (from 1, never reused) and the host gets TEXT `{"t":"peer-joined","peer":N}`; a
  leaving guest produces `{"t":"peer-left","peer":N}`. When the host leaves, the room is deleted and each guest gets
  TEXT `{"t":"room-closed"}` and then close 4001 `room closed`. Both use reserved queue capacity, so the sequence
  survives a full data queue. A guest that cannot take them within the 2 s close budget is dropped without them.
  Callbacks carry the room instance and socket identity, so only the room's current host can end it. Relay shutdown
  sends guests `room-closed` + 4001, closes hosts with 1001 `relay shutting down`, and closes upstream connections
  with 1000. `RelayHandle::closed()` resolves once shutdown has run and every socket and bridge task has finished.
  Each close finishes within the 2 s close budget, which includes waiting for the peer's reply, and pending
  handshakes stop at once. `closed()` therefore resolves about 2 s after shutdown at worst.
- **Frames**: one binary message is `[u32 BE peerId][12-byte IV][ciphertext+tag]`. The relay reads and rewrites only
  bytes 0..4, and payloads stay end-to-end encrypted. On guest→host frames, the relay overwrites the header with the
  sender's id. A host frame with header 0 goes unchanged to every guest and once upstream. Header N goes to guest N,
  or upstream if N is a mapped remote peer. Unknown targets are dropped. The relay ignores client TEXT, binary messages
  under 4 bytes and guest→guest targets. tungstenite answers WebSocket pings; the relay does not ping loopback clients.
- **Limits**:

  | Limit | Value | When exceeded |
  |---|---|---|
  | Message size (header included) | 16 MiB | close 1009 `message too big` (checked on the frame header, before the payload is read) |
  | Request head | 16 KiB | HTTP 431 `request header too large` |
  | Pending handshakes | 64, each with 2 s to finish the upgrade | the oldest pending connection is evicted |
  | Established loopback sockets | 512 | HTTP 503 `relay busy` |
  | Rooms | 256 | new host closed with 1013 `relay busy` |
  | Local guests per room | 64 | newcomer closed with 4029 `room is full` |
  | Mapped upstream peers per room | 64; upstream `peer` 0 is ignored | upstream link dropped with 1008 `too many peers` |
  | Data queue per socket | 1024 messages or 32 MiB | see the overflow policy below |
  | Control reserve per socket | 512 extra queue slots for `peer-joined`/`peer-left`/`room-closed` | see below |
  | Close budget | 2 s from the close request: draining queued messages, the close frame and the peer's reply | socket dropped |

  **Overflow policy**: traffic never closes the omp host. Routing runs under one mutex but only `try_send`s into
  per-socket queues, so a stalled socket never blocks a room.
  - If a guest's frames back up the host's queue, that guest is closed with 1013 `slow consumer`.
  - If upstream frames back up the host's queue, the upstream link is dropped with 1013, omp gets `peer-left` for the
    remote peers, and the bridge reconnects (phones resync).
  - A guest that cannot keep up with the host's frames is closed with 1013, and so is an upstream link that cannot.
  - Controls to the host use the reserve. A join (local or upstream) is admitted only while the reserve can hold its
    `peer-joined` plus a `peer-left` for every member, so departures are never dropped. When a host stops reading,
    new local guests are refused with 4029 and an upstream join drops the upstream link.
- **Upstream bridge**: while `localRelay.upstream` is on, each local room gets a task that dials
  `<upstream>/r/<roomId>?role=host` (tokio-tungstenite with `native-tls`, i.e. schannel; **no proxy support**, so
  behind a proxy-only network phones cannot join while loopback use still works). An upstream guest `peer-joined N`
  gets a local id M from the room's own allocator, so it never collides with loopback guests. omp sees
  `peer-joined M`, frames `[N]…` reach omp as `[M]…`, and omp's frames to M go upstream as `[N]…`. Upstream
  `peer-left N` becomes `peer-left M`. Upstream failure never touches the local room or its guests.
- **Upstream loss and reconnect**: the connection ends on any of these:
  - a close frame from the relay; the epoch ends at once, even if the relay keeps TCP open. The bridge flushes
    tungstenite's queued acknowledgement (which echoes the code) and then drops the socket. This also happens when
    a local close was already pending (e.g. the link was being dropped for overflow): the acknowledgement replaces
    that close and keeps its original 2 s deadline. The close code is kept for the retry policy;
  - an error;
  - the link being dropped;
  - 40 s without an inbound frame or pong (pings every 15 s; checked on ping ticks).

  omp then gets exactly one `peer-left M` for every mapped remote peer, and the next connection starts a fresh
  mapping. A connection counts as accepted after 1 s without a close. Only accepted connections reset the backoff and
  count in `upstreamConnected`, and a 4009 never counts. Retries wait 1 s doubling to 30 s with ±25 % jitter. After
  a 4009 (my.omp.sh still holds our previous, dead socket for about 16–27 s), the cap is 5 s. Retries continue while
  the local room lives, because the room id cannot be rotated. The connect timeout is 15 s.
- **Closing upstream**: when the local room ends, the relay closes the upstream connection with 1000, and `my.omp.sh`
  then sends phones `room-closed`/4001. `RelayHandle::set_upstream_enabled(false)` works the same way for every room
  (omp gets `peer-left` for each remote peer); `true` starts bridges for existing rooms.
- **Test hook**: test hosts only, headless stdin line `relay drop-upstream`
  ([protocol.md](protocol.md#headless-stdin)) calls `RelayHandle::drop_upstream_all`. It drops every live upstream TCP
  stream without a close frame, and the bridges reconnect by the policy above. A bridge that is connecting or waiting
  to retry ignores the hook.
- **Status**: `RelayHandle::status` returns `RelayStatus` (`port`, `upstreamEnabled`, `upstreamOrigin`, `rooms`,
  `upstreamConnected`), which is the `host.info` `localRelay` object.
- **Logging**: tracing targets `omp_relay::*` (an `OMP_DESKTOP_LOG` directive `omp_relay=debug` covers them all).
  Logs identify rooms by a per-process ordinal (`room=#7`) and never include room ids, URLs, links, keys or frame
  contents.
  - INFO: listening, room opened/closed, upstream connected/closed (`<code>`)/lost, upstream enabled/disabled,
    shutdown.
  - WARN: room, guest and established-socket limits, joins refused or upstream dropped because the host is not
    reading, the upstream peer cap, 40 s upstream silence, the test-hook drop.
  - DEBUG: peer join/leave, pending-handshake evictions, upstream connect failures, retry delays.

## PTYs

`ptys.rs` `PtyHost` wraps `omp_pty::PtyManager` (`omp-pty/src/manager.rs`) and adds the wire record (`kind`,
`program`, `profile`, `exited`, `remove_on_exit`, `exit_expected`, the resolved omp `pid`) plus a per-PTY count of GUI
attachments across all WebSocket connections. GUI-side terminal handling: [right-panel.md](right-panel.md).

- Each spawn opens a ConPTY via `portable-pty` (default 120×32), assigns the child to a new job object with
  `KILL_ON_JOB_CLOSE` (`omp-pty/src/job.rs`), and starts a wait thread and a read thread. After the child exits the
  wait thread closes the console handles so ConPTY flushes; the read thread then publishes `PtyEvent::Exit` after the
  final output, and the exit watch fires.
- The ConPTY is the [bundled one](#bundled-conpty) when its files sit next to the exe, else the Windows inbox conhost.
- Kill (`pty.kill`, shutdown) terminates the whole job (exit code 1), falling back to the child killer.
- Expected exits: `pty.kill`, host shutdown (`kill_all`), a `session.shutdown` sent through `bridge.call` to a row with
  a `ptyId`, and `pty.moveToTerminal` set `exit_expected` first. An omp PTY that exits without it and with a code
  other than 0 (or none) exited unexpectedly (`unexpected_exit`) and raises an Error [toast](#toasts); omp quit
  normally (`/exit`) exits 0. Shell PTYs never do.
- After exit (`hub.rs` `watch_exit`): `pty.exit` event; a PTY with a pending `pty.kill` is forgotten immediately,
  otherwise the record stays listed (scrollback still attachable) for 5 min, then is forgotten.
- Subscribers: `subscribe` returns a scrollback snapshot and a broadcast receiver (capacity 1024 chunks) atomically,
  so attach has no gap or overlap ([`pty.attach`](protocol.md#pty-attach)).

### Spawning omp

`Hub::spawn_omp` (validation errors become `spawn_failed`):

```
<omp> launch --profile <profile> --cwd <cwd> --config <data dir>\omp-overlay[-new].yml
          [-e <bridge dir or omp-desktop-bridge.ts>] [--resume <file or id>]
          [test host only: --no-extensions --no-skills --thinking off --model <test model> --session-dir <dir>]
```

- `<omp>` (`Hub::omp_path`, `omp_pty::find_omp`), the first that applies:
  1. `--omp`, if it is an existing file;
  2. else settings `ompPath`, if it is an absolute path to an existing file (a relative value is ignored; a given
     `--omp` suppresses the setting even when it is not a file);
  3. else `%LOCALAPPDATA%\omp\omp.exe`;
  4. else, walking `PATH` in order, the first directory holding `omp.exe`, `omp.cmd` or `omp.bat` (checked in that
     order per directory);
  5. else `omp.ps1` on `PATH`.

  `--omp` and `ompPath` may name a launcher script (`.cmd`, `.bat`, `.ps1`); see [Launcher scripts](#launcher-scripts).
  A relative `--omp` is resolved against the host's working directory at startup. `omp-test-session` uses the same
  discovery without `ompPath` (its `--omp` must be an existing file; a relative one is resolved against the invoking
  directory, since the PTY starts in the throwaway session directory).
- Bridge: first existing of `--bridge`, settings `bridgePath`, `<exe dir>\omp-desktop-bridge.ts`,
  `<exe dir>\bridge\omp-desktop-bridge.ts` (installed layout), `<each exe ancestor>\bridge\omp-desktop-bridge.ts`
  (dev: `<repo>\target\debug\…` → `<repo>\bridge\`). If none exists omp starts without `-e` (logged warning). The `-e`
  argument is the bridge's directory instead of the file (`bridge_extension`) when the file is named
  `omp-desktop-bridge.ts` and its directory also holds `package.json` and `skills\omp-desktop-models\SKILL.md`: omp
  then loads the bridge through that package manifest and the [model visibility](#model-visibility) skill from
  `skills\`. A custom bridge file, or a directory without both, is passed as the file. `host.info.bridgePath` stays
  the file. Test hosts' `--no-skills` drops the skill (the bridge's tool still registers).
- Overlay: `omp-overlay.yml` when resuming, `omp-overlay-new.yml` (adds `autoResume: false`) for new sessions. Both
  carry `collab.relayUrl: ws://127.0.0.1:<port>` while the [local relay](#local-collab-relay) runs
  ([content](protocol.md#overlays)).
- Environment: the [TUI environment](#tui-environment); plus `OMP_DESKTOP_HOST_FILE=<this host's host.json>` so the
  bridge finds this host; removes `OMPCODE`, `CLAUDECODE`, `AGENT`, `OMP_PROFILE`, `PI_PROFILE`,
  `PI_CODING_AGENT_SESSION_DIR`. With `--test-spawn-dir`, every inherited `OMP_*`/`PI_*` variable is removed as well.
- `--test-spawn-dir D`: new sessions get `--session-dir D\pty-<epoch ms>`; `resume` must name an existing file under
  `D` or a `--test-history-dir`, and that file's directory becomes `--session-dir`; anything else is refused so a test
  host never writes into a real session.
- Auth broker: before the spawn, a profile that uses an auth broker gets a health check and, if needed, its scheduled
  task started ([Auth broker](#auth-broker)). Restored sessions and [Moving to a terminal](#moving-to-a-terminal) do
  the same.

#### Launcher scripts

`omp_pty::omp_command` decides how `<omp>` runs (for spawns and for [Moving to a terminal](#moving-to-a-terminal)):

- `.cmd`/`.bat` (npm/bun `omp.cmd` shims, hand-written forwarders): `%ComSpec%` (else
  `%SystemRoot%\System32\cmd.exe`) `/d /v:off /c %OMP_DESKTOP_LAUNCH_LINE%`. `OMP_DESKTOP_LAUNCH_LINE` holds the full
  command line with every argument double-quoted (MSVC rules, trailing backslashes doubled). cmd expands that one
  reference once and does not rescan it, so `%`, `&`, `^`, `!`, spaces and empty arguments reach the script verbatim.
  Arguments containing `"`, CR, LF or NUL are refused (none of the host's arguments can contain them). The launched
  omp inherits `OMP_DESKTOP_LAUNCH_LINE`.
- `.ps1`: `pwsh.exe` on `PATH`, else `powershell.exe` on `PATH`, else
  `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`, with
  `-NoLogo -NoProfile -ExecutionPolicy Bypass -File <script> <args…>`.
- Anything else (`omp.exe`, exe shims): run directly.

**PID join.** A launcher's PTY child is cmd.exe, PowerShell or the shim, not omp. The host joins registry rows,
bridges and `pty.list` by omp's own pid: for each running omp PTY not yet resolved, `PtyHost::find_omp_pids` takes the
PTY child itself if it is a registry or bridge pid, else the nearest process (breadth first) in the PTY's process
tree that is (`PtyManager::find_in_tree`). The tree is walked by parent pid over a live Toolhelp snapshot from the PTY
child; job membership is not required, because portable-pty starts the child before it is assigned to the job, so a
fast launcher can start omp outside the job (or the assignment can fail). Parent pids can be stale (the parent exited
and its pid was reused), so a process counts as a node's child only if it is in the PTY's job, or its creation time
(`GetProcessTimes`) is no earlier than the node's and, when the PTY child itself exited and another process now holds
its pid, earlier than that process's (`job.rs` `descendants`). Creation times are read after the snapshot, so one
later than the precise system time taken just before the snapshot (`GetSystemTimePreciseAsFileTime`) belongs to a
process that reused the listed pid and is treated as unknown (`forget_reused`): only job membership can link it. The
first hit is cached on the PTY record (`pid`, `omp_found`), so `PtyInfo.pid` switches from the launcher's pid to
omp's. It runs in the session merge and when routing a bridge that matched no registry row. A nested omp started by
the session's own tools is deeper in the tree and is never picked over the launched one while that one is a registry
or bridge pid. **Restart:** omp's `/restart` ends its session (its registry row and bridge go away) and keeps running
while the omp it starts with `--resume` runs in the same PTY. A found omp that is no longer a registry or bridge pid is
therefore looked up again from the PTY child; once its replacement registers, the PTY's record switches to it, so the
restarted session keeps the PTY's single row (one live row with that `ptyId`, no leftover `pty:<ptyId>` starting row).
Until then the PTY shows its `starting` row.

**Job coverage.** Once omp is known, `find_omp_pids` calls `PtyManager::contain_tree`, which puts omp, every process
between the PTY child and it, and all its current descendants that are outside the PTY's job into the job
(`Job::adopt`: `OpenProcess` with `PROCESS_SET_QUOTA | PROCESS_TERMINATE`, creation time re-checked so a reused pid
is refused, then `AssignProcessToJobObject`; logged at info, failures at warn). It repeats snapshot passes while each
adopts everything it found outside (a process can start between a snapshot and its parent's adoption), at most 8; a
pass that finds the whole lineage inside ends it, and later children inherit the job. Only then is the record marked
`omp_contained`; after a failed snapshot or adoption, or at the pass bound, the next `find_omp_pids` call (keeping the
found pid) tries again, so a contained PTY whose omp stays registered costs no further snapshots. A PTY with no job (assignment failed at spawn)
logs a warn and counts as contained. So `pty.kill` (terminate the whole job, falling back to the child killer) and
kill-on-close reach omp and its descendants even when the launcher started omp before the job assignment.

### Terminal shell

Shell tabs (`Hub::spawn_shell`, also used by [upgrade restore](#upgrade-restore)) run `Hub::shell_path`, resolved at
each spawn from the `terminalShell` setting ([protocol](protocol.md#settings-json)):

- Absent, empty or whitespace: `pwsh.exe` on `PATH`, else `powershell.exe` on `PATH`, else
  `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (`omp_pty::powershell`); none → `no PowerShell found`.
- Set: an absolute path to an existing file, or a bare program name on `PATH` (`.exe` appended when the name has no
  extension, e.g. `nu` → `nu.exe`). Anything else (missing file, directory, relative path with a separator) is not
  replaced by PowerShell: the spawn fails with `terminalShell setting "<value>" is not an existing file or a program
  on PATH` (`resolve_shell`).
- Argument `-NoLogo` only when the shell's file name is `pwsh` or `powershell`; TUI environment; 1 MiB scrollback.
- Existing terminals keep their shell; `host.info.shellPath` reports what the next one will run.

### Moving to a terminal

`Hub::move_to_terminal` hands a running host-owned omp session off to a standalone console process. The method,
reply and errors are specified only in [`pty.moveToTerminal`](protocol.md#pty-movetoterminal).

- Journal resolution reuses `restore.rs::Journals` from [upgrade restore](#upgrade-restore): an existing absolute
  bridge `sessionFile` first, otherwise the session id looked up in the history index, refreshed on first need.
  No journal means no shutdown or kill. The relaunch command is also built and validated before stopping anything.
- The profile comes from the old PTY. The cwd is the first existing absolute directory among bridge cwd and
  registry cwd, falling back to the PTY's spawn cwd (which must pass launch validation).
- A busy session's process tree is killed directly, without a bridge shutdown: graceful shutdown aborts the turn
  and marks a normal journal exit, so it cannot be continued by `--restore`. For an idle session with a connected
  bridge, request graceful shutdown (5 s for its reply), then allow up to 15 s for the PTY to exit after a successful
  reply. Without a bridge, on a failed reply or after that grace expires, kill the process tree. Normal kill cleanup
  runs even for a graceful exit, removing the old PTY once its exit is published. Allow up to 5 s after the kill
  attempt for exit confirmation; never launch while the old PTY has not confirmed exit.
- Relaunch uses the same omp/bridge discovery and [launcher command](#launcher-scripts), `launch_args`, profile/cwd/config flags and test-host restrictions as
  [Spawning omp](#spawning-omp), always with `omp-overlay.yml`. An idle session opens `--resume <journal>`; a busy
  session opens `--restore <journal>` so its interrupted turn continues. The live row's busy state selects the mode
  (unknown means idle); the shutdown reply does not override it.
- `console_env` inherits the **host** environment, removes the same agent/profile/session-dir markers listed above
  (plus all inherited `OMP_*`/`PI_*` in test mode), sets `OMP_DESKTOP_HOST_FILE` to this host's file, and adds the
  launcher's variables (`OMP_DESKTOP_LAUNCH_LINE` for a `.cmd`/`.bat`). It does not apply `omp_tui_env`: the real
  console supplies its own terminal capabilities.
- `win.rs::spawn_console` calls `CreateProcessW` with `CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT`, first
  trying `CREATE_BREAKAWAY_FROM_JOB` and retrying without it if creation fails. No handles are inherited and no
  redirected stdio handles are supplied; the new console provides stdio. Windows uses the user's default terminal
  app. The new process is never assigned to a host PTY job, so it survives host quit or upgrade. When its bridge
  reconnects, it is merged as a terminal-started session rather than a host-owned PTY.

### Full-update gate

A Full update ends by restarting the host, which ends every host-owned PTY. While the [applier](#apply-update) holds
[`full-update.lock`](protocol.md#full-update-lock) in the data dir (Full apply only, from before its restore quit until
the new host is up), `ws.rs` diverts each [`pty.spawnOmp`](protocol.md#pty-spawnomp)
(new or resumed) to `Hub::spawn_omp_external`, so the session survives the restart:

- `update_gate.rs` `full_update_active` is checked on every call, after parameter validation and the auth broker
  check. It is true only while the file exists and cannot be opened exclusively (sharing violation); a missing or
  leftover unheld file is inactive, and any other open error is logged once and treated as inactive.
- `Hub::spawn_omp_external` builds the same command as [Spawning omp](#spawning-omp) (`launch_args`,
  [launcher command](#launcher-scripts), test-host restrictions, `omp-overlay-new.yml` for new and
  `omp-overlay.yml` with `--resume` for resumed sessions), then launches it exactly like
  [Moving to a terminal](#moving-to-a-terminal) (`console_env`, `win.rs::spawn_console`). Nothing is stopped first;
  no PTY is created. The session is listed as terminal-started once omp registers. Logged at info with the pid.
- [Upgrade restore](#upgrade-restore) (`restore.rs`, `Hub::spawn_omp`), `pty.spawnShell` and `pty.moveToTerminal` are
  not affected.

### Scrollback

`omp-pty/src/scrollback.rs`: a byte ring keeping the newest N bytes (2 MiB for omp, 1 MiB for shells), grown on
demand. Eviction is byte-based, so a replayed snapshot of a full ring can begin in the middle of an escape sequence
or UTF-8 character. `total()` counts every byte ever written. GUI terminal handling: [right-panel.md](right-panel.md).

For a reopened shell, `restore.rs::seed` places saved output in the new ring before child output. It trims to the
1 MiB budget (including the reset/separator), dropping through the first newline when output was truncated or
trimmed. It preserves the normal-screen cursor around leaving the alternate screen and resetting the scroll region,
so the separator follows saved output rather than overwriting the top of the screen. It resets terminal modes,
appends **"── OMP Desktop was updated · earlier output above ──"**, and pushes the old output plus separator into
emulator scrollback with a blank viewport and cursor at home. This matches the headless ConPTY startup cursor reply;
the new prompt is separate from earlier
output. It does not use a full terminal reset that would erase scrollback. omp's old TUI frames are not seeded: the
new process resumes its journal instead. None of this restores shell variables, running commands or child processes.

### Bundled ConPTY

`portable-pty` 0.9 (`win/psuedocon.rs` `load_conpty`) loads `conpty.dll` by bare name (`LoadLibraryW`, so the exe's
own folder comes first) and uses it instead of kernel32's ConPTY when it loads. That `conpty.dll` starts the
`OpenConsole.exe` next to itself (or in `x64\` beside it) as the console host. Without `conpty.dll`, or without
`OpenConsole.exe` in either place, ConPTY **silently falls back to the Windows inbox conhost**. The host ships both
files from `vendor/conpty/` (Microsoft.Windows.Console.ConPTY, x64; version, source and hashes in
`vendor/conpty/README.md`):

- **Dev and test builds:** `crates/omp-pty/build.rs` copies them into `target\<profile>\` (next to
  `omp-desktop-host.exe` and `omp-test-session.exe`) and `target\<profile>\deps\` (cargo test binaries), so every
  binary that links `omp-pty` uses them ([development.md](development.md#bundled-conpty-in-dev-builds)).
- **Installed:** next to `omp-desktop-host.exe` in the install dir
  ([release-and-install.md](release-and-install.md#installer)).

Why: the Windows 10 inbox conhost (10.0.19041, measured on build 19045) measures emoji with VS16/ZWJ, bare 🏷 and similar
glyphs wider than omp does and ignores DECAWM-off (`CSI ?7l`), so omp's full-width footer wraps on the bottom row and
every redraw scrolls one copy of it into scrollback. OpenConsole 1.24 measures grapheme clusters like omp
(`Bun.stringWidth`) and the GUI's xterm.js graphemes provider ([right-panel.md](right-panel.md#xtermjs-terminals)),
and keeps `?7l … content … ?7h` in order.

Behavior differences of OpenConsole: its startup output is `CSI 1t CSI 6n CSI c CSI ?1004h CSI ?9001h`, and it holds
all client output for about 3 s until **DA1** (`CSI c`) is answered ([Headless query answering](#headless-query-answering)
answers it, as it answers the `CSI 6n`). `?1004h` turns on focus reporting (xterm.js sends `CSI I`/`CSI O`, which
OpenConsole consumes); `?9001h` requests win32-input-mode as the inbox conhost does.

### Headless query answering

ConPTY (created with cursor inheritance by `portable-pty`) emits `CSI 6n` at startup and holds all client output until
it receives a cursor-position report; the [bundled OpenConsole](#bundled-conpty) also emits DA1 (`CSI c`) and holds
output for about 3 s until it is answered. TUIs probe terminal capabilities too. `omp-pty/src/query.rs` scans output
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
| Host-owned omp PTY exits unexpectedly ([PTYs](#ptys)) | Error | "Session exited unexpectedly (code <n>)" (hex for codes ≥ `0x10000000`, no code when unknown) | on |
| Bridge `agent_end` without error, `willContinue` not true and `stopReason` not `"aborted"` (the user stopped it) | Completion | "Finished" | on |
| Unbridged row's turn end: [unread](#unread) busy true→false edge, once per turn | Completion | "Finished" | on |
| Bridge `handoff` `reserve` | Completion | "All accounts over <soft>% — continuing on <fromAccount> in reserve" | on |
| Bridge `handoff` `switched` | Completion | "Handoff done: continuing on <toAccount>" | on |
| Bridge `handoff` `cancelled` | Completion | "Scheduled usage-limit resume cancelled" | on |
| Bridge `handoff` `waiting` | Error | "Usage limit: every account is over the hard limit — waiting for the 5-hour reset to resume on <toAccount> in <1 h 23 min>" | on |
| Bridge `handoff` `exhausted` / `failed` | Error | "Usage limit: no account left, …" / "Usage-limit handoff failed: <error>" | on |

- Enabled per category by `settings.toasts.{ask,approval,error,completion}` ([schema](protocol.md#settings-json)).
- Bridge events held until their bridge maps to a row ([Bridge server](#bridge-server)) toast when replayed.
- Completion toasts are skipped while a GUI shows the session in a focused, visible window (`Unread::viewing`: a
  connection's `ui.viewing` names the instance, or another instance of its sessionId); other categories always show.
- Collapsing: at most one toast per (instance, category) within 5 s; Windows also replaces an earlier toast with the
  same tag (instance id) and group (`needs-input`, `error`, `completion`).
- Title: session name, else the cwd's last path component, else "OMP session"; body truncated to 200 characters + `…`.
  The unexpected-exit toast uses the row as listed when the PTY exited (else `pty:<ptyId>` and the PTY's cwd).
- Click: protocol activation `omp-desktop-host:open?instanceId=<id>` (test hosts append `&hostFile=<percent-encoded
  host.json path>`), which launches the registered handler `omp-desktop-host --activate <uri>` even after the toast's
  creator exited ([GUI activation](#gui-activation)). Only the real host registers that handler, so a test host's
  toast click runs the real host's exe, which reaches the test host through `hostFile`. A session that is gone by then
  (an unexpected exit's row always is) just brings the GUI forward.
- A test host (`OMP_DESKTOP_HOST_FILE` set) toasts only for rows it owns (`ptyId`) or whose pid has a bridge connected
  to it (unexpected exits are always its own PTYs).
- If Windows notifications are disabled for "OMP Desktop" the host only logs a warning.

## GUI activation

`Hub::activate(instance_id)` (tray Open, `--open`, `host.activate`, a `client=skill`
[visibility proposal](#model-visibility) with no id) first resolves the id against the live list
(`resolve_activation`): a listed id stays, a `pty:<ptyId>` starting id becomes the row that replaced it (same `ptyId`),
and an id no longer listed (the session ended) is dropped. Then:

- If any GUI WebSocket is connected: emit [`ui.openSession`](protocol.md#event-ui-opensession) with the id, else
  [`ui.show`](protocol.md#event-ui-show).
- Otherwise launch the GUI detached (`win.rs` `spawn_detached`, breaking away from the host's job when allowed) with
  `--open-session <instanceId>` when an id remains (`Hub::activation_gui`). GUI exe: settings `guiPath`, else
  `<exe dir>\omp-desktop.exe`, else dev builds under each exe ancestor (`target\{debug,release}\` and
  `app\src-tauri\target\{debug,release}\`). A test host launches only its own `guiPath` setting when it names an
  existing file, never the fallbacks (an installed or dev GUI would join the user's real host); without one it only
  logs a warning.

`--activate <uri>` (`activation.rs`, runs in a short-lived second process launched by the protocol handler):

1. Parse `omp-desktop-host:open?instanceId=<id>[&hostFile=<path>]` (also `omp-desktop-host://open/?…`); ids longer
   than 128 chars are ignored; other actions are rejected. Any page or app can open this URI, so `hostFile`
   (`local_host_file`) must be `<drive>:\` plus plain components ending in `host.json` (case-insensitive; `/`
   separators accepted after the drive root). UNC (`\\server\…`, `//server/…`), device and verbatim (`\\.\`, `\\?\`),
   rooted or drive-relative paths, `..` and `:` inside a component are rejected, and a rejected `hostFile` fails the
   whole activation (logged in `activation.log`, exit code 1, nothing opens) instead of falling back to the default
   host. A drive letter mapped to a network share still passes.
2. Allow any process to take the foreground (`win::allow_any_foreground`, logging whether Windows granted the handoff; tray Open does the same).
3. Pick the host file: `hostFile` from the URI, else this process's `OMP_DESKTOP_HOST_FILE`, else the default.
4. Connect with `client=activation` (3 s timeouts) and call `host.activate`.
5. If no host answers, launch the GUI directly (default data dir's `guiPath`, else `<exe dir>\omp-desktop.exe`); the
   GUI starts the host itself.

`--quit` reads `host.json`, calls `host.quit` and waits up to 10 s for the host pid to exit (not after a failed restore
save, exit 4); an absent or stale `host.json` (nothing listening) counts as "not running" (exit 0). Installer usage:
[release-and-install.md](release-and-install.md).

## Unread

`unread.rs` maintains `LiveSession.unread`: the agent finished a turn that no GUI has shown yet.

- Turn end: bridge `agent_end` with `willContinue` not true (bridged sessions); for unbridged rows the registry `busy`
  edge true→false (a row that loses its bridge starts a fresh baseline). Signals for one session within 2 s count as
  one turn. Only edges count, so nothing is marked at startup. `Unread::observe` returns the unbridged rows whose turn
  just ended (whether or not they were already unread or viewed); the merger raises their Completion
  [toast](#toasts).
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
- Automations: only journals in those bucket directories are listed, and omp journals carry no automation marker, so
  an automation that runs omp (scheduled task, cron job, watcher script) keeps its sessions out of Previous Sessions
  by where it stores them. `--session-dir <dir>` makes omp write `<dir>\<timestamp>_<id>.jsonl`; a `<dir>` outside
  every store's `sessions` dir is never listed, while one directly inside a `sessions` dir is a bucket and is listed.
  `--no-session` writes no journal at all. Without either, the automation's sessions fill Previous Sessions like any
  other.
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
- Live subagent images: [`session.imageBlob`](protocol.md#session-imageblob) uses `read_image_blob`, sharing the
  transcript's private `BlobResolver` rather than a second filesystem reader. Authority comes from the current
  live row's matching authenticated bridge, not GUI paths or profile guesses; custom agent directories work.
  Canonical file containment and bounded reads protect that store, even if a file grows after metadata inspection.
  File I/O and base64 encoding use a blocking worker, not a Tokio runtime worker. View-only reads do not require
  mutation permission. Wire fields, budgets, failure statuses and GUI hydration bounds live only in the protocol.
- Lenient parsing (`record.rs`): records with invalid UTF-8 or lone surrogate escapes are repaired and parsed again,
  matching `JSON.parse` behavior.

## Auth broker

OMP profiles can share one credential pool through `omp auth-broker serve` (plain HTTP, default
`http://127.0.0.1:8765`). The local broker runs under the Windows scheduled task `OMP Auth Broker` (set up by
`scripts/auth-broker/`), which owns its lifecycle. The host never runs `omp auth-broker serve` itself; it only checks
health and, before a launch, asks Task Scheduler to start the task. `broker.rs`:

- **Which profiles use a broker** (`profile_broker_url`, omp's `resolveAuthBrokerConfig` precedence):
  `OMP_AUTH_BROKER_URL` from the host's environment when non-empty (a test host ignores it: its launches drop every
  `OMP_*`/`PI_*`), else `auth.broker.url` in the profile's agent dir, `<base>\agent` for `default` and
  `<base>\profiles\<name>\agent` otherwise (`<base>` as in [Registry polling](#registry-polling)). Only the first
  existing file of `config.yml`, `config.yaml` is read. The key may be nested (`auth: broker: url:`) or a literal
  dotted key (`auth.broker.url:`); nested wins, and a missing nested segment falls back to the literal key. A value
  that names an environment variable resolves to its value; a `!command` value is not run and counts as no broker;
  a non-string or empty value is no broker. An unreadable file, invalid YAML or a non-mapping root is logged and the
  launch is not checked (omp then reports the bad config itself).
- **Health probe:** `GET <url>/v1/healthz` (the URL's path prefix kept, trailing `/` dropped) over a plain TCP
  socket, 2.5 s deadline. Healthy = HTTP 200 with a JSON body whose `ok` is `true`; `version` is reported when
  present. Only `http://` URLs are probed. A refused connect to a loopback port takes about 2 s on Windows.
- **Before a launch** (`before_launch`; `pty.spawnOmp`, restored omp sessions, `pty.moveToTerminal`): profiles
  without a broker return at once, so their launch is not delayed. Otherwise the URL is probed (a probe of the same URL
  younger than 3 s is reused). If it is down and the URL's host is loopback (`localhost`, `127.0.0.0/8`, `::1`), the
  host runs `%SystemRoot%\System32\schtasks.exe /Run /TN "OMP Auth Broker"` (no window, 10 s deadline) and probes
  again every 250 ms (each probe with its full 2.5 s deadline) until it answers or 15 s have passed (the task needs
  about 5-10 s to bring the broker up, and an omp whose broker is down and has no fresh snapshot cache fails at
  startup). A failed start is not repeated for 60 s; launches in between only probe. Checks are
  serialized, so a restore of many sessions starts the task at most once. The launch always proceeds. If the broker is
  still down, the host logs a warning and emits [`broker.warning`](protocol.md#event-broker-warning) to every GUI.
- **Status poller** (`run`): while at least one GUI is connected, every 15 s, and at once when a GUI connects or
  after `settings.set`, it lists the profiles that use a broker (`default` plus every `<base>\profiles\<name>` with an
  `agent` dir) and probes the watched URL: setting `authBrokerUrl`, else `http://127.0.0.1:8765`. With
  `authBrokerMonitor: false` nothing is probed and the status says `enabled: false`. A changed status is emitted as
  [`broker.status`](protocol.md#event-broker-status), and [`broker.status`](protocol.md#broker-status) returns the
  last one. A pre-launch probe of the watched URL updates it too.

## Usage limits

`usage.rs` `accounts` answers [`usage.accounts`](protocol.md#usage-accounts) (the GUI's Settings → Usage limits tab and
New session dialog).
It needs an omp executable (`Hub::omp_path`; none = the method fails), lists the profiles like the auth broker does
(`broker::list_profiles`: `default` plus every `<base>\profiles\<name>` with an `agent` dir), and runs, for every
profile at once:
```text
omp --profile <p> usage invalidate --no-extensions   # only when force: true (best-effort)
omp --profile <p> usage --json --no-extensions
```

- **Launch:** built by `omp_command` exactly like a session's omp (`.cmd`/`.bat` through `cmd.exe`, `.ps1` through
  PowerShell), but as a plain child process: stdin null, stdout/stderr piped, no console window (`CREATE_NO_WINDOW`),
  killed when dropped. Its environment drops the same variables as a session launch (`omp_env_remove`, including every
  `OMP_*`/`PI_*` on a test host with `--test-spawn-dir`); no TUI or host-file variables are added.
- **Timeout:** 45 s per `omp usage` invocation; since all profiles run concurrently the call takes about as long as the slowest one.
- **omp's side:** omp normally answers from its own 5-minute usage cache in the profile's `agent.db` and otherwise fetches
  from the providers (Anthropic retries failures, so a run can take several seconds). Passing `force: true` runs
  `omp --profile <p> usage invalidate --no-extensions` first (ignoring non-zero exits so older omp builds still work)
  to force a live provider fetch. It writes that cache and may refresh near-expiry OAuth tokens through its lease
  protocol, which is safe alongside running sessions. This happens against the user's real profiles even on a test host
  ([development.md](development.md#testing-safety-rules)).
- **Errors:** per profile, never failing the call: a start failure, the timeout, a non-zero exit (first non-empty
  stderr line, else `exit code N`; omp exits 1 on an auth-broker error or a bad profile) or unparsable stdout becomes
  that profile's `error`. omp exits 0 whenever it prints JSON, also when single accounts failed.
- **Credential stores** (`credential_stores`, unit-tested): before the runs, each profile's store is resolved from its
  broker URL (`broker::profile_broker_url` with the launch environment, keyed by `broker::url_key`) and the
  `auth-broker.token` of the profile the broker serves from; it qualifies each account's `credential`
  ([protocol.md](protocol.md#usage-accounts)).
- **Normalizing** (`normalize`, pure and unit-tested): which limits count as the 5-hour/7-day windows or balances,
  labels and ordering are specified in [protocol.md](protocol.md#usage-accounts).

## Settings

`settings.rs` loads `settings.json` once at startup and keeps the object in memory; `settings.set` writes the file then
swaps the cache, keeping the host-owned `modelVisibility` ([Model visibility](#model-visibility)), which only
`models.visibility.approve` writes. The host reads the cached values live: `toasts.*` per toast, `ompPath`/`bridgePath` per spawn and
`host.info`, `terminalShell` per shell spawn (including restored terminals) and `host.info`, `guiPath` per GUI launch,
`authBrokerUrl`/`authBrokerMonitor` per broker status poll ([Auth broker](#auth-broker)), `localRelay.upstream` on
every `settings.set`. `localRelay.enabled` is read once at startup ([Lifecycle](#lifecycle)).
`--activate` without a running host reads the default data dir's file directly.
Schema: [protocol.md](protocol.md#settings-json).

## CLI flags

| Flag | Effect |
|---|---|
| `--background` | Default mode (used by the login Run entry and GUI bootstrap); no-op |
| `--open` | Open or focus the GUI once the host runs; forwarded to an already-running host |
| `--headless` | No tray; also log to stderr; quit with Ctrl+C or a `quit` line on stdin. A test host also accepts the TEST ONLY stdin line `relay drop-upstream` ([stdin lines](protocol.md#headless-stdin)) |
| `--omp PATH` | omp executable or launcher script (`.cmd`/`.bat`/`.ps1`), made absolute; default per [Spawning omp](#spawning-omp) |
| `--bridge PATH` | `omp-desktop-bridge.ts` (made absolute) |
| `--test-spawn-dir DIR` | TEST ONLY: spawned omp gets `--no-extensions --no-skills --thinking off --model <test model> --session-dir DIR\pty-<ms>`; DIR is indexed as a history store |
| `--test-model MODEL` | TEST ONLY: model for `--test-spawn-dir` launches. Default `github-copilot/gpt-6-luna` (GitHub Copilot GPT-6 Luna, the same default as `omp-test-session --model`) |
| `--test-history-dir DIR` | TEST ONLY, repeatable: extra history store (root of bucket dirs) |
| `--test-only-own` | TEST ONLY: list, link, call and toast only host-owned omp PTYs and sessions bridged to this host |
| `--activate URI` | Toast protocol activation ([GUI activation](#gui-activation)) |
| `--quit` | Stop the running host like tray Quit, then wait up to 10 s for its pid to exit; no host is success |
| `--restore` | Requires `--quit`: capture sessions/terminals for the next host start ([Upgrade restore](#upgrade-restore)); if the save fails the host keeps running and the exit code is `4` |
| `--wait-idle SECS` | With `--quit` (default `0`) or `--apply-update` (default `600`): client-side wait, whole nonnegative seconds; `0` skips polling (with `--if-busy abort`: one check) |
| `--if-busy quit\|abort` | With `--quit` (default `quit`) or `--apply-update` (default `abort`): when sessions are still busy after the idle wait (wait `0`: busy at one immediate check), quit anyway or exit `3` without sending quit |
| `--apply-update DIR` | Apply the prepared update in stage `DIR` ([Applying an update](#apply-update)); excludes `--quit`; needs `--expect-commit` and `--expect-mode` |
| `--expect-commit SHA` | Needs `--apply-update`: the confirmed 40-hex commit; a stage for another commit exits `5` with nothing changed |
| `--expect-mode GuiOnly\|Full` | Needs `--apply-update`: the confirmed mode; a stage of the other mode exits `5` with nothing changed |
| `--install-dir DIR` | TEST ONLY, needs `--apply-update`: install dir to update instead of the resolved one |
| `--host-arg ARG` | TEST ONLY, needs `--apply-update`, repeatable: appended to the started host's `--background` command line (e.g. `--test-only-own`) |
| `-V`, `--version` | Print the build stamp and exit `0`, before paths, logs, mutex or WebSocket work ([Build stamp](#build-stamp)) |
| `-h`, `--help` | Print usage and exit 0 |

TEST ONLY flags need a test `OMP_DESKTOP_HOST_FILE`; on the real host file they exit `2`
([Single instance](#single-instance)).

Without `--test-spawn-dir`, `pty.spawnOmp` launches **real** omp sessions (real profile, extensions, model, session
dir), even on a test host. Safe test-host recipes: [development.md](development.md#isolated-test-host).

With a nonzero idle wait, the quit client polls [`sessions.list`](protocol.md#sessions-list) roughly once a second
using fresh activation connections. Only host-owned omp rows count: an active turn **or waiting for input** counts
as busy. Unknown busy state is reported once and not waited on, unless the row requires input. Waiting output names
the sessions and repeats on change or every 10 s. On timeout, abort leaves the host and its sessions untouched;
quit interrupts them. With wait `0`, `--if-busy abort` checks exactly once and aborts if a session is busy then;
`--if-busy quit` does not poll. If polling fails, the client falls through to the quit attempt rather than aborting.
Connect/reply deadlines are 3 s, except quit replies allow 15 s for capture.

The final stdout line says no host was running, or which pid stopped and whether capture succeeded
(`; restore saved: <o> sessions, <s> terminals`) or the old host predates restore (`; running host predates restore,
sessions not saved`, exit `0`). A failed save prints `restore NOT saved: <error>; host left running` and exits `4`:
the host did not quit and its sessions keep running. A pre-feature running host can be idle-polled by the new client
but cannot save its sessions.

### Build stamp

`--version` / `-V` prints one line:

```text
omp-desktop-host <crate-version> commit=<40-hex|unknown> dirty=<true|false|unknown>
```

For a release GUI-subsystem exe, capture stdout through a pipe, for example
`& "$env:LOCALAPPDATA\OMP Desktop\omp-desktop-host.exe" --version | Out-String`.
`build.rs` uses a valid `OMP_DESKTOP_BUILD_COMMIT` first; `OMP_DESKTOP_BUILD_DIRTY` `1`/`0` becomes true/false
(otherwise unknown). Without a valid supplied commit it asks Git; without usable Git/repository data it reports
unknown. `scripts/build-release.ps1` supplies authoritative release values, including untracked files. Development
builds watch existing Git HEAD/ref/packed-ref paths (worktree-aware), not every working-tree edit, so their dirty stamp
can be stale. The same stamp is exposed by [`host.info`](protocol.md#host-info). The GUI exe has no commit stamp.

## Environment variables

| Variable | Read by | Effect |
|---|---|---|
| `OMP_DESKTOP_HOST_FILE` | host, GUI, bridge | Absolute `host.json` path; any file other than the real `%LOCALAPPDATA%\OmpDesktop\host.json` isolates a test host (data dir = its directory, per-path mutex, no login autostart, no autostart toggle, no toast AUMID or protocol handler registration, toasts only for own sessions). Naming the real file means the real host ([Single instance](#single-instance)). The GUI never launches a host when it is set, and a test GUI (`OMP_DESKTOP_INSTANCE`) keeps its state in `gui-<suffix>\` next to it |
| `OMP_DESKTOP_LOG` | host | `tracing` filter (default `info`) |
| `OMP_DESKTOP_BUILD_COMMIT`, `OMP_DESKTOP_BUILD_DIRTY` | host `build.rs` | Build-time stamp overrides; set by `build-release.ps1`, not runtime configuration ([Build stamp](#build-stamp)) |
| `OMP_DESKTOP_DEV_PORT` | host (also `app/vite.config.ts` and the `npm run tauri` wrapper `app/scripts/tauri.mjs`) | Dev only: the WebSocket additionally accepts the `Origin` a browser sends for `http://localhost:<value>` (`http://localhost` for 80; `ws.rs` `DEV_ORIGIN`, read once at the first handshake; values that are not a port number are ignored). `http://localhost:1420` is always accepted. Lets a dev GUI served by Vite on another port connect ([protocol.md](protocol.md#connection-and-auth)) |
| `OMP_AUTH_BROKER_URL` | host | When non-empty, every profile's launches count as using this auth broker, exactly as omp itself resolves it ([Auth broker](#auth-broker)); not set or changed by the host |
| `LOCALAPPDATA` | host | Default data dir and `%LOCALAPPDATA%\omp\omp.exe`; must be absolute |
| `USERPROFILE`, `PI_CONFIG_DIR` | omp-registry, omp-history | OMP base config root `<home>\<PI_CONFIG_DIR or .omp>`; `<home>` is `USERPROFILE`, else the profile folder Windows reports ([Registry polling](#registry-polling)) |
| `PATH`, `SystemRoot`, `ComSpec` | host | Locate omp (`omp.exe`/`.cmd`/`.bat`/`.ps1`), `pwsh.exe`/`powershell.exe`, a bare `terminalShell` name, and `cmd.exe` for `.cmd`/`.bat` launchers |

Set on spawned omp: `OMP_DESKTOP_HOST_FILE` (always this host's file, inherited by every process the session starts),
`OMP_DESKTOP_LAUNCH_LINE` when omp is a `.cmd`/`.bat` launcher ([Launcher scripts](#launcher-scripts)), and the
[TUI environment](#tui-environment).
`OMP_DESKTOP_INSTANCE` is GUI-only ([development.md](development.md#isolated-test-host)).

## Tests

| Test | What it touches |
|---|---|
| `cargo test -p omp-desktop-host` | Unit tests; temp files only, except `integration::tests::autostart_toggle_roundtrip`, which creates and deletes the HKCU Run value `OmpDesktopHostTest<pid>` (never `OmpDesktopHost`). Relay wiring tests: `main.rs` overlay text and the shutdown relay wait run from outside the runtime, `settings.rs` `localRelay` defaults, `ws.rs` relay origins per build, and `hub.rs` concurrent `settings.set`; the relay ones bind an ephemeral loopback port (no rooms, no upstream dial). Model visibility: `visibility.rs` classifier/policy/evaluation tables, `hub.rs` approval/stale/ownership on a temp settings file, `ws.rs` skill allowlist and `models.*` error codes (no bridge) |
| `cargo test -p omp-relay` | Relay and upstream-bridge tests on ephemeral loopback ports with a mock upstream ([Local Collab relay](#local-collab-relay)) |
| `cargo test -p omp-registry` | Unit tests + `tests/registry_live.rs` against mock pipe endpoints |
| `cargo test -p omp-history` | Unit tests + `tests/history.rs` on temp dirs |
| `cargo run -p omp-history --example history_smoke [BASE]` | Read-only scan of the real omp config root (default `<USERPROFILE or HOME>\<PI_CONFIG_DIR or .omp>`) |
| `cargo test -p omp-pty` | Unit tests + `tests/conpty.rs` with `cmd.exe` children, run in the bundled ConPTY that `build.rs` copies next to the test exe (`bundled_conpty_startup_da1_is_answered_headless` fails if it was not loaded or DA1 went unanswered) |
| `node crates/omp-desktop-host/smoke/host-smoke.mjs [--omp-session [--prompt]] [--toast] [--idle-seconds N]` | Starts an isolated debug host (`--headless --test-spawn-dir`) and drives the WebSocket and bridge pipe; real sessions are only listed |
| `node crates/omp-desktop-host/smoke/restore-smoke.mjs [--prompt]` | Multiple isolated `--test-only-own` hosts: idle abort, restore/consume, shell replay, omp journal resume/no-journal skip, and stale/foreign guards; no model call unless `--prompt` ([development recipe](development.md#restore-smoke)) |

Rules for running hosts and sessions safely: [development.md](development.md#testing-safety-rules).

## Changing the host

- New or changed WebSocket method/event, bridge message, or data-file field: update `ws.rs`/`hub.rs`/`bridge.rs`,
  the GUI types in `app/src/host/types.ts`, and [protocol.md](protocol.md) in the same change.
- New file in the data dir: add it to [Data directory](#data-directory) and, if it has a schema,
  [protocol.md](protocol.md#data-files).
- Anything that kills or restarts the host (installer, tests against the real host) ends every GUI-started omp
  session still owned by the host; check `pty.list` first.

## Known limitations

- Host-owned PTYs die with the host (see [Lifecycle](#lifecycle)); [upgrade restore](#upgrade-restore) recovers journals
  and shell output, not live processes or interrupted turns. First-upgrade/version-bump caveats are documented in
  [release-and-install.md](release-and-install.md#upgrade-any-change-outside-the-gui).
- A host started without `OMP_DESKTOP_HOST_FILE` (for example a dev build launched by a dev GUI) is a real host and
  re-registers the HKCU toast protocol handler and AUMID icon to itself; test hosts never register
  ([Tray and autostart](#tray-and-autostart)).
- Bridge events that arrive before their row exists are replayed without toasts, and only after the next list change.
- A lagging WebSocket connection loses broadcast events other than `sessions.changed`
  ([protocol.md](protocol.md#envelope)).
- Binary input frames are not checked against the connection's attachments; any authenticated client can type into
  any PTY.
- `settings.set` reports write failures as `bad_request`.
- The auth broker check does not run `!command` config values, does not read omp's profile `.env` files, and probes
  only `http://` URLs; such profiles launch without a check.
- Log rotation happens only at startup.
- Without `conpty.dll` + `OpenConsole.exe` next to the host exe (deleted files, a non-x64 build), PTYs silently use
  the Windows inbox conhost; on Windows 10 omp's footer then piles up in Raw OMP when it holds wide emoji. Only the
  startup [log line](#logging) tells.
- When omp is a launcher script or shim, `PtyInfo.pid` is the launcher's pid until omp's registry row or bridge is
  seen ([PID join](#launcher-scripts)).
- The host relies on omp's current CLI flags (`launch --profile --cwd --config`, `-e`, `--resume`/`--restore`, test
  flags) and env names (`OMP_PROFILE`, `PI_PROFILE`, `PI_CODING_AGENT_SESSION_DIR`, `PI_CONFIG_DIR`); no compatible
  omp range is declared ([architecture.md#known-limitations](architecture.md#known-limitations)).
