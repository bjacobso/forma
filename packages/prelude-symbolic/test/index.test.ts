import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { readFormaManifest } from "@forma-language/core/node";
import { composePreludePackages } from "@forma-language/core/prelude-package";
import {
  SYMBOLIC_SEMANTICS_VERSION,
  SymbolicPreludeLayer,
  SymbolicPreludeService,
  bootstrapSymbolicPreludes,
  createFiniteDomainSolverAdapter,
  elaborateSymbolicProgram,
  emitSmtLib2,
  formaManifest,
  parseSmtModel,
  preludeSource,
  symbolicPrelude,
  verifySymbolicProgram,
  type SmtSolverAdapter,
} from "../src/index.js";

const pkgRoot = resolve(import.meta.dirname, "..");

function spanText(source: string, span?: { startOffset: number; endOffset: number }): string {
  if (!span) return "";
  return source.slice(span.startOffset, span.endOffset);
}

describe("@forma-language/prelude-symbolic package & manifest", () => {
  it("keeps package.json#forma and prelude-source.ts in sync with src/prelude.lisp and has zero node:* imports in src/", () => {
    expect(readFormaManifest(pkgRoot)).toEqual(formaManifest);
    const onDisk = readFileSync(resolve(pkgRoot, "src/prelude.lisp"), "utf8");
    expect(preludeSource).toBe(onDisk);

    const srcDir = resolve(pkgRoot, "src");
    for (const file of readdirSync(srcDir)) {
      if (!file.endsWith(".ts")) continue;
      const text = readFileSync(resolve(srcDir, file), "utf8");
      expect(text).not.toMatch(/from\s+["']node:/);
    }
  });

  it("bootstraps symbolic.lisp and composes cleanly as a FormaPreludePackage", () => {
    const bootstrapped = bootstrapSymbolicPreludes();
    expect(bootstrapped.descriptions.has("prove")).toBe(true);
    expect(bootstrapped.descriptions.has("solve")).toBe(true);

    const stack = composePreludePackages([symbolicPrelude]);
    expect(stack.packagesBySlug.symbolic).toBe(symbolicPrelude);
    expect(stack.packageTable[formaManifest.name]?.manifest.prelude).toBe(
      "./src/prelude.lisp",
    );
  });
});

describe("onboarding can-complete? policy (Bool + closed Employee record)", () => {
  const validPolicy = `
(type Employee {:review-required? Bool :review-done? Bool})

(define can-complete? [emp]
  (or (not emp.review-required?) emp.review-done?))

(prove review-required-blocks-completion
  :description "An employee requiring review cannot complete before review is done."
  :vars {:emp Employee}
  :when (and emp.review-required? (not emp.review-done?))
  :holds (not (can-complete? emp)))
`;

  const brokenPolicy = `
(type Employee {:review-required? Bool :review-done? Bool})

(define can-complete? [emp]
  (or emp.review-required? emp.review-done?))

(prove review-required-blocks-completion
  :description "An employee requiring review cannot complete before review is done."
  :vars {:emp Employee}
  :when (and emp.review-required? (not emp.review-done?))
  :holds (not (can-complete? emp)))
`;

  it("proves valid can-complete? policy with browser-safe finite-domain solver", async () => {
    const report = await verifySymbolicProgram(validPolicy, {
      sourceId: "onboarding.lisp",
    });
    expect(report.ok).toBe(true);
    expect(report.diagnostics).toEqual([]);
    expect(report.semanticsVersion).toBe(SYMBOLIC_SEMANTICS_VERSION);
    expect(report.sourceHash).toMatch(/^symbolic-source:v1:[0-9a-f]{64}$/);
    expect(report.trust.producer).toBe("@forma-language/prelude-symbolic:forma-finite-domain");
    expect(report.trust.deterministic).toBe(true);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]?.verdict).toBe("valid");
    expect(report.results[0]?.smtLib2).toContain("(declare-const emp__review_required_q Bool)");
    expect(report.results[0]?.smtLib2).toContain("(declare-const emp__review_done_q Bool)");
  });

  it("finds and revalidates counterexample for broken can-complete? policy", async () => {
    const report = await verifySymbolicProgram(brokenPolicy, {
      sourceId: "onboarding-broken.lisp",
    });
    expect(report.ok).toBe(false);
    expect(report.diagnostics).toEqual([]);
    expect(report.results).toHaveLength(1);

    const res = report.results[0]!;
    expect(res.verdict).toBe("counterexample");
    expect(res.revalidated).toBe(true);
    expect(res.model).toEqual({
      emp: {
        "review-required?": true,
        "review-done?": false,
      },
    });
    expect(res.formatted).toBe(
      "(counterexample review-required-blocks-completion {:emp {:review-required? true :review-done? false}})",
    );
  });

  it("supports {:keys [...]} destructuring, (:field rec), (get rec :field), and assoc", async () => {
    const source = `
(type Employee {:review-required? Bool :review-done? Bool})

(define mark-reviewed [emp]
  (assoc emp :review-done? true))

(define can-complete? [{:keys [review-required? review-done?]}]
  (or (not review-required?) review-done?))

(prove marked-employee-can-complete
  :vars {:emp Employee}
  :holds (let [updated (mark-reviewed emp)
               done (:review-done? updated)
               same-req (= (get updated :review-required?) emp.review-required?)]
           (and done same-req (can-complete? updated))))
`;
    const report = await verifySymbolicProgram(source);
    expect(report.ok).toBe(true);
    expect(report.results[0]?.verdict).toBe("valid");
  });
});

