# Release and install

How OMP Desktop is built into a per-user NSIS installer, what the installer puts on disk and in the registry, how to
install, upgrade (by installer or same-layout file swap), hot-swap only the GUI, and uninstall safely, how to configure
`~/.omp` for it and how to undo that,
and how to troubleshoot an installed copy. Developer loops and test tools are in
[development.md](development.md).

**Source of truth**
- `scripts/build-release.ps1`, `scripts/sherpa-onnx-libs.ps1`, `scripts/update.ps1`, `scripts/install-swap.ps1`, `scripts/app-deps.ps1`, `scripts/host-paths.txt`, `scripts/self-update.ps1`, `scripts/make-icons.ps1`
- `.omp/skills/omp-desktop-update/SKILL.md`, its `scripts/{run.ps1,inspect.mjs}`, `app/scripts/win-probe.ps1`
- `app/src-tauri/tauri.conf.json`, `app/src-tauri/tauri.release.conf.json`, `app/src-tauri/nsis/hooks.nsh`, `app/src-tauri/build.rs`, `app/src-tauri/Cargo.toml` (statically linked `sherpa-onnx`), `vendor/conpty/`, `Cargo.toml` (`[profile.release]`, `[profile.release.build-override]`)
- `crates/omp-desktop-host/build.rs`, `crates/omp-desktop-host/src/{main.rs,config.rs,activation.rs,restore.rs,integration.rs,tray.rs,hub.rs,update_gate.rs}`
- `app/src-tauri/src/host_bootstrap.rs` (`resolve_endpoint`, `locate_host_exe`, `spawn_detached`), `app/src-tauri/src/updates.rs` (Settings → Updates)
- The user's omp configs (read, never written by the app): `~/.omp/agent/config.yml`, `~/.omp/profiles/*/agent/config.yml`

Last verified against commit `2d51f9d`.

## Building a release

