/**
 * Live sessions grouped by folder (linked git worktrees nested under their main working tree), with status badges,
 * keyboard navigation and context menus on rows and folder headers.
 */
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Eye,
  Focus,
  Folder,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  LoaderCircle,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { LiveSession } from "../host";
import type { PrState, PullRequest } from "../panes/api";
import { useSessionPr } from "../panes/branch";
import { useBridgeCost } from "../session/bridge";
import { costBreakdown, fmtCostTotal } from "../session/format";
import { VendorLogo } from "../session/VendorLogo";
import { handoffBadge } from "../session/HandoffBanner";
import {
  cwdKey,
  filterGroupsByFocus,
  flattenGroups,
  focusFolder,
  formatGroupStatusSummary,
  groupSessions,
  isSessionDone,
  selectSession,
  sessionBusy,
  sessionNeedsInput,
  sessionModel,
  sessionTitle,
  summarizeGroupStatus,
  toggleFolderFocus,
  useFolderFocus,
  useLiveSessions,
  useSelectedSession,
  useSessions,
  expandGroupsForSession,
  useWorktreeInfo,
} from "../state";
import type { SessionGroup } from "../state";
import type { MenuPoint } from "./ContextMenu";
import { FolderMenu, SessionMenu } from "./SessionMenu";
import { worktreeKindOf } from "./worktreeKinds";

const COLLAPSED_KEY = "omp.groups.collapsed";

function loadCollapsed(): string[] {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}

const PR_ICON: Record<PrState, LucideIcon> = {
  open: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed,
};

/** Starting, needs input and working win; an idle session shows its branch's PR, else a dot. */
function StatusIcon({ session, pr }: { session: LiveSession; pr: PullRequest | null }) {
  if (session.status === "starting") {
    return <LoaderCircle size={14} className="spin lp-status lp-status-starting" aria-label="Starting" />;
  }
  if (sessionNeedsInput(session)) return <CircleAlert size={14} className="lp-status lp-status-input" aria-label="Needs input" />;
  if (sessionBusy(session)) return <LoaderCircle size={14} className="spin lp-status lp-status-busy" aria-label="Working" />;
  if (pr) {
    const PrIcon = PR_ICON[pr.state];
    const label = `PR #${pr.number} ${pr.state}: ${pr.title}`;
    return (
      <PrIcon size={14} className={`lp-status lp-status-pr lp-pr-${pr.state}`} role="img" aria-label={label}>
        <title>{label}</title>
      </PrIcon>
    );
  }
  return <span className="lp-status lp-status-idle" aria-label="Idle" />;
}

/** The row (`instanceId`) or folder header (group key) whose context menu is open, and where it opened. */
type TreeMenu = { kind: "row" | "group"; id: string; at: MenuPoint };

