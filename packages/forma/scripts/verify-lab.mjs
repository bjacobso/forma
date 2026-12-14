// Run with z3 and lean on PATH after building @forma-language/forma.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLeanBackend, createZ3CliAdapter } from "@forma-language/forma/node";
import { synthesizeDecision, verifyWithBackends, smtBackend } from "@forma-language/forma/verification";

const policy = readFileSync(new URL("../../../examples/verified-expenses/policy.lisp", import.meta.url), "utf8");
const sketch = policy.replace("(> cents 7500)", "(?decision cents)");
const limits = [7500, 10000];
const run = await synthesizeDecision(sketch, limits);
assert.equal(run.status, "ambiguous");
assert.deepEqual(run.question.input, { cents: 7501, "meal?": true });
console.log("Question", run.question.input);
const backends = [smtBackend(createZ3CliAdapter()), createLeanBackend()];
for (const { answer, law } of run.question.choices) {
  const next = await synthesizeDecision(sketch + "\n" + law, limits);
  assert.equal(next.status, answer ? "unique" : "ambiguous");
  for (const c of next.candidates.filter(c => c.status === "survived")) {
    const { evidence, diagnostics } = await verifyWithBackends(c.source, backends);
    assert.deepEqual(diagnostics, []);
    const statuses = evidence.map(e => e.answer.status);
    console.log(answer, c.expression, statuses);
    assert.deepEqual(statuses, ["unsat", "checked", "unsat", "checked", "unsat", "checked"]);
  }
  if (next.question) console.log("Next question", next.question.input);
}
