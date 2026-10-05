# Protocols and data files

Wire-level reference for every interface the OMP Desktop host speaks: the Host⇄GUI WebSocket (JSON requests,
events, binary PTY frames), the Host⇄bridge named pipe (NDJSON), the host's data files, and the parts of OMP's
Collab local registry the host consumes. This is the only place message shapes are specified; other docs link here.
Behavior behind the messages (merging, toasts, unread, PTY lifecycle) lives in [host.md](host.md); bridge-side
semantics (which OMP API each method drives) live in [bridge.md](bridge.md).

**Source of truth**

| Interface | Code |
|---|---|
| WebSocket server, methods, errors, binary frames | `crates/omp-desktop-host/src/ws.rs` (`dispatch`, `Conn::request`, `check_handshake`, `pty_frame`) |
| Event emission | `crates/omp-desktop-host/src/hub.rs` (`Hub::emit`, `recompute`, `bridge_event`, `activate`), `ws.rs` (`ui.quit`) |
| Wire types | `crates/omp-desktop-host/src/sessions.rs` (`LiveSession`), `ptys.rs` (`PtyInfo`), `crates/omp-history/src/lib.rs` (`PreviousSession`), `crates/omp-history/src/transcript.rs` (`Transcript`) |
| Bridge pipe (host side) | `crates/omp-desktop-host/src/bridge.rs` |
| Bridge pipe (bridge side) | `bridge/omp-desktop-bridge.ts` (`DesktopBridge`, `#state`, `#call`) |
| Data files | `crates/omp-desktop-host/src/main.rs` (`start`, overlays), `settings.rs`, `unread.rs`, `secrets.rs` |
| Collab registry client | `crates/omp-registry/src/{metadata,client,registry,snapshot}.rs` |
| GUI client (consumer) | `app/src/host/client.ts`, `app/src/host/types.ts`, `app/src-tauri/src/host_bootstrap.rs` |

Last verified against commit `e41224a`.

```mermaid
flowchart LR
  GUI["GUI<br/>Tauri host_bootstrap.rs + webview client.ts"] -->|"WebSocket ws://127.0.0.1:port/v1<br/>JSON + binary PTY frames"| Host["omp-desktop-host"]
  Act["second host process<br/>--activate / --open / --quit"] -->|"same WebSocket<br/>client=activation"| Host
  Bridge["omp-desktop-bridge.ts<br/>inside each omp TUI"] -->|"named pipe NDJSON<br/>HMAC mutual auth"| Host
  Host -->|"one-shot NDJSON per request<br/>snapshot / link"| Reg["omp Collab registry endpoints<br/>~/.omp/run/collab-hosts/*.json"]
  Host -.->|"writes"| HJ[("host.json")]
  GUI -.->|"reads v, pid, port, token"| HJ
  Bridge -.->|"reads v, bridgePipe, bridgeSecret"| HJ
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
  | `Origin`, **if present**, is one of `http://tauri.localhost`, `https://tauri.localhost`, `tauri://localhost`, `http://localhost:1420` (`ALLOWED_ORIGINS`) | HTTP 403 |

  A missing `Origin` is accepted (non-browser token holders such as the second host process).
- Query parameter `client=activation` marks a short-lived second host process (`activation.rs`). Such a connection is
  not counted as a GUI: it does not trigger the first history scan, does not make `Hub::activate` emit events instead
  of launching the GUI, and never receives `ui.quit`. It still receives broadcast events while open.
