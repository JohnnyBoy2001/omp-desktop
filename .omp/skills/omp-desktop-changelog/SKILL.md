---
name: omp-desktop-changelog
description: "Cut a new consumer-facing version entry in OMP Desktop's release-notes.json on demand by collecting all PRs and commits merged since the last version's commit hash up to current main, grouping them into New Features, Changes, and Bug Fixes."
---

# OMP Desktop Changelog & Release Notes
Generate a consumer-friendly versioned release entry in `release-notes.json` on demand. This skill is **not** run on every PR; run it when shipping a new version (e.g. `0.4.1` → `0.4.2`).

Because `.github/workflows/release.yml` gates automatic publishing on `release-notes.json`'s top `version` changing, PRs can merge into `main` without prematurely notifying users. Two workflows are supported:
- **Batched release (default):** Merge PRs into `main`, then run this skill on `main` (or a small release PR) to collect every commit merged since the previous version, write the next version, and land it on `main` to trigger publishing atomically with its notes.
- **Single-PR release:** Run this skill on a feature PR branch before merging (it collects everything since the last version up through `HEAD` and writes `"commit": null` since the merge SHA does not exist yet). Merging the PR triggers publishing immediately, and the next changelog run resolves the exact merge commit via `git log -n 1 --format=%H -- release-notes.json`.

## Scope and rules

- Repository-local skill: do not install into `~/.omp`.
- Resolve the repository root from git (`git rev-parse --show-toplevel`), not a hard-coded path.
- Only edit `release-notes.json` (never modify `Cargo.toml`, `package.json`, or `tauri.conf.json` unless explicitly asked to graduate to `1.0` or bump package semver).
- Ground every bullet in real commits, PRs, or diffs in the range. Never invent features or claim unshipped work.

## 1. Determine the commit range

1. Fetch `origin/main` if checking against remote `main` (`git fetch origin main`), or use `HEAD` if cutting from the current branch. Let `<target>` be the resolved 40-hex commit (`git rev-parse <ref>`).
2. Read `release-notes.json` at the repo root and inspect `releases[0]`:
   - Let `lastVersion = releases[0].version` (e.g. `"0.1"`).
   - Resolve `<base>` (the commit hash of the last version):
     - If `releases[0].commit` is a valid 40-hex SHA and `git merge-base --is-ancestor <commit> <target>` succeeds, use `releases[0].commit`.
     - Otherwise (for example, when `releases[0].commit` is `null` or came from a squash-merged PR), use the commit that last modified `release-notes.json`:
       ```bash
       git log -n 1 --format=%H <target> -- release-notes.json
       ```
3. Verify there are commits in `<base>..<target>`:
   ```bash
   git log --no-merges --format="%H%x1f%s%x1f%b%x1e" <base>..<target>
   git diff --stat <base>..<target>
   ```
   If `<base> == <target>` (no new commits), report that nothing has merged since `v<lastVersion>` and stop.

## 2. Gather merged PR context

- Collect every commit and merged PR in `<base>..<target>`.
- Exclude commits that only touched `release-notes.json` or docs-only metadata bumps.
- When `gh` is authenticated and commits reference PR numbers (`(#123)`), you may read PR titles/bodies (`gh pr view <N> --json title,body`) to capture user-facing intent and config changes accurately.
- Filter out internal-only noise that consumers do not notice (pure refactors, test-only additions, CI script tweaks, internal renames) unless they change user-visible behavior, performance, or settings.

## 3. Synthesize consumer-friendly layered notes

Write short, plain-language bullets from an **OMP Desktop user's perspective** (avoid internal file names, Rust structs, or commit SHAs). Group them in this exact order:

1. **New Features (`features`)** — new capabilities, buttons, views, or workflows the user gains.
2. **Changes (`changes`)** — behavior, UI layout, default, keybinding, or configuration changes that affect existing setups (so users know what is changing before they update).
3. **Bug Fixes (`fixes`)** — user-visible bugs, crashes, or glitches resolved.

Each item has:
- `title`: crisp 3–8 word headline (no trailing period).
- `detail` (optional): one short sentence explaining what it means for the user or where to find it.

## 4. Propose version and preview

- Default next version: keep the major and minor segments of `lastVersion` and increment **only the patch** by one, including for new features (`0.4.1` → `0.4.2`, `0.4.9` → `0.4.10`). Treat a missing patch as zero (`0.4` → `0.4.1`). Change major or minor only when the user explicitly requests that bump or specifies a different target version.
- Present the proposed version, commit range (`<short base>..<short target>`, N commits), and the three layered sections (**New Features**, **Changes**, **Bug Fixes**) to the user.
- If the user asked to draft/preview only, stop here. If they asked to write/update `release-notes.json` (or confirm the preview), proceed to step 5.

## 5. Update `release-notes.json`

Prepend the new release object to the top of `releases[]` (newest first), keeping `schemaVersion: 1`. Set `"commit"` to `<40-hex target commit>` when cutting from `main`, or `null` when cutting inside an unmerged PR branch (the next run falls back to `git log -n 1 --format=%H -- release-notes.json` after merge):

```json
{
  "version": "0.4.2",
  "date": "YYYY-MM-DD",
  "commit": "<40-hex target commit or null>",
  "summary": "One-sentence consumer summary of this version.",
  "features": [
    { "title": "...", "detail": "..." }
  ],
  "changes": [
    { "title": "...", "detail": "..." }
  ],
  "fixes": [
    { "title": "...", "detail": "..." }
  ]
}
```

Validate that `release-notes.json` is valid JSON (`node -e "JSON.parse(require('fs').readFileSync('release-notes.json','utf8'))"`) and confirm the version and item counts in your reply.
