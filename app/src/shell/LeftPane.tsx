/** Left pane: header, live session tree, previous sessions, host and auth broker status footer. */
import { useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Command, Focus, KeyRound, Plus, Settings, X } from "lucide-react";
import {
  clearFolderFocusBatch,
  collectHiddenFolders,
  dismissFolderFocusCallout,
  filterGroupsByFocus,
  flattenGroups,
  formatCombo,
  groupSessions,
  navigateSessions,
  openModal,
  runAction,
  sessionNeedsInput,
  toggleFolderFocus,
  toggleFolderInFocusBatch,
  updateRunActive,
  useBrokerStatus,
  useCanNavigate,
  useFolderFocus,
  useHostStatus,
  useKeybindings,
  useLiveSessions,
  useUpdates,
  useWorktreeInfo,
} from "../state";
import { ContextMenu, type MenuPoint } from "./ContextMenu";
import { PreviousSessions } from "./PreviousSessions";
import { SessionTree } from "./SessionTree";

function HostIndicator() {
  const status = useHostStatus();
  const label =
    status.state === "connected"
      ? "Host connected"
      : status.state === "unavailable"
        ? "Host unavailable"
        : status.state === "reconnecting"
          ? "Reconnecting…"
          : "Connecting…";
  return (
    <button
      type="button"
      className="lp-host"
      title={status.error ? `${label}: ${status.error}` : label}
      onClick={() => openModal("settings")}
    >
      <span className={`lp-host-dot is-${status.state}`} />
      <span className="lp-host-label">{label}</span>
    </button>
  );
}

const normalizeUrl = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();

/** Auth broker reachability (host `broker.status`); hidden when monitoring is off or the host predates it. */
function BrokerIndicator() {
  const status = useBrokerStatus();
  if (!status?.enabled) return null;
  const state = status.reachable === null ? "unknown" : status.reachable ? "up" : "down";
  const watched = normalizeUrl(status.url);
  const users = status.profiles.filter((p) => normalizeUrl(p.url) === watched).map((p) => p.profile);
  const elsewhere = status.profiles.filter((p) => normalizeUrl(p.url) !== watched);
  const lines = [
    state === "up"
      ? `Auth broker reachable${status.version ? ` (v${status.version})` : ""}`
      : state === "down"
        ? `Auth broker unreachable${status.error ? `: ${status.error}` : ""}`
        : "Auth broker: checking…",
    status.url,
    status.checkedAt ? `Last checked ${new Date(status.checkedAt).toLocaleTimeString()}` : null,
    users.length > 0 ? `Used by: ${users.join(", ")}` : "No profile uses this broker",
    ...elsewhere.map((p) => `${p.profile} uses ${p.url}`),
  ];
  const title = lines.filter((line) => line !== null).join("\n");
  return (
    <button
      type="button"
      className="icon-btn lp-broker"
      title={title}
      aria-label={lines[0]!}
      onClick={() => openModal("settings")}
    >
      <KeyRound size={15} />
      <span className={`lp-broker-dot is-${state}`} aria-hidden />
    </button>
  );
}

/** Folder-focus toggle left of the gear icon, with pointing callout, hidden-activity dot, and right-click picker. */
function FocusIndicator() {
  const active = useFolderFocus((s) => s.active);
  const folders = useFolderFocus((s) => s.folders);
  const calloutVisible = useFolderFocus((s) => s.calloutVisible);
  const live = useLiveSessions();
  const worktrees = useWorktreeInfo((s) => s.info);
  const [menuAt, setMenuAt] = useState<MenuPoint | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const allGroups = useMemo(() => groupSessions(live, worktrees), [live, worktrees]);
  const hiddenAttention = useMemo(() => {
    if (!active) return [];
    const hidden = collectHiddenFolders(allGroups, { active, folders });
    return hidden
      .filter((bucket) => bucket.sessions.some((s) => s.unread || sessionNeedsInput(s)))
      .map((bucket) => bucket.name);
  }, [allGroups, active, folders]);

  if (folders.length === 0) return null;

  const countLabel = `${folders.length} ${folders.length === 1 ? "folder" : "folders"}`;
  const lines = [
    active
      ? `Focused on ${countLabel} — click to show all, right-click to edit`
      : `Folder focus paused (${countLabel} saved) — click to restore, right-click to edit`,
    hiddenAttention.length > 0 ? `Activity in hidden: ${hiddenAttention.join(", ")}` : null,
  ];
  const title = lines.filter((line) => line !== null).join("\n");

  const pickerRows = allGroups.flatMap((group) => [
    { key: group.key, name: group.name, count: flattenGroups([group]).length, nested: false },
    ...group.children.map((child) => ({
      key: child.key,
      name: child.name,
      count: child.sessions.length,
      nested: true,
    })),
  ]);

  return (
    <span className="lp-focus-wrap">
      {active && calloutVisible && (
        <div className="lp-focus-callout" role="status">
          <button
            type="button"
            className="lp-focus-callout-body"
            onClick={() => toggleFolderFocus()}
            title="Show all folders (keeps batch saved)"
          >
            <span className="lp-focus-callout-title">Clear batched folder view</span>
            <span className="lp-focus-callout-sub">
              Focused on {countLabel} · click to show all
            </span>
          </button>
          <button
            type="button"
            className="lp-focus-callout-close"
            aria-label="Dismiss hint"
            onClick={() => dismissFolderFocusCallout()}
          >
            <X size={12} />
          </button>
        </div>
      )}
      <button
        ref={btnRef}
        type="button"
        className={`icon-btn lp-focus${active ? " is-active" : ""}`}
        title={title}
        aria-label={active ? `Clear batched folder view (${countLabel})` : `Restore folder focus (${countLabel})`}
        aria-pressed={active}
        onClick={() => toggleFolderFocus()}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuAt({ x: e.clientX, y: e.clientY });
        }}
      >
        <Focus size={15} />
        <span className="lp-focus-count">{folders.length}</span>
        {hiddenAttention.length > 0 && <span className="lp-focus-dot" aria-hidden />}
      </button>
      {menuAt && (
        <ContextMenu
          label="Focused folders"
          at={menuAt}
          onClose={(restore) => {
            setMenuAt(null);
            if (restore) btnRef.current?.focus();
          }}
        >
          {pickerRows.map((row) => {
            const checked = folders.includes(row.key);
            return (
              <button
                key={row.key}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={`ctx-item${row.nested ? " lp-focus-picker-nested" : ""}`}
                aria-checked={checked}
                onClick={() => toggleFolderInFocusBatch(row.key)}
              >
                <span className="lp-focus-check" aria-hidden>
                  {checked && <Check size={13} />}
                </span>
                <span className="lp-focus-picker-name">{row.name}</span>
                <span className="ctx-item-note">{row.count}</span>
              </button>
            );
          })}
          {pickerRows.length > 0 && <div className="ctx-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="ctx-item ctx-item-danger"
            onClick={() => {
              setMenuAt(null);
              clearFolderFocusBatch();
            }}
          >
            <X size={14} />
            <span>Clear focus batch</span>
          </button>
        </ContextMenu>
      )}
    </span>
  );
}