Prerequisites: the toolchain in [development.md](development.md#prerequisites) (Node 24+, Rust 1.90+ MSVC with the
Visual Studio C++ Build Tools and Windows SDK, PowerShell 7.2+, Git), and network access on the first installer build,
when the Tauri CLI downloads NSIS from GitHub into `%LOCALAPPDATA%\tauri\NSIS`, and on the first build in a checkout
(and after `cargo clean`), when `scripts/sherpa-onnx-libs.ps1` (run by `build-release.ps1` after the app dependencies)
downloads the pinned sherpa-onnx static libraries (118 MB, SHA-256 checked) into `target\sherpa-onnx\`
([build quirks](development.md#build-quirks)).

```powershell
cd '<repo>'
pwsh -NoProfile -File scripts\build-release.ps1            # installer
pwsh -NoProfile -File scripts\build-release.ps1 -NoBundle  # the installer's payload, no installer (update.ps1's Full swap)
pwsh -NoProfile -File scripts\build-release.ps1 -GuiOnly   # only target\release\omp-desktop.exe (update.ps1's GuiOnly)
```

| Step | What `build-release.ps1` does |
|---|---|
| 0 | Puts `%CARGO_HOME%\bin` (default `%USERPROFILE%\.cargo\bin`) on `PATH` if `cargo` is missing, and stops with `rustc not found (install Rust via rustup …)` if `rustc` still is (or `node not found` without Node). Full only: reads the target triple from `rustc -vV`, derives the installer's arch token from it (`x86_64-*` → `x64`, `aarch64-*` → `arm64`, `i686-*` → `x86`; any other triple stops the script), and reads the version from `tauri.conf.json`. |
| 1 | Clears stale stamp env vars, then reads Git HEAD and working-tree status (untracked included) into `OMP_DESKTOP_BUILD_COMMIT` / `OMP_DESKTOP_BUILD_DIRTY` (`1`/`0`) and prints them; every cargo build below, host and GUI, inherits them ([GUI build stamp](#gui-build-stamp)). If Git fails the env vars stay unset and both `build.rs` files fall back to Git or unknown. Sets `CARGO_INCREMENTAL=1` for those builds ([release profile](#release-profile-and-build-times)). Then, in `app/`, `npm ci --prefer-offline --no-audit --no-fund` unless `node_modules` is current: `node_modules\.bin\tauri.cmd` exists and `node_modules\.omp-lock.sha256` holds the SHA-256 of `app\package-lock.json`, which `scripts/app-deps.ps1` writes after each `npm ci`; a pull that changes the lock therefore reinstalls instead of building against stale packages. Then `scripts/sherpa-onnx-libs.ps1` makes sure the pinned, SHA-256-verified sherpa-onnx static libraries the GUI links are in `target\sherpa-onnx\` (a marker check once they are; [build quirks](development.md#build-quirks)). |
| 2 | Starts the frontend build in the background, as two concurrent processes in `app/` with captured output: `node node_modules/typescript/bin/tsc` (typecheck only; `tsconfig.json` has `noEmit`) and `node node_modules/vite/bin/vite.js build` (→ `app/dist`). Together they are `npm run build` (`tsc && vite build`), the base config's `beforeBuildCommand`. |
| 3 | Full only, meanwhile: `cargo build --release --locked -p omp-desktop-host` → `target\release\omp-desktop-host.exe`, copied to `app\src-tauri\binaries\omp-desktop-host-<triple>.exe` (gitignored), the Tauri sidecar name. Then checks that `vendor\conpty\{conpty.dll,OpenConsole.exe,LICENSE}` exist (stops otherwise) and prints a yellow note when the arch is not `x64` (the vendored ConPTY is x64 only, so such a host falls back to the inbox conhost). |
| 4 | Waits for vite and prints its output (`[vite] …`); a failed vite stops the script. Then, from the repo root with `TAURI_CONFIG` cleared, `cargo build --release --locked -p omp-desktop --bins --features tauri/custom-protocol` builds `target\release\omp-desktop.exe` with `app/dist` embedded (tauri-codegen in `generate_context!`). That is the cargo call `tauri build --no-bundle` makes for this app; calling cargo directly skips the Tauri CLI's npm start, config and metadata discovery and its npm package version check (about 3.5 s), and its `beforeBuildCommand` (the frontend is built already). |
| 5 | Full only, skipped with `-NoBundle`: `npm run tauri -- bundle --bundles nsis --config src-tauri/tauri.release.conf.json` packages the exe from step 4, the staged sidecar and the release resources into the installer without compiling. |
| 6 | Waits for tsc and prints its output (`[tsc] …`); type errors fail the script (after the exe, and for an installer build the installer, were already written). Whenever the script fails it kills a tsc/vite process it started that is still running. |
| 7 | Full: checks `target\release\bundle\nsis\OMP Desktop_<version>_<arch>-setup.exe` exists and prints its path, size, SHA256, and the silent-install hint. `-NoBundle`: prints the GUI exe, host exe and staged sidecar paths (no installer, no hash). `-GuiOnly`: checks `target\release\omp-desktop.exe` exists and prints its path. |

Stage boundaries print as `[+<seconds since the script started>s] <stage>` (for example `[+5.6s] host built`,
`[+5.8s] vite done in 4.31 s (exit 0)`), so a log shows where the time went. Both modes compile the GUI with the same
environment, in particular no `TAURI_CONFIG` (the variable the Tauri CLI fills from `--config` overlays):
`tauri-build` reruns the GUI's build script (and cargo recompiles the GUI crate) whenever it changes, which used to
cost an extra GUI rebuild each time a Full build followed a GuiOnly one or the other way round.

Without the Tauri CLI, nothing rewrites `app/src-tauri/Cargo.toml`'s `tauri` / `tauri-build` features to match
`tauri.conf.json`. `tauri-build`'s build script still checks them and fails the build on a mismatch, except for
`tray-icon`, which it ignores: a config that adds a tray icon needs that feature added to `Cargo.toml` by hand. The
Tauri CLI's npm/crate version check (plugin major.minor pairs) runs only in `npm run tauri dev` / `build`.

`tauri.release.conf.json` is merged **only** into the bundle step (step 5); the GUI compile never sees it (the Full
swap reads it to derive the same payload, see [Full update: same-layout swap](#full-update-same-layout-swap)). It adds:
- `bundle.externalBin: ["binaries/omp-desktop-host"]`, installed as `$INSTDIR\omp-desktop-host.exe`;
- `bundle.resources`: `../../bridge/omp-desktop-bridge.ts` → `bridge/omp-desktop-bridge.ts`, and the
  [bundled ConPTY](host.md#bundled-conpty) from `vendor/conpty/`: `conpty.dll` → `conpty.dll`, `OpenConsole.exe` →
  `OpenConsole.exe`, `LICENSE` → `conpty-LICENSE.txt`, all in `$INSTDIR` next to the host exe;
- `bundle.windows.nsis.compression: "none"`: the installer is only ever run on this machine, and the default LZMA made
  the bundle step about 5 times slower (see [Release profile and build times](#release-profile-and-build-times)).

In the base config, `tauri dev` and debug builds would copy the staged host over `target\debug\omp-desktop-host.exe`
and place a bridge snapshot next to it, shadowing the dev layout. Dev builds get the ConPTY files from `omp-pty`'s
`build.rs` instead ([development.md](development.md#bundled-conpty-in-dev-builds)).

Other release facts:
- Release profile (`Cargo.toml`): `lto = "off"`, `codegen-units = 256`, `strip = true`, build scripts and proc macros
  at `opt-level = 3`, built incrementally ([Release profile and build times](#release-profile-and-build-times)). Both exes use
  `windows_subsystem = "windows"` in release (no console).
- The host exe gets its icon and version info (ProductName "OMP Desktop", FileDescription "OMP Desktop host") from
  `crates/omp-desktop-host/build.rs` (`tauri-winres`).
- Icons: `pwsh scripts\make-icons.ps1` regenerates the GUI, installer and host icons from `app/src-tauri/icons/app-icon.svg`.
- The installer is **unsigned** (no signing configuration in `tauri.conf.json` or the release overlay). Windows
  SmartScreen can therefore warn when a downloaded copy is run ("Windows protected your PC" → More info → Run anyway).
- WebView2: `bundle.windows` sets no `webviewInstallMode`, so Tauri's documented default applies (not exercised
  here): the installer runs the WebView2 download bootstrapper when the Evergreen runtime is missing, which needs
  network access.
- The crate/app version is `0.1.0`, but the host records its build commit and dirty state. Read the installed
  baseline with `& "$env:LOCALAPPDATA\OMP Desktop\omp-desktop-host.exe" --version | Out-String`, rather than noting
  a shipped commit by hand. The pipe captures a release GUI-subsystem exe's stdout. The GUI's own stamp
  ([GUI build stamp](#gui-build-stamp)) only drives the Updates tab: after GUI-only swaps, the unchanged host stamp
  remains the baseline for host/bridge/packaging eligibility.
  Format and development-stamp caveat: [host.md#build-stamp](host.md#build-stamp).
- Speech-to-text adds no installed files: sherpa-onnx and onnxruntime are linked statically into `omp-desktop.exe`
  (only system DLLs are imported), and the speech model is not bundled; the GUI downloads it per user on first use
  into `%LOCALAPPDATA%\OmpDesktop\models\` ([architecture.md](architecture.md#dictation-speech-to-text)). The static
  libraries make the GUI exe larger, measured on the dev machine (`cargo build [--release] -p omp-desktop --bins`,
  same flags before and after): release 15.8 MB → 36.0 MB (+20.2 MB), debug 22.6 MB → 48.6 MB (+26.0 MB). The
  installer (`compression: "none"`) should grow by about the same 20 MB (not measured: no installer was built).
- GUI exe only, no installer: `pwsh -NoProfile -File scripts\build-release.ps1 -GuiOnly` → `target\release\omp-desktop.exe`.

### Release profile and build times

Release builds exist to update this machine from a checkout (`scripts/update.ps1`), so the profile favors rebuild
time over the last bit of code size and speed:
- `lto = "off"` and `codegen-units = 256`. With the former `lto = "thin"` and `codegen-units = 1`, a warm update spent
  about 4 minutes in cargo, nearly all in the GUI crate and its LTO link (measured on the dev machine: Full build
  297 s, GuiOnly build 226 s). The exes are 3–7 % larger; their runtime speed was not measured.
- Incremental compilation of the workspace crates through `CARGO_INCREMENTAL=1`, which `build-release.ps1` sets. Cargo
  ignores `incremental = true` in `[profile.release]` and `CARGO_PROFILE_RELEASE_INCREMENTAL` in this setup, so the key
  is not in `Cargo.toml` ([build quirks](development.md#build-quirks)). Dependencies are never built incrementally;
  incremental output is not bit-reproducible across build histories.
- `[profile.release.build-override] opt-level = 3`: build scripts and proc macros are optimized instead of the release
  default opt-level 0. The GUI lib compile runs them on every build (`generate_context!`, where tauri-codegen
  brotli-compresses and hashes `app/dist`, plus the derive and command macros) and took 1.4 s longer unoptimized (lib
  6.3 s → 4.9 s; the host crates did not change measurably).
- NSIS `compression: "none"` (release overlay). Bundle step (`tauri bundle`, warm) measured on the dev machine: none
  2.5 s / 23.7 MB installer, zlib 6.3 s / 10.5 MB, the default LZMA 13.4 s / 8.4 MB.
- The frontend (`tsc`, `vite build`) runs concurrently with the host build instead of inside `tauri build`, and the
  GUI is compiled by cargo directly instead of through the Tauri CLI.

Measured on the dev machine (16 logical CPUs, the user's session running alongside), warm builds with a change in
the host and GUI crates (each run also recompiles the GUI crate for the new build stamp):
- Full with `-NoBundle` (update.ps1's swap): about 17.3 s (preamble 1.2 s, host cargo 7.2 s, GUI cargo 8.4 s of
  which the lib 4.9 s and the exe 2.1 s; tsc about 8 s and vite about 5.7 s run in parallel and do not lengthen it).
- `-GuiOnly`: about 15.3 s (preamble 1.0 s, vite 5.8 s, then GUI cargo 8.4 s; tsc in parallel).
- Full with the installer (update.ps1's installer variant): about 22.6 s in one run made before the
  `build-override` setting (bundle step 4.2 s; makensis took 3.0 s of it that run).
- Cold: after a Rust toolchain update or a change to the release profile, cargo rebuilds every dependency once:
  about 6 minutes (366 s for the first build after the `build-override` change).
- The first build in a checkout (and after `cargo clean`) also downloads, verifies and unpacks the sherpa-onnx static
  libraries (118 MB download, about 1 GB unpacked; about 27 s measured on the dev machine); later runs of
  `scripts/sherpa-onnx-libs.ps1` only check its `.verified` marker. Linking them adds to every GUI link; not measured
  separately.

The previous profile and pipeline took 297 s (Full) and 226 s (GuiOnly). Occasional runs take far longer when cargo,
vite and the Tauri CLI stall for 20–30 s before doing any work (cause not identified; seen with both pipelines).

## Updating from a checkout

`scripts/update.ps1` (PowerShell 7.2+) chooses a GUI-only hot swap when eligible, otherwise a Full update, which
replaces the installed files directly when the install layout is unchanged ([same-layout swap](#full-update-same-layout-swap))
and runs the installer otherwise. **A real run targets the real installed app**, not a test host. Use the read-only
preview first:

```powershell
pwsh -NoProfile -File scripts\update.ps1 -WhatIf
pwsh -NoProfile -File scripts\update.ps1
# Explicit full update, interrupt busy sessions only if you mean to:
pwsh -NoProfile -File scripts\update.ps1 -Mode Full -IfBusy Quit
```

| Option | Meaning |
|---|---|
| `-Mode Auto\|GuiOnly\|Full` | Default `Auto`: eligible → GuiOnly, else Full. Explicit GuiOnly refuses an ineligible baseline; Full always replaces the host and its files, by [same-layout swap](#full-update-same-layout-swap) when eligible, else by the installer |
| `-IdleTimeoutSec N` | Full update's idle wait, `0..86400`, default `600` seconds. `0` skips the wait (with `-IfBusy Abort`, one busy check remains) |
| `-IfBusy Abort\|Quit` | Default Abort: sessions still busy when the wait ends (with `0`: at that one check) exit `3`, leaving the host running. Quit interrupts them and proceeds |
| `-AllowDirty` | Required to build from uncommitted/untracked changes. A full build gets a dirty stamp, which makes the next Auto update Full again, by installer (no [same-layout swap](#full-update-same-layout-swap)) |
| `-UseInstaller` | Full: run the NSIS installer even when the same-layout swap is eligible |
| `-WhatIf` | Print HEAD, installed baseline, chosen mode/reason, eligibility diff and exact commands; build/stop/install nothing. A dirty tree without AllowDirty is still previewed, then exits `1` |
| `-Confirm` | Standard ShouldProcess confirmation for build and stop/replace steps |

Flow:

1. Refuse `OMP_DESKTOP_INSTANCE` and any `OMP_DESKTOP_HOST_FILE` other than the real
   `%LOCALAPPDATA%\OmpDesktop\host.json`. A matching real-file override (inherited by host-spawned omp) is cleared
   for child processes and restored in `finally`, so the relaunched GUI may start a host. Refuse a dirty checkout
   without `-AllowDirty` (except the preview behavior above).
2. Find InstallLocation in the HKCU uninstall entry, falling back to `%LOCALAPPDATA%\OMP Desktop`. Run the installed
   host's read-only `--version`, then use [hot-swap eligibility](#gui-only-hot-swap) to select the mode. An unknown,
   missing, dirty or out-of-repo baseline requires Full; `-Mode GuiOnly` exits `1` instead. For Full it then picks
   `swap` or `installer` ([eligibility](#full-update-same-layout-swap)) and prints the reason (`full via:`).
3. Build **before stopping anything**, with the current PowerShell: GuiOnly runs
   `scripts\build-release.ps1 -GuiOnly` ([Building a release](#building-a-release): `npm ci` when needed, the build
   stamp, tsc + vite, GUI cargo build) and checks `target\release\omp-desktop.exe` exists. Full invokes
   `scripts\build-release.ps1` (swap: with `-NoBundle`) and checks the new host and, for the installer variant, the
   installer exist; like the build script, it derives the
   installer's `<arch>` token and the sidecar's triple from `rustc -vV` (found on `PATH`, else in `%CARGO_HOME%\bin`). Build failure leaves the
   running app untouched.
   Right before the Full build (never for GuiOnly, `-WhatIf` or a refusal) the script creates the data dir if needed
   and opens `%LOCALAPPDATA%\OmpDesktop\full-update.lock`, holding it until the script ends (its outer `finally`
   closes and deletes it), and prints that new sessions open in their own terminal window until the update finishes.
   While it is held, the running host launches every new or resumed session the GUI starts in its own console window
   instead of a host-owned PTY, so those sessions are not stopped by step 5 and survive the update
   ([host.md](host.md#full-update-gate)). Sessions restored after the update are host-owned as usual.
4. GuiOnly stops only GUI processes whose executable is the installed GUI, backs it up under
   `.spike-tmp\gui-swap\` (`omp-desktop.prev.exe` and a timestamp/HEAD-named copy), replaces and relaunches it, then
   watches it for up to 15 s, polling every 250 ms. Once the GUI has run 3 s and has a visible main window that
   responds (the GUI shows it at startup, `window.rs` `setup`), the watch ends early; a GUI that never shows one passes
   by staying up the whole 15 s. Copy failure or early GUI exit rolls back and relaunches the backup. A running host must retain
   its pid; host death is an error and cannot be undone by GUI rollback. With no running host, the pid check is
   skipped. Unsaved Files-tab edits are lost when the GUI is stopped.
5. Full runs the **new build's** host exe with `--quit --restore --wait-idle <N> --if-busy <abort|quit>`. The new
   client can idle-poll an older running host, but only a restore-capable running host can capture sessions. Busy
   means an active turn **or waiting for input** in a host-owned omp session; unknown busy state alone is not waited
   on. By default it waits 600 s, then aborts with exit `3` and stops/installs nothing (build outputs already exist).
   If the running host cannot save its sessions, it does not quit: the CLI prints
   `restore NOT saved: <error>; host left running` and exits `4`, and the script exits `4` with nothing stopped or
   installed. Fix the cause and re-run, or run the installer interactively and choose Continue at its save-failure
   prompt to install without restore (the sessions end). Other quit errors exit `1`.
6. Swap variant: wait up to 10 s for the GUI, host and `OpenConsole.exe` processes running from the install dir
   (full-path match) to exit, then `Stop-Process -Force` the rest; back up and replace the payload
   ([details](#full-update-same-layout-swap)); start the installed GUI, whose host bootstrap starts the new host.
   A failed stop exits `1` before anything is replaced; a failed swap restores the backup, starts the (previous)
   installed GUI so the restore is consumed, and exits `1` suggesting `-UseInstaller`.
   Installer variant: run the installer `/S /R` and wait for **the installer process only**, not its GUI descendants (no
   `Start-Process -Wait`). On installer failure it exits `1` and advises starting OMP Desktop to consume any retained
   restore.
   Then (both variants) it waits up to 60 s (polling every 250 ms) for a live host with a new pid, checks the installed stamp against HEAD
   and preflight dirty state, and points to the `restore:` summary in `logs\host.log`. Missing startup or a stamp
   mismatch warns rather than failing the script.

The script prints `[+<seconds since start>s] <stage>` lines (`preflight done`, `build`, `built`; GuiOnly `stop`,
`install (copy the new GUI)`, `start`, `verified: …`; Full `quit (restore quit)`, then `stop (installed processes)`,
`swap`, `start` or `install`, `start (installer done)`, then `host up`, `verified`), and `build-release.ps1` its own
([Building a release](#building-a-release)).

Exit codes: `0` completed/previewed; `1` error/refusal/ineligible GuiOnly; `3` busy-abort; `4` the running host could
not save its sessions. After `3` and `4` the running app is untouched and nothing is installed. Restore is recovery,
not live-process preservation; see [Upgrade](#upgrade-any-change-outside-the-gui).
Protocol/file details: [`host.quit`](protocol.md#host-quit), [`host.restore`](protocol.md#host-restore),
[restore manifest](protocol.md#restore-manifest), [`full-update.lock`](protocol.md#full-update-lock).

### Full update: same-layout swap

The installer run on a same-version update only rewrites the payload: `.onInit` does no version migration, the
reinstall page (and with it any uninstall of the previous install) is skipped in silent mode, and the uninstaller,
registry values and shortcuts it rewrites are identical. So when the packaging is unchanged, `update.ps1` replaces the
payload files itself and skips the installer process (its Defender scan, CRC check, Restart Manager sessions,
uninstaller/registry/shortcut rewrites).

**Payload** (`scripts/install-swap.ps1` `Get-ReleasePayload`, derived from the configs at run time, in the
installer's order): `<mainBinaryName>.exe` from `target\release\` (`tauri.conf.json`); each `bundle.resources` entry of
`tauri.release.conf.json` (source relative to `app\src-tauri`, destination relative to the install dir); each
`bundle.externalBin` `<path>` as `<basename>.exe` from `app\src-tauri\<path>-<rustc host triple>.exe`. Today that is
`omp-desktop.exe`, `bridge\omp-desktop-bridge.ts`, `conpty.dll`, `OpenConsole.exe`, `conpty-LICENSE.txt` and
`omp-desktop-host.exe`, the installer's 6 `File` entries. A missing source fails after the build, before anything is
stopped.

**Eligibility** (all required, else the installer runs):
- the installed host's `--version` commit is known, present in this repository and **clean** (`dirty=false`, as for
  the [GUI-only hot swap](#gui-only-hot-swap)): a dirty build may hold packaging edits its commit does not show, so
  an install from a dirty tree (for example a `-AllowDirty` Full update) is followed by an installer run;
- no tracked or untracked difference between that commit and the working tree under
  `app/src-tauri/tauri.conf.json`, `app/src-tauri/tauri.release.conf.json` and `app/src-tauri/nsis` (a version bump,
  payload, hook or installer-setting change needs the installer);
- every payload destination already exists in the install dir;
- the HKCU uninstall entry exists (the app was installed by the installer);
- no `-UseInstaller`.

**Stop.** `Stop-InstalledProcesses` matches processes by full executable path (`<install dir>\omp-desktop.exe`,
`omp-desktop-host.exe`, `OpenConsole.exe`, the set the installer hook force-stops), never other copies. After the
restore quit these have normally exited already.

**Swap and rollback** (`Invoke-PayloadSwap`): every existing destination is first copied to
`<repo>\.spike-tmp\full-swap\prev\<relative path>` (that folder is emptied first: it holds only the files the last
swap replaced). Each source is then copied next to its destination as `<file>.swap-new`, and each staged file is
renamed over its destination (whole-file replace; a destination another process holds open stays untouched). Any
failure deletes the staged files, copies every already-replaced file back from the backup (deleting destinations
that did not exist before) and names the file that failed. The installed GUI then carries the unbundled `UNK`
bundle-type marker instead of `NSS` (see [Upgrade](#upgrade-any-change-outside-the-gui) step 4).

To undo a successful swap by hand (app stopped), copy the files under `.spike-tmp\full-swap\prev\` back into the
install dir, or run the installer of the older commit ([Rollback](#rollback)).

### Repository-local update skill

The project skill at [`.omp/skills/omp-desktop-update/SKILL.md`](../.omp/skills/omp-desktop-update/SKILL.md) owns the
agent workflow from preview through post-reopen checks and a failure report. In a new OMP session started in this
checkout, invoke `/skill:omp-desktop-update` when skill commands are enabled. Asking for a preview or verification
does not authorize installation. No global `~/.omp` configuration is required.

```powershell
# Read-only, including the updater's normal dirty-tree refusal:
pwsh -NoProfile -File .omp\skills\omp-desktop-update\scripts\run.ps1 -Preview
# REAL update: choose the exact GuiOnly or Full mode from preview first.
pwsh -NoProfile -File .omp\skills\omp-desktop-update\scripts\run.ps1 -Mode GuiOnly
```

The supervisor reuses `scripts/update.ps1`; it does not add another build/install path. A real run requires explicit
update intent, the normal clean-tree/busy-session policy, and an inventory/impact disclosure before shutdown.
Full refuses a running pre-restore host with owned PTYs rather than silently ending them without a save. The skill
also gates on unsaved editor-buffer risk and does not automatically force quit, include dirty changes, or reset data.

Actual updates run through a uniquely named `OmpDesktopUpdate-<timestamp>-<suffix>` current-user interactive,
limited Scheduled Task, without a password/elevation or login trigger. This keeps the updater/verifier outside the
invoking host-owned session's lifetime. Requirements (the module, service and PATH checks refuse the run before
mutation):
- the `ScheduledTasks` PowerShell module and a running Task Scheduler service (`Schedule`), plus an interactive logon
  of the current user, because the task's principal uses `-LogonType Interactive`. Server Core, SSH-only or service
  sessions may lack one of these;
- `git.exe`, `node.exe`, `npm.cmd` and `cargo.exe` on the **registry** PATH (Machine + User), which is what the
  scheduled task gets. A tool reachable only through the invoking shell's PATH (for example a version-manager shim or a
  rustup PATH added by a shell profile) fails this check; add its directory to the user PATH. The `node` on the
  invoking PATH must also be 24+ (`run.ps1` refuses an older one).

The inspector also shells out to `pwsh`, and on Windows to `whoami` and `icacls` when it creates an output directory.
The worker rechecks source identity, captures a fresh baseline, runs the existing updater,
and unregisters only its own task. The foreground command's exit `0` means **worker started**, not update completed.

Private evidence lives in a fresh `.spike-tmp\update-<timestamp>\` directory: safe inventory snapshots, updater and
probe logs, `health.json`, `report.json`, `report.md`, and a native GUI screenshot when capture succeeds. A supplied
`-EvidenceDir` must not already exist. The read-only inspector never sends session/bridge/terminal actions; it checks
host/build identity, installed artifacts, settings hashes, journal presence, external-session continuity, and each
owned PTY's preservation or restore outcome. It waits for resumed OMP to become live, not merely to spawn. Report
fields use the existing [host contracts](protocol.md#host-restore); raw credentials, settings, transcripts and
terminal output are not copied into snapshots.

Native checks require the installed host/GUI paths, a responding GUI, a visible non-minimized window and a nonblank
capture. Successful automatic checks finish as **needs-visual-review**: the skill must inspect the screenshot and
record what was actually observable before claiming a working reopened app. Hidden/locked desktops, inaccessible
selection/pane state and unexercised features remain failed or explicitly unverified, never silently passed.
Skipped/missing/failed restores, stale build/restore identities, updater errors and startup recovery are reported
separately. Full restore still has all [upgrade limitations](#upgrade-any-change-outside-the-gui).

To resume read-only checks without installing again, use `run.ps1 -VerifyOnly -Mode <original mode> -Before
<absolute original before.json> -EvidenceDir <fresh absolute directory>`, then inspect its report and screenshot.
This path never schedules, starts, activates or stops the app; it refuses to certify a different recorded checkout
as the original update. Verification cannot recover an agent turn that was interrupted by the full update; the
durable report is the handoff if the invoking agent ends. Safe probe recipes: [development.md](development.md#update-skill-verification).

### Self-update from the GUI

Settings → **Updates** ([gui.md](gui.md)) checks for and starts updates of the installed app from its source checkout,
using `scripts/update.ps1` unchanged. The backend is `app/src-tauri/src/updates.rs`.

**Checkout.** `OMP_DESKTOP_UPDATE_CHECKOUT` (absolute path, used as-is) overrides it for dev and tests. Otherwise it
is the **main working tree** (first `git worktree list` record) of the repository containing `OMP_DESKTOP_SOURCE_DIR`,
the checkout the GUI was built from ([GUI build stamp](#gui-build-stamp)). A folder that no longer exists, a bare or
non-git folder, or an unknown GUI build commit reports **unavailable**. The tracked ref is `origin/main`.

**Check** (`update_check`, every 30 min and on demand): fetches `+refs/heads/main:refs/remotes/origin/main` from
`origin` (no tags, 120 s deadline; credentials in URLs are masked in errors), then counts and lists (newest 20)
`<GUI commit>..origin/main`. Zero commits is **current**; more, or a GUI commit git does not have, is **available**;
a git or network failure is **error**. `hostChanged` predicts the update mode: `git diff --quiet <running host
commit> origin/main -- <paths>` over the `scripts/host-paths.txt` read from `origin/main` (true = Full install that
restarts the host; an unknown host commit counts as true; no such file in `origin/main` = unknown).

**Start** (`update_start(dataDir, dryRun, mode)`, `mode` = `GuiOnly` or `Full`, the mode the user confirmed): a
non-dry run is refused first, before any git command, in a test GUI (`OMP_DESKTOP_INSTANCE`) or when
`OMP_DESKTOP_HOST_FILE` names another file than `%LOCALAPPDATA%\OmpDesktop\host.json` (compared case-insensitively
after path normalization): the scheduled task does not inherit the GUI's environment, so `update.ps1`'s own
test-environment refusal would not see it. It then takes the [checkout's update lock](#update-lock) (dry runs too),
and refuses when the checkout is not on `main` or `git status --porcelain` is not empty. It fetches again, runs `git
merge --ff-only origin/main` (a dry run too: dry run only makes the installer side `-WhatIf`), then runs `pwsh
-NoProfile -ExecutionPolicy Bypass -File <checkout>\scripts\self-update.ps1 -Schedule -StatusFile
<dataDir>\updates\status.json -Mode <mode> -FromCommit <HEAD before the merge> -LockId <lock id> [-DryRun]` (no
console window, 60 s deadline). Any failure before the worker starts releases the lock. The updater never runs as a
child of the GUI: the GUI can be in the host's kill-on-close job, Full quits the host and GuiOnly force-stops the GUI.

`update_status(dataDir)` returns the status file. A `scheduled`/`running` run whose task is neither running nor
queued while the status file has not changed for 60 s (the worker was killed at its time limit, Windows shut down,
or the task was deleted) is an **orphan**: it is rewritten as `failed` "Update was interrupted (the task ended without
reporting); see log.", its task is unregistered when its action is the worker for this status file, and the lock is
released when it names that task. `-Schedule` reconciles an orphaned previous run the same way.

`scripts/self-update.ps1` (`-Mode GuiOnly|Full` required; never `Auto`, so a host change landing after the
confirmation cannot turn a confirmed GUI-only update into a full one):
- `-Schedule` reconciles an orphaned previous run and refuses while the previous run's task is running or queued.
  With `-LockId` it checks that the lock is the caller's; without it (manual runs) it takes the lock itself. It records
  the task name in the lock, writes the status file (`scheduled`), registers a one-shot current-user Scheduled Task
  `OmpDesktopSelfUpdate-<yyyyMMdd-HHmmss>-<8 hex>` (Interactive logon, Limited, no trigger or password, execution
  limit 4 h + `IdleTimeoutSec`) whose action runs the script hidden with `-Worker`, starts it, and waits up to 30 s
  for the worker to report `running` (a task that never started is removed, the status set to `failed` and the lock
  released). Exit `0` means the worker started. Same pattern and requirements as the
  [update skill](#repository-local-update-skill)'s task (Task Scheduler, interactive logon, tools on the registry
  PATH).
- `-Worker` refuses (status `failed`, nothing run) unless the lock names its task, then takes the lock over (its pid,
  `updatedAt`), sets `running`, runs `scripts\update.ps1 -Mode <mode> -IdleTimeoutSec 600 -IfBusy Abort` (`-WhatIf`
  for a dry run) and waits for that process only, with its stdout in the log file and its stderr appended when it
  exits. Exit `0` → `succeeded`; `3` → `failed` "Sessions stayed busy; update postponed. Nothing was stopped or
  installed."; `4` → `failed` "Saving sessions for restore failed; nothing was installed."; `1` in GuiOnly mode with
  `update.ps1`'s `-Mode GuiOnly refused:` line in the log → `failed` "GUI-only update is no longer eligible (host files
  changed); check again."; other → `failed` "Update failed (exit N); see log.". It then releases the lock and
  unregisters only its own task (name pattern and action must match).

Files (in the host data directory, [architecture.md](architecture.md#host-data-directory)):
- `updates\status.json`: `state` (`scheduled|running|succeeded|failed`), `mode` (`GuiOnly|Full`), `dryRun`,
  `fromCommit`, `toCommit`, `exitCode`, `message`, `logFile`, `startedAt`, `finishedAt` (ISO 8601), `taskName` and
  `lockFile`; UTF-8 without BOM, replaced atomically. The GUI reads it with `update_status` (also after a restart, to
  show the last result); `taskName` and `lockFile` are not passed to the frontend.
- `updates\update-<yyyyMMdd-HHmmss>.log`: `update.ps1` output for that run. Logs are not pruned.

A Full update closes and reopens the GUI (and the host restores GUI-started sessions); a GuiOnly update restarts only
the GUI. Either way the status file outlives the GUI. A busy-abort (`3`) or a GuiOnly refusal leaves the checkout
fast-forwarded but nothing installed; the next check still reports the update as available.

#### Update lock

`<git common dir>\omp-self-update.lock` (`git rev-parse --git-common-dir` of the checkout, so every worktree of the
repository shares it) allows one update per checkout, dry runs included, from `update_start`'s fetch to the worker's
end: an isolated test GUI with its own data directory cannot fast-forward the checkout under a real build. It is
created only when absent (`create_new`/`CreateNew`) and holds JSON: `id` (unique per acquisition), `pid` and `owner`
(`update_start`, then `self-update -Schedule`, then `self-update -Worker`), `taskName` (once scheduled),
`statusFile`, `createdAt`, and `updatedAt` from the script. A lock is **stale**, and replaced by the next start, when
it names no task and is older than 5 min (an interrupted `update_start`), or when its task is neither running nor
queued and the file has not been rewritten for 60 s (a task just started can still be `Ready`). Releases move the
file aside and remove it only when it is still the releaser's (same `id`, or same `taskName` for an orphan). A held
lock refuses the start with "an update of this checkout is already running (task …)" or "… being started (pid …)".

Task state: the GUI reads `schtasks /Query /TN <task> /V /FO CSV /NH` and counts a task as active only when its
`Last Result` is `267009` (running) or `267045` (queued); the localized `Status` column is not used. A failed query is
told apart from a missing task with a full `schtasks /Query` listing. The action is read from `schtasks /Query /XML`
(the CSV `Task To Run` column is cut at 260 characters). The script uses `Get-ScheduledTask` `State`
(`Running`/`Queued`).

### GUI build stamp

`app/src-tauri/build.rs` embeds `OMP_DESKTOP_GUI_COMMIT` (40 hex or `unknown`) and `OMP_DESKTOP_GUI_DIRTY`
(`true|false|unknown`) with the host's rules: `OMP_DESKTOP_BUILD_COMMIT` / `OMP_DESKTOP_BUILD_DIRTY` when set
(`build-release.ps1`, in both modes), else `git rev-parse HEAD` / `git status --porcelain`
(rebuilt when HEAD or its ref moves). It also embeds `OMP_DESKTOP_SOURCE_DIR`, the repository root that built the exe
(two levels above `app/src-tauri`). Only the Updates tab reads them.

## Installer

| Item | Value |
|---|---|
| Format | Tauri v2 NSIS template + `app/src-tauri/nsis/hooks.nsh` (`bundle.windows.nsis.installerHooks`) |
| Mode | `installMode: "currentUser"`: per user, no elevation |
| Install dir | `%LOCALAPPDATA%\OMP Desktop\` |
| Files | `omp-desktop.exe` (GUI, with the speech-to-text engine linked in; the speech model is downloaded at runtime, not installed), `omp-desktop-host.exe` (host sidecar), `bridge\omp-desktop-bridge.ts`, `conpty.dll` + `OpenConsole.exe` + `conpty-LICENSE.txt` (the [bundled ConPTY](host.md#bundled-conpty) the host's PTYs load from its own folder), `uninstall.exe` |
| Identity | product "OMP Desktop", identifier `com.johntorres.ompdesktop`, publisher "John Torres". The identifier also names the GUI's WebView2 data folder, so it stays as is: renaming it would orphan existing users' data ([architecture.md](architecture.md#gui-webview2-data)) |
| Uninstall entry | HKCU `Software\Microsoft\Windows\CurrentVersion\Uninstall\OMP Desktop`, written by the Tauri NSIS template; `update.ps1` and the update skill read `InstallLocation` from it |
| Shortcuts | Start menu and desktop, created by the Tauri NSIS template (nothing in this repo configures them) |
| Finish page | Checkbox "Launch OMP Desktop" (`MUI_FINISHPAGE_RUN_TEXT`), checked by default; it launches the GUI |
| Switches | `/S` silent; `/R` (template) launches the GUI after a silent install; `/UPDATE` is updater mode (skips the POSTUNINSTALL cleanup) |

The installer never writes login autostart, the AUMID or the protocol handler. The host registers those itself:

| On | By | Writes |
|---|---|---|
| First GUI launch | GUI `host_endpoint` → no live host → spawns `omp-desktop-host.exe --background` detached and waits ≤ 5 s for a live `host.json` | — |
| First host run (no `autostartInitialized` in `%LOCALAPPDATA%\OmpDesktop\host-state.json`; never in test mode) | `main.rs` `first_run_autostart` | HKCU `Software\Microsoft\Windows\CurrentVersion\Run` value `OmpDesktopHost` = `"<install dir>\omp-desktop-host.exe" --background`, then `host-state.json` |
| Every start of the real host (never in test mode) | `integration::register_toast_app` | HKCU `Software\Classes\AppUserModelId\OmpDesktop.Host` and `Software\Classes\omp-desktop-host` (protocol → `"<exe>" --activate "%1"`) |

The tray menu "Start at login" toggles the Run value afterwards. Details: [host.md](host.md#tray-and-autostart),
[host.md](host.md#toasts).

Installed path resolution needs no settings: the GUI finds the host next to itself (`locate_host_exe`), and the host
finds `<exe dir>\bridge\omp-desktop-bridge.ts` (`Hub::bridge_path`) and `<exe dir>\omp-desktop.exe` (`Hub::gui_path`).
Settings `bridgePath`, `guiPath` and `ompPath` override them ([host.md](host.md#settings)).

### Hooks (`hooks.nsh`)

| Hook | Action |
|---|---|
| `NSIS_HOOK_PREINSTALL` | `OMP_STOP_APP_FOR_UPGRADE`: restore quit with a 60 s idle wait, then force-stop installed GUI/host/`OpenConsole.exe` images |
| `NSIS_HOOK_PREUNINSTALL` | `OMP_STOP_APP`: plain quit (no restore), then the same force-stop |
| `NSIS_HOOK_POSTUNINSTALL` (skipped when `$UpdateMode = 1`) | Deletes the HKCU Run value `OmpDesktopHost`, AUMID key `OmpDesktop.Host`, protocol key `omp-desktop-host`, `%LOCALAPPDATA%\OmpDesktop\host-state.json`, **`restore\` even when other app data is kept**, and the template's remembered install-location keys. It removes the whole host data directory only if "Delete the application data" is ticked |

Both stop macros clear `OMP_DESKTOP_HOST_FILE` before running `$INSTDIR\omp-desktop-host.exe`, so they target the
real host. A graceful quit asks connected GUIs to exit, stops host-owned PTYs, removes `host.json`, and waits up to
10 s for the pid. CLI behavior/exit codes: [host.md#cli-flags](host.md#cli-flags); wire contract:
[`host.quit`](protocol.md#host-quit).

PREINSTALL uses `--quit --restore --wait-idle 60`:

- **Interactive:** `--if-busy abort`. After exit `3`, show **Try Again / Continue / Cancel** (Try Again is the
  default; this is the Retry action). Try Again waits another 60 s; Continue runs `--quit --restore` without a wait,
  interrupting busy sessions; Cancel/closing the prompt aborts installation with the host untouched. The details
  list names the waiting sessions; the prompt itself does not show a count.
- **Interactive, exit `4`** (from any of those restore quits): the host could not save its sessions and terminals
  for restore and is still running. The same **Try Again / Continue / Cancel** prompt says so. Try Again reruns the
  same restore quit (with its idle wait, unless Continue already dropped it); Continue runs a plain `--quit`, so the
  sessions end and nothing is restored; Cancel/closing aborts installation with the host and its sessions untouched.
  The details list shows the CLI's `restore NOT saved: <error>` line.
- **Silent (`/S`) or passive (`/P`):** `--if-busy quit`; wait 60 s, then continue even if sessions remain busy.
  After exit `4`, run a plain `--quit` (the sessions end, nothing is restored) and continue.
- **Exit `2` from an old installed host:** fall back to plain `--quit`, with no capture. Other failures do not stop
  installation: the force-stop fallback still runs.

After the graceful attempt, Restart Manager force-shuts down anything still running from exactly the installed GUI
image first (so it cannot restart the host), then the installed host image, then the installed `OpenConsole.exe`
(the bundled ConPTY's console hosts exit with their host; a straggler would lock the file the install replaces). This
also catches isolated instances using those installed images; copies running from other paths are not touched.
PREINSTALL runs before the template's app-running check. PREUNINSTALL never requests a restore.

## Install, upgrade, uninstall

### Fresh install

Double-click the installer, or run
`& '<repo>\target\release\bundle\nsis\OMP Desktop_<version>_<arch>-setup.exe' /S` (add `/R` to launch afterwards;
`<arch>` is `x64` on a standard x64 toolchain). The installer is unsigned, so SmartScreen may warn first. Then do the
[config rollout](#omp-config-rollout) so terminal-started omp sessions show up and load the installed bridge.

### Upgrade (any change outside the GUI)

> **An upgrade still ends every host-owned process.** Restore-capable upgrades resume journal-backed omp sessions
> in new processes and reopen Terminal-tab shells with earlier output in scrollback, not their running commands or
> variables. An interrupted turn, background jobs, MCP processes and old Collab links do not survive. Sessions
> started in the user's own terminals keep running; their bridges reconnect to the rewritten `host.json`.

1. Preview and use [update.ps1](#updating-from-a-checkout) (it swaps the files instead of running the installer when
   the [layout is unchanged](#full-update-same-layout-swap)). Its default full-update policy waits up to 600 s and
   aborts if a host-owned omp session is still working or waiting for input. Use `-IfBusy Quit` only to deliberately
   interrupt those sessions. Direct interactive installer runs use the 60 s prompt loop; direct silent/passive runs
   continue after 60 s ([Hooks](#hooks-hooksnsh)).
2. Alternatively [build the release](#building-a-release) and install over the top:
   `& '…\OMP Desktop_<version>_<arch>-setup.exe' /S /R`. Do **not** use `Start-Process -Wait`: it also waits for the
   relaunched GUI and appears hung. For an automated wait, keep the installer process handle and call `WaitForExit`,
   as update.ps1 does.
3. Start OMP Desktop after installation (or use `/R`). The next host consumes the one-shot restore, reserves new
   PTY ids, resumes only sessions with a journal, and reopens shells; the GUI remaps selection and panel ownership
   before applying inventory. No-journal sessions are skipped rather than replaced by empty sessions. Save counts
   are capture counts, not a guarantee every session can resume. Check `logs\host.log` for the `restore:` summary
   and entry reasons ([host flow](host.md#upgrade-restore), [GUI remap](gui.md#upgrade-restore)).
4. Check the installed host stamp and the GUI/build hashes:

   ```powershell
   $repo = '<repo>'   # the checkout you built from
   $inst = Join-Path $env:LOCALAPPDATA 'OMP Desktop'
   & "$inst\omp-desktop-host.exe" --version | Out-String
   $triple = "$((rustc -vV) -match '^host: ' -replace '^host: ')".Trim()   # the sidecar's target triple
   (Get-FileHash "$inst\omp-desktop.exe").Hash -eq (Get-FileHash "$repo\target\release\omp-desktop.exe").Hash
   (Get-FileHash "$inst\omp-desktop-host.exe").Hash -eq (Get-FileHash "$repo\app\src-tauri\binaries\omp-desktop-host-$triple.exe").Hash
   ```

Raw GUI hashes can differ solely because Tauri changes its single bundle-type marker from unbundled `UNK` to NSIS
`NSS`; a GUI placed by the [Full swap](#full-update-same-layout-swap) or the GUI-only hot swap keeps `UNK`. A raw
`False` is not proof of a code difference: the [update skill inspector](#repository-local-update-skill)
accepts only that exact one-marker difference with every other byte identical; all other differences fail.

**First upgrade from a pre-feature host:** that running host cannot write a restore. The new update client can wait
for idle, but the old server ignores its restore request; a direct installer using the old exe instead hits exit `2`
and falls back to plain quit. This upgrade loses host-owned processes/scrollback with no automatic resume. Saved
conversations remain available through **Previous sessions → Resume**. Later upgrades can restore.

**Version-bump uninstall caveat:** the generated Tauri NSIS reinstall page defaults to add/reinstall for the same
version, but to **uninstall before installing** for a higher version. That old uninstaller runs *before* PREINSTALL,
uses plain quit, and (without `/UPDATE`) deletes any pending `restore\`. Selecting that path defeats restore. Choose
the option not to uninstall first for an interactive version upgrade; the script's `/S /R` skips the interactive
reinstall page. Updater mode `/UPDATE` also skips that uninstall path. This caveat is accepted, not fixed by these hooks.

**Other limits:** tray Quit, plain `--quit`, crashes and uninstall do not capture; the next startup consumes a save
before spawning, so a later startup failure loses it. A save older than 7 days is discarded. For the proposed
live-process-preserving solution see the [PTY-holder follow-up](../follow-ups-and-features/pty-holder.md).

Testing must use an absolute `OMP_DESKTOP_HOST_FILE` under `.spike-tmp\` and a test GUI suffix
([development.md](development.md#isolated-test-host)). Installing or running update.ps1 without `-WhatIf` still
replaces/stops the real installed app; **installer hooks explicitly clear test-host overrides**. Do not run an actual
installer as an isolated-host test while the user's app is live.

### Uninstall

1. **First** remove the installed bridge path from every `extensions:` array ([Rollback](#rollback), step 3).
   Uninstalling deletes `%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts`. Running omp processes keep their
   loaded copy, but every new omp process would reference a missing extension file.
2. Run the uninstaller from Settings → Apps, or `& "$env:LOCALAPPDATA\OMP Desktop\uninstall.exe"` (`/S` for silent).
   The upgrade warning applies: the pre-uninstall hook stops the host and its PTYs.

| Removed | Kept |
|---|---|
| `%LOCALAPPDATA%\OMP Desktop\` (exes, bridge, bundled ConPTY), uninstall entry, shortcuts | `%LOCALAPPDATA%\OmpDesktop\` (settings, logs, `unread.json`, browser-pane profiles, the downloaded speech model `models\`, window bounds). Removed only when "Delete the application data" is ticked; a silent uninstall keeps it. |
| HKCU Run `OmpDesktopHost`, AUMID `OmpDesktop.Host`, protocol `omp-desktop-host`, `host-state.json`, host data `restore\` | `~/.omp` configs (undo them yourself, see [Rollback](#rollback)) |
| | The GUI's WebView2 profile `%LOCALAPPDATA%\com.johntorres.ompdesktop\`. The custom hooks never touch it; whether the template's "Delete the application data" removes it is unverified. |

## GUI-only hot swap

When only GUI code changed since the installed build, replace just `omp-desktop.exe`. The host keeps its pid, so
GUI-started sessions and terminal tabs survive. The GUI is only a client of the host
([architecture.md](architecture.md#process-model)).

**Eligibility.** The baseline is the **installed host's `--version` commit**, not GUI metadata or a manually noted
shipped commit. Both installed exes must exist, the commit must be known and present in this repository, and the
installed host's dirty stamp must be **false**. These paths, listed in `scripts/host-paths.txt` (one pathspec per line,
`#` comments; the Updates tab reads the same file), must have no tracked or untracked differences between that commit
and the current working tree (not just between two commits):

