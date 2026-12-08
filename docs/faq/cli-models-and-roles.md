# Models, Roles & Effort Routing (OMP CLI)

[← Back to FAQ Index](./README.md) · Next: [Subagents, Custom Role Agents & Agent Hub →](./cli-subagents-and-hub.md)

OMP does not lock you to one model or one vendor. You connect **60+ providers** (API keys, OAuth subscriptions like Claude Pro/Max, GitHub Copilot, ChatGPT Plus, or local engines like Ollama / LM Studio / llama.cpp) and route each workload through **named roles**.

![Model Selection Decision Map](./assets/model-selection-map.svg)

---

## 1. The Four Ways to Pick a Model

Most confusion in OMP comes from mixing up temporary switches, persistent roles, and inline subagent tags. Use this cheat table:

| What you press / type | Scope | Saves to `config.yml`? | When to use it |
|---|---|---|---|
| **`Alt+P`** | Current session only | No | Test a model for one conversation without touching your defaults. Type `@` inside the picker to jump straight to a role; press **`Alt+P` again** to switch to **Task subagent mode**. |
| **`Ctrl+P`** / **`Ctrl+Shift+P`** | Current session | No | Cycle forward/backward through your configured roles (`default` → `smol` → `slow` → custom) in one tap. |
| **`Alt+M`** (or `/model`) | All future sessions | **Yes** | Assign models and default thinking effort to roles permanently. |
| **`^provider/model[:level]`** in your prompt | One spawned subagent (`m1`, `m2`, …) | No | Pin an exact model + effort for a single delegated task inside a prompt. |
| **`Shift+Tab`** | Current session | No | Cycle the active model's thinking effort (`off` → `low` → `medium` → `high` → `xhigh` → `auto`). |

---

## 2. Step-by-Step: Configure Roles & Fallbacks

**Where settings live:**
- `~/.omp/agent/config.yml` → **`modelRoles`** (which model plays which role)
- `~/.omp/agent/models.yml` → **providers & custom endpoints** (base URLs, local models, discovery)

### Step 1 — Map your built-in roles

Edit `~/.omp/agent/config.yml` (or assign visually with **`Alt+M`**):

```yaml
modelRoles:
  default: anthropic/claude-sonnet-4-6:medium
  smol: openai/gpt-5-mini:low
  slow: openai/gpt-5.4:high
  plan: anthropic/claude-opus-4-6:high
  advisor: openai/gpt-5.4:high
  commit: openai/gpt-5-mini:off
```

What each built-in role does:
- **`default`** — Your everyday coding and editing model.
- **`smol`** — Fast, cheap model used for searches, summaries, titles, and lightweight subagents.
- **`slow`** — Heavyweight reasoning model you cycle to (`Ctrl+P`) for gnarly bugs or architecture.
- **`plan`** — Read-only planner model used when you toggle **Plan mode** (`Alt+Shift+P`).
- **`advisor`** — Second-opinion reviewer model that watches every turn (see [Tools & Workflows](./cli-tools-and-workflows.md#2-two-model-advisor-advisor)).
- **`commit`** — Model used by `omp commit` to split diffs and write commit messages.

### Step 2 — Add custom roles for your own workflows

You can invent any role name (for example `review`, `fast_worker`, `docs`) and reference it as `@review` in custom subagent files:

```yaml
modelRoles:
  review: openai/gpt-5.4:high
  fast_worker: gemini/gemini-3-flash:low
```

### Step 3 — Override roles for a single CLI run

```sh
omp --model opus                     # fuzzy-match one model for this run
omp --smol haiku --slow opus         # override roles for this session
omp --plan opus --thinking high      # set planner and effort level
```

---

## 3. Step-by-Step: Inline Subagent Tagging (`^model:effort`)

Want your main session to stay on a fast model, while handing one specific task to a heavyweight model at `high` effort? Tag it inline in the composer:

1. Type **`^`** in the composer to open the model autocomplete menu.
2. Pick a model (or type a colon **`^opus:`** to also pick its thinking effort).
3. Finish your sentence and press **Enter**:

```text
Have ^anthropic/claude-opus-4-6:high review the locking logic in src/hub.rs
```

**What happens behind the scenes:**
- OMP turns the tag into an atomic chip and assigns a session-local subagent pseudonym (`m1`, `m2`, …).
- The main agent dispatches `task` with `agent: "m1"`, running that exact model and effort.
- **Important:** Writing *"use high effort"* in plain prose does **not** set an exact effort level—always use the `:level` suffix (`:low`, `:medium`, `:high`, `:xhigh`). A level-tagged `^model:level` also bypasses `task.maxEffort` caps.

---

## 4. Connect Local or Custom OpenAI/Anthropic Endpoints

Add local engines (`ollama`, `lm-studio`, `llama.cpp`, `vllm`, `sglang`, `mlx-lm`) in `~/.omp/agent/models.yml`:

```yaml
providers:
  my-local-vllm:
    type: vllm
    baseUrl: http://127.0.0.1:8000/v1
    apiKey: none
    models:
      - id: deepseek-ai/DeepSeek-V4.1-Flash
        contextWindow: 393216
```

Setting `type:` teaches OMP that engine's exact thinking-control dialect (so `--thinking off` and `Shift+Tab` work cleanly on local models).

---

## Quick Verification Commands

```sh
omp models                 # list every available model & active role
omp models find claude     # search catalog
omp bench opus gpt-5.4     # benchmark time-to-first-token & throughput
omp usage                  # inspect provider spend and rate-limit windows
```

[← Back to FAQ Index](./README.md) · Next: [Subagents, Custom Role Agents & Agent Hub →](./cli-subagents-and-hub.md)
