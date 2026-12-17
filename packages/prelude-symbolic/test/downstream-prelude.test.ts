import { describe, expect, it } from "vitest";
import {
  createFiniteDomainSolverAdapter,
  elaborateSymbolicProgram,
  smtBackend,
  verifyWithBackends,
  type SymbolicPreludeContributor,
} from "../src/index.js";

describe("Step 1: consumer prelude form obligations & Markdown span remapping", () => {
  const consumerPrelude = `
(form (guarantee name {:keys [description vars when holds]})
  :types {:name (Declares SymbolicProveDecl)
          :description (Optional String)
          :vars Syntax
          :when (Optional Syntax)
          :holds Syntax}
  :ir SymbolicProveIR
  {:kind "SymbolicProve"
   :name name
   :description description
   :vars vars
   :when when
   :holds holds})
`;

  const markdownDoc = [
    "# Policy Spec",
    "",
    "Some prose explaining the guarantee.",
    "",
    "```forma",
    "(type Job {:urgent Bool})",
    "",
    "(guarantee urgent-must-run",
    "  :vars {:job Job}",
    "  :when job.urgent",
    "  :holds (not job.urgent))",
    "```",
    "",
  ].join("\n");

  it("consumer prelude form emits symbolic obligation with preserved authored span", () => {
    const lispSource = [
      "(type Job {:urgent Bool})",
      "(guarantee urgent-must-run",
      "  :vars {:job Job}",
      "  :when job.urgent",
      "  :holds (not job.urgent))",
    ].join("\n");

    const elaborated = elaborateSymbolicProgram(lispSource, {
      sourceId: "policy.lisp",
      preludes: [consumerPrelude],
    });
    expect(elaborated.ok).toBe(true);
    expect(elaborated.diagnostics).toEqual([]);
    expect(elaborated.obligations).toHaveLength(1);
    expect(elaborated.obligations[0]?.name).toBe("urgent-must-run");
    expect(elaborated.obligations[0]?.span.startLine).toBe(2);
    expect(elaborated.obligations[0]?.span.startColumn).toBe(1);
  });

  it("Markdown fenced block remaps guarantee span to exact Markdown line/col and replays counterexample", async () => {
    const report = await verifyWithBackends(
      markdownDoc,
      [smtBackend(createFiniteDomainSolverAdapter())],
      { sourceId: "policy.md", preludes: [consumerPrelude] },
    );
    expect(report.diagnostics).toEqual([]);
    expect(report.evidence).toHaveLength(1);
    expect(report.evidence[0]?.name).toBe("urgent-must-run");
    expect(report.evidence[0]?.span.sourceId).toBe("policy.md");
    expect(report.evidence[0]?.span.startLine).toBe(8);
    expect(report.evidence[0]?.span.startColumn).toBe(1);
    expect(report.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { job: { urgent: true } },
      revalidated: true,
    });
  });

  it("programmatic consumer prelude contributor emits obligations with authored spans", async () => {
    const contributor: SymbolicPreludeContributor = {
      name: "policy-dsl",
      source: `(type Job {:urgent Bool})`,
      contribute(exprs, ctx) {
        const specs = [];
        for (const expr of exprs) {
          if (
            expr._tag === "List" &&
            expr.items[0]?._tag === "Sym" &&
            expr.items[0].name === "check-job" &&
            expr.items[1]?._tag === "Sym" &&
            expr.items[2]
          ) {
            specs.push({
              kind: "prove" as const,
              name: expr.items[1].name,
              vars: "{:job Job}",
              holds: expr.items[2],
              span: {
                sourceId: ctx.sourceId,
                startOffset: expr.loc.start,
                endOffset: expr.loc.end,
              },
            });
          }
        }
        return specs;
      },
    };

    const md = [
      "Intro",
      "",
      "```forma",
      "(check-job always-urgent job.urgent)",
      "```",
    ].join("\n");

    const report = await verifyWithBackends(
      md,
      [smtBackend(createFiniteDomainSolverAdapter())],
      { sourceId: "dsl.md", preludes: [contributor] },
    );
    expect(report.diagnostics).toEqual([]);
    expect(report.evidence).toHaveLength(1);
    expect(report.evidence[0]?.span.startLine).toBe(4);
    expect(report.evidence[0]?.span.startColumn).toBe(1);
    expect(report.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { job: { urgent: false } },
      revalidated: true,
    });
  });
});

