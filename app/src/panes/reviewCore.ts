/** Content-aware Branch review state. No browser, React, Git or file-system side effects. */
import type { BranchEntry, BranchReviewToken, ReviewEntry, ReviewIdentity } from "./api";

export const REVIEW_STORAGE_KEY = "omp-desktop:panes:review:v1";
export const REVIEW_LIMITS = { contexts: 20, bytes: 1024 * 1024, marks: 3000, batch: 200 } as const;

/** repoKey must be the canonical worktree root normalized with cwdKey by the caller. */
export function reviewContextKey(repoKey: string, head: string | null, headOid: string | null, baseName: string): string {
  return [repoKey, head ?? `detached:${headOid ?? ""}`, baseName].join("\n");
}

type StoredContext = { touched: number; marks: Record<string, string> };
type StoredReviews = { contexts: Record<string, StoredContext>; evictionNotice?: boolean };
export type ReviewStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };
type PersistenceLimits = { contexts: number; bytes: number };
const dictionary = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

/** Persists opaque tokens and paths only. Eviction notice survives app restarts until dismissed. */
export class ReviewPersistence {
  #data: StoredReviews = { contexts: dictionary() };
  #storage: ReviewStorage;
  #now: () => number;
  #limits: PersistenceLimits;
  #saveError = false;
  #lastTouched = 0;

  constructor(storage: ReviewStorage, now: () => number = Date.now, limits: PersistenceLimits = REVIEW_LIMITS) {
    this.#storage = storage;
    this.#now = now;
    this.#limits = limits;
    try {
      const raw = storage.getItem(REVIEW_STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (object(parsed) && object(parsed.contexts)) {
          this.#data.evictionNotice = parsed.evictionNotice === true;
          for (const [key, value] of Object.entries(parsed.contexts)) {
            if (!object(value) || !object(value.marks) || typeof value.touched !== "number" || !Number.isFinite(value.touched)) continue;
            const marks = dictionary<string>();
            for (const [path, token] of Object.entries(value.marks)) {
              if (path && typeof token === "string" && token.length > 0 && token.length <= 256) marks[path] = token;
            }
            this.#data.contexts[key] = { touched: value.touched, marks };
            this.#lastTouched = Math.max(this.#lastTouched, value.touched);
          }
        }
      }
      this.#bound();
    } catch {
      this.#saveError = true;
    }
  }

  get notice(): string | null {
    if (this.#saveError) return "Review progress couldn't be saved locally.";
    return this.#data.evictionNotice ? "Older review progress was cleared." : null;
  }

  dismissNotice(): void {
    this.#data.evictionNotice = false;
    this.#saveError = false;
    this.#save();
  }

  enter(key: string): Record<string, string> {
    const context = this.#data.contexts[key] ?? { touched: 0, marks: dictionary<string>() };
    context.touched = this.#touch();
    this.#data.contexts[key] = context;
    this.#save(key);
    return Object.assign(dictionary<string>(), context.marks);
  }

  /**
   * A truncated list may retain older off-list marks (`retained`) alongside all newly listed paths.
   * The written context is never count-sliced: older contexts are evicted first, then only its
   * retained overflow, and only as a last resort the whole context — each with the eviction notice.
   */
  replace(key: string, marks: Record<string, string>, retained: ReadonlySet<string> = new Set()): void {
    this.#data.contexts[key] = { touched: this.#touch(), marks: Object.assign(dictionary<string>(), marks) };
    this.#save(key, retained);
  }

  #touch(): number {
    this.#lastTouched = Math.max(this.#now(), this.#lastTouched + 1);
    return this.#lastTouched;
  }

