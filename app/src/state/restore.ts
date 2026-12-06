/**
 * Upgrade restore (docs/protocol.md#host-restore): after a `--quit --restore`, the next host run respawns the
 * sessions and terminals under new PTY ids. Once per connection, before any session or PTY list of that connection is
 * applied, the GUI fetches the host's report and moves its panel state and selection from the old ids to the new ones.
 */
import { host } from "../host";
import { guiLog } from "../host/guiLog";
import type { RestoreReport } from "../host";
import { remapForRestore } from "../panes/store";
import { notify } from "./notify";
import { restoreSelection } from "./sessions";

/** Last applied `RestoreReport.id`: a report is applied once, however often the GUI (re)connects. */
const APPLIED_KEY = "omp-desktop:restore-applied:v1";
/** `host.restore` waits for the host's startup restore (≤3 s registry wait + spawns). */
const RESTORE_TIMEOUT_MS = 10_000;

let gate: { connectedAt: number; done: Promise<void> } | null = null;

/**
 * Resolves once this connection's restore report is applied (or there is none). One promise per connection, created
 * on the first call; never rejects. Everything that applies host session/PTY state chains on it, in call order.
 */
export function restoreGate(): Promise<void> {
  const { connectedAt } = host.status;
  if (connectedAt === null) return gate?.done ?? Promise.resolve();
  if (gate?.connectedAt !== connectedAt) gate = { connectedAt, done: applyRestore() };
  return gate.done;
}

/** Runs `apply` after {@link restoreGate}; calls made earlier on the same connection run first. */
export function afterRestore(apply: () => void): Promise<void> {
  return restoreGate().then(apply);
}

async function applyRestore(): Promise<void> {
  const started = performance.now();
  let report: RestoreReport | null;
  try {
    report = await host.call<RestoreReport | null>("host.restore", undefined, { timeoutMs: RESTORE_TIMEOUT_MS });
  } catch {
    guiLog("restore.gate", { ms: Math.round(performance.now() - started), status: "error" });
    // A host that predates restore answers `unknown_method`; a timeout or disconnect also means nothing to apply.
    return;
  }
  const gateMs = Math.round(performance.now() - started);
  if (!report || localStorage.getItem(APPLIED_KEY) === report.id) {
    guiLog("restore.gate", { ms: gateMs, status: "noop", entries: report?.entries.length ?? 0 });
    return;
  }
  try {
    remapForRestore(report);
    restoreSelection(report);
    for (const entry of report.entries) {
      if (entry.kind === "omp" && entry.wasBusy && entry.outcome === "resumed") {
        notify("info", `${entry.title || "A session"} was mid-turn and resumed from its last saved message`);
      }
    }
  } catch (err) {
    console.error("applying the upgrade restore failed", err);
  }
  localStorage.setItem(APPLIED_KEY, report.id);
  guiLog("restore.gate", { ms: gateMs, status: "applied", entries: report.entries.length });
}