describe("Step 2: StringLiteralUnion sort & open String rejection", () => {
  it("supports finite Union of string literals across elaboration, SMT-LIB2, finite-domain solver, and evaluator replay", async () => {
    const src = `
(type SiteType (Union "commercial" "residential" "industrial"))
(prove commercial-blocked
  :vars {:site SiteType}
  :when (= site "commercial")
  :holds (= site "residential"))
`;
    const elaborated = elaborateSymbolicProgram(src, { sourceId: "site.lisp" });
    expect(elaborated.ok).toBe(true);
    expect(elaborated.obligations[0]?.vars[0]?.sort).toMatchObject({
      kind: "StringLiteralUnion",
      literals: ["commercial", "residential", "industrial"],
    });

    const report = await verifyWithBackends(
      src,
      [smtBackend(createFiniteDomainSolverAdapter())],
      { sourceId: "site.lisp" },
    );
    expect(report.diagnostics).toEqual([]);
    expect(report.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { site: "commercial" },
      revalidated: true,
    });
  });

  it("rejects open String with a dedicated registered diagnostic code explaining why", () => {
    const src = `(prove open-str :vars {:note String} :holds true)`;
    const elaborated = elaborateSymbolicProgram(src, { sourceId: "open-str.lisp" });
    expect(elaborated.ok).toBe(false);
    expect(elaborated.diagnostics[0]?.code).toBe("symbolic/open-string-unsupported");
    expect(elaborated.diagnostics[0]?.message).toMatch(/open String/i);
  });
});

describe("Step 3: explicit null & absent modeling + explicit :missing-semantics", () => {
  it("produces a coded diagnostic when comparing a nullable/optional fact without :missing-semantics", () => {
    const src = `
(type SiteType (Union "commercial" "residential"))
(prove needs-choice
  :vars {:site (Optional SiteType)}
  :holds (= site "commercial"))
`;
    const elaborated = elaborateSymbolicProgram(src, { sourceId: "missing-choice.lisp" });
    expect(elaborated.ok).toBe(false);
    expect(elaborated.diagnostics[0]?.code).toBe("symbolic/missing-semantics-required");
  });

  it("models null and absent as distinct from each other and from false/literals", async () => {
    const src = `
(prove null-distinct-from-absent-and-false
  :missing-semantics :mismatch
  :vars {:flag (Optional (Nullable Bool))}
  :when (and (not (null? flag)) (not (absent? flag)))
  :holds (or (= flag true) (= flag false)))
`;
    const report = await verifyWithBackends(
      src,
      [smtBackend(createFiniteDomainSolverAdapter())],
      { sourceId: "presence.lisp" },
    );
    expect(report.diagnostics).toEqual([]);
    expect(report.evidence[0]?.answer.status).toBe("unsat");
  });

  it("distinguishes :mismatch vs :three-valued on excluded middle over optional fact", async () => {
    const mismatchSrc = `
(type SiteType (Union "commercial" "residential"))
(prove lem-mismatch
  :missing-semantics :mismatch
  :vars {:site (Optional SiteType)}
  :holds (or (= site "commercial") (not (= site "commercial"))))
`;
    const threeValuedSrc = `
(type SiteType (Union "commercial" "residential"))
(prove lem-three-valued
  :missing-semantics :three-valued
  :vars {:site (Optional SiteType)}
  :holds (or (= site "commercial") (not (= site "commercial"))))
`;
    const finite = smtBackend(createFiniteDomainSolverAdapter());
    const mismatchReport = await verifyWithBackends(mismatchSrc, [finite], {
      sourceId: "lem-mismatch.lisp",
    });
    expect(mismatchReport.diagnostics).toEqual([]);
    expect(mismatchReport.evidence[0]?.answer.status).toBe("unsat");

    const threeValuedReport = await verifyWithBackends(threeValuedSrc, [finite], {
      sourceId: "lem-three-valued.lisp",
    });
    expect(threeValuedReport.diagnostics).toEqual([]);
    expect(threeValuedReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      revalidated: true,
    });
  });
});

