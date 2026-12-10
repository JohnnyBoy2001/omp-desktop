/**
 * Action registry + rebindable keybindings. Handlers form a LIFO stack per action id: the newest registration runs
 * first; a handler returning `false` passes to the next one. Unhandled keys pass through untouched. Hold actions
 * (`ActionDef.hold`) run a press/release handler from a {@link HoldGesture} instead.
 */
import { useMemo } from "react";
import { canonicalKey, isBareModifierCombo, normalizeCombo } from "./combo";
import { HoldGesture, type HoldKeyEvent } from "./hold";
import { notify } from "./notify";
import { speechEnabled, updateSettings, useSettings, useSettingsStore, type Settings } from "./settings";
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
  /** Press-and-hold action: handled by {@link registerHoldAction}; may be bound to a bare modifier pair ("Ctrl+Alt"). */
  hold?: true;
  /**
   * Why the action is off under `settings` (null/absent = available). An off action is listed greyed in the keymap with
   * this note, hidden from the palette, and its keys pass through untouched.
   */
  disabledReason?(settings: Settings): string | null;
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

/** Dictation actions are off while speech-to-text is turned off (Settings → Speech). */
const SPEECH_OFF = (settings: Settings) => (speechEnabled(settings) ? null : "Speech-to-text is off (Settings → Speech)");