  #bytes(): number {
    return byteLength(JSON.stringify(this.#data));
  }

  #bound(current?: string, retained: ReadonlySet<string> = new Set()): void {
    const oldest = Object.keys(this.#data.contexts).filter((key) => key !== current)
      .sort((a, b) => this.#data.contexts[a].touched - this.#data.contexts[b].touched);
    const limit = this.#limits.contexts - (current === undefined ? 0 : 1);
    let bytes = this.#bytes();
    while (oldest.length && (oldest.length > limit || bytes > this.#limits.bytes)) {
      delete this.#data.contexts[oldest.shift()!];
      this.#data.evictionNotice = true;
      bytes = this.#bytes();
    }
    if (current === undefined || bytes <= this.#limits.bytes) return;
    // Drop only off-list overflow, costed per serialized `"path":"token",` member to stay linear.
    // The notice is set first so its own serialized bytes are part of the measured excess.
    this.#data.evictionNotice = true;
    const marks = this.#data.contexts[current].marks;
    let excess = this.#bytes() - this.#limits.bytes;
    for (const path of retained) {
      if (excess <= 0) break;
      const token = marks[path];
      if (token === undefined) continue;
      excess -= byteLength(JSON.stringify(path)) + byteLength(JSON.stringify(token)) + 2;
      delete marks[path];
    }
    if (this.#bytes() > this.#limits.bytes) delete this.#data.contexts[current];
  }

  #save(current?: string, retained?: ReadonlySet<string>): void {
    this.#bound(current, retained);
    try {
      this.#storage.setItem(REVIEW_STORAGE_KEY, JSON.stringify(this.#data));
      this.#saveError = false;
    } catch {
      this.#saveError = true;
    }
  }
}

// Shared across every core instance: a cached callback can never collide with a later context/remount.
let validationEpoch = 0;

export type ReviewStatus = "unmarked" | "checking" | "viewed" | "changed" | "verifyError" | "unavailable";
export type ReviewPathState = {
  epoch: number;
  status: ReviewStatus;
  marked: boolean;
  identity: ReviewIdentity | null;
  error: string | null;
  changed: boolean;
  collapsed: boolean;
};
export type ReviewSnapshot = {
  context: string | null;
  mergeBase: string | null;
  paths: Readonly<Record<string, ReviewPathState>>;
  viewed: number;
  checking: number;
  errors: number;
  notice: string | null;
  revision: number;
};
export type ReviewConfiguration = {
  context: string;
  mergeBase: string;
  entries: readonly BranchEntry[];
  selected: readonly string[];
  complete: boolean;
  generation: number;
  loading: boolean;
  error: string | null;
};
export type ReviewRenderState = {
  path: string;
  mergeBase: string | null;
  reviewEpoch: number;
  identity: ReviewIdentity | null;
  ready: boolean;
  loading: boolean;
  error: string | null;
};
export type ReviewTicket = { context: string; mergeBase: string; path: string; sequence: number; epoch: number };
type FetchTokens = (mergeBase: string, entries: ReviewEntry[]) => Promise<BranchReviewToken[]>;
type PathRecord = ReviewPathState & { token: string | null; sequence: number; trusted: boolean };

function sameEntry(a: BranchEntry | undefined, b: BranchEntry): boolean {
  return !!a && a.path === b.path && a.origPath === b.origPath && a.status === b.status && a.binary === b.binary &&
    a.submodule === b.submodule && a.untracked === b.untracked && a.added === b.added && a.deleted === b.deleted;
}
function entryMetadata(entry: ReviewEntry): ReviewEntry {
  return { path: entry.path, origPath: entry.origPath, status: entry.status };
}
function message(error: unknown): string {
  return object(error) && "message" in error ? String(error.message) : String(error);
}

/**
 * One coalescing token queue. Selected entries are supplied by their FileDiff renderer, never hashed twice.
 * All accepted replies are fenced by context, merge base, epoch and the path's invalidation sequence.
 */
export class ReviewCore {
  #persistence: ReviewPersistence;
  #fetch: FetchTokens;
  #schedule: (run: () => void) => void;
  #configuration: ReviewConfiguration | null = null;
  #entries = new Map<string, BranchEntry>();
  #records = new Map<string, PathRecord>();
  #marks = dictionary<string>();
  #marksDirty = false;
  #selected = new Set<string>();
  #pending = new Set<string>();
  #inflight = false;
  #scheduled = false;
  #epoch = 0;
  #listeners = new Set<() => void>();
  #snapshot: ReviewSnapshot;

  constructor(persistence: ReviewPersistence, fetchTokens: FetchTokens, schedule: (run: () => void) => void = (run) => queueMicrotask(run)) {
    this.#persistence = persistence;
    this.#fetch = fetchTokens;
    this.#schedule = schedule;
    this.#snapshot = { context: null, mergeBase: null, paths: {}, viewed: 0, checking: 0, errors: 0, notice: persistence.notice, revision: 0 };
  }

  get snapshot(): ReviewSnapshot { return this.#snapshot; }
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  configure(configuration: ReviewConfiguration): void {
    const previous = this.#configuration;
    const contextChanged = previous?.context !== configuration.context;
    const broad = contextChanged || previous?.mergeBase !== configuration.mergeBase || previous?.generation !== configuration.generation ||
      previous?.loading !== configuration.loading || previous?.error !== configuration.error ||
      this.#entries.size !== configuration.entries.length || configuration.entries.some((entry) => !sameEntry(this.#entries.get(entry.path), entry));
    const selectionChanged = configuration.selected.length !== this.#selected.size || configuration.selected.some((path) => !this.#selected.has(path));
    if (!broad && !selectionChanged && previous?.complete === configuration.complete) return;
    const previousSelected = this.#selected;
    if (broad) ++this.#epoch;
    this.#configuration = { ...configuration, selected: [...configuration.selected] };
    this.#selected = new Set(configuration.selected);
    if (contextChanged) {
      this.#records.clear();
      this.#pending.clear();
      this.#marks = this.#persistence.enter(configuration.context);
    }
    this.#entries = new Map(configuration.entries.map((entry) => [entry.path, entry]));
    let persistedChanged = false;
    if (configuration.complete) {
      for (const path of Object.keys(this.#marks)) {
        if (!this.#entries.has(path)) {
          delete this.#marks[path];
          persistedChanged = true;
        }
      }
    }
    for (const path of this.#records.keys()) {
      if (!this.#entries.has(path)) {
        this.#records.delete(path);
        this.#pending.delete(path);
      }
    }
    for (const entry of configuration.entries) {
      let record = this.#records.get(entry.path);
      if (!record) {
        const token = this.#marks[entry.path] ?? null;
        record = { epoch: 0, token, marked: token !== null, sequence: 0, trusted: false, identity: null, error: null,
          status: token ? "checking" : "unmarked", changed: false, collapsed: false };
        this.#records.set(entry.path, record);
      }
      if (broad || (this.#selected.has(entry.path) && !previousSelected.has(entry.path))) this.#invalidate(entry.path);
      else if (record.token && record.status === "checking" && !this.#selected.has(entry.path)) this.#pending.add(entry.path);
      if (entry.submodule || entry.binary) {
        this.#accept(entry.path, { kind: "unavailable", reason: entry.submodule ? "submodule" : "binary" });
      }
    }
    if (persistedChanged) this.#persist();
    this.#publish();
    this.#enqueue();
  }

  /** Unmounted contexts retain persisted marks, not accepted requests or renderer readiness. */
  deactivate(): void {
    ++this.#epoch;
    this.#configuration = null;
    this.#entries.clear();
    this.#records.clear();
    this.#pending.clear();
    this.#selected.clear();
    this.#publish();
  }

  /** Synchronous watcher/Refresh gate: even the already-rendered Viewed button immediately becomes unsafe. */
  invalidate(paths?: readonly string[]): void {
    for (const path of paths ?? this.#entries.keys()) if (this.#records.has(path)) this.#invalidate(path);
    this.#publish();
    this.#enqueue();
  }

  /** Revalidation errors retain the persisted mark but never count it as Viewed. */
  retry(path: string): void { this.invalidate([path]); }

  ticket(path: string): ReviewTicket | null {
    const configuration = this.#configuration;
    const record = this.#records.get(path);
    return configuration && record ? { context: configuration.context, mergeBase: configuration.mergeBase,
      path, sequence: record.sequence, epoch: this.#epoch } : null;
  }

  accepts(ticket: ReviewTicket): boolean {
    const configuration = this.#configuration;
    return !!configuration && ticket.context === configuration.context && ticket.mergeBase === configuration.mergeBase &&
      ticket.epoch === this.#epoch && ticket.sequence === this.#records.get(ticket.path)?.sequence;
  }

  /** The renderer has already fenced its own file fetches; callers additionally fence its mounted context. */
  acceptSelected(context: string, state: ReviewRenderState): void {
    const configuration = this.#configuration;
    if (!configuration || context !== configuration.context || state.mergeBase !== configuration.mergeBase || !this.#selected.has(state.path)) return;
    if (configuration.loading || configuration.error) return;
    const record = this.#records.get(state.path);
    if (!record || state.reviewEpoch !== record.epoch) return;
    // Hidden code must still notice changed bytes before a new model can render. An unchanged
    // already-reviewed hidden snapshot needs identity verification, not another visual review.
    if (!state.loading && !state.error && !state.ready && state.identity?.kind === "token" && record.token &&
      (record.collapsed || record.token !== state.identity.token)) {
      this.#accept(state.path, state.identity);
      this.#publish();
      return;
    }
    if (state.loading || (!state.ready && state.identity?.kind === "token" && !state.error)) {
      if (record.trusted || record.error) {
        this.#suspend(state.path);
        this.#publish();
      }
      return;
    }
    if (state.error) this.#accept(state.path, { kind: "error", message: state.error });
    else if (state.identity && (state.ready || state.identity.kind !== "token")) this.#accept(state.path, state.identity);
    else return;
    this.#publish();
  }

  canMark(path: string, rendered: ReviewRenderState | null): boolean {
    const record = this.#records.get(path);
    const configuration = this.#configuration;
    return !!configuration && !configuration.loading && !configuration.error && !!record && record.trusted && record.status !== "checking" &&
      record.identity?.kind === "token" && !!rendered && rendered.path === path && rendered.mergeBase === configuration.mergeBase &&
      rendered.reviewEpoch === record.epoch &&
      rendered.ready && !rendered.loading && !rendered.error && rendered.identity?.kind === "token" && rendered.identity.token === record.identity.token;
  }

  mark(path: string, rendered: ReviewRenderState | null): boolean {
    if (!this.canMark(path, rendered)) return false;
    const record = this.#records.get(path)!;
    if (record.identity?.kind !== "token") return false;
    record.token = record.identity.token;
    record.marked = true;
    record.changed = false;
    record.status = "viewed";
    record.collapsed = true;
    this.#marks[path] = record.token;
    this.#persist();
    this.#publish();
    return true;
  }

  unmark(path: string): void {
    const record = this.#records.get(path);
    if (!record) return;
    ++record.sequence;
    record.token = null;
    record.marked = false;
    record.changed = false;
    record.collapsed = false;
    record.status = record.identity?.kind === "unavailable" ? "unavailable" : "unmarked";
    delete this.#marks[path];
    this.#pending.delete(path);
    this.#persist();
    this.#publish();
  }

  setCollapsed(path: string, collapsed: boolean): void {
    const record = this.#records.get(path);
    if (!record || record.collapsed === collapsed) return;
    record.collapsed = collapsed;
    this.#publish();
  }

  dismissNotice(): void { this.#persistence.dismissNotice(); this.#publish(); }

  #invalidate(path: string): void {
    const record = this.#records.get(path)!;
    ++record.sequence;
    record.epoch = ++validationEpoch;
    this.#suspend(path);
    if (record.token && !this.#selected.has(path)) this.#pending.add(path);
    else this.#pending.delete(path);
  }

  /** A mode/layout transition does not start a new file validation or change its fetch identity. */
  #suspend(path: string): void {
    const record = this.#records.get(path)!;
    record.trusted = false;
    record.identity = null;
    record.error = null;
    record.status = record.token ? "checking" : record.changed ? "changed" : "unmarked";
  }

  #accept(path: string, identity: ReviewIdentity): void {
    const record = this.#records.get(path);
    if (!record) return;
    record.identity = identity;
    record.error = identity.kind === "error" ? identity.message : null;
    record.trusted = identity.kind === "token";
    this.#pending.delete(path);
    if (identity.kind === "error") {
      record.status = record.token ? "verifyError" : "unmarked";
      return;
    }
    if (record.token && (identity.kind !== "token" || record.token !== identity.token)) {
      record.token = null;
      record.marked = false;
      record.changed = true;
      record.collapsed = false;
      delete this.#marks[path];
      this.#marksDirty = true;
    }
    record.status = identity.kind === "unavailable" ? "unavailable" : record.token ? "viewed" : record.changed ? "changed" : "unmarked";
  }

  /** Off-list marks are retained only under truncation (a complete list prunes them) and trimmed first under byte pressure. */
  #persist(): void {
    if (this.#configuration) {
      const retained = new Set(Object.keys(this.#marks).filter((path) => !this.#entries.has(path)));
      this.#persistence.replace(this.#configuration.context, this.#marks, retained);
    }
    this.#marksDirty = false;
  }

  #publish(): void {
    if (this.#marksDirty) this.#persist();
    const paths = dictionary<ReviewPathState>();
    let viewed = 0, checking = 0, errors = 0;
    for (const [path, record] of this.#records) {
      paths[path] = { epoch: record.epoch, status: record.status, marked: record.marked, identity: record.identity, error: record.error,
        changed: record.changed, collapsed: record.collapsed };
      if (record.status === "viewed" && !this.#configuration?.loading && !this.#configuration?.error) ++viewed;
      if (record.status === "checking") ++checking;
      if (record.status === "verifyError") ++errors;
    }
    this.#snapshot = { context: this.#configuration?.context ?? null, mergeBase: this.#configuration?.mergeBase ?? null,
      paths, viewed, checking, errors, notice: this.#persistence.notice, revision: this.#snapshot.revision + 1 };
    for (const listener of this.#listeners) listener();
  }

  #enqueue(): void {
    if (this.#scheduled || this.#inflight || !this.#pending.size || !this.#configuration || this.#configuration.loading || this.#configuration.error) return;
    this.#scheduled = true;
    this.#schedule(() => { this.#scheduled = false; void this.#flush(); });
  }

  async #flush(): Promise<void> {
    const configuration = this.#configuration;
    if (this.#inflight || !configuration || configuration.loading || configuration.error) return;
    const requests: { ticket: ReviewTicket; entry: ReviewEntry }[] = [];
    for (const path of this.#pending) {
      const entry = this.#entries.get(path);
      const ticket = this.ticket(path);
      this.#pending.delete(path);
      if (entry && ticket && this.#records.get(path)?.token && !this.#selected.has(path)) requests.push({ ticket, entry: entryMetadata(entry) });
      if (requests.length === REVIEW_LIMITS.batch) break;
    }
    if (!requests.length) return;
    this.#inflight = true;
    try {
      const replies = await this.#fetch(configuration.mergeBase, requests.map(({ entry }) => entry));
      for (const request of requests) {
        if (!this.accepts(request.ticket)) continue;
        const reply = replies.find(({ entry }) => entry.path === request.entry.path && entry.origPath === request.entry.origPath && entry.status === request.entry.status);
        if (!reply) this.#accept(request.entry.path, { kind: "error", message: "The review check returned no matching file." });
        else if (reply.identity.kind === "deferred") this.#pending.add(request.entry.path);
        else this.#accept(request.entry.path, reply.identity);
      }
    } catch (error) {
      for (const { ticket, entry } of requests) if (this.accepts(ticket)) this.#accept(entry.path, { kind: "error", message: message(error) });
    } finally {
      this.#inflight = false;
      this.#publish();
      this.#enqueue();
    }
  }
}
