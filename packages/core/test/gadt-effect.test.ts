import { describe, expect, test } from "vitest";
import { Schema } from "effect";
import ts from "typescript";
import { resolve } from "node:path";
import { generateEffectProgram } from "../src/mechanics/elaborate.js";
import { runEffectProgram } from "../src/mechanics/effect-runner.js";

function typecheckGeneratedTs(code: string): readonly string[] {
  const file = resolve(import.meta.dirname, "generated-gadt-effect.ts");
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const originalGetSourceFile = host.getSourceFile;
  const originalFileExists = host.fileExists;
  host.fileExists = (name) => name === file || originalFileExists(name);
  host.getSourceFile = (name, languageVersionOrOptions, onError, shouldCreateNewSourceFile) =>
    name === file
      ? ts.createSourceFile(name, code, ts.ScriptTarget.ESNext)
      : originalGetSourceFile(name, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
  return ts
    .getPreEmitDiagnostics(ts.createProgram([file], options, host))
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

const gadtOrderEffectProgram = `
(import "forma:effect" [pure])

(type (Order s)
  (Tagged
    (Draft   {:id String :total Int}                   :returns (Order :draft))
    (Paid    {:id String :total Int :receipt String}   :returns (Order :paid))
    (Shipped {:id String :tracking String}             :returns (Order :shipped))))

(error CarrierError {:reason String})

(service Carrier
  (: dispatch (-> String (Effect String [CarrierError] []))))

(: pay (-> (Order :draft) String (Order :paid)))
(define pay [order receipt]
  (match order
    (Draft {:id id :total total})
    (Paid {:id id :total total :receipt receipt})))

(: ship (-> (Order :paid) (Effect (Order :shipped) [CarrierError] [Carrier.dispatch])))
(define ship [order]
  (match order
    (Paid {:id id :receipt _})
    (do! [tracking (Carrier.dispatch id)]
      (pure (Shipped {:id id :tracking tracking})))))

(: order-id (-> (Order s) String))
(define order-id [order]
  (match order
    (Draft {:id id}) id
    (Paid {:id id}) id
    (Shipped {:id id}) id))

(layer CarrierMock :provides Carrier
  (define dispatch [id] (pure (str "TRK-" id))))
`;

describe("GADT and existential Effect elaboration", () => {
  test("elaborates indexed GADT state machine into strict Effect 4 TypeScript and JSON Schema", () => {
    const gen = generateEffectProgram(gadtOrderEffectProgram);
    expect(gen.diagnostics).toEqual([]);
    expect(gen.ok).toBe(true);
    const code = gen.code ?? "";
    expect(code).toContain("export const Order = Schema.Union([");
    expect(code).toContain("export type Order<S = unknown> =");
    expect(code).toContain('["paid"] extends [S]');
    expect(code).toContain('order: Order<"paid"');
    expect(code).toContain('Effect.Effect<Order<"shipped">, CarrierError, Carrier>');

    expect(typecheckGeneratedTs(code)).toEqual([]);

    // Runtime Effect 4 Schema + JSON Schema check
    const schemaOnly = generateEffectProgram(`
      (type (Order s)
        (Tagged
          (Draft   {:id String :total Int}                   :returns (Order :draft))
          (Paid    {:id String :total Int :receipt String}   :returns (Order :paid))
          (Shipped {:id String :tracking String}             :returns (Order :shipped))))
    `);
    expect(schemaOnly.diagnostics).toEqual([]);
    const js = ts.transpileModule(
      schemaOnly.code!.replace(/^import .*$/gm, "").replace(/^export /gm, ""),
      { compilerOptions: { target: ts.ScriptTarget.ESNext } },
    ).outputText;
    const OrderSchema = new Function("Schema", `${js}\nreturn Order;`)(Schema) as Schema.Codec<unknown>;
    const jsonSchema = Schema.toJsonSchemaDocument(OrderSchema);
    expect(jsonSchema.schema).toMatchObject({ anyOf: expect.any(Array) });
    expect(Schema.decodeUnknownSync(OrderSchema)({ _tag: "Paid", id: "o-1", total: 42, receipt: "r-1" })).toEqual({
      _tag: "Paid",
      id: "o-1",
      total: 42,
      receipt: "r-1",
    });
  }, 30_000);

  test("executes GADT Effect operations against mock layers in-process", async () => {
    const runnable = `${gadtOrderEffectProgram}
(: __repl (Effect (Order :shipped) [CarrierError] []))
(define __repl
  (provide
    (ship (pay (Draft {:id "o-1" :total 50}) "rcpt_42"))
    CarrierMock))
`;
    const exit = await runEffectProgram(runnable);
    expect(exit).toMatchObject({
      exit: "success",
      value: { _tag: "Shipped", id: "o-1", tracking: "TRK-o-1" },
    });
  });

  test("rejects invalid GADT state transition in Effect operation at compile time", () => {
    const bad = `${gadtOrderEffectProgram}
(: bad-ship (-> (Order :draft) (Effect (Order :shipped) [CarrierError] [Carrier.dispatch])))
(define bad-ship [order]
  (ship order))
`;
    const gen = generateEffectProgram(bad);
    expect(gen.ok).toBe(false);
    expect(gen.diagnostics.some((d) => d.code === "typecheck/type-mismatch")).toBe(true);
  });

  test("supports existential wrapper in Effect programs and rejects skolem escape", async () => {
    const okProgram = `${gadtOrderEffectProgram}
(type SomeOrder
  (Tagged
    (PackOrder (Order s) :returns SomeOrder)))

(: packed-id (-> SomeOrder String))
(define packed-id [item]
  (match item
    (PackOrder o) (order-id o)))

(: __repl (Effect (List String) [] []))
(define __repl
  (pure [(packed-id (PackOrder (Draft {:id "o-1" :total 10})))
         (packed-id (PackOrder (Paid {:id "o-2" :total 20 :receipt "r-2"})))]))
`;
    const gen = generateEffectProgram(okProgram);
    expect(gen.diagnostics).toEqual([]);
    expect(typecheckGeneratedTs(gen.code!)).toEqual([]);

    const exit = await runEffectProgram(okProgram);
    expect(exit).toEqual({
      exit: "success",
      value: ["o-1", "o-2"],
      logs: [],
    });

    const escapeProgram = `${gadtOrderEffectProgram}
(type SomeOrder
  (Tagged
    (PackOrder (Order s) :returns SomeOrder)))

(: bad-unpack (-> SomeOrder (Order :draft)))
(define bad-unpack [item]
  (match item
    (PackOrder o) o))
`;
    const badGen = generateEffectProgram(escapeProgram);
    expect(badGen.ok).toBe(false);
    expect(badGen.diagnostics.some((d) => d.code === "typecheck/skolem-escape" || d.code === "typecheck/type-mismatch")).toBe(true);
  }, 30_000);
});
