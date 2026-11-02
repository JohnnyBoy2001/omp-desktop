import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEW_LIMITS, REVIEW_STORAGE_KEY, ReviewCore, ReviewPersistence, reviewContextKey } from "./reviewCore.ts";
import type { ReviewConfiguration, ReviewRenderState, ReviewStorage } from "./reviewCore.ts";
import type { BranchEntry, BranchReviewToken, ReviewEntry, ReviewIdentity } from "./api.ts";

class MemoryStorage implements ReviewStorage {
  value: string | null = null;
  getItem(key: string): string | null { assert.equal(key, REVIEW_STORAGE_KEY); return this.value; }
  setItem(key: string, value: string): void { assert.equal(key, REVIEW_STORAGE_KEY); this.value = value; }
}
const token = (value: string): ReviewIdentity => ({ kind: "token", token: value });
const file = (path: string, patch: Partial<BranchEntry> = {}): BranchEntry => ({ path, origPath: null, status: "M",
  added: 1, deleted: 1, binary: false, submodule: false, untracked: false, ...patch });
const context = reviewContextKey("c:\\worktree", "feature", "head-a", "origin/main");
const rendered = (path = "a", identity: ReviewIdentity | null = token("one"), patch: Partial<ReviewRenderState> = {}): ReviewRenderState =>
  ({ path, mergeBase: "base-a", reviewEpoch: 0, identity, ready: true, loading: false, error: null, ...patch });
const configuration = (patch: Partial<ReviewConfiguration> = {}): ReviewConfiguration => ({ context, mergeBase: "base-a",
  entries: [file("a"), file("b"), file("c")], selected: ["a"], complete: true, generation: 1, loading: false, error: null, ...patch });

