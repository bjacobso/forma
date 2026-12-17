import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import ts from "typescript";
import { generateTypeSchemas } from "../src/descriptor/type-to-schema.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

/**
 * Typecheck generated TypeScript source against the workspace's Effect v4
 * installation with strict compiler options matching packages/core/tsconfig.json.
 */
function typecheckGeneratedModule(code: string, extraFiles: Record<string, string> = {}): readonly string[] {
  const virtualFile = path.join(pkgRoot, "__virtual_type_schema_test.ts");
  const virtualMap = new Map<string, string>([[virtualFile, code]]);
  for (const [rel, content] of Object.entries(extraFiles)) {
    virtualMap.set(path.join(pkgRoot, rel), content);
  }

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    isolatedModules: true,
    skipLibCheck: true,
    noEmit: true,
  };

  const defaultHost = ts.createCompilerHost(compilerOptions);
  const host: ts.CompilerHost = {
    ...defaultHost,
    fileExists: (fileName) => virtualMap.has(fileName) || defaultHost.fileExists(fileName),
    readFile: (fileName) => virtualMap.get(fileName) ?? defaultHost.readFile(fileName),
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNew) => {
      const virtual = virtualMap.get(fileName);
      if (virtual !== undefined) {
        return ts.createSourceFile(fileName, virtual, languageVersion);
      }
      return defaultHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNew);
    },
  };

  const program = ts.createProgram([virtualFile], compilerOptions, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  return diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

/**
 * Transpile a generated Effect v4 module to CommonJS and evaluate it with the
 * workspace's real `effect` Schema runtime so we can decode real JSON payloads.
 */
function loadGeneratedSchemas(
  code: string,
  extraModules: Record<string, unknown> = {},
): Record<string, unknown> {
  const transpiled = ts.transpileModule(code, {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  });

  const exportsObj: Record<string, unknown> = {};
  const moduleObj = { exports: exportsObj };
  const customRequire = (specifier: string): unknown => {
    if (specifier === "effect") return { Schema };
    if (specifier in extraModules) return extraModules[specifier];
    throw new Error(`Unexpected import in generated schema test: ${specifier}`);
  };

  const fn = new Function("require", "module", "exports", transpiled.outputText);
  fn(customRequire, moduleObj, exportsObj);
  return moduleObj.exports as Record<string, unknown>;
}

describe("generateTypeSchemas", () => {
  it("checks aliases and nested generics without mistaking keyword values for metadata", () => {
    const { code } = generateTypeSchemas({
      source: `
        (type (Box T) {:value T})
        (type Label String)
        (type Choice (Union :min :max))
        (type Data {:tag Choice :box (Box (Label :min-length 2)) :scalar (Float :finite true)})
      `,
    });
    expect(typecheckGeneratedModule(code)).toEqual([]);
    const mod = loadGeneratedSchemas(code);
    const decode = Schema.decodeUnknownSync(mod.DataSchema as Schema.Codec<unknown>);
    const data = { tag: "min", box: { value: "ok" }, scalar: 0 };
    expect(decode(data)).toStrictEqual(data);
    expect(() => decode({ ...data, box: { value: "" } })).toThrow();
    expect(() => decode({ ...data, scalar: Infinity })).toThrow();
  });

  it("rejects invalid refinements instead of emitting an unchecked codec", () => {
    for (const type of ['(String :pattern "[")', "(Int :gt true)", "(String :min 1)", "(List String :min-length -1)"]) {
      expect(() => generateTypeSchemas({ source: `(type Bad ${type})` }), type).toThrow();
    }
  });

  it("preserves checks on aliases, fields, optional values and nested lists", () => {
    const { code } = generateTypeSchemas({
      source: `
        (type Key (String :pattern "^[a-z]+$" :title "lowercase"))
        (type Count (Int :min 0 :max 2))
        (type Entry {:key Key :name (String :min-length 1 :max-length 4)
                     :count Count :score (Optional (Float :gt 0 :lt 5 :finite true))
                     :groups (List (String :min-length 1) :min-length 1 :max-length 2 :unique true)
                     :meta (Optional (Map String Json))})
      `,
      include: ["Entry"],
    });
    expect(typecheckGeneratedModule(code)).toEqual([]);
    const mod = loadGeneratedSchemas(code);
    const decode = Schema.decodeUnknownSync(mod.EntrySchema as Schema.Codec<unknown>, { onExcessProperty: "error" });
    const valid = { key: "abc", name: "A", count: 0, groups: ["a"] };
    expect(decode(valid)).toStrictEqual(valid);
    const full = { ...valid, count: 2, score: 1, groups: ["a", "b"], meta: { source: "demo" } };
    expect(decode(full)).toStrictEqual(full);
    for (const patch of [
      { key: "A" }, { name: "" }, { name: "12345" }, { count: -1 }, { count: 3 },
      { score: 0 }, { score: 5 }, { score: Infinity }, { groups: [] }, { groups: [""] },
      { groups: ["a", "a"] }, { groups: ["a", "b", "c"] }, { extra: 1 },
    ]) {
      expect(() => decode({ ...valid, ...patch }), JSON.stringify(patch)).toThrow();
    }
  });

  it("contains zero node:* imports so it remains 100% browser-safe", () => {
    const sourcePath = path.join(pkgRoot, "src/descriptor/type-to-schema.ts");
    const content = readFileSync(sourcePath, "utf8");
    expect(content).not.toMatch(/from\s+["']node:/);
    expect(content).not.toMatch(/require\(["']node:/);
  });

  it("compiles primitives, literals, containers, and structs with optional fields", () => {
    const source = `
      (type Primitives
        {:str String
         :intVal Int
         :floatVal Float
         :numVal Number
         :flag Bool
         :flag2 Boolean
         :nothing Null
         :nilVal Nil
         :unk Unknown
         :anyVal Any})

      (type Literals
        {:kind :warehouse
         :tag "v1"
         :version 2
         :active true})

      (type Containers
        {:items (List String)
         :vec (Vector Int)
         :scores (Map String Float)
         :counts (Record String Int)
         :maybeLabel (Optional String)
         :nullableNote (Nullable String)
         :optionalList (List (Nullable String))})

      (type RecordForm
        (Record :first-name String :age (Optional Int)))
    `;

    const result = generateTypeSchemas({ source });
    expect(result.schemaNames).toEqual([
      "ContainersSchema",
      "LiteralsSchema",
      "PrimitivesSchema",
      "RecordFormSchema",
    ]);
    expect(result.typeNames).toEqual(["Containers", "Literals", "Primitives", "RecordForm"]);

    // Verify Effect v4 syntax
    expect(result.code).toContain("Schema.Int");
    expect(result.code).toContain("Schema.optionalKey(Schema.String)");
    expect(result.code).toContain("Schema.NullOr(Schema.String)");
    expect(result.code).toContain("Schema.Record(Schema.String, Schema.Number)");
    expect(result.code).toContain("Schema.Record(Schema.String, Schema.Int)");
    expect(result.code).toContain('Schema.Literal("warehouse")');
    expect(result.code).toContain('"first-name": Schema.String');

    // Typecheck against Effect v4
    expect(typecheckGeneratedModule(result.code)).toEqual([]);

    // Runtime decode verification
    const mod = loadGeneratedSchemas(result.code);
    const decodePrimitives = Schema.decodeUnknownSync(mod.PrimitivesSchema as Schema.Codec<unknown>);
    const decodeLiterals = Schema.decodeUnknownSync(mod.LiteralsSchema as Schema.Codec<unknown>);
    const decodeContainers = Schema.decodeUnknownSync(mod.ContainersSchema as Schema.Codec<unknown>);
    const decodeRecordForm = Schema.decodeUnknownSync(mod.RecordFormSchema as Schema.Codec<unknown>);

    expect(
      decodePrimitives({
        str: "hello",
        intVal: 42,
        floatVal: 3.14,
        numVal: 2.5,
        flag: true,
        flag2: false,
        nothing: null,
        nilVal: null,
        unk: { arbitrary: [1, 2] },
        anyVal: "anything",
      }),
    ).toMatchObject({ str: "hello", intVal: 42, flag: true, nothing: null });

    // Int rejects floats
    expect(() =>
      decodePrimitives({
        str: "hello",
        intVal: 3.14,
        floatVal: 3.14,
        numVal: 2.5,
        flag: true,
        flag2: false,
        nothing: null,
        nilVal: null,
        unk: null,
        anyVal: null,
      }),
    ).toThrow();

    expect(
      decodeLiterals({ kind: "warehouse", tag: "v1", version: 2, active: true }),
    ).toEqual({ kind: "warehouse", tag: "v1", version: 2, active: true });

    expect(() =>
      decodeLiterals({ kind: "office", tag: "v1", version: 2, active: true }),
    ).toThrow();

    // Optional key may be omitted; nullable accepts null
    expect(
      decodeContainers({
        items: ["a", "b"],
        vec: [1, 2],
        scores: { a: 1.5 },
        counts: { b: 3 },
        nullableNote: null,
        optionalList: ["x", null],
      }),
    ).toEqual({
      items: ["a", "b"],
      vec: [1, 2],
      scores: { a: 1.5 },
      counts: { b: 3 },
      nullableNote: null,
      optionalList: ["x", null],
    });

    expect(decodeRecordForm({ "first-name": "Ada" })).toEqual({ "first-name": "Ada" });
    expect(decodeRecordForm({ "first-name": "Ada", age: 36 })).toEqual({
      "first-name": "Ada",
      age: 36,
    });
  });

  it("compiles literal enums to Schema.Literals and general/tagged unions to Schema.Union", () => {
    const source = `
      (type Severity (Enum "low" "medium" "high"))
      (type Role (Union :admin :member :guest))
      (type Shape
        (Tagged :tag :kind
          (Circle {:radius Float})
          (Rect {:width Float :height Float})
          Point))
      (type ClickEvent {:kind "click" :x Int :y Int})
      (type KeyEvent {:kind "key" :code String})
      (type UiEvent (Union ClickEvent KeyEvent))
    `;

    const result = generateTypeSchemas({ source });
    expect(result.code).toContain('Schema.Literals(["low", "medium", "high"])');
    expect(result.code).toContain('Schema.Literals(["admin", "member", "guest"])');
    expect(result.code).toContain("Schema.Union([ClickEventSchema, KeyEventSchema])");

    expect(typecheckGeneratedModule(result.code)).toEqual([]);

    const mod = loadGeneratedSchemas(result.code);
    const decodeSeverity = Schema.decodeUnknownSync(mod.SeveritySchema as Schema.Codec<unknown>);
    const decodeRole = Schema.decodeUnknownSync(mod.RoleSchema as Schema.Codec<unknown>);
    const decodeShape = Schema.decodeUnknownSync(mod.ShapeSchema as Schema.Codec<unknown>);
    const decodeUiEvent = Schema.decodeUnknownSync(mod.UiEventSchema as Schema.Codec<unknown>);

    expect(decodeSeverity("high")).toBe("high");
    expect(() => decodeSeverity("critical")).toThrow();

    expect(decodeRole("admin")).toBe("admin");
    expect(() => decodeRole("root")).toThrow();

    expect(decodeShape({ kind: "Circle", radius: 5 })).toEqual({ kind: "Circle", radius: 5 });
    expect(decodeShape({ kind: "Point" })).toEqual({ kind: "Point" });
    expect(() => decodeShape({ kind: "Triangle" })).toThrow();

    expect(decodeUiEvent({ kind: "click", x: 10, y: 20 })).toEqual({
      kind: "click",
      x: 10,
      y: 20,
    });
    expect(decodeUiEvent({ kind: "key", code: "Enter" })).toEqual({
      kind: "key",
      code: "Enter",
    });
  });

  it("handles recursive and mutually recursive types (mini ir.lisp with Rule, Policy, Step, Field)", () => {
    const miniIr = `
      (type FieldKind (Enum "text" "number" "boolean" "select"))

      (type Field
        {:id String
         :kind FieldKind
         :label (String :doc "Display label")
         :required Bool
         :defaultValue (Nullable Unknown)
         :helpText (Optional String)})

      (type Step
        {:id String
         :title String
         :fields (List Field)
         :guard (Optional Rule)
         :children (List Step)})

      (type Policy
        {:id String
         :name String
         :root Rule
         :fallback (Optional Policy)
         :metadata (Map String Unknown)})

      (type Rule
        (Union
          {:kind "match" :field String :equals String}
          {:kind "all" :rules (List Rule)}
          {:kind "any" :rules (List Rule)}
          {:kind "not" :rule Rule}
          {:kind "policyRef" :policy Policy}))
    `;

    const result = generateTypeSchemas({ source: miniIr });

    // FieldKind -> Field -> (Policy, Rule) -> Step
    expect(result.schemaNames).toEqual([
      "FieldKindSchema",
      "FieldSchema",
      "PolicySchema",
      "RuleSchema",
      "StepSchema",
    ]);
    expect(result.typeNames).toEqual(["FieldKind", "Field", "Policy", "Rule", "Step"]);

    // Recursive types use explicit TS declarations + Schema.suspend + Schema.Codec
    expect(result.code).toContain("export interface Policy {");
    expect(result.code).toContain("export type Rule =");
    expect(result.code).toContain("export interface Step {");
    expect(result.code).toContain("Schema.suspend((): Schema.Codec<Rule> => RuleSchema)");
    expect(result.code).toContain("Schema.suspend((): Schema.Codec<Policy> => PolicySchema)");
    expect(result.code).toContain("Schema.suspend((): Schema.Codec<Step> => StepSchema)");

    // Typecheck against real Effect v4
    expect(typecheckGeneratedModule(result.code)).toEqual([]);

    // Runtime decode of deeply nested recursive payloads
    const mod = loadGeneratedSchemas(result.code);
    const decodePolicy = Schema.decodeUnknownSync(mod.PolicySchema as Schema.Codec<unknown>);
    const decodeStep = Schema.decodeUnknownSync(mod.StepSchema as Schema.Codec<unknown>);

    const samplePolicy = {
      id: "pol-1",
      name: "Warehouse Intake",
      root: {
        kind: "all",
        rules: [
          { kind: "match", field: "site", equals: "warehouse" },
          {
            kind: "not",
            rule: {
              kind: "policyRef",
              policy: {
                id: "pol-2",
                name: "Blocked",
                root: { kind: "match", field: "status", equals: "suspended" },
                metadata: { owner: "ops" },
              },
            },
          },
        ],
      },
      fallback: {
        id: "pol-fallback",
        name: "Default",
        root: { kind: "match", field: "role", equals: "guest" },
        metadata: {},
      },
      metadata: { version: 1 },
    };

    expect(decodePolicy(samplePolicy)).toEqual(samplePolicy);

    const sampleStep = {
      id: "step-1",
      title: "Basics",
      fields: [
        {
          id: "f-1",
          kind: "text",
          label: "Full Name",
          required: true,
          defaultValue: null,
        },
      ],
      guard: { kind: "match", field: "country", equals: "US" },
      children: [
        {
          id: "step-1-a",
          title: "Details",
          fields: [],
          children: [],
        },
      ],
    };

    expect(decodeStep(sampleStep)).toEqual(sampleStep);

    // Invalid nested recursive rule fails decoding
    expect(() =>
      decodeStep({
        ...sampleStep,
        guard: { kind: "all", rules: [{ kind: "match", field: "x", equals: 123 }] },
      }),
    ).toThrow();
  });

  it("produces deterministic topological output regardless of declaration order", () => {
    const orderA = `
      (type Root {:a A :b B})
      (type A {:leaf Leaf})
      (type B {:leaf Leaf})
      (type Leaf {:v String})
    `;
    const orderB = `
      (type Leaf {:v String})
      (type B {:leaf Leaf})
      (type Root {:a A :b B})
      (type A {:leaf Leaf})
    `;

    const resA = generateTypeSchemas({ source: orderA });
    const resB = generateTypeSchemas({ source: orderB });

    expect(resA.schemaNames).toEqual(["LeafSchema", "ASchema", "BSchema", "RootSchema"]);
    expect(resA.code).toBe(resB.code);
    expect(typecheckGeneratedModule(resA.code)).toEqual([]);
  });

  it("supports sources[], include filtering, imports, typeOverrides, exportTypes: false, and unknownSchema", () => {
    const mod1 = `
      (type CustomExpr {:raw String})
      (type Unused {:x Int})
      (type (Box a) {:value a})
    `;
    const mod2 = `
      (type Entry {:expr CustomExpr :boxed (Box String) :meta Unknown})
      (type Node {:entry Entry :next (Optional Node)})
    `;

    const result = generateTypeSchemas({
      sources: [
        { id: "base.lisp", source: mod1 },
        { id: "domain.lisp", source: mod2 },
      ],
      include: ["Node"],
      imports: ['import { CustomExprSchema } from "./custom-expr.js";'],
      typeOverrides: { CustomExpr: "CustomExprSchema" },
      unknownSchema: "Schema.Any",
      exportTypes: false,
    });

    expect(result.schemaNames).toEqual(["EntrySchema", "NodeSchema"]);
    expect(result.typeNames).toEqual([]);
    expect(result.code).not.toContain("Unused");
    expect(result.code).not.toContain("export type ");
    expect(result.code).not.toContain("export interface ");
    expect(result.code).toContain('import { CustomExprSchema } from "./custom-expr.js";');
    expect(result.code).toContain("expr: CustomExprSchema");
    expect(result.code).toContain("meta: Schema.Any");

    const diags = typecheckGeneratedModule(result.code, {
      "custom-expr.ts":
        'import { Schema } from "effect";\nexport const CustomExprSchema = Schema.Struct({ raw: Schema.String });\n',
    });
    expect(diags).toEqual([]);

    const mod = loadGeneratedSchemas(result.code, {
      "./custom-expr.js": {
        CustomExprSchema: Schema.Struct({ raw: Schema.String }),
      },
    });
    const decodeNode = Schema.decodeUnknownSync(mod.NodeSchema as Schema.Codec<unknown>);
    expect(
      decodeNode({
        entry: { expr: { raw: "x + 1" }, boxed: { value: "hi" }, meta: 123 },
        next: {
          entry: { expr: { raw: "y" }, boxed: { value: "bye" }, meta: null },
        },
      }),
    ).toMatchObject({
      entry: { expr: { raw: "x + 1" }, boxed: { value: "hi" } },
    });
  });
});
