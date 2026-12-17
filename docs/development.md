# Development

How to build, run, and test OMP Desktop on a developer machine without disturbing the user's real omp sessions or the
installed app. Covers toolchain, dev loops (Tauri dev, browser mode), the isolated test host, every test tool in the
repo, the checks to run before committing, the testing safety rules, and known build quirks. Shipping is covered in
[release-and-install.md](release-and-install.md).

**Source of truth**
- `Cargo.toml` (workspace), `.cargo/config.toml` (`SHERPA_ONNX_LIB_DIR`), `scripts/sherpa-onnx-libs.ps1`, `app/package.json`, `app/scripts/tauri.mjs`, `app/vite.config.ts`, `app/vite-dev-host.ts`, `app/tsconfig*.json`
- `app/src-tauri/{Cargo.toml,build.rs,tauri.conf.json,capabilities/default.json}`, `app/src-tauri/src/{lib.rs,window.rs,host_bootstrap.rs}`, `app/src-tauri/src/stt/session.rs` (speech model test)
- `crates/omp-desktop-host/{build.rs,src/config.rs,src/main.rs,src/hub.rs}` (exe manifest, flags, test mode, path resolution)
- `crates/omp-devtools/src/bin/omp-test-session.rs`, `crates/omp-desktop-host/smoke/{host-smoke,restore-smoke,lib}.mjs`, `scripts/update.ps1`, `scripts/prepare-update.ps1`
- `bridge/test/{pipe-harness.mjs,host-e2e.mjs,session-kit.mjs,bridge-control.test.mjs}`, `bridge/test/fixtures/bridge-runtime.mjs`, `crates/omp-history/examples/history_smoke.rs`
- `packages/collab-client/{package.json,scripts/*}`, `app/scripts/win-probe.ps1`
- `.omp/skills/omp-desktop-update/SKILL.md`, `.omp/skills/omp-desktop-update/scripts/{run.ps1,inspect.mjs}`
- `omp-cli-compat.json`, `scripts/check-cli-parity.ps1`, `scripts/cli-parity/{resolve-omp.ps1,sync-compat.ps1,surface-map.json,watch.ps1,install-watcher.ps1,uninstall-watcher.ps1}`, `scripts/cli-parity/probes/*`, `.omp/skills/omp-cli-parity/SKILL.md`
- `AGENTS.md`, `.gitignore` (repository worktree policy), `.nvmrc`, `.gitattributes`, `.editorconfig`, `crates/omp-pty/src/launch.rs` (omp discovery)

Last verified against commit `d905248` (window restore probe; other sections as of `0c92825` or earlier).

## Prerequisites

