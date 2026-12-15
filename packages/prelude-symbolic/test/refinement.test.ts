import { spawnSync } from "node:child_process";
import { describe, expect, test, vi } from "vitest";
import {
  createFiniteDomainSolverAdapter,
  smtBackend,
  synthesizeDecision,
  type SmtSolverAdapter,
  type VerificationBackend,
} from "../src/index.js";
import {
  DEFAULT_REFINEMENT_BUDGETS,
  completeAndReplayWitness,
  refineDecisionSearch,
  type RefinementBudgets,
} from "../src/refinement.js";

const gapSource = `(define f [x] (?decision x))
(prove small :vars {:x Int}
  :when (<= x 5)
  :holds (not (f x)))
(prove special :vars {:x Int}
  :when (or (= x 0) (= (+ x 3) 103))
  :holds (not (f x)))
`;

function createZ3CliTestBackend(): VerificationBackend {
  const versionRun = spawnSync("z3", ["--version"], { encoding: "utf8" });
  if (versionRun.error || versionRun.status !== 0) {
    throw new Error(
      `Real z3 binary is required for acceptance tests: ${versionRun.error?.message ?? versionRun.stderr}`,
    );
  }
  const solverVersion = versionRun.stdout.trim();
  const adapter: SmtSolverAdapter = {
    name: "z3",
    version: solverVersion,
    deterministic: true,
    async solve(smtLib2, options) {
      const timeoutMs = options?.timeoutMs ?? 5000;
      const run = spawnSync("z3", ["-smt2", "-in", `-T:${Math.max(1, Math.ceil(timeoutMs / 1000))}`], {
        input: smtLib2,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      });
      if (run.error) {
        return {
          status: "unknown",
          rawOutput: "",
          solverVersion,
          unavailable: (run.error as NodeJS.ErrnoException).code === "ENOENT",
          reason: run.error.message,
        };
      }
      const rawOutput = run.stdout ?? "";
      const firstLine = rawOutput.trimStart().split(/\r?\n/, 1)[0]?.trim();
      if (firstLine === "unsat") {
        return { status: "unsat", rawOutput, solverVersion };
      }
      if (firstLine === "sat") {
        return { status: "sat", rawOutput, solverVersion };
      }
      return {
        status: "unknown",
        rawOutput,
        solverVersion,
        reason: rawOutput.trim() || run.stderr.trim() || "Solver returned unknown.",
      };
    },
  };
  return smtBackend(adapter);
}

