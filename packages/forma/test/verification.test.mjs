import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLeanBackend } from "@forma-language/forma/node";
import {
  analyzeCoverage, emitLean, emitSmtLib2, synthesizeDecision, verifyWithBackends,
  exploreWorkflowModel, replayWorkflowModel,
} from "@forma-language/forma/verification";
import { checkEffectProgram } from "@forma-language/forma/type";
import { analyzeEffects, allowEffects } from "@forma-language/forma/effect-system";
import { compare, compile, deliveries, orderedEvents, simulate, source } from "../../../examples/lifecycle-replay/index.mjs";

test("the support request survives completion and a late ticket needs resolution", () => {
  const model = compile(source);
  const accepted = new Set();
  const steps = simulate(model, deliveries, accepted);
  assert.equal(steps.length, 9);
  assert.deepEqual(steps.flatMap(s => s.offered.map(p => [s.event, p.kind, p.key])), [
    ["day-passed", "ticket.ensure-open", "case-17"],
    ["ticket-opened", "ticket.resolve", "case-17"],
  ]);
  assert.equal(steps[1].facts["review-gap"], true);
  assert.equal(steps[1].state.ticket, "absent");
  assert.deepEqual(steps[1].proposals, steps[2].proposals);
  assert.deepEqual(steps[3].proposals, {});
  assert.equal(steps.at(-1).state.stage, "active");
  assert.deepEqual(simulate(model, deliveries, accepted).flatMap(s => s.offered), []);
  assert.throws(() => orderedEvents(deliveries.slice(1)), /Missing delivery 1/);
  assert.throws(() => orderedEvents([...deliveries, { sequence: 2, transition: "activate" }]), /Conflicting/);
  assert.throws(() => replayWorkflowModel(model, [{transition:"activate"}]), /guard is false/);
});

test("a one-day edit misses a review on the same replayable trace", () => {
  const { before, after, witness } = compare();
  assert.equal(before.verdict, "holds-in-model");
  assert.equal(before.fixedPointReached, true);
  assert.deepEqual([before.stats.stateCount, before.stats.edgeCount], [27, 48]);
  assert.deepEqual(before.vacuousLaws, []);
  assert.deepEqual(before.unreachableTransitions, []);
  assert.equal(after.verdict, "counterexample");
  assert.deepEqual(witness.events, ["day-passed"]);
  assert.deepEqual(witness.before.state, witness.after.state);
  assert.deepEqual(witness.after.state, after.counterexample.violatingState);
  assert.equal(witness.before.proposals["request-review"].kind, "ticket.ensure-open");
  assert.deepEqual(witness.after.proposals, {});
  assert.equal(witness.after.violatedLaw, "escalation-covered");
  const truncated = exploreWorkflowModel(compile(source), {maxStates: 1});
  assert.equal(truncated.verdict, "inconclusive");
});

test("treating completion as clearance permits premature activation", () => {
  const model = compile(source.replace(
    "(and cleared (= state.days 0)",
    '(and (not= state.screening "pending") (= state.days 0)',
  ));
  const { counterexample } = exploreWorkflowModel(model);
  assert.equal(counterexample.violatedLaw, "activation-requires-clearance");
  const { steps, violatingState } = counterexample;
  assert.equal(violatingState.screening, "awaiting-review");
  assert.equal(steps.at(-1).transition, "activate");
  assert.equal(replayWorkflowModel(model, steps).at(-1).violatedLaw, counterexample.violatedLaw);
  assert.throws(() => replayWorkflowModel(compile(source), steps), /activate.*guard is false/);
});

test("all complete case histories survive duplicate delivery without a second offer", () => {
  const model = compile(source);
  const pending = [[]];
  const states = new Set();
  const edges = new Set();
  let complete = 0;
  while (pending.length) {
    const path = pending.pop();
    const { state, proposals, violatedLaw } = replayWorkflowModel(model, path).at(-1);
    const key = JSON.stringify(state);
    states.add(key);
    assert.equal(violatedLaw, undefined);
    const expected = [];
    if (state.screening !== "cleared" && state.days <= 2 && state.ticket === "absent")
      expected.push("ticket.ensure-open");
    if (state.screening === "cleared" && state.ticket === "open")
      expected.push("ticket.resolve");
    assert.deepEqual(Object.values(proposals).map(p => p.kind), expected);
    const prior = pending.length;
    for (const { name } of model.transitions) {
      const next = [...path, { transition: name }];
      try { replayWorkflowModel(model, next); }
      catch (error) {
        assert.match(error.message, /guard is false/);
        continue;
      }
      // This particular case is acyclic, with at most eight transitions.
      assert.ok(next.length <= 8);
      edges.add(key + "|" + name);
      pending.push(next);
    }
    if (pending.length !== prior) continue;
    complete++;
    const log = path.map((event, i) => ({ ...event, sequence: i + 1 }));
    const accepted = new Set();
    const offers = simulate(model, log, accepted).flatMap(s => s.offered);
    assert.equal(new Set(offers.map(a => a.kind)).size, offers.length);
    const redelivery = simulate(model, [...log, ...log].reverse(), accepted);
    assert.deepEqual(redelivery.flatMap(s => s.offered), []);
  }
  const { stats } = exploreWorkflowModel(model);
  assert.deepEqual([states.size, edges.size, complete], [stats.stateCount, stats.edgeCount, 126]);
});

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