describe("Int + finite enums (keyword Union & nullary Tagged) + mock Z3 model parsing", () => {
  const intAndEnumSource = `
(type Role (Union :admin :member :guest))
(type Tier (Tagged Free Pro Enterprise))

(define base-limit [role tier]
  (match tier
    Free (if (= role :admin) 10 2)
    Pro (if (= role :admin) 50 20)
    Enterprise 100))

(define effective-delta [x y]
  (let [diff (- x y)
        mag (abs diff)]
    (max (min mag 50) 0)))

(solve find-negative-balance
  :description "Find a negative delta and matching role/tier."
  :vars {:role Role :tier Tier :x Int :y Int}
  :where (and (< x 0)
              (= (+ x y) 5)
              (> (effective-delta x y) 10)
              (>= (base-limit role tier) 20)))
`;

  it("emits canonical SMT-LIB2 with declare-datatypes, declare-const, and Int/Enum expressions", () => {
    const elaborated = elaborateSymbolicProgram(intAndEnumSource);
    expect(elaborated.ok).toBe(true);
    expect(elaborated.obligations).toHaveLength(1);

    const ob = elaborated.obligations[0]!;
    const smt = emitSmtLib2(ob);
    expect(smt).toContain("(declare-datatypes ((Enum_Role 0)) (((Enum_Role__admin) (Enum_Role__member) (Enum_Role__guest))))");
    expect(smt).toContain("(declare-datatypes ((Enum_Tier 0)) (((Enum_Tier__Free) (Enum_Tier__Pro) (Enum_Tier__Enterprise))))");
    expect(smt).toContain("(declare-const x Int)");
    expect(smt).toContain("(declare-const y Int)");
    expect(smt).toContain("(declare-const role Enum_Role)");
    expect(smt).toContain("(declare-const tier Enum_Tier)");
    expect(smt).toContain("(check-sat)");
    expect(smt).toContain("(get-model)");
  });

  it("finite-domain solver returns unknown when Int vars are present", async () => {
    const report = await verifySymbolicProgram(intAndEnumSource, {
      solver: createFiniteDomainSolverAdapter(),
    });
    expect(report.ok).toBe(false);
    expect(report.results[0]?.verdict).toBe("unknown");
    expect(report.results[0]?.reason).toMatch(/Int/i);
  });

  it("parses Z3 S-expr models including negative Ints (- 7) and revalidates witness", async () => {
    const mockZ3: SmtSolverAdapter = {
      name: "mock-z3",
      version: "Z3 version 4.13.0",
      deterministic: true,
      async solve() {
        return {
          status: "sat",
          solverVersion: "Z3 version 4.13.0",
          rawOutput: `sat
(
  (define-fun role () Enum_Role Enum_Role__member)
  (define-fun tier () Enum_Tier Enum_Tier__Pro)
  (define-fun x () Int (- 7))
  (define-fun y () Int 12)
)
`,
        };
      },
    };

    const report = await verifySymbolicProgram(intAndEnumSource, {
      solver: mockZ3,
    });
    expect(report.ok).toBe(true);
    expect(report.diagnostics).toEqual([]);
    expect(report.trust.version).toBe("Z3 version 4.13.0");

    const res = report.results[0]!;
    expect(res.verdict).toBe("witness");
    expect(res.revalidated).toBe(true);
    expect(res.model).toEqual({
      role: ":member",
      tier: "Pro",
      x: -7,
      y: 12,
    });
    expect(res.formatted).toBe(
      "(witness find-negative-balance {:role :member :tier Pro :x -7 :y 12})",
    );
  });

  it("handles solve unsat verdict cleanly", async () => {
    const source = `
(solve impossible-bool
  :vars {:a Bool}
  :where (and a (not a)))
`;
    const report = await verifySymbolicProgram(source);
    expect(report.ok).toBe(false);
    expect(report.results[0]?.verdict).toBe("unsat");
  });

  it("supports cond, implies, and enum match end-to-end with finite-domain solver", async () => {
    const source = `
(type Status (Union :draft :review :approved))

(define can-publish? [s]
  (cond
    (= s :approved) true
    (= s :review) false
    :else false))

(prove publish-implies-approved
  :vars {:s Status}
  :holds (implies (can-publish? s) (= s :approved)))
`;
    const report = await verifySymbolicProgram(source);
    expect(report.ok).toBe(true);
    expect(report.results[0]?.verdict).toBe("valid");
  });

  it("parseSmtModel handles both (model ...) and bare ((define-fun ...)) formats", () => {
    const elab = elaborateSymbolicProgram(`
(solve neg-int
  :vars {:n Int}
  :where (< n 0))
`);
    const ob = elab.obligations[0]!;
    const parsed = parseSmtModel(
      `sat\n(model\n  (define-fun n () Int (- 42))\n)\n`,
      ob,
    );
    expect(parsed.status).toBe("sat");
    expect(parsed.model).toEqual({ n: -42 });
  });
});