```text
crates  bridge  scripts  Cargo.toml  Cargo.lock  vendor/conpty
app/src-tauri/tauri.conf.json  app/src-tauri/tauri.release.conf.json  app/src-tauri/nsis
```

`update.ps1` checks `git diff --quiet <installed-host-commit> -- <paths>` plus
`git ls-files --others --exclude-standard -- <paths>`. Cargo manifests/lockfile count because dependency changes
affect the host binary. Any host, bridge or installer change—including GUI features requiring new host methods—needs
a full update. An unknown/dirty/out-of-repo stamp conservatively selects Full. `-AllowDirty` permits a dirty checkout
but never overrides these eligibility checks.

**Procedure:** preview `pwsh -NoProfile -File scripts\update.ps1 -Mode GuiOnly -WhatIf`, then omit `-WhatIf` to build,
back up, swap and relaunch automatically ([update flow](#updating-from-a-checkout)). It stops only the installed GUI,
not tray Quit or `--quit`. Unsaved Files-tab edits are lost. The host pid is checked throughout the up-to-15-s watch; its PTYs remain owned
by the same host. Roll back by stopping that GUI, copying `.spike-tmp\gui-swap\omp-desktop.prev.exe` over the
installed GUI, and relaunching it. GUI-only updates do not refresh the installed host, bridge or installer; the
unchanged installed host stamp remains the correct baseline across any number of swaps.

The bridge has no hot-swap path. The installed `bridge\omp-desktop-bridge.ts` is replaced by a Full update (installer or swap), and each
omp process keeps the copy it loaded at startup.

## OMP config rollout

GUI-started sessions need no config change: the host passes `-e <bridge>` and its overlay files
([protocol.md](protocol.md#overlays)). For omp processes started in the user's own terminals to show up in OMP Desktop
and be controllable from it, every omp config the user runs needs two keys. The app never edits these files; make the
changes by hand (or with the `omp-config-sync` skill, if available).

Files: `~/.omp/agent/config.yml` (default profile) and `~/.omp/profiles/<name>/agent/config.yml` for each named
profile in use. `~/.omp` is `<home>\<PI_CONFIG_DIR or .omp>`. Enumerate the profiles when you edit; new profiles need
the same keys.

| Key | Value | Why |
|---|---|---|
| `extensions:` | Add the installed bridge's absolute path, `%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts` written out (for example `C:\Users\<you>\AppData\Local\OMP Desktop\bridge\omp-desktop-bridge.ts`). Keep the rest of the array. | Every omp process loads the bridge, which gives the host its controls and events ([bridge.md](bridge.md#registration-in-omp-config)). Without it a listed session shows "no bridge". |
| `collab.autoStart` | `control` | omp publishes a session to the Collab registry only when `collab.autoStart` is set, so without it a terminal-started session is invisible ([architecture.md](architecture.md#session-discovery)). The GUI joins sessions as a Collab guest using the host's link ([protocol.md](protocol.md#collab-usage)), and a guest can steer only when the room grants control; `view` lists the session read-only. |

```yaml
extensions:
  - C:\Users\<you>\AppData\Local\OMP Desktop\bridge\omp-desktop-bridge.ts
  # …the profile's other extensions, unchanged
collab:
  autoStart: control
```

Notes:
- Back up each file before editing, make minimal edits per profile, and never copy config files wholesale between
  profiles: they differ.
- The changes take effect for omp processes started afterwards. Running processes keep the config and extensions they
  loaded at startup.
- When the installed host spawns a session, it passes `-e <installed bridge>`, the same absolute path as the config
  entry, so the bridge loads once ([bridge.md](bridge.md#registration-in-omp-config)).
- The host raises desktop toasts itself ([host.md](host.md#toasts)), so a separate notification extension is not
  needed for them.
- Under `autoStart: control` the room's own Collab link grants prompting and tool execution. An extension that posts
  session links anywhere (for example chat notifications) must post only a **view-only** link, never the room link.
- Check the current state (this prints only these keys):

  ```powershell
  $omp = Join-Path $HOME ($env:PI_CONFIG_DIR ? $env:PI_CONFIG_DIR : '.omp')
  Select-String -Path "$omp\agent\config.yml", "$omp\profiles\*\agent\config.yml" -Pattern 'omp-desktop-bridge|autoStart'
  ```

## Rollback

| Level | How |
|---|---|
| 1. GUI only | Copy `.spike-tmp\gui-swap\omp-desktop.prev.exe` back over `%LOCALAPPDATA%\OMP Desktop\omp-desktop.exe` ([GUI-only hot swap](#gui-only-hot-swap) step 3, reversed). |
| 1b. Last Full swap | With OMP Desktop stopped, copy the files under `.spike-tmp\full-swap\prev\` (relative paths kept) back into `%LOCALAPPDATA%\OMP Desktop\` ([Full update: same-layout swap](#full-update-same-layout-swap)). Only the last swap's files are kept. |
| 2. App version | Build the older commit in a separate worktree under the main checkout's `.worktrees\` (`git worktree add '<main checkout>\.worktrees\rollback-<commit>' <commit>`, then `scripts\build-release.ps1` there; see [development.md](development.md#worktrees)) and install its installer with `/S`. The [upgrade warning](#upgrade-any-change-outside-the-gui) applies. Old installers are not kept: every build overwrites `target\release\bundle\nsis\OMP Desktop_<version>_<arch>-setup.exe` in its checkout. |
| 3. Config rollout | Make the inverse edits in **each** `config.yml` you changed: (a) remove the `…\OMP Desktop\bridge\omp-desktop-bridge.ts` entry from `extensions:` (and re-add any extension you removed for it); (b) set `collab.autoStart` back to its previous value, or delete the key (or the `collab:` block) if you added it. Restore your backups wholesale only if the configs have not changed since; otherwise edit. |
| 4. Full removal | Step 3, then [Uninstall](#uninstall). Tick "Delete the application data" to remove `%LOCALAPPDATA%\OmpDesktop`. |

## Troubleshooting

Logs are in `%LOCALAPPDATA%\OmpDesktop\logs\host.log` (rotated to `host.log.1` at startup once it passes 5 MB) and
`logs\activation.log` (toast clicks). Set `OMP_DESKTOP_LOG` (EnvFilter syntax, for example `debug`) before the host
starts. More in [host.md](host.md#logging).

| Symptom | Cause | Fix |
|---|---|---|
| GUI: "OMP Desktop host did not start within 5 s (…)" | The host failed early, or the 5 s launch window was too short | Read `logs\host.log`. To see stderr, run `"%LOCALAPPDATA%\OMP Desktop\omp-desktop-host.exe" --headless` from a console (this is the real host). |
| GUI: "omp-desktop-host.exe not found (looked in: …)" | Broken install, or the dev host was not built | Reinstall, or `cargo build -p omp-desktop-host`. |
| GUI: "Test host is not running (…)" | `OMP_DESKTOP_HOST_FILE` is set in the GUI's environment; a GUI with an override never launches a host | Start the test host, or clear the variable. |
| Host exits immediately with code 2: "OMP_DESKTOP_HOST_FILE must be an absolute path …" | Unquoted path in a bash shell (for example Git Bash), which eats the backslashes | Quote the path, or set it in a PowerShell `.ps1`. |
| Host exe fails with `0xC0000139` | The host was built together with the GUI without its Common-Controls v6 manifest (`crates/omp-desktop-host/build.rs`) | Restore the manifest and rebuild ([Build quirks](development.md#build-quirks)). |
| `Start-Process … /S /R -Wait` never returns | `-Wait` also waits for the relaunched GUI | The install has finished. Check processes and hashes instead ([Upgrade](#upgrade-any-change-outside-the-gui) step 4). |
| Installer reports `--quit` failure ("accepted quit but is still running") | The host hung during shutdown | The hook goes on to force-stop it via Restart Manager. Check `logs\host.log`. |
| `update.ps1` exits `4`, or the installer says OMP Desktop could not save its sessions for restore | The running host could not write `%LOCALAPPDATA%\OmpDesktop\restore\` (for example a full disk or a file locked by another program). It kept running with its sessions | Read the `restore NOT saved:` line and `restore: save failed` in `logs\host.log`, fix the cause and retry. To install anyway, choose Continue at the installer prompt: the sessions end and are not restored. |
| `update.ps1`: `the file swap failed: replacing <file> failed: …` or `staging <file> failed: …` (Full swap) | Another program held an install-dir file open (replacing), or the disk was full (staging) | Already rolled back: the message says `rolled back` (or lists what it could not restore), and the previous installed GUI was started so it restores the sessions. Close the holder and re-run, or re-run with `-UseInstaller`. |
| A terminal-started session has no host controls (header shows "no bridge") | That omp process did not load the bridge: it started before the rollout, its profile's `extensions:` lacks the entry, or the installed bridge file is missing | Check the [config rollout](#omp-config-rollout) state, then restart that omp session. |
| A row shows the eye icon ("View only", `access: "view"`) | The session's Collab room grants only view, typically because its profile has `collab.autoStart: view` or it started before the rollout | Fix the profile's `collab.autoStart` ([config rollout](#omp-config-rollout)), then restart the session. |
| Toast clicks do nothing or open a dev build | A host started from a dev build without `OMP_DESKTOP_HOST_FILE` (for example by a dev GUI) is a real host and re-pointed the `omp-desktop-host:` protocol / AUMID to its own exe. Test hosts (`OMP_DESKTOP_HOST_FILE` set) never register. | Restart the real host (tray Quit, then start OMP Desktop). It re-registers on every start. |
| Not starting at login after a reinstall | The tray toggle was turned off, or the Run value was removed by an uninstall | Tray → "Start at login". A first run after uninstall re-registers it, because uninstall deletes `host-state.json`. |
| `host.json` left behind after a crash | Only a clean shutdown removes it | Harmless. The GUI checks that the pid is alive and the port is open, `--quit` treats a refused connection as "no host", and the bridge's pipe connect fails and it retries. The next host overwrites the file. |
| `npm run tauri dev` just focuses the installed app | Single-instance forwarding | Set `OMP_DESKTOP_INSTANCE` ([development.md](development.md#running-dev)). |
