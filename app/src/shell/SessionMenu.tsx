/** Context menu of a live session row: right-click, the context-menu key or Shift+F10 on the focused row. */
import { SquareTerminal } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { LiveSession } from "../host";
import { showTerminalWindow } from "../host/platform";
import { showPanelTab } from "../panes";
import { describeError, notify, registerAction, selectSession, setRightCollapsed, useOverlay } from "../state";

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

/** `onClose(true)` returns focus to the row (Esc, Tab, an item ran); outside clicks and window blur pass `false`. */
export function SessionMenu({
  session,
  at,
  onClose,
}: {
  session: LiveSession;
  at: MenuPoint;
  onClose: (restoreFocus: boolean) => void;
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

  const run = (action: (session: LiveSession) => Promise<void>, title: string) => {
    onClose(true);
    action(session).catch((err) => notify("error", title, describeError(err)));
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label="Session actions"
      className="ctx-menu"
      style={{ left: pos.x, top: pos.y }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button type="button" role="menuitem" tabIndex={-1} className="ctx-item" onClick={() => run(showTerminal, "Show terminal")}>
        <SquareTerminal size={14} />
        <span>Show terminal</span>
      </button>
    </div>,
    document.body,
  );
}
