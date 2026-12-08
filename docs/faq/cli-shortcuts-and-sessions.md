# Keybindings, Sessions, Collab & Skills (OMP CLI)

[← Back to FAQ Index](./README.md) · Prev: [Tools, Workflows & Browser Relay](./cli-tools-and-workflows.md) · Next: [OMP Desktop Workspace →](./desktop-workspace.md)

Once you learn five core shortcuts and the session picker, OMP feels instant. Most shortcuts carry over identically into OMP Desktop.

![Keybindings Cheat Card — Shared, CLI-Only & Desktop-Only](./assets/keybindings-cheat-card.svg)

---

## 1. Essential CLI Keybindings

Run **`/hotkeys`** inside any `omp` session to view your live active bindings.

| Shortcut | Action | Notes |
|---|---|---|
| **`Ctrl+P`** / **`Ctrl+Shift+P`** | Cycle role models forward / backward | Cycles `default`, `smol`, `slow`, custom roles |
| **`Alt+P`** | Pick a model temporarily | Session-only; type `@` for quick roles |
| **`Alt+M`** | Open Model Hub & assign roles | Persists to `~/.omp/agent/config.yml` |
| **`Shift+Tab`** | Cycle thinking effort | `off` · `low` · `medium` · `high` · `xhigh` · `auto` |
| **`Alt+Shift+P`** | Toggle Plan mode | Read-only planning turn |
| **`Alt+A`** | Open Agent Hub | Watch, steer, revive, or kill subagents |
| **`Ctrl+Q`** / **`Ctrl+Enter`** | Queue a follow-up message | Use `Ctrl+Q` on Windows Terminal (`Ctrl+Enter` is swallowed) |
| **`Alt+Up`** / **`Shift+Up`** | Dequeue a queued message back into the editor | Edit before it sends |
| **`Ctrl+O`** / **`Ctrl+Shift+O`** | Expand tool output / cycle tool verbosity | Detailed → concise → hidden |
| **`Ctrl+R`** | Search prompt history | Persistent across sessions |
| **`Ctrl+G`** / **`Alt+G`** | Edit prompt (or `local://` file) in `$EDITOR` | Great for long specs |
| **`Alt+V`** (Windows) / **`Ctrl+V`** | Paste clipboard image | Use `Alt+V` in Windows Terminal |
| **`Ctrl+C`** then **`Up`** | Recover an accidentally cleared draft | Keeps up to 100 unsent drafts in memory |

### Customize keybindings
Remap any action in `~/.omp/agent/keybindings.yml` (set to `[]` to disable):

```yaml
app.model.cycleForward: Ctrl+P
app.model.selectTemporary: Alt+P
app.plan.toggle: Alt+Shift+P
app.history.search: []
```

Want Vim editing in the prompt? Enable `tui.vimMode: true` in `/settings` (Interaction → Input).

---

## 2. Session Finder, Resume & Branching (`/tree`)

Never lose context when switching tasks or experimenting:

```sh
omp -c                      # continue the most recent session immediately
omp -r                      # open the interactive session resume picker
omp --no-session "quick q"  # ephemeral one-off, nothing saved to disk
omp --profile work          # isolated auth, sessions, and config under ~/.omp/profiles/work
```

**Power keys inside the `omp -r` resume picker:**
- **`Alt+K`** / **`Alt+Shift+K`** — **Pin** / unpin important sessions to the top of the list (stays pinned during search).
- **`Alt+E`** — Toggle the **session family fork graph** (shows rewinds, edits, and retries).
- **`Backspace` / `Delete`** — Delete the selected session (when not typing a search query).

**Inside a session:**
- Run **`/tree`** to jump to any earlier turn or branch a conversation in a new direction without losing the original path. Press **`Alt+B`** to toggle between the visual branch graph and entry list.

---

## 3. Live Session Sharing (`/collab` + QR Code)

Share a live session with a teammate—or open it on your phone—with client-side encrypted frames:

- **`/collab`** — Read-write link + QR code (teammates join via `omp join <link>` or browser at `my.omp.sh`).
- **`/collab view`** — Read-only link + QR code anyone can watch without steering your agent.

![OMP TUI showing /collab view with join command, browser link, and QR code](https://omp.sh/clips/collab-poster.webp)

*Real OMP TUI capture: `/collab view` prints a shareable browser link and scannable QR code.*

---

## 4. Skills & Zero-Migration Ecosystem Compatibility

OMP automatically reads the project conventions your team already committed—no migration scripts required:

| Existing config in your repo | How OMP uses it |
|---|---|
| `AGENTS.md` / `CLAUDE.md` | Loaded automatically as project instructions. |
| `.claude/` (skills, commands, MCP) | Skills, slash commands, and MCP servers load natively on first launch. |
| `.omp/skills/` & `~/.omp/agent/skills/` | OMP skills resolved on demand via `skill://<name>`. |
| `.codex/` / `opencode.json` / `.agents/` | Picked up automatically when present in the repo. |

You can also install Claude Code marketplace plugins directly:

```text
/marketplace add anthropics/claude-plugins-official
```

[← Back to FAQ Index](./README.md) · Prev: [Tools, Workflows & Browser Relay](./cli-tools-and-workflows.md) · Next: [OMP Desktop Workspace →](./desktop-workspace.md)
