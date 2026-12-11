import { describe, expect, test } from "vitest";
import {
  applyRepairPlan,
  computeSourceDigest,
  diagnosticCatalog,
  isSafeAutoApply,
  type RepairPlan,
} from "../src/Diagnostic.js";
import { typecheck as checkSource } from "../src/Engine.js";
import {
  ModuleError,
  checkModuleGraph,
  resolveModuleGraph,
  sourceModuleResolver,
} from "../src/Modules.js";

describe("repair engine primitives", () => {
  test("computeSourceDigest produces deterministic SHA-256 hex digests", () => {
    expect(computeSourceDigest("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(computeSourceDigest("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(computeSourceDigest("(+ 1 2)")).toBe(computeSourceDigest("(+ 1 2)"));
    expect(computeSourceDigest("(+ 1 2)")).not.toBe(computeSourceDigest("(+ 1 3)"));
  });

  test("isSafeAutoApply enforces the Lom safety axiom", () => {
    const safePlan: RepairPlan = {
      id: "safe-1",
      title: "Safe edit",
      confidence: "safe",
      edits: [{ span: { sourceId: "a.lisp", startOffset: 0, endOffset: 3 }, newText: "foo" }],
    };
    expect(isSafeAutoApply(safePlan)).toBe(true);
    expect(isSafeAutoApply({ ...safePlan, obligations: [] })).toBe(true);
    expect(isSafeAutoApply({ ...safePlan, obligations: ["fill ?hole"] })).toBe(false);
    expect(isSafeAutoApply({ ...safePlan, confidence: "likely" })).toBe(false);
    expect(isSafeAutoApply({ ...safePlan, confidence: "speculative" })).toBe(false);
  });

  test("applyRepairPlan applies multiple non-overlapping edits atomically end-to-start", () => {
    const source = "(defn add [a b] (+ a b))";
    const plan: RepairPlan = {
      id: "multi",
      title: "Rename defn and wrap",
      confidence: "safe",
      sourceDigest: computeSourceDigest(source),
      edits: [
        { span: { sourceId: "a.lisp", startOffset: 1, endOffset: 5 }, newText: "define" },
        { span: { sourceId: "a.lisp", startOffset: 23, endOffset: 23 }, newText: " " },
      ],
    };
    const result = applyRepairPlan(source, plan, "a.lisp");
    expect(result).toEqual({ ok: true, source: "(define add [a b] (+ a b) )" });
  });

  test("applyRepairPlan rejects stale source digests", () => {
    const original = "(defn f [x] x)";
    const modified = "(defn f [x] (+ x 1))";
    const plan: RepairPlan = {
      id: "stale",
      title: "Replace defn",
      confidence: "safe",
      sourceDigest: computeSourceDigest(original),
      edits: [{ span: { sourceId: "a.lisp", startOffset: 1, endOffset: 5 }, newText: "define" }],
    };
    const result = applyRepairPlan(modified, plan, "a.lisp");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("repair/stale-source");
      diagnosticCatalog.assertKnown({ code: result.code });
    }
  });

  test("applyRepairPlan rejects overlapping edits", () => {
    const source = "(+ 10 20)";
    const plan: RepairPlan = {
      id: "overlap",
      title: "Overlapping edits",
      confidence: "likely",
      edits: [
        { span: { sourceId: "a.lisp", startOffset: 1, endOffset: 6 }, newText: "a" },
        { span: { sourceId: "a.lisp", startOffset: 4, endOffset: 8 }, newText: "b" },
      ],
    };
    const result = applyRepairPlan(source, plan, "a.lisp");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("repair/overlapping-edits");
      diagnosticCatalog.assertKnown({ code: result.code });
    }
  });

  test("applyRepairPlan rejects out-of-bounds and source-mismatch edits", () => {
    const source = "(+ 1 2)";
    const oob = applyRepairPlan(source, {
      id: "oob",
      title: "OOB",
      confidence: "likely",
      edits: [{ span: { sourceId: "a.lisp", startOffset: 0, endOffset: 99 }, newText: "x" }],
    });
    expect(oob.ok).toBe(false);
    if (!oob.ok) {
      expect(oob.code).toBe("repair/out-of-bounds");
      diagnosticCatalog.assertKnown({ code: oob.code });
    }

    const mismatch = applyRepairPlan(
      source,
      {
        id: "mismatch",
        title: "Mismatch",
        confidence: "likely",
        edits: [{ span: { sourceId: "other.lisp", startOffset: 0, endOffset: 1 }, newText: "(" }],
      },
      "a.lisp",
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.code).toBe("repair/source-mismatch");
      diagnosticCatalog.assertKnown({ code: mismatch.code });
    }
  });
});

