# GUI: Tauri shell and frontend

The GUI is the window you look at. It is a Tauri v2 app (`omp-desktop.exe`) that hosts a React 19 + Vite frontend in one WebView2 window. It does not discover sessions, own terminals, or show toasts itself. It connects to the background host over a token-authenticated localhost WebSocket for all of that (see [architecture](architecture.md#process-model)). It also joins each session's Collab room directly, as an encrypted guest, to render the live transcript. This page covers the Rust shell (`app/src-tauri`), the frontend shell, the state stores, the left pane, the session view, keybindings, settings, the `@omp-desktop/collab-client` package, and the ported collab-web UI. The right panel (Changes, Files, Terminal, Todos, Raw OMP, Browser, PR status) has its own page: [right-panel.md](right-panel.md).

**Source of truth**
- Tauri shell: `app/src-tauri/src/{main.rs,lib.rs,window.rs,host_bootstrap.rs,omp_cli.rs,terminal_window.rs,paths.rs,updates.rs,release_updates.rs,web_assets.rs,gui_log.rs,drop_files.rs}`, `app/src-tauri/{tauri.conf.json,tauri.release.conf.json,build.rs,capabilities/default.json}`
- Frontend entry: `app/src/{main.tsx,App.tsx}`, `app/index.html`, `app/vite.config.ts`, `app/vite-dev-host.ts`
- Host link: `app/src/host/{client.ts,platform.ts,ompCli.ts,stt.ts,guiLog.ts,types.ts,index.ts}`
- State: `app/src/state/{index,activationCore,sessions,groups,groupStatusCore,folderFocus,folderFocusCore,restore,history,settings,combo,hold,keys,builtinActions,dictation,dictationCore,ui,notify,updates,usageLimits,modelVisibility,walkthrough,walkthroughCore}.ts`, `app/src/panes/store.ts`, `app/src/panes/terminal/ptys.ts`
- Shell UI: `app/src/shell/*`, styles `app/src/styles/{tokens,base}.css`
- Session view: `app/src/session/*`, vendor logos `app/src/assets/provider-logos/*`
- Ported UI: `app/src/collab-ui/**` (MIT, see `app/src/collab-ui/LICENSE-oh-my-pi`)
- Collab guest library: `packages/collab-client/{src,scripts}/*`

Last verified against commit `d905248` (window lifecycle; other sections as of `3bee9c0` or earlier).

## Layout

```
┌──────────── left (332 px; 260–520) ────┬──── middle (min 340) ────┬──── right (38 %; min 300; collapsible) ────┐
│ π OMP Desktop               [⌘ palette] │ SessionView              │ RightPanel (right-panel.md)                │
│ [+ New session  Ctrl+N]                 │  header                  │  Changes · Files · Terminal · Todos ·      │
│ Sessions  n                             │  transcript              │  Raw OMP · Browser                         │
│  ▾ folder-a     (grouped by exact cwd)  │  todo / queue / ask      │                                            │
│    ● title •unread [flags] $0.42 (logo) │  composer                │                                            │
│ ▸ Previous sessions (collapsed)         │                          │                                            │
│ ● Host connected     Mail Updates [⚙]   │                          │                                            │
└─────────────────────────────────────────┴──────────────────────────┴────────────────────────────────────────────┘
  + modals (palette / new session / settings / new worktree / remove worktree) · bottom-right notices · rail button while the right panel is collapsed
```

- Mount: `main.tsx` imports `styles/tokens.css`, `styles/base.css` and `shell/shell.css`, calls `initState()` once, then renders `<App/>`, which renders `<Shell/>` (`shell/Shell.tsx`).
- `Shell` uses `react-resizable-panels` (`Group`/`Panel`/`Separator`). The layout is persisted to `localStorage` under the layout id `omp-shell`.
- The middle and right slots render `SessionView` and `RightPanel` for `shown`, which is the last non-null selection. When the selection is cleared, both slots are hidden (`hidden`), not unmounted, and `EmptyState` / `RightPanelEmpty` show instead. Kept-alive session panes therefore survive a deselect.
- Right-panel collapse:
  - It is stored in `useUi.rightCollapsed`, persisted in `localStorage` key `omp.layout.rightCollapsed`.
  - It is toggled by the action `layout.toggleRight` (default **Ctrl+Alt+B**), by the rail button, or by dragging the panel to 0 px. `onRightResize` syncs a drag back to the store.
- `EmptyState` (`shell/EmptyState.tsx`) changes with the host link:
  - Host unavailable: it shows the error and **Retry now**, which calls `host.reconnect()`.
  - Otherwise it shows "Select a session" (with the live count) or, with no live sessions, "No live sessions" and the hint "Start an OMP session here. Sessions started in a terminal show up on the left when omp's collab.autoStart is on; the OMP Desktop bridge extension adds full controls." ([omp configuration](architecture.md#omp-configuration)), with New session and Command palette buttons.
- Theme: `shell/theme.ts` `useApplyTheme()` sets `<html data-theme="dark|light">` from the `theme` setting. `system` follows `prefers-color-scheme` live. It also applies the other [appearance settings](#appearance) to `<html>`.
  - `styles/tokens.css` defines the design tokens. Dark is the default; `[data-theme="light"]` overrides.
  - `styles/base.css` is the only global reset.
  - `collab-ui/theme.css` maps the ported UI's token names onto these, scoped to `.cu-root` (see [Ported collab-ui](#ported-collab-ui)).

| Frontend dir | Owns |
|---|---|
| `app/src/host/` | Host WebSocket client singleton, Tauri/browser platform adapter, wire types |
| `app/src/state/` | zustand stores, action registry and key dispatcher, notifications |
| `app/src/shell/` | Shell layout, left pane, shared context menu (`ContextMenu.tsx`), modals (palette, new session, settings), notices, theme |
| `app/src/session/` | Middle pane: Collab runtime, live session pane, composer, model hub, model switcher, vendor logos, snippets, todo strip, previous-session transcript |
| `app/src/assets/` | Bundled static assets imported by the frontend (`provider-logos/`: [vendor logos](#vendor-logos); `fonts/`: Inter Variable, [Appearance](#appearance)) |
| `app/src/collab-ui/` | MIT port of oh-my-pi collab-web: transcript, tool renderers, Agent Hub and agent view, ask panel, toasts; plus the desktop-only todo plan tree (`todos/`) |
| `app/src/panes/` | Right panel ([right-panel.md](right-panel.md)) |

### Appearance

Settings → General → **Appearance**. `shell/theme.ts` `useApplyTheme()` applies every change live on `<html>` (except `replyFormatting`, which only the bridge reads); `loadSettings()` replaces a stored `theme`, `chatPalette`, `textSize`, `spacing`, `font` or `boldColors` outside the listed values with the default, and any `replyFormatting` other than `true` with absent (off). It also replaces `chatPalette` with the default once per settings file: when the stored `chatPaletteDefault` is not the current default palette (`black`), the palette loads as that default and `chatPaletteDefault` is set to it, so installs updated from an earlier default start on Black too; the file keeps the marker from the next save, and a palette chosen afterwards sticks.

| Setting | Key | Values (default) | Applied as |
|---|---|---|---|
| Theme | `theme` | `system` / `dark` / `light` (`system`) | `data-theme`; `system` follows `prefers-color-scheme` live |
| Color theme | `chatPalette` | see [Chat palettes](#chat-palettes) (`black`, applied once over an earlier stored palette) | `data-chat-palette` |
| Text size | `textSize` | integer 12–20 px (17) | Root font size (inline `font-size` on `<html>`; `base.css` sets 17 px until the settings apply). T3 Code's "interface font size": everything sized in `rem` scales with it. The chrome tokens `--fs-sm` / `--fs` / `--fs-lg` are 0.75 / 0.8125 / 0.9375 rem (12.75 / 13.8 / 15.9 px at 17). Text that used fixed px and is read most is rem equal to its old px at 17: the live composer, plan-feedback and ask inputs and the dictation preview (`session.css` `.sv-input`, `.sv-dictation`, 14 px), the Agent Hub composer (`agents.css` `.ag-chat-input`, 13 px), Previous Sessions times and metadata (`shell.css` `.lp-prev-time`, `.lp-prev-meta`, 11 px) and all tool-card text (`tool-render.css`, 10–12 px). Layout sizes stay in px. The Settings hint shows the resulting chat (0.875×) and interface (0.8125×) sizes |
| Spacing | `spacing` | `compact` / `comfortable` / `relaxed` (`comfortable`) | `--tr-space` = 0.7 / 1 / 1.45 (`tokens.css` default 1) |
| Font | `font` | `inter` / `system` (`inter`) | `data-font`. `inter`: `tokens.css` puts Inter Variable first in `--font-ui` (bundled `assets/fonts/InterVariable.woff2`, SIL OFL 1.1 in `assets/fonts/LICENSE.txt`, `@font-face` in `base.css`, no network), falling back to the Segoe UI stack while it loads; `system`: the Segoe UI Variable stack. Code (`--font-mono`, Cascadia) and the diagram font are unchanged |
| Bold colors | `boldColors` | `semantic` / `accent` / `off` (`semantic`) | `data-bold`; see [Bold colours](#bold-colours) |
| Format replies for the desktop | `replyFormatting` | checkbox, `true` / absent (off) | Not applied by the GUI: the bridge reads it from `settings.json` at each prompt and appends Markdown formatting guidance to the session's system prompt ([bridge.md](bridge.md#reply-formatting)); applies to the next prompt prepared after the setting is saved (300 ms after the change) |

#### Bold colours

`Markdown.tsx` classifies every bold in agent replies while rendering (`transcript/boldKind.ts`, unit-tested in `boldKind.test.ts`) and emits `<strong class="tr-b-<kind>">`; `transcript.css` picks the colour from `data-bold`, so changing the setting re-colours cached HTML without re-rendering.
- Kinds, first match wins: **status** (whole word, any case) `danger` fail, failed, failing, error, errors, broken, blocked, crash; `warn` risk, warning, caution, breaking, deprecated; `ok` done, pass, passed, passes, fixed, works, working, success, succeeded, resolved. Then `num`: the text starts with a digit, optionally after `~ $ + -`. Then `label`: the bold is the first content of its paragraph or list item (blank text and a task checkbox skipped; the paragraph and list-item renderers mark it before the inline pass). Otherwise `default`.
- `semantic`: each kind in its palette token `--md-strong-label|danger|warn|ok|num|default` ([Chat palettes](#chat-palettes)); `accent`: every classified bold in `--md-strong-label`; `off`: every bold in `--md-strong` at weight 650 (the earlier look). Classified bold is weight 700; bold inside headings and table headers keeps their colour in `semantic` and `accent`.
- User (and custom) messages render with `classifyBold={false}`: a bare `<strong>`, weight-only in `semantic`/`accent`. The two modes use separate parsers but share the one 800-entry HTML LRU, with the mode in the key. `<Markdown>` outside the transcript regions (the terminal plan review) inherits the active palette's tokens from `:root` too.

### Chat palettes

Settings → General → Appearance → **Color theme** (`chatPalette`) recolours the **entire app** — sidebar, top bar, session panes, composer, right panel, Monaco editor, xterm terminal, settings, dialogs, transcript, tool cards, syntax highlighting, and diagrams.
- Palettes (each with a dark and a light variant, following `data-theme`): `black` (default; T3 Code's stock theme), `ocean` (T3 Code's Ocean), `omp-titanium` (oh-my-pi's TUI theme, light variant derived), `primer` (GitHub Primer), `catppuccin` (Mocha / Latte), `primer-hc` (GitHub high contrast), `okabe-ito` (colorblind-safe Okabe-Ito hues on the Primer neutrals).
- Scope: `collab-ui/transcript/palettes.css` (imported in `main.tsx` right after `styles/tokens.css`, and also imported by `Transcript.tsx`) declares the full design-token set directly on `:root[data-chat-palette=<id>]` (and `[data-theme="light"]`). Every light block repeats every property its dark block sets so dark values never leak into light mode. App tokens (`--bg`, `--bg-sidebar`, `--surface*`, `--border*`, `--text*`, `--accent*`, `--primary*`, `--focus-ring`, `--scrollbar*`) stay in sRGB hex (`#rrggbb` / `#rrggbbaa`) because the terminal and Monaco themes read them from JS and parse only hex/`rgb()`. The app logo text uses `--accent-fg`.
- Contrast fixes in `shell.css`: a selected Previous Sessions row's time, folder and profile use `--text` mixed 80 % with `--surface-active` across all palettes; under Ocean the notification body uses `--text` mixed 70 % with its surface (≥ 4.5:1 where the palette's muted text is not); the New session key hint on the primary button uses `--primary-fg` at 85 % (border 35 %).
- `collab-ui/theme.css` declares its token bridge (`--fg`, `--bg-inset`, `--ok`, …) on `.cu-root`, which resolves directly against `:root`'s active palette. Default `--hl-*` highlight.js fallback tokens live on `:root` / `:root[data-theme="light"]` in `styles/tokens.css` so `.cu-root` never shadows a palette's `--hl-*` overrides.
- Tokens per palette × theme: app tokens `--bg --bg-sidebar --surface --surface-raised --surface-hover --surface-active --border --border-strong --text --text-muted --text-faint --accent --accent-fg --accent-soft --primary --primary-hover --primary-fg --info --success --warn --danger --teal --purple --focus-ring --scrollbar --scrollbar-hover`, markdown roles `--md-strong --md-code --md-code-bg` (and optionally `--md-user-bg`, the user bubble; Ocean and light Black set T3's message surface, dark Black T3's active-row `#1a1b1b` because its message surface barely separates from the page, others fall back to the accent tint), bold colours `--md-strong-label --md-strong-danger --md-strong-warn --md-strong-ok --md-strong-num --md-strong-default` ([Bold colours](#bold-colours); each ≥ 4.5:1 on the page), `--hl-comment --hl-keyword --hl-string --hl-number --hl-function --hl-attr --hl-type`, diagram colours `--c1`…`--c6` (text and strokes) and `--dg-stroke` (diagram lines/outlines). A shared rule derives the diagram aliases `--muted --warning --error`.
- Contrast: every text role is ≥ 4.5:1 on each background it sits on (page, code block, inline-code chip, user bubble); `--dg-stroke` is ≥ 3:1 on the page and code backgrounds. Upstream values that missed this were shifted in OKLCH with the hue kept (see the comments in `palettes.css`; Ocean's syntax comment, function and type colours; Black's dark accent and light muted, warning and success colours). Black and Ocean user bubbles get their own link and quote colours, `--md-user-link` and `--md-user-quote` (`transcript.css` falls back to `--accent` / `--fg-muted` elsewhere), so text, inline code, links and quotes are ≥ 4.5:1 there; other accent and status colours are not checked on it.
- Colour coding (`transcript.css`, all palettes): headings use `--fg`, agent prose `--fg` at 90 % over `--bg`, list markers `--fg-muted`; links use `--accent`; inline code is `--md-code` on a `--md-code-bg` chip (in the user bubble: `--fg` on a 12 % `--fg` chip); bold follows [Bold colours](#bold-colours); table headers are `--md-strong` on an accent tint; the user bubble is the accent at 12 % (light 8 %) over `--bg`; the blockquote rule is `currentColor` at 35 %; thinking stays muted italic; tool-card status colours come from `--success`/`--danger`/`--warn`.
- Typography and spacing (T3 Code's chat markdown): `.tr-root` is 0.875rem / 1.625 of the [Text size](#appearance) root (14.9 px at the default 17) and centres a 46rem lane (`padding-inline: max(1.5rem, (100% - 46rem) / 2)`); the composer dock (`session.css` `.sv-dock`) and the Agent Hub chat (`.ag-chat`) use the same 46rem lane. Markdown sizes are em of the body: headings 1.43 / 1.29 / 1.14 / 1em (h1 / h2 / h3 / h4–h6, weight 600), fenced code 0.93em (T3's 0.8125rem), inline code 0.85em, list indent 1.43em; thinking, dividers and the "thinking…" shimmer are 0.8–0.84em. Gaps are T3's values × `--tr-space` ([Spacing](#appearance)): blocks (`p ul ol blockquote pre`, table scroll areas, display math) 0.65rem, headings 1.25rem above and 0.5rem below, `li + li` and nested lists 0.25rem, `hr` 1rem; rows `0.5rem` top and bottom (user rows 0.75rem / 0.5rem), tool-only rows stay 1 px. The user bubble is right-aligned, at most 80 % wide, 0.75rem padding, 16 px radius, no border. Tool-card text (`tool-render.css`) is in rem, equal to its old px at the default size. `.tr-md pre` owns the font size and `line-height: 1.5` (the largest value at which Cascadia's box-drawing glyphs join without seams at 12–13 px) and turns ligatures off (`font-variant-ligatures: none`, `calt`/`liga` 0) for all code, so `-->` and `|---` stay literal.
- Tables: `Markdown.tsx` renders every GFM table inside `<div class="tr-table-scroll">` (a `table` renderer extension; the vendored parser has no table override). The wrapper scrolls horizontally (thin scrollbar, `overscroll-behavior-x: contain`); a scroll-driven animation (`animation-timeline: scroll(self inline)` on the registered properties `--tr-fade-l`/`--tr-fade-r`) masks a 1.5rem fade on each edge that has content beyond it, never over the bottom 0.75rem scrollbar strip, and does nothing while the table fits. The table is `width: max-content; min-width: 100%`, body-size text, row rules only (`--border` at 60 %), cells `0.45em 0.75em`, top-aligned, at most 24rem wide with `overflow-wrap: break-word` (so words are not split; only a single token wider than 24rem breaks); header cells are weight 600, `--md-strong`, on a 9 % accent tint, and do not wrap.

## Tauri shell

`main.rs` runs in this order:
1. `omp-desktop.exe --version` (first argument) prints one line, `omp-desktop <version> commit=<40 hex|unknown> dirty=<true|false|unknown>` (the [GUI build stamp](release-and-install.md#gui-build-stamp), same format as the host's `--version`), to stdout and exits `0` before any Tauri, single-instance or WebView2 state exists. The release GUI is a windows-subsystem exe, so the line is visible only through an inherited or redirected stdout (for example `& 'omp-desktop.exe' --version | Write-Output`). Preparing an update runs it once on the newly built exe so Defender's first-run scan happens then, not during the apply's downtime.
2. Helper mode. `omp-desktop.exe --console-window <pid>` prints a console HWND and exits before any Tauri or single-instance state exists. See [Session context menu](#session-context-menu).
3. Then `omp_desktop_lib::run(tauri::generate_context!())` (`lib.rs`; the context is expanded in `main.rs`):
   1. It removes `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, `WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER` and `WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER` from the process environment, so nobody can open a remote-debugging port on the app UI. A **debug** build running as a test instance (`OMP_DESKTOP_INSTANCE`) keeps them, so automation can drive the UI over CDP.
   2. It parses `--open-session` from argv.
   3. It registers `tauri-plugin-single-instance`, except for test instances. It is registered first, so a second launch exits before anything else initializes.
   4. It registers `tauri-plugin-dialog` and `tauri-plugin-opener`.
   5. It manages `window::WindowState`, `browser_pane::BrowserPanes` and `panes::PanesState`.
   6. In `setup` it builds the main window (`window::setup`), then removes `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` again. WebView2 would append it to every later environment, and the browser panes create those.
   7. It wires `on_window_event` and the command handler.

Security (also see [architecture](architecture.md#security-model)):
- `build.rs` declares an app ACL manifest, so every custom command is capability-gated.
- `capabilities/default.json` (`main-ui`) grants the commands and plugin permissions to the webview labelled `main` only. Browser panes in the same window get no IPC.
- `opener:allow-open-url` carries an explicit URL scope: `http://*`, `https://*`, `mailto:*`. Without a scope the plugin rejects every URL (`ForbiddenUrl`).
- CSP (`tauri.conf.json`):
  - `script-src 'self'`.
  - `connect-src` allows IPC, `ws://127.0.0.1:*` (host and its [local Collab relay](#open-on-phone)), `ws://localhost:*` (other local Collab relays; also Vite HMR in dev), any `wss:` endpoint (Collab relays, including a custom `collab.relayUrl`), and `https://my.omp.sh`. CSP host sources cannot name IPv6 literals, so there is no `ws://[::1]` source; collab-client refuses plain `ws://[::1]` links with an explicit error instead ([Collab client](#collab-client)). Tradeoff: [architecture](architecture.md#security-model).
  - `frame-src 'none'`, `object-src 'none'`.
  - `devCsp` has the same `connect-src` (it covers Vite HMR through `ws://localhost:*`) and differs only by `'unsafe-inline'` scripts.
- Cargo: `tauri` with feature `unstable` (multi-webview `Window::add_child`, used by browser panes). The lib crate is named `omp_desktop_lib` (`Cargo.toml`) to avoid the Windows bin/lib name clash.
- Release bundling (`tauri.release.conf.json`) adds the host sidecar `binaries/omp-desktop-host` and the bridge resource. See [release-and-install.md](release-and-install.md).

### Tauri commands

App-level commands registered in `lib.rs`. The pane commands (`fs_*`, `git_*`, `open_in_vscode`, `find_vscode_editor`, `lsp_*`, `*browser_pane*`) are documented in [right-panel.md](right-panel.md#tauri-commands), the speech-to-text commands (`stt_*`) in [Dictation](#dictation). The frontend calls all of these only through `app/src/host/platform.ts` (or `host/ompCli.ts`, `host/stt.ts`, `host/guiLog.ts`, `panes/api.ts`), and the wrappers degrade in a plain browser.

| Command | Args → result | Implementation | Frontend wrapper (browser fallback) |
|---|---|---|---|
| `host_endpoint` | → `{ pid, port, token, startedAt }` (no args) | `host_bootstrap::resolve_endpoint(window::main_on_screen(app))` on a blocking thread | `resolveEndpoint()` (`GET /__omp/host-endpoint`) |
| `list_profiles` | → `string[]` (`default` + `~/.omp/profiles/<p>` dirs containing `agent/`, sorted) | `host_bootstrap::list_profiles` | `listProfiles()` (`GET /__omp/profiles`) |
| `long_paths` | `{ paths }` → same-order long (non-8.3) spellings; unresolvable paths unchanged | `paths::long_paths` (`GetLongPathNameW`, only for paths containing `~`) | `longPaths()` (identity) |
| `read_dropped_image` | `{ dropId, index }` → binary image bytes (`ArrayBuffer`); consumes one native drop entry, rejects unknown/expired/replayed entries and unsupported, nonregular or oversized files | `drop_files::read_dropped_image` on a blocking thread | `readDroppedImage()` (rejects) |
| `feedback_create` | Draft and screenshot count → issue number | `feedback.rs`, [anonymous intake](protocol.md#anonymous-feedback) | `feedbackCreate()` (rejects) |
| `feedback_screenshot` | Selected screenshot and submission metadata → `()` | `feedback.rs`, [anonymous intake](protocol.md#anonymous-feedback) | `feedbackScreenshot()` (rejects) |
| `take_pending_open_session` | → `string \| null` (consumes it) | `window::take_pending_open` | used by `onOpenSessionRequest()` (no-op) |
| `show_main_window` | → `{ found, visible, minimized, focused }` | `window::show_main` (show, restore if minimized, Win32 foreground bring-to-front with `AttachThreadInput` and `TOPMOST`/`NOTOPMOST` fallback) | `showMainWindow()` (`window.focus()`) |
| `app_quit` | → `()` | `window::save_now` then `app.exit(0)` | `quitApp()` (`window.close()`) |
| `gui_log` | `{ line }` → `()`; appends the line (CR/LF stripped, cut to 2 KiB) to `logs\gui.log` | `gui_log::gui_log` on a blocking thread ([GUI log](#gui-log)) | `guiLog()` (`console.info`) |
| `show_terminal` | `{ pid }` → `{ focused, method: "console"\|"console-owner"\|"ancestor"\|"none", exe }` | `terminal_window::show_terminal` | `showTerminalWindow()` (`{focused:false, method:"none"}`) |
| `update_check` | `{ hostCommit }` → `UpdateStatus` (`state: "unavailable"\|"current"\|"available"\|"error"`, `reason`, `checkout`, `installedCommit`, `installedDirty`, `installedVersion`, `latestCommit`, `latestVersion`, `behind`, `commits[{sha, subject}]`, `releases[{version, date, commit, summary, features, changes, fixes}]`, `hostChanged`, `checkedAt`) | `updates.rs` ([release-and-install.md](release-and-install.md)) | `updateCheck()` (`unavailable`, "Updates need the desktop app.") |
| `update_prepare_state` | `{ dataDir }` → `UpdatePrepareState` (`state: "none"\|"preparing"\|"ready"\|"failed"`, `targetCommit`, `mode: "GuiOnly"\|"Full"\|null`, `via: "swap"\|"installer"\|null`, `startedAt`, `finishedAt`, `message`, `logFile`, `applying`), from `<dataDir>\updates\prepare.json`, `stage\manifest.json` and `apply.lock` | `updates.rs` ([release-and-install.md](release-and-install.md#self-update-from-the-gui)) | `updatePrepareState()` (`none`) |
| `update_prepare` | `{ dataDir, commit, force }` → `UpdatePrepareState`; checks `commit` out in the stage worktree (after verifying it is this repository's own linked worktree) and starts its `prepare-update.ps1` in the background (nothing new when that commit is being prepared, or staged unless `force`); rejects `{code, message}` on a refused precondition (test GUI/host, another commit being prepared, an apply running) | `updates.rs` | `updatePrepare()` (rejects) |
| `update_apply` | `{ dataDir, commit, mode: "GuiOnly"\|"Full" }` → `{ statusFile, logFile \| null }`; starts the staged applier with `--expect-commit <commit> --expect-mode <mode>` when the stage is `commit` in `mode`; rejects `{code, message}` otherwise | `updates.rs` | `updateApply()` (rejects) |
| `update_status` | `{ dataDir }` → `UpdateRunStatus \| null` (`<dataDir>\updates\status.json`: `state: "running"\|"succeeded"\|"failed"`, `mode: "GuiOnly"\|"Full"\|null`, `fromCommit`, `toCommit`, `exitCode`, `message`, `logFile`, `startedAt`, `finishedAt`, `timings {readyMs, stopMs, swapMs, hostUpMs, guiConnectedMs, totalMs}`, `rolledBack`; `running` with `apply.lock` not held, still `running` when read again, reads as `failed`, interrupted) | `updates.rs` | `updateStatus()` (`null`) |
| `omp_cli_platform` | → `{ os, arch, rawOs, rawArch, osLabel, archLabel, supported, assetName, installPath, unsupportedReason }` | `omp_cli::omp_cli_platform` (detects OS/arch and maps to `can1357/oh-my-pi` release asset and default install path) | `ompCli.platform()` (rejects) |
| `omp_cli_download` | → `{ version, installPath, assetName, sha256 }`; resolves the supported `can1357/oh-my-pi` release from `omp-cli-compat.json` (fetched live from the desktop repo's `main` branch or `OMP_DESKTOP_CLI_COMPAT_URL`, falling back to the build-time embedded manifest), verifies `SHA256SUMS.txt`, atomically installs binary, emits `omp-cli://download` progress | `omp_cli::omp_cli_download` on a blocking thread | `ompCli.download()` (rejects) |
| `omp_cli_verify` | `{ path? }` → `{ ok, path, version, output, error }`; runs `<omp> --version` (15 s timeout, `CREATE_NO_WINDOW`) to confirm CLI communication | `omp_cli::omp_cli_verify` on a blocking thread | `ompCli.verify()` (rejects) |

Other platform helpers: `pickFolder()` (dialog plugin, `null` in a browser); `revealPath()` (opener `revealItemInDir`); `onWindowFocus()`, which reports native window focus via `getCurrentWindow().onFocusChanged` plus an initial `isFocused()`, or DOM focus/blur in a browser.

### Host bootstrap

`host_endpoint` → `host_bootstrap::resolve_endpoint(launch)` with `launch = window::main_on_screen(app)`:

```mermaid
sequenceDiagram
  participant UI as HostClient (frontend)
  participant T as host_endpoint (Rust)
  participant F as host.json
  participant H as omp-desktop-host.exe
  UI->>T: invoke host_endpoint
  Note over T: launch = main window shown and not minimized (decided in Rust)
  T->>F: read; v==1, port, token, pid alive (OpenProcess/GetExitCodeProcess), TCP connect ≤300 ms
  alt live
    T-->>UI: {pid, port, token, startedAt}
  else stale/missing and launch and no OMP_DESKTOP_HOST_FILE
    T->>H: spawn "--background" (DETACHED_PROCESS|NEW_PROCESS_GROUP|BREAKAWAY_FROM_JOB, retried without breakaway)
    loop every 100 ms, ≤5 s
      T->>F: read_live
    end
    T-->>UI: endpoint or "did not start within 5 s"
  else
    T-->>UI: error ("not running" / "Test host is not running … start it yourself")
  end
  UI->>H: ws://127.0.0.1:<port>/v1?token=<token>
```

- Host file path: `OMP_DESKTOP_HOST_FILE` if set (must be absolute with a file name, else error), otherwise `data_dir()\host.json`.
  - `data_dir()` is `%LOCALAPPDATA%\OmpDesktop`. If that is unset or relative, it falls back to `%USERPROFILE%\AppData\Local\OmpDesktop`, then to `%TEMP%\OmpDesktop`.
- Only `v`, `pid`, `port`, `token` and `startedAt` are parsed. The bridge pipe name and secret are deliberately not read (field list: [protocol](protocol.md#host-json)).
- **The GUI never launches a host while `OMP_DESKTOP_HOST_FILE` is set.** An isolated test host needs its test flags, and a flagless one would list and spawn real sessions (see [host CLI flags](host.md#cli-flags)).
- Launch races: a static `LAUNCH_LOCK` plus a re-check after taking the lock make sure two hosts are never spawned.
- Executable lookup: `omp-desktop-host.exe` next to the GUI exe. Debug builds also look in the workspace `target\debug`.
- The GUI launches a host only while the main window is on screen (`window::main_on_screen`: the `main` window is visible and not minimized), so a GUI hidden to the tray or minimized never resurrects a host the user quit; it still connects to a running one. The frontend cannot decide this: WebView2 keeps `document.visibilityState` `"visible"` while the window is hidden to the tray, and reports `"hidden"` only when minimized (observed WebView2 behavior, not a documented contract). The lookup uses `get_window`, not `get_webview_window`, which returns `None` once a browser pane (child webview) exists.

### Browser dev mode

`npm run dev` (Vite on `http://localhost:1420`, or the port in `OMP_DESKTOP_DEV_PORT`) can be opened in a normal browser. `vite-dev-host.ts` (serve-only plugin) then stands in for the Tauri commands:

| Endpoint | Result |
|---|---|
| `GET /__omp/host-endpoint` | Same liveness checks as Rust (pid alive, port open); 503 if not running. **Never launches a host.** Honors `OMP_DESKTOP_HOST_FILE` from the Vite process env. |
| `GET /__omp/profiles` | Same list as `list_profiles` |
| `GET /__omp/temp-dir` | `{ path }` of `os.tmpdir()` (fallback for `tempFolder()`) |

Requests must be same-origin: the `Host` header must be `localhost:<port>` / `127.0.0.1:<port>` of the running Vite server (`server.config.server.port`), a present `Origin` must match it, and `Sec-Fetch-Site` must be `same-origin`/`none`. Anything else gets 403, so other local pages cannot read the token. The host must accept that origin too: `http://localhost:1420` always, another port only when the host runs with the same `OMP_DESKTOP_DEV_PORT` ([protocol.md](protocol.md#connection-and-auth)). What degrades in a browser: the folder picker (disabled), Show terminal (no-op notice), `long_paths` (identity), Settings → Updates (reports "Updates need the desktop app."), and links (`window.open`). Browser panes need the desktop app ([right-panel.md](right-panel.md#browser)).

### GUI log

`logs\gui.log` under the GUI data root (`window::gui_data_dir`): `%LOCALAPPDATA%\OmpDesktop\logs\gui.log` for the real app (next to the host's `host.log`), `<test instance dir>\logs\gui.log` for a [test instance](#window-lifecycle). Diagnostics only; nothing reads it back.
- **Writer:** `app/src/host/guiLog.ts` `guiLog(event, fields?)`. Fire-and-forget (never throws, callers never await). It formats one line `<ISO-8601 UTC with ms> <event> k=v k=v…`: undefined fields are omitted, strings that are empty or contain whitespace, `"`, `=` or `\` are JSON-quoted, CR/LF are stripped. Lines go to the `gui_log` command one at a time in call order; while 500 lines wait, on a command failure, and in a [browser](#browser-dev-mode), a line goes to `console.info` instead.
- **File** (`app/src-tauri/src/gui_log.rs`, `GuiLogState`): one append handle behind a mutex, opened on the first line (creating `logs\`). Each line is stripped of CR/LF, cut to 2 KiB at a char boundary and written with `\n`. When the file exceeds 5 MiB, at open or before a write (bytes written are tracked), it is renamed to `gui.log.1` (replacing the previous one) and a new `gui.log` starts. If that rename fails (e.g. another process holds `gui.log.1`), the command rejects and nothing is appended to the oversized file; every later line retries the rotation. A failed write closes the handle; the next line reopens it.
- **Never logged:** collab link URLs, room ids, room keys, write tokens, the host endpoint token, `CloseEvent`/`WebSocket` objects, transcript entries and notices. [`ConnectionEvent`](#collab-client) carries none of them.

## Window lifecycle

| Aspect | Behavior (`window.rs` unless noted) |
|---|---|
| Creation | `tauri.conf.json` window `main`: 1440×900, min 960×600, `create:false`, `visible:false`, background `#0a0a0a` (the default Black palette's canvas). `setup()` builds it from config, disables WebView2 browser accelerators, restores saved bounds, starts the bounds saver, then `show()` + `set_focus()`. |
| Browser accelerators | `ICoreWebView2Settings3::SetAreBrowserAcceleratorKeysEnabled(false)` on the main webview: no print (Ctrl+P), native page find, reload (Ctrl+R/F5), save page, Alt+Left, zoom or F12. [Session find](#find-in-session) is app-owned (Ctrl+F). Clipboard, undo and select-all still work. Debug builds still open DevTools with Ctrl+Shift+I (seen in manual testing; unverified against code). |
| Bounds file | `%LOCALAPPDATA%\OmpDesktop\window.json` (a test instance uses `window.json` in its own folder, see below): `{x,y,width,height,maximized}`. Restored only if ≥200×150 and at least a 64 px-wide strip of the title-bar area lands on a connected monitor. Saved 400 ms after the last move/resize (dedicated `window-bounds` thread), on close and on quit; written atomically (`.json.tmp` + rename); skipped while minimized or hidden. A maximized window saves its last normal bounds plus `maximized:true`. |
| Close (X, Alt+F4) | `CloseRequested` → `prevent_close`, save, `hide()`. **The process keeps running.** |
| Show | `show_main` = show + restore if minimized (preserving maximized state) + hardened Win32 foreground bring-to-front (`bring_hwnd_to_foreground`: direct `SetForegroundWindow`, `AttachThreadInput` fallback, `HWND_TOPMOST`→`HWND_NOTOPMOST` Z-order pulse fallback). Triggers: host event `ui.show` (tray Open), `ui.openSession` (toast click / `host.activate`), a second launch. |
| Quit | `app_quit` (save bounds, `exit(0)`). Triggers: action `app.quit` ("Quit OMP Desktop" in the palette), host event `ui.quit` (tray Quit, `host.quit`). Quitting the GUI does not stop the host. |
| Single instance | A second `omp-desktop.exe` exits; the first runs `on_second_instance`: `show_main`, and if argv has `--open-session <id>` / `--open-session=<id>`, stores it in `pending_open` and emits frontend event `open-session`. |
| `--open-session` consumption | `platform.ts` `onOpenSessionRequest()` calls `take_pending_open_session` once at startup and on every `open-session` event; `initState` dismisses any open modal, calls `showMainWindow()`, and passes the id to `openLiveSession()` (select now while clearing any stale follow, or follow until listed and refresh if connected). |
| Test instance | `OMP_DESKTOP_INSTANCE=<suffix>` (`[A-Za-z0-9_-]{1,32}`, others ignored): no single-instance, and all GUI state in one folder (`test_instance_dir`): `<dir of OMP_DESKTOP_HOST_FILE>\gui-<suffix>\`, or `%LOCALAPPDATA%\com.johntorres.ompdesktop\instances\<suffix>\` when that variable is unset. It holds `webview\` (the main window's WebView2 data dir), `browser\` (browser-pane profiles, [right-panel.md](right-panel.md#pane-lifecycle)), `pr-browser\` (the shared PR-pane profile, [right-panel.md](right-panel.md#pr-status)), `logs\gui.log` ([GUI log](#gui-log)) and `window.json`. Debug builds keep the WebView2 debug env vars. Normal instances use Tauri's default WebView2 dir (observed on disk: `%LOCALAPPDATA%\com.johntorres.ompdesktop\EBWebView`). |

Opening a Browser or PR status pane adds a child webview to the main window. Closing to the tray and reopening
still works, and resizing still saves the window bounds, even when the pane is parked behind another tab.

Activation flows from the host side (toasts, tray) are described in [host.md](host.md#gui-activation).

GUI-owned persistent state:

| Where | Key / file | Content |
|---|---|---|
| `%LOCALAPPDATA%\OmpDesktop\` (test instance: its own folder) | `window.json` | Window bounds |
| | `logs\gui.log` (+ `gui.log.1`) | [GUI log](#gui-log): diagnostics lines, rotated at 5 MiB |
| Host `settings.json` (via `settings.get/set`) | whole object | Appearance settings, keybinding overrides, toast prefs ([Settings](#settings)); `modelVisibility` is host-owned and changes only through an approved proposal ([Model visibility](#model-visibility)) |
| WebView2 `localStorage` | `omp-shell` (react-resizable-panels) | Pane sizes |
| | `omp.layout.rightCollapsed` | `"1"`/`"0"` |
| | `omp.transcript.condensed` | `"1"`/`"0"`: [condensed view](#composer) of live transcripts, global |
| | `omp.groups.collapsed` | JSON array of collapsed folder keys (`cwdKey`; a repository group uses its main working tree's key) |
| | `omp.groups.focus` | JSON `{active, folders}`: saved folder-focus batch (`cwdKey`s) and whether non-focused folders are hidden |
| | `omp-desktop:panes:v1` | Per-session panel state; moved between starting/live/previous keys during restore ([Upgrade restore](#upgrade-restore)) |
| | `omp-desktop:restore-applied:v1` | Last applied restore id; prevents reapplying the host's retained report |
| | `omp.updates.seenRun` | `logFile` of the last finished update run already announced with a notice |
| | `omp.walkthrough.completed` | `"1"` once the first-run guided walkthrough has been completed or skipped |
| WebView2 `sessionStorage` | `omp.selected` | `{ref, record?}`; survives page reloads, not app restarts |

## Host client

`app/src/host/client.ts` `HostClient`. The singleton is `host` (`host/index.ts`). The wire format (envelope, methods, events, error codes, binary frames) lives only in [protocol.md](protocol.md#host-gui-websocket).

- **Connect:** `start()` (called last in `initState`):
  1. `resolveEndpoint()`; Rust decides whether a missing host may be launched ([Host bootstrap](#host-bootstrap)).
  2. Open `ws://127.0.0.1:<port>/v1?token=<token>`.
  - Retries immediately on `visibilitychange` → visible, `online` and window `focus`. Showing a tray-hidden window fires neither `visibilitychange` nor a DOM `focus` (observed WebView2 behavior), so the next backoff retry (at most 8 s) connects or launches.
  - `reconnect()` closes with code 4000 and reconnects (Settings → Host, action `host.reconnect`, EmptyState **Retry now**).
- **Status:** `HostStatus { state: connecting | connected | reconnecting | unavailable, error, endpoint, connectedAt, attempts }`, read with `useHostStatus()`. Failures retry after 0.5, 1, 2, 4, then 8 s (capped).
- **Requests:** `host.call<T>(method, params, { timeoutMs })`.
  - Ids are sequential. The default client-side deadline is 60 s (`timeoutMs: 0` disables it); a timeout rejects with `HostError("timeout")`.
  - While disconnected, request frames wait in an outbox keyed by request id and are sent in order when a connection opens. A request rejected before that is removed from the outbox, so a failed call is never sent later.
  - Failures reject with `HostError { code, message }`. Every failed connection attempt (socket close or failed endpoint lookup) rejects every pending call, queued ones included, with `disconnected`.
  - `bridgeCall(instanceId, method, params)` = `host.call("bridge.call", …, { timeoutMs: 0 })`: no client-side deadline, so the host's per-method [`bridge.call` deadlines](protocol.md#bridge-call) apply and a slow call ends with the host's `timeout` ([bridge methods](protocol.md#bridge-methods)).
- **Events:** `host.on(event, cb)`, typed by `HostEvents` in `types.ts`. A throwing handler is logged and does not break other handlers.
- **PTYs:**
  - `host.onPty(ptyId, onData, { onReattach, onReattached })` receives output frames.
  - `host.ptyInput(ptyId, bytes|string)` sends input and **returns false, dropping the input, while disconnected**.
  - The client tracks `pty.attach/resize/detach/kill` params. After a reconnect it re-attaches every attached PTY at its last size: it calls `onReattach` before and `onReattached` after the replayed scrollback (used by [right-panel.md](right-panel.md#terminal)).
- **Viewing:** `host.setViewing({instanceId, focused})` sends [`ui.viewing`](protocol.md#ui-viewing) only on change and re-sends the last value after every connect. See [Unread dot](#unread-dot).
- **Error text:** `state/notify.ts` `describeError()` maps codes to text:
  - `composer_busy` → "The terminal has an unsent draft…"
  - `session_unavailable`/`no_bridge` → "no OMP Desktop bridge connected"
  - `editor_not_active`/`editor_unavailable`
  - `session/format.ts` `describeError()` instead appends `(code)`.

## State stores

All frontend state is module-level. React reads it through zustand hooks or `useSyncExternalStore`.

| Store | File | Holds |
|---|---|---|
| `useSessions` | `state/sessions.ts` | `live: LiveSession[]`, `loaded` (first list arrived), `selected: SessionRef \| null`, `follow` (pending selection by `ptyId`/`instanceId`) |
| `useHistory` | `state/history.ts` | Previous-sessions list: `expanded`, `query`, `items`, `total`, `loading`, `error`, `known` (every record seen, by path) |
| `useDictation` | `state/dictation.ts` | `DictationCore.state`: `phase` (`idle \| starting \| listening \| stopping`), `sessionId`, `mode` (`hold \| toggle`), `partial`, `level`, `finishing` (session whose Send waits for its dictation); plus `note` (last stop/error message for a composer) and `download` (last `stt://download` event) ([Dictation](#dictation)) |
| `useSettingsStore` | `state/settings.ts` | `settings`, `loaded` |
| `useWorktreeInfo` | `state/groups.ts` | `info`: git facts per session folder (`cwdKey` → `{toplevel, mainRoot, linked}`) from `git_worktree_info` ([Live sessions](#live-sessions)) |
| `useUpdates` | `state/updates.ts` | `status` (last `update_check` result), `checking`, `prepare` (last `update_prepare_state`/`update_prepare` result), `prepareError`, `run` (last `update_status` result), `applying`, `applyError`, `pendingApply` (`{commit, mode}` of "Update when ready") ([Updates](#updates)) |
| `useBroker` | `state/broker.ts` | `status`: the host's [BrokerStatus](protocol.md#brokerstatus), `null` before the first `broker.status` reply or against a host without it ([Auth broker](#auth-broker)) |
| `useModelVisibility` | `state/modelVisibility.ts` | `policy` (approved), `proposals` (pending, oldest first), `policyError`, `loadError`, `loaded`, `revision` (bumped when the approved policy changes) ([Model visibility](#model-visibility)) |
| `useUsageLimits` | `state/usageLimits.ts` | `result` (last [`usage.accounts`](protocol.md#usage-accounts) reply, `null` before the first), `loading`, `error` ([Usage limits](#usage-limits)) |
| `useUi` | `state/ui.ts` | `modal: "palette" \| "newSession" \| "settings" \| "newWorktree" \| "removeWorktree" \| "renameSession" \| "phoneLink" \| "speechSetup" \| null`, `renameSource` (live-session snapshot targeted by the open Rename dialog), `phoneSource` (live-session snapshot targeted by the open [Open on phone](#open-on-phone) dialog), `worktreeSource` (`{cwd, mainRoot, placement}` of the open New worktree dialog), `removeWorktreePath` (toplevel of the open Remove worktree dialog), `settingsTab` (tab the Settings dialog opens on; `null` = its own choice), `modelSource` (live session Settings → Models previews first), `visibilityReview` (proposal id of the open [visibility review](#model-visibility-review), independent of `modal`), `overlays` refcount, `rightCollapsed`, `transcriptCondensed` |
| `useNotices` | `state/notify.ts` | Shell notifications |
| `useWalkthrough` | `state/walkthrough.ts` | `active`, `stepIndex`, `completed`, `source` (`"first-run" \| "manual"`), `autoChecked`: first-run guided walkthrough state (`WalkthroughOverlay.tsx` + `WalkthroughDemoData.ts`). Starts with a centered arrow-key navigation intro, steps left → middle → right with target-following coaching cards (`computePopoverPosition`), and finishes with a `/login` composer step. Auto-starts once on first install after `OmpCliSetup` is clear; replayable anytime from Settings → Appearance → **Onboarding & help** or Command Palette (`app.walkthrough`). |
| host status | `state/index.ts` `useHostStatus()` | `host.status` via `useSyncExternalStore` |
| action registry | `state/keys.ts` | Handler stacks ([Action registry](#action-registry)) |
| `sessionRuntimes` | `session/runtime.ts` | Collab guests per live session ([Collab join, rejoin and LRU](#collab-join-rejoin-and-lru)) |
| drafts, sent-message recall, cost, usage, image viewer | `session/drafts.ts`, `session/recall.ts`, `session/bridge.ts`, `collab-ui/lib/image-viewer.tsx` | Per-session composer drafts, the last sent text for ↑ recall, bridge cost and subscription-usage caches, the open image |

`SessionRef` = `{ kind: "live", instanceId } | { kind: "previous", path, profile }` (`host/types.ts`).

### initState wiring

`state/index.ts` `initState()` (idempotent) does, in order:
1. `initSessions()`: subscribes [`sessions.changed`](protocol.md#event-sessions-changed) → `applyLive`, and [`bridge.state`](protocol.md#event-bridge-state) → patches that row's `bridge`; both apply after the connection's [restore gate](#upgrade-restore).
2. `initWorktreeInfo()` (`state/groups.ts`): whenever `useSessions.live` changes, looks up the folders not seen yet ([Live sessions](#live-sessions)).
3. `registerBuiltinActions()`, `installKeyDispatcher()`, `initUpdates()` ([Updates](#updates)), `initBroker()` ([Auth broker](#auth-broker)), `initHandoff()` ([Usage-limit handoff](#usage-limit-handoff)), `initDictation()` ([Dictation](#dictation)) and `initModelVisibility()` ([Model visibility](#model-visibility)).
4. On every transition to `connected`: create the restore gate, then `refreshSessions()` after it settles; independently `loadSettings()`, `refreshBrokerStatus()`, `refreshModelVisibility()` and `reloadHistory()` if the Previous section is expanded.
5. When the sorted set of live `sessionId`s changes: `refreshHistory()` after 500 ms, because the host's history list excludes live sessions.
6. `ui.openSession` and `onOpenSessionRequest` → `closeModal()` + `showMainWindow()` + `openLiveSession(id)`; `ui.show` → `showMainWindow()`; `ui.quit` → `quitApp()`.
7. Viewing reports ([Unread dot](#unread-dot)).
8. `host.start()`.

### Sessions and selection

`applyLive(next)` (`state/sessions.ts`) runs on every list or `sessions.changed`:
- **Follow:** `follow.ptyId`, `follow.pid` or `follow.instanceId` selects the matching row (same `ptyId`, live-row `pid`, or `instanceId`) as soon as it appears. A follow by `ptyId` or `pid` stays armed until the row's `status` is `live`. A follow by `pid` is bounded: it expires 30 s (`PID_FOLLOW_MS`) after it was set (the returned pid may be a `.cmd`/`.ps1` launcher's and never get a row, and could later be reused), and any user selection (`selectSession`) cancels it. Internal re-selection (`applyLive`, vanish grace, upgrade restore) uses `setSelected` and keeps it.
- **Starting → live:** a GUI-started session is first listed as a `starting` row. The host replaces it with the registered row, which has the same `ptyId` and a new `instanceId`; selection follows that successor. Before publishing the new list/selection, `applyLive` moves the right panel from `live:pty:<N>` to `live:<instanceId>`. An existing destination wins and the old key is removed, including outside upgrade restore.
- **Vanish grace:** a selected live row that disappears stays selected for `VANISH_GRACE_MS` = 3 s, because registry rows can flap. After that:
  - If its transcript path is known (from the row's `bridge.sessionFile`, or the last `bridge.state` cached in `lastBridge`), the selection becomes a read-only **previous** ref and the record is added to `useHistory.known`.
  - Otherwise the selection is cleared.
- **Reload:** a selection restored from `sessionStorage` whose session no longer exists is cleared, except a selected starting id still awaiting its followed PTY.
- `selectSession(ref)` persists `{ref, record}` to `sessionStorage` `omp.selected`. A previous ref carries its record, so the title and cwd are known without a list call.

Launching:
- `launchSession({cwd, profile, resume?})` calls [`pty.spawnOmp`](protocol.md#pty-spawnomp), then `followPty(ptyId)`. When the host opened the session in its own terminal window because a Full update is running (`{ptyId: null, pid, external: true}`; [host.md](host.md#full-update-gate)), it follows the row whose `pid` equals the returned pid instead and shows an info notice "Opened in a terminal window" ("An OMP Desktop update is in progress, so this session runs in its own terminal window and keeps running when OMP Desktop restarts."). When omp runs through a launcher (a `.cmd`/`.bat`/`.ps1` script or an exe shim) that pid is the launcher's, which no registry row carries, so nothing gets selected.
- `resumePrevious({path, profile})` takes the cwd from `useHistory.known`, or else from the `history.transcript` header. It then launches with `resume: path` under that session's own profile and cwd.

Presentation helpers (shared by the left pane, palette and navigation):
- `sessionTitle`: `bridge.title`, else `name`, else "Starting…" / "Untitled session".
- `sessionModel`, `sessionBusy` (`bridge.busy ?? row.busy`), `baseName`.
- `cwdKey`: lower-case, `\` separators, no trailing slash.
- `groupSessions(live, worktreeInfo)` (`state/groups.ts`): pure. Groups by exact folder, nests linked-worktree folders under their main working tree ([Live sessions](#live-sessions)), sorts groups by folder name then key and sessions by `startedAt`, then `instanceId`. `flattenGroups` lists sessions in visual order: a group's own sessions, then its child groups'.
- `orderedSessions()` (`state/groups.ts`) is that visual order, used by Ctrl+1…9 and Ctrl+Tab. It includes sessions of collapsed groups.

### Upgrade restore

`state/restore.ts` creates one non-rejecting promise per host connection (keyed by connection time). It calls
[`host.restore`](protocol.md#host-restore) with a 10 s client deadline before applying that connection's session and
PTY inventory. Lists and incoming session changes, bridge-state updates, PTY inventory updates and PTY exits all
chain on the same gate in arrival order. PTY inventory becomes unloaded on every reconnect until the gated result
arrives, so TerminalTab does not reconcile old ids or auto-spawn a replacement against stale inventory.

A null report, an older host's unsupported method, timeout or disconnect quietly releases the gate without a remap.
A previously applied report is also ignored. For a new report (`panes/store.ts`, `state/sessions.ts`):

- One panes-store pass rewrites terminal ids and the active terminal in **every** persisted panel from old shell ids
  to reopened shell ids. Unmapped ids below the new-run id floor are dropped; newer ids remain. If the active id is
  gone, the first remaining terminal is selected.
- An old omp panel moves to the new starting key `live:pty:<N>` for a resumed process, to an already-live session's
  key if no spawn was needed, or to `prev:<journal path>` when a skipped/failed entry still has a journal. Resumed
  state overwrites its starting destination; an existing already-live/previous destination wins. With no usable
  destination (including no journal), the old key is deleted. Restored shells from a deleted panel are unclaimed and
  can be adopted by today's same-cwd terminal reconciliation.
- A current **live** selection is mapped when it names a saved instance; with no selection, the host's saved
  selection supplies it unless a toast/`--open-session` follow is pending. Resumed selection follows the new PTY
  from starting to live; already-live selection follows the existing instance. Skipped/failed selection opens a
  previous transcript when a path exists, otherwise clears. An existing previous selection is left alone.
- The matching vanished-session timer is cancelled. When the GUI survived the restart and still knows the old
  row, its title/cwd record is remembered for a previous transcript. A resumed session captured mid-turn or waiting
  for input gets an informational notice that it resumed from its last saved message.
- After the apply attempt, store the report id in `omp-desktop:restore-applied:v1`. Reconnects/reloads do not repeat
  the remap or notices. Apply errors are logged to the console; the current implementation still records the id.

This changes persisted **keys and ids**, not the pane-store schema. Wire/report fields and outcomes are defined only
in [protocol.md#host-restore](protocol.md#host-restore); capture/resume semantics are in
[host.md#upgrade-restore](host.md#upgrade-restore). If the 10 s deadline expires, the GUI proceeds without remapping;
an unmarked report can be retried on the next connection.

### History

`state/history.ts`. The section is collapsed on every launch (not persisted).
- Paging: [`history.list`](protocol.md#history-list) with `{query?, offset, limit: 50}`.
- Search is debounced by 200 ms. A generation token drops stale responses.
- `refreshHistory()` re-fetches the loaded range (`max(50, items.length)`) when the section is expanded.
- `forgetPrevious(path)` drops a row whose journal turned out not to exist.
- `fetchRecentSessions(100)` feeds the New session dialog and is independent of the search state.

### Settings

`state/settings.ts`.
- Shape: `{ v: 1, theme: "system"|"dark"|"light", chatPalette: "black"|"omp-titanium"|"primer"|"catppuccin"|"primer-hc"|"okabe-ito"|"ocean", chatPaletteDefault: <a chatPalette value> ([Appearance](#appearance)), textSize: number, spacing: "compact"|"comfortable"|"relaxed", font: "inter"|"system", boldColors: "semantic"|"accent"|"off", replyFormatting?: boolean ([Appearance](#appearance)), keybindings: Record<actionId, combo|null>, toasts: { ask, approval, error, completion }, terminalShell?: string, browser?: { searchUrl?: string }, modelFavorites?: string[] ([Model hub](#model-hub) favorites), slashCommandRecent?: string[] ([slash popup](#slash-command-popup) recency), authBrokerUrl?: string, authBrokerMonitor?: boolean, localRelay?: { enabled?: boolean, upstream?: boolean } (host's local Collab relay and its my.omp.sh bridge; each `false` = off, absent = on; [Settings view](#settings-view)), lsp?: { servers?: LspServerConfig[] } (Files tab language servers, no Settings UI; [protocol](protocol.md#lsp-servers), [right-panel.md](right-panel.md#code-navigation)), speech?: { enabled?: boolean, micId?: string|null } ([Dictation](#dictation): `enabled` `false` turns speech-to-text off, absent = on, read through `speechEnabled(settings)`; `micId` microphone, absent/`null` = Windows default), folderAbbreviations?: Record<string, string> (custom 1–3 character workspace rail tile labels keyed by `cwdKey`, [Left pane](#left-pane)), …unknown keys preserved }`.
- Defaults: theme `system`, chatPalette `black` (with chatPaletteDefault `black`, see [Appearance](#appearance)), textSize `17`, spacing `comfortable`, font `inter`, boldColors `semantic` (each also used for an unknown stored value; textSize for anything but an integer 12–20), no overrides, toasts all `true` (ask, approval, error, completion).
- `loadSettings()` runs on each connect and merges the stored object over the defaults.
- `updateSettings(fn)` applies the change immediately and persists the whole object through `settings.set` after 300 ms. Nothing is persisted until the first load has finished, so defaults never overwrite the stored file.
- The host reads `toasts`, `terminalShell`, `authBrokerUrl`, `authBrokerMonitor` and `localRelay` (and its own optional path keys); the bridge reads `replyFormatting` from the same file. See [protocol](protocol.md#settings-json) and [host settings](host.md#settings).
- `modelVisibility` is host-owned: `settings.get` returns it, but `settings.set` ignores the key and keeps the stored policy, so a whole-object save never rolls back an approval. The GUI reads the policy from `useModelVisibility` ([Model visibility](#model-visibility)), not from this store.
- The store also holds `hostInfo`/`hostInfoError` (the [`host.info`](protocol.md#host-info) result). `refreshHostInfo()` runs after each `loadSettings()` (each connect), after every successful `settings.set` save (so `shellPath` follows the `terminalShell` setting without reconnecting), and when the Settings → Host tab mounts while connected. Helpers: `useHostInfo()` → `{info, error}`; `shellName(exePath)` → the file name without `.exe` (`pwsh`, `cmd`, …); `useShellName()` → `shellName(hostInfo.shellPath)`, or `null` when it is unknown, `null`, or absent (older host).
- `searchUrl(query)` builds the browser-pane search URL from `settings.browser.searchUrl` when `isSearchUrlTemplate` accepts it (contains `%s` and parses as an `http:`/`https:` URL), else from `DEFAULT_SEARCH_URL` = `https://www.bing.com/search?q=%s`; every `%s` becomes the `encodeURIComponent` query.

### Updates

`state/updates.ts` (`useUpdates`) drives the Settings → **Updates** tab and the footer Updates button (`CircleArrowDown`,
which opens Settings directly on the **Updates** tab and shows an accent dot while an update is available or running;
clicking the Settings gear opens **General**). The Updates tab renders consumer-facing versioned release notes from
`release-notes.json` in three layers (**New Features → Changes → Bug Fixes**), with commit SHAs and source details
collapsed under **Technical details**. Updating is two phases: a background **prepare** builds or downloads the new
commit into a stage while the app keeps running, and **apply** (after the user confirms) swaps the staged files in and
restarts in a few seconds. The Rust side, the stage and the applier are in
[release-and-install.md](release-and-install.md#self-update-from-the-gui).
- **Checks:** `checkForUpdates()` calls `update_check` with `host.info.commit` (concurrent calls share one request; a
  rejected call becomes an `error` status). `initUpdates()` checks once `host.info` first loads, then every 30 min.
- **Prepare:** every check (startup, the 30-min timer, **Check now**) that reports `available` calls
  `prepareUpdate(latestCommit)`: it re-reads `update_prepare_state` and calls `update_prepare { dataDir, commit, force }`
  unless any prepare is running or an update is being applied, and, without `force`, unless that commit is already
  staged (`ready`) or failed to prepare (also a failure reported before any `targetCommit` was known). `force` (**Retry**,
  and the re-prepare after a stale stage) prepares again and replaces a ready stage; while an applier still holds
  `apply.lock` a forced call retries after 3 s. Concurrent calls share one request; a rejection is kept as
  `prepareError`.
- **Polling:** whenever `host.info.dataDir` first appears (or changes), `update_status` and `update_prepare_state` are
  read once, so a run that finished while the app was closed (or restarted by it) and a prepare running in the
  background show. While a prepare is `preparing`, `apply.lock` is held or `run.state` is `running`, both are re-read
  every 3 s; a failed read keeps the last one.
- **Apply:** `applyUpdate(commit, mode)` calls `update_apply { dataDir, commit, mode }` with the mode the user confirmed
  (the staged mode, or the planned one from `prepare.json` while preparing; never guessed), then reads
  `update_status`. Until the applier's own status shows (a read still naming the previous run's `logFile` is ignored
  for up to 60 s), the run shows as `running` with that `mode`. A rejection is kept as `applyError`.
- **Update when ready:** `setPendingApply({commit, mode})` (confirmed while that commit is being prepared) applies it as
  soon as the prepare state turns `ready` for it, in this GUI's lifetime only. A stage whose mode differs from the
  confirmed one is not applied ("confirm it again"); a failed prepare drops the pending apply.
- **Notice:** a finished run is announced once with `notify`: "OMP Desktop updated" + `updatedText(run)` ("Updated to
  <sha7> in <readyMs/1000, one decimal> s", the time from the applier's start until the new version was up), or
  "Update failed" + message (plus "The previous version was restored." when `rolledBack`). A failure with exit code 5
  (stale stage) prepares `latestCommit` again when it is already known at that moment (the run is marked announced
  first, so a later check does not retry it). `localStorage` `omp.updates.seenRun` holds the announced `logFile`.
- `scripts/self-update.ps1` remains only for GUIs built before prepare/apply, so their first update still works (it
  runs `update.ps1`, which builds, stages and applies); this GUI never calls it.

### Auth broker

`state/broker.ts` (`useBroker`) mirrors the host's auth broker status ([host.md](host.md#auth-broker)).
- `refreshBrokerStatus()` calls [`broker.status`](protocol.md#broker-status) on every connect; a failure (older host: `unknown_method`) leaves `status` `null`.
- `initBroker()` subscribes [`broker.status`](protocol.md#event-broker-status) → `status`, and [`broker.warning`](protocol.md#event-broker-warning) → an error notice "Auth broker unavailable" with the host's message (shown once per launch whose broker stayed down, also for restored sessions and moves to a terminal).
- `DEFAULT_BROKER_URL` (`state/settings.ts`) = `http://127.0.0.1:8765`, the Settings placeholder.

### Model visibility

`state/modelVisibility.ts` (`useModelVisibility`). App-wide, Desktop-only: which models Desktop pickers offer. The host owns the policy (`modelVisibility` in `settings.json`, default empty: nothing hidden) and is the only generation classifier; the GUI never classifies model names. Policy and response schemas live in [protocol.md](protocol.md#visibility-types).
- `refreshModelVisibility()` reads the approved policy on every connect; `initModelVisibility()` subscribes to live visibility changes. Newer refreshes and live events supersede older refresh replies. `revision` is bumped when the approved policy differs (deep-equal over canonical order); an invalid stored policy shows `policyError` in Settings → Models while the empty policy applies, and a load failure sets `loadError`.
- **Proposals:** every proposal id not shown yet opens the [review dialog](#model-visibility-review) (one at a time, oldest first), whether a session's `desktop_models` skill tool or Settings → Models created it, and also after a reload or reconnect (the initial `get`). A proposal that disappears (approved, cancelled, stale) closes its dialog. Later keeps it pending; Settings → Models lists it with **Review…**.
- **Catalog hook:** `useModelCatalog(instanceId)` loads the host's [catalog result](protocol.md#models-catalog), retaining every model and the visibility decisions, and reloads on `reload()`, a session change and every `revision`, so open pickers follow approvals. It keeps the previous result while reloading and drops superseded replies. `isHidden(model)` tests the exact provider and id (`identityKey` = JSON `[provider, id]`; ids may contain `/`, so `provider/id` strings are never split).
- Helpers: `policyChanges(before, after)` (rule and exception differences), `affectedAssignments(result)` (session model, `@role` models and the Task model of a catalog that the result hides), `selectorModel(models, selector)` (a `provider/id[:level]` selector matched against rows), `visibilityErrorText(err)` (host codes such as `stale_proposal`, `too_many_proposals`, `unknown_method`). Calls: `fetchModelCatalog`, `previewVisibility`, `proposeVisibility` (also adds the proposal and opens its review), `approveVisibility`, `dismissVisibility`.

### Usage limits

`state/usageLimits.ts` (`useUsageLimits`) holds every profile's account quota windows for Settings → **Usage limits** ([Settings view](#settings-view)) and the [New session](#new-session) dialog. Nothing is fetched on connect unless one of those two is open (each re-reads when the host becomes connected).
- `refreshUsageLimits(options?)` calls [`usage.accounts`](protocol.md#usage-accounts) with a 90 s client deadline (the host gives each profile's `omp usage` 45 s, all profiles in parallel). Explicit **Refresh** clicks pass `{ force: true }` so the host invalidates omp's 5-minute usage cache first; tab mount and New session dialog omit `force`. It never rejects and is ignored while a request is in flight (`loading`).
- Success replaces `result` and clears `error`; a failure keeps the previous `result` and sets `error` to the `describeError` text, i.e. the host's message (for example "omp executable not found" for `spawn_failed`, or the `unknown_method` message from an older host).
- `groupUsageByAccount(result)` (pure) lists each distinct account once, plus every profile with an `error` as `failed` (`{profile, error}`):
  - **Identity:** two entries are the same account only with the same `provider` and the same lowercased, trimmed `email`, or, when neither has an email, the same `accountId`, or, when neither has either, the same `credential` (one stored credential that several profiles read through the same auth broker, e.g. a Venice API key). Email wins because a ChatGPT/Codex `accountId` can be a workspace id shared by several users. Entries with none of the three are never merged, and providers never are.
  - `profiles`: the profiles that have the account, in result order, each with its `disabled` cause (a profile counts as disabled only when all its entries for the account are); `fullyDisabled` when every entry is disabled.
  - Shown numbers (`fetchedAt`, `fiveHour`, `sevenDay`, `balances`) and the label come from the non-disabled entry with the greatest `fetchedAt`. Without one the windows and `fetchedAt` are `null`, `balances` is `[]`, and the label is the first non-disabled entry's, else the first entry's.
  - Sorted like the host: `provider`, then label (`null` last).

### Usage-limit handoff

Progress of the usage-handoff extension, relayed by bridge and host ([architecture.md](architecture.md#usage-limit-handoff), [HandoffStatus](protocol.md#handoffstatus); policy in [`../extensions/usage-handoff/README.md`](../extensions/usage-handoff/README.md)). The state is `LiveSession.handoff` (latest status of the session's omp process; `null`/absent against an older host); nothing extra is fetched on connect because `sessions.list`/`sessions.changed` carry it.
- **Banner** (`session/HandoffBanner.tsx`, under the session header in `LiveSessionPane`): hidden for none or `armed`. Tones by phase:
  - Running (`triggered` … `switching`): spinner, phase text, trigger (`window · used% ≥ limit%`, the limit being `hard` once `usedFraction` reached it, else `soft`) and `fromAccount → toAccount`.
  - `reserve` (amber, dismissable): "All accounts over <soft>% — using reserve on <fromAccount>" and the current account's usage (`5h 83% · 7d 41%` from `shortUsed`/`longUsed`).
  - `waiting` (amber, no spinner, not dismissable): "Every account is over the hard limit — waiting for the 5-hour reset", the trigger and usage, and "Resumes on <toAccount> in 1h 23m (14:05) · sending a message cancels the wait" (`resumeAt` as a countdown in `formatReset` style plus local clock time with the weekday when not today, repainted every 15 s by `useNow`), plus the docs list.
  - `cancelled` (neutral, dismissable): "Scheduled resume cancelled — you are driving".
  - `switched` (green, dismissable); `exhausted` and `failed` (red, `failed` with its `error`).
  - A dismissed banner stays hidden until a newer status (another `ts`). Each `worktrees[]` entry is a button that opens its doc in the session's Files tab (`openFileInFiles`, relative to the worktree root when inside it) and expands the right panel; `indexPath` is listed as text.
- **Session list badge** (`handoffBadge`): `handoff…` (warn) while running, `reserve` (warn), `waiting` (warn), `handed off` (success), `limit` (danger, exhausted), `handoff failed` (danger); none for `armed` and `cancelled` (the user is driving again).
- **Notices** (`state/handoff.ts` `initHandoff`, from [`handoff.status`](protocol.md#event-handoff-status)): info "Usage limit reached" on `triggered`; info "All accounts over <soft>%" ("Continuing on <fromAccount> in reserve.") on `reserve`; error "Every account is over the hard limit" ("Work stopped; waiting until <local time> to resume on <toAccount>. Sending a message cancels the wait.") on `waiting`; info "Scheduled resume cancelled" on `cancelled`; info "Usage-limit handoff done" on `switched`; errors on `exhausted` and `failed`.

### Overlays

`useOverlay(active)` increments `useUi.overlays` while `active` is true. `useOverlayActive()` is `modal !== null || visibilityReview !== null || overlays > 0`.
- The browser pane reads it to park its native WebView2 child, which would otherwise paint over HTML popups ([right-panel.md](right-panel.md#browser)).
- Callers: `ContextMenu` (`shell/ContextMenu.tsx`: the session and folder menus in `shell/SessionMenu.tsx`), the folder menu's placement submenu (`PlacementMenu`, `shell/SessionMenu.tsx`), and `useModal()` (`session/modal.ts`). `useModal` is used by the snippets picker, model hub, model switcher, Agent Hub layer and image viewer.
- Shell modals count through `modal !== null`.
- **Any new popup that can overlap the right panel must call `useOverlay` (or `useModal`).**

### Notifications

There are two channels:
- **Shell notices:** `notify(kind, title, message?, action?)` (`state/notify.ts`), shown bottom-right by `shell/Notices.tsx`. At most 4 show; each auto-dismisses after 6 s (10 s when an `action` button is attached). Used for action failures, host errors, Show terminal results and Raw OMP slash-command redirects.
- **Session toasts:** each live pane renders the ported `collab-ui/shell/Toasts.tsx` from `SessionRuntimeView.notices`. These are Collab notices merged with runtime-local `runtime.notify()` messages. Info lasts 4 s, warning 8 s, and errors stay until dismissed; at most 4 are visible.
  - Layering (`session/session.css` `.sv-pane .sh-toasts`, z-index 60): above the pane's overlays (Agent Hub, image viewer, and the snippets picker, model hub and model switcher modals), so a failure reported from an open modal shows at once; below the shell's modals and context menus. Only the toasts take clicks: the container passes them through to whatever lies under it.

## Left pane

`shell/LeftPane.tsx`, top to bottom:
- Brand, Back/Forward arrows (`session.back` / `session.forward`; disabled when there is nothing to go to), and a palette button.
- **Workspace rail + Sessions column** (`.lp-split`):
  - **Workspace rail** (`.lp-rail`, 50 px): top **All** tile (`Layers`, pauses focus while keeping the saved batch), a **Focus batch** tile (`Focus` + count badge, visible when a batch is saved; left-click toggles focus, right-click opens a checkbox picker of all live folders plus **Clear focus batch**), one monogram tile (`resolveFolderMonogram`, preferring any custom 1–3 character entry in `settings.json` `folderAbbreviations` keyed by `cwdKey` and falling back to `folderMonogram`; 3-character labels apply `.is-wide`) per top-level folder with live status count pills (`.lp-rail-status`: green `done` count, blue `working` count, or a two-tone pill when both exist, plus an amber `.lp-rail-dot.is-warn` when any session needs input), and a bottom **New session** (`+`) tile. Left-click a folder tile focuses it; `Ctrl`/`Shift`-click toggles it in the multi-folder focus batch; right-click (or ContextMenu / Shift+F10) opens `FolderMenu` with **Rename…** enabled to customize or reset that folder's rail label (`shell/RenameFolderAbbrevDialog.tsx`). A dashed border (`.is-partial`) marks a repo whose linked worktree is individually focused.
  - **Sessions column** (`.lp-col`): header bar with `Sessions` / `Focused` count (`visible/total` when focused), a `+` button (`session.new`), removable focus chips while focused, and `SessionTree`.
- **Previous sessions**.
- Footer: a host indicator dot and label (connecting / connected / reconnecting / unavailable; click opens Settings), the **Send feedback** envelope, the **Updates** button (`CircleArrowDown`, jumps to Settings → Updates, accent dot `.lp-update-dot` when an update is available or running) and the Settings gear.

### Send feedback

The guided walkthrough highlights the envelope between **Previous sessions** and **Updates**. Click it during the tour to preview a sample report. **Add screenshots** and **Send feedback** are disabled. **Close** returns to the same step. Replay from **Settings → Appearance → Onboarding & help → Start walkthrough**.

Click the envelope and describe a problem or idea. You do not need a GitHub account, GitHub CLI, Git or a model-provider sign-in to send feedback. **Enter** or **Send feedback** creates a **public** [GitHub issue](https://github.com/JohnnyBoy2001/omp-desktop/issues) through the project's service. **Shift+Enter** starts a new line. The first line supplies the title. No account details, transcript or logs are added automatically. The service provider sees your network address for rate limiting.

Paste screenshots into the text box or use **Add screenshots** to select multiple PNGs or JPEGs (10 MiB each). Remove a preview with its × button. There is no image-count limit in the form. Images are stored by the service as selected, including any embedded metadata, and linked publicly from issue comments. Remove private details before sending. [Service quotas](development.md#feedback-service) apply.

If sending stops, keep the dialog open and choose **Retry** or **Retry upload**. The draft stays fixed while retrying. Closing the dialog discards the in-memory draft and upload position, not the public issue or files already posted. On success, **Open issue** opens the GitHub thread.

### Live sessions

`shell/SessionTree.tsx`.
- Groups by exact cwd: `bridge.cwd ?? row.cwd`.
  - **Worktree nesting:** a folder inside a linked git worktree (`git worktree add`) is a child group of its repository's main working tree. The parent group exists even when no session runs in the main working tree; then it holds only child groups. Sessions in the main working tree itself are the parent's own sessions and come first, then the child groups (label: folder name; tooltip: full path). Folders outside git, in a main working tree without linked worktrees in the list, or in a subfolder of a main working tree render as plain groups. Nesting is one level deep.
  - **Worktree type icon:** a group whose git facts say `linked` and whose folder name starts with a recognized type prefix (`worktreeKindOf` in `shell/worktreeKinds.ts`, see [New worktree](#new-worktree)) shows that type's icon instead of the folder icon (`.lp-group-kind .lp-kind-<id>`, `role="img"`, label and SVG `<title>` = the type label). Nothing is stored: the type is read from the folder name each render. Main working trees and folders without a recognized prefix keep the folder icon.
  - **Git facts:** `state/groups.ts` calls [`git_worktree_info`](right-panel.md#tauri-commands) once per new folder (`cwdKey`), batched, and caches the result for the GUI's lifetime; failures (or a plain browser) count as "not a repository". Until a folder's facts arrive it renders as a plain group.
  - Group collapse (both levels) is persisted in `localStorage` `omp.groups.collapsed`.
  - **Scoped hover spines:** root folders render with a raised header (`.lp-group-head.is-root`) and a level-1 containment spine (`.lp-spine-root`); linked worktrees indent inside level 1 with a level-2 spine (`.lp-spine-wt`). Spines stay neutral at rest; hovering a root header or direct root session lights only `.lp-spine-root` in `--accent`, while hovering a worktree header or worktree session lights only that worktree's `.lp-spine-wt`. Each folder header also exposes a hover focus button (`Focus`).
  - **Folder focus:** `filterGroupsByFocus` hides folders outside the active focus batch (`localStorage` `omp.groups.focus`) and filters `orderedSessions()` (`Ctrl+1..9`, next/previous session) to visible sessions. Focusing a main repository includes its nested linked worktrees; focusing a single linked worktree shows only that worktree. Hidden sessions stay live and continue delivering host notifications; an already open session in the middle pane stays open.
  - Each folder header summarizes its sessions (and child groups) with `summarizeGroupStatus` (`state/groupStatusCore.ts`): when any session is done or working, it shows a unified status capsule (`.lp-group-capsule`) with green done count, blue working count (separated by `·` when both are non-zero), and `/ total`; quiet folders show the plain total count. A collapsed group also shows an amber dot when any session needs input.
- A row is one line:

  | Part | Source |
  |---|---|
  | Status icon | `starting` spinner → needs-input alert (`sessionNeedsInput`) → busy spinner (`sessionBusy`) → PR icon of the branch's pull request (below) → idle dot |
  | Title + [unread dot](#unread-dot) | `sessionTitle` |
  | Cost tag, pinned right | `needs input` badge (`sessionNeedsInput`: registry `inputRequired`, or a non-empty bridge [`input`](protocol.md#bridgestate), so a dialog only the omp terminal shows counts too), [handoff badge](#usage-limit-handoff) (`handoff`), Eye icon (`access === "view"`, view-only Collab link), the session cost, then the [model glyph](#vendor-logos) |
  | Tooltip | title, cwd, model/role, profile, PID, "No desktop bridge — controls limited" when `bridge` is null |
- **PR status icon** (idle rows only; a starting, needs-input or busy row keeps its own icon): `useSessionPr(toplevel)` (`panes/branch.ts`) with the toplevel of the row folder's git facts (`useWorktreeInfo`, `cwdKey(bridge.cwd ?? cwd)`). Every row of a repository and the right panel share its `BranchController`, so one [`git_pull_request`](right-panel.md#pull-request-lookup) lookup serves them all; the rows trigger it themselves (`watchPr`: on mount, window focus and every 2 visible minutes, one schedule per repository), with or without the right panel. Desktop app only (`inTauri`); no repository, no PR or a lookup note shows the idle dot. A note (e.g. a CLI timeout while many sessions start) is retried after 5, 15 and 45 s, and at most 2 CLI lookups run at once ([details](right-panel.md#pull-request-lookup)).
  - Icons (14 px lucide, `lp-status lp-status-pr lp-pr-<state>`): `open` `GitPullRequest` green (`--success`), `draft` `GitPullRequestDraft` grey (`--text-muted`), `merged` `GitMerge` purple (`--purple`), `closed` `GitPullRequestClosed` red (`--danger`); the tokens carry GitHub-like values in both themes.
  - `role="img"`, accessible name and SVG `<title>` `PR #<number> <state>: <title>`. Clicking it acts on the row like the rest of it.
- **Cost tag** (`.lp-row-tag`):
  - Cost: `useBridgeCost(instanceId, bridge !== null)`, the header's [cost feed](#live-session-pane). It shows `cost.total` (main + subagents) through `fmtCostTotal` (`≥$x.xx` when `incomplete`) with the `costBreakdown` tooltip (main, subagents, premium requests, "some usage unpriced"); both helpers live in `session/format.ts` and the header uses them too. Its accessible name is `Session cost $x.xx` (`role="img"`).
  - Unknown cost: a muted `—` ("Session cost unknown") while the feed has no value: no bridge has connected, `cost.get` is unanswered, or it failed and no `cost` event has arrived yet. After a bridge disconnects the feed keeps its last value, as in the header.
  - Model glyph: `VendorLogo` (14 px) for `bridge.model.vendor`, with `label` = `<bridge.model.name ?? id> (<bridge.role>)` (no parentheses without a role) as its tooltip and accessible name instead of the vendor name; an unmapped vendor shows the named generic `Cpu` icon. It follows [`bridge.state`](protocol.md#event-bridge-state), so a model switch swaps it at once. Without a bridge model (no bridge, `bridge.model === null`, or a starting row before its bridge joins) an empty, `aria-hidden` 14 px slot (`.lp-row-model-slot`) keeps the amounts aligned.
  - Layout: the title (`.lp-row-name`, `flex: 1 1 0`, at least 24 px) takes what the status icon and tag leave, so the tag keeps its full width first and the title box runs right up to its solid core. The tag's box starts 32 px before its core (-40 px start margin, 38 px start padding); that strip's own background is a gradient from transparent to the row background over the end of the title (24 px + the 8 px gap, so it never reaches the status icon). It is an in-flow background rather than a positioned overlay, so a spinning status icon (a composited animation) can't move it into a layer of its own, where alpha rounding tinted it a shade off the row. When a narrow row can't fit the whole tag (e.g. 220 px, nested worktree group, needs input + view only), only the `needs input` badge shrinks with an ellipsis; the Eye icon, the amount and the glyph are never faded, ellipsized or clipped. 1 px block margins keep the `.is-menu` outline visible.
  - Truncation: an overflowing title is clipped, not ellipsized, and runs under the gradient, so it dissolves into the solid core; titles that end before the gradient look as before. The title's 14 px end padding holds the unread dot (pulled back over its last 8 px with a negative margin) and its 6 px gap, so clipped text runs on beneath the dot, which is positioned and so paints above the in-flow gradient.
  - Background: the row paints `--row-bg` (`--bg-sidebar`; hover `--surface-hover`; selected `--surface-active`) and the tag's core and gradient use the same variable, so they match in every state and theme.
  - It is a plain child of the row with nothing focusable, so clicks and right-clicks on it act on the row.
- Clicking a row selects it. Right-click opens the [context menu](#session-context-menu) and does **not** select or join the session. Right-click on a folder header opens the [folder menu](#folder-context-menu-new-worktree).
- Keyboard (ARIA tree, roving `tabIndex`):
  - ↑/↓, Home, End move.
  - Enter or Space activates the focused item (selects a row, toggles a group).
  - ← collapses an expanded group; from a collapsed child group it moves to the parent group, and from a row to its group. → expands a group.
  - The ContextMenu key or Shift+F10 opens the row menu, or the folder menu on a group header.
- On selection change (including keyboard switching, sessions started from the dialog, toast clicks and `--open-session`), any collapsed ancestor folder/worktree group is expanded (`expandGroupsForSession`) and the selected row is scrolled into view.
- Empty states: "Loading sessions…" before the first list; "No live OMP sessions…" when the list is empty.

### Unread dot

The host owns the unread state ([host.md](host.md#unread)). The GUI only reports what it shows and renders `LiveSession.unread`.
- **Reporting:** `initState` sends `host.setViewing({ instanceId: selected live id | null, focused: windowFocused && document.visibilityState === "visible" })`. It sends again on selection change, native focus change (`onWindowFocus`) and `visibilitychange`. The host clears a mark while a connection reports that session as viewed.
- **Rendering:** `.lp-row-unread` is an 8 px green (`--success`) circle with `role="img"` and `aria-label="Done — new response"`, shown when `isSessionDone(session)` is true (unread and neither working nor awaiting input). It is always laid out and only its visibility toggles, so there is no layout shift. It sits in the title's end padding and stays visible over a long title fading under the [cost tag](#live-sessions).

### Session context menu

`shell/SessionMenu.tsx`, `shell/RenameSessionDialog.tsx`, `shell/PhoneLinkDialog.tsx` + `app/src-tauri/src/terminal_window.rs`.
- **Opening:** right-click on a row, or the ContextMenu key / Shift+F10 on the focused row. The menu shell (`ContextMenu`, `shell/ContextMenu.tsx`, shared with the [folder menu](#folder-context-menu-new-worktree)) is a portal to `document.body`, clamped inside the window, and focuses its first item.
- **Keys and closing:**
  - ↑/↓ (wrapping), Home and End move between the menu's own items (`:scope > [role='menuitem']`). A submenu handles its own keys; the menu ignores keys from inside one except Tab.
  - Esc and Tab close the menu and refocus the row (or folder header).
  - An outside pointer-down, window blur or resize closes it without refocusing.
  - While it is open it registers a `session.interrupt` handler on top of the stack, so Esc closes the menu instead of interrupting a busy session. It also calls `useOverlay(true)`.
- **Rename:** opens the shared Rename session dialog for the clicked row, even if another session is selected. The menu closes and restores row focus before opening the dialog.
  - Without a connected bridge, Rename remains keyboard-focusable but inert (`aria-disabled`), with the note and tooltip "No OMP Desktop bridge".
  - The editor is prefilled with the current session name. Enter saves; Cancel or Esc dismisses without changing the name.
  - Saving uses the existing bridge [`rename`](bridge.md#cap-rename), which persists through OMP's native session-name path. Bridge state updates keep Desktop's session labels in sync with OMP; this is not a GUI-only label override.
  - The palette's **Rename session…** action (`session.rename`) opens the same editor for the selected live session; without a bridge it shows the standard no-bridge info notice instead.
- **Open on phone…:** right after Rename, for every live row. The menu closes and restores row focus, then `openPhoneLink(row)` opens the [Open on phone](#open-on-phone) dialog for the clicked row.
- **Swap profile:** right after Open on phone…, with a flyout submenu (`ProfileSwapSubmenu`, state machine in `shell/swapProfileMenuCore.ts`) listing available profiles (`listProfiles()` merged with live session profiles, `default` first, current profile marked `Current` and disabled; shows "No other profiles" when none exist).
  - Hovering opens the submenu temporarily to the right (or left when near the viewport edge); moving the pointer outside closes it after a short grace period (160 ms), and hovering another parent item closes it immediately.
  - Clicking **Swap profile** (or opening via keyboard Enter/Space/→) pins the submenu open so moving the pointer outside keeps it visible until a profile is chosen, another action runs, an outside click occurs, or Esc is pressed. Clicking the item again while pinned closes it.
  - Neither a bridge nor a PTY: the item stays focusable but inert, with the note "No OMP Desktop bridge".
  - Choosing another profile ends the current session and launches a fresh session in the same working directory under the target profile (`swapSessionProfile` in `state/sessions.ts`). Because OMP profiles isolate auth, settings, and sessions, live context cannot carry across profiles; unless `settings.skipSwapProfileConfirm` is `true`, `shell/SwapProfileDialog.tsx` opens over the window warning that live session context will be replaced, with a **Don't show this again** checkbox on the left, **Cancel**, and a danger **Yes, swap profile** button.
- **Show terminal:**
  - **GUI-started session** (`ptyId != null`): `showPanelTab(ref, "raw")`, `setRightCollapsed(false)`, `selectSession(ref)`. The right panel opens on that session's [Raw OMP](right-panel.md#raw-omp) tab.
  - **Terminal-started session:** `show_terminal { pid }`. The GUI does the focusing, because only the foreground process may move the foreground.
    1. **Console window:** spawn `omp-desktop.exe --console-window <pid>` with `DETACHED_PROCESS` (3 s timeout). It runs `AttachConsole(pid)` + `GetConsoleWindow()`, prints the HWND and exits. A separate process is used because `AttachConsole` changes process-wide state and fails while the caller has a console.
    2. **Pick a window:**
       - The console window's root owner, if visible → `console-owner` (Windows Terminal).
       - Else the console window itself, if visible and not of class `PseudoConsoleWindow` → `console` (classic conhost). ConPTY marks its pseudo window visible, so the class check is required.
       - Else walk the ancestors (Toolhelp snapshot) and take the first visible, unowned, titled top-level window → `ancestor` (e.g. VS Code). The walk stops after 32 levels, at cycles, at a parent created after its child (reused pid), at this process, and at `explorer.exe`, `omp-desktop.exe` and `omp-desktop-host.exe`.
    3. **Focus:** `IsIconic` → `ShowWindow(SW_RESTORE)`, then `SetForegroundWindow`. Success is confirmed by polling `GetForegroundWindow` for up to 500 ms.
    4. **Result:** `exe` is the image name of the window's process. For a classic console that is its client, e.g. `pwsh.exe`.
  - **When not focused:** an info notice "Couldn't bring <exe> to the front." (a window was found) or "Couldn't find a terminal window for this session." (`method: "none"`, also for `pid` 0 or this process).
- **Move to terminal:** between Show terminal and End session, visible only for host-owned sessions (`ptyId != null`),
  including those without a connected bridge. Terminal-started sessions do not show it.
  - A busy session (`busy`) needs two clicks: the first relabels the item "Interrupt and move to terminal" with the
    note "Turn running"; the second starts the move. An idle session moves on the first click.
  - Invokes the host's [`pty.moveToTerminal`](protocol.md#pty-movetoterminal) handoff with no client-side deadline.
    The host stops the old PTY and reopens its journal in a new terminal window ([host behavior](host.md#moving-to-a-terminal)).
  - Success shows an info notice titled "Moved to terminal": "Session resumed in a new terminal window." If the host
    restored an interrupted turn, it adds "The interrupted turn continues." Failures show an error notice titled
    "Move to terminal".
- **End session** (`endSession` in `state/sessions.ts`, styled `ctx-item-danger`):
  - With a bridge: bridge [`session.shutdown`](bridge.md#cap-session-shutdown). omp exits cleanly; the row leaves the live list and the journal stays in Previous sessions.
  - GUI-started session (`ptyId != null`) without a bridge, or whose bridge call fails (for example `unknown_method` from an older bridge): host `pty.kill`.
  - Terminal-started session whose bridge answers `unknown_method`: an error notice telling the user to exit it from its terminal.
  - Neither a bridge nor a PTY: the item stays focusable but inert, with the note "No OMP Desktop bridge".
  - A busy session (`busy`) needs two clicks: the first relabels the item "Interrupt and end" with the note "Turn running"; the second ends it.
  - Failures show an error notice titled "End session". Selection afterwards follows [Sessions and selection](#sessions-and-selection) (vanish grace, starting-row successor).
  - **Keyboard / palette:** `session.end` (**Ctrl+Shift+W**, rebindable in Settings → Keyboard shortcuts) ends the selected live session through the same `endSession` path. Idle sessions end immediately. A busy session (`sessionBusy`, bridge state preferred) opens `shell/EndSessionDialog.tsx` with **Cancel** focused and **Interrupt and end** as the explicit confirmation; the saved conversation is retained. The dialog pins the original instance, process, PTY and session identity, rechecks them before ending, and refuses a disappeared or replaced session or a disconnected host. A late response cannot close a different modal.
  - The shortcut is input-scoped (not captured in terminals/editors), does nothing for a previous session or no selection, and ignores key auto-repeat so holding it cannot end another session. An unbridged, non-host-owned session shows the standard no-bridge notice.

### Folder context menu: New worktree

`FolderMenu` and `PlacementMenu` (`shell/SessionMenu.tsx`), `shell/NewWorktreeDialog.tsx`, `shell/RemoveWorktreeDialog.tsx`, `app/src-tauri/src/panes/worktree.rs` ([commands](right-panel.md#left-pane-worktree-commands)).
- **Opening:** right-click on a folder header (either level), or the ContextMenu key / Shift+F10 on the focused header. Same menu shell, keys and closing as the [session menu](#session-context-menu).
- **Focus on this folder** / **Show all folders** and **Add to focus batch** / **Remove from focus** (above a separator): single-folder focus replaces the saved batch and activates focus (clicking again when sole-focused shows all folders); batch add/remove updates the saved batch in `state/folderFocus.ts`.
- **Rename…** (only when opened from a workspace rail tile, `allowRenameAbbrev`): closes the menu and opens `shell/RenameFolderAbbrevDialog.tsx` (`openRenameFolderAbbrev`) with a live tile preview to set a 1–3 character abbreviation stored in `settings.json` `folderAbbreviations` (`setFolderAbbreviation`), or clear/reset to the automatic `folderMonogram`. Because it is keyed by `cwdKey`, reopening the folder later restores the custom label.
- **New worktree** (`aria-haspopup="menu"`, a chevron): pointer hover, a click, Enter/Space or → opens its placement submenu. Keyboard opening also moves focus to the submenu's first row; hover and mouse clicks leave focus on the item.
- **Disabled** (`aria-disabled`, still focusable, reason shown in the item and its tooltip, no submenu): "Checking git…" until the folder's git facts arrive, "Not a git repository", or "No main working tree" (a bare repository's worktree).
- **Remove worktree…** (danger item, below New worktree): only on a folder whose git facts say `linked` (the folder is in a linked worktree, either its root or a subfolder). Its tooltip is the worktree's `toplevel`. Hovering or focusing it closes an open placement submenu. A click closes the menu and opens the [Remove worktree](#remove-worktree) dialog for that `toplevel`: `openRemoveWorktree(toplevel)`. Main working trees never show it.
- **Placement submenu** (`PlacementMenu`):
  - A `role="menu"` rendered inside the menu's element, so a click in it is not an outside click. It sits right of the menu, or left of it when it doesn't fit, with its first row level with the item, clamped inside the window; it is as wide as its widest row (220–520 px) and scrolls when taller than the window.
  - On every open it calls [`git_worktree_placements`](right-panel.md#left-pane-worktree-commands) `{cwd}` with the group's folder (a synthesized repository group uses its main working tree). A disabled "Loading…" row shows meanwhile; a failure becomes one disabled row with the error text, also in its tooltip.
  - One row per placement, in the command's order: its label, a `sparse` badge when its rule has `sparse`, and below them its path shortened by `shortPath` (`C:\Users\<me>` → `~`). The tooltip is the full path. A placement with a `ruleError` is disabled, with the note "Invalid rule file" and the error in its tooltip.
  - Clicking a row closes both menus (focus back on the folder header) and opens the [New worktree](#new-worktree) dialog: `openNewWorktree({cwd, mainRoot, placement})`, `mainRoot` from the command's result.
  - **Keys:** ↑/↓ (wrapping), Home and End move between its rows. ← or Esc closes it and refocuses the item, and Esc again closes the menu; Tab closes both. ← or Esc on the item closes an open submenu too.
  - While open it registers its own `session.interrupt` handler above the menu's (so Esc closes only the submenu) and calls `useOverlay(true)`.

### Previous sessions

`shell/PreviousSessions.tsx`.
- A collapsible section, collapsed at launch.
- Search box ("Search title or folder"): Esc clears it.
- Newest-first rows: title, relative time, folder name, profile. "Load more (n remaining)" pages in more.
- Clicking selects `{kind: "previous", path, profile}`, which opens the read-only [transcript](#previous-session-transcript).

## Session view

### Panes and keep-alive

`session/SessionView.tsx` renders the middle pane.
- **Live sessions** render as `LiveSessionPane`s wrapped in React `<Activity>`.
  - The last `KEEP_ALIVE` = **4** shown sessions keep their DOM. Hidden panes run no effects and receive no updates, so switching back is instant.
  - `mounted` keeps first-shown order, so kept DOM never moves; `lru` decides eviction.
  - The shown pane is mounted in the same render that selects it (derived state).
- **Registry sync:** `sessionRuntimes.applyLive(live, shownId)` runs only while the host is `connected` and after the first `sessions.list` (`loaded`). Before then, an empty list means "unknown", not "everything exited".
- Panes for sessions that left the registry are unmounted unless shown.
- A **previous** ref renders `TranscriptView`, keyed by path.

### Collab join, rejoin and LRU

`session/runtimeCore.ts` (`SessionRuntime`: join, recovery, view; pure, dependencies injected as `RuntimeDeps`, unit-tested by `runtimeCore.test.ts`) and `session/runtime.ts` (wiring to the host, the Collab client, the bridge, window timers/animation frames and the [GUI log](#gui-log); the LRU registry `sessionRuntimes`). Each live session the user opens gets one `SessionRuntime`, a Collab **guest** created with `connect(link.url, { displayName: "OMP Desktop", onConnection })` from `@omp-desktop/collab-client` ([Collab client](#collab-client)). The relay traffic goes straight from the webview to the session's relay: the host's local relay `ws://127.0.0.1:<port>` for sessions started while it runs (the host's overlays set `collab.relayUrl`), else the omp `collab.relayUrl` or the default `wss://my.omp.sh`; the CSP's `ws://127.0.0.1:*` / `ws://localhost:*` / `wss:` allow them (a `ws://[::1]` relay link is refused by the parser). The host only mints the link ([`session.link`](protocol.md#session-link), [Collab usage](protocol.md#collab-usage)); for a local-relay session it is the loopback form `http://127.0.0.1:<p>/#ws://127.0.0.1:<p>/r/<roomId>.<key>`.

```mermaid
stateDiagram-v2
  [*] --> idle: runtimeFor(id)
  idle --> joining: acquire() → open() (wanted)
  joining --> live: session.link → connect() → welcome + snapshot complete
  joining --> error: link/join failed → retry 1,2,5,10,30 s
  error --> joining: retry timer / registry update
  live --> reconnecting: guest reconnecting / rotation join in flight (old snapshot stays on screen)
  reconnecting --> live: same guest live again (redundant recovery join cancelled) / pending guest live → atomic swap
  live --> gone: row missing from registry
  gone --> joining: row returns (rejoin if room ended)
```

- **Join** (`#join`):
  - Skipped while the row is `starting` (no room yet) or `gone`.
  - Started by `open()` when the view wants the session, or by `updateRegistry()` when the row is `live`, `relayConnected`, and nothing is joined or joining.
  - **Deferred while omp's relay link is down:** with a known row whose `relayConnected` is false, no `session.link` is called (the relay refuses the room until omp is back, 4009 for the host, 4004 for fresh guests); the join waits, counted as outstanding, and `updateRegistry()` starts it once the row reports `relayConnected` again. The row follows omp's flag within a few seconds.
  - The link URL holds the room key and write token. It is passed straight to `connect()` and never stored or logged.
- **Same-generation relay drops need no rejoin.** omp's relay link drops every few minutes (cause unverified, [known bug #18](../follow-ups-and-features/known-bugs.md)); the existing guest re-hellos on its own (`reconnecting`, then a welcome and a fresh snapshot, then `live`) once omp is back in the room.
- **Rejoin** (fresh link + new *pending* guest while the current guest stays displayed), triggered by:
  - the registry `generation` increasing past both the joined guest's and the outstanding join's (never on a lagging lower value; a rotation join in flight is not restarted by later rows);
  - `sessionId` changing under the same `instanceId` (`/new`, `/resume` in that process). A guest or join started before the first registry row (`open()` right after a reload) takes its sessionId from the first row of its generation, so a later change is still caught;
  - the displayed guest ending (`phase === "ended"`, e.g. room rotation or host restart), unless a join is already outstanding or omp's relay link is down (then once it is back);
  - the **reconnect grace**: the current guest staying `reconnecting` for `RECONNECT_GRACE_MS` = 4 s (a zombie room). The timer runs only while the guest is `reconnecting` with no snapshot streaming (`loading === null`), the row is `live` with `relayConnected`, and no join is outstanding (link fetch, pending guest, retry wait, deferred join). It is cancelled whenever one of those stops holding and restarts from zero when they all hold again (relay back, snapshot stalled), so it never kills an in-flight pending guest or jumps a retry wait.

  The pending guest replaces the current one only when its snapshot is complete (`phase === "live"`). **Redundant recovery join:** when the current guest is `live` again while the outstanding join is for its own room (same generation and sessionId), the pending guest is closed, a retry wait or deferral dropped, and the status is `live`. A join's generation is the registry row's until its link reply arrives (the host may mint a link for a newer generation than the debounced row shows), so a link still in flight is left to its reply: same generation and sessionId as the live current guest → dropped as redundant (no guest connected); newer → it proceeds as a rotation. The status stays `live` meanwhile. A rotation join (higher generation or another sessionId) is kept until it swaps in.
- **Retry:** failed link fetches or joins back off 1, 2, 5, 10, then 30 s; the counter resets when the displayed guest is live with no rotation outstanding.
- **Subagent seed** (`#seedSubagents`): the Collab host forwards subagent `bus` frames live but never replays them, and every welcome clears the guest's `progress`/`lifecycle`. So once per welcome (`client.welcomeCount`) of the current or pending guest, while the row has a bridge, the runtime calls bridge [`subagents.get`](bridge.md#subagent-progress) and hands the result to `client.seedSubagents(welcome, progress, lifecycle)`, which fills only ids without live data (a later live frame replaces a seeded entry) and drops a seed overtaken by a newer welcome. A row whose `bridge` turns from null to connected re-seeds both guests. Any failure, including `unknown_method` from a bridge older than the method, seeds nothing until the next welcome or bridge reconnect; failures other than `unknown_method` are logged with `console.warn`.
- **LRU:** `sessionRuntimes.acquire(id)` (called when a pane becomes visible) marks the runtime most recently used and disposes the oldest beyond `MAX_JOINED` = **8**. `applyLive` disposes runtimes whose row vanished unless that session is shown; a shown one turns `gone`.
- **Rendering:**
  - Guests publish a snapshot per frame, i.e. per streamed token.
  - The runtime coalesces these into at most one `SessionRuntimeView` per animation frame (`requestAnimationFrame`), which means ≤60 updates/s, and none while the window is hidden.
  - View fields: `status` (`idle|joining|live|reconnecting|error|gone`), `snapshot`, `client`, `canMutate`, `error`, `notices`.
  - `status` with a displayed guest: `live` while it is live and no rotation join is outstanding; `joining` while it has never been live and has no entries (a `reconnecting`/`ended` first join shows nothing old); `reconnecting` while a join is outstanding or it is `reconnecting`/`ended`; else `joining`.
  - `canMutate` = `status === "live" && !snapshot.readOnly`. Read-only comes from the Collab `welcome` (view link), not from `link.access`.
- <a id="runtime-log-events"></a>**Log events** ([GUI log](#gui-log)); every line has `instance=<instanceId> gen=<generation>` (the generation the event concerns, else the displayed guest's, else the row's; omitted when none is known):

  | Event | Fields | When |
  |---|---|---|
  | `collab.open` / `collab.close` | `role=current\|pending\|closed`, `attempt`; close adds `code`, `reason`, `wasClean`, `willRetry`, `delayMs` | Every relay socket open/close of a guest (`onConnection`, [`ConnectionEvent`](#collab-client)); `closed` = a guest no longer attached (its own `close()`) |
  | `collab.welcome` | `role`, `welcomeCount`, `total` (snapshot entries announced) | Each welcome a guest applies |
  | `collab.live` | `role`, `ms` (since the guest connected or last left `live`) | A guest reaching `live` |
  | `runtime.status` | `from`, `to` | Each published `view.status` change |
  | `runtime.grace` | `action=armed\|fired\|skipped`, `why` (`relay-down`, `loading`, `pending`, `row-not-live`, `no-guest`, `gone`, or the guest phase that cancelled it, e.g. `live`) | Grace timer armed, fired (rejoin), or cancelled/blocked (once per reason while the guest is reconnecting) |
  | `runtime.link` | `action=start\|ok\|error\|defer`, `why` (`open`, `registry`, `rotate`, `ended`, `grace`, `retry`), `ms`, `error` (host error code, never the message) | `session.link` started, resolved, failed, or deferred while omp's relay link is down |
  | `runtime.retry` | `delayMs`, `attempt` | A retry wait scheduled |
  | `runtime.pending` | `action=swap\|cancel-redundant\|ended`, `why` (join reason; for `ended` the guest's ended reason) | Pending guest swapped in, recovery join cancelled, pending guest ended |
  | `registry.relay` | `relayConnected` | The row's `relayConnected` flips |
  | `registry.rotate` | `fromGen`, `toGen`, `sessionChanged` | A rotation rejoin |

### Live session pane

`session/LiveSessionPane.tsx`, top to bottom:

| Part | Behavior |
|---|---|
| Header (`SessionHeader.tsx`) | Connection dot (tooltip: Collab status + bridge mode), title (`bridge.title` → row name → Collab `sessionName` → header title), folder, non-default profile chip, status label when not live, "working", "no bridge", participants (>1), context %, cost, **Open on phone** button (smartphone icon, while the row is `live`; opens the [Open on phone](#open-on-phone) dialog), Agents button with subagent count (highlighted while any run). Dot and label show the *displayed* status (below) |
| Banner | `reconnecting` ("Reconnecting to the session — showing the last known state"), `error` (join error, retrying), `gone` ("omp exited or stopped Collab"); from the *displayed* status (below) |
| Transcript | Placeholder until the snapshot is live: "Starting omp…", "Loading transcript… x/y", "Couldn't join — retrying…", "Joining session…"; then the ported `Transcript` of the entries after the latest [`/clear`](#clear-in-the-live-pane), condensed while the composer's [condensed view](#composer) is on |
| Dock | `TodoPanel`, queue chips, then `AskPanel` (when a UI request is pending and `canMutate`) **or** the plan review panel (bridge `input` holds a `planReview`) **or** `Composer`, preceded by the terminal-dialog notice when it applies |
| Overlays | Session toasts, Agent Hub / agent view, snippets picker, model hub, image viewer |

- `busy` = `snapshot.working || bridge.busy`. `writable` = `status === "live" && (bridge || canMutate)`.
- **Displayed status** (`useDisplayStatus`): a relay drop the guest recovers from by itself takes a few seconds, so the banner and the header's dot/label show `reconnecting` only once `view.status` has stayed `reconnecting` for `RECONNECT_DISPLAY_DELAY_MS` = 3 s without a break; until then they keep the status before it (`joining` if the pane mounted already reconnecting). The episode's start is kept in a ref, reset only when the real status leaves `reconnecting`, so hiding and revealing the pane (`<Activity>`) does not restart the wait: revealed after 3 s the banner shows at once, before that after the rest. `writable`, `canMutate`, the composer placeholder and the transcript placeholder follow the real `view.status`, so the composer locks at once.
- <a id="clear-in-the-live-pane"></a>**`/clear`:** omp's `/clear` keeps the session and its journal; only the bridge reports it, as [`BridgeState.resetBoundary`](protocol.md#bridgestate) ([bridge.md](bridge.md#clear)). `session/resetBoundary.ts`: `useResetBoundary(bridge)` keeps the last value while the row has no bridge (reconnecting), and `entriesSinceClear` drops every snapshot entry up to and including `lastHiddenId` (Collab entries arrive in journal order). The `Transcript` gets only the rest and is keyed by the boundary id, so a clear remounts it at the tail; with nothing after the clear it shows "no activity yet", like a new session. When `lastHiddenId` is not among the entries (the previous session's snapshot during a rejoin) or the bridge predates the field, everything shows. Because the bridge republishes the boundary on every connect, a GUI reload or Collab rejoin hides the same entries. `snapshot.entries` itself stays whole: the todo strip and [Todos tab](right-panel.md#todos) still read the latest plan from it, as omp's todo HUD survives `/clear`, and so does ↑ recall's transcript fallback. Without a bridge (or before its first state) the full transcript shows.
- **Cost and usage feeds** (`session/bridge.ts` `bridgeFeed`): `useBridgeCost(instanceId, bridgeConnected)` seeds once per session with bridge `cost.get`, `useBridgeUsage(instanceId, bridgeConnected)` with `usage.get`, when first used while the session has a bridge; a failed seed is retried by the next component that mounts with a bridge or sees `bridgeConnected` turn true. Both then follow their `cost` / `usage` [bridge events](protocol.md#bridge-events), each through a single shared `host.on("bridge.event")` subscription, and keep the last value per `instanceId`. The header shows `fmtCostTotal` (`≥$x.xx` when `incomplete`) with the `costBreakdown` tooltip (main, subagents, premium requests); the [sidebar rows](#live-sessions) show the same value.
- **Queue chips:** from `bridge.queue` (`steer` / `follow-up` texts). Without a bridge they fall back to the Collab `queuedMessageCount`.
- **Ask:** `AskPanel` answers `snapshot.uiRequests[0]` via `client.answerUiRequest`.
  - A select answers with the exact option label omp sent; an editor answers with the text, submitted verbatim; **Cancel** sends no value.
  - **Context and main question** (`collab-ui/shell/ask-context.ts`, `tools/ask-form.ts` `formContextHtml`/`formMatchesRequest`): omp's Collab host converts HTML-form asks (`{html}`) into per-field requests whose `title` carries only the `<legend>` or `<label>`, omitting surrounding `<p>`, `<ul>`, `<table>`, `<pre>`, etc. `askDisplayFromArgs` recovers the form's top-level context plus any matched `<fieldset>` or `<booldeck>` `<card>` context (omitting controls, `<legend>`, and duplicate title blocks) from `pendingAskArgs(snap)`, and falls back to splitting multi-paragraph plain titles whose final paragraph ends with `?`. `AskPanel` renders the context in a scrollable muted section (`.sv-ask-context`, sanitized by a dedicated DOMPurify allowlist) above the bold primary question (`.sv-ask-title`).
  - **Recommended option** (`collab-ui/shell/ask-recommendation.ts`): the row omp recommends shows an accent ` (Recommended)` suffix, like omp's TUI. Display only: the answer is still the label as sent.
    - The Collab request carries no recommendation (rich single-select `initialIndex` is 0 even without one), so `askRecommendation` reads `questions[].recommended` from the pending `ask` call (omp < 18.18.3): running `activeTools`, then `ask` tool calls in the stream ghost or transcript with no tool result yet (a rejoin clears `activeTools`). `markableCount`, when present, must equal the option count. A question matches either form omp sends:
      - Rich guest dialog: the title equals the question text and the request's leading rows equal its option labels, sanitized and de-duplicated like omp's guest rows (`Retry now (2)`, colliding with `Other (type your own)`/`Chat about this`/`Next →`).
      - Degraded select: the title is the question text, optionally followed by ` (i/n)` progress (multi-select also optionally prefixed `(n selected) `); single-select rows carry omp's ` (Recommended)` on the recommended label (not added twice) and are de-duplicated against `Other (type your own)`; multi-select rows are the labels as-is.
    - A matched question decides alone: only its `recommended` row is marked, and nothing is marked when it has no valid `recommended` or matches disagree. Appended action rows are never marked. A label that itself ends in ` (Recommended)` is rendered as the accent suffix (not doubled) on the recommended row and stays plain label text on any other row.
    - With no match (a subagent's ask, which is not in the main transcript, or another select), a label ending in ` (Recommended)` (omp's degraded/legacy select) shows that ending as the accent suffix; nothing else is marked.
    - HTML-form asks (omp ≥ 18.18.3, `{html}`): omp sends each radio group or single `<select>` as a radio select, starting at its preselected option. When no `questions[]` question matches a radio select, `ask-form.ts` `formChoiceGroups` reads the pending forms' radio groups and single selects with regexes. An option's label is its wrapping `<label>`, else `<label for>`, `aria-label`, `title`, then its value; a select option's label is its text, else its value; disabled options are skipped. A group matches when its labels, de-duplicated against `Other (type your own)`/`Next →`, are the request's rows, optionally followed by omp's Other row. The matched group's explicitly `checked`/`selected` option is marked; nothing is marked without one (a select's implicit first option does not count) or when matches disagree. Checkbox groups and multi-selects are not marked: their preselections arrive as `checkedIndices`.
  - **Stop** shows while busy.
  - "+n more" counts queued requests.
- **Plan review** (`session/TerminalInputPanel.tsx` `PlanReviewPanel`): omp never mirrors its plan review ("Plan mode - next step") to Collab guests, so the panel is driven by the `planReview` entry of the bridge state's [`input`](protocol.md#bridgestate) and answers through [`planReview.resolve`](protocol.md#bridge-methods). It shows the title, the plan (collapsed, Markdown) and omp's choices; disabled choices are disabled. **Refine plan** opens a feedback box (Enter or Refine sends, Esc/Back returns). With more than one execution tier a "Continue with" select picks the tier (starts on `default`, as omp's slider does) and is sent as `role` with approval choices only. A failed answer gives an error toast (not seen live: a closed review leaves state within ~1 s). Exercised live in browser mode for every choice ([bridge.md](bridge.md#cap-plan-review)); the panel leaves when the review is answered or dismissed in the terminal.
- **Terminal-dialog notice** (`TerminalInputNotice`): an `ask` or `approval` entry of bridge `input` with no Collab request on screen means omp kept the dialog to its terminal: omp settles pending guest dialogs as unavailable when its Collab room is recreated (a relay reconnect), and the local dialog stays the only one. Once the same entries stayed unmirrored for 6 s (`TERMINAL_NOTICE_GRACE_MS`; Collab delivers a mirrored request 1.4–3.4 s after the bridge reports it, seen live), a warning line above the composer names the first dialog (`+n more`) and offers **Show terminal** (`session/terminal.ts` `showTerminal`, shared with the session menu: the Raw OMP tab for GUI-started sessions, else the terminal window). It goes away when the dialog closes (the bridge drops the entry at the tool call's end, the asking agent's `agent_end` for an ask, or a session switch) or a Collab request for it shows. Exercised live in browser mode for an ask and a tool approval (the test GUI's Collab guest socket closed and kept from reconnecting, which leaves the same unmirrored state as a recreated room): no notice at 5.5 s, the notice at 7.5 s, **Show terminal** switched to Raw OMP, and the notice left ~0.1 s after the answer in the terminal; with Collab connected, asks and approvals showed in `AskPanel` and no notice appeared. Not triggered through a real room recreation on demand.
- **Todos:** `TodoPanel` reads the session's latest todo plan snapshot in the transcript (`latestTodoPhases`, [shared todo tree](#ported-collab-ui); selection rules in [right-panel.md#todos](right-panel.md#todos)). Hidden until the plan has a task that is not abandoned, it is one line: `done/total` (abandoned tasks excluded), `·` and the active task, and a progress bar. It is a `role="button"` element ([selectable text](#text-selection-and-copy)): clicking it (or Enter/Space) calls `showPanelTab(ref, "todos")` and `setRightCollapsed(false)`, which opens the right panel's [Todos tab](right-panel.md#todos) with the whole plan.
- **Links:** `interceptLinkClick` (`session/links.ts`) catches every `<a href>` click in the pane, including the Agent Hub and agent views inside it.
  - <a id="session-links"></a>**Session links:** a `file:` URL of a `.jsonl` file (`file:///C:/Users/me/.omp/agent/sessions/<bucket>/<file>.jsonl`; `sessionLinkPath` in `session/sessionLink.ts`) names an omp session journal and opens that session in the middle pane instead of a browser. `sessionLinkTarget` picks the live session whose bridge `sessionFile` is that path (compared case-insensitively, `/` = `\`), else selects `{kind: "previous", path, profile}`: the [read-only transcript](#previous-session-transcript), with the profile of a known history record, else the one the path's store implies (`…\profiles\<name>\agent\sessions\…` is `<name>`, any other store `default`, as the host's `discover_stores`). The host's [`history.transcript`](protocol.md#history-transcript) still decides which files it reads: a path outside every session store shows "Couldn't load transcript". Agents learn the link form from the bridge's [session links skill](bridge.md#session-links-skill).
  - Anything else goes to `openExternal`. That opens only `http(s):`/`mailto:` URLs, in the system browser (opener `openUrl`), never navigates the app webview, and shows an error notice when the opener fails. The right panel's PR link, PR-status **Open in your browser** and terminal OSC 8 hyperlinks use the same `openExternal`.
- **Actions registered while the pane is visible:** `session.interrupt` (only when busy), `snippets.open`, `model.hub`, `agents.open`, `composer.focus`. See [Esc stack](#esc-stack).

### Previous-session transcript

`session/TranscriptView.tsx`. A read-only view of a non-live session.
- Loads [`history.transcript`](protocol.md#history-transcript) `{path, limit: 300}` tail-first. Scrolling near the top fetches earlier pages with `{before: start}`.
- `not_found` (journal deleted, or omp exited before writing it) shows "No transcript saved", hides Resume, and drops the row from the list (`forgetPrevious`).
- Images the host could not resolve arrive with `data: ""` and render as an "image unavailable" chip.
- Header: a history icon, title, folder, profile chip, `read-only` chip, start time, and **Resume**. Resume runs `Shell`'s `onResume` → `resumePrevious()` → `pty.spawnOmp {resume}`, then follows the new PTY row until it is live.

### Find in session

`session/SessionFind.tsx`, `session/findCore.ts`, `collab-ui/transcript/{Transcript.tsx,condensed.ts}`.
- **Ctrl+F** (`session.find`, rebindable) opens the selected live or previous session's find bar; pressing it again focuses and selects the query. Search is literal, case-insensitive and non-overlapping, including text split by inline Markdown formatting.
- All occurrences are highlighted, with a distinct current match and a current/total count. Previous/next buttons and **Shift+Enter / Enter** navigate with wraparound. Empty or unmatched queries show `0 / 0` and disable navigation; IME composition does not navigate.
- Find temporarily shows only user prompts and each turn's final reply, using the same [condensed-view rules](#ported-collab-ui) as the composer's eye toggle, regardless of the saved toggle setting. Tool calls/results, thinking, intermediate replies, synthetic messages, other custom messages, compaction/branch dividers and model/thinking markers stay hidden and are not searched. All conversation rows are searched, including earlier windows and the complete saved active branch; live Find respects the latest `/clear` boundary. Parent chrome, the composer, right panel and nested agent transcripts are excluded.
- Saved-session loading uses the existing [history transcript API](protocol.md#history-transcript). Loading and read/incomplete-response errors replace the count; a partial tail page is never presented as a complete result.
- Live transcript changes refresh matches while retaining the current row/offset where possible, without scrolling to new matches. Explicit navigation scrolls the transcript to the selected occurrence.
- **Escape** or the close button removes highlights and restores the normal full/condensed view, windowing, scroll position and appropriate focus. Find never changes the saved condensed-view setting. Newer overlays retain Escape priority. Selection or session-identity changes close find.
- Shortcut ownership stays with right-panel controls, Monaco, terminals and nested overlays. Find uses CSS custom highlights without rewriting React-owned text; a WebView without that capability shows an update-WebView2 message rather than silently omitting highlights.

### Text selection and copy

The app shell is `user-select: none` (`styles/base.css` `body`). The session pane overrides it with `.sv-pane { user-select: text }` (`session/session.css`), so text in live and previous sessions, including the Agent Hub and agent view inside the pane, is drag-selectable, across messages too: message text, Markdown and code blocks, thinking text, tool card names, summaries (commands, paths, args), bodies, output and diffs, compaction/branch dividers, model/thinking markers, guest author badges (`.tr-gutter`), header title/folder/chips, banners, the todo strip and queue chips.

- **Excluded:**
  - decorative glyphs that would pollute pasted text: the command prompt sigil `.tv-cmd-prompt` and the diff gap filler `.tv-diff-row--gap` (`collab-ui/tool-render/tool-render.css`);
  - the modal pickers inside the pane, `.sv-modal` (snippets, model switcher) and `.sv-mh-dialog` (model hub), whose rows activate on click; their inputs stay selectable (`base.css`);
  - text inside native `<button>`s (e.g. "⋯ N more lines", composer controls, ask options): Chromium never starts a selection there.
- **Copy** is native WebView2: Ctrl+C, Ctrl+Insert and the default context menu's Copy (clipboard keys stay enabled with browser accelerators off, see [Window lifecycle](#window-lifecycle)). No action is bound to Ctrl+C, Ctrl+Insert or Ctrl+A by default, so the [dispatcher](#focus-scopes) passes them through. Nothing copies on select.
- **Selectable toggles:** controls whose text matters are `role="button"` elements with `tabIndex=0` instead of `<button>`s: the tool card header (`ToolView` `.tv-head`), the thinking toggle (`.tr-think-head`), the agent drill-down chip (`parts.tsx` `AgentLink`), the todo strip (`.sv-todo`), todo plan phase rows (`.tt-phase-row`, [collapse](right-panel.md#todos)) and the handoff doc links (`.sv-handoff-doc`). `selectableButtonProps(onActivate)` gives them native-button keys: Enter/Space on the element itself, without Ctrl/Alt/Meta, no auto-repeat, and not when an app shortcut already claimed the key.
- **Click-vs-select guard** (`collab-ui/lib/selection.ts`): a document capture-phase `mousedown` listener (installed once, when the first guarded control renders) snapshots the selection's anchor/focus before each press. `endsTextSelection(event)` is true when the selection is non-collapsed, differs from that snapshot, and has its anchor or focus inside the clicked element, i.e. the press only ended a drag or a double/triple-click word/line selection (Chromium makes those in mousedown's default action, after the snapshot). `unlessSelecting(handler)` and `selectableButtonProps` then skip the action. A plain click still acts, including one inside already-selected text (Chromium keeps that selection until after `click`); keyboard activation is unaffected, and a selection elsewhere never blocks a control. Guarded: tool card header, thinking toggle, "⋯ N more lines"/"collapse", message and tool-result image thumbnails, "show N earlier", agent chip, todo strip, todo phase rows, handoff doc links, header Agents button, Agent Hub row select and Flat/By parent. An Agent Hub row double-click still opens the agent. Links still go through `interceptLinkClick`.

## Composer

`session/Composer.tsx` (memoized; the pane re-renders per frame, the composer only when its props change). The send logic is in `LiveSessionPane.send`; it first awaits `finishDictation(instanceId)`, so a [dictation](#dictation) into this composer stops and its last spoken segment is in the draft before the message goes out (if it doesn't finish within 15 s, nothing is sent).

| Input | Bridge connected | No bridge |
|---|---|---|
| Text starting with `/` (with or without images, except `/skill:*` with images) | `session/slashRouter.ts` `runSlashCommand`: intercepts native Desktop UI commands (modals/panels/inspectors for `/login`, `/logout`, `/mcp`, `/model`, `/switch`, `/effort`, `/rename`, `/compact`, `/hub`, `/git`, `/todo`, `/usage`, `/new`, `/resume`, `/exit`, `/quit`, `/hotkeys`, `/browser`, `/plan-review`, `/add-dir`, `/session info`, `/context`, `/tools`, `/jobs`, `/collab`, `/move`), runs typed bridge RPCs (`thinking.set`, `rename`, `compact`, `session.fresh`, `session.shake`, `session.dirs`, `session.export`, `session.extract`, `session.cancelJob`), redirects interactive/TUI-only commands (the 16 excluded commands plus `/changelog`, `/delete`, `/fork pane\|window\|tab`, `/branch`/`/rewind`, `/tree`, `/btw`, `/todo edit`, `/git <rev>`, `/session delete`, `/goal show`, `/schedule list`, `/sampling` show, `/modelpreset list`, `/advisor configure\|status`) to a Raw OMP notice, and adds confirmation toasts for session toggles/utilities; everything else goes to bridge `command.run {text}`. Attached images and snippets stay in the draft for non-skill slash commands | Without images: Collab `prompt(text)` sent literally (slash commands **not** expanded) + info notice; with images: Collab `prompt(text, images)` so images are not dropped; nothing if not `canMutate` |
| Text | bridge `prompt {text, streamingBehavior}`. Enter → `steer` (starts a turn when idle); **Alt+Enter while busy** → `followUp` | Collab `prompt(text)` |
| Images (with or without text) | bridge `prompt {text, images, streamingBehavior}` (image-only sends empty text; commands/templates not run). Serialized params over the bridge request budget ([protocol.md](protocol.md#bridge-methods)) give an error toast and keep the draft; requires `canAttach` | Collab `prompt(text, images)`; requires `canMutate`. A host-owned session (`ptyId` set) always loads the bridge, so until it connects Send is disabled with the hint "Session is still starting" and the draft is kept (omp's Collab refuses prompts while it is starting) |

- **Enter** sends; **Shift+Enter** inserts a newline. An IME composition guard (`useCompositionGuard` from `AskPanel.tsx`) keeps the Enter that confirms a composition from sending. While the [slash popup](#slash-command-popup) lists commands, Enter runs the selected one instead.
- **↑ recall:** plain ↑ (no modifiers, not during IME composition, slash popup not listing commands) in a composer whose text is empty or whitespace and that has no images puts the last sent message back, caret at its end (omp CLI editor-history parity); otherwise ↑ moves the caret as usual. The source (`session/recall.ts`) is the raw text last sent from this pane's composer (before snippet wrapping, slash commands included), kept in memory per `instanceId` and recorded once the send is dispatched (bridge present, or a writable Collab connection). Without one (e.g. after an app reload) it is the text blocks of the latest prompt in the transcript entries (a non-synthetic user message or a `collab-prompt`, classified by `isUserPrompt` in `collab-ui/transcript/condensed.ts`); images are dropped. Nothing found → ↑ does nothing.
- **Drafts:** the draft is cleared before sending and restored on failure, unless the user already started a new one.
  - `composer_busy` (the TUI composer holds an unsent draft) gives a warning toast.
  - A `prompt` result with `error` gives an error toast.
- **Images:** paste, the attach button, or a native file drop. Only nonempty PNG/JPEG/GIF/WebP up to 5 MiB per image are accepted, without an image-count limit. They are stored base64 in the draft and need `canAttach` (= `canMutate` for the main composer) to attach and send; paste, attach and previews keep working while a host-owned session's bridge is still connecting. Shared `fileDrop.ts` readers/encoding and `ImageAttachments.tsx` previews are used by the main and subagent composers. Rejected files are identified individually; valid neighbors remain attached.
- **File drops:** the visible main live chat's transcript or composer accepts Windows file selections; sidebar, right panel, header, dialogs and overlays do not. The selected [agent view](#agents) handles its own transcript/composer separately. Non-image files insert their absolute paths at the composer's caret, replacing its selection; whitespace-containing paths are quoted, multiple paths are separated by newlines, and a trailing space keeps subsequent typing separate. Unsupported image formats (for example SVG) insert their paths instead of attachments. A mixed selection preserves file-path order and image order separately. Dropping never sends a prompt.
  - `window::setup` listens on the main child webview. `drop_files.rs` records the native selection before notifying `host/platform.ts`; physical drop coordinates are converted to DOM coordinates for chat-area hit testing. The image reader has no arbitrary-path argument: only native drop IDs and original indices authorize reads, once per entry, with a five-minute idle expiry. Reads enforce regular files, supported extension/signature matching and a bounded 5 MiB limit; file paths do not cause content reads.
  - Images merge into the latest draft without overwriting typing, snippet edits or earlier attachments. Hiding/unmounting the originating composer cancels unfinished ingestion, and attachment permission is checked again before adding images. Already-added draft contents retain the normal per-session lifetime. Images dropped without a writable Collab connection show the existing connection warning; ordinary file paths remain editable.
- **Snippets** (one-shot): the picker's selection is shown as badges and applied to the next prompt or bridge-backed `/skill:<name>` submission by `prepareComposerSubmission` (`session/composerSubmission.ts`): prepends (list order) → user text → appends, joined by blank lines. For a skill, only its arguments are wrapped; the leading skill token stays intact so native expansion includes the full skill and the snippet-wrapped request in one message. The selection is consumed once. Other slash commands (including bare `/skill:` and literal slash text without a bridge) clear only the text and retain snippets for the next prompt. An immediate send failure restores the original text and selection unless a newer draft or submission has replaced it; each pending skill has a distinct cleared draft so an older failure cannot overwrite a later submission. This follows the convention of an optional personal `prompt-snippets` omp extension (not part of this repo; [bridge.md](bridge.md#snippets)).
- **Bar:**
  - Mic (`session/DictationButton.tsx`, `AudioLines` icon, leftmost, enabled whenever the composer shows; not rendered while speech-to-text is [off](#dictation)): starts or stops [dictation](#dictation) into this composer.
  - Snippets button (needs bridge).
  - Attach.
  - Condensed view (`Eye` icon; `EyeOff`, accent-highlighted `.sv-iconbtn--on` and `aria-pressed` while on; never disabled): the button or `transcript.toggleCondensed` (**Ctrl+Alt+O** by default, rebindable) toggles `useUi.transcriptCondensed` (`toggleTranscriptCondensed`), persisted in `localStorage` `omp.transcript.condensed` and shared by every live session pane. While on, the live transcript shows only the prompts and each turn's final reply ([rules](#ported-collab-ui)); toggling again restores the full transcript. Tooltip: "Condensed view: show only prompts and final replies" / "Show full output", followed by the effective shortcut when bound. Previous-session transcripts and the agent view are never condensed.
  - Model pill: vendor logo ([vendor logos](#vendor-logos); `Cpu` icon without a bridge model or for an unmapped vendor), model name + role; opens the [Model hub](#model-hub); needs bridge.
  - Effort pill: `effective` or `effective → autoResolved`; click runs `thinking.cycle`.
  - Usage meter (`session/UsageMeter.tsx`), only with a bridge and at least one quota window: the active model's subscription windows like omp's status-line usage segment, for example `max · 5h 12% (2h 13m) · 7d 40% (3d 4h)`. Percents round (monthly floors), turn warning at 50 % and danger at 80 %; resets count minutes for 5h/1d and hours for 7d/mo, repainted every 30 s. The tooltip names the provider and tier, each window's reset time, and how long ago the report was fetched. It clips before the pills when the bar is narrow. Which windows appear is decided by the bridge ([bridge.md#subscription-usage](bridge.md#subscription-usage)); GitHub Copilot accounts show none.
  - Hint ("Enter steers · Alt+Enter queues a follow-up", command hints, the slash popup's keys, rejected-image notes, "Listening — release Ctrl+Alt to stop" / "Listening — click the mic or press Send to stop" while dictating, and the [dictation](#dictation) stop/error notes, errors in red and allowed to wrap).
  - **Stop** while busy.
  - Send.
- **Placeholder** follows the state: no longer shared, read-only, waiting, steering, "Ask anything · / for commands" (with bridge), "Message the agent" (without).
- **Interrupt (`abort`):**
  - With a bridge: bridge `abort`. Any queued messages it withdraws (`restored.steering/followUp`) are put back into the composer ahead of the typed text, with their images, followed by an info notice. This is TUI Esc semantics.
  - If the bridge call fails: Collab `abort()`.
  - Without a bridge: Collab `abort()` if `canMutate`.
- **Drafts storage:** `session/drafts.ts` keeps one draft (text, images, snippets) per `instanceId` in memory, so drafts survive pane eviction and switching but not reloads.

### Slash-command popup

`session/SlashPopup.tsx` (rows), `session/slashCompletion.ts` (pure: token, ranking, insertion, recency list), `session/commands.ts` (catalog hook shared with the [command palette](#command-palette), recency persistence); keys in `Composer.tsx`. The GUI form of omp's TUI slash autocomplete (omp 18.11.1 `packages/tui/src/autocomplete.ts`).
- **Opens** while the composer is focused and has a bridge (with or without attached images), the text (after leading whitespace) starts with `/`, the caret is after the `/`, and the command token has no whitespace after it yet. Typing a space (arguments) or a newline closes it. **Esc** closes it until the text changes; while it is open Esc never interrupts the session (it registers a `session.interrupt` handler, [Esc stack](#esc-stack)). Blur closes it too.
- **Catalog:** bridge `commands.list`, fetched only once the popup opens, shared with the palette: one in-flight call per instance, cached 30 s; an expired catalog stays listed while it refreshes. "Loading commands…", "Commands unavailable: …" or "No matching commands" replace the rows; Enter then sends the text as typed.
- **Ranking** (omp's, case-insensitive, the query is the token before the caret): name score exact 1000, prefix 900, else the subsequence score (exact 100, prefix 80, substring 60, ordered subsequence 40 − 5 × non-adjacent matched pairs, min 1; empty query 1). A row scores max(name score, ½ × description subsequence score); a non-empty query lets an alias replace the row (shown and inserted) only when it scores strictly higher. Score 0 drops the row; every positive match stays (an exact match does not hide the rest). Ties: most recently sent first, then catalog order.
- **Bare `/`** (desktop order): recently sent commands first (most recent first), then the `skill:` row, then the rest in catalog order. omp puts the `skill:` row first.
- **Padding:** 1–9 matches are topped up to 10 rows with commands that do not match, below every match: commands not listed yet, recently sent first, then catalog order; individual skills stay collapsed (the `skill:` row pads instead), except inside `skill:`, where the other skills pad. They behave like any row (keys, click). No match at all shows "No matching commands", so Enter sends an unknown `/token` as typed.
- **Skills:** outside `skill:` they collapse into one `skill:` row ("N skills"), listed while the query is a prefix of `skill:`. A skill breaks out only when its bare name, or one of its hyphen segments, starts with the query (exact 1000 / prefix 900) strictly above every ordinary command's exact/prefix tier. After `skill:` the full names rank normally.
- **Recency:** `LiveSessionPane.send` records a slash command it sends through the bridge (typed or picked) when its name or alias is in the catalog: the canonical name moves to the front of settings `slashCommandRecent` (app-wide, at most 50). omp itself orders ties by a usage counter instead.
- **Rendering:** absolutely positioned above the composer, inside the pane (capped to the space between the transcript top and the composer, since `.sv-root` clips). Rank 1 is the bottom row, next to the input. 10 rows visible, the rest scroll; the selected row is kept in view. Row: `❯` selection marker, source glyph (builtin `❯`, extension `🧩`, skill `✦`, MCP prompt `🔌`, custom/file/template `✎`), name (mono, aligned column, accent when selected), muted description (a file command's argument hint is prefixed, `<hint> - description`), one line with ellipsis.
- **Keys** (not during IME composition): **↑** next-ranked row (visually up), **↓** back toward the input, both wrap; **PageUp/PageDown** move 10 rows; **Tab** replaces the token with `/<name> ` (the `skill:` row inserts `/skill:` and the popup lists the skills), caret after it; **Enter**/**Alt+Enter** completes and sends at once (the `skill:` row acts like Tab); **Shift+Enter** inserts a newline. A click acts like Tab and keeps the focus in the composer (the popup prevents mousedown); hovering selects.
- **Grouped `/skill:` view:** inside `skill:`, `SlashPopup` flips to a top-down scrollable list with sticky category headers (`position: sticky; top: 0`), compact 2-line rows (bare skill name + 1-line quick fact; full description on hover), and a footer showing match/group counts plus `↻ Re-group`. Typing past `/skill:` keeps the section headers intact, hides empty sections, and floats the section with the highest-scoring match to the top (`session/skillGroupsCore.ts` + `session/skillGroups.ts`, shared with `CommandPalette.tsx`). Keyboard arrows flip top-down (`↓` next, `↑` previous, skipping headers).

### Dictation

Speech-to-text into the composer. Audio capture, voice-activity detection and recognition (NVIDIA Parakeet TDT 0.6B v2 English int8 via sherpa-onnx, CPU) run in the GUI process ([architecture.md](architecture.md#dictation-speech-to-text)); the frontend drives them through `host/stt.ts` and never sees audio. Lifecycle: `state/dictationCore.ts` (`DictationCore`, pure, `dictationCore.test.ts`); wiring to Tauri, stores and actions: `state/dictation.ts` (`useDictation`, `initDictation()`); composer side: `session/DictationButton.tsx`, `session/Composer.tsx`, `session/dictationText.ts` (pure insertion, `dictationText.test.ts`).

| Command (`host/stt.ts`) | Args → result |
|---|---|
| `stt_status` | → `{ state: "missing"\|"downloading"\|"ready", modelDir, sizeBytes \| null, downloadBytes }` |
| `stt_download` | → resolves once installed (also replaces a ready model); rejects on error or cancel; a second concurrent call rejects |
| `stt_cancel_download` | → `()` |
| `stt_validate` | → `{ ok, transcript, expected, micAvailable, error }`; `ok` = the bundled sample clip transcribed as expected **and** a microphone is present |
| `stt_delete_model` | → `()` (stops a running dictation first) |
| `stt_list_mics` | → `{ id, name, isDefault }[]` |
| `stt_start` | `{ sessionId, micId, idleTimeoutMs }` → `()`; rejects with a user-readable message (model missing, no or disconnected microphone, Windows microphone privacy blocked); a dictation for another session is stopped first |
| `stt_stop` | → `()` (idempotent) |
| `stt_set_idle_timeout` | `{ idleTimeoutMs }` → `()`; changes the running dictation's idle timeout (`null` = none); a no-op when none runs |

Events (main window): `stt://download` `{phase: "download"|"extract"|"verify"|"done"|"error"|"cancelled", received, total, error}`; `stt://partial` and `stt://final` `{sessionId, text}`; `stt://level` `{sessionId, level}` (0..1, ~20 Hz); `stt://stopped` `{sessionId, reason: "user"|"silence"|"error", error}`, once per started dictation and after the final of the segment in progress. Outside the desktop app every command rejects "Speech-to-text needs the desktop app." and no event fires. `sessionId` is the live session's `instanceId`.

- **One dictation app-wide**, into the composer of the session where it started. Each shown composer registers itself (`registerDictationTarget(instanceId, {insert, focus})`) while mounted and visible.
- **Off switch:** Settings → [Speech](#settings-view) **Enable speech-to-text** (`settings.speech.enabled`, absent = on). `initDictation()` keeps `DictationCore.setEnabled(speechEnabled(settings))` in sync with the settings store. While off: the mic button is not rendered; `dictation.hold` and `dictation.toggle` are off actions (`disabledReason`, [Action registry](#action-registry)), so the hold gesture ignores every key (no 300 ms arming, nothing consumed) and the toggle key passes through; `DictationCore.start` does nothing (no `stt_status`, no `stt_start`, no setup dialog). Turning it off during a dictation stops it like any stop (one `stt_stop`, one `stt://stopped`; one still starting stops once `stt_start` resolves and opens no setup dialog). The model stays installed.
- **Start:** the mic button or `dictation.toggle` (mode `toggle`, `idleTimeoutMs` 60000) or the hold shortcut `dictation.hold` (mode `hold`, no idle timeout) on the selected live session's composer. Each start is a new request generation: `phase: "starting"`, the textarea is focused, then `stt_status` (the [setup dialog](#speech-to-text-setup) opens instead when the model is not `ready`) and `stt_start` with `settings.speech.micId` (`null` = Windows default). A stop requested while starting is applied once `stt_start` resolves. A rejection becomes a red composer note.
- **Serialized:** `stt_start` is never called while an earlier dictation (any session) still owes its `stt://stopped`: a new start stops that one (`stt_stop`) and waits for its `stopped` before calling the backend. Every backend start sends exactly one `stopped`, so the outstanding one always belongs to that earlier dictation; it ends only its own request, never a newer one for the same session. Async completions of a superseded request are ignored; `stt://partial`/`stt://level` count only for the current request, and `stt://final` always goes to the composer of its `sessionId`.
- **Hold takeover:** the hold shortcut on a dictation already starting or listening in the same session switches it to mode `hold` and, once the backend accepted the start, calls `stt_set_idle_timeout { idleTimeoutMs: null }`.
- **Stop** (`stt_stop`, `phase: "stopping"` until `stt://stopped`): the mic button or toggle action again (no-op while already stopping); releasing the hold shortcut, also after a tap shorter than 300 ms and also a dictation started by the button (a cancelled gesture such as `Ctrl+Alt+B` stops nothing); **Send**; selecting another session or a previous-session transcript (subscription to `useSessions.selected`); the composer unmounting or its pane being hidden (`<Activity>`), whose target then stays registered until `stt://stopped` so the last segment still lands in that session's draft; the backend's 60 s silence timeout (toggle mode) or an error.
- **Send while dictating** is enabled even with an empty draft. `finishDictation(instanceId)` (`DictationCore.finish`) stops the dictation into this session (and waits for an earlier one into it still flushing) until its `stt://stopped`; the composer hint shows "Finishing dictation…" meanwhile. Then the draft is sent if it is non-empty. After 15 s without `stopped`, nothing is sent, the draft stays, and the composer shows "Dictation did not finish within 15 s, so the message was not sent." in red.
- **Button** (leftmost in the composer bar, never disabled; hidden while speech-to-text is off): idle tooltip "Dictate (hold <hold binding>)" ("Dictate" when unbound); while starting/listening/stopping `.sv-iconbtn--on` + `aria-pressed`, tooltip "Stop dictation"; while listening the six `AudioLines` bars scale with `stt://level` (`--sv-level`, `.sv-mic--live`). `mousedown` is prevented so the caret stays in the textarea. Only the button subscribes to `level`.
- **Partial text:** `stt://partial` replaces `partial`, shown greyed and italic under the textarea (`.sv-dictation`; "Starting the microphone…" / pulsing "Listening…" without one). It is never part of the draft, so typing and Send can't mix with it.
- **Final text:** `stt://final` clears `partial` and, when non-blank, `insertDictation(text, selectionStart, selectionEnd, segment)` inserts it into the draft through `onDraftChange` and puts the caret right after it. Rules: replaces the selection; a space separates it from adjacent words, but not after whitespace, `(`, `[`, `{`, `/`, an opening quote, or before closing punctuation; the first letter is upper-cased at a sentence start (empty text, after `.`/`!`/`?`/`…`, or a line break) unless the word is mixed-case (`iPhone`); a plain capitalized first word (`Then`, not `I`, `I'm`, `API`) is lower-cased mid-sentence; a trailing period is dropped when lower-case text follows. The user can keep typing: each insert uses the current selection (or the caret of an insert not rendered yet).
- **Hint and notes** (composer hint): "Finishing dictation…" while stopping or while Send waits; "Listening — release <hold binding> to stop" (hold mode) or "Listening — click the mic or press Send to stop"; after `stt://stopped` with `silence` "Dictation stopped: no speech for 60 s" (5 s); with `error` the backend message in red (12 s), as for a failed start. An insert whose text equals the selection it replaces only moves the caret.

#### Speech-to-text setup

`shell/SpeechSetup.tsx`: `SpeechSetupDialog` (GuiShell modal `speechSetup`, opened by a start while the model is not ready, never while speech-to-text is off) and the same flow inline in Settings → [Speech](#settings-view) (`useSpeechSetup`, `SpeechSetupBody`, `SpeechSetupActions`).
1. **Consent:** "To use speech-to-text you need to download a local model." with model (NVIDIA Parakeet TDT 0.6B v2 English int8, CPU, sherpa-onnx, Silero VAD), download size (`stt_status.downloadBytes`), source (sherpa-onnx releases on GitHub), license (CC-BY-4.0), install location (`modelDir`), and that audio is never saved or sent. **Not now** / **Download**.
2. **Download:** `stt_download`; progress bar and "Downloading… x MB of y MB" / "Extracting…" / "Verifying…" from `stt://download`. **Cancel download** calls `stt_cancel_download` and returns to the consent step. Closing the dialog leaves the download running; reopening it while `stt_status` says `downloading` follows the events instead.
3. **Validation:** `stt_validate`. Success: "You're set up" + how to dictate, **Done**. Failure (or a failed download): the error ("No microphone was found…", the expected vs. heard sample text, or the backend's message) with **Retry** (repeats the failed step) and **Close**.

## Dialogs

### Shell modals

`shell/Modal.tsx`:
- Backdrop click or Esc closes it. Focus moves to the first `[autofocus]`/field on open and is restored on close.
- The modal kind lives in `useUi.modal` (`openModal`/`closeModal`; `openNewWorktree(source)` for the New worktree dialog, `openRemoveWorktree(path)` for the Remove worktree dialog, `openRenameSession(row)` / `openPhoneLink(row)` for the session-targeted Rename and Open on phone dialogs).
- While a modal is open, the key dispatcher fires only `palette.open`; while the [model visibility review](#model-visibility-review) is open it fires nothing, and hold gestures never start.

### Model visibility review

`shell/VisibilityReviewDialog.tsx` (`VisibilityReview`, mounted by `Shell` after the shell modals so it stacks above any open dialog, session overlay or Settings). It shows the proposal in `useUi.visibilityReview` and is the only place a visibility policy is approved; it opens for every new proposal ([Model visibility](#model-visibility)).
- **Shows:** the proposal summary, its origin (an OMP session's skill or Settings → Models) and age, the catalog it was checked against (`source`: session label, profile, folder); a stale warning when its `basePolicy` no longer equals the approved policy (Approve disabled); **Rule changes** between `basePolicy` and the proposed `policy` (each family rule and each exact exception, with the previous value); **Scope and future models** (app-wide in Desktop only, OMP model settings and roles untouched; family rules also hide matching models that appear later from any provider; exceptions apply to one exact provider/id; models the host cannot classify stay visible); **In this catalog**: hidden count and, compared with a fresh `models.catalog` of the source session, newly hidden / already hidden / shown again, the newly hidden and shown-again models grouped by provider, and the uncertain models with the host's reason ("rules never hide them"); **Current assignments** that would point at a hidden model (session model, `@role` models, Task model), which keep working.
- **Footer:** **Cancel change** (`models.visibility.dismiss`; focused on open), **Later** (close only; the proposal stays pending; also Esc, ✕ and a backdrop click), **Approve** (`models.visibility.approve`, the frozen policy only). A failure shows inline; `stale_proposal` or `not_found` (the host discarded the proposal) closes the dialog with an error notice. The dialog calls `useOverlay(true)`.

### New session

`shell/NewSessionDialog.tsx` → [`pty.spawnOmp`](protocol.md#pty-spawnomp) `{cwd, profile}`.

| Field | Behavior |
|---|---|
| Folder | Prefilled with the selected live session's cwd, else the most recent folder (until edited). **Browse…** opens the native picker (disabled in a browser). |
| Recent folders | Up to 8, newest first, from live sessions and the 100 newest previous sessions. 8.3 aliases (`~`) are expanded via `long_paths` before deduping by `cwdKey`. The OS temp folder (`tempDir()` from `@tauri-apps/api/path`, i.e. `std::env::temp_dir`, trailing separator stripped, expanded via `long_paths`) is always listed with a `temp` badge: in place when it is among the recents, else appended after them with the `default` profile (not counted against the 8, never used for the prefill). The section shows even when the temp folder is its only row; outside the desktop app there is no temp row. Click fills folder + that row's profile; double-click starts. |
| Profile | `list_profiles` plus any profile seen in recents. Follows the folder (its latest session's profile, else `default`) until the user picks one. |
| Usage limits | `ProfileLimits`, under Profile: calls `refreshUsageLimits()` when the dialog opens and whenever the host becomes connected while it is open ([Usage limits](#usage-limits); a previous successful result shows meanwhile). `profileLimits` (`shell/profileLimits.ts`, pure) picks the selected profile's accounts from `result.profiles` and shows them only when at least one has a 5-hour or 7-day window: a "Usage limits" label, then `ProfileAccountsTable`, the Settings → Usage limits **Profiles** table of one profile (`shell/UsageLimitsTab.tsx`: label + provider, Disabled, "as of", windows), repainted every 30 s (`TICK_MS`) like Settings. Nothing while disconnected, after a failed `usage.accounts` (the store's `error`; the stale result is not shown), for a failed `omp usage`, a profile the result lacks, or only accounts without such windows (e.g. GitHub Copilot); "Loading usage limits…" while a call runs and nothing else is shown. |
| Start | `launchSession()` (follows the new PTY row: its `starting` row is selected as soon as it is listed, then the registered row; during a Full update, the terminal-window session by pid, see [Sessions and selection](#sessions-and-selection)), closes the dialog; errors show inline. |
| Update hint | While a `Full` update is being applied (`fullUpdateRunning`), a muted line (`.st-hint`) at the top of the dialog body, above the Folder field, so it is visible without scrolling: "An OMP Desktop update is in progress: this session opens in its own terminal window." |

### New worktree

`shell/NewWorktreeDialog.tsx`, opened from the folder menu's [placement submenu](#folder-context-menu-new-worktree) with `useUi.worktreeSource` = `{cwd, mainRoot, placement}`.
- **Header:** the placement's label, a `sparse` badge when its rule has `sparse`, and its full path.
- **Type:** a `role="radiogroup"` (labelled "Type") of six `role="radio"` chips in a 3 × 2 grid, from `WORKTREE_KINDS` (`shell/worktreeKinds.ts`), each its icon in the type's colour plus its label; the tooltip lists the prefix and aliases. Types are only a name prefix:

  | Type | Icon | Colour | Prefix | Also recognized |
  |---|---|---|---|---|
  | Feature | Sparkles | `--accent` | `feature-` | `feat-` |
  | Bug fix | Bug | `--danger` | `bug-` | `bugfix-`, `fix-`, `hotfix-` |
  | Refactor | RefreshCcwDot | `--teal` | `refactor-` | |
  | Chore | Wrench | `--text-muted` | `chore-` | |
  | Docs | BookOpen | `--warn` | `docs-` | `doc-` |
  | Experiment | FlaskConical | `--purple` | `experiment-` | `spike-`, `exp-` |

  - The checked chip follows the name: `worktreeKindOf(name)` matches the longest prefix or alias the name starts with, case-insensitively, ignoring leading spaces (typing `bugfix-x` checks Bug fix).
  - Clicking an unchecked chip replaces the name's recognized prefix (if any) with that type's prefix (`withWorktreeKind`); clicking the checked chip removes the prefix. The rest of the name is kept as typed, and focus returns to the name field with the caret at the end. The chips are disabled while the command runs.
  - `.wt-kind` chips; the checked one gets an `--accent` border on `--accent-soft`. The colours are the `.lp-kind-<id>` classes the sidebar's [type icons](#live-sessions) use (`--teal` and `--purple` are defined for both themes in `styles/tokens.css`).
- **Name** (trimmed; focused on open, after `Modal` noted the element to restore focus to) and a live preview:
  - Branch: the rule's `branchPrefix` + name.
  - Folder: `<placement path>\<name with / and other characters invalid in Windows file names replaced by ->`, the folder name `git_worktree_create` derives.
  - From: "the latest main from the repository's remote, fetched first (else the local main branch)".
- **Products** (only when the placement's rule has `sparse`), `ProductPicker`:
  - The rule's `requiredProducts` as locked chips, then the picked extras as chips (click removes one).
  - A filter field over a multi-select listbox of the other products (case-insensitive substring; required products left out), loaded once per dialog with [`git_worktree_products`](right-panel.md#left-pane-worktree-commands) `{cwd, placement}`. The list shows "Loading products…", the error text, "No other products" or "No matching products" in place of rows. Below it a hint names the local `baseRef` the list comes from: "Listed from the local {baseRef}; with a remote, creating fetches the latest main first. Without extras only the required products are checked out."
  - **Keys:** Enter in the filter toggles the first match instead of submitting; ↓ moves into the list. In the list ↑/↓, Home and End move, ↑ on the first row returns to the filter, and Enter/Space toggle a row.
  - When the list fails to load, creating still works with the required products alone.
- **Create and start session** (or Enter in the name field) runs [`git_worktree_create`](right-panel.md#left-pane-worktree-commands) `{cwd, placement: <placement path>, name, extraProducts: <picked extras>}`. While it runs, the fields are disabled and a status line reads "Fetching latest main and creating worktree… (can take several minutes)".
- **Errors** (the command's messages: invalid name, branch or folder already exists, no commit to start from (`no_base`), unknown products, …) show inline, the dialog stays open and focus returns to the name field. A placement with a `ruleError` opens with that error shown and the button disabled.
- **Closing while it runs** does not stop git. On success the session still starts; a failure shows as an error notice "New worktree failed".
- **On success** it closes (if still open). When the result's `warning` is non-null (no remote, or the fetch failed, so it started from a local branch), an info notice "Worktree started from a local branch" shows the warning text. It then calls `launchSession({cwd: <new worktree>, profile: "default"})`, so the new session is selected as soon as it is listed and appears nested under its repository. If only the launch fails, an error notice names the created worktree.

### Remove worktree

`shell/RemoveWorktreeDialog.tsx`, opened from the folder menu's [Remove worktree…](#folder-context-menu-new-worktree) with `useUi.removeWorktreePath` = the linked worktree's toplevel.
- **Header:** the folder name and full path.
- **Branch / Changes:** from [`git_status`](right-panel.md#tauri-commands) on the path, loaded once: the branch (marked "kept") and the number of uncommitted changes (tracked changes plus untracked files; `+` when truncated), or the status error.
- **Closes:** a live list of what runs inside the worktree, case-insensitive by `cwdKey` (the path or below it):
  - live sessions by `bridge.cwd ?? cwd`, with "Turn running: interrupted" on a busy one, and "No OMP Desktop bridge: exit it from its terminal" on a session with neither a bridge nor a host PTY. Any such session disables the button until it is gone.
  - host PTYs from the [PTY inventory](right-panel.md#terminal) that have not exited, are not a listed session's PTY, and were spawned in the worktree: Terminal tabs (`shell`) and omp PTYs not yet in the live list ("Starting OMP session").
  - "No sessions or terminals are open in this worktree." when there is nothing.
- **Discard uncommitted changes and untracked files** (checkbox): shown when the status counted changes; while shown, the button needs it ticked, and it sends `force: true`.
- A hint says the folder goes with its ignored files (build output) and the branch and its commits stay.
- **The button** ("End N processes and remove", or "Remove worktree" with nothing running) is disabled until the status loads, while unreachable sessions remain, and while a needed force is unticked. Clicking it closes the dialog immediately, shows an info notice "Removing worktree" (or "Already removing worktree" if a removal for that folder is already running), and runs in the background:
  1. **End everything**: [`endSession`](#session-context-menu) for each session (bridge [`session.shutdown`](bridge.md#cap-session-shutdown), else [`pty.kill`](protocol.md#pty-kill) of its PTY) and `pty.kill` for each other PTY, in parallel. Any failure stops here with an error notice "Remove worktree: sessions still running".
  2. **Wait** until nothing in the worktree is left in the live list or the PTY inventory, polling every 200 ms. After 10 s it kills the PTYs of host-owned sessions still there; after 20 s it fails with "Still running after 20 s: …".
  3. **Remove**: [`git_worktree_remove`](right-panel.md#left-pane-worktree-commands) `{path, force}`. Afterwards (success or failure) `redeclareWatchedRoots()` sends the panel's watched roots again, since the command stops watchers inside the worktree.
- **On success** an info notice "Worktree removed" shows the removed path and "(branch … kept)". Ended sessions stay in Previous sessions; their transcripts live outside the worktree.
- **Errors** show as an error notice ("Remove worktree: sessions still running" or "Remove worktree failed").

### Open on phone

`shell/PhoneLinkDialog.tsx` (modal `phoneLink`, target `useUi.phoneSource`) with its pure logic in `shell/phoneLinkView.ts` (unit-tested by `phoneLinkView.test.ts`), opened from the [session menu](#session-context-menu) or the session header's smartphone button. It gives a phone a link to the clicked live session:
- **Access:** a **View only** / **Control** radio pair, View by default. Each choice calls [`session.link`](protocol.md#session-link) `{instanceId, access}`; the dialog shows what the host returned (`link.access`, with a hint when it differs from the choice). A control link shows a warning: whoever scans it can prompt, abort and answer questions; scan it only with your own phone; it is shown as a QR code only and never copied.
- **Room identity** (`collabIdentity(row)` = `{instanceId, generation, sessionId}`, as in the [rotation](#collab-join-rejoin-and-lru) rule): the request is bound to the row's identity when it is sent. A new generation or sessionId (or the row leaving `live`) cancels it and re-requests for the new room; an answer is kept only if `linkIsCurrent` (the row still has that identity and `link.generation` ≥ the row's), and only an answer for the identity and access shown now is rendered. **Copy link** re-checks the identity against the sessions store at click time, so a rotation never puts an obsolete link on the clipboard.
- **Phone link** (`phoneLinkView(link, host.info.localRelay)`, using `phoneLink(url, upstreamWebOrigin)` from `@omp-desktop/collab-client`, [Collab client](#collab-client)):
  - **Session on the host's relay** (loopback link `http://127.0.0.1:<p>/#ws://127.0.0.1:<p>/r/<roomId>.<key>` whose port `<p>` equals `localRelay.port`): the host's relay bridges the room to my.omp.sh under the same room id ([`host.info`](protocol.md#host-info) `localRelay`), so `https://my.omp.sh/#<roomId>.<key>` (`upstreamWebOrigin` = `localRelay.upstreamOrigin` with `wss:` → `https:`) reaches it. A note shows the bridge's origin and `upstreamConnected` of `rooms` connected, and that a phone that keeps waiting means this session's bridge is still connecting.
  - **Phone access off** (`localRelay.upstreamEnabled` false): no QR; "Phone access is off" with a button that opens Settings, where **Allow phone access via my.omp.sh** turns it on.
  - **Another relay on this PC** (loopback host `localhost`, `127.0.0.1` or `[::1]` with a different port, any TLS `wss://` loopback relay even on the same port since the host's relay is plain `ws://` only, or `localRelay` null or absent): no QR, no copy; OMP Desktop does not bridge it, so phones cannot reach it.
  - **Session directly on the public relay** (`wss://my.omp.sh` on its default port: `https://my.omp.sh/#…` or any default-relay form): the link itself, in browser form against `https://my.omp.sh`; "shares directly through my.omp.sh".
  - **Any other relay** (or an unparseable link, or a local relay whose upstream is not `wss:`): no QR; phones can only open my.omp.sh links.
- **QR code:** `encodeQR(link, "raw", {ecc: "medium", border: 4})` from [`qr`](https://github.com/paulmillr/qr) (MIT OR Apache-2.0, no dependencies) rendered as one SVG path, dark modules on white in every theme (240 px). **Copy link** (footer) writes a **view** phone link to the clipboard ("Copied" for 2 s); for a control link it stays disabled (tooltip "Control links are shown as a QR code only, never copied"), because Windows clipboard history and cloud clipboard keep copies. The link is never shown as text.
- `refreshHostInfo()` runs on open for current relay status. "Getting the link…" while `session.link` runs; errors (disconnected host, session no longer live, `session.link` failures) show inline.
- **The link is a capability:** it lives only in the dialog's React state, is replaced on each access change and room rotation, and dropped on close; it is never logged, persisted or sent to the GUI log.

### Model hub

`session/ModelHub.tsx` (Alt+M, the composer model pill), assign view `session/ModelHubAssign.tsx`, role presentation `session/modelRoles.ts`, styles `session/model-hub.css` (`sv-mh-` / `sv-mha-`). Needs the bridge. A master–detail dialog over the session pane: `min(1080px, pane − 48px)` × `min(680px, space above the dock − 40px)`, centred above the dock (the component measures `.sv-dock` into `--sv-mh-dock`); backdrop z-index 50, dialog 51 (below the pane toasts). The dialog is a size container (`sv-mh`): below 880 px the header pills and footer hints wrap and the assign view's role list narrows to 190 px; below 660 px (e.g. a pane beside the right panel) the catalog stacks above the inspector. Closing returns focus to the element focused when it opened (the composer for Alt+M).
- **Data:** host `models.catalog` through `useModelCatalog` ([Model visibility](#model-visibility)): the bridge [`model.list`](protocol.md#bridge-methods) with every row plus the host's hidden/uncertain decisions; reloaded after every mutation that keeps the dialog open and after every approved policy change; live session model, role and effort from [BridgeState](protocol.md#bridgestate). Roles come from `roleInfo` (omp order; `hidden` roles skipped) joined with `resolvedRoles`; groups: Chat (built-in `chat`), Capability (built-in `kind`), Custom (`builtin: false`). A session whose bridge predates `model.clearRole` (no `roleInfo`; loaded before an upgrade) shows a restart notice instead of the list.
- **Visibility:** the catalog list, its counts, search, vendor filter and Favorites offer only rows the host did not hide (a favorite never brings a hidden model back). Hidden rows still resolve the header, role menu, `@role` chips, assign view and Task pill, so existing assignments, quick roles and cycling are unchanged. A hidden session model shows a **Hidden** badge in the header; opening the hub (or the effort pill) still inspects it, with a "Hidden by model visibility" note, its effort slider and Apply effort, and Clear task model when it is the Task override; Assign to role and Set as task model are disabled for it. The eye-off header button (warning dot and tooltip while proposals await approval) and an **N hidden** chip in the filter row close the hub and open Settings → [Models](#settings-view) for this session. When nothing is listed the notice says why: every model hidden, or no visible match with the number of hidden matches, plus **Manage model visibility…** (and **Clear search and filters** when a filter is active).
  - Role colours (`roleColor`): omp TUI theme tokens map to GUI tokens (`success` → `--success`, `warning` → `--warn`, `accent`/`borderAccent` → `--accent`, `error` → `--danger`, `muted`/`thinkingText` → `--text-muted`, `dim`/`borderMuted` → `--text-faint`, `text` → `--text`, `border` → `--border-strong`); other or missing tokens get a palette colour picked by a stable hash of the role id.
  - Built-in roles have a static one-line description (`ROLE_DESCRIPTIONS`, from omp's role semantics); custom roles show only their name. An unset role (`model: null`) reads "not set" (built-ins add "auto": omp auto-selects when the role is used).
- **Header:** session model (logo, name, `provider/id`); pills: **role** (opens the role menu), **effort** (`effective` or `effective → autoResolved`; a click clears search/filters, highlights the session model and focuses its slider), **task** (Task subagent model: its name, the raw selector when it matches no model, else "follows session"); close.
- **Role menu** (role pill, Alt+R): a 3-column grid per group of every visible role (including `task`) with its model and effort; filled dot = session role, ↻ = in the role cycle (labelled with the `model.cycleForward` key, Ctrl+P by default). Arrows move geometrically, Home/End, Enter/Space or a click runs `model.set {role}` and closes the hub; roles without a model are dimmed and inert. Esc, Tab or a click outside close it and refocus the pill.
- **Catalog (left):** search box (autofocused; name, provider, provider label, id); **All / Favorites** chips with counts over the search matches; a vendor-logo filter row (one vendor at a time, with an "Only <vendor>" clear chip); provider groups in `model.list` order with counts, collapsible by click (expanded while searching). Rows: logo, name, current-model check, a warning icon when the window is smaller than `contextTokens`, up to two role tags (+N) and `task`, and a star (visible on hover/highlight or when set). ↑/↓ or a click moves the highlight (clicks keep focus in the search box); double-click uses the model. Opening highlights the session model and scrolls it to the centre.
- **Favorites:** GUI-only, app-wide, host `settings.json` key `modelFavorites` (`provider/id` list, [`updateSettings`](#settings)). Star, Alt+F or the inspector star toggles a model's favorite status. **Alt+Shift+F** (`model.toggleFavorites`, rebindable) toggles the catalog between All and Favorites, preserving search and vendor filters; the chips and footer show the effective shortcut. The filter starts at All each time the hub opens and is inactive in the assign view and role menu. Hidden favorites remain excluded.
- **Inspector (right):** logo, name, IN USE / FAVORITE badges, provider label + `provider/id` with a copy button, the model's `description` (hidden when null), the **effort slider** and **Used by**.
  - Effort slider: `off` + the model's `thinkingLevels` (none without a thinking step: roles then get `inherit`). It starts on the session's concrete level (`autoResolved ?? effective`) or the nearest lower level the model supports; the session level is marked. ←/→/Home/End on the focused slider, Alt+←/→ anywhere, or a click.
  - Used by: role chips (dot, id, effort, `session` flag; tooltip: name, cycle membership, provenance `source`) and "task subagents".
- **Actions** (disabled while a call runs; failures go to the pane's toasts):
  - **Use for this session** (Enter in the search box, double-click): `model.set {provider, id}`, then `thinking.set` only when the user moved that model's slider and it differs from the effort after the switch; closes. On the session model the button reads **Apply effort · <level>** (`thinking.set`) when the slider differs from the session, else "Current session model" (disabled). A model whose window is smaller than the conversation shows **Compact & use**: the hub closes, then `compact` → `model.set` (→ `thinking.set`), as in the [model switcher](#model-switcher).
  - **Assign to role…** (Alt+A) opens the assign view. The recorded effort is the slider level when the model's `assignableThinkingLevels` accept it, else `inherit`.
  - **Set as task model / Clear task model** (`model.assignTask`, **Alt+T** by default, rebindable): `model.setTask` / `model.clearTask` (removes only the session override). A Task model that comes from settings (`taskOverridden: false`) cannot be cleared here (button disabled). The button tooltip and footer show the effective binding; the shortcut is inactive in the assign view and role menu.
  - Assign, clear and task changes keep the dialog open and show an inline confirmation above the action row for 5 s (`@role → model · effort`, `was …`, "session switched" when `switched`; clear: the role's resolution afterwards with its non-default `source`, or "not set"; task: the new target or what it now follows).
- **Assign view ("List + preview")**, layered over the dialog body (header and footer inert): title "Assign <model> · <effort> to…"; a filter box (typing a role name lands on it) over a grouped role list (no `task`) with ✓ = already uses this model, ↻ = cycle, person = session role; the preview shows the group, `@role` + name, description, **Now → After** (model + effort; "Same model — only the effort changes"; "Already uses … changes nothing" without a bridge call), notes (assigning `@default` switches this session's model too; a non-default session role keeps the current model until applied again; the role cycle in `cycleOrder` order) and **Assign to @role** (Enter, click) — `model.assignRole {role, provider, id, thinkingLevel}`. **Clear role** (`model.clearRole {role}`) appears when the role is configured to this model and is not `default`. Success closes the view (focus returns to Assign to role…); Esc clears the filter, then goes back.
- **Keys:** ↑/↓ browse, Enter use, Alt+←/→ effort, Alt+A assign, Alt+T task (rebindable as `model.assignTask`), Alt+R role menu, Alt+F favorite, Alt+Shift+F favorites only (rebindable as `model.toggleFavorites`), Esc close (footer hints, plus "N of M models · K hidden"); Tab is trapped in the dialog. Esc peels one layer (assign view → role menu → hub): from an input the dialog handles it, from other controls the hub's `useModal` handler does. Global bindings that collide with the hub's fixed local keys while focus is in the dialog (Alt+A = `agents.open`, Shift+Tab = `thinking.cycle`, any user binding of the fixed hub keys) are taken over by LIFO handlers the hub registers, so they act in the hub instead.

### Vendor logos

`session/VendorLogo.tsx`, assets in `app/src/assets/provider-logos/` (from Artificial Analysis; see its `README.md`).
- Shown in Model hub rows, header, vendor filter, inspector, role menu and assign view, Model switcher rows (models and `@` quick roles), the composer model pill and the sidebar's [live session rows](#live-sessions) (cost tag).
- Keyed by the bridge's `vendor` (omp `model.identity.class`; [`model.list`](protocol.md#bridge-methods) models and [BridgeState](protocol.md#bridgestate) `model`). Role entries look up the vendor of the role's resolved model in `model.list`. `vendorLabel(vendor)` gives the vendor name (the hub's vendor filter).
- Map: `anthropic`; `openai`/`gpt-oss` → OpenAI; `gemini`/`gemma` → Google; `xai` → xAI; `kimi` → Moonshot AI; `deepseek`; `mimo` → Xiaomi; `glm` → Z.ai; `qwen` → Alibaba; `meta`; `mistral`; `minimax`; `amazon` → Amazon (AWS mark); `baidu`; `bytedance`; `cohere`; `stepfun`; `ai21`. Anything else (`unknown`, new classes, older bridges without `vendor`) shows lucide's `Cpu` icon.
- 16 px rounded tile by default (14 px in the composer pill and the sidebar row, 12–36 px across the Model hub), full color as shipped, `alt`/`title` = vendor name. An optional `label` replaces the vendor name as `alt`/`title` and names the otherwise `aria-hidden` `Cpu` icon (`role="img"`); the sidebar row passes the model and role. Dark marks on a transparent background (Cohere, Baidu, ByteDance, Mistral) get a light tile in the dark theme; the light theme drops it.
- Vite inlines files under 4 KB as `data:` URIs and emits larger ones as same-origin `/assets/*` files; the CSP `img-src` (`'self' … data:`) allows both.

### Model switcher

`session/ModelSwitcher.tsx` (Alt+P), the GUI form of omp's native Alt+P "Switch Model" picker. Needs the bridge. Uses the same master–detail dialog design and `.sv-mh-*` tokens as the [Model hub](#model-hub) (centred above the composer dock, narrower split), streamlined for temporary switching without role-assignment or favorite-editing controls.
- **Data & visibility:** loads host `models.catalog` (`useModelCatalog`, [Model visibility](#model-visibility)) and lists only models the host did not hide; a search never resurrects a hidden one, while `@` quick roles still resolve to hidden models. The header shows the current session model (with a `Hidden` badge when hidden), a static `effort` pill, a `target` (`session` / `task subagents`) toggle pill, a **Model visibility** icon button (`EyeOff`, with a warning dot while proposals await approval) and Close. An empty list explains when hidden models or filters are why, with **Clear search and filters** and **Manage model visibility…**.
- **Master (left):** search box (`@` switches to quick roles), read-only **All** / **Favorites** filter chips (using app-wide [Model hub favorites](#model-hub), no star-editing buttons), vendor icon filter, `N hidden` chip when hidden models exist, and collapsible provider groups sorted by model name with [vendor logos](#vendor-logos), context window, over-context warning icon and current-model checkmark.
- **Inspector (right) & Session mode (default):** shows the highlighted model's logo, name, `In use` / context / `Hidden` badges, provider + copyable `provider/id`, description, **Thinking effort** slider (`off` + `thinkingLevels`, starting on the session's concrete level or nearest lower supported stop; **Alt+←/→**, arrow keys on the focused slider, or click), a scope/compaction note, and a single primary action button.
  Enter (or double-click / primary button) runs `model.set {provider, id}` (session-only; role models unchanged), followed by `thinking.set` when the user moved the slider and it differs from the resolved effort, then closes. On the current session model the button reads **Apply effort · <level>** (`thinking.set`) when the slider differs from the session, else "Current session model" (disabled). A model whose window is smaller than `contextTokens` shows **Compact & use**: picking it closes the switcher, runs `compact {}`, and switches (plus effort if changed) only after compaction succeeds.
- **Quick roles:** a filter starting with `@` (outside Task mode) lists the `cycleOrder` roles (default/smol/slow…) that resolve to a model, in cycle order, with the vendor logo of the role's model and its explicit effort; the right pane previews the role's resolved model and effort. Enter or double-click applies `model.set {role}`, the same as Ctrl+P landing on that role.
- **Task mode:** Alt+P while the switcher is open (or clicking the header `target` pill; inactive in the `@` list) toggles Task mode. The effort card notes that Task overrides set the model only; Enter runs `model.setTask` (session-only) and reports it in a notice. The switcher registers its own `model.switch` handler while mounted; the pane's handler returns `false` while the switcher is open.
- **Assign highlighted task model:** `model.assignTask` (**Alt+T** by default, rebindable) assigns the highlighted model directly, in either Session or Task mode, without switching the session model or first toggling modes. Success closes the switcher and reports the session-only Task assignment. Inactive in `@` quick-role mode, on hidden models, or while a switch is running.
- **Favorites only:** **Alt+Shift+F** (`model.toggleFavorites`, rebindable) or the **Favorites** chip limits Session and Task mode to app-wide favorites; press again to show all visible models. Hidden favorites stay excluded, and the filter leaves `@` quick roles unchanged.
- **Keys & focus:** ↑/↓ browse, Alt+←/→ effort, Enter apply (except on focused buttons other than the primary action), `@` quick roles, Alt+T task, Alt+Shift+F favorites only, Alt+P session/task mode, Esc close; Tab is trapped in the dialog and focus returns to the opener on close. Footer hints follow effective bindings. Failures are reported through the pane's toasts.

### Snippets

`session/SnippetsPicker.tsx` (Alt+S, composer button), with pure form/selection helpers in `session/snippetEditor.ts`. Needs the bridge.
- Loads bridge `snippets.list` (including bundled `built-in` starter snippets plus inherited, user, and project snippets) and drops selected ids that no longer exist.
- Header provides the search filter and a **+ New** button to create a snippet in the user or project folder.
- Left pane splits matching snippets into **↑ Before your message** (prepend) and **↓ After your message** (append) zones separated by a visual **Your message goes here** divider; non-user sources (`built-in`, `project`, `inherited`) display a subtle source badge. Filtered by name or description via the header search input.
- Right inspector toggles between **Snippet Preview** (name, placement badge, optional source badge, `#order`, inline **Edit** / **Delete** actions for user/project snippets or **Customize** for built-in/inherited snippets, formatted body, and file path) and **Assembled Order (N)** (stacked prepend cards → Your composer message → append cards).
- Clicking **+ New**, **Edit**, or **Customize** switches the right inspector into an inline form (name, optional description, placement, user/project scope, optional order, body) backed by bridge `snippets.save` (`Ctrl+Enter` saves, `Esc` cancels back to preview). Customizing a built-in or inherited snippet saves an override copy in the chosen writable folder without modifying the original; deleting a user/project override uses inline confirmation and calls `snippets.delete`, restoring any shadowed built-in starter.
- Keys (when not editing): ↑/↓ (hovering also moves the highlight across the combined Before → After list); Space toggles the highlighted snippet, except while the filter has text (then it types a space); Enter toggles from the filter or applies elsewhere; Ctrl+Enter applies; Esc closes (or cancels an open editor / delete confirmation first). Closing or applying returns focus to the composer textarea so typing or pressing Enter works immediately.
- Footer provides a persisted **Disable defaults** checkbox (`settings.disableDefaultSnippets`: hides built-in starters while keeping user, inherited, and project snippets visible), **Clear all** (when any snippet is selected), **Cancel**, and **Apply**; **Apply** returns the selection in list order, which is the extension's application order.
### Agents

`collab-ui/agents/`: a desktop rendering of omp's TUI Agent Hub (omp v18.11.1 `packages/tui/src/overlays/agent-hub*.ts`). Data: `GuestSnapshot.agents` (roster), `.progress` (per-agent task progress, the only usage source) and `.lifecycle`, keyed by agent id.

- **Layer** (`AgentHubLayer` in `LiveSessionPane`, `.sv-agent-hub`, z-index 30): covers the pane from the transcript's top edge (below the header and any banner, measured with a `ResizeObserver`) to the bottom, dock included. One `useModal` handler: Esc closes the agent view if one is open, else the hub.
- **Toggle** (`agents.open`, Alt+A, header Agents button): opens the hub; closes the hub and any agent opened from it. From an agent opened off a tool card it opens the hub on that agent.
- **Hub** (`AgentHub.tsx`, logic in `hub.ts`), monospace, theme tokens only:
  - Header: "Agent Hub"; `Roster · Flat / By parent` toggle and status counts (`● 2 running · ○ 11 parked`, order running, idle, parked, aborted, zero counts hidden); totals `$cost · <time> active agent time · N req · N tools · N tok · R/M measured` (R = agents with progress), or `Usage — · 0/M measured`.
  - Roster: subagents only (`kind === "sub"`). Flat order is status (running, idle, parked, aborted), then last activity (newest first), then id; the order is frozen on first non-empty render and later newcomers are ranked the same way and placed above existing rows (native `rowOrder`). By parent is native `projectAgentTree` (parent before children; a group sits at its earliest row; `├── `/`└── `/`│   ` rails). The ranking lives while the hub component is mounted (hub or agent view open); view mode and selection persist in the pane.
  - Row: (1) caret `›`, status glyph (running ● accent, idle ● success, parked ○ muted, aborted ■ error), bold agent id (`FileReader`, `Delegator.EchoChild`, as native; omp's Collab `displayName` is the agent type, so it is not used), `↳ <parent id>` in Flat when the parent is a subagent; right: model chip `ROLE · model ◒ high`. (2) task (description, else task, with the "Complete assignment thoroughly:" preamble stripped). (3) metric columns cost, `<time> active`, req, tools, tok, age (fixed `ch` widths, native `formatMetricColumns`). Missing data shows `—`.
  - Model chip: role tag only when progress carries `modelRole` (built-in tag such as `SMOL`, else the raw role name; colored per omp's role color); model from `resolvedModel` with the provider prefix stripped (kept, with `fallback →`, when `resolvedModelIsFallback`); thinking from a `:level` suffix of `resolvedModel`, else `resolvedThinkingLevel`, hidden for `off`/`inherit`.
  - No overlap: every line is one clipped flex row; the chip and fixed prefixes never shrink, free text ellipsizes; on the identity line the parent breadcrumb gives way before the name (`agents.css` header comment).
  - Detail pane (hidden below ~700 px pane width): glyph + agent type, id, `status · <time> active · age`, chip; Task; Current (`currentToolIntent ?? lastIntent`); Usage and context gauge (`206K/1M 21%`); Lineage (spawned by, children preview `… +N` fitted to the pane width, Registered time); Output (`sessionFile`, tail-fitted); Recent activity (`recentTools` oldest first with ✓/✗, then the running tool with ⟳).
  - Keys while the hub has focus (it takes focus on open): ↑/↓ select (clamped, scrolls into view), Enter open, Tab Flat/By parent, never while typing in a text field. Click selects, double-click opens.
- **Agent view** (`AgentView.tsx`): full pane, breadcrumb `‹ Agent Hub / <id>` (or `‹ Transcript` when opened from a tool card badge, `ToolRenderHost.openAgent`), status, model chip, Kill/Revive; a stats line; the transcript; chat. On a narrow pane the header wraps the chip to a second row instead of clipping it.
  - It polls `client.fetchTranscript(agentId, cursor)` every 1.2 s through `decideTranscriptPoll` and appends parsed JSONL. A host `error` stops polling and is shown. Before appending, `transcriptImages.ts` resolves journal-backed images through the explicit `LiveSessionPane` → `AgentHub` → `AgentView` read-only callback and host [`session.imageBlob`](protocol.md#session-imageblob). User/custom and tool-result images share this path, including the existing image viewer; inline images are unchanged. Lookup state is bounded and scoped to the current agent/client/session generation/access owner, with no late publication or repeated polling retries. Missing, oversized, malformed or budget-exhausted images are visible as unavailable blocks, never broken blob-as-base64 URLs. View-only transcript readers can still display images.
  - `kill`, `revive` and text-only `chat` retain `client.agentCmd`; these controls are hidden when `!canMutate`.
  - **Image chat** (`AgentComposer.tsx`): paste images, choose multiple files with Attach image (the same file can be selected again), or drop Explorer files on this selected agent's visible transcript/composer. Previews have Remove image buttons. Image-only and text+image sends use `LiveSessionPane` → `session/bridge.ts` `promptSubagentImages` → authenticated bridge [`subagents.prompt`](protocol.md#bridge-methods); ordinary text never switches transport. Image-bearing text cannot run slash commands or expand prompt templates (which could discard images); normal CLI `@mention` expansion remains. Attach requires both current write permission and a connected bridge, rechecked with the current instance/session generation, client and selected subagent at submission. Validation, request limits and admission results are specified only in the protocol.
  - Image drafts remain visible while admission is pending, duplicate submits are blocked, and an inline error retains the current draft/images on failure (including semantic errors or missing/mismatched admission). Confirmed admission removes only the submitted attachments still present in the draft and clears text only when it has not changed; new typing, image removals and incoming attachments survive. A timeout, bridge close or disconnect preserves the payload and warns to check the transcript before retrying because delivery is unknown; nothing automatically resends. Enter sends, Shift+Enter inserts a newline, and IME-confirming Enter does not send. Switching agents, replacing the client or unmounting resets composer ownership; late reads/results cannot alter another agent's draft. Temporary read-only access hides, rather than discards, that same owner's editor.
  - Agent drops hit-test this view's `.ag-view-body`/`.ag-chat`, not the global overlay count (the agent view is itself an overlay). Headers, roster, other panes and covering dialogs/viewers are excluded, and the underlying main draft is untouched. Supported images share the main composer's readers/encoding/previews; other paths are inserted only into this agent's text at its selection. Async ingestion merges into the latest draft, rechecks permission, and is cancelled when hidden, unmounted or switched. Leaving while an image submission is unresolved invalidates its editor ownership; on return, the retained draft warns to check the transcript before retrying instead of silently resending.
  - Esc or the breadcrumb returns to the hub with the same row selected (or to the transcript).

### Image viewer

`collab-ui/lib/image-viewer.tsx`: one module-level slot that transcript and tool images open. Each pane mounts `session/ImageOverlay.tsx`, which registers Esc through `useModal`. Clicking anywhere closes it. Transcript diagrams open their own zoom/pan viewer (Diagrams under [Ported collab-ui](#ported-collab-ui)).

### Esc stack

Esc is the action `session.interrupt`. Its handler stack, newest first:
1. Open overlays: `useModal` users (the Model hub peels one layer per Esc: assign view, role menu, then the hub; the Agent Hub layer: agent view, then the hub), the composer's [slash popup](#slash-command-popup), the context menus (`ContextMenu`) and, above its menu, the folder menu's placement submenu. They close themselves.
2. Open session find: closes find and restores focus, without aborting the session.
3. The visible `LiveSessionPane`: aborts if busy, else returns `false`.
4. The built-in fallback: aborts the selected live session via the bridge if busy.

When every handler returns `false`, the key passes through, so it can still close native popups and clear inputs.

## Keybindings and palette

### Action registry

`state/keys.ts`.
- **Catalog:** `ACTIONS` holds the built-in actions (`id`, `title`, `category`, `defaultKey`, `scope`, `hold` for press-and-hold actions, and optional `disabledReason(settings)`). Their ids are a contract with the session view and the right panel.
- **Off actions:** `disabledReason(settings)` returns a note while the action is off, today "Speech-to-text is off (Settings → Speech)" for `dictation.hold` and `dictation.toggle` when `speech.enabled` is `false`. An off action never fires from the keyboard (its keys pass through unclaimed; a hold gesture gets `enabled() === false`), is hidden from the palette, and shows greyed in the keymap ([Rebinding](#rebinding)).
- **`registerAction(id, handler, meta?)`** pushes a handler onto that id's stack and returns an unregister function. The newest handler runs first; returning `false` passes to the next one. A `Promise` result counts as handled, and its rejection becomes an error notice. `meta` registers palette/keymap metadata for ids not in the catalog.
- **`runAction(id)`** runs the stack and turns thrown errors into notices.
- The palette lists only actions with at least one handler (`hasHandler`) that are not off.
- **Hold actions** (`hold: true`, today only `dictation.hold`): `registerHoldAction(id, {press, release})` registers the one handler (newest wins). They never go through `runAction` and are not in the palette.

### Default bindings

| Action id | Default | Scope | Effect (handler) |
|---|---|---|---|
| `palette.open` | Ctrl+K | global | Toggle the command palette |
| `session.new` | Ctrl+N | input | New session dialog |
| `session.newTemp` | Ctrl+Shift+N | input | Start a new default-profile session in the OS temp folder (`launchTempSession`, ignores key repeat) |
| `model.cycleForward` / `model.cycleBackward` | Ctrl+P / Ctrl+Shift+P | input | Bridge `model.cycle {direction}` on the selected live session |
| `model.switch` | Alt+P | input | Model switcher (visible pane); inside it, toggles Task mode |
| `model.hub` | Alt+M | input | Model hub (visible pane) |
| `model.assignTask` | Alt+T | input | In the model switcher, assign the highlighted model to Task subagents; in the Model hub, set/clear its task override |
| `model.toggleFavorites` | Alt+Shift+F | input | Toggle favorites-only models in the open Model hub or model switcher (Session/Task mode); does not change saved favorites |
| `thinking.cycle` | Shift+Tab | input | Bridge `thinking.cycle` |
| `snippets.open` | Alt+S | input | Snippets picker (visible pane) |
| `agents.open` | Alt+A | input | Agent Hub (visible pane); while focus is in the Model hub, its Assign to role… |
| `dictation.hold` | Ctrl+Alt (bare modifiers) | see [Focus scopes](#focus-scopes) | Hold to dictate: [dictation](#dictation) runs while held |
| `dictation.toggle` | — | input | Toggle dictation (same as the composer mic button) |
| `session.interrupt` | Escape | input | [Esc stack](#esc-stack) |
| `composer.focus` | Ctrl+L | input | Focus the composer |
| `session.find` | Ctrl+F | input | [Find in session](#find-in-session); excludes right-panel/local and nested-overlay targets before claiming the key |
| `session.rename` | — | input | [Rename session dialog](#session-context-menu) for the selected live session |
| `session.end` | Ctrl+Shift+W | input | [End the selected live session](#session-context-menu); confirm interruption when busy; keep saved history |
| `session.compact` | — | input | Bridge `compact {}` |
| `session.next` / `session.prev` | Ctrl+Tab / Ctrl+Shift+Tab | global | Step through `orderedSessions()` (wraps) |
| `session.back` / `session.forward` | Alt+ArrowLeft / Alt+ArrowRight, mouse side buttons | input | Browser-style history of selected sessions (`state/navHistory.ts`, last 50, sessionStorage `omp.nav`): Back/Forward re-select; a new selection after Back drops the Forward entries; ended live sessions are skipped. Not in terminals/editors; the Model hub keeps Alt+Arrow for effort |
| `session.goto1`…`9` | Ctrl+1…9 | global | Select the n-th session in left-pane order |
| `history.toggle` | — | input | Expand/collapse Previous sessions |
| `layout.toggleRight` | Ctrl+Alt+B | input | Toggle the right panel |
| `transcript.toggleCondensed` | Ctrl+Alt+O | input | Toggle full / condensed live conversation output (same as the composer eye button) |
| `settings.open` | Ctrl+, | input | Settings |
| `host.reconnect` | — | input | `host.reconnect()` |
| `app.reload` | — | input | `location.reload()` |
| `app.quit` | — | input | `quitApp()` |

The bridge fallbacks (`state/builtinActions.ts` `onSelectedBridge`) return "not handled" when no live session is selected. With a session but no bridge, they show "This session has no OMP Desktop bridge connected."

### Focus scopes

`installKeyDispatcher()` is one capture-phase `keydown` listener on `window`, plus a capture-phase `keyup` listener and a window `blur` listener for hold actions:
0. **Hold gestures** (`state/hold.ts` `HoldGesture`, pure, `hold.test.ts`) see every keydown/keyup first. A **bare-modifier** binding (`Ctrl+Alt`) arms on a fresh (non-repeat) modifier keydown that leaves exactly those modifiers down with no other key held, and starts (`press`) after 300 ms. Any other keydown or extra modifier while armed cancels it until one of its modifiers is released, so `Ctrl+Alt+B` still toggles the panel; AltGr (`key === "AltGraph"` or `getModifierState("AltGraph")`) never arms it. Releasing one of the modifiers runs `release`, for a started gesture and also for a tap released before the 300 ms (so a tap stops a dictation started by the button); a cancelled gesture releases nothing. Bare-modifier events are never consumed, and keys pressed while it runs pass through. It may arm in every focus scope except `record`, never while a modal is open, and only while the window has focus. A **keyed** binding (`F8`, `Ctrl+Shift+D`) starts on its keydown (scope rules as for `input` actions) and ends on its key's keyup; those events are consumed. Window `blur` ends a started gesture and cancels an armed one. While the action is [off](#action-registry) (`enabled()` false) the gesture ignores every key: nothing arms, starts or is consumed, and a gesture in progress is dropped without `release`.
1. **Ignore** IME composition and events whose default was already prevented.
2. **Build the combo** with `comboFromEvent`: `Ctrl+Alt+Shift+Meta+Key`. Letters and digits use the physical key when needed (`KeyX`, `DigitN`, `NumpadN`).
3. **Classify the focus target:**

   | Scope | Matches | Bindings that fire |
   |---|---|---|
   | `record` | `[data-keyscope="record"]` (the Settings key recorder) | none |
   | `local` | `[data-keyscope="local"]`, `.xterm`, `.monaco-editor` | `global` actions only, so terminals and editors keep their keys |
   | `composer` | `[data-keyscope="composer"]` (the session composer) | all, including bare Esc and Shift+Tab |
   | `input` | other `input`/`textarea`/`select`/contenteditable | `global`, plus `input` actions only with Ctrl or Alt |
   | `app` | anything else | all |
4. **Modal open:** only `palette.open` fires. An [off action](#action-registry) never fires, and its key is not claimed.
5. **Key repeat:** auto-repeat is swallowed for every action except `session.*`; `session.end` additionally ignores repeat events to prevent cascading shutdowns.
6. **Claiming the key:** a handled key is `preventDefault` + `stopPropagation`. A matched **Ctrl** combo is claimed even when no handler takes it, so it never falls through to WebView2. WebView2's own accelerators are also disabled natively ([Window lifecycle](#window-lifecycle)).

The browser pane is a separate native webview: its keys never reach this dispatcher. New terminal/editor containers must carry `data-keyscope="local"`; the right panel's do ([right-panel.md](right-panel.md#panel-shell)).

### Rebinding

Settings → **Keyboard shortcuts** (`shell/SettingsDialog.tsx`).
- **Recording:** click a combo, then press keys. Backspace/Delete unbinds; Esc cancels. For a hold action, pressing two or more modifiers and releasing them without another key records the bare modifier set (`bareModifierCombo`; a single modifier starts over).
- **Reset:** per-action reset buttons, plus **Reset all**.
- **Conflicts:** the tooltip names the other actions bound to the same combo. Recording a combo for `dictation.hold` or `dictation.toggle` that another action uses, or overlaps (`combosOverlap`: a bare modifier set overlaps every keyed combo holding all of those modifiers, e.g. `Ctrl+Alt` and `Ctrl+Alt+B`), opens a confirm dialog "<titles> already uses this (<combo>). Use it anyway?" (**Cancel** / **Use it anyway**).
- **Off actions** ([`disabledReason`](#action-registry)): listed greyed (`.kb-row.is-disabled`) with the note under the title, e.g. "Speech-to-text is off (Settings → Speech)" for both dictation actions; they can still be rebound, with the same conflict confirm.
- **Storage:** overrides are written to `settings.keybindings[id]` (`null` = unbound). Setting the default removes the override.
- **Parsing:** `normalizeCombo` (`state/combo.ts`, pure, `combo.test.ts`) accepts aliases (`ctrl/control`, `alt/option`, `cmd/win/meta`, `esc`, `del`, `return`, `space`, `Ctrl++`); for hold actions (`bareModifiers`) also a set of two or more modifiers without a key.

### Command palette

`shell/CommandPalette.tsx` (cmdk, custom filtering: every whitespace token must occur).

| Group | Content |
|---|---|
| Run in <session> | Raw `Run /…` item when the input starts with `/`, a live bridged session is selected, and the input is complete (has args, names an exact command/alias, or nothing listed matches — file commands/templates are not in `commands.list`) |
| Actions | Actions with a handler, matching title/category; `palette.open` and `session.goto*` hidden; shows bindings |
| Sessions | Live sessions matching title, cwd, profile; selecting switches |
| Built-in / Extension / Prompt templates / Skills / File commands | Bridge `commands.list` for the selected session (cached 30 s per instance, shared with the composer's [slash popup](#slash-command-popup): `session/commands.ts` `useBridgeCommands`), grouped by `source`; without `/` only shown for a non-empty query |

- **Slash mode** (input starts with `/`) shows only commands. Picking a command that takes args switches to `/<name> ` args mode; otherwise it runs.
- **Running** calls `session/slashRouter.ts` `runSlashCommand` (closing the palette before Desktop UI intercepts or Raw OMP notices, and otherwise calling the typed bridge method or `command.run {text}`). Bridge errors (e.g. `composer_busy`) show in the banner and the palette stays open.
- **Esc** in slash mode with text clears the input; otherwise it closes the palette.
- The footer shows the target session.

## Settings view

`shell/SettingsDialog.tsx` (Ctrl+,, the footer gear, the footer Updates button via `openUpdates()`, or the host indicator). Renders as a full-viewport overlay (`.st-page`, `z-index: 90`, below `VisibilityReview` and portaled confirmation modals) with a categorized left sidebar (Preferences / Workspace / System), a **Back to workspace** button, an instant search bar (`/` or Ctrl+F) that jumps to and pulses matching rows, and a host status footer pill. It opens on `useUi.settingsTab` when set (`openModelVisibility(instanceId)` → **Models**, `openUpdates()` → **Updates**), else on **Appearance**; Esc closes (or clears active search first). The Models item shows a pending count badge while visibility proposals await approval, Speech shows an enabled dot, and Updates shows the new-commit count badge.

| Section | Content |
|---|---|
| Appearance | Theme segmented control (System/Dark/Light); visual 7-palette **Color theme** card grid (`settings.chatPalette`, see [Chat palettes](#chat-palettes)); live transcript preview; **Typography & layout** card: **Text size** slider 12–20 with monospace readout, **Spacing** segmented control (Compact/Comfortable/Relaxed), **Font** segmented control (Inter/Segoe UI), **Bold colors** segmented control (By meaning/Accent/Off), and **Format replies for the desktop** toggle switch |
| Notifications | Grouped card of toggle switches for Windows toasts (`toasts.ask`, `approval`, `error`, `completion`) |
| Speech & voice | `shell/SpeechTab.tsx`: toggle switch (`settings.speech.enabled`), microphone selector + refresh (`stt_list_mics`), **Local model** 2-column metadata grid (Moonshine Base, status, size, location) with **Show in folder** / **Delete model** / **Re-download** / **Download…** (inline `SpeechSetup`), and dictation shortcut hints |
| Keyboard shortcuts | [Rebinding](#rebinding), rendered in grouped cards per action category with **Reset all** and portaled conflict confirmation modal |
| Models | `shell/ModelVisibilityTab.tsx`: model visibility ([Model visibility](#model-visibility)) in grouped cards — pending proposals with **Review…**, catalog source & GPT/Claude minimum-generation rules, searchable/filterable provider groups with Auto/Hide/Keep controls, foreign overrides, and footer actions (**Remove all rules**, **Discard edits**, **Review & approve…**) |
| Usage limits | `shell/UsageLimitsTab.tsx` (store `useUsageLimits`): header with dynamic profile filter (`All profiles` + each profile) and live **Refresh** (`force: true` cache invalidation); search bar + **Low (≤20% left)** filter; sticky left provider rail beside separated provider sections with sticky left provider gutters and flat-divided monochrome account rows (top-left email + stale hint, top-right slash-separated profiles with red strikethrough when disabled, stacked full-width 5-hour and 7-day rectangular bars turning red at ≤20% left / ≥80% used, and prepaid balance boxes red at ≤0); `ProfileAccountsTable` stays exported for the New session dialog |
| Terminal & browser | Grouped card for **Terminal shell** (`terminalShell` + resolved `info.shellPath` status) and **Browser search URL** (`browser.searchUrl` + `%s` validation) |
| Broker & relay | Grouped cards for **Auth broker** (toggle `authBrokerMonitor` "Monitor broker status", `authBrokerUrl`, live reachability status) and **Collab relay** (toggles `localRelay.enabled`, `localRelay.upstream`, live port/rooms status) |
| Host & diagnostics | 2-column metadata grid (Status, Version, Host PID, Port, Host started, Connected, omp, Bridge, Terminal shell, Data dir) + **Reconnect**; calls `refreshHostInfo()` on mount while connected |
| Updates | Summary + **Check now**, version pills (`installedVersion` → `latestVersion`), layered versioned release notes (**New Features → Changes → Bug Fixes**, `shell/releaseNotes.ts`), **Previous versions** disclosure, run/prepare/ready/failed banners, direct apply for `WebOnly`/`GuiOnly` updates and inline confirmation banner with live PTY counts for `Full` updates, and collapsed **Technical details** with 2-column metadata grid and commits card |

## Collab client

`packages/collab-client` (`@omp-desktop/collab-client`, private, MIT) is a framework-free Collab v3 **guest**: relay WebSocket, AES-256-GCM, and a session replica. It is ported from oh-my-pi `collab-web` + `wire` @ `2a2c6dc` (the upstream commit the port was taken from). It uses only web-platform globals (WebSocket, WebCrypto, timers); `tsconfig.lib.json` type-checks `src/` with no `@types/node` to prove it. The same code runs in Node 24+ (scripts; `engines` `>=24`, as the repo's `.nvmrc`) and in WebView2. Its scripts need their own `npm ci` in `packages/collab-client`; the app depends on it as `file:../packages/collab-client`, and Vite bundles its TypeScript sources (`exports: ./src/index.ts`). How Collab is used across the system: [protocol.md](protocol.md#collab-usage).

| File | Role |
|---|---|
| `src/link.ts` | `parseCollabLink`: bare `<roomId>.<key>` (default relay `wss://my.omp.sh`), `host[:port]/r/…`, `wss://…/r/<roomId>.<key>`, legacy `#`/`%23`, `https://web/#<link>`, and omp's loopback-relay form `http://127.0.0.1:<p>/#ws://127.0.0.1:<p>/r/<roomId>.<key>` (what [`session.link`](protocol.md#session-link) returns for a session on the host's local relay). The key is 32 B (view) or 32 + 16 B write token (control). Plain `ws://` is allowed only for `localhost` and `127.0.0.1`; `ws://[::1]` is refused with an explicit error, since the GUI CSP cannot allow IPv6 literals. **Errors never echo the link.** `phoneLink(link, upstreamWebOrigin = DEFAULT_WEB_URL)`: a loopback-relay link → `<upstreamWebOrigin>/#<roomId>.<key>` (same room and secret, reached through the local relay's upstream bridge); a link on the viewer's own relay (`wss://<viewer host>`) → that browser form; anything else, an unparseable link or a non-`https:` origin → `null` ([Open on phone](#open-on-phone)). Envelope `[u32 BE peerId][sealed]`. Tests: `app/src/session/phoneLink.test.ts` (app `npm test`). |
| `src/codec.ts` | `importRoomKey`, `seal`/`open`: AES-GCM, `[12 B IV][ciphertext+tag]`, JSON payload |
| `src/socket.ts` | `CollabSocket` (not exported): `<wsUrl>?role=guest`; seals and opens through serialized chains (send order and arrival order preserved); queues ≤256 sealed frames while disconnected; reports every socket open/close as a `ConnectionEvent` |
| `src/client.ts` | `connect()` / `GuestClient`: frame application, immutable `GuestSnapshot` |
| `src/wire.ts` | Wire v3 types; `COLLAB_PROTO = 3`, `DEFAULT_RELAY_URL` (`wss://my.omp.sh`), `DEFAULT_WEB_URL` (`https://my.omp.sh`, the viewer of browser deep links), `COLLAB_PROMPT_MESSAGE_TYPE = "collab-prompt"` |
| `src/jsonl.ts`, `src/transcript-poll.ts` | Incremental JSONL with carry; `decideTranscriptPoll` → `retry` (null reply) / `stop` (host error) / `advance` |

**Reconnect policy (`socket.ts`):**

| Close | Behavior |
|---|---|
| Normal drop | Reconnect with exponential backoff 1 s → 30 s, ±25 % jitter |
| 4001 room closed | Retry (the host is recreating the room) |
| 4004 no such room | Retry only while recovering from a 4001 (until the next frame is received); otherwise fatal |
| 4009 host already connected, 4029 room full | Fatal |
| Decrypt failure | Fatal ("bad key or corrupted frame"), never reconnects |

**`GuestClient` API**, used by `session/runtimeCore.ts`, `LiveSessionPane` and `AgentView`:

| Member | Notes |
|---|---|
| `connect(link, {displayName, onConnection?})` | Parses the link (throws on error), opens the socket, sends `hello {proto: 3, name, writeToken?}` on each open |
| `onConnection(event: ConnectionEvent)` | Diagnostics callback, fired for every relay socket open and close of this guest; listener errors are swallowed. `{kind: "open", attempt}`: retries that led to this socket (0 on a fresh connect). `{kind: "close", code, reason, wasClean, willRetry, delayMs, attempt}`: raw close code and reason (≤200 chars); with `willRetry`, `delayMs` (rounded) and `attempt` are the reconnect just scheduled (computed before the close is applied), else `delayMs` is `null` and `attempt` the current count. `close()` and a decrypt failure report code 1000. Never carries the link URL, room id or key |
| `onChange(cb)` / `getSnapshot()` | `useSyncExternalStore`-compatible and bound. Each applied frame publishes a new snapshot, but `entries` keeps its reference until an entry-mutating frame |
| `whenLive()` | Resolves at phase `live`, rejects on `ended` |
| `prompt(text, images?)` | Guest prompt; the host injects it as a `collab-prompt` custom message (steers when busy); no ack; slash commands not expanded |
| `abort()`, `answerUiRequest(reqId, value?)`, `agentCmd("chat"\|"kill"\|"revive", agentId, text?)` | Control frames (rejected by the host for view-only guests) |
| `fetchTranscript(agentId, fromByte)` | Subagent JSONL read; 10 s timeout → `null` (retryable) |
| `welcomeCount` / `seedSubagents(welcome, progress, lifecycle)` | Welcomes applied so far; out-of-band seed of `progress`/`lifecycle` (OMP Desktop addition, see [Subagent seed](#collab-join-rejoin-and-lru)): fills only ids without an entry, ignored unless `welcome === welcomeCount` |
| `close()` | Leave (closes the socket) |

**Snapshot semantics:**
- `phase` moves through `connecting → waiting → live`, with `reconnecting` and `ended` (+ `endedReason`).
- **Timeouts:** a missing welcome ends the join after 30 s. A snapshot whose next chunk does not arrive within 30 s ends it.
- **Chunked snapshot:** buffered and published once complete (on `final`, or when all `entryCount` entries have arrived). Live `entry` frames received meanwhile are appended after it. A re-welcome keeps the old entries on screen until the new snapshot completes.
- **`stream`:** the streaming assistant ghost, held until its committed entry lands.
- **`activeTools`:** from `tool_execution_*` events. A `state` frame with `isStreaming:false` clears them and sets `working` false.
- Also: `state` (model, thinking, queue count, context usage, participants), `agents`, `progress`/`lifecycle` (subagent bus, plus `seedSubagents` entries; a welcome clears both), `uiRequests` (oldest first), `notices` (capped at 50), `readOnly`, and `loading {received,total}`.

**Scripts** (`npm run …` in `packages/collab-client`):

| Script | What | Safety |
|---|---|---|
| `typecheck` | `tsc` for the scripts config and the lib-only config | — |
| `loopback` (`scripts/loopback-cli.ts`) | Scripted mock host on a throwaway relay room (random key) walks the whole v3 grammar against a real `GuestClient`, plus `seedSubagents` precedence (live beats seeded, re-welcome clears, stale seed dropped); no omp, no LLM | Talks to the public relay; nothing secret logged |
| `probe` (`scripts/relay-probe.ts`) | Relay throughput probe replaying an omp-like token burst | Same |
| `smoke` (`scripts/smoke.ts --instance <id\|pid> …`) | Joins a **running** omp session via `omp collab link`, prompts, streams, answers ask, aborts | **Only against a throwaway session you started**; link is redacted, never printed |
| `guest-watch` (`scripts/guest-watch.ts [--duration <min>] [--name <display name>]`) | Joins the room of the link in env `COLLAB_LINK` as a `GuestClient` (the "phone" in local-relay E2E runs) and logs ISO-timestamped socket opens/closes, phase changes and welcomes until Ctrl+C, `--duration` or the join ending; prints a summary (live %, opens, closes by code, welcomes). Usage: [development.md](development.md#guest-watch) | Link only from the env var (never argv); the link, room id and key are never printed (relay origin and access level only; close/end reasons scrubbed) |

## Ported collab-ui

`app/src/collab-ui/` is an MIT port of oh-my-pi `packages/collab-web` (and `packages/utils` marked/math) @ `2a2c6dcbbb558c0f8145f67f28b3370984f2bf60`.
- **License:** `LICENSE-oh-my-pi` sits in this folder, and every ported file starts with an upstream header. Files changed relative to upstream carry a `Changes:` note. **Keep the header when editing, and extend `Changes:`.**

| Dir | Content |
|---|---|
| `transcript/` | `Transcript` (entries, stream ghost, active tools, thinking blocks), `condensed.ts` (desktop-only, pure: condensed-view rows), `ToolCard`, `Markdown`, `math`; `palettes.css` (desktop-only [chat palettes](#chat-palettes)); `diagrams.ts` + `diagrams-render.ts` + `diagrams.css` (desktop-only Mermaid/SVG figures); `diagram-viewer.tsx` + `diagram-viewer.css` (desktop-only expanded diagram dialog) |
| `tool-render/` | Renderer contract (`types.ts`: `Summary` + optional `Body`), `ToolView`, shared `parts`/`util`, `registry.ts` (wire tool name/alias → renderer; unknown → `generic.tsx`), `tools/*.tsx` |
| `agents/` | `AgentHub` (hub; desktop rendering of omp's TUI Agent Hub), `hub.ts` (ordering, tree, metrics, role/model/thinking chip), `ModelChip`, `AgentView` (ported `AgentDrawer`), `agents.css` |
| `shell/` | `AskPanel` (extracted from upstream Composer), `ask-recommendation.ts` (desktop-only, pure: [recommended option](#live-session-pane) of an ask request), `ask-context.ts` (desktop-only, pure: muted context + bold main question split for `AskPanel`; tests in `ask-context.test.ts`), `Toasts` |
| `lib/` | `format`, `highlight` (desktop-only), `image-viewer` (desktop-only), `selection` (desktop-only: [click-vs-select guard](#text-selection-and-copy)) |
| `vendor/` | Upstream `marked` fork and `math-delimiters` |
| `theme.css` | Desktop-only token bridge (`.cu-root`, re-applied on the [chat palette](#chat-palettes) regions): upstream names (`--fg`, `--bg-raised`, `--err`, …) → desktop tokens, plus the default highlight.js palette |
| `todos/` | Desktop-only. `todos.ts`: the typed todo plan (`TodoStatus` incl. `blocked`, `TodoTask {content, status, blocker}`, `TodoPhase`), `parseTodoPhases` (defensive: unknown status → pending, malformed entries dropped), `latestTodoPhases(entries)` (newest non-`view` `todo` result or `user_todo_edit` entry, through `normalizeActiveTask`), `countTodos`/`countTasks` (abandoned excluded), `phaseStatus`; tests in `todos.test.ts`. `TodoTree.tsx` + `todo-tree.css` (`tt-*`, global tokens): phases as status nodes with name and `done/total`, tasks indented beneath on a rail; finished phases collapsed, each phase row a toggle; `working` animates the active task and its phase; `compact` for tool cards. Used by the `todo` tool card, the todo strip and the right panel's Todos tab ([right-panel.md#todos](right-panel.md#todos)) |

Desktop changes vs upstream (from the file headers):
- **Transcript windowing:**
  - 100 entries are mounted at the tail. Scrolling within 200 px of the top mounts the previous window, or fetches an older page through the `earlier` prop (previous-session paging), anchored so the content does not jump.
  - The tail lock re-arms within 40 px of the bottom. A `live` transition jumps to the tail. While locked, the tail stays in view when the scroller resizes (a growing composer, a window resize): a `ResizeObserver` re-follows it. `autosizeTextarea` holds the textarea parent's height while it measures, so typing never shrinks the layout above it and clamps the transcript's scroll.
  - The scroll offset survives `<Activity>` hide/show.
- **Condensed view** (`condensed` prop, set only by `LiveSessionPane` from the [composer toggle](#composer); default off outside [Find](#find-in-session)). `condensed.ts` derives the rows from all entries, and the 100-row window and earlier-paging then apply to those rows. Find uses the same rows without windowing in both live and previous sessions:
  - **Turns:** a prompt is a user message that is not `synthetic` or a `collab-prompt` custom message; its row renders as in the full view. A turn is the entries from one prompt to the next; entries before the first prompt are a turn of their own.
  - **Reply:** every completed assistant message in the turn (`stopReason !== "toolUse"`) with non-blank text renders as its own assistant row in order (`<prompt id>:reply`, then `<prompt id>:reply:<n>`), so synthetic continuations (such as an out-of-order `todo done` reminder after a finished answer) do not overwrite earlier replies. Intermediate `toolUse` narration is hidden once any completed reply exists; before then, the turn falls back to its latest non-blank `toolUse` text. When the turn's last assistant message ended in `error`/`aborted`, its stop chip shows under the turn's last reply, or alone when the turn has no text. Thinking, tool cards and results, synthetic user messages, other custom messages, compaction/branch dividers, model/thinking markers and active-tool tail cards are hidden.
  - **Running turn** (a stream, or `working`): a provisional `toolUse` fallback is replaced by the stream's non-blank text (Markdown uncached while streaming), whereas already-completed replies stay visible and a new stream appends below them; stop chips are hidden while running. The `thinking…` shimmer shows while `working` and no text is streaming (also while tools run).
  - Toggling drops the scroll pin and jumps to the tail.
- **Images:** message and tool-result images open the in-app image viewer, not Blob popup windows.
- **Markdown:**
  - Raw HTML is never emitted. Image tags are interpreted as described below; other HTML is escaped. Links are limited to `http(s)`/`mailto` (opened externally by the pane) and `file:` URLs of `.jsonl` files ([session links](#session-links)).
  - **Inserted images:** use `![Chart](art/chart.png)` or `<img src="art/chart.png" alt="Chart" width="480">`. Optional width and height accept numbers, px, %, vw, vh, ch or em. Once the message settles, nearby workspace images and image data URIs display inline. Relative paths start at the session folder (the parent session for Agent Hub); previous sessions use their saved folder. Local previews reflect files **as they are now**. PNG, JPEG, GIF and WebP files must stay inside that folder and be at most 5 MiB.
  - HTTP(S) images show **Load image from …** first. Click to request a direct image (no redirects, same file types and size limit). An unavailable image shows its label. Click a preview for the [image viewer](#image-viewer); a linked Markdown image keeps its link instead.
  - **File trees:** start a line with `:::tree` and an optional title, use an indented list (`- app/`, then an indented `- main.ts`), and close with `:::` on its own line. Parent folders and names ending in `/` are highlighted. Labels are literal text. Code fences stay code; an unfinished tree stays in Markdown.
  - Fenced code is highlighted with a bundled highlight.js core: 23 languages, plus `jsonl`/`ndjson` → json.
  - Settled text's HTML is kept in an LRU (800 entries, ≤64 KiB each); streaming text bypasses it.
- **Math:** KaTeX with `output: "mathml"`, so no KaTeX CSS or fonts are bundled.
- **Diagrams** (desktop-only, `transcript/diagrams*.ts`):
  - The `code` renderer wraps ```` ```mermaid ```` and ```` ```svg ```` fences in a `.tr-diagram-slot` (source in `data-dg-src`, the normal code block inside). While a message streams (`Markdown cache={false}`) the slot stays that code block.
  - Once settled, an effect in `Markdown` hydrates the slots one at a time: each becomes a bordered `figure.tr-diagram` with the SVG, plus a **Show source** `<details>` holding the original code block. React re-applies `__html` only when the HTML string changes, so re-renders keep hydrated figures; a new string gets a fresh pass, and an unmounted pass never touches the DOM. Raw renderer output (and parse results) is cached per engine/theme/source in a 64-entry LRU, so remounts and windowing only re-sanitize. Each mounted figure or failure note dispatches a bubbling `tr-diagram-resized` event; `Transcript` re-follows its tail on it while bottom-locked, since hydration changes the row height after the last state update.
  - Mermaid: official `mermaid.parse` decides validity first (beautiful-mermaid also lays out some invalid sources, such as `A[unclosed --> B`, which would show a wrong diagram), so every mermaid fence loads official mermaid's core. Then [beautiful-mermaid](https://github.com/lukilabs/beautiful-mermaid) renders it (flowchart, state, sequence, class, ER, xychart). Its colours are `var(--dg-*)` references set in `diagrams.css` from the [chat palette](#chat-palettes) (strokes `--dg-stroke`, ≥ 3:1), so theme and palette switches restyle without re-rendering; the font is Segoe UI Variable Text. If it throws (an unsupported header such as `pie`/`gantt`/`mindmap`, or syntax it lacks), official `mermaid` renders it instead: `securityLevel: "strict"`, `theme: "base"`, `htmlLabels: false`, `suppressErrorRendering`, `themeVariables` from the computed hex of the palette colours (`--c1`…`--c6` for pie/timeline/mindmap scales), rendered one at a time in a private offscreen host that is always removed. Its `secure` list (mermaid's defaults plus `htmlLabels`, `themeCSS`, `fontFamily`, `altFontFamily`, `dompurifyConfig`) stops `%%{init}%%` directives and frontmatter `config:` from overriding those keys: `themeCSS` would otherwise put global `@keyframes` into the live measurement SVG before the sanitizer runs. Official figures re-render when `<html>` `data-theme` or `data-chat-palette` changes (one `MutationObserver` while any is mounted; each figure remembers the theme it was rendered with, so a switch during its first render or while its pane is hidden is caught up when it registers). When parsing or both renderers fail, the code block stays, followed by a muted "Mermaid render failed: …" note.
  - SVG: the fence source itself. A root that is not `<svg>` after sanitizing stays a code block. `currentColor` is `--fg`; authors can use `--muted --border --surface --accent --success --warning --error --c1`…`--c6`.
  - Lazy chunks: `Markdown` statically imports only `diagrams.ts`. DOMPurify and the renderers load through `import()` on the first slot, and beautiful-mermaid (+ ELK, about 545 KB gz) and official mermaid (about 1.5 MB gz, split per diagram type) are separate dynamic imports inside that chunk.
  - Sanitizer (`diagrams-render.ts`, every SVG from either renderer and every svg fence): a dedicated DOMPurify instance with `USE_PROFILES: {svg, svgFilters}` (drops `<script>`, `on*`, `<foreignObject>`, `<use>`, `javascript:`), plus hooks. They strip `@import` and every `url(…)` whose (quoted or bare) argument does not start with `#`, drop attributes holding CSS escapes in a function (`u\72l(…)`) or `image-set(`, and drop every `href`/`xlink:href` not starting with `#` (external `<a>`/`<image>` refs). Ids are prefixed per figure (with `url(#…)`, `href` and `#id` selectors remapped, the root `<svg>` included). Each `<style>` is parsed by `CSSStyleSheet` and cleaned per declaration after the CSS parser resolved escapes (same rules; a declaration the property rejects with `none` in it is dropped), every `@keyframes` gets a figure-private name with `animation-name` references (rules and inline styles) following it, because keyframe names stay global inside `@scope`, and the rules are re-serialized inside `@scope ([data-dg=…])` so diagram CSS cannot reach the app. The slot has `contain: paint`, so an author's `position: fixed` or `z-index` stays clipped to it. The webview CSP is the second layer.
  - Sizing: max-width 100 % with the viewBox kept; a viewBox-only SVG gets its viewBox size, a fixed-size SVG without a viewBox gets one; diagrams shrink to the column down to min(intrinsic width, 480 px), then the figure scrolls horizontally.
  - Expand (`transcript/diagram-viewer.tsx` + `.css`, `session/DiagramOverlay.tsx`): a hydrated figure (`data-dg-state="done"`) has a `zoom-in` cursor and a hover/focus-visible **Expand diagram** `<button>` (`.tr-diagram-expand`, injected by `mountFigure` at the slot's top-right). Both panes (`LiveSessionPane`, `TranscriptView`) delegate clicks from their root next to `interceptLinkClick`: `interceptDiagramClick(e, owner)` opens the viewer for the expand button (mouse or keyboard) or for a click on the figure that is not on a link and does not end a text selection, so it survives `Markdown` replacing its HTML and agent views in the Agent Hub layer are covered too. One module-level slot like the [image viewer](#image-viewer), tagged with the opening pane's `useId` owner: each pane mounts `DiagramOverlay owner` inside `.sv-transcript`, only the owner renders the dialog (kept-alive hidden panes and other panes render nothing), and its effect cleanup closes it when that pane is hidden (`<Activity>`, e.g. a session switch) or unmounts. Being inside `.sv-transcript`, the dialog resolves the live chat palette and theme; `useModal` parks native panes and makes Esc close it first. The dialog is `position: fixed` over the whole window with a 24 px dimmed backdrop gap (z-index 100: above the pane overlays, below toasts); pressing and releasing on the backdrop closes it, the close button too. It copies the figure's SVG (the original is untouched) into a `.tr-diagram-slot` stage under a fresh `data-dg` scope: the sanitizer's per-figure id/keyframes/`@scope` token is renamed so the copy's `url(#…)` refs and scoped styles bind to itself; the 480 px and column caps do not apply, and an official-mermaid re-theme while open re-copies it. The diagram starts fitted (intrinsic size from numeric `width`/`height`, the viewBox aspect, else the rendered size and `getBBox`; 24 px margin, upscaled at most 4×) and re-fits on resize until the user zooms or pans. Wheel and ctrl+wheel/pinch zoom at the cursor, drag pans (pointer capture after 3 px, so clicks on SVG links still land), double-click zooms in 2× (Shift: out); toolbar zoom out / % / zoom in / fit / 1:1 / close; keys `+` `-` `0` (fit) `1` (100 %), arrows pan (Shift: 4×), Tab cycles the toolbar. Zoom is a CSS `translate + scale` transform clamped to 5 %–2000 %. Focus moves to the dialog and returns to the opener when it is still connected.
- **Tool renderers:** they use the bundled highlighter (the upstream `getHljs` probe was removed); the `todo` card's result renders as the shared compact `TodoTree` (`todos/`) instead of the upstream board.
- **Ask card:** `tools/ask.tsx` picks the format per call: `args.html` as a string, or `details.answers[]`, means an omp ≥ 18.18.3 HTML form; anything else is the older `questions[]` ask. HTML forms render as in upstream collab-web @ v18.18.3 (`FormSummary`/`FormBody`). The summary is the first answered question or the form's first legend/caption, with an `N fields` badge. The body shows each answered question with its answer and the timeout note; before an answer it lists the form's legends. The DOM-free parsing lives in `tools/ask-form.ts` (`formOutline`, `formAnswersOf`, `formChoiceGroups`, `formMatchesRequest`, `formContextHtml`; unit-tested in `ask-form.test.ts` and `shell/ask-context.test.ts`).
- **Ask panel:** marks the recommended option with a ` (Recommended)` suffix and renders muted form/title context above the bold main question ([Live session pane](#live-session-pane)); `tools/ask.tsx` exports its call-args parsing (`questionsOf`, `RECOMMENDED_SUFFIX`) and `tools/ask-form.ts` its form parsing (`formChoiceGroups`, `formMatchesRequest`, `formContextHtml`) for that.
- **Selectable text:** the tool card header, thinking toggle and agent chip are `role="button"` elements instead of `<button>`s, and their clicks (plus "more lines", images and "show earlier") skip when they end a text selection ([Text selection and copy](#text-selection-and-copy)). `.tr-gutter` and `.tr-divider` are selectable.
- **Agent view** (was `AgentDrawer`): a full-pane view with a back breadcrumb instead of a side drawer; Esc is owned by the embedding view (keymap) instead of a window listener; `agentCmd` naming. `AgentsPanel` is replaced by the desktop `AgentHub`.
- **CSS:** `transcript.css` uses the Copilot-style layout (centered column, right-aligned user bubbles) and is desktop-only; the compact drawer variant is gone. It adds the [chat palette](#chat-palettes) colour coding and T3 Code typography in rem/em with `--tr-space` gaps (code blocks without ligatures). `agents.css` keeps the ported buttons and chat; the rest is the Agent Hub.
- **Not ported:** socket/codec/link (owned by `packages/collab-client`), the `<omp-tool-view>` custom element, the upstream page shell and analytics.

**Adding a tool renderer:** add `tool-render/tools/<name>.tsx` exporting a `ToolRenderer`, then map the wire tool name and its aliases in `registry.ts`. Renderers must tolerate partial or malformed `args`/`details`. To drill into a subagent, use `host.hasAgent`/`host.openAgent` (`parts.tsx` agent badge).

## Changing the GUI

- **New Tauri command:**
  1. Add the `#[tauri::command]` and list it in `generate_handler![…]` (`lib.rs`).
  2. Add its name to the `AppManifest::commands` list in `build.rs`.
  3. Add `allow-<kebab-name>` to `capabilities/default.json`.
  4. Wrap it in `host/platform.ts` with a browser fallback (and in `vite-dev-host.ts` if browser mode needs real data).
  5. Update the [Tauri commands](#tauri-commands) table.
- **New host method or event:** add types to `host/types.ts` (`HostEvents` for events) and document it in [protocol.md](protocol.md#host-gui-websocket).
- **New action or key:**
  - For a catalog id: add an `ACTIONS` entry with its default key and scope, plus a handler via `registerAction`.
  - Slice-local actions can pass `meta` instead. They then appear in the palette (when handled) and in Settings.
  - Keep ids stable; they are the keys of user overrides.
- **New popup or overlay:** call `useOverlay(true)`, or `useModal(open, onClose)` inside session panes, so the browser pane parks and Esc closes it.
- **Ported files:** keep the MIT header and add a `Changes:` line.
- **Checks** (see [development.md](development.md)):
  - In `app/`: `npx tsc --noEmit -p tsconfig.json`, `-p tsconfig.node.json` and `-p tsconfig.test.json`; `npm test` (`node --test` over `src/**/*.test.ts`: unit tests of pure modules, which import each other with `.ts` extensions so Node's type stripping can run them; `tsconfig.json` excludes the tests).
  - `cargo clippy -p omp-desktop --all-targets -- -D warnings` and `cargo test -p omp-desktop --lib`.
  - In `packages/collab-client`: `npm run typecheck` and `npm run loopback`.
- **Testing safety:**
  - A dev GUI pointed at the real host joins any session you select as a Collab guest; that has happened during development.
  - Test against an isolated host: `OMP_DESKTOP_HOST_FILE=<abs path>` plus host `--test-only-own`, with a test GUI instance `OMP_DESKTOP_INSTANCE=<suffix>`.
  - Never prompt, select or kill the user's sessions. See [development.md](development.md).

## Known limitations

Each item is verified in code unless marked otherwise.
- **PTY input while disconnected:** `ptyInput` silently drops input (it returns `false`).
- **Drafts:** composer drafts and image attachments are in memory only and are lost on reload or quit.
- **No bridge:** without the desktop bridge, slash commands are sent as literal text, and the model, effort, snippets and palette commands are unavailable. Images always need a live, writable Collab guest.
- **Collab relay drops** ([known bug #18](../follow-ups-and-features/known-bugs.md)): omp's relay link to `wss://my.omp.sh` drops every few minutes (cause unverified). The pane is read-only for each outage; the "Reconnecting" banner appears only after 3 s ([Displayed status](#live-session-pane)).
- **Previous sessions list:** it refreshes only on expand, search and live-set changes; a session that ends while the list is open can appear late.
- **Dictation partials** show under the input, not at the caret; only finalized segments enter the draft. Mid-sentence lower-casing also lower-cases a capitalized name at the start of a segment ("Paris").
