import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { TsLanguageHost } from "../src/ts-host.js";
import { compareRevisions, SemanticCompareError } from "../src/semantic/compare.js";
import {
  SEMANTIC_REPORT_VERSION,
  type SemanticCase,
  type SemanticObservation,
  type SemanticTypedValue,
} from "../src/semantic/contract.js";
import { createSemanticRunner } from "../src/semantic/runner.js";
import {
  expandSafeIntegerNeighborhood,
  extractComparisonBoundaries,
  generateBoundaryCases,
  type SemanticValueDomain,
} from "../src/semantic/generate.js";
import {
  SEMANTIC_DISTINGUISH_STRATEGY,
  distinguishRevisions,
} from "../src/semantic/distinguish.js";
import {
  EXPENSE_CATEGORIES,
  createExpenseCasesWithout,
  loadExpenseGraph,
  type ExpenseRevisionId,
} from "./semantic-fixtures/expense-oracle.js";
import {
  buildCapturedRevision,
  buildFixtureRevision,
  decodeSemanticExpenseObservation,
  type BuiltCapturedRevision,
} from "./semantic-negative/helpers.js";

const EXPENSE_OBSERVATION: SemanticObservation = {
  moduleId: "observe.lisp",
  exportName: "observe-alice-sample",
};

const EXPENSE_ARG_DOMAINS: readonly SemanticValueDomain[] = [
  { kind: "int", min: 0 },
  {
    kind: "finite",
    values: EXPENSE_CATEGORIES.map((category) => ({
      kind: "string" as const,
      value: category,
    })),
  },
];

function formatExpenseCaseId(args: readonly SemanticTypedValue[]): string {
  const amount = args[0]?.kind === "int" ? args[0].value : "?";
  const category = args[1]?.kind === "string" ? args[1].value : "?";
  return `${category}:${amount}`;
}

function buildExpenseRevision(
  revision: ExpenseRevisionId,
  handleId = `expense:${revision}`,
): BuiltCapturedRevision {
  return buildFixtureRevision(handleId, "observe.lisp", loadExpenseGraph(revision), {
    "observe.lisp": [{ specifier: "./policy.lisp", resolvedModuleId: "policy.lisp" }],
  });
}

function registerPair(
  left: BuiltCapturedRevision,
  right: BuiltCapturedRevision,
) {
  const host = new TsLanguageHost();
  const runner = createSemanticRunner(host);
  runner.registerGraph(left.handle, left.graph);
  runner.registerGraph(right.handle, right.graph);
  return runner;
}