describe("Step 4: arbitrary-depth dotted fact paths into nested closed records", () => {
  it("supports 3+ level dotted paths (job.custom_attributes.site_type) across elaboration, SMT-LIB2, finite-domain solver, and evaluator replay", async () => {
    const src = `
(type SiteType (Union "commercial" "residential" "industrial"))
(type CustomAttributes {:site_type (Optional (Nullable SiteType)) :priority Bool})
(type Job {:custom_attributes CustomAttributes :region {:zone {:code (Union "us" "eu")}}})

(prove deep-site-guarantee
  :missing-semantics :mismatch
  :vars {:job Job}
  :when (and (= job.custom_attributes.site_type "commercial") (= job.region.zone.code "us"))
  :holds job.custom_attributes.priority)
`;
    const report = await verifyWithBackends(
      src,
      [smtBackend(createFiniteDomainSolverAdapter())],
      { sourceId: "deep-path.lisp" },
    );
    expect(report.diagnostics).toEqual([]);
    expect(report.evidence).toHaveLength(1);
    expect(report.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      revalidated: true,
      model: {
        job: {
          custom_attributes: {
            site_type: "commercial",
            priority: false,
          },
          region: {
            zone: {
              code: "us",
            },
          },
        },
      },
    });
  });
});

describe("Step 5: typed JSON witnesses keyed by authored dotted fact path + Markdown span + replay", () => {
  it("returns concrete assignments keyed by authored dotted fact path distinguishing null vs absent, with remapped Markdown span", async () => {
    const md = [
      "# Routing Guarantees",
      "",
      "```forma",
      `(type SiteType (Union "commercial" "residential"))`,
      `(type Custom {:site_type (Optional (Nullable SiteType)) :fallback (Optional (Nullable Bool))})`,
      `(type Job {:custom Custom})`,
      "",
      `(prove must-have-site`,
      `  :missing-semantics :mismatch`,
      `  :vars {:job Job}`,
      `  :when (and (null? job.custom.site_type) (absent? job.custom.fallback))`,
      `  :holds false)`,
      "```",
    ].join("\n");

    const report = await verifyWithBackends(
      md,
      [smtBackend(createFiniteDomainSolverAdapter())],
      { sourceId: "routing.md" },
    );
    expect(report.diagnostics).toEqual([]);
    const answer = report.evidence[0]?.answer;
    expect(answer?.status).toBe("counterexample");
    if (answer?.status === "counterexample") {
      expect(answer.revalidated).toBe(true);
      expect(answer.witness).toEqual({
        assignments: {
          "job.custom.site_type": null,
          "job.custom.fallback": { $absent: true },
        },
        span: expect.objectContaining({
          sourceId: "routing.md",
          startLine: 8,
          startColumn: 1,
        }),
        revalidated: true,
      });
    }
  });
});