describe("P0 diagnostic repair plan producers", () => {
  test("typecheck/missing-field emits a repair plan for keyword and dot-access typos", () => {
    const source = `
(type Line {:subtotal Int :discount Int})
(: net (-> Line Int))
(define net [item] (- (get item :subtotal) (get item :discont)))
`;
    const checked = checkSource({ source, sourceId: "billing.lisp" });
    const diag = checked.diagnostics.find((d) => d.code === "typecheck/missing-field");
    expect(diag).toBeDefined();
    expect(diag?.fix?.length).toBe(1);
    expect(diag?.repairs?.length).toBeGreaterThanOrEqual(1);
    const plan = diag!.repairs![0]!;
    expect(plan.confidence).toBe("safe");
    expect(plan.sourceDigest).toBe(computeSourceDigest(source));
    expect(isSafeAutoApply(plan)).toBe(true);

    const applied = applyRepairPlan(source, plan, "billing.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.source).toContain(":discount");
      const rechecked = checkSource({ source: applied.source, sourceId: "billing.lisp" });
      expect(rechecked.diagnostics).toEqual([]);
    }

    // Dot-access typo
    const dotSource = `
(type Line {:subtotal Int :discount Int})
(: net (-> Line Int))
(define net [item] (- item.subtotal item.discont))
`;
    const dotChecked = checkSource({ source: dotSource, sourceId: "billing.lisp" });
    const dotDiag = dotChecked.diagnostics.find((d) => d.code === "typecheck/missing-field");
    expect(dotDiag?.repairs?.length).toBeGreaterThanOrEqual(1);
    const dotApplied = applyRepairPlan(dotSource, dotDiag!.repairs![0]!, "billing.lisp");
    expect(dotApplied.ok).toBe(true);
    if (dotApplied.ok) {
      expect(dotApplied.source).toContain("item.discount");
      expect(checkSource({ source: dotApplied.source, sourceId: "billing.lisp" }).diagnostics).toEqual([]);
    }
  });

  test("typecheck/unbound-symbol emits likely repair plans for typo candidates", () => {
    const source = `
(: total (-> Int Int Int))
(define total [subtotal discount] (- subtotl discount))
`;
    const checked = checkSource({ source, sourceId: "billing.lisp" });
    const diag = checked.diagnostics.find((d) => d.code === "typecheck/unbound-symbol");
    expect(diag).toBeDefined();
    expect(diag?.fix?.length).toBe(1);
    expect(diag?.repairs?.length).toBeGreaterThanOrEqual(1);
    const plan = diag!.repairs![0]!;
    expect(plan.confidence).toBe("likely");
    expect(plan.sourceDigest).toBe(computeSourceDigest(source));

    const applied = applyRepairPlan(source, plan, "billing.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(checkSource({ source: applied.source, sourceId: "billing.lisp" }).diagnostics).toEqual([]);
    }
  });

  test("surface/invalid-form emits a safe repair plan for defn -> define", () => {
    const source = `(defn double [x] (+ x x))`;
    const checked = checkSource({ source, sourceId: "math.lisp" });
    const diag = checked.diagnostics.find((d) => d.code === "surface/invalid-form");
    expect(diag).toBeDefined();
    expect(diag?.fix?.length).toBe(1);
    expect(diag?.repairs?.length).toBe(1);
    const plan = diag!.repairs![0]!;
    expect(plan.confidence).toBe("safe");
    expect(isSafeAutoApply(plan)).toBe(true);

    const applied = applyRepairPlan(source, plan, "math.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.source).toBe(`(define double [x] (+ x x))`);
      expect(checkSource({ source: applied.source, sourceId: "math.lisp" }).diagnostics).toEqual([]);
    }
  });

  test("typecheck/type-mismatch emits safe repair for nil -> None when Option<T> is expected", () => {
    const source = `
(: note (-> Bool (Option String)))
(define note [ok] (if ok (Some "ok") nil))
`;
    const checked = checkSource({ source, sourceId: "opt.lisp" });
    const diag = checked.diagnostics.find((d) => d.code === "typecheck/type-mismatch");
    expect(diag).toBeDefined();
    expect(diag?.repairs?.length).toBe(1);
    const plan = diag!.repairs![0]!;
    expect(plan.confidence).toBe("safe");
    expect(isSafeAutoApply(plan)).toBe(true);

    const applied = applyRepairPlan(source, plan, "opt.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.source).toContain("None");
      expect(checkSource({ source: applied.source, sourceId: "opt.lisp" }).diagnostics).toEqual([]);
    }
  });

  test("typecheck/type-mismatch emits likely repair for integral Float literal where Int is expected", () => {
    const source = `
(: weight (-> Int Int))
(define weight [x] (+ x 1))
(weight 800.0)
`;
    const checked = checkSource({ source, sourceId: "ship.lisp" });
    const diag = checked.diagnostics.find((d) => d.code === "typecheck/type-mismatch");
    expect(diag).toBeDefined();
    expect(diag?.repairs?.length).toBe(1);
    const plan = diag!.repairs![0]!;
    expect(plan.confidence).toBe("likely");

    const applied = applyRepairPlan(source, plan, "ship.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.source).toContain("(weight 800)");
      expect(checkSource({ source: applied.source, sourceId: "ship.lisp" }).diagnostics).toEqual([]);
    }

    // Non-integral Float literal should NOT emit an Int replacement repair
    const nonIntegral = `
(: weight (-> Int Int))
(define weight [x] (+ x 1))
(weight 10.5)
`;
    const nonIntegralDiag = checkSource({ source: nonIntegral, sourceId: "ship.lisp" })
      .diagnostics.find((d) => d.code === "typecheck/type-mismatch");
    expect(nonIntegralDiag).toBeDefined();
    expect(nonIntegralDiag?.repairs).toBeUndefined();
  });

  test("typecheck/type-mismatch does NOT emit repairs for macro-generated literals", () => {
    const source = `
(macro (bad-nil) \`nil)
(: f (-> Int (Option String)))
(define f [x] (bad-nil))
`;
    const checked = checkSource({ source, sourceId: "mac.lisp" });
    const diag = checked.diagnostics.find((d) => d.code === "typecheck/type-mismatch");
    expect(diag).toBeDefined();
    expect(diag?.repairs).toBeUndefined();
  });
});

