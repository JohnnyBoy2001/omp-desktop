/**
 * Right panel: Changes, Files, Terminal, Raw OMP and Browser tabs for one session. Tab state is
 * remembered per session; heavy state (terminals, editor models, browser panes) lives in
 * module-level caches so switching sessions or tabs is cheap.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { FileCode2, GitCompare, Globe, PanelRightClose, SquareTerminal, TerminalSquare } from "lucide-react";
import { host, inTauri } from "../host";
import type { LiveSession, SessionRef } from "../host";
import { toggleRightPanel, useLiveSession, usePreviousSession } from "../state";
import { BrowserTab } from "./browser/BrowserTab";
import { ChangesTab } from "./changes/ChangesTab";
import { FilesTab } from "./files/FilesTab";
import { useRepo } from "./repo";
import { updatePanel, usePanelState } from "./store";
import type { TabId } from "./store";
import { RawTab } from "./terminal/RawTab";
import { TerminalTab } from "./terminal/TerminalTab";
import { clearWatchedRoots, setWatchedRoots } from "./watch";
import "./panes.css";

type TabDef = { id: TabId; label: string; icon: ReactNode; title?: string };

const BASE_TABS: TabDef[] = [
  { id: "changes", label: "Changes", icon: <GitCompare size={14} /> },
  { id: "files", label: "Files", icon: <FileCode2 size={14} /> },
  { id: "terminal", label: "Terminal", icon: <SquareTerminal size={14} /> },
];
const RAW_TAB: TabDef = {
  id: "raw",
  label: "Raw OMP",
  icon: <TerminalSquare size={14} />,
  title: "The session's own omp terminal UI (sessions started from OMP Desktop only)",
};
const BROWSER_TAB: TabDef = { id: "browser", label: "Browser", icon: <Globe size={14} /> };

type BodyProps = { sessionKey: string; cwd: string | null; live: LiveSession | null };

/** Files, Changes and Browser use Tauri commands; in a plain browser (Vite dev) only PTY tabs work. */
const NEEDS_APP = <div className="rp-empty">This tab needs the OMP Desktop app.</div>;

function PanelBody({ sessionKey, cwd, live }: BodyProps) {
  const panel = usePanelState(sessionKey);
  const repo = useRepo(inTauri ? cwd : null);
  const repoRoot = repo.status?.repoRoot ?? null;
  // Raw OMP needs a host-owned ConPTY; terminal-started sessions' consoles belong to their terminal.
  const tabs = [...BASE_TABS, ...(live?.ptyId != null ? [RAW_TAB] : []), ...(live ? [BROWSER_TAB] : [])];
  const tab = tabs.some((t) => t.id === panel.tab) ? panel.tab : "changes";
  const [visited, setVisited] = useState<Set<TabId>>(() => new Set([tab]));

  useEffect(() => {
    setVisited((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  }, [tab]);

  useEffect(() => {
    if (inTauri && cwd) setWatchedRoots(repoRoot ? [repoRoot, cwd] : [cwd]);
  }, [cwd, repoRoot]);

  // Agent turns are the main source of changes: refresh as soon as one ends.
  const instanceId = live?.instanceId ?? null;
  const refresh = repo.refresh;
  useEffect(() => {
    if (!instanceId) return;
    return host.on("bridge.event", ({ instanceId: id, event }) => {
      if (id === instanceId && event.name === "agent_end") refresh();
    });
  }, [instanceId, refresh]);

  const changeCount = repo.status?.files.length ?? 0;
  const select = (id: TabId) => updatePanel(sessionKey, (s) => ({ ...s, tab: id }));
  const pane = (id: TabId, node: ReactNode) =>
    visited.has(id) ? (
      <div key={id} className="rp-pane" hidden={tab !== id}>
        {node}
      </div>
    ) : null;

  return (
    <div className="rp-root">
      <div className="rp-tabs" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`rp-tab${tab === t.id ? " active" : ""}`}
            title={t.title}
            onClick={() => select(t.id)}
          >
            {t.icon}
            <span>{t.label}</span>
            {t.id === "changes" && changeCount > 0 ? <span className="badge">{changeCount}</span> : null}
          </button>
        ))}
        <span className="rp-spacer" />
        <button type="button" className="icon-btn" title="Hide panel" onClick={toggleRightPanel}>
          <PanelRightClose size={15} />
        </button>
      </div>
      {pane("changes", inTauri ? <ChangesTab sessionKey={sessionKey} cwd={cwd} /> : NEEDS_APP)}
      {pane("files", inTauri ? <FilesTab sessionKey={sessionKey} cwd={cwd} /> : NEEDS_APP)}
      {pane("terminal", <TerminalTab sessionKey={sessionKey} cwd={cwd} visible={tab === "terminal"} />)}
      {live?.ptyId != null ? pane("raw", <RawTab session={live} visible={tab === "raw"} />) : null}
      {live ? pane("browser", inTauri ? <BrowserTab session={live} visible={tab === "browser"} /> : NEEDS_APP) : null}
    </div>
  );
}

/** The right-hand tool panel for `sessionRef` (live or previous session). */
export function RightPanel({ sessionRef }: { sessionRef: SessionRef }) {
  const live = useLiveSession(sessionRef.kind === "live" ? sessionRef.instanceId : null) ?? null;
  const previous = usePreviousSession(sessionRef.kind === "previous" ? sessionRef.path : null);
  const sessionKey = sessionRef.kind === "live" ? `live:${sessionRef.instanceId}` : `prev:${sessionRef.path}`;
  const cwd = live ? (live.bridge?.cwd ?? live.cwd) : (previous?.cwd ?? null);

  useEffect(() => (inTauri ? clearWatchedRoots : undefined), []);

  return <PanelBody key={sessionKey} sessionKey={sessionKey} cwd={cwd || null} live={live} />;
}
