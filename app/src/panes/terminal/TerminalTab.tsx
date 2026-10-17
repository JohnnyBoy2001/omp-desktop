/**
 * Terminal tab: shells (host `terminalShell` setting, default PowerShell) in the session cwd, hosted by the host's
 * ConPTY (survive GUI reloads).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen, Plus, SquareTerminal, X } from "lucide-react";
import { host } from "../../host";
import { describeError, notify, shellName, useHostStatus, useShellName } from "../../state";
import { PaneEmpty } from "../PaneEmpty";
import { samePath } from "../paths";
import { updatePanel, usePanelState, usePanesStore } from "../store";
import { releaseTerminal } from "./pool";
import { ptySnapshot, refreshPtys, usePtys } from "./ptys";
import { TerminalView } from "./TerminalView";

type Props = { sessionKey: string; cwd: string | null; visible: boolean };

function claimedPtyIds(): Set<number> {
  const claimed = new Set<number>();
  for (const s of Object.values(usePanesStore.getState().sessions)) s.terminals.ptyIds.forEach((id) => claimed.add(id));
  return claimed;
}

export function TerminalTab({ sessionKey, cwd, visible }: Props) {
  const panel = usePanelState(sessionKey);
  const { ptys, loaded } = usePtys();
  const connected = useHostStatus().state === "connected";
  const [spawning, setSpawning] = useState(false);
  const autoSpawned = useRef(false);
  const { ptyIds, active } = panel.terminals;
  // Hosts that predate `PtyInfo.program`: every tab is named after the shell the next terminal starts.
  const fallbackName = useShellName() ?? "shell";

  // Reconcile with the host: forget PTYs it no longer has; adopt unclaimed shells in this cwd
  // (e.g. after the persisted panel state was cleared).
  useEffect(() => {
    if (!loaded || !cwd) return;
    const byId = new Map(ptys.map((p) => [p.ptyId, p]));
    const kept = ptyIds.filter((id) => byId.get(id)?.kind === "shell");
    const claimed = claimedPtyIds();
    const adopted = ptys
      .filter((p) => p.kind === "shell" && !p.exited && !claimed.has(p.ptyId) && samePath(p.cwd, cwd))
      .map((p) => p.ptyId);
    if (kept.length === ptyIds.length && adopted.length === 0) return;
    const next = [...kept, ...adopted];
    updatePanel(sessionKey, (s) => ({
      ...s,
      terminals: { ptyIds: next, active: active !== null && next.includes(active) ? active : (next[0] ?? null) },
    }));
  }, [loaded, ptys, ptyIds, active, cwd, sessionKey]);

  const spawn = useCallback(async () => {
    if (!cwd) return;
    setSpawning(true);
    try {
      const { ptyId } = await host.call<{ ptyId: number }>("pty.spawnShell", { cwd, cols: 120, rows: 30 });
      // Reconciliation forgets ids missing from the inventory, so the inventory must include the
      // new PTY before it is added (the host's `pty.list` push can trail this response).
      await refreshPtys();
      updatePanel(sessionKey, (s) => ({
        ...s,
        // The host's `pty.list` push may already have let reconciliation adopt it.
        terminals: {
          ptyIds: s.terminals.ptyIds.includes(ptyId) ? s.terminals.ptyIds : [...s.terminals.ptyIds, ptyId],
          active: ptyId,
        },
      }));
    } catch (err) {
      notify("error", "Could not start a terminal", describeError(err));
    } finally {
      setSpawning(false);
    }
  }, [cwd, sessionKey]);

  // First visit: open one shell automatically.
  useEffect(() => {
    if (!visible || !loaded || !connected || !cwd || ptyIds.length > 0 || autoSpawned.current) return;
    autoSpawned.current = true;
    void spawn();
  }, [visible, loaded, connected, cwd, ptyIds.length, spawn]);

  const close = (ptyId: number) => {
    const info = ptySnapshot().ptys.find((p) => p.ptyId === ptyId);
    if (info && !info.exited) host.call("pty.kill", { ptyId }).catch(() => undefined);
    releaseTerminal(ptyId);
    updatePanel(sessionKey, (s) => {
      const next = s.terminals.ptyIds.filter((id) => id !== ptyId);
      const idx = s.terminals.ptyIds.indexOf(ptyId);
      const nextActive = s.terminals.active === ptyId ? (next[Math.max(0, idx - 1)] ?? null) : s.terminals.active;
      return { ...s, terminals: { ptyIds: next, active: nextActive } };
    });
  };

  if (!cwd) return <PaneEmpty icon={<FolderOpen size={22} />} title="No working folder">This session has no working directory.</PaneEmpty>;
  const current = active !== null && ptyIds.includes(active) ? active : (ptyIds[0] ?? null);
  const currentInfo = ptys.find((p) => p.ptyId === current);

  return (
    <div className="rp-terminal">
      <div className="rp-subtabs" role="tablist">
        {ptyIds.map((id, i) => {
          const info = ptys.find((p) => p.ptyId === id);
          return (
            <div key={id} className={`rp-subtab${id === current ? " active" : ""}`} role="tab" aria-selected={id === current}>
              <button
                type="button"
                className="rp-subtab-label"
                onClick={() => updatePanel(sessionKey, (s) => ({ ...s, terminals: { ...s.terminals, active: id } }))}
                title={info?.cwd}
              >
                <SquareTerminal size={13} />
                {info?.program ? shellName(info.program) : fallbackName} {i + 1}
                {info?.exited ? <span className="faint"> (exited)</span> : null}
              </button>
              <button type="button" className="icon-btn rp-subtab-close" title="Kill terminal" onClick={() => close(id)}>
                <X size={12} />
              </button>
            </div>
          );
        })}
        <button type="button" className="icon-btn" title="New terminal" disabled={spawning || !connected} onClick={() => void spawn()}>
          <Plus size={14} />
        </button>
      </div>
      {current !== null && visible ? (
        <TerminalView
          key={current}
          ptyId={current}
          kind="shell"
          exited={currentInfo?.exited ? { code: currentInfo.exitCode } : null}
        />
      ) : (
        <div className="rp-empty">{connected ? (spawning ? "Starting terminal…" : "No terminal.") : "Waiting for the OMP Desktop host…"}</div>
      )}
    </div>
  );
}
