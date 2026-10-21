/**
 * Usage-limit handoff outcomes (`handoff.status`, docs/protocol.md#event-handoff-status) as shell notices. The
 * progress itself is read from `LiveSession.handoff` (session pane banner, session list badge).
 */
import { host } from "../host";
import { notify } from "./notify";

let initialized = false;

/** Subscribes to the host's handoff events. Idempotent. */
export function initHandoff(): void {
  if (initialized) return;
  initialized = true;
  host.on("handoff.status", ({ status }) => {
    if (status.phase === "switched") {
      const to = [status.toAccount, status.toModel].filter(Boolean).join(" · ");
      notify("info", "Usage-limit handoff done", to ? `Continuing on ${to}` : undefined);
    } else if (status.phase === "exhausted") {
      notify("error", "Usage limit reached on every account", "Work stopped; handoff docs were written.");
    } else if (status.phase === "failed") {
      notify("error", "Usage-limit handoff failed", status.error);
    } else if (status.phase === "triggered") {
      notify("info", "Usage limit reached", `Handing off${status.window ? ` (${status.window})` : ""}…`);
    }
  });
}
