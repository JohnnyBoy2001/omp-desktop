/** Git status letters shared by the Changes list and the Files tree. */
import type { BranchEntry, DiffBase, GitStatus, StatusEntry } from "./api";
import { joinPath, parentDir, relativeTo } from "./paths";

export type StatusCode = { letter: string; tone: "success" | "danger" | "warn" | "info"; label: string };

/** Letter + tone of the change between `base` and the working tree. */
export function statusCode(entry: StatusEntry, base: DiffBase): StatusCode {
  if (entry.kind === "untracked") return { letter: "U", tone: "success", label: "Untracked" };
  if (entry.kind === "unmerged") return { letter: "!", tone: "danger", label: "Conflict" };
  if (entry.kind === "renamed" && base === "head") return { letter: "R", tone: "info", label: "Renamed" };
  // vs index only the worktree column matters; vs HEAD both columns combine.
  const codes = base === "index" ? entry.worktree : entry.index + entry.worktree;
  if (codes.includes("D")) return { letter: "D", tone: "danger", label: "Deleted" };
  if (codes.includes("A")) return { letter: "A", tone: "success", label: "Added" };
  if (codes.includes("T")) return { letter: "T", tone: "warn", label: "Type changed" };
  return { letter: "M", tone: "warn", label: "Modified" };
}

const BRANCH_CODES: Record<BranchEntry["status"], StatusCode> = {
  A: { letter: "A", tone: "success", label: "Added" },
  M: { letter: "M", tone: "warn", label: "Modified" },
  D: { letter: "D", tone: "danger", label: "Deleted" },
  R: { letter: "R", tone: "info", label: "Renamed" },
  C: { letter: "C", tone: "info", label: "Copied" },
  T: { letter: "T", tone: "warn", label: "Type changed" },
  U: { letter: "!", tone: "danger", label: "Conflict" },
  X: { letter: "?", tone: "warn", label: "Unknown change" },
};

/** Letter + tone of a file in the branch diff (merge base vs working tree). */
export function branchStatusCode(entry: BranchEntry): StatusCode {
  const code = BRANCH_CODES[entry.status] ?? BRANCH_CODES.X;
  return entry.untracked ? { ...code, label: `${code.label} (untracked, not yet committed)` } : code;
}

/** Tree decorations: files by `/`-separated path relative to the tree root, plus folders containing changes. */
export type TreeMarks = { files: Map<string, StatusCode>; dirs: Map<string, StatusCode["tone"]> };

/** Severity order for a folder that contains several kinds of change (conflicts win, then edits, then new files). */
const TONE_RANK: Record<StatusCode["tone"], number> = { danger: 3, warn: 2, info: 1, success: 0 };

/** Git changes (vs HEAD) under `root`, keyed by lower-cased root-relative path. */
export function treeMarks(status: GitStatus | null, root: string): TreeMarks | null {
  if (!status?.repoRoot || status.files.length === 0) return null;
  const files = new Map<string, StatusCode>();
  const dirs = new Map<string, StatusCode["tone"]>();
  for (const entry of status.files) {
    const rel = relativeTo(root, joinPath(status.repoRoot, entry.path));
    if (rel === null || rel === "") continue;
    const code = statusCode(entry, "head");
    files.set(rel.toLowerCase(), code);
    // git reports an untracked folder as `dir/`: the folder itself gets the mark.
    for (let dir = parentDir(rel); dir !== ""; dir = parentDir(dir)) {
      const key = dir.toLowerCase();
      const prev = dirs.get(key);
      if (prev && TONE_RANK[prev] >= TONE_RANK[code.tone]) break;
      dirs.set(key, code.tone);
    }
  }
  return { files, dirs };
}
