/**
 * Shared context-menu shell (left-pane session/folder menus, Model hub role rows): a portal clamped inside the window,
 * keyboard navigation between its `role='menuitem'` children, and Esc/outside-click/blur dismissal. Openers show it on
 * right-click, or the context-menu key / Shift+F10 on the focused item. Items use the `ctx-item` classes (shell.css).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { registerAction, useOverlay } from "../state";

/** Viewport point the menu opens at. */
export type MenuPoint = { x: number; y: number };

/** Minimum gap between a menu and the window edges. */
export const EDGE = 4;

/**
 * ↑/↓ (wrapping), Home and End between `menu`'s own items (a submenu's rows sit in their own `[role='menu']`);
 * `false` for any other key.
 */
export function moveFocus(menu: HTMLElement, key: string): boolean {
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
export function ContextMenu({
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
    // Esc is the keymap's `session.interrupt`: close the menu instead of interrupting the selected session (or
    // closing the overlay the menu opened from).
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