/** Built-in action catalog (ids are a contract with SessionView/RightPanes). */
export const ACTIONS: ActionDef[] = [
  { id: "palette.open", title: "Command palette", category: "App", defaultKey: "Ctrl+K", scope: "global" },
  { id: "session.new", title: "New session…", category: "Session", defaultKey: "Ctrl+N", scope: "input" },
  { id: "session.newTemp", title: "New session in temp folder", category: "Session", defaultKey: "Ctrl+Shift+N", scope: "input" },
  { id: "model.cycleForward", title: "Cycle role model forward", category: "Session", defaultKey: "Ctrl+P", scope: "input" },
  { id: "model.cycleBackward", title: "Cycle role model backward", category: "Session", defaultKey: "Ctrl+Shift+P", scope: "input" },
  { id: "model.switch", title: "Switch model (session, quick roles, task)", category: "Session", defaultKey: "Alt+P", scope: "input" },
  { id: "model.hub", title: "Model hub", category: "Session", defaultKey: "Alt+M", scope: "input" },
  { id: "model.assignTask", title: "Set / clear task model (model selector)", category: "Session", defaultKey: "Alt+T", scope: "input" },
  { id: "model.toggleFavorites", title: "Toggle favorites-only models (model selector)", category: "Session", defaultKey: "Alt+Shift+F", scope: "input" },
  { id: "thinking.cycle", title: "Cycle thinking level", category: "Session", defaultKey: "Shift+Tab", scope: "input" },
  { id: "snippets.open", title: "Snippets", category: "Session", defaultKey: "Alt+S", scope: "input" },
  { id: "agents.open", title: "Agents", category: "Session", defaultKey: "Alt+A", scope: "input" },
  {
    id: "dictation.hold",
    title: "Hold to dictate",
    category: "Session",
    defaultKey: "Ctrl+Alt",
    scope: "input",
    hold: true,
    disabledReason: SPEECH_OFF,
  },
  { id: "dictation.toggle", title: "Toggle dictation", category: "Session", defaultKey: null, scope: "input", disabledReason: SPEECH_OFF },
  { id: "session.interrupt", title: "Interrupt session", category: "Session", defaultKey: "Escape", scope: "input" },
  { id: "composer.focus", title: "Focus composer", category: "Session", defaultKey: "Ctrl+L", scope: "input" },
  { id: "session.find", title: "Find in session", category: "View", defaultKey: "Ctrl+F", scope: "input" },
  { id: "session.rename", title: "Rename session…", category: "Session", defaultKey: null, scope: "input" },
  { id: "session.end", title: "End session", category: "Session", defaultKey: "Ctrl+Shift+W", scope: "input" },
  { id: "session.compact", title: "Compact context", category: "Session", defaultKey: null, scope: "input" },
  { id: "session.next", title: "Next session", category: "Navigation", defaultKey: "Ctrl+Tab", scope: "global" },
  { id: "session.prev", title: "Previous session", category: "Navigation", defaultKey: "Ctrl+Shift+Tab", scope: "global" },
  { id: "session.back", title: "Back to previously selected session", category: "Navigation", defaultKey: "Alt+ArrowLeft", scope: "input" },
  { id: "session.forward", title: "Forward to next selected session", category: "Navigation", defaultKey: "Alt+ArrowRight", scope: "input" },
  ...SESSION_GOTO,
  { id: "history.toggle", title: "Show previous sessions", category: "View", defaultKey: null, scope: "input" },
  { id: "layout.toggleRight", title: "Toggle right panel", category: "View", defaultKey: "Ctrl+Alt+B", scope: "input" },
  { id: "transcript.toggleCondensed", title: "Toggle full / condensed conversation output", category: "View", defaultKey: "Ctrl+Alt+O", scope: "input" },
  { id: "settings.open", title: "Settings", category: "App", defaultKey: "Ctrl+,", scope: "input" },
  { id: "app.walkthrough", title: "Start guided walkthrough", category: "App", defaultKey: null, scope: "input" },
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

/** Press/release handler of a hold action (`ActionDef.hold`). */
export type HoldHandler = { press(): void; release(): void };
const holdHandlers = new Map<string, HoldHandler>();

/** Registers the press/release handler of a hold action; the newest registration replaces the previous one. */
export function registerHoldAction(id: string, handler: HoldHandler): () => void {
  holdHandlers.set(id, handler);
  return () => {
    if (holdHandlers.get(id) === handler) holdHandlers.delete(id);
  };
}

// ---- key combos ----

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
    out[def.id] =
      override === undefined ? def.defaultKey : override && normalizeCombo(override, { bareModifiers: def.hold });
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

/** A bare-modifier hold binding starts after the modifiers stayed down this long with no other key. */
const HOLD_DELAY_MS = 300;

function holdKeyEvent(e: KeyboardEvent, combo: string | null): HoldKeyEvent {
  return {
    key: e.key,
    code: e.code,
    ctrl: e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey,
    meta: e.metaKey,
    altGraph: e.key === "AltGraph" || e.getModifierState("AltGraph"),
    repeat: e.repeat,
    combo,
  };
}

/**
 * Installs the global key dispatcher (capture-phase `keydown`, plus `keyup` and window `blur` for hold actions).
 * Returns an uninstall function.
 */
export function installKeyDispatcher(): () => void {
  /** Whether the keydown that armed a hold gesture came from a focus scope that allows it. */
  let holdAllowed = false;
  const gestures = ACTIONS.filter((def) => def.hold).map((def) => ({
    def,
    gesture: new HoldGesture({
      delayMs: HOLD_DELAY_MS,
      enabled: () => !def.disabledReason?.(useSettingsStore.getState().settings),
      schedule: (ms, cb) => {
        const timer = window.setTimeout(cb, ms);
        return () => window.clearTimeout(timer);
      },
      canStart: () =>
        holdAllowed && useUi.getState().modal === null && useUi.getState().visibilityReview === null && holdHandlers.has(def.id),
      onStart: () => holdHandlers.get(def.id)?.press(),
      onEnd: () => holdHandlers.get(def.id)?.release(),
    }),
  }));

  const onKeyDown = (e: KeyboardEvent) => {
    const combo = comboFromEvent(e);
    const scope = focusScope(e.target);
    const { settings } = useSettingsStore.getState();
    const bindings = effectiveBindings(settings.keybindings);
    const hasCtrlOrAlt = e.ctrlKey || e.altKey;
    for (const { def, gesture } of gestures) {
      const binding = bindings[def.id];
      // Bare modifiers may arm anywhere but the key recorder; a keyed hold binding follows the scope rules below.
      holdAllowed =
        scope !== "record" &&
        (binding !== null && isBareModifierCombo(binding) ? true : scope !== "local" && (scope !== "input" || hasCtrlOrAlt));
      if (gesture.keydown(holdKeyEvent(e, combo), binding)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    if (e.isComposing || e.defaultPrevented || !combo || scope === "record") return;
    const { modal, visibilityReview } = useUi.getState();
    for (const def of allActions()) {
      if (def.hold || bindings[def.id] !== combo || def.disabledReason?.(settings)) continue;
      // GuiShell modals own the keyboard; only the palette toggle stays live (not under the visibility review).
      if (visibilityReview !== null || (modal !== null && def.id !== "palette.open")) continue;
      // Session find does not own right-panel keys, even ordinary inputs outside its local editor/terminal scopes.
      // Gate before Ctrl-combo claiming; returning false from its handler would still consume those keys.
      if (def.id === "session.find" && (
        !hasHandler(def.id) ||
        (e.target instanceof Element && e.target.closest('[data-keyscope="local"], .xterm, .monaco-editor, .rp-root, .sv-agent-hub, .sv-modal, .sv-mh-dialog'))
      )) continue;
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
  const onKeyUp = (e: KeyboardEvent) => {
    for (const { gesture } of gestures) {
      if (gesture.keyup(holdKeyEvent(e, null))) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  };
  const onBlur = () => {
    for (const { gesture } of gestures) gesture.blur();
  };
  // Mouse side buttons (XButton1/2) step through the session selection history, like a browser's Back/Forward.
  const onMouseUp = (e: MouseEvent) => {
    if ((e.button !== 3 && e.button !== 4) || useUi.getState().modal !== null) return;
    e.preventDefault();
    runAction(e.button === 3 ? "session.back" : "session.forward");
  };
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", onBlur);
  window.addEventListener("mouseup", onMouseUp, true);
  return () => {
    onBlur();
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("mouseup", onMouseUp, true);
  };
}
