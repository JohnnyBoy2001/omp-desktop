/**
 * Pure folder/session status aggregation for the left pane (workspace rail tiles and folder headers).
 * Keeps "done" (green, unread and not actively running), "working" (blue, busy), and "needs input" (amber)
 * mutually exclusive per session so counts are consistent across rows, folder headers, and rail tiles.
 */

export type SessionStatusLike = {
  unread?: boolean | null;
  busy?: boolean | null;
  inputRequired?: boolean | null;
  bridge?: {
    busy?: boolean | null;
    input?: readonly unknown[] | null;
  } | null;
};

export type GroupStatusSummary = {
  /** Finished sessions with an unseen response (not busy and not waiting on input). */
  done: number;
  /** Actively working sessions (not waiting on input). */
  working: number;
  /** Sessions currently blocked awaiting user input. */
  needsInput: number;
  /** Total sessions in the group. */
  total: number;
};

export function isSessionNeedsInput(s: SessionStatusLike): boolean {
  return Boolean(s.inputRequired) || (s.bridge?.input?.length ?? 0) > 0;
}

export function isSessionWorking(s: SessionStatusLike): boolean {
  return Boolean(s.bridge?.busy ?? s.busy ?? false);
}

/** True when a session has a finished unread response and is no longer actively running or awaiting input. */
export function isSessionDone(s: SessionStatusLike): boolean {
  return Boolean(s.unread) && !isSessionWorking(s) && !isSessionNeedsInput(s);
}

/** Counts done, working, needs-input, and total sessions for a folder or rail tile. */
export function summarizeGroupStatus(sessions: readonly SessionStatusLike[]): GroupStatusSummary {
  let done = 0;
  let working = 0;
  let needsInput = 0;
  for (const s of sessions) {
    if (isSessionNeedsInput(s)) needsInput += 1;
    else if (isSessionWorking(s)) working += 1;
    else if (s.unread) done += 1;
  }
  return { done, working, needsInput, total: sessions.length };
}

/** Human-readable status summary for tooltips and aria-labels (empty when all sessions are idle). */
export function formatGroupStatusSummary(summary: GroupStatusSummary): string {
  const parts: string[] = [];
  if (summary.done > 0) parts.push(`${summary.done} done`);
  if (summary.working > 0) parts.push(`${summary.working} working`);
  if (summary.needsInput > 0) parts.push(`${summary.needsInput} needs input`);
  return parts.join(" · ");
}
