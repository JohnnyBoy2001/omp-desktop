---
name: omp-desktop-automations
description: Use before creating or changing an automation that starts omp without a person at the keyboard (scheduled task, cron job, watcher or polling script, CI step running `omp -p`). Decides with the user whether its sessions show in OMP Desktop's Previous Sessions or go to a separate folder.
---

# Where an automation's omp sessions go

OMP Desktop's Previous Sessions lists every journal in the omp session stores: `<base>\agent\sessions\<bucket>\*.jsonl` and `<base>\profiles\<name>\agent\sessions\<bucket>\*.jsonl`, with `<base>` = `%USERPROFILE%\.omp` (`%USERPROFILE%\<PI_CONFIG_DIR>` when that is set). omp writes there by default, including `omp -p`. A session carries no "automated" marker, so an automation that runs often fills that list unless it stores its sessions elsewhere.

## Ask before writing the automation

Ask the user once, before writing the command line:

> Sessions this automation starts are saved with your other omp sessions by default, so each run shows up in OMP Desktop's Previous Sessions. Keep them there, or store them in a separate folder so they don't show up?

- **Keep them there:** no flag; the user accepted that each run appears in Previous Sessions.
- **Separate folder:** ask where, offering 2-3 concrete suggestions; the user picks or names one. Good suggestions:
  - a `sessions` folder next to the automation's script or state (`<automation folder>\sessions`);
  - `%LOCALAPPDATA%\<automation name>\omp-sessions`.

  Pass `--session-dir "<folder>"` on every omp command the automation runs. omp then writes `<folder>\<timestamp>_<id>.jsonl`, which Previous Sessions never lists.
- The user may also want no journal at all: `--no-session` saves nothing and cannot be resumed or reviewed later. Offer it only when nobody needs to read the runs afterwards.

## Folder rules

- Never pick a folder directly inside a store's `sessions` folder (for example `%USERPROFILE%\.omp\agent\sessions\automation`): that is a bucket, and its journals are listed.
- Use an absolute path, and quote it when it can contain spaces.
- Record the choice where the automation's configuration lives, so later changes keep it.