function harness(marks: Record<string, string> = {}, patch: Partial<ReviewConfiguration> = {}) {
  const storage = new MemoryStorage();
  let clock = 0;
  const persistence = new ReviewPersistence(storage, () => ++clock);
  persistence.replace(context, marks);
  const scheduled: (() => void)[] = [];
  const calls: { mergeBase: string; entries: ReviewEntry[]; resolve: (value: BranchReviewToken[]) => void; reject: (error: unknown) => void }[] = [];
  const core = new ReviewCore(persistence, (mergeBase, entries) => new Promise<BranchReviewToken[]>((resolve, reject) => {
    calls.push({ mergeBase, entries, resolve, reject });
  }), (run) => scheduled.push(run));
  let config = configuration(patch);
  core.configure(config);
  return { core, storage, persistence, scheduled, calls,
    configure(change: Partial<ReviewConfiguration>) { config = { ...config, ...change }; core.configure(config); },
    rendered(path = "a", identity: ReviewIdentity | null = token("one"), change: Partial<ReviewRenderState> = {}) {
      return rendered(path, identity, { reviewEpoch: core.snapshot.paths[path]?.epoch ?? 0, ...change });
    },
    start() { const run = scheduled.shift(); assert.ok(run, "a validation batch should be scheduled"); run(); },
    async reply(index: number, identities: ReviewIdentity[] | "same" = "same") {
      const call = calls[index];
      call.resolve(call.entries.map((entry, i) => ({ entry, identity: identities === "same" ? token(marks[entry.path] ?? "one") : identities[i] })));
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

// These are behavioral state-machine tests, not renderer source/wiring assertions.
test("context keys isolate canonical worktree, branch, detached commit and base name, not head/base OID advances", () => {
  assert.equal(reviewContextKey("c:\\repo", "topic", "oid-a", "origin/main"), reviewContextKey("c:\\repo", "topic", "oid-b", "origin/main"));
  const key = reviewContextKey("c:\\repo", "topic", "a", "origin/main");
  assert.notEqual(key, reviewContextKey("c:\\other", "topic", "a", "origin/main"));
  assert.notEqual(key, reviewContextKey("c:\\repo", "other", "a", "origin/main"));
  assert.notEqual(key, reviewContextKey("c:\\repo", "topic", "a", "origin/develop"));
  assert.notEqual(reviewContextKey("c:\\repo", null, "a", "origin/main"), reviewContextKey("c:\\repo", null, "b", "origin/main"));
});

test("all3000 listed marks and retained off-list overflow survive within the byte budget", () => {
  const storage = new MemoryStorage();
  const persistence = new ReviewPersistence(storage);
  const marks = Object.fromEntries(Array.from({ length: 3001 }, (_, index) => [`file-${index}`, `token-${index}`]));
  persistence.replace(context, marks);
  const restored = persistence.enter(context);
  assert.equal(Object.keys(restored).length, REVIEW_LIMITS.marks + 1);
  assert.equal(restored["file-2999"], "token-2999");
  assert.equal(restored["file-3000"], "token-3000");
});

test("the production1MiB budget evicts an older context without imposing a smaller per-context file limit", () => {
  const storage = new MemoryStorage();
  let clock = 0;
  const persistence = new ReviewPersistence(storage, () => ++clock);
  const marks = Object.fromEntries(Array.from({ length: 3000 }, (_, index) => [`file-${index}`, "x".repeat(256)]));
  persistence.replace("old", marks);
  persistence.replace("new", marks);
  const saved = JSON.parse(storage.value!);
  assert.ok(new TextEncoder().encode(storage.value!).byteLength <= REVIEW_LIMITS.bytes);
  assert.equal(saved.contexts.old, undefined);
  assert.equal(Object.keys(saved.contexts.new.marks).length, 3000);
  assert.equal(persistence.notice, "Older review progress was cleared.");
});

test("the3000th listed entry can be marked from its selected FileDiff without hashing the list", () => {
  const entries = Array.from({ length: 3000 }, (_, index) => file(`file-${index}`));
  const h = harness({}, { entries, selected: ["file-2999"] });
  const state = h.rendered("file-2999");
  h.core.acceptSelected(context, state);
  assert.equal(h.core.mark("file-2999", state), true);
  assert.equal(h.core.snapshot.viewed, 1);
  assert.equal(h.scheduled.length, 0);
  assert.equal(JSON.parse(h.storage.value!).contexts[context].marks["file-2999"], "one");
});

test("the default context boundary is exactly20 and least-recently-touched eviction survives restart until dismissal", () => {
  const storage = new MemoryStorage();
  let clock = 0;
  const persistence = new ReviewPersistence(storage, () => ++clock);
  for (let index = 0; index < 20; index++) persistence.replace(`context-${index}`, { a: `token-${index}` });
  assert.equal(persistence.notice, null);
  persistence.enter("context-0");
  persistence.replace("context-20", { a: "twenty" });
  const saved = JSON.parse(storage.value!);
  assert.equal(Object.keys(saved.contexts).length, 20);
  assert.ok(saved.contexts["context-0"]);
  assert.equal(saved.contexts["context-1"], undefined);
  const restarted = new ReviewPersistence(storage);
  assert.equal(restarted.notice, "Older review progress was cleared.");
  restarted.dismissNotice();
  assert.equal(new ReviewPersistence(storage).notice, null);
});

test("serialized persistence observes the byte boundary, including non-ASCII paths, and retains an eviction notice", () => {
  const storage = new MemoryStorage();
  let clock = 0;
  const persistence = new ReviewPersistence(storage, () => ++clock, { contexts: 20, bytes: 420 });
  persistence.replace("old", { ["界".repeat(80)]: "x".repeat(100) });
  persistence.replace("new", { a: "new" });
  const persisted = JSON.parse(storage.value!);
  assert.ok(new TextEncoder().encode(storage.value!).byteLength <= 420);
  assert.equal(persisted.contexts.old, undefined);
  assert.equal(persisted.contexts.new.marks.a, "new");
  assert.equal(new ReviewPersistence(storage).notice, "Older review progress was cleared.");
});

test("byte pressure trims only the written context's retained off-list overflow, never its listed marks", () => {
  const storage = new MemoryStorage();
  let clock = 0;
  const persistence = new ReviewPersistence(storage, () => ++clock, { contexts: 20, bytes: 400 });
  persistence.replace("older", { o: "x".repeat(40) });
  const listed = Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`listed-${index}`, `token-${index}`]));
  const overflow = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`retained-${index}`, "y".repeat(20)]));
  persistence.replace(context, { ...overflow, ...listed }, new Set(Object.keys(overflow)));
  const saved = JSON.parse(storage.value!);
  assert.ok(new TextEncoder().encode(storage.value!).byteLength <= 400);
  assert.equal(saved.contexts.older, undefined, "older contexts are evicted before the written context is trimmed");
  assert.deepEqual(Object.keys(saved.contexts[context].marks).filter((path) => path.startsWith("listed-")).sort(), Object.keys(listed));
  assert.ok(Object.keys(saved.contexts[context].marks).some((path) => path.startsWith("retained-")), "only the excess overflow is dropped");
  assert.ok(Object.keys(saved.contexts[context].marks).length < 12);
  assert.equal(persistence.notice, "Older review progress was cleared.");
});

