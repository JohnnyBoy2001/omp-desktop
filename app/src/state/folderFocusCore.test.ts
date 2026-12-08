// Unit tests of folder focus state, tree filtering, and rail monograms: `npm test` in app/ (node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EMPTY_FOLDER_FOCUS,
  FOLDER_ABBREV_MAX,
  addFolderToFocus,
  collectHiddenFolders,
  filterGroupsByFocus,
  focusSingleFolder,
  folderMonogram,
  normalizeFolderAbbreviation,
  parseFolderFocus,
  removeFolderFromFocus,
  resolveFolderMonogram,
  sanitizeFolderAbbreviations,
  setFolderAbbreviationInMap,
  setFolderFocusActiveState,
  toggleFolderFocusActive,
  toggleFolderInFocus,
  type FocusGroupLike,
} from "./folderFocusCore.ts";

type FakeSession = { id: string; unread?: boolean };
type FakeGroup = FocusGroupLike<FakeSession>;

const mkGroup = (key: string, name: string, sessions: FakeSession[] = [], children: FakeGroup[] = []): FakeGroup => ({
  key,
  name,
  sessions,
  children,
});

test("parseFolderFocus validates, deduplicates, and forces inactive when empty", () => {
  assert.deepEqual(parseFolderFocus(null), EMPTY_FOLDER_FOCUS);
  assert.deepEqual(parseFolderFocus("not-json"), EMPTY_FOLDER_FOCUS);
  assert.deepEqual(parseFolderFocus(JSON.stringify({ active: true, folders: [] })), EMPTY_FOLDER_FOCUS);
  assert.deepEqual(
    parseFolderFocus(JSON.stringify({ active: true, folders: ["a", "b", "a", "", 42] })),
    { active: true, folders: ["a", "b"] },
  );
  assert.deepEqual(
    parseFolderFocus(JSON.stringify({ active: false, folders: ["a"] })),
    { active: false, folders: ["a"] },
  );
});

test("single focus, batch add/remove, and active toggle preserve expected state", () => {
  const s1 = focusSingleFolder("repo-a");
  assert.deepEqual(s1, { active: true, folders: ["repo-a"] });

  const s2 = addFolderToFocus(s1, "repo-b");
  assert.deepEqual(s2, { active: true, folders: ["repo-a", "repo-b"] });
  assert.deepEqual(addFolderToFocus(s2, "repo-b"), s2);

  // Toggle off keeps batch saved; toggling back restores it.
  const paused = toggleFolderFocusActive(s2);
  assert.deepEqual(paused, { active: false, folders: ["repo-a", "repo-b"] });
  assert.deepEqual(toggleFolderFocusActive(paused), { active: true, folders: ["repo-a", "repo-b"] });
  assert.deepEqual(setFolderFocusActiveState(s2, false), paused);
  assert.deepEqual(setFolderFocusActiveState(EMPTY_FOLDER_FOCUS, true), EMPTY_FOLDER_FOCUS);

  // Adding while paused re-activates focus.
  const resumed = addFolderToFocus(paused, "repo-c");
  assert.deepEqual(resumed, { active: true, folders: ["repo-a", "repo-b", "repo-c"] });

  // Removing the last folder resets to empty/inactive.
  const oneLeft = removeFolderFromFocus(s2, "repo-a");
  assert.deepEqual(oneLeft, { active: true, folders: ["repo-b"] });
  assert.deepEqual(removeFolderFromFocus(oneLeft, "repo-b"), EMPTY_FOLDER_FOCUS);

  // Toggle membership flips presence.
  assert.deepEqual(toggleFolderInFocus(s1, "repo-b"), { active: true, folders: ["repo-a", "repo-b"] });
  assert.deepEqual(toggleFolderInFocus(s1, "repo-a"), EMPTY_FOLDER_FOCUS);
});

test("filterGroupsByFocus handles main repos, nested linked worktrees, and inactive mode", () => {
  const wt1 = mkGroup("repo-a-wt1", "feature-1", [{ id: "s2" }]);
  const wt2 = mkGroup("repo-a-wt2", "feature-2", [{ id: "s3" }]);
  const repoA = mkGroup("repo-a", "repo-a", [{ id: "s1" }], [wt1, wt2]);
  const repoB = mkGroup("repo-b", "repo-b", [{ id: "s4" }]);
  const all = [repoA, repoB];

  // Inactive returns original reference.
  assert.equal(filterGroupsByFocus(all, { active: false, folders: ["repo-a"] }), all);

  // Focusing main repo includes its nested worktrees.
  const focusedMain = filterGroupsByFocus(all, { active: true, folders: ["repo-a"] });
  assert.deepEqual(focusedMain.map((g) => g.key), ["repo-a"]);
  assert.deepEqual(focusedMain[0].children.map((c) => c.key), ["repo-a-wt1", "repo-a-wt2"]);

  // Focusing a single linked worktree shows only that worktree.
  const focusedWt = filterGroupsByFocus(all, { active: true, folders: ["repo-a-wt2"] });
  assert.deepEqual(focusedWt.map((g) => g.key), ["repo-a-wt2"]);

  // Batch combining a linked worktree and another repo.
  const batch = filterGroupsByFocus(all, { active: true, folders: ["repo-a-wt1", "repo-b"] });
  assert.deepEqual(batch.map((g) => g.key), ["repo-a-wt1", "repo-b"]);
});

