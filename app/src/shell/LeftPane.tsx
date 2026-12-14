/** Left pane: header, workspace rail + focused session tree, previous sessions, host, updates and settings footer. */
import { useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, CircleArrowDown, Command, Focus, Layers, Mail, Plus, Settings, X } from "lucide-react";
import {
  clearFolderFocusBatch,
  filterGroupsByFocus,
  flattenGroups,
  focusFolder,
  resolveFolderMonogram,
  formatCombo,
  formatGroupStatusSummary,
  groupSessions,
  navigateSessions,
  openModal,
  openUpdates,
  removeFolderFromFocusBatch,
  runAction,
  summarizeGroupStatus,
  setFolderFocusActive,
  toggleFolderFocus,
  toggleFolderInFocusBatch,
  updateRunActive,
  useCanNavigate,
  useFolderFocus,
  useHostStatus,
  useKeybindings,
  useLiveSessions,
  useSettingsStore,
  useUpdates,
  useWorktreeInfo,
} from "../state";
import type { SessionGroup } from "../state";
import { ContextMenu, type MenuPoint } from "./ContextMenu";
import { PreviousSessions } from "./PreviousSessions";
import { FolderMenu } from "./SessionMenu";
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

/** Updates shortcut in the footer: circle-down-arrow icon that jumps straight to Settings → Updates. */
function UpdatesButton() {
  const status = useUpdates((s) => s.status);
  const run = useUpdates((s) => s.run);
  const updateAvailable = status?.state === "available";
  const updating = updateRunActive(run);
  const label = updating
    ? "Updates — update in progress"
    : updateAvailable
      ? status.latestVersion
        ? `Updates — v${status.latestVersion} available`
        : "Updates — update available"
      : status?.installedVersion
        ? `Updates — up to date (v${status.installedVersion})`
        : "Updates";
  return (
    <button
      type="button"
      className={`icon-btn lp-update${updateAvailable || updating ? " is-active" : ""}`}
      title={label}
      aria-label={label}
      onClick={() => openUpdates()}
    >
      <CircleArrowDown size={15} />
      {(updating || updateAvailable) && <span className="lp-update-dot" aria-hidden />}
    </button>
  );
}


