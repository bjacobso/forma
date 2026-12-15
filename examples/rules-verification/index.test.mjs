import assert from "node:assert/strict";
import test from "node:test";
import { runRulesVerificationDemo } from "./index.mjs";

test("rules-verification proves both guarantees on the intact Markdown account", async () => {
  const { intactReport } = await runRulesVerificationDemo();

  assert.equal(intactReport.diagnostics.length, 0);
  assert.equal(intactReport.evidence.length, 2);

  const byName = Object.fromEntries(
    intactReport.evidence.map((ev) => [ev.name, ev]),
  );

  for (const name of [
    "high-risk-sites-get-safety-briefing",
    "null-site-without-permit-gets-signoff",
  ]) {
    const ev = byName[name];
    assert.equal(ev.verdict, "proven");
    assert.deepEqual(ev.bounds, []);
    assert.ok(ev.assumptions.length >= 2);
    assert.ok(ev.assumptions.includes("Missing-fact semantics: :mismatch."));
  }
  assert.equal(byName["high-risk-sites-get-safety-briefing"].span.startLine, 28);
  assert.equal(byName["null-site-without-permit-gets-signoff"].span.startLine, 35);
});

test("rules-verification refutes guarantee with exact typed JSON witness and Markdown span after removing one clause", async () => {
  const { mutatedReport } = await runRulesVerificationDemo();

  assert.equal(mutatedReport.diagnostics.length, 0);
  assert.equal(mutatedReport.evidence.length, 2);

  const byName = Object.fromEntries(
    mutatedReport.evidence.map((ev) => [ev.name, ev]),
  );

  assert.equal(byName["high-risk-sites-get-safety-briefing"].verdict, "proven");

  const refuted = byName["null-site-without-permit-gets-signoff"];
  assert.equal(refuted.verdict, "refuted");
  assert.equal(refuted.answer.status, "counterexample");
  assert.equal(refuted.answer.revalidated, true);
  assert.equal(refuted.answer.witness.revalidated, true);

  assert.deepEqual(refuted.answer.witness.assignments, {
    "job.custom_attributes.site_type": null,
    "job.custom_attributes.permit_verified": { $absent: true },
    "job.dispatch_tier": "standard",
  });

  assert.equal(refuted.answer.witness.span.sourceId, "account.md");
  // Removing one line from incomplete-metadata-signoff shifts guarantee 2 from line 35 to line 34.
  assert.equal(refuted.answer.witness.span.startLine, 34);
  assert.equal(refuted.answer.witness.span.startColumn, 1);

  assert.ok(refuted.assumptions.length >= 2);
  assert.ok(refuted.assumptions.includes("Missing-fact semantics: :mismatch."));
});
