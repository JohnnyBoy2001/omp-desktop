/**
 * Host PTY inventory (`pty.list` + `pty.list`/`pty.exit` events), shared by the Terminal and Raw tabs. Applied only
 * after the connection's restore gate, so terminal reconciliation never sees new PTYs before an upgrade remap.
 */
import { useSyncExternalStore } from "react";
import { host } from "../../host";
import type { PtyInfo } from "../../host";
import { afterRestore } from "../../state/restore";

type PtyState = { ptys: PtyInfo[]; loaded: boolean };

let state: PtyState = { ptys: [], loaded: false };
const listeners = new Set<() => void>();
let started = false;

function setState(next: PtyState): void {
  state = next;
  for (const listener of listeners) listener();
}

/** Fetches the inventory now; resolves once the store holds it (never rejects). */
export function refreshPtys(): Promise<void> {
  return host
    .call<PtyInfo[]>("pty.list")
    .then((ptys) => afterRestore(() => setState({ ptys, loaded: true })))
    .catch(() => undefined);
}

function start(): void {
  if (started) return;
  started = true;
  host.on("pty.list", ({ ptys }) => void afterRestore(() => setState({ ptys, loaded: true })));
  host.on("pty.exit", ({ ptyId, code }) =>
    void afterRestore(() =>
      setState({
        ...state,
        ptys: state.ptys.map((p) => (p.ptyId === ptyId ? { ...p, exited: true, exitCode: code } : p)),
      }),
    ),
  );
  // (Re)load whenever the connection comes up — after a GUI reload or a host reconnect. The previous connection's
  // inventory may belong to an earlier host run, so it no longer counts as loaded until the new one is applied.
  host.onStatus((status) => {
    if (status.state !== "connected") return;
    if (state.loaded) setState({ ...state, loaded: false });
    void refreshPtys();
  });
  if (host.connected) void refreshPtys();
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePtys(): PtyState {
  return useSyncExternalStore(subscribe, () => state);
}

export function ptySnapshot(): PtyState {
  return state;
}
