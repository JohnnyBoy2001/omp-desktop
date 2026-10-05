/**
 * Keyboard encoding for host ConPTY terminals.
 *
 * conhost asks the terminal for win32-input-mode (`CSI ?9001h`) and then accepts key records
 * `CSI Vk;Sc;Uc;Kd;Cs;Rc _` alongside plain VT text. Two keys do not survive legacy encoding
 * (PtyHeadless spike): a lone ESC byte never reaches omp, and Ctrl+Shift+P is indistinguishable
 * from Ctrl+P. So Esc and every Ctrl/Alt/Meta-modified or Shift-modified Tab/Enter key is sent as a
 * key record (press on keydown, release on keyup); unmodified typing stays on xterm.js's own
 * encoding so IME/dead keys/AltGr keep working.
 */

// dwControlKeyState flags (wincon.h).
const RIGHT_ALT_PRESSED = 0x0001;
const LEFT_ALT_PRESSED = 0x0002;
const RIGHT_CTRL_PRESSED = 0x0004;
const LEFT_CTRL_PRESSED = 0x0008;
const SHIFT_PRESSED = 0x0010;
const NUMLOCK_ON = 0x0020;
const SCROLLLOCK_ON = 0x0040;
const CAPSLOCK_ON = 0x0080;
const ENHANCED_KEY = 0x0100;

/** Set-1 scan codes by `KeyboardEvent.code` (US physical layout). */
const SCAN_CODES: Record<string, number> = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07,
  Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b, Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e,
  Tab: 0x0f, KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16,
  KeyI: 0x17, KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c,
  NumpadEnter: 0x1c, ControlLeft: 0x1d, ControlRight: 0x1d, KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20,
  KeyF: 0x21, KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27,
  Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a, Backslash: 0x2b, KeyZ: 0x2c, KeyX: 0x2d,
  KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32, Comma: 0x33, Period: 0x34,
  Slash: 0x35, NumpadDivide: 0x35, ShiftRight: 0x36, NumpadMultiply: 0x37, AltLeft: 0x38,
  AltRight: 0x38, Space: 0x39, CapsLock: 0x3a, F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f,
  F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44, NumLock: 0x45, ScrollLock: 0x46, Home: 0x47,
  Numpad7: 0x47, ArrowUp: 0x48, Numpad8: 0x48, PageUp: 0x49, Numpad9: 0x49, NumpadSubtract: 0x4a,
  ArrowLeft: 0x4b, Numpad4: 0x4b, Numpad5: 0x4c, ArrowRight: 0x4d, Numpad6: 0x4d, NumpadAdd: 0x4e,
  End: 0x4f, Numpad1: 0x4f, ArrowDown: 0x50, Numpad2: 0x50, PageDown: 0x51, Numpad3: 0x51,
  Insert: 0x52, Numpad0: 0x52, Delete: 0x53, NumpadDecimal: 0x53, F11: 0x57, F12: 0x58,
};

/** Keys that live outside the original 83-key block (`ENHANCED_KEY`). */
const ENHANCED_CODES: Record<string, true> = {
  ArrowUp: true, ArrowDown: true, ArrowLeft: true, ArrowRight: true, Home: true, End: true,
  PageUp: true, PageDown: true, Insert: true, Delete: true, NumpadEnter: true, NumpadDivide: true,
  ControlRight: true, AltRight: true,
};

/** Characters for keys whose `KeyboardEvent.key` is a name rather than the produced character. */
const NAMED_KEY_CHARS: Record<string, number> = { Escape: 0x1b, Enter: 0x0d, Tab: 0x09, Backspace: 0x08 };

/** Ctrl+punctuation control characters Windows produces (US layout). */
const CTRL_PUNCTUATION: Record<string, number> = { "[": 0x1b, "\\": 0x1c, "]": 0x1d, "-": 0x1f };

function controlKeyState(ev: KeyboardEvent): number {
  let state = 0;
  if (ev.shiftKey) state |= SHIFT_PRESSED;
  if (ev.ctrlKey) state |= ev.location === KeyboardEvent.DOM_KEY_LOCATION_RIGHT ? RIGHT_CTRL_PRESSED : LEFT_CTRL_PRESSED;
  if (ev.altKey) state |= ev.location === KeyboardEvent.DOM_KEY_LOCATION_RIGHT ? RIGHT_ALT_PRESSED : LEFT_ALT_PRESSED;
  if (ev.getModifierState("NumLock")) state |= NUMLOCK_ON;
  if (ev.getModifierState("ScrollLock")) state |= SCROLLLOCK_ON;
  if (ev.getModifierState("CapsLock")) state |= CAPSLOCK_ON;
  if (ENHANCED_CODES[ev.code]) state |= ENHANCED_KEY;
  return state;
}

/** UTF-16 unit the key produces under Windows semantics (0 for none). */
function unicodeChar(ev: KeyboardEvent): number {
  const named = NAMED_KEY_CHARS[ev.key];
  if (named !== undefined) {
    return ev.key === "Backspace" && ev.ctrlKey ? 0x7f : named;
  }
  if (ev.key.length !== 1) return 0;
  if (ev.ctrlKey && !ev.altKey) {
    if (/^[a-z]$/i.test(ev.key)) return ev.key.toUpperCase().charCodeAt(0) & 0x1f;
    if (ev.key === " ") return 0x20;
    return CTRL_PUNCTUATION[ev.key] ?? 0;
  }
  return ev.key.charCodeAt(0);
}

/** `CSI Vk;Sc;Uc;Kd;Cs;Rc _` for a key press (`down`) or release. */
export function encodeWin32Key(ev: KeyboardEvent, down: boolean): string {
  const vk = ev.keyCode;
  const sc = SCAN_CODES[ev.code] ?? 0;
  return `\x1b[${vk};${sc};${unicodeChar(ev)};${down ? 1 : 0};${controlKeyState(ev)};1_`;
}

const MODIFIER_KEYS: Record<string, true> = { Control: true, Shift: true, Alt: true, Meta: true, AltGraph: true, OS: true };

/** Keys that must bypass xterm.js's legacy encoding and go out as win32 key records. */
export function needsWin32Record(ev: KeyboardEvent): boolean {
  if (ev.isComposing || ev.keyCode === 229 || MODIFIER_KEYS[ev.key]) return false;
  // AltGr arrives as Ctrl+Alt; the character it produces must stay ordinary text.
  if (ev.getModifierState("AltGraph")) return false;
  if (ev.key === "Escape") return true;
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return true;
  return ev.shiftKey && (ev.key === "Tab" || ev.key === "Enter");
}

/** Clipboard shortcuts, Windows Terminal style: Ctrl+C copies only while text is selected. */
export function clipboardAction(ev: KeyboardEvent, hasSelection: boolean): "copy" | "paste" | null {
  if (!ev.ctrlKey || ev.altKey || ev.metaKey) return null;
  if (ev.code === "KeyV") return "paste";
  if (ev.code === "KeyC" && (ev.shiftKey || hasSelection)) return "copy";
  if (ev.code === "Insert" && !ev.shiftKey) return hasSelection ? "copy" : null;
  return null;
}
