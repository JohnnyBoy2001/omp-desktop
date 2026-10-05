# OMP Desktop documentation

This is the index for the OMP Desktop docs: a Windows desktop app for oh-my-pi (`omp`) sessions. It consists of a background **host** (`omp-desktop-host.exe`), a Tauri **GUI** (`omp-desktop.exe`) and an `omp` **bridge** extension. Start with [architecture.md](architecture.md), then open the doc for the part you are changing. Agents changing this repo must also follow [`AGENTS.md`](../AGENTS.md).

**Source of truth:** the code under `crates/`, `app/`, `bridge/`, `packages/` and `scripts/`. Each doc lists its own code paths.

**Last verified against commit `ba00017`.**

## Docs

| Doc | What it covers |
|---|---|
| [architecture.md](architecture.md) | <ul><li>Components, process model and data flows</li><li>Repo map</li><li>Install and data locations, Windows integration</li><li>Security model, design decisions, known limitations</li></ul> |
| [host.md](host.md) | `omp-desktop-host` and its crates `omp-registry`, `omp-history`, `omp-pty`:<ul><li>Lifecycle and single instance</li><li>Tray and autostart</li><li>Data directory and logging</li><li>Registry polling and the session merge</li><li>Bridge server</li><li>PTYs</li><li>Toasts and GUI activation</li><li>Unread marks</li><li>History index</li><li>Settings</li><li>CLI flags and environment variables</li></ul> |
| [protocol.md](protocol.md) | The complete wire reference:<ul><li>Host⇄GUI WebSocket: auth, envelope, every method and event, binary PTY frames</li><li>Host⇄bridge named-pipe NDJSON</li><li>Data file schemas (`host.json`, `settings.json`, `unread.json`, `host-state.json`, overlays)</li><li>How Collab is used</li></ul> |
| [bridge.md](bridge.md) | The `omp-desktop-bridge` extension:<ul><li>Activation, discovery and auth</li><li>Each capability and the OMP internals it uses</li><li>Command routing</li><li>Snippets and cost</li><li>Browser target</li><li>Limitations</li><li>Registration in `~/.omp` configs</li></ul> |
| [gui.md](gui.md) | The Tauri shell and React frontend:<ul><li>Layout and state stores</li><li>Host client</li><li>Left pane</li><li>Session view: Collab join and rejoin, composer, dialogs, model hub, snippets, agents</li><li>Keybindings and command palette</li><li>Settings view</li><li>Window lifecycle</li><li>`packages/collab-client` and the ported collab-ui</li></ul> |
| [right-panel.md](right-panel.md) | The right-panel tabs:<ul><li>Changes: Uncommitted and Branch/PR scopes</li><li>Files</li><li>Terminal</li><li>Raw OMP: key encoding and ConPTY quirks</li><li>Browser: per-session WebView2, CDP, pane pool, relay toggle</li><li>PR status: branch lookup, separate panes and shared persistent sign-in profile</li></ul>Also: path confinement, file watching, and the Tauri commands behind these tabs. |
| [development.md](development.md) | <ul><li>Prerequisites</li><li>Running in dev</li><li>The isolated test host</li><li>Test tools: `omp-test-session`, bridge harnesses, host smoke</li><li>Checks to run</li><li>Testing safety rules</li><li>Build quirks</li></ul> |
| [release-and-install.md](release-and-install.md) | <ul><li>`scripts/build-release.ps1` and the NSIS installer and hooks</li><li>Install, upgrade and uninstall behavior</li><li>GUI-only hot swap</li><li>`~/.omp` config rollout and rollback</li><li>Troubleshooting</li></ul> |
| [`../AGENTS.md`](../AGENTS.md) | Rules for coding agents: which doc to update, testing safety, build quirks. |

## Where is X?

