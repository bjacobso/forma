import { expect, test } from "vitest";
import { analyzeCoverage } from "../src/index.js";

const shipping = `
; The expression (> weight 5) here is documentation.
(define heavy? [weight] (> weight 5))
(prove lightweight :vars {:weight Int} :when (<= weight 5) :holds (not (heavy? weight)))`;

test("only definition expressions change, and the proposed single case closes the observed gap", async () => {
  const options = { thresholds: [10] };
  const report = await analyzeCoverage(shipping, options);
  expect(report.entry).toBe("heavy?");
  expect(report.mutations).toHaveLength(4);
  for (const { edit } of report.mutations) {
    expect(edit.start).toBeGreaterThan(shipping.indexOf("(define"));
    expect(edit.end).toBeLessThan(shipping.indexOf("(prove"));
    expect(shipping.slice(edit.start, edit.end)).toBe(edit.before);
  }
  const [strict, raised] = report.mutations;
  expect(strict).toMatchObject({ status: "detected", laws: [{ name: "lightweight", violation: { weight: 5 } }] });
  expect(raised).toMatchObject({ status: "survived", difference: { input: { weight: 6 }, original: true, changed: false } });
  const revised = await analyzeCoverage(shipping + "\n" + raised!.difference!.suggestedLaw, options);
  expect(revised.mutations[1]?.status).toBe("detected");
  expect(revised.sourceHash).not.toEqual(report.sourceHash);
});

test("a broken baseline stops mutation analysis and a never-reached premise is visible", async () => {
  const broken = await analyzeCoverage(shipping.replace("weight] (>", "weight] (>="));
  expect(broken.laws[0]?.violation).toEqual({ weight: 5 });
  expect(broken.mutations).toEqual([]);
  const vacuous = await analyzeCoverage(shipping.replace("(<= weight 5)", "(and (> weight 5) (< weight 5))"));
  expect(vacuous.laws[0]?.applicable).toBe(0);
});

test("changes with identical sampled behavior are not counted as survivors", async () => {
  const masked = await analyzeCoverage(shipping.replace("[weight] (> weight 5)", "[weight] (and false (> weight 5))"));
  expect(masked.mutations.length).toBeGreaterThan(0);
  expect(masked.mutations.every(m => m.status === "unchanged" && !m.difference)).toBe(true);
});

test("invalid or over-budget policies cannot produce a green report", async () => {
  await expect(analyzeCoverage(shipping + "(")).rejects.toThrow();
  await expect(analyzeCoverage(shipping, { thresholds: [NaN] })).rejects.toThrow(/safe integer/);
  await expect(analyzeCoverage(shipping.replace(":weight Int", ":other Int"))).rejects.toThrow();
  const large = shipping.replace("[weight]", "[weight cost tax]")
    .replace("(heavy? weight)", "(heavy? weight cost tax)")
    .replace(":weight Int", ":weight Int :cost Int :tax Int");
  await expect(analyzeCoverage(large)).rejects.toThrow(/128/);
  await expect(analyzeCoverage("(define f [x] x) (prove p :vars {:x Int} :holds (= (f x) x))")).rejects.toThrow(/Bool/);
});
