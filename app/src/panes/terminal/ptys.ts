/** Host PTY inventory (`pty.list` + `pty.list`/`pty.exit` events), shared by the Terminal and Raw tabs. */
import { useSyncExternalStore } from "react";
import { host } from "../../host";
import type { PtyInfo } from "../../host";

type PtyState = { ptys: PtyInfo[]; loaded: boolean };

let state: PtyState = { ptys: [], loaded: false };
const listeners = new Set<() => void>();
let started = false;

function setState(next: PtyState): void {
  state = next;
  for (const listener of listeners) listener();
}

function reload(): void {
  host
    .call<PtyInfo[]>("pty.list")
    .then((ptys) => setState({ ptys, loaded: true }))
    .catch(() => undefined);
}

function start(): void {
  if (started) return;
  started = true;
  host.on("pty.list", ({ ptys }) => setState({ ptys, loaded: true }));
  host.on("pty.exit", ({ ptyId, code }) =>
    setState({
      ...state,
      ptys: state.ptys.map((p) => (p.ptyId === ptyId ? { ...p, exited: true, exitCode: code } : p)),
    }),
  );
  // (Re)load whenever the connection comes up — after a GUI reload or a host reconnect.
  host.onStatus((status) => {
    if (status.state === "connected") reload();
  });
  if (host.connected) reload();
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
