// Unit tests for notification / `--open-session` activation helpers: `npm test` in app/ (node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ancestorGroupKeysForSession,
  expandGroupsForSession,
  planOpenLiveSession,
  type SessionGroupLike,
} from "./activationCore.ts";

const GROUPS: SessionGroupLike[] = [
  {
    key: "repo-a",
    sessions: [{ instanceId: "a1" }],
    children: [
      { key: "repo-a/wt-1", sessions: [{ instanceId: "a2" }] },
    ],
  },
  {
    key: "repo-b",
    sessions: [{ instanceId: "b1" }],
    children: [],
  },
];

test("planOpenLiveSession selects listed sessions and follows not-yet-listed ones", () => {
  assert.deepEqual(planOpenLiveSession([{ instanceId: "s1" }, { instanceId: "s2" }], "s2"), {
    kind: "select",
    instanceId: "s2",
  });
  assert.deepEqual(planOpenLiveSession([{ instanceId: "s1" }], "s9"), {
    kind: "follow",
    instanceId: "s9",
  });
});

test("ancestorGroupKeysForSession returns root key or root + worktree keys", () => {
  assert.deepEqual(ancestorGroupKeysForSession(GROUPS, "a1"), ["repo-a"]);
  assert.deepEqual(ancestorGroupKeysForSession(GROUPS, "a2"), ["repo-a", "repo-a/wt-1"]);
  assert.deepEqual(ancestorGroupKeysForSession(GROUPS, "missing"), []);
});

test("expandGroupsForSession uncollapses ancestors of a notification-opened session without touching others", () => {
  const collapsed = ["repo-a", "repo-a/wt-1", "repo-b"];
  assert.deepEqual(expandGroupsForSession(collapsed, GROUPS, "a2"), ["repo-b"]);

  const alreadyOpen = ["repo-b"];
  assert.equal(expandGroupsForSession(alreadyOpen, GROUPS, "a2"), alreadyOpen);
});
