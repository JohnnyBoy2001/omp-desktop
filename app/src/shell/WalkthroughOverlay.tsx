/**
 * Interactive first-run guided walkthrough overlay.
 * Mounts the REAL OMP Desktop components (CommandPalette, NewSessionDialog, SettingsDialog,
 * SessionHeader, Transcript, AgentHub, TodoTree, VendorLogo, real QR code phone dialog, real
 * `.lp` / `.sv-pane` / `.rp` / `.ctx-menu` / `.sv-mh-dialog` chrome) fed by safe in-memory demo data.
 */
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Brain,
  ChevronDown,
  ChevronRight,
  CircleArrowDown,
  Command,
  Eye,
  EyeOff,
  FileCode2,
  Focus,
  Folder,
  FolderGit2,
  GitBranchPlus,
  GitCompare,
  GitPullRequest,
  Globe,
  ImagePlus,
  Layers,
  ListPlus,
  ListTodo,
  Mail,
  Mic,
  PanelRightClose,
  Pencil,
  Plus,
  Power,
  Search,
  Settings,
  Smartphone,
  Sparkles,
  SquareTerminal,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { encodeQR } from "qr";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AgentHub, type HubViewMode } from "../collab-ui/agents/AgentHub";
import { TodoTree } from "../collab-ui/todos/TodoTree";
import { ModelHub } from "../session/ModelHub";
import { Transcript } from "../collab-ui/transcript/Transcript";
import { SessionHeader } from "../session/SessionHeader";
import { VendorLogo } from "../session/VendorLogo";
import {
  WALKTHROUGH_SECTION_LABELS,
  WALKTHROUGH_STEPS,
  computePopoverPosition,
  finishWalkthrough,
  goToWalkthroughStep,
  nextWalkthroughStep,
  prevWalkthroughStep,
  resolveWalkthroughKeyAction,
  sectionProgress,
  skipWalkthrough,
  useOverlay,
  useWalkthrough,
} from "../state";
import type { WalkthroughRect, WalkthroughRightTab, WalkthroughSection } from "../state";
import { CommandPalette } from "./CommandPalette";
import { FeedbackDialog } from "./FeedbackDialog";
import { NewSessionDialog } from "./NewSessionDialog";
import { SettingsDialog } from "./SettingsDialog";
import {
  DEMO_AGENT_LIFECYCLE,
  DEMO_AGENT_PROGRESS,
  DEMO_AGENT_SNAPSHOTS,
  DEMO_MODEL_CATALOG,
  DEMO_PREVIOUS_SESSIONS,
  DEMO_REPOS,
  DEMO_SESSIONS,
  DEMO_SLASH_COMMANDS,
  DEMO_TODO_PHASES,
  DEMO_TRANSCRIPT_ENTRIES,
} from "./WalkthroughDemoData";
import type { DemoRepoId, DemoSessionId } from "./WalkthroughDemoData";
import "./walkthrough.css";

const POPOVER_W = 440;
const POPOVER_HERO_W = 520;
const POPOVER_DEFAULT_H = 310;

