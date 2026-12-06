import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WALKTHROUGH_STEPS,
  clampStepIndex,
  nextStepIndex,
  prevStepIndex,
  sectionProgress,
  shouldAutoStartWalkthrough,
} from "./walkthroughCore.ts";

describe("walkthroughCore", () => {
  it("orders all steps left → middle → right with unique ids and targets", () => {
    assert.equal(WALKTHROUGH_STEPS.length, 27);

    const seenIds = new Set<string>();
    const sectionOrder = { left: 0, middle: 1, right: 2 } as const;
    let lastRank = -1;

    for (const step of WALKTHROUGH_STEPS) {
      assert.ok(!seenIds.has(step.id), `duplicate step id: ${step.id}`);
      seenIds.add(step.id);
      assert.ok(step.target.length > 0, `empty target for ${step.id}`);
      const rank = sectionOrder[step.section];
      assert.ok(rank >= lastRank, `section order regressed at ${step.id}`);
      lastRank = rank;
    }

    assert.equal(WALKTHROUGH_STEPS[0].section, "left");
    assert.equal(WALKTHROUGH_STEPS[WALKTHROUGH_STEPS.length - 1].section, "right");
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
    assert.equal(clampStepIndex(-5, 27), 0);
    assert.equal(clampStepIndex(99, 27), 26);
    assert.equal(prevStepIndex(0), 0);
    assert.equal(prevStepIndex(4), 3);
    assert.equal(nextStepIndex(0, 27), 1);
    assert.equal(nextStepIndex(26, 27), null);
  });

  it("computes per-section progress accurately", () => {
    const first = sectionProgress(0);
    assert.equal(first.section, "left");
    assert.equal(first.indexInSection, 0);
    assert.equal(first.sectionTotal, 11);

    const middleFirst = sectionProgress(11);
    assert.equal(middleFirst.section, "middle");
    assert.equal(middleFirst.indexInSection, 0);
    assert.equal(middleFirst.sectionTotal, 9);

    const rightLast = sectionProgress(26);
    assert.equal(rightLast.section, "right");
    assert.equal(rightLast.indexInSection, 6);
    assert.equal(rightLast.sectionTotal, 7);
  });
});
