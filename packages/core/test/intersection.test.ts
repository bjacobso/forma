import { describe, expect, test } from "vitest";
import { Schema } from "effect";
import ts from "typescript";
import { resolve } from "node:path";
import { evaluate, typecheck } from "../src/Engine.js";
import { parse, toSExpr } from "../src/reader/index.js";
import { typeSyntaxErrors, unknownTypeReferences } from "../src/surface/type-syntax.js";
import { contractErrors, protocolType } from "../src/surface/contract.js";
import { generateEffectProgram } from "../src/mechanics/elaborate.js";
import { runEffectProgram } from "../src/mechanics/effect-runner.js";
import { generateTypeSchemas } from "../src/mechanics/schema-build.js";
import { bootstrapFromSources, elaborateSources } from "../src/Descriptor.js";
import { preludeSource } from "../src/Preludes.js";

async function checkRun(source: string) {
  const checked = typecheck({ source, sourceId: "test.forma" });
  if (checked.diagnostics.length > 0) return { ok: false as const, diagnostics: checked.diagnostics, value: undefined };
  const evaled = await evaluate({ source, sourceId: "test.forma" });
  return { ok: evaled.diagnostics.length === 0, diagnostics: evaled.diagnostics, value: evaled.value };
}

function typecheckGeneratedTs(code: string): readonly string[] {
  const file = resolve(import.meta.dirname, "generated-intersection-effect.ts");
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

function parseSingleType(src: string) {
  const parsed = parse(src);
  expect(parsed.errors).toEqual([]);
  return toSExpr(parsed.redTree)!;
}

describe("Intersection types", () => {
  describe("surface syntax & prelude contracts", () => {
    test("accepts (& A B ...) and (Intersect A B ...) while preserving open-row syntax", () => {
      expect(typeSyntaxErrors(parseSingleType("(& {:a Int} {:b String})"))).toEqual([]);
      expect(typeSyntaxErrors(parseSingleType("(Intersect {:a Int} {:b String} {:c Bool})"))).toEqual([]);
      expect(typeSyntaxErrors(parseSingleType("{:a Int & r}"))).toEqual([]);
      expect(typeSyntaxErrors(parseSingleType("(& {:a Int})"))).toEqual(["& requires at least two members"]);
      expect(typeSyntaxErrors(parseSingleType("(Intersect {:a Int})"))).toEqual(["Intersect requires at least two members"]);

      const refs = unknownTypeReferences(parseSingleType("(& Timestamped Named)"), (n) => n === "Timestamped" || n === "Named");
      expect(refs).toEqual([]);
    });

    test("validates values against intersected record contracts", () => {
      const types = new Map([
        ["Timestamped", parseSingleType("{:created-at String}")],
        ["Named", parseSingleType("{:name String}")],
        ["Auditable", parseSingleType("(& Timestamped Named)")],
        ["Conflict", parseSingleType("(& {:id Int} {:id String})")],
      ]);

      const valid = new Map<string, unknown>([
        [":created-at", "2026-01-01"],
        [":name", "Ada"],
      ]);
      expect(contractErrors(valid as never, parseSingleType("Auditable"), types)).toEqual([]);

      const missing = new Map<string, unknown>([[":name", "Ada"]]);
      expect(contractErrors(missing as never, parseSingleType("Auditable"), types)).toEqual([
        "payload.created-at is required",
      ]);

      const extra = new Map<string, unknown>([
        [":created-at", "2026-01-01"],
        [":name", "Ada"],
        [":extra", 1],
      ]);
      expect(contractErrors(extra as never, parseSingleType("Auditable"), types)).toEqual([
        "payload.:extra is not a declared field",
      ]);

      const conflictVal = new Map<string, unknown>([[":id", 42]]);
      expect(contractErrors(conflictVal as never, parseSingleType("Conflict"), types)).toEqual([
        "payload.id must be String",
      ]);

      expect(protocolType(parseSingleType("(& Timestamped Named)"), types)).toEqual({
        object: {
          "created-at": { type: "string", required: true },
          name: { type: "string", required: true },
        },
      });
    });

    test("elaborates prelude forms whose :ir type uses an intersection", () => {
      const prelude = bootstrapFromSources(
        preludeSource("compiler.lisp"),
        `
        (type Named {:name String})
        (type Tagged {:tag String})
        (type Entry (& Named Tagged))
        (form (entry name tag) :types {:name String :tag String} :ir Entry
          {:name name :tag tag})
        `,
      );
      const good = elaborateSources([{ sourceId: "good.forma", source: `(entry "doc" "v1")` }], { prelude });
      expect(good.diagnostics).toEqual([]);
      expect(good.declarations.length).toBe(1);
    });
  });

  describe("HM typechecker", () => {
    test("record intersections: field access, assignability to each member, and construction", async () => {
      const result = await checkRun(`
        (type Timestamped {:created-at String :updated-at String})
        (type Named {:name String})
        (type Auditable (& Timestamped Named))
        (type Auditable2 (Intersect Timestamped Named))

        (: get-name (-> Named String))
        (define get-name [x] x.name)

        (: get-created (-> Timestamped String))
        (define get-created [x] x.created-at)

        (: describe (-> Auditable String))
        (define describe [item]
          (str (get-name item) "@" (get-created item)))

        (: sample Auditable2)
        (define sample {:created-at "2026-01-01" :updated-at "2026-01-02" :name "Ada"})

        (describe sample)
      `);
      expect(result.diagnostics).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.value).toBe("Ada@2026-01-01");
    });

    test("rejects missing fields when constructing an intersected record", async () => {
      const result = await checkRun(`
        (type A {:a Int})
        (type B {:b String})
        (: x (& A B))
        (define x {:a 1})
        x
      `);
      expect(result.ok).toBe(false);
      expect(result.diagnostics.length).toBeGreaterThan(0);
    });

    test("reports typecheck/intersection-conflict on incompatible shared fields", async () => {
      const result = await checkRun(`
        (type A {:id Int :name String})
        (type B {:id String :role String})
        (type Broken (& A B))
        1
      `);
      expect(result.ok).toBe(false);
      expect(result.diagnostics.some((d) => d.code === "typecheck/intersection-conflict")).toBe(true);
    });

    test("allows compatible shared fields in record intersections", async () => {
      const result = await checkRun(`
        (type A {:n Int :a String})
        (type B {:n Float :b Bool})
        (type Combined (& A B))
        (: item Combined)
        (define item {:n 42 :a "ok" :b true})
        (+ item.n 1)
      `);
      expect(result.diagnostics).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.value).toBe(43);
    });

    test("preserves open-row syntax {:a Int & r} alongside (& A B)", async () => {
      const result = await checkRun(`
        (: read-a (-> {:a Int & r} Int))
        (define read-a [rec] rec.a)

        (type AB (& {:a Int} {:b String}))
        (: v AB)
        (define v {:a 7 :b "hi"})
        (read-a v)
      `);
      expect(result.diagnostics).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.value).toBe(7);
    });

    test("function intersections / overloading selects the matching branch", async () => {
      const result = await checkRun(`
        (: id-overload (& (-> Int Int) (-> String String)))
        (define id-overload [x] x)

        (: n Int)
        (define n (id-overload 41))

        (: s String)
        (define s (id-overload "hello"))

        (str s ":" (+ n 1))
      `);
      expect(result.diagnostics).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.value).toBe("hello:42");
    });

    test("function overloading rejects calls matching no branch", async () => {
      const result = await checkRun(`
        (: id-overload (& (-> Int Int) (-> String String)))
        (define id-overload [x] x)
        (id-overload true)
      `);
      expect(result.ok).toBe(false);
      expect(result.diagnostics.length).toBeGreaterThan(0);
    });

    test("pattern-refined function overloading selects return type by pattern", () => {
      const checked = typecheck({
        sourceId: "test.forma",
        source: `
          (type UserId (Brand String))
          (type OrderId (Brand String))

          (type ParseId
            (& (-> (String :pattern "^u-[0-9]+$") UserId)
               (-> (String :pattern "^o-[0-9]+$") OrderId)))

          (: use-user (-> ParseId UserId))
          (define use-user [parse-id] (parse-id "u-123"))

          (: use-order (-> ParseId OrderId))
          (define use-order [parse-id] (parse-id "o-456"))

          use-user
        `,
      });
      expect(checked.diagnostics).toEqual([]);
    });

    test("pattern-refined function overloading rejects non-matching literal", () => {
      const checked = typecheck({
        sourceId: "test.forma",
        source: `
          (type UserId (Brand String))
          (type OrderId (Brand String))

          (type ParseId
            (& (-> (String :pattern "^u-[0-9]+$") UserId)
               (-> (String :pattern "^o-[0-9]+$") OrderId)))

          (: bad-call (-> ParseId UserId))
          (define bad-call [parse-id] (parse-id "x-999"))

          bad-call
        `,
      });
      expect(checked.diagnostics.some((d) => d.code === "typecheck/refinement")).toBe(true);
    });
  });

  describe("Effect 4 Schema, JSON Schema, TypeScript & in-process runner", () => {
    const effectProgram = `
(import "forma:effect" [pure])

(type Timestamped {:created-at String :updated-at String})
(type Named {:name String})
(type Auditable (& Timestamped Named))
(type InlineMerged (Intersect {:id Int} {:label String}))

(: label-of (-> Named String))
(define label-of [n] n.name)

(: summarize (-> Auditable (Effect String [] [])))
(define summarize [item]
  (pure (str (label-of item) " (" item.created-at ")")))
`;

    test("generates strict Effect 4 TypeScript and valid Effect Schema + JSON Schema", () => {
      const gen = generateEffectProgram(effectProgram);
      expect(gen.diagnostics).toEqual([]);
      expect(gen.ok).toBe(true);
      const code = gen.code ?? "";
      expect(code).toContain("export const Auditable = Schema.Struct({ ...Timestamped.fields, ...Named.fields });");
      expect(code).toContain("export const InlineMerged = Schema.Struct({ id: Schema.Int, label: Schema.String });");
      expect(typecheckGeneratedTs(code)).toEqual([]);

      // Runtime Effect 4 Schema decode & Schema.toJsonSchemaDocument
      const schemaOnly = generateEffectProgram(`
        (type Timestamped {:created-at String :updated-at String})
        (type Named {:name String})
        (type Auditable (& Timestamped Named))
      `);
      expect(schemaOnly.diagnostics).toEqual([]);
      const js = ts.transpileModule(
        schemaOnly.code!.replace(/^import .*$/gm, "").replace(/^export /gm, ""),
        { compilerOptions: { target: ts.ScriptTarget.ESNext } },
      ).outputText;
      const AuditableSchema = new Function("Schema", `${js}\nreturn Auditable;`)(Schema) as Schema.Codec<unknown>;

      const decoded = Schema.decodeUnknownSync(AuditableSchema)({
        "created-at": "2026-01-01",
        "updated-at": "2026-01-02",
        name: "Ada",
      });
      expect(decoded).toEqual({
        "created-at": "2026-01-01",
        "updated-at": "2026-01-02",
        name: "Ada",
      });
      expect(() => Schema.decodeUnknownSync(AuditableSchema)({ name: "Ada" })).toThrow();

      const jsonDoc = Schema.toJsonSchemaDocument(AuditableSchema);
      expect(jsonDoc.schema).toMatchObject({
        type: "object",
        required: expect.arrayContaining(["created-at", "updated-at", "name"]),
      });
    }, 30_000);

    test("schema-build emits merged JSON Schema and intersection TypeScript types", () => {
      const build = generateTypeSchemas([
        {
          sourceId: "models.forma",
          source: `
            (type Timestamped {:created-at String})
            (type Named {:name String})
            (type Auditable (& Timestamped Named))
          `,
        },
      ]);
      expect(build.diagnostics).toEqual([]);
      expect(build.ok).toBe(true);
      if (!build.ok) return;
      expect(build.files["types.ts"]).toContain("export type Auditable = (Timestamped & Named);");
      expect(build.files["schema.ts"]).toContain("Schema.Struct({ ...TimestampedSchema.fields, ...NamedSchema.fields })");
      const json = JSON.parse(build.files["schema.json"]) as { $defs: Record<string, unknown> };
      expect(json.$defs["Auditable"]).toEqual({
        type: "object",
        properties: {
          "created-at": { type: "string" },
          name: { type: "string" },
        },
        required: ["created-at", "name"],
        additionalProperties: false,
      });
    });

    test("executes Effect programs with intersected record types via runEffectProgram", async () => {
      const runnable = `${effectProgram}
(: __repl (Effect String [] []))
(define __repl
  (summarize {:created-at "2026-01-01" :updated-at "2026-01-02" :name "Ada"}))
`;
      const exit = await runEffectProgram(runnable);
      expect(exit).toMatchObject({
        exit: "success",
        value: "Ada (2026-01-01)",
      });
    });
  });
});
