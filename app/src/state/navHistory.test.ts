// Unit tests of the session Back/Forward history: `npm test` in app/ (node --test; navHistory.ts is pure).
import assert from "node:assert/strict";
import { test } from "node:test";
import { NAV_LIMIT, navPush, navTarget, type NavHistory } from "./navHistory.ts";

const same = (a: string, b: string) => a === b;
const all = () => true;
const push = (h: NavHistory<string>, ...ids: string[]) => ids.reduce((acc, id) => navPush(acc, id, same), h);
const empty: NavHistory<string> = { entries: [], index: -1 };

test("back then forward returns to the same sessions", () => {
  const h = push(empty, "a", "b", "c");
  assert.equal(navTarget(h, -1, all), 1);
  const back = { ...h, index: 1 };
  assert.equal(navTarget(back, 1, all), 2);
  assert.equal(navTarget(h, 1, all), -1);
  assert.equal(navTarget({ ...h, index: 0 }, -1, all), -1);
});

test("selecting a new session after going back drops the forward entries", () => {
  const h = push({ ...push(empty, "a", "b", "c"), index: 0 }, "d");
  assert.deepEqual(h, { entries: ["a", "d"], index: 1 });
});

test("reselecting the current session adds no entry", () => {
  const h = push(empty, "a");
  assert.equal(navPush(h, "a", same), h);
});

test("ended sessions are skipped in both directions", () => {
  const h = { ...push(empty, "a", "dead", "c"), index: 2 };
  const usable = (id: string) => id !== "dead";
  assert.equal(navTarget(h, -1, usable), 0);
  assert.equal(navTarget({ ...h, index: 0 }, 1, usable), 2);
});

test("history keeps only the most recent entries", () => {
  const ids = Array.from({ length: NAV_LIMIT + 5 }, (_, i) => `s${i}`);
  const h = push(empty, ...ids);
  assert.equal(h.entries.length, NAV_LIMIT);
  assert.equal(h.entries[0], "s5");
  assert.equal(h.index, NAV_LIMIT - 1);
});
