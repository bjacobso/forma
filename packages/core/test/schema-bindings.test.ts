import { expect, test } from "vitest";
import { generateTypeSchemas, type TypeSchemaOptions } from "../src/Mechanics.js";
import { runSdkExport } from "./run-generated-sdk.js";

const sources = [{ sourceId: "tree.lisp", source: `
  (type Tree {:label Label :weight Measure :data Payload :children (List Tree)})
  (type Label Json)
  (type Measure Int)
  (type Payload Json)
` }];

test("host schemas replace declared boundaries in both TS outputs and leave JSON Schema portable", () => {
  const bindings = {
    Label: { from: "./host.js", export: "TreeSchema" },
    Measure: { effect: "Number" },
    Payload: { effect: "Unknown" },
  } as const;
  const result = generateTypeSchemas(sources, { bindings });
  const original = generateTypeSchemas(sources);
  if (!result.ok || !original.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(result.files["schema.json"]).toEqual(original.files["schema.json"]);
  expect(generateTypeSchemas(sources, { bindings: {
    Payload: bindings.Payload, Measure: bindings.Measure, Label: bindings.Label,
  } })).toEqual(result);
  expect(runSdkExport({
    ...result.files,
    "host.ts": `import { Schema } from "effect";
      export const TreeSchema = Schema.Struct({ text: Schema.String.check(Schema.isMinLength(1)) });`,
  }, `
    import { Schema } from "effect";
    import { TreeSchema, LabelSchema, type Tree } from "./schema.js";
    import type { Tree as Standalone } from "./types.js";
    import { TreeSchema as Host } from "./host.js";
    const example: Standalone = { label: { text: "ok" }, weight: 1.5, data: 1n, children: [] };
    const tree: Tree = example;
    // @ts-expect-error Host labels must be records in both files.
    const invalid: Standalone = { ...example, label: 0 };
    const decoded: Standalone = Schema.decodeUnknownSync(TreeSchema)(tree);
    export default [LabelSchema === Host, decoded.data,
      Schema.is(TreeSchema)({ ...tree, children: [{ ...tree, label: { text: "" } }] })];
  `)).toStrictEqual([true, 1n, false]);
});

test("bindings fail closed for stale names, malformed imports and unrecognized primitives", () => {
  const invalid: NonNullable<TypeSchemaOptions["bindings"]>[] = [
    { Missing: { effect: "Number" } },
    { Label: { from: "", export: "Label" } },
    { Label: { from: "./host.js", export: "Label.bad" } },
    // @ts-expect-error JavaScript callers can bypass the primitive allowlist.
    { Label: { effect: "Number.pipe()" } },
  ];
  for (const bindings of invalid) {
    const result = generateTypeSchemas(sources, { bindings });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]).toMatchObject({ code: "schema/unsupported", message: expect.stringContaining(Object.keys(bindings)[0]!) });
  }
});
