# Release and install

How OMP Desktop is built into a per-user NSIS installer, what the installer puts on disk and in the registry, how to
install, upgrade (by installer or same-layout file swap), hot-swap only the GUI, and uninstall safely, how to configure
`~/.omp` for it and how to undo that,
and how to troubleshoot an installed copy. Developer loops and test tools are in
[development.md](development.md).

**Source of truth**
- `scripts/build-release.ps1`, `scripts/sherpa-onnx-libs.ps1`, `scripts/update.ps1`, `scripts/update-plan.ps1`, `scripts/prepare-update.ps1`, `scripts/install-swap.ps1`, `scripts/app-deps.ps1`, `scripts/host-paths.txt`, `scripts/gui-rust-paths.txt`, `scripts/package-web-bundle.mjs`, `scripts/self-update.ps1`, `scripts/make-icons.ps1`
- `.github/workflows/release.yml`
- `.omp/skills/omp-desktop-update/SKILL.md`, its `scripts/{run.ps1,inspect.mjs}`, `app/scripts/win-probe.ps1`
- `app/src-tauri/tauri.conf.json`, `app/src-tauri/tauri.release.conf.json`, `app/src-tauri/nsis/hooks.nsh`, `app/src-tauri/build.rs`, `app/src-tauri/Cargo.toml` (statically linked `sherpa-onnx`), `vendor/conpty/`, `Cargo.toml` (`[profile.release]`, `[profile.release.build-override]`), the shipped bridge package `bridge/{omp-desktop-bridge.ts,package.json,skills/}`
- `crates/omp-desktop-host/build.rs`, `crates/omp-desktop-host/src/{main.rs,config.rs,activation.rs,apply.rs,restore.rs,integration.rs,tray.rs,hub.rs,update_gate.rs}`
- `app/src-tauri/src/host_bootstrap.rs` (`resolve_endpoint`, `locate_host_exe`, `spawn_detached`), `app/src-tauri/src/{updates.rs,release_updates.rs,web_assets.rs}` (Settings → Updates and verified external web bundles)
- The user's omp configs (read, never written by the app): `~/.omp/agent/config.yml`, `~/.omp/profiles/*/agent/config.yml`

Last verified against commit `547eeb9` (static CRT linkage, bundled third-party licenses, public updater fallback/timeout, and `release.yml` asset normalization; other sections as of `18a58c1`).

## Building a release