describe("Card 4A: Bounded witness search and replay-verified shrinking", () => {
  describe("Withheld 10000 case (Section 1 expense policy, zero mocks)", () => {
    it("fixed-corpus comparison without 10000 reports 0 changes, while distinguishRevisions discovers meals:10000", async () => {
      const candidateA = buildExpenseRevision("candidate-a");
      const candidateB = buildExpenseRevision("candidate-b");
      const runner = registerPair(candidateA, candidateB);

      // 1. Supplied corpus WITHOUT 10000 (28 cases) must honestly report 0 changes.
      const withheldCases: SemanticCase[] = createExpenseCasesWithout(10000).map((c) => ({
        id: c.id,
        args: c.args,
      }));
      expect(withheldCases).toHaveLength(28);
      expect(withheldCases.some((c) => c.id === "meals:10000")).toBe(false);

      const suppliedReport = await compareRevisions(
        {
          left: candidateA.handle,
          right: candidateB.handle,
          observation: EXPENSE_OBSERVATION,
          cases: withheldCases,
        },
        runner,
      );
      expect(suppliedReport.scope).toBe("supplied");
      expect(suppliedReport.status).toBe("complete");
      expect(suppliedReport.total).toBe(28);
      expect(suppliedReport.changed).toBe(0);
      expect(suppliedReport.witnesses).toHaveLength(0);

      // 2. Bounded witness search extracts `10000` from AST comparison operators and discovers `meals:10000`.
      const result = await distinguishRevisions(
        {
          left: candidateA.handle,
          right: candidateB.handle,
          leftGraph: candidateA.graph,
          rightGraph: candidateB.graph,
          observation: EXPENSE_OBSERVATION,
          argDomains: EXPENSE_ARG_DOMAINS,
          suppliedCases: withheldCases,
          formatCaseId: formatExpenseCaseId,
        },
        runner,
      );

      expect(result.version).toBe(SEMANTIC_REPORT_VERSION);
      expect(result.scope).toBe("generated");
      expect(result.status).toBe("complete");
      expect(result.report.scope).toBe("generated");
      expect(result.report.generationOptions?.strategy).toBe(SEMANTIC_DISTINGUISH_STRATEGY);
      expect(result.report.changed).toBe(1);

      // AST extraction prioritized `10000` because its operator differs (`>` vs `>=`).
      const boundary10000 = result.extractedBoundaries.find((b) => b.value === 10000);
      expect(boundary10000).toBeDefined();
      expect(boundary10000?.differsBetweenRevisions).toBe(true);
      expect(boundary10000?.leftOperators).toEqual([">"]);
      expect(boundary10000?.rightOperators).toEqual([">="]);
      expect(result.extractedBoundaries[0]?.value).toBe(10000);

      // Discovered witness is `meals:10000`, and shrinking confirms no smaller valid input differs.
      expect(result.smallestObservedWitness).not.toBeNull();
      const witness = result.smallestObservedWitness!;
      expect(witness.caseId).toBe("meals:10000");
      expect(witness.args).toEqual([
        { kind: "int", value: 10000 },
        { kind: "string", value: "meals" },
      ]);
      expect(witness.shrunk).toBe(false);
      expect(witness.shrinkSteps).toBe(0);
      expect(witness.left.kind).toBe("value");
      expect(witness.right.kind).toBe("value");
      if (witness.left.kind === "value" && witness.right.kind === "value") {
        expect(decodeSemanticExpenseObservation(witness.left.value)).toEqual({
          requiredApprovals: [],
          bobCanApprove: false,
          aliceCanApprove: false,
        });
        expect(decodeSemanticExpenseObservation(witness.right.value)).toEqual({
          requiredApprovals: ["manager"],
          bobCanApprove: true,
          aliceCanApprove: false,
        });
      }

      // Disclaimer explicitly avoids claiming global minimality.
      expect(result.disclaimer.toLowerCase()).toContain("smallest observed witness");
      expect(result.disclaimer.toLowerCase()).toContain("not a claim of global minimality");
    });
  });

  describe("AST literal extraction: renamed threshold, reversed inequality, unrelated literals, overflow", () => {
    it("discovers witness when threshold is renamed via constant binding and arbitrary parameter names", async () => {
      const left = buildCapturedRevision({
        id: "renamed:left",
        entryModuleId: "rules.lisp",
        modules: [
          {
            moduleId: "rules.lisp",
            source: [
              "(define ceiling-units 4200)",
              "(: classify (-> Int String))",
              "(define classify [qty]",
              "  (if (> qty ceiling-units) \"high\" \"low\"))",
              "(export classify)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "renamed:right",
        entryModuleId: "rules.lisp",
        modules: [
          {
            moduleId: "rules.lisp",
            source: [
              "(define cap-units 4200)",
              "(: classify (-> Int String))",
              "(define classify [qty]",
              "  (let [local-limit cap-units]",
              "    (if (>= qty local-limit) \"high\" \"low\")))",
              "(export classify)",
            ].join("\n"),
          },
        ],
      });

      const runner = registerPair(left, right);
      const result = await distinguishRevisions(
        {
          left: left.handle,
          right: right.handle,
          leftGraph: left.graph,
          rightGraph: right.graph,
          observation: { moduleId: "rules.lisp", exportName: "classify" },
          argDomains: [{ kind: "int", min: 0 }],
        },
        runner,
      );

      expect(result.status).toBe("complete");
      expect(result.extractedBoundaries.map((b) => b.value)).toEqual([4200]);
      expect(result.extractedBoundaries[0]?.viaBindings).toEqual([
        "ceiling-units",
        "local-limit",
      ]);
      expect(result.smallestObservedWitness?.args).toEqual([{ kind: "int", value: 4200 }]);
      expect(result.smallestObservedWitness?.left).toEqual({
        kind: "value",
        value: { kind: "string", value: "low" },
      });
      expect(result.smallestObservedWitness?.right).toEqual({
        kind: "value",
        value: { kind: "string", value: "high" },
      });
    });

    it("discovers witness for reversed inequalities where the integer literal is on the left-hand side", async () => {
      const left = buildCapturedRevision({
        id: "rev:left",
        entryModuleId: "rev.lisp",
        modules: [
          {
            moduleId: "rev.lisp",
            source: [
              "(: over-limit? (-> Int Bool))",
              "(define over-limit? [x] (< 5000 x))",
              "(export over-limit?)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "rev:right",
        entryModuleId: "rev.lisp",
        modules: [
          {
            moduleId: "rev.lisp",
            source: [
              "(: over-limit? (-> Int Bool))",
              "(define over-limit? [x] (<= 5000 x))",
              "(export over-limit?)",
            ].join("\n"),
          },
        ],
      });

      const runner = registerPair(left, right);
      const result = await distinguishRevisions(
        {
          left: left.handle,
          right: right.handle,
          leftGraph: left.graph,
          rightGraph: right.graph,
          observation: { moduleId: "rev.lisp", exportName: "over-limit?" },
          argDomains: [{ kind: "int", min: 0 }],
        },
        runner,
      );

      expect(result.status).toBe("complete");
      expect(result.extractedBoundaries.map((b) => b.value)).toEqual([5000]);
      expect(result.smallestObservedWitness?.args).toEqual([{ kind: "int", value: 5000 }]);
      expect(result.smallestObservedWitness?.left).toEqual({
        kind: "value",
        value: { kind: "bool", value: false },
      });
      expect(result.smallestObservedWitness?.right).toEqual({
        kind: "value",
        value: { kind: "bool", value: true },
      });
    });

    it("ignores unrelated integer literals outside comparison operators", () => {
      const left = buildCapturedRevision({
        id: "unrel:left",
        entryModuleId: "mod.lisp",
        modules: [
          {
            moduleId: "mod.lisp",
            source: [
              "(define unrelated-const 77777)",
              "(define meta {:date 20768 :code 99999})",
              "(: check (-> Int Int))",
              "(define check [x]",
              "  (if (> x 500) (+ x 42) (+ x 13)))",
              "(export check)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "unrel:right",
        entryModuleId: "mod.lisp",
        modules: [
          {
            moduleId: "mod.lisp",
            source: [
              "(define unrelated-const 88888)",
              "(define meta {:date 20768 :code 99999})",
              "(: check (-> Int Int))",
              "(define check [x]",
              "  (if (>= x 500) (+ x 42) (+ x 13)))",
              "(export check)",
            ].join("\n"),
          },
        ],
      });

      const extracted = extractComparisonBoundaries(left.graph, right.graph);
      expect(extracted.values).toEqual([500]);
      expect(extracted.values).not.toContain(77777);
      expect(extracted.values).not.toContain(88888);
      expect(extracted.values).not.toContain(20768);
      expect(extracted.values).not.toContain(99999);
      expect(extracted.values).not.toContain(42);
      expect(extracted.values).not.toContain(13);
    });

    it("expands n - 1, n, n + 1 safely without integer overflow at MAX_SAFE_INTEGER and MIN_SAFE_INTEGER", () => {
      const nearMax = expandSafeIntegerNeighborhood(Number.MAX_SAFE_INTEGER);
      expect(nearMax).toEqual([Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]);
      expect(nearMax.every((n) => Number.isSafeInteger(n))).toBe(true);

      const nearMin = expandSafeIntegerNeighborhood(Number.MIN_SAFE_INTEGER);
      expect(nearMin).toEqual([Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER + 1]);
      expect(nearMin.every((n) => Number.isSafeInteger(n))).toBe(true);

      // Respects explicit min/max domain bounds to preserve input validity
      expect(expandSafeIntegerNeighborhood(0, { min: 0 })).toEqual([0, 1]);
      expect(expandSafeIntegerNeighborhood(10, { max: 10 })).toEqual([9, 10]);
      expect(expandSafeIntegerNeighborhood(Number.NaN)).toEqual([]);
      expect(expandSafeIntegerNeighborhood(Number.POSITIVE_INFINITY)).toEqual([]);
    });
  });

  describe("Replay-verified witness shrinking", () => {
    it("shrinks a large distinguishing witness down to the smallest replay-confirmed value while respecting domain bounds", async () => {
      const left = buildCapturedRevision({
        id: "shrink:left",
        entryModuleId: "band.lisp",
        modules: [
          {
            moduleId: "band.lisp",
            source: [
              "(: in-band? (-> Int Bool))",
              "(define in-band? [x] (> x 50))",
              "(export in-band?)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "shrink:right",
        entryModuleId: "band.lisp",
        modules: [
          {
            moduleId: "band.lisp",
            source: [
              "(: in-band? (-> Int Bool))",
              "(define in-band? [x] (> x 100))",
              "(export in-band?)",
            ].join("\n"),
          },
        ],
      });

      const runner = registerPair(left, right);

      // Seed ONLY 80 (in the differing interval (50, 100]) with boundary extraction disabled
      // so the initial witness is 80 and shrinking must converge to 51 via replay.
      const shrunk = await distinguishRevisions(
        {
          left: left.handle,
          right: right.handle,
          leftGraph: left.graph,
          rightGraph: right.graph,
          observation: { moduleId: "band.lisp", exportName: "in-band?" },
          argDomains: [
            { kind: "int", min: 0, seeds: [80], useExtractedBoundaries: false },
          ],
          shrink: true,
        },
        runner,
      );

      expect(shrunk.status).toBe("complete");
      expect(shrunk.smallestObservedWitness).not.toBeNull();
      expect(shrunk.smallestObservedWitness?.originalCaseId).toBe("gen:80");
      expect(shrunk.smallestObservedWitness?.shrunk).toBe(true);
      expect(shrunk.smallestObservedWitness?.shrinkSteps).toBeGreaterThan(0);
      expect(shrunk.smallestObservedWitness?.args).toEqual([{ kind: "int", value: 51 }]);

      // Respects domain `min: 60` strictly: never shrinks below 60 even though 51 also differs.
      const boundedShrink = await distinguishRevisions(
        {
          left: left.handle,
          right: right.handle,
          leftGraph: left.graph,
          rightGraph: right.graph,
          observation: { moduleId: "band.lisp", exportName: "in-band?" },
          argDomains: [
            { kind: "int", min: 60, seeds: [80], useExtractedBoundaries: false },
          ],
          shrink: true,
        },
        runner,
      );

      expect(boundedShrink.smallestObservedWitness?.shrunk).toBe(true);
      expect(boundedShrink.smallestObservedWitness?.args).toEqual([{ kind: "int", value: 60 }]);

      // With `shrink: false`, preserves the initial witness unchanged.
      const unshrunk = await distinguishRevisions(
        {
          left: left.handle,
          right: right.handle,
          leftGraph: left.graph,
          rightGraph: right.graph,
          observation: { moduleId: "band.lisp", exportName: "in-band?" },
          argDomains: [
            { kind: "int", min: 0, seeds: [80], useExtractedBoundaries: false },
          ],
          shrink: false,
        },
        runner,
      );

      expect(unshrunk.smallestObservedWitness?.shrunk).toBe(false);
      expect(unshrunk.smallestObservedWitness?.shrinkSteps).toBe(0);
      expect(unshrunk.smallestObservedWitness?.args).toEqual([{ kind: "int", value: 80 }]);
    });
  });

  describe("Exhausted budget", () => {
    it("reports budgetExhausted and never claims global equivalence when the candidate space exceeds maxCases", async () => {
      const left = buildCapturedRevision({
        id: "budget:left",
        entryModuleId: "tier.lisp",
        modules: [
          {
            moduleId: "tier.lisp",
            source: [
              "(: tier (-> Int String String))",
              "(define tier [n tag]",
              "  (if (> n 10) (if (> n 20) (if (> n 30) \"d\" \"c\") \"b\") \"a\"))",
              "(export tier)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "budget:right",
        entryModuleId: "tier.lisp",
        modules: [
          {
            moduleId: "tier.lisp",
            source: [
              "(: tier (-> Int String String))",
              "(define tier [n tag]",
              "  (if (> n 10) (if (> n 20) (if (> n 30) \"d\" \"c\") \"b\") \"a\"))",
              "(export tier)",
            ].join("\n"),
          },
        ],
      });

      const gen = generateBoundaryCases({
        leftGraph: left.graph,
        rightGraph: right.graph,
        argDomains: [
          { kind: "int", min: 0 },
          {
            kind: "finite",
            values: [
              { kind: "string", value: "alpha" },
              { kind: "string", value: "beta" },
              { kind: "string", value: "gamma" },
              { kind: "string", value: "delta" },
            ],
          },
        ],
        maxCases: 5,
      });

      expect(gen.ok).toBe(true);
      if (!gen.ok) return;
      expect(gen.value.cases).toHaveLength(5);
      expect(gen.value.totalCandidateSpace).toBe(36); // 9 boundary ints * 4 strings
      expect(gen.value.budgetExhausted).toBe(true);

      const runner = registerPair(left, right);
      const result = await distinguishRevisions(
        {
          left: left.handle,
          right: right.handle,
          leftGraph: left.graph,
          rightGraph: right.graph,
          observation: { moduleId: "tier.lisp", exportName: "tier" },
          argDomains: [
            { kind: "int", min: 0 },
            {
              kind: "finite",
              values: [
                { kind: "string", value: "alpha" },
                { kind: "string", value: "beta" },
                { kind: "string", value: "gamma" },
                { kind: "string", value: "delta" },
              ],
            },
          ],
          limits: { maxCases: 5 },
        },
        runner,
      );

      expect(result.status).toBe("complete");
      expect(result.budgetExhausted).toBe(true);
      expect(result.generatedCases).toHaveLength(5);
      expect(result.totalCandidateSpace).toBe(36);
      expect(result.smallestObservedWitness).toBeNull();
      expect(result.disclaimer.toLowerCase()).toContain("exhausted");
      expect(result.disclaimer.toLowerCase()).toContain("not a proof of global equivalence");
    });
  });

  describe("Unsupported computations (explicitly reported, never claiming equivalence)", () => {
    it("marks step-limit / unsupported runtime outcomes as inconclusive and never claims equivalence", async () => {
      const left = buildCapturedRevision({
        id: "unsup-loop:left",
        entryModuleId: "loop.lisp",
        modules: [
          {
            moduleId: "loop.lisp",
            source: [
              "(: spin (-> Int Int))",
              "(define spin [n] (if (= n 0) 0 (spin (+ n 1))))",
              "(export spin)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "unsup-loop:right",
        entryModuleId: "loop.lisp",
        modules: [
          {
            moduleId: "loop.lisp",
            source: [
              "(: spin (-> Int Int))",
              "(define spin [n] (if (= n 0) 0 (spin (+ n 1))))",
              "(export spin)",
            ].join("\n"),
          },
        ],
      });

      const runner = registerPair(left, right);
      const result = await distinguishRevisions(
        {
          left: left.handle,
          right: right.handle,
          leftGraph: left.graph,
          rightGraph: right.graph,
          observation: { moduleId: "loop.lisp", exportName: "spin" },
          argDomains: [{ kind: "int", min: 1, seeds: [1], useExtractedBoundaries: false }],
          limits: { steps: 200, timeoutMs: 1_000 },
        },
        runner,
      );

      expect(result.status).toBe("inconclusive");
      expect(result.report.status).toBe("inconclusive");
      expect(result.report.unavailable).toBeGreaterThan(0);
      expect(result.smallestObservedWitness).toBeNull();
      expect(result.disclaimer.toLowerCase()).toContain("inconclusive");
      expect(result.disclaimer.toLowerCase()).toContain("does not establish global equivalence");
    });

    it("rejects Effect/service computations with semantic/unsupported-effect", async () => {
      const source = [
        "(: main (Effect Int))",
        "(define main (succeed 42))",
        "(: pure-fn (-> Int Int))",
        "(define pure-fn [x] (+ x 1))",
        "(export main pure-fn)",
      ].join("\n");
      const left = buildCapturedRevision({
        id: "unsup-effect:left",
        entryModuleId: "eff.lisp",
        modules: [{ moduleId: "eff.lisp", source }],
      });
      const right = buildCapturedRevision({
        id: "unsup-effect:right",
        entryModuleId: "eff.lisp",
        modules: [{ moduleId: "eff.lisp", source }],
      });

      const runner = registerPair(left, right);
      await expect(
        distinguishRevisions(
          {
            left: left.handle,
            right: right.handle,
            leftGraph: left.graph,
            rightGraph: right.graph,
            observation: { moduleId: "eff.lisp", exportName: "pure-fn" },
            argDomains: [{ kind: "int", min: 0 }],
          },
          runner,
        ),
      ).rejects.toMatchObject({
        name: "SemanticCompareError",
        code: "semantic/unsupported-effect",
      });
    });

    it("reports non-integer comparisons explicitly and disclaims equivalence when no witness is found", async () => {
      const left = buildCapturedRevision({
        id: "float-cmp:left",
        entryModuleId: "f.lisp",
        modules: [
          {
            moduleId: "f.lisp",
            source: [
              "(: check (-> Int Bool))",
              "(define check [x] (> (* x 2) (+ x 100)))",
              "(export check)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "float-cmp:right",
        entryModuleId: "f.lisp",
        modules: [
          {
            moduleId: "f.lisp",
            source: [
              "(: check (-> Int Bool))",
              "(define check [x] (>= (* x 2) (+ x 100)))",
              "(export check)",
            ].join("\n"),
          },
        ],
      });

      const runner = registerPair(left, right);
      const result = await distinguishRevisions(
        {
          left: left.handle,
          right: right.handle,
          leftGraph: left.graph,
          rightGraph: right.graph,
          observation: { moduleId: "f.lisp", exportName: "check" },
          argDomains: [{ kind: "int", min: 0 }],
        },
        runner,
      );

      // No safe-integer literal is directly in `(> (* x 2) (+ x 100))`, so fallback probes [0, 1] agree;
      // the report MUST explicitly report nonIntegerComparisons > 0 and disclaim equivalence.
      expect(result.extractedBoundaries).toHaveLength(0);
      expect(result.nonIntegerComparisons).toBeGreaterThan(0);
      expect(result.smallestObservedWitness).toBeNull();
      expect(result.disclaimer.toLowerCase()).toContain("not a proof of global equivalence");
    });
  });

  describe("Browser safety (zero node:* imports)", () => {
    it("generate.ts and distinguish.ts contain zero node:* or Node built-in imports", () => {
      const generateSource = readFileSync(
        resolve(import.meta.dirname, "../src/semantic/generate.ts"),
        "utf8",
      );
      const distinguishSource = readFileSync(
        resolve(import.meta.dirname, "../src/semantic/distinguish.ts"),
        "utf8",
      );

      const forbiddenPattern =
        /(?:from\s+["']node:|import\s+["']node:|require\(\s*["']node:|from\s+["'](?:fs|path|crypto|os|url|child_process|process)["'])/;

      expect(generateSource).not.toMatch(forbiddenPattern);
      expect(distinguishSource).not.toMatch(forbiddenPattern);
    });
  });
});