test("malformed persisted entries cannot become trusted marks and dangerous property names are ordinary paths", () => {
  const storage = new MemoryStorage();
  storage.value = JSON.stringify({ contexts: { [context]: { touched: 1, marks: { a: 42, b: "", c: "valid", ["__proto__"]: "opaque" } } } });
  const persistence = new ReviewPersistence(storage);
  const marks = persistence.enter(context);
  assert.equal(marks.a, undefined);
  assert.equal(marks.b, undefined);
  assert.equal(marks.c, "valid");
  assert.equal(marks["__proto__"], "opaque");
});

test("persistence failures are visible while in-memory progress remains available", () => {
  const persistence = new ReviewPersistence({ getItem: () => null, setItem: () => { throw new Error("quota"); } });
  persistence.replace(context, { a: "one" });
  assert.equal(persistence.notice, "Review progress couldn't be saved locally.");
  assert.equal(persistence.enter(context).a, "one");
});

test("Mark is explicit, collapses without changing selection, reopening retains Viewed, and Unmark reopens", () => {
  const h = harness();
  assert.equal(h.core.mark("a", h.rendered()), false);
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.snapshot.viewed, 0);
  assert.equal(h.core.mark("a", h.rendered()), true);
  assert.equal(h.core.snapshot.paths.a.status, "viewed");
  assert.equal(h.core.snapshot.paths.a.collapsed, true);
  h.core.setCollapsed("a", false);
  assert.equal(h.core.snapshot.paths.a.marked, true);
  assert.equal(h.core.snapshot.viewed, 1);
  h.core.setCollapsed("a", true);
  h.core.unmark("a");
  assert.equal(h.core.snapshot.paths.a.marked, false);
  assert.equal(h.core.snapshot.paths.a.collapsed, false);
  assert.equal(h.core.snapshot.viewed, 0);
  assert.equal(h.core.snapshot.paths.b.status, "unmarked");
});

test("Mark gates require the latest accepted ready token in the current mode, no request, branch refresh, error or checking", () => {
  const h = harness();
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.canMark("a", h.rendered()), true);
  for (const patch of [{ ready: false }, { loading: true }, { error: "failed" }, { path: "b" }, { mergeBase: "old" }, { identity: token("old") }]) {
    assert.equal(h.core.canMark("a", h.rendered("a", token("one"), patch)), false);
  }
  h.core.invalidate(["a"]);
  assert.equal(h.core.canMark("a", h.rendered()), false);
  h.core.acceptSelected(context, h.rendered("a", token("one"), { ready: false }));
  assert.equal(h.core.canMark("a", h.rendered()), false);
  h.core.acceptSelected(context, h.rendered());
  h.configure({ loading: true });
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.canMark("a", h.rendered()), false);
  h.configure({ loading: false, error: "branch error" });
  assert.equal(h.core.mark("a", h.rendered()), false);
});

test("Refresh rejects cached ready, mode, collapse and failure emissions until a genuinely fresh selected fetch is accepted", () => {
  const h = harness({ a: "one" });
  const cached = h.rendered();
  h.core.acceptSelected(context, cached);
  h.core.setCollapsed("a", true);
  h.core.invalidate();
  const freshEpoch = h.core.snapshot.paths.a.epoch;
  assert.notEqual(freshEpoch, cached.reviewEpoch);
  for (const stale of [cached, { ...cached, ready: false }, { ...cached, ready: false, error: "old failure" },
    { ...cached, identity: null, ready: false, loading: true }]) {
    h.core.acceptSelected(context, stale);
    assert.equal(h.core.snapshot.paths.a.status, "checking");
    assert.equal(h.core.snapshot.viewed, 0);
    assert.equal(h.core.mark("a", stale), false);
  }
  h.core.acceptSelected(context, h.rendered("a", null, { ready: false, loading: true }));
  assert.equal(h.core.snapshot.paths.a.epoch, freshEpoch, "loading does not create a refetch loop");
  const fresh = h.rendered();
  h.core.acceptSelected(context, fresh);
  assert.equal(h.core.snapshot.viewed, 1);
  assert.equal(h.core.canMark("a", cached), false, "equal content does not make an old fetch current");
  assert.equal(h.core.canMark("a", fresh), true);
  h.core.setCollapsed("a", false);
  h.core.acceptSelected(context, { ...fresh, ready: false });
  assert.equal(h.core.snapshot.paths.a.epoch, freshEpoch, "mode readiness preserves fetch identity");
  h.core.acceptSelected(context, fresh);
  assert.equal(h.core.snapshot.viewed, 1);
});