describe("Card 3A · Solver-guided decision search (refineDecisionSearch)", () => {
  test("exports expected DEFAULT_REFINEMENT_BUDGETS", () => {
    expect(DEFAULT_REFINEMENT_BUDGETS).toEqual({
      maxCandidates: 8,
      maxLaws: 8,
      maxRounds: 8,
      maxInitialRows: 128,
      maxAdditionalWitnesses: 32,
      perBackendTimeoutMs: 5000,
      wallBudgetMs: 60000,
    });
  });

  test("controlled refuting adapter on #243 sampling-gap.lisp finds x = 100, replays, and exhausts all survivors", async () => {
    const backend: VerificationBackend = {
      name: "controlled-refuter",
      translator: "test/v1",
      assumptions: ["Test adapter"],
      async verify(obligation) {
        if (obligation.name === "special") {
          return { status: "model", model: { x: 100 } };
        }
        return { status: "unsat" };
      },
    };

    const result = await refineDecisionSearch(gapSource, [5], {
      backends: [backend],
    });

    expect(result.status).toBe("exhausted");
    expect(result.rounds).toBe(1);
    expect(result.initialSamples).toBe(11);
    expect(result.addedWitnesses).toBe(1);
    expect(result.witnesses).toEqual([{ x: 100 }]);
    expect(result.diagnostics).toEqual([]);
    expect(result.grammar).toEqual({
      parameter: "x",
      operators: [">", ">="],
      thresholds: [5],
      candidateCount: 2,
    });

    const survivors = result.candidates.filter((c) => c.status !== "refuted");
    expect(survivors).toHaveLength(0);

    const gt = result.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt.status).toBe("refuted");
    expect(gt.refutedBy).toEqual({
      source: "backend",
      backend: "controlled-refuter",
      law: "special",
      model: { x: 100 },
      revalidated: true,
      generalized: true,
    });

    const gte = result.candidates.find((c) => c.expression === "(>= x 5)")!;
    expect(gte.status).toBe("refuted");
    expect(gte.refutedBy?.source).toBe("sample");
    expect(gte.refutedBy?.law).toBe("small");
    expect(gte.refutedBy?.model).toEqual({ x: 5 });
  });

  test("shared witness corpus eliminates remaining survivors in the next round without extra solver calls", async () => {
    const verifyCalls: string[] = [];
    const backend: VerificationBackend = {
      name: "controlled-refuter",
      translator: "test/v1",
      assumptions: [],
      async verify(obligation) {
        verifyCalls.push(obligation.name);
        if (obligation.name === "special") {
          return { status: "model", model: { x: 100 } };
        }
        return { status: "unsat" };
      },
    };

    // With thresholds [5, 10], (> x 5), (>= x 10), and (> x 10) all survive initial sampling.
    // Round 1 refutes (> x 5) via backend at x = 100 and adds { x: 100 } to the shared corpus.
    // Round 2 evaluates (>= x 10) and (> x 10) on the updated corpus and refutes both by witness!
    const result = await refineDecisionSearch(gapSource, [5, 10], {
      backends: [backend],
    });

    expect(result.status).toBe("exhausted");
    expect(result.rounds).toBe(2);
    expect(result.addedWitnesses).toBe(1);
    expect(result.witnesses).toEqual([{ x: 100 }]);
    expect(result.candidates.every((c) => c.status === "refuted")).toBe(true);

    // Backend was only called for the first surviving candidate (2 laws: small, special).
    expect(verifyCalls).toEqual(["small", "special"]);

    const gt10 = result.candidates.find((c) => c.expression === "(> x 10)")!;
    expect(gt10.refutedBy?.source).toBe("witness");
    expect(gt10.refutedBy?.law).toBe("special");
    expect(gt10.refutedBy?.model).toEqual({ x: 100 });
  });

  test("bounded absence of a counterexample cannot support a candidate", async () => {
    const result = await refineDecisionSearch(gapSource, [5], {
      backends: [smtBackend(createFiniteDomainSolverAdapter({ intBounds: { min: 0, max: 5 } }))],
    });
    const candidate = result.candidates.find(c => c.expression === "(> x 5)")!;
    expect(candidate.evidence.some(e => e.verdict === "bounded")).toBe(true);
    expect(candidate.status).toBe("unresolved");
    expect(candidate.supportedBy).toEqual([]);
  });

  test("missing or unavailable backend returns unresolved and NEVER supported", async () => {
    const unavailable: VerificationBackend = {
      name: "missing-solver",
      translator: "test/v1",
      assumptions: [],
      async verify() {
        return { status: "unknown", reason: "solver binary not found" };
      },
    };

    const result = await refineDecisionSearch(gapSource, [5], {
      backends: [unavailable],
    });

    expect(result.status).toBe("unresolved");
    const gt = result.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt.status).toBe("unresolved");
    expect(gt.supportedBy).toEqual([]);

    const unsupported: VerificationBackend = {
      name: "unsupported-solver",
      translator: "test/v1",
      assumptions: [],
      async verify() {
        return { status: "unsupported", reason: "fragment not supported" };
      },
    };

    const result2 = await refineDecisionSearch(gapSource, [5], {
      backends: [unsupported],
    });
    expect(result2.status).toBe("unresolved");
    expect(
      result2.candidates.find((c) => c.expression === "(> x 5)")?.status,
    ).toBe("unresolved");
  });

  test("no backends supplied labels survivor sampled and NEVER supported", async () => {
    const result = await refineDecisionSearch(gapSource, [5]);
    expect(result.status).toBe("sampled");
    const gt = result.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt.status).toBe("sampled");
    expect(gt.supportedBy).toEqual([]);
  });

  test("all required laws supported by specified backends yields supported (unique) or ambiguous (multiple)", async () => {
    const sketch = `(define heavy? [x] (?decision x))
(prove small :vars {:x Int} :when (<= x 5) :holds (not (heavy? x)))`;

    const provingBackend: VerificationBackend = {
      name: "mock-prover",
      translator: "test/v1",
      assumptions: ["Mock prover"],
      async verify() {
        return { status: "unsat" };
      },
    };

    const unique = await refineDecisionSearch(sketch, [5], {
      backends: [provingBackend],
    });
    expect(unique.status).toBe("supported");
    const gt5 = unique.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt5.status).toBe("supported");
    expect(gt5.supportedBy).toEqual(["mock-prover"]);

    const ambiguous = await refineDecisionSearch(sketch, [5, 10], {
      backends: [provingBackend],
    });
    expect(ambiguous.status).toBe("ambiguous");
    expect(
      ambiguous.candidates.filter((c) => c.status === "supported").length,
    ).toBe(3);
  });

  test("AbortSignal cancellation stops cleanly with cancelled", async () => {
    // Already-aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    const verifySpy = vi.fn<VerificationBackend["verify"]>(async () => ({
      status: "unsat",
    }));

    const res1 = await refineDecisionSearch(gapSource, [5], {
      backends: [
        {
          name: "spy",
          translator: "test/v1",
          assumptions: [],
          verify: verifySpy,
        },
      ],
      signal: preAborted.signal,
    });
    expect(res1.status).toBe("cancelled");
    expect(verifySpy).not.toHaveBeenCalled();

    // Mid-flight cancellation
    const midController = new AbortController();
    const slowBackend: VerificationBackend = {
      name: "slow",
      translator: "test/v1",
      assumptions: [],
      async verify() {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { status: "unsat" };
      },
    };

    setTimeout(() => midController.abort(), 20);
    const res2 = await refineDecisionSearch(gapSource, [5], {
      backends: [slowBackend],
      signal: midController.signal,
    });
    expect(res2.status).toBe("cancelled");
  });

  test("wall budget expiry stops cleanly with budget-exceeded and per-backend timeout yields unresolved", async () => {
    const slowBackend: VerificationBackend = {
      name: "slow",
      translator: "test/v1",
      assumptions: [],
      async verify() {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { status: "unsat" };
      },
    };

    const wallExpired = await refineDecisionSearch(gapSource, [5], {
      backends: [slowBackend],
      budgets: { wallBudgetMs: 30, perBackendTimeoutMs: 500 },
    });
    expect(wallExpired.status).toBe("budget-exceeded");

    const backendTimedOut = await refineDecisionSearch(gapSource, [5], {
      backends: [slowBackend],
      budgets: { wallBudgetMs: 5000, perBackendTimeoutMs: 25 },
    });
    expect(backendTimedOut.status).toBe("unresolved");
    const gt = backendTimedOut.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt.status).toBe("unresolved");
    expect(gt.evidence.some((e) => e.answer.status === "unknown")).toBe(true);
  });

  test("partial-variable law completes & replays when possible, and retains local refutation only when completion unavailable", async () => {
    const partialSketch = `(define allow [x y] (and y (?decision x)))
(prove small :vars {:x Int :y Bool}
  :when (<= x 5)
  :holds (not (allow x y)))
(prove special-x :vars {:x Int}
  :when (or (= x 0) (= (+ x 3) 103))
  :holds (not (allow x true)))`;

    const backend: VerificationBackend = {
      name: "partial-refuter",
      translator: "test/v1",
      assumptions: [],
      async verify(obligation) {
        if (obligation.name === "special-x") {
          // Model only binds x (y is missing because special-x only declares :x Int).
          return { status: "model", model: { x: 100 } };
        }
        return { status: "unsat" };
      },
    };

    // Case 1: completion from existing corpus succeeds and generalizes to eliminate (> x 10) too.
    const generalized = await refineDecisionSearch(partialSketch, [5, 10], {
      backends: [backend],
    });
    expect(generalized.status).toBe("exhausted");
    expect(generalized.addedWitnesses).toBe(1);
    expect(generalized.witnesses[0]).toMatchObject({ x: 100 });
    expect(typeof generalized.witnesses[0]?.y).toBe("boolean");

    const gt5 = generalized.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt5.status).toBe("refuted");
    expect(gt5.refutedBy?.generalized).toBe(true);

    const gt10 = generalized.candidates.find((c) => c.expression === "(> x 10)")!;
    expect(gt10.status).toBe("refuted");
    expect(gt10.refutedBy?.source).toBe("witness");

    // Case 2: direct check of completeAndReplayWitness when no corpus values exist for missing var.
    const noCompletion = await completeAndReplayWitness({
      candidateSource: partialSketch.replace("(?decision x)", "(> x 5)"),
      entry: "allow",
      params: ["x", "y"],
      sorts: new Map([
        ["x", "Int"],
        ["y", "Bool"],
      ]),
      lawName: "special-x",
      partialModel: { x: 100 },
      corpus: [], // No corpus values available for missing var y
    });
    expect(noCompletion.ok).toBe(false);

    // Case 3: witness budget full prevents generalization while still retaining local refutation.
    const localOnly = await refineDecisionSearch(partialSketch, [5], {
      backends: [backend],
      extraWitnesses: [{ x: 42, y: false }],
      budgets: { maxAdditionalWitnesses: 1 },
    });
    expect(localOnly.status).toBe("exhausted");
    expect(localOnly.addedWitnesses).toBe(1);
    expect(localOnly.witnesses).toEqual([{ x: 42, y: false }]);
    const gt5Local = localOnly.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt5Local.status).toBe("refuted");
    expect(gt5Local.refutedBy?.generalized).toBe(false);
    expect(gt5Local.refutedBy?.model).toEqual({ x: 100 });
  });

  test("duplicate witnesses are deduplicated and never added twice", async () => {
    const backend: VerificationBackend = {
      name: "dup-refuter",
      translator: "test/v1",
      assumptions: [],
      async verify(obligation) {
        if (obligation.name === "special") {
          return { status: "model", model: { x: 100 } };
        }
        return { status: "unsat" };
      },
    };

    const result = await refineDecisionSearch(gapSource, [5], {
      backends: [backend],
      extraWitnesses: [
        { x: 0 }, // already in initial grid
        { x: 50 },
        { x: 50 }, // duplicate of previous extra witness
        { x: 100 }, // already refutes (> x 5) via witness
        { x: 100 }, // duplicate
      ],
    });

    expect(result.status).toBe("exhausted");
    expect(result.witnesses).toEqual([{ x: 50 }, { x: 100 }]);
    expect(result.addedWitnesses).toBe(2);
  });

  test("budget validation rejects invalid, negative, zero, NaN, non-integer, and over-cap budgets", async () => {
    const keys: (keyof RefinementBudgets)[] = [
      "maxCandidates",
      "maxLaws",
      "maxRounds",
      "maxInitialRows",
      "maxAdditionalWitnesses",
      "perBackendTimeoutMs",
      "wallBudgetMs",
    ];

    for (const key of keys) {
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 1_000_000_000]) {
        await expect(
          refineDecisionSearch(gapSource, [5], { budgets: { [key]: bad } }),
        ).rejects.toThrow();
      }
    }

    // Exceeding maxCandidates cap
    await expect(
      refineDecisionSearch(gapSource, [5, 10], { budgets: { maxCandidates: 2 } }),
    ).rejects.toThrow();

    // Exceeding maxLaws cap
    await expect(
      refineDecisionSearch(gapSource, [5], { budgets: { maxLaws: 1 } }),
    ).rejects.toThrow();

    // Exceeding maxInitialRows cap
    await expect(
      refineDecisionSearch(gapSource, [5], { budgets: { maxInitialRows: 5 } }),
    ).rejects.toThrow();
  });

  const hasZ3 = spawnSync("z3", ["--version"], { encoding: "utf8" }).status === 0;

  test.skipIf(!hasZ3)("real Z3 adapter on #243 sampling-gap.lisp finds x = 100 and eliminates all survivors", async () => {
    const z3 = createZ3CliTestBackend();
    const result = await refineDecisionSearch(gapSource, [5], {
      backends: [z3],
    });

    expect(result.status).toBe("exhausted");
    expect(result.initialSamples).toBe(11);
    expect(result.addedWitnesses).toBe(1);
    expect(result.witnesses).toEqual([{ x: 100 }]);
    expect(result.candidates.every((c) => c.status === "refuted")).toBe(true);

    const gt = result.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt.refutedBy).toEqual({
      source: "backend",
      backend: "z3",
      law: "special",
      model: { x: 100 },
      revalidated: true,
      generalized: true,
    });
  });

  test.skipIf(!hasZ3)("real Z3 adapter supports a genuinely valid unique candidate", async () => {
    const z3 = createZ3CliTestBackend();
    const validSketch = `(define f [x] (?decision x))
(prove small :vars {:x Int} :when (<= x 5) :holds (not (f x)))
(prove large :vars {:x Int} :when (>= x 6) :holds (f x))`;

    const result = await refineDecisionSearch(validSketch, [5], {
      backends: [z3],
    });

    expect(result.status).toBe("supported");
    const gt = result.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt.status).toBe("supported");
    expect(gt.supportedBy).toEqual(["z3"]);
  });

  test("maxRounds exhaustion stops cleanly with budget-exceeded and un-revalidated models become unresolved", async () => {
    const refuter: VerificationBackend = {
      name: "refuter",
      translator: "test/v1",
      assumptions: [],
      async verify(obligation) {
        if (obligation.name === "special") {
          return { status: "model", model: { x: 100 } };
        }
        return { status: "unsat" };
      },
    };

    // With maxRounds: 1 and thresholds [5, 10], round 1 refutes (> x 5) and adds { x: 100 },
    // leaving (>= x 10) and (> x 10) needing round 2 -> budget-exceeded.
    const roundCap = await refineDecisionSearch(gapSource, [5, 10], {
      backends: [refuter],
      budgets: { maxRounds: 1 },
    });
    expect(roundCap.status).toBe("budget-exceeded");
    expect(roundCap.rounds).toBe(1);
    expect(roundCap.addedWitnesses).toBe(1);

    // A bogus model that fails evaluator revalidation is downgraded to unknown -> unresolved.
    const bogusBackend: VerificationBackend = {
      name: "bogus",
      translator: "test/v1",
      assumptions: [],
      async verify(obligation) {
        if (obligation.name === "special") {
          return { status: "model", model: { x: 0 } }; // x=0 does NOT violate special for (> x 5)
        }
        return { status: "unsat" };
      },
    };

    const bogusRun = await refineDecisionSearch(gapSource, [5], {
      backends: [bogusBackend],
    });
    expect(bogusRun.status).toBe("unresolved");
    expect(bogusRun.addedWitnesses).toBe(0);
    const gt = bogusRun.candidates.find((c) => c.expression === "(> x 5)")!;
    expect(gt.status).toBe("unresolved");
  });

  test("existing synthesizeDecision remains 100% compatible", async () => {
    const legacy = await synthesizeDecision(gapSource, [5]);
    expect(legacy.samples).toBe(11);
    expect(legacy.status).toBe("unique");
    expect(legacy.candidates.filter((c) => c.status === "survived").map((c) => c.expression)).toEqual([
      "(> x 5)",
    ]);
  });
});
