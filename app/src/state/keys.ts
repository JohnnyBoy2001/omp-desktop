/**
 * Action registry + rebindable keybindings. Handlers form a LIFO stack per action id: the newest registration runs
 * first; a handler returning `false` passes to the next one. Unhandled keys pass through untouched.
 */
import { useMemo } from "react";
import { notify } from "./notify";
import { updateSettings, useSettings, useSettingsStore } from "./settings";
import { useUi } from "./ui";

/**
 * Where a binding may fire, by focus location:
 * - `global`: everywhere, including terminals/editors ([data-keyscope="local"], .xterm, .monaco-editor).
 * - `input`: app, composer, and (for Ctrl/Alt combos) other text inputs — never in terminals/editors.
 */
export type ActionScope = "global" | "input";

export type ActionDef = {
  id: string;
  title: string;
  category: "Session" | "Navigation" | "View" | "App";
  defaultKey: string | null;
  scope: ActionScope;
};

/** `false` = not handled (falls through to the next handler / the key passes through). */
export type ActionResult = void | boolean | Promise<unknown>;
export type ActionHandler = (event?: KeyboardEvent) => ActionResult;

const SESSION_GOTO: ActionDef[] = Array.from({ length: 9 }, (_, i) => ({
  id: `session.goto${i + 1}`,
  title: `Go to session ${i + 1}`,
  category: "Navigation" as const,
  defaultKey: `Ctrl+${i + 1}`,
  scope: "global" as const,
}));

/** Built-in action catalog (ids are a contract with SessionView/RightPanes). */
export const ACTIONS: ActionDef[] = [
  { id: "palette.open", title: "Command palette", category: "App", defaultKey: "Ctrl+K", scope: "global" },
  { id: "session.new", title: "New session…", category: "Session", defaultKey: "Ctrl+N", scope: "input" },
  { id: "model.cycleForward", title: "Cycle role model forward", category: "Session", defaultKey: "Ctrl+P", scope: "input" },
  { id: "model.cycleBackward", title: "Cycle role model backward", category: "Session", defaultKey: "Ctrl+Shift+P", scope: "input" },
  { id: "model.switch", title: "Switch model (session, quick roles, task)", category: "Session", defaultKey: "Alt+P", scope: "input" },
  { id: "model.hub", title: "Model hub", category: "Session", defaultKey: "Alt+M", scope: "input" },
  { id: "thinking.cycle", title: "Cycle thinking level", category: "Session", defaultKey: "Shift+Tab", scope: "input" },
  { id: "snippets.open", title: "Snippets", category: "Session", defaultKey: "Alt+S", scope: "input" },
  { id: "agents.open", title: "Agents", category: "Session", defaultKey: "Alt+A", scope: "input" },
  { id: "session.interrupt", title: "Interrupt session", category: "Session", defaultKey: "Escape", scope: "input" },
  { id: "composer.focus", title: "Focus composer", category: "Session", defaultKey: "Ctrl+L", scope: "input" },
  { id: "session.rename", title: "Rename session…", category: "Session", defaultKey: null, scope: "input" },
  { id: "session.compact", title: "Compact context", category: "Session", defaultKey: null, scope: "input" },
  { id: "session.next", title: "Next session", category: "Navigation", defaultKey: "Ctrl+Tab", scope: "global" },
  { id: "session.prev", title: "Previous session", category: "Navigation", defaultKey: "Ctrl+Shift+Tab", scope: "global" },
  ...SESSION_GOTO,
  { id: "history.toggle", title: "Show previous sessions", category: "View", defaultKey: null, scope: "input" },
  { id: "layout.toggleRight", title: "Toggle right panel", category: "View", defaultKey: "Ctrl+Alt+B", scope: "input" },
  { id: "settings.open", title: "Settings", category: "App", defaultKey: "Ctrl+,", scope: "input" },
  { id: "host.reconnect", title: "Reconnect to host", category: "App", defaultKey: null, scope: "input" },
  { id: "app.reload", title: "Reload window", category: "App", defaultKey: null, scope: "input" },
  { id: "app.quit", title: "Quit OMP Desktop", category: "App", defaultKey: null, scope: "input" },
];

const CATALOG = new Map(ACTIONS.map((a) => [a.id, a]));
/** Actions registered by other slices with metadata but absent from the catalog. */
const extraDefs = new Map<string, ActionDef>();
const handlers = new Map<string, ActionHandler[]>();
let registryVersion = 0;
const registryListeners = new Set<() => void>();

export function actionDef(id: string): ActionDef | undefined {
  return CATALOG.get(id) ?? extraDefs.get(id);
}

export function allActions(): ActionDef[] {
  return [...ACTIONS, ...extraDefs.values()];
}

export function hasHandler(id: string): boolean {
  return (handlers.get(id)?.length ?? 0) > 0;
}

/** Registers a handler (LIFO); `meta` adds palette/keymap metadata for ids not in the built-in catalog. */
export function registerAction(id: string, handler: ActionHandler, meta?: Partial<Omit<ActionDef, "id">>): () => void {
  if (meta && !CATALOG.has(id)) {
    extraDefs.set(id, {
      id,
      title: meta.title ?? id,
      category: meta.category ?? "Session",
      defaultKey: meta.defaultKey ?? null,
      scope: meta.scope ?? "input",
    });
  }
  const stack = handlers.get(id) ?? [];
  stack.push(handler);
  handlers.set(id, stack);
  bumpRegistry();
  return () => {
    const current = handlers.get(id);
    const idx = current?.lastIndexOf(handler) ?? -1;
    if (current && idx >= 0) current.splice(idx, 1);
    bumpRegistry();
  };
}

function bumpRegistry(): void {
  registryVersion++;
  for (const cb of registryListeners) cb();
}

