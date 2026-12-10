/**
 * Left-pane context menus: a live session row (Rename, Open on phone, Show terminal, Move to terminal, End session) and a
 * folder header (New worktree, with a submenu of placement folders; Remove worktree on a linked worktree). Both open on
 * right-click, or the context-menu key / Shift+F10 on the focused item, in the shared `ContextMenu` shell.
 */
import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  Focus,
  FolderGit2,
  GitBranchPlus,
  LoaderCircle,
  ListMinus,
  ListPlus,
  Pencil,
  Power,
  Smartphone,
  SquareTerminal,
  Trash2,
  UserRound,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { host } from "../host";
import type { LiveSession } from "../host";
import { listProfiles } from "../host/platform";
import { showTerminal } from "../session/terminal";
import { errorMessage, gitApi } from "../panes/api";
import type { WorktreePlacement, WorktreePlacements } from "../panes/api";
import {
  addFolderToFocusBatch,
  describeError,
  endSession,
  focusFolder,
  notify,
  openNewWorktree,
  openPhoneLink,
  openRemoveWorktree,
  openRenameFolderAbbrev,
  openRenameSession,
  openSwapProfile,
  registerAction,
  removeFolderFromFocusBatch,
  swapSessionProfile,
  toggleFolderFocus,
  useFolderFocus,
  useLiveSessions,
  useOverlay,
  useSettingsStore,
} from "../state";
import type { SessionGroup } from "../state";
import { ContextMenu, EDGE, type MenuPoint, moveFocus } from "./ContextMenu";
import { shortPath } from "./format";
import { buildProfileOptions, nextSubmenuMode } from "./swapProfileMenuCore";
import type { SubmenuMode } from "./swapProfileMenuCore";

/** Horizontal overlap of a submenu with its menu, and its offset up so its first row lines up with the item. */
const SUBMENU_GAP = 2;
const SUBMENU_INSET = 5;
const SUBMENU_HOVER_CLOSE_MS = 160;

async function moveToTerminal(session: LiveSession): Promise<void> {
  const { resumed } = await host.call<{ pid: number; resumed: "resume" | "restore" }>(
    "pty.moveToTerminal",
    { ptyId: session.ptyId },
    { timeoutMs: 0 },
  );
  notify(
    "info",
    "Moved to terminal",
    resumed === "restore"
      ? "Session resumed in a new terminal window. The interrupted turn continues."
      : "Session resumed in a new terminal window.",
  );
}

/**
 * Profile list flyout beside the SessionMenu "Swap profile" item. Hover opens temporarily (leaving closes after a
 * short grace); clicking pins it open until a profile is chosen, another action runs, outside click, or Esc.
 */
