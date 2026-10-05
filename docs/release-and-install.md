# Release and install

How OMP Desktop is built into a per-user NSIS installer, what the installer puts on disk and in the registry, how to
install, upgrade, hot-swap only the GUI, and uninstall safely, what the `~/.omp` configuration rollout changed and how to
undo it, and how to troubleshoot an installed copy. Developer loops and test tools are in
[development.md](development.md).

**Source of truth**
- `scripts/build-release.ps1`, `scripts/make-icons.ps1`
- `app/src-tauri/tauri.conf.json`, `app/src-tauri/tauri.release.conf.json`, `app/src-tauri/nsis/hooks.nsh`, `app/src-tauri/build.rs`
- `crates/omp-desktop-host/build.rs`, `crates/omp-desktop-host/src/{main.rs,activation.rs,integration.rs,tray.rs,hub.rs}`
- `app/src-tauri/src/host_bootstrap.rs` (`resolve_endpoint`, `locate_host_exe`, `spawn_detached`)
- Live configs (read-only inspection): `~/.omp/agent/config.yml`, `~/.omp/profiles/*/agent/config.yml`, `~/.omp/extensions/discord-notify.ts`

Last verified against commit `34b7de1`.

## Building a release

```powershell
cd C:\j\omp-desktop
pwsh -NoProfile -File scripts\build-release.ps1
```

| Step | What `build-release.ps1` does |
|---|---|
| 0 | Puts `%USERPROFILE%\.cargo\bin` on `PATH` if `cargo` is missing. Reads the target triple from `rustc -vV` and the version from `tauri.conf.json`. |
| 1 | `cargo build --release --locked -p omp-desktop-host` → `target\release\omp-desktop-host.exe`. It is built first because step 3 bundles it as the sidecar. |
| 2 | Copies it to `app\src-tauri\binaries\omp-desktop-host-<triple>.exe` (gitignored), the Tauri sidecar name. |
| 3 | In `app/`: `npm ci` if `node_modules\.bin\tauri.cmd` is missing, then `npm run tauri -- build --bundles nsis --config src-tauri/tauri.release.conf.json -- --locked`. Tauri runs `beforeBuildCommand` (`npm run build` = `tsc && vite build`), builds `target\release\omp-desktop.exe` with the frontend embedded, and bundles. |
| 4 | Checks `target\release\bundle\nsis\OMP Desktop_<version>_x64-setup.exe` exists and prints its path, size, SHA256, and the silent-install hint. |

`tauri.release.conf.json` is merged **only** here. It adds:
- `bundle.externalBin: ["binaries/omp-desktop-host"]`, installed as `$INSTDIR\omp-desktop-host.exe`;
- `bundle.resources: { "../../bridge/omp-desktop-bridge.ts": "bridge/omp-desktop-bridge.ts" }`.

In the base config, `tauri dev` and debug builds would copy the staged host over `target\debug\omp-desktop-host.exe`
and place a bridge snapshot next to it, shadowing the dev layout.

Other release facts:
- Release profile (`Cargo.toml`): `lto = "thin"`, `codegen-units = 1`, `strip = true`. Both exes use
  `windows_subsystem = "windows"` in release (no console).
- The host exe gets its icon and version info (ProductName "OMP Desktop", FileDescription "OMP Desktop host") from
  `crates/omp-desktop-host/build.rs` (`tauri-winres`).