function SessionRow({
  session,
  selected,
  menuOpen,
  tabIndex,
  onMenu,
}: {
  session: LiveSession;
  selected: boolean;
  menuOpen: boolean;
  tabIndex: number;
  onMenu: (menu: TreeMenu) => void;
}) {
  const model = sessionModel(session);
  const role = session.bridge?.role;
  const title = sessionTitle(session);
  const tooltip = [
    title,
    session.bridge?.cwd ?? session.cwd,
    model && `Model: ${model}${role ? ` (${role})` : ""}`,
    `Profile: ${session.profile}`,
    session.pid ? `PID ${session.pid}` : null,
    session.bridge ? null : "No desktop bridge — controls limited",
  ]
    .filter(Boolean)
    .join("\n");
  // Same feed as the session header; `null` until seeded (no bridge, not yet answered, or `cost.get` failed).
  const cost = useBridgeCost(session.instanceId, session.bridge !== null);
  const costLabel = cost ? fmtCostTotal(cost) : null;
  // Live with `bridge.state`, so a model switch swaps the glyph at once.
  const bridgeModel = session.bridge?.model ?? null;
  // The PR of the session folder's repository (its toplevel, from the grouping's git facts).
  const repoRoot = useWorktreeInfo((s) => s.info[cwdKey(session.bridge?.cwd ?? session.cwd)]?.toplevel ?? null);
  const pr = useSessionPr(repoRoot);
  const handoff = handoffBadge(session.handoff);
  return (
    <div
      role="treeitem"
      aria-selected={selected}
      data-nav="row"
      data-instance={session.instanceId}
      tabIndex={tabIndex}
      className={`lp-row${selected ? " is-selected" : ""}${menuOpen ? " is-menu" : ""}${session.status === "starting" ? " is-starting" : ""}`}
      title={tooltip}
      onClick={() => selectSession({ kind: "live", instanceId: session.instanceId })}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu({ kind: "row", id: session.instanceId, at: { x: e.clientX, y: e.clientY } });
      }}
    >
      <StatusIcon session={session} pr={pr} />
      <span className="lp-row-name">
        <span className="lp-row-title">{title}</span>
        <span className={`lp-row-unread${isSessionDone(session) ? " is-unread" : ""}`} role="img" aria-label="Done — new response" />
      </span>
      {/* Pinned right; its left edge fades the title running under it. Flags, cost and model sit on its solid core. */}
      <span className="lp-row-tag">
        {sessionNeedsInput(session) && <span className="badge badge-warn lp-row-flag">needs input</span>}
        {handoff && (
          <span className={`badge badge-${handoff.tone} lp-row-flag`} title={`Usage-limit handoff: ${session.handoff?.phase}`}>
            {handoff.label}
          </span>
        )}
        {session.access === "view" && <Eye size={12} className="faint lp-row-flag" aria-label="View only" />}
        <span
          className={`lp-row-cost${cost ? "" : " is-unknown"}`}
          role="img"
          aria-label={costLabel ? `Session cost ${costLabel}` : "Session cost unknown"}
          title={cost ? costBreakdown(cost) : "Session cost unknown"}
        >
          {costLabel ?? "—"}
        </span>
        {bridgeModel ? (
          <VendorLogo
            vendor={bridgeModel.vendor}
            size={14}
            label={`${bridgeModel.name ?? bridgeModel.id}${role ? ` (${role})` : ""}`}
          />
        ) : (
          <span className="lp-row-model-slot" aria-hidden />
        )}
      </span>
    </div>
  );
}

/** What every folder node needs from the tree. */
type TreeView = {
  collapsed: string[];
  toggleGroup: (key: string) => void;
  selectedId: string | null;
  focusTarget: string | null;
  menu: TreeMenu | null;
  onMenu: (menu: TreeMenu) => void;
};

