/**
 * Live xterm.js terminals keyed by PTY id. Terminals stay attached while their tab is hidden so
 * switching back is instant; beyond the cap the least recently shown one is detached and freed
 * (its process keeps running in the host and re-attaches with scrollback on demand).
 */
import { host } from "../../host";
import { PtyTerminal } from "./PtyTerminal";
import type { PtyKind } from "./PtyTerminal";

/** Also bounds WebGL contexts (browsers cap them at ~16 per page). */
const MAX_LIVE_TERMINALS = 8;

const terminals = new Map<number, PtyTerminal>();
const mounted = new Set<number>();
let exitHooked = false;

function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  host.on("pty.exit", ({ ptyId, code }) => terminals.get(ptyId)?.markExited(code));
}

function evict(): void {
  // Map iteration order is insertion order; `acquire` re-inserts on use, so the first is the LRU.
  for (const [ptyId, terminal] of terminals) {
    if (terminals.size <= MAX_LIVE_TERMINALS) return;
    if (mounted.has(ptyId)) continue;
    terminals.delete(ptyId);
    terminal.dispose();
  }
}

/** Mounts the terminal for `ptyId` into `container`; returns the unmount function. */
export function mountTerminal(ptyId: number, kind: PtyKind, container: HTMLElement): { terminal: PtyTerminal; unmount: () => void } {
  hookExit();
  let terminal = terminals.get(ptyId);
  if (terminal) terminals.delete(ptyId);
  else terminal = new PtyTerminal(ptyId, kind);
  terminals.set(ptyId, terminal);
  mounted.add(ptyId);
  terminal.mount(container);
  evict();
  const t = terminal;
  return {
    terminal: t,
    unmount: () => {
      mounted.delete(ptyId);
      t.unmount();
    },
  };
}

/** Frees the terminal of a PTY that was killed or removed. */
export function releaseTerminal(ptyId: number): void {
  const terminal = terminals.get(ptyId);
  if (!terminal) return;
  terminals.delete(ptyId);
  mounted.delete(ptyId);
  terminal.dispose();
}
