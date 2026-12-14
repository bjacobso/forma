import { describe, expect, test } from "vitest";
import { evaluate } from "@forma-language/core/engine";
import {
  analyzeCoverage,
  elaborateSymbolicProgram,
  synthesizeDecision,
  type DecisionSearch,
  type LawSample,
} from "../src/index.js";
import { prepareSamples } from "../src/coverage.js";

interface CandidateExpectation {
  readonly expression: string;
  readonly status: "rejected" | "survived";
  readonly laws: readonly LawSample[];
}

interface SamplingGapFixture {
  readonly id: string;
  readonly sourceFile: string;
  readonly thresholds: readonly number[];
  readonly pinnedSampleGrid: readonly Readonly<{ x: number }>[];
  readonly expectedOnPinnedGrid: {
    readonly samples: number;
    readonly status: DecisionSearch["status"];
    readonly survivor: string;
    readonly candidates: readonly CandidateExpectation[];
  };
  readonly counterexample: {
    readonly law: string;
    readonly expression: string;
    readonly input: Readonly<{ x: number }>;
    readonly whenValue: boolean;
    readonly decisionValue: boolean;
    readonly holdsValue: boolean;
  };
  readonly publicResultContract: {
    readonly allowedSearchStatuses: readonly string[];
    readonly allowedCandidateStatuses: readonly string[];
    readonly claimsVerification: boolean;
  };
}

interface NeverReachedFixture {
  readonly id: string;
  readonly sourceFile: string;
  readonly thresholds: readonly number[];
  readonly pinnedSampleGrid: readonly Readonly<{ x: number }>[];
  readonly expectedOnPinnedGrid: {
    readonly samples: number;
    readonly status: DecisionSearch["status"];
    readonly survivor: string;
    readonly candidates: readonly CandidateExpectation[];
  };
  readonly neverReachedLaw: string;
  readonly expectedApplicable: number;
}

const gapSource = `(define f [x] (?decision x))
(prove small :vars {:x Int}
  :when (<= x 5)
  :holds (not (f x)))
(prove special :vars {:x Int}
  :when (or (= x 0) (= (+ x 3) 103))
  :holds (not (f x)))
`;

const gapFixture: SamplingGapFixture = {
  id: "pr243-sampling-gap",
  sourceFile: "sampling-gap.lisp",
  thresholds: [5],
  pinnedSampleGrid: [
    { x: -1 }, { x: 0 }, { x: 1 }, { x: 2 }, { x: 3 }, { x: 4 },
    { x: 5 }, { x: 6 }, { x: 102 }, { x: 103 }, { x: 104 },
  ],
  expectedOnPinnedGrid: {
    samples: 11,
    status: "unique",
    survivor: "(> x 5)",
    candidates: [
      {
        expression: "(> x 5)",
        status: "survived",
        laws: [
          { name: "small", applicable: 7 },
          { name: "special", applicable: 1 },
        ],
      },
      {
        expression: "(>= x 5)",
        status: "rejected",
        laws: [
          { name: "small", applicable: 7, violation: { x: 5 } },
          { name: "special", applicable: 1 },
        ],
      },
    ],
  },
  counterexample: {
    law: "special",
    expression: "(> x 5)",
    input: { x: 100 },
    whenValue: true,
    decisionValue: true,
    holdsValue: false,
  },
  publicResultContract: {
    allowedSearchStatuses: ["inconsistent", "unique", "ambiguous", "indistinguishable"],
    allowedCandidateStatuses: ["rejected", "survived"],
    claimsVerification: false,
  },
};

const neverReachedSource = `(define f [x] (?decision x))
(prove small :vars {:x Int}
  :when (<= x 5)
  :holds (not (f x)))
(prove unreachable :vars {:x Int}
  :when (and (< x 0) (> x 10))
  :holds (f x))
`;

const neverReachedFixture: NeverReachedFixture = {
  id: "never-reached-premise",
  sourceFile: "never-reached.lisp",
  thresholds: [5],
  pinnedSampleGrid: [
    { x: -1 }, { x: 0 }, { x: 1 }, { x: 4 }, { x: 5 }, { x: 6 },
    { x: 9 }, { x: 10 }, { x: 11 },
  ],
  expectedOnPinnedGrid: {
    samples: 9,
    status: "unique",
    survivor: "(> x 5)",
    candidates: [
      {
        expression: "(> x 5)",
        status: "survived",
        laws: [
          { name: "small", applicable: 5 },
          { name: "unreachable", applicable: 0 },
        ],
      },
      {
        expression: "(>= x 5)",
        status: "rejected",
        laws: [
          { name: "small", applicable: 5, violation: { x: 5 } },
          { name: "unreachable", applicable: 0 },
        ],
      },
    ],
  },
  neverReachedLaw: "unreachable",
  expectedApplicable: 0,
};

