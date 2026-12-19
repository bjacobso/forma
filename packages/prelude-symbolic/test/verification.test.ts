import { expect, test, vi } from "vitest";
import {
  createFiniteDomainSolverAdapter, elaborateSymbolicProgram, emitLean, smtBackend, verifyWithBackends,
  type VerificationBackend,
} from "../src/index.js";

const source = "(prove flag-required :vars {:flag Bool} :holds flag)";
const finite = smtBackend(createFiniteDomainSolverAdapter());

test("one law can be checked by independent backends with shared identity and isolated failures", async () => {
  const failed: VerificationBackend = {
    name: "failing", translator: "test", assumptions: [],
    async verify(law) {
      Object.assign(law, { name: "modified", holds: undefined });
      throw new Error("timeout");
    },
  };
  const report = await verifyWithBackends(source, [failed, finite]);
  expect(report.diagnostics).toEqual([]);
  const [first, second] = report.evidence;
  expect(first?.answer).toMatchObject({ status: "unknown", reason: "timeout" });
  expect(second?.name).toBe("flag-required");
  expect(second?.answer).toMatchObject({ status: "counterexample", model: { flag: false }, revalidated: true });
  expect(first?.obligationHash).toEqual(second?.obligationHash);
  const changed = await verifyWithBackends(source.replace(":holds flag", ":holds true"), [finite]);
  expect(changed.sourceHash).not.toEqual(report.sourceHash);
  expect(changed.evidence[0]?.obligationHash).not.toEqual(first?.obligationHash);
  expect(changed.evidence[0]?.answer.status).toBe("unsat");
});

test("malformed programs never send recovered obligations to a backend", async () => {
  const verify = vi.fn(finite.verify);
  for (const invalid of [source + " (", source + " (prove broken :vars {:x Int} :holds (unbound x))"]) {
    const report = await verifyWithBackends(invalid, [{ ...finite, verify }]);
    expect(report.diagnostics.length).toBeGreaterThan(0);
    expect(report.evidence).toEqual([]);
  }
  expect(verify).not.toHaveBeenCalled();
});

test("a third-party model must have the right sort and replay against the authored law", async () => {
  for (const flag of ["false", true, 42]) {
    const report = await verifyWithBackends(source, [{
      ...finite, async verify() { return { status: "model", model: { flag } }; },
    }]);
    expect(report.evidence[0]?.answer.status).toBe("unknown");
  }
  const report = await verifyWithBackends("(solve find :vars {:flag Bool} :where flag)", [finite]);
  expect(report.evidence[0]?.answer).toMatchObject({ status: "witness", model: { flag: true }, revalidated: true });
});

test("Lean uses fresh names and rejects solve queries and unsupported arithmetic", () => {
  const [law, query, nonlinear] = elaborateSymbolicProgram(`
    (prove no-capture :vars {:theorem Int} :holds (= (+ theorem 1) (+ 1 theorem)))
    (solve find :vars {:x Bool} :where x)
    (prove square :vars {:x Int} :holds (>= (* x x) 0))
  `).obligations;
  expect(emitLean(law!)).toContain("theorem formaLaw (v0 : Int)");
  expect(emitLean(law!)).not.toContain("no-capture");
  expect(emitLean(query!)).toBeUndefined();
  expect(emitLean(nonlinear!)).toBeUndefined();
});

test("Lean preserves referenced bindings and handles a projected decision", () => {
  const source = `
    (type Choice {:resume Bool :next Int})
    (: choose (-> Int Int Choice))
    (define choose [n next] {:resume (<= n 1) :next (+ next 1)})
    (prove last :vars {:n Int :next Int} :when (> n 0)
      :holds (= (get (choose n next) :resume) (= n 1)))`;
  const [law] = elaborateSymbolicProgram(source).obligations;
  const lean = emitLean(law!);
  expect(lean).toContain("let v2 := v0; let _ := v1;");
  expect(lean).toContain("first | omega | grind");
  expect(lean).toContain("#print axioms formaLaw");
});

