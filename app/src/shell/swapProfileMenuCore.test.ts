import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildProfileOptions, nextSubmenuMode } from "./swapProfileMenuCore.ts";

describe("nextSubmenuMode", () => {
  it("opens on hover and closes when pointer leave grace expires", () => {
    let mode = nextSubmenuMode("closed", "triggerEnter");
    assert.equal(mode, "hover");
    mode = nextSubmenuMode(mode, "submenuEnter");
    assert.equal(mode, "hover");
    mode = nextSubmenuMode(mode, "leaveExpired");
    assert.equal(mode, "closed");
  });

  it("pins when clicked from closed or hover and stays open when pointer leaves", () => {
    let mode = nextSubmenuMode("closed", "triggerEnter");
    assert.equal(mode, "hover");
    mode = nextSubmenuMode(mode, "triggerClick");
    assert.equal(mode, "pinned");
    // Leaving the box or hovering another menu item does not close a pinned submenu.
    assert.equal(nextSubmenuMode(mode, "leaveExpired"), "pinned");
    assert.equal(nextSubmenuMode(mode, "otherItemEnter"), "pinned");
    assert.equal(nextSubmenuMode(mode, "triggerEnter"), "pinned");
    // Clicking the trigger again or dismissing closes it.
    assert.equal(nextSubmenuMode(mode, "triggerClick"), "closed");
    assert.equal(nextSubmenuMode(mode, "dismiss"), "closed");
  });

  it("closes a hover-opened submenu when hovering another item", () => {
    const hovered = nextSubmenuMode("closed", "triggerEnter");
    assert.equal(nextSubmenuMode(hovered, "otherItemEnter"), "closed");
  });

  it("pins when opened via keyboard", () => {
    assert.equal(nextSubmenuMode("closed", "triggerKeyboardOpen"), "pinned");
    assert.equal(nextSubmenuMode("hover", "triggerKeyboardOpen"), "pinned");
    assert.equal(nextSubmenuMode("pinned", "triggerKeyboardOpen"), "pinned");
  });
});

describe("buildProfileOptions", () => {
  it("keeps default first, deduplicates, sorts remaining profiles, and marks the current one", () => {
    const options = buildProfileOptions(["work", "default", "personal"], ["work", "alpha"], "work");
    assert.deepEqual(options, [
      { profile: "default", current: false },
      { profile: "alpha", current: false },
      { profile: "personal", current: false },
      { profile: "work", current: true },
    ]);
  });

  it("includes the current profile even when not in listed profiles", () => {
    const options = buildProfileOptions(["default"], [], "custom");
    assert.deepEqual(options, [
      { profile: "default", current: false },
      { profile: "custom", current: true },
    ]);
  });
});