test("collectHiddenFolders reports non-visible folders and skips focused ones", () => {
  const wt1 = mkGroup("repo-a-wt1", "feature-1", [{ id: "s2", unread: true }]);
  const wt2 = mkGroup("repo-a-wt2", "feature-2", [{ id: "s3" }]);
  const repoA = mkGroup("repo-a", "repo-a", [{ id: "s1" }], [wt1, wt2]);
  const repoB = mkGroup("repo-b", "repo-b", [{ id: "s4", unread: true }]);
  const all = [repoA, repoB];

  assert.deepEqual(collectHiddenFolders(all, { active: false, folders: ["repo-a"] }), []);

  // Main repo focused -> only repo-b is hidden.
  const hiddenMain = collectHiddenFolders(all, { active: true, folders: ["repo-a"] });
  assert.deepEqual(hiddenMain.map((h) => h.key), ["repo-b"]);

  // Only wt2 focused -> repo-a's own sessions, wt1, and repo-b are hidden.
  const hiddenWt = collectHiddenFolders(all, { active: true, folders: ["repo-a-wt2"] });
  assert.deepEqual(hiddenWt.map((h) => h.key), ["repo-a", "repo-a-wt1", "repo-b"]);
});

test("folderMonogram derives stable 1-2 char labels for rail tiles", () => {
  assert.equal(folderMonogram("omp-desktop"), "OD");
  assert.equal(folderMonogram("Acme.Platform"), "CO");
  assert.equal(folderMonogram("scripts_toolbox"), "ST");
  assert.equal(folderMonogram("MyProject"), "MP");
  assert.equal(folderMonogram("api"), "AP");
  assert.equal(folderMonogram("x"), "X");
  assert.equal(folderMonogram("   "), "?");
});

test("normalizeFolderAbbreviation trims and caps at 3 Unicode code points", () => {
  assert.equal(FOLDER_ABBREV_MAX, 3);
  assert.equal(normalizeFolderAbbreviation("  CRM  "), "CRM");
  assert.equal(normalizeFolderAbbreviation("omp-desktop"), "omp");
  assert.equal(normalizeFolderAbbreviation("A"), "A");
  assert.equal(normalizeFolderAbbreviation("   "), "");
  // Multi-unit surrogate pairs count as one code point each.
  assert.equal(normalizeFolderAbbreviation("🔥🚀✨🎉"), "🔥🚀✨");
});

test("sanitizeFolderAbbreviations drops invalid/empty entries and normalizes values", () => {
  assert.deepEqual(sanitizeFolderAbbreviations(null), {});
  assert.deepEqual(sanitizeFolderAbbreviations(["CRM"]), {});
  assert.deepEqual(
    sanitizeFolderAbbreviations({
      "c:\\work\\omp-desktop": "  OMP  ",
      "c:\\work\\acme": "ACME123",
      "c:\\work\\blank": "   ",
      "c:\\work\\num": 123,
      "": "NO",
    }),
    {
      "c:\\work\\omp-desktop": "OMP",
      "c:\\work\\acme": "ACM",
    },
  );
});

test("resolveFolderMonogram prefers custom abbreviation and falls back to folderMonogram", () => {
  const custom = { "c:\\work\\omp-desktop": "OMP", "c:\\work\\blank": "  " };
  assert.equal(resolveFolderMonogram("omp-desktop", "c:\\work\\omp-desktop", custom), "OMP");
  assert.equal(resolveFolderMonogram("Acme.Platform", "c:\\work\\acme", custom), "AP");
  assert.equal(resolveFolderMonogram("my-app", "c:\\work\\blank", custom), "MA");
  assert.equal(resolveFolderMonogram("my-app", "c:\\work\\my-app", undefined), "MA");
});

test("setFolderAbbreviationInMap updates, clears, and omits empty maps", () => {
  const added = setFolderAbbreviationInMap(undefined, "c:\\work\\omp", " OMP ");
  assert.deepEqual(added, { "c:\\work\\omp": "OMP" });

  const second = setFolderAbbreviationInMap(added, "c:\\work\\acme", "ACM!");
  assert.deepEqual(second, { "c:\\work\\omp": "OMP", "c:\\work\\acme": "ACM" });

  const clearedOne = setFolderAbbreviationInMap(second, "c:\\work\\omp", "   ");
  assert.deepEqual(clearedOne, { "c:\\work\\acme": "ACM" });

  const clearedAll = setFolderAbbreviationInMap(clearedOne, "c:\\work\\acme", "");
  assert.equal(clearedAll, undefined);
});
