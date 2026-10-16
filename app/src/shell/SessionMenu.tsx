/**
 * Left-pane context menus: a live session row (Show terminal, Move to terminal, End session) and a folder header (New worktree…). Both
 * open on right-click, or the context-menu key / Shift+F10 on the focused item.
 */
import { GitBranchPlus, Power, SquareTerminal } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { bridgeCall, host, HostError } from "../host";
import type { LiveSession } from "../host";
import { showTerminalWindow } from "../host/platform";
import { showPanelTab } from "../panes";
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

/** Viewport point the menu opens at. */
export type MenuPoint = { x: number; y: number };

const EDGE = 4;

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
 * Menu shell: a portal clamped inside the window with its first item focused. `onClose(true)` returns focus to the
 * opener (Esc, Tab, an item ran); outside clicks and window blur or resize pass `false`.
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
    menu.querySelector<HTMLElement>("[role='menuitem']")?.focus();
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
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']")];
    const current = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
    const focusAt = (i: number) => items[(i + items.length) % items.length]?.focus();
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
      case "Escape":
      case "Tab":
        onClose(true);
        break;
      default:
        return;
    }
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

/** New worktree branches from the folder's HEAD; the item stays focusable but inert (with the reason) outside a repo. */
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

  return (
    <ContextMenu label="Folder actions" at={at} onClose={onClose}>
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="ctx-item"
        aria-disabled={reason !== null}
        title={reason ?? undefined}
        onClick={() => {
          if (reason) return;
          onClose(true);
          openNewWorktree({ cwd: group.cwd, mainRoot: git?.mainRoot ?? null });
        }}
      >
        <GitBranchPlus size={14} />
        <span>New worktree…</span>
        {reason && <span className="ctx-item-note">{reason}</span>}
      </button>
    </ContextMenu>
  );
}
