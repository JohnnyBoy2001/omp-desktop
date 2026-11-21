---
name: omp-desktop-session-links
description: 'Use when the user asks to create, launch, or name omp sessions so they appear in OMP Desktop, or to find, list, or link past or running sessions. Examples: "create one Agency-Full session per IcM", "which session worked on X?", "link yesterday''s sessions".'
---

# Create and link omp sessions

OMP Desktop opens a session when the user clicks a Markdown link to its journal file in your reply: a running session is selected, an ended one opens as a read-only transcript. Use this whenever you point the user to another session.

## Create named sessions in OMP Desktop

Use this for one-time, user-requested session creation. For scheduled or unattended runs, use `omp-desktop-automations` instead.

1. **Check for existing sessions.** Resolve the absolute working folder, profile ID, and exact requested names. Read the Desktop host's `sessions.list` and `history.list`; compare exact name, folder, and profile, not just the history search substring. Keep matches; if the user needs a live session and a match is in history, resume it rather than creating a duplicate.
2. **Start only the missing sessions.** Use `pty.spawnOmp` with the folder and profile. Save its returned PTY ID alongside the intended name. If there is no PTY ID, report that the launch could not be matched to a Desktop row; don't guess which row to rename. Do not send an initial prompt unless the user requested one.
3. **Wait, then rename.** Use `sessions.list` to find the row for that PTY ID. A starting row or a live row without a connected `bridge` is not ready. Allow up to 60 seconds for the bridge to connect, then use `bridge.call` with `rename` on that row's `instanceId`. Never rename an unrelated row. If startup times out, report the pending session; recheck it before trying another launch.
4. **Verify in Desktop.** Re-read `sessions.list` for the expected name, profile, and folder. A new empty session can be visible in the sidebar before its journal exists. Link it only after the actual `.jsonl` exists; don't send a prompt just to create the file.

Use the local Desktop host WebSocket as documented in [Host-GUI protocol](https://github.com/JohnnyBoy2001/omp-desktop/blob/main/docs/protocol.md#host-gui-websocket) (connection and auth, methods, live rows) and [Bridge methods](https://github.com/JohnnyBoy2001/omp-desktop/blob/main/docs/protocol.md#bridge-methods) (`rename`). In a checkout, read `docs/protocol.md`. Keep the host token inside the local WebSocket client; never print it, include it in a command line, or send it off loopback.

If the API or its docs aren't accessible, use OMP Desktop's **New session** dialog with the requested folder and profile, then **Rename** from the new session's row menu. Verify the name in the sidebar. Don't manufacture journals or change profile settings as a fallback.

## Find the sessions

- **`archive`** (in eval, when available): `await archive.sessions(project="*", limit=50)` lists sessions with `id`, `file` (the journal's absolute path), `title`, `project`, `modified` and, when one exists, a `recap`; `await archive.search("words", project="*")` finds matching sessions (omp 19.1+ searches titles, recaps and message text and returns session records; older omp returns matching prompts with their `session`), and on omp 19.1+ `await archive.prompts(query="words")` finds prompts only; `await archive.session(id)` gives one session's `file`. Default to the current project; use `"*"` when the request spans projects.
- **Without `archive`**: journals are `<base>\agent\sessions\<bucket>\<file>.jsonl` (default profile) and `<base>\profiles\<name>\agent\sessions\<bucket>\<file>.jsonl`, with `<base>` = `%USERPROFILE%\.omp` (`%USERPROFILE%\<PI_CONFIG_DIR>` when that is set). The first line is the `{"type":"session",…}` header with `id`, `cwd` and usually `title`. Search these files narrowly; never paste whole journals into context.

Only a journal directly inside a bucket directory is a session. Subagent journals in deeper artifact directories cannot be opened.

## Write the link

Markdown link, link text = the session title (or a short description), target = the journal path as a `file:` URL:

```markdown
[Fix relay reconnects](file:///C:/Users/me/.omp/agent/sessions/-C--work-repo-/2026-11-12T10-00-00-000Z_0f3c9a.jsonl) — repo, Nov 12
```

- `file:///` then the absolute path with **forward slashes**. Never use backslashes in the link target: Markdown drops a backslash before punctuation (`\.omp` becomes `.omp`), which breaks the path.
- Percent-encode spaces as `%20` (and `%` as `%25`, `#` as `%23`, `?` as `%3F`, `(` / `)` as `%28` / `%29`).
- The target must end in `.jsonl`; copy the path exactly from `archive` or the file listing, never construct it from an id.
- Add what helps the user pick: folder, date, a one-line recap. One session per line or table row.