- Icons: `pwsh scripts\make-icons.ps1` regenerates the GUI, installer and host icons from `app/src-tauri/icons/app-icon.svg`.
- The installer is **unsigned**.
- The version is `0.1.0` everywhere. Nothing records which commit an installed build came from, so note the commit
  whenever you ship (needed for [GUI-only hot swap](#gui-only-hot-swap)).
- GUI exe only, no installer: `cd app; npm run tauri build -- --no-bundle` → `target\release\omp-desktop.exe`.

## Installer

| Item | Value |
|---|---|
| Format | Tauri v2 NSIS template + `app/src-tauri/nsis/hooks.nsh` (`bundle.windows.nsis.installerHooks`) |
| Mode | `installMode: "currentUser"`: per user, no elevation |
| Install dir | `%LOCALAPPDATA%\OMP Desktop\` |
| Files | `omp-desktop.exe` (GUI), `omp-desktop-host.exe` (host sidecar), `bridge\omp-desktop-bridge.ts`, `uninstall.exe` |
| Identity | product "OMP Desktop", identifier `com.johntorres.ompdesktop`, publisher "John Torres" |
| Uninstall entry | HKCU `Software\Microsoft\Windows\CurrentVersion\Uninstall\OMP Desktop` (per the installer QA report) |
| Shortcuts | Start menu and desktop (per the installer QA report) |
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
| `NSIS_HOOK_PREINSTALL`, `NSIS_HOOK_PREUNINSTALL` | `OMP_STOP_APP` (below) |
| `NSIS_HOOK_POSTUNINSTALL` (skipped when `$UpdateMode = 1`) | Deletes the HKCU Run value `OmpDesktopHost`, the AUMID key `OmpDesktop.Host`, the protocol key `omp-desktop-host`, `%LOCALAPPDATA%\OmpDesktop\host-state.json` (so a later install registers autostart again), and the template's remembered install-location keys. It removes the whole `%LOCALAPPDATA%\OmpDesktop` only if "Delete the application data" is ticked. |

`OMP_STOP_APP`:
1. If `$INSTDIR\omp-desktop-host.exe` exists: clear `OMP_DESKTOP_HOST_FILE` in the installer process, so it always
   targets the real host, then run `omp-desktop-host.exe --quit`. That is a graceful stop like tray Quit. The
   `activation::run_quit` side calls [`host.quit`](protocol.md#host-quit), and the host sends
   [`ui.quit`](protocol.md#event-ui-quit) to connected GUIs (so none relaunches it), kills every host-owned PTY,
   removes `host.json`, and exits. `--quit` waits up to 10 s for the pid to exit. It exits 0 when no host was running,
   and 1 if the host accepted the quit but kept running.
2. Restart Manager force-shutdown (`RmForceShutdown`) of anything still running from exactly
   `$INSTDIR\omp-desktop.exe` (first, so a GUI cannot restart the host), then `$INSTDIR\omp-desktop-host.exe`.
   Processes running from other paths (dev builds, test copies) are not touched.

## Install, upgrade, uninstall

### Fresh install

Double-click the installer, or run `& 'C:\j\omp-desktop\target\release\bundle\nsis\OMP Desktop_0.1.0_x64-setup.exe' /S`
(add `/R` to launch afterwards). Then do the [config rollout](#omp-config-rollout) so terminal-started omp sessions
load the installed bridge.

### Upgrade (any change outside the GUI)

> **An upgrade restarts the host, and that ends every host-owned PTY:** all omp sessions started from OMP Desktop
> (New session / Resume), including any turn in progress, and every Terminal-tab shell (scrollback is lost). Sessions
> started in the user's own terminals keep running; their bridges reconnect to the new host when it rewrites
> `host.json` ([bridge.md](bridge.md)). Conversations of the ended sessions stay on disk and can be brought back with
> **Previous sessions → Resume**. Tray Quit and `--quit` have the same effect.

1. **Check first** what the installed host owns. This read-only check keeps the token in memory and prints no secrets
   ([`pty.list`](protocol.md#pty-list), [`sessions.list`](protocol.md#sessions-list)):

   ```powershell
   @'
   import { readFileSync } from "node:fs";
   import { join } from "node:path";
   const host = JSON.parse(readFileSync(join(process.env.LOCALAPPDATA, "OmpDesktop", "host.json"), "utf8"));
   const ws = new WebSocket(`ws://127.0.0.1:${host.port}/v1?token=${host.token}`);
   await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
   const pending = new Map();
   ws.onmessage = (ev) => {
     if (typeof ev.data !== "string") return;
     const m = JSON.parse(ev.data);
     if (m.t === "res") pending.get(m.id)?.(m.r);
   };
   const call = (id, m) => new Promise((r) => { pending.set(id, r); ws.send(JSON.stringify({ t: "req", id, m, p: {} })); });
   const ptys = (await call(1, "pty.list")).filter((p) => !p.exited);
   const { live } = await call(2, "sessions.list");
   for (const p of ptys) {
     const row = live.find((s) => s.ptyId === p.ptyId);
     console.log(`${p.kind} | ${p.kind === "omp" ? (row?.name ?? "Untitled session") : "shell"} | ${p.cwd} | ${row?.busy ? "BUSY" : "idle"}`);
   }
   ws.close();
   '@ | Set-Content "$env:TEMP\omp-owned-check.mjs"; node "$env:TEMP\omp-owned-check.mjs"; Remove-Item "$env:TEMP\omp-owned-check.mjs"
   ```

   No output means nothing will be lost. Otherwise get the user's OK. Wait for BUSY sessions to go idle, and re-check
   right before installing.
2. Build ([Building a release](#building-a-release)), then install over the top:
   `& '…\OMP Desktop_0.1.0_x64-setup.exe' /S /R`. Do **not** wrap `/R` in `Start-Process -Wait`. PowerShell then waits
   for the relaunched GUI (a child of the installer) and looks hung even though the install finished.
3. Verify. Host and GUI should be running from `%LOCALAPPDATA%\OMP Desktop\`, and the installed exes should hash-match
   the build outputs (`target\release\omp-desktop.exe`, `app\src-tauri\binaries\omp-desktop-host-<triple>.exe`):

   ```powershell
   $inst = Join-Path $env:LOCALAPPDATA 'OMP Desktop'
   Get-Process omp-desktop-host, omp-desktop -ErrorAction SilentlyContinue | Where-Object Path -like "$inst*" | Select-Object Id, ProcessName, StartTime
   (Get-FileHash "$inst\omp-desktop.exe").Hash -eq (Get-FileHash 'C:\j\omp-desktop\target\release\omp-desktop.exe').Hash
   (Get-FileHash "$inst\omp-desktop-host.exe").Hash -eq (Get-FileHash 'C:\j\omp-desktop\app\src-tauri\binaries\omp-desktop-host-x86_64-pc-windows-msvc.exe').Hash
   [bool](Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name OmpDesktopHost -ErrorAction SilentlyContinue)
   Test-Path "$env:LOCALAPPDATA\OmpDesktop\host.json"
   ```

To test an installer without touching the user's live app, use the installed binaries with a quoted
`OMP_DESKTOP_HOST_FILE` under `.spike-tmp`, `--headless --test-only-own`, and a GUI with `OMP_DESKTOP_INSTANCE`
([development.md](development.md#isolated-test-host)). Installing still replaces the files of the running real app, so
the warning above applies.

### Uninstall

1. **First** remove the installed bridge path from every `extensions:` array ([Rollback](#rollback), step 3).
   Uninstalling deletes `%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts`. Running omp processes keep their
   loaded copy, but every new omp process would reference a missing extension file.
2. Run the uninstaller from Settings → Apps, or `& "$env:LOCALAPPDATA\OMP Desktop\uninstall.exe"` (`/S` for silent).
   The upgrade warning applies: the pre-uninstall hook stops the host and its PTYs.

| Removed | Kept |
|---|---|
| `%LOCALAPPDATA%\OMP Desktop\` (exes, bridge), uninstall entry, shortcuts | `%LOCALAPPDATA%\OmpDesktop\` (settings, logs, `unread.json`, browser-pane profiles, window bounds). Removed only when "Delete the application data" is ticked; a silent uninstall keeps it. |
| HKCU Run `OmpDesktopHost`, AUMID `OmpDesktop.Host`, protocol `omp-desktop-host`, `host-state.json` | `~/.omp` configs (undo them yourself, see [Rollback](#rollback)) |
| | The GUI's WebView2 profile `%LOCALAPPDATA%\com.johntorres.ompdesktop\`. The custom hooks never touch it; whether the template's "Delete the application data" removes it is unverified. |

## GUI-only hot swap

When only GUI code changed since the installed build, replace just `omp-desktop.exe`. The host keeps its pid, so
GUI-started sessions and terminal tabs survive. The GUI is only a client of the host
([architecture.md](architecture.md#process-model)).

**Eligibility.** This must print nothing:

```powershell
git diff --stat <shipped-commit> HEAD -- crates bridge scripts app/src-tauri/tauri.conf.json app/src-tauri/tauri.release.conf.json app/src-tauri/nsis
```

Host, bridge or packaging changes need a full [upgrade](#upgrade-any-change-outside-the-gui). That includes GUI
features that rely on new host methods, since those show up under `crates/`.

**Procedure** (the one used to ship commit `6b7747c`):
1. Build: `pwsh -NoProfile -File scripts\build-release.ps1`. It also refreshes the installer, so the next full
   install matches. `npm run tauri build -- --no-bundle` in `app/` is enough for the exe alone.
2. Stop **only** the installed GUI. Either use the command palette (Ctrl+K) → "Quit OMP Desktop" (`app_quit`), or
   force-stop it as below. Never use tray Quit, which stops the host too. Unsaved Files-tab edits are lost either way.
3. Back up, swap, relaunch, verify:

   ```powershell
   $inst = Join-Path $env:LOCALAPPDATA 'OMP Desktop'
   $bak  = 'C:\j\omp-desktop\.spike-tmp\gui-swap'
   $hostBefore = (Get-Process omp-desktop-host -ErrorAction SilentlyContinue | Where-Object Path -like "$inst*").Id
   $gui = Get-Process omp-desktop -ErrorAction SilentlyContinue | Where-Object Path -like "$inst*"
   $gui | Stop-Process -Force; $gui | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue
   New-Item -ItemType Directory -Force $bak | Out-Null
   Copy-Item "$inst\omp-desktop.exe" "$bak\omp-desktop.prev.exe" -Force
   Copy-Item 'C:\j\omp-desktop\target\release\omp-desktop.exe' "$inst\omp-desktop.exe" -Force
   Start-Process "$inst\omp-desktop.exe"; Start-Sleep -Seconds 6
   $hostAfter = (Get-Process omp-desktop-host | Where-Object Path -like "$inst*").Id
   "host pid before $hostBefore, after $hostAfter"   # must be equal
   ```

   Re-run the owned-PTY check from [Upgrade](#upgrade-any-change-outside-the-gui) step 1. It should list the same
   sessions as before.
4. Roll back by copying `omp-desktop.prev.exe` back the same way.

The bridge has no hot-swap path. The installed `bridge\omp-desktop-bridge.ts` is replaced by the installer, and each
omp process keeps the copy it loaded at startup.

## OMP config rollout

These changes make every omp process, including ones started in the user's own terminals, work with OMP Desktop. They
were applied on 2026-10-05 to the default profile and all five named profiles. The current state was confirmed by
reading the files and diffing them against the pre-rollout copies in `C:\j\omp-desktop\.spike-tmp\config-backup\`.
Each diff contains only these lines.

Files: `~/.omp/agent/config.yml` and `~/.omp/profiles/{agency-full,agency-research,agency-kusto,agency-communications,agency-deprecated}/agent/config.yml`.

| Key | Before | After | Why |
|---|---|---|---|
| `extensions:` | first entry `C:\Users\johntorres\.omp\extensions\windows-toast.ts` | first entry `C:\Users\johntorres\AppData\Local\OMP Desktop\bridge\omp-desktop-bridge.ts` (installed path; all six files). The rest of each array is unchanged. | Every omp process loads the bridge, which gives the host its controls and events ([bridge.md](bridge.md#registration-in-omp-config)). The host raises toasts itself, so `windows-toast.ts` is no longer loaded; the file stays on disk. |
| `collab.autoStart` | `view` (five files); `agency-deprecated` had no `collab:` block | `control` (all six; a `collab:` block was added to `agency-deprecated`) | The GUI joins sessions as a Collab guest using the host's link ([protocol.md](protocol.md#collab-usage)), and a guest can steer only when the room grants control. Host-launched sessions get this from the host's overlay files ([protocol.md](protocol.md#overlays)); terminal-started sessions need it from config. |

Plus one extension patch, `~/.omp/extensions/discord-notify.ts`. It now imports `findCollabViewLink` and
`resolveOmpExecutable` from `./teams-notify/core`, and `viewLinkFor(sessionId)` attaches a **view-only** Collab link to
completion notifications (or none when the session is not shared). Under `autoStart: control` the room's own link
grants prompting and tool execution, so it must never be posted. `teams-notify` already used `findCollabViewLink`.

Notes:
- The changes take effect for omp processes started afterwards. Running processes keep the config and extensions they
  loaded at startup.
- When the installed host spawns a session, it passes `-e <installed bridge>`, the same absolute path as the config
  entry, so the bridge loads once ([bridge.md](bridge.md#registration-in-omp-config)).
- Follow the `omp-config-sync` skill for further edits: enumerate profiles at edit time, make minimal semantic edits
  per profile, and never copy files wholesale.
- Check the current state (this prints only these keys):

  ```powershell
  Select-String -Path "$HOME\.omp\agent\config.yml", "$HOME\.omp\profiles\*\agent\config.yml" -Pattern 'omp-desktop-bridge|windows-toast|autoStart'
  Select-String -Path "$HOME\.omp\extensions\discord-notify.ts" -Pattern 'findCollabViewLink'
  ```

## Rollback

| Level | How |
|---|---|
| 1. GUI only | Copy `.spike-tmp\gui-swap\omp-desktop.prev.exe` back over `%LOCALAPPDATA%\OMP Desktop\omp-desktop.exe` ([GUI-only hot swap](#gui-only-hot-swap) step 3, reversed). |
| 2. App version | Build the older commit in a separate worktree (`git worktree add ..\omp-desktop-old <commit>`, then `scripts\build-release.ps1` there) and install it with `/S`. The [upgrade warning](#upgrade-any-change-outside-the-gui) applies. Old installers are not kept: every build overwrites `target\release\bundle\nsis\OMP Desktop_0.1.0_x64-setup.exe`. |
| 3. Config rollout | Make the inverse edits in **each** of the six `config.yml` files: (a) replace the `…\OMP Desktop\bridge\omp-desktop-bridge.ts` entry with `C:\Users\johntorres\.omp\extensions\windows-toast.ts`, or just delete it if toasts from omp are not wanted; (b) set `collab.autoStart: view` in default, agency-full, agency-research, agency-kusto and agency-communications; (c) delete the `collab:` block from agency-deprecated. Leave the discord-notify patch: view-only links are safe under any `autoStart`. No pre-patch copy of `discord-notify.ts` exists (the backup folder has only `discord-notify.ts.patched`). Do not restore the `.spike-tmp\config-backup\*.config.yml` files wholesale: that folder is untracked scratch and the configs may have changed since. Diff first. |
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
| Host exits immediately with code 2: "OMP_DESKTOP_HOST_FILE must be an absolute path …" | Unquoted path in Git Bash | Quote the path, or use PowerShell. |
| Host exe fails with `0xC0000139` | The host was built together with the GUI without its Common-Controls v6 manifest (`crates/omp-desktop-host/build.rs`) | Restore the manifest and rebuild ([Build quirks](development.md#build-quirks)). |
| `Start-Process … /S /R -Wait` never returns | `-Wait` also waits for the relaunched GUI | The install has finished. Check processes and hashes instead ([Upgrade](#upgrade-any-change-outside-the-gui) step 3). |
| Installer reports `--quit` failure ("accepted quit but is still running") | The host hung during shutdown | The hook goes on to force-stop it via Restart Manager. Check `logs\host.log`. |
| A terminal-started session has no host controls (header shows "no bridge") | That omp process did not load the bridge: it started before the rollout, its profile's `extensions:` lacks the entry, or the installed bridge file is missing | Check the [config rollout](#omp-config-rollout) state, then restart that omp session. |
| A row shows the eye icon ("View only", `access: "view"`) | The session's Collab room grants only view, typically because its profile has `collab.autoStart: view` or it started before the rollout | Fix the profile's `collab.autoStart` ([config rollout](#omp-config-rollout)), then restart the session. |
| Toast clicks do nothing or open a dev build | A host started from a dev build without `OMP_DESKTOP_HOST_FILE` (for example by a dev GUI) is a real host and re-pointed the `omp-desktop-host:` protocol / AUMID to its own exe. Test hosts (`OMP_DESKTOP_HOST_FILE` set) never register. | Restart the real host (tray Quit, then start OMP Desktop). It re-registers on every start. |
| Not starting at login after a reinstall | The tray toggle was turned off, or the Run value was removed by an uninstall | Tray → "Start at login". A first run after uninstall re-registers it, because uninstall deletes `host-state.json`. |
| `host.json` left behind after a crash | Only a clean shutdown removes it | Harmless. The GUI checks that the pid is alive and the port is open, `--quit` treats a refused connection as "no host", and the bridge's pipe connect fails and it retries. The next host overwrites the file. |
| `npm run tauri dev` just focuses the installed app | Single-instance forwarding | Set `OMP_DESKTOP_INSTANCE` ([development.md](development.md#running-dev)). |
