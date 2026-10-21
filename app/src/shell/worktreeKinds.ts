/**
 * Worktree kinds: a name prefix (`feature-`, `bug-`, …) the New worktree dialog's Type chips write, and the sidebar reads
 * back from a linked worktree's folder name to pick its icon. Nothing is stored: the kind is only the prefix.
 */
import { BookOpen, Bug, FlaskConical, RefreshCcwDot, Sparkles, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";

export type WorktreeKindId = "feature" | "bug" | "refactor" | "chore" | "docs" | "experiment";

export interface WorktreeKind {
  id: WorktreeKindId;
  label: string;
  /** Written by the dialog; lower case, ends in `-`. */
  prefix: string;
  /** Other prefixes recognized as this kind (replaced by `prefix` when the kind is picked). */
  aliases: string[];
  icon: LucideIcon;
}

export const WORKTREE_KINDS: readonly WorktreeKind[] = [
  { id: "feature", label: "Feature", prefix: "feature-", aliases: ["feat-"], icon: Sparkles },
  { id: "bug", label: "Bug fix", prefix: "bug-", aliases: ["bugfix-", "fix-", "hotfix-"], icon: Bug },
  { id: "refactor", label: "Refactor", prefix: "refactor-", aliases: [], icon: RefreshCcwDot },
  { id: "chore", label: "Chore", prefix: "chore-", aliases: [], icon: Wrench },
  { id: "docs", label: "Docs", prefix: "docs-", aliases: ["doc-"], icon: BookOpen },
  { id: "experiment", label: "Experiment", prefix: "experiment-", aliases: ["spike-", "exp-"], icon: FlaskConical },
];

/** Every recognized prefix and alias, longest first, so `bugfix-` wins over `bug-`. */
const PREFIXES = WORKTREE_KINDS.flatMap((kind) => [kind.prefix, ...kind.aliases].map((prefix) => ({ prefix, kind }))).sort(
  (a, b) => b.prefix.length - a.prefix.length,
);

/** The kind whose prefix or alias starts `name` (case-insensitive, leading whitespace ignored), else null. */
export function worktreeKindOf(name: string): WorktreeKind | null {
  const lower = name.trimStart().toLowerCase();
  return PREFIXES.find((p) => lower.startsWith(p.prefix))?.kind ?? null;
}

/** `name` with its recognized prefix (if any) replaced by `kind.prefix`, or just removed when `kind` is null. */
export function withWorktreeKind(name: string, kind: WorktreeKind | null): string {
  const trimmed = name.trimStart();
  const lower = trimmed.toLowerCase();
  const match = PREFIXES.find((p) => lower.startsWith(p.prefix));
  const rest = match ? trimmed.slice(match.prefix.length) : trimmed;
  return kind ? kind.prefix + rest : rest;
}
