# Protocols and data files

Wire-level reference for every interface the OMP Desktop host speaks: the Host⇄GUI WebSocket (JSON requests,
events, binary PTY frames), the Host⇄bridge named pipe (NDJSON), the host's data files, and the parts of OMP's
Collab local registry the host consumes. This is the only place message shapes are specified; other docs link here.
Behavior behind the messages (merging, toasts, unread, PTY lifecycle) lives in [host.md](host.md); bridge-side
semantics (which OMP API each method drives) live in [bridge.md](bridge.md).

**Source of truth**

| Interface | Code |
|---|---|
| WebSocket server, methods, errors, binary frames | `crates/omp-desktop-host/src/ws.rs` (`dispatch`, `Conn::request`, `Client`, `check_handshake`, `pty_frame`) |
| Event emission | `crates/omp-desktop-host/src/hub.rs` (`Hub::emit`, `recompute`, `bridge_event`, `activate`), `ws.rs` (`ui.quit`) |
| Wire types | `crates/omp-desktop-host/src/sessions.rs` (`LiveSession`), `ptys.rs` (`PtyInfo`), `restore.rs` (`RestoreReport`, `RestoreEntry`), `usage.rs` (`UsageAccounts`, `ProfileUsage`, `AccountUsage`, `UsageWindowValue`), `visibility.rs` (`Policy`, `catalog_result`), `crates/omp-history/src/lib.rs` (`PreviousSession`), `crates/omp-history/src/transcript.rs` (`Transcript`) |
| Bridge pipe (host side) | `crates/omp-desktop-host/src/bridge.rs` |
| Bridge pipe (bridge side) | `bridge/omp-desktop-bridge.ts` (`DesktopBridge`, `#state`, `#call`) |
| Data files | `crates/omp-desktop-host/src/main.rs` (`start`, `bind_relay`, `omp_overlay`), `settings.rs`, `unread.rs`, `restore.rs`, `secrets.rs`, `update_gate.rs`, `apply.rs` (`full-update.lock`) |
| PTY holder pipe (`v1`) | `crates/omp-pty-holder/src/{lib,protocol,security,server,client}.rs` |
| Local Collab relay | `crates/omp-relay` (behavior: [host.md#local-collab-relay](host.md#local-collab-relay)); host wiring `main.rs` `bind_relay`, `ws.rs` (`host.info`, `settings.set`) |
| Collab registry client | `crates/omp-registry/src/{metadata,client,registry,snapshot}.rs` |
| GUI client (consumer) | `app/src/host/client.ts`, `app/src/host/types.ts`, `app/src-tauri/src/host_bootstrap.rs` |
| Anonymous feedback (separate HTTPS service, not the Windows host) | `services/feedback/worker.mjs`, `scripts/feedback/queue.mjs` |

**Last verified against commit `c96b0a3`** (added `disableDefaultSnippets` GUI setting; anonymous feedback verified at `0c92825`; other sections as of `15b9955` or earlier).

```mermaid
flowchart LR
  GUI["GUI<br/>Tauri host_bootstrap.rs + webview client.ts"] -->|"WebSocket ws://127.0.0.1:port/v1<br/>JSON + binary PTY frames"| Host["omp-desktop-host"]
  Act["second host process<br/>--activate / --open / --quit"] -->|"same WebSocket<br/>client=activation"| Host
  Skill["desktop_models tool<br/>inside an omp session"] -->|"same WebSocket<br/>client=skill"| Host
  Bridge["omp-desktop-bridge.ts<br/>inside each omp TUI"] -->|"named pipe NDJSON<br/>HMAC mutual auth"| Host
  Host -->|"one-shot NDJSON per request<br/>snapshot / link"| Reg["omp Collab registry endpoints<br/>~/.omp/run/collab-hosts/*.json"]
  Omp["omp Collab host"] -->|"ws://127.0.0.1:47862/r/room?role=host"| Host
  GUI -->|"Collab guest ws://127.0.0.1:47862/r/room?role=guest"| Host
  Host -.->|"writes"| HJ[("host.json")]
  GUI -.->|"reads v, pid, port, token"| HJ
  Bridge -.->|"reads v, bridgePipe, bridgeSecret"| HJ
  Skill -.->|"reads v, port, token"| HJ
```

## Host-GUI WebSocket

### Connection and auth

- URL: `ws://127.0.0.1:<port>/v1?token=<token>`; `port` and `token` come from [`host.json`](#host-json). The host binds
  `127.0.0.1:0` (random port) and drops TCP peers that are not loopback.
- Handshake checks (`ws.rs` `check_handshake`), in order:

  | Check | Failure |
  |---|---|
  | Path is exactly `/v1` | HTTP 404 |
  | `token` query parameter equals the host token (constant-time compare) | HTTP 401 |
  | `Origin`, **if present**, is one of `http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`, `http://localhost:1420` (`ALLOWED_ORIGINS`), or `http://localhost:<OMP_DESKTOP_DEV_PORT>` when the host process has that variable set to a port number (`DEV_ORIGIN`, read once; for port 80 the browser form `http://localhost`, without `:80`) | HTTP 403 |

  A missing `Origin` is accepted (non-browser token holders such as the second host process).
- Query parameter `client=activation` marks a short-lived second host process (`activation.rs`). Such a connection is
  not counted as a GUI: it does not trigger the first history scan, does not make `Hub::activate` emit events instead
  of launching the GUI, and never receives `ui.quit`. It still receives broadcast events while open.
- Query parameter `client=skill` marks the bridge's `desktop_models` agent tool ([bridge.md](bridge.md)) connecting
  from inside an omp session. It is not a GUI (same as `client=activation`), receives **no** broadcast events, and its
  binary frames are ignored. It may call only `models.catalog`, `models.visibility.get` and
  `models.visibility.propose` (`ws.rs` `SKILL_METHODS`); any other method fails with `forbidden`. Any other or
  missing `client` value is a GUI.
- Who connects:
  - GUI: the Tauri command `host_endpoint` (`app/src-tauri/src/host_bootstrap.rs`) reads `host.json`, accepts it only
    if `v == 1`, `pid` is alive and `port` accepts a TCP connection, and launches `omp-desktop-host.exe --background`
    when not (never when `OMP_DESKTOP_HOST_FILE` is set, and never while the main window is hidden or minimized)
    ([gui.md](gui.md#host-bootstrap)). The webview then connects; reconnect/backoff: [gui.md](gui.md#host-client).
  - Second host process: `--activate`, `--open` (when a host already runs) and `--quit`; see
    [host.md](host.md#gui-activation).
  - The `desktop_models` tool of a host-launched omp session: reads `v`, `port` and `token` from the `host.json` named
    by its `OMP_DESKTOP_HOST_FILE` and connects with `client=skill`.

### Envelope

All text frames are JSON.

| Direction | Shape |
|---|---|
| GUI → host request | `{"t":"req","id":<any JSON>,"m":"<method>","p":{…}}` |
| host → GUI success | `{"t":"res","id":<echoed>,"ok":true,"r":<result>}` |
| host → GUI failure | `{"t":"res","id":<echoed>,"ok":false,"e":{"code":"<code>","message":"<text>"}}` |
| host → GUI event | `{"t":"evt","e":"<name>","p":{…}}` |

Rules (`ws.rs` `Conn::request`):

- `id` is echoed verbatim (`null` when absent). The GUI uses increasing integers.
- Text that is not JSON, or whose `t` is not `"req"`, is ignored without a response. A request without a string `m`
  gets `bad_request`. Missing `p` is treated as `null`.
- The host uses tungstenite's default **16 MiB per-frame** and **64 MiB per-message** limits, measured in UTF-8 bytes.
  Image-bearing subagent requests fit one frame; callers must not depend on browser fragmentation to exceed it.
- Ordering: `pty.attach`, `pty.detach` and `ui.viewing` are handled inline, in arrival order, on the connection task.
  Every other method runs on its own task, so their responses may arrive out of request order.
- A `client=skill` connection's request for a method outside its allowlist is answered `forbidden` before dispatch.
- Events are broadcast to every open connection through one `tokio::sync::broadcast` channel (capacity 1024 frames).
  A connection that falls behind loses the overflowed frames and is sent a fresh `sessions.changed` instead; other
  dropped events (`bridge.event`, `pty.list`, …) are not replayed.
- Connection close detaches all of that connection's PTY attachments and forgets its `ui.viewing` state.

### Errors

Error `code` values produced by the host itself:

| Code | Raised by |
|---|---|
| `bad_request` | Missing/mistyped parameter (`<key> must be a string`, `… a non-negative integer`, `cols and rows go together`, `cols must be 1..65535`, …); `settings.set` with a non-object or a failed write; `history.transcript` `limit: 0`; invalid `session.imageBlob` hash; request without `m` |
| `unknown_method` | Method name not in the table below |
| `not_found` | Unknown live session (`session.link`, `session.imageBlob`, `bridge.call`, `models.*`); non-live row (`session.imageBlob`); session not (or no longer) in the registry (`session.link`); unknown or closed PTY (`pty.attach`, `pty.resize`, `pty.kill`); unknown, exited or non-omp PTY (`pty.moveToTerminal`); missing journal file (`history.transcript`); unknown model visibility proposal (`models.visibility.approve`, `models.visibility.dismiss`) |
| `no_bridge` | `bridge.call`, `session.imageBlob` or `models.catalog`/`preview`/`propose` on a row without a connected bridge, or the bridge vanished before the request was sent; `session.imageBlob` without a matching authenticated bridge's absolute agent directory |
| `forbidden` | A `client=skill` connection calling a method outside its allowlist; `models.visibility.approve` from a non-GUI connection |
| `invalid_policy` | `models.visibility.preview`/`propose`: the [VisibilityPolicy](#visibilitypolicy) is malformed or ambiguous, adds an override for a model not in the session's catalog, or (propose only) equals the approved policy |
| `catalog_unavailable` | `models.*`: the session's bridge `model.list` result has no `models` array or a row without `provider`/`id` |
| `stale_proposal` | `models.visibility.approve`: the approved policy changed after the proposal was made; the proposal is discarded |
| `too_many_proposals` | `models.visibility.propose` while 16 proposals are pending |
| `bridge_closed` | Bridge disconnected while a `bridge.call` was pending |
| `timeout` | Bridge did not answer within the host deadline (see [`bridge.call`](#bridge-call)) |
| `bridge_error` | Bridge answered `ok:false` without an error code |
| `spawn_failed` | `pty.spawnOmp` / `pty.spawnShell` validation or process start failure; `pty.moveToTerminal` relaunch preflight failure before stopping the original process (message has the cause); [`usage.accounts`](#usage-accounts) without an omp executable |
| `busy` | Another [`pty.moveToTerminal`](#pty-movetoterminal) is already moving this PTY |
| `no_journal` | [`pty.moveToTerminal`](#pty-movetoterminal) could not resolve an on-disk journal; the original process is left running |
| `stop_failed` | [`pty.moveToTerminal`](#pty-movetoterminal) could not confirm the original PTY's exit; nothing is launched |
| `launch_failed` | [`pty.moveToTerminal`](#pty-movetoterminal) stopped the original process, but could not launch its replacement |
| `transcript_failed` | `history.transcript` failure other than a missing file (bad path, not a journal, outside known stores, no header) |
| `stale_generation`, `access_unavailable`, `unreachable`, other registry codes | `session.link` (see [Collab usage](#collab-usage)) |
| `internal` | Serialization or task-join failure; `models.visibility.approve` could not write settings.json (the proposal stays pending) |

`bridge.call` additionally passes the bridge's own error codes through unchanged (see [Bridge methods](#bridge-methods)),
as do `models.catalog`, `models.visibility.preview` and `models.visibility.propose` for their `model.list` call.

### Methods

| Method | Params | Result |
|---|---|---|
| [`sessions.list`](#sessions-list) | – | `{live: LiveSession[]}` |
| [`session.link`](#session-link) | `{instanceId, access?}` | `{url, access, generation}` |
| [`session.imageBlob`](#session-imageblob) | `{instanceId, hash}` | `{status: "resolved", data}` or `{status: "missing"}` or `{status: "too_large", size}` |
| [`bridge.call`](#bridge-call) | `{instanceId, method, params?}` | bridge `result` |
| [`pty.spawnOmp`](#pty-spawnomp) | `{cwd, profile?, resume?, cols?, rows?}` | `{ptyId}`, or `{ptyId: null, pid, external: true}` during a Full update |
| [`pty.spawnShell`](#pty-spawnshell) | `{cwd, cols?, rows?}` | `{ptyId}` |
| [`pty.list`](#pty-list) | – | `PtyInfo[]` |
| [`pty.attach`](#pty-attach) | `{ptyId, cols?, rows?}` | `null` (scrollback frames first) |
| [`pty.detach`](#pty-detach) | `{ptyId}` | `null` |
| [`pty.resize`](#pty-resize) | `{ptyId, cols, rows}` | `null` |
| [`pty.kill`](#pty-kill) | `{ptyId}` | `null` |
| [`pty.moveToTerminal`](#pty-movetoterminal) | `{ptyId}` | `{pid, resumed: "resume"\|"restore"}` |
| [`history.list`](#history-list) | `{query?, offset?, limit?}` | `{items: PreviousSession[], total}` |
| [`history.transcript`](#history-transcript) | `{path, before?, limit?}` | `Transcript` |
| [`settings.get`](#settings-get) | – | settings object |
| [`settings.set`](#settings-set) | `{settings}` | `null` |
| [`ui.viewing`](#ui-viewing) | `{instanceId, focused}` | `null` |
| [`host.info`](#host-info) | – | `{version, commit, dirty, pid, ompPath, bridgePath, shellPath, dataDir}` |
| [`host.activate`](#host-activate) (internal) | `{instanceId?}` | `null` |
| [`host.quit`](#host-quit) (internal) | `{restore?, idle?}` | `null` or `{restore: RestoreAck}` |
| [`host.restore`](#host-restore) | – | `RestoreReport \| null` |
| [`broker.status`](#broker-status) | – | `BrokerStatus` |
| [`usage.accounts`](#usage-accounts) | `{force?}` | `UsageAccountsResult` |
| [`models.catalog`](#models-catalog) | `{instanceId}` or `{pid, sessionId?}` | `CatalogResult` |
| [`models.visibility.get`](#models-visibility-get) | – | `{policy, proposals, policyError?}` |
| [`models.visibility.preview`](#models-visibility-preview) | `{instanceId \| pid, sessionId?, policy}` | `VisibilityPreview` |
| [`models.visibility.propose`](#models-visibility-propose) | `{instanceId \| pid, sessionId?, policy, summary?}` | `VisibilityProposal` |
| [`models.visibility.approve`](#models-visibility-approve) (GUI only) | `{proposalId}` | `{policy}` |
| [`models.visibility.dismiss`](#models-visibility-dismiss) | `{proposalId}` | `null` |

`cols`/`rows` everywhere: integers 1..65535; give both or neither (`null` counts as absent).

<a id="sessions-list"></a>
#### `sessions.list`

Returns the current merged live list `{live: LiveSession[]}` ([LiveSession](#livesession)), already filtered by
`--test-only-own` when the host runs with it.

<a id="session-link"></a>
#### `session.link`

Params `{instanceId: string, access?: "view"|"control"}`. Returns a Collab browser deep link for the row: `{url: string,
access: "view"|"control", generation: number}`. The host requests the link with `access` when given, else with the
row's **published** access level, and the current generation from the registry snapshot, so without `access` a
view-only published session yields a view link. `access` absent or `null` = published; any other value than `"view"` or
`"control"` is `bad_request`. Requesting `control` from a view-only session fails with omp's error code (e.g.
`access_unavailable`).

For a session hosted by the [local Collab relay](host.md#local-collab-relay) the link has the loopback form
`http://127.0.0.1:<port>/#ws://127.0.0.1:<port>/r/<roomId>.<secret>`; the phone form of the same room is
`https://my.omp.sh/#<roomId>.<secret>`, reachable while `localRelay.upstream` is on (the GUI derives it).

- `not_found`: the row is not listed by this host, or it has no registry entry (e.g. a `starting` row `pty:<n>`).
- Registry errors are passed through as codes: `stale_generation`, `access_unavailable`, `unreachable` (endpoint gone,
  timed out after 1.5 s, or malformed reply), or another host error code such as `snapshot_unavailable`.
- `url` is a capability (it embeds the room key and, for control links, the write token). Never log or persist it.

<a id="bridge-call"></a>
#### `bridge.call`

Params `{instanceId: string, method: string, params?: any}` (`params` defaults to `{}`). Forwards
`{"id","method","params"}` to the bridge joined to that row and returns the bridge's `result` verbatim (`null` when
absent). Host deadlines (`ws.rs` `bridge_timeout`): `compact` 300 s, `prompt` and `command.run` 60 s, everything else
30 s. Errors: `bad_request`, `not_found`, `no_bridge`, `bridge_closed`, `timeout`, `bridge_error`, or the bridge's
code. Method list and shapes: [Bridge methods](#bridge-methods).

The GUI's `bridgeCall` (`app/src/host/index.ts`) sends `bridge.call` with no client-side deadline (`timeoutMs: 0`), so
these host deadlines are the only ones and an overrun reaches the GUI as the host's `timeout`. A lost WebSocket
connection rejects the pending call in the client with `disconnected`.

<a id="session-imageblob"></a>
#### `session.imageBlob`

Params `{instanceId: string, hash: string}`. `hash` must be exactly 64 lowercase hexadecimal characters, without
the `blob:sha256:` prefix. No caller path, profile or agent directory supplies filesystem authority: the host
requires a live row, its still-connected authenticated bridge with the same process/session identity, and that
bridge's absolute `agentDir`. It reads only `<agentDir>/blobs/<hash>`; canonical targets outside that blob directory
and non-files are unavailable. This is a read operation, available to view-only sessions as well as control sessions;
the existing `client=skill` allowlist does not include it.

Result: `{status: "resolved", data: string}` with plain standard base64, `{status: "missing"}` for absent/unreadable/
out-of-store/non-file targets, or `{status: "too_large", size: number}` for a blob above **8,388,608 raw bytes**.
The host reuses the saved-transcript resolver with that same per-image bound; file reads and encoding run off Tokio
on a blocking worker, and a growing file is read only up to the bound plus one byte. Successful base64 is at most
**11,184,812 characters**, so the image result with its small status/envelope overhead is below 16 MiB. Errors:
`bad_request`, `not_found`, `no_bridge`, `internal`. Missing/oversized blobs are explicit statuses, not raw blob
references passed off as base64.

Agent transcript hydration keeps the existing Collab raw-JSONL cursor/polling contract. Before rendering fresh
entries, the GUI resolves `type: "image"` blob blocks recursively (including user/custom and tool-result content),
leaving inline base64 untouched. Each opened owner serializes lookups, deduplicates hashes across polls, and retains
at most **48 MiB of unique decoded image data** and **256 attempted hash lookups**; budget-exhausted references remain
explicit unavailable blocks. The transient in-flight response is separately bounded by the single-image limit.
The GUI clears unresolved `data` to `""` and records `blob: {hash, status}` (`missing`, `too_large` with `size`,
`invalid`, `unavailable`, or `budget_exceeded`); it never embeds `blob:sha256:` in a base64 data URL. Old agent/client/
session-generation/access owners cannot publish late completions. Failed lookups are not repeatedly retried by
polling; reopening the conversation starts a fresh hydration owner.

<a id="pty-spawnomp"></a>
#### `pty.spawnOmp`

Params:

| Field | Type | Rule |
|---|---|---|
| `cwd` | string | Absolute, existing directory |
| `profile` | string? | Default `"default"` (also for `""`); must be `default` or `[a-z0-9][a-z0-9._-]{0,63}` not ending in `.` |
| `resume` | string? | Session file path or id passed to `omp --resume`; must be non-empty after trimming. Non-string values are ignored (a new session starts) |
| `cols`, `rows` | int? | Initial size (default 120×32) |

Returns `{ptyId}`. Starts `omp launch …` in a host-owned ConPTY ([host.md](host.md#spawning-omp)). The new process
first appears as a `starting` row with `instanceId "pty:<ptyId>"`, then as its registry row. Errors: `bad_request`
(parameter types), `spawn_failed` (invalid profile, bad cwd, `omp executable not found`, empty resume, test-host
resume outside its test dirs, a launcher argument that cannot be passed to a `.cmd`/`.bat`, process start failure).
When the profile uses an auth broker, the host first checks it and may start its scheduled task, so the reply can take
up to about 20 s when the broker is down; the launch then proceeds and [`broker.warning`](#event-broker-warning) is
emitted ([host.md](host.md#auth-broker)). Profiles without a broker are not delayed.

While a Full update holds [`full-update.lock`](#full-update-lock), the same launch runs in a new console window outside
the host instead ([host.md](host.md#full-update-gate)) and the result is `{ptyId: null, pid: number, external: true}`:
`pid` is the launched program's process id (the launcher's for a `.cmd`/`.bat`/`.ps1` omp), no PTY and no `starting`
row exist, and the session is listed once omp registers. `cols`/`rows` are ignored. Errors are the same
(`spawn_failed` also for a failed console launch).

<a id="pty-spawnshell"></a>
#### `pty.spawnShell`

Params `{cwd: string, cols?, rows?}`. Starts the shell from the `terminalShell` [setting](#settings-json) (default
PowerShell; `-NoLogo` only for `pwsh`/`powershell`) in a host-owned ConPTY with 1 MiB scrollback. Returns `{ptyId}`.
Errors: `bad_request`, `spawn_failed` (including `terminalShell setting "<value>" is not an existing file or a program
on PATH` and `no PowerShell found`).

<a id="pty-list"></a>
#### `pty.list`

Returns a **bare array** `PtyInfo[]` ([PtyInfo](#ptyinfo)). Note the [`pty.list` event](#event-pty-list) wraps the
same array as `{ptys}`.

<a id="pty-attach"></a>
#### `pty.attach`

Params `{ptyId, cols?, rows?}`. Sequence on the connection (`ws.rs` `Conn::attach`):

1. `not_found` if the PTY is unknown (exited PTYs stay known for 5 min unless killed).
2. If a size is given, resize first (errors ignored, e.g. on an exited PTY).
3. An existing attachment of the same PTY on this connection is replaced.
4. Subscribe: the retained scrollback is queued as [binary output frames](#binary-pty-frames) (≤256 KiB payload each),
   **before** the `res` frame; live output follows with no gap or overlap.
5. While at least one attachment exists across all connections the host stops answering terminal queries itself; the
   attached emulator must answer them ([host.md](host.md#headless-query-answering)).

For an exited PTY the scrollback is replayed and forwarding ends. If this connection's live stream falls behind
(1024 queued chunks), the host sends `ESC c` (terminal reset) followed by a fresh scrollback snapshot.

<a id="pty-detach"></a>
#### `pty.detach`

Params `{ptyId}`. Stops this connection's forwarding for that PTY. No error if it was not attached.

<a id="pty-resize"></a>
#### `pty.resize`

Params `{ptyId, cols, rows}` (both required). `not_found` for an unknown PTY or one whose console is already closed.

<a id="pty-kill"></a>
#### `pty.kill`

Params `{ptyId}`. Terminates the process tree (job object, exit code 1). The PTY is forgotten as soon as its exit is
published ([`pty.exit`](#event-pty-exit), then [`pty.list`](#event-pty-list)); an already-exited PTY is forgotten
immediately. `not_found` for an unknown PTY.

<a id="pty-movetoterminal"></a>
#### `pty.moveToTerminal`

Params `{ptyId: int}`: a non-negative 32-bit id of a running host-owned **omp** PTY, not a shell or an exited PTY.
Returns `{pid: number, resumed: "resume"|"restore"}` after creating a standalone process in a new console window:

- `pid` is the new omp process id, not a PTY id. Success confirms process creation, not bridge reconnection.
- `resumed: "resume"` means the journal was opened with `--resume`; `"restore"` means `--restore`, continuing the
  interrupted turn. The live row's `busy` state selects restore versus resume (unknown means idle); a shutdown
  reply does not change that choice.

Stop/launch ordering (`hub.rs` `Hub::move_to_terminal`):

1. Resolve an on-disk journal and build/validate the relaunch command **before** requesting shutdown or killing the
   original process. Missing journals and preflight failures leave it running.
2. A busy session's process tree is killed directly, without calling the bridge: graceful shutdown would abort the
   turn and mark a normal journal exit, preventing `--restore` from continuing it. For an idle session with a
   connected bridge, request [`session.shutdown`](#bridge-methods) with a 5 s reply deadline, then allow up to 15 s
   for the PTY to exit after a successful reply. Without a bridge, on a failed call or after that grace expires, kill
   the process tree. Apply the normal [`pty.kill`](#pty-kill) cleanup even after a graceful exit, so the old PTY emits
   [`pty.exit`](#event-pty-exit) and leaves [`pty.list`](#event-pty-list).
3. If exit was not already confirmed, wait up to 5 s after the kill attempt. **Never launch the replacement without
   confirming the old PTY's exit.** A stop failure does not launch anything.
4. Launch the new console process outside the host's PTY jobs. A launch failure leaves the old process stopped, but
   its journal can still be resumed from Previous sessions. The replacement survives host exit; when its bridge and
   registry reconnect, it appears as a terminal-started session (`ptyId: null`).

Errors:

| Code | Meaning |
|---|---|
| `bad_request` | Missing, mistyped or out-of-range `ptyId` |
| `busy` | A move of this PTY is already in progress; unrelated to whether its turn is busy |
| `not_found` | Unknown, exited or non-omp PTY, or its exit watch is no longer available |
| `no_journal` | No on-disk journal could be resolved; nothing is stopped |
| `spawn_failed` | Relaunch preflight failed (e.g. missing omp executable, invalid cwd/profile or a journal outside a test host's allowed dirs); nothing is stopped |
| `stop_failed` | The old PTY did not report exit within the shutdown/kill grace periods; nothing is launched |
| `launch_failed` | Process creation failed after the old process stopped; resume its journal from Previous sessions |

<a id="history-list"></a>
#### `history.list`

Params `{query?: string, offset?: int, limit?: int}`: `query` is trimmed, empty means no filter, matched as a
case-insensitive substring of title or cwd; `offset` defaults to 0; `limit` defaults to 50 and is clamped to
1..500. Non-integer values fall back to the defaults. Returns `{items: PreviousSession[], total}`
([PreviousSession](#previoussession)), newest first, `total` = number of matches. Sessions whose `sessionId` is live
(any listed row, plus every registry row even when `--test-only-own` hides it) are excluded. The index is rescanned
when the last scan is ≥2 s old ([host.md](host.md#history-index)).

<a id="history-transcript"></a>
#### `history.transcript`

Params `{path: string, before?: int|null, limit?: int|null}`. Without `before`/`limit` the whole active branch is
returned; with either, the window is `limit` entries (default unbounded, must be ≥1) ending just before branch
position `before` (default: after the leaf). Returns a [Transcript](#transcript).

`path` must be a `*.jsonl` file directly inside a bucket directory of a known session store
(`<store>/sessions/<bucket>/<file>.jsonl`) and must not contain `..`. Errors: `not_found` when the file does not
exist (deleted, or omp exited before writing it); `transcript_failed` for every other read/validation failure.

<a id="settings-get"></a>
#### `settings.get`

Returns the cached [settings object](#settings-json) (`{}` when the file is missing, malformed or not an object).

<a id="settings-set"></a>
#### `settings.set`

Params `{settings: object}`. Replaces the whole file (pretty-printed, atomic write) and the host's cached copy, except
the host-owned `modelVisibility` key: the stored value is kept and an incoming one is ignored (absent stays absent), so
a save made from a stale settings copy can neither roll back nor bypass an approved
[model visibility](#models-visibility-approve) policy; `settings.set` therefore never emits
[`models.visibility.changed`](#event-models-visibility-changed). `bad_request` when `settings` is missing or not an
object, or the write fails. Afterwards the broker poller wakes and a running local relay applies `localRelay.upstream`
at once (`set_upstream_enabled`); `localRelay.enabled` needs a host restart. Concurrent calls are serialized (save plus
live effects, and with `models.visibility.approve`), so the relay's `upstreamEnabled` always matches the last saved
settings.

<a id="ui-viewing"></a>
#### `ui.viewing`

Params `{instanceId: string|null, focused: boolean}` (`instanceId` absent = `null`). Declares what this connection
shows: the selected live session and whether the window is focused and visible. Per connection; replaced by each
call; dropped when the connection closes. A session that becomes viewed loses its unread mark
([host.md](host.md#unread)). The GUI re-sends its last value after every reconnect.

<a id="host-info"></a>
#### `host.info`

Returns `{version: string, commit: string|null, dirty: boolean|null, pid: number, ompPath: string|null,
bridgePath: string|null, shellPath: string|null, dataDir: string, guiConnects: number, localRelay: RelayStatus|null,
holderProtocol: number|null, holderPid: number|null}`. `holderProtocol` is `1` when backed by `omp-pty-holder-v1.exe`
(`null` when running in-process); `holderPid` is the holder daemon's PID (`null` when in-process). `version` is the
crate version (`CARGO_PKG_VERSION`); `commit` is the
files at build time (`null` when unknown). Older hosts omit the stamp fields. Build-stamp sources and caveats:
[host.md#build-stamp](host.md#build-stamp). `ompPath`/`bridgePath` are the currently resolved paths (`null` when not found);
`ompPath` may be a launcher script (`.cmd`/`.bat`/`.ps1`). `shellPath` is the absolute path of the shell the next
`pty.spawnShell` starts, resolved at request time from the current settings (so it follows `settings.set`
immediately); `null` when `terminalShell` does not resolve or no PowerShell is found. Older hosts omit `shellPath`.
`guiConnects` is the number of GUI WebSocket connections the host accepted since it started (monotonic; connections
with `client=activation` are not counted). The [applier](host.md#apply-update) compares it before and after starting a
new GUI to see that GUI's frontend connect. Older hosts omit it.
`localRelay` is the [local Collab relay](host.md#local-collab-relay)'s live status, `null` when the host runs without it
(`localRelay.enabled: false`, or port 47862 stayed taken); older hosts omit it:

| Field | Type | Meaning |
|---|---|---|
| `port` | number | Relay port on `127.0.0.1` (real host 47862; test host ephemeral) |
| `upstreamEnabled` | boolean | Current `localRelay.upstream` (phone access via `my.omp.sh`) |
| `upstreamOrigin` | string | Upstream relay, `wss://my.omp.sh` |
| `rooms` | number | Local rooms (omp sessions hosted on the relay) |
| `upstreamConnected` | number | Rooms whose upstream `role=host` connection is open and confirmed: it stayed open 1 s without a close (a fresh connection that `my.omp.sh` may still refuse, e.g. with 4009, is not counted) |

<a id="host-activate"></a>
#### `host.activate` (internal)

Params `{instanceId?: string|null}`. Used by a second host process (toast click, `--open`). The id is resolved against
the live list first: a listed id stays, a `pty:<ptyId>` starting id becomes the row that replaced it (same `ptyId`),
and an id no longer listed (the session ended) is dropped. If a GUI is connected the host emits
[`ui.openSession`](#event-ui-opensession) (with an id) or [`ui.show`](#event-ui-show) (without); otherwise it launches
the GUI executable (with `--open-session <id>` only when an id remains). Returns `null`.

<a id="host-quit"></a>
#### `host.quit` (internal)

Params `{detach?: boolean, restore?: boolean, idle?: {waitedMs: number, timedOut: boolean}|null}`. `idle` is optional
diagnostic information supplied by the quit client's idle wait, not a request for the server to wait. Missing, null or
malformed `idle` is stored as `null`.

- With `detach: true` on a host backed by `omp-pty-holder-v1` (`holderProtocol === 1`), disconnects from the holder
  without killing PTYs or writing a restore manifest, sends `ui.quit` to connected GUIs, exits, and returns
  `{detached: true}`.
- Without `restore: true` (and not detached), returns `null`, shuts down the holder (killing all PTYs), and saves nothing, like tray Quit.
- With `restore: true` (when not detached), captures running host-owned PTYs and the selected GUI instance before shutdown, then writes
  the [restore manifest](#restore-manifest) on the blocking pool. Returns `{restore: RestoreAck}`:

  | Field | Type | Meaning |
  |---|---|---|
  | `saved` | boolean | Manifest and scrollback successfully written. `false`: nothing was saved **and the host did not quit** |
  | `omp` | number | Captured omp count on success; `0` on failure (not a count of resumable journals) |
  | `shells` | number | Captured shell count on success; `0` on failure |
  | `error` | string or null | Save error, or `null` on success |

Without `restore`, or after a successful save (`saved: true`), connected GUIs receive [`ui.quit`](#event-ui-quit),
host-owned PTYs are killed, and the host exits after replying. **A failed save does not shut down:** the reply is still
`ok: true` with `{restore: {saved: false, omp: 0, shells: 0, error: "<message>"}}`, the partial `restore\` directory is
removed (no manifest is ever committed), no `ui.quit` is sent, and the host keeps running with its PTYs untouched.
The caller may retry or send a plain `host.quit`. A pre-feature host ignores these params and returns `null` (and
quits); the new CLI reports that restore was unsupported. Idle-wait policy and CLI exit codes:
[host.md#cli-flags](host.md#cli-flags).

<a id="host-restore"></a>
#### `host.restore`

No params. Waits for this host run's startup restore to finish, then returns `RestoreReport` or `null` when no valid
manifest was consumed. The report stays in memory for the host's lifetime, so repeated calls return the same report.
An older host returns `unknown_method`. No restore event is added; `LiveSession`, `PtyInfo` and existing events are
unchanged. The task forces a session/PTY recompute before releasing waiters; resumed omp may still be `starting`.
There is no server-side reply deadline; the GUI uses 10 s (see [GUI restore gate](gui.md#upgrade-restore)).

`RestoreReport`:

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Manifest id; GUI deduplication key |
| `savedAt` | number | Save time, epoch ms |
| `restoredAt` | number | Restore task completion time, epoch ms |
| `firstPtyId` | number | New-run id floor: max of `1`, manifest `nextPtyId`, and every saved `ptyId + 1` (saturating u32 arithmetic). Old, unmapped ids below it must be dropped |
| `selected` | string or null | Old live `instanceId` selected at quit |
| `entries` | `RestoreEntry[]` | One result per saved PTY, in manifest order (shells are spawned first) |

`RestoreEntry` (all fields serialized, irrelevant fields are null/false):

| Field | Type | Meaning |
|---|---|---|
| `kind` | `"omp"` or `"shell"` | Saved PTY kind |
| `oldPtyId` | number | Id in the saving host |
| `oldInstanceId` | string or null | omp instance at save (possibly `pty:<oldPtyId>`); null for shells |
| `sessionId` | string or null | Saved omp session id |
| `sessionFile` | string or null | Resolved journal for resume/skip/failure; saved path for `alreadyLive`; null for `no_journal` and shells |
| `profile` | string or null | Saved omp profile; null for shells |
| `title` | string or null | Saved omp title; null for shells |
| `wasBusy` | boolean | Saved omp `busy || inputRequired`; false for shells |
| `outcome` | string | `resumed`, `reopened`, `alreadyLive`, `skipped`, or `failed` (no `fresh` outcome) |
| `newPtyId` | number or null | New id for `resumed`/`reopened`; otherwise null |
| `instanceId` | string or null | Existing live instance for `alreadyLive`; otherwise null |
| `reason` | string or null | Explanation below; null on ordinary success or `alreadyLive` |

Reasons: `no_journal` (skipped; no replacement is created), `duplicate_journal` (skipped), `cwd_missing` (omp
skipped, or shell failed when the home fallback also fails), `omp_not_found` (failed), `spawn_failed: <error>`
(failed), or `cwd_fallback_home` (shell reopened in the home directory). Runtime policy:
[host.md#upgrade-restore](host.md#upgrade-restore).

<a id="broker-status"></a>
#### `broker.status`

Returns the host's last [BrokerStatus](#brokerstatus) (the same object the [`broker.status` event](#event-broker-status)
carries). Before the first probe `reachable` and `checkedAt` are `null`. The GUI calls it on every connection; hosts
that predate it answer `unknown_method`. Behavior: [host.md](host.md#auth-broker).

<a id="usage-accounts"></a>
#### `usage.accounts`

The 5-hour and 7-day usage windows and the balances of every account of every omp profile, read live: the host runs
`omp --profile <p> usage --json --no-extensions` once per profile, all concurrently, and normalizes the output
(behavior, timeout and environment: [host.md](host.md#usage-limits)). Params: optional `{ force?: boolean }` (default
`false`); when `force` is `true`, each profile first runs `omp --profile <p> usage invalidate --no-extensions`
(best-effort) to bypass omp's 5-minute usage cache. Fails only when no omp executable is found (`spawn_failed`, message
`omp executable not found`); hosts that predate it answer `unknown_method`.
```ts
type UsageAccountsResult = {
  generatedAt: number;        // host epoch ms when every profile finished
  profiles: ProfileUsage[];   // "default" first, then named profiles sorted (the host's profile list)
};
type ProfileUsage = {
  profile: string;
  error: string | null;       // see below; accounts is [] when set
  accounts: AccountUsage[];   // [] also when the profile has no credentials
};
type AccountUsage = {
  provider: string;           // omp provider id
  label: string | null;       // first non-blank of email, accountId, orgName, orgId
  email: string | null;       // non-blank email; null when absent
  accountId: string | null;   // non-blank accountId (Codex: may be a workspace id shared by several users); null when absent
  credential: string | null;  // "<store>#<omp credential id>", see below; null when omp reports no id
  fetchedAt: number | null;   // ms; omp's fetch time of the report (may be a stale last-good, up to 24 h old)
  disabled: string | null;    // disabled credential's cause; null when active
  fiveHour: UsageWindowValue | null;
  sevenDay: UsageWindowValue | null;
  balances: UsageBalance[];   // account-wide prepaid balances, see below; [] when none
};
type UsageWindowValue = {
  usedPercent: number;        // usedFraction × 100, else (1 − remainingFraction) × 100; unrounded
  resetsAt: number | null;    // ms
};
type UsageBalance = {
  label: string;              // the limit's label, else its id
  remaining: number;          // amount.remaining
  unit: string | null;        // amount.unit as omp reports it (e.g. "usd", "credits")
};
```

`error` is the first non-empty stderr line of a non-zero exit (else `exit code N`), `omp failed to start: …`,
`omp usage timed out after 45 s`, a launcher error (`cmd.exe`/PowerShell not found), or
`omp usage output is not JSON: …` / `omp usage output is not a JSON object`.

Accounts per profile: one per omp `reports[]` entry (label, `email` and `accountId` from `metadata`), then one per
`accountsWithoutUsage[]` entry (`fetchedAt` and both windows `null`), then one per `disabledCredentials[]` entry
(`disabled` = `cause`); for both of those, label, `email` and `accountId` come from the entry's own fields. Entries
without a `provider` are dropped. Sorted by `provider`, then `label` (`null` last); ties keep that order. The same
account in two profiles appears once in each; `email` / `accountId` / `credential` let a client recognize it.

`credential` is `<store>#<id>`, `<id>` being the omp credential id (a report's `metadata.credentialId`, an entry's
`credentialId`, else `id`). `<store>` names the credential store the profile reads: `broker:<url>` (trimmed, no trailing
`/`, lowercased) for a profile using an auth broker, else `profile:<name>`. The profile the broker serves from (no
broker URL of its own, an `auth-broker.token` in its profile dir) also gets `broker:<url>`, but only when it is the only
such profile and every brokered profile uses the same URL. So an API key with no email or account id (e.g. Venice)
that several profiles read through one broker has the same `credential` in each.

Window selection per report: only account-wide limits count (no `scope.tier`, no `scope.modelId`), so Anthropic's
per-model weekly meters (`anthropic:7d:opus`, …), its `anthropic:extra` meter and Codex's per-model meters are ignored.
A limit is `fiveHour` when `window.id` (else `scope.windowId`) is `5h`, `sevenDay` when it is `7d`; otherwise by
`window.durationMs` within ±60 000 ms of 5 h or 7 d (Codex's `primary`/`secondary`). Limits with neither
`usedFraction` nor `remainingFraction` are skipped. When several limits fall in one class, the highest `usedPercent`
wins. Providers without such windows (e.g. GitHub Copilot's `monthly` quota) get `null` for both.

Balances per report: every account-wide limit whose `amount` has a numeric `remaining` and no `limit`, `usedFraction` or
`remainingFraction` (Venice's `venice:usd` and `venice:diem-credits:epoch`), in report order. Such limits never count
as windows.


<a id="skills-classify"></a>
#### `skills.classify`

Classifies loaded skills into short category headers and 1-line quick facts using a persistent per-skill / per-repo
cache (`skill-groups.json` next to `host.json`). Returns immediately with cached LLM entries plus instant
deterministic local fallback for any uncached skill; when uncached skills exist (or `force: true`), spawns a
background one-shot `omp --profile <profile> -p --no-session --no-extensions --no-skills --thinking off` run using
`settings.skillGroupingModel`, else `smol` → session model → profile default. When the background run finishes, the
host persists `skill-groups.json` atomically and broadcasts `skills.groups.changed` (`{ scope, llmAvailable, error }`).

```ts
// Request params:
{
  profile?: string;
  cwd?: string;          // resolved to nearest `.git` root (else normalized cwd, else "global")
  model?: string;        // fallback "<provider>/<id>" from active bridged session
  force?: boolean;       // true re-classifies all provided skills from scratch
  skills: Array<{ name: string; description?: string | null; path?: string | null }>;
}
// Result:
{
  scope: string;
  entries: Record<string, { category: string; quickFact: string; source: "llm" | "local" }>;
  categories: string[];
  pending: boolean;
  llmAvailable: boolean;
}
```
<a id="models-catalog"></a>
#### `models.catalog`

Params: the session, as `{instanceId: string}`, or `{pid: number, sessionId?: string}` (the live row whose omp process
is `pid`, narrowed by `sessionId`; the `desktop_models` tool passes its own process). `bad_request` when neither is
given or several rows match `pid` without `sessionId`; `not_found` when no live row matches; `no_bridge` without a
bridge. The host calls that session's bridge [`model.list`](#bridge-methods) (omp's cached catalog: no discovery, no
provider call; 30 s deadline) and returns [`CatalogResult`](#visibility-types) for the approved policy. Behavior:
[host.md](host.md#model-visibility).

<a id="models-visibility-get"></a>
#### `models.visibility.get`

No params. Returns [`VisibilityState`](#visibility-types): the approved policy and the pending proposals (oldest
first). Pending proposals live in host memory only: a host restart drops them.

<a id="models-visibility-preview"></a>
#### `models.visibility.preview`

Params: the session as for `models.catalog`, plus `policy:` [VisibilityPolicy](#visibilitypolicy). Read-only: returns
[`VisibilityPreview`](#visibility-types) (`hidden`/`uncertain` decided by the proposed policy, `basePolicy` = the
approved one), creates nothing. `invalid_policy` when `policy` does not validate (checked before the catalog is read) or
adds an override for a provider/id pair that is neither in this session's `model.list` nor already in the approved
policy (approved overrides for models of other profiles may be kept, changed or dropped).

<a id="models-visibility-propose"></a>
#### `models.visibility.propose`

Params as for `models.visibility.preview`, plus `summary?: string` (trimmed, at most 500 characters kept; blank or
absent: a generated description of the rule and override changes). Same validation, plus `invalid_policy` when the
policy equals the approved one. Stores the preview as a frozen in-memory proposal and returns it as
[`VisibilityProposal`](#visibility-types) (`id` `vp-<16 hex>`, `createdAt` epoch ms, `origin` `"skill"` for a
`client=skill` connection, else `"gui"`); settings are not touched. Emits
[`models.visibility.changed`](#event-models-visibility-changed); a skill proposal also activates the GUI like
[`host.activate`](#host-activate) without an id: [`ui.show`](#event-ui-show) to a connected GUI, else a GUI launch
([host.md](host.md#gui-activation); a test host launches only its own `guiPath`). `too_many_proposals` while 16 are
pending.

<a id="models-visibility-approve"></a>
#### `models.visibility.approve`

Params `{proposalId: string}`. GUI connections only (`forbidden` otherwise). Under the settings commit lock: when the
approved policy still equals the proposal's `basePolicy`, writes exactly the proposal's `policy` as settings.json
`modelVisibility` (every other key unchanged), removes the proposal and returns `{policy}` (the written policy). When
it differs, the proposal is removed unapplied and the call fails with `stale_proposal`. `not_found` for an unknown
(already approved, dismissed, discarded, or pre-restart) id; `internal` when the write fails (the proposal stays).
Emits [`models.visibility.changed`](#event-models-visibility-changed) after a write or a discard. Never changes omp
session, role or Task model configuration.

<a id="models-visibility-dismiss"></a>
#### `models.visibility.dismiss`

Params `{proposalId: string}`. Removes a pending proposal without any write; `not_found` for an unknown id. Runs
under the same lock as `models.visibility.approve`: of an approval and a dismissal of one proposal exactly one
succeeds, the other gets `not_found`. Emits [`models.visibility.changed`](#event-models-visibility-changed).

### Events

| Event | Payload | When |
|---|---|---|
| [`sessions.changed`](#event-sessions-changed) | `{live: LiveSession[]}` | Merged live list changed |
| [`pty.list`](#event-pty-list) | `{ptys: PtyInfo[]}` | PTY inventory changed |
| [`pty.exit`](#event-pty-exit) | `{ptyId, code: number\|null}` | A host-owned PTY's child exited |
| [`bridge.state`](#event-bridge-state) | `{instanceId, state: BridgeState}` | Bridge authenticated or pushed state |
| [`bridge.event`](#event-bridge-event) | `{instanceId, event: {name, …}}` | Bridge event routed to a row |
| [`ui.openSession`](#event-ui-opensession) | `{instanceId}` | Activation with a session while a GUI is connected |
| [`ui.show`](#event-ui-show) | `{}` | Activation without a session, or a `client=skill` visibility proposal, while a GUI is connected |
| [`ui.quit`](#event-ui-quit) | `{}` | Host is quitting via tray Quit or `host.quit` |
| [`broker.status`](#event-broker-status) | `BrokerStatus` | Auth broker status changed (poll or pre-launch probe) |
| [`broker.warning`](#event-broker-warning) | `{profile, url, message}` | A launch's auth broker stayed down after the host tried to start it |
| [`handoff.status`](#event-handoff-status) | `{instanceId, pid, status: HandoffStatus}` | A bridge relayed a new usage-limit handoff status |
| [`models.visibility.changed`](#event-models-visibility-changed) | `VisibilityState` | A model visibility proposal was created, approved, discarded or dismissed |

<a id="event-sessions-changed"></a>
#### `sessions.changed`

Emitted after a recompute (≥40 ms after the triggering change: registry update, bridge connect/disconnect/state,
PTY spawn/exit, `ui.viewing` that cleared a mark, 60 s unread prune tick) **only** when the serialized list differs
from the last emitted one. Also re-sent to a connection that lagged. Starting rows are part of this list.

<a id="event-pty-list"></a>
#### `pty.list`

`{ptys: PtyInfo[]}`; checked on every recompute and emitted only when the serialized inventory changed (spawn, exit,
kill/forget, `instanceId` join).

<a id="event-pty-exit"></a>
#### `pty.exit`

`{ptyId: number, code: number|null}` once the child exited and its final output was published. `code` is `null` when
the exit code could not be read.

<a id="event-bridge-state"></a>
#### `bridge.state`

`{instanceId, state}` where `state` is the bridge's stored [BridgeState](#bridgestate). Emitted on authentication and
every `state` push, only when the bridge maps to a row (registry row by pid + sessionId, else a `starting` row by
PTY pid). The same state also appears in `LiveSession.bridge` on the next `sessions.changed`.

<a id="event-bridge-event"></a>
#### `bridge.event`

`{instanceId, event}` where `event` is the bridge `event` line without its `type` field, i.e. `{name, …fields}`
([Bridge events](#bridge-events)). Events that arrive before the bridge maps to a row are held (at most 16 per bridge,
only the latest per `name`) and emitted, with their toasts, after the next `sessions.changed` that joins the bridge to
a row.

<a id="event-ui-opensession"></a>
#### `ui.openSession`

`{instanceId}`: show the main window and open that live session (toast click). Broadcast to every connection.

<a id="event-ui-show"></a>
#### `ui.show`

`{}`: show/focus the main window (tray Open, `omp-desktop-host --open` against a running host, a
[`models.visibility.propose`](#models-visibility-propose) from a `client=skill` connection).

<a id="event-ui-quit"></a>
#### `ui.quit`

`{}`: sent to each GUI connection right before the host closes it, only when shutdown was requested by tray Quit or
`host.quit` (not Ctrl+C or a headless `quit` line). The GUI exits so it does not relaunch the host.

<a id="event-broker-status"></a>
#### `broker.status`

[BrokerStatus](#brokerstatus). Emitted only when it differs from the last one: after each poll (every 15 s while a GUI
is connected, at once when a GUI connects or after `settings.set`, so `checkedAt` changes each time) and after a
pre-launch probe of the watched URL. Broadcast to every connection.

<a id="event-broker-warning"></a>
#### `broker.warning`

`{profile: string, url: string, message: string}`: a `pty.spawnOmp`, restored omp session or `pty.moveToTerminal`
for `profile` uses the auth broker at `url`, which still did not answer `/v1/healthz` after the host tried to start
the `OMP Auth Broker` scheduled task, or could not try (task start failed, retried less than a minute ago, or not a
loopback URL). The launch went ahead anyway. `message` is a human sentence naming the cause. Broadcast to every
connection.

<a id="event-handoff-status"></a>
#### `handoff.status`

`{instanceId: string, pid: number, status: HandoffStatus}`: the bridge of process `pid` relayed a new
[HandoffStatus](#handoffstatus) (an identical repeat is not re-emitted). The host keeps the latest one per pid and
also puts it on that process's [LiveSession](#livesession) `handoff`, so a GUI that connects later sees it in
`sessions.list`/`sessions.changed`. A status relayed before the row is listed only reaches the row. Broadcast to every
connection.

<a id="event-models-visibility-changed"></a>
#### `models.visibility.changed`

[`VisibilityState`](#visibility-types), the same object [`models.visibility.get`](#models-visibility-get) returns, after a
proposal is created, approved (the policy changed), discarded as stale or dismissed. `settings.set` never changes the
policy and does not emit it. Snapshots are taken and sent in order, so the last one received is current; a GUI that
connects later calls `models.visibility.get`. Broadcast to every connection except `client=skill`.

### Binary PTY frames

```
byte 0      kind     1 = output (host → GUI), 2 = input (GUI → host)
bytes 1..4  ptyId    u32, big-endian
bytes 5..   payload  raw terminal bytes
```

- Output frames flow only for PTYs attached on that connection (scrollback replay, then live output).
- Input frames shorter than 5 bytes or with another kind are ignored. Input is written to the PTY regardless of
  whether this connection attached it; input to an unknown or exited PTY is dropped silently (debug log).

### Shared types

#### LiveSession

One row of the live list (`sessions.rs` `merge`). Registry rows come first, sorted by `startedAt`, `pid`,
`instanceId`; then one `starting` row per host-owned omp PTY whose pid is not yet registered, in `ptyId` order.

| Field | Type | Registry row | Starting row |
|---|---|---|---|
| `instanceId` | string | Registry instance id (`[a-z0-9-]{8,64}`) | `"pty:<ptyId>"` |
| `generation` | number | Room generation (≥1) | `0` |
| `pid` | number | omp process id | PTY `pid` ([PtyInfo](#ptyinfo)): the launcher's until omp is found |
| `sessionId` | string\|null | Registry session id | `null` |
| `name` | string\|null | Registry `sessionName`, else bridge `title` | Bridge `title` |
| `cwd` | string | Registry `cwd` | PTY cwd |
| `model` | `{provider, id}`\|null | Bridge model, else registry model | Bridge model |
| `startedAt` | number | Registry `startedAt` (epoch ms) | PTY start (epoch ms) |
| `participants` | number | Registry participant count | `0` |
| `relayConnected` | boolean | Registry | `false` |
| `busy` | boolean\|null | Bridge `busy`, else registry `busy` (`null` = unknown, not idle) | Bridge `busy` |
| `inputRequired` | boolean | Registry (a host question waits for a writable guest) | `false` |
| `access` | `"view"\|"control"` | Registry published access | `"control"` |
| `profile` | string | Bridge `profile`, else the spawning PTY's profile, else `"default"` | PTY profile, else `"default"` |
| `bridge` | BridgeState\|null | Joined bridge's state | Bridge of that pid |
| `ptyId` | number\|null | Host PTY whose `pid` (omp's, once found) matches | The PTY |
| `status` | `"live"\|"starting"` | `"live"` | `"starting"` |
| `unread` | boolean | Unread mark of `sessionId` ([host.md](host.md#unread)) | `false` |
| `handoff` | HandoffStatus\|null | Latest [handoff status](#handoffstatus) of this `pid` (survives the handoff's session switch; dropped when the pid leaves the list) | Same |

Bridge join: registry row ⇐ the most recently authenticated bridge with the same `pid` **and** `sessionId`; starting
row ⇐ the most recently authenticated bridge with that pid.

#### HandoffStatus

Progress of the usage-limit handoff extension (`extensions/usage-handoff/`), published on omp's `pi.events` channel
`usage-handoff:status` and relayed unchanged apart from field filtering ([bridge.md](bridge.md#usage-limit-handoff-relay)).
The rotation policy (5-hour `soft`/`hard` limits, reserve, waiting for the reset) is described in
[`../extensions/usage-handoff/README.md`](../extensions/usage-handoff/README.md).

| Field | Type | Meaning |
|---|---|---|
| `v` | `1` | Contract version; other values are dropped |
| `phase` | `"armed"\|"reserve"\|"triggered"\|"freezing"\|"writing"\|"killing"\|"switching"\|"waiting"\|"switched"\|"cancelled"\|"exhausted"\|"failed"` | See the phase order below. Emitted only from the root (main) session's bus |
| `rootAgentId` | string? | Root agent of the session tree |
| `sessionId` | string? | Session the status refers to |
| `provider` | string? | Provider of the current account |
| `window` | string? | Window that triggered, e.g. `anthropic:5h`, `openai-codex:primary` |
| `usedFraction` | number? | Used fraction (0–1) of `window` |
| `shortUsed` | number? | Current account's 5-hour used fraction (0–1) at emission |
| `longUsed` | number? | Current account's worst applicable 7-day used fraction (0–1) |
| `soft`, `hard` | number? | Soft and hard limits as used fractions (defaults 0.80 and 0.98); the extension always sends them |
| `fromAccount`, `toAccount` | string? | Email if known, else credential id (never tokens). `reserve`: `fromAccount` is the account kept in use; `waiting`: `toAccount` is the account whose reset is awaited |
| `resumeAt` | number? | `waiting` only: epoch ms of the scheduled resume |
| `worktrees` | `{root, doc}[]`? | Worktree roots and their handoff doc (`<root>\.omp\handoff.md`); ≤64 |
| `indexPath` | string? | Handoff index file |
| `error` | string? | Failure reason |
| `ts` | number | Epoch ms |

Phase order (only the current account's 5-hour usage triggers):

- `armed` 250 ms after each root `session_start`/`session_switch` (so a later `/new` or `/resume` replaces an earlier
  outcome; the GUI shows nothing for it).
- `reserve` (at most once per session, informational): 5-hour usage reached `soft` and no other usable account is
  below `soft`, so work continues on `fromAccount`.
- A handoff runs `triggered` → `freezing` → `writing` → `killing` → `switching`, then one of: `armed` (new
  `sessionId`) → `switched` (continuing in a new session on `toAccount`); `waiting` (every usable account is at or
  over `hard`: handoff docs written, work stopped until `resumeAt`, the earliest 5-hour reset among usable accounts);
  `exhausted` (no usable account, or the reset is too far away; work stopped); `failed` (see `error`).
- From `waiting`: at `resumeAt` `switching` → `armed` → `switched` (or `waiting` again with a new `resumeAt`, or
  `exhausted`); user input while waiting → `cancelled`.
- `cancelled`, `switched`, `exhausted` and `failed` end that handoff.

Strings are cut at 2000 chars by the bridge.

#### PtyInfo

| Field | Type | Meaning |
|---|---|---|
| `ptyId` | number | Host PTY id (from 1, never reused within a host run) |
| `pid` | number | The PTY child's pid (`0` if unknown). For an omp PTY whose child is a launcher (a `.cmd`/`.bat`/`.ps1` script or an exe shim), it switches to the omp process the launcher started as soon as that omp's registry entry or bridge is seen ([host.md](host.md#launcher-scripts)); from then on it equals the joined row's `pid` |
| `kind` | `"omp"\|"shell"` | Spawned by `pty.spawnOmp` / `pty.spawnShell` |
| `program` | string | Absolute path of the program the PTY child was started with: for shells the shell (as `host.info.shellPath` at spawn time); for omp `omp.exe`, or `cmd.exe`/PowerShell when omp runs through a launcher script. Absent from older hosts |
| `cwd` | string | Spawn cwd |
| `profile` | string\|null | omp profile (`null` for shells) |
| `startedAt` | number | Epoch ms |
| `exited` | boolean | Child exited (record kept 5 min unless killed) |
| `exitCode` | number\|null | Exit code once known |
| `instanceId` | string\|null | `omp` only: the live row with this `ptyId` (`pty:<n>` or the registry id) |

#### PreviousSession

| Field | Type | Meaning |
|---|---|---|
| `profile` | string | Store profile (`default` for `~/.omp/agent`; test-host extra stores also report `default`) |
| `path` | string | Journal path (`…\sessions\<bucket>\<file>.jsonl`) |
| `sessionId` | string | Session header `id` |
| `title` | string\|null | Title slot / header title / compaction short summary, else first user prompt; first line, control chars stripped, trimmed |
| `cwd` | string | Header `cwd` (`""` if absent) |
| `mtime` | number | File modification time, epoch ms |
| `size` | number | File size, bytes |

#### Transcript

| Field | Type | Meaning |
|---|---|---|
| `header` | object | The journal's `type:"session"` header; the first-line title slot's `title`/`titleSource` folded in (empty slot title removes `title`) |
| `entries` | object[] | Active-branch entries root → leaf (or the requested window), verbatim JSON. Unparseable branch lines are skipped. For journal version < 3 a `message.role` of `hookMessage` is rewritten to `custom` |
| `start` | number | Branch position of `entries[0]` (0 without paging) |
| `total` | number | Length of the whole active branch |

Image blocks `{"type":"image","data":"blob:sha256:<64 hex>"}` are resolved against the store's `<agentDir>\blobs\`:
on success `data` becomes plain base64 of the blob (no `data:` prefix). Limits per response: 8 MiB per image, 48 MiB
total. On failure `data` becomes `""` and a `blob` object is added: `{hash, status: "missing"|"too_large"|
"budget_exceeded", size?}`. A malformed hash leaves `data` unchanged and adds `blob: {hash|null, status: "invalid"}`.

<a id="visibilitypolicy"></a>
<a id="visibility-types"></a>
#### Model visibility types

Built by `visibility.rs` (`Policy::parse`/`to_value`, `catalog_result`) and `ws.rs` (`visibility_preview`,
`visibility_propose`); behavior: [host.md](host.md#model-visibility).

```ts
type ModelKey = {provider: string; id: string};   // exact pair; ids may contain "/"
type VisibilityPolicy = {
  v: 1;
  rules: Array<{family: "gpt" | "claude"; minimumGeneration: number}>;  // integer 1..99, one per family
  overrides: Array<ModelKey & {visibility: "hide" | "keep"}>;           // one per exact pair
};
type CatalogSource = {instanceId: string; profile: string; cwd: string; label: string};
type CatalogResult = {
  catalog: ModelList;      // the bridge's model.list result, unchanged: every row, hidden ones included
  policy: VisibilityPolicy;
  hidden: ModelKey[];      // catalog rows the policy hides, in catalog order
  uncertain: Array<ModelKey & {reason: string}>;  // possibly in a ruled family, generation unknown: visible
  source: CatalogSource;   // the session the catalog came from; label = session name, else cwd folder name
  policyError?: string;    // models.catalog only: the stored policy is invalid and ignored
};
type VisibilityPreview = CatalogResult & {
  basePolicy: VisibilityPolicy;  // approved policy at preview time
  policy: VisibilityPolicy;      // proposed policy; hidden/uncertain are its decisions
};
type VisibilityProposal = VisibilityPreview & {
  id: string; createdAt: number; summary: string; origin: "gui" | "skill";
};
type VisibilityState = {
  policy: VisibilityPolicy;           // approved; the default {v:1, rules:[], overrides:[]} when unset
  proposals: VisibilityProposal[];    // pending, oldest first
  policyError?: string;               // stored modelVisibility is invalid and ignored (default in effect)
};
```

Policies are validated strictly (unknown fields, a second rule for a family, a second override for a pair, a
non-integer or out-of-range generation, empty provider/id: `invalid_policy`) and returned canonical: rules ordered
`gpt`, `claude`; overrides ordered by `provider`, then `id`. Equal policies are therefore equal JSON.

<a id="brokerstatus"></a>
#### BrokerStatus

| Field | Type | Meaning |
|---|---|---|
| `enabled` | boolean | `authBrokerMonitor` [setting](#settings-json) (default `true`); `false` = not probed |
| `url` | string | Watched broker: `authBrokerUrl` setting (trimmed), else `http://127.0.0.1:8765` |
| `reachable` | boolean or null | Last `GET <url>/v1/healthz` answered HTTP 200 with `{"ok": true}`; `null` before the first probe and while disabled |
| `version` | string or null | Broker `version` from a healthy probe |
| `checkedAt` | number or null | Epoch ms of the last probe |
| `error` | string or null | Why the last probe failed (e.g. `connection refused`, `no answer within 2.5 s`, `healthz returned HTTP 503`, `only http:// broker URLs are probed`) |
| `profiles` | `{profile, url}[]` | Every profile whose omp launches use a broker (any URL), with the URL it resolves to; profile order `default`, then named profiles by name |

## Host-bridge named pipe

### Bridge transport

- Pipe `\\.\pipe\<bridgePipe>` from [`host.json`](#host-json); the host is the server, the bridge
  (`bridge/omp-desktop-bridge.ts`) the client. Pipe instances carry a protected DACL granting only the current user
  (`D:P(A;;GA;;;<user SID>)`) and reject remote clients; the first instance is created with
  `FILE_FLAG_FIRST_PIPE_INSTANCE`, so a name clash fails host startup.
- Framing: one JSON object per LF-terminated line (UTF-8; the host strips a trailing CR). **Bridge → host:** the
  host accepts up to **4 MiB UTF-8 bytes per line** for replies/events/state; larger lines close the connection.
  **Host → bridge:** the extension accepts up to **16 Mi characters** (`16 * 1024 * 1024` JavaScript UTF-16 code
  units, excluding LF) per complete line and per unterminated residual. Oversized complete lines are rejected before
  trimming/parsing/dispatch, including those received in one chunk; oversized residuals also close the connection.
  Individually valid lines may share a chunk larger than this limit. The host's outbound request writer does not
  impose its 4 MiB reply limit on image requests. The Collab relay's separate 16 MiB WebSocket limit is unrelated.
- Discovery and reconnect (bridge side): `host.json` is read on every attempt (`OMP_DESKTOP_HOST_FILE`, else
  `%LOCALAPPDATA%\OmpDesktop\host.json`), its directory is watched so a rewritten file reconnects immediately,
  otherwise attempts back off 5 s → 30 s. Details: [bridge.md](bridge.md#discovery-and-auth).

### Bridge handshake

Key = base64url-decoded `bridgeSecret` (32 bytes; the bridge requires ≥16). MACs are lowercase hex
HMAC-SHA256 (the host accepts either hex case).

```mermaid
sequenceDiagram
  participant H as Host (bridge.rs)
  participant B as Bridge (omp-desktop-bridge.ts)
  B->>H: connect to the pipe named by bridgePipe
  H->>B: challenge v=1, nonce=hostNonce
  Note over B: requires v 1 and a base64url nonce of at least 16 bytes, within 5 s
  B->>H: hello v=1 + BridgeState + auth.mac=HMAC(key, "bridge" + "|" + hostNonce), auth.nonce=bridgeNonce
  Note over H: within 10 s, verifies the MAC, bridgeNonce length 16 to 256 chars
  H->>B: welcome mac=HMAC(key, "host" + "|" + bridgeNonce)
  Note over B: verifies the MAC (timing-safe) within 5 s, else closes
  B->>H: state + BridgeState
  Note over B,H: ready - requests, state pushes, events, 1 Hz cost, usage and /clear polling
```

Exact lines:

```
host   → {"type":"challenge","v":1,"nonce":"<hostNonce>"}
bridge → {"type":"hello","v":1, …BridgeState, "auth":{"mac":"<hex HMAC(key, "bridge|" + hostNonce)>","nonce":"<bridgeNonce>"}}
host   → {"type":"welcome","mac":"<hex HMAC(key, "host|" + bridgeNonce)>"}
bridge → {"type":"state", …BridgeState}
```

- `hostNonce` = 32 random bytes, base64url; `bridgeNonce` = 32 random bytes, base64url.
- Host rejection (bad JSON, not `hello`, missing `auth.mac`/`auth.nonce`, nonce length outside 16..256, bad MAC,
  timeout) closes the pipe without a reply. The host does not check `hello.v`.
- The hello minus `type` and `auth` becomes the stored [BridgeState](#bridgestate) (so it still carries `v: 1` until
  the first `state` push replaces it). It must contain a positive integer `pid` and a string `sessionId`; otherwise the
  host closes the connection right after sending `welcome`.
- Before `welcome` verifies, the bridge answers any request line with
  `{"type":"response","id":<id|null>,"ok":false,"error":{"code":"unauthenticated",…}}` and sends no state or events.

### Bridge envelopes

| Direction | Shape |
|---|---|
| host → bridge request | `{"id":<integer, from 1 per host run>,"method":"<name>","params":{…}}` (non-object `params` treated as `{}`) |
| bridge → host response | `{"type":"response","id":<echoed>,"ok":true,"result":…}` or `{"type":"response","id","ok":false,"error":{"code","message"}}` |
| bridge → host state | `{"type":"state", …BridgeState}`: full state 25 ms after any change, never deduplicated |
| bridge → host event | `{"type":"event","name":"<name>", …fields}` |

Bridge-side error codes for malformed requests: `bad_json` (line is not JSON; `id: null`), `bad_request` (no string
`method`), `unknown_method`, `internal` (unexpected exception). The host ignores responses whose `id` is not an
integer, unknown message types and malformed lines. A later `hello` or `state` line replaces the stored state (lines
without a valid `pid`/`sessionId` are ignored).

### BridgeState

Built by `#state()` in `bridge/omp-desktop-bridge.ts`; carried by `hello`, every `state` push, `state.get`, and the
`state` field of most method results.

| Field | Type | Meaning |
|---|---|---|
| `pid` | number | omp process id |
| `agentId` | string | Main agent id |
| `mode` | string | omp mode (the bridge only activates in `"tui"`) |
| `profile` | string\|null | Active profile (`null` = default profile) |
| `agentDir` | string\|null | Profile agent dir |
| `sessionId` | string | Current session id |
| `sessionFile` | string\|null | Journal path |
| `cwd` | string | Session cwd |
| `title` | string\|null | Session name |
| `model` | `{provider, id, name: string\|null, vendor: string}`\|null | Current model; `vendor` is omp's vendor lineage id (`model.identity.class`, e.g. `anthropic`, `openai`, `gemini`), `"unknown"` when unclassified |
| `role` | string\|null | Role of the last model change |
| `thinking` | `{effective, configured, autoResolved: string\|null each, available: string[]}` | Thinking levels; without a live session `configured`/`autoResolved` are `null` and `available` is `[]` |
| `busy` | boolean | A turn is streaming |
| `queue` | `{steering: string[], followUp: string[]}` | Queued messages, each previewed to 200 chars + `…` |
| `live` | boolean | The live `AgentSession` was found in the agent registry |
| `browser` | `{mode: "default"\|"embedded"\|"relay", cdpUrl: string\|null, relay: boolean}` | Effective browser target |
| `bridge` | `{editor: boolean, pipe: string\|null}` | Composer available to the editor route (omp 18: captured composer; omp 19: composer key handler installed); pipe name in use |
| `input` | `TerminalInput[]` | Dialogs open in the omp terminal, oldest first (asks and approvals in opening order, then the plan review). `{kind: "ask", id: <toolCallId>, title}` (title as in the [`ask` event](#bridge-events)) from the `ask` tool call until that tool call ends, or the main agent's `agent_end` for its own asks; `{kind: "approval", id: <toolCallId>, title: <tool name>}` from `tool_approval_requested` until `tool_approval_resolved` or the tool call ends; both are also dropped on a session switch. `{kind: "planReview", id: <reviewId>, title, planFilePath, planContent, options: [{id: "execute"\|"compact"\|"keep"\|"refine"\|"save", label, disabled}], tiers: [{role, provider, model}]}` while omp's plan review awaits an answer (`ctx.getPendingPlanReview`, read at every push and, while listed, every second so its end is pushed within ~1 s; `planContent` capped at 100 000 chars + `…`; `tiers` empty when the review offers no tier choice) |
| `resetBoundary` | `{id: string, lastHiddenId: string\|null}`\|null | Latest `/clear` (omp `reset_boundary` entry) on the session's active branch; null when there is none. `lastHiddenId` = the nearest entry before it, in journal order, of a type Collab replicates (`message`, `custom_message`, `compaction`, `branch_summary`, `model_change`, `thinking_level_change`); null when none precedes it. Collab never sends the `reset_boundary` entry itself, so a guest locates the clear by `lastHiddenId` ([bridge.md](bridge.md#clear)) |
| `modes` | `{serviceTier: string\|null, skillful: boolean\|null, extendedContext: boolean\|null, computer: boolean\|null}` | Active session-level mode flags read from the live session and settings registry (omitted by older bridges). Polled at 1 Hz so terminal-typed toggles reach Desktop. |
| `v` | number | Present only in the state stored from `hello` (protocol version 1) |

The GUI's copy is `BridgeState` in `app/src/host/types.ts`. It omits `v` and types `browser`, `input` and
`resetBoundary` as optional (older bridges); cost fields are `CostInfo`, usage fields `UsageInfo`, bridge events the
`BridgeEvent` union and `input` entries `TerminalInput` in the same file.

### Bridge methods

Shapes only; what each method does inside omp is in [bridge.md](bridge.md#capabilities). Common bridge errors:
`session_unavailable` (no context, or the live session is not in the agent registry), `editor_unavailable` (no
composer: no captured omp 18 composer and no omp 19 composer key handler), `invalid_params`, `internal`. "Host timeout" is the `bridge.call` deadline.

| Method | Params | Result | Specific errors | Host timeout |
|---|---|---|---|---|
| `state.get` | – | BridgeState | | 30 s |
| `model.list` | – | `{models: [{provider, id, name, description: string\|null, reasoning, vendor: string, thinkingLevels: string[], assignableThinkingLevels: string[], contextWindow: number\|null, roles: string[]}], current: {provider, id}\|null, role, roles: {[role]: selector}, roleInfo: RoleInfo[], resolvedRoles: ResolvedRole[], cycleOrder: string[], contextTokens: number\|null, taskModel: string\|null, taskOverridden: boolean, modelRoleStorage: "global"\|"project"}`; role types below; `vendor` as in [BridgeState](#bridgestate) `model`; `assignableThinkingLevels` is exactly the set `model.assignRole` accepts for that model (always contains `"inherit"`) | | 30 s |
| `model.set` | `{provider, id}` or `{role}` | `{changed, state}` / `{changed, role, state}` | `invalid_params`, `context_too_large`, `model_unavailable` | 30 s |
| `model.setTask` | `{provider, id}` | `{taskModel: string\|null}` | `invalid_params` | 30 s |
| `model.clearTask` | `{}` | `{taskModel: string\|null}` | | 30 s |
| `model.assignRole` | `{role: string, provider, id, thinkingLevel: string, scope?: "global"\|"project"}`; `thinkingLevel` must be in that model's `model.list` `assignableThinkingLevels` | `{role, value: string, switched: boolean}`; `value` is the role selector written (`provider/id` or `provider/id:<level>`), `switched` is true iff the session's active model changed | `invalid_params`, `model_unavailable` | 30 s |
| `model.clearRole` | `{role: string, scope?: "global"\|"project"}` | `{role, cleared: boolean, switched: boolean, resolved: ResolvedRole, state: BridgeState}`; `cleared` means a target-layer assignment or effective runtime assignment was removed; `switched` compares the active session model | `invalid_params` (including unknown role), `model_unavailable` | 30 s |
| `model.cycle` | `{direction?: "forward"\|"backward", via?: "editor"\|"session"}` | `{via, direction, changed, state}` | `editor_unwired` | 30 s |
| `thinking.cycle` | `{via?}` | `{via, changed, state}` | `editor_unwired` | 30 s |
| `thinking.set` | `{level: off\|auto\|minimal\|low\|medium\|high\|xhigh\|max}` | `{state}` | | 30 s |
| `command.run` | `{text: "/name args", via?}` | editor route: `{command, via: "editor", submitted: true}`; session route: `{command, via: "session", admitted, settled, forwardedToModel?, error?}` | `submit_disabled`, `composer_busy`, `editor_not_active`, `composer_not_focused` (omp 19: a dialog has the terminal's focus), `submit_refused` (omp 19: the composer did not submit), `prompt_failed` | 60 s |
| `prompt` | `{text, images?: ImageContent[], streamingBehavior?: "steer"\|"followUp"}`; text must be nonblank unless `images` is nonempty (image-only prompts send empty text); `ImageContent` details below | `{delivery: "turn"\|"steer"\|"followUp", admitted, settled, forwardedToModel?, error?}` | `invalid_params` (blank text without images, malformed `images`), `prompt_failed` | 60 s |
| `abort` | – | `{wasBusy, restored: {steering: string[], followUp: string[]}}` | | 30 s |
| `compact` | `{instructions?: string\|null}` | `{compacted: true, tokensBefore: number\|null, tokensAfter: number\|null, state}` | `nothing_to_compact`, `compact_failed` | 300 s |
| `rename` | `{name}` | `{title, state}` | | 30 s |
| `commands.list` | – | `{commands: [{name, aliases, description\|null, allowArgs, inlineHint?, subcommands?: [{name, description\|null, usage\|null}], source, location?, path?, route: "editor"\|"session"}], counts: {[source]: number}, omitted: string[]}`; `source` ∈ `builtin`, `extension`, `custom`, `mcp_prompt`, `skill`, `file`, `template` | | 30 s |
| `snippets.list` | – | `{snippets: [{id, path, name, description, placement: "prepend"\|"append", order, body, scope: "builtin"\|"user"\|"project", source: "builtin"\|"inherited"\|"user"\|"project"}], dirs: {builtin, inheritedUser?, user, project}}` | | 30 s |
| `snippets.save` | `{path?, scope: "user"\|"project", name, description?, placement: "prepend"\|"append", order?, body}` | `{snippet, snippets, dirs}` (same `snippets`/`dirs` shape as `snippets.list`) | `invalid_params`, `snippet_forbidden` (path outside `dirs.user`/`dirs.project`), `snippet_exists`, `not_found` | 30 s |
| `snippets.delete` | `{path}` | `{deleted, snippets, dirs}` (same `snippets`/`dirs` shape as `snippets.list`) | `invalid_params`, `snippet_forbidden`, `not_found` | 30 s |
| `cost.get` | – | `{main, agents, total, premiumRequests, incomplete, unknownCount, sinceClear, source: "session-cost-report"\|"native"}` | | 30 s |
| `usage.get` | – | `{provider: string\|null, tier: string\|null, fiveHour, daily, sevenDay, monthly, fetchedAt: number\|null}`; each window is `{percent, resetsAt: number\|null}` or `null`. `percent` is the used share 0–100, unrounded; `resetsAt` and `fetchedAt` are epoch ms. All windows `null` = nothing to show | | 30 s |
| `subagents.get` | – | `{progress: SubagentProgressPayload[], lifecycle: SubagentLifecyclePayload[], omitted: number}`: the latest omp `task:subagent:progress` / `task:subagent:lifecycle` bus payload per agent id (the same objects the Collab host sends as `bus` frames; progress without `progress.extractedToolData` and `progress.inflightTaskDetails`), each array oldest update first. `omitted` = older progress payloads left out to keep the result within 1 Mi characters ([bridge.md](bridge.md#subagent-progress)). Older bridges answer `unknown_method` | | 30 s |
| `subagents.prompt` | `{agentId: string, text: string, images: ImageContent[]}`; nonblank id, text may be empty, images must be nonempty; `ImageContent` details below | `{agentId: string, admitted: true}` only after the actual `onPromptAdmitted` callback | `invalid_params`, `subagent_forbidden`, `subagent_unavailable`, `prompt_failed` (plus common `session_unavailable`) | 30 s |
| `browser.setTarget` | `{mode: "embedded", cdpUrl}` \| `{mode: "relay"}` \| `{mode: "default"}` | `{mode, cdpUrl, relay, headlessTabsDropped, state}` | `settings_unavailable`; `invalid_params` unless `cdpUrl` is `http://127.0.0.1\|localhost\|[::1]:<port>` without credentials | 30 s |
| `session.shutdown` | – | `{wasBusy}`; the response is written before omp exits | | 30 s |
| `planReview.resolve` | `{reviewId: string, choice: "execute"\|"compact"\|"keep"\|"refine"\|"save", feedback?: string, role?: string}` | `{resolved: true}` | `invalid_params`; `unsupported` (omp without `ctx.resolvePlanReview`); `review_unavailable` (omp refused: no open review with that id, a disabled choice, `refine` without non-blank `feedback`, or a `role` on a non-approval choice / naming no tier) | 30 s |
| `session.fresh` | – | `{closedProviderSessions: number, state}` | `session_busy` (response streaming); `unsupported` (omp without `AgentSession.freshSession`) | 30 s |
| `session.shake` | `{mode?: "elide"\|"images"\|"thinking"}` | `{mode, dropped: number, tokensBefore: number\|null, tokensAfter: number\|null, state}` | `invalid_params`; `unsupported` (omp without `AgentSession.shake`) | 30 s |
| `session.dirs` | `{action: "list"\|"add"\|"remove", path?: string}` | `{cwd: string, additional: string[], added?: string\|null, removed?: string\|null}` | `invalid_params`; `unsupported` (omp without workspace directory methods) | 30 s |
| `session.export` | `{path?: string, themes?: boolean}` | `{path: string}` | `unsupported` (omp without `AgentSession.exportToHtml`); `internal` | 30 s |
| `session.extract` | `{kind: "lastReply"\|"lastLink"}` | `{text: string\|null}` or `{url: string\|null}` | `invalid_params` | 30 s |
| `session.inspect` | `{kind: "context"\|"tools"\|"jobs"}` | Context token/message summary, `{active: string[], all: string[]}`, or `{running: JobRow[], recent: JobRow[]}` | `invalid_params` | 30 s |
| `session.cancelJob` | `{id: string}` (`"all"` cancels all running jobs) | `{cancelled: number}` | `invalid_params`; `unsupported` (omp without `AgentSession.cancelAsyncJob`) | 30 s |
| `auth.providers` | – | `{providers: [{id, name, available, storeCredentialsAs, loginGroup, authenticated, sourceKind, sourceLabel}], activeFlow: {flowId, providerId, providerName}\|null}` | `unsupported` (omp without `authStorage` or OAuth provider catalog) | 30 s |
| `auth.login.start` | `{providerId: string}` | `{flowId, providerId, providerName, namedMethod}` (non-blocking; progress/prompts arrive via `auth_login` events) | `invalid_params`, `unknown_provider`, `provider_unavailable`, `unsupported` | 30 s |
| `auth.login.respond` | `{flowId: string, promptId: string, value: string}` | `{accepted: true}` | `invalid_params`, `login_not_active`, `prompt_not_active` | 30 s |
| `auth.login.cancel` | `{flowId?: string}` | `{cancelled: boolean}` | – | 30 s |
| `auth.logout.list` | – | `{providers: [{id, name, storeCredentialsAs, accounts: [{credentialId, label, detail, type, active}]}]}` | `unsupported` | 30 s |
| `auth.logout.remove` | `{providerId: string, credentialId: number, localOnly?: boolean}` | `{removed: boolean, remainingSource: string\|null, signOutError: string\|null}` | `invalid_params`, `unsupported` | 30 s |
| `mcp.list` | – | `{servers: [{name, scope, enabled, transport, target, toolCount, activeToolCount}]}` | `unsupported` | 30 s |
| `mcp.toggle` | `{name: string, enabled: boolean}` | `{name, enabled}` | `invalid_params`, `unsupported` | 30 s |
| `mcp.test` | `{name: string}` | `{ok: true, name, tools: [{name, description}], resourceCount}` | `invalid_params`, `not_found`, `unsupported` | 30 s |
| `mcp.add` | `{name, scope, transport, command?, args?, url?, token?}` | `{added: true, name, scope}` | `invalid_params`, `unsupported` | 30 s |
| `mcp.remove` | `{name, scope}` | `{removed: true, name, scope}` | `invalid_params`, `unsupported` | 30 s |
| `mcp.restart` | `{name?: string}` | `{restarted: true, scope: "server"\|"all", name, connectedServers?, errors?, error}` | `unsupported` | 30 s |

`RoleInfo` is `{role: string, name: string, tag: string|null, color: string|null, section: "chat"|"kind", hidden: boolean, builtin: boolean}`. `roleInfo` includes every known omp role, in omp order (built-ins followed by custom roles from cycle order, assignments and tag metadata). `color` is an unmapped omp TUI theme token, not a CSS color; `builtin` means membership in omp's `MODEL_ROLE_IDS`.

`ResolvedRole` is `{role: string, selector: string|null, model: {provider: string, id: string}|null, thinkingLevel: string|null, source: "runtime"|"overlay"|"project"|"global"|"default"|null}`. Every `roleInfo` role appears in `resolvedRoles`; an unset/unresolvable role has null selector, model and thinking level (the default role retains its current-model fallback). `source` is omp's effective role provenance, even when unresolved. `description` is upstream model metadata, null when absent. `taskOverridden` means the session override map has its own `task` key, independently of persisted task configuration.

`prompt`/`command.run` (session route) acknowledge at admission (or after 5 s), not at turn end; a failure after
the acknowledgement arrives later as a `prompt_error` event.

`subagents.prompt` is the image-bearing subagent chat route; existing text-only Collab `agent-cmd` chat/kill/revive
are unchanged. Main `prompt` accepts the same optional `images` (the main composer sends every image draft through it).
Each `ImageContent` is `{type: "image", mimeType: "image/png"|"image/jpeg"|"image/gif"|"image/webp", data: string}`.
Data must be nonempty canonical standard base64 (including required padding and zero padding bits), at most
**5,242,880 decoded bytes per image**; there is no image-count limit. Frontend callers must reject serialized params
above **16,777,216 minus 1024 UTF-8 bytes** before transmission to reserve space for the request envelope. JSON
escaping and multibyte text count toward this byte budget; it also stays within the extension's character limit.
Image-bearing text (either method) is a plain user prompt: `expandPromptTemplates: false` and `runCommands: false` prevent local
slash/extension/custom commands or prompt templates from consuming text while dropping images. Normal CLI
`@mention` expansion remains enabled.

The target must be an actual `sub` with its own transcript in the current identity-checked main session's artifact
tree; advisors, the main transcript and foreign roots are forbidden before revival. Root identity, target transcript,
ownership and returned-session identity are rechecked after `ensureLive`. Errors are `subagent_forbidden` for an
invalid target kind/missing transcript/foreign scope, `subagent_unavailable` for an unknown/unrevivable/replaced
target, and `session_unavailable` for a missing/changed main root. Invalid image/input shapes or per-image sizes are
`invalid_params`. A prompt that fails or settles without admission is `prompt_failed`. There is no settled/timeout
success result; after admission, failures emit `prompt_error` with `agentId`. The host deadline is not admission.
A host `timeout`, `bridge_closed`, or GUI `disconnected` means delivery is **unknown**, not known rejected: the CLI
may still admit the original prompt. The draft stays intact with an explicit instruction to check the transcript
before retrying; no automatic resend occurs.

### Bridge events

The bridge emits events only while authenticated; nothing is buffered across disconnects. The "Host reaction" column
is implemented in `hub.rs` `bridge_event` / `bridge_event_toast` (see [host.md](host.md#toasts) and
[host.md](host.md#unread)); held events get the same toasts when replayed.

| `name` | Fields | Host reaction |
|---|---|---|
| `agent_start` | – | – |
| `agent_end` | `willContinue: boolean`, `stopReason?: string`, `error?: string` (≤200 chars, only when `stopReason` is `"error"`) | Unless `willContinue`: marks the session unread (if not viewed). Error toast when `error` is non-null or `stopReason == "error"`; otherwise, unless `willContinue` or `stopReason == "aborted"`, a "Finished" completion toast (skipped while a focused GUI shows the session) |
| `user_message` | `text` (≤200 chars + `…`) | – |
| `command` | `command: "desktop-bridge"`, `args` | – (emitted only by the `/desktop-bridge` command) |
| `prompt_error` | `message`, `agentId?: string` (present for `subagents.prompt`) | Error toast |
| `ask` | `title`, `toolCallId`, `agentId` | Needs-input toast "Needs input: <title>" |
| `approval` | `tool`, `toolCallId`, `agentId`, `reason?` | Needs-input toast "Approval needed: <tool>" |
| `cost` | Same fields as `cost.get` | – (pushed at most once per second, only when the payload changed) |
| `usage` | Same fields as `usage.get` | – (pushed at most once per second, only when the payload changed) |
| `handoff` | `status`: [HandoffStatus](#handoffstatus) | Kept per pid (`LiveSession.handoff`), emitted as [`handoff.status`](#event-handoff-status) instead of `bridge.event`; toasts ([host.md](host.md#toasts)): completion for `reserve`, `switched` and `cancelled`, error for `waiting`, `exhausted` and `failed`. Re-sent by every newly connected bridge of the process |
| `auth_login` | `flowId`, `kind: "auth"\|"progress"\|"prompt"\|"prompt_closed"\|"complete"\|"error"`, plus kind-specific fields (`url`, `launchUrl`, `instructions`, `deviceCode`, `promptId`, `message`, `placeholder`, `secret`, `manualInput`, `riskAcknowledgement`, `retry`, `providerId`, `providerName`, `identity`, `accessOff`, `cancelled`) | – (forwarded to GUIs as `bridge.event` for `LoginDialog`) |

Every other event is also forwarded to GUIs as [`bridge.event`](#event-bridge-event).

## Data files

All host data files live in the host's data dir: `%LOCALAPPDATA%\OmpDesktop\`, or the directory of
`OMP_DESKTOP_HOST_FILE` for an isolated test host. Full inventory (including logs and GUI-owned files):
[host.md](host.md#data-directory). Every JSON file below is written atomically (sibling `*.tmp-<pid>` file, then
rename).

<a id="host-json"></a>
### host.json

Endpoint and secrets of the running host. Written by `main.rs` `start` after the WebSocket listener, the first
bridge pipe instance and the local relay exist; regenerated (new port, token, pipe, secret) on every host start; deleted
on clean exit only if its `pid` is still this process. The file is created with a protected DACL granting only the
current user (`secrets.rs` `write_private_atomic`).

| Field | Type | Meaning | Read by |
|---|---|---|---|
| `v` | number | Format version, `1` | GUI, bridge |
| `pid` | number | Host process id | GUI (liveness), second host process (`--quit` waits for it) |
| `port` | number | WebSocket port on 127.0.0.1 | GUI, second host process |
| `token` | string | 32 random bytes, base64url (43 chars); WebSocket bearer token | GUI, second host process |
| `bridgePipe` | string | Pipe name `omp-desktop-bridge-<16 hex>` (without `\\.\pipe\`) | bridge |
| `bridgeSecret` | string | 32 random bytes, base64url; HMAC key for the bridge handshake | bridge |
| `startedAt` | number | Host start, epoch ms | GUI (status display) |
| `relayPort` | number \| null | [Local Collab relay](host.md#local-collab-relay) port on 127.0.0.1; `null` when the host runs without it. Older hosts omit it | diagnostics (omp gets the port from the [overlays](#overlays) or its profile) |

`token` and `bridgeSecret` grant full control of the host and of every bridged omp session. Never print, log, or
copy the file's contents.

<a id="settings-json"></a>
### settings.json

GUI-owned object, stored opaquely by the host (`settings.rs`); `settings.set` replaces it whole (pretty-printed), except
the host-owned `modelVisibility`, which only [`models.visibility.approve`](#models-visibility-approve) writes.

| Key | Type | Written by | Read by the host |
|---|---|---|---|
| `v` | `1` | GUI | – |
| `theme` | `"system"\|"dark"\|"light"` | GUI (Settings → General → Appearance → Theme) | – |
| `chatPalette` | `"black"\|"omp-titanium"\|"primer"\|"catppuccin"\|"primer-hc"\|"okabe-ito"\|"ocean"` | GUI (Settings → General → Appearance → Color theme) | – (GUI only). Whole-app colour theme: sidebar, panels, editor, terminal, chat transcript, tool cards and diagrams ([gui.md](gui.md#chat-palettes)); absent or unknown = `black`, and loads as `black` whenever `chatPaletteDefault` is not `"black"` |
| `chatPaletteDefault` | a `chatPalette` value | GUI (with every save) | – (GUI only). The default palette this file has received; a value other than the GUI's current default (`"black"`), or none, makes the GUI load `chatPalette` as that default once ([gui.md](gui.md#appearance)) |
| `textSize` | integer 12–20 | GUI (Settings → General → Appearance → Text size) | – (GUI only). Root font size in px ([gui.md](gui.md#appearance)); absent or any other value = `17` |
| `spacing` | `"compact"\|"comfortable"\|"relaxed"` | GUI (Settings → General → Appearance → Spacing) | – (GUI only). Transcript block-gap multiplier 0.7 / 1 / 1.45 ([gui.md](gui.md#appearance)); absent or unknown = `"comfortable"` |
| `font` | `"inter"\|"system"` | GUI (Settings → General → Appearance → Font) | – (GUI only). Interface font ([gui.md](gui.md#appearance)); absent or unknown = `"inter"` |
| `boldColors` | `"semantic"\|"accent"\|"off"` | GUI (Settings → General → Appearance → Bold colors) | – (GUI only). Bold text colour in agent replies ([gui.md](gui.md#appearance)); absent or unknown = `"semantic"` |
| `replyFormatting` | boolean | GUI (Settings → General → Appearance → Format replies for the desktop; unchecking removes the key) | – (not the host). **Read by the bridge**, not sent over the pipe: on every main-agent `before_agent_start` it reads and parses this file from the directory of its resolved host-file path, uses only this key, and when it is `true` appends Markdown reply-formatting guidance to the system prompt ([bridge.md](bridge.md#reply-formatting)); applies to the next prompt prepared after the setting is saved. Absent or anything else = off |
| `keybindings` | `{[actionId]: string\|null}` | GUI (Settings → Keyboard shortcuts) | – (GUI only). Overrides of the default bindings by action id ([gui.md](gui.md#default-bindings)); `null` = unbound, absent = default. A value is a combo such as `"Ctrl+Shift+P"`; the hold action `dictation.hold` (default `"Ctrl+Alt"`) also takes a bare set of two or more modifiers. `dictation.toggle` is unbound by default |
| `modelVisibility` | [VisibilityPolicy](#visibilitypolicy) | **Host** only: [`models.visibility.approve`](#models-visibility-approve) | Approved [model visibility](host.md#model-visibility) policy (app-wide). Host-owned: [`settings.set`](#settings-set) keeps the stored value and ignores an incoming one. Absent = no rules or overrides; an invalid value is ignored (default policy) and reported as `policyError` |
| `toasts` | `{ask, approval, error, completion}` booleans | GUI | Toast categories; defaults `true, true, true, true` when a key is absent |
| `terminalShell` | string | GUI (Settings → General → Terminal → Shell) | Shell for new terminal tabs, read live at each `pty.spawnShell` (and restored terminal) and each `host.info`: an absolute path to an existing file, or a bare program name looked up on `PATH` (`.exe` appended when it has no extension, e.g. `nu` → `nu.exe`). Absent, empty or whitespace = automatic: `pwsh.exe` on `PATH`, else `powershell.exe` on `PATH`, else `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. A value that resolves to nothing is not replaced: [`pty.spawnShell`](#pty-spawnshell) fails with `spawn_failed` |
| `browser` | `{searchUrl?: string}` | GUI (Settings → General → Browser → Search URL) | – (GUI only). `searchUrl` is the template for browser-pane address-bar text that is not a URL: every `%s` becomes the `encodeURIComponent` query. Used only when it contains `%s` and is an `http:`/`https:` URL; otherwise the GUI uses `https://www.bing.com/search?q=%s` |
| `modelFavorites` | `string[]` (`"provider/id"` keys) | GUI (model dialog favorites) | – (GUI-owned only) |
| `slashCommandRecent` | `string[]` (canonical command names without `/`, most recent first, at most 50) | GUI (composer slash commands sent through the bridge) | – (GUI-owned only). Breaks score ties in the composer's [slash popup](gui.md#slash-command-popup) |
| `folderAbbreviations` | `Record<string, string>` (`cwdKey` → 1–3 char label) | GUI (Workspace rail right-click → **Rename…**) | – (GUI-owned only). Custom 1–3 character abbreviations shown on top-level [workspace rail](gui.md#left-pane) tiles, keyed by normalized folder path (`cwdKey`) so they persist if the folder is reopened later. Blank/invalid entries are dropped on load and the key is omitted when empty |
| `skipSwapProfileConfirm` | boolean | GUI (Swap profile confirmation dialog → **Don't show this again**) | – (GUI-owned only). `true` skips the context-loss confirmation modal when swapping a session's profile from the [session context menu](gui.md#session-context-menu); absent or anything else = show confirmation |
| `disableDefaultSnippets` | boolean | GUI (Prompt Snippets picker → **Disable defaults**) | – (GUI-owned only). `true` hides bundled `builtin` starter snippets in the [Snippets picker](gui.md#snippets) while keeping inherited, user, and project snippets visible; absent or anything else = show built-in starters |
| `speech` | `{enabled?: boolean, micId?: string\|null}` | GUI (Settings → Speech → Enable speech-to-text, Microphone) | – (GUI only). `enabled`: `false` turns [dictation](gui.md#dictation) off completely (no mic button, dictation shortcuts inert, no capture starts); absent or `true` = on (the GUI removes the key when turned back on). `micId`: capture device id from the GUI's `stt_list_mics` used for dictation; absent or `null` = the Windows default device |
| `guiPath` | string | manual edit | Absolute path of `omp-desktop.exe` to launch (first candidate) |
| `ompPath` | string | manual edit | Absolute path of the omp executable or launcher script (`.exe`, `.cmd`, `.bat`, `.ps1`); used only if the file exists and `--omp` is not given |
| `bridgePath` | string | manual edit | Absolute path of `omp-desktop-bridge.ts` (first candidate) |
| `authBrokerUrl` | string | GUI (Settings → General → Auth broker → Broker URL) | Auth broker the [status poller](#brokerstatus) watches, read at each poll; trimmed; absent or blank = `http://127.0.0.1:8765`. Does not change which broker a session uses (that comes from the profile's omp config) |
| `authBrokerMonitor` | boolean | GUI (Settings → General → Auth broker → Show broker status) | `false` stops the status poll ([`broker.status`](#broker-status) then has `enabled: false`); absent = `true`. Pre-launch broker checks run regardless |
| `localRelay` | `{enabled?: boolean, upstream?: boolean}` | GUI (Settings) | [Local Collab relay](host.md#local-collab-relay); each key absent or non-boolean = `true`. `enabled: false`: the next host start runs without the relay (overlays then omit `collab.relayUrl`). `upstream: false`: no `my.omp.sh` bridge, so phones cannot join; applied live on `settings.set` |
| `lsp` | `{servers?: LspServer[] \| null}` | manual edit (no Settings UI) | – (GUI only). Language servers for the Files tab's code navigation ([right-panel.md](right-panel.md#code-navigation)); the GUI hands `servers` to its own backend (`lsp_configure`). Absent or `null` = the built-in `typescript` and `csharp` servers only. Entries: [below](#lsp-servers) |

Path keys are trimmed and ignored unless absolute. Unknown keys are preserved. The GUI removes `terminalShell`,
`browser.searchUrl` and `authBrokerUrl` when their field is cleared (absent rather than `""`; `browser` may remain
`{}`), removes `authBrokerMonitor` when it is turned back on, and removes a `localRelay` key when it is turned back on
(dropping the object when empty). GUI defaults and
semantics:
[gui.md](gui.md#settings).

<a id="lsp-servers"></a>
`lsp.servers` is an array of objects (`panes/lsp/config.rs ServerSetting`). An unknown field, a wrong type or a missing
required value rejects the whole list: the GUI shows "Invalid language server settings" and keeps using the previous
list.

| Field | Type | Meaning |
|---|---|---|
| `id` | string, required (trimmed, non-empty) | `typescript` or `csharp` changes that built-in; any other id adds a server. A later entry with an id already seen changes that server |
| `name` | string | Display name; blank is ignored. New server default: the `id` |
| `command` | string | Program: an absolute path, or a bare name looked up on `PATH` and the dotnet/npm global tool folders ([right-panel.md](right-panel.md#servers-and-configuration)); blank is ignored. Required for a new server |
| `args` | string[] | Replaces the argument list. New server default: `[]` |
| `extensions` | `{[extension]: languageId}` | Replaces the whole map. Keys are extensions without the dot, lower case (the backend also strips a leading `.` and lower-cases, but the UI's menu check does not). Required and non-empty for a new server |
| `rootMarkers` | `(string \| string[])[]` | Replaces the root-marker tiers, highest priority first: a string is a one-pattern tier, an array a tier of alternatives; `*` and `?` are wildcards; empty arrays are dropped. New server default: `[]` (project root = Files root) |
| `installCommand` | string | Command line `lsp_install` runs through `cmd /d /s /c`; `""` removes it. New server default: none |
| `disabled` | boolean | `true` turns the server off, a built-in included |

Servers added here come before the built-ins, so they win an extension both handle. Example: point the TypeScript server
at a local install and turn C# off:

```json
"lsp": {"servers": [
  {"id": "typescript", "command": "C:\\tools\\ts\\node_modules\\.bin\\typescript-language-server.cmd"},
  {"id": "csharp", "disabled": true}
]}
```

<a id="unread-json"></a>
### unread.json

```json
{"v":1,"unread":["<sessionId>", "..."]}
```

Session ids with an unread mark, sorted. Loaded at startup (missing or malformed ⇒ no marks); rewritten only when the
set changes. Semantics: [host.md](host.md#unread).

<a id="host-state-json"></a>
### host-state.json

```json
{"autostartInitialized":true}
```

Written once by the real host (not test hosts) after it registered the login autostart entry on first run. While
present with `true`, the host never re-adds autostart, so a user who turned it off keeps it off.

<a id="full-update-lock"></a>
### full-update.lock

`<data dir>\full-update.lock`, held by the [applier](host.md#apply-update) (`omp-desktop-host --apply-update`,
`apply.rs`) during a **Full** apply only (not `GuiOnly`, nor while the update is prepared or built): from right
before its restore quit (including the `--wait-idle` wait) until the new host answers `host.info`, or until the apply
fails. The applier opens it with create + truncate, write access and share mode read (handle not inherited), and on
release closes the handle and deletes the file. Content is one informational JSON line,
`{"pid":<applier pid>,"startedAt":"<UTC ISO 8601>","head":"<40-hex target commit>"}`; nothing reads it.

The update is **active** exactly while the file exists and an exclusive open fails with `ERROR_SHARING_VIOLATION`
(32) because the applier's handle is still open (`update_gate.rs` `full_update_active`: read, share mode 0). A missing
file, or a leftover file nobody holds (the applier crashed), is inactive; any other open error is logged once and
treated as inactive. No pid or age check is involved.

<a id="update-files"></a>
### Update files (`updates\`)

`<data dir>\updates\` holds a prepared update and the record of the last apply. Writers: `scripts/prepare-update.ps1`
and `scripts/update.ps1` (both through `scripts/update-plan.ps1` `Write-UpdateStage`), the applier, and the GUI's
Updates code. Flow and tooling: [release-and-install.md](release-and-install.md#updating-from-a-checkout); applier
behavior: [host.md#apply-update](host.md#apply-update).

| Path | Writer | Reader |
|---|---|---|
| `stage\` | `Write-UpdateStage`; the applier consumes it | applier, GUI ([manifest](#update-stage-manifest)) |
| `prepare.json` | `prepare-update.ps1` | GUI ([schema](#update-prepare-status)) |
| `prepare-<yyyyMMdd-HHmmss>.log` | `prepare-update.ps1` (newest 5 kept) | user |
| `status.json` | applier | GUI ([schema](#update-status)) |
| `apply-<yyyyMMdd-HHmmss>.log` | applier (UTC time; newest 5 kept) | user |
| `apply.lock` | applier | `Write-UpdateStage`, GUI ([contract](#apply-lock)) |
| `prev\` | applier | user, rollback ([contents](#update-prev)) |
| `restore-backup\` | applier (Full only) | applier rollback ([below](#update-prev)) |

JSON files here are UTF-8 without BOM, written via a temp file renamed over the target. Readers accept a BOM.

<a id="update-stage-manifest"></a>
### Update stage manifest

`updates\stage\` is one prepared update:

| Path | Contents |
|---|---|
| `manifest.json` | The manifest below |
| `files\<dest>` | Each file of `files[]` (`dest` relative to `files\` and to the install dir; empty for `WebOnly`) |
| `web\manifest.json`, `web\dist\…` | `WebOnly` only: per-file SHA-256 web manifest (`{version: 1, commit, appVersion?, files: [{path, size, sha256}]}`) and built `app/dist` assets |
| `applier\omp-desktop-host.exe` | The applier the GUI or `update.ps1` runs (absent for `WebOnly`, which the GUI activates in-process). Full: the newly built host; GuiOnly: a copy of the installed host (a GuiOnly update has no host changes) |
| `installer\<setup>.exe` | `via: "installer"` only: the NSIS installer |

`Write-UpdateStage` builds the stage in `updates\stage.tmp-<pid>\`, then, holding [`apply.lock`](#apply-lock) for a
few milliseconds, renames the old `stage\` to `stage.old-<pid>\`, the new one to `stage\`, and deletes the old one. It
refuses while an applier holds `apply.lock`, so a running apply never sees its stage replaced.

**The applier consumes the stage.** It moves (renames) each `files\<dest>` into the install dir rather than copying
it (a copy only across volumes), so the file the prepare already started once, and that Defender therefore scanned,
is the file that starts; a copy would be scanned again at its first start, inside the downtime. A failed apply moves
the files back into `files\`, so the same stage can be applied again. A successful one renames `manifest.json` to
`applied.json` (kept for diagnostics): a stage without `manifest.json` is not offered or applied again. The rename is
best effort: a failure is logged and the apply still succeeds, leaving `manifest.json` in place. Staged files whose
SHA-256 equals the installed file's are left in `files\` and not replaced (logged as unchanged).

```json
{
  "version": 1,
  "commit": "<40 hex>", "dirty": false,
  "mode": "GuiOnly",
  "via": null,
  "baseline": {"commit": "<40 hex>", "dirty": "false", "hostExeSha256": "<64 hex>"},
  "installDir": "C:\\Users\\<user>\\AppData\\Local\\OMP Desktop",
  "files": [{"dest": "omp-desktop.exe", "size": 123, "sha256": "<64 hex>"}],
  "installer": null,
  "checkout": "C:\\work\\omp-desktop",
  "preparedAt": "2026-10-29T10:15:00.000Z"
}
```

| Field | Type | Meaning |
|---|---|---|
| `version` | `1` | Format version; anything else is invalid |
| `commit` | 40 hex | Commit the stage was built from |
| `appVersion` | string \| `null` (optional) | Consumer-facing version from `release-notes.json` or `release-manifest.json` |
| `dirty` | boolean | The build tree had uncommitted files (`update.ps1 -AllowDirty`, or a TEST ONLY prepare) |
| `mode` | `"WebOnly"\|"GuiOnly"\|"Full"` | `WebOnly` activates `web\` into `<dataDir>\web\bundles\<commit>\` and `<dataDir>\web\current.json` (`{version: 1, commit, appVersion?, baseGuiCommit, activatedAt}`) and reloads the main WebView in place; `GuiOnly` replaces only the GUI exe and keeps the host running; `Full` restarts everything |
| `via` | `null\|"swap"\|"installer"` | `null` for `WebOnly` and `GuiOnly`. Full: `swap` renames the payload files, `installer` runs the installer |
| `baseline.commit` | 40 hex \| `null` | Installed host's build commit at prepare time (`status.json` `fromCommit`) |
| `baseline.dirty` | `"true"\|"false"\|"unknown"` | Installed host's dirty stamp at prepare time (informational) |
| `baseline.hostExeSha256` | 64 hex \| `null` | SHA-256 of the installed `omp-desktop-host.exe` at prepare time; `null`: none was installed |
| `baseline.guiCommit` | 40 hex \| `null` | Installed `omp-desktop.exe` build commit at prepare time (pinned as `baseGuiCommit` for `WebOnly`) |
| `installDir` | absolute path | Install dir the stage was prepared for, without a trailing `\` |
| `files` | array | `{dest, size, sha256}` per file. `WebOnly`: empty. `GuiOnly`: exactly `omp-desktop.exe`. Full swap: the release payload (`install-swap.ps1` `Get-ReleasePayload`). Installer: may be empty and is not used |
| `webManifest` | relative path \| `null` | `WebOnly`: `"web\\manifest.json"`, relative to `stage\` |
| `installer` | relative path \| `null` | `via: "installer"`: the installer, relative to `stage\` |
| `checkout` | absolute path \| `null` | Main working tree the applier fast-forwards to `commit` after a successful apply (`null` for prebuilt GitHub Releases stages) |
| `preparedAt` | ISO 8601 UTC | When the stage was written |

The applier refuses a stage (exit 5, nothing changed) when: the manifest is unreadable or malformed; `version` is not
1; `commit` or `baseline.hostExeSha256` is not hex of the right length; `mode`/`via` do not pair as above; an
`installer` is not a plain relative path (no root, drive, `.`, `..` or `:`); GuiOnly does not list exactly
`omp-desktop.exe`; `commit` or `mode` differs from the applier's `--expect-commit`/`--expect-mode` (the update the user
confirmed); `installDir` is not the resolved install dir (case-insensitive, trailing `\` ignored); the installed host's
SHA-256 is not `baseline.hostExeSha256` (stale stage: the installed host exe changed since the prepare); GuiOnly has
no installed GUI; or the installer file is missing. For a swap stage (GuiOnly or `via: "swap"`) also when `files` is
empty, a `dest` is not a plain relative path or repeats (case-insensitive), a file's `sha256` is not 64 hex, or a
staged file is missing or differs in size or SHA-256; an installer stage's `files` is not checked. Unknown fields are
ignored.

<a id="update-prepare-status"></a>
### Update prepare status

`updates\prepare.json`, written by `scripts/prepare-update.ps1` at its start, as its plan resolves, and at its end:

| Field | Type | Meaning |
|---|---|---|
| `state` | `"preparing"\|"ready"\|"failed"` | `preparing` while the script runs (a dead `pid` means it was interrupted) |
| `targetCommit` | 40 hex \| `null` | Commit being prepared (`null` before the plan) |
| `mode` | `"WebOnly"\|"GuiOnly"\|"Full"\|null` | Planned mode |
| `via` | `"swap"\|"installer"\|null` | Planned Full variant |
| `pid` | number | The script's process id |
| `startedAt`, `finishedAt` | ISO 8601 UTC \| `null` | Script start and end |
| `message` | string \| `null` | Progress or failure text |
| `logFile` | string \| `null` | `prepare-<yyyyMMdd-HHmmss>.log` path |
| `buildSeconds` | number \| `null` | Duration of `build-release.ps1` |

<a id="update-status"></a>
### Update status

`updates\status.json`, written by the applier right after it takes [`apply.lock`](#apply-lock) (state `running`),
again once the manifest is read, and finally (`succeeded`/`failed`) before it releases the lock. A `running` file
while `apply.lock` is not held belongs to an interrupted apply. Exit `6` (lock held) and exit `2` (usage, TEST ONLY
refusal) write nothing.

```json
{
  "state": "succeeded", "mode": "GuiOnly", "dryRun": false,
  "fromCommit": "<40 hex>", "toCommit": "<40 hex>",
  "exitCode": 0, "message": "Updated to 0123abc in 1.84 s",
  "logFile": "C:\\...\\updates\\apply-20261029-101500.log",
  "startedAt": "2026-10-29T10:15:00.000Z", "finishedAt": "2026-10-29T10:15:06.900Z",
  "timings": {"readyMs": 1840, "stopMs": 60, "swapMs": 5, "hostUpMs": null, "guiConnectedMs": 1500, "totalMs": 6900},
  "rolledBack": false
}
```

| Field | Type | Meaning |
|---|---|---|
| `state` | `"running"\|"succeeded"\|"failed"` | |
| `mode` | `"WebOnly"\|"GuiOnly"\|"Full"\|null` | Manifest mode (`null` until the manifest is read) |
| `dryRun` | `false` | Always false; the GUI's status type ignores it |
| `fromCommit` | 40 hex \| `null` | Manifest `baseline.commit` |
| `toCommit` | 40 hex \| `null` | Manifest `commit` |
| `exitCode` | integer \| `null` | Applier exit code ([host.md](host.md#apply-update)); `null` while running |
| `message` | string \| `null` | Success line (`Updated to <7 hex> in <s> s`) or the failure reason |
| `logFile` | string | This apply's log, set from the first write |
| `startedAt`, `finishedAt` | ISO 8601 UTC (ms) \| `null` | |
| `timings` | object | Integer milliseconds or `null` when not reached or not applicable: `readyMs`, `hostUpMs`, `guiConnectedMs`, `totalMs` are offsets from the applier's start (`readyMs`: the new version is up and running; `hostUpMs`: Full only, the new host answered `host.info`; `guiConnectedMs`: `host.info.guiConnects` rose; `totalMs`: the final write, after the GuiOnly crash watch); `stopMs`, `swapMs` are the durations of the stop and swap/install steps |
| `rolledBack` | boolean | `true` when a failure put every replaced file back |

<a id="apply-lock"></a>
### apply.lock

`updates\apply.lock`: one apply at a time, and no stage replacement during an apply. The applier opens it with
create + truncate, write access and share mode read for its whole run, writes one informational JSON line
(`{"pid":<applier pid>,"startedAt":"<UTC ISO 8601>","stage":"<stage dir>"}`), and closes and deletes it after the
final `status.json` write (before the best-effort checkout fast-forward, which runs without it).
It is **held** while the file exists and an open with share mode none fails with `ERROR_SHARING_VIOLATION` (32); a
leftover file nobody holds is free. `Write-UpdateStage` opens it with share mode none and delete-on-close for the few
milliseconds of the stage rename (and fails while the applier holds it). An applier whose open fails with a sharing
violation or access denied retries for 1 s (that brief hold), then exits 6.

<a id="update-prev"></a>
### prev\

`updates\prev\<dest>`: the installed files the last swap replaced, kept as hard links made before the replace (copies
when the data dir is on another volume or linking fails); `prev\<dest>.in-use`: an installed file a running process
still mapped, renamed aside instead of replaced. The applier empties it before pre-staging (after validation; the old
directory is renamed to `prev.old-<applier pid>` and deleted, together with leftovers of earlier applies, only when the
apply is over: deleting executables meanwhile slowed the swap by seconds), so it holds one apply's files; unchanged
files are not in it. A failed apply puts them back; a successful one leaves them for a manual rollback (stop the app,
copy `prev\<dest>` over `<install dir>\<dest>`). Installer applies leave it empty.

`updates\restore-backup\`: a Full apply's copy of the [restore manifest](#restore-manifest) directory (same files,
each rewritten with a fresh user-only DACL, manifest last), taken after the restore quit and before the new host
starts and consumes `restore\`. A rollback after the new host started copies it back to `restore\`, so the previous
version restores the original snapshot. Deleted after a successful apply; replaced by the next Full apply (absent
when no host saved a restore).

<a id="restore-manifest"></a>
### Restore manifest

`<data dir>\restore\manifest.json` plus optional `shell-<oldPtyId>.bin` beside it (`restore.rs`). Only
[`host.quit`](#host-quit) with `restore: true` writes them. A save removes the previous `restore\`, writes the shell
files, then atomically writes the manifest **last**, as the commit point. Each file uses a fresh user-only DACL via
`write_private_atomic`: terminal output can contain secrets. Shell files are raw retained output, at most 1 MiB each;
there is no omp TUI scrollback file.

Manifest object (camelCase):

| Field | Type | Meaning |
|---|---|---|
| `v` | number | Format version, `1` |
| `id` | string | 16 random bytes, base64url without padding; report id |
| `savedAt` | number | Epoch ms |
| `hostFile` | string | Saving host's absolute `host.json` path |
| `testMode` | boolean | Whether the saving host used `OMP_DESKTOP_HOST_FILE` |
| `commit` | string or null | Saving host's build commit (diagnostic, not a compatibility guard) |
| `nextPtyId` | number | Next id in the saving host, including ids of already-exited PTYs |
| `selected` | string or null | Selected live instance from a focused GUI, else any selected GUI; newest connection wins a tie |
| `idle` | `{waitedMs: number, timedOut: boolean}` or null | Quit client's wait diagnostics |
| `ptys` | array | Non-exited host-owned PTYs, ascending `ptyId`; entries tagged by `kind` below |

omp entry:

| Field | Type | Meaning |
|---|---|---|
| `kind` | `"omp"` | Entry tag |
| `ptyId` | number | Old u32 PTY id |
| `cwd` | string | Spawn cwd, not a later in-process working-directory change |
| `cols`, `rows` | number | Saved u16 terminal dimensions |
| `profile` | string | Spawn profile (defaults to `default` when unavailable) |
| `instanceId` | string or null | Joined instance at capture, including the starting `pty:<id>` form |
| `sessionId` | string or null | Session row's id, else bridge id |
| `sessionFile` | string or null | Bridge journal path; does not guarantee that the file exists |
| `title` | string or null | Session row's name |
| `busy` | boolean | Row's busy value; unknown becomes false |
| `inputRequired` | boolean | Row's input-required value; missing row becomes false |

shell entry:

| Field | Type | Meaning |
|---|---|---|
| `kind` | `"shell"` | Entry tag |
| `ptyId` | number | Old u32 PTY id |
| `cwd` | string | Spawn cwd |
| `cols`, `rows` | number | Saved u16 terminal dimensions |
| `scrollback` | string or null | Exactly `shell-<ptyId>.bin`, or null for empty/unavailable output |
| `truncated` | boolean | Ring evicted older output (total bytes exceeded retained bytes) |

Startup reads the manifest and recognized shell files into memory, then deletes `restore\` **before** spawning.
Missing/unreadable manifests trigger leftover cleanup. Malformed JSON/schema, a version other than 1, a different
`hostFile` (case-insensitive comparison), a different `testMode`, age over 7 days, or a timestamp over 5 minutes in
the future discards the manifest. If deleting the directory fails, this startup discards the restore rather than
risk replaying it. A shell gets no saved output when its filename is not the exact expected name, the file is
missing/unreadable/not a file, or it exceeds 1 MiB; other entries can still restore. The build commit is not compared.
The id reservation and restore behavior are described in [host.md#upgrade-restore](host.md#upgrade-restore).

### Overlays

Config overlays passed to every host-spawned omp via `--config` (`main.rs` `omp_overlay`; rewritten at startup when
their content differs). `collab.relayUrl` is present only while the [local relay](host.md#local-collab-relay) runs:

| File | Content | Used for |
|---|---|---|
| `omp-overlay.yml` | `collab:`<br/>`  autoStart: control`<br/>`  relayUrl: ws://127.0.0.1:<relayPort>` | `pty.spawnOmp` with `resume` |
| `omp-overlay-new.yml` | `autoResume: false`<br/>`collab:`<br/>`  autoStart: control`<br/>`  relayUrl: ws://127.0.0.1:<relayPort>` | `pty.spawnOmp` without `resume` |

`collab.autoStart: control` makes the spawned session publish itself to the Collab registry (so it becomes a `live`
row and is linkable); `collab.relayUrl` hosts its room on the host's local relay instead of `my.omp.sh`;
`autoResume: false` keeps a "new session" from resuming the previous one.

<a id="headless-stdin"></a>
### Headless stdin

With `--headless` the host reads stdin lines (trimmed; anything else is ignored):

| Line | Effect |
|---|---|
| `quit` | Clean shutdown (no `ui.quit`, no restore) |
| `relay drop-upstream` | TEST ONLY, test hosts (`OMP_DESKTOP_HOST_FILE` override) only; ignored by the real host. Abruptly closes every upstream `my.omp.sh` connection of the local relay (`RelayHandle::drop_upstream_all`), which then reconnects as after a network drop |

## Collab usage

The host reads OMP's Collab **local discovery registry** read-only (`crates/omp-registry`); it never writes, prunes
or repairs registry files. Upstream behavior: `omp://collab.md` ("Listing active local hosts").

- Directory: `<base config root>\run\collab-hosts\` where the base config root is `<home>\<PI_CONFIG_DIR or .omp>`
  and `<home>` is `%USERPROFILE%`, else the profile folder Windows reports (`omp-registry/src/paths.rs`; no fallback
  to the working directory). Shared by all profiles.
- Metadata file `<entryId>.json` (`metadata.rs` `parse_metadata`): `version` (only `1` is queried), `instanceId`
  (`[a-z0-9-]{8,64}`), `pid` (positive integer), `endpoint` (named pipe path), `createdAt`, `token` (local IPC bearer
  secret; redacted from `Debug`, never logged). Unknown fields are ignored; invalid files are skipped.
- One request per pipe connection, one LF-terminated JSON line each way; responses above 64 KiB are rejected
  (`client.rs`):

  | Op | Request | Success response |
  |---|---|---|
  | snapshot | `{"op":"snapshot","v":1,"token":"<metadata token>"}` | `{"ok":true,"v":1,"snapshot":{instanceId, generation, pid, sessionId, sessionName, cwd, model, startedAt, participants, relayConnected, inputRequired, busy?, access}}` |
  | link | `{"op":"link","access":"view"\|"control","generation":N,"v":1,"token":"…"}` | `{"ok":true,"v":1,"url":"<capability URL>"}` |

  Failure: `{"ok":false,"error":"<code>"}` (e.g. `stale_generation`, `access_unavailable`). A snapshot is accepted only
  if its `instanceId` and `pid` match the metadata file; a missing `busy` means unknown.
- Polling cadence, liveness and dedup rules: [host.md](host.md#registry-polling).
- `session.link` turns a listed row into a capability URL for the GUI; the GUI's `packages/collab-client` joins the
  room as a Collab guest with it ([gui.md](gui.md#collab-client)). Host-spawned sessions publish because of the
  [overlays](#overlays).

## Anonymous feedback

Desktop uses HTTPS, not the host socket. No authentication header is required from the reporter. POST requests must include a content length. The public service fixes the destination to `JohnnyBoy2001/omp-desktop`.

| Operation | Request | Success |
|---|---|---|
| `POST /v2/reports` | JSON `{text, requestId, count}`. Nonblank text up to 60,000 UTF-16 units, fresh lowercase UUID v4 and nonnegative screenshot count. | `{number}`: GitHub issue number. |
| `POST /v2/screenshots` | One PNG or JPEG body ≤10 MiB. `X-Feedback-Id`: original private request ID; `X-Feedback-Issue`: returned issue; `X-Feedback-Index`: one-based position up to `count`. | `{number}`: GitHub comment ID. |
| `GET /images/<sha256>` | Lowercase hex SHA-256 of the original bytes. | Public image with fixed PNG/JPEG type. |
| `GET /health` | No body. | 204 when the service credential is configured; 503 otherwise. Does not test GitHub permissions. |

Keep the random ID in the open dialog, not in URLs or logs. The issue starts with `<!-- omp-desktop-feedback:v2 HASH COUNT -->`, where HASH is SHA-256 of the ID. Each image comment starts with `<!-- omp-desktop-screenshot:v2 HASH INDEX -->`. The queue only accepts the complete set from the issue author. A writer approves a specific snapshot with an unedited `/approve-feedback DIGEST` comment; the snapshot digest covers the issue identity, title, body, and ordered image comments, not the private ID.

Replaying the same submission or slot returns its previous result. Changed content is rejected (409). Invalid requests return 400, 403, 413 or 415; quota exhaustion returns 429 or 507. A 502 or 503 can indicate uncertain publication. Retry with the same ID: the service checks GitHub rather than blindly repeating an uncertain write.
