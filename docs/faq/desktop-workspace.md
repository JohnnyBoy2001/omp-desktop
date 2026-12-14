# OMP Desktop Workspace, Model Hub & Right Panel

[← Back to FAQ Index](./README.md) · Prev: [Shortcuts & Sessions](./cli-shortcuts-and-sessions.md) · Next: [Desktop Productivity, Voice & Limits →](./desktop-productivity.md)

OMP Desktop turns `omp` into a full multi-session Windows workspace: manage every live and past session on the left, chat and control models in the middle, and inspect diffs, files, terminals, todos, browsers, and PRs on the right—all without leaving one window.

![OMP Desktop 3-Pane Workspace Map](./assets/desktop-layout.svg)

---

## 1. Visual Model Hub (`Alt+M`), Switcher (`Alt+P`) & Visibility Rules

OMP Desktop adds a rich visual layer on top of OMP CLI's role system:

### Model Hub (`Alt+M` or click the composer model pill)
1. **Browse with vendor logos & filters** — Filter by provider logo, search by name/id, or press **`Alt+Shift+F`** to show **Favorites only** (star any model with **`Alt+F`**; favorites are app-wide).
2. **Tune thinking effort visually** — Drag the effort slider (or press **`Alt+←` / `Alt+→`**) and see which roles currently use that model.
3. **Assign roles with a Now → After preview** — Press **`Alt+A`** inside the hub to assign a model + effort to any role (`@default`, `@smol`, `@slow`, `@review`, …) and preview the exact change before applying.
4. **Pin the Task subagent model** — Press **`Alt+T`** to override which model `task` subagents use for this session.

### Quick Model Switcher (`Alt+P`)
- **Session mode (default):** Pick any visible model for this session only. If the chosen model's context window is smaller than your conversation, OMP Desktop offers **Compact & use** automatically.
- **Quick roles:** Type **`@`** to list your configured cycle roles with vendor logos and efforts.
- **Task mode:** Press **`Alt+P` again** while the switcher is open (or press **`Alt+T`** on any highlighted model) to set the Task subagent model without switching your main session.

### Declutter Your Model Picker (`desktop_models`)
Have 100+ models across providers and only want to see recent ones?
- Tell any OMP session in plain English: *"Hide GPT models older than 5 and only show Claude 4 and newer."*
- The agent calls `desktop_models` to propose a visibility policy; OMP Desktop opens a **Model Visibility Review** modal showing the exact rules and hidden count for your approval. Existing role assignments keep working even if a model is hidden from pickers.

---

## 2. The Right Panel — 7 Integrated Tabs (`Ctrl+Alt+B` to Toggle)

Every session gets its own persisted right-panel state across up to seven tabs:

| Tab | What it does | Everyday power moves |
|---|---|---|
| **Changes** | Live git diff for **Uncommitted** (vs HEAD or Index) and **Branch / PR** (net diff since merge-base). | Switch split/inline/file view; revert a single hunk (`↶`); check off **Viewed** files as you review a branch. |
| **Files** | File tree + **Monaco editor** with built-in **LSP code navigation**. | Right-click any symbol for **Go to Definition**, **Find All References**, **Go to Implementation**, or **Find files that use this file**; open in VS Code in one click. |
| **Terminal** | Host-owned PowerShell (or custom shell) via bundled ConPTY. | Keeps running across GUI reloads and restarts—no lost dev servers. |
| **Raw OMP** | The session's live `omp` TUI inside xterm.js (for GUI-started sessions). | Drop into native TUI slash commands or inspect raw terminal output anytime. |
| **Todos** | Full tree view of the session's active `todo` plan. | Also mirrored in a compact collapsible strip right above the composer. |
| **Browser** | Embedded per-session WebView2 with its own CDP port **+ Chrome Relay toggle**. | Watch the agent test your local web app side-by-side, or flip **Relay** on to drive your real signed-in Chrome tabs. |
| **PR status** | Appears automatically when your current git branch has an open or draft PR. | Uses a shared persistent sign-in profile so you stay logged into GitHub / Azure DevOps across sessions. |

---

## 3. Using Browser & Chrome Relay in OMP Desktop

![Browser Relay Architecture and Modes](./assets/browser-relay-flow.svg)

**Step-by-step:**
1. Open the **Browser** tab in the right panel (`Ctrl+Alt+B` if collapsed).
2. **For local dev / isolated testing:** Leave **Relay** off. OMP Desktop automatically wires the session's browser tool to this pane's isolated WebView2 over CDP—you watch every click and screenshot live.
3. **For authenticated corp/web apps:** Flip the **Relay** toggle **on** (with the OMP Chrome extension installed). Now the agent borrows your open signed-in Chrome tabs without stealing focus or asking you to re-login.

---

## 4. Multi-Session Sidebar & Git Worktree Workflows

The left pane groups live sessions by exact working folder, nests **git worktrees** under their main repository, and keeps a searchable **Previous sessions** history below.

### Create a New Worktree + Session in 3 Clicks
1. Right-click any git repository folder in the left pane → **New worktree**.
2. Pick a type chip (**Feature**, **Bug fix**, **Refactor**, **Chore**, **Docs**, **Experiment**) and enter a short name. If the repo has a `.omp-worktree.json` placement rule (including sparse checkout product lists), Desktop shows the product picker automatically.
3. Click **Create and start session** — Desktop fetches latest `main`, creates the worktree, and launches a fresh `omp` session inside it.

### Clean Up a Worktree Safely
- Right-click the worktree folder → **Remove worktree…**. Desktop shows every live session and terminal running inside it, lets you confirm discarding uncommitted changes if needed, ends those processes cleanly, and removes the worktree while keeping your git branch and transcripts.

### First-Run Setup & Walkthrough
- If `omp` CLI isn't installed yet, OMP Desktop detects your system and downloads + SHA-256-verifies `omp.exe` automatically.
- Replay the **guided walkthrough** anytime from **Settings → Appearance → Onboarding & help**. In the left pane, click the envelope to preview [Send feedback](../gui.md#send-feedback) without posting a public issue.

[← Back to FAQ Index](./README.md) · Prev: [Shortcuts & Sessions](./cli-shortcuts-and-sessions.md) · Next: [Desktop Productivity, Voice & Limits →](./desktop-productivity.md)
