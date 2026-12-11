import { describe, expect, test } from "vitest";
import { Schema } from "effect";
import ts from "typescript";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateProgram } from "../src/descriptor/elaborate.js";
import { generateEffectProgram } from "../src/mechanics/elaborate.js";
import { generateTypeSchemas } from "../src/mechanics/schema-build.js";

function evalSchema<T = unknown>(code: string, exportName: string): Schema.Codec<T> {
  const js = ts.transpileModule(
    code.replace(/^import .*$/gm, "").replace(/^export /gm, ""),
    { compilerOptions: { target: ts.ScriptTarget.ESNext } },
  ).outputText;
  return new Function("Schema", `${js}\nreturn ${exportName};`)(Schema) as Schema.Codec<T>;
}

function elaborate(prelude: string, source: string) {
  const result = elaborateProgram(source, { prelude: bootstrapFromSources("", prelude) });
  return {
    ok: result.ok,
    payloads: result.declarations.map((d) => d.payload),
    diagnostics: result.diagnostics.map((d) => d.message),
  };
}

describe("schema constraints, JSON Schema output, and prelude elaboration", () => {
  test("exclusive numeric bounds (:gt, :lt) on Float and Int", () => {
    const src = `
      (type Box {
        :width (Float :gt 0 :finite true)
        :ratio (Float :gt 0 :lt 1 :finite true)
        :count (Int :gt 0 :lt 10)
      })
    `;
    const gen = generateEffectProgram(src);
    expect(gen.diagnostics).toEqual([]);
    expect(gen.code).toContain("width: Schema.Number.check(Schema.isGreaterThan(0)).check(Schema.isFinite()),");
    expect(gen.code).toContain("ratio: Schema.Number.check(Schema.isGreaterThan(0)).check(Schema.isLessThan(1)).check(Schema.isFinite()),");
    expect(gen.code).toContain("count: Schema.Int.check(Schema.isGreaterThan(0)).check(Schema.isLessThan(10)),");

    const schema = evalSchema(gen.code!, "Box");
    const doc = Schema.toJsonSchemaDocument(schema);
    expect(doc.schema).toMatchObject({
      type: "object",
      properties: {
        width: { type: "number", exclusiveMinimum: 0 },
        ratio: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
        count: { type: "integer", exclusiveMinimum: 0, exclusiveMaximum: 10 },
      },
    });

    const dataBuild = generateTypeSchemas([{ sourceId: "box.lisp", source: src }]);
    expect(dataBuild.ok).toBe(true);
    if (dataBuild.ok) {
      const json = JSON.parse(dataBuild.files["schema.json"]);
      expect(json.$defs.Box.properties.width).toMatchObject({ type: "number", exclusiveMinimum: 0 });
      expect(json.$defs.Box.properties.ratio).toMatchObject({ type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 });
      expect(json.$defs.Box.properties.count).toMatchObject({ type: "integer", exclusiveMinimum: 0, exclusiveMaximum: 10 });
    }

    const prelude = `
      (type BoxIR {:kind "Box" :width (Float :gt 0 :finite true) :ratio (Float :gt 0 :lt 1 :finite true) :count (Int :gt 0 :lt 10)})
      (form (box width ratio count) :types {:width Float :ratio Float :count Int} :ir BoxIR
        {:kind "Box" :width width :ratio ratio :count count})
    `;
    expect(elaborate(prelude, "(box 1.5 0.5 5)").ok).toBe(true);
    const bad = elaborate(prelude, "(box 0.0 1.0 10)");
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics[0]).toContain("payload.width must be greater than 0");
    expect(bad.diagnostics[0]).toContain("payload.ratio must be less than 1");
    expect(bad.diagnostics[0]).toContain("payload.count must be less than 10");

    const badTarget = generateEffectProgram('(type Bad {:s (String :gt 0) :b (Bool :lt 1)})');
    expect(badTarget.diagnostics.map((d) => d.message)).toEqual([
      ":gt applies to Int and Float.",
      ":lt applies to Int and Float.",
    ]);
  });

  test("unique list items (:unique true)", () => {
    const src = `(type Tags {:items (List String :unique true)})`;
    const gen = generateEffectProgram(src);
    expect(gen.diagnostics).toEqual([]);
    expect(gen.code).toContain("items: Schema.Array(Schema.String).check(Schema.isUnique()),");

    const schema = evalSchema(gen.code!, "Tags");
    const doc = Schema.toJsonSchemaDocument(schema);
    expect(doc.schema).toMatchObject({
      type: "object",
      properties: {
        items: { type: "array", items: { type: "string" }, uniqueItems: true },
      },
    });

    const prelude = `
      (type TagsIR {:kind "Tags" :items (List String :unique true)})
      (form (tags item ...) :types {:item (List String)} :ir TagsIR
        {:kind "Tags" :items item})
    `;
    expect(elaborate(prelude, '(tags "a" "b")').ok).toBe(true);
    const dup = elaborate(prelude, '(tags "a" "b" "a")');
    expect(dup.ok).toBe(false);
    expect(dup.diagnostics).toEqual(["payload.items items must be unique"]);

    const badTarget = generateEffectProgram('(type Bad {:s (String :unique true)})');
    expect(badTarget.diagnostics.map((d) => d.message)).toEqual([":unique applies to List."]);
  });

  test("Map keys with a pattern and Brand over a patterned String", () => {
    const src = `
      (type FieldKey (Brand (String :pattern "^[A-Za-z0-9_]+$")))
      (type RecordSet {
        :direct (Map (String :pattern "^[A-Za-z0-9_]+$") Int)
        :branded (Map FieldKey Int)
      })
    `;
    const gen = generateEffectProgram(src);
    expect(gen.diagnostics).toEqual([]);
    expect(gen.code).toContain('direct: Schema.Record(Schema.String.check(Schema.isPattern(new RegExp("^[A-Za-z0-9_]+$", "u"))), Schema.Int),');
    expect(gen.code).toContain("branded: Schema.Record(FieldKey, Schema.Int),");

    const schema = evalSchema(gen.code!, "RecordSet");
    const doc = Schema.toJsonSchemaDocument(schema);
    expect(doc.schema).toMatchObject({
      type: "object",
      properties: {
        direct: {
          type: "object",
          patternProperties: { "^[A-Za-z0-9_]+$": { type: "integer" } },
        },
        branded: {
          type: "object",
          patternProperties: { "^[A-Za-z0-9_]+$": { type: "integer" } },
        },
      },
    });

    const prelude = `
      (type FieldKey (Brand (String :pattern "^[A-Za-z0-9_]+$")))
      (type MapIR {
        :kind "MapIR"
        :direct (Map (String :pattern "^[A-Za-z0-9_]+$") Int)
        :branded (Map FieldKey Int)
      })
      (form (entry direct branded) :types {:direct (Map (String :pattern "^[A-Za-z0-9_]+$") Int) :branded (Map FieldKey Int)} :ir MapIR
        {:kind "MapIR" :direct direct :branded branded})
    `;
    expect(elaborate(prelude, '(entry {"ok_1" 1} {"ok_2" 2})').ok).toBe(true);
    const badDirect = elaborate(prelude, '(entry {"bad-key" 1} {"ok_2" 2})');
    expect(badDirect.ok).toBe(false);
    expect(badDirect.diagnostics.join(" ")).toContain("must match the pattern ^[A-Za-z0-9_]+$");

    const badBranded = elaborate(prelude, '(entry {"ok_1" 1} {"bad-key" 2})');
    expect(badBranded.ok).toBe(false);
    expect(badBranded.diagnostics.join(" ")).toContain("must match the pattern ^[A-Za-z0-9_]+$");
  });

  test("RegExp u flag emits pattern in JSON Schema and rejects invalid u-flag patterns", () => {
    const gen = generateEffectProgram('(type Slug (String :pattern "^[a-z]+$"))');
    expect(gen.diagnostics).toEqual([]);
    expect(gen.code).toContain('new RegExp("^[a-z]+$", "u")');
    const doc = Schema.toJsonSchemaDocument(evalSchema(gen.code!, "Slug"));
    expect(doc.schema).toMatchObject({ type: "string", pattern: "^[a-z]+$" });

    // `\\a` is accepted by JS RegExp without `u`, but rejected with the `u` flag.
    const invalidEffect = generateEffectProgram('(type Bad (String :pattern "\\\\a"))');
    expect(invalidEffect.ok).toBe(false);
    expect(invalidEffect.diagnostics.some((d) => d.message.includes("regular expression"))).toBe(true);

    const invalidData = generateTypeSchemas([{ sourceId: "bad.lisp", source: '(type Bad (String :pattern "\\\\a"))' }]);
    expect(invalidData.ok).toBe(false);
    if (!invalidData.ok) {
      expect(invalidData.diagnostics.some((d) => d.message.includes("regular expression"))).toBe(true);
    }
  });

  test("mangles TypeScript/Effect clashing type names like Duration while keeping Forma names", () => {
    const src = `
      (type Duration {:amount (Float :gt 0 :finite true) :unit (Union :ms :s)})
      (type Step {:timeout Duration})
    `;
    const gen = generateEffectProgram(src);
    expect(gen.diagnostics).toEqual([]);
    expect(gen.code).toContain("export const Duration_ = Schema.Struct({");
    expect(gen.code).toContain("export type Duration_ = typeof Duration_.Type;");
    expect(gen.code).toContain("timeout: Duration_,");

    const stepSchema = evalSchema(gen.code!, "Step");
    const doc = Schema.toJsonSchemaDocument(stepSchema);
    expect(doc.schema).toMatchObject({
      type: "object",
      properties: {
        timeout: {
          type: "object",
          properties: {
            amount: { type: "number", exclusiveMinimum: 0 },
            unit: { enum: ["ms", "s"] },
          },
        },
      },
    });
  });

  test("accepts :description and :title as type metadata in preludes and Effect schemas", () => {
    const src = `(type Label (String :title "Label" :description "Human-readable label"))`;
    const gen = generateEffectProgram(src);
    expect(gen.diagnostics).toEqual([]);
    expect(gen.code).toContain('Schema.String.annotate({ title: "Label", description: "Human-readable label" })');

    const doc = Schema.toJsonSchemaDocument(evalSchema(gen.code!, "Label"));
    expect(doc.schema).toMatchObject({
      type: "string",
      title: "Label",
      description: "Human-readable label",
    });

    const prelude = `
      (type LabelIR {:kind "Label" :text (String :title "Label" :description "Human-readable label" :min-length 1)})
      (form (label text) :types {:text (String :title "Label" :description "Human-readable label")} :ir LabelIR
        {:kind "Label" :text text})
    `;
    expect(elaborate(prelude, '(label "ok")').ok).toBe(true);
    expect(elaborate(prelude, '(label "")').ok).toBe(false);
  });
});