test("validation epochs never collide across core instances, context re-entry, path prune/re-add or deactivate/reactivate", () => {
  const first = harness({ a: "one" });
  const cached = first.rendered();
  first.core.acceptSelected(context, cached);
  const second = harness({ a: "one" });
  assert.notEqual(second.core.snapshot.paths.a.epoch, cached.reviewEpoch);
  second.core.acceptSelected(context, cached);
  assert.equal(second.core.snapshot.paths.a.status, "checking");
  second.configure({ context: `${context}-other` });
  second.configure({ context });
  second.core.acceptSelected(context, cached);
  assert.equal(second.core.snapshot.paths.a.status, "checking");
  const beforeRemoval = second.rendered();
  second.configure({ entries: [file("b")], complete: false });
  second.configure({ entries: [file("a"), file("b")], complete: false });
  assert.notEqual(second.core.snapshot.paths.a.epoch, beforeRemoval.reviewEpoch);
  second.core.acceptSelected(context, beforeRemoval);
  assert.equal(second.core.snapshot.paths.a.status, "checking");
  const beforeDeactivate = second.rendered();
  second.core.deactivate();
  second.configure({ generation: 2 });
  assert.notEqual(second.core.snapshot.paths.a.epoch, beforeDeactivate.reviewEpoch);
  second.core.acceptSelected(context, beforeDeactivate);
  assert.equal(second.core.snapshot.paths.a.status, "checking");
  second.core.acceptSelected(context, second.rendered());
  assert.equal(second.core.snapshot.viewed, 1);
});

test("pending active-mode rendering and fetch failures do not count Viewed; failed checks keep the stored mark untrusted", () => {
  const h = harness({ a: "one" });
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.snapshot.viewed, 1);
  h.core.acceptSelected(context, h.rendered("a", token("one"), { ready: false }));
  assert.equal(h.core.snapshot.viewed, 0);
  assert.equal(h.core.snapshot.paths.a.status, "checking");
  h.core.acceptSelected(context, h.rendered());
  h.core.acceptSelected(context, h.rendered("a", null, { ready: false, loading: true }));
  assert.equal(h.core.snapshot.viewed, 0);
  h.core.acceptSelected(context, h.rendered("a", token("one"), { ready: false, error: "locked" }));
  assert.equal(h.core.snapshot.paths.a.status, "verifyError");
  assert.equal(h.core.snapshot.paths.a.marked, true);
  assert.equal(h.core.snapshot.errors, 1);
  assert.equal(JSON.parse(h.storage.value!).contexts[context].marks.a, "one");
  h.core.retry("a");
  assert.equal(h.core.snapshot.paths.a.status, "checking");
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.snapshot.viewed, 1);
});

test("watcher invalidation gates synchronously; changed raw-content identity removes the mark, reopens and does not restore after revert", () => {
  const h = harness({ a: "one" });
  h.core.acceptSelected(context, h.rendered());
  h.core.setCollapsed("a", true);
  h.core.invalidate(["a"]);
  assert.equal(h.core.snapshot.viewed, 0);
  assert.equal(h.core.snapshot.paths.a.status, "checking");
  assert.equal(h.core.canMark("a", h.rendered()), false);
  h.core.acceptSelected(context, h.rendered("a", token("same-size-raw-byte-edit")));
  assert.equal(h.core.snapshot.paths.a.status, "changed");
  assert.equal(h.core.snapshot.paths.a.collapsed, false);
  assert.equal(h.core.snapshot.paths.a.marked, false);
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.snapshot.paths.a.status, "changed");
  assert.equal(h.core.snapshot.viewed, 0);
});

