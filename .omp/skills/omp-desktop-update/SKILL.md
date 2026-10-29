---
name: omp-desktop-update
description: "Update this OMP Desktop checkout's installed Windows app, choose GUI-only versus full restore-enabled installation, verify the reopened GUI/host and every pre-update session/terminal, and report exactly what failed or remains unverified. Also use for read-only update previews and resuming verification from a saved update report. Not for upgrading the omp CLI itself."
---

# OMP Desktop update and reopen verification

Own the update through post-reopen verification. An installer exit code or a running process is not proof of a working app. Never claim every feature works from these smoke checks.

## Scope and authority

- This skill belongs to this repository; do not install it into `~/.omp` or change global/profile configuration. OMP discovers `.omp/skills/omp-desktop-update/SKILL.md` for this project. When skill commands are enabled, invoke `/skill:omp-desktop-update` in a session started in this checkout.
- Creating/editing this skill, asking how updates work, or asking for a preview does **not** authorize an actual update. Only run the mutating path for an explicit request to update OMP Desktop. A verify/resume request performs checks only.
- Resolve the checkout from this skill's location, not a hard-coded `C:\j\omp-desktop`, the caller's cwd, or an unrelated worktree. All repository paths below are relative to that checkout. Resolve skill assets relative to the skill directory.
- `scripts/update.ps1` remains the only build/install/swap entry point: it plans, builds in this checkout, writes the stage (`%LOCALAPPDATA%\OmpDesktop\updates\stage\`) and runs the stage's applier (`omp-desktop-host --apply-update`), which stops, swaps or installs, restarts and rolls back. Do not replace it with manual copies, a direct silent installer, a hand-run applier, tray Quit, forced process kills, or an uninstall/reinstall.
- Read the repository rules and `docs/release-and-install.md` (Updating from a checkout, Prepare and apply, Upgrade, GUI-only hot swap), `docs/host.md#upgrade-restore`, `docs/host.md#apply-update`, and `docs/gui.md#upgrade-restore` first. Read wire fields and file contracts only from `docs/protocol.md` (`#host-info`, `#pty-list`, `#sessions-list`, `#host-restore`, `#restore-manifest`, `#update-stage-manifest`, `#update-status`). Do not infer readiness from capture counts.

## Safety invariants

1. Real host-owned sessions are production work. Health checks may read inventories, settings, host information and restore outcomes. Never prompt, abort, steer, compact, rename, join, fetch a Collab link, `bridge.call`, attach/input/resize/kill a user's PTY, or alter a real session to test it.
2. The default is `-IfBusy Abort -IdleTimeoutSec 600`. Never escalate to `Quit`, `-AllowDirty`, a plain quit, or a destructive fallback without the user's explicit choice. Shell commands are not covered by the OMP idle wait.
3. Before any shutdown, list the current `pty.list` inventory and tell the user which host-owned OMP and shell processes will end. All running host-owned PTYs count, not just the visible session. External OMP sessions stay running. A full update resumes journals and opens fresh shells; it does not preserve running turns, shell variables/commands, jobs, or process memory. Unsaved Files-tab buffers are lost in either update mode: require the user to save any such buffers before proceeding when they might exist; do not silently save/discard them.
4. Refuse an isolated-test environment for a real update. Both the updater and installer target the real installation; installer hooks clear test-host overrides. Never use a real installer to test this skill.
5. Never print/copy `host.json`, authentication fields, Collab links, bridge MACs/nonces, terminal text, transcripts, raw settings, or all environment variables into evidence or chat. The read-only inspector persists only allowlisted metadata and hashes. Logs and screenshots can still contain user content: keep them in the private evidence directory, inspect locally, and quote only redacted relevant diagnostics.
6. Do not run a full update in a child process tied to the invoking Desktop session's job. The supervisor uses an explicitly started, uniquely named, current-user interactive/limited Scheduled Task so the updater and verifier survive the old host's exit. No elevation, passwords, persistent autostart, or changes to existing tasks. If Task Scheduler is unavailable, stop before mutation and report the missing prerequisite; do not substitute `Start-Process`-only detachment.
7. Never automatically reset settings/profiles, delete journals, replay a consumed restore, repeatedly restart the host, roll back a full installation, or repair unrelated code. A failed check is evidence to report, not permission to mutate production sessions.

## 1. Establish intent and preview

Check the requested branch/checkout. Do not fetch, pull, merge, commit, stash, switch branches, or include dirty changes merely to make the updater run. If upstream freshness was requested, inspect configured remotes and report the comparison separately; with no remote, only local currency is known.

From the checkout root:

```powershell
pwsh -NoProfile -File .omp\skills\omp-desktop-update\scripts\run.ps1 -Preview
```

The preview delegates to `scripts/update.ps1 -WhatIf`; it does not create evidence, schedule a task, build, stop, or install. It can exit `1` solely because the working tree is dirty while still printing a valid plan. Preserve that refusal; do not silently add `-AllowDirty`.

Read the chosen mode and eligibility reason. Use that explicit `GuiOnly` or `Full` mode below, so the mutating script rechecks eligibility rather than silently changing the promised interruption policy. Explain the selected mode and any data/session impact. If already current, report that and do not rebuild unless the user requested a reinstall/rebuild. For Full, the `full via:` line says whether the applier replaces the installed files itself (`swap`, when the installer would write nothing else) or runs the installer; the session impact and the verification below are the same, and a swap leaves the installed GUI with the unbundled `UNK` marker.

The installed host stamp is the eligibility baseline, **not a GUI build stamp**. Inspect runtime source differences since that baseline and any saved update plan/report before saying the GUI is current. Matching installed/local executable hashes can both refer to an older build; they do not prove the current source was compiled. If GUI provenance is unknown, say so rather than skipping an explicitly requested update on that evidence alone.

## 2. Capture the before-state and disclose impact

For a read-only inventory, use the bundled inspector:

```powershell
node .omp\skills\omp-desktop-update\scripts\inspect.mjs capture --out "<absolute private evidence directory>\before.json"
```

Use a disposable preflight directory such as `.spike-tmp\update-inventory-<timestamp>\` for this standalone capture. Reserve a **different, not-yet-created** `.spike-tmp\update-<timestamp>\` for the actual run: `run.ps1 -EvidenceDir` refuses existing directories and creates its own protected directory. The supervisor also captures/rechecks before scheduling and immediately before the worker starts building; that fresh `before.json` is the run's verification baseline.

Review the affected inventory and surface:

- Running Desktop-owned OMP sessions versus shells; their directories/profiles and identifiers, without chat/terminal content.
- External sessions that must remain running and reconnect.
- For Full: whether the **running** host supports restore. With owned PTYs and no restore support, stop instead of allowing the old host to quit without saving.
- Dirty-tree refusal, session journal/directory problems, busy/waiting sessions, and unsaved editor-buffer risk.
- Any bridge/relay outage that already exists, so it is not misreported as a newly introduced regression.

A stale/missing real `host.json` with an installed host still running is **not** an empty inventory. Capture refuses this condition. Report the endpoint/process mismatch; do not overwrite the descriptor, start a competing host, or stop existing processes to manufacture a baseline.

Before initiating the update, give the evidence path and tell the user that a full update can end this very agent process if it is Desktop-owned. The worker's report will survive, but resuming a conversation does not automatically resume an interrupted agent turn. Do not promise another chat message from a process that is about to end.

## 3. Execute through the independent supervisor

Only for explicit update intent, after the preceding safety gates:

```powershell
# Use the exact mode selected by preview; this is a REAL update.
pwsh -NoProfile -File .omp\skills\omp-desktop-update\scripts\run.ps1 `
  -Mode <GuiOnly-or-Full> -EvidenceDir "<absolute private evidence directory>"
```

Pass `-AllowDirty`, a different idle timeout, or `-IfBusy Quit` only when explicitly requested. The default preserves busy OMP sessions by aborting. Do not use a test host/install-directory override for an actual update.

The supervisor performs preflight, creates a private evidence directory, captures before-state, prints affected PTYs, then starts its one-shot scheduled worker. The worker invokes the existing updater, verifies host/API/inventory/artifacts and native GUI window/capture, and writes `report.json` plus `report.md`. It unregisters only its own task when finished. The foreground command exits after worker startup; **exit 0 here is not update completion**. Track the worker until a terminal report using available job/wait tools, then read the report. Do not launch a second update while it runs.

If the updater returns nonzero, report its exact exit code and stage:

- `3`: OMP still busy/waiting; nothing stopped or installed.
- `4`: restore save failed; the host and sessions are left running.
- `1`/other: inspect the stage and redacted diagnostics, plus `%LOCALAPPDATA%\OmpDesktop\updates\status.json` (`rolledBack`, `message`) and the `apply-*.log` beside it; build refusal/failure, a rejected or stale stage, swap/rollback, installer, or startup can have different effects. Do not infer that nothing changed for every failure. Files an apply replaced are in `%LOCALAPPDATA%\OmpDesktop\updates\prev\`.

Never fall back to a direct installer or forced quit to get past an abort/save failure. The worker may open the installed GUI once for startup recovery; it does not quit/restart a running host. Report any such recovery rather than hiding it.

## 4. Verify the reopened app, not just the updater

Read `report.json` and `report.md`. The inspector checks the following against the saved baseline, with bounded startup/reconnect waiting:

- **Host/API:** authenticated read-only requests work; the correct installed host/build is running. GuiOnly retains the old host PID/stamp; Full requires the new expected commit/dirty stamp and a different host PID when one previously ran.
- **Binaries/bridge:** installed GUI matches the built GUI; only the exact Tauri NSIS-versus-unbundled marker may differ. Full also checks host/bridge artifacts. GuiOnly requires host/bridge artifacts to remain unchanged.
- **GuiOnly inventory:** old running PTY IDs still identify the same live child processes. Preexisting logical sessions, bridge connectivity, and relay connectivity recover.
- **Full inventory:** a fresh restore report accounts for every baseline owned PTY, not a stale report from an earlier update. Check every report entry, including sessions opened while building. A successful spawn is not enough: resumed OMP must become live with the right conversation/profile/directory; reopened shells must remain live in the right directory. `alreadyLive` must match the existing conversation. Missing/skipped/failed entries, missing journals, changed directories or shell home-directory fallback are reported, not quietly accepted.
- **External sessions:** the same externally owned process/conversation remains discoverable; previously working bridge/relay connectivity returns.
- **Saved data:** settings compare without exposing values; known journal files remain present. Do not compare journal byte hashes because live journals legitimately append.
- **Native GUI:** installed-path process, responding state, visible main window, and an actual screenshot, using `app/scripts/win-probe.ps1`. Missing/failed capture is a failed check, not visual proof.

Then **open the saved screenshot with the image-capable read tool**. Confirm that OMP Desktop actually renders its shell, session sidebar and main content without a blank screen or visible startup/disconnection error. Use native read-only window/UI Automation inspection as needed; release UI debugging/CDP is intentionally disabled, so do not weaken it. Confirm the expected selected session/panel/terminal ownership against the restore mapping and what is observable, without selecting/joining or sending input to another user's session. A screenshot alone does not prove scrollback, cookies, every pane, or restored selection that is not visible: record those checks as unverified when inaccessible.

For changed feature paths requiring interaction, use a **separate isolated host/test GUI and only throwaway sessions you start**, following `docs/development.md#isolated-test-host`; never exercise them on the restored user's sessions. Keep model calls off unless a real prompt is necessary. Clean up only your test processes/directories and confirm their `host.json` is gone.

The unattended worker leaves a successful automatic run as **needs-visual-review**, not “everything works.” Only after actual inspection append a timestamped visual-review result and evidence to that run's report, preserving the automatic check results. If inspection is unavailable, leave it explicitly unverified. Do not convert a failed automatic check to pass by editing the report.

## 5. Resume verification without running another update

For a previous run, find its explicit evidence directory and read its reports first. Do not rerun an update just because the original agent died. To rerun read-only verification against its baseline:

```powershell
pwsh -NoProfile -File .omp\skills\omp-desktop-update\scripts\run.ps1 `
  -VerifyOnly -Mode <original-GuiOnly-or-Full> `
  -Before "<original evidence directory>\before.json" `
  -EvidenceDir "<fresh absolute evidence directory>"
```

Preserve the original updater exit and expected build metadata when interpreting the new health report. A later checkout/build or another host restart can invalidate comparisons; report that mismatch instead of certifying the original update from unrelated current state. Verification-only must not schedule, update, activate/reopen, or stop anything.

## 6. Deliver an evidence-backed result

Use this compact format:

```text
Update: completed | aborted | failed | not run
Mode/build: GuiOnly|Full; requested commit; observed host commit; updater exit
Reopened GUI: verified | failed | unverified; screenshot/native evidence
Sessions: <restored/preserved counts>; <missing/skipped/failed entries with ids/reasons>
Saved data: settings/journal checks; any failures or unverified items
Broke: exact failing stage/check, expected vs observed, preexisting vs new when known
Limits: checks not exercised (no claim of exhaustive feature coverage)
Evidence: absolute report/log/screenshot paths
Next: safest concrete recovery, or none
```

For a failure, include each affected session/terminal identifier, the observed outcome/reason, and whether it remains live or only its saved journal remains known. Distinguish blocked/busy abort, failed installation, successful installation with broken restore, and healthy automatic checks awaiting UI inspection. Never fabricate a cause from an absent row: sessions can exit naturally between inventory and the actual restore capture. Do not claim “no data loss” when unsaved/in-memory state was not preserved.