async function evaluateOnExplicitGrid(
  candidateSource: string,
  grid: readonly Readonly<Record<string, number | boolean>>[],
): Promise<{ readonly samples: number; readonly decisions: readonly boolean[]; readonly laws: readonly LawSample[] }> {
  const elaborated = elaborateSymbolicProgram(candidateSource);
  expect(elaborated.ok).toBe(true);
  const definition = elaborated.moduleExprs[0]!;
  if (
    definition._tag !== "List" ||
    definition.items[1]?._tag !== "Sym" ||
    definition.items[2]?._tag !== "Vector"
  ) {
    throw new Error("Expected a single (define name [params] body) form.");
  }
  const entry = definition.items[1].name;
  const params = definition.items[2].items.map((p) => {
    if (p._tag !== "Sym") throw new Error("Expected symbol parameter.");
    return p.name;
  });
  const laws = elaborated.obligations;
  const slice = (loc: { start: number; end: number }) => candidateSource.slice(loc.start, loc.end);

  const rows = grid
    .map((input) => {
      const args = params.map((p) => String(input[p])).join(" ");
      const clauses = laws.map((law) => {
        const bindings = law.vars.map((v) => `${v.name} ${String(input[v.name])}`).join(" ");
        const when = law.rawWhen ? slice(law.rawWhen.loc) : "true";
        const holds = slice(law.rawHolds!.loc);
        return `(let [${bindings}] (if ${when} ${holds} nil))`;
      });
      return `[(${entry} ${args}) ${clauses.join(" ")}]`;
    })
    .join("\n");

  const program = `(define implies [a b] (or (not a) b))\n${slice(definition.loc)}\n[${rows}]`;
  const run = await evaluate({ source: program, stepLimit: 100_000 });
  expect(run.diagnostics).toEqual([]);
  expect(Array.isArray(run.value)).toBe(true);
  const matrix = run.value as unknown[][];
  expect(matrix).toHaveLength(grid.length);

  const counts: LawSample[] = laws.map((law) => ({ name: law.name, applicable: 0 }));
  const decisions = matrix.map((row, index): boolean => {
    expect(typeof row[0]).toBe("boolean");
    counts.forEach((current, i) => {
      const value = row[i + 1];
      if (value === null) return;
      expect(typeof value).toBe("boolean");
      const violation =
        !value && !current.violation
          ? Object.fromEntries(laws[i]!.vars.map((v) => [v.name, grid[index]![v.name]!]))
          : current.violation;
      counts[i] = {
        name: current.name,
        applicable: current.applicable + 1,
        ...(violation ? { violation } : {}),
      };
    });
    return row[0] as boolean;
  });

  return { samples: grid.length, decisions, laws: counts };
}

