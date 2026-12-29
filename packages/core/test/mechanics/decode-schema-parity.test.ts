/**
 * Drift and fail-loudly tests for runtime schema building in `mechanics/effect-runner.ts`
 * versus schema emission in `mechanics/effect-schema.ts`.
 */
import { readFileSync } from "node:fs";
import { Option } from "effect";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import type { JsonValue, PackageableDeclaration } from "../../src/artifact/artifact.js";
import { createCheckedEffectInfo } from "../../src/mechanics/checked-contract.js";
import { runElaboratedEffectProgram } from "../../src/mechanics/effect-runner.js";
import {
  MECHANICS_SCHEMA_KINDS,
  MECHANICS_SCHEMA_PRIMITIVES,
  type MechanicsSchemaKind,
  type MechanicsSchemaPrimitive,
} from "../../src/mechanics/effect-schema.js";

function parseSwitchCaseSets(relativePath: string, fnName: string): Map<string, Set<string>> {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest);
  const switches = new Map<string, Set<string>>();

  const collectSwitches = (node: ts.Node): void => {
    if (ts.isSwitchStatement(node)) {
      const exprText = node.expression.getText(sf);
      const cases = new Set<string>();
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
          cases.add(clause.expression.text);
        }
      }
      if (cases.size > 0) {
        const existing = switches.get(exprText);
        if (existing) {
          for (const c of cases) existing.add(c);
        } else {
          switches.set(exprText, cases);
        }
      }
    }
    ts.forEachChild(node, collectSwitches);
  };

  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) && node.name?.text === fnName) ||
      (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === fnName)
    ) {
      collectSwitches(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return switches;
}

function makeDecodeProgram(
  schemaNode: JsonValue | undefined,
  rawInput: JsonValue,
  extraDeclarations: readonly PackageableDeclaration[] = [],
  decodeArgOverride?: JsonValue,
) {
  const inputNode: JsonValue = { kind: "Literal", value: rawInput };
  const arg0: JsonValue =
    decodeArgOverride !== undefined
      ? decodeArgOverride
      : { kind: "TypeArg", ...(schemaNode !== undefined ? { type: schemaNode } : {}) };
  const mainDecl: PackageableDeclaration = {
    sourceId: "synthetic.lisp",
    formIndex: extraDeclarations.length,
    summary: { name: "main", kind: "EffectDef", resultType: "Effect" },
    payload: {
      kind: "EffectDef",
      name: "main",
      params: [],
      body: {
        kind: "Combinator",
        name: "decode",
        args: [arg0, inputNode],
      },
    },
  };
  return {
    ok: true as const,
    diagnostics: [],
    declarations: [...extraDeclarations, mainDecl],
    check: createCheckedEffectInfo(),
  };
}

function makeSchemaDecl(name: string, schema: JsonValue): PackageableDeclaration {
  return {
    sourceId: "synthetic.lisp",
    formIndex: 0,
    summary: { name, kind: "SchemaDef", resultType: "Schema" },
    payload: { kind: "SchemaDef", name, schema },
  };
}

describe("decode schema builder drift & fail-loudly guarantees", () => {
  test("effect-schema.ts and effect-runner.ts switch over the exact same schema kinds and primitive names", () => {
    const expectedKinds = [...MECHANICS_SCHEMA_KINDS].sort();
    const expectedPrims = [...MECHANICS_SCHEMA_PRIMITIVES].sort();

    const exprSwitches = parseSwitchCaseSets("../../src/mechanics/effect-schema.ts", "schemaExpressionTs");
    const typeSwitches = parseSwitchCaseSets("../../src/mechanics/effect-schema.ts", "schemaTypeTs");
    const primSwitches = parseSwitchCaseSets("../../src/mechanics/effect-schema.ts", "primitiveSchema");
    const runnerSwitches = parseSwitchCaseSets("../../src/mechanics/effect-runner.ts", "buildRuntimeSchema");

    expect([...(exprSwitches.get("kind") ?? [])].sort()).toEqual(expectedKinds);
    expect([...(typeSwitches.get("kind") ?? [])].sort()).toEqual(expectedKinds);
    expect([...(runnerSwitches.get("kind") ?? [])].sort()).toEqual(expectedKinds);

    expect([...(primSwitches.get("name") ?? [])].sort()).toEqual(expectedPrims);
    expect([...(typeSwitches.get("primName") ?? [])].sort()).toEqual(expectedPrims);
    expect([...(runnerSwitches.get("primName") ?? [])].sort()).toEqual(expectedPrims);
  });

  test("unrecognised schema kinds fail loudly with RunnerCrash naming the kind", async () => {
    for (const badKind of ["BogusKind", "Result", "Stream", "Effect", "Function"]) {
      const result = await runElaboratedEffectProgram(
        makeDecodeProgram({ kind: badKind }, { x: 1 }),
        { entry: "main" },
      );
      expect(result.exit, badKind).toBe("crash");
      if (result.exit === "crash") {
        expect(result.defects[0], badKind).toContain(badKind);
      }
    }

    // Missing `kind` property on a record schema node also fails loudly.
    const missingKind = await runElaboratedEffectProgram(
      makeDecodeProgram({ notAKind: 1 }, { x: 1 }),
      { entry: "main" },
    );
    expect(missingKind.exit).toBe("crash");
    if (missingKind.exit === "crash") {
      expect(missingKind.defects[0]).toMatch(/Unsupported schema kind/);
    }
  });

  test("unrecognised primitive names fail loudly with RunnerCrash naming the primitive", async () => {
    for (const badPrim of ["BogusPrim", "Duration", "Schedule", "Symbol", "Number"]) {
      const result = await runElaboratedEffectProgram(
        makeDecodeProgram({ kind: "Primitive", name: badPrim }, "anything"),
        { entry: "main" },
      );
      expect(result.exit, badPrim).toBe("crash");
      if (result.exit === "crash") {
        expect(result.defects[0], badPrim).toContain(badPrim);
      }
    }

    const nonStringPrim = await runElaboratedEffectProgram(
      makeDecodeProgram({ kind: "Primitive", name: 42 }, "anything"),
      { entry: "main" },
    );
    expect(nonStringPrim.exit).toBe("crash");
    if (nonStringPrim.exit === "crash") {
      expect(nonStringPrim.defects[0]).toMatch(/Unsupported primitive schema.*42/);
    }
  });

  test("malformed schema nodes, undeclared Refs, non-TypeArg decode targets, and non-struct Intersect members fail loudly", async () => {
    for (const badNode of [42, "String", true, [1, 2]] as const) {
      const res = await runElaboratedEffectProgram(
        makeDecodeProgram(badNode as unknown as JsonValue, "x"),
        { entry: "main" },
      );
      expect(res.exit, JSON.stringify(badNode)).toBe("crash");
    }

    const badRefName = await runElaboratedEffectProgram(
      makeDecodeProgram({ kind: "Ref", name: 99 }, "x"),
      { entry: "main" },
    );
    expect(badRefName.exit).toBe("crash");
    if (badRefName.exit === "crash") {
      expect(badRefName.defects[0]).toMatch(/Ref/);
    }

    const missingRef = await runElaboratedEffectProgram(
      makeDecodeProgram({ kind: "Ref", name: "NoSuchSchema" }, { a: 1 }),
      { entry: "main" },
    );
    expect(missingRef.exit).toBe("crash");
    if (missingRef.exit === "crash") {
      expect(missingRef.defects[0]).toContain("NoSuchSchema");
    }

    const badArg0 = await runElaboratedEffectProgram(
      makeDecodeProgram(undefined, { a: 1 }, [], { kind: "WeirdArg" }),
      { entry: "main" },
    );
    expect(badArg0.exit).toBe("crash");
    if (badArg0.exit === "crash") {
      expect(badArg0.defects[0]).toContain("WeirdArg");
    }

    const nonStructIntersect = await runElaboratedEffectProgram(
      makeDecodeProgram({ kind: "Intersect", members: [{ kind: "Primitive", name: "String" }] }, { a: 1 }),
      { entry: "main" },
    );
    expect(nonStructIntersect.exit).toBe("crash");
    if (nonStructIntersect.exit === "crash") {
      expect(nonStructIntersect.defects[0]).toMatch(/Intersect/);
    }

    const nonStructTagged = await runElaboratedEffectProgram(
      makeDecodeProgram(
        {
          kind: "TaggedUnion",
          discriminator: "kind",
          variants: [{ tag: "Bad", schema: { kind: "Primitive", name: "String" } }],
        },
        { kind: "Bad" },
      ),
      { entry: "main" },
    );
    expect(nonStructTagged.exit).toBe("crash");
    if (nonStructTagged.exit === "crash") {
      expect(nonStructTagged.defects[0]).toMatch(/TaggedUnion/);
    }
  });

  test("intentional Unknown cases (missing node, Primitive Unknown, Var, lowercase generic Ref) accept any value", async () => {
    const cases: readonly (readonly [string, JsonValue | undefined])[] = [
      ["missing schema node (undefined)", undefined],
      ["missing schema node (null)", null],
      ["Primitive Unknown", { kind: "Primitive", name: "Unknown" }],
      ["erased Var", { kind: "Var", name: "a" }],
      ["erased lowercase generic Ref", { kind: "Ref", name: "a" }],
    ];
    for (const [label, node] of cases) {
      const res = await runElaboratedEffectProgram(
        makeDecodeProgram(node, { arbitrary: [1, "two", true] }),
        { entry: "main" },
      );
      expect(res, label).toEqual({ exit: "success", value: { arbitrary: [1, "two", true] }, logs: [] });
    }
  });

  test("interpreter builds and validates every primitive in MECHANICS_SCHEMA_PRIMITIVES", async () => {
    const primitiveCases: Record<
      MechanicsSchemaPrimitive,
      { readonly valid?: unknown; readonly invalid?: JsonValue }
    > = {
      String: { valid: "hello", invalid: 42 },
      Int: { valid: 7, invalid: 1.5 },
      Float: { valid: 1.5, invalid: "nope" },
      Bool: { valid: true, invalid: "true" },
      Unit: { valid: null },
      Null: { valid: null, invalid: "not-null" },
      Json: { valid: { a: [1, "x", true] } },
      Bytes: { valid: new Uint8Array([1, 2, 3]), invalid: "not-bytes" },
      DateTime: { valid: new Date("2026-01-01T00:00:00.000Z"), invalid: "not-a-date" },
      Unknown: { valid: { anything: 1 } },
    };

    expect(Object.keys(primitiveCases).sort()).toEqual([...MECHANICS_SCHEMA_PRIMITIVES].sort());

    for (const prim of MECHANICS_SCHEMA_PRIMITIVES) {
      const spec = primitiveCases[prim];
      const schema: JsonValue = { kind: "Primitive", name: prim };
      if ("valid" in spec) {
        const ok = await runElaboratedEffectProgram(
          makeDecodeProgram(schema, spec.valid as JsonValue),
          { entry: "main" },
        );
        expect(ok.exit, `${prim} valid`).toBe("success");
      }
      if ("invalid" in spec) {
        const bad = await runElaboratedEffectProgram(
          makeDecodeProgram(schema, spec.invalid!),
          { entry: "main" },
        );
        expect(bad.exit, `${prim} invalid`).toBe("failure");
        if (bad.exit === "failure") {
          expect((bad.errors[0] as { _tag?: string })._tag, `${prim} SchemaError`).toBe("SchemaError");
        }
      }
    }
  });

  test("interpreter builds and validates every schema kind in MECHANICS_SCHEMA_KINDS", async () => {
    const kindCases: Record<
      MechanicsSchemaKind,
      {
        readonly schema: JsonValue;
        readonly valid: unknown;
        readonly invalid?: JsonValue;
        readonly decls?: readonly PackageableDeclaration[];
      }
    > = {
      Primitive: { schema: { kind: "Primitive", name: "Int" }, valid: 5, invalid: "five" },
      Struct: {
        schema: { kind: "Struct", fields: [{ name: "n", schema: { kind: "Primitive", name: "Int" } }] },
        valid: { n: 1 },
        invalid: {},
      },
      Array: {
        schema: { kind: "Array", item: { kind: "Primitive", name: "Int" } },
        valid: [1, 2],
        invalid: ["a"],
      },
      Option: {
        schema: { kind: "Option", item: { kind: "Primitive", name: "Int" } },
        valid: Option.some(3),
        invalid: 3,
      },
      Optional: {
        schema: {
          kind: "Struct",
          fields: [{ name: "opt", schema: { kind: "Optional", item: { kind: "Primitive", name: "Int" } } }],
        },
        valid: {},
        invalid: { opt: "bad" },
      },
      Map: {
        schema: {
          kind: "Map",
          key: { kind: "Primitive", name: "String" },
          value: { kind: "Primitive", name: "Int" },
        },
        valid: { a: 1 },
        invalid: { a: "nope" },
      },
      Ref: {
        schema: { kind: "Ref", name: "AliasInt" },
        decls: [makeSchemaDecl("AliasInt", { kind: "Primitive", name: "Int" })],
        valid: 10,
        invalid: "ten",
      },
      Var: {
        schema: { kind: "Var", name: "a" },
        valid: { any: true },
      },
      Brand: {
        schema: { kind: "Brand", name: "UserId", schema: { kind: "Primitive", name: "String" } },
        valid: "u-1",
        invalid: 123,
      },
      Literal: {
        schema: { kind: "Literal", values: ["red", "green"] },
        valid: "red",
        invalid: "blue",
      },
      Tuple: {
        schema: { kind: "Tuple", items: [{ kind: "Primitive", name: "String" }, { kind: "Primitive", name: "Int" }] },
        valid: ["a", 1],
        invalid: ["a"],
      },
      Union: {
        schema: { kind: "Union", variants: [{ kind: "Primitive", name: "String" }, { kind: "Primitive", name: "Int" }] },
        valid: "ok",
        invalid: true,
      },
      Intersect: {
        schema: {
          kind: "Intersect",
          members: [
            { kind: "Ref", name: "Left" },
            { kind: "Struct", fields: [{ name: "b", schema: { kind: "Primitive", name: "Int" } }] },
          ],
        },
        decls: [makeSchemaDecl("Left", { kind: "Struct", fields: [{ name: "a", schema: { kind: "Primitive", name: "String" } }] })],
        valid: { a: "x", b: 2 },
        invalid: { a: "x" },
      },
      TaggedUnion: {
        schema: {
          kind: "TaggedUnion",
          discriminator: "kind",
          variants: [
            { tag: "A", schema: { kind: "Struct", fields: [{ name: "x", schema: { kind: "Primitive", name: "Int" } }] } },
          ],
        },
        valid: { kind: "A", x: 1 },
        invalid: { kind: "B", x: 1 },
      },
      Annotated: {
        schema: {
          kind: "Annotated",
          schema: { kind: "Primitive", name: "Int" },
          metadata: { min: 0, max: 10 },
        },
        valid: 5,
        invalid: 11,
      },
    };

    expect(Object.keys(kindCases).sort()).toEqual([...MECHANICS_SCHEMA_KINDS].sort());

    for (const kind of MECHANICS_SCHEMA_KINDS) {
      const spec = kindCases[kind];
      const ok = await runElaboratedEffectProgram(
        makeDecodeProgram(spec.schema, spec.valid as JsonValue, spec.decls ?? []),
        { entry: "main" },
      );
      expect(ok.exit, `${kind} valid`).toBe("success");
      if ("invalid" in spec) {
        const bad = await runElaboratedEffectProgram(
          makeDecodeProgram(spec.schema, spec.invalid!, spec.decls ?? []),
          { entry: "main" },
        );
        expect(bad.exit, `${kind} invalid`).toBe("failure");
        if (bad.exit === "failure") {
          expect((bad.errors[0] as { _tag?: string })._tag, `${kind} SchemaError`).toBe("SchemaError");
        }
      }
    }
  });
});
