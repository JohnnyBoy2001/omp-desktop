# AGENTS.md: rules for agents working on OMP Desktop

OMP Desktop is a Windows desktop app for oh-my-pi (`omp`) sessions. It has three parts:

- a Rust background **host** (`crates/omp-desktop-host` + `crates/omp-*`);
- a Tauri **GUI** (`app/`, `packages/collab-client`);
- an `omp` **bridge** extension (`bridge/`).

The user's real `omp` sessions may run on this same machine. When they do, they are live work: treat them as production. Start at [docs/README.md](docs/README.md) and [docs/architecture.md](docs/architecture.md).

**Last verified against commit `ee3e7de`** (release version policy; other sections as of `17f1e4c`).

## Release versions

- When asked to bump OMP Desktop's version, **increment only the patch number** in the latest `release-notes.json` entry (`0.4.1` → `0.4.2`). Treat a missing patch as zero (`0.4` → `0.4.1`). Never roll over automatically (`0.4.9` → `0.4.10`).
- Change the major or minor version only when the user explicitly requests it or names a different target version. A new feature alone is not an exception. Use the repository's `omp-desktop-changelog` skill to prepend the new release; do not change package versions unless separately requested.

## Worktrees

- **MUST create new linked worktrees inside the main working tree's `.worktrees/` directory:** `<main checkout>\.worktrees\<name>`, never sibling folders such as `<main checkout>-<name>` or a shared/global worktree directory.
- When working from a linked worktree, resolve the main working tree from the first entry of `git worktree list --porcelain`; do not create a nested `.worktrees/` inside the linked checkout. Keep `/.worktrees/` in the repository's `.gitignore`.
- See [docs/development.md#worktrees](docs/development.md#worktrees) for the creation command. Do not relocate existing worktrees unless explicitly requested; live sessions may depend on their paths.

## Docs map

Each area has exactly one doc that owns it. Protocol and data-file formats live **only** in `docs/protocol.md`; other docs link to it.

| You change… | Update |
|---|---|
| Process model, data flows, repo layout, files/registry keys on disk, security model, design decisions, known limitations | [docs/architecture.md](docs/architecture.md) (+ the "Where is X?" table in [docs/README.md](docs/README.md) when paths move) |
| `crates/omp-desktop-host/**`, `crates/omp-registry/**`, `crates/omp-relay/**`, `crates/omp-history/**`, `crates/omp-pty/**`, `vendor/conpty/**`: host behavior, CLI flags, env vars, tray, toasts, unread, history, PTYs, the local Collab relay, the bundled ConPTY, settings handling | [docs/host.md](docs/host.md) (+ `vendor/conpty/README.md` and [docs/development.md#updating-the-bundled-conpty](docs/development.md#updating-the-bundled-conpty) for a ConPTY update) |
| Any WebSocket method or event, binary frame, bridge pipe message, `host.json` / `settings.json` / `unread.json` / `host-state.json` / `full-update.lock` / overlay schema | [docs/protocol.md](docs/protocol.md) |
| `bridge/omp-desktop-bridge.ts`: capabilities, activation, command routing, snippets, cost, browser target, config registration | [docs/bridge.md](docs/bridge.md) |
| `app/src/{host,state,shell,session,collab-ui,styles}/**`, `app/src-tauri/src/{lib,host_bootstrap,window,terminal_window,paths}.rs`, `packages/collab-client/**`, keybindings | [docs/gui.md](docs/gui.md) |
| `app/src/panes/**`, `app/src-tauri/src/panes/**`, `app/src-tauri/src/browser_pane.rs` | [docs/right-panel.md](docs/right-panel.md) |
| Toolchain, dev workflow, test tools/harnesses, checks, build quirks | [docs/development.md](docs/development.md) |
| `scripts/build-release.ps1`, `scripts/update.ps1`, `scripts/update-plan.ps1`, `scripts/prepare-update.ps1`, `scripts/install-swap.ps1`, `tauri*.conf.json` bundle settings, `nsis/hooks.nsh`, install/upgrade behavior, `~/.omp` rollout | [docs/release-and-install.md](docs/release-and-install.md) |
| Known bugs and planned follow-ups/features: add new findings there; when you fix one, delete its entry in the same commit | [follow-ups-and-features/](follow-ups-and-features/known-bugs.md), [PTY holder](follow-ups-and-features/pty-holder.md) |
| These rules | `AGENTS.md` |

## Keeping docs current (required)

- **A change to behavior, configuration, protocol, or layout must update the matching doc in the same commit.** That includes new, renamed, or removed methods, events, flags, env vars, files, settings keys, Tauri commands, and directories.
- **Bump the doc's `Last verified against commit` line in that same commit.** Use the short hash of the `HEAD` you built on and checked the doc against (`git rev-parse --short HEAD` before committing). A commit cannot contain its own hash.
- **Bump only after re-reading the edited sections against the code.** Never bump a doc you did not check.
- **Docs describe code, not plans.** If you find a doc that disagrees with the code, fix the doc, or fix the code if the doc describes the intended contract. Mark anything you could not verify as unverified.
- **Never duplicate protocol details outside [docs/protocol.md](docs/protocol.md).** Link to its anchors (`protocol.md#bridge-call`, `#event-sessions-changed`, …).
- **Update the README "Where is X?" table** when files move or a new area appears.

## Testing safety rules

Full procedures: [docs/development.md#testing-safety-rules](docs/development.md#testing-safety-rules) and [#isolated-test-host](docs/development.md#isolated-test-host).

### Never touch the user's real sessions

- Do not prompt, abort, steer, compact, rename, `session.link`, join, or `bridge.call` any `omp` session you did not start.
- Never kill `omp.exe`, `omp-desktop.exe` or `omp-desktop-host.exe` processes you did not start.
- Never quit or restart the real host: tray Quit, `--quit` without a test `OMP_DESKTOP_HOST_FILE`, or (re)installing.
  - Host exit kills every host-owned (GUI-started) `omp` session and terminal: they run in a `KILL_ON_JOB_CLOSE` job object.
  - If the user asks for a restart, first list `pty.list` and tell them what will die.
- Do not edit `~/.omp` unless the task explicitly authorizes it. Read `skill://omp-config-sync` first, if available.

### Run an isolated host

1. Set `OMP_DESKTOP_HOST_FILE` to a **quoted absolute** path inside a temp dir, **in a `.ps1` file** that also starts the host (`pwsh -NoProfile -File <script>`), never in a `pwsh -Command "…"` string from a bash shell such as Git Bash (bash expands `$t`/`$env:` and the assignment silently fails):

   ```powershell
   $env:OMP_DESKTOP_HOST_FILE = "<repo>\.spike-tmp\<name>\host.json"   # <repo> = this checkout's absolute path
   ```

   - **Agent shells already carry the real value.** Every GUI-started `omp` exports `OMP_DESKTOP_HOST_FILE=%LOCALAPPDATA%\OmpDesktop\host.json` to everything it runs, including your shell. Before the guard below existed, a failed assignment could start a debug host on the real file, which replaced the real host's `host.json` and took over the bridges of every real session until the user restarted the real host.
   - The host now treats the real file as the real host: TEST ONLY flags exit 2, and a host file whose host is alive is refused. Still check that the host's `listening … host_file=` log line names your test path before anything else.
   - The host exits with code 2 on a relative or drive-relative value. Shells that eat backslashes produce exactly that.
   - That file's directory becomes the host's data dir, mutex scope, and log location.
   - Login autostart, the toast AUMID and the `omp-desktop-host:` protocol handler are never registered for it.
2. Start the host with the test flags:

   ```powershell
   target\debug\omp-desktop-host.exe --headless --test-only-own --test-spawn-dir "<abs dir>"
   ```

   | Flag | Effect |
   |---|---|
   | `--test-only-own` | Hides the user's sessions, and refuses link, bridge calls and toasts for them. |
   | `--test-spawn-dir` | Makes `pty.spawnOmp` launch throwaway `omp` (`--no-extensions --no-skills --thinking off`, cheap `--test-model`, private session dir). **Without it `pty.spawnOmp` launches REAL `omp`** with the user's profile and config. |

3. To stop it, type `quit` on stdin, press Ctrl+C, or run `omp-desktop-host --quit` **with the same env var set**.

### Run a test GUI

- Set **both** variables:
  - the same `OMP_DESKTOP_HOST_FILE`;
  - `OMP_DESKTOP_INSTANCE=<suffix>` (`[A-Za-z0-9_-]{1,32}`).
- Start the test host first. With `OMP_DESKTOP_HOST_FILE` set, the GUI never launches a host.
- Without `OMP_DESKTOP_HOST_FILE`, a dev GUI attaches to the **real** host, or launches `target\debug\omp-desktop-host.exe` *as* the real host.
- Without `OMP_DESKTOP_INSTANCE`, it hands off to the installed GUI (single instance) and exits.
- A second dev GUI next to one already using Vite port 1420 also needs `OMP_DESKTOP_DEV_PORT=<port>`, set for both the test host and `npm run tauri dev` ([docs/development.md#tauri-dev-normal-loop](docs/development.md#tauri-dev-normal-loop)).

### Throwaway `omp` sessions

- Use `omp-test-session` (`crates/omp-devtools`): it starts a temp dir under `.spike-tmp\`, a cheap model, `--no-extensions --no-skills` and a private session dir.
- It **scrubs every inherited `OMP_*`/`PI_*` variable**. So when you load the bridge (`--extension <abs path>`), also pass `--env OMP_DESKTOP_HOST_FILE=<test host.json>`. Otherwise the bridge authenticates to the **real** host.
- End sessions with the `quit` stdin command so their dirs are cleaned up.
- Model calls cost money:
  - prefer `--skip-prompts`-style checks;
  - keep prompts few, using GitHub Copilot GPT-6 Luna: the default of both `omp-test-session` and the host's `--test-spawn-dir` launches is `github-copilot/gpt-6-luna` (override with `--model` / `--test-model`);
  - never switch a test session to an expensive role model just to test cycling, if a cheap check works.

### Shared state that isolation does NOT cover

Toast registration and browser-pane profiles (Browser and PR status) are isolated: a test host writes nothing to HKCU, and a test GUI keeps its pane profiles in its own folder. What remains:

- **A host started without `OMP_DESKTOP_HOST_FILE` is a real host**, even a debug build (for example one a dev GUI launches). It re-points the toast AUMID and the protocol handler at its own exe until the installed host starts again. Test hosts never register; their toast clicks run the exe the real host registered, which forwards to the test host through the URI's `hostFile`.
- **Real history and registry, read-only.** A test host still indexes the user's history stores and sees their sessions in the Collab registry. `--test-only-own` only hides them.
- **Leftover files.** A test GUI keeps its WebView2 profile (`webview\`), browser-pane profiles (`browser\`), the shared PR-pane profile (`pr-browser\`) and window bounds (`window.json`) in `<dir of OMP_DESKTOP_HOST_FILE>\gui-<suffix>\`, which goes away with the `.spike-tmp\<name>\` dir. Without `OMP_DESKTOP_HOST_FILE` it uses `%LOCALAPPDATA%\com.johntorres.ompdesktop\instances\<suffix>\` instead; delete that when done.
- **Usage limits run real `omp usage`.** The Settings → Usage limits tab and the New session dialog ([`usage.accounts`](docs/protocol.md#usage-accounts)) make even a test host run `omp --profile <p> usage` against every one of the user's real profiles: provider network calls, and omp writes its usage cache/history and may refresh OAuth tokens.
- **Autostart in tests.** Unit tests must never write the real HKCU Run value `OmpDesktopHost`. Use a dedicated value name like `integration.rs autostart_toggle_roundtrip` does.

### No secrets

Never print, log, commit, or paste into reports:

- `host.json` contents (`token`, `bridgeSecret`);
- Collab links (room key, write token);
- bridge MACs or nonces;
- webhook URLs;
- auth tokens.

You may describe these values by field name. `omp collab list --json` carries no links. `omp-test-session` redacts links in its screen output.

### Clean up

- Stop every process you started: test host, test GUI, Vite, `omp-test-session`, `omp`.
- Confirm the test `host.json` is gone.
- Delete temp dirs under `.spike-tmp\` that you no longer need. The directory is gitignored.

## Build quirks

Details and commands: [docs/development.md#build-quirks](docs/development.md#build-quirks).

- **The host exe embeds a Common-Controls v6 manifest** (`crates/omp-desktop-host/build.rs`). Keep it.
  - A build that includes the GUI (`cargo build -p omp-desktop -p omp-desktop-host`, or a plain `cargo build` / `cargo test --workspace`) unifies tauri's default `common-controls-v6` feature into the host's `muda` (via `tray-icon`). `muda` then calls `TaskDialogIndirect`, which only comctl32 v6 exports, and an exe gets v6 only through a manifest.
  - Without the manifest such a host fails to start with `0xC0000139 STATUS_ENTRYPOINT_NOT_FOUND`. With it, the host can be built alone or together with the GUI.
- **A running exe cannot be overwritten on Windows.** Stop the (test) host or GUI using `target\debug\*.exe` before rebuilding it.
- **`app/src-tauri/tauri.release.conf.json` is release-only** (sidecar host + bridge and bundled-ConPTY resources, NSIS compression).
  - Never merge it into `tauri.conf.json`.
  - Build installers only with `scripts/build-release.ps1`.
  - In `tauri dev` the overlay would copy a staged host over `target\debug\omp-desktop-host.exe` and shadow the repo `bridge/`.
- **The GUI crate's lib is named `omp_desktop_lib`** to avoid the Windows bin/lib output clash (cargo#8519).
- **The `tauri` crate needs the `unstable` feature**, for `Window::add_child` (browser panes).
- **`tauri-plugin-*` crate versions must stay on the same major.minor as their npm packages** (`~2.8` dialog, `~2.6` opener). `npm run tauri dev` / `build` enforce this; `scripts/build-release.ps1` builds the GUI with cargo directly and does not check it.
- **The GUI links the sherpa-onnx (speech-to-text) static libraries from a verified local folder.** `.cargo/config.toml` points `SHERPA_ONNX_LIB_DIR` at `target\sherpa-onnx\…\lib`; `scripts/sherpa-onnx-libs.ps1` downloads, SHA-256-checks and unpacks them there. Run `pwsh -NoProfile -File scripts\sherpa-onnx-libs.ps1` once per checkout or worktree (and again after `cargo clean`) before a plain `cargo build`/`clippy`/`test` of the GUI or the workspace. `npm run tauri dev`/`build` (`app/scripts/tauri.mjs`) and `scripts/build-release.ps1` run it automatically.
- **A new Tauri command needs three edits.** If one is missing, the command is rejected: it is either not permitted or not registered.
  1. Add it to the `build.rs` app manifest `commands` list.
  2. Add `allow-<command-name>` to `capabilities/default.json`.
  3. Add it to `tauri::generate_handler![…]` in `app/src-tauri/src/lib.rs`.
- **Webview-creating Tauri commands must be `async`.** A synchronous one deadlocks on Windows (`browser_pane.rs`).
