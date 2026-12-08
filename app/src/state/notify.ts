/** In-app notifications (action failures, bridge errors). Auto-dismiss after a few seconds. */
import { create } from "zustand";

export type NoticeAction = { label: string; onClick: () => void };

export type Notice = { id: number; kind: "error" | "info"; title: string; message?: string; action?: NoticeAction };

type NoticeState = { notices: Notice[] };

const DISMISS_MS = 6000;
let nextId = 1;

export const useNotices = create<NoticeState>(() => ({ notices: [] }));

export function dismissNotice(id: number): void {
  useNotices.setState((s) => ({ notices: s.notices.filter((n) => n.id !== id) }));
}

export function notify(kind: Notice["kind"], title: string, message?: string, action?: NoticeAction): void {
  const id = nextId++;
  useNotices.setState((s) => ({ notices: [...s.notices.slice(-3), { id, kind, title, message, action }] }));
  setTimeout(() => dismissNotice(id), action ? DISMISS_MS + 4000 : DISMISS_MS);
}

/** Human message for a host/bridge failure; bridge `composer_busy` means the terminal composer holds a draft. */
export function describeError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "composer_busy") return "The terminal has an unsent draft — clear it in the terminal first.";
  if (code === "session_unavailable" || code === "no_bridge") return "The session has no OMP Desktop bridge connected.";
  if (code === "editor_not_active" || code === "editor_unavailable") return "The session's terminal composer is not active.";
  return err instanceof Error ? err.message : String(err);
}