Prerequisites: the toolchain in [development.md](development.md#prerequisites) (Node 24+, Rust 1.90+ MSVC with the
Visual Studio C++ Build Tools and Windows SDK, PowerShell 7.2+, Git), and network access on the first installer build,
when the Tauri CLI downloads NSIS from GitHub into `%LOCALAPPDATA%\tauri\NSIS`, and on the first build in a checkout
(and after `cargo clean`), when `scripts/sherpa-onnx-libs.ps1` (run by `build-release.ps1` after the app dependencies)
downloads the pinned sherpa-onnx static libraries (118 MB, SHA-256 checked) into `target\sherpa-onnx\`; a linked
worktree such as the update stage worktree hard-links the main working tree's verified copy instead
([build quirks](development.md#build-quirks)).

```powershell
cd '<repo>'
pwsh -NoProfile -File scripts\build-release.ps1            # installer
pwsh -NoProfile -File scripts\build-release.ps1 -NoBundle  # the installer's payload, no installer (update.ps1's Full swap)
pwsh -NoProfile -File scripts\build-release.ps1 -GuiOnly   # only target\release\omp-desktop.exe (update.ps1's GuiOnly)
pwsh -NoProfile -File scripts\build-release.ps1 -WebOnly   # only app\dist (tsc + vite build; no cargo or sherpa-onnx)
```

| Step | What `build-release.ps1` does |
|---|---|
| 0 | Puts `%CARGO_HOME%\bin` (default `%USERPROFILE%\.cargo\bin`) on `PATH` if `cargo` is missing, and stops with `rustc not found (install Rust via rustup …)` if `rustc` still is (or `node not found` without Node). Full only: reads the target triple from `rustc -vV`, derives the installer's arch token from it (`x86_64-*` → `x64`, `aarch64-*` → `arm64`, `i686-*` → `x86`; any other triple stops the script), and reads the version from `tauri.conf.json`. |
| 1 | Clears stale stamp env vars, then reads Git HEAD and working-tree status (untracked included) into `OMP_DESKTOP_BUILD_COMMIT` / `OMP_DESKTOP_BUILD_DIRTY` (`1`/`0`) and prints them; every cargo build below, host and GUI, inherits them ([GUI build stamp](#gui-build-stamp)). If Git fails the env vars stay unset and both `build.rs` files fall back to Git or unknown. Sets `CARGO_INCREMENTAL=1` for those builds ([release profile](#release-profile-and-build-times)). Then, in `app/`, `npm ci --prefer-offline --no-audit --no-fund` unless `node_modules` is current: `node_modules\.bin\tauri.cmd` exists and `node_modules\.omp-lock.sha256` holds the SHA-256 of `app\package-lock.json`, which `scripts/app-deps.ps1` writes after each `npm ci`; a pull that changes the lock therefore reinstalls instead of building against stale packages. Then `scripts/sherpa-onnx-libs.ps1` makes sure the pinned, SHA-256-verified sherpa-onnx static libraries the GUI links are in `target\sherpa-onnx\` (a marker check once they are; [build quirks](development.md#build-quirks)). |
| 2 | Starts the frontend build in the background, as two concurrent processes in `app/` with captured output: `node node_modules/typescript/bin/tsc` (typecheck only; `tsconfig.json` has `noEmit`) and `node node_modules/vite/bin/vite.js build` (→ `app/dist`). Together they are `npm run build` (`tsc && vite build`), the base config's `beforeBuildCommand`. |
| 3 | Meanwhile, from the repo root with `TAURI_CONFIG` cleared, the first of two cargo calls, which both start with `cargo build --release --locked -p omp-desktop-host -p omp-desktop --features tauri/custom-protocol` (both packages and the same features, so cargo resolves one feature set for every call and mode and the second call, and a later build in the other mode, find the GUI lib and dependencies fresh): GuiOnly adds `--lib` (the GUI lib, which does not embed `app/dist` because `main.rs` expands `generate_context!`); Full adds `--bin omp-desktop-host --lib` (also `target\release\omp-desktop-host.exe`). Full then copies the host to `app\src-tauri\binaries\omp-desktop-host-<triple>.exe` (gitignored), the Tauri sidecar name, checks that `vendor\conpty\{conpty.dll,OpenConsole.exe,LICENSE}` exist (stops otherwise) and prints a yellow note when the arch is not `x64` (the vendored ConPTY is x64 only, so such a host falls back to the inbox conhost). |
| 4 | Waits for vite and prints its output (`[vite] …`); a failed vite stops the script. Then the second cargo call, the same command with `--bin omp-desktop`, builds `target\release\omp-desktop.exe` with `app/dist` embedded (tauri-codegen in `generate_context!`). For the GUI that is the cargo call `tauri build --no-bundle` makes for this app (`--bins --features tauri/custom-protocol --release`); calling cargo directly skips the Tauri CLI's npm start, config and metadata discovery and its npm package version check (about 3.5 s), and its `beforeBuildCommand` (the frontend is built already). |
| 5 | Full only, skipped with `-NoBundle`: `npm run tauri -- bundle --bundles nsis --config src-tauri/tauri.release.conf.json` packages the exe from step 4, the staged sidecar and the release resources into the installer without compiling. |
| 6 | Waits for tsc and prints its output (`[tsc] …`); type errors fail the script (after the exe, and for an installer build the installer, were already written). Whenever the script fails it kills a tsc/vite process it started that is still running. |
| 7 | Full: checks `target\release\bundle\nsis\OMP Desktop_<version>_<arch>-setup.exe` exists and prints its path, size, SHA256, and the silent-install hint. `-NoBundle`: prints the GUI exe, host exe and staged sidecar paths (no installer, no hash). `-GuiOnly`: checks `target\release\omp-desktop.exe` exists and prints its path. |

Stage boundaries print as `[+<seconds since the script started>s] <stage>` (for example
`[+5.6s] pre-dist cargo build done`, `[+5.8s] vite done in 4.31 s (exit 0)`), so a log shows where the time went.
Both modes compile the GUI with the same environment, in particular no `TAURI_CONFIG` (the variable the Tauri CLI
fills from `--config` overlays): `tauri-build` reruns the GUI's build script (and cargo recompiles the GUI crate)
whenever it changes, which used to cost an extra GUI rebuild each time a Full build followed a GuiOnly one or the
other way round.

Without the Tauri CLI, nothing rewrites `app/src-tauri/Cargo.toml`'s `tauri` / `tauri-build` features to match
`tauri.conf.json`. `tauri-build`'s build script still checks them and fails the build on a mismatch, except for
`tray-icon`, which it ignores: a config that adds a tray icon needs that feature added to `Cargo.toml` by hand. The
Tauri CLI's npm/crate version check (plugin major.minor pairs) runs only in `npm run tauri dev` / `build`.

`tauri.release.conf.json` is merged **only** into the bundle step (step 5); the GUI compile never sees it (the Full
swap reads it to derive the same payload, see [Full update: same-layout swap](#full-update-same-layout-swap)). It adds:
- `bundle.externalBin: ["binaries/omp-desktop-host", "binaries/omp-pty-holder-v1"]`, installed as `$INSTDIR\omp-desktop-host.exe` and `$INSTDIR\omp-pty-holder-v1.exe`;
- `bundle.resources`: the bridge package from `bridge/` (`omp-desktop-bridge.ts`, `package.json`,
  `skills/omp-desktop-models/SKILL.md`, `skills/omp-desktop-session-links/SKILL.md` and
  `skills/omp-desktop-automations/SKILL.md`, each → the same path under `bridge/`; one entry per file, see
  [bridge.md](bridge.md#model-visibility-tool-and-skill)), and the
  [bundled ConPTY](host.md#bundled-conpty) from `vendor/conpty/`: `conpty.dll` → `conpty.dll`, `OpenConsole.exe` →
  `OpenConsole.exe`, `LICENSE` → `conpty-LICENSE.txt`, all in `$INSTDIR` next to the host exe; and the bundled Inter
  font's SIL OFL notice, `app/src/assets/fonts/LICENSE.txt` → `Inter-LICENSE.txt` (the font itself is embedded in the
  GUI's frontend assets), plus the `oh-my-pi` (`oh-my-pi-LICENSE.txt`), `sherpa-onnx` (`sherpa-onnx-LICENSE.txt`), and
  ONNX Runtime (`onnxruntime-LICENSE.txt`) notices;
- `bundle.windows.nsis.compression: "none"`: the installer is only ever run on this machine, and the default LZMA made
  the bundle step about 5 times slower (see [Release profile and build times](#release-profile-and-build-times)).

In the base config, `tauri dev` and debug builds would copy the staged host over `target\debug\omp-desktop-host.exe`
and place a bridge snapshot next to it, shadowing the dev layout. Dev builds get the ConPTY files from `omp-pty`'s
`build.rs` instead ([development.md](development.md#bundled-conpty-in-dev-builds)).

Other release facts:
- Release profile (`Cargo.toml`): `lto = "off"`, `codegen-units = 256`, `strip = true`, build scripts and proc macros
  at `opt-level = 3`, built incrementally ([Release profile and build times](#release-profile-and-build-times)).
  `.cargo/config.toml` links `x86_64-pc-windows-msvc` with `-C target-feature=+crt-static` so the shipped executables do
  not require the Visual C++ Redistributable (`VCRUNTIME140.dll`). Both exes use `windows_subsystem = "windows"` in
  release (no console).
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
  default opt-level 0. The GUI build runs them on every build (`generate_context!`, where tauri-codegen
  brotli-compresses and hashes `app/dist`, plus the derive and command macros) and took 1.4 s longer unoptimized (lib
  6.3 s → 4.9 s; the host crates did not change measurably). Building tauri without its `compression` feature
  (uncompressed embedded assets) did not shorten the GUI exe step measurably and made the exe 40 → 58 MB, so it stays.
- `generate_context!()` lives in the GUI's exe crate (`main.rs`), not the lib: the lib, which no longer depends on
  `app/dist`, compiles while `vite build` runs, and a frontend-only change recompiles only the small exe crate.
- Linking with `rust-lld.exe` (`.cargo/config.toml`) instead of MSVC `link.exe`: the release GUI link takes about 3.3 s
  instead of 8.8 s ([build quirks](development.md#build-quirks)).
- `app/` typechecks with TypeScript 7 (the native compiler): `tsc` takes about 1.5–2 s instead of 10–14 s.
- One cargo feature set for the host and the GUI in every cargo call of `build-release.ps1`, so the second call and a
  build in the other mode find the shared dependencies fresh.
- NSIS `compression: "none"` (release overlay). Bundle step (`tauri bundle`, warm) measured on the dev machine: none
  2.5 s / 23.7 MB installer, zlib 6.3 s / 10.5 MB, the default LZMA 13.4 s / 8.4 MB.
- The frontend (`tsc`, `vite build`) runs concurrently with the host build instead of inside `tauri build`, and the
  GUI is compiled by cargo directly instead of through the Tauri CLI.

Measured on the dev machine (16 logical CPUs, the user's sessions running alongside), warm builds after touching one
host `.rs`, one GUI `.rs` and one frontend `.ts` file (each run also recompiles the GUI crate for the build stamp),
3 runs each:
- Full with `-NoBundle` (the stage build of a Full update): 17.0–20.6 s, median 19.8 s (host + GUI lib cargo 8.7–9.7 s
  while vite takes 7–8.6 s, then the GUI exe crate and its link 8–10 s; tsc 1.4–1.9 s in parallel). Before the changes
  above: 31–42 s (host cargo 12.6 s, vite 9 s, GUI cargo 19–23 s, tsc 14 s).
- `-GuiOnly`: 15.8–22.8 s, median 15.9 s (GUI lib cargo 8.2–10.4 s alongside vite, then the exe crate 7.5–12 s).
- Full with the installer (update.ps1's installer variant): about 22.6 s in one run made before the
  `build-override` setting (bundle step 4.2 s; makensis took 3.0 s of it that run).
- Cold: after a Rust toolchain update or a change to the release profile, cargo rebuilds every dependency once:
  about 6 minutes (366 s for the first build after the `build-override` change).
- The first build in a checkout (and after `cargo clean`) also downloads, verifies and unpacks the sherpa-onnx static
  libraries (118 MB download, about 1 GB unpacked; about 27 s measured on the dev machine); later runs of
  `scripts/sherpa-onnx-libs.ps1` only check its `.verified` marker. Linking them adds to every GUI link; not measured
  separately.

The pipeline before the 2026-10 update work took 297 s (Full) and 226 s (GuiOnly). Occasional runs take far longer when cargo,
vite and the Tauri CLI stall for 20–30 s before doing any work (cause not identified; seen with both pipelines). Since
the build moved into the background prepare ([Updating from a checkout](#updating-from-a-checkout)), build time only
decides how soon after a new commit an update is ready, not how long applying it takes.

## Updating from a checkout

An update has two halves: **prepare** (plan against the installed app, build, write a stage directory; nothing stops)
and **apply** (the stage's applier, `omp-desktop-host --apply-update`, stops, swaps or installs, starts the new
version and waits until it is ready). Settings → Updates prepares in the background and applies on click
([prepare and apply](#prepare-and-apply-stage), [self-update](#self-update-from-the-gui)); `scripts/update.ps1`
(PowerShell 7.2+) does both in one run from this checkout. Both choose a GUI-only hot swap when eligible, otherwise a
Full update, which replaces the installed files directly when the installer would write nothing else
([same-layout swap](#full-update-same-layout-swap)) and runs the installer otherwise. **A real run targets the real
installed app**, not a test host. Use the read-only preview first:

```powershell
pwsh -NoProfile -File scripts\update.ps1 -WhatIf
pwsh -NoProfile -File scripts\update.ps1
# Explicit full update, interrupt busy sessions only if you mean to:
pwsh -NoProfile -File scripts\update.ps1 -Mode Full -IfBusy Quit
```

| Option | Meaning |
|---|---|
| `-Mode Auto\|GuiOnly\|Full` | Default `Auto`: eligible → GuiOnly, else Full. Explicit GuiOnly refuses an ineligible baseline; Full always restarts host and GUI (restore quit) and replaces the payload by [same-layout swap](#full-update-same-layout-swap) when eligible (staged files byte-identical to the installed ones are skipped, so the host exe may stay untouched), else by the installer |
| `-IdleTimeoutSec N` | Full update's idle wait, `0..86400`, default `600` seconds (the applier's `--wait-idle`). `0` skips the wait (with `-IfBusy Abort`, one busy check remains) |
| `-IfBusy Abort\|Quit` | Default Abort: sessions still busy when the wait ends (with `0`: at that one check) exit `3`, leaving the host running. Quit interrupts them and proceeds |
| `-AllowDirty` | Required to build from uncommitted/untracked changes. A full build gets a dirty stamp, which makes the next Auto update Full again, by installer (no [same-layout swap](#full-update-same-layout-swap)) |
| `-UseInstaller` | Full: run the NSIS installer even when the same-layout swap is eligible |
| `-WhatIf` | Print HEAD, installed baseline, chosen mode/reason, eligibility diff, the stage contents and the applier command; build/stage/stop/install nothing. A dirty tree without AllowDirty is still previewed, then exits `1` |
| `-Confirm` | Standard ShouldProcess confirmation for the build and for the stage + apply step |
| `-InstallDir <abs dir>` | TEST ONLY: update this fake install instead of the installed app. Needs `OMP_DESKTOP_HOST_FILE` naming a test host file (absolute, not the real one) and `OMP_DESKTOP_INSTANCE`; the data dir is then the test host file's directory, the variable stays set for the build and the applier, the HKCU uninstall entry is not required for a swap, and the applier gets `--install-dir`. Full via the installer and `-UseInstaller` are refused (the installer installs the real app). Recipe: [development.md](development.md#update-end-to-end) |
| `-HostArg <arg>[,…]` | TEST ONLY, needs `-InstallDir`: each value goes to the applier as `--host-arg`, appended to the command line of the host a Full apply starts (`'--test-only-own', '--test-spawn-dir', '<abs dir>'`) |

Flow:

1. Refuse `OMP_DESKTOP_INSTANCE` and any `OMP_DESKTOP_HOST_FILE` other than the real
   `%LOCALAPPDATA%\OmpDesktop\host.json` (TEST ONLY `-InstallDir`: require both, see the table). A matching real-file
   override (inherited by host-spawned omp) is cleared for child processes and restored in `finally`. Refuse a dirty
   checkout without `-AllowDirty` (except the preview behavior above).
2. Plan (`scripts/update-plan.ps1` `Get-UpdatePlan`, shared with `prepare-update.ps1`): find InstallLocation in the
   HKCU uninstall entry, falling back to `%LOCALAPPDATA%\OMP Desktop`. Run the installed host's read-only
   `--version`, then use [hot-swap eligibility](#gui-only-hot-swap) to select the mode. An unknown, missing, dirty or
   out-of-repo baseline requires Full; `-Mode GuiOnly` exits `1` instead. For Full it then picks `swap` or
   `installer` ([eligibility](#full-update-same-layout-swap)) and prints the reason (`full via:`); it derives the
   sidecar's triple and the installer's `<arch>` token from `rustc -vV` (found on `PATH`, else in
   `%CARGO_HOME%\bin`).
3. Build **before stopping anything**, with the current PowerShell: `scripts\build-release.ps1 -GuiOnly` (GuiOnly),
   `-NoBundle` (Full via swap) or no switch (Full via installer) ([Building a release](#building-a-release)). Build
   failure leaves the running app untouched.
4. Stage: `Write-UpdateStage` writes `%LOCALAPPDATA%\OmpDesktop\updates\stage\` from the build outputs
   ([layout](#prepare-and-apply-stage)) with no checkout to fast-forward, replacing a stage the GUI prepared. It is
   refused while an apply runs ([`apply.lock`](protocol.md#apply-lock)).
5. Apply: runs `<stage>\applier\omp-desktop-host.exe --apply-update <stage> --wait-idle <N> --if-busy <abort|quit>
   --expect-commit <HEAD> --expect-mode <GuiOnly|Full>` (TEST ONLY: plus `--install-dir` and `--host-arg`s) piped, so
   its lines stream and the script waits for it
   ([what it does](#prepare-and-apply-stage)). The `--expect-*` flags make the applier refuse (exit `5`) a stage that
   is not this run's, for example one the GUI's prepare wrote after it. Its exit code
   becomes the script's: `0`, `1`, `3` and `4` pass through; `5` (stage invalid or stale) and `6` (another apply holds
   `apply.lock`) and `2` become `1` with a message.

The script prints `[+<seconds since start>s] <stage>` lines (`preflight done`, `build`, `built`, `stage`, `apply`,
`done`), `build-release.ps1` its own ([Building a release](#building-a-release)), and the applier its own
`[+N.NNs] <stage>` lines (seconds since the applier started), indented.

Exit codes: `0` completed/previewed; `1` error/refusal/ineligible GuiOnly/applier failure (rolled back when
possible; `updates\status.json` says `rolledBack`); `3` busy-abort; `4` the running host could not save its
sessions. After `3` and `4` the running app is untouched and nothing is installed. Restore is recovery, not
live-process preservation; see [Upgrade](#upgrade-any-change-outside-the-gui). Protocol/file details:
[`host.quit`](protocol.md#host-quit), [`host.restore`](protocol.md#host-restore),
[restore manifest](protocol.md#restore-manifest), [`full-update.lock`](protocol.md#full-update-lock).

### Prepare and apply (stage)

Everything lives in `<dataDir>\updates\` (`dataDir` = the directory of the host file, `%LOCALAPPDATA%\OmpDesktop`;
formats in [protocol.md](protocol.md)):

| Path | Written by | Contents |
|---|---|---|
| `stage\` | `prepare-update.ps1`, `update.ps1` (`Write-UpdateStage`) | `manifest.json` ([stage manifest](protocol.md#update-stage-manifest)), `files\<dest>`, `applier\omp-desktop-host.exe`, and for via=installer `installer\<setup>.exe` |
| `prepare.json`, `prepare-<yyyyMMdd-HHmmss>.log` | `prepare-update.ps1` | [prepare status](protocol.md#update-prepare-status); the build output (newest 5 logs kept) |
| `status.json`, `apply-<yyyyMMdd-HHmmss>.log` | the applier | [apply status](protocol.md#update-status) with timings (`readyMs`) and `rolledBack`; its `[+N.NNs]` lines (newest 5 logs kept) |
| `apply.lock` | the applier | held while an apply runs: one apply at a time, and no stage replacement meanwhile ([format](protocol.md#apply-lock)) |
| `prev\<dest>` | the applier | the installed files the last apply replaced, cleared when the next apply pre-stages ([`prev\`](protocol.md#update-prev)) |

**Stage.** `Write-UpdateStage` (`scripts/update-plan.ps1`) copies into `stage.tmp-<pid>\`: `files\omp-desktop.exe`
(GuiOnly), the [payload](#full-update-same-layout-swap) files (Full via swap) or nothing (via installer, whose
installer goes to `installer\`); `applier\omp-desktop-host.exe` = the newly built host (Full) or a copy of the
installed host (GuiOnly: its code equals this commit's host code, which GuiOnly requires unchanged). It records each
file's size and SHA-256, the commit and dirty state, mode and via, the install dir, the installed host's stamp as
`baseline` with the SHA-256 of the installed `omp-desktop-host.exe` (both taken when planning, before the build; a
different installed host by the time the stage is written fails with "the installed app changed during the build;
re-run"), and the checkout to fast-forward. An installer stage has no `files\`. Then, holding
`apply.lock` exclusively for the rename only (refused when an applier holds it), it renames the old `stage\` aside,
renames the new one into place and deletes the old one. Leftover `stage.tmp-*`/`stage.old-*` dirs of ended
processes are deleted first.

**Warm-up.** Last, it runs each staged exe once with `--version` and waits for it (10 s at most, then kills it):
`applier\omp-desktop-host.exe`, `files\omp-desktop-host.exe` and `files\omp-desktop.exe` when staged, and logs each
duration. Microsoft Defender scans an exe on its **first execution** and caches the verdict for that file; measured,
the scan took 3.8 s inside `CreateProcess` for the 39 MB GUI and 1.5–2.4 s for the host. A rename keeps the cached
verdict and a copy loses it, so the exes are executed once here, at their final stage paths, and the applier then moves
(renames) them into the install dir: the scan happens during prepare instead of between the user's click and the new
version being up. The host and the GUI both print their `--version` and exit at once. A failed or timed-out
warm-up is a warning (`update.ps1` output, the prepare log), never a stage failure.

**Prepare** (`scripts/prepare-update.ps1`, run by the GUI from its stage worktree at the target commit, detached and
hidden at below-normal priority; it uses its own checkout's scripts and build outputs):

```powershell
pwsh -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <stage worktree>\scripts\prepare-update.ps1 -Checkout <main working tree>
```

1. Writes `prepare.json` `preparing` (pid, start time, log file) and starts `prepare-<timestamp>.log`.
2. Refuses (status `failed`) a dirty checkout and a test `OMP_DESKTOP_HOST_FILE`. TEST ONLY `-InstallDir <abs dir>`
   is accepted only with a test host file; it plans against that dir instead of the installed app, accepts a dirty
   tree (stamped dirty) and skips the HKCU uninstall-entry check of the swap. `-StatusFile` overrides
   `<dataDir>\updates\prepare.json`.
3. Plans like `update.ps1 -Mode Auto` and records mode and via.
4. Runs `build-release.ps1` (`-GuiOnly`, `-NoBundle`, or none for the installer) with all output in the log, and
   records `buildSeconds`.
5. Writes the stage with `checkout` = `-Checkout`, then `ready`; any failure writes `failed` with the message. Exit
   `0` ready, `1` failed.

It never stops, starts or replaces anything of the installed app, and never fetches or moves the stage worktree.

**Apply** (`<stage>\applier\omp-desktop-host.exe --apply-update <stage> --expect-commit <40 hex> --expect-mode
GuiOnly|Full [--wait-idle <sec>] [--if-busy abort|quit]`, the expect flags required: the update the user confirmed;
run detached by the GUI or synchronously by `update.ps1`; behavior and flags in [host.md](host.md#apply-update)):

1. Takes `apply.lock`, writes `status.json` `running`, opens `apply-<timestamp>.log`.
2. Validates the stage: manifest version, its commit and mode against `--expect-commit`/`--expect-mode`, every swap
   file's size and SHA-256, the install dir, and the installed host exe's SHA-256 against `baseline.hostExeSha256`: a
   stage prepared before the installed `omp-desktop-host.exe` changed is **stale** (exit `5`, nothing changed; a
   replaced GUI alone does not make it stale).
3. Before any downtime, clears `prev\` and moves (renames, keeping the warm-up's cached scan) each `files\<dest>` next
   to its target as `<dest>.update-new`; a file identical to the installed one is skipped.
4. Stops. GuiOnly: terminates the processes whose image is `<install dir>\omp-desktop.exe` (the host keeps its pid and
   sessions), after linking its backup (step 5). Full: holds [`full-update.lock`](protocol.md#full-update-lock) (from
   before the quit until the new host is up), restore-quits the running host in-process (`--wait-idle`/`--if-busy`:
   exit `3` busy, `4` restore not saved, nothing changed), waits up to 5 s for the GUI and host from the install dir
   to exit, then terminates them.
5. Swaps: per file, `prev\<dest>` becomes a hard link to the installed `<dest>` (a copy across volumes), then
   `<dest>.update-new` is renamed over `<dest>` (a file a running process still maps is first renamed aside to
   `prev\<dest>.in-use`). The installed executables are never renamed: that took up to 8 s in measurements (antivirus
   inspection), the link and the replace usually 1–3 ms (the replace can still intermittently wait seconds: [known bug
   17](../follow-ups-and-features/known-bugs.md)). Any failure undoes every swapped file, deletes the `.update-new`
   files, restarts what was stopped before and exits `1`. Via installer: runs `installer\<setup>.exe /S` and waits for
   it; nonzero exits `1`.
6. Starts the new version detached: Full the host (`--background`) and the GUI at once, GuiOnly the GUI; the GUI only
   once the old GUI's WebView2 processes have exited (up to 2 s, then they are terminated;
   [host.md](host.md#apply-update) step 6).
7. Waits (60 s at most) until it is **ready**: Full, a new host pid serves `host.info`; both, the new GUI's frontend
   connected to the host (`host.info.guiConnects` past its value before the start) and its main window is visible and
   responding. That moment is `timings.readyMs`. Not ready: rolls back from `prev\` and starts the previous GUI (Full:
   it consumes the restore), exit `1`. GuiOnly then watches 5 s more and rolls back when the new GUI exits.
8. Renames the stage's `manifest.json` to `applied.json` and writes `succeeded` with timings: the stage is consumed,
   and a stage without `manifest.json` is never ready to apply (the GUI and `update.ps1` only use `manifest.json`). The
   rename is best effort: a failure is only logged, the apply still succeeds and the stage keeps its `manifest.json`.
   Then it fast-forwards `checkout` to the staged commit (`git merge --ff-only`) when it is on `main`, clean and
   behind; a failed fast-forward is logged and does not fail the apply.

Applier exit codes: `0` ready; `1` error (rolled back when possible); `2` usage or refused TEST ONLY flag; `3` busy
(abort); `4` restore not saved (host left running); `5` stage invalid or stale (nothing changed); `6` another apply
holds `apply.lock`.

Only the apply step stops anything, so sessions started while a GUI-triggered prepare builds are ordinary host-owned
sessions (saved and restored by a Full apply like the others).

### Full update: same-layout swap

The installer run on a same-version update only rewrites the payload: `.onInit` does no version migration, the
reinstall page (and with it any uninstall of the previous install) is skipped in silent mode, and the uninstaller,
registry values and shortcuts it rewrites are identical. So when the packaging is unchanged, the applier replaces the
payload files itself and skips the installer process (its Defender scan, CRC check, Restart Manager sessions,
uninstaller/registry/shortcut rewrites).

**Payload** (`scripts/install-swap.ps1` `Get-ReleasePayload`, derived from the configs at plan time, in the
installer's order): `<mainBinaryName>.exe` from `target\release\` (`tauri.conf.json`); each `bundle.resources` entry of
`tauri.release.conf.json` (source relative to `app\src-tauri`, destination relative to the install dir); each
`bundle.externalBin` `<path>` as `<basename>.exe` from `app\src-tauri\<path>-<rustc host triple>.exe`. Today that is
`omp-desktop.exe`, `bridge\omp-desktop-bridge.ts`, `bridge\package.json`, `bridge\skills\omp-desktop-models\SKILL.md`,
`bridge\skills\omp-desktop-session-links\SKILL.md`, `bridge\skills\omp-desktop-automations\SKILL.md`, `conpty.dll`,
`OpenConsole.exe`, `conpty-LICENSE.txt`, `Inter-LICENSE.txt` and `omp-desktop-host.exe`, the installer's 11 `File` entries. A
missing source fails the stage after the build, before anything is stopped. A payload file that is not installed yet
(the first update that ships a new resource) makes that update go through the installer.

**Eligibility** (all required, else the installer runs):
- the installed host's `--version` commit is known, present in this repository and **clean** (`dirty=false`, as for
  the [GUI-only hot swap](#gui-only-hot-swap)): a dirty build may hold packaging edits its commit does not show, so
  an install from a dirty tree (for example a `-AllowDirty` Full update) is followed by an installer run;
- nothing the installer writes beyond the payload changed between that commit and the working tree
  (`Get-PackagingChange`): no tracked or untracked difference under `app/src-tauri/tauri.release.conf.json` and
  `app/src-tauri/nsis`, and none of `app/src-tauri/tauri.conf.json`'s `productName`, `version`, `identifier`,
  `mainBinaryName` and `bundle` changed (its parsed JSON from `git show <commit>:<path>` against the working tree's).
  Other `tauri.conf.json` keys (windows, security, plugins…) are compiled into the GUI exe, which the swap replaces;
- every payload destination already exists in the install dir;
- the HKCU uninstall entry exists (the app was installed by the installer);
- no `-UseInstaller`.

**Swap and rollback** (the applier, [apply](#prepare-and-apply-stage) steps 3–7): the staged files that differ from
the installed ones are moved next to their destinations as `<file>.update-new` before anything stops; each destination is renamed to
`%LOCALAPPDATA%\OmpDesktop\updates\prev\<relative path>` and the new file renamed into place (renaming works on running
images). Any failure, or a new version that does not become ready, renames every swapped file back and starts the
previous GUI. The installed GUI then carries the unbundled `UNK` bundle-type marker instead of `NSS` (see
[Upgrade](#upgrade-any-change-outside-the-gui) step 4).

To undo a successful apply by hand (app stopped), copy the files under `%LOCALAPPDATA%\OmpDesktop\updates\prev\`
(relative paths kept) back into the install dir, or run the installer of the older commit ([Rollback](#rollback)).
`prev\` holds only the last apply's files.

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

Settings → **Updates** ([gui.md](gui.md#updates)) checks for updates, [prepares](#prepare-and-apply-stage) a newer
commit in the background and applies it when the user confirms. The backend is
`app/src-tauri/src/{updates.rs,release_updates.rs,web_assets.rs}`.

**Update modes (`WebOnly` / `GuiOnly` / `Full`):**
- **`WebOnly` (in-place UI reload):** Eligible when neither `scripts/host-paths.txt` nor `scripts/gui-rust-paths.txt`
  changed since the installed host / GUI binary commits. Builds or downloads only `app/dist` (`omp-desktop-web.tar.bz2`,
  verified per-file with SHA-256), activates it under `<dataDir>\web\bundles\<commit>\` with `<dataDir>\web\current.json`
  pinned to the GUI exe's `BUILD_COMMIT`, swaps Tauri's in-memory `DynamicWebAssets` provider, and reloads the `main`
  WebView in place — no process restarts, no Cargo/link step, and LSP servers + child browser panes stay alive.
- **`GuiOnly` (hot swap):** Host/bridge/packaging unchanged; replaces `omp-desktop.exe` while the host and sessions keep running.
- **`Full`:** Replaces host + GUI (via `swap` or NSIS `installer`) with session save/restore.

**Prebuilt GitHub Releases (`.github/workflows/release.yml`):**
- Every push to `main` runs a `plan` job that compares `release-notes.json`'s top `version` against the published
  `latest-main` `release-manifest.json`'s `appVersion`. If the version has not changed (and the run is not a manual
  `workflow_dispatch`), publishing is skipped so users never receive an update before its layered release notes exist.
- When `release-notes.json` bumps to a new version (via `.omp/skills/omp-desktop-changelog/SKILL.md`, either after
  batching merged PRs on `main` or inside a PR branch with `"commit": null`), `plan` diffs `scripts/host-paths.txt` and
  `scripts/gui-rust-paths.txt` against the previous published release:
  - Frontend-only releases run `build-web` on `ubuntu-latest` (~30 s, no Rust) and upload `omp-desktop-web.tar.bz2` +
    updated `release-manifest.json` (including `appVersion` and `releases`).
  - Rust GUI or Host changes run `build-windows` on `windows-latest` with Cargo/`sherpa-onnx` caching and upload the
    verified binaries + `release-manifest.json` (with `appVersion` and `releases`).
- By default (`OMP_DESKTOP_UPDATE_SOURCE=auto`), Settings → Updates checks GitHub Releases first (`JohnnyBoy2001/omp-desktop`,
  overridable via `OMP_DESKTOP_UPDATE_REPO`) using `OMP_DESKTOP_GITHUB_TOKEN` / `GITHUB_TOKEN`, else `gh release download`
  (for private repos), else unauthenticated HTTPS (for public repos / external users without dev tools). If no release
  is reachable (or `OMP_DESKTOP_UPDATE_SOURCE=git` / `OMP_DESKTOP_UPDATE_CHECKOUT` is set), it falls back to building
  from the local git checkout.
- **Ed25519 manifest signing (free, optional until configured):** Run `node scripts/sign-manifest.mjs keygen`, store
  `OMP_DESKTOP_RELEASE_PUBKEY` (64-hex) as a GitHub Repository Variable and `OMP_RELEASE_SIGNING_KEY` (base64 PKCS#8)
  as a GitHub Actions Secret. CI signs `release-manifest.json` → `release-manifest.json.sig` on every build and embeds
  `OMP_DESKTOP_RELEASE_PUBKEY` into `omp-desktop.exe`; `release_updates.rs` then refuses any manifest whose Ed25519
  signature is missing or invalid.
**Checkout.** `OMP_DESKTOP_UPDATE_CHECKOUT` overrides it for dev and tests: an absolute path to an existing folder,
used as-is without checking that it is a repository (a non-git folder then fails the check as **error**; a relative
or missing path reports **unavailable**). Otherwise it is the **main working tree** (first `git worktree list` record)
of the repository containing `OMP_DESKTOP_SOURCE_DIR`, the checkout the GUI was built from
([GUI build stamp](#gui-build-stamp)). When that folder no longer exists but sat directly in a `<root>\.worktrees`
folder (the [stage worktree](#self-update-from-the-gui) a GUI-built update compiles in, or a removed linked worktree),
the repository containing `<root>` is used instead. Any other missing folder, a bare or non-git folder, or an unknown
GUI build commit reports **unavailable**. The tracked ref is `origin/main`.

**Check** (`update_check`, every 30 min and on demand): fetches `+refs/heads/main:refs/remotes/origin/main` from
`origin` (no tags, 120 s deadline; credentials in URLs are masked in errors), then counts and lists (newest 20)
`<GUI commit>..origin/main`. Zero commits is **current**; more, or a GUI commit git does not have, is **available**;
a git or network failure is **error**. `hostChanged` is the check's prediction: `git diff --quiet <running host
commit> origin/main -- <paths>` over the `scripts/host-paths.txt` read from `origin/main` (true = Full install that
restarts the host; an unknown host commit counts as true; no such file in `origin/main` = unknown). The mode the UI
offers and applies is the one the prepare planned, never this prediction.

**Prepare state** (`update_prepare_state(dataDir)`): from `<dataDir>\updates\prepare.json`, `stage\manifest.json` and
`apply.lock` ([protocol.md](protocol.md#update-prepare-status)). A `preparing` report counts only while its `pid` runs
and was created before the report was last written (a reused pid does not count); otherwise it reads as `failed`
"Preparing the update was interrupted …". A `failed` report is `failed` unless the stage holds its target commit (a
failure before any `targetCommit` was known stays `failed` too, with its message and log). Otherwise
a valid stage (manifest version 1, 40-hex commit, mode `GuiOnly`/`Full`) is `ready` with the **manifest's** commit,
mode and via (also a stage `update.ps1` wrote, which leaves `prepare.json` alone), else `none`. `applying` = an
applier holds `apply.lock` (it exists and cannot be opened with no sharing).

**Prepare** (`update_prepare(dataDir, commit, force)`, called by the frontend after each check that reports a commit
not yet staged or being prepared, and with `force` by **Retry** and after the applier found the stage stale): refused
first, before any git command, in a test GUI (`OMP_DESKTOP_INSTANCE`) or when `OMP_DESKTOP_HOST_FILE` names another
file than `%LOCALAPPDATA%\OmpDesktop\host.json` (compared case-insensitively after path normalization), while an
applier holds `apply.lock`, and while another commit is being prepared. It returns the current state without starting
anything when `commit` is being prepared, or already staged unless `force` (which prepares it again and replaces the
stage). The checkout must have `commit` (fetched by the check). Then the **stage worktree**
`<checkout>\.worktrees\.omp-update-stage` (`.worktrees/` added to `<git common dir>\info\exclude` unless already
ignored, like [New worktree](gui.md#new-worktree)) is put at `commit`, detached: `git worktree add --detach --force
<path> <commit>` the first time (a leftover folder that is no worktree is deleted first), else `git checkout --detach
--force --quiet <commit>` in it; then `git clean -fdq` (ignored build output such as `target\` and `node_modules\`
stays, so builds are incremental). Before `checkout --force` and `clean`, the stage is **verified**: neither
`.worktrees` nor the stage folder may be a link or junction; the stage must canonicalize to exactly `<canonical
checkout>\.worktrees\.omp-update-stage` (never the checkout itself); `git rev-parse --path-format=absolute
--show-toplevel --git-common-dir` in it must name the stage as its toplevel and the checkout's common dir; and `git
worktree list --porcelain` of the checkout must list it. Anything else fails the prepare (`stage_invalid`, "… is not
this repository's update stage worktree …; nothing was changed. Delete that folder …") without touching it. Each git
step has a 5 min deadline. It then starts `pwsh -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <stage
worktree>\scripts\prepare-update.ps1 -Checkout <checkout>` in the stage worktree: a hidden console
(`CREATE_NO_WINDOW`, inherited by the build's tools), `BELOW_NORMAL_PRIORITY_CLASS` (inherited too), a new process
group, `CREATE_BREAKAWAY_FROM_JOB` (retried without it when the GUI's job forbids breaking away), no stdio, and
`OMP_DESKTOP_HOST_FILE` removed when it names the real host file. It waits up to 10 s for `prepare.json` to name the
new pid and returns that state (a script exiting without reporting is an error; not reported yet reads as
`preparing`).

**Apply** (`update_apply(dataDir, commit, mode)`, `mode` = the `GuiOnly`/`Full` the user confirmed): refused in a test
GUI or with a test host (as above), while `apply.lock` is held, while a prepare runs, when nothing is staged, when the
stage's commit is not `commit` ("stale") and when its mode is not `mode` (a host change landing after the confirmation
must not turn a confirmed GUI-only update into a full one). Then it starts `<dataDir>\updates\stage\applier\omp-desktop-host.exe
--apply-update <dataDir>\updates\stage --expect-commit <commit> --expect-mode <mode>` (the applier re-checks both
under `apply.lock`, so a stage replaced after these checks exits `5` with nothing changed) with working directory
`<dataDir>\updates`: `DETACHED_PROCESS`, a new process group, `CREATE_BREAKAWAY_FROM_JOB` (retried without it), no
stdio, `OMP_DESKTOP_HOST_FILE` removed when it names the real host file. Breaking away from the GUI's job is attempted,
not guaranteed: the GUI can be in the host's kill-on-close job, Full quits the host and GuiOnly terminates the GUI, so
a job that forbids breaking away gets the plain launch, the best available. It waits up to 5 s for `status.json` to
change and returns `{statusFile, logFile}` (`logFile` null when the applier had not written it yet); an applier
exiting first is reported from its [exit code](#prepare-and-apply-stage) (`2`, `6` write no status).

**Status** (`update_status(dataDir)`): `status.json` ([protocol.md](protocol.md#update-status)). A `running` status
while no applier holds `apply.lock` is read again (the applier writes its final status before releasing the lock);
still `running`, the applier died (killed, Windows shut down) and it is reported as `failed` "The update was
interrupted (the updater ended without reporting); see log." without rewriting the file. After the restart the GUI
reads it and
announces "Updated to <sha7> in <readyMs/1000> s".

#### Legacy self-update entry point

`scripts/self-update.ps1` is no longer used by the GUI. Its behavior stays unchanged only for GUIs built before prepare/apply:
their `update_start` fast-forwards the checkout and runs `self-update.ps1 -Schedule`, whose one-shot Scheduled Task
`OmpDesktopSelfUpdate-<yyyyMMdd-HHmmss>-<8 hex>` runs `scripts\update.ps1 -Mode <mode>` (which now builds, stages and
applies) and reports in `<dataDir>\updates\status.json` with `state` `scheduled|running|succeeded|failed`, `dryRun`,
`taskName` and `lockFile`, and logs to `updates\update-<yyyyMMdd-HHmmss>.log`. So their first update to this version
still works. The worker waits for `update.ps1`, then writes its own status object over `status.json` (`succeeded`
"Update installed." or `failed`), replacing the applier's: the new GUI reads that legacy status, without the
applier's timings or `rolledBack` (the applier's log has them). See the script's help for its parameters.

#### Update lock

`<git common dir>\omp-self-update.lock` is taken only by the legacy path above (`update_start` of an old GUI, then
`self-update.ps1`): one legacy update per checkout, JSON naming the holder (`id`, `pid`, `owner`, `taskName`,
`statusFile`, `createdAt`, `updatedAt`), removed by its holder and replaced when stale. The prepare/apply flow uses
`<dataDir>\updates\apply.lock` instead.

### GUI build stamp

`app/src-tauri/build.rs` embeds `OMP_DESKTOP_GUI_COMMIT` (40 hex or `unknown`) and `OMP_DESKTOP_GUI_DIRTY`
(`true|false|unknown`) with the host's rules: `OMP_DESKTOP_BUILD_COMMIT` / `OMP_DESKTOP_BUILD_DIRTY` when set
(`build-release.ps1`, in both modes), else `git rev-parse HEAD` / `git status --porcelain`
(two levels above `app/src-tauri`) and `OMP_DESKTOP_APP_VERSION` (the top entry's `version` in `release-notes.json`, or
`unknown`). The Updates tab reads them, and `omp-desktop.exe --version` prints the commit and dirty flag
([gui.md](gui.md#tauri-shell)).

## Installer

| Item | Value |
|---|---|
| Format | Tauri v2 NSIS template + `app/src-tauri/nsis/hooks.nsh` (`bundle.windows.nsis.installerHooks`) |
| Mode | `installMode: "currentUser"`: per user, no elevation |
| Install dir | `%LOCALAPPDATA%\OMP Desktop\` |
| Files | `omp-desktop.exe` (GUI, with the speech-to-text engine linked in; the speech model is downloaded at runtime, not installed), `omp-desktop-host.exe` (host sidecar), `bridge\omp-desktop-bridge.ts` + `bridge\package.json` + `bridge\skills\omp-desktop-models\SKILL.md` + `bridge\skills\omp-desktop-session-links\SKILL.md` + `bridge\skills\omp-desktop-automations\SKILL.md` (the bridge extension package, its [model visibility skill](bridge.md#model-visibility-tool-and-skill), its [session links skill](bridge.md#session-links-skill) and its [automations skill](bridge.md#automations-skill)), `conpty.dll` + `OpenConsole.exe` + `conpty-LICENSE.txt` (the [bundled ConPTY](host.md#bundled-conpty) the host's PTYs load from its own folder), `Inter-LICENSE.txt` (SIL OFL notice of the Inter font embedded in the GUI), `uninstall.exe` |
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

1. Preview and use [update.ps1](#updating-from-a-checkout) or Settings → Updates (the applier swaps the files instead
   of running the installer when the [layout is unchanged](#full-update-same-layout-swap)). Its default full-update policy waits up to 600 s and
   aborts if a host-owned omp session is still working or waiting for input. Use `-IfBusy Quit` only to deliberately
   interrupt those sessions. Direct interactive installer runs use the 60 s prompt loop; direct silent/passive runs
   continue after 60 s ([Hooks](#hooks-hooksnsh)).
2. Alternatively [build the release](#building-a-release) and install over the top:
   `& '…\OMP Desktop_<version>_<arch>-setup.exe' /S /R`. Do **not** use `Start-Process -Wait`: it also waits for the
   relaunched GUI and appears hung. For an automated wait, keep the installer process handle and call `WaitForExit`,
   as the applier does.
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

**Other limits:** tray Quit, plain `--quit`, crashes and uninstall do not capture or detach; when upgrading a host
backed by `omp-pty-holder-v1.exe`, both `apply.rs` and `hooks.nsh` pass `--detach` so the holder and its live PTYs
survive host replacement (skipping byte-identical `omp-pty-holder-v1.exe` during file swap). A restore save older than 7
days is discarded.

Testing must use an absolute `OMP_DESKTOP_HOST_FILE` under `.spike-tmp\` and a test GUI suffix
([development.md](development.md#isolated-test-host)). Installing or running update.ps1 without `-WhatIf` still
replaces/stops the real installed app; **installer hooks explicitly clear test-host overrides**. Do not run an actual
installer as an isolated-host test while the user's app is live.

### Uninstall

1. **First** remove the installed bridge path from every `extensions:` array and any `collab.relayUrl:
   ws://127.0.0.1:47862` ([Rollback](#rollback), step 3). Uninstalling deletes the installed bridge files
   (`%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts`, `package.json`, `skills\…`). Running omp processes
   keep their loaded copy, but every new omp process would reference a missing extension path, and one still pointed
   at the local relay could not host its Collab room once the host is gone.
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
stage and apply ([update flow](#updating-from-a-checkout)); Settings → Updates applies a GuiOnly stage the same way.
The applier terminates only the installed GUI, not tray Quit or `--quit`. Unsaved Files-tab edits are lost. The host
keeps its pid; its PTYs remain owned by the same host. The applier rolls back by itself when the new GUI does not
connect and respond, or exits within 5 s after that. Roll back by hand by stopping that GUI, copying
`%LOCALAPPDATA%\OmpDesktop\updates\prev\omp-desktop.exe` over the installed GUI, and relaunching it. GUI-only updates
do not refresh the installed host, bridge or installer; the unchanged installed host stamp remains the correct
baseline across any number of swaps.

The bridge has no hot-swap path. The installed `bridge\` files (module, `package.json`, skills) are replaced by a Full
update (installer or swap), and each omp process keeps the copy it loaded at startup.

## OMP config rollout

GUI-started sessions need no config change: the host passes `-e <bridge>` and its overlay files, which also point
them at the host's [local Collab relay](host.md#local-collab-relay) ([protocol.md](protocol.md#overlays)). For omp
processes started in the user's own terminals to show up in OMP Desktop and be controllable from it, every omp config
the user runs needs two keys, plus a third to use the local relay. The app never edits these files; make the changes
by hand (or with the `omp-config-sync` skill, if available).

Files: `~/.omp/agent/config.yml` (default profile) and `~/.omp/profiles/<name>/agent/config.yml` for each named
profile in use. `~/.omp` is `<home>\<PI_CONFIG_DIR or .omp>`. Enumerate the profiles when you edit; new profiles need
the same keys.

| Key | Value | Why |
|---|---|---|
| `extensions:` | Add the installed bridge's absolute path, `%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts` written out (for example `C:\Users\<you>\AppData\Local\OMP Desktop\bridge\omp-desktop-bridge.ts`). The directory `…\OMP Desktop\bridge` works too and also loads the `omp-desktop-models` skill. Keep the rest of the array. | Every omp process loads the bridge, which gives the host its controls and events ([bridge.md](bridge.md#registration-in-omp-config)). Without it a listed session shows "no bridge". |
| `collab.autoStart` | `control` | omp publishes a session to the Collab registry only when `collab.autoStart` is set, so without it a terminal-started session is invisible ([architecture.md](architecture.md#session-discovery)). The GUI joins sessions as a Collab guest using the host's link ([protocol.md](protocol.md#collab-usage)), and a guest can steer only when the room grants control; `view` lists the session read-only. |
| `collab.relayUrl` | `ws://127.0.0.1:47862` | Hosts the session's Collab room on the OMP Desktop host's local relay, so `my.omp.sh` drops no longer interrupt the GUI; phones still join `https://my.omp.sh/#…` through the relay's upstream bridge ([host.md](host.md#local-collab-relay)). Without it the session keeps using `wss://my.omp.sh` directly. Only set it while OMP Desktop runs at login: with no host relay on that port, omp cannot host the room and the session is not listed. |

```yaml
extensions:
  - C:\Users\<you>\AppData\Local\OMP Desktop\bridge\omp-desktop-bridge.ts
  # …the profile's other extensions, unchanged
collab:
  autoStart: control
  relayUrl: ws://127.0.0.1:47862
```

Notes:
- Back up each file before editing (for example `Copy-Item config.yml config.yml.bak-<yyyyMMdd>` next to it), make
  minimal edits per profile, and never copy config files wholesale between profiles: they differ. An existing
  `collab.relayUrl` in a profile (another custom relay) is a deliberate choice: leave it unless you mean to move that
  profile to the local relay.
- The changes take effect for omp processes started afterwards. Running processes keep the config and extensions they
  loaded at startup.
- When the installed host spawns a session, it passes `-e <installed bridge directory>`, which omp resolves through
  `bridge\package.json` to the same file as the config entry, so the bridge loads once
  ([bridge.md](bridge.md#registration-in-omp-config)). The directory also loads the `omp-desktop-models` skill; a
  config entry naming `%LOCALAPPDATA%\OMP Desktop\bridge` instead of the `.ts` file gives terminal-started sessions
  that skill too (optional; the file entry keeps working).
- The host raises desktop toasts itself ([host.md](host.md#toasts)), so a separate notification extension is not
  needed for them.
- Under `autoStart: control` the room's own Collab link grants prompting and tool execution. An extension that posts
  session links anywhere (for example chat notifications) must post only a **view-only** link, never the room link.
- Check the current state (this prints only these keys):

  ```powershell
  $omp = Join-Path $HOME ($env:PI_CONFIG_DIR ? $env:PI_CONFIG_DIR : '.omp')
  Select-String -Path "$omp\agent\config.yml", "$omp\profiles\*\agent\config.yml" -Pattern 'omp-desktop-bridge|OMP Desktop\\bridge|autoStart|relayUrl'
  ```
- Check the local relay before pointing profiles at it: `host.log` has `local relay listening port=47862` after the
  host's start (`WARN local relay disabled: …` means it is off), and `Get-NetTCPConnection -LocalPort 47862 -State
  Listen` names the host's pid.

## Rollback

| Level | How |
|---|---|
| 1. Last apply | With OMP Desktop stopped (GuiOnly: only the GUI), copy the files under `%LOCALAPPDATA%\OmpDesktop\updates\prev\` (relative paths kept) back into `%LOCALAPPDATA%\OMP Desktop\` ([prepare and apply](#prepare-and-apply-stage)). Only the last apply's files are kept; an installer apply keeps none. |
| 2. App version | Build the older commit in a separate worktree under the main checkout's `.worktrees\` (`git worktree add '<main checkout>\.worktrees\rollback-<commit>' <commit>`, then `scripts\build-release.ps1` there; see [development.md](development.md#worktrees)) and install its installer with `/S`. The [upgrade warning](#upgrade-any-change-outside-the-gui) applies. Old installers are not kept: every build overwrites `target\release\bundle\nsis\OMP Desktop_<version>_<arch>-setup.exe` in its checkout. |
| 3. Config rollout | Make the inverse edits in **each** `config.yml` you changed: (a) remove the `…\OMP Desktop\bridge\omp-desktop-bridge.ts` (or `…\OMP Desktop\bridge`) entry from `extensions:` (and re-add any extension you removed for it); (b) set `collab.autoStart` back to its previous value, or delete the key (or the `collab:` block) if you added it; (c) delete `collab.relayUrl: ws://127.0.0.1:47862` (or restore the previous value), so the profile's sessions use `wss://my.omp.sh` again. Restore your backups wholesale only if the configs have not changed since; otherwise edit. Only omp processes started afterwards pick up the change. To turn the relay off for host-spawned sessions instead, set `localRelay.enabled: false` in Settings and restart the host. |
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
| `update.ps1`: `the applier failed (exit 1)`, or Settings → Updates reports a failed update; `updates\status.json` has `rolledBack: true` | A swap failed (another program held an install-dir file open, or the disk was full), or the new version did not become ready (see `updates\apply-*.log`) | The files were put back from `updates\prev\` (`rolledBack` says only that). A GuiOnly swap failure happens before the GUI is stopped, so the running GUI stays; otherwise the applier tried to start the previous version (after a Full apply it restores the sessions): a failed start is only logged, so start OMP Desktop if it is not running. Close the holder or fix the cause and re-run, or re-run with `-UseInstaller`. |
| `update.ps1`: `the applier rejected the stage as invalid or stale (exit 5)` | The installed host changed since the stage was prepared, a stage file was altered, or another writer (the GUI's prepare) replaced the stage after `update.ps1` wrote it (`--expect-commit`/`--expect-mode`) | Nothing changed. Re-run `update.ps1`, or let Settings → Updates prepare again. |
| A terminal-started session has no host controls (header shows "no bridge") | That omp process did not load the bridge: it started before the rollout, its profile's `extensions:` lacks the entry, or the installed bridge file is missing | Check the [config rollout](#omp-config-rollout) state, then restart that omp session. |
| A row shows the eye icon ("View only", `access: "view"`) | The session's Collab room grants only view, typically because its profile has `collab.autoStart: view` or it started before the rollout | Fix the profile's `collab.autoStart` ([config rollout](#omp-config-rollout)), then restart the session. |
| Toast clicks do nothing or open a dev build | A host started from a dev build without `OMP_DESKTOP_HOST_FILE` (for example by a dev GUI) is a real host and re-pointed the `omp-desktop-host:` protocol / AUMID to its own exe. Test hosts (`OMP_DESKTOP_HOST_FILE` set) never register. | Restart the real host (tray Quit, then start OMP Desktop). It re-registers on every start. |
| Not starting at login after a reinstall | The tray toggle was turned off, or the Run value was removed by an uninstall | Tray → "Start at login". A first run after uninstall re-registers it, because uninstall deletes `host-state.json`. |
| `host.json` left behind after a crash | Only a clean shutdown removes it | Harmless. The GUI checks that the pid is alive and the port is open, `--quit` treats a refused connection as "no host", and the bridge's pipe connect fails and it retries. The next host overwrites the file. |
| `npm run tauri dev` just focuses the installed app | Single-instance forwarding | Set `OMP_DESKTOP_INSTANCE` ([development.md](development.md#running-dev)). |