function ProfileSwapSubmenu({
  session,
  item,
  focusRequest,
  onPointerEnter,
  onPointerLeave,
  onBack,
  onChoose,
}: {
  session: LiveSession;
  item: RefObject<HTMLButtonElement | null>;
  focusRequest: number;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onBack: () => void;
  onChoose: (profile: string) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<MenuPoint>({ x: 0, y: 0 });
  const [listed, setListed] = useState<string[] | null>(null);
  const live = useLiveSessions();
  const backRef = useRef(onBack);
  backRef.current = onBack;
  useOverlay(true);

  useEffect(() => {
    let cancelled = false;
    listProfiles()
      .then((list) => !cancelled && setListed(list))
      .catch(() => !cancelled && setListed(["default"]));
    return () => {
      cancelled = true;
    };
  }, []);

  // Registered after the parent menu's handler so Esc closes only this submenu.
  useEffect(
    () =>
      registerAction("session.interrupt", () => {
        backRef.current();
        return true;
      }),
    [],
  );

  const options =
    listed === null
      ? null
      : buildProfileOptions(
          listed,
          live.map((s) => s.profile),
          session.profile,
        );
  const hasOtherProfiles = options !== null && options.some((o) => !o.current);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = item.current;
    const parent = anchor?.closest("[role='menu']");
    if (!menu || !anchor || !parent) return;
    const side = parent.getBoundingClientRect();
    const { width, height } = menu.getBoundingClientRect();
    const right = side.right - SUBMENU_GAP;
    const x = right + width <= window.innerWidth - EDGE ? right : side.left + SUBMENU_GAP - width;
    const y = anchor.getBoundingClientRect().top - SUBMENU_INSET;
    setPos({
      x: Math.max(EDGE, x),
      y: Math.max(EDGE, Math.min(y, window.innerHeight - height - EDGE)),
    });
  }, [item, listed]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (focusRequest === 0 || !menu || menu.contains(document.activeElement)) return;
    menu.querySelector<HTMLElement>("[role='menuitem']")?.focus();
  }, [focusRequest, listed]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" || e.key === "Escape") onBack();
    else if (!moveFocus(e.currentTarget, e.key)) return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Swap profile to"
      className="ctx-menu ctx-submenu"
      style={{ left: pos.x, top: pos.y }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onKeyDown={onKeyDown}
    >
      {options === null ? (
        <button type="button" role="menuitem" tabIndex={-1} className="ctx-item" aria-disabled="true">
          <LoaderCircle size={14} className="spin" />
          <span>Loading…</span>
        </button>
      ) : (
        <>
          {options.map((opt) => (
            <button
              key={opt.profile}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="ctx-item"
              aria-disabled={opt.current}
              onClick={() => {
                if (opt.current) return;
                onChoose(opt.profile);
              }}
            >
              {opt.current ? <Check size={14} /> : <UserRound size={14} />}
              <span>{opt.profile}</span>
              {opt.current && <span className="ctx-item-note">Current</span>}
            </button>
          ))}
          {!hasOtherProfiles && (
            <button type="button" role="menuitem" tabIndex={-1} className="ctx-item" aria-disabled="true">
              <span>No other profiles</span>
            </button>
          )}
        </>
      )}
    </div>
  );
}

