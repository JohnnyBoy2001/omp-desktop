# Tools, Workflows & Browser Relay (OMP CLI)

[← Back to FAQ Index](./README.md) · Prev: [Subagents & Agent Hub](./cli-subagents-and-hub.md) · Next: [Shortcuts, Sessions & Skills →](./cli-shortcuts-and-sessions.md)

OMP ships **31 built-in tools** backed by an in-process Rust core (`ripgrep`, `glob`, `ast-grep`, and an embedded bash 5.3 engine with 58 built-in commands). Below are the workflows people praise most—and how to trigger each one.

---

## 1. Plan Mode (`Alt+Shift+P`)

Skip the rushed edit. Plan mode puts OMP into a **read-only sandbox** using your `plan` role model so it explores the codebase first and proposes an editable plan before touching a single file.

**Step-by-step:**
1. Press **`Alt+Shift+P`** to toggle Plan mode on.
2. Describe the feature or refactor. OMP reads files, searches, and spawns read-only scouts.
3. Review the Markdown plan in the overlay—annotate sections inline if something is off.
4. Approve the plan (optionally compacting context so implementation starts clean on your `default` model).

---

## 2. Two-Model Advisor (`/advisor`)

Pair a second model to the **`advisor`** role and it watches every turn the main agent takes, injecting inline notes (**aside**, **concern**, or **blocker**) from its own context window.

![OMP TUI showing Advisor catching an overly narrow error handler](https://omp.sh/clips/advisor-poster.webp)

*Real OMP TUI capture: `/advisor` running on a second model flags a scope mismatch inline so the main agent course-corrects immediately.*

**When to turn it on:** High-stakes refactors, security-sensitive paths, or paired with Plan mode (`plan` + `advisor`). Turn it off for rapid prototyping when you want minimum latency.

---

## 3. Browser Relay (Drive Your Real Chrome Tabs)

One of OMP's highest-leverage tools is **Browser Relay**. Instead of forcing an agent into a blank headless browser that fails on SSO, MFA, or corporate logins, Browser Relay lets OMP borrow **real tabs you already have open in Chrome**—without stealing window focus.

![Browser Relay Architecture and Modes](./assets/browser-relay-flow.svg)

### How Browser Relay works (Step-by-Step)
1. **Install the OMP Chrome Browser Relay extension** in Chrome.
2. **Attach a tab** you want the agent to inspect or interact with (e.g., localhost dev server, Azure portal, GitHub PR, Slack, or a repro environment where you are already signed in).
3. **In OMP CLI**, the agent opens that tab via `eval`'s `browser.open({ app: "relay", target })` and can read DOM, click buttons, fill forms, run custom JS (`tab.run(...)`), and capture screenshots.
4. **In OMP Desktop**, open the right-panel **Browser** tab and flip the **Relay toggle** on to switch that session between Desktop's isolated embedded WebView2 and your live Chrome relay.

> **Why people love it:** Zero re-authentication, stealth on by default, and you can watch the exact tab update live while keeping full control of your browser.

---

## 4. IDE-Grade Code Intelligence: Hashline, LSP & Live Debugger

### Hashline Edits (Drift-Proof Patching)
OMP anchors every edit to per-line content hashes instead of fragile line numbers or string search-and-replace. If a file changed on disk since OMP read it, the edit is **rejected cleanly** instead of corrupting your file—and models spend up to 61% fewer output tokens on edits.

### Real LSP Integration
Renames route through `workspace/willRenameFiles` so barrel files, re-exports, and aliased imports update automatically.

![OMP TUI with TypeScript and Biome language servers active](https://raw.githubusercontent.com/can1357/oh-my-pi/main/assets/lspv.webp)

### Real DAP Debugger (`lldb`, `dlv`, `debugpy`)
Instead of sprinkling `console.log` or `print` statements, OMP attaches a real debugger, sets breakpoints, steps frames, and inspects live variables.

![OMP TUI driving an lldb-dap session against a native binary](https://omp.sh/clips/dap-poster.webp)

---

## 5. Persistent Python & Bun `eval` (With Tool Callbacks)

OMP's `eval` tool runs persistent Python and Bun kernels that survive across turns—and can call back into `tool.read`, `tool.grep`, or `agent()` from inside code. Load a 200 MB CSV once, iterate on analysis, and render charts directly in the terminal.

![OMP TUI running Python eval and rendering an inline chart](https://raw.githubusercontent.com/can1357/oh-my-pi/main/assets/python.webp)

---

## 6. High-Leverage Everyday Commands

| Feature | How to invoke | What it does |
|---|---|---|
| **Prioritized Code Review** | `/review` (or `/annotate code-review`) | Spawns parallel reviewer subagents; returns a ship/no-ship verdict with findings ranked **P0–P3** and confidence scores. |
| **Atomic Git Splits** | `omp commit` | Inspects your working tree and splits unrelated changes into dependency-ordered atomic commits (excluding lockfiles). |
| **Zero-Cost Compaction** | `omp config set compaction.strategy snapcompact` | Renders old transcript history into dense images instead of spending tokens on LLM summarization. |
| **Time-Traveling Stream Rules** | Rules with regex triggers | Dormant until the model goes off-script; aborts mid-token, injects the rule reminder, and retries from the exact point. |
| **1-Click Merge Conflicts** | `read` + `write conflict://1` (`@ours`/`@theirs`/`@base`) | Each git conflict becomes a URL; resolve individually or bulk-resolve with `conflict://*`. |

![OMP TUI resolving a git merge conflict via conflict://1](https://omp.sh/clips/conflict-poster.webp)

---

## 7. Internal URL Schemes Cheat Sheet

Every FS-shaped tool (`read`, `grep`, `write`) understands OMP's internal URLs—no special wrapper tools needed:

| Scheme | Example | What it reads / does |
|---|---|---|
| `pr://` / `issue://` | `read pr://1428` or `read pr://1428/diff` | Reads GitHub PRs, diffs, and issues like local files. |
| `agent://` | `read agent://Scout/findings/0` | Pulls subagent output or a nested JSON field by path; `write` sends an IRC message. |
| `history://` | `read history://Scout?detail=brief` | Reads a concise transcript of a live or parked subagent. |
| `skill://` | `read skill://pr-description` | Reads an installed skill's instructions or companion files. |
| `conflict://` | `write conflict://1` → `@theirs` | Resolves git merge conflicts cleanly. |
| `git://` | `read git://diff/staged` | Inspects commits, branches, tags, and diffs directly. |
| `ssh://` | `read ssh://host/path/to/file` | Reads/greps/writes remote UTF-8 files over SSH. |

[← Back to FAQ Index](./README.md) · Prev: [Subagents & Agent Hub](./cli-subagents-and-hub.md) · Next: [Shortcuts, Sessions & Skills →](./cli-shortcuts-and-sessions.md)