export function LeftPane() {
  const keys = useKeybindings();
  const live = useLiveSessions();
  const worktrees = useWorktreeInfo((s) => s.info);
  const focusActive = useFolderFocus((s) => s.active);
  const focusFolders = useFolderFocus((s) => s.folders);
  const folderAbbreviations = useSettingsStore((s) => s.settings.folderAbbreviations);
  const allGroups = useMemo(() => groupSessions(live, worktrees), [live, worktrees]);
  const count = live.length;
  const visibleCount = useMemo(() => {
    if (!focusActive || focusFolders.length === 0) return count;
    return flattenGroups(filterGroupsByFocus(allGroups, { active: focusActive, folders: focusFolders })).length;
  }, [allGroups, focusActive, focusFolders, count]);

  const focusSet = useMemo(() => new Set(focusFolders), [focusFolders]);
  const folderNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of allGroups) {
      map.set(g.key, g.name);
      for (const c of g.children) map.set(c.key, c.name);
    }
    return map;
  }, [allGroups]);

  const [batchMenuAt, setBatchMenuAt] = useState<MenuPoint | null>(null);
  const [railFolderMenu, setRailFolderMenu] = useState<{ group: SessionGroup; at: MenuPoint } | null>(null);
  const focusBtnRef = useRef<HTMLButtonElement>(null);

  const hint = (id: string, title: string) => (keys[id] ? `${title} (${formatCombo(keys[id]!)})` : title);
  const canBack = useCanNavigate(-1);
  const canForward = useCanNavigate(1);

  const pickerRows = useMemo(
    () =>
      allGroups.flatMap((group) => [
        { key: group.key, name: group.name, count: flattenGroups([group]).length, nested: false },
        ...group.children.map((child) => ({
          key: child.key,
          name: child.name,
          count: child.sessions.length,
          nested: true,
        })),
      ]),
    [allGroups],
  );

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

      <div className="lp-split">
        <nav className="lp-rail" aria-label="Workspace folders">
          <button
            type="button"
            className={`lp-rail-tile${!focusActive ? " is-active" : ""}`}
            title="All folders (pauses focus, keeps saved batch)"
            aria-label="Show all folders"
            aria-pressed={!focusActive}
            onClick={() => setFolderFocusActive(false)}
          >
            <Layers size={15} />
          </button>

          {focusFolders.length > 0 && (
            <button
              ref={focusBtnRef}
              type="button"
              className={`lp-rail-tile${focusActive ? " is-active" : ""}`}
              title={
                focusActive
                  ? `Focused on ${focusFolders.length} ${focusFolders.length === 1 ? "folder" : "folders"} — click to show all, right-click to edit batch`
                  : `Restore saved focus batch (${focusFolders.length}) — right-click to edit`
              }
              aria-label={focusActive ? "Pause folder focus" : "Restore folder focus"}
              aria-pressed={focusActive}
              onClick={() => toggleFolderFocus()}
              onContextMenu={(e) => {
                e.preventDefault();
                setBatchMenuAt({ x: e.clientX, y: e.clientY });
              }}
            >
              <Focus size={15} />
              <span className="lp-rail-badge">{focusFolders.length}</span>
            </button>
          )}

          {allGroups.length > 0 && <div className="lp-rail-sep" role="separator" />}

          {allGroups.map((group) => {
            const direct = focusActive && focusSet.has(group.key);
            const partial = focusActive && !direct && group.children.some((c) => focusSet.has(c.key));
            const dimmed = focusActive && !direct && !partial;
            const status = summarizeGroupStatus(flattenGroups([group]));
            const statusText = formatGroupStatusSummary(status);
            const hasCounts = status.done > 0 || status.working > 0;
            const mono = resolveFolderMonogram(group.name, group.key, folderAbbreviations);
            const isWide = Array.from(mono).length >= 3;
            return (
              <button
                key={group.key}
                type="button"
                className={`lp-rail-tile${direct ? " is-active" : ""}${partial ? " is-partial" : ""}${dimmed ? " is-dimmed" : ""}`}
                title={`${group.name}\nClick: focus · Ctrl+Click: toggle in batch · Right-click: menu${statusText ? `\n${statusText}` : ""}`}
                aria-label={statusText ? `Workspace ${group.name} (${statusText})` : `Workspace ${group.name}`}
                aria-pressed={direct}
                onClick={(e) => {
                  if (e.ctrlKey || e.metaKey || e.shiftKey) toggleFolderInFocusBatch(group.key);
                  else focusFolder(group.key);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setRailFolderMenu({ group, at: { x: e.clientX, y: e.clientY } });
                }}
                onKeyDown={(e) => {
                  if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setRailFolderMenu({ group, at: { x: rect.right, y: rect.top } });
                }}
              >
                <span className={`lp-rail-mono${isWide ? " is-wide" : ""}`}>{mono}</span>
                {hasCounts && (
                  <span className={`lp-rail-status${status.done > 0 && status.working > 0 ? " is-mixed" : ""}`} aria-hidden>
                    {status.done > 0 && <span className="lp-rail-seg is-done">{status.done}</span>}
                    {status.working > 0 && <span className="lp-rail-seg is-working">{status.working}</span>}
                  </span>
                )}
                {status.needsInput > 0 && (
                  <span className={`lp-rail-dot is-warn${hasCounts ? " is-bottom" : ""}`} aria-hidden />
                )}
              </button>
            );
          })}

          <button
            type="button"
            className="lp-rail-tile lp-rail-add"
            title={hint("session.new", "New session")}
            aria-label="New session"
            onClick={() => openModal("newSession")}
          >
            <Plus size={15} />
          </button>
        </nav>

        <div className="lp-col">
          <div className="lp-col-bar">
            <div className="lp-col-bar-top">
              <span className="lp-col-kicker">
                <span>{focusActive ? "Focused" : "Sessions"}</span>
                {count > 0 && <span className="faint lp-count">{focusActive ? `${visibleCount}/${count}` : count}</span>}
              </span>
              <button
                type="button"
                className="icon-btn lp-col-add"
                title={hint("session.new", "New session")}
                aria-label="New session"
                onClick={() => openModal("newSession")}
              >
                <Plus size={14} />
              </button>
            </div>
            {focusActive && focusFolders.length > 0 && (
              <div className="lp-focus-chips">
                {focusFolders.map((key) => {
                  const label = folderNameMap.get(key) ?? key;
                  return (
                    <span key={key} className="lp-focus-chip" title={label}>
                      <span className="lp-focus-chip-name">{label}</span>
                      <button
                        type="button"
                        className="lp-focus-chip-x"
                        aria-label={`Remove ${label} from focus`}
                        onClick={() => removeFolderFromFocusBatch(key)}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
          <div className="lp-scroll">
            <SessionTree />
          </div>
        </div>
      </div>

      <PreviousSessions />
      <footer className="lp-foot">
        <HostIndicator />
        <span className="lp-foot-actions">
          <button
            type="button"
            className="icon-btn"
            title="Send feedback"
            aria-label="Send feedback"
            onClick={() => openModal("feedback")}
          >
            <Mail size={15} />
          </button>
          <UpdatesButton />
          <button
            type="button"
            className="icon-btn lp-gear"
            title={hint("settings.open", "Settings")}
            aria-label="Settings"
            onClick={() => openModal("settings")}
          >
            <Settings size={15} />
          </button>
        </span>
      </footer>

      {batchMenuAt && (
        <ContextMenu
          label="Focused folders"
          at={batchMenuAt}
          onClose={(restore) => {
            setBatchMenuAt(null);
            if (restore) focusBtnRef.current?.focus();
          }}
        >
          {pickerRows.map((row) => {
            const checked = focusFolders.includes(row.key);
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
              setBatchMenuAt(null);
              clearFolderFocusBatch();
            }}
          >
            <X size={14} />
            <span>Clear focus batch</span>
          </button>
        </ContextMenu>
      )}
      {railFolderMenu && (
        <FolderMenu
          group={railFolderMenu.group}
          at={railFolderMenu.at}
          allowRenameAbbrev
          onClose={() => setRailFolderMenu(null)}
        />
      )}
    </aside>
  );
}