test("generated let names cannot capture an input in either translation", async () => {
  const src = "(prove independent :vars {:x__1 Bool} :holds (let [x true] x__1))";
  const [law] = elaborateSymbolicProgram(src).obligations;
  expect(emitLean(law!)).toContain("let _ := true; v0");
  const report = await verifyWithBackends(src, [finite]);
  expect(report.evidence[0]?.answer).toMatchObject({
    status: "counterexample", model: { x__1: false }, revalidated: true,
  });
});

test.each(["42", "(= x 0)", "(if x true 2)", "(< x 0)", "(= (+ x 1) 0)", "(not 1)"])(
  "ill-sorted predicates cannot reach a backend: %s", async predicate => {
    const report = await verifyWithBackends(`(prove bad :vars {:x Bool} :holds ${predicate})`, [finite]);
    expect(report.diagnostics[0]?.code).toBe("symbolic/unsupported-type");
    expect(report.evidence).toEqual([]);
  },
);

test("inlined finite results resolve without a quantified variable of the result type", async () => {
  const report = await verifyWithBackends(`
    (type PlanState (Union "pending" "done"))
    (type Other (Union "done" "idle"))
    (: done PlanState)
    (define done "done")
    (: decide (-> Bool PlanState))
    (define decide [busy] (if busy "pending" "done"))
    (prove result :vars {:busy Bool :other Other} :holds (= (= (decide busy) done) (not busy)))
    (prove bad :vars {:busy Bool} :holds (= (decide busy) "done"))
  `, [finite]);
  expect(report.diagnostics).toEqual([]);
  expect(report.evidence.map((row) => row.verdict)).toEqual(["proven", "refuted"]);
  expect(report.evidence[1]?.answer).toMatchObject({ model: { busy: true }, revalidated: true });
});

test("replay preserves qualified constructors outside the obligation's enum set", async () => {
  const report = await verifyWithBackends(`
    (type Outcome (Tagged (Denied {:scopes (List String)}) (Allowed {})))
    (: denied Outcome)
    (define denied (Outcome.Denied {:scopes []}))
    denied
    (prove rejected :vars {:flag Bool} :holds flag)
    (solve accepted :vars {:flag Bool} :where flag)
  `, [finite]);
  expect(report.diagnostics).toEqual([]);
  expect(report.evidence.map(row => row.answer)).toMatchObject([
    { status: "counterexample", revalidated: true, model: { flag: false } },
    { status: "witness", revalidated: true, model: { flag: true } },
  ]);
});

test("replay follows transitive law dependencies without running unrelated Effect initializers", async () => {
  const report = await verifyWithBackends(`
    (: unused String)
    (define unused (get-or-else (first ["unused"]) "fallback"))
    (: allowed Bool)
    (define allowed true)
    (: gate (-> Bool Bool))
    (define gate [flag] (and allowed flag))
    (: decide (-> Bool Bool))
    (define decide [flag] (gate flag))
    (prove rejected :vars {:flag Bool} :when (decide flag) :holds (not flag))
    (solve accepted :vars {:flag Bool} :where (decide flag))
  `, [finite]);
  expect(report.diagnostics).toEqual([]);
  expect(report.evidence.map(row => row.answer)).toMatchObject([
    { status: "counterexample", revalidated: true, model: { flag: true } },
    { status: "witness", revalidated: true, model: { flag: true } },
  ]);
});

test("dependency selection still rejects a dishonest model for an indirect call", async () => {
  const report = await verifyWithBackends(`
    (: unused String)
    (define unused (get-or-else (first ["unused"]) "fallback"))
    (define enabled [flag] flag)
    (define denied [flag] (not (enabled flag)))
    (prove always-denied :vars {:flag Bool} :holds (denied flag))
  `, [{
    ...finite, async verify() { return { status: "model", model: { flag: false } }; },
  }]);
  expect(report.diagnostics).toEqual([]);
  expect(report.evidence[0]?.answer).toMatchObject({
    status: "unknown", reason: expect.stringContaining("holds=true"),
  });
});
