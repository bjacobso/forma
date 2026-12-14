// Check that the sampled gap is real in the symbolic translation, then close it with an authored law.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLeanBackend, createZ3CliAdapter } from "@forma-language/forma/node";
import { analyzeCoverage, verifyWithBackends, smtBackend } from "@forma-language/forma/verification";

const root = new URL("../../../examples/verified-expenses/", import.meta.url);
const policy = readFileSync(new URL("policy.lisp", root), "utf8");
const proposal = readFileSync(new URL("meal-law.lisp", root), "utf8");
const report = await analyzeCoverage(policy, { thresholds: [10000] });
const gap = report.mutations.find(m => m.edit.before === "7500" && m.edit.after === "10000");
assert.equal(gap.status, "survived");
assert.deepEqual(gap.difference.input, { cents: 7501, "meal?": true });
console.log("First sampled disagreement", gap.difference.input);
const { start, end, after } = gap.edit;
const changed = policy.slice(0, start) + after + policy.slice(end);
const backends = [smtBackend(createZ3CliAdapter()), createLeanBackend()];

for (const [name, text, expected] of [
  ["Original", policy, ["unsat", "checked"]],
  ["Higher limit", changed, ["unsat", "checked"]],
  ["Higher limit with new law", changed + proposal, ["counterexample", "unknown"]],
  ["Restored with new law", policy + proposal, ["unsat", "checked"]],
]) {
  const { evidence, diagnostics } = await verifyWithBackends(text, backends);
  assert.deepEqual(diagnostics, []);
  const statuses = evidence.map(e => e.answer.status);
  console.log(name, statuses);
  assert.deepEqual(statuses.slice(0, 4), ["unsat", "checked", "unsat", "checked"]);
  assert.deepEqual(statuses.slice(-2), expected);
  if (text.endsWith(proposal)) assert.equal(evidence.length, 6);
  if (expected[0] === "counterexample") {
    const answer = evidence[4].answer;
    assert.equal(answer.revalidated, true);
    assert.ok(answer.model.cents > 7500 && answer.model.cents <= 10000);
    console.log("Replayed Z3 counterexample", answer.model);
  }
}
