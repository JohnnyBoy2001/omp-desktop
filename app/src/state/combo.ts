/**
 * Pure key-combo parsing (no DOM, React or store imports; unit-tested by `combo.test.ts` under `node --test`).
 * A combo is "Mod+…+Key" in canonical modifier order, or — for hold actions only — a bare set of at least two
 * modifiers ("Ctrl+Alt").
 */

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
const MODIFIER_ORDER = ["Ctrl", "Alt", "Shift", "Meta"] as const;
export type Modifier = (typeof MODIFIER_ORDER)[number];
const KEY_ALIASES: Record<string, string> = { esc: "Escape", escape: "Escape", space: "Space", del: "Delete", return: "Enter" };

export function canonicalKey(key: string): string {
  const alias = KEY_ALIASES[key.toLowerCase()];
  if (alias) return alias;
  if (key.length === 1) return key.toUpperCase();
  return key[0].toUpperCase() + key.slice(1);
}

type Parsed = { mods: Set<Modifier>; key: string | null };

function parse(combo: string): Parsed | null {
  const parts = combo.split("+").map((p) => p.trim());
  // "Ctrl++" style: an empty trailing part means the key itself is "+".
  if (parts.length > 1 && parts.at(-1) === "" && parts.at(-2) === "") parts.splice(-2, 2, "+");
  if (parts.some((p) => p === "")) return null;
  const mods = new Set<Modifier>();
  let key: string | null = null;
  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part.toLowerCase()] as Modifier | undefined;
    if (mod) mods.add(mod);
    else if (key === null) key = canonicalKey(part);
    else return null;
  }
  return { mods, key };
}

function format(mods: ReadonlySet<Modifier>, key: string | null): string {
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), ...(key === null ? [] : [key])].join("+");
}

/**
 * Canonical form ("ctrl+shift+p" → "Ctrl+Shift+P"); null when unparsable. `bareModifiers` (hold actions only) also
 * accepts a set of two or more modifiers without a key ("alt+ctrl" → "Ctrl+Alt").
 */
export function normalizeCombo(combo: string, opts?: { bareModifiers?: boolean }): string | null {
  const parsed = parse(combo);
  if (!parsed) return null;
  if (parsed.key === null && !(opts?.bareModifiers && parsed.mods.size >= 2)) return null;
  return format(parsed.mods, parsed.key);
}

/** True for a canonical bare-modifier combo ("Ctrl+Alt"). */
export function isBareModifierCombo(combo: string): boolean {
  const parsed = parse(combo);
  return parsed !== null && parsed.key === null && parsed.mods.size > 0;
}

/** Modifiers of a combo (bare or with a key); empty for an unparsable one. */
export function comboModifiers(combo: string): Set<Modifier> {
  return parse(combo)?.mods ?? new Set();
}

/** Bare-modifier combo for the pressed modifier flags; null for fewer than two. */
export function bareModifierCombo(flags: { ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }): string | null {
  const mods = new Set<Modifier>();
  if (flags.ctrl) mods.add("Ctrl");
  if (flags.alt) mods.add("Alt");
  if (flags.shift) mods.add("Shift");
  if (flags.meta) mods.add("Meta");
  return mods.size >= 2 ? format(mods, null) : null;
}

/**
 * Whether two canonical combos collide: the same combo, or a bare-modifier combo against a keyed combo that holds
 * all of those modifiers (holding "Ctrl+Alt" is how "Ctrl+Alt+B" starts).
 */
export function combosOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return false;
  const covers = (bare: Parsed, keyed: Parsed) =>
    bare.key === null && keyed.key !== null && [...bare.mods].every((m) => keyed.mods.has(m));
  return covers(pa, pb) || covers(pb, pa);
}
