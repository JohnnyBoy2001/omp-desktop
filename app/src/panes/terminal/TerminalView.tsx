import { useEffect, useRef } from "react";
import { mountTerminal } from "./pool";
import type { PtyKind } from "./PtyTerminal";

type Props = {
  ptyId: number;
  kind: PtyKind;
  /** Exit code when the PTY is known to have exited (shown once in the terminal). */
  exited: { code: number | null } | null;
  autoFocus?: boolean;
};

/** Hosts the pooled xterm.js terminal for a PTY while mounted. */
export function TerminalView({ ptyId, kind, exited, autoFocus = true }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const exitCode = exited ? exited.code : undefined;

  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    const { terminal, unmount } = mountTerminal(ptyId, kind, container);
    if (exitCode !== undefined) terminal.markExited(exitCode);
    if (autoFocus) terminal.focus();
    return unmount;
  }, [ptyId, kind, exitCode, autoFocus]);

  return <div ref={ref} className={`rp-term-host${kind === "omp" ? " rp-term-host-omp" : ""}`} data-keyscope="local" />;
}
