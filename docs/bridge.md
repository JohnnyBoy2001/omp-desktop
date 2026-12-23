# omp-desktop-bridge (OMP extension)

The bridge is an OMP extension (one module, packaged with a `package.json` and product skills in `bridge/`) that runs inside each interactive `omp` TUI process. It connects to the OMP Desktop host over an authenticated named pipe, pushes the session's state and lifecycle events, and runs control requests relayed by the host through the same OMP code paths the TUI uses. Those requests are: model and thinking changes, slash commands, main prompts and image-bearing subagent prompts, abort, compact, rename, palette, snippet, cost, subscription-usage and subagent-progress data, and the browser target. It also gives the agent the [`desktop_models` tool](#model-visibility-tool-and-skill), which proposes model-visibility changes over a short-lived host WebSocket connection, and the [session links skill](#session-links-skill). The bridge is only a *client*. It never listens, never prints to the terminal, and none of its callbacks throws into omp. This doc covers what the bridge does and how each capability maps to OMP internals. Message and field formats live only in [protocol.md](protocol.md#host-bridge-named-pipe).

**Source of truth**
- [`bridge/omp-desktop-bridge.ts`](../bridge/omp-desktop-bridge.ts): the extension (default export `ompDesktopBridge`, classes `DesktopBridge`, `CostTracker`, `UsageTracker` and `SubagentFrames`, the [`desktop_models` tool](#model-visibility-tool-and-skill))
- [`bridge/package.json`](../bridge/package.json): makes `bridge/` an omp extension package (`omp.extensions` names the bridge module), so omp loads its sibling `skills/` when given the directory
- [`bridge/skills/omp-desktop-models/SKILL.md`](../bridge/skills/omp-desktop-models/SKILL.md): the product skill for [model visibility proposals](#model-visibility-tool-and-skill)
- [`bridge/skills/omp-desktop-session-links/SKILL.md`](../bridge/skills/omp-desktop-session-links/SKILL.md): the product skill for [links to other sessions](#session-links-skill)
- [`bridge/skills/omp-desktop-automations/SKILL.md`](../bridge/skills/omp-desktop-automations/SKILL.md): the product skill for [where automations store their sessions](#automations-skill)
- [`bridge/test/pipe-harness.mjs`](../bridge/test/pipe-harness.mjs), [`bridge/test/host-e2e.mjs`](../bridge/test/host-e2e.mjs), [`bridge/test/session-kit.mjs`](../bridge/test/session-kit.mjs): live tests
- [`bridge/test/bridge-control.test.mjs`](../bridge/test/bridge-control.test.mjs), [`bridge/test/fixtures/bridge-runtime.mjs`](../bridge/test/fixtures/bridge-runtime.mjs): isolated admission, authorization, image-validation and input-framing tests of the shipped extension
- Host side: `crates/omp-desktop-host/src/bridge.rs` (pipe server), `hub.rs` (`bridge_path`, `bridge_extension`, `spawn_omp`), `ws.rs` (`bridge.call`, `bridge_timeout`, the `client=skill` method restriction)
- Packaging: `app/src-tauri/tauri.release.conf.json` (ships the bridge, its `package.json` and the skills as installer resources)

**Last verified against commit `b52d719` (updated `pipe-harness.mjs` watcher reconnect threshold to 3 s and `/desktop-bridge` notice polling; previously verified against `15b9955` for bundled starter snippets, `5c709d5` for native `/login`, `af3712e` for `session.inspect` and `session.cancelJob`, and `1d01789` for omp 19.4.6+ native Windows console input support).** Previously verified against `6d54d85` for omp 19.4 support (`pipe-harness.mjs --skip-prompts` 83/83 and `host-e2e.mjs` 26/26 on both `omp/19.4.0` and `omp/18.22.1`, plus `bridge-control.test.mjs` 37/37). The omp 19 `composer_not_focused` refusal (a dialog holding focus) follows from omp's source and is not exercised by a harness.

The bridge imports omp internals (`@oh-my-pi/pi-coding-agent` and its `config/model-presets`, `config/model-resolver`, `config/model-roles`, `config/registry`, `registry/agent-lifecycle`, `registry/persisted-agents`, `slash-commands/builtin-registry`, `slash-commands/helpers/active-oauth-account` and `tools/browser/tab-supervisor` modules, types from `@oh-my-pi/pi-ai`, `@oh-my-pi/pi-catalog/model-thinking` and types from `@oh-my-pi/pi-catalog/types`, and `@oh-my-pi/pi-utils`), and no compatible omp range is declared, so other omp versions may break it. Check the installed version with `omp --version`. It imports nothing from `@oh-my-pi/pi-tui`: omp 19.2 replaced that package, and omp 19 refuses to load an extension that imports any of its old subpaths, type-only imports included. The two helpers it used from there (`formatModelSelectorValue` and the `ConfiguredThinkingLevel` type) are declared in the bridge, and the Google Antigravity usage scoping is gone with that provider (removed in omp 19.3). Subagent image delivery uses APIs already exported by omp 18.15.0; it requires no upstream CLI patch, update or compatibility shim.

## At a glance

| Item | Value |
|---|---|
| File | `bridge/omp-desktop-bridge.ts`. TypeScript loaded directly by omp's Bun runtime; no build step and no in-repo type-check. |
| Installed copy | `%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts`, with `bridge\package.json`, `bridge\skills\omp-desktop-models\SKILL.md`, `bridge\skills\omp-desktop-session-links\SKILL.md` and `bridge\skills\omp-desktop-automations\SKILL.md` next to it (NSIS resources; see [release-and-install.md](release-and-install.md)) |
| Runs in | The main agent of an interactive TUI session only ([Activation](#activation)) |
| Connects to | Host pipe `\\.\pipe\<bridgePipe>`, read from `host.json` ([Discovery and auth](#discovery-and-auth)); per `desktop_models` call also the host WebSocket as `client=skill` ([Model visibility tool and skill](#model-visibility-tool-and-skill)) |
| Wire format | NDJSON: [protocol.md#host-bridge-named-pipe](protocol.md#host-bridge-named-pipe) |
| Visible in the TUI | The `/desktop-bridge` status command, the `desktop_models` agent tool and the `omp-desktop-models`, `omp-desktop-session-links` and `omp-desktop-automations` skills. On omp 18 the composer is replaced by an *unmodified* `CustomEditor` instance that the bridge keeps a reference to; on omp 19 the built-in composer stays and the bridge adds one key handler to it ([Composer](#lifecycle)). |
| Logging | `piUtils.logger.debug("omp-desktop-bridge: …")`, plus one `piUtils.logger.warn` per omp process (at the first main-TUI `session_start`) when no host file path resolves: `omp-desktop-bridge: inactive: neither OMP_DESKTOP_HOST_FILE nor LOCALAPPDATA is set, so host.json cannot be located`. Always omp's own logger, never the terminal |
| Platform | Windows only: the pipe prefix `\\.\pipe\` is hard-coded, and the default host file path needs `%LOCALAPPDATA%` |

```mermaid
flowchart LR
    subgraph omp["omp process (interactive TUI)"]
        S["AgentSession + TUI"] <--> B["omp-desktop-bridge"]
    end
    B -- "hello / state / event / response" --> H["omp-desktop-host"]
    H -- "requests (from bridge.call)" --> B
    H -- "bridge.state / bridge.event (WebSocket)" --> G["OMP Desktop GUI"]
    G -- "bridge.call" --> H
```

## Activation

The default export always registers its hooks and the `/desktop-bridge` command. A bridge object is created only at `session_start`, and only when **all** of these hold:

| Condition | Where |
|---|---|
| `ctx.agent.kind === "main"` | `isMainTui` |
| `ctx.mode === "tui"` | `isMainTui` |
| `ctx.hasUI` | `isMainTui` |
| A host file path resolves: non-empty `OMP_DESKTOP_HOST_FILE`, otherwise `%LOCALAPPDATA%` is set. If neither resolves, the bridge stays inactive and writes the single warning above to omp's log; `/desktop-bridge` still reports `OMP Desktop bridge is inactive in this session.` | `resolveHostFile` |

These sessions therefore have **no bridge**: print/RPC/non-TUI modes, subagents, and sessions that load neither the config `extensions:` entry nor an explicit `-e` (for example `--no-extensions` without `-e`). The host still lists them from the collab registry ([host.md#sessions-merge](host.md#sessions-merge)), but bridge controls are unavailable for them in the GUI ([gui.md](gui.md)).

The bridge is a module-level singleton (`let bridge`). A repeated `session_start` reuses it and calls `attach(pi, ctx)`, which stores `pi`/`ctx`, installs the composer (once), observes the live session, and starts connecting if idle. omp evaluates the extension module once and rebinds the default export to every subagent session, so hooks registered by a subagent binding see the same singleton: that is how subagent `ask`/`approval` events and [subagent progress](#subagent-progress) reach the main session's bridge.

## Lifecycle

| omp hook | Bridge action |
|---|---|
| `session_start` (main TUI) | Create the bridge or reuse it, then `attach`: first connect attempt. The first such event of a binding also registers the [`desktop_models` tool](#model-visibility-tool-and-skill) |
| `session_switch`, `session_branch`, `session_tree`, `session_compact` (main TUI) | `refresh(ctx, true)`: re-resolve the live session, push state; `session_switch` also drops the `input` asks and approvals |
| `before_agent_start` (main TUI, bridge object exists) | When the host's `settings.json` has `replyFormatting: true`, return `{systemPrompt: [...event.systemPrompt, guidance]}` ([Reply formatting](#reply-formatting)); otherwise nothing |
| `agent_start` (main TUI) | `refresh(ctx, false)`, then the `agent_start` event and a state push |
| `agent_end` (main TUI) | Drop the `input` asks that agent opened (approvals stay until resolved: an advisor's can outlive the main turn), `agent_end` event, state push |
| `message_start` with `role: "user"` (main TUI) | `user_message` event, state push |
| `tool_call` for tool `ask`, any agent with `ctx.hasUI` | Add an `ask` entry to `input` (state push), `ask` event |
| `tool_execution_end` (any agent) | Drop that tool call's `ask`/`approval` entry from `input` (state push when one was listed) |
| `tool_approval_requested`, any agent with `ctx.hasUI` | Add an `approval` entry to `input` (state push), `approval` event |
| `tool_approval_resolved` (any agent) | Drop that tool call's `approval` entry (state push when one was listed) |
| `plan_review_requested`, `plan_review_resolved` (main TUI) | State push (`input` reads the pending plan review live). omp stops awaiting a review at the pick but reports `plan_review_resolved` only when its overlay closes, which "Approve and compact context" holds open through the compaction; so while a push listed a review, the 1 s [cost](#cost) tick re-reads it and pushes once that review is gone |
| `pi.events` channels `task:subagent:progress`, `task:subagent:lifecycle` (every binding: main and subagents) | Record the payload in the bridge's [subagent progress](#subagent-progress) cache (no-op without a bridge) |
| `session_shutdown` (main agent) | `dispose()`: clears timers, stops cost and usage polling, unsubscribes, closes the watcher and the pipe, clears the singleton |

**Live session.** Most methods operate on the live `AgentSession`, which is `pi.pi.AgentRegistry.global().get(ctx.agent.id)?.session` (`#resolveLive`). The bridge accepts it only when its `sessionManager.getSessionId()` equals `ctx.sessionManager.getSessionId()`. Otherwise `state.live` is `false` and live-only methods fail with `session_unavailable`. Whenever the resolved session changes, the bridge re-subscribes to `live.subscribe` (`model_changed`, `thinking_level_changed`) and to `live.sessionManager.onSessionNameChanged`. Each of these schedules a state push.

**Composer.** In `attach` (TUI with UI only) the bridge takes hold of the composer for the [editor route](#command-routing), in one of two ways:

- **omp 18** (`ctx.ui.setEditorComponent` exists): the bridge calls it with a factory that returns a plain `new pi.pi.CustomEditor(tui, theme, keybindings)` and keeps that instance in `#editor`. The bridge overrides nothing. InteractiveMode installs the instance as its main composer and wires its own submit handler and action keys onto it (Ctrl+P, Shift+Tab, …), so typing and key handling stay native. The retained reference also serves editor-mode cycling.
- **omp 19** (custom editors removed in 19.2; extensions get only the `ctx.ui.composer` hooks): the bridge adds one `ctx.ui.composer.addKeyHandler` handler that takes only the probe key `COMPOSER_PROBE` (Ctrl+Alt+Shift+F12, unbound in omp) and records that it arrived. omp consults composer key handlers only while the composer has focus. The [editor route](#command-routing) uses it; editor-mode cycling has no omp 19 equivalent, so cycles take the session route. `dispose` removes the handler.

`state.bridge.editor` reports whether the bridge holds a composer either way.

**`/desktop-bridge [args]`.** This command shows a TUI notification: `OMP Desktop bridge: connected.`, or `OMP Desktop bridge: <status>.` while not ready. Without a bridge object it shows `OMP Desktop bridge is inactive in this session.` It also emits a `command` event `{command: "desktop-bridge", args}`. That event is the only `command` event the bridge sends, and the tests use it as a probe of the session route that makes no model call.

| Status (`DesktopBridge#status`) | Meaning |
|---|---|
| `starting` | Bridge constructed; no connect attempt yet |
| `waiting for host (no host.json)` | Host file missing |
| `waiting for host (host.json unreadable (<code>))`, `(host.json is not JSON)`, `(host.json has an unsupported version)`, `(host.json has no valid bridgePipe)`, `(host.json has no valid bridgeSecret)` | Host file exists but can't be used |
| `waiting for host (<errno code>)` | Pipe connect or socket error, e.g. `ENOENT` |
| `authenticating` | Pipe connected; waiting for the challenge |
| `waiting for host (no challenge from host)`, `(bad challenge)`, `(no welcome from host)`, `(host failed authentication)` | Handshake failed; connection dropped |
| `connected` | Authenticated (phase `ready`) |
| `waiting for host (disconnected)` | An authenticated connection was lost |

## Discovery and auth

**Host file.** The bridge uses `OMP_DESKTOP_HOST_FILE` (trimmed, resolved to absolute), otherwise `%LOCALAPPDATA%\OmpDesktop\host.json`. For the pipe it reads only three fields: `v` (must be `1`), `bridgePipe` (must match `^[A-Za-z0-9._-]{1,200}$`) and `bridgeSecret` (base64url, at least 16 decoded bytes); the [`desktop_models` tool](#model-visibility-tool-and-skill) reads `v`, `port` and `token` instead. Field definitions are in [protocol.md#host-json](protocol.md#host-json). The status reasons above never contain file contents.

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> connecting: host.json valid, open pipe
    connecting --> challenge: pipe connected (5 s timer)
    challenge --> welcome: valid challenge, send hello (5 s timer)
    welcome --> ready: welcome MAC verified
    connecting --> idle: error / close
    challenge --> idle: bad challenge / timeout
    welcome --> idle: bad MAC / timeout
    ready --> idle: pipe closed
    idle --> idle: retry after backoff or host.json rewrite
```

**Retry policy** (`#connect`, `#scheduleReconnect`, `#ensureWatcher`, `#onHostFileChanged`):
- The bridge re-reads `host.json` on every attempt. If the file is missing or invalid, it waits for the next tick.
- Backoff starts at 5 s, doubles on each failure, and caps at 30 s. It resets to 5 s after a verified welcome and on a `host.json` rewrite. Timers and the socket are `unref`'d, so the bridge never keeps omp alive.
- The bridge `fs.watch`es the directory that holds `host.json`: non-persistent, filtered to the file name (case-insensitive), with a 100 ms debounce. A notification counts only when the stat stamp `mtimeMs:size:ino` has changed. Reading the file updates its access time, which the watcher also reports.
- When a rewrite brings a valid file with a different `bridgePipe` (or arrives while idle), the bridge drops any current attempt, resets backoff and connects at once. A restarted host is reached in about 1 s; the tests require under 1.5 s.
- The bridge ignores removal of `host.json`; a live connection ends on its own when the host exits.
- The watch is created on the first connect attempt. If the directory doesn't exist yet (the host has never run), every backoff tick retries it. In that case discovery can take up to 30 s.

**Mutual authentication** (`#onChallenge`, `#onWelcome`; message shapes in [protocol.md#bridge-handshake](protocol.md#bridge-handshake)):
1. The bridge accepts only a `challenge` with `v: 1` and a base64url nonce of at least 16 bytes.
2. It replies `hello` with the full BridgeState and `auth.mac = HMAC-SHA256(key, "bridge|" + hostNonce)` as hex, where `key` is the decoded `bridgeSecret`. It also sends a fresh 32-byte `auth.nonce`.
3. It requires `welcome.mac = HMAC-SHA256(key, "host|" + bridgeNonce)` and compares it with `crypto.timingSafeEqual`.
4. Until the welcome verifies, the bridge honours no request (any line with a `method` gets an `unauthenticated` error response), pushes no state and emits no event. A bad welcome MAC drops the connection immediately.
5. After the welcome, the bridge sends a full `state` at once, starts [cost](#cost) and [usage](#subscription-usage) polling, and resets the backoff.

Inbound framing enforces the [direction-specific protocol budgets](protocol.md#bridge-transport) before trimming or dispatch. The bridge searches only the incoming chunk for delimiters, retains bounded fragments until a line completes, and joins each fragmented line once. Both complete lines and unterminated residuals are bounded; individually valid lines can share a larger chunk. Reconnect and teardown discard pending fragments. The host's opposite-direction reply budget and the Collab relay's separate WebSocket budget do not limit host outbound image requests.

**Why mutual auth.** Named pipe names are machine-global. Without the challenge, whoever serves the pipe name could send `prompt` or `command.run`, which runs code as the user. The host proves it knows the per-start secret, which lives in a `host.json` that only the user can read. Host-side pipe hardening (first instance only, user-only DACL, remote clients rejected) is in [host.md#bridge-server](host.md#bridge-server); the overall model is in [architecture.md#security-model](architecture.md#security-model).

On the host, an authenticated bridge is joined to its live-session row by `pid` + `sessionId`. When several bridges match the same pair, the most recently authenticated one wins ([host.md#sessions-merge](host.md#sessions-merge)).

## State and events

The field list is in [protocol.md#bridgestate](protocol.md#bridgestate). Where each value comes from (`#state()`):

| Field | OMP source |
|---|---|
| `pid`, `agentId`, `mode` | `process.pid`, `ctx.agent.id`, `ctx.mode` |
| `profile` | `piUtils.getActiveProfile()`; `null` for the default profile (the host shows it as `default`) |
| `agentDir` | `piUtils.getAgentDir()` |
| `sessionId`, `sessionFile`, `title` | `sessionManager.getSessionId()`, `getSessionFile()`, `getSessionName()`: from the live session, else `ctx` |
| `cwd` | `live.sessionManager.getCwd()`. `ctx.cwd` is a snapshot and is used only when there is no live session. |
| `model` | `live.model`, else `ctx.model`; `vendor` is `model.identity.class` (omp's vendor lineage id), `"unknown"` when absent |
| `role` | `sessionManager.getLastModelChangeRole()`: the role label of the last model change (Ctrl+P, `model.set {role}`) |
| `thinking` | `live.thinkingLevel` (effective), `configuredThinkingLevel()`, `autoResolvedThinkingLevel()`, `getAvailableEffortSelectors()` |
| `busy` | `live.isStreaming`, else `!ctx.isIdle()` |
| `queue` | `live.getQueuedMessages()`; each text is cut to 200 chars plus `…` |
| `live` | Whether the live session resolved |
| `browser` | See [Browser target](#browser-target) |
| `bridge` | `{ editor: <composer held>, pipe: <current bridgePipe or null> }` |
| `input` | The asks and approvals tracked by the [Lifecycle](#lifecycle) hooks, then `ctx.getPendingPlanReview()` (omp's open plan review, also one opened before the bridge loaded; a throwing read is logged and lists none) as a `planReview` entry. Collab mirrors asks and approvals to guests only while its room stays up and never mirrors the plan review, so this is how the GUI learns that the terminal is waiting ([gui.md](gui.md#live-session-pane)) |
| `resetBoundary` | See [`/clear`](#clear) |
| `modes` | `serviceTier` (from live session/agent, null when `"default"`), plus settings registry booleans `skillful`, `extendedContext`, `computer.enabled`; polled at 1 Hz (`#pollModes`) |

**State pushes** (`scheduleState`):
- Each push carries the full state and goes out 25 ms (debounce) after the first trigger. Pushes are **never deduplicated**. An earlier version deduplicated against the last push and lost a native Shift+Tab that landed inside the debounce window right after `thinking.set`: the host kept the stale value from the method result. Do not reintroduce deduplication.
- Triggers are the hooks in [Lifecycle](#lifecycle), the live-session subscriptions, a moved [`/clear` boundary](#clear), and these methods: `model.set`, `model.assignRole`, `model.clearRole`, `model.cycle`, `thinking.set`, `thinking.cycle`, `prompt`, `abort`, `compact`, `rename`, `browser.setTarget`, `planReview.resolve`. `command.run` schedules no push itself; its effects arrive through the hooks, subscriptions and the `/clear` check. All of these methods except `model.assignRole`, `prompt`, `abort` and `planReview.resolve` also return a `state` snapshot.
- Pushes and events are sent only while authenticated; nothing is buffered while disconnected. Each new connection starts with a fresh `hello` and `state`, plus a `cost` and a `usage` push once a live session resolves.

**Events** (fields in [protocol.md#bridge-events](protocol.md#bridge-events)):

| Event | Emitted on | Consumed by |
|---|---|---|
| `agent_start` | omp `agent_start` | GUI (`bridge.event`) |
| `agent_end` | omp `agent_end`. `stopReason` and `error` come from the last assistant message in `event.messages`. | Host error/completion toasts ([host.md#toasts](host.md#toasts)), unread marking ([host.md#unread](host.md#unread)), GUI Changes refresh (`app/src/panes/RightPanel.tsx`) |
| `user_message` | `message_start` with `role: "user"` (text preview) | GUI |
| `command` | The `/desktop-bridge` handler only | Tests |
| `prompt_error` | A `prompt`, session-route `command.run`, or `subagents.prompt` that fails after admission/acknowledgement; subagent errors include `agentId` | Host error toast |
| `ask` | A `tool_call` for the `ask` tool in any agent with `ctx.hasUI` (tagged with `agentId`). `title` (`askTitle`) is the first question's text, else its `header`, plus ` (+n more)` for further questions (`questions[]`, omp < 18.18.3). For an HTML form (`html`, omp ≥ 18.18.3) it is the text of the first `<legend>`, else of the first `<p>`/`<label>`/`<h1>`–`<h6>` up to its first control, plus ` (+n more)` for further named controls (hidden and button-like inputs not counted). Without either it is `Question`. | Host "needs input" toast |
| `approval` | `tool_approval_requested` in any agent with `ctx.hasUI` | Host approval toast |
| `cost` | A [cost poll](#cost) whose payload changed | GUI cost feed (`app/src/session/bridge.ts`) |
| `usage` | A [usage poll](#subscription-usage) whose payload changed | GUI usage feed (`app/src/session/bridge.ts`) |
| `auth_login` | Interactive `/login` flow (`auth`, `progress`, `prompt`, `prompt_closed`, `complete`, `error`) | GUI `LoginDialog` (`app/src/shell/LoginDialog.tsx`) |

<a id="clear"></a>
**`/clear`.** omp's `/clear` (`handleResetContextCommand` → `AgentSession.resetSessionContext()`) keeps the session id and journal, drops the model context, and appends a `reset_boundary` entry. It fires no extension hook or session event, and omp's Collab host does not replicate that entry type, so a GUI guest would keep showing the cleared history. The bridge therefore publishes `resetBoundary` ([shape](protocol.md#bridgestate)):
- `latestResetBoundary()` takes the last `reset_boundary` on `sessionManager.getBranch()`, the same rule omp's transcript and context rebuild use. `lastHiddenId` is the nearest earlier entry in `getEntries()` (journal order) whose type is in `COLLAB_ENTRY_TYPES`, a copy of omp's Collab `WIRE_SESSION_ENTRY_TYPES` (omp 18.11.1 `collab/host.ts`). A type omp adds to that set later is skipped, so such an entry right before a clear would stay visible.
- The value is cached per session id and leaf id (`#resetBoundary`): every append and branch move changes the leaf, so the O(entries) walk runs only after the journal changed.
- The 1 Hz poll (`#pollResetBoundary`, alongside cost, usage and the plan review check) schedules a state push when the value differs from the one the last `#state()` carried. A `/clear` typed in the terminal or sent through `command.run` therefore reaches the host within about a second. `hello` and every state carry the current value, so a reconnect or host restart republishes it.

## Capabilities

Requests reach the bridge from the GUI through the host's [`bridge.call`](protocol.md#bridge-call). Per-method host timeouts and all params, results and error codes are in [protocol.md#bridge-methods](protocol.md#bridge-methods). Expected failures throw `BridgeError(code, message)`; anything else is reported as `internal`.

| Method | OMP path | GUI caller |
|---|---|---|
| [`state.get`](#cap-state) | `#state()` | none (the host relies on pushes); tests |
| [`model.list`](#cap-model) | `live.getAvailableModels()`, `live.getRoleModelCycle()`, `live.getContextUsage()`, setting `task.agentModelOverrides` | `app/src/session/ModelHub.tsx`, `app/src/session/ModelSwitcher.tsx` |
| [`model.set`](#cap-model) | `live.setModelTemporary()` / `live.applyRoleModel()` | `ModelHub.tsx`, `ModelSwitcher.tsx` |
| [`model.setTask`, `model.clearTask`](#cap-model) | Session-only override of setting `task.agentModelOverrides` | `ModelHub.tsx`, `ModelSwitcher.tsx` (set only) |
| [`model.assignRole`, `model.clearRole`](#cap-model) | Native hub assignment/unassignment settings APIs and default-role mutation lock | `ModelHub.tsx` |
| [`model.cycle`](#cap-model) | Composer Ctrl+P callbacks / `live.cycleRoleModels()` | `app/src/state/builtinActions.ts` (`model.cycleForward/Backward`) |
| [`thinking.cycle`](#cap-thinking) | Composer Shift+Tab callback / `live.cycleThinkingLevel()` | `builtinActions.ts`, `LiveSessionPane.tsx`, `ModelHub.tsx` |
| [`thinking.set`](#cap-thinking) | `live.setThinkingLevel()` | `ModelHub.tsx` |
| [`command.run`](#cap-command-run) | Composer submit / `live.prompt()` | `LiveSessionPane.tsx`, `app/src/shell/CommandPalette.tsx` |
| [`prompt`](#cap-prompt) | `live.prompt()` | `LiveSessionPane.tsx` |
| [`abort`](#cap-abort) | `live.clearQueue({forInterrupt: true})` + `ctx.abort()` | `LiveSessionPane.tsx`, `builtinActions.ts` (`session.interrupt`) |
| [`compact`](#cap-compact) | `ctx.compact()` | `builtinActions.ts` (`session.compact`) |
| [`rename`](#cap-rename) | `sessionManager.setSessionName(name, "user")` | `app/src/shell/RenameSessionDialog.tsx` (session menu Rename and palette `session.rename`) |
| [`commands.list`](#cap-commands-list) | Builtin registry + live-session command registries | `CommandPalette.tsx` |
| [`snippets.list`, `snippets.save`, `snippets.delete`](#snippets) | Bundled + user/project snippet directories | `app/src/session/SnippetsPicker.tsx` |
| [`cost.get`](#cost) | `CostTracker` | `app/src/session/bridge.ts` (seeds the cost feed) |
| [`usage.get`](#subscription-usage) | `UsageTracker` over its own `live.fetchUsageReports()` result | `app/src/session/bridge.ts` (seeds the usage feed) |
| [`subagents.get`](#subagent-progress) | `SubagentFrames`, fed by `pi.events` `task:subagent:*` frames | `app/src/session/runtimeCore.ts` `#seedSubagents` (seeds each guest's subagent maps after a welcome; the call is wired in `runtime.ts`) |
| [`subagents.prompt`](#cap-subagents-prompt) | `AgentLifecycleManager.global().ensureLive(id)`, then the authorized subagent's `prompt()` with images and admission callback | `LiveSessionPane.tsx` via `app/src/session/bridge.ts` (Agent Hub image submissions) |
| [`browser.setTarget`](#browser-target) | Settings-registry overrides | `app/src/panes/browser/manager.ts` |
| [`session.shutdown`](#cap-session-shutdown) | `live.clearQueue({forInterrupt: true})` + `ctx.abort()` when busy, then `ctx.shutdown()` | `app/src/state/sessions.ts` `endSession` (session menu End session, Remove worktree) |
| [`planReview.resolve`](#cap-plan-review) | `ctx.resolvePlanReview(reviewId, choice, {feedback?, role?})` | `app/src/session/LiveSessionPane.tsx` (plan review panel) |
| `session.fresh` | `live.freshSession()` | `app/src/session/slashRouter.ts` (`/fresh`) |
| `session.shake` | `live.shake(mode)` | `app/src/session/slashRouter.ts` (`/shake`) |
| `session.dirs` | `live.getAdditionalDirectories()`, `addWorkspaceDirectory()`, `removeWorkspaceDirectory()` | `app/src/session/slashRouter.ts` (`/dirs`, `/add-dir`, `/remove-dir`) |
| `session.export` | `live.exportToHtml(path, themes)` | `app/src/session/slashRouter.ts` (`/export`) |
| `session.extract` | Scans `live.messages` backwards for last assistant text or last `http(s)` URL | `app/src/session/slashRouter.ts` (`/copy`, `/open`) |
| `session.inspect` | `live.getContextUsage()`, `messages`, `getActiveToolNames()`, `getAllToolNames()`, `getAsyncJobSnapshot()` | `app/src/shell/SessionInspectorDialog.tsx` (`/context`, `/tools`, `/jobs`) |
| `session.cancelJob` | `live.cancelAsyncJob(id)` | `SessionInspectorDialog.tsx`, `slashRouter.ts` (`/jobs kill`) |
| `auth.providers` | `@oh-my-pi/pi-ai/oauth` `getOAuthProviders()`, `isLoginListed()`, `live.modelRegistry.authStorage` | `app/src/shell/LoginDialog.tsx` (`/login`) |
| `auth.login.start`, `auth.login.respond`, `auth.login.cancel` | `live.modelRegistry.authStorage.oauth.login()`, `live.refreshAfterLogin()` | `app/src/shell/LoginDialog.tsx` (`/login`) |
| `auth.logout.list`, `auth.logout.remove` | `live.modelRegistry.authStorage.credentials`, `oauth.signOut()`, `refreshProvider()` | `app/src/shell/LogoutDialog.tsx` (`/logout`) |
| `mcp.list`, `mcp.toggle`, `mcp.test`, `mcp.add`, `mcp.remove`, `mcp.restart` | `@oh-my-pi/pi-coding-agent/mcp/{config,config-writer,client,manager}`, `live.reloadMCPServers()` | `app/src/shell/McpDialog.tsx` (`/mcp`) |

**`via`** (`model.cycle`, `thinking.cycle`, `command.run`): `"session"` uses the session API. `"editor"` uses the composer and fails `editor_unavailable` without one; on omp 19 cycles have no editor path, so `via: "editor"` cycles fail there too. When `via` is omitted, cycles use the editor whenever an omp 18 composer is held, and `command.run` decides as described in [Command routing](#command-routing).

<a id="cap-state"></a>
### state.get
Returns `#state()`, the same object as `hello` and `state` pushes.

<a id="cap-model"></a>
### Models: model.list, model.set, model.setTask, model.clearTask, model.assignRole, model.clearRole, model.cycle
- **`model.list`.** Shapes are defined in [protocol.md#bridge-methods](protocol.md#bridge-methods).
  - `getKnownRoleIds(settings)` supplies omp's canonical ordering: built-ins first, then custom ids introduced by cycle order, model assignments and `modelTags`. `getRoleInfo(role, settings)` supplies names, optional tags and unmapped TUI color tokens, sections and hidden flags; built-in membership uses `MODEL_ROLE_IDS`. Hidden roles remain in the response so the GUI can decide how to present them.
  - Chat roles resolve through `live.getRoleModelCycle(roleIds)`, the same resolution as Ctrl+P: aliases, match preferences, explicit role efforts. Configured kind roles unresolved by that chat catalog use `resolveModelRoleValue` with `roleCandidatePool` instead. Every known role gets a resolution entry; unset/unavailable entries have null selector, model and thinking level. `default` keeps the current-model fallback when it has no explicit assignment. `source` comes from `settings.getModelRoleProvenance(role)`, including runtime and overlay ownership.
  - `models` comes from the cached `live.getAvailableModels()` catalog, without discovery or credential refresh. Entries retain upstream `description` when present (no synthesized prose), roles that resolve to them, effort lists for reasoning models (`thinking.efforts`), context windows, `vendor` = `model.identity.class` (`"unknown"` when absent), and `assignableThinkingLevels`: exactly the levels `model.assignRole` accepts for that model (`roleThinkingOptions`).
  - `contextTokens` is `live.getContextUsage().tokens`, which the GUI compares with each model's window, as the native picker does. `modelRoleStorage` reports the configured assignment/clear default layer.
  - `taskModel` is the effective `task` entry of setting `task.agentModelOverrides` (the first entry of a fallback list), or null when unset; the native picker then shows the session model as current. `taskOverridden` checks key presence in the raw session override, not the merged map. omp's public `overlayLayers()` snapshot is cached by settings identity/revision, so repeated lists do not repeatedly clone settings.
- **`model.set {provider, id}`** is the native picker's session-only switch (Alt+P, `/switch`): `live.setModelTemporary(model, level)`. On omp 18, `level` is `live.resolveTemporaryModelThinkingLevel(model)`, as its picker passes; omp 19 removed that method, and the bridge then passes no level, as omp 19's picker does, so the session's level carries over (clamped to the model). It never persists, and role assignments are unchanged.
  - The model must be in `getAvailableModels()`.
  - It is refused with `context_too_large` when the current context (`live.getContextUsage().tokens`) exceeds the target's context window; compact first.
  - An OMP rejection becomes `model_unavailable`.
- **`model.set {role}`** lands on the role exactly as Ctrl+P would: `live.applyRoleModel(entry)` records the role and applies the role's explicit effort. Global settings are unchanged.
- **`model.setTask {provider, id}`** is the native Alt+P picker's Task mode (Alt+P pressed inside the picker): a session-only settings override (`Setting.override`, the same call the picker makes) of `task.agentModelOverrides` with `task: "provider/id"`, keeping the other entries. Task subagents spawned afterwards use that model. Nothing persists (`/agents` does), the session model is unchanged, and no state push follows (the task model is not part of the state). The model must be in `getAvailableModels()`.
- **`model.clearTask`** removes only `task` from the raw session override map, retaining overridden sibling agents. It is a no-op when the session map has no `task` key; an emptied map is cleared with `Setting.clearOverride`. Persisted/overlay task configuration becomes effective again, so clearing does not necessarily mean inheriting the session model. Like `model.setTask`, it never persists or changes the session model, and callers re-fetch `model.list` to refresh Task state.
- **`model.assignRole`** ([shape](protocol.md#bridge-methods)) reassigns a model role. It mirrors the omp model hub's `onAssign` callback (`packages/coding-agent/src/modes/controllers/selector-controller.ts`, omp v18.11.1). Not covered by the harnesses; a non-default role assign and its `model.clearRole` (global storage) were exercised manually against omp 18.11.1 through the GUI Model hub, with the throwaway session's `PI_CODING_AGENT_DIR` pointed at a temp copy of the agent dir so only that copy's `config.yml` changed.
  - Validation: `role` must not be blank (checked trimmed; the identifier itself is used as given, untrimmed, like `onAssign`); the model must be in `getAvailableModels()`; `thinkingLevel` must be one the hub offers for that model (`roleThinkingOptions`, the hub's `#thinkingOptionsFor`, also published as `assignableThinkingLevels` in `model.list`): `inherit`, `off`, `auto` (not for a model whose `thinking.unverified` is set) and `getSupportedEfforts(model)` for a reasoning model, only `inherit` for any other model (the hub offers no chips there and assigns `inherit`). Anything else is `invalid_params`.
  - Value: `formatModelSelectorValue("provider/id", level)` (omp's own helper), which adds no level suffix for `inherit`. For `default` with `auto` the suffix is dropped and `auto` goes to `defaultThinkingLevel` instead. The result's `value` is that selector.
  - Target layer: setting `modelRoleStorage` `global` (the default) → the global config (`settings.setModelRole`, the active profile's `config.yml`); `project` → the project layer (`settings.setProjectModelRole`), or the global one with `scope: "global"`. `scope` is ignored under `global` storage, as in the hub.
  - Roles other than `default`: settings write only (`setModelRole` / `setProjectModelRole`). The session model does not change, and `switched` is `false`.
  - `default`, normal case: `live.setModel(model, "default", {selector, thinkingLevel, persist})` switches the session (recorded as role `default` in the journal) and, when the target is global, persists the role itself; a project target is written by `setProjectModelRole` afterwards. Then thinking: `auto` → `live.setThinkingLevel("auto", true)` (persists `defaultThinkingLevel: auto`); a concrete level → `live.setThinkingLevel(level)`; `inherit` leaves the session's thinking as `setModel` re-applied it. A `setModel` failure (for example no credential) is `model_unavailable`.
  - `default`, shadowed case (project storage only, as in the hub): when the write would not become the effective `default` because a higher layer owns it (`settings.getModelRoleProvenance("default")`: global target under a `project`/`overlay` value or under a runtime override from an earlier project write; project target under an `--config` `overlay` value), only the settings write happens (plus `defaultThinkingLevel: auto` for `auto`), and the session model stays.
  - Default-role writes take omp's process-wide role-mutation lock (`acquireModelRoleMutation`, `config/model-presets`), the one the TUI hub uses, so they serialize with the terminal's own hub. After the write the bridge awaits `settings.flush()`, then schedules a state push. `switched` compares the session model before and after. Other omp processes pick up the global `config.yml` change through their own settings file watchers.
  - Gaps against the TUI path: the hub's status-line message (`showStatus`), `statusLine.invalidate()` and `updateEditorBorderColor()` are TUI controller calls an extension cannot reach, so the terminal's status line and border repaint on their next own refresh rather than immediately. The TUI catches errors and shows them in the terminal; the bridge returns them as errors instead.
- **`model.clearRole`** mirrors the same native hub's `onUnassign`. Unknown roles and invalid scopes are rejected before any write. Scope selection is identical to assignment; it calls `settings.setModelRole(role, undefined)` globally or `settings.clearProjectModelRole(role)` for the project, then flushes settings. Clearing project assignments may expose global ones; other roles can become unresolved rather than falling back to default.
  - Default clears share `acquireModelRoleMutation`. When the exposed effective default comes from the persisted project/global layer, it is resolved against scoped models (or available session models) and may switch the session with `persist: false`, applying explicit/default thinking just like native unassign. Runtime/overlay-owned defaults remain session-neutral. Auto thinking follows the native `setThinkingLevel("auto", true)` path. A model rejection is `model_unavailable`; the clear is still flushed and a state push is scheduled.
  - The response reports whether an assignment was removed, whether the active model changed, the role's post-clear resolution and a state snapshot. The persistence-changing assignment/clear paths are not exercised by the primary harness because its agent directory is the user's default, not isolated; only unknown-role rejection is tested there.
- **`model.cycle {direction, via?}`.**
  - The editor route (omp 18 only) awaits the composer's `onCycleModelForward`/`onCycleModelBackward`. These are the Ctrl+P / Shift+Ctrl+P handlers themselves, including the TUI role-chip track and the focused-subagent guard. On omp 19 a cycle without `via` takes the session route.
  - The session route calls `live.cycleRoleModels(cycleOrder, direction)`.
  - A missing callback gives `editor_unwired`.
  - Cycling can land on expensive role models and applies role efforts. The GUI shows `state.role`.

<a id="cap-thinking"></a>
### Thinking: thinking.set, thinking.cycle
- **`thinking.set {level}`**: `live.setThinkingLevel(level)`, session only (not persisted). Accepted selectors: `off`, `auto`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (`THINKING_SELECTORS`).
- **`thinking.cycle {via?}`**: the editor route (omp 18 only) calls the composer's `onCycleThinkingLevel` (the Shift+Tab handler); the session route calls `live.cycleThinkingLevel()`, which omp 19 always uses. `changed` compares the configured level before and after.

<a id="cap-command-run"></a>
### command.run
See [Command routing](#command-routing).

<a id="cap-prompt"></a>
### prompt
- Calls `live.prompt(text, {streamingBehavior, onPromptAdmitted})` (`#dispatchPrompt`). An idle session starts a turn (`delivery: "turn"`). A streaming session queues the text as `steer` (the default) or `followUp`.
- Optional `images` are validated by the same `promptImages` check as [subagents.prompt](#cap-subagents-prompt) and passed to the main session with `expandPromptTemplates: false` and `runCommands: false`, so slash or template text can't consume the prompt and drop its images. The main composer sends every image draft this way ([gui.md](gui.md#composer)).
- **The bridge acknowledges admission, not completion.** It responds at the first of these: `onPromptAdmitted` fires, the prompt promise settles, or 5 s pass (`ADMISSION_WAIT_MS`).
  - A failure before admission gives the error `prompt_failed`.
  - A failure after the response is reported as a `prompt_error` event.
- Without images the bridge requires non-blank text; with images, text may be empty. It does not trim or preprocess text. The GUI applies [snippets](#snippets) before sending; for text-only prompts the CLI then performs its normal command, template and mention processing (image prompts keep mention processing only).
- The call goes straight to `AgentSession.prompt`, not through the TUI input controller. That skips TUI input hooks, the optimistic pending row and first-message auto-title (unverified against the omp source in this doc pass). Send slash text through `command.run` instead.

<a id="cap-subagents-prompt"></a>
### subagents.prompt
- This is the image-bearing Agent Hub chat path. Text-only chat, kill and revive continue through Collab's existing `agent-cmd`; main-agent images use [prompt](#cap-prompt). Image-only submissions are supported. Input shapes, attachment/frame budgets, results and error codes are specified only in the [protocol contract](protocol.md#bridge-methods).
- Validates attachment encoding and decoded size before revival, without allocating decoded copies. The GUI checks the aggregate request budget before transmission and retains its draft on rejection.
- Resolves the identity-checked current main session and requires the target to be a genuine subagent with its own transcript in that main transcript's artifact tree (`sessionFileBelongsToRoot`). Main agents, advisors, missing transcripts and foreign roots cannot be revived through this method. The subagent progress cache and `isCurrentSessionRosterRef` are not authorization sources.
- Calls the exported `AgentLifecycleManager.global().ensureLive`, which handles live, parked and killed sessions. After awaiting it, rechecks current main object/session id/root file and the target's kind, original file, current ownership, registry session and returned session's file. A legitimately reopened generation on the same transcript is allowed; reference-object identity is not required. No await separates these checks from dispatch.
- Dispatches through the target's `prompt` with images and steering behavior, with local command execution and prompt-template expansion disabled using the supported `runCommands` and `expandPromptTemplates` options. Slash/template text is therefore a plain user prompt, not a local command that could silently consume only its text and drop images. Normal CLI mention expansion still applies. Text-only Collab chat keeps its existing native processing.
- Waits for the actual `onPromptAdmitted` callback, not model completion, successful settlement or an elapsed admission window. A prompt settling without admission rejects. Failures after admission emit the existing prompt-error event tagged with the target agent, even when failure follows the callback immediately. The host deadline is not an admission acknowledgement; a deadline or transport loss can leave delivery status unknown.


<a id="cap-abort"></a>
### abort
This mirrors the TUI's Esc. When the session is busy, `live.clearQueue({forInterrupt: true})` withdraws the queued steering and follow-up messages, including steers already handed to the running turn but not yet delivered. They come back as `restored`, and then `ctx.abort()` runs. The GUI puts `restored` back into its composer. Without the withdrawal, a queued steer would start a new turn right after the abort. `abort` works without a live session (nothing is restored then).

<a id="cap-compact"></a>
### compact
- Needs at least 2 `message` journal entries; otherwise `nothing_to_compact`.
- With `instructions` it calls `ctx.compact(instructions)`, the string form that `/compact <focus>` uses. Without them it calls `ctx.compact({onError})`.
- In TUI mode this is the interactive `/compact` path (loader, transcript rebuild), and it resolves whatever happened. Success therefore means a **new `compaction` journal entry**.
- With no new entry, the result is `nothing_to_compact` if OMP raised `ManualCompactionNoOpError` (the native message is passed through). Otherwise it is `compact_failed`. The string form reports no failure reason, so the message points to the terminal.
- Returns context tokens before and after (`live.getContextUsage()`). Compaction can take minutes; see the host timeout in protocol.md.

<a id="cap-rename"></a>
### rename
`live.sessionManager.setSessionName(name, "user")`: the same persistence as native `/rename <title>`. The title is user-sourced, and both the terminal title and the collab registry `sessionName` follow it. An empty or whitespace-only name gives `invalid_params`.
The GUI's shared Rename session dialog (`app/src/shell/RenameSessionDialog.tsx`) invokes this method from the [session menu or palette action](gui.md#session-context-menu). The bridge's normal state push refreshes Desktop's session labels after the native rename; the dialog does not maintain a separate GUI-only name.

<a id="cap-session-shutdown"></a>
### session.shutdown
Ends the omp process. When the session is busy, the queue is dropped (`live.clearQueue({forInterrupt: true})`) and `ctx.abort()` runs, so neither a running turn nor a queued message holds up the exit. The response `{wasBusy}` goes out first: `#dispatch` passes `#shutdownNow` to `#send` as the socket-write callback, and only then calls `ctx.shutdown()`. omp then exits on its own (exit code 0 in the host e2e), its registry row and bridge connection go away, and the journal stays in the history store.

<a id="cap-plan-review"></a>
### planReview.resolve
Answers omp's open plan review (the TUI's "Plan mode - next step" overlay, listed in state `input` as `planReview`) as if the user picked `choice` there: `ctx.resolvePlanReview`, the extension API omp provides for remote answers. `role` picks the execution tier like the overlay's model slider and is valid only with an approval choice. omp validates the rest: the review must still be open under that `reviewId`, the choice enabled, and `refine` needs non-blank `feedback`; any refusal is `review_unavailable`. omp's Collab host never mirrors this overlay to guests (seen live with omp 18.11.1: the overlay stayed terminal-only), so without this method the GUI could not answer it. Exercised live with omp 18.11.1 through the GUI panel (a test session whose model roles were all overridden to cheap models in the test host's `omp-overlay-new.yml`): `refine` (the feedback became the next prompt and the model resubmitted a revised plan), `keep` with `role: "smol"` (execution continued on the smol model), `compact`, `execute` (new session, default tier), `save` (plan written to `<cwd>\<TITLE>_PLAN.md` without the terminal's path prompt, then a new session), a review dismissed (Esc) or answered in the terminal (its entry left state within ~1 s, also while "Approve and compact context" kept the overlay up through a ~5 s compaction), and `review_unavailable` / `invalid_params` for a stale `reviewId` / an unknown choice. Once, `compact` with `role: "smol"` wrote no compaction entry and the execution stayed on the plan model: omp ignores the tier when the compaction does not complete (`#applyDeferredPlanModelTransition`), as for a terminal pick.

<a id="cap-commands-list"></a>
### commands.list
This mirrors the TUI slash palette (`#listCommands`), in this order:

| `source` | From | `route` |
|---|---|---|
| `builtin` | `BUILTIN_SLASH_COMMAND_DEFS`: name, aliases, description, `allowArgs`, `inlineHint`, subcommands | `editor` |
| `extension` | `live.extensionRunner.getRegisteredCommands(BUILTIN_SLASH_COMMAND_RESERVED_NAMES)` | `session` |
| `custom`, `mcp_prompt` | `live.customCommands` (a path starting `mcp:` means `mcp_prompt`) | `session` |
| `skill` | `live.skills` as `skill:<name>`, unless `skillsSettings.enableSkillCommands === false` | `editor` |
| `file` | `live.slashCommands` | `editor` |
| `template` | `live.promptTemplates`, dropped when an earlier name or alias shadows it | `editor` |

Without a live session the list falls back to the builtins plus `pi.getCommands()` (source `prompt` is reported as `custom`). Routes are then computed by `#commandRoute`, and file commands and templates are missing. `counts` totals each source. `omitted` always lists what the bridge can't provide: argument completions (functions inside the TUI process), live TUI-only descriptions, and icons.

## Command routing

`command.run {text, via?}` trims `text`, which must be `/` followed by a name. The name is the text up to the first whitespace, without the slash.

```mermaid
flowchart TD
    A["command.run {text, via?}"] --> V{"via given?"}
    V -- "editor / session" --> R["that route"]
    V -- "no" --> B{"builtin name/alias, or skill:*?"}
    B -- "yes" --> E["editor route"]
    B -- "no" --> C{"pi.getCommands() source is extension or prompt?"}
    C -- "yes" --> S["session route"]
    C -- "no (file command, template, unknown)" --> E
```

Builtins and `/skill:*` exist only in the TUI input controller; `AgentSession.prompt` doesn't handle them. Extension commands and custom TS commands do run inside `AgentSession.prompt`. Everything else goes through the composer, so it behaves exactly as if typed.

**Editor route** (`#submitThroughEditor`) does exactly what native Enter does on a composer holding `text`. With an omp 18 composer (`#editor`):
1. Requires the retained composer (`editor_unavailable`). Refuses while `editor.disableSubmit` is set (`submit_disabled`).
2. Refuses when the terminal composer holds a non-blank draft or pending images (`composer_busy`). Builtins clear the composer after they run, so a draft can't be stashed and restored safely.
3. Calls `editor.setText(text)`, then checks `ctx.ui.getEditorText() === text`. That proves the retained instance is still the installed composer. If not, it clears the text and fails with `editor_not_active`; another extension has replaced the composer.
4. Calls `editor.submit()` and returns `{via: "editor", submitted: true}`. This acknowledges **submission, not completion**. Output appears in the TUI and the transcript; later failures are not reported back on this response.

On omp 19 (`#submitThroughComposer`), where no extension can hold or submit the composer, the bridge types Enter into omp's own input:
1. Refuses when the composer holds a non-blank draft (`composer_busy`; pending images are not visible to extensions there). Calls `ctx.ui.setEditorText(text)` and fails `editor_not_active` if `ctx.ui.getEditorText()` does not read it back.
2. Checks whether `process.stdin` has `"data"` listeners (`omp 19.0–19.4.5`, or non-console stdin):
   - **When `process.stdin` has `"data"` listeners:** emits `COMPOSER_PROBE` on `process.stdin` (decoded synchronously by omp). Only when the bridge's composer key handler saw it — i.e. the composer has focus — does the bridge emit Enter as the CSI-u report `ESC [13u` in the same synchronous turn, so focus cannot change in between. A bare CR would not do: omp holds a read that carries CR/LF and no ESC for a short window as a possible unbracketed paste.
   - **When `process.stdin` has no `"data"` listener (`omp 19.4.6+` on Windows):** omp's native `startConsoleInputReader` thread reads `STD_INPUT_HANDLE` directly instead of `process.stdin`. The bridge writes `KEY_EVENT` records for `COMPOSER_PROBE` via `kernel32.dll` `WriteConsoleInputW` (loaded lazily through `bun:ffi`), awaits the composer key handler up to 250 ms, re-checks that the composer text has not changed, writes `COMPOSER_ENTER`, and polls up to 250 ms for the composer to clear `text`. Concurrent composer submissions are rejected with `composer_busy`.
3. If the probe does not arrive, the bridge clears the text (when unchanged) and fails `composer_not_focused`. If the composer still holds `text` after Enter, the bridge clears it and fails `submit_refused`. Otherwise it returns `{via: "editor", submitted: true}`, with the same submission-only acknowledgement.

This works for terminal sessions (host ConPTY or a user's terminal) on both `omp 19.0–19.4.5` and `omp 19.4.6+`. Unverified: under omp's native Tern host the input may not come from `process.stdin` or a Windows console handle; the probe would then never arrive and the route would fail `composer_not_focused` rather than submit.

**Session route**: `live.prompt(text, {streamingBehavior: "steer"})`, with the same admission acknowledgement as [`prompt`](#cap-prompt).

## Snippets

`snippets.list` returns prompt-snippet definitions; it does not apply them (the GUI does, see [gui.md](gui.md)). Discovery, inheritance and ordering follow the convention of a personal `prompt-snippets` omp extension (`~/.omp/agent/extensions/prompt-snippets.ts`), which is **optional and not part of this repo**: the bridge reads the snippet folders itself, so that extension does not need to be installed. Bundled starter snippets in `bridge/snippets/*.md` load as the lowest-priority `builtin` layer so fresh installs have working snippets out of the box. The session-kit `SNIPPET_ORDER` comparator mirrors that ordering for the tests.

| `source` | Directory (`snippetDirs`, cwd = live session cwd) |
|---|---|
| `builtin` | `<bridge dir>\snippets` (bundled read-only starter snippets shipped with OMP Desktop) |
| `inherited` | `<root>\agent\snippets`. Used only when the active agent dir has the standard `<root>\profiles\<name>\agent` layout and differs from `<root>\agent`. |
| `user` | `<active agent dir>\snippets` (`piUtils.getAgentDir()`) |
| `project` | `piUtils.getProjectAgentDir(cwd)\snippets`, i.e. `<cwd>\.omp\snippets` |

- **Files** (`loadSnippetDir`, `parseSnippet`): only `*.md` (case-insensitive), read in filename order. A file must start with a `---` frontmatter line and must have a non-empty body.
  - `name` defaults to the file name without `.md`.
  - `placement` is `prepend` or `append`; any value other than `prepend` counts as `append`.
  - `order` is a number or numeric string, truncated to an integer; the default is 9999.
  - Missing directories are skipped silently. Unreadable files and directories are skipped and logged at debug.
- **Merge**: `builtin`, then `inherited`, then `user`, then `project`. A later snippet with the exact same `name` replaces an earlier one.
- **Sort**: `prepend` before `append`, then `order`, then `name` (`localeCompare`), then `path`. `id` and `path` are the resolved absolute path. `scope` is `builtin`, `project`, or `user`.
- **CRUD (`snippets.save`, `snippets.delete`)**: writes and deletes are strictly restricted to `.md` files directly inside `dirs.user` or `dirs.project` (refusing `builtin`, `inherited`, and any out-of-scope path with `snippet_forbidden`). `snippets.save` creates the target directory on demand, writes YAML frontmatter + body atomically, prevents duplicate names within the same target folder (`snippet_exists`), and supports moving a snippet between `user` and `project` scopes. Deleting a user/project override of a built-in snippet automatically exposes the bundled starter again.
## Cost

`cost.get` and the `cost` event report the live spend of the main session plus its descendant agents (`CostTracker`).

1. **Preferred: an installed `session-cost-report` extension** (a personal omp extension, optional and not part of this repo). If present, the bridge dynamically imports `<base config root>\extensions\session-cost-report\display.ts` (`piUtils.getBaseConfigRoot()`, i.e. `~/.omp`) and uses its `CostDisplayWindow` class, the same projection as that extension's "Session cost (main + agents)" TUI widget. It keeps two windows:
   - `total` over the real session manager;
   - `main` over a root-only view whose `getArtifactsDir()` returns `null`, which excludes descendant journals.

   `agents = max(0, total − main)`, so both shares use identical eligibility, deduplication and `/clear` rules. `source` is `"session-cost-report"`.
2. **Fallback: native usage** (the normal case on a machine without that extension). Used when the extension file is absent, lacks the export, or fails to import. Values come from `live.sessionManager.getUsageStatistics()`. `agents` is `subagentCost`, which counts completed task results only. `incomplete` is `true` while any other registry agent is `running`. `source` is `"native"`. If the preferred window throws at runtime, that snapshot falls back to native with `incomplete: true`.

- The import is attempted **once per omp process** and the result is cached. After installing or fixing session-cost-report, restart omp.
- Why it fell back (file missing, no `CostDisplayWindow` export, import error) is neither logged nor sent; `source: "native"` is the only sign.
- **Push rules.** While authenticated, the bridge polls every 1 s, starting right after the welcome. It emits `cost` only when the JSON payload differs from the last one sent on this connection. Polls are skipped without a live session and never overlap. The harness measures an idle connected session at under 0.5 CPU-seconds per 5 s, with exactly one `cost` push.

## Subscription usage

`usage.get` and the `usage` event report the quota windows of the session's active model and account: the same numbers omp's TUI status-line `usage` segment shows (`5h 12% (2h 13m) · 7d 40% (3d 4h)`).

- **Source.** `live.fetchUsageReports(signal)` (omp 18.11 has no session-side snapshot; the earlier `live.cachedUsageReports` does not exist, which left every window empty). `UsageTracker` keeps the last result itself and fetches once at first use, then every 2 minutes (`USAGE_REFRESH_MS`; 60 s after a failed or empty fetch), and at once when the session id or the model's provider changes (`/new`, a model switch, a usage-limit handoff; a relayed `switched` handoff status also forces one). AuthStorage caches reports (~5 min) and the auth-broker client caches `/v1/usage` (15 s), so most refreshes cost no network call and the broker is never asked more than every 2 minutes per session. The 1 Hz poll in between only re-normalizes the kept reports.
- **Normalization** (`normalizeUsage`, a port of omp 18.11's `StatusLineComponent#normalizeUsageReports`):
  - Only reports of the active model's provider count.
  - With an OAuth identity (`live.modelRegistry.authStorage.oauth.identity(provider, live.sessionId)`), only limits that `limitMatchesActiveAccount` attributes to that account count. API-key providers have no identity and keep every limit.
  - Google Antigravity limits are scoped to the model's backend counter (`scopeAntigravityLimitsForModel`).
  - Window class: `scope.windowId` `5h` / `7d` / `daily`\|`24h`\|`1d`, else `window.durationMs` within 1 minute of 5 h, 24 h or 7 d. `monthly`/`30d` count only for the monthly-subscription providers `alibaba-token-plan`, `cursor` and `opencode-go`. Everything else is dropped, so GitHub Copilot's monthly premium-request counter shows nothing, exactly as in the TUI.
  - Limits scoped to another model are dropped. The remaining limits are grouped by model scope and tier; model-scoped groups beat provider-wide ones, untiered beats tiered. The first window of each class in the winning group is shown; Cursor's monthly window prefers its `individual-*` dashboard rails.
  - `tier` is the scope tier, else the report's `metadata.planType`.
- **Not ported:** the saved-reset (✦) count and its expiry warning.
- **Push rules.** The [cost](#cost) poll's 1 s tick also reads usage. `usage` is emitted only when the JSON payload differs from the last one sent on this connection. `resetsAt` is absolute, so countdowns alone never trigger a push; a new `fetchedAt` does.

## Usage-limit handoff relay

The usage-handoff extension (`extensions/usage-handoff/`) publishes its progress on `pi.events` channel `usage-handoff:status` (contract v1, [protocol.md#handoffstatus](protocol.md#handoffstatus)). omp binds every extension of one session to the same `EventBus` (`loader.ts` `bindPreparedExtensions`), so the bridge's binding hears it; every binding (main and subagents) subscribes, like the subagent frames.

- `sanitizeHandoff` keeps only the contract fields: `v === 1`, a known `phase` (12 phases, `armed` … `failed`), the strings `rootAgentId`, `sessionId`, `provider`, `window`, `fromAccount`, `toAccount`, `indexPath`, `error` (≤2000 chars each), the finite numbers `usedFraction`, `shortUsed`, `longUsed`, `soft`, `hard`, `resumeAt`, `ts`, and ≤64 `worktrees` `{root, doc}`; anything else, including stray secrets, is dropped. Unknown phases are ignored.
- The status is kept module-level (`lastHandoff`) and pushed as the `handoff` event. A handoff replaces the session in the same process; the old main binding's bridge may be disposed mid-way, so each newly connected bridge re-sends `lastHandoff` right after its welcome `state`.
- The host keeps the latest status per pid, so the GUI still sees it after the new session's `sessionId` replaced the old one ([host.md#usage-limit-handoff](host.md#usage-limit-handoff)).

## Subagent progress

`subagents.get` returns the latest `task:subagent:progress` and `task:subagent:lifecycle` payload per agent id (`SubagentFrames`). The Collab host forwards these bus frames to guests live but never replays them to a guest that joins later, and its `agents` roster carries no metrics, so without this cache the GUI's Agent Hub would show nothing for agents that ran before the GUI linked ([gui.md](gui.md#collab-join-rejoin-and-lru)).

- **Source.** Every binding of the extension subscribes `pi.events` (its session's `EventBus`) to both channels and records into the main session's bridge (module-level `bridge`); nothing is recorded while there is none. omp's task executor publishes a subagent's frames on the bus of the session that spawned it (`emitSubagentFrame(eventBus, subagentEventBus, …)`, `task/executor.ts`, omp v18.11.1), and a subagent session gets its own bus while the extension is rebound to it (`createAgentSession` → `bindPreparedExtensions(…, eventBus)`, `sdk.ts`). The main binding therefore sees depth-1 agents and each subagent binding sees its own children, so nested agents are recorded too. The root-scoped `subagentEventBus` the Collab host mirrors is not on the extension API (`ExtensionAPI.events` is the only `EventBus` it exposes).
- **Scope and bounds.** The cache lives as long as the bridge object (until main `session_shutdown`), independent of host connections, so frames recorded while no host was connected are still served. It keeps only the latest payload per agent and channel, and at most 256 agents per channel (the least recently updated is dropped). Progress payloads are stored without `progress.extractedToolData` and `progress.inflightTaskDetails` (unbounded nested task results the GUI never reads); everything else is kept verbatim, so the result has the same shape as the bus frames.
- **Result.** `lifecycle` holds every cached lifecycle payload. `progress` holds the most recently updated progress payloads that keep the serialized result within 1 Mi characters (the host accepts bridge lines up to 4 MiB); `omitted` counts the older ones left out. Both arrays are ordered oldest update first. The method needs no live session.

## Browser target

`browser.setTarget` changes where OMP's `browser` tool opens tabs for this session. The GUI uses it to point OMP at the session's embedded browser pane or at the relay ([right-panel.md](right-panel.md)).

| `mode` | `browser.cdpUrl` | `browser.relay` |
|---|---|---|
| `embedded` + `cdpUrl` | override = normalized URL | override `false` |
| `relay` | override cleared | override `true` |
| `default` | override cleared | override cleared |

- The overrides use the OMP settings registry, `lookup("browser.cdpUrl" | "browser.relay").override(live, value)` and `.clearOverride(live)`. They are runtime-only on the live session scope and never written to config.
- `cdpUrl` (`normalizeLocalCdpUrl`) must be `http:` on a loopback host (`127.0.0.1`, `localhost`, `[::1]`), with an explicit port and no credentials. It is normalized to `http://host:port`; the path is dropped.
- According to the code comments, OMP resolves the target on each `open` (relay first, then `cdpUrl`, then headless), so tabs that are already open stay put until reopened.
- When a switch to `embedded` or `relay` changes the mode or URL, the bridge calls OMP's `dropHeadlessTabs()` (`tools/browser/tab-supervisor`, exported by omp 18.18.6 and 18.20.0; the `tools/browser` wrapper it replaced was removed in 18.20.0). That drops OMP's headless Chromium tabs, so the next `open` of the same tab name lands on the new target, and `headlessTabsDropped` reports it. Switching to `default` never drops tabs.
- **WebKit tabs stay.** With omp 18.20.0's WebKit engine installed (`~/.o2/lib/abkit`), OMP's own browser opens WebKit tabs, which `dropHeadlessTabs()` does not drop (native `/browser` keeps them too). Reopening such a tab's name after a switch fails with OMP's `Tab "<name>" is bound to a different browser (webkit). Close it first.`; a new name, or closing the tab first, works. Source-reviewed against omp v18.20.0; not exercised.
- **State.** `browser.mode` is the bridge's last requested mode (initially `default`). `cdpUrl` and `relay` are the *effective* values read back from settings, and `relay` also honours `PI_BROWSER_RELAY`. So `mode: "default"` can appear together with a `cdpUrl` the user configured.
- **Disconnect.** When an authenticated connection ends (host exit, transport drop, dispose) while the mode is `embedded`, the bridge clears both overrides and returns to `default`, because the pane lived in the GUI. `relay` is left in place.

## Reply formatting

Settings → General → Appearance → **Format replies for the desktop** stores `replyFormatting: true` in the host's `settings.json` ([protocol.md#settings-json](protocol.md#settings-json)); absent or anything else means off.

- **Delivery: the bridge reads the file itself.** No pipe message carries the setting. On every `before_agent_start` of the main TUI agent, while the bridge object exists (created at a main-TUI `session_start` once a host file *path* resolves; it does not need the file on disk or an authenticated pipe, so a TUI that loads the bridge outside Desktop reads it too, and subagents and non-TUI modes never do), `replyFormattingEnabled` reads `settings.json` from the directory of that resolved host-file path (the host's data directory, which holds both files for the real and for a test host). It reads and parses the whole file but uses only `replyFormatting === true`; a missing, unreadable or malformed file means off. Nothing from the file is logged or sent anywhere.
- **When it applies.** To the next prompt prepared after the setting is saved: the GUI writes settings 300 ms after the last change, so a prompt prepared within that window still sees the previous value. No session restart is needed; a turn already running keeps the system prompt it started with.
- **Effect.** The handler returns `{systemPrompt: [...event.systemPrompt, REPLY_FORMATTING_GUIDANCE]}`, keeping omp's blocks (the result replaces the array). The guidance, under 150 words, asks for short paragraphs, `##` headings for multi-part answers, bold labels at line start (`**Cause:**`), bold status words and quantities, tables for comparisons and lists for steps, matching the transcript's [bold colours](gui.md#bold-colours). `event.systemPrompt` that is not an array (an omp without the `string[]` hook shape) is left alone.
- **Tests.** `bridge-control.test.mjs` checks off by default and for non-`true` or malformed values, the appended block when on, no block for a subagent context, and that turning it off applies to the next call.

## Model visibility tool and skill

The bridge registers one agent tool, `desktop_models`, and ships the `omp-desktop-models` skill that tells the model how to use it. Together they turn a request such as "hide GPT models older than 5" into a pending proposal of OMP Desktop's app-wide model visibility policy. The user approves or cancels it in OMP Desktop ([gui.md](gui.md)); the tool can neither approve nor write settings. Policy semantics, the host methods and their errors are in [protocol.md](protocol.md).

**Tool registration** (`registerModelsTool`). The first main-TUI `session_start` of a binding that also resolves a host file registers the tool, so subagent bindings, non-TUI modes and sessions without a host file never get it; `execute` re-checks `isMainTui(ctx)` and refuses otherwise. omp mounts a tool registered from an event handler into the live registry and activates it like a factory-registered one (or, before omp 19.1, mounts it as an `xd://` device when the session uses devices; omp 19.1 replaced devices with tool commands, so a discoverable tool runs as the `desktop_models` command inside `bash` while `bash` is active). Registration failures are logged, never thrown into omp. Restricted children admit no extension tools at all.

| `action` | Host method (WebSocket) | Tool result (JSON text) |
|---|---|---|
| `catalog` | [`models.catalog`](protocol.md#models-catalog) | Approved policy, catalog scope, exact model identities with hidden/uncertain status, and current assignments |
| `policy` | [`models.visibility.get`](protocol.md#models-visibility-get) | Approved policy and pending proposal summaries |
| `propose` | [`models.visibility.propose`](protocol.md#models-visibility-propose) | Pending-approval proposal and catalog effects; explicitly not applied until Desktop approval |

- **Connection.** Each call opens a fresh authenticated `client=skill` WebSocket to the host named by the same `host.json` the pipe uses, sends one request, and closes on the answer, a socket error/close, the call's abort signal, or 20 s (`MODELS_REQUEST_TIMEOUT_MS`). Authentication and the restricted method allowlist are defined in [protocol.md#connection-and-auth](protocol.md#connection-and-auth). The token-bearing URL is never logged or returned. Bun's global `WebSocket` is used; nothing outside omp is required.
- **Identity.** The tool names its own session only: `pid` is `process.pid` (the same `pid` the bridge reports in `hello`/`state`) and `sessionId` is `ctx.sessionManager.getSessionId()`. It never lists, prompts or touches other sessions.
- **Results.** Catalog rows keep exact `provider` and `id` (ids may contain `/`; nothing splits them). Thinking levels, descriptions and other picker-only fields are dropped. `summary` is trimmed to 500 characters. `propose` returns as soon as the host created the proposal; it does not wait for approval.
- **Errors.** Host failures reach the model as `<code>: <message>` (the host's code, or `no_host`, `timeout`, `cancelled`, `invalid_params` from the tool itself); the skill documents what each means.

**Skill delivery.** `bridge/` is an omp extension package: `package.json` declares `omp.extensions: ["./omp-desktop-bridge.ts"]`. omp 18.15 treats every directory passed as `-e`/`--extension` or listed in `extensions:` as an extension root and, through its `omp-plugins` skill provider (priority 90), loads `<root>/skills/<name>/SKILL.md` (description required); a root that is a single file contributes no skills, and `resources_discover` has no callers in omp, so an extension cannot add skill paths at runtime. The host therefore passes the directory ([Registration in omp config](#registration-in-omp-config)). `--no-skills` drops every skill including this one (omp sets the session's skill list to empty); the tool still registers. `--skills <globs>` and `skills.includeSkills`/`ignoredSkills`/`disabledExtensions: skill:omp-desktop-models` filter it like any other skill. Task subagents receive the skill list but not the tool; the skill says the tool exists only in the main agent.

**Live verification (2026-11-02).** An isolated host and browser-mode GUI exercised approval, cancellation, stale proposals, concurrent approval/dismissal, exact overrides, uncertainty and restart persistence. The actual registered tool read 84 catalog rows from a throwaway native extension command without a model request; a separate throwaway project discovered `skill:omp-desktop-models` from the bridge package. After integrating main's GPT-6 Luna test default, the documented `/skill:omp-desktop-models` command completed a natural-language turn, proposed exactly GPT 6+/Claude 5+, and left preferences unchanged until Desktop approval; approval hid 42 of 84 models without changing the active GPT-6 Luna model. The real host e2e passed 27/27; the earlier pipe harness passed 82/84, with the recorded [rename](../follow-ups-and-features/known-bugs.md#11-tui-rename-does-not-push-the-new-bridge-title-on-omp-18111-or-18150) and [reconnect timing](../follow-ups-and-features/known-bugs.md#25-bridge-reconnect-occasionally-misses-the-harnesss-15-second-target) failures. No installed-binary or installer run was performed.

<a id="session-links-skill"></a>
## Session links skill

`bridge/skills/omp-desktop-session-links/SKILL.md` has no tool behind it. When the user asks the agent to find or link other omp sessions, it tells the model where sessions are (omp's `archive` eval helper, whose `file` is the journal's absolute path, or the session stores on disk) and to link each one as a Markdown link whose target is the journal path as a `file:///` URL with forward slashes. Backslashes would not survive: Markdown unescapes a backslash before punctuation in a link target (`\.omp` → `.omp`). The GUI opens such links as the live session or the read-only transcript ([gui.md#session-links](gui.md#session-links)). It is delivered and filtered like the [model visibility skill](#model-visibility-tool-and-skill) (`skill:omp-desktop-session-links`), so it needs the bridge directory and is absent with `--no-skills`.

<a id="automations-skill"></a>
## Automations skill

`bridge/skills/omp-desktop-automations/SKILL.md` has no tool behind it. Before the agent creates or changes an automation that starts omp unattended (scheduled task, cron job, watcher script), it asks the user whether that automation's sessions should show in Previous Sessions. If not, it asks for a folder, offers suggestions, and passes `--session-dir "<folder>"` on every omp command. Previous Sessions never lists a folder outside the session stores ([host.md#history-index](host.md#history-index)). omp journals carry no automation marker, so storage location is the only way Desktop keeps them out of the list. It is delivered and filtered like the [model visibility skill](#model-visibility-tool-and-skill) (`skill:omp-desktop-automations`), so it needs the bridge directory and is absent with `--no-skills`.

## Registration in omp config

How the bridge is loaded into omp:

| Session origin | Mechanism |
|---|---|
| Terminal-started omp, any profile | Absolute path of the installed bridge (`%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts`) in `extensions:` of `~/.omp/agent/config.yml` and of every `~/.omp/profiles/<name>/agent/config.yml` you use. The app never edits these files; see [architecture.md#omp-configuration](architecture.md#omp-configuration) and [release-and-install.md#omp-config-rollout](release-and-install.md#omp-config-rollout). |
| GUI-started (host PTY or terminal launch) | The host adds `-e <bridge>` to `omp launch …` and sets `OMP_DESKTOP_HOST_FILE` to its own host file ([host.md#spawning-omp](host.md#spawning-omp)). `<bridge>` is the directory of `bridgePath` when `bridgePath` is named `omp-desktop-bridge.ts` and that directory holds `package.json` and `skills\omp-desktop-models\SKILL.md` (the installed and repo layouts), so the [skills](#model-visibility-tool-and-skill) in `skills\` load too; otherwise it is the `bridgePath` file itself |
| Test sessions (`omp-test-session`, a test host with `--test-spawn-dir`) | `--no-extensions` plus an explicit `-e <repo bridge>`; config `extensions:` arrays are not loaded. Both also pass `--no-skills`, so the skills are not loaded there |

**Host `bridgePath` resolution** (`Hub::bridge_path`, first existing file wins):
1. `--bridge`
2. settings.json `bridgePath`
3. `<host exe dir>\omp-desktop-bridge.ts`
4. `<host exe dir>\bridge\omp-desktop-bridge.ts`
5. `bridge\omp-desktop-bridge.ts` under each ancestor of the exe dir (the dev layout: `<repo>\target\debug` resolves to `<repo>\bridge`)

If none exists, the host launches omp without the bridge and logs a warning. The GUI Settings dialog shows the resolved path (`host.info.bridgePath`).

**Double loading.** omp 18.15 resolves every extension entry to module files (a directory through its `package.json`) and keeps the first of each **realpath**; CLI `-e` comes before settings `extensions:` (bundled loader `c0`; the upstream doc `extension-loading.md` describes the order).
- The installed host resolves step 4 and passes its directory, which resolves to the same file as the config entries, so the bridge loads once.
- A **dev host** (`target\debug`) passes the repo path while the config lists the installed path, so both copies load. *Inference; this was not exercised:*
  - Each copy has its own singleton, so two bridges run.
  - The second composer replaces the first, and the first copy's editor route then fails `editor_not_active`.
  - Both copies authenticate; the host routes to the most recently authenticated one.
  - `/desktop-bridge` is registered twice, and so is the `desktop_models` tool.
- To avoid this, test dev builds with test sessions (`--no-extensions`), or keep the dev host's `bridgePath` equal to the config entry.
- A config entry naming the installed **directory** (`%LOCALAPPDATA%\OMP Desktop\bridge`) loads the same module as the file entry, so terminal-started sessions get the skill too; a file entry gives them the bridge and the tool without the skill.

The rollout procedure (exact keys and files) is in [release-and-install.md#omp-config-rollout](release-and-install.md#omp-config-rollout); rollback is in [release-and-install.md#rollback](release-and-install.md#rollback). Uninstalling deletes the installed bridge files. omp processes that are already running keep the module they loaded, but new omp processes would reference a missing extension path, so remove the `extensions:` entries first.

## Testing

| Script | What it drives | Model calls |
|---|---|---|
| `node --test bridge/test/bridge-control.test.mjs` | Loads the shipped TypeScript module with Node's type transformer and stateful CLI/pipe doubles. Exercises the public extension hooks and authenticated NDJSON: root/target changes across revival, advisor/foreign/root-file rejection, killed-generation replacement, image validation/size, main `prompt` images (command-proof dispatch, image-only text, invalid input), actual admission versus settlement/timeout, tagged late failure, and complete/fragmented bounded framing. No host or omp process starts. | None; does not prove installed-CLI image persistence or rendering. |
| `node bridge/test/pipe-harness.mjs [--skip-prompts] [--skip-profile] [--keep] [--launcher <exe>] [--model <selector>] [--restart-cycles N]` | A **fake host**: temp `host.json`, its own pipe, the host side of the handshake. Runs against throwaway TUI sessions from `omp-test-session`. | Default `github-copilot/gpt-6-luna` (GitHub Copilot GPT-6 Luna), override with `--model`. The prompt section sends 2 prompts (the second triggers a bash approval and an `ask`) and runs a compaction. `--skip-prompts` makes no model calls. |
| `node bridge/test/host-e2e.mjs [--host <exe>] [--keep] [--model <selector>] [--expect-usage]` | The **real** `omp-desktop-host.exe --headless --test-only-own --test-spawn-dir <tmp>` with a temp `OMP_DESKTOP_HOST_FILE`, driven as a GUI WebSocket client (`bridge.call`, `bridge.state`, `bridge.event`, `handoff.status`). Loads `bridge/test/fixtures/usage-handoff-emitter.ts` next to the bridge: `/usage-handoff-emit <phase>` publishes a contract status on `usage-handoff:status`, and the run checks `handoff.status`, `LiveSession.handoff`, field filtering and that an unknown phase is dropped. `command.run /clear` must reach the GUI as a `bridge.state` with `resetBoundary`, still reported after the host restart. `--expect-usage` makes a usage event with quota windows a check (use a subscription model, e.g. `--model anthropic/claude-haiku-4-5`); without it the windows are only noted | None |
| `bridge/test/session-kit.mjs` | Shared helpers: `TestSession` (wraps `omp-test-session`), the collab-registry lookup (metadata only), omp/PowerShell resolution, CPU sampling, `compareCost`, `skip(reason, name)`, `snippetListProblems(result, agentDir)`, `costExtensionPath`/`costExtensionInstalled`, and the `check`/`finish` JSON report | n/a |

**pipe-harness scenarios:**
- Host absent: omp stays alive and nothing appears on screen.
- Bad auth: wrong welcome MAC, no welcome (5 s timeout), no challenge.
- Valid host: hello reached via the watcher in under 3 s, immediate state, one cost push, idle CPU.
- Read-only methods; browser target; `command.run` on both routes; `rename`.
- Prompts, approval and `ask` events, compaction (`nothing_to_compact` on a repeat).
- Model and thinking parity with native Ctrl+P, Ctrl+Shift+P and Shift+Tab. A Shift+Tab sent inside the debounce window guards against the deduplication regression.
- Model metadata/provenance/description shapes, Task override set/clear/no-op, and unknown-role clear rejection. No role assignment/clear is persisted by these checks.
- Composer draft gives `composer_busy`; `abort`.
- `/clear` through `command.run` and typed in the terminal: each pushes a new `resetBoundary` (same session id and file; back-to-back clears share `lastHiddenId`), `state.get` agrees, and it survives the host restarts below.
- N host restarts with a new pipe and secret each time, plus a transport drop (backoff of at least 5 s, then full re-authentication).
- Snippet inheritance in a temp `<root>\profiles\ptest\agent` layout.

**Model visibility tool and skill.** No harness covers them yet. A session started by a test host (`--test-only-own --test-spawn-dir`, `--bridge <repo>\bridge\omp-desktop-bridge.ts`) gets the `-e <repo>\bridge` directory and the `desktop_models` tool, but its `--no-skills` keeps the skill out. To see the skill load without model calls, start a throwaway TUI session yourself with the same isolation but `--skills omp-desktop-models` instead of `--no-skills`: `omp launch` with a temp `--cwd` and `--session-dir`, `--no-extensions -e <repo>\bridge`, `--thinking off`, the cheap test model, and `OMP_DESKTOP_HOST_FILE` set to the test host's file. Then `bridge.call commands.list` must list `skill:omp-desktop-models` with `source: "skill"` and a `path` under `<repo>\bridge\skills\`. Send no prompt; omp still reads the user's skill folders read-only to discover and filter skills.

**Prerequisites:**
- `target\debug\omp-test-session.exe` from `cargo build -p omp-devtools`, or `--launcher` / `OMP_TEST_SESSION`. When the `OMP` env var is set, `TestSession` passes it as `--omp`, so test sessions run that omp too (for checking a candidate omp release without installing it).
- For host-e2e, `target\debug\omp-desktop-host.exe` from `cargo build -p omp-desktop-host`, or `--host`.
- `omp collab list --json` (session-kit `collabHost`): omp is the `OMP` env var (a path), else `%LOCALAPPDATA%\omp\omp.exe` if it exists, else the first `omp` + `PATHEXT` extension on `PATH`. `.cmd`/`.bat` shims run like the host's launcher (`omp_command` in `crates/omp-pty/src/launch.rs`): every argument double-quoted in `OMP_DESKTOP_LAUNCH_LINE`, then `%ComSpec% /d /v:off /c %OMP_DESKTOP_LAUNCH_LINE%`, so `%`, `&` and spaces in the path or arguments arrive verbatim (a `"` or line break is refused). CPU sampling uses `pwsh` from `PATH`, else `powershell`.
- Node 22+, enforced: `session-kit.mjs` throws at import on older Node (`Promise.withResolvers`, global `WebSocket`). The repo pins Node 24 (`.nvmrc`), which satisfies it.
- Cost (optional `session-cost-report` extension): looked for at `<config root>\extensions\session-cost-report\index.ts`, config root = `path.resolve(os.homedir(), PI_CONFIG_DIR || ".omp")`. Present → loaded with `-e`; `compareCost` and the pipe-harness `commands.list` checks stay strict (`source: "session-cost-report"`, widget match, `/session-cost-snapshot` command). Absent → those checks print `SKIP (session-cost-report extension not installed) <check>` on stderr (also a `SKIP …` timeline note), and `compareCost` asserts `cost.get` `source: "native"` instead (the shape check always runs).
- Snippets: pipe-harness and host-e2e check `snippets.list` with `snippetListProblems` against the folders the result reports in `dirs` (`dirs.user` must be `<agentDir>\snippets`, `agentDir` as the session's bridge reports it in `state.get`). Because the bridge skips files without frontmatter or with an empty body and merges equal names, file counts are only an upper bound: each snippet must come from an existing `.md` in the folder its `source` names that starts with frontmatter, with a non-empty body, the matching `scope` and a unique name. Missing or `.md`-less folders therefore mean an empty list. The exact merge and skip rules are checked by pipe-harness's profile-inheritance fixture.
- `omp-test-session` scrubs every `PI_*`/`OMP_*` variable, so throwaway sessions always use `<home>\.omp`. Set `PI_CONFIG_DIR` for the harness only if it names that same folder; otherwise the extension-present decision and the session's own cost source can disagree.

**Output.** Each script prints one JSON summary (`passed`, `failed`, `checks`, `timeline`) and exits 1 if any check fails. Run directories live under `.spike-tmp\` (gitignored) and are deleted unless `--keep` is given.

**Safety rules** (repo-wide rules are in [development.md](development.md)):
- The tests strip every `OMP_*` and `PI_*` variable from the child environment (`cleanEnv`), so the session under test never inherits the invoking agent's profile, agent dir or config.
- `omp-test-session` runs omp with a temp cwd and session dir, `--no-extensions --no-skills`, `autoResume: false` and `collab.autoStart: control`.
- **Never point a test at the real `%LOCALAPPDATA%\OmpDesktop\host.json`.** Every real session's bridge reads that file, so a fake host published there would receive their connections. Always set a temp `OMP_DESKTOP_HOST_FILE`.
- host-e2e runs its host with `--test-only-own`: it lists only host-owned PTYs and sessions whose bridge authenticated to it, so the user's real sessions are neither listed nor callable through it. Real bridges never connect to it because they read the default `host.json`.
- No secrets in output: secrets and MACs stay in memory, `omp collab list --json` carries no links, and `omp-test-session` redacts screen text.

## Changing the bridge

- **Stay inside omp's contract.**
  - Wrap every callback that omp or Node can invoke in `#guard`.
  - Log only through `log()`; never print.
  - Keep timers and sockets `unref`'d.
  - Never log or return `host.json` contents or the WebSocket URL of the [`desktop_models` tool](#model-visibility-tool-and-skill) (it carries the host token).
- **Imports are coupled to OMP internals.** These resolve against the running omp binary, and no compatible omp range is declared:
  - `@oh-my-pi/pi-coding-agent` (types), `@oh-my-pi/pi-coding-agent/config/model-presets`, `…/config/model-resolver`, `…/config/model-roles`, `…/config/registry`, `…/registry/agent-lifecycle`, `…/registry/persisted-agents`, `…/slash-commands/builtin-registry`, `…/slash-commands/helpers/active-oauth-account`, `…/tools/browser/tab-supervisor`
  - `@oh-my-pi/pi-ai` (types)
  - `@oh-my-pi/pi-catalog/model-thinking`, types from `@oh-my-pi/pi-catalog/types`
  - `@oh-my-pi/pi-utils`. Never `@oh-my-pi/pi-tui/<subpath>`: omp 19 refuses to load the extension for any old pi-tui subpath, even a type-only import.
  - `pi.pi.AgentRegistry`, `pi.pi.CustomEditor` and `ctx.ui.setEditorComponent` (omp 18), `ctx.ui.composer.addKeyHandler`, `ctx.ui.setEditorText`/`getEditorText` and omp reading its keys from `process.stdin` (omp 19.0–19.4.5) or `STD_INPUT_HANDLE` via `startConsoleInputReader` (omp 19.4.6+) ([editor route](#command-routing)), `pi.zod` (the tool's parameter schema), `AgentLifecycleManager.global().ensureLive`, `sessionFileBelongsToRoot`, and `AgentSession.fetchUsageReports` / `prompt` with images and `onPromptAdmitted`
  - omp's `omp-plugins` skill provider, which loads `skills/` of an extension directory ([Model visibility tool and skill](#model-visibility-tool-and-skill))

  After an omp upgrade, re-run the pipe harness (`--skip-prompts` at minimum).
- **Adding a method.**
  - Add a case to `#call` and throw `BridgeError` for expected failures.
  - Call `scheduleState()` and return `state` if the method mutates anything.
  - Update the host timeout if the method is long-running (`bridge_timeout` in `ws.rs`), the GUI types (`app/src/session/bridge.ts`, `app/src/host/types.ts`), [protocol.md#bridge-methods](protocol.md#bridge-methods), [Capabilities](#capabilities), and add harness checks.
- **Adding an event.** Emit it only through `emitEvent`, which is gated on authentication. Update [protocol.md#bridge-events](protocol.md#bridge-events), the GUI's `BridgeEvent` union in `app/src/host/types.ts`, and any host consumers (`hub.rs` toasts, `unread.rs`).
- **Adding a skill.** Put it in `bridge/skills/<name>/SKILL.md` with `name` and `description` frontmatter, and add the file to `bundle.resources` in `app/src-tauri/tauri.release.conf.json` (one entry per file; globs are refused by `scripts/install-swap.ps1`).
- **Protocol version.** `PROTOCOL_VERSION = 1` is checked in `host.json` `v`, in `challenge.v`, and sent in `hello.v`. Bump it in the bridge and the host (`crates/omp-desktop-host`) together. A bridge refuses a `host.json` with any other version.
- **Deploying changes.**
  - A running omp keeps the module it loaded; changes reach new omp processes only.
  - Terminal sessions load the *installed* copy, which changes only on reinstall ([release-and-install.md](release-and-install.md)).
  - Sessions started by a dev host load the repo copy ([Registration in omp config](#registration-in-omp-config)).

## Limitations

- **Interactive main TUI only.** No bridge runs in non-TUI modes or subagents, or in sessions that load the bridge neither through config nor through `-e`.
- **Skills need the bridge directory.** The [`omp-desktop-models`](#model-visibility-tool-and-skill), [`omp-desktop-session-links`](#session-links-skill) and [`omp-desktop-automations`](#automations-skill) skills load only where omp gets the bridge directory (host launches; a directory config entry), and not with `--no-skills`. The tool itself works wherever the bridge activates.
- **Single composer slot (omp 18).** If another extension calls `setEditorComponent` later, the retained instance goes stale. Editor routes then fail with `editor_not_active`, and model/thinking cycles need `via: "session"`.
- **omp 19 editor route types into the terminal input.** omp 19 offers extensions no way to submit the composer, so the bridge injects a probe key and Enter through `process.stdin` (omp 19.0–19.4.5) or `WriteConsoleInputW` on `STD_INPUT_HANDLE` (omp 19.4.6+ Windows native console reader) ([Command routing](#command-routing)). It refuses while a dialog has focus (`composer_not_focused`), cannot see pending images in the draft, and depends on omp's terminal input reader; an omp API to submit the composer would replace it. Editor-mode model/thinking cycling does not exist on omp 19; cycles use the session route.
- **Editor route is fire-and-forget.** It acknowledges submission only, and it refuses while the terminal holds a draft (`composer_busy`).
- **Focused subagent** (design inference; not exercised). Extensions can't see which agent is focused in the TUI. With a subagent focused, the editor route could deliver `command.run` text to that subagent, and editor-route model/thinking cycles would only show "apply to main session". `via: "session"` bypasses that guard.
- **`prompt` bypasses the TUI input controller** (see [prompt](#cap-prompt)).
- **`commands.list` has no argument completions,** no live TUI-only descriptions and no icons. Without a live session it also lacks file commands and templates.
- **No buffering while disconnected.** Events and cost or usage changes that occur while no host is connected are lost. The next connection starts from a fresh snapshot. The [subagent progress](#subagent-progress) cache is the exception: it records regardless of the connection.
- **Discovery latency.** A host restart is picked up in about 1 s through the watcher. If the host's data directory didn't exist when omp started, discovery waits for backoff ticks (up to 30 s).
- **Cost.** The session-cost-report module is resolved once per process. The native fallback counts only completed subagent results (`incomplete: true` while agents run). The fallback reason isn't exposed.
- **`/clear` is polled.** omp signals no context reset, so `resetBoundary` reaches the host up to about 1 s after the clear (the next 1 Hz tick). The boundary follows the active branch while the GUI cuts its transcript in journal order: after a branch/tree move the cut is the latest `/clear` on the new branch (or none), and entries of other branches written after that boundary stay visible.
- **Subagent progress.** Agents that finished before the bridge object existed (the session started without a resolvable host file) or whose spawning session did not bind the extension are absent. `session_switch` (`/new`, `/resume`) does not clear the cache, so it can still hold agents of the previous session in the same process (bounded by the 256-agent cap). Recording from subagent bindings follows from omp's source (v18.11.1) and is not exercised by a harness.
- **Browser.** Only an `embedded` override is reverted on disconnect; a `relay` override persists until changed or the session ends.
- **Not covered by the tests**: session switches inside one process (`/new`, `/resume`, branch/tree). The bridge refreshes `ctx` and pushes state on those hooks, but no harness exercises them.