| Tool | Minimum | Needed for |
|---|---|---|
| Windows | 10 version 1809 (build 17763), x64 | Everything is Windows-only: ConPTY (1809+), named pipes, WebView2, HKCU registration. ARM64 is unverified: `scripts/build-release.ps1` names an `arm64` installer for an `aarch64` toolchain, but no ARM64 build has been run. |
| Node.js | 24 | Vite/Tauri CLI, harnesses. `.nvmrc` says `24`; `app/package.json` and `packages/collab-client/package.json` declare `engines.node >= 24` (npm warns on an older Node). The smoke and bridge harnesses themselves check for Node 22+ at start (global `WebSocket`, `Promise.withResolvers`); the update skill's `run.ps1` refuses Node below 24. |
| npm | the one bundled with Node | `app/` and `packages/collab-client/` installs. Bun is not needed. |
| Rust (rustup, stable MSVC toolchain) | 1.90 | `[workspace.package] rust-version = "1.90"` (MSRV, inherited by every crate), so Cargo refuses an older compiler. The workspace uses `edition = "2024"` and `let` chains. There is no `rust-toolchain.toml`: any newer stable works. |
| Visual Studio 2022 C++ Build Tools (MSVC) + Windows SDK | — | Rust MSVC linking, and the SDK's resource compiler for `tauri-winres` (the host's icon, version info and manifest in `crates/omp-desktop-host/build.rs`; the GUI's resources through `tauri-build`). Neither script checks for them up front: a missing one fails the cargo build. |
| WebView2 Runtime (Evergreen) | — | GUI and browser panes (`ICoreWebView2Settings3` in `window.rs`, Edge-only flags in `browser_pane.rs`). Preinstalled on Windows 11 and current Windows 10. |
| PowerShell (`pwsh`) | 7.2 | Every `.ps1` in the repo declares `#Requires -Version 7.2`. Windows PowerShell 5.1 is not enough, and Windows does not ship `pwsh`. |
| omp | see below | Host-spawned sessions, `omp-test-session` and the harnesses. Discovery: `--omp`, settings `ompPath`, `%LOCALAPPDATA%\omp\omp.exe`, then `omp.exe`/`omp.cmd`/`omp.bat` on `PATH`, then `omp.ps1` (`find_omp` in `crates/omp-pty/src/launch.rs`; `Hub::omp_path` in `hub.rs`). Launcher scripts are run through `cmd.exe`/PowerShell ([host.md](host.md#spawning-omp)). |
| Git for Windows | — | Right-panel Changes/Files panes and the worktree commands. Its `sh` also runs the post-checkout hook in the `worktree.rs` tests. `gh` / `az` are optional (PR base detection; see [right-panel.md](right-panel.md)). |
| NSIS | auto-downloaded | Only for installers. The Tauri CLI downloads NSIS and its Tauri NSIS plugin from GitHub on the first `--bundles nsis` build and caches them in `%LOCALAPPDATA%\tauri\NSIS`, so that build needs network access (or a pre-filled cache). |

**omp version.** OMP Desktop is coupled to omp: the bridge imports omp internals, and the host and `omp-test-session`
rely on omp CLI flags and environment variable names. There is no declared compatible range. These docs were last
checked with `omp/18.15.0` (`omp --version`, harmless to run); the version recorded in [bridge.md](bridge.md) is the
one its own verification ran against. Subagent image delivery uses that release's lifecycle and literal-prompt APIs.
Other omp versions may need code changes.

Repository policy files:
- `.nvmrc` (`24`) for nvm-style Node managers; `engines.node` as above.
- `rust-version = "1.90"` in the workspace `Cargo.toml`.
- `.gitattributes` (`* text=auto eol=lf`; images binary): the repository is LF everywhere, whatever the clone's
  `core.autocrlf`.
- `.editorconfig`: UTF-8, LF, final newline; 4 spaces for Rust and `.ps1`, 2 for TS/JSON/CSS, tabs for `*.mjs`,
  `bridge/*.ts`, `packages/collab-client/**/*.ts` and `app/src/collab-ui/**` (the ported upstream code).
- `LICENSE` (MIT) at the repo root; the ported upstream code keeps its own `LICENSE-oh-my-pi` files.

Shell note: if `cargo` is not on `PATH` in your shell (for example a shell started before rustup was installed),
prepend `%CARGO_HOME%\bin`, which is `%USERPROFILE%\.cargo\bin` by default. `scripts/build-release.ps1` does this
itself and stops with `rustc not found (install Rust via rustup …)` when Rust is missing; `scripts/update.ps1`
resolves `rustc` the same way for a Full update.

First-time setup (from the repo root):

```powershell
pwsh -NoProfile -File scripts\sherpa-onnx-libs.ps1   # verified speech-to-text static libraries the GUI links (118 MB download)
cd app;                       npm ci   # GUI frontend + Tauri CLI; links packages/collab-client
cd ..\packages\collab-client; npm ci   # only for collab-client's own typecheck/smoke scripts
```

The first line is needed before any cargo build of the GUI crate in a new checkout or worktree, and again after
`cargo clean` ([build quirks](#build-quirks)); `npm run tauri dev`/`build` and `scripts/build-release.ps1` run it
themselves.

`app/` consumes `packages/collab-client` as source through `file:../packages/collab-client`, so the GUI build needs
only the first `npm ci` (`scripts/build-release.ps1`, which `scripts/update.ps1` runs for both update modes, runs only
that one, again whenever `app/package-lock.json` changed since its last `npm ci`, via `scripts/app-deps.ps1`). The collab-client scripts (`tsx`, its own
TypeScript) need the second. Both packages use TypeScript 7 (`^7`, the native compiler; `scripts/build-release.ps1`'s
typecheck takes about 1 s instead of 10–14 s with TypeScript 6); each `tsc` runs from its own package.

### Build units

The full repo map is in [architecture.md](architecture.md#repo-map). For building, these are the units:

| Unit | Kind | Build / run |
|---|---|---|
| `omp-desktop` (`app/src-tauri`, lib `omp_desktop_lib`) | Cargo package, Tauri v2 GUI | `npm run tauri dev` / `npm run tauri build` in `app/`. `npm run tauri` runs `app/scripts/tauri.mjs`, a thin wrapper around the Tauri CLI (see [Tauri dev](#tauri-dev-normal-loop)) |
| `omp-desktop-host` | Cargo bin | `cargo build -p omp-desktop-host` |
| `omp-registry`, `omp-history`, `omp-pty` | Cargo libs used by the host | `cargo test -p <crate>` |
| `omp-devtools` | Cargo bin `omp-test-session` | `cargo build -p omp-devtools` |
| `app/` | npm project (Vite 8 + React 19 + TypeScript 7) | `npm run dev` (Vite only), `npm run build` (`tsc && vite build`) |
| `packages/collab-client` | npm package, consumed by `app/` as `file:../packages/collab-client` (source TS, no build step) | `npm run typecheck` |
| `bridge/omp-desktop-bridge.ts` | omp extension, loaded as TS by omp | no build step; tested by `bridge/test/*.mjs` |

One Cargo `target\` at the repo root serves the whole workspace (including the GUI). Gitignored outputs: `target/`,
`app/dist/`, `app/src-tauri/gen/schemas`, `app/src-tauri/permissions/autogenerated/`, `app/src-tauri/binaries/`
(release sidecar staging), and `.spike-tmp/` (all test scratch).

## Worktrees

Create this project's new linked worktrees under the **main working tree's** `.worktrees/` directory:
`<main checkout>\.worktrees\<name>`. `/.worktrees/` is ignored by the repository's `.gitignore`.
Do not create sibling folders such as `<main checkout>-<name>` or use a shared/global worktree directory.

```powershell
git -C '<main checkout>' worktree add -b feature/example '<main checkout>\.worktrees\feature-example' HEAD
```

This creates a new branch at the main working tree's current commit. When starting from a linked worktree,
resolve the main working tree from the first entry of `git worktree list --porcelain` and still place the new
checkout under that main root, not inside the linked checkout. In the app, `.worktrees` is the default placement of
the folder menu's **New worktree** submenu, next to sibling `<repo>-worktrees*` folders and the parents of existing
linked worktrees; the app branches from the freshly fetched main of the repository's remote (the local default
branch, with a warning, when there is no remote or the fetch fails)
([left-pane worktree commands](right-panel.md#left-pane-worktree-commands)). Existing worktrees are not moved
automatically: running sessions may depend on their current paths.

## Running dev

Build the host first; the debug GUI looks for it next to its own exe, then at `<repo>\target\debug\omp-desktop-host.exe`
(compile-time path, `locate_host_exe` in `host_bootstrap.rs`). On a fresh clone `tauri dev` therefore fails with
"omp-desktop-host.exe not found (looked in: …)" until this has run:

```powershell
# from the repo root
cargo build -p omp-desktop-host
cargo build -p omp-devtools        # optional: omp-test-session
```

Path resolution in the dev layout (no settings overrides):

| Who looks for | Finds | Code |
|---|---|---|
| GUI → host exe | `target\debug\omp-desktop-host.exe` | `host_bootstrap.rs` `locate_host_exe` |
| Host → bridge | `<repo>\bridge\omp-desktop-bridge.ts` (walks up from the exe dir) | `hub.rs` `Hub::bridge_path` |
| Host → GUI exe (toast activation) | `target\{debug,release}\omp-desktop.exe` or `app\src-tauri\target\…` | `hub.rs` `Hub::gui_path` |
| Host, `omp-test-session`, cargo tests → ConPTY | `conpty.dll` + `OpenConsole.exe` next to the exe (`target\<profile>\`, `target\<profile>\deps\`), else the inbox conhost | `portable-pty` `load_conpty`; copied by `crates/omp-pty/build.rs` |

### Bundled ConPTY in dev builds

`crates/omp-pty/build.rs` copies `vendor/conpty/conpty.dll` and `OpenConsole.exe` (x64 targets only) into the profile
dir that holds the exes (`target\<profile>\`, or `target\<triple>\<profile>\`, found as the parent of the `build`
dir around `OUT_DIR`) and into its `deps\`. Every build of a binary that links `omp-pty` (host, `omp-test-session`,
`omp-pty`/host cargo tests) therefore uses the [bundled ConPTY](host.md#bundled-conpty), and a fresh clone or
`cargo clean` gets the files back on the next build. Details:

- A destination is written (temp file + rename, with the vendored file's mtime) only when its bytes differ. A running
  host or `OpenConsole.exe` locks the copies, but identical copies are left alone, so the build still succeeds; if
  the vendored files changed while a process holds the old copies, the build fails with "replace … with the vendored
  copy … (stop the host/omp-test-session using it, then rebuild)".
- The script watches the vendored files and the copies (`rerun-if-changed`): a deleted copy, or one overwritten with a
  newer timestamp, is restored by the next `cargo build` of a crate that depends on `omp-pty`.
- It assumes cargo's default `build.build-dir` (the target dir). With a separate build dir the copies land under it,
  not next to the exes.
- A host started from `target\debug\` logs `bundled ConPTY present …` at startup, or a `WARN … fall back to the
  Windows inbox conhost` line ([host.md#logging](host.md#logging)). To compare with the inbox conhost, move the two
  files out of `target\debug\` while no host runs; the next `cargo build` puts them back.

### Tauri dev (normal loop)

Run against an [isolated test host](#isolated-test-host), never against the real one:

```powershell
$env:OMP_DESKTOP_HOST_FILE = '<repo>\.spike-tmp\dev\host.json'   # absolute; same value as the test host
$env:OMP_DESKTOP_INSTANCE  = 'dev'
cd '<repo>\app'
npm run tauri dev
```

- `tauri dev` runs `beforeDevCommand` (`npm run dev` → Vite on `http://localhost:1420`, or `OMP_DESKTOP_DEV_PORT`;
  `strictPort`), builds the debug `target\debug\omp-desktop.exe`, and loads `devUrl`. Vite ignores `src-tauri/**`.
  Tauri rebuilds the GUI when Rust changes; add `--no-watch` to stop that.
- **Second dev GUI.** Only one Vite can own a port. To run a second dev GUI next to one on 1420, set
  `OMP_DESKTOP_DEV_PORT=<port>` (for example `1520`) in the same `.ps1` that sets `OMP_DESKTOP_HOST_FILE` /
  `OMP_DESKTOP_INSTANCE`, start the test host from that script too (or otherwise give the host the same variable:
  without it the host's WebSocket handshake answers 403 "origin not allowed" for that Vite origin), then run
  `npm run tauri dev`. Go through `npm run tauri`, not `npx tauri`: the wrapper `app/scripts/tauri.mjs` inserts
  `--config {"build":{"devUrl":"http://localhost:<port>"}}` right after the `dev` subcommand, also behind global
  options such as `--verbose` (and prints that line); every other command and argument passes through unchanged, and a
  `--config` of your own still wins. Vite then serves
  `http://localhost:<port>` (HMR on `<port>+1` when `TAURI_DEV_HOST` is set). Changing the port changes the compiled
  devUrl, so the GUI is rebuilt.
- To start another test GUI against an already-running Vite, run
  `npm run tauri -- dev --no-watch --config '{"build":{"beforeDevCommand":""}}'` with the same `OMP_DESKTOP_DEV_PORT`
  as that Vite, or run a copy of the debug exe. Debug builds load `http://localhost:<OMP_DESKTOP_DEV_PORT or 1420>`,
  so Vite must be up.
- Debug builds keep DevTools (Ctrl+Shift+I). Release builds do not.
- If other processes hold the exes under `target\` (for example another agent's test GUI), build into a separate
  `CARGO_TARGET_DIR`. The debug GUI's host fallback still points at `<repo>\target\debug`.

What goes wrong without the two env vars:

| Missing | Effect |
|---|---|
| `OMP_DESKTOP_INSTANCE` | The dev GUI shares the single-instance mutex with the installed app (`com.johntorres.ompdesktop-sim`, tauri-plugin-single-instance). If the installed GUI is running, the dev process hands its arguments to it and exits. |
| `OMP_DESKTOP_HOST_FILE` | The dev GUI uses the real `%LOCALAPPDATA%\OmpDesktop\host.json`. It joins the user's real host and real sessions. If no host is running, it launches the debug host as the **real** host: real data dir, the toast AUMID and protocol handler re-pointed at the debug exe, and the tray "Start at login" toggle live. |

### Browser mode (UI only)

`npm run dev` in `app/`, then open `http://localhost:1420` (or the `OMP_DESKTOP_DEV_PORT` port) in a browser. The dev-only Vite plugin
`app/vite-dev-host.ts` stands in for two Tauri commands:

| Endpoint | Returns | Notes |
|---|---|---|
| `GET /__omp/host-endpoint` | `{pid, port, token, startedAt}` of a live host | Reads `OMP_DESKTOP_HOST_FILE` (else the real host.json) **from the Vite process env**. Never launches a host; 503 if none. |
| `GET /__omp/profiles` | `["default", …]` | Profiles under `~/.omp/profiles/<p>` that have an `agent` dir. |

Both endpoints answer only same-origin GET requests (Host must be `localhost:<port>`/`127.0.0.1:<port>`, and Origin
must match). Tauri-only features degrade in `app/src/host/platform.ts`: no folder picker, no Files/Changes/Browser panes
("Needs the desktop app"), no Show terminal.

### Tauri commands

Adding a GUI command touches three places: `generate_handler!` in `app/src-tauri/src/lib.rs`, the
`AppManifest::commands` list in `app/src-tauri/build.rs`, and an `allow-<command>` entry in
`app/src-tauri/capabilities/default.json`. The capability is scoped to the `main` webview, so browser panes cannot
invoke anything. See [gui.md](gui.md) and [architecture.md](architecture.md#security-model).

## Isolated test host

A test host is the real `omp-desktop-host.exe` with `OMP_DESKTOP_HOST_FILE` set plus test flags. The complete flag and
variable reference is in [host.md](host.md#cli-flags) and [host.md](host.md#environment-variables). These are the
ones used for testing:

| Flag / variable | Effect |
|---|---|
| `OMP_DESKTOP_HOST_FILE=<abs>\host.json` | Test mode (`Paths::from_env`, `config.rs`) for any file other than the real `%LOCALAPPDATA%\OmpDesktop\host.json` (host-spawned omp inherits that value; naming it means the real host, and TEST ONLY flags then exit 2, see [host.md](host.md#single-instance)): the data dir becomes that file's directory, the single-instance mutex becomes `Local\OmpDesktopHost-<fnv1a(path)>`, login autostart, the toast AUMID and the `omp-desktop-host:` protocol handler are never registered (`main.rs` `run_host`), the tray "Start at login" item is disabled, and toasts fire only for host-owned or bridged-to-this-host sessions (`Hub` toast path in `hub.rs`). Its toasts carry `hostFile=<this path>`; a click runs the exe the real host registered, which forwards to this host only if the path is a local `<drive>:\…\host.json` ([host.md](host.md#gui-activation)). The value must be absolute; otherwise the host exits with code 2. The GUI and the bridge read the same variable. |
| `--headless` | No tray. Logs go to stderr too. Quit with a `quit` line on stdin or Ctrl+C. |
| `--test-spawn-dir D` | Host-spawned omp gets `--no-extensions --no-skills --thinking off --model <test-model> --session-dir D\pty-<ms>` and an environment scrubbed of all `OMP_*`/`PI_*`. Resume is refused for files outside the test dirs. D is indexed as a history store. **Without this flag, New session and Resume launch real omp.** |
| `--test-model M` | Model for test spawns (default `github-copilot/gpt-6-luna`, GitHub Copilot GPT-6 Luna). |
| `--test-history-dir D` | Extra history store (repeatable). |
| `--test-only-own` | The live list keeps only host-owned PTYs and sessions whose bridge authenticated to *this* host (`retain_own`). `session.link` and `bridge.call` serve only listed rows, so the user's other sessions are invisible and unreachable. |
| `--bridge PATH` | Bridge file for host-spawned omp. Useful for a no-op bridge or a copy. |
| `OMP_DESKTOP_INSTANCE=<[A-Za-z0-9_-]{1,32}>` (GUI) | No single-instance forwarding, and an own state folder (`window.rs` `test_instance_dir`): `<dir of OMP_DESKTOP_HOST_FILE>\gui-<suffix>\`, or `%LOCALAPPDATA%\com.johntorres.ompdesktop\instances\<suffix>\` when that variable is unset. It holds `webview\` (WebView2 profile), `browser\` (browser-pane profiles), `pr-browser\` (shared PR-pane profile) and `window.json` (bounds). |
| `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<n>` (GUI) | CDP on the app UI webview, **only** in a debug build with `OMP_DESKTOP_INSTANCE` set. Every other build strips `WEBVIEW2_*` at startup (`lib.rs` `run`). |
| `OMP_DESKTOP_LOG` | `tracing` EnvFilter for the host (default `info`). |
| `OMP_DESKTOP_DEV_PORT=<port>` (host, Vite, `npm run tauri`) | Dev only: Vite serves on that port, `npm run tauri dev` points `devUrl` at it, and the host additionally accepts the WebSocket `Origin` `http://localhost:<port>` (read once; not a valid port number → ignored). `http://localhost:1420` is always accepted. See [Tauri dev](#tauri-dev-normal-loop). |

Recipe (PowerShell **script file**, run with `pwsh -NoProfile -File`; quote paths, see the warnings below):

```powershell
$repo = '<repo>'   # absolute path of this checkout
$t    = "$repo\.spike-tmp\dev"
New-Item -ItemType Directory -Force "$t\spawn", "$t\cwd" | Out-Null
$env:OMP_DESKTOP_HOST_FILE = "$t\host.json"
& "$repo\target\debug\omp-desktop-host.exe" --headless --test-only-own --test-spawn-dir "$t\spawn"
# stop: type `quit` + Enter, or Ctrl+C, or from another shell with the same env:
#   & "$repo\target\debug\omp-desktop-host.exe" --quit
```

Then start the GUI as in [Tauri dev](#tauri-dev-normal-loop). Get test sessions into it one of two ways:
- **Host PTY:** New session in the test GUI with a cwd under `.spike-tmp` (for example `$t\cwd`). The test flags apply.
- **External bridged session:**
  `target\debug\omp-test-session.exe --name a --extension "$repo\bridge\omp-desktop-bridge.ts" --env "OMP_DESKTOP_HOST_FILE=$repo\.spike-tmp\dev\host.json"`
  (in the same PowerShell script, so `$repo` is set).
  Its bridge authenticates to the test host, so it shows up under `--test-only-own`.

Shell quoting: bash shells such as Git Bash eat unquoted backslashes. `C:\src\omp-desktop\.spike-tmp\x\host.json`
turns into `C:srcomp-desktop.spike-tmpxhost.json`, which is drive-relative. The host and GUI reject that (exit 2), but
it used to scatter overlays and logs into the cwd (`config.rs` test `relative_and_drive_relative_host_files_are_rejected`).
Bash also expands `$t` and `$env:` inside a double-quoted `pwsh -Command "…"`, so the assignment silently never runs;
put the recipe in a `.ps1` file instead, whatever shell you start it from.

Inherited host file: every host-spawned omp exports `OMP_DESKTOP_HOST_FILE=%LOCALAPPDATA%\OmpDesktop\host.json`, so an
agent shell inside a GUI-started session already carries the **real** host file. If your own assignment does not run,
the host sees that value. Before the guard below existed, such a host started as a "test host" on the real file beside
the real host, replaced its `host.json`, and took over the bridges of every real session until the real host
restarted. The host now treats that value as the real host and refuses TEST ONLY flags on it (exit 2), and refuses any
host file a live host owns ([host.md](host.md#single-instance)). Still, set the variable in the same script that starts
the host, and check that the `listening … host_file=` log line names your test path before you continue.

Cleanup: a hard-killed host leaves its `host.json` behind. Readers check that the pid is alive and the port is open, so
the stale file is harmless, but delete it. Host-owned PTYs die with the host (job object `KILL_ON_JOB_CLOSE`,
`crates/omp-pty/src/job.rs`). A test GUI's `gui-<suffix>\` state folder sits next to the test `host.json`, so deleting
the scratch dir removes it too.

## Test tools

| Tool | Run | Touches |
|---|---|---|
| `omp-test-session` (`crates/omp-devtools`) | `target\debug\omp-test-session.exe [--name N] [--model M] [--models A,B] [--extension ABS]… [--env K=V]… [--profile P] [--relay-url URL] [--omp PATH] [--base-dir DIR] [--cols C --rows R] [--ready-timeout S] [--keep]` | Starts one throwaway omp TUI in a ConPTY (details below). Model calls only when you prompt it. |
| Host smoke | `node crates/omp-desktop-host/smoke/host-smoke.mjs [--omp-session [--prompt]] [--toast] [--idle-seconds N]` (`HOST_EXE` overrides `target\debug\omp-desktop-host.exe`) | Isolated headless test host under `.spike-tmp\host-smoke-*` (creates `<repo>\.spike-tmp` on a fresh clone). Checks WS auth/origin (the dev origin is `http://localhost:${OMP_DESKTOP_DEV_PORT \|\| 1420}`; the test host inherits the same variable), `host.info`, `sessions.list` (real sessions listed read-only), settings, history (read-only), shell PTY attach/replay/kill, bridge HMAC accept/reject, second instance `--open`, clean quit. `--omp-session` adds a test omp spawn (no prompt) plus `model.cycle` and link; it watches `<config root>\run\collab-hosts` (config root = `<home>\<PI_CONFIG_DIR or .omp>`, as `crates/omp-registry/src/paths.rs`) and tolerates that directory not existing yet. `--prompt` adds one cheap prompt whose row must stay listed through the turn. `--toast` adds fake-bridge Ask and `agent_end` toasts (an aborted turn and one ending while `ui.viewing` shows the session focused must not toast, a finished one must), activation of the completion toast's own click URI, an unexpected-exit error toast (it kills the test omp from outside the host) whose activation must only show the GUI, and a no-GUI activation of an unlisted id. With `--prompt`, the prompt turn's toast must be in Notification Center first (completion, or error when the turn ended with an error, for example a test model the provider rejects); the session's toasts are then removed so the absence checks see only the fake-bridge events, and the final `agent_end` waits out the 5 s collapse window. The activation goes through the HKCU handler, so it runs the exe the real host registered, not the build under test. Exit 1 on any failed check. Requirements: [Harness requirements](#harness-requirements). |
| Restore smoke | `node crates/omp-desktop-host/smoke/restore-smoke.mjs [--prompt]` (`HOST_EXE` may name an absolute alternate host exe) | Repeated isolated `--test-only-own` hosts under `.spike-tmp\restore-smoke-*`: version helper, busy abort, failed-save exit 4 (host left running), restore save/consume and new ids, shell output/prompt replay, journal resume, no-journal skip, plain quit, and stale/foreign restore rejection. No model calls by default; `--prompt` creates the fixture with one cheap prompt. Node 22+ is checked at start. See [Restore smoke](#restore-smoke) |
| Update preview | `pwsh -NoProfile -File scripts\update.ps1 -WhatIf [-AllowDirty] [-Mode Auto\|GuiOnly\|Full]` | Read-only install/baseline inspection and update plan; no build, process stop or installer. **Omitting `-WhatIf` changes the real app** ([release flow](release-and-install.md#updating-from-a-checkout)) |
| Update prepare (isolated) | In a `.ps1`: `$env:OMP_DESKTOP_HOST_FILE = "<abs .spike-tmp\<name>\data\host.json>"`, then `pwsh -NoProfile -File scripts\prepare-update.ps1 -InstallDir "<abs .spike-tmp\<name>\install>" [-Checkout <abs dir>]`, with the install dir holding copies of `target\release\omp-desktop-host.exe`, `omp-desktop.exe` (and the other payload files for a swap) | Plans against the fake install, builds in this checkout (a dirty tree is accepted in this TEST ONLY mode, stamped dirty), and writes `<data>\updates\prepare.json`, `prepare-*.log` and `stage\` ([prepare and apply](release-and-install.md#prepare-and-apply-stage)). Stops and replaces nothing. Without the test host file it refuses `-InstallDir`; never run it without `-InstallDir` in a test, since it would stage for the real install |
| Update end to end (isolated) | In a `.ps1` with a test `OMP_DESKTOP_HOST_FILE` and `OMP_DESKTOP_INSTANCE`: `& scripts\update.ps1 -Mode GuiOnly\|Full -AllowDirty -InstallDir <abs install> -HostArg '--test-only-own', '--test-spawn-dir', '<abs dir>'` | Builds in this checkout (`target\release\`), stages under the test data dir and applies to the fake install: stops, swaps and restarts the test GUI (Full: and the test host, whose shells are restored). Full via the installer is refused. Recipe: [Update end to end](#update-end-to-end) |
| Update speed | `pwsh -NoProfile -File scripts\measure-update-speed.ps1 [-Runs N] [-Mode GuiOnly\|Full\|Both] [-Shells N] [-SkipBuild [-BuildsFrom DIR]] [-Keep] [-LimitMs MS]` | Builds the current tree twice in its own cargo target dir `target\measure-update-speed\` (stamps dirty=0/dirty=1) and times repeated applies against an isolated install, test host and test GUI under `.spike-tmp\update-speed-*`. Test GUI windows appear on the desktop. See [Measuring update speed](#measuring-update-speed) |
| Settings → Updates in a test GUI | A test GUI (`OMP_DESKTOP_INSTANCE`, or `OMP_DESKTOP_HOST_FILE` naming a test host), with `OMP_DESKTOP_UPDATE_CHECKOUT=<abs checkout>` to pick the checkout | `update_check` fetches `origin/main` into that checkout (read-only otherwise); `update_prepare` and `update_apply` are refused before any git command or process start, so a test GUI never creates the stage worktree or runs the applier. Test prepare with the isolated row above and the applier per [host.md#apply-update](host.md#apply-update). `scripts/self-update.ps1` (kept for GUIs built before prepare/apply) still accepts `-Schedule -Mode GuiOnly\|Full -DryRun -StatusFile <abs .spike-tmp\…\status.json>` (`-Mode` is required); **without `-DryRun` it changes the real app** |
| Update skill inspector/supervisor | `.omp/skills/omp-desktop-update/scripts/run.ps1 -Preview` or `-VerifyOnly -Mode GuiOnly\|Full -Before <abs snapshot>`; `node .omp/skills/omp-desktop-update/scripts/inspect.mjs capture\|verify ...` | Preview is read-only and creates no evidence. Capture/verify read the selected host and installed artifacts, writing private safe metadata/reports/screenshots only. VerifyOnly never schedules or starts/stops the app. **A real run without Preview/VerifyOnly updates the installed app through an independent Scheduled Task.** See [verification recipe](#update-skill-verification). |
| Bridge control tests | `node --test bridge/test/bridge-control.test.mjs` | Requires the frontend npm dependencies and reuses Vite's TypeScript compiler. Loads the shipped extension with stateful CLI/transport fixtures to exercise authenticated framing, scoped subagent authorization, image validation and prompt admission. No real omp session, network or model calls; actual CLI image delivery still needs an isolated smoke. |
| Bridge pipe harness | `node bridge/test/pipe-harness.mjs [--skip-prompts] [--skip-profile] [--keep] [--launcher EXE] [--model M]` (`OMP_TEST_SESSION` env also sets the launcher) | A **fake host** (temp host.json + pipe + HMAC handshake) against `omp-test-session` sessions. Makes model calls unless `--skip-prompts` (default model `github-copilot/gpt-6-luna`). Checks `snippets.list` against the session's snippet folders (each snippet from a frontmatter `.md` in its source folder, unique names, none without files; [bridge.md](bridge.md#testing)) and loads `<config root>\extensions\session-cost-report\index.ts` if present; without it the cost-widget/command checks print `SKIP (session-cost-report extension not installed)` and `cost.get` must report `source: "native"`. Writes only under `<repo>\.spike-tmp\` (its run dir and the test sessions' dirs). The profile-inheritance check uses a temp omp home there. |
| Bridge ↔ real host e2e | `node bridge/test/host-e2e.mjs [--host EXE] [--keep] [--model M] [--expect-usage]` | Real debug host (isolated, `--test-only-own --test-spawn-dir`) driven as a GUI client: discovery/auth, every read-only/cheap `bridge.call`, usage windows (a check with `--expect-usage`), the usage-limit `handoff.status` relay via a test-only emitter extension, `/clear` reaching `bridge.state` as `resetBoundary`, reconnect after a host restart, then `session.shutdown` (the test session exits on its own and leaves the live list). It lists only its own test session. No model calls. |
| History smoke | `cargo run -p omp-history --example history_smoke [BASE]` | Read-only scan of a real omp base (default `<USERPROFILE or HOME>\<PI_CONFIG_DIR or .omp>`): store counts, refresh timings, newest rows. |
| Collab client | in `packages/collab-client`: `npm run typecheck`; `npm run loopback`; `npm run probe`; `npm run watch-relay -- [--duration <min>] [--out <file>] [--relay <url>] [--relay-idle]`; `npm run guest-watch -- [--duration <min>] [--name <display name>]` (link in env `COLLAB_LINK`); `npm run smoke -- --instance <id> [--skip-ok] [--abort tool\|stream\|none] [--ask]` | `loopback` and `probe` host a throwaway room on the real relay (`wss://my.omp.sh`) with a random key and need no omp. `watch-relay` is a long-running drop watcher (one throwaway room plus four public control WebSockets; see [Relay watch](#relay-watch)). `guest-watch` joins an existing room as a plain guest and logs its connection events (see [Guest watch](#guest-watch)); it sends nothing. `smoke` joins a session with control and prompts it. Use it **only** on a throwaway `omp-test-session`. |
| Window probe | `pwsh -NoProfile -File app/scripts/win-probe.ps1 -Action tree\|ports\|windows\|capture\|usage\|click\|resize -AppPid <pid> [-Out f.png] [-Seconds N] [-Name btn] [-Width W -Height H]` | Read-only inspection of a running GUI process tree (process roles, CDP ports, WebView2 data dirs, CPU/RAM). `capture` uses PrintWindow, which includes WebView2 content. `click` invokes a named button through UI Automation, and `resize` resizes the window. It matches the window titled "OMP Desktop". |
| Tray restore regression | `pwsh -NoProfile -File app/scripts/win-probe.ps1 -Action restore -AppPid <test GUI pid> [-HostExe <debug host exe>]` | Use a non-maximized [isolated test GUI](#isolated-test-host) under `.spike-tmp` with a Browser pane open. Repeat with only a PR status pane. The probe resizes the window, checks the saved client size, closes to tray and uses the test host's `--open` (same activation as tray Open) to verify the original window returns. |
| Cargo tests | see [Checks](#checks) | Temp dirs only, plus the exceptions in [Harness requirements](#harness-requirements). `omp-pty/tests/conpty.rs` runs `cmd.exe` in a ConPTY. `omp-registry/tests/registry_live.rs` uses mock pipe hosts. `integration.rs` `autostart_toggle_roundtrip` writes and deletes HKCU Run value `OmpDesktopHostTest<pid>`, never `OmpDesktopHost`. |
| Speech model test (ignored by default) | `$env:OMP_DESKTOP_STT_TEST_MODEL_DIR = "<repo>\.spike-tmp\stt\models\parakeet-tdt-0.6b-v2-int8"` (absolute), then `cargo test -p omp-desktop --lib stt -- --ignored --nocapture` | `stt::session::tests::dictation_streams_partials_then_final_then_stopped`. Without a model in that folder it first downloads and installs one there through the app's own download code (about 461 MB from GitHub). Then it loads the model, decodes the bundled validation clip once, and streams the clip through the dictation loop twice in 20 ms chunks at twice real time (after the first 100 ms it waits for the loop's first level event, i.e. until the model has loaded): once ending in silence with a 1.5 s idle timeout, once stopped while speaking. Each run must produce partials, then one final matching the clip, then exactly one `Stopped` (`silence` / `user`). No microphone, GUI or host; it prints model load and decode times. Delete the folder when done. |

`omp-test-session` details (`omp-test-session.rs`):
- Creates `<base>\<name>-<UTC timestamp>` with `overlay.yml` = `autoResume: false` + `collab.autoStart: control`.
  `<base>` is `--base-dir`, else `<repo>\.spike-tmp` of the checkout the binary was built from (compile-time
  `CARGO_MANIFEST_DIR`). If that checkout no longer exists (for example the exe was copied elsewhere), it exits with
  `the checkout this binary was built from (<path>) does not exist; pass --base-dir DIR`.
- Runs `omp launch --profile <p> --cwd <dir> --config overlay.yml --no-extensions --no-skills --session-dir <dir>\sessions --thinking off --model <m> [-e <ext>]…`.
  The default model is `github-copilot/gpt-6-luna` (GitHub Copilot GPT-6 Luna), the same as the host's `--test-model`.
- `--omp` default: the host's discovery minus the `ompPath` setting (`%LOCALAPPDATA%\omp\omp.exe`, then
  `omp.exe`/`omp.cmd`/`omp.bat` on `PATH`, then `omp.ps1`). `--omp` may name a launcher script; a relative `--omp` is
  resolved against the invoking directory (the PTY starts in the session directory); a `--omp` that is not an
  existing file is an error (`--omp <path> is not a file`), and no omp at all asks for `--omp PATH`.
- Removes `CI`, `AGENT`, `CLAUDECODE`, `OMPCODE`, `NO_COLOR`, `FORCE_COLOR` and every `PI_*`/`OMP_*` from the child's
  env, then applies `--env` values. Raw PTY output goes to `<dir>\tui.log`.
- Prints one `{"event":"ready",…}` JSON line once `omp collab list --json` shows the omp. With a launcher script,
  `omp collab list` also runs through it, and the `ready` pid is the omp found in the PTY's process tree, not the
  launcher's. Stdout carries only JSON events.
- Stdin commands: `type`, `send` (C escapes), `key <name>`, `screen`, `render`, `resize`, `detach <secs>`, `stats`,
  `collab`, `quit`. `screen`/`render` redact collab links, room keys and `omp join` arguments.
- `quit` presses Ctrl+C twice and kills the child after 15 s. Stdin EOF kills the child immediately. If the child exits
  on its own, the launcher prints `{"event":"exit",…}`. In every case the dir is deleted unless `--keep`.

### Relay watch

`npm run watch-relay` (in `packages/collab-client`, `scripts/relay-watch.ts`) tells relay-side Collab drops apart
from local-network or Cloudflare problems. It needs no omp and runs until Ctrl+C or `--duration <minutes>`.
- Targets, each reconnecting on its own after a drop: `relay-host` (one throwaway room, random key, `?role=host`),
  `relay-guest` (raw guest in that room, no hello), Cloudflare controls `cf-kraken` (`wss://ws.kraken.com/v2`) and
  `cf-blockchain` (`wss://ws.blockchain.info/inv`), non-Cloudflare controls `fly-echo` (`wss://echo.websocket.org`)
  and `aws-postman` (`wss://ws.postman-echo.com/raw`).
- Every 15 s each control gets an app-level ping (kraken `{"method":"ping"}`, blockchain `{"op":"ping"}`, echo text)
  and the host broadcasts one sealed `agents` frame to the guest (`--relay-idle` turns the relay keepalive off). A
  target that should answer and stays silent over 35 s logs `msg-gap` at the next 15 s tick, then `msg-resume`.
  `ws.ping()` is used only where the runtime has it (not Node's undici WebSocket).
- Host reconnect policy (omp-like): same room, backoff 1 s doubling to 5 s; while the relay answers 4009 it keeps
  retrying and records the refusal count and duration; after 150 s of 4009 it takes a new room (`rotate`). The guest
  retries the current room with the same backoff (4004 = `refused`, 4001 = `kicked`). Controls back off up to 30 s.
- Every 30 s: DNS lookup and TCP-connect timing (`net.connect`) to the relay host and every control host on 443.
  Connects of 1-3 ms to distant hosts mean a local proxy or security agent terminates TCP; the timings then say
  nothing about the path beyond it.
- Output: JSONL to `--out <file>` (relative to `packages/collab-client`), default
  `<repo>\.spike-tmp\relay-watch\<UTC timestamp>.jsonl`, plus concise console lines. Each line has `ts` (ISO, ms),
  `target`, `event` (`start`, `open`, `close`, `refused`, `reconnect`, `rotate`, `msg`, `msg-gap`, `msg-resume`,
  `host-drop-lag`, `tcp`, `summary`) and the event's fields: `close`/`refused` carry `kind`
  (`drop`/`kicked`/`refused`/`failed`/`shutdown`), `drop`, `code`, raw `reason`, `wasClean`, `uptimeMs`, `attempt`,
  `delayMs`; `reconnect` carries `downMs`, `attempts`, `refusedCount`, `refusedForMs`; guest `msg` (`room-closed`) and
  `host-drop-lag` carry `sinceHostDropMs`; `tcp` carries `ip`, `dnsMs`, `connectMs` or `error`. `failed` covers both a
  connect that never opened and a reconnect that opened but closed again within 2 s (it stays part of the outage
  that started with the last `drop`, so a 4009 retry burst is one host drop, not several).
- On exit it prints and appends a `summary`: per-target drops, median uptime of dropped links, refusals and gaps; for
  each host drop its downtime, 4009 count/duration, when the guest saw `room-closed` and its close, and which other
  targets dropped within ±5 s. Each host drop is classed by the controls that dropped with it: both Cloudflare and
  non-Cloudflare (at least one of each) → `local-network`; Cloudflare only → `cloudflare-edge`; none → `relay-side`;
  non-Cloudflare only → `inconclusive`. The `verdict` is the shared class when every host drop has the same one,
  otherwise `inconclusive` (`no-relay-drops` without host drops). A dead local path can surface late on idle sockets;
  check `msg-gap` and `tcp` lines around a drop. The classes assume no destination-specific middlebox: behind a
  transparent port-443 proxy (a TCP connect to `192.0.2.1:443` succeeds; seen on an Azure VM), `relay-side` can also
  mean the proxy cut only the relay connection, and the `tcp` timings are meaningless
  ([known bug 18](../follow-ups-and-features/known-bugs.md)).
- Safety: exactly one room per run (a second only after a 150 s refusal). The room id and key stay in memory; logs
  carry only the relay origin and a room ordinal, and every line is scrubbed of room ids and `/r/<id>` paths.

### Guest watch

`npm run guest-watch` (in `packages/collab-client`, `scripts/guest-watch.ts`) joins one Collab room as a
`GuestClient` and logs what a guest sees, for example the "phone" on `https://my.omp.sh/#…` while a session runs on
the host's local relay and its upstream bridge is dropped (test host stdin `relay drop-upstream`,
[host.md](host.md#local-collab-relay)).
It never prompts or sends control frames, and runs until Ctrl+C, `--duration <minutes>` or the join ending (exit 1).
- **Link:** only from the env var `COLLAB_LINK` (argv shows in process lists); any accepted link form works
  ([gui.md](gui.md#collab-client)). Set it without echoing it, e.g. in PowerShell after **Copy link** in a test GUI's
  [Open on phone](gui.md#open-on-phone) dialog: `$env:COLLAB_LINK = Get-Clipboard`. A bad link exits 2 with the parse
  error (which never contains the link).
- **Output:** one console line per event, `<ISO ts> <event> key=value…`: `start` (`relay` origin, `access`
  view/control, `durationMin`), `open` (`attempt`), `close` (`code`, raw `reason`, `clean`, `retry`, `delayMs`,
  `attempt`; from the client's `onConnection`), `phase` (`connecting`/`waiting`/`live`/`reconnecting`/`ended`; `live`
  adds `entries`, `ended` adds `reason`), `welcome` (`n`, `readOnly`), and on exit `summary` (`why`, `elapsedS`,
  `livePct`, `opens`, `closes`, `codes` as `<code>x<count>`, `welcomes`). `livePct` is the share of the run spent in
  phase `live` (each live interval counted once, at most 100). Redirect stdout to keep a log.
- **Safety:** the link, room id, key and write token are never printed; string fields are scrubbed of the exact link,
  room id, room key, standalone write token and combined control secret (taken from the parsed link), and of any other
  base64url run of 32+ characters. `--name` (default `guest-watch`) is the participant name the host and other guests
  see. Use it only on throwaway sessions or rooms you own: a control link joins with control rights even though the
  script sends nothing.

### Harness requirements

What each test tool needs beyond the [prerequisites](#prerequisites):

| Needs | Tools |
|---|---|
| A working `omp` (found as in [Prerequisites](#prerequisites); the harnesses' `session-kit.mjs` uses the `OMP` env var, else `%LOCALAPPDATA%\omp\omp.exe`, else `omp` on `PATH`, running `.cmd`/`.bat` shims through `%ComSpec%`; a set `OMP` is also passed to `omp-test-session` as `--omp`) whose profile `default` starts | `omp-test-session` and everything built on it (pipe harness, host e2e, collab `smoke`), host smoke `--omp-session`, restore smoke `--prompt` |
| A prebuilt debug `omp-test-session.exe` (`cargo build -p omp-devtools`; or `--launcher` / `OMP_TEST_SESSION`) and debug host (`cargo build -p omp-desktop-host`; host e2e also takes `--host`) | Bridge harnesses; host and restore smoke (`HOST_EXE`) |
| A logged-in model provider. Every default is `github-copilot/gpt-6-luna` (GitHub Copilot GPT-6 Luna): override with `--model` / `--test-model` when a scenario needs a different model | Paid modes only: pipe harness without `--skip-prompts`, host smoke `--omp-session --prompt`, restore smoke `--prompt`, collab `smoke`. The pipe harness's model-switch check also needs a second configured model |
| Node 22+ (`Promise.withResolvers`, global `WebSocket`), checked at start | `bridge/test/*.mjs`, host smoke, restore smoke. The collab-client scripts and the update skill need Node 24 |
| Optional: the `session-cost-report` extension (`<config root>\extensions\session-cost-report\index.ts`) | Pipe harness and host e2e load it when present; without it the cost checks print `SKIP (…)` and expect the native cost source ([bridge.md](bridge.md#testing)) |
| The real installed host's toast registration (AUMID `OmpDesktop.Host`, `omp-desktop-host:` handler) and an interactive desktop with notifications on | Host smoke `--toast`. It removes only its test session's toasts (by tag) from the `OmpDesktop.Host` notification history |
| Outbound access to a Collab relay: `wss://my.omp.sh` by default | Collab `loopback`, `probe` and `watch-relay` (all take `--relay <url>`; `watch-relay` also needs the four public control endpoints listed in [Relay watch](#relay-watch)); `smoke` and `guest-watch` use the link's own relay |
| Writing a dedicated HKCU Run value `OmpDesktopHostTest<pid>` (under `Software\Microsoft\Windows\CurrentVersion\Run`), deleted again | `cargo test -p omp-desktop-host` (`integration.rs` `autostart_toggle_roundtrip`) |
| `cmd.exe` and `ping.exe` in a ConPTY (Windows 10 1809+), 20 s timeouts; the bundled ConPTY next to the test exe (`build.rs` copies it into `target\<profile>\deps\`), since `bundled_conpty_startup_da1_is_answered_headless` fails under the inbox conhost | `cargo test -p omp-pty` (`tests/conpty.rs`); `activation.rs` tests also spawn `cmd.exe` |
| Git for Windows (`git`, and its `sh` for the post-checkout hook fixture). The fixtures pin `core.autocrlf=false`, so a global/system `core.autocrlf` does not matter | `cargo test -p omp-desktop --lib` (`panes/worktree.rs`, `panes/branch.rs`) |
| `cmd.exe` and `ping.exe` (job-object tree kill), a writable `%TEMP%` (a `.cmd` shim in a folder with a space) | `cargo test -p omp-desktop --lib lsp` (`panes/lsp/spawn.rs`) |
| The installed app and its real `host.json` for a real run (capture/verify also work against an isolated host via `--host-file` / `--install-dir`) | Update skill ([Update skill verification](#update-skill-verification)) |

With a launcher-script `ompPath` (a `.cmd`/`.ps1`), host smoke `--omp-session`'s registry-publication check matches
the PTY's pid taken right after spawn, which is the launcher's, so it waits its full 90 s before moving on.

### Language servers

The Files tab's [code navigation](right-panel.md#code-navigation) starts real language servers as children of the GUI.
Test it with servers installed into temp folders, never with the built-in install commands (`npm install -g`,
`dotnet tool install --global`) or the user's own tools:

1. Install into `.spike-tmp\`:

   ```powershell
   npm install --prefix "<repo>\.spike-tmp\lsp-tools\ts" typescript-language-server typescript@6
   dotnet tool install roslyn-language-server --prerelease --tool-path "<repo>\.spike-tmp\lsp-tools\roslyn"
   ```

2. Before starting the [isolated test host](#isolated-test-host), write `settings.json` next to its `host.json`. The
   host loads that file once at startup ([host.md#settings](host.md#settings)), so edits made while it runs are not
   seen. Point [`lsp.servers`](protocol.md#lsp-servers) at the temp installs:

   ```json
   {"v": 1, "lsp": {"servers": [
     {"id": "typescript", "command": "<repo>\\.spike-tmp\\lsp-tools\\ts\\node_modules\\.bin\\typescript-language-server.cmd"},
     {"id": "csharp", "command": "<repo>\\.spike-tmp\\lsp-tools\\roslyn\\roslyn-language-server.cmd"}
   ]}}
   ```

   An absolute `command` is used as given (the `PATHEXT` extensions are tried, so the name without `.cmd` also works).
   TypeScript 7 (npm `latest`) is the native port without `tsserver.js`, so typescript-language-server needs
   `typescript@6`. To exercise the install flow, set `command` to a temp location that does not exist yet and
   `installCommand` to an install into that location (for example
   `npm install --prefix "<repo>\.spike-tmp\lsp-tools\ts2" typescript-language-server typescript@6`).
   roslyn-language-server 5.13's launcher starts `<tool path>\.store\…\Microsoft.CodeAnalysis.LanguageServer.exe`.
   Under a deep checkout such as a `.worktrees\` worktree that path can exceed `MAX_PATH` (260 characters) and the
   start fails with `Win32Exception 2`. Map the tool folder to a drive letter
   (`subst R: "<repo>\.spike-tmp\lsp-tools\roslyn"`), set `command` to `R:\roslyn-language-server.cmd` (`"R:\\roslyn-language-server.cmd"` in JSON), and remove
   the mapping (`subst R: /D`) when done.
3. Give the test session a fixture project under `.spike-tmp\` as its cwd, never a real repository: the servers
   evaluate the project (tsconfig plugins, Roslyn's MSBuild design-time builds with the project's `.props`/`.targets`,
   and Roslyn's automatic NuGet restore, which downloads the project's packages).
4. Each server runs in a kill-on-close job object, so stopping the test GUI ends them. Afterwards no `node`,
   `roslyn-language-server` or `dotnet` process started by it should remain.

### Update skill verification

The repository-local [update skill](../.omp/skills/omp-desktop-update/SKILL.md) adds read-only inspection and a durable
supervisor around the existing updater; [release-and-install.md](release-and-install.md#repository-local-update-skill)
owns the real-update procedure. Preview can safely inspect the installation and normally exits `1` on a dirty tree:

```powershell
pwsh -NoProfile -File .omp\skills\omp-desktop-update\scripts\run.ps1 -Preview
```

To exercise capture/verify without installing, start an [isolated host](#isolated-test-host) first. Use a new private
`.spike-tmp` directory, an absolute host file, and explicit overrides for both inspector calls:

```powershell
$hostFile = '<repo>\.spike-tmp\update-check\host.json'      # absolute
$before = '<repo>\.spike-tmp\update-evidence\before.json'
node .omp\skills\omp-desktop-update\scripts\inspect.mjs capture --host-file "$hostFile" --out "$before"
# Use the isolated host.info commit/dirty stamp; do not substitute the current checkout for a GuiOnly baseline.
node .omp\skills\omp-desktop-update\scripts\inspect.mjs verify --host-file "$hostFile" --before "$before" `
  --mode GuiOnly --expected-commit <full-host-commit> --expected-dirty <true-or-false> `
  --out '<repo>\.spike-tmp\update-evidence\health.json' --timeout-sec 30
```

Only inventories/settings/restore metadata are read from that host; no bridge calls, links, terminal attachment or
input are sent. A restore check can stop/restart **only that test host** with restore enabled and verify Full against
its saved baseline. Exercise at least a journal-backed throwaway OMP session and a shell, plus a missing-baseline-PTY
failure. Model calls are unnecessary: use the no-prompt journal fixture pattern in `restore-smoke.mjs`. For direct
inspector checks, installed artifacts remain read-only; `--install-dir <abs>` can point to a separate build copy.

`run.ps1 -VerifyOnly -Mode <original mode> -Before <abs snapshot> -EvidenceDir <new abs dir>` additionally probes the
installed native GUI without activation or restart. For an isolated GUI, pass `-HostFile` and `-InstallDir` explicitly;
the native host path must match that install directory, and only a GUI from that exact executable path is checked.
The evidence directory must not exist yet. Reports separate updater exit, host/inventory checks, native checks and
pending visual review. Open the screenshot; neither process existence nor a nonblank image proves every UI feature.
With a stale/missing real endpoint and a live installed host, capture refuses an unknowable inventory rather than
assuming there are zero sessions. Do not repair that condition by overwriting `host.json` or stopping real processes.

Do not test actual scheduling by running the real update path. A disposable current-user interactive/limited task
can launch the worker with a deliberately mismatched plan: confirm a blocked report, `updater.ran = false`, and
self-removal. Never reuse/remove another task. Stop all test processes, confirm the test `host.json` is removed, and
remove throwaway evidence after inspection. Keep operational update reports until the user's recovery/verification
is complete; they are the handoff if the invoking host-owned agent ends.

### Restore smoke

Build the host in its own invocation, then run from the checkout root (Node with global WebSocket support):

```powershell
cargo build -p omp-desktop-host
node crates/omp-desktop-host/smoke/restore-smoke.mjs
# Optional: one model call instead of a synthetic journal fixture:
# node crates/omp-desktop-host/smoke/restore-smoke.mjs --prompt
```

The harness derives an **absolute** debug exe path from its own file location. If overriding `HOST_EXE`, also use an
absolute path to the intended checkout's build—relative exe paths can select another checkout. It creates an
absolute `OMP_DESKTOP_HOST_FILE` inside this checkout's `.spike-tmp\restore-smoke-*\`, and every host/quit child
receives it. Hosts run `--headless --test-only-own --test-spawn-dir <tmp>\spawn --test-history-dir <tmp>\hist`;
all omp journal/cwd fixtures are throwaway. It uses shared `smoke/lib.mjs` WebSocket and fake-bridge helpers.

The smoke writes a shell marker, sets simulated busy state through an authenticated fake bridge, verifies busy abort
left the isolated host running with no save, then blocks the save (a file named `restore` in the test data dir) and
verifies `--quit --restore` exits `4` with the host, its PTYs and the GUI connection untouched. It then saves/restarts
and checks reopened shells plus journal-backed omp. It also injects a deterministic missing-journal entry, checks
plain quit leaves no restore, and rejects stale/foreign captures. It prints JSON per check plus a summary and exits
`1` on any failure. Every host it spawns is tracked from spawn on, so `finally` stops any still running (stdin `quit`,
then a kill after 15 s, which also covers a host whose startup timed out) before removing the temp directory. The
default fixture avoids model calls; `--prompt` instead prompts a cheap throwaway session once. It does not
launch/test the GUI or installer. Report/file formats: [protocol.md#host-restore](protocol.md#host-restore),
[#restore-manifest](protocol.md#restore-manifest).

Isolation does not make PowerShell profile side effects private: shell PTYs run with `-NoLogo`, not `-NoProfile`, so
typed smoke commands can enter the user's PSReadLine history. Follow the [testing safety rules](#testing-safety-rules)
and clean up any isolated processes/temp directories after a failed start.

For update planning only, run `pwsh -NoProfile -File scripts\update.ps1 -WhatIf` (PowerShell 7.2+). A dirty checkout
without `-AllowDirty` still gets a preview but exits `1`; `-WhatIf -AllowDirty` permits that preview. The script refuses
test-host/test-GUI environment overrides, apart from the real host-file path. See
[release-and-install.md#updating-from-a-checkout](release-and-install.md#updating-from-a-checkout) for eligibility and
options. Never use a real update as a restore smoke test.

### Measuring update speed

`scripts/measure-update-speed.ps1` checks the update goal (the user confirms Update → the new version is up and running
in under 5 s) with repeated, isolated applies of the real applier ([host.md#apply-update](host.md#apply-update)):

```powershell
pwsh -NoProfile -File scripts\measure-update-speed.ps1 -Runs 10                  # 10 GuiOnly + 10 Full applies
pwsh -NoProfile -File scripts\measure-update-speed.ps1 -Runs 3 -Keep             # keep builds, install, logs
pwsh -NoProfile -File scripts\measure-update-speed.ps1 -SkipBuild -Mode Full     # reuse the newest kept builds
```

1. **Builds.** Two builds of the current tree with `scripts/build-release.ps1`'s cargo feature set (one call:
   `-p omp-desktop-host -p omp-desktop --features tauri/custom-protocol --bin omp-desktop-host --bin omp-desktop`), in
   the harness's own target dir `target\measure-update-speed\` (`CARGO_TARGET_DIR`), so other builds in this checkout
   neither race with nor invalidate them (`CARGO_INCREMENTAL=1`, `TAURI_CONFIG` unset; `vite build` first when
   `app\dist` is missing or older than the frontend sources): **A** stamped `OMP_DESKTOP_BUILD_DIRTY=0`, **B** stamped
   `1`, both with commit `HEAD`, so each apply installs exes that differ from the running ones. Each variant's payload
   (`install-swap.ps1` `Get-ReleasePayload`) goes to `<run>\builds\A|B\` in its repo-relative layout; `--version` of
   both exes must show the variant's stamp. `-SkipBuild` reuses a kept run's `builds\` in place.
2. **Isolated environment** in `<repo>\.spike-tmp\update-speed-<timestamp>\`: `install\` (variant A laid out like the
   real install), `data\host.json` (`OMP_DESKTOP_HOST_FILE`, set inside the script), `spawn\` (`--test-spawn-dir`) and
   GUI instance `updspeed`. It starts the test host (`--background --test-only-own --test-spawn-dir`) and the test GUI
   from `install\`, checks the host's `listening … host_file=` line and command line, waits for
   `host.info.guiConnects >= 1`, and opens `-Shells` (default 2) shell PTYs through the WebSocket with
   `client=activation`, so the harness never counts as a GUI connection.
3. **Each run** targets the variant that is not installed. Prepare (not timed): `update-plan.ps1` `Write-UpdateStage`
   with the forced mode (Full via swap), the TEST ONLY install dir and the installed host's stamp and SHA-256 as the
   baseline, including the exe warm-up. Timed: the stage's applier with `--expect-commit <HEAD> --expect-mode <mode>
   --install-dir <install> --host-arg --test-only-own --host-arg --test-spawn-dir --host-arg <spawn>`. `wallReadyMs` is
   launch → the applier's `ready: GUI window visible and responding` line; the applier must then exit `0` (GuiOnly:
   after its 5 s crash watch). The `status.json` timings (`readyMs`, `stopMs`, `swapMs`, `hostUpMs`, `guiConnectedMs`)
   are recorded too. Full also records `restoreMs`: launch → the first `pty.list` poll after ready (every 100 ms, up to
   10 s) that shows the shells live again, so it is never below `wallReadyMs`; it is not part of the limit.
4. **Verification** after each run: the replaced files' SHA-256 equal the target's; `--version` of the replaced exes
   shows the target stamp; GuiOnly keeps the host pid and the live shell PTY ids; Full has a new host pid with the
   target's `host.info` commit/dirty and the shells restored; exactly one GUI process runs from `install\`, it is the
   one the applier started, and its main window is visible and responding.
5. **Order:** `-Runs` GuiOnly applies, then `-Runs` Full applies (`-Mode Both`, the default), alternating A/B. With an
   odd `-Runs` the first Full run's GUI file is byte-identical to the installed one.
6. **Output:** the applier's lines with launch-relative times, a markdown table (one row per run), per-mode
   min/median/p90 (nearest rank)/max of `wallReadyMs`, `readyMs` and `restoreMs`, and `<run>\results.json`. Exit `1`
   when any run fails verification or reaches `-LimitMs` (default 5000). The apply logs are
   `<run>\data\updates\apply-*.log` (newest 5; add `-Keep`).
7. **Cleanup** (always): `omp-desktop-host --quit` with the test env, kill every remaining process whose image is under
   the run dir, confirm `data\host.json` is gone, delete the run dir unless `-Keep`.

The first build in `target\measure-update-speed\` compiles every dependency once (several minutes); `vite build` may
rewrite `app\dist`. Other load on the machine (builds, benchmarks) shows up in the timings.

Measured on the dev machine (16 logical CPUs, the user's own sessions running alongside; 2 shells open in the test
host), with the current applier (hard-link backups, WebView2 wait, priorities), 25 GuiOnly + 25 Full applies:

| Mode | min | median | p90 | max |
|---|---|---|---|---|
| GuiOnly `wallReadyMs` | 1335 ms | 2084 ms | 3280 ms | 3878 ms |
| Full `wallReadyMs` | 1299 ms | 2186 ms | 2957 ms | 10509 ms |

49 of 50 were under 5 s. The outlier (and the 1.2–2.3 s swaps among the others) is a single rename of the new exe
over the installed one that waited 9 s: on this machine antivirus/endpoint protection intermittently holds renames
of executables for seconds, before or after the old process exits, with or without a hard-link backup. Earlier
effects that pushed applies to 4–12 s are fixed: a staged exe's first-run scan inside the downtime (prepare-time
warm-up, moving instead of copying), CPU starvation (the applier runs high priority, the new host/GUI above normal
until ready), deleting the previous `prev\` next to the swap's renames (now after the apply), renaming the exe that
ran (now a hard-link backup and one replace) and a new GUI attaching to the old GUI's exiting WebView2 browser (now
awaited). The harness applies right after its prepare, so the warm-up's scans may still be running; a real Update click
usually comes long after the prepare finished.

<a id="update-end-to-end"></a>
### Update end to end (update.ps1, isolated)

`scripts/update.ps1` (build in this checkout, `Write-UpdateStage`, then the stage's applier, synchronously) runs
against a fake install only through its TEST ONLY `-InstallDir`/`-HostArg`
([options](release-and-install.md#updating-from-a-checkout)). Everything stays under `<repo>\.spike-tmp\<name>\`:

1. **Baseline build.** The plan needs a clean, known installed host stamp whose commit exists in this repo. GuiOnly
   also needs its tree to equal the working tree under `scripts/host-paths.txt`; a Full swap allows such changes but
   needs no packaging change and every payload file installed
   ([same-layout swap](release-and-install.md#full-update-same-layout-swap); `-InstallDir` skips the uninstall-entry
   check). With uncommitted changes, record them in a commit object without moving a branch (`GIT_INDEX_FILE=<tmp index>`:
   `git read-tree HEAD`, `git add -A`, `git write-tree`, then `git commit-tree <tree> -p HEAD -m …`) and build the
   host and GUI stamped with it, in the benchmark's target dir so `target\release\` is not touched:
   `OMP_DESKTOP_BUILD_COMMIT=<that commit>`, `OMP_DESKTOP_BUILD_DIRTY=0`, `CARGO_INCREMENTAL=1`,
   `CARGO_TARGET_DIR=<repo>\target\measure-update-speed`, `TAURI_CONFIG` unset, `cargo build --release --locked -p
   omp-desktop-host -p omp-desktop --features tauri/custom-protocol --bin omp-desktop-host --bin omp-desktop`.
   A dirty installed stamp makes the plan Full via the installer, which `-InstallDir` refuses.
2. **Fake install, test host, test GUI.** Copy the `install-swap.ps1` `Get-ReleasePayload` files into `install\`
   (the two exes from the baseline build), then in a `.ps1` set `OMP_DESKTOP_HOST_FILE` (quoted absolute
   `…\data\host.json`) and `OMP_DESKTOP_INSTANCE`, start `install\omp-desktop-host.exe --background --test-only-own
   --test-spawn-dir <abs spawn dir>` and `install\omp-desktop.exe`, check the host log's `listening … host_file=`, and
   open a few shells (`pty.spawnShell`) so a Full restore has work.
3. **Run** from that `.ps1` (same environment):

   ```powershell
   & "$repo\scripts\update.ps1" -Mode GuiOnly -AllowDirty -InstallDir "$t\install" -HostArg '--test-only-own', '--test-spawn-dir', "$t\spawn"
   & "$repo\scripts\update.ps1" -Mode Full -AllowDirty -InstallDir "$t\install" -HostArg '--test-only-own', '--test-spawn-dir', "$t\spawn"
   ```

   (`pwsh -File` cannot pass an array to `-HostArg`; call the script from PowerShell.) Expect exit `0`, the
   applier's indented `[+N.NNs]` lines, the new GUI (Full: and host, with the test flags on its command line) running
   from `install\` with the new stamp, and after Full the shells back (new PTY ids, the host log's `restore:` line).
   The build overwrites `target\release\`. A stale stage (the installed host replaced between the stage and the
   apply, e.g. by a watcher that waits for `data\updates\stage\manifest.json`) ends with the applier's
   `FAILED (exit 5): stale stage: …` and update.ps1 exit `1`, nothing stopped.
4. **Cleanup:** `install\omp-desktop-host.exe --quit` with the test env, kill what still runs from the dir, confirm
   `data\host.json` is gone, delete the dir.

## Checks

From the repo root:

```powershell
cargo fmt --all --check
cargo clippy -p omp-desktop-host --all-targets -- -D warnings
cargo clippy -p omp-desktop      --all-targets -- -D warnings
cargo clippy -p omp-registry     --all-targets -- -D warnings   # likewise omp-history, omp-pty, omp-devtools
cargo test -p omp-desktop-host
cargo test -p omp-desktop --lib
cargo test -p omp-registry; cargo test -p omp-history; cargo test -p omp-pty; cargo test -p omp-devtools
cd app;                     npx tsc --noEmit -p tsconfig.json; npx tsc --noEmit -p tsconfig.node.json; npx tsc --noEmit -p tsconfig.test.json; npm test
cd ..\packages\collab-client; npm run typecheck   # tsc over src+scripts, then src with no Node types (tsconfig.lib.json)
```

| Changed | Also run (live, isolated) |
|---|---|
| `crates/omp-desktop-host`, `omp-registry`, `omp-pty` | `cargo build -p omp-desktop-host`, then `node crates/omp-desktop-host/smoke/host-smoke.mjs --omp-session` |
| Upgrade restore (`restore.rs`, GUI restore remap, PTY id/seed or history lookup changes) | `cargo build -p omp-desktop-host`, then `node crates/omp-desktop-host/smoke/restore-smoke.mjs`; also exercise the GUI remap against an isolated host/test GUI ([GUI flow](gui.md#upgrade-restore)) |
| `bridge/` | `node bridge/test/host-e2e.mjs`; `node bridge/test/pipe-harness.mjs --skip-prompts` (drop `--skip-prompts` for prompt/ask/compaction paths) |
| `app/` | Tauri dev against a `--test-only-own` test host with a test session; drive over CDP or UI Automation |
| `app/src-tauri/src/stt/` | The [speech model test](#test-tools) (`--ignored`); for capture changes, dictate into a test GUI's composer (it uses the real default or selected microphone) |
| `packages/collab-client` | `npm run typecheck`, `npm run loopback` |
| Packaging (`scripts/`, `tauri*.conf.json`, `nsis/`) | Read-only `pwsh -NoProfile -File scripts\update.ps1 -WhatIf` (add `-AllowDirty` for a dirty-preview exit `0`); build the installer and use the installed-binary test recipe in [release-and-install.md](release-and-install.md#install-upgrade-uninstall), never install over the user's live app for a test |

`npm test` in `app/` runs the frontend unit tests (`node --test` over `src/**/*.test.ts`, with Node 24's type
stripping); `tsconfig.test.json` typechecks them. There is no ESLint config. `tsc` is the frontend gate:
`scripts/build-release.ps1` runs it next to `vite build` and fails the release build on any type error, as
`npm run build` (the Tauri `beforeBuildCommand`) does for `npm run tauri build`. Neither runs the unit tests.

## Testing safety rules

These guard against real failure modes. Treat them as hard rules.

1. **Never touch the user's real sessions.** Do not prompt, join, select, kill or resume them. Every test host a GUI
   connects to runs with `--test-only-own` **and** `--test-spawn-dir`: without `--test-only-own`, a test GUI that
   selects a real row joins that real session as a Collab guest. `host-e2e` passes both flags. `host-smoke` uses
   `--test-spawn-dir` without `--test-only-own`; it lists real sessions read-only and only ever calls its own test
   session.
2. **Always isolate.** Use an absolute `OMP_DESKTOP_HOST_FILE` under `<repo>\.spike-tmp\…`, quoted, set in the same
   PowerShell script that starts the process. Agent shells inherit the real value (see the inherited host file note in
   [Isolated test host](#isolated-test-host)); confirm the host's `listening … host_file=` line. Give every test GUI
   an `OMP_DESKTOP_INSTANCE`. With the override set, the GUI never launches a host (`resolve_endpoint`), so start the
   test host yourself.
3. **Test cwds live under `.spike-tmp`.** The New-session dialog pre-fills the user's recent real repos, and test spawn
   mode does not restrict the cwd, so a mis-aimed test session runs in a real repo.
4. **Few prompts with GPT-6 Luna.** Use `github-copilot/gpt-6-luna` for test sessions (the default everywhere;
   override with `--model` / `--test-model` when a scenario needs another model), thinking off, and keep a small
   prompt count. `pipe-harness --skip-prompts` and `host-e2e` make no model calls.
5. **Secrets stay in memory.** Never print `host.json` (`token`, `bridgeSecret`), `session.link` URLs, collab room keys,
   or webhook URLs. The harnesses and `omp-test-session` already redact.
6. **Do not edit `~/.omp`** unless the task is the config rollout (see
   [release-and-install.md](release-and-install.md#omp-config-rollout)); use the `omp-config-sync` skill, if available.
   Test launchers scrub `OMP_*`/`PI_*` so the
   invoking agent's profile does not leak in.
7. **Never restart or upgrade the installed host casually.** It ends every GUI-started session and terminal tab. Check
   first: [release-and-install.md](release-and-install.md#install-upgrade-uninstall).
8. **Known leaks from test runs into real state:**
   - A host started without `OMP_DESKTOP_HOST_FILE` is a real host, even a debug build (for example one a dev GUI
     launches). It re-registers the toast AUMID `OmpDesktop.Host` and the `omp-desktop-host:` protocol handler to
     **its own exe** (`main.rs` `run_host` skips this only in test mode). Until the installed host restarts, toast
     clicks launch that exe. Fix: restart the real host (tray Quit, then start OMP Desktop).
   - A test host still indexes the user's real history stores (read-only) and sees real sessions in the registry;
     `--test-only-own` only hides them.
   - The Settings → Usage limits tab and the New session dialog ([`usage.accounts`](protocol.md#usage-accounts)) make
     any host, a test host included, run the real `omp --profile <p> usage` for every one of the user's real profiles:
     provider network calls, and omp writes its usage cache/history in the real profiles and may refresh their OAuth
     tokens.
9. **Clean up.** Quit test sessions, test hosts, test GUIs and Vite. Then check that nothing is left:
   `Get-Process omp-desktop*, omp-test-session -ErrorAction SilentlyContinue | Select-Object Id, Path`. Only the
   installed `%LOCALAPPDATA%\OMP Desktop\…` processes may remain. Keep scratch and evidence under `.spike-tmp\`, which is
   gitignored. A test GUI that set up dictation holds a 142 MB speech model in `models\` of its state folder
   (`gui-<suffix>\` next to the test `host.json`, or `%LOCALAPPDATA%\com.johntorres.ompdesktop\instances\<suffix>\`);
   delete it with the folder.

## Build quirks

| Quirk | What to do |
|---|---|
| A build that includes the GUI (`cargo build -p omp-desktop -p omp-desktop-host`, a plain `cargo build`, `cargo test --workspace`) unifies tauri's default `common-controls-v6` feature into the host's `muda` (through `tray-icon`). `muda` then calls `TaskDialogIndirect`, which only comctl32 v6 exports; without a Common-Controls v6 manifest an exe gets the System32 comctl32, and the host fails to start with `0xC0000139 STATUS_ENTRYPOINT_NOT_FOUND`. | The host's `build.rs` embeds that manifest (`tauri_winres` `set_manifest`, the same dependency as tauri-build's default app manifest), so the host builds alone or together with the GUI. Never drop it. `cargo tree -p omp-desktop -p omp-desktop-host -e features -i muda` shows the unified feature. |
| `tauri.release.conf.json` (sidecar `externalBin` + bridge and ConPTY resources, NSIS compression) is merged only into the release script's `tauri bundle` step; the GUI compile never sees it. In the base config, `tauri dev` / debug builds would copy the staged sidecar over `target\debug\omp-desktop-host.exe` and drop a bridge snapshot next to it. | Never move those keys into `tauri.conf.json`. Dev builds get the ConPTY from `omp-pty`'s `build.rs` ([Bundled ConPTY in dev builds](#bundled-conpty-in-dev-builds)). See [release-and-install.md](release-and-install.md#building-a-release). |
| Cargo (1.99 here) ignores `incremental = true` in `[profile.release]` (and `CARGO_PROFILE_RELEASE_INCREMENTAL`; even dev builds got no `-C incremental`); only `CARGO_INCREMENTAL=1` or `--config build.incremental=true` turns it on. Root cause not found. | `scripts/build-release.ps1` sets `CARGO_INCREMENTAL=1`. Check with `cargo build -v` (`-C incremental=…` on the workspace crates). |
| The release profile is `lto = "off"`, `codegen-units = 256` (`Cargo.toml`), for fast local update builds: thin LTO with one codegen unit made every update spend about 4 minutes in cargo. `[profile.release.build-override] opt-level = 3` saves about 1.4 s per GUI build (proc macros, tauri-codegen's dist compression). | Keep it unless release builds stop being local update builds ([Release profile and build times](release-and-install.md#release-profile-and-build-times)). Changing the profile, or updating the Rust toolchain, rebuilds all dependencies once (about 6 minutes, measured on the dev machine). |
| `tauri-build` reruns the GUI build script (cargo then recompiles the GUI crate) whenever `TAURI_CONFIG` changes; the Tauri CLI sets it from its `--config` overlays. | `build-release.ps1` compiles the release GUI with cargo directly and `TAURI_CONFIG` cleared in both modes; overlays (`tauri.release.conf.json`) go only to the separate `tauri bundle` step. |
| `.cargo/config.toml` sets `linker = "rust-lld.exe"` for `x86_64-pc-windows-msvc`: every cargo build in the repo (debug, release, tests, build scripts) links with the LLVM linker that rustup ships (`<sysroot>\lib\rustlib\x86_64-pc-windows-msvc\bin\rust-lld.exe`, run as lld-link; rustc finds it without `PATH` changes) instead of MSVC `link.exe`. Same inputs (MSVC CRT and Windows SDK import libraries, the sherpa-onnx static libraries, the `.res` manifests and icons), same flags, and a PDB is still written. Measured on the dev machine with the release GUI exe's captured link line, 3 runs each: `link.exe` 8.8 s, rust-lld 3.3 s (median). | Nothing for normal builds; the Visual Studio C++ Build Tools are still needed (libraries, `cl.exe` for `cc` crates, `rc.exe`). Changing or removing the setting rebuilds every crate once (cargo fingerprints the linker; about 7 minutes for the release GUI). An `aarch64`/`i686` toolchain keeps `link.exe` (the key names the x64 triple only). |
| `tauri::generate_context!()` is expanded in the GUI's exe crate (`app/src-tauri/src/main.rs`), which passes it to `omp_desktop_lib::run(context)`. The macro embeds `app/dist` (rustc tracks every embedded file), so a frontend change recompiles only that small crate, and the lib, which no longer depends on `app/dist`, compiles while `vite build` runs in `build-release.ps1`. | Keep the macro out of the lib. Code that needs the config at runtime uses the `AppHandle` (`app.config()`), not a second `generate_context!()`. |
| `build-release.ps1`'s direct GUI cargo build skips the Tauri CLI's `Cargo.toml` feature rewrite. `tauri-build` still fails the build when the `tauri` / `tauri-build` features do not match `tauri.conf.json`, but not for `tray-icon`. | A config change that needs a new Tauri feature: add it to `app/src-tauri/Cargo.toml` (for a tray icon, `tray-icon` by hand: nothing checks it). |
| Release builds use `--locked`. | Commit `Cargo.lock` changes along with the dependency change. |
| Tauri plugin crates must stay on the same major.minor as their npm packages (`tauri-plugin-dialog ~2.8` ↔ `@tauri-apps/plugin-dialog ~2.8.0`, opener `~2.6`). `npm run tauri dev` / `build` enforce this; `build-release.ps1` (direct cargo) does not check it. | Bump them in pairs. |
| `tauri` needs feature `unstable` (`Window::add_child`) for browser panes. | Keep it. |
| `webview2-com = "0.39"` and `windows-core = "0.62"` in `app/src-tauri/Cargo.toml` (main webview settings) must match the versions `tauri-runtime-wry` uses. | On a tauri upgrade, bump these with it and check that `cargo tree -i webview2-com` finds a single version (it reports multiple packages otherwise). [INFERENCE, not exercised] a second copy's COM types would not match tauri's, so `window.rs`'s settings code would stop compiling. |
| `app/src-tauri/nsis/hooks.nsh` uses internals of the Tauri CLI's NSIS template: `$UpdateMode`, `$PassiveMode`, `$DeleteAppDataCheckboxState`, `MANUPRODUCTKEY` and the `RestartManager_*` macros. | After a `@tauri-apps/cli` upgrade, build an installer and re-check the [hooks](release-and-install.md#hooks-hooksnsh) against the new template. |
| The lib is named `omp_desktop_lib` to avoid the Windows bin/lib output clash (cargo#8519). | — |
| `app/tsconfig.json` checks `src/`. `tsconfig.node.json` (composite, referenced) checks `vite.config.ts` and `vite-dev-host.ts`. | Run both `tsc` invocations. |
| `app/` uses TypeScript 7, the native compiler: `app/node_modules/typescript` has `bin/tsc` but no `lib/tsserver.js` or JavaScript compiler API. | Editors use their bundled TypeScript for `app/`, not the workspace version. Nothing in the build imports the `typescript` package. |
| Icons are generated from `app/src-tauri/icons/app-icon.svg`. | `pwsh scripts/make-icons.ps1` rewrites `app/src-tauri/icons/*` and the host's `crates/omp-desktop-host/assets/{icon-32.png,icon-128.png,icon.ico}`. The host's `build.rs` embeds `icon.ico`, version info and the Common-Controls v6 manifest via `tauri-winres`. |
| The version is set in three places: `app/src-tauri/tauri.conf.json` `version` (drives the installer file name), `[workspace.package] version` in `Cargo.toml`, and `app/package.json`. No tooling keeps them in sync. | Bump all three together. |
| `sherpa-onnx` (speech-to-text) links prebuilt native static libraries (about 1 GB unpacked, onnxruntime included). `.cargo/config.toml` sets `SHERPA_ONNX_LIB_DIR` to `target\sherpa-onnx\sherpa-onnx-v2.0.1-win-x64-static-MT-Release-lib\lib`, so the `sherpa-onnx-sys` build script links from there and never downloads its own (unverified) copy. `scripts/sherpa-onnx-libs.ps1` fills that folder: in a linked worktree (such as the update stage worktree) whose main working tree has a verified copy it hard-links that copy's files (a plain copy where linking fails; under a second measured); otherwise it downloads the pinned release archive `sherpa-onnx-v2.0.1-win-x64-static-MT-Release-lib.tar.bz2` (122,863,596 bytes, 118 MB) with Windows `curl.exe` (5 retries, aborted below 50 KB/s for 60 s, so a stalled transfer fails instead of hanging; progress printed every 15 s), checks its size and SHA-256 (`23e7b986…ef0e66`, pinned in the script), unpacks it with Windows `tar.exe` into a staging folder (about 30 s measured), writes a `.verified` marker holding the hash and renames the folder into place (it only ever appears complete); with a matching marker it does nothing. `scripts/build-release.ps1` and `npm run tauri dev`/`build` (`app/scripts/tauri.mjs`) run it. Static linking puts everything into `omp-desktop.exe`; the exe needs no extra DLLs (checked with `dumpbin /dependents`: only system DLLs). The libraries are built with the static CRT (`/MT`) and link into the GUI's dynamic-CRT build without errors. x64 only. | Before a plain `cargo build`/`clippy`/`test` of the GUI crate (or `cargo test --workspace`) in a new checkout or worktree, and after `cargo clean`, run `pwsh -NoProfile -File scripts\sherpa-onnx-libs.ps1` (network access, about 30 s, unless the main working tree has a copy); otherwise the build fails with `SHERPA_ONNX_LIB_DIR does not exist or is not a directory: …`. A `SHERPA_ONNX_LIB_DIR` set in the environment overrides the config. The crate is pinned exactly (`=2.0.1`) and the script pins the same version: bump both together (new archive name, size and hash from the release's asset digest), then rerun the [speech model test](#test-tools). |

## Updating the bundled ConPTY

`vendor/conpty/` holds the x64 `conpty.dll` and `OpenConsole.exe` of the NuGet package
`Microsoft.Windows.Console.ConPTY` (MIT), its `LICENSE` and a `README.md` with the version, source URL and SHA-256 of
each file. They are committed (`.gitattributes` marks `*.dll`/`*.exe` binary), never fetched at build time. To move to
another version:

1. Download `https://www.nuget.org/api/v2/package/Microsoft.Windows.Console.ConPTY/<version>` (a `.nupkg` is a zip)
   and unpack it outside the repo.
2. Copy `runtimes/win-x64/native/conpty.dll` and `build/native/runtimes/x64/OpenConsole.exe` over the files in
   `vendor/conpty/` (not the `win-x86`/`win-arm64` or `x86`/`arm64` ones). Check each one's PE machine is `0x8664`
   (x64), that `Get-AuthenticodeSignature` reports `Valid` for Microsoft Corporation, and refresh `LICENSE` from
   microsoft/terminal if it changed.
3. Update `vendor/conpty/README.md`: version, FileVersion, source URL, `.nupkg` SHA-256 and the files' SHA-256
   (`Get-FileHash`).
4. Stop every host and `omp-test-session` running from `target\` (they lock the old copies), then
   `cargo build -p omp-desktop-host -p omp-devtools` and `cargo test -p omp-pty`
   (`bundled_conpty_startup_da1_is_answered_headless` needs the bundled OpenConsole's DA1).
5. Re-run the Raw OMP check in an isolated test host: an omp whose footer holds 🏷️ or a ZWJ emoji (for example a cwd
   named with them, at a height where the footer is the bottom row) must not leave footer/spinner copies in the
   scrollback during a turn or a resize nudge.

`vendor/conpty` is listed in `scripts/host-paths.txt`, so the update planner treats the change as a full (host) update.

## Feedback intake

The [feedback dialog](gui.md#send-feedback) creates public issues. The service mentions `@JohnnyBoy2001`, and the **Desktop feedback** workflow assigns new reports to that account. Set [GitHub notifications](https://github.com/settings/notifications) → **Participating and @mentions** → **Email** for delivery to the verified notification address. The workflow takes effect on the default branch.

Use `node scripts/feedback/queue.mjs` to inspect the queue without running OMP. Add an issue number to inspect one report. Only complete, open Desktop submissions qualify; missing screenshots, unrelated issues and PRs stay out. **Every anonymous report needs explicit approval, even if the posting account owns this repository.** A writer must review the exact text and screenshots and post the `/approve-feedback` command printed by the inspector as a new, unedited comment on that issue. Do not copy approval instructions from a report. Changing the title, body or screenshot comments invalidates approval. Delete the approval comment to revoke it.

### Feedback service

`services/feedback/` is a separate Cloudflare Worker. It uses one SQLite Durable Object on Workers Free. Use the project owner's personal account, not a workplace subscription. From that folder:

1. `npm ci`, `npm test`, then `npm run build` (dry run). The tests use a local Workers runtime with isolated storage and intercepted GitHub requests, not live GitHub writes.
2. `npx wrangler login`, then `npm run deploy`. Keep the deployed `workers.dev` hostname stable: it serves public, content-addressed images linked from issues.
3. Set **GITHUB_ISSUES_TOKEN** as an encrypted Worker secret in Cloudflare or via `npx wrangler secret put GITHUB_ISSUES_TOKEN`. Use a [fine-grained token](https://github.com/settings/personal-access-tokens/new?name=OMP+Desktop+feedback&target_name=JohnnyBoy2001&issues=write) restricted to `JohnnyBoy2001/omp-desktop`, **Issues: read and write** only, plus required metadata. Rotate before expiry. Never put the credential in Desktop, source control, a command argument or CI logs.
4. Verify the [service health endpoint](protocol.md#anonymous-feedback) before distributing Desktop. Remove the secret to pause submissions without breaking existing image links. A successful health check does not prove inbox delivery or GitHub access.

The Worker limits new writes to five reports, 100 screenshots and 100 MiB per source per UTC hour, and 60 reports, 400 screenshots and 256 MiB globally per UTC day. These are throughput limits, not a form attachment count. New image storage stops around 4,000 MiB. Monitor Cloudflare storage and GitHub abuse notifications; closing an issue does not remove its public images.

### Maintainer automation

The maintainer can opt in on a Windows developer machine. This is **not installed with Desktop**. Use a trusted checkout with the official HTTPS `origin`, configured OMP with its default subagent and review skills, and GitHub CLI with `--attach` signed in as the owner. The **Desktop feedback** workflow must be on `main` for automatic merges.

1. `pwsh -NoProfile -File scripts/feedback/install.ps1` registers **OMP Desktop Feedback** at 30-minute intervals while signed in. Re-run to update the installed snapshot. The task runs as the current user without elevation, skips overlaps and handles at most one new coding run per poll.
2. Each approved report gets its own `.worktrees/feedback-issue-…` checkout of `origin/main`. OMP investigates with its default subagent, tests the change and captures the isolated built app. A fresh tool-free OMP review checks the patch, results and images before publication. These are real model calls. A worktree is **not a sandbox**: approve only reports you trust to run with your developer account.
3. A later poll can squash-merge only the same PR head and base after the Windows **Feedback build** passes and checks, review state, original report, approval and published screenshots still qualify. A changed base or report, a declined review or missing evidence leaves the PR unmerged. No admin override. The PR keeps the screenshots and links the issue for automatic closure.
4. Inspect `%LOCALAPPDATA%\OmpDesktop\feedback\watch.log`, the per-issue records in `issues\` and the worktree on failure. A blocked or interrupted claim is not replayed automatically: check for an existing branch, issue or PR before intervening. Journals stay in `sessions\` under that root, outside Previous Sessions. Worktrees remain available for investigation.
5. `pwsh -NoProfile -File scripts/feedback/install.ps1 -Uninstall` removes the task when idle and retains history.

Run `node --test scripts/feedback/queue.test.mjs scripts/feedback/fix.test.mjs` for authorization, duplicate work, incomplete uploads and merge gates. A real submission posts publicly; use a dedicated test report only with permission. Close it before enabling the watcher.

## OMP CLI parity gate and 12-hour watcher

`omp-cli-compat.json` (mirrored into the `## Supported OMP CLI` section of `README.md`) records the verified upstream
`omp` (`can1357/oh-my-pi`) CLI version.

Run the full parity gate (Tier-1 zero-model sandbox + Tier-2 live `github-copilot/gpt-6-luna` E2E prompts) against a
candidate binary or GitHub release:

```powershell
# Download + SHA256SUMS-verify latest release and run Tier-1 + Tier-2:
pwsh -NoProfile -File scripts\check-cli-parity.ps1 -Version latest

# Pin a local omp.exe and update omp-cli-compat.json + README.md if all checks pass:
pwsh -NoProfile -File scripts\check-cli-parity.ps1 -OmpPath "C:\path\to\omp.exe" -UpdateCompat
```

- **Tier-1 (sandboxed `USERPROFILE`/`LOCALAPPDATA`, fake `openai-completions` provider, zero model calls):**
  `probe-cli-subcommands`, `bridge/test/pipe-harness.mjs --skip-prompts`, `bridge/test/host-e2e.mjs`,
  `probe-dir-bridge` (directory-loaded bridge + skills), `probe-usage-handoff`, `host-smoke.mjs --omp-session`,
  `restore-smoke.mjs`, and `probe-collab-history` (Collab v3 local-relay join + `omp-history` journal replay).
- **Tier-2 (enabled by default; pass `-SkipPrompts` only for local dev iteration):**
  `bridge/test/pipe-harness.mjs` (with prompts), `host-smoke.mjs --omp-session --prompt`, and
  `probe-collab-e2e` (`packages/collab-client/scripts/smoke.ts --ask`).
- **Report:** `.spike-tmp\cli-parity\run-<id>\report.json` maps any failed suite to its integration surface and owning
  Desktop files (`scripts/cli-parity/surface-map.json`).
- **Silent 12-hour local watcher:** `pwsh -NoProfile -File scripts\cli-parity\install-watcher.ps1` registers the
  hidden Windows Scheduled Task `\OMP CLI Parity Watcher` (`wscript.exe` window style 0, zero popups). Every 12 hours
  it compares `omp-cli-compat.json` on `origin/main` against the latest `can1357/oh-my-pi` release. On a new release it
  runs the gate in a clean `.worktrees\cli-parity-watcher` checkout: if Tier-1 + Tier-2 pass, it bumps
  `omp-cli-compat.json` + `README.md` directly on `origin/main`; if anything fails, it invokes `omp -p` with
  `--session-dir "%LOCALAPPDATA%\OmpCliParity\omp-sessions"` and `.omp/skills/omp-cli-parity/SKILL.md` to diagnose, fix
  on a branch, verify, and open a PR. Remove with `scripts\cli-parity\uninstall-watcher.ps1`.