export function LeftPane() {
  const keys = useKeybindings();
  const live = useLiveSessions();
  const worktrees = useWorktreeInfo((s) => s.info);
  const focusActive = useFolderFocus((s) => s.active);
  const focusFolders = useFolderFocus((s) => s.folders);
  const count = live.length;
  const visibleCount = useMemo(() => {
    if (!focusActive || focusFolders.length === 0) return count;
    return flattenGroups(filterGroupsByFocus(groupSessions(live, worktrees), { active: focusActive, folders: focusFolders })).length;
  }, [live, worktrees, focusActive, focusFolders, count]);
  const updateAvailable = useUpdates((s) => s.status?.state === "available");
  const updating = useUpdates((s) => updateRunActive(s.run));
  const settingsLabel = updating
    ? "Settings — update in progress"
    : updateAvailable
      ? "Settings — update available"
      : "Settings";
  const hint = (id: string, title: string) => (keys[id] ? `${title} (${formatCombo(keys[id]!)})` : title);
  const canBack = useCanNavigate(-1);
  const canForward = useCanNavigate(1);
  return (
    <aside className="lp">
      <header className="lp-head">
        <span className="lp-brand">
          <span className="lp-logo" aria-hidden>
            π
          </span>
          OMP Desktop
        </span>
        <span className="lp-head-actions">
          <button type="button" className="icon-btn" title={hint("session.back", "Back")} disabled={!canBack} onClick={() => navigateSessions(-1)}>
            <ArrowLeft size={15} />
          </button>
          <button type="button" className="icon-btn" title={hint("session.forward", "Forward")} disabled={!canForward} onClick={() => navigateSessions(1)}>
            <ArrowRight size={15} />
          </button>
          <button type="button" className="icon-btn" title={hint("palette.open", "Command palette")} onClick={() => runAction("palette.open")}>
            <Command size={15} />
          </button>
        </span>
      </header>
      <button type="button" className="lp-new" onClick={() => openModal("newSession")} title={hint("session.new", "New session")}>
        <Plus size={15} />
        <span>New session</span>
        {keys["session.new"] && <span className="kbd">{formatCombo(keys["session.new"])}</span>}
      </button>
      <div className="lp-section-head">
        <span>Sessions</span>
        {count > 0 && (
          <span className="faint lp-count">{focusActive ? `${visibleCount}/${count}` : count}</span>
        )}
        {focusActive && (
          <button
            type="button"
            className="lp-focus-pill"
            title="Click to show all folders"
            onClick={() => toggleFolderFocus()}
          >
            Focused
          </button>
        )}
      </div>
      <div className="lp-scroll">
        <SessionTree />
      </div>
      <PreviousSessions />
      <footer className="lp-foot">
        <HostIndicator />
        <span className="lp-foot-actions">
          <BrokerIndicator />
          <FocusIndicator />
          <button
            type="button"
            className="icon-btn lp-gear"
            title={hint("settings.open", settingsLabel)}
            aria-label={settingsLabel}
            onClick={() => openModal("settings")}
          >
            <Settings size={15} />
            {(updating || updateAvailable) && <span className="lp-gear-dot" aria-hidden />}
          </button>
        </span>
      </footer>
    </aside>
  );
}
