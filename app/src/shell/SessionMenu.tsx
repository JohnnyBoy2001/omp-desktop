/**
 * Left-pane context menus: a live session row (Show terminal, Move to terminal, End session) and a folder header (New
 * worktree, with a submenu of placement folders). Both open on right-click, or the context-menu key / Shift+F10 on the
 * focused item.
 */
import { ChevronRight, FolderGit2, GitBranchPlus, LoaderCircle, Power, SquareTerminal } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { bridgeCall, host, HostError } from "../host";
import type { LiveSession } from "../host";
import { showTerminalWindow } from "../host/platform";
import { showPanelTab } from "../panes";
import { errorMessage, gitApi } from "../panes/api";
import type { WorktreePlacement, WorktreePlacements } from "../panes/api";
import {
  describeError,
  notify,
  openNewWorktree,
  registerAction,
  selectSession,
  setRightCollapsed,
  useOverlay,
} from "../state";
import type { SessionGroup } from "../state";
import { shortPath } from "./format";

/** Viewport point the menu opens at. */
export type MenuPoint = { x: number; y: number };

const EDGE = 4;
/** Horizontal overlap of a submenu with its menu, and its offset up so its first row lines up with the item. */
const SUBMENU_GAP = 2;
const SUBMENU_INSET = 5;

/**
 * GUI-started sessions (host ConPTY) show their own TUI in the Raw OMP tab; terminal-started ones bring the window of
 * the terminal hosting the omp process to the front.
 */
async function showTerminal(session: LiveSession): Promise<void> {
  if (session.ptyId != null) {
    const ref = { kind: "live", instanceId: session.instanceId } as const;
    showPanelTab(ref, "raw");
    setRightCollapsed(false);
    selectSession(ref);
    return;
  }
  const result = session.pid > 0 ? await showTerminalWindow(session.pid) : null;
  if (result?.focused) return;
  const message =
    result && result.method !== "none"
      ? `Couldn't bring ${result.exe ?? "the terminal window"} to the front.`
      : "Couldn't find a terminal window for this session.";
  notify("info", "Show terminal", message);
}

/**
 * Ends the omp process. The bridge's `session.shutdown` exits omp cleanly, so the row leaves the live list and the
 * transcript stays in Previous sessions; a GUI-started session the bridge can't end has its PTY killed instead.
 */
async function endSession(session: LiveSession): Promise<void> {
  if (session.bridge) {
    try {
      await bridgeCall(session.instanceId, "session.shutdown");
      return;
    } catch (err) {
      if (session.ptyId == null) {
        if (err instanceof HostError && err.code === "unknown_method") {
          throw new Error("This session runs an older OMP Desktop bridge. Exit it from its terminal instead.");
        }
        throw err;
      }
    }
  }
  if (session.ptyId == null) throw new Error("The session has no OMP Desktop bridge connected.");
  await host.call("pty.kill", { ptyId: session.ptyId });
}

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
 * ↑/↓ (wrapping), Home and End between `menu`'s own items (a submenu's rows sit in their own `[role='menu']`);
 * `false` for any other key.
 */
function moveFocus(menu: HTMLElement, key: string): boolean {
  const items = [...menu.querySelectorAll<HTMLElement>(":scope > [role='menuitem']")];
  const current = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
  const focusAt = (i: number) => items[(i + items.length) % items.length]?.focus();
  switch (key) {
    case "ArrowDown":
      focusAt(current + 1);
      return true;
    case "ArrowUp":
      focusAt(current - 1);
      return true;
    case "Home":
      focusAt(0);
      return true;
    case "End":
      focusAt(items.length - 1);
      return true;
    default:
      return false;
  }
}

/**
 * Menu shell: a portal clamped inside the window with its first item focused. `onClose(true)` returns focus to the
 * opener (Esc, Tab, an item ran); outside clicks and window blur or resize pass `false`. Submenus render inside it, so
 * a click in one is not an outside click.
 */
function ContextMenu({
  label,
  at,
  onClose,
  children,
}: {
  label: string;
  at: MenuPoint;
  onClose: (restoreFocus: boolean) => void;
  children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(at);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useOverlay(true);

  // Keep the menu inside the window, then focus its first item.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    setPos({
      x: Math.max(EDGE, Math.min(at.x, window.innerWidth - width - EDGE)),
      y: Math.max(EDGE, Math.min(at.y, window.innerHeight - height - EDGE)),
    });
    menu.querySelector<HTMLElement>(":scope > [role='menuitem']")?.focus();
  }, [at]);

  useEffect(() => {
    // Esc is the keymap's `session.interrupt`: close the menu instead of interrupting the selected session.
    const unregister = registerAction("session.interrupt", () => {
      closeRef.current(true);
      return true;
    });
    const onPointerDown = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) closeRef.current(false);
    };
    const dismiss = () => closeRef.current(false);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      unregister();
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, []);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // A submenu handles its own keys; only Tab, which closes everything, reaches this menu from inside one.
    const inSubmenu = e.target instanceof Element && e.target.closest("[role='menu']") !== e.currentTarget;
    if (e.key === "Escape" || e.key === "Tab") onClose(true);
    else if (inSubmenu || !moveFocus(e.currentTarget, e.key)) return;
    e.preventDefault();
    e.stopPropagation();
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      className="ctx-menu"
      style={{ left: pos.x, top: pos.y }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {children}
    </div>,
    document.body,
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
  const endReason = !session.bridge && session.ptyId == null ? "No OMP Desktop bridge" : null;
  const endNote = endReason ?? (confirming === "end" ? "Turn running" : null);
  const run = (action: (session: LiveSession) => Promise<void>, title: string) => {
    onClose(true);
    action(session).catch((err) => notify("error", title, describeError(err)));
  };

  return (
    <ContextMenu label="Session actions" at={at} onClose={onClose}>
      <button type="button" role="menuitem" tabIndex={-1} className="ctx-item" onClick={() => run(showTerminal, "Show terminal")}>
        <SquareTerminal size={14} />
        <span>Show terminal</span>
      </button>
      {session.ptyId != null && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          className="ctx-item"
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
 * One item, New worktree, with the placement submenu (`PlacementMenu`). Hover, click, Enter/Space or → opens it; the
 * keyboard also moves focus into it. Outside a repository the item stays focusable but inert, with the reason.
 */
export function FolderMenu({
  group,
  at,
  onClose,
}: {
  group: SessionGroup;
  at: MenuPoint;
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
  const hide = () => {
    setOpen(false);
    setFocusRequest(0);
    itemRef.current?.focus();
  };

  return (
    <ContextMenu label="Folder actions" at={at} onClose={onClose}>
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
    </ContextMenu>
  );
}