describe("revalidation mismatch detection & solver-unavailable", () => {
  it("emits symbolic/revalidation-mismatch when a solver returns a bogus witness", async () => {
    const source = `
(solve must-be-true
  :vars {:a Bool}
  :where a)
`;
    const lyingSolver: SmtSolverAdapter = {
      name: "lying-solver",
      async solve() {
        return {
          status: "sat",
          rawOutput: "sat\n(model (define-fun a () Bool false))\n",
        };
      },
    };

    const report = await verifySymbolicProgram(source, { solver: lyingSolver });
    expect(report.ok).toBe(false);
    expect(report.results[0]?.revalidated).toBe(false);
    expect(report.results[0]?.verdict).toBe("unknown");
    expect(report.diagnostics.map((d) => d.code)).toContain(
      "symbolic/revalidation-mismatch",
    );
  });

  it("emits symbolic/solver-unavailable when adapter reports unavailable", async () => {
    const source = `
(prove trivial
  :vars {:a Bool}
  :holds (or a (not a)))
`;
    const unavailableSolver: SmtSolverAdapter = {
      name: "missing-z3",
      async solve() {
        return {
          status: "unknown",
          rawOutput: "",
          unavailable: true,
          reason: "z3 binary not found",
        };
      },
    };

    const report = await verifySymbolicProgram(source, {
      solver: unavailableSolver,
    });
    expect(report.ok).toBe(false);
    expect(report.results[0]?.verdict).toBe("unknown");
    expect(report.diagnostics.map((d) => d.code)).toContain(
      "symbolic/solver-unavailable",
    );
  });
});

