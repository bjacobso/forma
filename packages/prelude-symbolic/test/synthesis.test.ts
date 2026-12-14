import { expect, test } from "vitest";
import { synthesizeDecision } from "../src/index.js";

const source = `; (?decision x) in a comment
(define heavy? [x] (?decision x))
(prove small :vars {:x Int} :when (<= x 5) :holds (not (heavy? x)))`;

test("synthesis asks a separating question and both answers replay as executable laws", async () => {
  const run = await synthesizeDecision(source, [5, 10, 5]);
  expect(run.status).toBe("ambiguous");
  expect(run.candidates).toHaveLength(4);
  expect(run.candidates[1]!.laws[0]!.violation).toEqual({ x: 5 });
  expect(run.question!.input).toEqual({ x: 6 });
  for (const choice of run.question!.choices) {
    const next = await synthesizeDecision(source + "\n" + choice.law, [5, 10]);
    expect(next.candidates.filter(c => c.status === "survived").map(c => c.expression)).toEqual(choice.expressions);
    expect(next.status).toBe(choice.answer ? "unique" : "ambiguous");
    if (!choice.answer) expect(next.question!.input).toEqual({ x: 10 });
  }
});

test("balanced splits, masked changes and exhausted candidates are distinct", async () => {
  const balanced = await synthesizeDecision(source, [6, 10]);
  expect(balanced.question!.choices.map(c => c.expressions.length)).toEqual([2, 2]);
  const masked = source.replace("[x] (?decision x)", "[x] (and false (?decision x))");
  expect((await synthesizeDecision(masked, [5, 10])).status).toBe("indistinguishable");
  expect((await synthesizeDecision(source, [4])).status).toBe("inconsistent");
});

test("reject missing, multiple and ill-typed holes and unbounded searches", async () => {
  for (const limits of [[], [1.5], [1, 2, 3, 4, 5]]) await expect(synthesizeDecision(source, limits)).rejects.toThrow();
  for (const body of ["false", "(or (?decision x) (?decision x))", "(?decision unknown)"]) {
    await expect(synthesizeDecision(source.replace("[x] (?decision x)", "[x] " + body), [5])).rejects.toThrow();
  }
});