describe("Step 6: honest 4-way verdicts, bounds, assumptions, timeout/unsupported -> unknown, vacuous detection", () => {
  it("distinguishes proven, refuted, bounded (finite Int window), and unknown (timeout/unsupported)", async () => {
    const finite = smtBackend(createFiniteDomainSolverAdapter());
    const boundedFinite = smtBackend(
      createFiniteDomainSolverAdapter({ intBounds: { min: -5, max: 5 } }),
    );

    // 1. proven (exhaustive finite Bool)
    const provenReport = await verifyWithBackends(
      `(prove tautology :vars {:x Bool} :holds (or x (not x)))`,
      [finite],
    );
    expect(provenReport.evidence[0]?.verdict).toBe("proven");
    expect(provenReport.evidence[0]?.bounds).toEqual([]);
    expect(provenReport.evidence[0]?.assumptions.length).toBeGreaterThan(0);

    // 2. refuted (concrete replayed counterexample)
    const refutedReport = await verifyWithBackends(
      `(prove falsifiable :vars {:x Bool} :holds x)`,
      [finite],
    );
    expect(refutedReport.evidence[0]?.verdict).toBe("refuted");

    // 3. bounded (finite Int window [-5, 5] cannot claim proven!)
    const boundedReport = await verifyWithBackends(
      `(prove bounded-int :vars {:n Int} :when (and (>= n -5) (<= n 5)) :holds (<= (* n n) 25))`,
      [boundedFinite],
    );
    expect(boundedReport.evidence[0]?.verdict).toBe("bounded");
    expect(boundedReport.evidence[0]?.bounds.length).toBeGreaterThan(0);

    // 4. unknown on unbounded Int without intBounds or on timeout
    const unknownIntReport = await verifyWithBackends(
      `(prove unbounded-int :vars {:n Int} :holds (= (+ n 0) n))`,
      [finite],
    );
    expect(unknownIntReport.evidence[0]?.verdict).toBe("unknown");

    const timeoutReport = await verifyWithBackends(
      `(prove timed-out :vars {:x Bool} :holds (or x (not x)))`,
      [
        {
          name: "timeout-backend",
          translator: "test",
          assumptions: [],
          async verify() {
            return { status: "unknown", reason: "solver timeout" };
          },
        },
      ],
    );
    expect(timeoutReport.evidence[0]?.verdict).toBe("unknown");
  });

  it("detects vacuous guarantees (unsatisfiable premise / contradictory assumptions)", async () => {
    const finite = smtBackend(createFiniteDomainSolverAdapter());
    const vacuousReport = await verifyWithBackends(
      `(prove vacuous-law :vars {:a Bool} :when (and a (not a)) :holds false)`,
      [finite],
    );
    expect(vacuousReport.evidence[0]?.vacuous).toBe(true);
    expect(vacuousReport.evidence[0]?.contradictoryAssumptions).toBe(true);
    expect(
      vacuousReport.diagnostics.some((d) => d.code === "symbolic/vacuous-guarantee"),
    ).toBe(true);
  });
});

