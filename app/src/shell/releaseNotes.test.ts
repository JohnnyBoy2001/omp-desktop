import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReleaseNote, UpdateStatus } from "../host";
import { buildReleaseNotesView, formatVersion, hasAnyLayeredItems } from "./releaseNotes.ts";

function makeStatus(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    state: "current",
    reason: null,
    checkout: null,
    installedCommit: "a".repeat(40),
    installedDirty: false,
    installedVersion: "0.1",
    latestCommit: "a".repeat(40),
    latestVersion: "0.1",
    behind: 0,
    commits: [],
    releases: [],
    hostChanged: false,
    checkedAt: 1,
    ...overrides,
  };
}

const r03: ReleaseNote = {
  version: "0.3",
  date: "2026-12-20",
  commit: "3".repeat(40),
  summary: "Third release",
  features: [{ title: "Feature C" }],
  changes: [{ title: "Change C", detail: "Config key renamed" }],
  fixes: [],
};

const r02: ReleaseNote = {
  version: "0.2",
  date: "2026-12-10",
  commit: "2".repeat(40),
  summary: "Second release",
  features: [{ title: "Feature B" }],
  changes: [],
  fixes: [{ title: "Fix B" }],
};

const r01: ReleaseNote = {
  version: "0.1",
  date: "2026-12-05",
  commit: "1".repeat(40),
  summary: "Initial release",
  features: [{ title: "Feature A" }],
  changes: [],
  fixes: [],
};

describe("releaseNotes view model", () => {
  it("merges all pending versions newer than installed into Features -> Changes -> Fixes", () => {
    const view = buildReleaseNotesView(
      makeStatus({
        state: "available",
        installedVersion: "0.1",
        latestVersion: "0.3",
        releases: [r03, r02, r01],
      }),
    );
    assert.deepEqual(
      view.pending.map((r) => r.version),
      ["0.3", "0.2"],
    );
    assert.equal(view.current?.version, "0.1");
    assert.equal(view.older.length, 0);
    assert.equal(hasAnyLayeredItems(view.pendingLayers), true);
    assert.deepEqual(
      view.pendingLayers.features.map((x) => `${x.version}:${x.item.title}`),
      ["0.3:Feature C", "0.2:Feature B"],
    );
    assert.deepEqual(
      view.pendingLayers.changes.map((x) => `${x.version}:${x.item.title}`),
      ["0.3:Change C"],
    );
    assert.deepEqual(
      view.pendingLayers.fixes.map((x) => `${x.version}:${x.item.title}`),
      ["0.2:Fix B"],
    );
  });

  it("handles unreleased commits when latestVersion matches installedVersion", () => {
    const view = buildReleaseNotesView(
      makeStatus({
        state: "available",
        installedVersion: "0.1",
        latestVersion: "0.1",
        behind: 2,
        releases: [r01],
      }),
    );
    assert.equal(view.pending.length, 0);
    assert.equal(hasAnyLayeredItems(view.pendingLayers), false);
    assert.equal(view.current?.version, "0.1");
  });

  it("shows current release and older history when up to date", () => {
    const view = buildReleaseNotesView(
      makeStatus({
        state: "current",
        installedVersion: "0.2",
        latestVersion: "0.2",
        releases: [r02, r01],
      }),
    );
    assert.equal(view.pending.length, 0);
    assert.equal(view.current?.version, "0.2");
    assert.deepEqual(
      view.older.map((r) => r.version),
      ["0.1"],
    );
  });

  it("formats versions consistently", () => {
    assert.equal(formatVersion("0.1"), "v0.1");
    assert.equal(formatVersion("v0.2"), "v0.2");
    assert.equal(formatVersion(null), "unknown");
  });
});
