/**
 * Right panel: Changes, Files, Terminal, Raw OMP and Browser tabs for one session. Tab state is
 * remembered per session; heavy state (terminals, editor models, browser panes) lives in
 * module-level caches so switching sessions or tabs is cheap.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { FileCode2, GitCompare, Globe, MonitorX, PanelRightClose, SquareTerminal, TerminalSquare } from "lucide-react";
import { host, inTauri } from "../host";
import type { LiveSession, SessionRef } from "../host";
import { toggleRightPanel, useLiveSession, usePreviousSession } from "../state";
import { BrowserTab } from "./browser/BrowserTab";
import { autoScope, useBranch } from "./branch";
import { ChangesTab } from "./changes/ChangesTab";
import { FilesTab } from "./files/FilesTab";
import { PaneEmpty } from "./PaneEmpty";
import { useRepo } from "./repo";
import { panelKey, updatePanel, usePanelState } from "./store";
import type { TabId } from "./store";
import { RawTab } from "./terminal/RawTab";
import { TerminalTab } from "./terminal/TerminalTab";
import { clearWatchedRoots, setWatchedRoots } from "./watch";
import "./panes.css";

type TabDef = { id: TabId; label: string; icon: ReactNode; title?: string; about: string };

const BASE_TABS: TabDef[] = [
  { id: "changes", label: "Changes", icon: <GitCompare size={14} />, about: "Review and discard the session's git changes" },
  { id: "files", label: "Files", icon: <FileCode2 size={14} />, about: "Browse and edit files in the session folder" },
  { id: "terminal", label: "Terminal", icon: <SquareTerminal size={14} />, about: "PowerShell in the session folder" },
];
const RAW_TAB: TabDef = {
  id: "raw",
  label: "Raw OMP",
  icon: <TerminalSquare size={14} />,
  title: "The session's own omp terminal UI (sessions started from OMP Desktop only)",
  about: "The omp terminal UI of sessions started here",
};
const BROWSER_TAB: TabDef = {
  id: "browser",
  label: "Browser",
  icon: <Globe size={14} />,
  about: "A browser the session's agent can drive",
};

type BodyProps = { sessionKey: string; cwd: string | null; live: LiveSession | null };

/** Files, Changes and Browser use Tauri commands; in a plain browser (Vite dev) only PTY tabs work. */
const NEEDS_APP = (
  <PaneEmpty icon={<MonitorX size={22} />} title="Needs the desktop app">
    This tab uses OMP Desktop's native file, git and browser access.
  </PaneEmpty>
);

const HIDE_PANEL = (
  <button type="button" className="icon-btn" title="Hide panel" onClick={toggleRightPanel}>
    <PanelRightClose size={15} />
  </button>
);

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

  // The badge counts what the Changes tab shows: the branch's files in Branch scope (once computed there).
  const branch = useBranch(inTauri ? repoRoot : null, false, 0);
  const branchScope = (panel.changes.scope ?? autoScope(branch.changes)) === "branch" && branch.changes !== null;
  const changeCount = branchScope ? (branch.changes?.total ?? 0) : (repo.status?.files.length ?? 0);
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
        {HIDE_PANEL}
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
  const sessionKey = panelKey(sessionRef);
  const cwd = live ? (live.bridge?.cwd ?? live.cwd) : (previous?.cwd ?? null);

  useEffect(() => (inTauri ? clearWatchedRoots : undefined), []);

  return <PanelBody key={sessionKey} sessionKey={sessionKey} cwd={cwd || null} live={live} />;
}

/** The right panel while no session is selected: what it will show, and a way to hide it. */
export function RightPanelEmpty() {
  return (
    <div className="rp-root">
      <div className="rp-tabs rp-tabs-empty">
        <span className="rp-tabs-caption">Session tools</span>
        <span className="rp-spacer" />
        {HIDE_PANEL}
      </div>
      <PaneEmpty title="No session selected">
        Pick a session on the left — its tools open here.
        <ul className="rp-launchers">
          {[...BASE_TABS, BROWSER_TAB, RAW_TAB].map((t) => (
            <li key={t.id}>
              <span className="rp-launcher-icon">{t.icon}</span>
              <span className="rp-launcher-label">{t.label}</span>
              <span className="rp-launcher-about">{t.about}</span>
            </li>
          ))}
        </ul>
      </PaneEmpty>
    </div>
  );
}
