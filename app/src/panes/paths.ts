/** Windows path helpers for roots (absolute) and `/`-separated root-relative paths. */
import { cwdKey } from "../state";

/** `rel` (relative to `root`, `/`-separated) as an absolute Windows path. */
export function joinPath(root: string, rel: string): string {
  const base = root.replace(/[\\/]+$/, "");
  return rel ? `${base}\\${rel.replace(/\//g, "\\")}` : base;
}

/** `abs` relative to `root` (`/`-separated), or null when outside it. Case-insensitive (Windows). */
export function relativeTo(root: string, abs: string): string | null {
  const rootNorm = root.replace(/\//g, "\\").replace(/\\+$/, "");
  const absNorm = abs.replace(/\//g, "\\").replace(/\\+$/, "");
  if (cwdKey(absNorm) === cwdKey(rootNorm)) return "";
  const prefix = absNorm.slice(0, rootNorm.length + 1);
  if (cwdKey(prefix) !== cwdKey(rootNorm) || prefix[prefix.length - 1] !== "\\") return null;
  return absNorm.slice(rootNorm.length + 1).replace(/\\/g, "/");
}

export function samePath(a: string, b: string): boolean {
  return cwdKey(a) === cwdKey(b);
}

export function parentDir(rel: string): string {
  const idx = rel.lastIndexOf("/");
  return idx < 0 ? "" : rel.slice(0, idx);
}

export function fileName(rel: string): string {
  return rel.slice(rel.lastIndexOf("/") + 1);
}
