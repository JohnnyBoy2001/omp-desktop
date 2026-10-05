/** Small formatting helpers for the shell. */

/** "just now", "5m", "3h", "2d", else a short date. */
export function relativeTime(ms: number, now = Date.now()): string {
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Shortens `C:\Users\me\...` to `~\...` for display. */
export function shortPath(path: string): string {
  const home = /^[A-Za-z]:\\Users\\[^\\]+/i.exec(path)?.[0];
  return home ? `~${path.slice(home.length)}` : path;
}
