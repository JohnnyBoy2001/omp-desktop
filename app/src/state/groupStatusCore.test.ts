// Unit tests of folder/session status aggregation: `npm test` in app/ (node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatGroupStatusSummary,
  isSessionDone,
  summarizeGroupStatus,
  type SessionStatusLike,
} from "./groupStatusCore.ts";

test("summarizeGroupStatus separates done, working, needsInput, and idle sessions", () => {
  const sessions: SessionStatusLike[] = [
    { unread: true, busy: false },
    { unread: true, bridge: { busy: false } },
    { busy: true },
    { unread: false, busy: false },
  ];
  assert.deepEqual(summarizeGroupStatus(sessions), {
    done: 2,
    working: 1,
    needsInput: 0,
    total: 4,
  });
});

test("working and needsInput take precedence over unread so a session is never double-counted", () => {
  const busyUnread: SessionStatusLike = { unread: true, bridge: { busy: true } };
  const inputUnread: SessionStatusLike = { unread: true, inputRequired: true };
  const bridgeInputBusy: SessionStatusLike = { unread: true, busy: true, bridge: { busy: true, input: [{}] } };

  assert.equal(isSessionDone(busyUnread), false);
  assert.equal(isSessionDone(inputUnread), false);
  assert.equal(isSessionDone(bridgeInputBusy), false);

  assert.deepEqual(summarizeGroupStatus([busyUnread, inputUnread, bridgeInputBusy]), {
    done: 0,
    working: 1,
    needsInput: 2,
    total: 3,
  });
});

test("summarizeGroupStatus handles empty and idle-only lists", () => {
  assert.deepEqual(summarizeGroupStatus([]), { done: 0, working: 0, needsInput: 0, total: 0 });
  assert.deepEqual(summarizeGroupStatus([{}, { unread: false, busy: false }]), {
    done: 0,
    working: 0,
    needsInput: 0,
    total: 2,
  });
});

test("formatGroupStatusSummary formats active states in order and returns empty for idle", () => {
  assert.equal(formatGroupStatusSummary({ done: 0, working: 0, needsInput: 0, total: 3 }), "");
  assert.equal(formatGroupStatusSummary({ done: 2, working: 1, needsInput: 0, total: 4 }), "2 done · 1 working");
  assert.equal(
    formatGroupStatusSummary({ done: 1, working: 2, needsInput: 1, total: 5 }),
    "1 done · 2 working · 1 needs input",
  );
});