describe("Card 1C · PR #243 sampling-gap regression", () => {
  test("synthesizeDecision on the #243 case produces the 11-row grid and sole sampled survivor (> x 5)", async () => {
    const run = await synthesizeDecision(gapSource, gapFixture.thresholds);

    expect(run.samples).toBe(11);
    expect(run.status).toBe("unique");
    expect(run.candidates).toHaveLength(2);

    const survivor = run.candidates.find((c) => c.expression === "(> x 5)")!;
    const rejected = run.candidates.find((c) => c.expression === "(>= x 5)")!;

    expect(survivor.status).toBe("survived");
    expect(survivor.laws).toEqual([
      { name: "small", applicable: 7 },
      { name: "special", applicable: 1 },
    ]);

    expect(rejected.status).toBe("rejected");
    expect(rejected.laws).toEqual([
      { name: "small", applicable: 7, violation: { x: 5 } },
      { name: "special", applicable: 1 },
    ]);

    // Confirm the actual sample grid produced by prepareSamples matches the pinned 11-row fixture.
    const plan = prepareSamples(survivor.source, gapFixture.thresholds, true);
    expect(plan.inputs).toEqual(gapFixture.pinnedSampleGrid);
  });

  test("sole sampled survivor (> x 5) violates law special at x = 100", async () => {
    const run = await synthesizeDecision(gapSource, gapFixture.thresholds);
    const survivor = run.candidates.find((c) => c.status === "survived")!;
    expect(survivor.expression).toBe(gapFixture.counterexample.expression);

    const elaborated = elaborateSymbolicProgram(survivor.source);
    expect(elaborated.ok).toBe(true);
    const definition = elaborated.moduleExprs[0]!;
    const special = elaborated.obligations.find((o) => o.name === gapFixture.counterexample.law)!;
    const defText = survivor.source.slice(definition.loc.start, definition.loc.end);
    const whenText = survivor.source.slice(special.rawWhen!.loc.start, special.rawWhen!.loc.end);
    const holdsText = survivor.source.slice(special.rawHolds!.loc.start, special.rawHolds!.loc.end);

    const x = gapFixture.counterexample.input.x;
    const probe = `${defText}\n(let [x ${x}] [${whenText} (f x) ${holdsText}])`;
    const evalResult = await evaluate({ source: probe, stepLimit: 100_000 });
    expect(evalResult.diagnostics).toEqual([]);
    expect(evalResult.value).toEqual([
      gapFixture.counterexample.whenValue, // (= (+ 100 3) 103) -> true
      gapFixture.counterexample.decisionValue, // (> 100 5) -> true
      gapFixture.counterexample.holdsValue, // (not (> 100 5)) -> false
    ]);
  });

  test("pinned 11-row grid preserves the sampling-gap contrast independently of future sampler changes", async () => {
    const gtSource = gapSource.replace("(?decision x)", "(> x 5)");
    const gteSource = gapSource.replace("(?decision x)", "(>= x 5)");

    const gtPinned = await evaluateOnExplicitGrid(gtSource, gapFixture.pinnedSampleGrid);
    expect(gtPinned.samples).toBe(11);
    expect(gtPinned.laws).toEqual([
      { name: "small", applicable: 7 },
      { name: "special", applicable: 1 },
    ]);

    const gtePinned = await evaluateOnExplicitGrid(gteSource, gapFixture.pinnedSampleGrid);
    expect(gtePinned.samples).toBe(11);
    expect(gtePinned.laws).toEqual([
      { name: "small", applicable: 7, violation: { x: 5 } },
      { name: "special", applicable: 1 },
    ]);

    // Adding the counterexample x = 100 refutes (> x 5) on special and leaves 0 survivors.
    const withCounterexample = [...gapFixture.pinnedSampleGrid, gapFixture.counterexample.input];
    const gtWithCx = await evaluateOnExplicitGrid(gtSource, withCounterexample);
    expect(gtWithCx.samples).toBe(12);
    expect(gtWithCx.laws).toEqual([
      { name: "small", applicable: 7 },
      { name: "special", applicable: 2, violation: { x: 100 } },
    ]);

    const gteWithCx = await evaluateOnExplicitGrid(gteSource, withCounterexample);
    expect(gteWithCx.laws).toEqual([
      { name: "small", applicable: 7, violation: { x: 5 } },
      { name: "special", applicable: 2, violation: { x: 100 } },
    ]);
  });

  test("never-reached premise reports 0 applicable rows on both synthesis and coverage", async () => {
    const run = await synthesizeDecision(neverReachedSource, neverReachedFixture.thresholds);
    expect(run.samples).toBe(neverReachedFixture.expectedOnPinnedGrid.samples);
    expect(run.status).toBe(neverReachedFixture.expectedOnPinnedGrid.status);

    const survivor = run.candidates.find((c) => c.status === "survived")!;
    expect(survivor.expression).toBe(neverReachedFixture.expectedOnPinnedGrid.survivor);

    const plan = prepareSamples(survivor.source, neverReachedFixture.thresholds, true);
    expect(plan.inputs).toEqual(neverReachedFixture.pinnedSampleGrid);

    for (const candidate of run.candidates) {
      const unreachable = candidate.laws.find((l) => l.name === neverReachedFixture.neverReachedLaw);
      expect(unreachable).toEqual({
        name: neverReachedFixture.neverReachedLaw,
        applicable: 0,
      });
    }

    const coverage = await analyzeCoverage(survivor.source, {
      thresholds: neverReachedFixture.thresholds,
    });
    const coverageUnreachable = coverage.laws.find((l) => l.name === neverReachedFixture.neverReachedLaw);
    expect(coverageUnreachable).toEqual({
      name: neverReachedFixture.neverReachedLaw,
      applicable: 0,
    });
  });

  test("old public DecisionSearch result enum and shape remain unchanged with no verification claim", async () => {
    const run = await synthesizeDecision(gapSource, gapFixture.thresholds);

    expect(Object.keys(run).sort()).toEqual(["candidates", "samples", "status"]);
    expect(gapFixture.publicResultContract.allowedSearchStatuses).toContain(run.status);
    expect(gapFixture.publicResultContract.claimsVerification).toBe(false);

    for (const forbidden of ["verified", "proven", "proved", "proof", "evidence", "certificate", "sound"]) {
      expect(forbidden in run).toBe(false);
    }

    for (const candidate of run.candidates) {
      expect(Object.keys(candidate).sort()).toEqual(["expression", "laws", "source", "status"]);
      expect(gapFixture.publicResultContract.allowedCandidateStatuses).toContain(candidate.status);
      for (const law of candidate.laws) {
        const expectedKeys = law.violation ? ["applicable", "name", "violation"] : ["applicable", "name"];
        expect(Object.keys(law).sort()).toEqual(expectedKeys);
      }
    }
  });
});
