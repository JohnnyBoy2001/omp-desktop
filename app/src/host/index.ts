/** Host connection singleton and shared wire types. Consumers: `host.call/on/onPty/ptyInput`, `host.status`. */
import { HostClient } from "./client";

export const host = new HostClient();

export { HostClient, HostError } from "./client";
export type { CallOptions, PtyListenerOptions } from "./client";
export { inTauri } from "./platform";
export type * from "./types";

/** Convenience for `bridge.call` on a live session; rejects with the bridge's error code (e.g. `composer_busy`). */
export function bridgeCall<T = unknown>(instanceId: string, method: string, params?: unknown): Promise<T> {
  return host.call<T>("bridge.call", { instanceId, method, params: params ?? {} });
}
