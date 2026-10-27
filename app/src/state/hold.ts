/**
 * Press-and-hold gesture for a hold action (`ActionDef.hold`). Pure (no DOM): the keyboard dispatcher feeds it key
 * events; unit-tested by `hold.test.ts` under `node --test`.
 *
 * Bare-modifier binding ("Ctrl+Alt"): arms when a fresh (non-repeat) modifier keydown leaves exactly those modifiers
 * down with no other key held, and starts after `delayMs`. Any other keydown while armed (Ctrl+Alt+B, an extra
 * modifier) cancels it until one of its modifiers is released. AltGr never arms it (Windows reports AltGr as
 * Ctrl+Alt). Releasing one of the modifiers ends a started gesture; it also runs `onEnd` (without `onStart`) for a tap
 * released before the delay, so a release always stops what the binding controls, e.g. a dictation started by the mic
 * button. A cancelled gesture (another key) ends without `onEnd`. Bare-modifier events are never consumed.
 *
 * Keyed binding ("F8", "Ctrl+Shift+D"): keydown of the combo starts at once, keyup of its key ends it; the gesture's
 * own key events (autorepeat included) are consumed.
 *
 * Window blur ends (or cancels) any gesture. While `enabled()` is false the gesture ignores every key: nothing arms,
 * starts or is consumed, and a gesture in progress is dropped without `onEnd` (whatever it started is stopped by the
 * owner that turned it off).
 */
import { comboModifiers, isBareModifierCombo, type Modifier } from "./combo.ts";

export type HoldKeyEvent = {
  /** `KeyboardEvent.key`. */
  key: string;
  /** `KeyboardEvent.code`. */
  code: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** AltGr is down (`key === "AltGraph"` or `getModifierState("AltGraph")`). */
  altGraph: boolean;
  repeat: boolean;
  /** Canonical combo of a keydown (`comboFromEvent`); null for modifier keys. */
  combo: string | null;
};

export type HoldOptions = {
  delayMs: number;
  /** Whether the action is available at all (checked on every key event and when the delay ends). */
  enabled(): boolean;
  /** Runs `cb` after `ms`; returns a cancel function. */
  schedule(ms: number, cb: () => void): () => void;
  /** Whether a gesture may start now (focus scope, open modals); checked when arming and again when the delay ends. */
  canStart(): boolean;
  onStart(): void;
  /** The gesture was released (or the window blurred while it ran); also after a tap that never started. */
  onEnd(): void;
};

type State = "idle" | "armed" | "blocked" | "active";

const MODIFIER_KEYS: Record<string, true> = { Control: true, Alt: true, Shift: true, Meta: true, AltGraph: true, OS: true };

function heldModifiers(e: HoldKeyEvent): Set<Modifier> {
  const mods = new Set<Modifier>();
  if (e.ctrl) mods.add("Ctrl");
  if (e.alt) mods.add("Alt");
  if (e.shift) mods.add("Shift");
  if (e.meta) mods.add("Meta");
  return mods;
}

export class HoldGesture {
  #opts: HoldOptions;
  #state: State = "idle";
  /** Modifiers of the bare-modifier gesture in progress (a rebinding mid-gesture doesn't strand it). */
  #mods = new Set<Modifier>();
  /** Physical key of a keyed gesture in progress. */
  #code: string | null = null;
  /** Non-modifier keys currently down (by `code`). */
  #down = new Set<string>();
  #cancelTimer: (() => void) | null = null;

  constructor(opts: HoldOptions) {
    this.#opts = opts;
  }

  get active(): boolean {
    return this.#state === "active";
  }

  /** Feeds a keydown; `binding` is the action's current canonical combo (null = unbound). True = consume the event. */
  keydown(e: HoldKeyEvent, binding: string | null): boolean {
    if (!this.#opts.enabled()) {
      this.#reset();
      return false;
    }
    const isModifier = MODIFIER_KEYS[e.key] === true;
    if (this.#state === "active" && this.#code !== null) return e.code === this.#code;
    if (!isModifier) {
      const fresh = !this.#down.has(e.code);
      this.#down.add(e.code);
      if (this.#state === "armed") this.#disarm("blocked");
      if (
        this.#state === "idle" &&
        fresh &&
        !e.repeat &&
        binding !== null &&
        !isBareModifierCombo(binding) &&
        e.combo === binding &&
        this.#opts.canStart()
      ) {
        this.#code = e.code;
        this.#state = "active";
        this.#opts.onStart();
        return true;
      }
      return false;
    }
    const held = heldModifiers(e);
    if (this.#state === "armed") {
      // Autorepeat of the last pressed modifier keeps it armed; a further modifier or AltGr spoils it.
      const same = !e.altGraph && held.size === this.#mods.size && [...held].every((m) => this.#mods.has(m));
      if (!same) this.#disarm("blocked");
      return false;
    }
    if (this.#state !== "idle" || e.repeat || e.altGraph || !binding || !isBareModifierCombo(binding)) return false;
    const mods = comboModifiers(binding);
    const exact = held.size === mods.size && [...held].every((m) => mods.has(m));
    if (!exact || this.#down.size > 0 || !this.#opts.canStart()) return false;
    this.#mods = mods;
    this.#state = "armed";
    this.#cancelTimer = this.#opts.schedule(this.#opts.delayMs, () => {
      this.#cancelTimer = null;
      if (this.#state !== "armed") return;
      if (!this.#opts.enabled()) {
        this.#reset();
        return;
      }
      if (!this.#opts.canStart()) {
        this.#state = "blocked";
        return;
      }
      this.#state = "active";
      this.#opts.onStart();
    });
    return false;
  }

  /** Feeds a keyup. True = consume the event. */
  keyup(e: HoldKeyEvent): boolean {
    if (!this.#opts.enabled()) {
      this.#reset();
      return false;
    }
    this.#down.delete(e.code);
    if (this.#state === "idle") return false;
    if (this.#code !== null) {
      if (e.code !== this.#code) return false;
      this.#end();
      return true;
    }
    // Bare modifiers: releasing any of the gesture's modifiers ends, cancels or unblocks it.
    const held = heldModifiers(e);
    if ([...this.#mods].every((m) => held.has(m))) return false;
    if (this.#state === "active") this.#end();
    else if (this.#state === "armed") {
      this.#disarm("idle");
      this.#opts.onEnd();
    } else this.#disarm("idle");
    return false;
  }

  /** Window lost focus: keys may be released elsewhere, so every gesture ends. */
  blur(): void {
    this.#down.clear();
    if (this.#state === "active") this.#end();
    else this.#disarm("idle");
  }

  #disarm(next: "idle" | "blocked"): void {
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#state = next;
  }

  /** Back to idle with nothing tracked and without `onEnd` (the action was turned off). */
  #reset(): void {
    this.#disarm("idle");
    this.#code = null;
    this.#down.clear();
  }

  #end(): void {
    this.#state = "idle";
    this.#code = null;
    this.#opts.onEnd();
  }
}