/** A folder header, its sessions, then its child folders (a repository's linked worktrees). */
function GroupNode({ group, depth, view }: { group: SessionGroup; depth: 0 | 1; view: TreeView }) {
  const isCollapsed = view.collapsed.includes(group.key);
  const sessions = flattenGroups([group]);
  const status = summarizeGroupStatus(sessions);
  const statusText = formatGroupStatusSummary(status);
  const hasCounts = status.done > 0 || status.working > 0;
  const menuOpen = view.menu?.kind === "group" && view.menu.id === group.key;
  // A linked worktree whose folder name starts with a type prefix (`feature-`, `bug-`, …) shows that type's icon.
  const kind = group.git?.linked ? worktreeKindOf(group.name) : null;
  const isRoot = depth === 0;
  return (
    <div className={`lp-group ${isRoot ? "is-root" : "is-wt"}`} data-group-box>
      <div
        role="treeitem"
        aria-expanded={!isCollapsed}
        aria-selected={false}
        data-nav="group"
        data-group={group.key}
        tabIndex={-1}
        className={`lp-group-head ${isRoot ? "is-root" : "is-wt"}${menuOpen ? " is-menu" : ""}`}
        title={group.cwd}
        onClick={() => view.toggleGroup(group.key)}
        onContextMenu={(e) => {
          e.preventDefault();
          view.onMenu({ kind: "group", id: group.key, at: { x: e.clientX, y: e.clientY } });
        }}
      >
        {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
        {kind ? (
          <kind.icon
            size={14}
            className={`lp-group-icon lp-group-kind lp-kind-${kind.id}`}
            role="img"
            aria-label={kind.label}
          >
            <title>{kind.label}</title>
          </kind.icon>
        ) : (
          <Folder size={isRoot ? 15 : 14} className="lp-group-icon" />
        )}
        <span className="lp-group-name">{group.name}</span>
        {isCollapsed && status.needsInput > 0 && <span className="lp-group-dot" aria-label="Needs input" />}
        <button
          type="button"
          className="icon-btn lp-group-focus-btn"
          title={`Focus on ${group.name}`}
          aria-label={`Focus on ${group.name}`}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            focusFolder(group.key);
          }}
        >
          <Focus size={13} />
        </button>
        {hasCounts ? (
          <span
            className={`lp-group-count lp-group-capsule${isRoot ? " is-root" : ""}`}
            title={`${statusText} (${status.total} total)`}
            aria-label={`${statusText}, ${status.total} total`}
          >
            {status.done > 0 && <span className="lp-cap-done">{status.done}</span>}
            {status.done > 0 && status.working > 0 && (
              <span className="lp-cap-sep" aria-hidden>
                ·
              </span>
            )}
            {status.working > 0 && <span className="lp-cap-working">{status.working}</span>}
            <span className="lp-cap-sep" aria-hidden>
              /
            </span>
            <span className="lp-cap-total">{status.total}</span>
          </span>
        ) : (
          <span className={`lp-group-count${isRoot ? " lp-group-pill" : " faint"}`}>{status.total}</span>
        )}
      </div>
      {!isCollapsed && (
        <div role="group" className={`lp-spine ${isRoot ? "lp-spine-root" : "lp-spine-wt"}`}>
          {group.sessions.map((s) => (
            <SessionRow
              key={s.instanceId}
              session={s}
              selected={s.instanceId === view.selectedId}
              menuOpen={view.menu?.kind === "row" && view.menu.id === s.instanceId}
              tabIndex={s.instanceId === view.focusTarget ? 0 : -1}
              onMenu={view.onMenu}
            />
          ))}
          {group.children.map((child) => (
            <GroupNode key={child.key} group={child} depth={1} view={view} />
          ))}
        </div>
      )}
    </div>
  );
}