test("hidden code accepts unchanged identity without requiring hidden layout, but a changed token reopens before rendering", () => {
  const h = harness({ a: "one" });
  h.core.acceptSelected(context, h.rendered());
  h.core.setCollapsed("a", true);
  h.core.invalidate(["a"]);
  h.core.acceptSelected(context, h.rendered("a", token("one"), { ready: false }));
  assert.equal(h.core.snapshot.viewed, 1);
  assert.equal(h.core.snapshot.paths.a.collapsed, true);
  assert.equal(h.core.canMark("a", h.rendered("a", token("one"), { ready: false })), false);
  h.core.invalidate(["a"]);
  h.core.acceptSelected(context, h.rendered("a", token("different"), { ready: false }));
  assert.equal(h.core.snapshot.paths.a.status, "changed");
  assert.equal(h.core.snapshot.paths.a.collapsed, false);
  assert.equal(h.core.snapshot.paths.a.marked, false);
});

test("all unsupported identities remain visible and unmarkable; actual unavailability removes a previous mark and expands", () => {
  for (const reason of ["binary", "tooLarge", "symlink", "submodule"] as const) {
    const h = harness({ a: "one" });
    h.core.setCollapsed("a", true);
    h.core.acceptSelected(context, h.rendered("a", { kind: "unavailable", reason }, { ready: false }));
    assert.equal(h.core.snapshot.paths.a.status, "unavailable");
    assert.equal(h.core.snapshot.paths.a.marked, false);
    assert.equal(h.core.snapshot.paths.a.collapsed, false);
    assert.equal(h.core.snapshot.paths.a.changed, true);
    assert.equal(h.core.mark("a", h.rendered("a", { kind: "unavailable", reason })), false);
  }
  const h = harness({ a: "one" }, { entries: [file("a", { submodule: true })] });
  assert.equal(h.core.snapshot.paths.a.identity?.kind, "unavailable");
  assert.equal(h.scheduled.length, 0, "submodule does not need to mount a renderer or run a token check");
});

test("same context keeps matching marks across HEAD/generation and merge-base advances", () => {
  const h = harness({ a: "one" });
  h.core.acceptSelected(context, h.rendered());
  h.configure({ generation: 2, mergeBase: "base-b" });
  assert.equal(h.core.snapshot.paths.a.status, "checking");
  h.core.acceptSelected(context, h.rendered("a", token("one"), { mergeBase: "base-b" }));
  assert.equal(h.core.snapshot.viewed, 1);
});

test("A→B→A context switching restores only that context's marks and rejects old context or merge-base renderer replies", () => {
  const h = harness({ a: "one" });
  const other = reviewContextKey("c:\\worktree", "other", "head-b", "origin/main");
  h.configure({ context: other });
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.snapshot.paths.a.marked, false);
  assert.equal(h.core.canMark("a", h.rendered()), false);
  h.core.acceptSelected(other, h.rendered());
  assert.equal(h.core.mark("a", h.rendered()), true);
  h.configure({ context, mergeBase: "base-b" });
  h.core.acceptSelected(other, h.rendered());
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.snapshot.paths.a.status, "checking");
  h.core.acceptSelected(context, h.rendered("a", token("one"), { mergeBase: "base-b" }));
  assert.equal(h.core.snapshot.viewed, 1);
});

test("missing marks are pruned only by a complete list, not a truncated list", () => {
  const h = harness({ a: "one", missing: "kept" }, { complete: false });
  assert.equal(JSON.parse(h.storage.value!).contexts[context].marks.missing, "kept");
  h.configure({ complete: true });
  assert.equal(JSON.parse(h.storage.value!).contexts[context].marks.missing, undefined);
  assert.equal(JSON.parse(h.storage.value!).contexts[context].marks.a, "one");
});

test("a changing truncated3000-file list preserves both retained off-list marks and newly visible marks after remount", () => {
  const original = Array.from({ length: 3000 }, (_, index) => file(`file-${index}`));
  const marks = Object.fromEntries(original.map(({ path }) => [path, "one"]));
  const h = harness(marks, { entries: original, selected: ["file-0"], complete: false });
  const entries = [...original.slice(1), file("new-visible")];
  h.configure({ entries, selected: ["new-visible"], complete: false, generation: 2 });
  const selected = h.rendered("new-visible", token("new-token"));
  h.core.acceptSelected(context, selected);
  assert.equal(h.core.mark("new-visible", selected), true);
  const saved = JSON.parse(h.storage.value!);
  assert.equal(Object.keys(saved.contexts[context].marks).length, 3001);
  assert.equal(saved.contexts[context].marks["file-0"], "one");
  assert.equal(saved.contexts[context].marks["new-visible"], "new-token");
  h.core.deactivate();
  const scheduled: (() => void)[] = [];
  const restarted = new ReviewCore(new ReviewPersistence(h.storage), async () => {
    throw new Error("This regression uses only the selected FileDiff response");
  }, (run) => scheduled.push(run));
  restarted.configure(configuration({ entries, selected: ["new-visible"], complete: false, generation: 3 }));
  assert.equal(restarted.snapshot.paths["new-visible"].marked, true);
  assert.equal(restarted.snapshot.paths["new-visible"].status, "checking");
  restarted.acceptSelected(context, rendered("new-visible", token("new-token"), {
    reviewEpoch: restarted.snapshot.paths["new-visible"].epoch,
  }));
  assert.equal(restarted.snapshot.paths["new-visible"].status, "viewed");
  assert.equal(JSON.parse(h.storage.value!).contexts[context].marks["file-0"], "one");
  assert.equal(restarted.snapshot.notice, null);
});