- Who connects:
  - GUI: the Tauri command `host_endpoint` (`app/src-tauri/src/host_bootstrap.rs`) reads `host.json`, accepts it only
    if `v == 1`, `pid` is alive and `port` accepts a TCP connection, and launches `omp-desktop-host.exe --background`
    when not (never when `OMP_DESKTOP_HOST_FILE` is set) ([gui.md](gui.md#host-bootstrap)). The webview then
    connects; reconnect/backoff: [gui.md](gui.md#host-client).
  - Second host process: `--activate`, `--open` (when a host already runs) and `--quit`; see
    [host.md](host.md#gui-activation).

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
- Ordering: `pty.attach`, `pty.detach` and `ui.viewing` are handled inline, in arrival order, on the connection task.
  Every other method runs on its own task, so their responses may arrive out of request order.
- Events are broadcast to every open connection through one `tokio::sync::broadcast` channel (capacity 1024 frames).
  A connection that falls behind loses the overflowed frames and is sent a fresh `sessions.changed` instead; other
  dropped events (`bridge.event`, `pty.list`, …) are not replayed.
- Connection close detaches all of that connection's PTY attachments and forgets its `ui.viewing` state.

### Errors

Error `code` values produced by the host itself:

| Code | Raised by |
|---|---|
| `bad_request` | Missing/mistyped parameter (`<key> must be a string`, `… a non-negative integer`, `cols and rows go together`, `cols must be 1..65535`, …); `settings.set` with a non-object or a failed write; `history.transcript` `limit: 0`; request without `m` |
| `unknown_method` | Method name not in the table below |
| `not_found` | Unknown live session (`session.link`, `bridge.call`); session not (or no longer) in the registry (`session.link`); unknown or closed PTY (`pty.attach`, `pty.resize`, `pty.kill`); missing journal file (`history.transcript`) |
| `no_bridge` | `bridge.call` on a row without a connected bridge, or the bridge vanished before the request was sent |
| `bridge_closed` | Bridge disconnected while a `bridge.call` was pending |
| `timeout` | Bridge did not answer within the host deadline (see [`bridge.call`](#bridge-call)) |
| `bridge_error` | Bridge answered `ok:false` without an error code |
| `spawn_failed` | `pty.spawnOmp` / `pty.spawnShell` validation or process start failure (message has the cause) |
| `transcript_failed` | `history.transcript` failure other than a missing file (bad path, not a journal, outside known stores, no header) |
| `stale_generation`, `access_unavailable`, `unreachable`, other registry codes | `session.link` (see [Collab usage](#collab-usage)) |
| `internal` | Serialization or task-join failure |

`bridge.call` additionally passes the bridge's own error codes through unchanged (see [Bridge methods](#bridge-methods)).

### Methods

| Method | Params | Result |
|---|---|---|
| [`sessions.list`](#sessions-list) | – | `{live: LiveSession[]}` |
| [`session.link`](#session-link) | `{instanceId}` | `{url, access, generation}` |
| [`bridge.call`](#bridge-call) | `{instanceId, method, params?}` | bridge `result` |
| [`pty.spawnOmp`](#pty-spawnomp) | `{cwd, profile?, resume?, cols?, rows?}` | `{ptyId}` |
| [`pty.spawnShell`](#pty-spawnshell) | `{cwd, cols?, rows?}` | `{ptyId}` |
| [`pty.list`](#pty-list) | – | `PtyInfo[]` |
| [`pty.attach`](#pty-attach) | `{ptyId, cols?, rows?}` | `null` (scrollback frames first) |
| [`pty.detach`](#pty-detach) | `{ptyId}` | `null` |
| [`pty.resize`](#pty-resize) | `{ptyId, cols, rows}` | `null` |
| [`pty.kill`](#pty-kill) | `{ptyId}` | `null` |
| [`history.list`](#history-list) | `{query?, offset?, limit?}` | `{items: PreviousSession[], total}` |
| [`history.transcript`](#history-transcript) | `{path, before?, limit?}` | `Transcript` |
| [`settings.get`](#settings-get) | – | settings object |
| [`settings.set`](#settings-set) | `{settings}` | `null` |
| [`ui.viewing`](#ui-viewing) | `{instanceId, focused}` | `null` |
| [`host.info`](#host-info) | – | `{version, pid, ompPath, bridgePath, dataDir}` |
| [`host.activate`](#host-activate) (internal) | `{instanceId?}` | `null` |
| [`host.quit`](#host-quit) (internal) | – | `null` |

`cols`/`rows` everywhere: integers 1..65535; give both or neither (`null` counts as absent).

<a id="sessions-list"></a>
#### `sessions.list`

Returns the current merged live list `{live: LiveSession[]}` ([LiveSession](#livesession)), already filtered by
`--test-only-own` when the host runs with it.

<a id="session-link"></a>
#### `session.link`

Params `{instanceId: string}`. Returns a Collab browser deep link for the row: `{url: string, access: "view"|"control",
generation: number}`. The host requests the link with the row's **published** access level and current generation
from the registry snapshot, so a view-only published session yields a view link.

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

The GUI client's default request timeout is 60 s (`app/src/host/client.ts` `DEFAULT_TIMEOUT_MS`) and
`bridgeCall` (`app/src/host/index.ts`) does not override it, so a GUI `compact` that runs longer than 60 s is
reported as `timeout` by the GUI while the host keeps waiting up to 300 s.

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
resume outside its test dirs, process start failure).

<a id="pty-spawnshell"></a>
#### `pty.spawnShell`

Params `{cwd: string, cols?, rows?}`. Starts PowerShell (`-NoLogo`) in a host-owned ConPTY with 1 MiB scrollback.
Returns `{ptyId}`. Errors: `bad_request`, `spawn_failed`.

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

Params `{settings: object}`. Replaces the whole file (pretty-printed, atomic write) and the host's cached copy.
`bad_request` when `settings` is missing or not an object, or the write fails.

<a id="ui-viewing"></a>
#### `ui.viewing`

Params `{instanceId: string|null, focused: boolean}` (`instanceId` absent = `null`). Declares what this connection
shows: the selected live session and whether the window is focused and visible. Per connection; replaced by each
call; dropped when the connection closes. A session that becomes viewed loses its unread mark
([host.md](host.md#unread)). The GUI re-sends its last value after every reconnect.

<a id="host-info"></a>
#### `host.info`

Returns `{version: string, pid: number, ompPath: string|null, bridgePath: string|null, dataDir: string}`.
`version` is the crate version (`CARGO_PKG_VERSION`); `ompPath`/`bridgePath` are the currently resolved paths
(`null` when not found).

<a id="host-activate"></a>
#### `host.activate` (internal)

Params `{instanceId?: string|null}`. Used by a second host process (toast click, `--open`). If a GUI is connected the
host emits [`ui.openSession`](#event-ui-opensession) (with an id) or [`ui.show`](#event-ui-show) (without); otherwise
it launches the GUI executable. Returns `null`.

<a id="host-quit"></a>
#### `host.quit` (internal)

No params. Used by `omp-desktop-host --quit` (installer hooks). Same as tray Quit: connected GUIs receive
[`ui.quit`](#event-ui-quit), host-owned PTYs are killed, and the host exits. Returns `null` before shutting down.

### Events

| Event | Payload | When |
|---|---|---|
| [`sessions.changed`](#event-sessions-changed) | `{live: LiveSession[]}` | Merged live list changed |
| [`pty.list`](#event-pty-list) | `{ptys: PtyInfo[]}` | PTY inventory changed |
| [`pty.exit`](#event-pty-exit) | `{ptyId, code: number\|null}` | A host-owned PTY's child exited |
| [`bridge.state`](#event-bridge-state) | `{instanceId, state: BridgeState}` | Bridge authenticated or pushed state |
| [`bridge.event`](#event-bridge-event) | `{instanceId, event: {name, …}}` | Bridge event routed to a row |
| [`ui.openSession`](#event-ui-opensession) | `{instanceId}` | Activation with a session while a GUI is connected |
| [`ui.show`](#event-ui-show) | `{}` | Activation without a session while a GUI is connected |
| [`ui.quit`](#event-ui-quit) | `{}` | Host is quitting via tray Quit or `host.quit` |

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
only the latest per `name`) and emitted after the next `sessions.changed` that joins the bridge to a row.

<a id="event-ui-opensession"></a>
#### `ui.openSession`

`{instanceId}`: show the main window and open that live session (toast click). Broadcast to every connection.

<a id="event-ui-show"></a>
#### `ui.show`

`{}`: show/focus the main window (tray Open, `omp-desktop-host --open` against a running host).

<a id="event-ui-quit"></a>
#### `ui.quit`

`{}`: sent to each GUI connection right before the host closes it, only when shutdown was requested by tray Quit or
`host.quit` (not Ctrl+C or a headless `quit` line). The GUI exits so it does not relaunch the host.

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
| `pid` | number | omp process id | PTY child pid |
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
| `ptyId` | number\|null | Host PTY whose child pid matches | The PTY |
| `status` | `"live"\|"starting"` | `"live"` | `"starting"` |
| `unread` | boolean | Unread mark of `sessionId` ([host.md](host.md#unread)) | `false` |

Bridge join: registry row ⇐ the most recently authenticated bridge with the same `pid` **and** `sessionId`; starting
row ⇐ the most recently authenticated bridge with that pid.

#### PtyInfo

| Field | Type | Meaning |
|---|---|---|
| `ptyId` | number | Host PTY id (from 1, never reused within a host run) |
| `pid` | number | Child pid (`0` if unknown) |
| `kind` | `"omp"\|"shell"` | Spawned by `pty.spawnOmp` / `pty.spawnShell` |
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

## Host-bridge named pipe

### Bridge transport

- Pipe `\\.\pipe\<bridgePipe>` from [`host.json`](#host-json); the host is the server, the bridge
  (`bridge/omp-desktop-bridge.ts`) the client. Pipe instances carry a protected DACL granting only the current user
  (`D:P(A;;GA;;;<user SID>)`) and reject remote clients; the first instance is created with
  `FILE_FLAG_FIRST_PIPE_INSTANCE`, so a name clash fails host startup.
- Framing: one JSON object per LF-terminated line (UTF-8; the host strips a trailing CR). Host limit 4 MiB per line
  (larger closes the connection); the bridge drops the connection when its unterminated inbound buffer exceeds
  1 MiB characters.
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
  Note over B,H: ready - requests, state pushes, events, 1 Hz cost polling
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
| `model` | `{provider, id, name: string\|null}`\|null | Current model |
| `role` | string\|null | Role of the last model change |
| `thinking` | `{effective, configured, autoResolved: string\|null each, available: string[]}` | Thinking levels; without a live session `configured`/`autoResolved` are `null` and `available` is `[]` |
| `busy` | boolean | A turn is streaming |
| `queue` | `{steering: string[], followUp: string[]}` | Queued messages, each previewed to 200 chars + `…` |
| `live` | boolean | The live `AgentSession` was found in the agent registry |
| `browser` | `{mode: "default"\|"embedded"\|"relay", cdpUrl: string\|null, relay: boolean}` | Effective browser target |
| `bridge` | `{editor: boolean, pipe: string\|null}` | Native composer captured; pipe name in use |
| `v` | number | Present only in the state stored from `hello` (protocol version 1) |

The GUI's hand-written copy in `app/src/host/types.ts` differs from the wire in a few places (as of `e41224a`):
`bridge.editor` is typed `string` (wire: boolean), `bridge.pipe`, `agentDir`, `thinking.effective`/`configured` and
`model.name` are typed non-null, and `HostInfo.ompPath`/`bridgePath` are typed `string` although
[`host.info`](#host-info) sends `null` when a path is not found. Fix the types when touching those fields.

### Bridge methods

Shapes only; what each method does inside omp is in [bridge.md](bridge.md#capabilities). Common bridge errors:
`session_unavailable` (no context, or the live session is not in the agent registry), `editor_unavailable` (no
captured composer), `invalid_params`, `internal`. "Host timeout" is the `bridge.call` deadline.

| Method | Params | Result | Specific errors | Host timeout |
|---|---|---|---|---|
| `state.get` | – | BridgeState | | 30 s |
| `model.list` | – | `{models: [{provider, id, name, reasoning, thinkingLevels: string[], contextWindow: number\|null, roles: string[]}], current: {provider, id}\|null, role, roles: {[role]: selector}, resolvedRoles: [{role, selector\|null, model: {provider, id}\|null, thinkingLevel\|null}], cycleOrder: string[]}` | | 30 s |
| `model.set` | `{provider, id}` or `{role}` | `{changed, state}` / `{changed, role, state}` | `invalid_params`, `context_too_large`, `model_unavailable` | 30 s |
| `model.cycle` | `{direction?: "forward"\|"backward", via?: "editor"\|"session"}` | `{via, direction, changed, state}` | `editor_unwired` | 30 s |
| `thinking.cycle` | `{via?}` | `{via, changed, state}` | `editor_unwired` | 30 s |
| `thinking.set` | `{level: off\|auto\|minimal\|low\|medium\|high\|xhigh\|max}` | `{state}` | | 30 s |
| `command.run` | `{text: "/name args", via?}` | editor route: `{command, via: "editor", submitted: true}`; session route: `{command, via: "session", admitted, settled, forwardedToModel?, error?}` | `submit_disabled`, `composer_busy`, `editor_not_active`, `prompt_failed` | 60 s |
| `prompt` | `{text, streamingBehavior?: "steer"\|"followUp"}` | `{delivery: "turn"\|"steer"\|"followUp", admitted, settled, forwardedToModel?, error?}` | `prompt_failed` | 60 s |
| `abort` | – | `{wasBusy, restored: {steering: string[], followUp: string[]}}` | | 30 s |
| `compact` | `{instructions?: string\|null}` | `{compacted: true, tokensBefore: number\|null, tokensAfter: number\|null, state}` | `nothing_to_compact`, `compact_failed` | 300 s |
| `rename` | `{name}` | `{title, state}` | | 30 s |
| `commands.list` | – | `{commands: [{name, aliases, description\|null, allowArgs, inlineHint?, subcommands?: [{name, description\|null, usage\|null}], source, location?, path?, route: "editor"\|"session"}], counts: {[source]: number}, omitted: string[]}`; `source` ∈ `builtin`, `extension`, `custom`, `mcp_prompt`, `skill`, `file`, `template` | | 30 s |
| `snippets.list` | – | `{snippets: [{id, path, name, description, placement: "prepend"\|"append", order, body, scope: "user"\|"project", source: "inherited"\|"user"\|"project"}], dirs: {inheritedUser?, user, project}}` | | 30 s |
| `cost.get` | – | `{main, agents, total, premiumRequests, incomplete, unknownCount, sinceClear, source: "session-cost-report"\|"native"}` | | 30 s |
| `browser.setTarget` | `{mode: "embedded", cdpUrl}` \| `{mode: "relay"}` \| `{mode: "default"}` | `{mode, cdpUrl, relay, headlessTabsDropped, state}` | `settings_unavailable`; `invalid_params` unless `cdpUrl` is `http://127.0.0.1\|localhost\|[::1]:<port>` without credentials | 30 s |

`prompt`/`command.run` (session route) acknowledge at admission (or after 5 s), not at turn end; a failure after
the acknowledgement arrives later as a `prompt_error` event.

### Bridge events

The bridge emits events only while authenticated; nothing is buffered across disconnects. The "Host reaction" column
is implemented in `hub.rs` `bridge_event` (see [host.md](host.md#toasts) and [host.md](host.md#unread)).

| `name` | Fields | Host reaction |
|---|---|---|
| `agent_start` | – | – |
| `agent_end` | `willContinue: boolean`, `stopReason?: string`, `error?: string` (≤200 chars, only when `stopReason` is `"error"`) | Unless `willContinue`: marks the session unread (if not viewed). Error toast when `error` is non-null or `stopReason == "error"`; otherwise, unless `willContinue`, a "Finished" completion toast |
| `user_message` | `text` (≤200 chars + `…`) | – |
| `command` | `command: "desktop-bridge"`, `args` | – (emitted only by the `/desktop-bridge` command) |
| `prompt_error` | `message` | Error toast |
| `ask` | `title`, `toolCallId`, `agentId` | Needs-input toast "Needs input: <title>" |
| `approval` | `tool`, `toolCallId`, `agentId`, `reason?` | Needs-input toast "Approval needed: <tool>" |
| `cost` | Same fields as `cost.get` | – (pushed at most once per second, only when the payload changed) |

Every event is also forwarded to GUIs as [`bridge.event`](#event-bridge-event).

## Data files

All host data files live in the host's data dir: `%LOCALAPPDATA%\OmpDesktop\`, or the directory of
`OMP_DESKTOP_HOST_FILE` for an isolated test host. Full inventory (including logs and GUI-owned files):
[host.md](host.md#data-directory). Every JSON file below is written atomically (sibling `*.tmp-<pid>` file, then
rename).

<a id="host-json"></a>
### host.json

Endpoint and secrets of the running host. Written by `main.rs` `start` after the WebSocket listener and the first
bridge pipe instance exist; regenerated (new port, token, pipe, secret) on every host start; deleted on clean exit
only if its `pid` is still this process. The file is created with a protected DACL granting only the current user
(`secrets.rs` `write_private_atomic`).

| Field | Type | Meaning | Read by |
|---|---|---|---|
| `v` | number | Format version, `1` | GUI, bridge |
| `pid` | number | Host process id | GUI (liveness), second host process (`--quit` waits for it) |
| `port` | number | WebSocket port on 127.0.0.1 | GUI, second host process |
| `token` | string | 32 random bytes, base64url (43 chars); WebSocket bearer token | GUI, second host process |
| `bridgePipe` | string | Pipe name `omp-desktop-bridge-<16 hex>` (without `\\.\pipe\`) | bridge |
| `bridgeSecret` | string | 32 random bytes, base64url; HMAC key for the bridge handshake | bridge |
| `startedAt` | number | Host start, epoch ms | GUI (status display) |

`token` and `bridgeSecret` grant full control of the host and of every bridged omp session. Never print, log, or
copy the file's contents.

<a id="settings-json"></a>
### settings.json

GUI-owned object, stored opaquely by the host (`settings.rs`); `settings.set` replaces it whole (pretty-printed).

| Key | Type | Written by | Read by the host |
|---|---|---|---|
| `v` | `1` | GUI | – |
| `theme` | `"system"\|"dark"\|"light"` | GUI | – |
| `keybindings` | `{[actionId]: string\|null}` | GUI | – |
| `toasts` | `{ask, approval, error, completion}` booleans | GUI | Toast categories; defaults `true, true, true, false` when a key is absent |
| `guiPath` | string | manual edit | Absolute path of `omp-desktop.exe` to launch (first candidate) |
| `ompPath` | string | manual edit | Absolute path of `omp.exe` (used only if the file exists) |
| `bridgePath` | string | manual edit | Absolute path of `omp-desktop-bridge.ts` (first candidate) |

Path keys are trimmed and ignored unless absolute. Unknown keys are preserved. GUI defaults and semantics:
[gui.md](gui.md#settings).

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

### Overlays

Config overlays passed to every host-spawned omp via `--config` (rewritten at startup when their content differs):

| File | Content | Used for |
|---|---|---|
| `omp-overlay.yml` | `collab:`<br/>`  autoStart: control` | `pty.spawnOmp` with `resume` |
| `omp-overlay-new.yml` | `autoResume: false`<br/>`collab:`<br/>`  autoStart: control` | `pty.spawnOmp` without `resume` |

`collab.autoStart: control` makes the spawned session publish itself to the Collab registry (so it becomes a `live`
row and is linkable); `autoResume: false` keeps a "new session" from resuming the previous one.

## Collab usage

The host reads OMP's Collab **local discovery registry** read-only (`crates/omp-registry`); it never writes, prunes
or repairs registry files. Upstream behavior: `omp://collab.md` ("Listing active local hosts").

- Directory: `<base config root>\run\collab-hosts\` where the base config root is `%USERPROFILE%\<PI_CONFIG_DIR or
  .omp>` (`omp-registry/src/paths.rs`). Shared by all profiles.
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
