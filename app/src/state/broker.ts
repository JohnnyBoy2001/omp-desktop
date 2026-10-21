/**
 * Auth broker status (docs/protocol.md#broker-status): fetched with `broker.status` on every host connection and
 * kept current by the host's `broker.status` events. `broker.warning` (a launch whose broker stayed down) becomes an
 * error notice. Hosts that predate the broker methods leave the status null.
 */
import { create } from "zustand";
import { host } from "../host";
import type { BrokerStatus } from "../host";
import { notify } from "./notify";

type BrokerState = { status: BrokerStatus | null };

export const useBroker = create<BrokerState>(() => ({ status: null }));

export function useBrokerStatus(): BrokerStatus | null {
  return useBroker((s) => s.status);
}

/** Re-reads `broker.status` (never rejects; an older host without it leaves the status null). */
export function refreshBrokerStatus(): Promise<void> {
  return host
    .call<BrokerStatus>("broker.status")
    .then((status) => useBroker.setState({ status }))
    .catch(() => useBroker.setState({ status: null }));
}

let initialized = false;

/** Subscribes to the host's broker events. Idempotent. */
export function initBroker(): void {
  if (initialized) return;
  initialized = true;
  host.on("broker.status", (status) => useBroker.setState({ status }));
  host.on("broker.warning", ({ message }) => notify("error", "Auth broker unavailable", message));
}
