/** Browser-style Back/Forward history over session selections (pure; `sessions.ts` owns the state). */
export type NavHistory<T> = { entries: T[]; index: number };

export const NAV_LIMIT = 50;

/** Records a selection: drops the Forward entries, ignores a repeat of the current entry, keeps the last {@link NAV_LIMIT}. */
export function navPush<T>(h: NavHistory<T>, entry: T, same: (a: T, b: T) => boolean): NavHistory<T> {
  const current = h.entries[h.index];
  if (current !== undefined && same(current, entry)) return h;
  const entries = [...h.entries.slice(0, h.index + 1), entry].slice(-NAV_LIMIT);
  return { entries, index: entries.length - 1 };
}

/** Index of the nearest `usable` entry in direction `delta`, or -1. Unusable entries (ended live sessions) are skipped. */
export function navTarget<T>(h: NavHistory<T>, delta: 1 | -1, usable: (entry: T) => boolean): number {
  for (let i = h.index + delta; i >= 0 && i < h.entries.length; i += delta) if (usable(h.entries[i]!)) return i;
  return -1;
}
