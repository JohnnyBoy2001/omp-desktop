---
name: omp-desktop-models
description: Use when the user wants to hide, exclude, limit, declutter, or restore models shown in OMP Desktop model pickers (for example "hide GPT models older than 5", "only show Claude 4 and newer", "keep gpt-4.1 visible", "stop hiding X"). Proposes an OMP Desktop model-visibility policy through the desktop_models tool for the user to approve in Desktop.
---

# OMP Desktop model visibility

OMP Desktop can hide models from its model-catalog choices for session switching, role assignment, and Task models. Existing configured quick-role shortcuts stay available. This skill turns a natural-language request into a **proposal** that the user approves or cancels in OMP Desktop. You never apply anything yourself.

What a visibility policy is, and is not:

- It affects OMP Desktop's lists only. It does not change omp config, role assignments, favorites, the current model, or which models omp can use. Hidden models already assigned to a role or in use stay usable.
- Rules match future models too: a GPT/Claude rule hides models that appear later if they are below the cutoff.
- Nothing changes until the user clicks **Approve** in OMP Desktop. **Cancel** changes nothing.

## The tool

`desktop_models` exists only in the main agent of an interactive omp session that OMP Desktop's bridge loaded. It may be a top-level tool, mounted as `xd://desktop_models` (omp before 19.1), or a `desktop_models` command inside `bash` (omp 19.1+; run `desktop_models --help` there for its argument syntax). If it is missing (subagent, terminal session without the bridge, non-interactive mode), say so and point the user to the model visibility manager in OMP Desktop instead. Do not try other ways to change visibility: no editing settings files, no omp config changes.

| Action | Use | Returns |
|---|---|---|
| `{"action":"catalog"}` | Always, before proposing | Approved `policy`; every catalog model with exact `provider`, `id`, `name`, `vendor`, `hidden` (under the approved policy) and `uncertain` (reason) when Desktop cannot classify it; `current`, `taskModel`, `roles`; `source` (profile, cwd, label) |
| `{"action":"policy"}` | Check approved policy and pending proposals | `policy`, `pendingProposals` |
| `{"action":"propose","policy":{…},"summary":"…"}` | Submit the complete new policy | `status: "pending_approval"`, `proposalId`, `basePolicy`, proposed `policy`, `hidden` and `uncertain` models under it, `source` |

The policy shape:

```json
{
  "v": 1,
  "rules": [{ "family": "gpt", "minimumGeneration": 5 }],
  "overrides": [{ "provider": "github-copilot", "id": "gpt-4.1", "visibility": "keep" }]
}
```

- `rules`: only families `gpt` and `claude`; `minimumGeneration` is a positive integer major generation; models of that family below it are hidden. At most one rule per family.
- `overrides`: an exact `provider` + `id` pair with `hide` or `keep`. An override beats any rule. At most one override per identity.
- The catalog is for this session's profile and project (`source`); the approved policy applies to all of OMP Desktop.

## Workflow

1. **Clarify intent before calling propose.** Ask (with the `ask` tool when available) whenever the request is ambiguous, for example:
   - "hide old models": which family and which cutoff?
   - "hide GPT-4": below generation 5 (all GPT-4.x, GPT-3.x) or only specific GPT-4 models?
   - a name that matches several catalog rows (same model through several providers): all of them or one provider?
   - anything outside GPT/Claude ("hide old Gemini"): rules do not exist for other families; offer explicit per-model hide overrides chosen from the catalog instead.
2. **Read the catalog** with `{"action":"catalog"}`. Every identity you propose must be copied exactly from a catalog row: same `provider`, same `id` (ids can contain `/`; never split or rebuild them). Never invent ids, never derive a provider from an id, never use names as ids.
3. **Build the complete merged policy** starting from the catalog's approved `policy`:
   - keep every existing rule and override the user did not ask to change;
   - set or replace the rule for the family the user named; remove a rule only when asked;
   - add, replace, or remove overrides only for the exact identities the user named;
   - to keep a specific model visible despite a rule, add a `keep` override for it;
   - to un-hide something hidden by an override, remove that override (or use `keep` if a rule would still hide it).
   Pass the whole policy to `propose`; it replaces the approved one when the user approves.
4. **Be conservative with unknowns.** A model listed with `uncertain` is not classified by Desktop: rules will not hide it and you must not guess its generation from its name. Hide it only with an explicit `hide` override when the user clearly asked for that exact model. Do not infer cost, quality, or "superiority" from generation numbers. Public research is allowed only to interpret what a model name refers to; when in doubt, leave the model visible and say so.
5. **Check the effect against the catalog before proposing.** Tell the user, briefly, which current/role/Task models would fall under the new policy (they remain usable, and existing role shortcuts remain available, but the models disappear from catalog choices) and whether anything they asked for is uncertain.
6. **Propose** with `{"action":"propose","policy":…,"summary":"<one sentence>"}`. The call returns immediately; it does not wait for approval.
7. **Report the pending proposal.** Summarize the rule/override changes, how many models it hides (by provider), uncertain models left visible, and say clearly that **nothing is applied yet: review it in OMP Desktop and click Approve or Cancel**. Never say the models are hidden or the change is done.

## Errors

Report the error and stop; do not retry with different or invented data.

| Code | Meaning |
|---|---|
| `invalid_policy` | Shape, duplicate rule/override, an identity not in the catalog, or a policy equal to the approved one ("changes nothing"): fix the policy from the catalog and the user's intent, then propose again once |
| `not_found`, `bad_request` | Desktop could not match this session (not host-connected, or ambiguous); use the Desktop manager instead |
| `no_bridge`, `catalog_unavailable` | The session's bridge is not connected or has no usable catalog |
| `too_many_proposals` | Too many proposals are pending; ask the user to approve or cancel them in OMP Desktop first |
| `no_host`, `timeout` | OMP Desktop is not running or not answering |
| `forbidden` | The action is not available to this tool; approvals happen only in OMP Desktop |
