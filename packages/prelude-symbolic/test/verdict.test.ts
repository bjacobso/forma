import { expect, it } from "vitest";
import {
  createFiniteDomainSolverAdapter, smtBackend, verifySymbolicProgram, verifyWithBackends,
} from "../src/index.js";

const finiteWindow = (max: number) => createFiniteDomainSolverAdapter({ intBounds: { min: 0, max } });
const outside = "(prove outside :vars {:n Int} :when (= n 2) :holds false)";

it.each([
  "(= (+ (+ 1 9007199254740991) 1) (+ 1 9007199254740991))",
  "(= (- (- -9007199254740991 1) 1) (- -9007199254740991 1))",
  "(= (+ (* 9007199254740991 2) 1) (* 9007199254740991 2))",
])("never proves a rounded arithmetic result: %s", async (law) => {
  const source = `(prove arithmetic :vars {:a Bool} :holds ${law})`;
  const report = await verifyWithBackends(source, [smtBackend(createFiniteDomainSolverAdapter())]);
  expect(report.evidence[0]?.verdict).toBe("unknown");
  expect(report.evidence[0]?.answer).toMatchObject({ status: "unknown", reason: expect.stringMatching(/safe integer/i) });
  expect((await verifySymbolicProgram(source)).ok).toBe(false);
});

it("does not call a premise contradictory when only the window excludes it", async () => {
  const report = await verifyWithBackends(outside, [smtBackend(finiteWindow(1)), smtBackend(finiteWindow(2))]);
  expect(report.evidence[0]?.verdict).toBe("bounded");
  expect(report.evidence[0]?.vacuous).toBeUndefined();
  expect(report.evidence[0]?.contradictoryAssumptions).toBeUndefined();
  expect(report.diagnostics.map(d => d.code)).not.toContain("symbolic/vacuous-guarantee");
  expect(report.evidence[1]).toMatchObject({ verdict: "refuted", answer: { model: { n: 2 } } });
});

it.each([outside, "(solve outside :vars {:n Int} :where (= n 2))"])(
  "keeps bounded absence of a model inconclusive for legacy consumers: %s",
  async source => {
    const report = await verifySymbolicProgram(source, { solver: finiteWindow(1) });
    expect(report.ok).toBe(false);
    expect(report.results[0]).toMatchObject({
      verdict: "unknown", honestVerdict: "bounded", bounds: [{ min: 0, max: 1 }],
    });
  },
);

it("does not label an unchecked model as replayed evidence", async () => {
  const report = await verifySymbolicProgram(outside, { solver: finiteWindow(2), skipRevalidation: true });
  expect(report.results[0]?.revalidated).toBe(false);
  expect(report.results[0]?.witness).toBeUndefined();
  expect(report.results[0]?.honestVerdict).toBe("unknown");
});

it.each(["(", "true false"])("rejects a malformed contributed premise %s", async when => {
  const report = await verifyWithBackends("", [smtBackend(finiteWindow(1))], {
    preludes: [{
      name: "invalid-premise",
      contribute: () => [{ kind: "prove", name: "ignored", vars: "{:n Int}", when, holds: "true" }],
    }],
  });
  expect(report.evidence).toHaveLength(0);
  expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "symbolic/invalid-binding" }));
});

it("can still certify safe arithmetic at both integer boundaries", async () => {
  const source = "(prove exact :vars {:a Bool} :holds (= (- 0 9007199254740991) -9007199254740991))";
  const report = await verifySymbolicProgram(source);
  expect(report.ok).toBe(true);
  expect(report.results[0]).toMatchObject({ verdict: "valid", honestVerdict: "proven" });
});