| Question | Doc section | Code |
|---|---|---|
| How do the pieces fit together? | [architecture.md#process-model](architecture.md#process-model), [#data-flows](architecture.md#data-flows) | `crates/omp-desktop-host/src/main.rs`, `app/src-tauri/src/lib.rs`, `bridge/omp-desktop-bridge.ts` |
| Where does the live session list come from? | [host.md#registry-polling](host.md#registry-polling), [host.md#sessions-merge](host.md#sessions-merge), [protocol.md#livesession](protocol.md#livesession) | `crates/omp-registry/src/registry.rs`, `crates/omp-desktop-host/src/sessions.rs`, `hub.rs run_merger` |
| How does the GUI talk to the host? How do I add a host method? | [protocol.md#host-gui-websocket](protocol.md#host-gui-websocket), [protocol.md#methods](protocol.md#methods), [gui.md#host-client](gui.md#host-client) | `crates/omp-desktop-host/src/ws.rs` (`dispatch`, `Conn::request`), `app/src/host/{client,types}.ts` |
| How does the GUI find or start the host? | [gui.md#tauri-shell](gui.md#tauri-shell), [host.md#lifecycle](host.md#lifecycle) | `app/src-tauri/src/host_bootstrap.rs`, `crates/omp-desktop-host/src/config.rs` |
| Where does the chat transcript come from? Why does a session rejoin? | [gui.md#session-view](gui.md#session-view), [gui.md#collab-client](gui.md#collab-client), [protocol.md#collab-usage](protocol.md#collab-usage) | `app/src/session/runtime.ts`, `packages/collab-client/src/`, `app/src/collab-ui/` |
| What does Enter / Alt+Enter / `/cmd` send? | [gui.md#composer](gui.md#composer), [bridge.md#command-routing](bridge.md#command-routing) | `app/src/session/Composer.tsx`, `bridge/omp-desktop-bridge.ts` |
| How do model, role or thinking changes reach `omp`? | [bridge.md#capabilities](bridge.md#capabilities), [protocol.md#bridge-methods](protocol.md#bridge-methods) | `bridge/omp-desktop-bridge.ts`, `app/src/session/ModelHub.tsx`, `app/src/session/bridge.ts` |
| Why is a session's bridge not connecting? | [bridge.md#discovery-and-auth](bridge.md#discovery-and-auth), [host.md#bridge-server](host.md#bridge-server), [release-and-install.md#troubleshooting](release-and-install.md#troubleshooting) | `crates/omp-desktop-host/src/bridge.rs`, `%LOCALAPPDATA%\OmpDesktop\logs\host.log`, `/desktop-bridge` in the TUI |
| Snippets or session cost | [bridge.md#snippets](bridge.md#snippets), [bridge.md#cost](bridge.md#cost) | `bridge/omp-desktop-bridge.ts` (`snippetDirs`, `CostTracker`), `app/src/session/SnippetsPicker.tsx` |
| How is a new or resumed session launched? | [host.md#spawning-omp](host.md#spawning-omp), [protocol.md#overlays](protocol.md#overlays) | `crates/omp-desktop-host/src/hub.rs spawn_omp`, `app/src/shell/NewSessionDialog.tsx` |
| Previous sessions list and read-only transcript | [host.md#history-index](host.md#history-index), [protocol.md#transcript](protocol.md#transcript) | `crates/omp-history/src/`, `app/src/shell/PreviousSessions.tsx`, `app/src/session/TranscriptView.tsx` |
| Toasts and what a click does | [host.md#toasts](host.md#toasts), [host.md#gui-activation](host.md#gui-activation) | `crates/omp-desktop-host/src/{toast,activation,integration}.rs`, `hub.rs toast_with` |
| Unread dot | [host.md#unread](host.md#unread), [protocol.md#ui-viewing](protocol.md#ui-viewing) | `crates/omp-desktop-host/src/unread.rs`, `app/src/shell/SessionTree.tsx` |
| Left pane, grouping, "Show terminal" | [gui.md#left-pane](gui.md#left-pane) | `app/src/shell/{LeftPane,SessionTree,SessionMenu}.tsx`, `app/src-tauri/src/terminal_window.rs` |
| Keybindings and command palette | [gui.md#keybindings-and-palette](gui.md#keybindings-and-palette) | `app/src/state/{keys,builtinActions}.ts`, `app/src/shell/CommandPalette.tsx` |
| Where settings are stored | [gui.md#settings-view](gui.md#settings-view), [protocol.md#settings-json](protocol.md#settings-json), [host.md#settings](host.md#settings) | `app/src/state/settings.ts`, `crates/omp-desktop-host/src/settings.rs` |
| Changes tab (diffs, base, PR) | [right-panel.md#changes](right-panel.md#changes) | `app/src-tauri/src/panes/{git,branch,pr}.rs`, `app/src/panes/changes/` |
| Files tab and editor | [right-panel.md#files](right-panel.md#files) | `app/src-tauri/src/panes/{fs,watch}.rs`, `app/src/panes/{files,editor}/` |
| Terminal and Raw OMP tabs | [right-panel.md#terminal](right-panel.md#terminal), [right-panel.md#raw-omp](right-panel.md#raw-omp), [host.md#ptys](host.md#ptys) | `crates/omp-pty/`, `crates/omp-desktop-host/src/ptys.rs`, `app/src/panes/terminal/` |
| Embedded browser and the relay toggle | [right-panel.md#browser](right-panel.md#browser), [bridge.md#browser-target](bridge.md#browser-target) | `app/src-tauri/src/browser_pane.rs`, `app/src/panes/browser/{BrowserTab.tsx,PaneSlot.tsx,manager.ts}` |
| PR status tab, lookup and shared sign-ins | [right-panel.md#pr-status](right-panel.md#pr-status), [architecture.md#runtime-locations](architecture.md#runtime-locations) | `app/src/panes/browser/{PrTab.tsx,PaneSlot.tsx,manager.ts}`, `app/src/panes/{RightPanel.tsx,branch.ts}`, `app/src-tauri/src/panes/pr.rs`, `app/src-tauri/src/browser_pane.rs` |
| Adding a Tauri command (permissions) | [gui.md#tauri-shell](gui.md#tauri-shell), [right-panel.md#tauri-commands](right-panel.md#tauri-commands) | `app/src-tauri/build.rs`, `app/src-tauri/capabilities/default.json`, `app/src-tauri/src/lib.rs` |
| Tray menu and login autostart | [host.md#tray-and-autostart](host.md#tray-and-autostart) | `crates/omp-desktop-host/src/{tray,integration}.rs` |
| Host CLI flags and environment variables | [host.md#cli-flags](host.md#cli-flags), [host.md#environment-variables](host.md#environment-variables) | `crates/omp-desktop-host/src/config.rs` (`USAGE`) |
| Files on disk and registry keys | [architecture.md#runtime-locations](architecture.md#runtime-locations), [protocol.md#data-files](protocol.md#data-files) | `config.rs Paths`, `window.rs`, `browser_pane.rs` |
| Security: tokens, pipe ACLs, capabilities | [architecture.md#security-model](architecture.md#security-model) | `ws.rs check_handshake`, `bridge.rs handle`, `secrets.rs`, `win.rs` |
| Running the app in dev without touching real sessions | [development.md#running-dev](development.md#running-dev), [development.md#isolated-test-host](development.md#isolated-test-host), [development.md#testing-safety-rules](development.md#testing-safety-rules) | `app/vite-dev-host.ts`, `crates/omp-devtools/src/bin/omp-test-session.rs` |
| Which tests and checks to run | [development.md#test-tools](development.md#test-tools), [development.md#checks](development.md#checks) | `crates/*/tests/`, `bridge/test/`, `crates/omp-desktop-host/smoke/host-smoke.mjs` |
| Build quirks | [development.md#build-quirks](development.md#build-quirks) | `Cargo.toml`, `app/src-tauri/Cargo.toml`, `crates/omp-desktop-host/build.rs` (exe manifest) |
| Building or installing a release | [release-and-install.md#building-a-release](release-and-install.md#building-a-release), [release-and-install.md#install-upgrade-uninstall](release-and-install.md#install-upgrade-uninstall) | `scripts/build-release.ps1`, `app/src-tauri/tauri.release.conf.json`, `app/src-tauri/nsis/hooks.nsh` |
| Swapping only the GUI exe | [release-and-install.md#gui-only-hot-swap](release-and-install.md#gui-only-hot-swap) | — |
| `~/.omp` config changes (bridge, `collab.autoStart`) and rollback | [release-and-install.md#omp-config-rollout](release-and-install.md#omp-config-rollout), [bridge.md#registration-in-omp-config](bridge.md#registration-in-omp-config), [release-and-install.md#rollback](release-and-install.md#rollback) | `~/.omp/agent/config.yml`, `~/.omp/profiles/<p>/agent/config.yml` |
| Why was it built this way? What doesn't work? | [architecture.md#design-decisions](architecture.md#design-decisions), [architecture.md#known-limitations](architecture.md#known-limitations) | — |
| Open bugs, cleanup items, planned follow-ups | [../follow-ups-and-features/known-bugs.md](../follow-ups-and-features/known-bugs.md) | `follow-ups-and-features/` |
