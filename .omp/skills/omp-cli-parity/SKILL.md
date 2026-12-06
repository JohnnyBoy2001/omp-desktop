---
name: omp-cli-parity
description: "Check OMP Desktop compatibility against a new or local OMP CLI (`omp`) release, diagnose breaking contract drift across bridge/host/registry/collab/history surfaces, fix Desktop on a branch, verify Tier-1 and Tier-2 E2E suites, sync omp-cli-compat.json + README.md, and open a PR."
---

# OMP CLI parity verification and fix workflow

Own end-to-end compatibility between OMP Desktop and upstream `omp` (`can1357/oh-my-pi`).

## Rules

1. **Never touch real user sessions.** `scripts/check-cli-parity.ps1` runs every host and session in isolated `.spike-tmp` directories with `--test-only-own --test-spawn-dir`. Never kill, prompt, steer, or attach to real `omp` sessions or the real host.
2. **Never skip Tier-2 for a compatibility claim.** Both Tier-1 (zero-model sandbox) and Tier-2 (live `github-copilot/gpt-6-luna` E2E prompts) must pass before bumping `omp-cli-compat.json` or `README.md`.
3. **Never print secrets.** Do not log `host.json` tokens, Collab links, bridge secrets, or OAuth tokens.

## Step 1: Run the parity gate

From the repository root:

```powershell
# Against latest upstream GitHub release (downloads + SHA256SUMS verifies):
pwsh -NoProfile -File scripts\check-cli-parity.ps1 -Version latest

# Or against an explicit local omp.exe:
pwsh -NoProfile -File scripts\check-cli-parity.ps1 -OmpPath "C:\path\to\omp.exe"
```

- **If exit code is `0`:** Tier-1 and Tier-2 both passed. Run `scripts/check-cli-parity.ps1 -Version <ver> -UpdateCompat` (or `scripts/cli-parity/sync-compat.ps1`) to update `omp-cli-compat.json` and `README.md`.
- **If exit code is `1`:** Inspect `report.json` (path printed at the end of the run) and `failedSurfaces[]`.

## Step 2: Diagnose failures by surface

Use `scripts/cli-parity/surface-map.json` and the failing suite's `logFile` in `report.json`:

| Surface | Owning code | Common upstream CLI causes |
|---|---|---|
| `bridge-extensions` | `bridge/omp-desktop-bridge.ts`, `bridge/package.json`, `extensions/usage-handoff/index.ts` | Moved/removed `@oh-my-pi/*` internal import, renamed `ExtensionAPI` hook or `AgentSession` method, composer/key-routing change, skill discovery change |
| `cli-process-flags` | `crates/omp-desktop-host/src/{hub,usage,restore}.rs`, `crates/omp-pty/src/` | Changed `omp launch`/`usage`/`collab` CLI flags, stdout JSON schema drift, ConPTY query fallback |
| `registry-v1` | `crates/omp-registry/src/` | Changed `<base>/run/collab-hosts/*.json` metadata or named-pipe NDJSON `snapshot`/`link` fields |
| `collab-v3-relay` | `crates/omp-relay/src/`, `packages/collab-client/src/`, `app/src/collab-ui/` | Relay framing, `hello`/`welcome`/`snapshot-chunk`, `ui-request` ask format, tool-card payload drift |
| `history-journals` | `crates/omp-history/src/`, `app/src-tauri/src/host_bootstrap.rs` | Session journal path layout, `.jsonl` header/entry schema, or `blobs/` layout |

When upstream changed an internal API, inspect the upstream `can1357/oh-my-pi` release diff/tag (`v<old>..v<new>`) to confirm the exact new contract before editing Desktop.

## Step 3: Fix on a branch and re-verify

1. Create a branch from `origin/main` (for example `chore/omp-cli-parity-<version>`).
2. Fix the root cause in Desktop (preserve backward compatibility with the previous `omp` major/minor when practical; otherwise update docs clearly).
3. Update matching docs per `AGENTS.md` (including `Last verified against commit` in edited docs such as `docs/bridge.md` or `docs/development.md`).
4. Re-run the full gate and unit checks:
   ```powershell
   pwsh -NoProfile -File scripts\check-cli-parity.ps1 -Version <version> -WithUnitTests -UpdateCompat
   ```
5. Confirm `report.json` shows `passed: true`, `tier1Passed: true`, and `tier2Passed: true`.

## Step 4: Open a verified PR

Read and follow `skill://pr-description`. Include:
- Target `omp` version and SHA-256 prefix from `report.json`
- Exact failing suites before the fix and the upstream CLI change that caused them
- Code changes made in OMP Desktop
- Verified Tier-1, Tier-2, and unit test results after the last edit