test("under byte pressure a newly visible mark on a truncated list survives remount by trimming retained overflow, with notice", () => {
  const storage = new MemoryStorage();
  const overflow = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`retained-${index}`, "y".repeat(20)]));
  const seed = new ReviewPersistence(storage);
  seed.replace(context, { ...overflow, a: "one" });
  seed.dismissNotice(); // Serializes `evictionNotice` as later saves do, so the measured budget is exact.
  const limits = { contexts: 20, bytes: new TextEncoder().encode(storage.value!).byteLength + 5 };
  const noFetch = async (): Promise<BranchReviewToken[]> => { throw new Error("only the selected FileDiff response is used"); };
  const core = new ReviewCore(new ReviewPersistence(storage, Date.now, limits), noFetch, () => undefined);
  core.configure(configuration({ selected: ["b"], complete: false }));
  assert.equal(core.snapshot.notice, null);
  const selected = rendered("b", token("two"), { reviewEpoch: core.snapshot.paths.b.epoch });
  core.acceptSelected(context, selected);
  assert.equal(core.mark("b", selected), true);
  const saved = JSON.parse(storage.value!).contexts[context].marks;
  assert.ok(new TextEncoder().encode(storage.value!).byteLength <= limits.bytes);
  assert.equal(saved.a, "one");
  assert.equal(saved.b, "two");
  assert.ok(Object.keys(saved).filter((path) => path.startsWith("retained-")).length < 6);
  assert.equal(core.snapshot.notice, "Older review progress was cleared.");
  core.deactivate();
  const remounted = new ReviewCore(new ReviewPersistence(storage, Date.now, limits), noFetch, () => undefined);
  remounted.configure(configuration({ selected: ["b"], complete: false, generation: 2 }));
  assert.equal(remounted.snapshot.paths.b.marked, true);
  assert.equal(remounted.snapshot.paths.a.marked, true);
});

test("the queue hashes only triggered marked entries, coalesces bursts, excludes selected FileDiff and never scans all unmarked content", async () => {
  const h = harness({ a: "one", b: "two" }, { entries: Array.from({ length: 3000 }, (_, i) => file(i === 0 ? "a" : i === 1 ? "b" : `unmarked-${i}`)) });
  h.core.invalidate(["b"]);
  h.core.invalidate(["b"]);
  assert.equal(h.scheduled.length, 1);
  h.start();
  assert.deepEqual(h.calls[0].entries.map((entry) => entry.path), ["b"]);
  h.core.acceptSelected(context, h.rendered());
  await h.reply(0);
  assert.equal(h.core.snapshot.viewed, 2);
  assert.equal(h.scheduled.length, 0);
  h.configure({ selected: ["b"] });
  assert.equal(h.scheduled.length, 0, "selection alone does not rehash other marked entries");
});

test("a batch is bounded to200 entries and deferred entries requeue after the one in-flight batch", async () => {
  const entries = Array.from({ length: 205 }, (_, i) => file(`file-${i}`));
  const marks = Object.fromEntries(entries.map(({ path }) => [path, "one"]));
  const h = harness(marks, { entries, selected: [] });
  h.start();
  assert.equal(h.calls[0].entries.length, 200);
  h.calls[0].resolve(h.calls[0].entries.map((entry, i) => ({ entry, identity: i === 0 ? { kind: "deferred" } : token("one") })));
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.scheduled.length, 1);
  h.start();
  assert.equal(h.calls[1].entries.length, 6);
  assert.ok(h.calls[1].entries.some(({ path }) => path === "file-0"));
  await h.reply(1);
  assert.equal(h.core.snapshot.viewed, 205);
});