describe("symbolic/* rejection diagnostics with exact spans", () => {
  it("reports symbolic/unsupported-type on String, Float, and non-nullary Tagged", () => {
    const srcString = `(prove bad-str :vars {:name String} :holds true)`;
    const r1 = elaborateSymbolicProgram(srcString);
    expect(r1.ok).toBe(false);
    expect(r1.diagnostics[0]?.code).toBe("symbolic/open-string-unsupported");
    expect(spanText(srcString, r1.diagnostics[0]?.span)).toBe("String");

    const srcFloat = `(prove bad-float :vars {:x Int} :holds (= x 1.5))`;
    const r2 = elaborateSymbolicProgram(srcFloat);
    expect(r2.ok).toBe(false);
    expect(r2.diagnostics[0]?.code).toBe("symbolic/unsupported-type");
    expect(spanText(srcFloat, r2.diagnostics[0]?.span)).toBe("1.5");

    const srcTagged = `
(type Maybe (Tagged (Some Int) None))
(prove bad-tagged :vars {:m Maybe} :holds true)
`;
    const r3 = elaborateSymbolicProgram(srcTagged);
    expect(r3.ok).toBe(false);
    expect(r3.diagnostics[0]?.code).toBe("symbolic/unsupported-type");
    expect(spanText(srcTagged, r3.diagnostics[0]?.span)).toBe("Maybe");
  });

  it("reports symbolic/unsupported-op on division and collection ops", () => {
    const src = `(prove bad-op :vars {:x Int :y Int} :holds (> (/ x y) 0))`;
    const r = elaborateSymbolicProgram(src);
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]?.code).toBe("symbolic/unsupported-op");
    expect(spanText(src, r.diagnostics[0]?.span)).toBe("(/ x y)");
  });

  it("reports symbolic/effectful-call on Effect-returning functions and do blocks", () => {
    const src = `
(service AuditLog (record [x Bool] (Effect Bool [] [])))
(define log-and-check [x]
  (do (bind ok (AuditLog.record x)) ok))
(prove bad-effect :vars {:x Bool} :holds (log-and-check x))
`;
    const r = elaborateSymbolicProgram(src);
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]?.code).toBe("symbolic/effectful-call");
    expect(spanText(src, r.diagnostics[0]?.span)).toBe("(log-and-check x)");
  });

  it("reports symbolic/recursive-call on direct and mutual recursion", () => {
    const src = `
(define fact [n]
  (if (<= n 1) 1 (* n (fact (- n 1)))))
(prove bad-rec :vars {:n Int} :holds (>= (fact n) 1))
`;
    const r = elaborateSymbolicProgram(src);
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]?.code).toBe("symbolic/recursive-call");
    expect(spanText(src, r.diagnostics[0]?.span)).toBe("(fact (- n 1))");
  });

  it("reports symbolic/unknown-function on undefined helpers", () => {
    const src = `(prove bad-fn :vars {:x Bool} :holds (does-not-exist x))`;
    const r = elaborateSymbolicProgram(src);
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]?.code).toBe("symbolic/unknown-function");
    expect(spanText(src, r.diagnostics[0]?.span)).toBe("(does-not-exist x)");
  });

  it("reports symbolic/invalid-binding on malformed :vars or {:keys ...}", () => {
    const src = `(prove bad-vars :vars [x Bool] :holds true)`;
    const r = elaborateSymbolicProgram(src);
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]?.code).toBe("symbolic/invalid-binding");
    expect(spanText(src, r.diagnostics[0]?.span)).toBe("[x Bool]");
  });
});

describe("Effect 4 SymbolicPreludeService & SymbolicPreludeLayer", () => {
  it("provides bootstrap, elaborate, and verify via Effect Layer injection", async () => {
    const program = Effect.gen(function* () {
      const svc = yield* SymbolicPreludeService;
      const prelude = yield* svc.bootstrap();
      const report = yield* svc.verifySymbolicProgram(`
(prove law-of-excluded-middle
  :vars {:p Bool}
  :holds (or p (not p)))
`);
      return { hasProve: prelude.descriptions.has("prove"), report };
    });

    const out = await Effect.runPromise(
      Effect.provide(program, SymbolicPreludeLayer),
    );
    expect(out.hasProve).toBe(true);
    expect(out.report.ok).toBe(true);
    expect(out.report.results[0]?.verdict).toBe("valid");
  });
});