describe("Presence replay and cond regressions", () => {
  const finite = smtBackend(createFiniteDomainSolverAdapter());

  it("replays (!= flag null), (!= flag absent), and (not= ...) counterexamples cleanly under :mismatch and :three-valued", async () => {
    const nullSrc = `
(prove p3-null
  :missing-semantics :mismatch
  :vars {:flag (Nullable Bool)}
  :holds (!= flag null))
`;
    const nullReport = await verifyWithBackends(nullSrc, [finite], { sourceId: "p3-null.lisp" });
    expect(nullReport.diagnostics).toEqual([]);
    expect(nullReport.evidence[0]?.verdict).toBe("refuted");
    expect(nullReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { flag: null },
      revalidated: true,
    });

    const absentSrc = `
(prove p3-absent
  :missing-semantics :mismatch
  :vars {:flag (Optional Bool)}
  :holds (!= flag absent))
`;
    const absentReport = await verifyWithBackends(absentSrc, [finite], { sourceId: "p3-absent.lisp" });
    expect(absentReport.diagnostics).toEqual([]);
    expect(absentReport.evidence[0]?.verdict).toBe("refuted");
    expect(absentReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { flag: { $absent: true } },
      revalidated: true,
    });

    const notEqThreeValuedSrc = `
(prove p3-not-eq-3v
  :missing-semantics :three-valued
  :vars {:flag (Optional (Nullable Bool))}
  :holds (not= flag absent))
`;
    const notEqReport = await verifyWithBackends(notEqThreeValuedSrc, [finite], {
      sourceId: "p3-not-eq-3v.lisp",
    });
    expect(notEqReport.diagnostics).toEqual([]);
    expect(notEqReport.evidence[0]?.verdict).toBe("refuted");
    expect(notEqReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { flag: { $absent: true } },
      revalidated: true,
    });
  });

  it("coerces bare (Optional Bool) / (Nullable Bool) in boolean positions to false under :mismatch during replay", async () => {
    const holdsBareSrc = `
(prove p1b
  :missing-semantics :mismatch
  :vars {:flag (Optional Bool)}
  :when (absent? flag)
  :holds flag)
`;
    const holdsBareReport = await verifyWithBackends(holdsBareSrc, [finite], {
      sourceId: "p1b.lisp",
    });
    expect(holdsBareReport.diagnostics).toEqual([]);
    expect(holdsBareReport.evidence[0]?.verdict).toBe("refuted");
    expect(holdsBareReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { flag: { $absent: true } },
      revalidated: true,
    });

    const notAndSrc = `
(prove p5
  :missing-semantics :mismatch
  :vars {:flag (Optional Bool)}
  :when (and (absent? flag) (not flag))
  :holds false)
`;
    const notAndReport = await verifyWithBackends(notAndSrc, [finite], {
      sourceId: "p5.lisp",
    });
    expect(notAndReport.diagnostics).toEqual([]);
    expect(notAndReport.evidence[0]?.verdict).toBe("refuted");
    expect(notAndReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { flag: { $absent: true } },
      revalidated: true,
    });

    const otherBoolPositionsSrc = `
(prove p-bool-positions
  :missing-semantics :mismatch
  :vars {:a (Nullable Bool) :b (Optional Bool)}
  :when (and (null? a) (absent? b))
  :holds (or (implies (not a) b) (if a true false)))
`;
    const otherReport = await verifyWithBackends(otherBoolPositionsSrc, [finite], {
      sourceId: "p-bool-positions.lisp",
    });
    expect(otherReport.diagnostics).toEqual([]);
    expect(otherReport.evidence[0]?.verdict).toBe("refuted");
    expect(otherReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { a: null, b: { $absent: true } },
      revalidated: true,
    });
  });

  it("accepts (Optional Bool) and kleene test expressions in cond and replays cleanly", async () => {
    const condOptionalMismatchSrc = `
(prove cond-optional-mismatch
  :missing-semantics :mismatch
  :vars {:flag (Optional Bool)}
  :when (absent? flag)
  :holds (cond
           flag true
           :else false))
`;
    const mismatchReport = await verifyWithBackends(condOptionalMismatchSrc, [finite], {
      sourceId: "cond-optional-mismatch.lisp",
    });
    expect(mismatchReport.diagnostics).toEqual([]);
    expect(mismatchReport.evidence[0]?.verdict).toBe("refuted");
    expect(mismatchReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { flag: { $absent: true } },
      revalidated: true,
    });

    const condKleeneThreeValuedSrc = `
(type SiteType (Union "commercial" "residential"))
(prove cond-kleene-three-valued
  :missing-semantics :three-valued
  :vars {:site (Optional SiteType)}
  :when (absent? site)
  :holds (cond
           (= site "commercial") true
           :else false))
`;
    const threeValuedReport = await verifyWithBackends(condKleeneThreeValuedSrc, [finite], {
      sourceId: "cond-kleene-three-valued.lisp",
    });
    expect(threeValuedReport.diagnostics).toEqual([]);
    expect(threeValuedReport.evidence[0]?.verdict).toBe("refuted");
    expect(threeValuedReport.evidence[0]?.answer).toMatchObject({
      status: "counterexample",
      model: { site: { $absent: true } },
      revalidated: true,
    });
  });
});
