import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLeanBackend } from "@forma-language/forma/node";
import { analyzeCoverage, defaultVerificationTrustAccount, emitLean, emitSmtLib2, synthesizeDecision, verifyWithBackends, verifyWorkflowSource } from "@forma-language/forma/verification";
import { checkEffectProgram } from "@forma-language/forma/type";
import { analyzeEffects, allowEffects } from "@forma-language/forma/effect-system";

const root = new URL("../../../examples/verified-expenses/", import.meta.url);
const policy = readFileSync(new URL("policy.lisp", root), "utf8");

test("the missing meal comparison can be recovered and inspected through the SDK", async () => {
  const sketch = policy.replace("(> cents 7500)", "(?decision cents)");
  const first = await synthesizeDecision(sketch, [7500, 10000]);
  assert.deepEqual(first.question.input, { cents: 7501, "meal?": true });
  const law = first.question.choices.find(choice => choice.answer).law;
  const next = await synthesizeDecision(sketch + "\n" + law, [7500, 10000]);
  assert.equal(next.status, "unique");
  const winner = next.candidates.find(c => c.status === "survived");
  assert.equal(winner.source, policy + "\n" + law);
  const coverage = await analyzeCoverage(winner.source, { thresholds: [10000] });
  assert.equal(coverage.mutations.find(m => m.edit.before === "7500" && m.edit.after === "10000").status, "detected");
});
const runs = JSON.parse(readFileSync(new URL("evidence.json", root), "utf8"));

test("Reader evidence is bound to current source, semantics, obligations and emitted artifacts", async () => {
  assert.deepEqual(runs.map(r => r.source), [policy, policy.replace("(> cents 7500)", "(>= cents 7500)")]);
  for (const run of runs) {
    const report = await verifyWithBackends(run.source, [{
      name: "fixture", translator: "fixture", assumptions: [],
      async verify(law) {
        const [smt, lean] = run.evidence.filter(row => row.name === law.name);
        assert.equal(emitSmtLib2(law), smt.answer.artifact);
        assert.equal(emitLean(law), lean.answer.artifact);
        return smt.answer.model ? { status: "model", model: smt.answer.model } : { status: "unsupported", reason: "offline" };
      },
    }], { sourceId: "policy.lisp" });
    assert.deepEqual(report.diagnostics, []);
    assert.equal(report.sourceHash, run.sourceHash);
    assert.equal(report.semanticsVersion, run.semanticsVersion);
    assert.equal(report.evidence.length, 2);
    for (const row of report.evidence) {
      const pair = run.evidence.filter(e => e.name === row.name);
      assert.deepEqual(pair.map(e => e.backend), ["z3-cli", "lean"]);
      for (const e of pair) {
        assert.equal(row.obligationHash, e.obligationHash);
        assert.deepEqual(row.span, e.span);
      }
      assert.equal(row.answer.status, pair[0].answer.model ? "counterexample" : "unsupported", row.answer.reason);
    }
  }
});

test("missing Lean or a successful exit with an admitted proof is inconclusive", async t => {
  const dir = mkdtempSync(join(tmpdir(), "forma-lean-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, "lean");
  const run = () => verifyWithBackends(policy, [createLeanBackend({ binary })]);
  assert.equal((await run()).evidence[0].answer.status, "unknown");
  writeFileSync(binary, "#!/bin/sh\nif [ \"$1\" = --stdin ]; then cat >/dev/null; fi\necho \"'formaLaw' depends on axioms: [sorryAx]\"\n", { mode: 0o755 });
  const result = (await run()).evidence[0].answer;
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /sorryAx/);
});

test("public effect analysis runs on the shared checker result", () => {
  const checked = checkEffectProgram("(: answer (Effect Int)) (define answer (succeed 42))");
  const [finding] = analyzeEffects(checked, ["answer"], [allowEffects({ errors: [], requirements: [] })]);
  assert.equal(finding.status, "pass");
});

test("the expense laws miss the $100 change until the reviewed law is added", async () => {
  const proposed = readFileSync(new URL("meal-law.lisp", root), "utf8");
  const scan = text => analyzeCoverage(text, { thresholds: [10000] });
  const find = report => report.mutations.find(m => m.edit.before === "7500" && m.edit.after === "10000");
  const original = await scan(policy);
  assert.equal(find(original).status, "survived");
  assert.deepEqual(find(original).difference.input, { cents: 7501, "meal?": true });
  const reviewed = await scan(policy + proposed);
  assert.equal(find(reviewed).status, "detected");
  assert.deepEqual(find(reviewed).laws[2].violation, { cents: 7501 });
  assert.ok(reviewed.mutations.some(m => m.status === "survived"));
});

test("bounded workflow safety laws verify through the browser-safe verification entry", async () => {
  const report = await verifyWorkflowSource(`
(workflow-model DutyLifecycle
  :assumptions ["Single duty token; single-use consumption enforces at most one terminal transition."]
  (initial {:active true :discharged false :breached false})
  (transition discharge :guard state.active :update (assoc state :active false :discharged true))
  (transition breach :guard state.active :update (assoc state :active false :breached true))
  (law never-both-discharged-and-breached
    :holds (not (and state.discharged state.breached))))
  `, { sourceId: "duty-laws.lisp" });
  assert.equal(report.verdict, "holds-in-model");
  const { producer } = defaultVerificationTrustAccount(report);
  assert.equal(producer, "@forma-language/forma/verification#exploreWorkflowModel");
  assert.ok(report.trustedComponents.some(component => component.startsWith(producer)));
  assert.equal(report.fixedPointReached, true);
  assert.deepEqual(report.vacuousLaws, []);
});