function DemoQrCode({ text }: { text: string }) {
  const { d, size } = useMemo(() => {
    const rows = encodeQR(text, "raw", { ecc: "medium", border: 4 });
    let path = "";
    for (let y = 0; y < rows.length; y++) {
      const row = rows[y]!;
      for (let x = 0; x < row.length; x++) if (row[x]) path += `M${x} ${y}h1v1h-1z`;
    }
    return { d: path, size: rows.length };
  }, [text]);
  return (
    <svg className="ph-qr" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label="Demo QR code">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

const SECTION_ORDER: readonly WalkthroughSection[] = ["intro", "left", "middle", "right", "finish"];

const SECTION_FIRST_INDEX: Record<WalkthroughSection, number> = {
  intro: WALKTHROUGH_STEPS.findIndex((s) => s.section === "intro"),
  left: WALKTHROUGH_STEPS.findIndex((s) => s.section === "left"),
  middle: WALKTHROUGH_STEPS.findIndex((s) => s.section === "middle"),
  right: WALKTHROUGH_STEPS.findIndex((s) => s.section === "right"),
  finish: WALKTHROUGH_STEPS.findIndex((s) => s.section === "finish"),
};

const RIGHT_TAB_STEP_INDEX: Record<WalkthroughRightTab, number> = {
  changes: WALKTHROUGH_STEPS.findIndex((s) => s.id === "right-changes"),
  files: WALKTHROUGH_STEPS.findIndex((s) => s.id === "right-files"),
  terminal: WALKTHROUGH_STEPS.findIndex((s) => s.id === "right-terminal"),
  todos: WALKTHROUGH_STEPS.findIndex((s) => s.id === "right-todos"),
  raw: WALKTHROUGH_STEPS.findIndex((s) => s.id === "right-raw-omp"),
  browser: WALKTHROUGH_STEPS.findIndex((s) => s.id === "right-browser"),
  pr: WALKTHROUGH_STEPS.findIndex((s) => s.id === "right-pr"),
};
const EMPTY_ACTIVE_TOOLS = new Map();

export function WalkthroughOverlay(): ReactNode {
  const active = useWalkthrough((s) => s.active);
  const stepIndex = useWalkthrough((s) => s.stepIndex);
  useOverlay(active);

  if (!active) return null;
  return <WalkthroughSandbox stepIndex={stepIndex} />;
}

function WalkthroughSandbox({ stepIndex }: { stepIndex: number }): ReactNode {
  const step = WALKTHROUGH_STEPS[stepIndex] ?? WALKTHROUGH_STEPS[0];
  const sec = sectionProgress(stepIndex);
  const total = WALKTHROUGH_STEPS.length;
  const isLast = stepIndex === total - 1;

  const [demoRepo, setDemoRepo] = useState<"all" | DemoRepoId>(step.preset.demoRepo ?? "all");
  const [demoSessionId, setDemoSessionId] = useState<DemoSessionId>(step.preset.demoSession ?? "auth-fix");
  const [previousExpanded, setPreviousExpanded] = useState<boolean>(Boolean(step.preset.previousExpanded));
  const [feedbackPreview, setFeedbackPreview] = useState(false);
  const [prevQuery, setPrevQuery] = useState("");
  const [condensed, setCondensed] = useState<boolean>(Boolean(step.preset.condensed));
  const [rightTab, setRightTab] = useState<WalkthroughRightTab>(step.preset.rightTab ?? "changes");
  const [agentSelectedId, setAgentSelectedId] = useState<string | null>(DEMO_AGENT_SNAPSHOTS[0].id);
  const [agentViewMode, setAgentViewMode] = useState<HubViewMode>("flat");
  const [phoneAccess, setPhoneAccess] = useState<"view" | "control">("view");

  useEffect(() => {
    setDemoRepo(step.preset.demoRepo ?? "all");
    setDemoSessionId(step.preset.demoSession ?? "auth-fix");
    setPreviousExpanded(Boolean(step.preset.previousExpanded));
    setFeedbackPreview(false);
    setPrevQuery("");
    setCondensed(Boolean(step.preset.condensed));
    setRightTab(step.preset.rightTab ?? "changes");
  }, [step]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (feedbackPreview && e.key === "Enter") return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      const action = resolveWalkthroughKeyAction(e.key, tag);
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      if (action === "exit") skipWalkthrough();
      else if (action === "next") nextWalkthroughStep();
      else prevWalkthroughStep();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [feedbackPreview]);

  useEffect(() => {
    const blurDemoInput = () => {
      const active = document.activeElement as HTMLElement | null;
      if (!active || !rootRef.current?.contains(active)) return;
      if (active.closest(".wt-modal-stage") && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
        active.blur();
      }
    };
    blurDemoInput();
    const raf = requestAnimationFrame(blurDemoInput);
    return () => cancelAnimationFrame(raf);
  }, [step.id]);

  const rootRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [targetRect, setTargetRect] = useState<WalkthroughRect | null>(null);
  const [anchorRect, setAnchorRect] = useState<WalkthroughRect | null>(null);
  const [triggerRect, setTriggerRect] = useState<WalkthroughRect | null>(null);
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const [popoverSize, setPopoverSize] = useState(() => ({ width: POPOVER_W, height: POPOVER_DEFAULT_H }));
  const overlay = step.preset.overlay ?? "none";
  const isHeroStep = step.placement === "center" || step.target === "center";
  const isFullModalStep =
    overlay === "palette" ||
    overlay === "new-session" ||
    overlay === "settings-flash" ||
    overlay === "phone-link" ||
    overlay === "model-roles" ||
    overlay === "model-roles-assign";

  useLayoutEffect(() => {
    const measure = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });

      if (popoverRef.current) {
        const pr = popoverRef.current.getBoundingClientRect();
        if (pr.width > 0 && pr.height > 0) {
          setPopoverSize((prev) =>
            Math.abs(prev.width - pr.width) < 1 && Math.abs(prev.height - pr.height) < 1
              ? prev
              : { width: pr.width, height: pr.height },
          );
        }
      }

      // Highlight the header trigger button (Phone / Sub-agents), ModelHub shortcut bar, or Settings left sidebar.
      const triggerSelector =
        overlay === "phone-link"
          ? 'button[aria-label="Open on phone"]'
          : overlay === "subagents"
            ? 'button[aria-label="Agents"]'
            : overlay === "model-roles"
              ? ".sv-mh-foot"
              : overlay === "settings-flash"
                ? ".st-sidebar"
                : null;
      let measuredTrigger: WalkthroughRect | null = null;
      if (triggerSelector) {
        const tr = rootRef.current?.querySelector<HTMLElement>(triggerSelector)?.getBoundingClientRect();
        const inset = overlay === "settings-flash" ? 0 : 4;
        measuredTrigger =
          tr && tr.width > 0
            ? { left: tr.left - inset, top: tr.top - inset, width: tr.width + inset * 2, height: tr.height + inset * 2 }
            : null;
      }
      setTriggerRect(measuredTrigger);

      if (isHeroStep) {
        setTargetRect(null);
        setAnchorRect(null);
        return;
      }

      if (isFullModalStep) {
        setTargetRect(null);
        if (overlay === "settings-flash" && measuredTrigger) {
          setAnchorRect(measuredTrigger);
          return;
        }
        const modalSelector =
          overlay === "palette"
            ? ".wt-modal-stage .palette, .wt-modal-stage [cmdk-root], .wt-modal-stage .modal"
            : overlay === "new-session"
              ? ".wt-modal-stage .modal"
              : overlay === "phone-link"
                ? ".wt-modal-stage .ph-modal"
                : overlay === "model-roles" || overlay === "model-roles-assign"
                  ? ".wt-modal-stage .sv-mh-dialog"
                  : null;
        const modalEl = modalSelector ? rootRef.current?.querySelector<HTMLElement>(modalSelector) : null;
        const mr = modalEl?.getBoundingClientRect();
        setAnchorRect(
          mr && mr.width > 0 && mr.height > 0
            ? { left: mr.left, top: mr.top, width: mr.width, height: mr.height }
            : null,
        );
        return;
      }

      const el =
        step.section === "right"
          ? rootRef.current?.querySelector<HTMLElement>(".wt-right-pane")
          : rootRef.current?.querySelector<HTMLElement>(`[data-wt-target="${step.target}"]`);
      if (!el) {
        setTargetRect(null);
        setAnchorRect(null);
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) {
        setTargetRect(null);
        setAnchorRect(null);
        return;
      }
      const pad = step.section === "right" ? 0 : 5;
      const rect: WalkthroughRect = {
        left: Math.max(2, r.left - pad),
        top: Math.max(38, r.top - pad),
        width: r.width + pad * 2,
        height: r.height + pad * 2,
      };
      setTargetRect(rect);
      setAnchorRect(rect);
    };

    measure();
    const raf = requestAnimationFrame(measure);
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", measure);
    };
  }, [step.id, step.section, step.target, overlay, demoRepo, previousExpanded, rightTab, condensed, isFullModalStep, isHeroStep]);

  const activeSession = useMemo(
    () => DEMO_SESSIONS.find((s) => s.id === demoSessionId) ?? DEMO_SESSIONS[0],
    [demoSessionId],
  );

  const visibleSessions = useMemo(
    () => (demoRepo === "all" ? DEMO_SESSIONS : DEMO_SESSIONS.filter((s) => s.repoId === demoRepo)),
    [demoRepo],
  );

  const filteredPrevious = useMemo(() => {
    const q = prevQuery.trim().toLowerCase();
    if (!q) return DEMO_PREVIOUS_SESSIONS;
    return DEMO_PREVIOUS_SESSIONS.filter(
      (p) => p.title.toLowerCase().includes(q) || p.folder.toLowerCase().includes(q),
    );
  }, [prevQuery]);

  const memoTranscript = useMemo(
    () => (
      <Transcript
        entries={DEMO_TRANSCRIPT_ENTRIES}
        stream={null}
        streamDone={true}
        activeTools={EMPTY_ACTIVE_TOOLS}
        working={false}
        condensed={condensed}
      />
    ),
    [condensed],
  );

  const popPos = computePopoverPosition({
    target: anchorRect,
    preferred: step.placement ?? "right",
    popover: {
      width: isHeroStep ? Math.max(popoverSize.width, POPOVER_HERO_W) : popoverSize.width,
      height: popoverSize.height,
    },
    viewport,
  });
  return (
    <div className="wt-root" ref={rootRef} role="dialog" aria-modal="true" aria-label="OMP Desktop guided walkthrough">
      {/* Top walkthrough bar */}
      <div className="wt-banner">
        <div className="wt-banner-left">
          <span className="wt-badge">
            <Sparkles size={12} aria-hidden />
            Guided walkthrough
          </span>
          <div className="wt-banner-sections" role="tablist" aria-label="Walkthrough sections">
            {SECTION_ORDER.map((secId) => (
              <button
                key={secId}
                type="button"
                role="tab"
                aria-selected={step.section === secId}
                className={`wt-sec-pill${step.section === secId ? " is-active" : ""}`}
                onClick={() => goToWalkthroughStep(SECTION_FIRST_INDEX[secId])}
              >
                {WALKTHROUGH_SECTION_LABELS[secId]}
              </button>
            ))}
          </div>
          <span className="faint">Interactive demo data — your real sessions are untouched</span>
        </div>
        <div className="wt-banner-right">
          <span className="faint">
            Step {stepIndex + 1} / {total}
          </span>
          <button type="button" className="wt-skip-top" onClick={skipWalkthrough}>
            Exit tour (Esc)
          </button>
        </div>
      </div>

      {/* 3-pane real-chrome shell */}
      <div className="wt-shell">
        {/* ── LEFT PANE (real shell.css `.lp` classes) ────────────────────── */}
        <aside className="lp wt-left-pane">
          <header className="lp-head">
            <span className="lp-brand">
              <span className="lp-logo" aria-hidden>
                π
              </span>
              OMP Desktop
            </span>
            <span className="lp-head-actions">
              <span className="wt-lp-nav-group" data-wt-target="left-nav-arrows">
                <button type="button" className="icon-btn" title="Back (Alt+←)">
                  <ArrowLeft size={15} />
                </button>
                <button type="button" className="icon-btn" title="Forward (Alt+→)">
                  <ArrowRight size={15} />
                </button>
              </span>
              <button type="button" className="icon-btn" title="Command palette (Ctrl+K)">
                <Command size={15} />
              </button>
            </span>
          </header>

          <div className="lp-split">
            <nav className="lp-rail" aria-label="Workspace folders" data-wt-target="left-repos-rail">
              <button
                type="button"
                className={`lp-rail-tile${demoRepo === "all" ? " is-active" : ""}`}
                title="All folders"
                onClick={() => setDemoRepo("all")}
              >
                <Layers size={15} />
              </button>
              <div className="lp-rail-sep" role="separator" />
              {DEMO_REPOS.map((repo) => (
                <button
                  key={repo.id}
                  type="button"
                  className={`lp-rail-tile${demoRepo === repo.id ? " is-active" : ""}`}
                  title={repo.name}
                  onClick={() => {
                    setDemoRepo(repo.id);
                    const first = DEMO_SESSIONS.find((s) => s.repoId === repo.id);
                    if (first) setDemoSessionId(first.id);
                  }}
                >
                  <span className="lp-rail-mono">{repo.monogram}</span>
                  {repo.id === "billing-api" && <span className="lp-rail-dot is-busy" aria-hidden />}
                </button>
              ))}
              <button type="button" className="lp-rail-tile lp-rail-add" title="New session (Ctrl+N)">
                <Plus size={15} />
              </button>
            </nav>

            <div className="lp-col">
              <div className="lp-col-bar">
                <div className="lp-col-bar-top">
                  <span className="lp-col-kicker">
                    <span>{demoRepo === "all" ? "Sessions" : "Focused"}</span>
                    <span className="faint lp-count">{visibleSessions.length}</span>
                  </span>
                  <button type="button" className="icon-btn lp-col-add" title="New session (Ctrl+N)">
                    <Plus size={14} />
                  </button>
                </div>
              </div>

              <div className="lp-scroll" data-wt-target="left-sessions-tree">
                <div className="lp-tree">
                  {(demoRepo === "all" || demoRepo === "billing-api") && (
                    <div className="lp-group">
                      <div className="lp-group-head">
                        <ChevronDown size={13} className="faint" />
                        <Folder size={13} className="faint" />
                        <span className="lp-group-name">billing-api</span>
                      </div>
                      {visibleSessions
                        .filter((s) => s.repoId === "billing-api" && !s.worktree)
                        .map((s) => (
                          <button
                            key={s.id}
                            type="button"
                            className={`lp-row${demoSessionId === s.id ? " is-selected" : ""}`}
                            onClick={() => setDemoSessionId(s.id)}
                          >
                            <span className={`lp-status ${s.busy ? "lp-status-busy" : "lp-status-idle"}`} />
                            <span className="lp-row-title">{s.title}</span>
                            <span className="lp-row-cost">{s.cost}</span>
                            <VendorLogo vendor={s.vendor} size={13} />
                          </button>
                        ))}
                      <div className="lp-group lp-group-nested">
                        <div className="lp-group-head">
                          <ChevronDown size={12} className="faint" />
                          <FolderGit2 size={12} className="faint" />
                          <span className="lp-group-name">billing-api-checkout</span>
                        </div>
                        {visibleSessions
                          .filter((s) => s.repoId === "billing-api" && s.worktree)
                          .map((s) => (
                            <button
                              key={s.id}
                              type="button"
                              className={`lp-row${demoSessionId === s.id ? " is-selected" : ""}`}
                              onClick={() => setDemoSessionId(s.id)}
                            >
                              <span className="lp-status lp-status-idle" />
                              <span className="lp-row-title">{s.title}</span>
                              {s.unread && <span className="lp-unread" />}
                              <span className="lp-row-cost">{s.cost}</span>
                              <VendorLogo vendor={s.vendor} size={13} />
                            </button>
                          ))}
                      </div>
                    </div>
                  )}

                  {(demoRepo === "all" || demoRepo === "web-console") && (
                    <div className="lp-group">
                      <div className="lp-group-head">
                        <ChevronDown size={13} className="faint" />
                        <Folder size={13} className="faint" />
                        <span className="lp-group-name">web-console</span>
                      </div>
                      {visibleSessions
                        .filter((s) => s.repoId === "web-console")
                        .map((s) => (
                          <button
                            key={s.id}
                            type="button"
                            className={`lp-row${demoSessionId === s.id ? " is-selected" : ""}`}
                            onClick={() => setDemoSessionId(s.id)}
                          >
                            <span className="lp-status lp-status-idle" />
                            <span className="lp-row-title">{s.title}</span>
                            <span className="lp-row-cost">{s.cost}</span>
                            <VendorLogo vendor={s.vendor} size={13} />
                          </button>
                        ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Real PreviousSessions classes */}
          <section className={`lp-prev${previousExpanded ? " is-expanded" : ""}`} aria-label="Previous sessions">
            <button
              type="button"
              className="lp-section-head lp-prev-head"
              aria-expanded={previousExpanded}
              onClick={() => setPreviousExpanded((v) => !v)}
            >
              {previousExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>Previous sessions</span>
              {previousExpanded && <span className="faint lp-count">{filteredPrevious.length}</span>}
            </button>
            {previousExpanded && (
              <div data-wt-target="left-previous-search">
                <div className="lp-prev-search">
                  <Search size={13} className="faint" />
                  <input
                    className="lp-prev-input"
                    placeholder="Search title or folder"
                    value={prevQuery}
                    onChange={(e) => setPrevQuery(e.target.value)}
                    aria-label="Search previous sessions"
                  />
                </div>
                <div className="lp-prev-list">
                  {filteredPrevious.map((row) => (
                    <div key={row.id} className="lp-prev-row">
                      <span className="lp-prev-line">
                        <span className="lp-prev-title">{row.title}</span>
                        <span className="lp-prev-time">{row.time}</span>
                      </span>
                      <span className="lp-prev-meta">
                        <span className="lp-prev-cwd">{row.folder}</span>
                        <span className="lp-prev-profile">{row.profile}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          <footer className="lp-foot">
            <span className="lp-host">
              <span className="lp-host-dot is-connected" />
              <span>Host connected</span>
            </span>
            <span className="lp-foot-actions">
              <button
                type="button"
                className="icon-btn"
                title="Send feedback"
                aria-label="Send feedback"
                data-wt-target="left-feedback-btn"
                onClick={() => setFeedbackPreview(true)}
              >
                <Mail size={15} />
              </button>
              <button
                type="button"
                className={`icon-btn lp-updates${step.preset.showUpdateDot ? " has-update" : ""}`}
                title="Updates"
                data-wt-target="left-updates-btn"
              >
                <CircleArrowDown size={15} />
                {step.preset.showUpdateDot && <span className="wt-update-dot" aria-hidden />}
              </button>
              <button
                type="button"
                className="icon-btn lp-gear"
                title="Settings (Ctrl+,)"
                data-wt-target="left-settings-btn"
              >
                <Settings size={15} />
              </button>
            </span>
          </footer>

          {/* Real `.ctx-menu` for folder right-click (Focus + Standard & Sparse worktree) */}
          {overlay === "folder-menu" && (
            <div className="wt-ctx-pair" style={{ top: 96, left: 64 }} data-wt-target="left-folder-menu">
              <div className="ctx-menu wt-ctx-static" role="menu">
                <button type="button" className="ctx-item">
                  <Focus size={14} />
                  <span>Focus folder</span>
                </button>
                <button type="button" className="ctx-item">
                  <ListPlus size={14} />
                  <span>Add to focus batch</span>
                </button>
                <div className="ctx-sep" role="separator" />
                <button type="button" className="ctx-item is-open">
                  <GitBranchPlus size={14} />
                  <span>New worktree</span>
                  <ChevronRight size={13} style={{ marginLeft: "auto" }} />
                </button>
              </div>
              <div className="ctx-menu wt-ctx-static wt-ctx-sub" role="menu">
                <button type="button" className="ctx-item">
                  <FolderGit2 size={14} />
                  <span>.worktrees (standard)</span>
                </button>
                <button type="button" className="ctx-item">
                  <FolderGit2 size={14} />
                  <span>Sparse worktree…</span>
                </button>
              </div>
            </div>
          )}

          {/* Real `.ctx-menu` for session & worktree right-click */}
          {overlay === "session-menu" && (
            <div className="ctx-menu wt-ctx-abs" style={{ top: 152, left: 96 }} data-wt-target="left-session-menu" role="menu">
              <button type="button" className="ctx-item">
                <Pencil size={14} />
                <span>Rename</span>
              </button>
              <button type="button" className="ctx-item">
                <Smartphone size={14} />
                <span>Open on phone…</span>
              </button>
              <button type="button" className="ctx-item">
                <SquareTerminal size={14} />
                <span>Show terminal</span>
              </button>
              <div className="ctx-sep" role="separator" />
              <button type="button" className="ctx-item ctx-item-danger">
                <Power size={14} />
                <span>End session</span>
              </button>
              <div className="ctx-sep" role="separator" />
              <button type="button" className="ctx-item ctx-item-danger">
                <Trash2 size={14} />
                <span>Remove worktree…</span>
              </button>
            </div>
          )}
        </aside>

        {/* ── MIDDLE PANE (REAL SessionHeader, Transcript, AgentHub, Composer chrome) */}
        <section className="sv-pane cu-root wt-middle-pane">
          <div data-wt-target="middle-header-main">
            <SessionHeader
              row={activeSession.liveSession}
              bridge={activeSession.bridge}
              snapshot={activeSession.snapshot}
              status="live"
              cost={activeSession.costInfo}
              busy={Boolean(activeSession.busy)}
              subagents={DEMO_AGENT_SNAPSHOTS.length}
              runningSubagents={1}
              onOpenAgents={() => {}}
            />
          </div>

          <div className="sv-transcript">{memoTranscript}</div>

          {/* REAL AgentHub component for the Sub-agents step */}
          {overlay === "subagents" && (
            <div className="sv-agent-layer wt-agent-stage" data-wt-target="middle-subagents-drawer">
              <AgentHub
                agents={DEMO_AGENT_SNAPSHOTS}
                progress={DEMO_AGENT_PROGRESS}
                lifecycle={DEMO_AGENT_LIFECYCLE}
                hubOpen={true}
                selectedId={agentSelectedId}
                onSelect={setAgentSelectedId}
                viewMode={agentViewMode}
                onViewMode={setAgentViewMode}
                openAgent={undefined}
                client={null}
                readOnly={true}
                canAttach={false}
                onSendImages={async () => {}}
                toggleKey="Alt+A"
                onOpen={() => {}}
                onBack={() => {}}
              />
            </div>
          )}


          {/* Slash command popup */}
          {overlay === "slash-popup" && (
            <div className="wt-slash-stage" data-wt-target="middle-composer-input">
              {DEMO_SLASH_COMMANDS.map((cmd, idx) => (
                <div key={cmd.name} className={`wt-slash-row${idx === 0 ? " is-active" : ""}`}>
                  <code>{cmd.name}</code>
                  <span className="faint">{cmd.desc}</span>
                </div>
              ))}
            </div>
          )}

          {/* Real `.sv-dock` / `.sv-composer` chrome */}
          <div className="sv-dock">
            <div className="wt-login-anchor" data-wt-target="finish-login-composer">
              {overlay === "login-popup" && (
                <div className="wt-login-popup">
                  <div className="wt-slash-row is-active">
                    <code>/login</code>
                    <span>Sign in to your AI providers (GitHub Copilot, Anthropic, OpenAI, Google…)</span>
                  </div>
                </div>
              )}
              <div className="sv-composer">
                <div
                  className={`sv-input sv-composer-input wt-composer-fake-input${step.id === "middle-model-visibility-skill" || step.id === "finish-login" ? " is-live-text" : ""}`}
                  data-wt-target="middle-composer-skill"
                >
                  {step.id === "middle-model-visibility-skill" ? (
                    <span>
                      <span className="wt-skill-token">/skill:omp-desktop-models</span>{" "}
                      hide GPT models older than 5 and only show Claude 4+
                    </span>
                  ) : step.id === "finish-login" ? (
                    <span>
                      <span className="wt-skill-token">/login</span>
                    </span>
                  ) : overlay === "slash-popup" ? (
                    "/compact"
                  ) : (
                    "Ask OMP anything, type / for commands, or Alt+Enter to queue…"
                  )}
                </div>
              <div className="sv-composer-bar">
                <span className="wt-composer-left" data-wt-target="middle-composer-left">
                  <button type="button" className="sv-iconbtn" title="Hold to dictate">
                    <Mic size={15} />
                  </button>
                  <button type="button" className="sv-iconbtn" title="Prompt snippets (Alt+S)">
                    <ListPlus size={15} />
                  </button>
                  <button type="button" className="sv-iconbtn" title="Attach image">
                    <ImagePlus size={15} />
                  </button>
                  <button
                    type="button"
                    className={`sv-iconbtn${condensed ? " sv-iconbtn--on" : ""}`}
                    title="Toggle condensed output (hide tool calls)"
                    onClick={() => setCondensed((v) => !v)}
                  >
                    {condensed ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </span>

                <span className="wt-model-pills" data-wt-target="middle-model-pills">
                  <button type="button" className="sv-pill sv-pill--quiet">
                    <VendorLogo vendor={activeSession.vendor} size={14} />
                    <span className="sv-pill-text">{activeSession.model}</span>
                    <span className="sv-pill-role">{activeSession.role}</span>
                    <ChevronDown size={12} className="sv-pill-chev" />
                  </button>

                  <button type="button" className="sv-pill sv-pill--quiet" title="Effort — Shift+Tab to cycle">
                    <Brain size={13} />
                    <span className="sv-pill-text">{activeSession.effort}</span>
                  </button>
                </span>

                <span className="sv-composer-hint">Enter to send · Alt+Enter to queue</span>

                <button type="button" className="sv-send" aria-label="Send">
                  <ArrowUp size={16} />
                </button>
              </div>
              </div>
            </div>
          </div>
        </section>

        {/* ── RIGHT PANE (real panes.css `.rp` + REAL TodoTree) ───────────── */}
        <aside className="rp wt-right-pane">
          <div className="rp-bar" role="tablist" aria-label="Right panel tabs">
            {(
              [
                ["changes", "Changes", GitCompare],
                ["files", "Files", FileCode2],
                ["terminal", "Terminal", SquareTerminal],
                ["todos", "Todos", ListTodo],
                ["raw", "Raw OMP", TerminalSquare],
                ["browser", "Browser", Globe],
                ["pr", "PR #412", GitPullRequest],
              ] as const
            ).map(([id, label, Icon]) => {
              const isActive = rightTab === id;
              const isHighlighted = step.section === "right" && isActive;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`rp-tab${isActive ? " is-active" : ""}${isHighlighted ? " is-wt-tab-focus" : ""}`}
                  data-wt-target={`right-tab-${id}`}
                  onClick={() => {
                    setRightTab(id);
                    if (step.section === "right") {
                      const targetIdx = RIGHT_TAB_STEP_INDEX[id];
                      if (targetIdx >= 0) goToWalkthroughStep(targetIdx);
                    }
                  }}
                >
                  <Icon size={14} />
                  <span>{label}</span>
                </button>
              );
            })}
            <span className="rp-bar-end">
              <button type="button" className="icon-btn" title="Hide panel (Ctrl+Alt+B)">
                <PanelRightClose size={15} />
              </button>
            </span>
          </div>

          <div className="rp-body wt-rt-body">
            {rightTab === "changes" && (
              <div className="wt-code-box">
                <div className="wt-code-head">
                  <span>src/auth/retryClient.ts · Branch diff vs main</span>
                  <span style={{ color: "var(--success)" }}>+6 −2</span>
                </div>
                <div className="wt-code-lines">
                  <span>let inflightRefresh: Promise&lt;string&gt; | null = null;</span>
                  {"\n"}
                  <span className="wt-diff-del">- export async function refreshToken() &#123;</span>
                  <span className="wt-diff-del">-   return fetchNewToken();</span>
                  <span className="wt-diff-add">+ export function refreshToken() &#123;</span>
                  <span className="wt-diff-add">+   if (!inflightRefresh) &#123;</span>
                  <span className="wt-diff-add">+     inflightRefresh = fetchNewToken().finally(() =&gt; &#123; inflightRefresh = null; &#125;);</span>
                  <span className="wt-diff-add">+   &#125;</span>
                  <span className="wt-diff-add">+   return inflightRefresh;</span>
                  <span>&#125;</span>
                </div>
              </div>
            )}

            {rightTab === "files" && (
              <div className="wt-code-box">
                <div className="wt-code-head">
                  <span>billing-api / src / auth</span>
                  <span>Monaco · TypeScript LSP</span>
                </div>
                <div className="wt-code-lines">
                  {"▸ src/\n  ▾ auth/\n    • retryClient.ts  (M)\n    • middleware.ts\n    • retry.test.ts   (A)\n  ▸ billing/\n  • package.json"}
                </div>
              </div>
            )}

            {rightTab === "terminal" && (
              <div className="wt-code-box">
                <div className="wt-code-head">
                  <span>PowerShell · C:\dev\billing-api</span>
                  <span>Host PTY</span>
                </div>
                <div className="wt-code-lines">
                  {"PS C:\\dev\\billing-api> npm test -- retry.test.ts\n\n✓ refreshes once under 5 parallel 401s (28ms)\n✓ propagates rejection to queued callers (12ms)\n\nTests: 2 passed, 2 total"}
                </div>
              </div>
            )}

            {rightTab === "todos" && (
              <div className="cu-root" style={{ padding: "8px 4px" }}>
                <TodoTree phases={DEMO_TODO_PHASES} working={true} />
              </div>
            )}

            {rightTab === "raw" && (
              <div className="wt-code-box">
                <div className="wt-code-head">
                  <span>Raw OMP · Live session TUI</span>
                  <span style={{ color: "var(--accent)" }}>100% command parity</span>
                </div>
                <div className="wt-code-lines">
                  {"π oh-my-pi · billing-api (fix/retry-token-refresh)\n"}
                  {"model: claude-sonnet-4.5 (default) · effort: medium\n\n"}
                  {"> /model fast\n✓ Switched session model to gpt-5.3-codex\n\n"}
                  {"# Every /command and prompt here is the exact same\n# live OMP session shown in the desktop pane."}
                </div>
              </div>
            )}

            {rightTab === "browser" && (
              <div className="wt-code-box">
                <div className="wt-code-head">
                  <span>http://localhost:3000/checkout</span>
                  <span>Embedded Browser (WebView2)</span>
                </div>
                <div className="wt-code-lines" style={{ fontFamily: "var(--font-ui)", whiteSpace: "normal" }}>
                  Live WebView2 pane attached to your session. OMP&apos;s browser tool can click, inspect DOM, and capture screenshots right here.
                </div>
              </div>
            )}

            {rightTab === "pr" && (
              <div className="wt-code-box">
                <div className="wt-code-head">
                  <span>PR #412 · Open</span>
                  <span style={{ color: "var(--success)" }}>Checks passing</span>
                </div>
                <div className="wt-code-lines" style={{ fontFamily: "var(--font-ui)", whiteSpace: "normal" }}>
                  <strong>Fix retry token refresh race</strong>
                  <div className="faint" style={{ marginTop: 4 }}>
                    fix/retry-token-refresh → main · Appears automatically next to Browser whenever your branch has an open or draft PR.
                  </div>
                </div>
              </div>
            )}
          </div>
        </aside>

        {/* ── REAL MODALS mounted directly on their walkthrough steps ─────── */}
        {overlay === "palette" && (
          <div className="wt-modal-stage" data-wt-target="left-command-palette-modal">
            <CommandPalette />
          </div>
        )}

        {overlay === "new-session" && (
          <div className="wt-modal-stage" data-wt-target="left-new-session-dialog">
            <NewSessionDialog />
          </div>
        )}

        {overlay === "settings-flash" && (
          <div className="wt-modal-stage" data-wt-target="left-settings-preview">
            <SettingsDialog />
          </div>
        )}

        {overlay === "phone-link" && (
          <div className="wt-modal-stage">
            <div className="modal-backdrop">
              <div className="modal ph-modal" role="dialog" aria-label="Open on phone">
                <header className="modal-head">
                  <h2>Open on phone</h2>
                </header>
                <div className="modal-body ph-body">
                  <div className="ph-session">
                    <strong>{activeSession.title}</strong>
                    <span className="faint">{activeSession.folderName}</span>
                  </div>
                  <div className="ph-access" role="radiogroup" aria-label="Phone access">
                    <button
                      type="button"
                      className={`btn${phoneAccess === "view" ? " btn-primary" : ""}`}
                      onClick={() => setPhoneAccess("view")}
                    >
                      View only
                    </button>
                    <button
                      type="button"
                      className={`btn${phoneAccess === "control" ? " btn-primary" : ""}`}
                      onClick={() => setPhoneAccess("control")}
                    >
                      Can control
                    </button>
                  </div>
                  <div className="ph-qr-wrap">
                    <DemoQrCode text={`https://my.omp.sh/#demo-walkthrough-${phoneAccess}.preview`} />
                  </div>
                  <p className="st-hint">
                    Scan with your phone camera to watch live output or send prompts from your phone.
                  </p>
                </div>
              </div>
            </div>
          </div>
        )}

        {(overlay === "model-roles" || overlay === "model-roles-assign") && (
          <div className="wt-modal-stage" data-wt-target="middle-model-roles">
            <ModelHub
              instanceId={activeSession.liveSession.instanceId}
              bridge={activeSession.bridge}
              demoCatalog={DEMO_MODEL_CATALOG}
              demoInitialPicker={overlay === "model-roles-assign"}
              onClose={() => {}}
              onError={() => {}}
            />
          </div>
        )}
      </div>

      {/* Spotlight mask (hidden during full-modal steps so the real dialog stays crystal clear) */}
      {!isFullModalStep && (
        <svg className="wt-spotlight-svg" aria-hidden>
          <defs>
            <mask id="wt-spotlight-mask">
              <rect width="100%" height="100%" fill="white" />
              {targetRect && (
                <rect
                  x={targetRect.left}
                  y={targetRect.top}
                  width={targetRect.width}
                  height={targetRect.height}
                  rx={10}
                  ry={10}
                  fill="black"
                />
              )}
            </mask>
          </defs>
          <rect width="100%" height="100%" fill="rgba(0, 0, 0, 0.56)" mask="url(#wt-spotlight-mask)" />
        </svg>
      )}

      {!isFullModalStep && targetRect && (
        <div
          className="wt-ring"
          style={{
            left: targetRect.left,
            top: targetRect.top,
            width: targetRect.width,
            height: targetRect.height,
          }}
        />
      )}

      {/* Dedicated highlight ring on the header trigger button for Open on phone & Sub-agents */}
      {triggerRect && (
        <div
          className="wt-trigger-ring"
          style={{
            left: triggerRect.left,
            top: triggerRect.top,
            width: triggerRect.width,
            height: triggerRect.height,
          }}
        >
          <span className="wt-trigger-tag">
            {overlay === "model-roles"
              ? "Keyboard shortcuts"
              : overlay === "settings-flash"
                ? "Settings categories"
                : "Opens this view"}
          </span>
        </div>
      )}

      {/* Coaching popover */}
      <div
        ref={popoverRef}
        className={`wt-popover${isHeroStep ? " is-hero" : ""}`}
        style={{ left: popPos.left, top: popPos.top }}
      >
        <div className="wt-pop-meta">
          <span className="wt-pop-sec">
            {sec.label} · {sec.indexInSection + 1}/{sec.sectionTotal}
          </span>
          <span>
            {stepIndex + 1} of {total}
          </span>
        </div>
        <div className="wt-pop-progress" aria-hidden>
          <div className="wt-pop-progress-fill" style={{ width: `${((stepIndex + 1) / total) * 100}%` }} />
        </div>
        <h2 className="wt-pop-title">{step.title}</h2>
        <p className="wt-pop-body">{step.body}</p>
        {step.tip && <div className="wt-pop-tip">{step.tip}</div>}
        {step.shortcuts && step.shortcuts.length > 0 && (
          <div className="wt-pop-keys">
            {step.shortcuts.map((k) => (
              <kbd key={k} className="wt-kbd">
                {k}
              </kbd>
            ))}
          </div>
        )}
        <div className="wt-pop-foot">
          <button type="button" className="wt-btn wt-btn--ghost" onClick={skipWalkthrough}>
            Skip
          </button>
          <div className="wt-pop-btns">
            <button
              type="button"
              className="wt-btn"
              disabled={stepIndex === 0}
              onClick={prevWalkthroughStep}
            >
              ← Back
            </button>
            <button
              type="button"
              className="wt-btn wt-btn--primary"
              onClick={isLast ? finishWalkthrough : nextWalkthroughStep}
            >
              {isLast ? "Finish" : "Next →"}
            </button>
          </div>
        </div>
      </div>
      {feedbackPreview && (
        <div className="wt-modal-stage wt-feedback-preview">
          <FeedbackDialog onPreviewClose={() => setFeedbackPreview(false)} />
        </div>
      )}
    </div>
  );
}
