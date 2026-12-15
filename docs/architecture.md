# Architecture

OMP Desktop is a Windows desktop front end (Windows 10 version 1809 or later, x64, with the WebView2 Evergreen runtime; see [known limitations](#known-limitations)) for [oh-my-pi](https://github.com/can1357/oh-my-pi) (`omp`) coding-agent sessions. It lists every live `omp` session on the machine, shows each one as a chat, steers it (prompts, model, thinking level, commands, snippets, browser target), starts and resumes sessions in host-owned terminals, and raises Windows notifications. This document covers the moving parts and how they connect: processes, data flows, repo layout, files on disk, the security model, design decisions, and known limitations. Each component has its own doc (see [README](README.md)). Wire formats are defined only in [protocol.md](protocol.md).

**Source of truth**

- `Cargo.toml` (workspace), `crates/*/src/lib.rs`, `crates/omp-pty/src/launch.rs`, `crates/omp-pty-holder/src/{lib,main,protocol,security,server,client}.rs`, and `crates/omp-desktop-host/src/{main,config,hub,ws,bridge,sessions,activation,restore,update_gate,usage}.rs`
- `app/src-tauri/src/{lib,host_bootstrap,window,browser_pane,drop_files}.rs`, `app/src-tauri/src/stt/{mod,model,capture,session,pipeline}.rs`, `app/src-tauri/src/panes/{worktree,worktree_rule}.rs`, `app/src-tauri/src/panes/lsp/{mod,server,rpc,spawn}.rs`, `app/src-tauri/{tauri.conf.json,tauri.release.conf.json,build.rs,capabilities/default.json}`
- `app/src/host/client.ts`, `app/src/state/restore.ts`, `app/src/panes/store.ts`, `app/src/session/{runtime,runtimeCore}.ts`, `app/src/panes/browser/manager.ts`
- `bridge/omp-desktop-bridge.ts` (header and default export), `bridge/package.json`, `bridge/skills/{omp-desktop-models,omp-desktop-session-links,omp-desktop-automations}/SKILL.md`
- `packages/collab-client/src/{index,link,codec,socket,wire}.ts`
- `scripts/{build-release,update,update-plan,prepare-update,install-swap}.ps1`, `app/src-tauri/nsis/hooks.nsh`
- `.omp/skills/omp-desktop-update/SKILL.md`, `.omp/skills/omp-desktop-update/scripts/{run.ps1,inspect.mjs}`

**Last verified against commit `3bee9c0`** (chat image reads; other sections as of `7d926f3` or earlier).

## Overview

Three programs in this repo work together. All of them talk to `omp` processes that the user (or the host) runs:

| Component | What it is | Code | Doc |
|---|---|---|---|
| **Host** | `omp-desktop-host.exe`. Rust background process with a tray icon that starts at login. It owns session discovery, the bridge server, ConPTY terminals, the local Collab relay, toasts, unread marks, the previous-session index, and settings storage. | `crates/omp-desktop-host` + `crates/omp-registry`, `crates/omp-history`, `crates/omp-pty`, `crates/omp-relay` | [host.md](host.md) |
| **GUI** | `omp-desktop.exe`. Tauri v2 app (React/TS frontend in WebView2). Session list on the left, chat in the middle, tabbed right panel. Closing the window only hides it. | `app/` + `packages/collab-client` | [gui.md](gui.md), [right-panel.md](right-panel.md) |
| **Bridge** | `omp-desktop-bridge.ts`. An `omp` extension loaded into every interactive `omp` process. It exposes controls that only the session itself can perform, and the agent tool `desktop_models` plus the `omp-desktop-models` skill for proposing model-visibility changes. | `bridge/` | [bridge.md](bridge.md) |

External dependencies:

- **OMP Collab:**
  - the local discovery registry under `~/.omp/run/collab-hosts`;
  - the Collab relay, which carries the end-to-end-encrypted session stream that the GUI renders: the host's own [local relay](host.md#local-collab-relay) at `ws://127.0.0.1:47862` for host-spawned sessions and terminal profiles that name it, else `wss://my.omp.sh` (omp's default) or the session's `collab.relayUrl`. The local relay bridges each room to `wss://my.omp.sh`, so phones still join there.
- **WebView2:** hosts the app UI and the per-session browser panes.
- **`git`** and **a VS Code-family editor** (VS Code, VS Code Insiders, Cursor, VSCodium or Windsurf): used by the right panel; `git` also by the left pane (worktree nesting, New worktree, Remove worktree).
- **Language servers** (optional): `typescript-language-server` (npm, with `typescript` 6; TypeScript 7 has no `tsserver.js`) and `roslyn-language-server` (.NET tool), for the Files tab's code navigation. The GUI offers to install a missing one.
- **Speech-to-text** (optional): [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (onnxruntime included) is linked statically into `omp-desktop.exe`; the NVIDIA Parakeet TDT 0.6B v2 English (int8) model and Silero VAD are downloaded from the official sherpa-onnx GitHub release on first use, after the user agrees.
- **Feedback** (optional): the [feedback dialog](gui.md#send-feedback) posts directly over HTTPS to the project’s fixed Cloudflare endpoint. No local Git, GitHub account, CLI or project credential is required.
- **Anonymous intake:** `services/feedback/` runs separately on Cloudflare Workers. A SQLite Durable Object tracks write claims and quotas, stores screenshots by SHA-256, and creates public GitHub issues and image comments with a repository-scoped secret. It does not publish the reporter’s address or the private retry identifier. Cloudflare sees the source IP; hourly quotas use its rotating digest. Images and receipts persist independently of issue closure. [Setup and operating limits](development.md#feedback-service), [wire contract](protocol.md#anonymous-feedback).

## Process model

```mermaid
flowchart LR
  subgraph PC["Windows user session"]
    GUI["omp-desktop.exe<br/>Tauri GUI + app WebView2"]
    Host["omp-desktop-host.exe<br/>tray / --headless"]
    OmpT["omp started in a terminal<br/>+ bridge extension"]
    OmpH["omp in host ConPTY<br/>+ bridge extension"]
    Shell["shell (PowerShell or terminalShell)<br/>in host ConPTY"]
    Pane["Browser pane WebView2<br/>own profile + CDP port"]
    PrPane["PR pane WebView2<br/>shared profile, no CDP"]
    LS["language servers<br/>(GUI children)"]
    LRelay["local Collab relay (inside the host)<br/>ws://127.0.0.1:47862"]
  end
  Relay[("Collab relay<br/>wss://my.omp.sh")]
  Phone["phone browser<br/>my.omp.sh"]
  GUI -- "WebSocket 127.0.0.1 /v1?token=…" --> Host
  Host -- "registry pipe: snapshot, link" --> OmpT
  Host -- "registry pipe" --> OmpH
  OmpT -- "bridge pipe: NDJSON + mutual HMAC" --> Host
  OmpH -- "bridge pipe" --> Host
  Host -- "ConPTY + job object" --> OmpH
  Host -- "ConPTY + job object" --> Shell
  OmpT -- "Collab host (sealed), profile collab.relayUrl" --> LRelay
  OmpT -. "Collab host (sealed), profile without relayUrl" .-> Relay
  OmpH -- "Collab host (sealed), overlay collab.relayUrl" --> LRelay
  GUI -- "Collab guest (sealed)" --> LRelay
  LRelay -- "upstream role=host per room (localRelay.upstream)" --> Relay
  Phone -- "Collab guest (sealed)" --> Relay
  GUI -- "child webview" --> Pane
  GUI -- "child webview" --> PrPane
  GUI -- "LSP over stdio + job object" --> LS
  OmpT -. "CDP when browser target = embedded" .-> Pane
```

| Process | Started by | Ends when | Instances |
|---|---|---|---|
| **Host** `omp-desktop-host.exe` | <ul><li>HKCU Run value `OmpDesktopHost` (`--background`) at login.</li><li>The GUI's `host_endpoint` command when no live host exists and the GUI's main window is on screen (shown, not minimized). It spawns the host detached with `--background` and waits up to 5 s for `host.json`.</li></ul> | <ul><li>Tray **Quit**.</li><li>`omp-desktop-host --quit`.</li><li>Ctrl+C, console close, or a stdin `quit` line (`--headless`).</li></ul> | One per data directory. Mutex `Local\OmpDesktopHost`; a test host uses `Local\OmpDesktopHost-<fnv1a(host file)>`. |
| Second host process: `--activate <uri>`, `--open`, `--quit` | <ul><li>Toast click (protocol handler).</li><li>A second launch.</li><li>NSIS hooks.</li></ul> | After it forwards one internal request (`host.activate` / `host.quit`) over the WebSocket as `client=activation`. | Short-lived. |
| **GUI** `omp-desktop.exe` | <ul><li>The user (Start menu, installer finish page).</li><li>The host's `activate` when no GUI is connected (`--open-session <instanceId>`).</li></ul> | <ul><li>The `app_quit` command.</li><li>The host's `ui.quit` event.</li></ul> The window close button only hides the window. | One instance (`tauri-plugin-single-instance`). `OMP_DESKTOP_INSTANCE=<suffix>` opts a test instance out. |
| GUI helper `omp-desktop.exe --console-window <pid>` | The GUI's `show_terminal` command | Right after it reports the console window | Short-lived (`terminal_window.rs`). |
| `omp` started in a terminal | The user | The user | Listed only if its config sets `collab.autoStart`. |
| `omp` owned by the host | Host `pty.spawnOmp` | <ul><li>The process exits.</li><li>`pty.kill`.</li><li>The host exits. Children are in a `KILL_ON_JOB_CLOSE` job object (`crates/omp-pty/src/job.rs`).</li></ul> | Any number. |
| Shell (`terminalShell` setting, else `pwsh`/`powershell -NoLogo`) | Host `pty.spawnShell` | Same as host-owned `omp` | Any number. |
| Pane WebView2 (Browser / PR status) | GUI `open_browser_pane` | <ul><li>`close_browser_pane`.</li><li>Same-kind pool eviction.</li><li>The GUI process exits.</li></ul> | Separate caps: 2 Browser panes (`MAX_LIVE_PANES`) and 2 PR panes (`MAX_PR_PANES`). PR panes share a profile/browser environment. |
| Language server (`typescript-language-server`, `roslyn-language-server`, or an `lsp.servers` entry) | The GUI, on the first Files-tab navigation request for a `(server id, project root)` (`panes/lsp`) | <ul><li>The GUI exits or crashes. Each server runs in its own `KILL_ON_JOB_CLOSE` job object (`panes/lsp/spawn.rs`), which ends its whole process tree.</li><li>`lsp_configure` changes its definition.</li><li>It exits on its own; the next request starts a new one.</li></ul> | One per `(server id, project root)`; no cap and no idle shutdown. |
| OMP auth broker `omp auth-broker serve` (not part of OMP Desktop) | Windows scheduled task `OMP Auth Broker` (`scripts/auth-broker/`) at logon; the host runs `schtasks /Run` on it before launching a profile whose broker does not answer ([host.md#auth-broker](host.md#auth-broker)) | The scheduled task stops it | One local broker (`http://127.0.0.1:8765`). The host never starts or stops the process itself; it only probes `/v1/healthz`. |

Host threading (`main.rs`):

- The main thread runs the tray's Win32 message loop (`tray.rs`). With `--headless` it just waits for shutdown.
- A Tokio multi-thread runtime with 2 workers runs:
  - the WebSocket server (`ws.rs`);
  - the bridge pipe server (`bridge.rs`);
  - the session merger (`Hub::run_merger`);
  - the auth broker status poller (`broker::run`);
  - the local Collab relay (`omp-relay`): accept loop, rooms and per-room upstream connections, stopped by the host's shutdown watch; shutdown waits up to 2.5 s for them to close before the runtime stops.
- `omp-registry` runs its own task (`Registry::spawn`).
- WinRT toasts run on a dedicated MTA thread (`toast.rs`).

All GUI-facing state lives in one shared `Hub` (`hub.rs`).

## Data flows

### Session discovery

1. Every interactive `omp` whose config sets `collab.autoStart: view|control` does two things (upstream `omp://collab.md`):
   - hosts a Collab room;
   - publishes `<entryId>.json` plus a private named-pipe endpoint under `<base>/run/collab-hosts`, where `<base>` is `<home>\<PI_CONFIG_DIR or .omp>` and `<home>` is `%USERPROFILE%`, else the profile folder Windows reports; without a home the host stops with an error instead of reading a relative path (`omp-registry/src/paths.rs`).
2. `omp-registry::Registry` watches that directory: it coalesces bursts for 30 ms and rescans every 10 s as a safety net. It polls each endpoint's `snapshot` (`RegistryOptions::default()`):
   - every 1 s for busy hosts, every 3 s for idle ones;
   - 800 ms timeout, 8 queries at a time;
   - a host is hidden only when its pipe is gone, its file is removed, or it answers for another process; a slow or unresponsive endpoint keeps its last snapshot.

   It never writes or prunes registry files.
3. `Hub::run_merger` wakes on a registry change, on `mark_dirty()`, or every 60 s. It debounces for 40 ms, then `sessions::merge` joins three sources into `LiveSession` rows:

   | Source | Joined on |
   |---|---|
   | Registry snapshots | — |
   | Authenticated bridge rows | `pid` + `sessionId`. The latest authenticated bridge wins. |
   | Host PTY records | omp pid: the PTY child, or for a launcher script/shim the omp process found in the PTY's process tree ([host.md#launcher-scripts](host.md#launcher-scripts)) |

   A host-spawned `omp` that has not registered yet shows as a `starting` row with `instanceId = "pty:<ptyId>"`.
4. `--test-only-own` drops every row that the host neither spawned nor has a bridge from (`retain_own`). `Unread::observe` then sets `unread`.
5. If the serialized list changed, the host does three things:
   - broadcasts `sessions.changed {live}` to every WebSocket client;
   - toasts on any rising `inputRequired`;
   - replays bridge events it held for rows that now exist.

Details: [host.md#registry-polling](host.md#registry-polling), [host.md#sessions-merge](host.md#sessions-merge), [protocol.md#livesession](protocol.md#livesession).

### Viewing and steering a session

```mermaid
sequenceDiagram
  participant G as GUI (WebView2)
  participant H as Host
  participant O as omp (registry endpoint)
  participant B as Bridge (inside omp)
  participant R as Collab relay (host's local relay, or wss://my.omp.sh)
  G->>H: session.link {instanceId, access?}
  H->>O: registry `link` (access, generation)
  O-->>H: Collab link (room id + key [+ write token])
  H-->>G: {url, access, generation}
  G->>R: join room as guest (AES-256-GCM)
  R-->>G: sealed snapshot + live frames (transcript, tools, agents, ui-request)
  G->>H: bridge.call {instanceId, method, params}
  H->>B: {id, method, params}
  B-->>H: response {id, ok, result|error}
  B-)H: state (debounced 25 ms) / event
  H-)G: bridge.state / bridge.event
```

- **Chat stream (Collab):**
  - The GUI frontend is the Collab guest. The host only fetches the link.
  - `SessionRuntime` (`app/src/session/runtimeCore.ts`, wired in `runtime.ts`) joins through `@omp-desktop/collab-client`:
    - keeps at most `MAX_JOINED = 8` sessions joined (LRU);
    - rejoins with a fresh link when the registry `generation` or `sessionId` changes, when the guest's room ended, or when a guest stays reconnecting 4 s while omp's relay link is up and nothing streams; a same-generation relay drop recovers in the existing guest, and no link is fetched while omp's relay link is down ([gui.md](gui.md#collab-join-rejoin-and-lru));
    - publishes at most one view per animation frame.
  - The rendering code is ported from collab-web (`app/src/collab-ui`, MIT).
- **Host-only controls (bridge):**
  - Covers model and role cycling, thinking level, slash commands, `prompt`, `abort`, `compact`, `rename`, snippets, cost, the browser target, and ending the session (`session.shutdown`). These go through `bridge.call`.
  - The main composer sends text and images with bridge `prompt` and `/commands` with `command.run`. Without a bridge it falls back to the Collab prompt, except that a host-owned session holds image drafts until its bridge connects (`app/src/session/LiveSessionPane.tsx`, `Composer.tsx`).
  - Subagent image chat uses the shipped bridge's existing CLI session APIs; no patched CLI or Collab protocol update is required. Text-only subagent chat and kill/revive remain on Collab. See [the bridge method contract](protocol.md#bridge-methods) and [Agent Hub](gui.md#agents).
  - Subagent journals retain image blob references. The GUI asks the host to resolve them from the image store selected by the current authenticated bridge, then renders them through the shared transcript image viewer. Read-only viewing does not require mutation permission.
- **Errors:** `no_bridge`, `timeout`, `bridge_closed`, `not_found` ([protocol.md#bridge-call](protocol.md#bridge-call)).

### Local Collab relay

1. At startup the host binds its relay on `127.0.0.1:47862` (a test host: an ephemeral port) before writing the omp overlays, and puts `collab.relayUrl: ws://127.0.0.1:<port>` into both. `localRelay.enabled: false`, or a port that stays taken, runs the host without it (overlays without `relayUrl`, `host.json` `relayPort: null`).
2. Host-spawned omp, and terminal omp whose profile sets the same `collab.relayUrl`, host their room there; `session.link` then returns a loopback link, so the GUI's Collab guest never leaves the machine and `my.omp.sh` drops no longer interrupt it.
3. For each local room the relay opens its own `role=host` connection for the same room id on `wss://my.omp.sh` (while `localRelay.upstream` is on), maps phone guests to local peer ids and forwards their sealed frames. An upstream drop reconnects with backoff and never affects the local room.
4. The GUI derives the phone link `https://my.omp.sh/#<roomId>.<secret>` from the loopback link and shows it as a QR code ([gui.md](gui.md)).

Behavior, limits and reconnect rules: [host.md#local-collab-relay](host.md#local-collab-relay); wiring and fields: [host.md#lifecycle](host.md#lifecycle), [protocol.md#host-info](protocol.md#host-info).

### Starting or resuming a session

1. The GUI's New Session dialog, or **Resume** on a previous session, calls `pty.spawnOmp {cwd, profile, resume?}`.
2. `Hub::spawn_omp` validates the input:
   - the profile name: `default` or `[a-z0-9][a-z0-9._-]{0,63}`;
   - the cwd: must be an existing absolute directory.

   It then runs:

   ```
   <omp> launch --profile <p> --cwd <cwd> --config <overlay> -e <bridge dir or file> [--resume <file>]
   ```

   in a ConPTY (a `.cmd`/`.bat`/`.ps1` launcher for `omp` runs through `cmd.exe` or PowerShell, [host.md#launcher-scripts](host.md#launcher-scripts)) with this environment:
   - `omp_tui_env()`;
   - `OMP_DESKTOP_HOST_FILE` set to this host's `host.json`, so the bridge reaches this host;
   - enclosing-agent markers removed: `OMPCODE`, `CLAUDECODE`, `AGENT`, `OMP_PROFILE`, `PI_PROFILE`, `PI_CODING_AGENT_SESSION_DIR`.

   `-e` names the bridge's directory (an omp extension package whose `package.json` loads the bridge module and whose `skills/` holds the `omp-desktop-models` skill) when the installed or repo layout is present, else the bridge file ([bridge.md#registration-in-omp-config](bridge.md#registration-in-omp-config)).

   Overlays in the data directory:

   | Overlay | Used for | Content |
   |---|---|---|
   | `omp-overlay-new.yml` | New sessions | `autoResume: false` + `collab.autoStart: control` |
   | `omp-overlay.yml` | Resume | `collab.autoStart: control` |
3. The row goes from `starting` to `live` once `omp` registers and its bridge authenticates.
4. The Raw OMP tab calls `pty.attach`, which replays the scrollback and then streams live output. While no emulator is attached, the host itself answers ConPTY's startup `CSI 6n` cursor query and the bundled OpenConsole's DA1 (`CSI c`) query (`crates/omp-pty/src/query.rs`).
5. Exited PTYs stay listed (scrollback attachable) for 5 min.

`--test-spawn-dir` adds throwaway flags (`--no-extensions --no-skills --thinking off --model <test model> --session-dir …`) and refuses to resume files outside the test dirs ([host.md#spawning-omp](host.md#spawning-omp)).

While a Full update holds `full-update.lock`, the host launches the same command in a new console window instead of a ConPTY, so the session survives the host restart that ends the update ([host.md#full-update-gate](host.md#full-update-gate)).

### Notifications and activation

1. The host raises toasts (AUMID `OmpDesktop.Host`) in three categories:

   | Category | Trigger | Default |
   |---|---|---|
   | needs input | registry `inputRequired` rising edge; bridge `ask` / `approval` | on |
   | error | bridge `prompt_error`, `agent_end` with an error, or a host-owned omp PTY exiting unexpectedly | on |
   | completion | bridge `agent_end` with `willContinue` ≠ true and not aborted; an unbridged row's busy→false edge | on |

   Each category is gated by `settings.json` `toasts.*`. Completion toasts are skipped while a GUI shows the session in a focused window. Toasts for the same session and category are collapsed within 5 s.
2. A click launches `omp-desktop-host --activate "omp-desktop-host:open?instanceId=…"` through the HKCU protocol handler. That second process connects with `client=activation` and calls `host.activate`.
3. `Hub::activate` then picks one of two paths:
   - **A GUI is connected:** emits `ui.openSession {instanceId}`, or `ui.show` when there is no instance.
   - **No GUI is connected:** launches `omp-desktop.exe --open-session <id>`.
4. Tray **Open** follows the same path. Tray **Quit** and `--quit` emit `ui.quit` so that a visible GUI does not relaunch the host.

Details: [host.md#toasts](host.md#toasts), [host.md#gui-activation](host.md#gui-activation).

### Unread marks

The host marks a session unread at turn end. A turn end is either:

- a bridge `agent_end` without `willContinue`; or
- for unbridged rows, a registry `busy` true→false edge (2 s dedupe).

The mark is skipped if some GUI connection reports that row as viewed. Each connection reports with `ui.viewing {instanceId, focused}`; a row counts as viewed when it is selected in a focused, visible window. When a row becomes viewed, its existing mark clears. Marks are keyed by `sessionId`, persisted to `unread.json`, and pruned 5 min after the session leaves the list ([host.md#unread](host.md#unread)).

### Usage-limit handoff

The usage-handoff extension (`extensions/usage-handoff/`, loaded into omp next to the bridge) watches the current account's 5-hour window against a `soft` and a `hard` limit: at `soft` it hands the session over to another pooled account below `soft` or keeps working on the current one in reserve; at `hard` it hands over to an account below `hard`, else writes handoff docs, stops work and waits for the earliest 5-hour reset before resuming in a new session (policy details in [`../extensions/usage-handoff/README.md`](../extensions/usage-handoff/README.md)). It reports progress that OMP Desktop shows:

1. The extension emits each phase on omp's in-process `pi.events` channel `usage-handoff:status` ([HandoffStatus](protocol.md#handoffstatus)).
2. The bridge (same process, same bus) filters the payload to the contract fields and sends a `handoff` bridge event; it keeps the last one and re-sends it after reconnecting, because the handoff replaces the session ([bridge.md](bridge.md#usage-limit-handoff-relay)).
3. The host keeps the latest status per omp pid (the `sessionId` changes during the handoff), emits [`handoff.status`](protocol.md#event-handoff-status), puts it on `LiveSession.handoff`, and toasts reserve, waiting, cancellation and outcomes ([host.md](host.md#usage-limit-handoff)).
4. The GUI shows a banner in the session pane with phase, accounts, usage, the resume countdown and clickable handoff docs, a badge in the session list, and notices ([gui.md](gui.md#usage-limit-handoff)).

Usage windows themselves come from the bridge's own `fetchUsageReports()` ([bridge.md](bridge.md#subscription-usage)).

### Usage limits of all accounts

1. Settings → **Usage limits** and the **New session** dialog in the GUI call [`usage.accounts`](protocol.md#usage-accounts) ([gui.md](gui.md#usage-limits)).
2. The host spawns one short-lived `omp --profile <p> usage --json --no-extensions` per profile (`default` plus every named profile), all at once, with a 45 s timeout each; omp answers from its own usage cache or fetches from the providers ([host.md#usage-limits](host.md#usage-limits)).
3. The host reduces each profile's JSON to one row per account with its 5-hour and 7-day window, or a per-profile error, and returns them grouped by profile.

### Embedded browser

1. Per session, the GUI lazily creates a **Browser** child WebView2 with:
   - its own profile `%LOCALAPPDATA%\OmpDesktop\browser\<paneId>` (a test GUI uses `browser\<paneId>` in its own state folder);
   - `--remote-debugging-port=<free loopback port>`.
2. It then calls bridge `browser.setTarget {mode:"embedded", cdpUrl}`, so the session's OMP browser tool drives that pane over CDP.
3. **Relay mode** (`{mode:"relay"}`) hands the browser back to OMP's browser relay instead.
4. When a Browser pane is evicted or closed, its session falls back to OMP's default browser unless relay is chosen.

The **PR status** tab creates a different per-session child WebView2 in a separate two-pane pool. All PR panes share `%LOCALAPPDATA%\OmpDesktop\pr-browser\` (a test GUI uses `pr-browser\` in its own state folder), with identical browser arguments and no debugging port. They are not an OMP browser target: no CDP or relay binding, and opening/closing them never retargets the agent. The shared profile persists across closes, eviction and session end.

Details: [right-panel.md#browser](right-panel.md#browser), [right-panel.md#pr-status](right-panel.md#pr-status), [bridge.md#browser-target](bridge.md#browser-target).

### Files, Changes, Terminal

These panes split across the two processes:

| Panes | Runs where | How |
|---|---|---|
| Files, Changes | GUI process | Tauri commands (`app/src-tauri/src/panes/*`: `fs_*`, `git_*`, `open_in_vscode`, `find_vscode_editor`, `lsp_*`), scoped to the session's cwd. They never go through the host. |
| Terminal, Raw OMP | Host | Host PTYs (`pty.spawnShell`, `pty.attach`). Each terminal survives GUI restarts. |

Details: [right-panel.md](right-panel.md).

### Code navigation

1. In the Files tab the user asks for a definition (F12, Ctrl+click, Ctrl+hover, Peek), references (Shift+F12), implementations (Ctrl+F12), or the files that use a file (tree context menu).
2. The UI has already pushed the `lsp.servers` setting (host `settings.json` → GUI settings store → Rust) with `lsp_configure`. It calls `lsp_request` or `lsp_file_references` with the Files root, the file's absolute path and the editor's current text when the file is open in an editor (otherwise `null`, and the backend reads the file from disk).
3. The Rust side picks the server by file extension and the project root by root markers (searched from the file up to the drive root; the Files root when none matches). If no server runs for that `(server id, project root)`, it starts one: spawn inside a job object, LSP `initialize`, and for C# a wait of up to 120 s for Roslyn's project load. State changes reach the UI as `lsp-status` events.
4. Holding the document's operation lock (so no other sync or close of it interleaves), the backend syncs the document (`didOpen`, or `didChange` when the text changed) and runs the LSP request or requests. A document read from disk is closed again afterwards. Results return as absolute paths with 0-based positions, a preview line and `inRoot`.
5. The UI opens a single definition in the Files tab at its position, or lists the results in the References panel. A missing server becomes an install offer (for Go to Definition only after an explicit F12, click or menu choice, not a Ctrl+hover preview); `lsp_install` runs only after the user confirms.

Nothing goes through the host or the bridge. Details: [right-panel.md#code-navigation](right-panel.md#code-navigation).

### Dictation (speech to text)

Everything runs inside the GUI process (`app/src-tauri/src/stt/`); the host and the bridge are not involved, and the composer inserts the text itself ([gui.md](gui.md)).

1. **Model setup** (`stt_download`, after the user agrees): the GUI streams `sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2` (460 MB) and `silero_vad.onnx` (0.6 MB) from the sherpa-onnx `asr-models` GitHub release over HTTPS (Windows TLS with the system certificate store; proxy from `ALL_PROXY`/`HTTPS_PROXY`/`HTTP_PROXY`, else the Windows proxy server setting, not PAC scripts), checking size and SHA-256 while downloading, into a temp file next to the model folder. Connecting and every read are bounded (15 s / 30 s), so a stalled transfer fails and Cancel always takes effect; the whole body has no time limit. It unpacks only the model files (pure-Rust bzip2 + tar), checks each installed file against its SHA-256 pinned in `model.rs`, stops any dictation, checks Cancel a last time, and renames the staging folder into place (an existing model is moved aside first and restored if the rename fails). Temp files (`.parakeet-tdt-0.6b-v2-int8-<pid>.tar.bz2.part`, `.staging`, `.old`) are removed on every outcome, and leftovers of a GUI that was killed mid-download are removed by the next download or `stt_delete_model` (a moved-aside complete model whose swap never finished is put back by the next download). Progress, cancel and errors go to the UI as `stt://download` events. `stt_validate` transcribes a bundled 6.6 s LibriSpeech clip and compares it with its known text (at least 80 % of the words, in order) and checks that Windows has a default microphone.
2. **Dictation** (`stt_start` … `stt_stop`): a worker thread opens the microphone with cpal (WASAPI shared mode, the device's default format), downmixes active channels to mono and passes chunks through an in-memory channel. It loads the model (audio captured meanwhile is queued, not lost), resamples to 16 kHz, and feeds Silero VAD in 32 ms windows (threshold 0.3, min speech 0.15 s). While speech is detected the segment so far is re-decoded with Parakeet TDT after every 300 ms of new audio (`stt://partial`); a 0.5 s pause (or 20 s of continuous speech) ends the segment, which is decoded once more as `stt://final`. An input level goes out about 20 times a second (`stt://level`). Dictation ends on `stt_stop`, a new `stt_start`, model deletion or re-download, the idle timeout (`stt_start`'s `idleTimeoutMs`, changed in place by `stt_set_idle_timeout`, counted from the last detected speech), or a capture error; the segment in progress is decoded as a last `stt://final` before the single `stt://stopped`. The model is unloaded when dictation ends.

Audio is never written to disk or sent anywhere; only the model download uses the network. Events go to the `main` webview only (`emit_to`), never to browser panes.

## Repo map

| Path | Contents |
|---|---|
| `Cargo.toml` | Workspace (`crates/*`, `app/src-tauri`), edition 2024, release profile (no LTO, 256 codegen units, strip, optimized build scripts and proc macros; tuned for local update builds). |
| `.cargo/config.toml` | `[env] SHERPA_ONNX_LIB_DIR`: points the `sherpa-onnx-sys` build script at the verified static libraries in `target\sherpa-onnx\` ([development.md#build-quirks](development.md#build-quirks)). |
| `crates/omp-desktop-host/` | Host binary.<ul><li>`main.rs`: startup (local relay bind, overlays), headless stdin, shutdown.</li><li>`config.rs`: CLI, paths, build stamp.</li><li>`hub.rs`: shared state, spawn, toasts, activation.</li><li>`ws.rs`: GUI WebSocket.</li><li>`bridge.rs`: bridge pipe.</li><li>`sessions.rs`: merge.</li><li>`handoff.rs`: latest usage-limit handoff status per omp process.</li><li>`restore.rs`: one-shot upgrade capture, consume, respawn and shell output seed.</li><li>`update_gate.rs`: whether a Full update holds `full-update.lock`.</li><li>`ptys.rs`, `unread.rs`, `settings.rs`, `toast.rs`, `tray.rs`, `integration.rs` (Run key, AUMID, protocol), `activation.rs`, `secrets.rs`, `win.rs`.</li><li>`smoke/{host-smoke,restore-smoke,lib}.mjs`.</li></ul> |
| `crates/omp-registry/` | Read-only client for OMP's Collab discovery registry (metadata files, `snapshot` and `link` over named pipes, watched host list). |
| `crates/omp-relay/` | The host's local Collab relay (`/r/<roomId>?role=host\|guest` on `127.0.0.1`) and its per-room upstream bridge to `wss://my.omp.sh` ([host.md#local-collab-relay](host.md#local-collab-relay)). |
| `crates/omp-history/` | Read-only index of OMP session journals across all profiles, plus an active-branch transcript reader (`scan.rs`, `transcript.rs`, `record.rs`). |
| `crates/omp-pty/` | ConPTY manager (portable-pty): scrollback ring, attach/detach subscribers, job object, terminal-query responder, TUI environment, and `launch.rs` (omp discovery, launcher-script commands, PowerShell lookup). `build.rs` copies the bundled ConPTY next to the built exes. |
| `crates/omp-devtools/` | `omp-test-session`: throwaway `omp` TUI in a ConPTY for tests. |
| `vendor/conpty/` | Bundled x64 ConPTY: `conpty.dll` + `OpenConsole.exe` from the Microsoft.Windows.Console.ConPTY NuGet package (MIT `LICENSE`; `README.md` records version, source URL and SHA-256). See [Bundled ConPTY](#bundled-conpty). |
| `bridge/` | The `omp` extension package: `omp-desktop-bridge.ts` (the extension), `package.json` (`omp.extensions` entry, so the directory can be passed to omp) and `skills/` (product skills: `omp-desktop-models/` for model-visibility proposals, `omp-desktop-session-links/` for links to other sessions, `omp-desktop-automations/` for where automations store their sessions). `bridge/test/` holds the live harnesses (`pipe-harness.mjs`, `host-e2e.mjs`, `session-kit.mjs`). |
| `packages/collab-client/` | Framework-free Collab v3 guest (relay socket, AES-256-GCM, link parsing, replica), ported from oh-my-pi collab-web (MIT, `LICENSE-oh-my-pi`). Scripts: `smoke`, `loopback`, `probe`, `watch-relay`. |
| `app/src-tauri/` | Tauri shell.<ul><li>`lib.rs`: commands, plugins.</li><li>`host_bootstrap.rs`: find or launch the host.</li><li>`window.rs`: hide-on-close, bounds, `--open-session`, the GUI data root (`gui_data_dir`).</li><li>`gui_log.rs`: the GUI diagnostics log (`logs\gui.log`).</li><li>`browser_pane.rs`, `terminal_window.rs` (Show terminal), `paths.rs` (8.3 → long paths), `panes/` (fs, git, branch, PR, watch, VS Code, left-pane worktrees, and `panes/lsp/`: the Files tab's language servers).</li><li>`stt/`: composer dictation — model download/verify/install (`model.rs`), microphone capture (`capture.rs`), the dictation loop (`session.rs`), VAD + Parakeet TDT decoding (`pipeline.rs`) and the bundled validation clip (`validation-librispeech-1089-134686-0000.wav`, LibriSpeech, CC BY 4.0).</li><li>`updates.rs`: Settings → Updates (check `origin/main` against the GUI build stamp; put the stage worktree at a newer commit and start its `scripts/prepare-update.ps1` in the background; start the staged applier in the confirmed mode; read `prepare.json`, the stage manifest and `status.json`).</li><li>`build.rs`: app ACL manifest; GUI build stamp (commit, dirty, source checkout).</li><li>`capabilities/default.json`, `tauri.conf.json`, `tauri.release.conf.json`, `nsis/hooks.nsh`, `icons/`.</li></ul> |
| `app/src/` | React frontend.<ul><li>`host/`: WebSocket client, types, platform adapter, GUI log writer.</li><li>`state/`: zustand stores — sessions, left-pane folder groups (git worktree facts), history, settings, keys, ui, notify, built-in actions; `restore.ts` gates inventory and remaps upgrade state.</li><li>`shell/`: layout, left pane, shared context menu, dialogs, palette.</li><li>`session/`: live and transcript views, composer, model hub and switcher, vendor logos, snippets, todos.</li><li>`assets/provider-logos/`: bundled vendor logos (Artificial Analysis).</li><li>`assets/fonts/`: bundled Inter Variable interface font (SIL OFL 1.1, `LICENSE.txt`).</li><li>`panes/`: right panel; `store.ts` remaps persisted panel keys and terminal ids.</li><li>`collab-ui/`: ported renderers.</li><li>`styles/`.</li></ul> |
| `app/vite-dev-host.ts` | Dev-only Vite plugin. It serves `/__omp/host-endpoint` and `/__omp/profiles`, so the UI runs in a plain browser at `http://localhost:<OMP_DESKTOP_DEV_PORT, default 1420>`. |
| `app/scripts/tauri.mjs` | What `npm run tauri` runs: a thin wrapper around the Tauri CLI that, for `dev` with `OMP_DESKTOP_DEV_PORT` set, adds a `devUrl` config overlay for that port ([development.md](development.md)). |
| `app/scripts/win-probe.ps1` | Spike probe for a running GUI process tree (windows, ports, capture). |
| `scripts/build-release.ps1`, `scripts/update.ps1`, `scripts/update-plan.ps1`, `scripts/prepare-update.ps1`, `scripts/install-swap.ps1`, `scripts/app-deps.ps1`, `scripts/host-paths.txt`, `scripts/self-update.ps1`, `scripts/make-icons.ps1` | Stamped release installer build (or its payload only, `-NoBundle`); installed-host-baseline update planning (GuiOnly hot swap, or Full by same-layout file swap when the installer would write nothing else, else by installer) and the `<dataDir>\updates\stage\` writer shared by `update.ps1` (plan, build, stage, run the applier) and `prepare-update.ps1` (the GUI's background build into the stage; the GUI starts it, and later the staged applier, as detached processes, [release-and-install.md#self-update-from-the-gui](release-and-install.md#self-update-from-the-gui)); the release payload list (`install-swap.ps1`); the `app/node_modules` freshness check (`build-release.ps1` runs `npm ci` when `package-lock.json` changed since the last install; `update.ps1`'s GuiOnly plan notes it); the host-side paths that force a full update (read by `update-plan.ps1` and the Updates tab); the legacy updater for GUIs built before prepare/apply (`self-update.ps1`: one-shot Scheduled Task running `update.ps1`, [legacy entry point](release-and-install.md#legacy-self-update-entry-point); the update skill uses its own Scheduled Task); icon regeneration from `app/src-tauri/icons/app-icon.svg`. The stop/swap/start itself is the host's `--apply-update` ([release-and-install.md#prepare-and-apply-stage](release-and-install.md#prepare-and-apply-stage)). |
| `scripts/sherpa-onnx-libs.ps1` | Downloads the pinned sherpa-onnx static-library archive (speech-to-text) with `curl.exe` (stall aborts), checks its SHA-256, unpacks it and renames it into `target\sherpa-onnx\` complete; a linked worktree hard-links the main working tree's verified copy instead; run by `build-release.ps1` and `npm run tauri dev`/`build`. |
| `scripts/feedback/`, `.github/workflows/feedback.yml` | [Maintainer-only feedback automation](development.md#feedback-intake). The optional Windows task runs an installed copy from `%LOCALAPPDATA%\OmpDesktop\feedback\bin`, with local config, log, issue claims and private session journals alongside that directory. The workflow assigns reports and verifies fixes separately. |
| `.omp/skills/omp-desktop-update/` | Repository-local update/reopen-verification skill. Its PowerShell supervisor reuses `scripts/update.ps1` from a temporary current-user interactive Scheduled Task outside the host-owned caller's lifetime; its read-only Node inspector compares inventory/restore/data/artifacts. Private `.spike-tmp/update-*` evidence survives caller exit. See [release workflow](release-and-install.md#repository-local-update-skill). |
| `.spike-tmp/` (gitignored) | Scratch space for tests and evidence. `omp-test-session` creates `<name>-<timestamp>` dirs here. |
| `.worktrees/` (gitignored) | New linked worktrees for this repository, always under the main working tree. See [development.md#worktrees](development.md#worktrees). |
| `README.md`, `LICENSE` | Repository landing page with prerequisites; MIT license. |
| `.nvmrc`, `.gitattributes`, `.editorconfig` | Toolchain/format pins: Node 24 (`app/package.json` `engines` also says `>=24`), LF line endings in the index and the checkout (`* text=auto eol=lf`; images, `*.dll` and `*.exe` are `binary`), charset and indentation per file type. The Rust minimum (`rust-version = "1.90"`) is in the workspace `Cargo.toml`. |
| `docs/`, `AGENTS.md` | This documentation and the agent rules. |
| `follow-ups-and-features/` | Open work: `known-bugs.md` (bugs and cleanup items with code locations, priority, fix direction). |

## Runtime locations

### Install layout (per user)

`scripts/build-release.ps1` + `tauri.release.conf.json` produce an NSIS installer that installs into `%LOCALAPPDATA%\OMP Desktop\` (a same-layout Full update moves (renames) the same payload files there directly from its stage, copying only across volumes and skipping files already byte-identical, [release-and-install.md#full-update-same-layout-swap](release-and-install.md#full-update-same-layout-swap)):

| File | Notes |
|---|---|
| `omp-desktop.exe` | GUI. |
| `omp-desktop-host.exe` | Host. Tauri sidecar `binaries/omp-desktop-host-<triple>.exe`, installed without the triple. |
| `bridge\omp-desktop-bridge.ts`, `bridge\package.json`, `bridge\skills\omp-desktop-models\SKILL.md`, `bridge\skills\omp-desktop-session-links\SKILL.md`, `bridge\skills\omp-desktop-automations\SKILL.md` | Bridge resources: the extension package the host passes as `-e <dir>`. `~/.omp` configs reference the `.ts` file (or the directory). |
| `conpty.dll`, `OpenConsole.exe`, `conpty-LICENSE.txt` | [Bundled ConPTY](#bundled-conpty) resources from `vendor/conpty/`, next to the host exe so the host's PTYs use them. |
| `uninstall.exe` | Uninstaller. |

Details: [release-and-install.md](release-and-install.md).

**Path resolution:**

| Lookup | Order |
|---|---|
| GUI → host exe (`locate_host_exe`) | <ul><li>Next to `omp-desktop.exe`.</li><li>Debug builds also try `<repo>\target\debug`.</li></ul> |
| Host → GUI exe (`Hub::gui_path`) | <ul><li>`settings.guiPath`.</li><li>Next to the host exe.</li><li>`<ancestor>\target\{debug,release}` and `<ancestor>\app\src-tauri\target\{debug,release}`.</li></ul> |
| Host → bridge (`Hub::bridge_path`) | <ul><li>`--bridge`.</li><li>`settings.bridgePath`.</li><li>`<exe dir>\omp-desktop-bridge.ts`.</li><li>`<exe dir>\bridge\…`.</li><li>`<ancestor>\bridge\…` (repo).</li></ul> |
| Host → `omp` (`Hub::omp_path`, `omp_pty::find_omp`) | <ul><li>`--omp` (if it is a file).</li><li>`settings.ompPath` (if it is a file; only when `--omp` is not given).</li><li>`%LOCALAPPDATA%\omp\omp.exe`.</li><li>`omp.exe`, `omp.cmd` or `omp.bat` on `PATH` (per directory, in `PATH` order).</li><li>`omp.ps1` on `PATH`.</li></ul> Launcher scripts run through `cmd.exe` or PowerShell ([host.md#launcher-scripts](host.md#launcher-scripts)). |

### Bundled ConPTY

`portable-pty` loads `conpty.dll` by bare name (the exe's folder first), and that DLL starts the `OpenConsole.exe` beside itself. Both files therefore sit next to every exe that opens PTYs ([host.md#bundled-conpty](host.md#bundled-conpty)):

| Build | Location | Put there by |
|---|---|---|
| Dev/test | `target\<profile>\` (host, `omp-test-session`) and `target\<profile>\deps\` (cargo test binaries) | `crates/omp-pty/build.rs`, from `vendor/conpty/` |
| Installed | `%LOCALAPPDATA%\OMP Desktop\` (next to `omp-desktop-host.exe`) | `tauri.release.conf.json` `bundle.resources`, from `vendor/conpty/` |

A missing file makes ConPTY fall back to the Windows inbox conhost without an error; the host's startup log line says which one it will use.

### Host data directory

The default is `%LOCALAPPDATA%\OmpDesktop\`. With `OMP_DESKTOP_HOST_FILE=<abs path>\host.json` naming any other file, the host uses that file's directory instead (test mode); naming the real file is the real host ([host.md#single-instance](host.md#single-instance)). Schemas: [protocol.md#data-files](protocol.md#data-files).

| File | Owner | Purpose |
|---|---|---|
| `host.json` | Host (`main.rs start`) | Running endpoint (including `relayPort`) and authentication secrets ([schema](protocol.md#host-json)). Atomic write with a user-only DACL; removed on exit only if it still names this pid. Never print its contents. |
| `settings.json` | GUI writes through `settings.set` | GUI settings (theme, keybindings, toasts, terminal shell, browser search URL, local relay). The host reads only `toasts`, `terminalShell`, `guiPath`, `ompPath`, `bridgePath`, `authBrokerUrl`, `authBrokerMonitor`, `localRelay`. |
| `host-state.json` | Host | `autostartInitialized`. The first run registers login autostart. Never written in test mode. |
| `unread.json` | Host (`unread.rs`) | Unread marks by `sessionId`. |
| `omp-overlay.yml`, `omp-overlay-new.yml` | Host | `--config` overlays for spawned `omp` (resume / new); `collab.relayUrl` names the local relay while it runs. |
| `restore\` | Host (`restore.rs`) | One-shot upgrade capture: manifest plus optional raw shell output; files have user-only DACLs. Consumed before spawning on the next start; schemas/guards live only in [protocol.md#restore-manifest](protocol.md#restore-manifest). Non-updater uninstall removes this directory even when other data is retained. |
| `omp-desktop.png` | Host | Toast icon (`IconUri` of the AUMID). Real host only (not in test mode). |
| `logs\host.log`, `logs\activation.log` | Host | `tracing` output. Filter: `OMP_DESKTOP_LOG` (default `info`). Rotated to `.1` above 5 MiB. |
| `logs\gui.log` | GUI (`gui_log.rs`, written through the `gui_log` command) | Diagnostics lines of the normal GUI (collab socket opens/closes, session-runtime recovery); never link URLs, room ids/keys or tokens ([gui.md#gui-log](gui.md#gui-log)). Rotated to `gui.log.1` above 5 MiB. |
| `window.json` | GUI (`window.rs`) | Main window bounds of the normal GUI. Always under `%LOCALAPPDATA%\OmpDesktop`, even when `OMP_DESKTOP_HOST_FILE` is set. |
| `browser\<paneId>\` | GUI (`browser_pane.rs`) | Per-session Browser-tab WebView2 profiles of the normal GUI (`paneId = s-<instanceId sanitized>`). Subject to profile pruning. |
| `pr-browser\` | GUI (`browser_pane.rs`) | One shared persistent WebView2 profile for every PR-status pane of the normal GUI. Never purged on close and outside the Browser-profile pruning root. |
| `models\parakeet-tdt-0.6b-v2-int8\` | GUI (`stt/model.rs`) | Speech-to-text model of the normal GUI (about 631 MB): NVIDIA Parakeet TDT 0.6B v2 `encoder.int8.onnx`, `decoder.int8.onnx`, `joiner.int8.onnx`, `tokens.txt`, `README.md` (CC-BY-4.0 license metadata), and `silero_vad.onnx`. Written only by `stt_download` (staging `.parakeet-tdt-0.6b-v2-int8-<pid>.*` siblings are removed on every outcome), deleted by `stt_delete_model` ([Dictation](#dictation-speech-to-text)). |
| `gui-<suffix>\` | Test GUI (`window.rs test_instance_dir`) | Only in a test host's directory: state of an `OMP_DESKTOP_INSTANCE=<suffix>` GUI whose `OMP_DESKTOP_HOST_FILE` points there. Holds `webview\` (UI WebView2 profile), `browser\<paneId>\`, `pr-browser\`, `models\` (speech model), `logs\gui.log` and `window.json`. |
| `updates\` (`stage\`, `prepare.json`, `prepare-*.log`, `status.json`, `apply-*.log`, `apply.lock`, `prev\`) | `scripts/prepare-update.ps1` and `scripts/update.ps1` (stage, prepare report), the applier `omp-desktop-host --apply-update` (status, lock, `prev\`); read by GUI `updates.rs` | The staged update and the background prepare's report, the last apply's status with timings, the one-apply-at-a-time lock and the files the last apply replaced ([release-and-install.md#prepare-and-apply-stage](release-and-install.md#prepare-and-apply-stage)). GUIs built before prepare/apply also leave `status.json` and `update-<yyyyMMdd-HHmmss>.log` from `scripts/self-update.ps1` ([legacy entry point](release-and-install.md#legacy-self-update-entry-point)). |
| `full-update.lock` | the applier, Full apply only (checked by host `update_gate.rs`) | Held open from before the restore quit until the new host is up; while held, `pty.spawnOmp` opens new sessions in their own console window so they survive the host restart ([contract](protocol.md#full-update-lock), [host.md#full-update-gate](host.md#full-update-gate)). Closed and deleted as soon as the new host answers `host.info` (before the GUI is ready and the apply ends), or when a failed apply gives up; an unheld leftover is ignored. |

### GUI WebView2 data

`%LOCALAPPDATA%\com.johntorres.ompdesktop\` (Tauri identifier):

The bundle identifier `com.johntorres.ompdesktop` (`tauri.conf.json` `identifier`) and the installer publisher stay as they are on every machine: the identifier names this folder, so renaming it would orphan every existing install's UI state (layout, per-session pane state, Changes-tab bases, restore marker), and Tauri's NSIS template also keys its per-product registry entry on the publisher and product name.

| Path | Contents |
|---|---|
| `EBWebView\` | The app UI profile. Its `localStorage` holds UI layout, collapsed groups, the right-panel collapse state, per-session pane state (`omp-desktop:panes:v1`), Changes-tab bases (`omp-desktop:panes:bases:v1`), and the last applied upgrade-restore id (`omp-desktop:restore-applied:v1`). The selected session is in `sessionStorage`; the host's restore supplies it after app restart ([GUI restore](gui.md#upgrade-restore)). |
| `instances\<suffix>\` | State folder of an `OMP_DESKTOP_INSTANCE` test GUI started without `OMP_DESKTOP_HOST_FILE`: `webview\`, `browser\`, `pr-browser\`, `models\`, `logs\gui.log`, `window.json`. With the variable set, the folder is `gui-<suffix>\` next to the test `host.json` instead. |

### OMP files (read, never written)

| Path | Used for |
|---|---|
| `~/.omp/run/collab-hosts/*.json` | Discovery registry ([host.md#registry-polling](host.md#registry-polling)). |
| `~/.omp/agent/sessions/<bucket>/*.jsonl` | Previous sessions, default profile. Blobs come from `<agent dir>/blobs/`. |
| `~/.omp/profiles/<p>/agent/sessions/<bucket>/*.jsonl` | Previous sessions, per profile ([host.md#history-index](host.md#history-index)). |
| `~/.omp/agent/config.yml`, `~/.omp/profiles/<p>/agent/config.yml` | Read only by `omp` itself. For terminal-started sessions to work with OMP Desktop, each profile's config needs the keys in [omp configuration](#omp-configuration). The app never edits them. |

`~/.omp` here is the omp config root `<home>\<PI_CONFIG_DIR or .omp>` (see [Session discovery](#session-discovery)).

### omp configuration

Sessions the GUI starts need no configuration: the host passes `-e <bridge>` and a `--config` overlay with `collab.autoStart: control` and, while the local relay runs, `collab.relayUrl: ws://127.0.0.1:47862` ([Starting or resuming a session](#starting-or-resuming-a-session)). Sessions started in a terminal are read from each profile's own `config.yml` (default profile: `~/.omp/agent/config.yml`; named profile `<p>`: `~/.omp/profiles/<p>/agent/config.yml`). Set in every profile you use:

| Key | Value | Why |
|---|---|---|
| `collab.autoStart` | `control` | Without it omp hosts no Collab room and publishes no registry entry, so the session is not listed at all. The GUI joins as a Collab guest using the host's link and can steer only when the room grants control. |
| `extensions:` | Add the absolute path of the installed bridge, `%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts` (keep existing entries); the `…\bridge` directory also works and adds the `omp-desktop-models` skill | Gives the host model/thinking/command/snippet/cost/browser controls and turn-end events ([bridge.md](bridge.md#registration-in-omp-config)). Without it the session is listed but those controls answer `no_bridge`. |
| `collab.relayUrl` | `ws://127.0.0.1:47862` | Hosts the room on the host's [local relay](host.md#local-collab-relay), so `my.omp.sh` drops do not interrupt the GUI; phones still join through the relay's upstream bridge. Without it the session uses `wss://my.omp.sh` directly. With the host (or its relay) not running, omp cannot reach this relay and the session is unlisted until it can. |

Edits apply to omp processes started afterwards. Step-by-step instructions, a check command and how to undo them: [release-and-install.md#omp-config-rollout](release-and-install.md#omp-config-rollout).

### Repository-side files

The GUI's left-pane **New worktree** reads and writes these in the user's repositories, and **Remove worktree** deletes a linked worktree's folder and its git metadata, keeping its branch ([right-panel.md#left-pane-worktree-commands](right-panel.md#left-pane-worktree-commands)). Settings → **Updates** keeps one stage worktree in its source checkout:

| Path | Used for |
|---|---|
| `<placement folder>\.omp-worktree.json` | Optional placement rule, written by the user and only read by the app: label, branch prefix, extra git environment, cone-mode sparse layout. Schema: [right-panel.md#placement-rule-files](right-panel.md#placement-rule-files). Refused when git tracks it. |
| `<placement folder>\<name>\` | New linked worktrees. Placement folders are `<main working tree>\.worktrees\` (default), sibling `<main folder name>-worktrees*` folders, and the parents of existing linked worktrees. |
| `<git common dir>\info\exclude` | Gets `.worktrees/` appended when the default placement or the update stage worktree is used and nothing ignores it yet. |
| `<main working tree>\.worktrees\.omp-update-stage\` | Settings → Updates' stage worktree: detached at the commit being prepared (`git worktree add --detach --force` once, then `checkout --detach --force` + `clean -fdq`, keeping ignored build output, only after verifying it is this repository's linked worktree at that exact path); `prepare-update.ps1` runs and builds there ([release-and-install.md#self-update-from-the-gui](release-and-install.md#self-update-from-the-gui)). |
| `<git common dir>\omp-self-update.lock` | Only GUIs built before prepare/apply and `scripts/self-update.ps1`: one legacy update per checkout; JSON naming the holder. Removed by its holder; a stale one is replaced ([release-and-install.md#update-lock](release-and-install.md#update-lock)). |

### Windows integration

| Item | Value | Set by |
|---|---|---|
| Login autostart | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\OmpDesktopHost` = `"<host exe>" --background` | The host on first run (not in test mode), or the tray **Start at login** toggle. |
| Toast AUMID | `HKCU\Software\Classes\AppUserModelId\OmpDesktop.Host` | The real host on every start (never in test mode). |
| Protocol handler | `HKCU\Software\Classes\omp-desktop-host` → `"<host exe>" --activate "%1"` | The real host on every start (never in test mode). |
| Single-instance mutex | `Local\OmpDesktopHost` (test: `Local\OmpDesktopHost-<hash>`) | Host. |
| Bridge pipe | `\\.\pipe\omp-desktop-bridge-<16 hex>`, random on every host start | Host. |
| GUI WebSocket | `ws://127.0.0.1:<ephemeral port>/v1?token=<token>` | Host. |
| Local Collab relay | `ws://127.0.0.1:47862/r/<roomId>` (test host: ephemeral port) | Host (`omp-relay`). |
| Legacy self-update task | Task Scheduler `\OmpDesktopSelfUpdate-<yyyyMMdd-HHmmss>-<8 hex>`: current user, interactive, limited, no trigger; one-shot, unregistered by its own worker when the update ends | `scripts/self-update.ps1 -Schedule`, started only by GUIs built before prepare/apply ([legacy entry point](release-and-install.md#legacy-self-update-entry-point)). |

The non-updater uninstaller removes the Run value, AUMID key, protocol key, `host-state.json` and any pending
`restore\`. It removes the rest of the host data directory only if the user ticks the option to delete application
data (`nsis/hooks.nsh`). Upgrade/uninstall caveats: [release-and-install.md](release-and-install.md#upgrade-any-change-outside-the-gui).

## Security model

Trust boundary: **the current Windows user**. Every local channel is restricted to that user or gated by a secret that only that user can read. Full wire details: [protocol.md#connection-and-auth](protocol.md#connection-and-auth), [protocol.md#bridge-handshake](protocol.md#bridge-handshake).

| Asset / channel | Protection | Code |
|---|---|---|
| `host.json` (WebSocket token, bridge secret) | Created with a protected DACL that grants only the current user's SID (`D:P(A;;FA;;;<sid>)`), atomic temp file + rename. The GUI reads only `pid`, `port`, `token`, `startedAt`, and deliberately never reads the bridge pipe or secret. The bridge reads `bridgePipe`/`bridgeSecret` for its pipe and `port`/`token` for its `desktop_models` tool. | `secrets.rs write_private_atomic`, `win.rs create_private_file`, `host_bootstrap.rs HostFile` |
| GUI WebSocket | <ul><li>Bound to `127.0.0.1`, ephemeral port; non-loopback peers are dropped.</li><li>Path must be `/v1`.</li><li>32-byte random token, compared in constant time.</li><li>If an `Origin` header is present it must be in the allowlist: `http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`, `http://localhost:1420`, plus `http://localhost:<OMP_DESKTOP_DEV_PORT>` when that variable is set in the host's environment (dev GUI on another port).</li><li>The bridge's `desktop_models` tool connects with the same token as `client=skill`; the host limits that client to reading the model catalog/visibility policy and creating pending proposals, which only a GUI connection can approve ([protocol.md#connection-and-auth](protocol.md#connection-and-auth)). The tool never logs the token-bearing URL.</li></ul> | `ws.rs check_handshake`, `ALLOWED_ORIGINS`, `DEV_ORIGIN`, `bridge/omp-desktop-bridge.ts requestHost` |
| Bridge pipe | <ul><li>Random name on every host start; `first_pipe_instance`; `reject_remote_clients`.</li><li>Protected DACL with `GENERIC_ALL` for the current user only.</li><li>Mutual HMAC-SHA256 challenge/response, keyed by `bridgeSecret`: the host verifies `bridge|<hostNonce>`, the bridge verifies `host|<bridgeNonce>`. The bridge honors nothing before `welcome`.</li><li>10 s hello deadline; direction-specific line limits are defined in [the pipe protocol](protocol.md#host-bridge-named-pipe).</li></ul> | `bridge.rs handle`, `win.rs UserOnlySecurity`, `bridge/omp-desktop-bridge.ts` |
| Subagent image control | The bridge restricts image prompts to subagents whose transcripts belong to the current main session's artifact tree. It rejects main/advisor/foreign targets and rechecks the current root and returned child session after asynchronous revival. | `bridge/omp-desktop-bridge.ts` |
| Collab links | <ul><li>A link carries the room key (plus a write token for control). It is fetched on demand from `omp`'s registry pipe via `session.link`.</li><li>The host returns it only to the requesting connection and never logs it.</li><li>Link parse errors never echo the link.</li><li>Frames are sealed with AES-256-GCM, so the relay sees only ciphertext.</li></ul> | `ws.rs session_link`, `packages/collab-client/src/{link,codec}.ts` |
| Local Collab relay | <ul><li>Bound to `127.0.0.1` only; non-loopback peers are rejected. The listener uses `SO_EXCLUSIVEADDRUSE`, so no other process can bind the port over it while it runs.</li><li>If an `Origin` header is present it must be one of the installed GUI's origins (`http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`; debug builds add the dev-server origins of the GUI WebSocket), else HTTP 403, so arbitrary web pages cannot use it; clients without `Origin` (omp, Node, Rust) are allowed.</li><li>No token: room ids are unguessable (they come from the link) and frames are end-to-end sealed, so the relay (and its `my.omp.sh` upstream) only sees ciphertext and the 4-byte peer header.</li><li>Never logs room ids, links, keys or frame contents; rooms are logged by per-process ordinal.</li><li>The upstream bridge can be turned off live (`localRelay.upstream: false`), which cuts phone access.</li><li>Nothing authenticates the relay to its clients: while the host is down (or its relay is off), any local process can listen on 47862. Host-spawned sessions are safe (the overlays name the relay only after the host bound it, else they use `my.omp.sh`), but terminal profiles with `collab.relayUrl: ws://127.0.0.1:47862`, and the GUI joining them, would talk to that process: end-to-end encryption still hides content, but it learns room ids and can block or degrade those sessions ([known limitations](#known-limitations)).</li></ul> | `crates/omp-relay`, `main.rs bind_relay`, `ws.rs relay_origins` |
| Tauri commands | <ul><li>An app ACL manifest (`build.rs`) gates every custom command behind a capability.</li><li>`capabilities/default.json` grants capabilities only to the `main` webview, so browser panes get none.</li><li>Panes refuse navigation to app origins (`tauri`, `ipc`, `asset`, the dev URL) and load popups in place.</li><li>CSP: `script-src 'self'`; `connect-src` allows IPC, `ws://127.0.0.1:*` (host and its local Collab relay), `ws://localhost:*` (other local Collab relays; Vite HMR in dev), any `wss:` endpoint (Collab relays, including a custom `collab.relayUrl`) and `https://my.omp.sh`; `frame-src 'none'`. CSP host sources cannot name IPv6 literals, so collab-client refuses plain `ws://[::1]` relay links explicitly.</li><li>Tradeoff of the open `wss:`: an injected UI script could open a WebSocket to any `wss:` host and use it to exfiltrate data. That needs script execution in the UI first, which `script-src 'self'` (no inline or remote script in release builds) prevents; Collab frames are AES-256-GCM sealed end to end, so the relay sees only ciphertext; and links/keys are fetched per connection and never logged. HTTP(S) fetches stay limited to `'self'`, IPC and `https://my.omp.sh`.</li></ul> | `build.rs`, `capabilities/default.json`, `browser_pane.rs is_app_origin`, `tauri.conf.json` |
| App UI webview | <ul><li>`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` and the script-debugger variables are removed at startup (except in debug test instances), so the UI webview never gets a debugging port.</li><li>WebView2 browser accelerators (print, find, reload, F12…) are disabled.</li></ul> | `lib.rs run`, `window.rs disable_browser_accelerators` |
| PR-status webviews and sign-ins | No CDP endpoint or OMP browser target; the same main-only Tauri capability and app-origin navigation guards as Browser panes apply. All PR panes of a GUI deliberately share one persistent login/cookie profile; a test GUI's PR panes use their own `pr-browser\` in its state folder. | `browser_pane.rs pane_data_dir`, `pane_browser_args`, `browser/manager.ts` |
| Filesystem access from the UI | <ul><li>Pane commands canonicalize an absolute root and confine relative paths to it ([right-panel.md#path-confinement](right-panel.md#path-confinement)).</li><li>`git_worktree_create` writes one new `<placement>\<sanitized name>` folder (a single validated component) in a placement folder the backend discovers from the repository itself (the UI's path only selects one), plus git's own state in the common git dir (branch, worktree metadata, `info\exclude`, sparse settings) ([right-panel.md#left-pane-worktree-commands](right-panel.md#left-pane-worktree-commands)).</li><li>`git_worktree_remove` deletes a folder only when it is exactly the toplevel of a linked worktree listed by `git worktree list` (never a main working tree or a subfolder), via `git worktree remove`; only `force` discards uncommitted changes.</li><li>A placement rule file's `env` reaches the git commands that create the worktree, so rule files tracked by git (repository content rather than the user's own) are refused.</li><li>`history.transcript` accepts only a `*.jsonl` directly inside a bucket of a known session store; `..` is rejected.</li></ul> | `panes/paths.rs`, `panes/worktree.rs`, `panes/worktree_rule.rs`, `omp-history/src/transcript.rs resolve_journal` |
| [Chat image previews](gui.md#ported-collab-ui) | The main webview turns Markdown and image tags into inert placeholders, never raw HTML. `read_chat_image` reads workspace files under the pane's session folder using [pane confinement](right-panel.md#path-confinement), separate from drop grants. Remote HTTP(S) requests require a click on the displayed host; the native client sends no browser cookies or referrer and follows no redirects. Both native paths require a supported raster signature and cap reads at 5 MiB. Data images stay in the webview. | `chat_image.rs`, `drop_files.rs`, `collab-ui/transcript/{imageMarkup,chatImages}.ts` |
| Dropped image reads | Only a genuine native drop on the main child webview creates read authorizations. The main-only command consumes an original selection entry by drop ID/index, never an arbitrary path; inactive grants expire. Reads run off-thread and require regular supported image files with matching signatures and a bounded 5 MiB size. Non-image drops insert paths without reading contents. Main and subagent composers consume only drops on their own visible transcript/composer. See [main file drops](gui.md#composer) and [subagent attachments](gui.md#agents). | `drop_files.rs`, `window.rs setup`, `host/platform.ts`, `session/Composer.tsx`, `collab-ui/agents/AgentComposer.tsx` |
| Feedback | Only the main webview can submit drafts and selected PNG/JPEG bytes. The native commands use the system certificate store, no redirects, no local file paths, and a fixed destination. The service posts publicly. It never receives the reporter's GitHub credentials. | `app/src-tauri/src/feedback.rs`, `app/src/shell/FeedbackDialog.tsx` |
| Feedback automation | A current repository writer must explicitly approve the exact anonymous report. The issue author's permissions never confer trust. Unrelated comments are not sent to the worker. A worktree isolates source changes, **not Windows permissions**. A separate review, screenshot evidence, a product-path allowlist, unchanged report, pinned head/base, review state and CI gate automated delivery. | `scripts/feedback/{queue,watch,fix}.mjs` |
| Journal image reads | The GUI supplies a live session and an image hash, never a filesystem path. The host resolves the image store from that session's current authenticated bridge identity, confines reads to that store, and uses the history resolver's bounded off-thread reads. Missing or oversized blobs remain explicitly unavailable. | `ws.rs`, `bridge.rs image_agent_dir`, `omp-history/src/transcript.rs`, `collab-ui/agents/transcriptImages.ts` |
| Process launch | <ul><li>`pty.spawnOmp`: validated profile name; cwd must be an existing absolute directory; argument vector only (no shell) for `omp.exe`.</li><li>A `.cmd`/`.bat` omp launcher runs through `cmd.exe /d /v:off /c %OMP_DESKTOP_LAUNCH_LINE%`: every argument is quoted in that variable, cmd expands it once without rescanning, and arguments containing quotes or line breaks are refused. A `.ps1` launcher runs with `-File`.</li><li>`pty.spawnShell` runs the `terminalShell` setting (any program the user names); settings change only through the token-authenticated WebSocket.</li><li>A test host resumes only files under its test dirs.</li></ul> | `hub.rs spawn_omp`, `valid_profile`, `resolve_shell`, `omp-pty/src/launch.rs omp_command` |
| Language servers (Files code navigation) | <ul><li>A server starts only on an explicit navigation request (Go to Definition, including a Ctrl+hover, Find All References, Go to Implementation, Find files that use this file), never on opening or browsing files, `lsp_status` or `lsp_close`. It loads its project root, found by walking up from the file to the drive root, so it can lie above the session's folder: tsserver reads `tsconfig.json`/`jsconfig.json` and may load the plugins they name, and Roslyn evaluates the solution or projects with MSBuild design-time builds, which run the repository's `.props`/`.targets`. Roslyn also runs a NuGet restore (`dotnet restore` through the .NET CLI) on load for projects whose package assets are missing or out of date: its `dotnet_enable_automatic_restore` option defaults to on, and OMP Desktop answers `workspace/configuration` with `null` (server defaults). That restore downloads packages from the configured feeds and runs the restore-time MSBuild targets. Navigating in an untrusted repository therefore runs that repository's build logic as the user.</li><li>Other requests from a server than the protocol acknowledgements get "method not found". `workspace/applyEdit` is refused, so a server cannot edit files through the app.</li><li>`lsp.servers` can name any program, like `terminalShell`; settings change only through the token-authenticated WebSocket or a manual edit of `settings.json`.</li><li>`lsp_install` runs the configured install command through `cmd /d /s /c` only after a dialog has shown the exact command and the user confirmed. The built-in commands install globally for the user.</li><li>Each server, and each install command, runs in its own kill-on-close job object, created suspended and resumed only inside the job, so the GUI's exit or crash ends the whole tree; an install that times out or prints too much is killed with everything it started.</li><li>`lsp_*` paths are not confined to the Files root; the backend only reads (the queried file, preview lines of results).</li></ul> | `panes/lsp/{mod,server,rpc,spawn}.rs`, `app/src/panes/files/ReferencesPanel.tsx` (`InstallDialog`) |
| Self-update (Settings → Updates) | <ul><li>`update_prepare` and `update_apply` are refused before any git command or process start in a test GUI (`OMP_DESKTOP_INSTANCE`) or with a test host (`OMP_DESKTOP_HOST_FILE` naming another file than the real `host.json`); `dataDir` must be absolute, `commit` 40 hex, `mode` `GuiOnly` or `Full`.</li><li>`update_prepare` runs only `git` (`rev-parse --git-common-dir`, `check-ignore`, `cat-file -e`, `worktree add --detach --force`, `checkout --detach --force`, `clean -fdq`) in the resolved main checkout and its own stage worktree `.worktrees\.omp-update-stage`, and `pwsh -File <stage worktree>\scripts\prepare-update.ps1 -Checkout <checkout>`, each with an argument vector; it deletes only a stage folder that is not a worktree (never a link or junction).</li><li>`checkout --force` and `clean -fdq` run only after the stage is verified as this repository's own linked worktree at exactly `<canonical checkout>\.worktrees\.omp-update-stage`: no link or junction on `.worktrees` or the stage, `rev-parse --show-toplevel`/`--git-common-dir` naming the stage and the checkout's common dir, and listed by `git worktree list`; otherwise the prepare fails with nothing changed.</li><li>`update_apply` starts only `<dataDir>\updates\stage\applier\omp-desktop-host.exe --apply-update <stage> --expect-commit <commit> --expect-mode <mode>` after checking that the stage manifest names the confirmed commit and mode; the applier re-checks both and every staged file's SHA-256 under `apply.lock`.</li><li>Children get `OMP_DESKTOP_HOST_FILE` removed only when it names the real host file.</li><li>Credentials embedded in remote URLs are masked in returned errors.</li></ul> | `updates.rs` |
| Microphone and speech model | <ul><li>Capture starts only through `stt_start` (main webview only) and stops on `stt_stop`, the idle timeout, model deletion or re-download, or an error; audio stays in memory (a channel between the capture callback and the dictation thread) and is never written to disk or sent anywhere.</li><li>The model is fetched only from fixed `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/…` URLs; the archive, the VAD file and every installed file must match SHA-256 values pinned in `model.rs`, and only four known archive members are written, under fixed names (no path from the archive is used).</li><li>The native sherpa-onnx/onnxruntime libraries linked into the GUI come from a release archive whose SHA-256 `scripts/sherpa-onnx-libs.ps1` pins and checks; `.cargo/config.toml` points the crate's build script at that verified folder, so it never downloads its own copy ([development.md](development.md#build-quirks)).</li><li>Transcripts go only to the `main` webview as events; nothing is logged.</li></ul> | `stt/{mod,model,capture,session}.rs`, `scripts/sherpa-onnx-libs.ps1` |
| Protocol activation (`omp-desktop-host:` URIs) | <ul><li>Any page or app can open the URI, so `--activate` accepts `hostFile` only as a local `<drive>:\…\host.json` of plain components: no UNC, device or verbatim path, no `..`, no `:` in a component. A drive letter mapped to a share still passes.</li><li>Any other `hostFile` aborts the activation instead of falling back to the default host.</li></ul> | `activation.rs parse_uri`, `local_host_file` |
| Isolation of the user's sessions in tests | <ul><li>`--test-only-own` hides, and refuses `session.link` and `bridge.call` for, every row the host does not own.</li><li>A test host toasts only for its own sessions and writes nothing to HKCU (no autostart, AUMID or protocol handler).</li><li>Test flags on the real host file (for example the value every host-spawned omp exports) exit 2, and no host starts on a `host.json` whose host is alive.</li><li>The GUI never launches a host when `OMP_DESKTOP_HOST_FILE` is set.</li><li>A test GUI keeps its WebView2 profile, pane profiles and bounds in its own folder, so it never prunes the real GUI's pane profiles.</li></ul> | `sessions.rs retain_own`, `hub.rs toast_with`, `main.rs run_host`/`live_owner`, `config.rs test_flag_refusal`, `host_bootstrap.rs resolve_endpoint`, `window.rs test_instance_dir` |

Logging rule: secrets (`Secrets` in `hub.rs`, Collab links, bridge MACs) are never logged. Keep it that way.

## Design decisions

| Decision | Why | Consequence |
|---|---|---|
| A separate always-on **host** plus a GUI that hides on close | Discovery, toasts, unread tracking, and host-owned terminals must keep running when no window is open, and a GUI restart must not kill sessions. | Two binaries. The GUI launches the host on demand. Host-owned sessions die with the host (see limitations). |
| Discovery through OMP's **own Collab registry**, read-only | No changes to `omp`. The registry already lists every interactive session across terminals and profiles with busy, model, and `inputRequired`. | Sessions must run with `collab.autoStart` (`control`; [omp configuration](#omp-configuration)). |
| The **GUI webview is the Collab guest** (not the host) | The guest client and renderers are ported from collab-web and run unchanged in WebView2 (WebSocket + WebCrypto). Transcript, tool cards, subagents, and ask dialogs come for free. | The host stays small and only brokers links. The GUI holds ≤8 joined rooms. |
| A **bridge extension** for host-only controls | A Collab guest cannot set the model or thinking level, run built-in slash commands, read snippets and cost, or retarget the browser. An in-process extension can (`bridge/omp-desktop-bridge.ts`). | The bridge must be in every profile's `extensions:` (or passed with `-e`). Without it those controls are unavailable (`no_bridge`). |
| **Model-visibility skill shipped inside the bridge package**, agent proposes and the GUI approves | The skill must reach every Desktop-launched session in any project without editing `~/.omp`. omp loads `skills/` beside an extension directory passed with `-e`, and extensions have no runtime skill-path hook (`resources_discover` has no caller). An agent must never change the user's Desktop settings unattended. | The host passes the bridge directory, not the file; the skill ships as installer resources. The `desktop_models` tool can only read and create pending proposals over `client=skill`; approval stays a GUI action ([bridge.md#model-visibility-tool-and-skill](bridge.md#model-visibility-tool-and-skill)). |
| **Loopback WebSocket** between GUI and host (not Tauri IPC) | The host is a separate process. The same channel serves the Tauri GUI, a plain browser in dev (`vite-dev-host.ts`), activation processes, and test scripts. | Token + Origin allowlist instead of OS-level IPC ACLs. |
| `host.json` as the single rendezvous | One file gives the GUI, the bridge, and second host processes the port, token, pipe, and secret. Atomic rewrite plus the bridge's directory watcher make host restarts reconnect immediately. | `OMP_DESKTOP_HOST_FILE` moves the whole host (data dir, mutex) and turns off its HKCU registration for test isolation. |
| **ConPTY via portable-pty** in the host, with scrollback and a headless `CSI 6n`/DA1 responder | The real `omp` TUI must run unmodified and survive GUI restarts. ConPTY holds output until the cursor query is answered; the bundled OpenConsole also holds it about 3 s until DA1 is answered. | GUI terminals are views (attach/detach). The host stops answering queries while an emulator is attached. |
| **Bundled ConPTY** (`vendor/conpty`, OpenConsole 1.24) instead of the Windows inbox one; xterm.js with the **unicode-graphemes** width provider | The Windows 10 inbox conhost measures VS16/ZWJ emoji and some symbols differently from omp and ignores DECAWM-off, so omp's full-width footer wraps on the bottom row and every redraw piles a copy into Raw OMP's scrollback. OpenConsole, omp (`Bun.stringWidth`) and xterm.js's graphemes provider agree on grapheme-cluster widths. The binaries are vendored (not fetched at build time) so builds stay offline and pinned. | ~1.2 MB of Microsoft-signed binaries in the repo; `vendor/conpty` is a host path for the updater. Updating it is a manual step ([development.md](development.md#updating-the-bundled-conpty)). The x64 files do not load into an ARM64 host. |
| **Out-of-process PTY holder (`omp-pty-holder-v1.exe`) with upgrade-restore fallback** | ConPTY (`HPCON`) and `KILL_ON_JOB_CLOSE` jobs cannot be handed off via `DuplicateHandle`. Keeping them in a small, rarely-changing per-`<dataDir>` daemon lets Full host upgrades detach, replace `omp-desktop-host.exe`, and re-adopt surviving `omp` and shell PIDs with zero interrupted turns. | `--quit --detach` detaches cleanly when `holderProtocol == 1`; plain `--quit` / tray Quit / uninstall shuts the holder down. `restore.rs` remains as the fallback when the holder is absent, crashed, or upgraded across an incompatible protocol version. |
| **Per-Browser-pane WebView2 profile + CDP port** | A separate user-data folder gives a separate browser process, so the CDP endpoint exposes only that Browser pane, never the app UI or PR panes. | Each pane costs roughly 100–130 MB (an estimate: the `manager.ts` comment says ~130 MB, one measurement on a single dev machine saw ~100 MB; not enforced), so at most 2 live Browser panes. |
| **Shared persistent PR profile, without CDP** | One sign-in serves every PR-status pane, while PR pages stay separate from the session's agent-controlled Browser pane. | A separate pool of at most 2 PR panes; all use identical browser arguments. The profile is never purged or pruned; a test GUI has its own. See [right-panel.md#process-and-isolation-model](right-panel.md#process-and-isolation-model). |
| Files and git in the **GUI process** | Direct, low-latency access to the session cwd; nothing for the host to own. | Pane commands are capability-gated and path-confined; the read-only code-navigation commands (`lsp_*`) take absolute paths ([Security model](#security-model)). |
| Code navigation through **language servers in the GUI process, started lazily** | The Files tab and its editor live in the GUI, so running the servers there needs neither the host nor the bridge, and it works for previous sessions too. Servers run the project's build logic (MSBuild, tsconfig plugins), so they start only when the user asks to navigate, never while browsing. | Servers die with the GUI (job objects) and start again on the next request. The first request in a project waits for its server (for C#, up to 120 s of project loading). Server definitions live in the GUI-owned `settings.json` key `lsp.servers` and reach Rust through `lsp_configure`. |
| New worktree: **placement folders + the latest remote main** | Repositories keep worktrees in different places (`.worktrees\`, sibling `<repo>-worktrees*` folders, wherever existing worktrees live), some with their own conventions (branch prefix, sparse product checkouts). Starting every worktree from a fresh fetch of the repository's remote main branch (the main working tree's current-branch upstream remote, else `origin`, else the only remote), rather than the clicked folder's HEAD, avoids stale or unrelated bases. | The menu lists discovered placement folders; per-folder conventions live in a user-written `.omp-worktree.json`. Fetching can take minutes on large repositories. Without a remote, or when the fetch fails (offline), it starts from the local default branch (`main`, `master`, else the current HEAD) and the result carries a `warning` instead of failing. |
| `settings.json` **opaque to the host** | The GUI owns its settings schema. The host reads only toast toggles, the terminal shell and path overrides. | `settings.set` replaces the whole object. |
| **Release-only Tauri config overlay** for the sidecar, bridge and ConPTY resources | In `tauri dev`, `tauri-build` would otherwise copy a staged host and a bridge snapshot over the dev layout (`build-release.ps1` header). | Dev uses the cargo-built host, the repo `bridge/` and the ConPTY copies from `omp-pty`'s `build.rs`. Only `build-release.ps1` produces the installer. |
| **Dictation in the GUI process, on-device** (sherpa-onnx: NVIDIA Parakeet TDT 0.6B v2 English + Silero VAD, CPU) | Audio capture and the composer live in the GUI; nothing about dictation needs the host. A local model keeps audio on the machine and works offline after setup. Parakeet TDT is an offline (whole-utterance) transducer model, so live text comes from re-decoding the current VAD segment every 300 ms. sherpa-onnx links statically, so no extra DLLs ship. | The release `omp-desktop.exe` grows by about 20 MB (onnxruntime and sherpa-onnx, [release-and-install.md](release-and-install.md#building-a-release)); the model (631 MB on disk) is downloaded per user on first use, not installed. The model loads per dictation (audio is buffered meanwhile) and is released afterwards, so an idle GUI holds no model memory. |

## Known limitations

- **Windows only, by design.** Minimum: Windows 10 version 1809 (build 17763) or later, x64, with the WebView2 Evergreen runtime. ConPTY needs 1809; ARM64 is unverified. Win32 named pipes, ConPTY, job objects, WinRT toasts, the HKCU registry and WebView2 are used directly, and the host calls `tokio::signal::windows` unconditionally.
- **Silent fallback to the inbox ConPTY.** If `conpty.dll` or `OpenConsole.exe` is missing next to the host exe (deleted, blocked, or a non-x64 build), portable-pty and `conpty.dll` fall back to the Windows inbox conhost without an error. On Windows 10 Raw OMP then piles up omp footer/spinner rows whenever the footer holds glyphs the inbox conhost measures differently from omp (🏷️, ZWJ sequences, ⚡). Only the host's startup `bundled ConPTY …` log line ([host.md#logging](host.md#logging)) reports it.
- **Other prerequisites and conventions, by design:**
  - **omp version coupling.** The bridge imports omp internals (`@oh-my-pi/pi-coding-agent/config/model-roles`, `config/registry`, `slash-commands/builtin-registry`, `tools/browser/tab-supervisor`, `@oh-my-pi/pi-utils`, `@oh-my-pi/pi-tui` types), and the host and `omp-test-session` rely on omp CLI flags (`launch --profile --cwd --config`, `--resume`, `-e`, test flags) and env names (`OMP_PROFILE`, `PI_PROFILE`, `PI_CODING_AGENT_SESSION_DIR`, `PI_CONFIG_DIR`). No compatible range is declared; another omp version can break them ([bridge.md](bridge.md)).
  - **PR status needs `gh` or `az`** on `PATH` and signed in: GitHub remotes use `gh`; Azure DevOps remotes use the Azure CLI (the MSI's `az.cmd`, run through its bundled `python.exe`, or a standalone `az.exe`). Without the CLI there is no PR to show ([right-panel.md#pr-status](right-panel.md#pr-status)).
  - **Browser relay mode needs Chrome with OMP's browser-relay extension.** The app does not detect it; relay mode just fails without it.
  - **One real host per Windows user.** The mutex `Local\OmpDesktopHost`, AUMID `OmpDesktop.Host`, protocol handler `omp-desktop-host:` and Run value `OmpDesktopHost` are fixed; the last real host to start owns the toast and protocol registration. Test hosts (`OMP_DESKTOP_HOST_FILE`) are the supported way to run more.
  - **IPv4 loopback only.** The host listens on `127.0.0.1` and the GUI connects there.
  - **Snippets and cost follow optional personal-extension conventions.** Snippets are read from `snippets` folders next to the agent and project config, in the discovery/order of a `prompt-snippets` extension; without such a folder the picker is empty. Cost prefers an installed `session-cost-report` extension and otherwise reports omp's native usage (`source: "native"`) ([bridge.md](bridge.md#snippets)).
  - **New sessions default to the profile `default`** (omp's base profile under `~/.omp/agent`) unless the folder's most recent session used another; the New Session dialog lists the other profiles it finds.
  - **Release builds download NSIS** (and its Tauri plugin) from GitHub on first build, so they need network access; the installer uses Tauri's default WebView2 bootstrapper, which downloads the runtime only when it is missing.
  - **Build tooling couplings.** `app` and `packages/collab-client` both use TypeScript 7 (`^7`, the native compiler: no JavaScript compiler API, so editors use their bundled TypeScript for `app/`); `nsis/hooks.nsh` uses internals of Tauri's NSIS template and `webview2-com`/`windows-core` are pinned to match `tauri-runtime-wry`, so a Tauri upgrade must re-check both; the collab-client scripts (`smoke`, `loopback`, `probe`, `watch-relay`) need their own `npm ci` in `packages/collab-client`.
- **Explicit quit, uninstall, or holder crash kills holder-owned processes.** Tray Quit, plain `--quit`, console
  signals, uninstall, and a crash of `omp-pty-holder-v1.exe` itself end its attached process trees (`KILL_ON_JOB_CLOSE`).
  Compatible Full host upgrades use `--quit --detach` so live `omp` and shell PIDs survive host replacement; when the
  holder is absent or incompatible, [Upgrade restore](host.md#upgrade-restore) falls back to resuming journal-backed
  `omp` and reopening shells in new processes. [Move to terminal](host.md#moving-to-a-terminal) remains available for
  moving a session into a standalone console window.
- **Restore is one-shot and best-effort.** Sessions without a journal are skipped; invalid/missing cwds can skip or
  fail (shells try the home directory). Only retained shell output is seeded, not omp TUI frames. A crash/startup
  failure after consume loses the restore; a capture failure leaves the host running (CLI exit `4`) so the caller can
  retry or quit without restore. Old/foreign/malformed saves are rejected;
  a registry scan exceeding 3 s can miss an already-live session and permit duplicate resume. The GUI's 10 s gate
  timeout proceeds without remapping. Exact guard/report contracts: [protocol.md#restore-manifest](protocol.md#restore-manifest),
  [#host-restore](protocol.md#host-restore).
- **Upgrade-path caveats.** The first upgrade from a pre-feature running host cannot capture. An interactive
  version-bump installation that uninstalls first can stop without saving and delete a pending restore before
  PREINSTALL. See [release-and-install.md](release-and-install.md#upgrade-any-change-outside-the-gui).
- **Sessions are listed only with Collab hosting.**
  - An `omp` without `collab.autoStart` is invisible ([omp configuration](#omp-configuration)).
  - Per upstream `omp://collab.md`, a room publishes its registry endpoint only once its relay connection succeeds. So with the relay unreachable, terminal-started sessions are not listed. Host-spawned ones stay as `starting` rows.
- **Custom relays: `wss://` or local `ws://` only.** Sessions on a custom `collab.relayUrl` are joinable over `wss://` (any host) or `ws://localhost`/`ws://127.0.0.1`. A `ws://[::1]` relay is refused by collab-client's link parser with an explicit error (the CSP cannot allow IPv6 literals); use `ws://127.0.0.1`.
- **Collab relay drops.** omp's relay link to `wss://my.omp.sh` drops every few minutes (cause unverified: relay/Cloudflare or an in-path proxy). Sessions on the host's [local relay](host.md#local-collab-relay) (host-spawned, and terminal profiles with `collab.relayUrl: ws://127.0.0.1:47862`) are not affected in the GUI; only the relay's upstream to `my.omp.sh`, and so a phone guest, drops and reconnects. Sessions still hosted on `my.omp.sh` directly: each session pane is read-only for the outage; the GUI recovers in the existing guest without a rejoin ([gui.md](gui.md#collab-join-rejoin-and-lru), [known bugs](../follow-ups-and-features/known-bugs.md)).
- **Local relay needs port 47862.** The real host binds a fixed loopback port so terminal profiles can name it. If another program holds it after 10 tries in 3 s, the host runs without the relay (`WARN local relay disabled: …`): host-spawned sessions then use `my.omp.sh`, but terminal profiles configured for the local relay do not fall back: they cannot host their room (unlisted) or, when the port's holder is a relay, use that one, until a host with the relay runs. A local process that takes the port while the host is down learns the room ids of such sessions and can disrupt them, though not read them (sealed end to end; [security model](#security-model)); `SO_EXCLUSIVEADDRUSE` only protects the port while the host holds it. The upstream connection has no proxy support.
- **Bridge controls need the bridge in the main TUI agent.** The bridge activates only when `ctx.agent.kind === "main"`, the mode is `tui`, and there is a UI (`isMainTui`). Other sessions get `no_bridge`: the composer falls back to the Collab prompt (slash commands are not expanded) and model/thinking controls are unavailable.
- **Unread detection for unbridged sessions** relies on registry `busy` edges, and idle hosts are polled every 3 s. A turn shorter than about 3 s may go unmarked. Bridged sessions are exact.
- **Resource caps:**
  - 8 joined Collab sessions (older ones rejoin on reselect);
  - 2 live Browser panes and 2 live PR-status panes in separate pools;
  - exited PTYs listed for 5 min.
- **Browser pane CDP ports** are unauthenticated loopback ports. Any local process can drive an open Browser pane (never the app UI or a PR pane). PR-status panes have no CDP port. Pane eviction currently uses creation order rather than last show ([right-panel.md#pane-lifecycle](right-panel.md#pane-lifecycle)).
- **Test isolation gaps.** `OMP_DESKTOP_HOST_FILE` does not cover:
  - A test host still indexes the user's real history stores and sees their sessions in the Collab registry (read-only); `--test-only-own` only hides them.
  - A host started *without* it is a real host, even a dev build: it re-registers the toast AUMID and the `omp-desktop-host:` protocol handler to its own exe until the installed host starts again.

  See [AGENTS.md](../AGENTS.md#testing-safety-rules).
- **PR-status lifecycle edge cases.** A saved `pr` selection briefly falls back to Changes while lookup is pending. After a frontend reload, adoption preserves the current PR/sub-page but navigates other pages back to the session's PR. No-PR cleanup starts adoption even without a pane tab, but a close issued while disconnected before adoption is not retried on reconnect. See [right-panel.md#pr-status](right-panel.md#pr-status) and [known bugs](../follow-ups-and-features/known-bugs.md).
- **Uninstall vs. config.** Uninstalling deletes `%LOCALAPPDATA%\OMP Desktop\bridge\` (`omp-desktop-bridge.ts`, `package.json`, `skills\`), which `~/.omp` configs reference. Remove those `extensions:` entries first ([release-and-install.md#rollback](release-and-install.md#rollback)).
- **Unsigned installer.** `tauri.conf.json` has no signing configuration, so Windows SmartScreen warns when another user runs the installer ("Windows protected your PC" → **More info** → **Run anyway**).
- **Dictation is English only and CPU only.** NVIDIA Parakeet TDT 0.6B v2 English (int8) via sherpa-onnx; no GPU provider. Partial text is provisional and can briefly show wrong words; decoder repetition loops on audio cut mid-word are trimmed (`pipeline.rs trim_repetition`). The model loads at every dictation start, and partials only start once it has loaded (the queued audio is then decoded at once). Validation needs a Windows default microphone to pass.