test("path sequence guards reject an old check after another event, keeping one batch in flight", async () => {
  const h = harness({ b: "one" });
  h.start();
  const old = h.core.ticket("b")!;
  h.core.invalidate(["b"]);
  h.core.invalidate(["b"]);
  assert.equal(h.core.accepts(old), false);
  assert.equal(h.scheduled.length, 0);
  await h.reply(0, [token("changed-but-stale")]);
  assert.equal(h.core.snapshot.paths.b.status, "checking");
  assert.equal(h.core.snapshot.paths.b.marked, true);
  h.start();
  await h.reply(1);
  assert.equal(h.core.snapshot.paths.b.status, "viewed");
});

test("merge-base and context switches discard in-flight token replies and use the latest coalesced request", async () => {
  const h = harness({ b: "one" });
  h.start();
  h.configure({ mergeBase: "base-b", generation: 2 });
  await h.reply(0, [token("stale")]);
  assert.equal(h.core.snapshot.paths.b.status, "checking");
  h.start();
  assert.equal(h.calls[1].mergeBase, "base-b");
  const other = `${context}-other`;
  h.configure({ context: other });
  await h.reply(1, [token("stale-context")]);
  assert.equal(h.core.snapshot.paths.b.marked, false);
  h.configure({ context });
  h.start();
  await h.reply(2);
  assert.equal(h.core.snapshot.paths.b.status, "viewed");
});

test("removed/re-added paths cannot reuse an old sequence ticket, and changed entry metadata causes broad revalidation", async () => {
  const h = harness({ b: "one" }, { complete: false });
  h.start();
  const old = h.core.ticket("b")!;
  h.configure({ entries: [file("a")] });
  h.configure({ entries: [file("a"), file("b", { status: "R", origPath: "before" })] });
  assert.equal(h.core.accepts(old), false);
  await h.reply(0, [token("stale")]);
  h.start();
  assert.equal(h.calls[1].entries[0].origPath, "before");
  await h.reply(1);
  assert.equal(h.core.snapshot.paths.b.status, "viewed");
});

test("refresh errors keep all marks checking and do not trust a late selected renderer event", async () => {
  const h = harness({ a: "one", b: "two" });
  h.start();
  h.core.acceptSelected(context, h.rendered());
  h.configure({ loading: true });
  h.configure({ loading: false, error: "cannot refresh" });
  await h.reply(0);
  h.core.acceptSelected(context, h.rendered());
  assert.equal(h.core.snapshot.viewed, 0);
  assert.equal(h.core.snapshot.checking, 2);
  assert.equal(h.scheduled.length, 0);
  h.configure({ error: null, generation: 2 });
  h.core.acceptSelected(context, h.rendered());
  h.start();
  await h.reply(1);
  assert.equal(h.core.snapshot.viewed, 2);
});

test("a failed batch retains marks as verifyError; Retry revalidates without removing them", async () => {
  const h = harness({ b: "two" });
  h.start();
  h.calls[0].reject(new Error("locked"));
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.core.snapshot.paths.b.status, "verifyError");
  assert.equal(h.core.snapshot.paths.b.marked, true);
  assert.equal(h.core.snapshot.viewed, 0);
  h.core.retry("b");
  h.start();
  await h.reply(1);
  assert.equal(h.core.snapshot.paths.b.status, "viewed");
});

test("omitted or mismatched batch metadata is a verification error, never proof that content disappeared", async () => {
  const h = harness({ b: "two" });
  h.start();
  h.calls[0].resolve([{ entry: { path: "b", origPath: "wrong", status: "M" }, identity: token("two") }]);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.core.snapshot.paths.b.status, "verifyError");
  assert.equal(h.core.snapshot.paths.b.marked, true);
});

test("unmount fences pending replies; remount restores marks as checking instead of reusing readiness", async () => {
  const h = harness({ b: "two" });
  h.start();
  const old = h.core.ticket("b")!;
  h.core.deactivate();
  assert.equal(h.core.accepts(old), false);
  await h.reply(0, [token("stale")]);
  h.configure({ generation: 2 });
  assert.equal(h.core.snapshot.paths.b.status, "checking");
  h.start();
  await h.reply(1);
  assert.equal(h.core.snapshot.viewed, 1);
});
