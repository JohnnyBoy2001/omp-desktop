import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WALKTHROUGH_STEPS,
  clampStepIndex,
  computePopoverPosition,
  nextStepIndex,
  prevStepIndex,
  resolveWalkthroughKeyAction,
  sectionProgress,
  shouldAutoStartWalkthrough,
} from "./walkthroughCore.ts";

describe("walkthroughCore", () => {
  it("orders all steps intro → left → middle → right → finish with unique ids and targets", () => {
    const seenIds = new Set<string>();
    const sectionOrder = { intro: 0, left: 1, middle: 2, right: 3, finish: 4 } as const;
    let lastRank = -1;

    for (const step of WALKTHROUGH_STEPS) {
      assert.ok(!seenIds.has(step.id), `duplicate step id: ${step.id}`);
      seenIds.add(step.id);
      assert.ok(step.target.length > 0, `empty target for ${step.id}`);
      const rank = sectionOrder[step.section];
      assert.ok(rank >= lastRank, `section order regressed at ${step.id}`);
      lastRank = rank;
    }

    assert.equal(WALKTHROUGH_STEPS[0].section, "intro");
    assert.equal(WALKTHROUGH_STEPS[0].id, "intro-keyboard-nav");
    assert.equal(WALKTHROUGH_STEPS[WALKTHROUGH_STEPS.length - 1].section, "finish");
    assert.equal(WALKTHROUGH_STEPS[WALKTHROUGH_STEPS.length - 1].id, "finish-login");
  });

  it("auto-starts only on first run when CLI setup is not blocking", () => {
    assert.equal(
      shouldAutoStartWalkthrough({
        completed: false,
        cliSetupBlocking: false,
        alreadyActive: false,
        autoChecked: false,
      }),
      true,
    );
    assert.equal(
      shouldAutoStartWalkthrough({
        completed: true,
        cliSetupBlocking: false,
        alreadyActive: false,
        autoChecked: false,
      }),
      false,
    );
    assert.equal(
      shouldAutoStartWalkthrough({
        completed: false,
        cliSetupBlocking: true,
        alreadyActive: false,
        autoChecked: false,
      }),
      false,
    );
    assert.equal(
      shouldAutoStartWalkthrough({
        completed: false,
        cliSetupBlocking: false,
        alreadyActive: true,
        autoChecked: false,
      }),
      false,
    );
    assert.equal(
      shouldAutoStartWalkthrough({
        completed: false,
        cliSetupBlocking: false,
        alreadyActive: false,
        autoChecked: true,
      }),
      false,
    );
  });

  it("clamps and steps indices safely at boundaries", () => {
    const last = WALKTHROUGH_STEPS.length - 1;
    assert.equal(clampStepIndex(-5), 0);
    assert.equal(clampStepIndex(last + 1), last);
    assert.equal(prevStepIndex(0), 0);
    assert.equal(prevStepIndex(4), 3);
    assert.equal(nextStepIndex(0), 1);
    assert.equal(nextStepIndex(last), null);
  });

  it("computes per-section progress accurately", () => {
    const intro = sectionProgress(0);
    assert.equal(intro.section, "intro");
    assert.equal(intro.indexInSection, 0);
    assert.equal(intro.sectionTotal, 1);

    const feedback = WALKTHROUGH_STEPS.findIndex(step => step.id === "left-feedback");
    assert.equal(WALKTHROUGH_STEPS[feedback - 1]?.id, "left-previous-sessions");
    assert.equal(WALKTHROUGH_STEPS[feedback + 1]?.id, "left-updates");
    assert.equal(sectionProgress(feedback).section, "left");

    const middleStart = WALKTHROUGH_STEPS.findIndex(step => step.section === "middle");
    const leftLast = sectionProgress(middleStart - 1);
    assert.equal(leftLast.section, "left");
    assert.equal(leftLast.indexInSection, leftLast.sectionTotal - 1);
    const middleFirst = sectionProgress(middleStart);
    assert.equal(middleFirst.indexInSection, 0);
    assert.equal(middleFirst.sectionTotal, WALKTHROUGH_STEPS.filter(step => step.section === "middle").length);

    const last = WALKTHROUGH_STEPS.length - 1;
    const rightLast = sectionProgress(last - 1);
    assert.equal(rightLast.section, "right");
    assert.equal(rightLast.indexInSection, rightLast.sectionTotal - 1);

    const finish = sectionProgress(last);
    assert.equal(finish.section, "finish");
    assert.equal(finish.indexInSection, 0);
    assert.equal(finish.sectionTotal, 1);
  });

  it("positions coaching popover next to highlighted targets and centers hero steps", () => {
    const viewport = { width: 1440, height: 900 };
    const popover = { width: 440, height: 300 };

    const centered = computePopoverPosition({
      target: null,
      preferred: "center",
      popover: { width: 520, height: 300 },
      viewport,
    });
    assert.equal(centered.side, "center");
    assert.equal(centered.left, 460);
    assert.equal(centered.top, 318);

    // Left-pane target → popover sits to its right
    const rightOfLeft = computePopoverPosition({
      target: { left: 10, top: 80, width: 310, height: 220 },
      preferred: "right",
      popover,
      viewport,
    });
    assert.equal(rightOfLeft.side, "right");
    assert.equal(rightOfLeft.left, 336);

    // Right-pane target → popover sits to its left
    const leftOfRight = computePopoverPosition({
      target: { left: 940, top: 38, width: 498, height: 850 },
      preferred: "left",
      popover,
      viewport,
    });
    assert.equal(leftOfRight.side, "left");
    assert.equal(leftOfRight.left, 484);

    // Bottom composer target → popover sits above it
    const aboveComposer = computePopoverPosition({
      target: { left: 360, top: 740, width: 540, height: 120 },
      preferred: "top",
      popover,
      viewport,
    });
    assert.equal(aboveComposer.side, "top");
    assert.equal(aboveComposer.top, 424);

    // Preferred right doesn't fit near right edge → flips to left
    const flipped = computePopoverPosition({
      target: { left: 1100, top: 200, width: 300, height: 120 },
      preferred: "right",
      popover,
      viewport,
    });
    assert.equal(flipped.side, "left");
    assert.equal(flipped.left, 644);
  });

  it("never traps ArrowRight, ArrowLeft, or Escape inside demo modal inputs", () => {
    assert.equal(resolveWalkthroughKeyAction("ArrowRight", "INPUT"), "next");
    assert.equal(resolveWalkthroughKeyAction("ArrowLeft", "INPUT"), "prev");
    assert.equal(resolveWalkthroughKeyAction("ArrowRight", "TEXTAREA"), "next");
    assert.equal(resolveWalkthroughKeyAction("ArrowLeft", "TEXTAREA"), "prev");
    assert.equal(resolveWalkthroughKeyAction("Escape", "INPUT"), "exit");
    assert.equal(resolveWalkthroughKeyAction("Enter", "INPUT"), null);
    assert.equal(resolveWalkthroughKeyAction("Enter", "BUTTON"), "next");
  });
});
