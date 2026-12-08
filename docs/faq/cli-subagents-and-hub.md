# Subagents, Custom Role Agents & Agent Hub (OMP CLI)

[← Back to FAQ Index](./README.md) · Prev: [Models & Roles](./cli-models-and-roles.md) · Next: [Tools, Workflows & Browser Relay →](./cli-tools-and-workflows.md)

OMP treats subagents as first-class workers: you can bind custom Markdown agents to `@role` aliases, fan them out in parallel across isolated git worktrees, let peers coordinate over an in-process IRC bus, and inspect or steer every running worker from **`Alt+A` Agent Hub**.

![How Custom Roles Wire Into Subagents & Agent Hub](./assets/subagent-role-flow.svg)

---

## 1. Step-by-Step: Create a Role-Backed Custom Subagent

Creating a reusable specialist agent takes two tiny files—and because it points at a `@role`, you can upgrade its model later in one place.

### Step 1 — Define the role in `~/.omp/agent/config.yml`

```yaml
modelRoles:
  review: openai/gpt-5.4:high
```

### Step 2 — Create the agent file

Place personal agents in `~/.omp/agent/agents/<name>.md` or repo-shared agents in `.omp/agents/<name>.md`:

```markdown
---
name: reviewer
description: Review a change for correctness, race conditions, and edge cases.
model: "@review"
memory: false
---

Review the assigned change and report concrete findings ranked by severity.
Cite exact file paths and line numbers. Do not edit files.
```

Useful frontmatter knobs:
- `model: "@review"` — Resolves through `modelRoles.review` at spawn time (accepts a fallback list too).
- `tools: read, grep, glob, lsp` — Restrict the subagent to read-only tools.
- `memory: false` — Prevents a reviewer from recalling the implementer's notes so the review stays independent.
- `skills: [review-*]` — Narrow which parent skills the subagent inherits.
- `mcp: [github]` or `mcp: none` — Scope which MCP servers the subagent can see.
- `blocking: true` — Force the parent to wait inline even when async tasks are enabled.

### Step 3 — Call it directly from your prompt

Just ask OMP by name—it discovers new agent files automatically without restarting:

```text
Spawn the reviewer agent on my uncommitted changes and a scout agent to find all callers of AuthBroker.
```

---

## 2. Parallel Fan-Out & Peer IRC Coordination

When OMP splits a multi-module job across `task` workers:
- **Isolated worktrees** (`isolated: true`): each worker edits its own workspace without colliding with siblings, then merges patches back cleanly.
- **In-process IRC bus**: sibling agents can DM each other (`write agent://<peer>`) to agree on shared interfaces instead of duplicating work.
- **Typed outputs & artifacts**: every subagent saves its full output to `agent://<id>` (and JSON fields at `agent://<id>/key/0`) and its concise transcript to `history://<id>`.

![OMP TUI showing parallel task subagents coordinating over IRC](https://omp.sh/clips/irc-poster.webp)

*Real OMP TUI capture: two parallel subagents (`ComponentsExports` and `RoutesExports`) running concurrently with cost, duration, and IRC coordination.*

---

## 3. Step-by-Step: Watch, Steer, Revive & Kill with Agent Hub (`Alt+A`)

Press **`Alt+A`** at any time (in both OMP CLI and OMP Desktop) to open **Agent Hub** without interrupting the main session.

### What you see in the Roster
- Live status (`● running`, `● idle`, `○ parked`, `■ aborted`)
- Model role chip (`SMOL`, `REVIEW`, resolved model + effort)
- Per-agent cost, active time, request count, tool count, and token usage

### Essential Agent Hub Controls

| Key | Action |
|---|---|
| **`Alt+A`** | Open or close Agent Hub |
| **`↑` / `↓`** or **`j` / `k`** | Select a subagent |
| **`Enter`** (or click) | Open the subagent's live transcript and focus its input |
| **`t`** | Toggle **Flat** list vs **By parent** tree view |
| **`/`** | Filter agents by name |
| **`1` / `2`** | Switch between **Agents** roster and combined **Activity log** |
| **`r`** | **Revive** a parked or killed subagent with its full history intact |
| **`x`** | **Kill** a stuck subagent immediately without aborting the parent session |
| **`Esc`** | Return from an agent transcript to the main session (or close Hub) |

### Steering a Running Subagent (3 Steps)
1. Press **`Alt+A`**, highlight the running worker, and press **`Enter`**.
2. Type a course correction and press **`Enter`**—it steers the worker mid-run and writes to its persisted history.
3. Press **`Esc`** (with an empty input) or double-tap **`←`** to return to your main session.

> **Tip:** You can also change a focused subagent's model or effort on the fly with **`Alt+P`**, **`Ctrl+P`**, or **`Shift+Tab`**—those overrides stay scoped to that subagent and leave your main session untouched.

[← Back to FAQ Index](./README.md) · Prev: [Models & Roles](./cli-models-and-roles.md) · Next: [Tools, Workflows & Browser Relay →](./cli-tools-and-workflows.md)
