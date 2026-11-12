---
name: omp-desktop-session-links
description: Use when the user asks to find, list, or link other omp sessions (past or running), for example "find the session where I fixed the relay", "give me links to yesterday's sessions", "which session worked on X?". Formats each session as a link that OMP Desktop opens in-app when clicked.
---

# Links to omp sessions

OMP Desktop opens a session when the user clicks a Markdown link to its journal file in your reply: a running session is selected, an ended one opens as a read-only transcript. Use this whenever you point the user to another session.

## Find the sessions

- **`archive`** (in eval, when available): `await archive.sessions(project="*", limit=50)` lists sessions with `id`, `file` (the journal's absolute path), `title`, `project`, `modified` and, when one exists, a `recap`; `await archive.search("words", project="*")` finds prompts and their `session`; `await archive.session(id)` gives one session's `file`. Default to the current project; use `"*"` when the request spans projects.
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
