# OMP CLI & OMP Desktop — Visual FAQ & User Guide

New to **OMP** (`oh-my-pi`) or **OMP Desktop**? Start here.

OMP Desktop is a Windows desktop workspace wrapped around the **OMP CLI** (`omp`) coding agent. Because OMP packs 31+ tools, 60+ model providers, custom subagent roles, Browser Relay, and a 3-pane desktop IDE into one workflow, the best features aren't always obvious on day one.

This FAQ splits everything cleanly into **what OMP CLI gives you** and **what OMP Desktop adds on top**, with visuals and step-by-step instructions.

> **Rule #1 — Ask OMP to build and adapt itself first:** Models running inside **OMP CLI** and **OMP Desktop** (when available) can directly read, configure, and edit your setup—creating custom role-backed subagents (`agents/*.md`), wiring `modelRoles` in `config.yml`, authoring skills and snippets, proposing model-visibility filters (`desktop_models`), or even adapting OMP Desktop itself. Before hand-editing config files or building boilerplate manually, **always try asking OMP to create or change it for you first.**

---

## Quick Map: Where Should I Start?

### Part 1 — OMP CLI (Core Agent Engine)

| Guide | What you'll learn | Best starting shortcut / command |
|---|---|---|
| [**1. Models, Roles & Effort**](./cli-models-and-roles.md) | `Alt+P` vs `Ctrl+P` vs `Alt+M` vs `^model:effort`, `modelRoles`, fallbacks, local endpoints | `Alt+M`, `Alt+P`, `Ctrl+P`, `Shift+Tab` |
| [**2. Subagents & Agent Hub**](./cli-subagents-and-hub.md) | Creating role-backed agents (`agents/*.md`), parallel worktree fan-out, IRC bus, steering live workers | `Alt+A` (Agent Hub) |
| [**3. Tools, Workflows & Browser Relay**](./cli-tools-and-workflows.md) | Plan mode, two-model Advisor, **Browser Relay**, Hashline, LSP/DAP debugger, dual-kernel `eval`, `/review`, `snapcompact`, internal `://` URLs | `Alt+Shift+P`, `/review`, `omp commit` |
| [**4. Shortcuts, Sessions & Skills**](./cli-shortcuts-and-sessions.md) | Keybinding cheat card, `omp -r` resume & `/tree` branching, `/collab` QR, zero-migration `.claude/` skills | `/hotkeys`, `omp -c`, `omp -r`, `/tree` |

### Part 2 — OMP Desktop (Windows GUI Wrapper)

| Guide | What you'll learn | Best starting shortcut / feature |
|---|---|---|
| [**5. Desktop Workspace & Right Panel**](./desktop-workspace.md) | 3-pane layout, Visual Model Hub & model hiding, **7 right-panel tabs** (Changes, Files + LSP, Terminal, Raw OMP, Todos, **Browser + Relay toggle**, PR Status), Git worktrees | `Ctrl+N`, `Ctrl+Alt+B`, `Alt+M` |
| [**6. Desktop Productivity, Voice & Limits**](./desktop-productivity.md) | Offline speech-to-text dictation, Command Palette, Snippets, drag-and-drop, Phone QR + local relay, **Usage Limits** across profiles, themes | `Ctrl+K`, `Hold Ctrl+Alt`, `Alt+S` |

### Part 3 — Troubleshooting

| Guide | What you'll learn |
|---|---|
| [**7. Common Gotchas ("Why Did That Happen?")**](./gotchas.md) | Quick fixes for model switches not sticking, 5-hour limit burn, Hashline edit rejections, Windows Terminal key collisions, and bridge/relay status. |

---

## Visual Overview: OMP Desktop 3-Pane Workspace

![OMP Desktop 3-Pane Workspace Map](./assets/desktop-layout.svg)

---

## Visual Overview: Model Selection at a Glance

![Model Selection Decision Map](./assets/model-selection-map.svg)

---

## Visual Overview: Shared vs. Platform Keybindings

![Keybindings Cheat Card — Shared, CLI-Only & Desktop-Only](./assets/keybindings-cheat-card.svg)

---

## Looking for Contributor / Technical Internals?

This folder is the **user-facing FAQ**. For architecture, wire protocol, host flags, and development/testing rules, see the [technical documentation index](../README.md).