export function SessionTree() {
  const live = useLiveSessions();
  const loaded = useSessions((s) => s.loaded);
  const selected = useSelectedSession();
  const worktrees = useWorktreeInfo((s) => s.info);
  const focusActive = useFolderFocus((s) => s.active);
  const focusFolders = useFolderFocus((s) => s.folders);
  const allGroups = useMemo(() => groupSessions(live, worktrees), [live, worktrees]);
  const groups = useMemo(
    () => filterGroupsByFocus(allGroups, { active: focusActive, folders: focusFolders }),
    [allGroups, focusActive, focusFolders],
  );
  const [collapsed, setCollapsed] = useState<string[]>(loadCollapsed);
  const [menu, setMenu] = useState<TreeMenu | null>(null);
  const menuSession = menu?.kind === "row" ? live.find((s) => s.instanceId === menu.id) : undefined;
  // Folders nest one level deep.
  const menuGroup =
    menu?.kind === "group" ? [...groups, ...groups.flatMap((g) => g.children)].find((g) => g.key === menu.id) : undefined;

  const toggleGroup = useCallback((key: string, open?: boolean) => {
    setCollapsed((prev) => {
      const isCollapsed = prev.includes(key);
      const shouldCollapse = open === undefined ? !isCollapsed : !open;
      if (shouldCollapse === isCollapsed) return prev;
      const next = shouldCollapse ? [...prev, key] : prev.filter((k) => k !== key);
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const selectedId = selected?.kind === "live" ? selected.instanceId : null;
  const focusTarget = selectedId ?? flattenGroups(groups)[0]?.instanceId ?? null;
  const treeRef = useRef<HTMLDivElement>(null);

  // Auto-expand any collapsed folder/worktree group containing the selected session (e.g. toast click),
  // and keep the selected row scrolled into view.
  useEffect(() => {
    if (!selectedId) return;
    setCollapsed((prev) => {
      const next = expandGroupsForSession(prev, groups, selectedId);
      if (next === prev) return prev;
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
      return next;
    });
    treeRef.current
      ?.querySelector<HTMLElement>(`[data-instance="${CSS.escape(selectedId)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [selectedId, groups]);

  const closeMenu = (restoreFocus: boolean) => {
    if (restoreFocus && menu) {
      const attr = menu.kind === "row" ? "data-instance" : "data-group";
      treeRef.current?.querySelector<HTMLElement>(`[${attr}="${CSS.escape(menu.id)}"]`)?.focus();
    }
    setMenu(null);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-nav]")];
    const current = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
    const focusAt = (i: number) => items[Math.max(0, Math.min(items.length - 1, i))]?.focus();
    const el = items[current];
    switch (e.key) {
      case "ArrowDown":
        focusAt(current + 1);
        break;
      case "ArrowUp":
        focusAt(current - 1);
        break;
      case "Home":
        focusAt(0);
        break;
      case "End":
        focusAt(items.length - 1);
        break;
      case "Enter":
      case " ":
        el?.click();
        break;
      case "ArrowLeft": {
        if (!el) break;
        if (el.dataset.nav === "group" && el.getAttribute("aria-expanded") === "true") {
          toggleGroup(el.dataset.group!, false);
          break;
        }
        // A row jumps to its folder; a collapsed nested folder to its parent folder.
        const box = el.closest("[data-group-box]");
        const target = el.dataset.nav === "group" ? box?.parentElement?.closest("[data-group-box]") : box;
        target?.querySelector<HTMLElement>("[data-nav='group']")?.focus();
        break;
      }
      case "ArrowRight":
        if (el?.dataset.nav === "group") toggleGroup(el.dataset.group!, true);
        break;
      case "ContextMenu":
      case "F10": {
        const nav = el?.dataset.nav;
        if ((e.key === "F10" && !e.shiftKey) || !el || (nav !== "row" && nav !== "group")) return;
        const rect = el.getBoundingClientRect();
        const id = nav === "row" ? el.dataset.instance! : el.dataset.group!;
        setMenu({ kind: nav, id, at: { x: rect.left + 24, y: rect.bottom } });
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  };

  if (!loaded) return <div className="lp-empty faint">Loading sessions…</div>;
  if (allGroups.length === 0) return <div className="lp-empty faint">No live OMP sessions. Start one with New session.</div>;
  if (groups.length === 0) {
    return (
      <div className="lp-empty faint">
        <div>No live sessions in focused folders.</div>
        <button type="button" className="btn lp-focus-empty-btn" onClick={() => toggleFolderFocus()}>
          Show all folders
        </button>
      </div>
    );
  }

  const view: TreeView = { collapsed, toggleGroup, selectedId, focusTarget, menu, onMenu: setMenu };

  return (
    <>
      <div ref={treeRef} className="lp-tree" role="tree" aria-label="Live sessions" onKeyDown={onKeyDown}>
        {groups.map((group) => (
          <GroupNode key={group.key} group={group} depth={0} view={view} />
        ))}
      </div>
      {/* Outside the tree: its key handling must not see the menu's keys. */}
      {menu && menuSession && <SessionMenu session={menuSession} at={menu.at} onClose={closeMenu} />}
      {menu && menuGroup && <FolderMenu group={menuGroup} at={menu.at} onClose={closeMenu} />}
    </>
  );
}
