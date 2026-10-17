# Session-preserving host upgrades via a separate PTY-holder process

**Status:** PTY holder planned, not current behavior. Upgrade-time restore is implemented separately (recovery, not
process preservation). **Size estimate:** medium–large.

Existing-code references name functions and types (checked against `7175a92`), not line numbers.
When implemented, update the matching docs in [`docs/`](../docs/README.md) (see [`AGENTS.md`](../AGENTS.md)).

## Problem

- **Where:** the host owns the Windows ConPTY through `portable-pty` 0.9
  (`crates/omp-pty/Cargo.toml`). `PtyManager::spawn` in `crates/omp-pty/src/manager.rs` opens it (`openpty`), takes
  the output reader and input writer, spawns the child, retains the master, writer and child killer in its `Pty`
  record, and gives the child handle to `wait_thread`. The same manager owns the scrollback ring (`Stream`,
  `read_thread`).
- **Lifetime:** each child is assigned a `KILL_ON_JOB_CLOSE` job
  (`crates/omp-pty/src/job.rs` `Job::assign`), whose handle is closed when the `Job` is dropped.
  Job assignment is best-effort today (`manager.rs` `assign_job`); failure is logged, not fatal.
  Independently, Microsoft's [ClosePseudoConsole documentation](https://learn.microsoft.com/windows/console/closepseudoconsole)
  says closing the pseudoconsole sends `CTRL_CLOSE_EVENT` to attached clients, and the
  [session-lifetime guide](https://learn.microsoft.com/windows/console/creating-a-pseudoconsole-session#ending-the-pseudoconsole-session)
  states that closing the session terminates its attached applications and attached descendants.
- **Upgrade boundary:** Windows cannot overwrite the running host executable. PREINSTALL now runs the installed
  host's `--quit --restore` with an idle wait, then force-stops installed GUI/host images with Restart Manager
  (`app/src-tauri/nsis/hooks.nsh`, `OMP_STOP_APP_FOR_UPGRADE`). PREUNINSTALL uses plain quit without capture.
  Host/bridge upgrades still end every GUI-started OMP process and shell terminal.
- **Implemented recovery:** `crates/omp-desktop-host/src/restore.rs` captures a one-shot restore and saved shell
  output before shutdown. The next host resumes OMP with `--resume` through `hub.rs::spawn_omp` only when a journal
  exists (otherwise skips), reopens shells with earlier output plus an update separator in scrollback, and reserves
  new PTY ids. `app/src/state/restore.ts` gates inventory while panel state and selection are remapped. See
  [host restore behavior](../docs/host.md#upgrade-restore), [GUI remap](../docs/gui.md#upgrade-restore), and
  [upgrade caveats](../docs/release-and-install.md#upgrade-any-change-outside-the-gui). Protocol and file formats live
  only in [protocol.md](../docs/protocol.md#restore-manifest).
- **Remaining impact:** restore recovers saved conversations and terminal output, not the old process: an
  in-flight turn, OMP in-memory state (background jobs, MCP processes and Collab links), shell variables and running
  shell commands are lost. A PTY holder is still needed for session-preserving host replacement.

## Proposal

A small, rarely-changing **`omp-pty-holder-v<N>.exe`** owns the ConPTY handles, input/output pipes, child handles,
per-child jobs and scrollback. The host becomes its client rather than the PTY owner. The holder must remain
independent of the host's process lifetime; restarting the host must only detach its connection, not kill PTYs.

Expose a **versioned named-pipe API** for `spawn`, `write`, `resize`, `kill`, `list`, `attach-stream` and `scrollback`.
These are proposed operations, not an existing protocol. Retain PTY identities and adoption metadata across host
restarts (PID, kind, cwd, profile, size and exit state). The holder continues draining output and retaining it when
no host is attached; detached terminal-query handling must continue too (the current read/query path is
`crates/omp-pty/src/manager.rs` `read_thread` and `Pty::answer_queries`).

On startup the host authenticates, lists surviving PTYs and re-adopts them before publishing its session list.
Live sessions already match OMP PTYs by PID (`crates/omp-desktop-host/src/sessions.rs` `merge`); surviving
processes keep their PIDs. Bridges already re-read `host.json` on connection attempts and reconnect when it is
rewritten (`bridge/omp-desktop-bridge.ts` `DesktopBridge` `#connect`, `#scheduleReconnect`, `#ensureWatcher`). The
proposed holder keeps OMP alive so that existing reconnection path can run, rather than requiring a new OMP process
and a resumed conversation.

```mermaid
flowchart LR
    GUI[GUI] <-->|WebSocket| Host[Replaceable host]
    Host <-->|Versioned named pipe| Holder[PTY holder vN]
    Holder <-->|ConPTY and jobs| Children[Live OMP and shells]
    OMP[OMP bridge] <-->|Reconnect via host.json| Host
```

## Install / upgrade

- **Versioned filename:** ship the holder as `omp-pty-holder-v<N>.exe`. A compatible host upgrade stops and replaces
  only the host and GUI; it must leave the live holder and its executable alone. Reuse an unchanged holder binary;
  ship a changed holder under a new versioned name rather than overwrite a running image.
- **Adoption and retirement:** the replacement host reconnects to compatible holders. An old holder keeps running
  until its last PTY exits, then exits itself. Installing a newer holder must not terminate an older holder's live
  PTYs merely to replace a file.
- **Single instance:** allow one holder per protocol version **and current-user / host-file scope**, not a single
  global holder. Different protocol versions can coexist while an old version drains.
- **Breaking changes:** a holder/protocol change that the new host cannot adopt remains a destructive upgrade;
  deliberately stop the incompatible holder and fall back to the implemented [upgrade restore](../docs/host.md#upgrade-restore).
  Do not describe that case as preserving in-flight work. The first move from host-owned PTYs also needs this fallback.
- **Shutdown distinction:** separate upgrade-time host detachment from explicit session kill and final app shutdown.
  Install and uninstall already have separate macros (`OMP_STOP_APP_FOR_UPGRADE` and `OMP_STOP_APP` in `hooks.nsh`),
  but both still stop host-owned processes. The holder implementation must make compatible upgrades detach while
  retaining a deliberate uninstall/kill policy. Non-updater uninstall currently deletes pending restore data.

## Security

- Give the holder pipe a protected ACL granting access only to the current user, following
  `UserOnlySecurity` in `crates/omp-desktop-host/src/win.rs`.
- Require a token in addition to the ACL, like the host endpoint's `host.json` token. Its lifetime must span host
  replacements: a new host needs authenticated discovery of the existing holder, not a fresh unrelated token.
  Protect any discovery file with the same user-only file policy as `host.json`
  (`crates/omp-desktop-host/src/secrets.rs` `write_private_atomic`). Never print, log or document secret values.
- Scope discovery and authentication to the isolated host-file identity as well as protocol version; a test host
  must never adopt or control production PTYs.

## Rejected alternative: live handle handoff between hosts

Job, pipe and process handles can be duplicated into another process with
[DuplicateHandle](https://learn.microsoft.com/windows/win32/api/handleapi/nf-handleapi-duplicatehandle#remarks).
That does not provide a documented transfer of the opaque `HPCON` pseudoconsole reference:
[ResizePseudoConsole](https://learn.microsoft.com/windows/console/resizepseudoconsole) needs the active `HPCON`,
not just the child or pipe handles. Reconstructing it in the replacement host would rely on undocumented ConPTY
internals [INFERENCE: the documented APIs provide no cross-process `HPCON` handoff]. Keep the owning process alive
instead of depending on that representation.

## Work items / open questions

- **Scrollback ownership:** move the existing byte ring into the holder (`crates/omp-pty/src/scrollback.rs`
  `Scrollback`). Decide whether it remains memory-only, its retention limits, and whether the host has any cache.
  Preserve the current gap-free snapshot-to-stream attachment contract (`PtyManager::subscribe`) across the pipe
  boundary.
- **Holder crash semantics:** retain the job's kill-on-close behavior. A holder crash still ends its attached
  process trees; define how the host detects the loss and uses restore. This is host-upgrade preservation, not
  survival of a holder crash or Windows restart. Decide how failed job assignment should affect this guarantee.
- **Test isolation:** use one holder namespace per absolute `OMP_DESKTOP_HOST_FILE` and protocol version. Follow
  the existing path-isolated mutex/data-dir convention (`crates/omp-desktop-host/src/config.rs` `Paths::from_env`,
  `Paths::mutex_name`); never attach an isolated test host to the user's holder.
- **`--test-only-own`:** the current filter accepts a row with a PTY ID or a bridge authenticated to that host
  (`crates/omp-desktop-host/src/sessions.rs` `retain_own`; flag contract in `config.rs` `USAGE`). Define adopted
  PTYs as owned only within the same isolated holder scope, and preserve filtering and test-only launch flags when
  the host delegates spawning. Host replacement must not widen access to other sessions.
- **Stale holders:** define discovery-file cleanup after crash, removal of retired executable versions, and idle
  self-exit without racing a new spawn. Never clean up a live holder just because its host is temporarily absent.
- **Isolated checks to add when implementing:** retain the same OMP and shell PIDs across host replacement;
  preserve an in-flight turn and background/MCP processes; reattach output with scrollback and resize; exercise
  compatible and breaking holder versions, crash recovery, and two independent test-host namespaces. Do not use
  the user's real host, GUI or sessions for these checks.
