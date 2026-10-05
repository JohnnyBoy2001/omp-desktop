/**
 * Raw omp TUI of a host-owned session (started from OMP Desktop): xterm.js attached to the
 * session's ConPTY. Sessions started in another terminal have no host PTY — their console belongs
 * to that terminal — so the panel hides this tab for them.
 */
import type { LiveSession } from "../../host";
import { usePtys } from "./ptys";
import { TerminalView } from "./TerminalView";

type Props = { session: LiveSession; visible: boolean };

const HINTS: [keys: string, action: string][] = [
  ["Esc", "interrupt"],
  ["Ctrl+P", "model"],
  ["Shift+Tab", "effort"],
  ["Ctrl+C", "copy selection"],
];

export function RawTab({ session, visible }: Props) {
  const { ptys } = usePtys();
  const ptyId = session.ptyId;
  if (ptyId === null) return null;
  const info = ptys.find((p) => p.ptyId === ptyId);
  return (
    <div className="rp-terminal">
      <div
        className="rp-hint rp-hint-keys"
        title="Keys go straight to omp: Esc interrupts, Ctrl+P cycles models, Shift+Tab cycles effort. Ctrl+C copies when text is selected."
      >
        <span className="faint">Keys go to omp</span>
        {HINTS.map(([keys, action]) => (
          <span key={keys} className="rp-hint-item">
            <span className="kbd">{keys}</span> {action}
          </span>
        ))}
      </div>
      {visible ? (
        <TerminalView ptyId={ptyId} kind="omp" exited={info?.exited ? { code: info.exitCode } : null} />
      ) : null}
    </div>
  );
}
