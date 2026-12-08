# Common Gotchas ("Why Did That Happen?")

[← Back to FAQ Index](./README.md) · Prev: [Desktop Productivity, Voice & Limits](./desktop-productivity.md)

The top five things that surprise new OMP CLI and OMP Desktop users—with exact causes and fixes.

---

## 1. "Why did my model switch not stick (or why did it change everything)?"

**Cause:** OMP has three distinct scopes for model selection:
- **`Alt+P`** changes only the **current session** and never writes to `config.yml`.
- **`Alt+M`** assigns a **role** in `~/.omp/agent/config.yml`, which applies to all future sessions (and assigning `@default` also switches the active session).
- **`^provider/model:level`** in a prompt only pins a single spawned subagent (`m1`, `m2`, …).

**Fix:** Check the [Model Selection Decision Map](./cli-models-and-roles.md) and pick `Alt+P` for one-off experiments or `Alt+M` for permanent role changes.

---

## 2. "Why am I burning through my 5-hour limit or tokens so fast?"

**Cause:** OMP ships 31+ tools and can spawn parallel subagents at high reasoning effort if uncapped.

**Fixes (pick any combination):**
1. **Assign a fast, cheap `smol` role** in `~/.omp/agent/config.yml` for searches, titles, and lightweight subagents.
2. **Cap subagent effort** with `task.maxEffort` in settings so delegated tasks don't default to maximum reasoning.
3. **Turn on `snapcompact`** (`omp config set compaction.strategy snapcompact`) so long sessions compact to images locally for $0 instead of paying an LLM to summarize.
4. **Trim unused tools** with `--tools read,edit,bash,grep,glob` when working on simple tasks.
5. **Watch live windows** in OMP Desktop's **Settings → Usage limits** or via `omp usage`.

---

## 3. "Why did OMP reject its own file edit?"

**Cause:** Hashline anchors every edit to a content hash of the lines it read. If you (or a formatter/watcher/another agent) edited the file on disk after OMP read it, the hash no longer matches and OMP refuses to apply the patch.

**Fix:** That rejection is **the safety feature working**—it prevented silent file corruption. Let the agent re-read the file and re-apply cleanly.

---

## 4. "Why don't `Ctrl+V` (image paste) or `Ctrl+Enter` work in Windows Terminal?"

**Cause:** Windows Terminal intercepts `Ctrl+V` and `Ctrl+Enter` before they reach `omp`'s TUI.

**Fix:**
- Paste clipboard images in Windows Terminal with **`Alt+V`**.
- Queue a follow-up message with **`Ctrl+Q`** (or use **OMP Desktop**, where drag-and-drop and standard shortcuts are app-owned).

---

## 5. "Why isn't my terminal `omp` session showing up (or why are Desktop controls missing)?"

**Cause:** Sessions started *from* OMP Desktop work automatically, but sessions you start manually in an external terminal need two entries in `~/.omp/agent/config.yml` (and any named profile under `~/.omp/profiles/<name>/agent/config.yml`):
1. `collab.autoStart: control` — publishes the session to the registry Desktop watches.
2. The installed bridge path `%LOCALAPPDATA%\OMP Desktop\bridge\omp-desktop-bridge.ts` under `extensions:` — enables Model Hub, Snippets, Browser target, and cost/usage controls.

**Quick diagnostic:** Run **`/desktop-bridge`** inside the TUI to see the live bridge connection status, or follow [omp config rollout](../release-and-install.md#omp-config-rollout).

---

## Bonus: "What are `pr://`, `agent://`, `skill://`, and `conflict://`?"

They are OMP's built-in **internal URL schemes**. Every file tool (`read`, `grep`, `write`) resolves them transparently—so `read pr://1428` reads a GitHub PR, `read agent://Scout` reads a subagent's full output, and `write conflict://*` resolves git merge conflicts. See the full table in [Tools, Workflows & Browser Relay](./cli-tools-and-workflows.md#7-internal-url-schemes-cheat-sheet).

[← Back to FAQ Index](./README.md)
