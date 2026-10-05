/** Previous (non-live) sessions: `history.list` paging + search, and a cache of every record seen by path. */
import { create } from "zustand";
import { host } from "../host";
import type { PreviousSession } from "../host";

export const HISTORY_PAGE = 50;
const SEARCH_DEBOUNCE_MS = 200;

type HistoryState = {
  /** Collapsed on every launch (deliberately not persisted). */
  expanded: boolean;
  query: string;
  items: PreviousSession[];
  total: number;
  loading: boolean;
  error: string | null;
  /** Every record seen (list pages, vanished live sessions), keyed by path. */
  known: Record<string, PreviousSession>;
};

export const useHistory = create<HistoryState>(() => ({
  expanded: false,
  query: "",
  items: [],
  total: 0,
  loading: false,
  error: null,
  known: {},
}));

/** Monotonic token so a slow response for an old query never overwrites a newer one. */
let generation = 0;
let searchTimer: number | undefined;

export function rememberPrevious(...records: PreviousSession[]): void {
  useHistory.setState((s) => {
    const known = { ...s.known };
    for (const record of records) known[record.path] = record;
    return { known };
  });
}

/** Drops a listed session whose journal turned out not to exist (deleted, or omp exited before writing it). */
export function forgetPrevious(path: string): void {
  useHistory.setState((s) => {
    const items = s.items.filter((item) => item.path !== path);
    return items.length === s.items.length ? s : { items, total: Math.max(0, s.total - 1) };
  });
}

async function load(offset: number, limit = HISTORY_PAGE): Promise<void> {
  const token = ++generation;
  const query = useHistory.getState().query.trim();
  useHistory.setState({ loading: true, error: null });
  try {
    const page = await host.call<{ items: PreviousSession[]; total: number }>("history.list", {
      query: query || undefined,
      offset,
      limit,
    });
    if (token !== generation) return;
    rememberPrevious(...page.items);
    useHistory.setState((s) => ({
      items: offset === 0 ? page.items : [...s.items, ...page.items],
      total: page.total,
      loading: false,
    }));
  } catch (err) {
    if (token !== generation) return;
    useHistory.setState({ loading: false, error: err instanceof Error ? err.message : String(err) });
  }
}

export function reloadHistory(): Promise<void> {
  return load(0);
}

/** Re-fetches the loaded range when shown: the host lists only non-live sessions, so resumes and exits move rows. */
export function refreshHistory(): void {
  const { expanded, items } = useHistory.getState();
  if (expanded) void load(0, Math.max(HISTORY_PAGE, items.length));
}

export function loadMoreHistory(): void {
  const { loading, items, total } = useHistory.getState();
  if (!loading && items.length < total) void load(items.length);
}

export function setHistoryExpanded(expanded: boolean): void {
  useHistory.setState({ expanded });
  if (expanded) void load(0);
}

export function setHistoryQuery(query: string): void {
  useHistory.setState({ query });
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => void load(0), SEARCH_DEBOUNCE_MS);
}

export function usePreviousSession(path: string | null | undefined): PreviousSession | undefined {
  return useHistory((s) => (path ? s.known[path] : undefined));
}

/** Newest previous sessions for the New Session dialog's recent folders (independent of the list's search state). */
export async function fetchRecentSessions(limit = 100): Promise<PreviousSession[]> {
  const page = await host.call<{ items: PreviousSession[]; total: number }>("history.list", { offset: 0, limit });
  rememberPrevious(...page.items);
  return page.items;
}
