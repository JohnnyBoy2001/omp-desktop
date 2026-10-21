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
      notify("info", "Usage-limit handoff done", status.toAccount ? `Continuing on ${status.toAccount}` : undefined);
    } else if (status.phase === "reserve") {
      const soft = status.soft === undefined ? "the soft limit" : `${Math.round(status.soft * 100)}%`;
      notify("info", `All accounts over ${soft}`, `Continuing on ${status.fromAccount ?? "the current account"} in reserve.`);
    } else if (status.phase === "waiting") {
      const until =
        status.resumeAt === undefined
          ? "the 5-hour reset"
          : new Date(status.resumeAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      notify(
        "error",
        "Every account is over the hard limit",
        `Work stopped; waiting until ${until} to resume${status.toAccount ? ` on ${status.toAccount}` : ""}. Sending a message cancels the wait.`,
      );
    } else if (status.phase === "cancelled") {
      notify("info", "Scheduled resume cancelled", "You are driving the session again.");
    } else if (status.phase === "exhausted") {
      notify("error", "Usage limit reached on every account", "Work stopped; handoff docs were written.");
    } else if (status.phase === "failed") {
      notify("error", "Usage-limit handoff failed", status.error);
    } else if (status.phase === "triggered") {
      notify("info", "Usage limit reached", `Handing off${status.window ? ` (${status.window})` : ""}…`);
    }
  });
}