describe("P1 diagnostic repair plan producers", () => {
  test("mechanics/undeclared-error emits a repair patching the Effect signature", () => {
    const source = `
(error OutOfStock {:sku String})
(: reserve (-> String (Effect Int [] [])))
(define reserve [sku]
  (fail (OutOfStock {:sku sku})))
`;
    const checked = checkSource({ source, sourceId: "checkout.lisp" });
    const diag = checked.diagnostics.find((d) => d.code === "mechanics/undeclared-error");
    expect(diag).toBeDefined();
    expect(diag?.repairs?.length).toBe(1);
    const plan = diag!.repairs![0]!;
    expect(plan.confidence).toBe("likely");

    const applied = applyRepairPlan(source, plan, "checkout.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.source).toContain("(Effect Int [OutOfStock] [])");
      expect(checkSource({ source: applied.source, sourceId: "checkout.lisp" }).diagnostics).toEqual([]);
    }
  });

  test("mechanics/undeclared-requirement emits a repair patching the Effect signature", () => {
    const source = `
(service Inventory
  (: reserve (-> String (Effect Int [] []))))
(: checkout (-> String (Effect Int [] [])))
(define checkout [sku]
  (do! [n (Inventory.reserve sku)]
    n))
`;
    const checked = checkSource({ source, sourceId: "checkout.lisp" });
    const diag = checked.diagnostics.find((d) => d.code === "mechanics/undeclared-requirement");
    expect(diag).toBeDefined();
    expect(diag?.repairs?.length).toBe(1);
    const plan = diag!.repairs![0]!;
    expect(plan.confidence).toBe("likely");

    const applied = applyRepairPlan(source, plan, "checkout.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.source).toContain("(Effect Int [] [Inventory])");
      expect(checkSource({ source: applied.source, sourceId: "checkout.lisp" }).diagnostics).toEqual([]);
    }
  });

  test("module/not-found emits a sibling-file repair plan", () => {
    const files = [
      { id: "/app/pricing.lisp", source: "(export fee)\n(define fee [x] (+ x 1))\n" },
      { id: "/app/main.lisp", source: `(import "./prices.lisp" [fee])\n(fee 10)\n` },
    ];
    let caught: ModuleError | undefined;
    try {
      resolveModuleGraph(files[1]!, sourceModuleResolver(files));
    } catch (error) {
      if (error instanceof ModuleError) caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught!.diagnostic.code).toBe("module/not-found");
    expect(caught!.diagnostic.repairs?.length).toBeGreaterThanOrEqual(1);
    const plan = caught!.diagnostic.repairs![0]!;
    expect(plan.confidence).toBe("likely");

    const applied = applyRepairPlan(files[1]!.source, plan, "/app/main.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.source).toContain(`"./pricing.lisp"`);
      const fixedFiles = [files[0]!, { id: "/app/main.lisp", source: applied.source }];
      const graph = resolveModuleGraph(fixedFiles[1]!, sourceModuleResolver(fixedFiles));
      expect(checkModuleGraph(graph).ok).toBe(true);
    }
  });

  test("module/private-export emits structured details/help and a cross-file export repair plan", () => {
    const modelSource = `(export Mode State)
(type Mode (Union :std :express))
(type State (Union :open :closed))
(type Parcel {:grams Int})
`;
    const mainSource = `(import "./model.lisp" [Mode Parcel])
(: weight (-> Parcel Int))
(define weight [p] p.grams)
`;
    const files = [
      { id: "/app/model.lisp", source: modelSource },
      { id: "/app/main.lisp", source: mainSource },
    ];
    let caught: ModuleError | undefined;
    try {
      resolveModuleGraph(files[1]!, sourceModuleResolver(files));
    } catch (error) {
      if (error instanceof ModuleError) caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught!.diagnostic.code).toBe("module/private-export");
    expect(caught!.diagnostic.details).toMatchObject({
      module: "/app/model.lisp",
      name: "Parcel",
      exported: ["Mode", "State"],
      definedLocally: true,
    });
    expect(caught!.diagnostic.help).toContain("Parcel");
    expect(caught!.diagnostic.repairs?.length).toBe(1);
    const plan = caught!.diagnostic.repairs![0]!;
    expect(plan.confidence).toBe("likely");
    expect(plan.sourceDigest).toBe(computeSourceDigest(modelSource));

    const applied = applyRepairPlan(modelSource, plan, "/app/model.lisp");
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.source).toContain("(export Mode State Parcel)");
      const fixedFiles = [
        { id: "/app/model.lisp", source: applied.source },
        files[1]!,
      ];
      const graph = resolveModuleGraph(fixedFiles[1]!, sourceModuleResolver(fixedFiles));
      expect(checkModuleGraph(graph).ok).toBe(true);
    }
  });
});
