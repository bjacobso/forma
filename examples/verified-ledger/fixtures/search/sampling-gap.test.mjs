import assert from "node:assert/strict";
import test from "node:test";
import { runSamplingGapCheck } from "./check-sampling-gap.mjs";

test("Card 1C sampling gap and never-reached premise fixtures pass", async () => {
  const summary = await runSamplingGapCheck();
  assert.equal(summary.ok, true);
  assert.equal(summary.samplingGap.samples, 11);
  assert.equal(summary.samplingGap.smallApplicable, 7);
  assert.equal(summary.samplingGap.specialApplicable, 1);
  assert.equal(summary.samplingGap.survivor, "(> x 5)");
  assert.equal(summary.samplingGap.status, "unique");
  assert.equal(summary.samplingGap.counterexample.whenValue, true);
  assert.equal(summary.samplingGap.counterexample.decisionValue, true);
  assert.equal(summary.samplingGap.counterexample.holdsValue, false);
  assert.equal(summary.samplingGap.survivorsAfterCounterexample, 0);
  assert.equal(summary.neverReached.applicable, 0);
  assert.equal(summary.neverReached.coverageApplicable, 0);
});
