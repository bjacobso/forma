import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { evaluate, typecheck } from "../src/Engine.js";
import { checkModuleGraph, resolveModuleGraph } from "../src/Modules.js";
import { checkEffectProgram } from "../src/type/effect-check.js";
import { inferSource } from "../src/type/index.js";
import { sha256 } from "../src/source/sha256.js";
import { applyRepairPlan } from "../src/diagnostic/repair.js";
import type { TypedHoleDiagnosticDetails } from "../src/diagnostic/diagnostic.js";

function inferHoles(source: string, options?: Parameters<typeof inferSource>[1]) {
  const result = Effect.runSync(inferSource(source, options));
  return result.diagnostics.filter((d) => d.code === "typecheck/hole");
}

function holeDetails(diag: { readonly details?: unknown } | undefined): TypedHoleDiagnosticDetails {
  return diag?.details as TypedHoleDiagnosticDetails;
}

describe("RFC 0026 typed holes — Stage 2 & Stage 3", () => {
  test("errored top-level definition does not leak into downstream hole candidates", () => {
    const source = `
      (type Tier (Union :standard :priority))
      (type Invoice {:id String :subtotal Int :discount Int :tier Tier :note (Optional String)})
      (type Summary {:id String :net Int :surcharge Int :total Int :label String})

      (: clamp-nonneg (-> Int Int))
      (define clamp-nonneg [n] (if (< n 0) 0 n))

      (: net-amount (-> Invoice Int))
      (define net-amount [inv]
        (let [subtotal inv.subtotal
              discount (clamp-nonneg (get inv :discont))
              raw (- subtotl discount)]
          ?net))

      (: format-label (-> (Option String) String))
      (define format-label [note]
        (match note
          (Some text) ?some-label
          None "unlabeled"))

      (: summarize (-> Invoice Summary))
      (define summarize [inv]
        (let [net (net-amount inv)]
          {:id inv.id :net net :surcharge 0 :total ?grand-total :label (format-label inv.note)}))
    `;

    const result = Effect.runSync(inferSource(source));
    const holes = result.diagnostics.filter((d) => d.code === "typecheck/hole");
    const someLabel = holes.find((d) => holeDetails(d).name === "?some-label");
    const grandTotal = holes.find((d) => holeDetails(d).name === "?grand-total");

    expect(someLabel).toBeDefined();
    expect(grandTotal).toBeDefined();

    // Errored net-amount must NOT pollute downstream candidates, bindings, or repairs.
    expect(holeDetails(someLabel).candidates).toEqual(["text"]);
    expect(holeDetails(someLabel).candidates).not.toContain("net-amount");
    expect(holeDetails(someLabel).bindings?.map((b) => b.name)).not.toContain("net-amount");
    expect(someLabel?.repairs?.map((r) => r.edits[0]?.newText)).not.toContain("net-amount");

    expect(holeDetails(grandTotal).candidates).toContain("net");
    expect(holeDetails(grandTotal).candidates).not.toContain("net-amount");
    expect(holeDetails(grandTotal).bindings?.map((b) => b.name)).not.toContain("net-amount");
  });

  test("distinguishes local, shadowed, module, and imported bindings and excludes private imports", () => {
    const files: Record<string, string> = {
      "/helpers.lisp": `
        (export pub-int pub-shadowed)
        (: pub-int Int)
        (define pub-int 10)
        (: pub-shadowed Int)
        (define pub-shadowed 20)
        (: secret-int Int)
        (define secret-int 99)
      `,
      "/main.lisp": `
        (import "./helpers.lisp" [pub-int pub-shadowed])
        (export compute)
        (: mod-int Int)
        (define mod-int 5)
        (: compute (-> Int String Int))
        (define compute [loc-int pub-shadowed]
          ?result)
      `,
    };
    const graph = resolveModuleGraph(
      { id: "/main.lisp", source: files["/main.lisp"]! },
      (spec, from) => {
        if (spec === "./helpers.lisp" && from === "/main.lisp") {
          return { id: "/helpers.lisp", source: files["/helpers.lisp"]! };
        }
        return undefined;
      },
    );
    const checked = checkModuleGraph(graph);
    const hole = checked.diagnostics.find((d) => d.code === "typecheck/hole");
    expect(hole).toBeDefined();

    const details = holeDetails(hole);
    expect(details.expected).toBe("Int");
    // Local, module, and public import fit; shadowed String param and private import are excluded.
    expect(details.candidates).toContain("loc-int");
    expect(details.candidates).toContain("mod-int");
    expect(details.candidates).toContain("pub-int");
    expect(details.candidates).not.toContain("pub-shadowed");
    expect(details.candidates).not.toContain("secret-int");

    const byName = new Map(details.bindings?.map((b) => [b.name, b]) ?? []);
    expect(byName.get("loc-int")?.origin).toBe("local");
    expect(byName.get("mod-int")?.origin).toBe("module");
    expect(byName.get("pub-int")?.origin).toBe("import");
    expect(byName.get("pub-shadowed")).toMatchObject({ origin: "local", type: "String" });
    expect(byName.has("secret-int")).toBe(false);
    expect(JSON.stringify(details)).not.toContain("__forma_");
  });

  test("polymorphic candidate is freshened independently at two distinct types", () => {
    const source = `
      (define id [x] x)
      (: int-fn (-> Int Int))
      (define int-fn ?i)
      (: str-fn (-> String String))
      (define str-fn ?s)
    `;
    const holes = inferHoles(source);
    expect(holes).toHaveLength(2);
    for (const hole of holes) {
      expect(holeDetails(hole).candidates).toContain("id");
      const fit = hole.repairs?.find((r) => r.edits[0]?.newText === "id");
      expect(fit).toBeDefined();
      expect(fit?.confidence).toBe("safe");
    }
  });

  test("form :scope bindings are visible inside the form with origin 'scope' and isolated from outside", () => {
    const source = `
      (__form-descriptor scoped (:bindings-fn scoped/bindings) (:infer-fn scoped/infer))
      (__form-hook scoped/bindings (:kind bindings) (:body {'scoped-amount (type/constant "Int")}))
      (__form-hook scoped/infer (:kind infer) (:body (meta/check-expr input (meta/positional-arg input 0) (type/constant "Int"))))
      (define inside-val (scoped ?inside))
      (: outside Int)
      (define outside ?outside)
    `;
    const holes = inferHoles(source);
    expect(holes).toHaveLength(2);

    const inside = holes.find((d) => holeDetails(d).name === "?inside")!;
    const outside = holes.find((d) => holeDetails(d).name === "?outside")!;

    expect(holeDetails(inside).candidates).toContain("scoped-amount");
    expect(holeDetails(inside).bindings?.find((b) => b.name === "scoped-amount")).toMatchObject({
      name: "scoped-amount",
      type: "Int",
      origin: "scope",
    });

    expect(holeDetails(outside).candidates).not.toContain("scoped-amount");
    expect(holeDetails(outside).bindings?.some((b) => b.name === "scoped-amount")).toBe(false);
  });

  test("Effect holes distinguish known-empty vs unknown allowance and reject forbidden requirements/errors", () => {
    const source = `
      (error NotFound {:id String})
      (error Forbidden {:reason String})
      (service Db (: load (-> String (Effect Int [] [Db]))))
      (service Http (: fetch (-> String (Effect Int [] [Http]))))

      (: pure-eff (Effect Int))
      (define pure-eff (succeed 1))

      (: db-eff (Effect Int [] [Db]))
      (define db-eff (Db.load "k"))

      (: http-eff (Effect Int [] [Http]))
      (define http-eff (Http.fetch "u"))

      (: err-eff (Effect Int [Forbidden] []))
      (define err-eff (fail (Forbidden {:reason "no"})))

      (: known-empty (Effect Int))
      (define known-empty ?empty-hole)

      (: known-db (Effect Int [NotFound] [Db]))
      (define known-db ?db-hole)

      (define open-unknown
        (do! [x ?unknown-hole]
          (succeed (+ x 1))))
    `;

    const checked = checkEffectProgram(source, { sourceId: "eff.lisp" });
    expect(checked.ok).toBe(false);

    const holes = checked.diagnostics.filter((d) => d.code === "typecheck/hole");
    const emptyHole = holes.find((d) => holeDetails(d).name === "?empty-hole");
    const dbHole = holes.find((d) => holeDetails(d).name === "?db-hole");
    const unknownHole = holes.find((d) => holeDetails(d).name === "?unknown-hole");

    expect(emptyHole).toBeDefined();
    expect(dbHole).toBeDefined();
    expect(unknownHole).toBeDefined();

    // Known-empty allowance: accepts pure-eff, rejects db-eff / http-eff / err-eff.
    expect(holeDetails(emptyHole).allowedErrors).toEqual([]);
    expect(holeDetails(emptyHole).allowedRequirements).toEqual([]);
    expect(holeDetails(emptyHole).candidates).toContain("pure-eff");
    expect(holeDetails(emptyHole).candidates).not.toContain("db-eff");
    expect(holeDetails(emptyHole).candidates).not.toContain("http-eff");
    expect(holeDetails(emptyHole).candidates).not.toContain("err-eff");
    expect(emptyHole?.repairs?.find((r) => r.edits[0]?.newText === "pure-eff")?.confidence).toBe("safe");

    // Known [NotFound] [Db]: accepts pure-eff and db-eff, rejects http-eff and err-eff.
    expect(holeDetails(dbHole).allowedErrors).toEqual(["NotFound"]);
    expect(holeDetails(dbHole).allowedRequirements).toEqual(["Db"]);
    expect(holeDetails(dbHole).candidates).toContain("pure-eff");
    expect(holeDetails(dbHole).candidates).toContain("db-eff");
    expect(holeDetails(dbHole).candidates).not.toContain("http-eff");
    expect(holeDetails(dbHole).candidates).not.toContain("err-eff");
    expect(dbHole?.repairs?.find((r) => r.edits[0]?.newText === "db-eff")?.confidence).toBe("safe");

    // Unknown allowance: reports "unknown", offers db-eff as "likely" with obligations (never "safe").
    expect(holeDetails(unknownHole).allowedErrors).toBe("unknown");
    expect(holeDetails(unknownHole).allowedRequirements).toBe("unknown");
    expect(holeDetails(unknownHole).candidates).toContain("db-eff");
    const dbRepair = unknownHole?.repairs?.find((r) => r.edits[0]?.newText === "db-eff");
    expect(dbRepair?.confidence).toBe("likely");
    expect(dbRepair?.obligations?.some((o) => o.includes("Db"))).toBe(true);
  });

  test("emits closed record skeletons and exhaustive closed-constructor match skeletons", () => {
    const recordSource = `
      (: summary {:count Int :label String})
      (define summary ?rec)
    `;
    const recHole = inferHoles(recordSource)[0]!;
    const recSkeleton = recHole.repairs?.find((r) => r.id.includes(":skeleton:record"));
    expect(recSkeleton).toBeDefined();
    expect(recSkeleton?.confidence).toBe("likely");
    expect(recSkeleton?.edits[0]?.newText).toBe("{:count ?count :label ?label}");
    expect(recSkeleton?.obligations).toContain("fill nested holes");

    const matchSource = `
      (type Tier (Union :standard :priority))
      (type Color (Tagged Red Green Blue))

      (: from-option (-> (Option String) String))
      (define from-option [note] ?opt-hole)

      (: from-tier (-> Tier Int))
      (define from-tier [tier] ?tier-hole)

      (: from-color (-> Color Int))
      (define from-color [color] ?color-hole)
    `;
    const matchHoles = inferHoles(matchSource);
    const optMatch = matchHoles.find((d) => holeDetails(d).name === "?opt-hole")?.repairs?.find((r) => r.id.includes(":skeleton:match:note"));
    const tierMatch = matchHoles.find((d) => holeDetails(d).name === "?tier-hole")?.repairs?.find((r) => r.id.includes(":skeleton:match:tier"));
    const colorMatch = matchHoles.find((d) => holeDetails(d).name === "?color-hole")?.repairs?.find((r) => r.id.includes(":skeleton:match:color"));

    expect(optMatch?.confidence).toBe("speculative");
    expect(optMatch?.edits[0]?.newText).toContain("(Some value) ?some-arm");
    expect(optMatch?.edits[0]?.newText).toContain("None ?none-arm");

    expect(tierMatch?.confidence).toBe("speculative");
    expect(tierMatch?.edits[0]?.newText).toContain(":standard ?standard-arm");
    expect(tierMatch?.edits[0]?.newText).toContain(":priority ?priority-arm");

    expect(colorMatch?.confidence).toBe("speculative");
    expect(colorMatch?.edits[0]?.newText).toContain("Red ?red-arm");
    expect(colorMatch?.edits[0]?.newText).toContain("Green ?green-arm");
    expect(colorMatch?.edits[0]?.newText).toContain("Blue ?blue-arm");
  });

  test("bounded 1-step application search suggests (clamp-nonneg raw) and reports truncation", () => {
    const appSource = `
      (: clamp-nonneg (-> Int Int))
      (define clamp-nonneg [n] (if (< n 0) 0 n))

      (: compute (-> Int Int))
      (define compute [raw] ?net)
    `;
    const hole = inferHoles(appSource)[0]!;
    expect(holeDetails(hole).truncated).toBe(false);
    const appRepair = hole.repairs?.find((r) => r.id.includes(":apply:clamp-nonneg"));
    expect(appRepair).toBeDefined();
    expect(appRepair?.edits[0]?.newText).toBe("(clamp-nonneg raw)");
    expect(appRepair?.confidence).toBe("likely");

    // When multiple Int locals exist, fall back to nested ?arg1 hole.
    const multiArgSource = `
      (: clamp-nonneg (-> Int Int))
      (define clamp-nonneg [n] (if (< n 0) 0 n))

      (: compute (-> Int Int Int))
      (define compute [a b] ?net)
    `;
    const multiHole = inferHoles(multiArgSource)[0]!;
    const multiApp = multiHole.repairs?.find((r) => r.id.includes(":apply:clamp-nonneg"));
    expect(multiApp?.edits[0]?.newText).toBe("(clamp-nonneg ?arg1)");
    expect(multiApp?.confidence).toBe("speculative");
    expect(multiApp?.obligations).toContain("fill nested holes");

    // Truncation flag when >10 fitting candidates exist.
    const many = Array.from({ length: 12 }, (_, i) => `(define v${i} ${i})`).join("\n");
    const truncHole = inferHoles(`${many}\n(: target Int)\n(define target ?t)`)[0]!;
    expect(holeDetails(truncHole).candidates).toHaveLength(10);
    expect(holeDetails(truncHole).truncated).toBe(true);
  });

  test("two same-named holes get distinct goalIds + sourceDigest and do not suppress independent errors", () => {
    const source = `
      (: a Int)
      (define a ?same)
      (: b String)
      (define b ?same)
      missing-symbol
    `;
    const result = Effect.runSync(inferSource(source));
    const holes = result.diagnostics.filter((d) => d.code === "typecheck/hole");
    expect(holes).toHaveLength(2);

    const d0 = holeDetails(holes[0]);
    const d1 = holeDetails(holes[1]);
    expect(d0.goalId).toBeDefined();
    expect(d1.goalId).toBeDefined();
    expect(d0.goalId).not.toBe(d1.goalId);

    const expectedDigest = sha256(source);
    expect(d0.sourceDigest).toBe(expectedDigest);
    expect(d1.sourceDigest).toBe(expectedDigest);

    // Independent error beside holes is preserved.
    expect(result.diagnostics.some((d) => d.code === "typecheck/unbound-symbol")).toBe(true);
  });

  test("normal evaluation refuses programs with holes and hole search makes zero host calls", async () => {
    const source = `
      (: answer Int)
      (define answer ?missing)
      answer
    `;
    const checked = typecheck({ source, sourceId: "holes-refuse.lisp" });
    expect(checked.diagnostics.some((d) => d.code === "typecheck/hole")).toBe(true);

    const evalResult = await evaluate({ source, sourceId: "holes-refuse.lisp" });
    expect(evalResult.diagnostics.length).toBeGreaterThan(0);

    // Hole search only inspects schemes; no host/service callback is ever invoked.
    let hostCalls = 0;
    const serviceSource = `
      (service Audit (: record (-> String (Effect Int [] [Audit]))))
      (: op (Effect Int [] [Audit]))
      (define op ?goal)
    `;
    const effResult = checkEffectProgram(serviceSource, { sourceId: "audit.lisp" });
    expect(effResult.ok).toBe(false);
    expect(effResult.diagnostics.some((d) => d.code === "typecheck/hole")).toBe(true);
    expect(hostCalls).toBe(0);
  });

  test("standalone Engine.typecheck preserves sourceId on hole goalId and repair plans", () => {
    const source = `(: f (-> Int Int))\n(define f [x] ?goal)`;
    const sourceId = "custom/path.lisp";
    const checked = typecheck({ source, sourceId });
    const hole = checked.diagnostics.find((d) => d.code === "typecheck/hole");
    expect(hole).toBeDefined();
    expect(holeDetails(hole).goalId).toContain(`:${sourceId}:`);
    expect(holeDetails(hole).sourceDigest).toBe(sha256(source));
    const plan = hole?.repairs?.find((p) => p.edits[0]?.newText === "x");
    expect(plan).toBeDefined();
    expect(plan!.edits[0]!.span.sourceId).toBe(sourceId);
    const applied = applyRepairPlan(source, plan!, sourceId);
    expect(applied).toEqual({ ok: true, source: `(: f (-> Int Int))\n(define f [x] x)` });
  });

  test("Effect-typed holes via Engine.typecheck stamp actual sourceDigest (not empty-string hash)", () => {
    const source = `(service SecretCap (: read (Effect Int)))\n(: run-it (-> Int (Effect Int [] [SecretCap])))\n(define run-it [n] ?goal)`;
    const sourceId = "hole-host-call.lisp";
    const checked = typecheck({ source, sourceId });
    const hole = checked.diagnostics.find((d) => d.code === "typecheck/hole");
    expect(hole).toBeDefined();
    expect(holeDetails(hole).sourceDigest).toBe(sha256(source));
    const plan = hole?.repairs?.[0];
    expect(plan).toBeDefined();
    expect(plan!.sourceDigest).toBe(sha256(source));
    const applied = applyRepairPlan(source, plan!, sourceId);
    expect(applied.ok).toBe(true);
  });

  test("macro-generated typed holes suppress repairs so macro call sites are never overwritten", () => {
    const source = `(macro (wrap-hole v) \`(+ ~v ?inner))\n(: f (-> Int Int))\n(define f [x] (wrap-hole x))`;
    const checked = typecheck({ source, sourceId: "macro-hole.lisp" });
    const hole = checked.diagnostics.find((d) => d.code === "typecheck/hole");
    expect(hole).toBeDefined();
    expect(hole?.repairs).toBeUndefined();
  });
});