export function onRegistryChange(cb: () => void): () => void {
  registryListeners.add(cb);
  return () => registryListeners.delete(cb);
}

export function getRegistryVersion(): number {
  return registryVersion;
}

/** Runs the action's handler stack top-down; true when some handler took it. Errors surface as notifications. */
export function runAction(id: string, event?: KeyboardEvent): boolean {
  const stack = handlers.get(id);
  if (!stack) return false;
  for (let i = stack.length - 1; i >= 0; i--) {
    let result: ActionResult;
    try {
      result = stack[i](event);
    } catch (err) {
      notify("error", actionDef(id)?.title ?? id, err instanceof Error ? err.message : String(err));
      return true;
    }
    if (result === false) continue;
    if (result instanceof Promise) {
      result.catch((err) => notify("error", actionDef(id)?.title ?? id, err instanceof Error ? err.message : String(err)));
    }
    return true;
  }
  return false;
}

// ---- key combos ----

const MODIFIER_ALIASES: Record<string, string> = {
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  meta: "Meta",
  cmd: "Meta",
  win: "Meta",
};
const MODIFIER_ORDER = ["Ctrl", "Alt", "Shift", "Meta"];
const KEY_ALIASES: Record<string, string> = { esc: "Escape", escape: "Escape", space: "Space", del: "Delete", return: "Enter" };

function canonicalKey(key: string): string {
  const alias = KEY_ALIASES[key.toLowerCase()];
  if (alias) return alias;
  if (key.length === 1) return key.toUpperCase();
  return key[0].toUpperCase() + key.slice(1);
}

/** Canonical form ("ctrl+shift+p" → "Ctrl+Shift+P"); null when unparsable. */
export function normalizeCombo(combo: string): string | null {
  const parts = combo.split("+").map((p) => p.trim());
  // "Ctrl++" style: an empty trailing part means the key itself is "+".
  if (parts.length > 1 && parts.at(-1) === "" && parts.at(-2) === "") parts.splice(-2, 2, "+");
  if (parts.some((p) => p === "")) return null;
  const mods = new Set<string>();
  let key: string | null = null;
  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part.toLowerCase()];
    if (mod) mods.add(mod);
    else if (key === null) key = canonicalKey(part);
    else return null;
  }
  if (!key) return null;
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join("+");
}

/** Combo for a keydown, or null for bare modifier presses. Digits/letters use the physical key when needed. */
export function comboFromEvent(e: KeyboardEvent): string | null {
  if (e.key === "Control" || e.key === "Shift" || e.key === "Alt" || e.key === "Meta" || e.key === "Dead") return null;
  let key: string;
  if (/^(Digit|Numpad)\d$/.test(e.code)) key = e.code.slice(-1);
  else if (/^[a-z]$/i.test(e.key)) key = e.key.toUpperCase();
  else if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (e.key === " ") key = "Space";
  else key = canonicalKey(e.key);
  const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta"].filter(Boolean);
  return [...mods, key].join("+");
}

/** Effective bindings: defaults overridden by settings (null = unbound). */
export function effectiveBindings(overrides: Record<string, string | null>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const def of allActions()) {
    const override = overrides[def.id];
    out[def.id] = override === undefined ? def.defaultKey : override && normalizeCombo(override);
  }
  return out;
}

export function useKeybindings(): Record<string, string | null> {
  const overrides = useSettings().keybindings;
  return useMemo(() => effectiveBindings(overrides), [overrides]);
}

export function setKeybinding(id: string, combo: string | null): void {
  updateSettings((s) => {
    const keybindings = { ...s.keybindings };
    if (combo === (actionDef(id)?.defaultKey ?? null)) delete keybindings[id];
    else keybindings[id] = combo;
    return { ...s, keybindings };
  });
}

export function resetAllKeybindings(): void {
  updateSettings((s) => ({ ...s, keybindings: {} }));
}

/** Display form for UI hints ("Ctrl+Shift+P" → "Ctrl+Shift+P", "Escape" → "Esc"). */
export function formatCombo(combo: string): string {
  return combo.replace("Escape", "Esc");
}

// ---- dispatcher ----

type FocusScope = "local" | "composer" | "input" | "app" | "record";

function focusScope(target: EventTarget | null): FocusScope {
  if (!(target instanceof Element)) return "app";
  if (target.closest('[data-keyscope="record"]')) return "record";
  if (target.closest('[data-keyscope="local"], .xterm, .monaco-editor')) return "local";
  if (target.closest('[data-keyscope="composer"]')) return "composer";
  if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) {
    return "input";
  }
  return "app";
}

/** Installs the global keydown dispatcher (capture phase). Returns an uninstall function. */
export function installKeyDispatcher(): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.defaultPrevented) return;
    const combo = comboFromEvent(e);
    if (!combo) return;
    const scope = focusScope(e.target);
    if (scope === "record") return;
    const bindings = effectiveBindings(useSettingsStore.getState().settings.keybindings);
    const modalOpen = useUi.getState().modal !== null;
    const hasCtrlOrAlt = e.ctrlKey || e.altKey;
    for (const def of allActions()) {
      if (bindings[def.id] !== combo) continue;
      // GuiShell modals own the keyboard; only the palette toggle stays live.
      if (modalOpen && def.id !== "palette.open") continue;
      if (def.scope !== "global") {
        if (scope === "local") continue;
        if (scope === "input" && !hasCtrlOrAlt) continue;
      }
      const handled = e.repeat && !def.id.startsWith("session.") ? true : runAction(def.id, e);
      // Claimed Ctrl combos never fall through to WebView2 accelerators (Ctrl+P print, Ctrl+N window…).
      if (handled || e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (handled) return;
    }
  };
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