export function SessionMenu({
  session,
  at,
  onClose,
}: {
  session: LiveSession;
  at: MenuPoint;
  onClose: (restoreFocus: boolean) => void;
}) {
  // Moving or ending a busy session interrupts its running turn, so both take a second click.
  const [confirming, setConfirming] = useState<"move" | "end" | null>(null);
  const [swapMode, setSwapMode] = useState<SubmenuMode>("closed");
  const [swapFocusRequest, setSwapFocusRequest] = useState(0);
  const swapItemRef = useRef<HTMLButtonElement>(null);
  const swapCloseTimer = useRef<number | null>(null);

  const cancelSwapTimer = () => {
    if (swapCloseTimer.current != null) {
      window.clearTimeout(swapCloseTimer.current);
      swapCloseTimer.current = null;
    }
  };
  useEffect(() => cancelSwapTimer, []);

  const scheduleSwapClose = () => {
    cancelSwapTimer();
    swapCloseTimer.current = window.setTimeout(() => {
      swapCloseTimer.current = null;
      setSwapMode((m) => nextSubmenuMode(m, "leaveExpired"));
    }, SUBMENU_HOVER_CLOSE_MS);
  };

  const collapseHoverSwap = () => {
    cancelSwapTimer();
    setSwapMode((m) => nextSubmenuMode(m, "otherItemEnter"));
  };

  const hideSwap = () => {
    cancelSwapTimer();
    setSwapMode("closed");
    setSwapFocusRequest(0);
    swapItemRef.current?.focus();
  };

  const swapOpen = swapMode !== "closed";
  const swapPinned = swapMode === "pinned";
  const renameReason = !session.bridge ? "No OMP Desktop bridge" : null;
  const endReason = !session.bridge && session.ptyId == null ? "No OMP Desktop bridge" : null;
  const swapReason = endReason;
  const endNote = endReason ?? (confirming === "end" ? "Turn running" : null);
  const run = (action: (session: LiveSession) => Promise<void>, title: string) => {
    onClose(true);
    action(session).catch((err) => notify("error", title, describeError(err)));
  };

  const chooseProfile = (targetProfile: string) => {
    cancelSwapTimer();
    onClose(true);
    if (useSettingsStore.getState().settings.skipSwapProfileConfirm) {
      swapSessionProfile(session, targetProfile).catch((err) => notify("error", "Swap profile", describeError(err)));
    } else {
      openSwapProfile({ session, targetProfile });
    }
  };

  return (
    <ContextMenu label="Session actions" at={at} onClose={onClose}>
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="ctx-item"
        aria-disabled={renameReason !== null}
        title={renameReason ?? undefined}
        onPointerEnter={collapseHoverSwap}
        onFocus={collapseHoverSwap}
        onClick={() => {
          if (renameReason) return;
          onClose(true);
          openRenameSession(session);
        }}
      >
        <Pencil size={14} />
        <span>Rename</span>
        {renameReason && <span className="ctx-item-note">{renameReason}</span>}
      </button>
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="ctx-item"
        onPointerEnter={collapseHoverSwap}
        onFocus={collapseHoverSwap}
        onClick={() => {
          onClose(true);
          openPhoneLink(session);
        }}
      >
        <Smartphone size={14} />
        <span>Open on phone…</span>
      </button>
      <button
        ref={swapItemRef}
        type="button"
        role="menuitem"
        tabIndex={-1}
        className={`ctx-item${swapPinned ? " ctx-item-pinned" : ""}`}
        aria-haspopup={swapReason ? undefined : "menu"}
        aria-expanded={swapOpen}
        aria-disabled={swapReason !== null}
        title={swapReason ?? "Hover to preview profiles; click to keep the list open"}
        onPointerEnter={() => {
          if (swapReason) return;
          cancelSwapTimer();
          setSwapMode((m) => nextSubmenuMode(m, "triggerEnter"));
        }}
        onPointerLeave={() => {
          if (swapReason) return;
          scheduleSwapClose();
        }}
        onClick={(e) => {
          if (swapReason) return;
          cancelSwapTimer();
          if (e.detail === 0) {
            setSwapMode((m) => nextSubmenuMode(m, "triggerKeyboardOpen"));
            setSwapFocusRequest((n) => n + 1);
          } else {
            setSwapMode((m) => nextSubmenuMode(m, "triggerClick"));
          }
        }}
        onKeyDown={(e) => {
          if (swapReason) return;
          if (e.key === "ArrowRight") {
            cancelSwapTimer();
            setSwapMode((m) => nextSubmenuMode(m, "triggerKeyboardOpen"));
            setSwapFocusRequest((n) => n + 1);
          } else if (swapOpen && (e.key === "ArrowLeft" || e.key === "Escape")) {
            hideSwap();
          } else {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <ArrowLeftRight size={14} />
        <span>Swap profile</span>
        {swapReason ? (
          <span className="ctx-item-note">{swapReason}</span>
        ) : (
          <ChevronRight size={14} className="ctx-item-chevron" />
        )}
      </button>
      {swapOpen && !swapReason && (
        <ProfileSwapSubmenu
          session={session}
          item={swapItemRef}
          focusRequest={swapFocusRequest}
          onPointerEnter={() => {
            cancelSwapTimer();
            setSwapMode((m) => nextSubmenuMode(m, "submenuEnter"));
          }}
          onPointerLeave={scheduleSwapClose}
          onBack={hideSwap}
          onChoose={chooseProfile}
        />
      )}
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="ctx-item"
        onPointerEnter={collapseHoverSwap}
        onFocus={collapseHoverSwap}
        onClick={() => run(showTerminal, "Show terminal")}
      >
        <SquareTerminal size={14} />
        <span>Show terminal</span>
      </button>
      {session.ptyId != null && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          className="ctx-item"
          onPointerEnter={collapseHoverSwap}
          onFocus={collapseHoverSwap}
          onClick={() => {
            if (session.busy && confirming !== "move") setConfirming("move");
            else run(moveToTerminal, "Move to terminal");
          }}
        >
          <SquareTerminal size={14} />
          <span>{confirming === "move" ? "Interrupt and move to terminal" : "Move to terminal"}</span>
          {confirming === "move" && <span className="ctx-item-note">Turn running</span>}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="ctx-item ctx-item-danger"
        aria-disabled={endReason !== null}
        title={endReason ?? undefined}
        onPointerEnter={collapseHoverSwap}
        onFocus={collapseHoverSwap}
        onClick={() => {
          if (endReason) return;
          if (session.busy && confirming !== "end") setConfirming("end");
          else run(endSession, "End session");
        }}
      >
        <Power size={14} />
        <span>{confirming === "end" ? "Interrupt and end" : "End session"}</span>
        {endNote && <span className="ctx-item-note">{endNote}</span>}
      </button>
    </ContextMenu>
  );
}

/**
 * Placement folders of the folder's repository (`git_worktree_placements`, loaded on every open), beside the New
 * worktree item. ← and Esc close it and refocus the item; Tab closes both menus. A placement opens the New worktree
 * dialog for it. `focusRequest` > 0 (keyboard opening) keeps focus on its first row, also when rows replace "Loading…".
 */
function PlacementMenu({
  cwd,
  item,
  focusRequest,
  onBack,
  onClose,
}: {
  cwd: string;
  item: RefObject<HTMLButtonElement | null>;
  focusRequest: number;
  onBack: () => void;
  onClose: (restoreFocus: boolean) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<MenuPoint>({ x: 0, y: 0 });
  const [load, setLoad] = useState<{ placements: WorktreePlacements } | { error: string } | null>(null);
  const backRef = useRef(onBack);
  backRef.current = onBack;
  useOverlay(true);

  useEffect(() => {
    let cancelled = false;
    gitApi.worktreePlacements(cwd).then(
      (placements) => !cancelled && setLoad({ placements }),
      (err) => !cancelled && setLoad({ error: errorMessage(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  // Registered after the menu's handler, so Esc closes only this submenu.
  useEffect(
    () =>
      registerAction("session.interrupt", () => {
        backRef.current();
        return true;
      }),
    [],
  );

  // Right of the menu, or left of it when that doesn't fit, inside the window; re-placed as the rows change.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = item.current;
    const parent = anchor?.closest("[role='menu']");
    if (!menu || !anchor || !parent) return;
    const side = parent.getBoundingClientRect();
    const { width, height } = menu.getBoundingClientRect();
    const right = side.right - SUBMENU_GAP;
    const x = right + width <= window.innerWidth - EDGE ? right : side.left + SUBMENU_GAP - width;
    const y = anchor.getBoundingClientRect().top - SUBMENU_INSET;
    setPos({
      x: Math.max(EDGE, x),
      y: Math.max(EDGE, Math.min(y, window.innerHeight - height - EDGE)),
    });
  }, [item, load]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (focusRequest === 0 || !menu || menu.contains(document.activeElement)) return;
    menu.querySelector<HTMLElement>("[role='menuitem']")?.focus();
  }, [focusRequest, load]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" || e.key === "Escape") onBack();
    else if (!moveFocus(e.currentTarget, e.key)) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const choose = (mainRoot: string, placement: WorktreePlacement) => {
    if (placement.ruleError) return;
    onClose(true);
    openNewWorktree({ cwd, mainRoot, placement });
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="New worktree in"
      className="ctx-menu ctx-submenu"
      style={{ left: pos.x, top: pos.y }}
      onKeyDown={onKeyDown}
    >
      {load === null ? (
        <button type="button" role="menuitem" tabIndex={-1} className="ctx-item" aria-disabled>
          <LoaderCircle size={14} className="spin" />
          <span>Loading…</span>
        </button>
      ) : "error" in load ? (
        <button type="button" role="menuitem" tabIndex={-1} className="ctx-item ctx-item-error" aria-disabled title={load.error}>
          <span>{load.error}</span>
        </button>
      ) : (
        load.placements.placements.map((p) => (
          <button
            key={p.path}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="ctx-item wt-place"
            aria-disabled={p.ruleError !== null}
            title={p.ruleError ? `${p.path}\n${p.ruleError}` : p.path}
            onClick={() => choose(load.placements.mainRoot, p)}
          >
            <FolderGit2 size={14} />
            <span className="wt-place-text">
              <span className="wt-place-label">
                <span className="wt-place-name">{p.label}</span>
                {p.rule?.sparse && <span className="badge">sparse</span>}
              </span>
              <span className="wt-place-path">{shortPath(p.path)}</span>
            </span>
            {p.ruleError && <span className="ctx-item-note">Invalid rule file</span>}
          </button>
        ))
      )}
    </div>
  );
}

/**
 * New worktree, with the placement submenu (`PlacementMenu`): hover, click, Enter/Space or → opens it; the keyboard
 * also moves focus into it. Outside a repository the item stays focusable but inert, with the reason. On a folder in a
 * linked worktree a second item, Remove worktree…, opens the Remove worktree dialog for the worktree's toplevel.
 */
export function FolderMenu({
  group,
  at,
  allowRenameAbbrev = false,
  onClose,
}: {
  group: SessionGroup;
  at: MenuPoint;
  allowRenameAbbrev?: boolean;
  onClose: (restoreFocus: boolean) => void;
}) {
  const { git } = group;
  const reason = !git
    ? "Checking git…"
    : !git.toplevel
      ? "Not a git repository"
      : !git.mainRoot
        ? "No main working tree"
        : null;
  const [open, setOpen] = useState(false);
  // Bumped by each keyboard opening; 0 while the submenu leaves focus alone.
  const [focusRequest, setFocusRequest] = useState(0);
  const itemRef = useRef<HTMLButtonElement>(null);

  // `focus`: keyboard opening (→, or Enter/Space, whose click has `detail` 0); hover and mouse clicks leave focus here.
  const show = (focus: boolean) => {
    if (reason) return;
    setOpen(true);
    if (focus) setFocusRequest((n) => n + 1);
  };
  const collapse = () => {
    setOpen(false);
    setFocusRequest(0);
  };
  const hide = () => {
    collapse();
    itemRef.current?.focus();
  };
  const removable = git?.linked && git.toplevel ? git.toplevel : null;
  const focusActive = useFolderFocus((s) => s.active);
  const focusFolders = useFolderFocus((s) => s.folders);
  const inBatch = focusFolders.includes(group.key);
  const isSoleFocus = focusActive && focusFolders.length === 1 && inBatch;

  return (
    <ContextMenu label="Folder actions" at={at} onClose={onClose}>
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="ctx-item"
        onPointerEnter={collapse}
        onFocus={collapse}
        onClick={() => {
          onClose(true);
          if (isSoleFocus) toggleFolderFocus();
          else focusFolder(group.key);
        }}
      >
        <Focus size={14} />
        <span>{isSoleFocus ? "Show all folders" : "Focus on this folder"}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="ctx-item"
        onPointerEnter={collapse}
        onFocus={collapse}
        onClick={() => {
          onClose(true);
          if (inBatch) removeFolderFromFocusBatch(group.key);
          else addFolderToFocusBatch(group.key);
        }}
      >
        {inBatch ? <ListMinus size={14} /> : <ListPlus size={14} />}
        <span>{inBatch ? "Remove from focus" : "Add to focus batch"}</span>
      </button>
      {allowRenameAbbrev && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          className="ctx-item"
          onPointerEnter={collapse}
          onFocus={collapse}
          onClick={() => {
            onClose(false);
            openRenameFolderAbbrev({ key: group.key, name: group.name, cwd: group.cwd });
          }}
        >
          <Pencil size={14} />
          <span>Rename…</span>
        </button>
      )}
      <div className="ctx-sep" role="separator" />
      <button
        ref={itemRef}
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="ctx-item"
        aria-haspopup={reason ? undefined : "menu"}
        aria-expanded={open}
        aria-disabled={reason !== null}
        title={reason ?? undefined}
        onPointerEnter={() => show(false)}
        onClick={(e) => show(e.detail === 0)}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") show(true);
          else if (open && (e.key === "ArrowLeft" || e.key === "Escape")) hide();
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <GitBranchPlus size={14} />
        <span>New worktree</span>
        {reason ? <span className="ctx-item-note">{reason}</span> : <ChevronRight size={14} className="ctx-item-chevron" />}
      </button>
      {open && (
        <PlacementMenu cwd={group.cwd} item={itemRef} focusRequest={focusRequest} onBack={hide} onClose={onClose} />
      )}
      {removable && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          className="ctx-item ctx-item-danger"
          title={removable}
          onPointerEnter={collapse}
          onFocus={collapse}
          onClick={() => {
            onClose(true);
            openRemoveWorktree(removable);
          }}
        >
          <Trash2 size={14} />
          <span>Remove worktree…</span>
        </button>
      )}
    </ContextMenu>
  );
}
