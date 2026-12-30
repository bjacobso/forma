import { expect, test } from "vitest";
import { generateTypeSchemas, type TypeSchemaOptions } from "../src/Mechanics.js";
import { runSdkExport } from "./run-generated-sdk.js";

const sources = [{ sourceId: "tree.lisp", source: `
  (type Tree {:label Label :weight Measure :data Payload :children (List Tree)})
  (type Label {:parent Tree})
  (type Measure Int)
  (type Payload Json)
` }];

test("codec aliases share the generated type name and preserve codec identity", () => {
  const input = [{sourceId:"folder.lisp",source:`
    (type Label String)
    (type Date Int)
    (type Folder {:name Label :modified Date :children (List Folder)})`}];
  const bindings = {Label:{from:"./labels.js",export:"Label"}} as const;
  const original = generateTypeSchemas(input, {bindings});
  const aliases = generateTypeSchemas(input, {bindings, codecAliases:true});
  if (!aliases.ok || !original.ok) throw Error(JSON.stringify(aliases.diagnostics));
  expect(generateTypeSchemas(input, {bindings, codecAliases:false})).toEqual(original);
  expect(original.files["schema.ts"]).not.toContain("export const Folder =");
  expect(aliases.files["schema.json"]).toBe(original.files["schema.json"]);
  expect(aliases.files["types.ts"]).toBe(original.files["types.ts"]);
  expect(runSdkExport({...aliases.files,
    "labels.ts": 'import { Schema } from "effect"; export const Label = Schema.String;',
  }, `
    import { Schema } from "effect";
    import { Folder, FolderSchema, Label, LabelSchema, Date_, Date_Schema } from "./schema.js";
    import { Label as host } from "./labels.js";
    if (Folder !== FolderSchema || Label !== LabelSchema || Label !== host || Date_ !== Date_Schema)
      throw Error("expected shared codecs");
    const folder: Folder = Schema.decodeUnknownSync(Folder)({name:"abc",modified:0,children:[]});
    // @ts-expect-error the type retains its contract
    const bad: Folder = {...folder, children:[1]};
    export default folder;
  `)).toStrictEqual({name:"abc",modified:0,children:[]});
}, 30000);

test("codec aliases reject same-namespace collisions with a located diagnostic", () => {
  const input = [{sourceId:"names.lisp",source:"(type Box String)\n(type BoxSchema Int)"}];
  expect(generateTypeSchemas(input).ok).toBe(true);
  expect(generateTypeSchemas(input, {codecAliases:true})).toMatchObject({
    ok:false, diagnostics:[{code:"schema/duplicate-name",span:{sourceId:"names.lisp",startLine:2}}],
  });
});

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

test("recursive maps and refined lists agree with the generated codecs", () => {
  const source = `
    (type Slug (String :pattern "^[a-z]+$"))
    (type Side (Union "left" "right"))
    (type Tree {:links (Map Slug (List Tree)) :sides (Map Side (List Tree))
                :tags (List String :min-length 1 :max-length 2 :unique true)})
    (type Tags (List String :min-length 1))
  `;
  const bundle = [{sourceId: "links.lisp", source}];
  const arrays = generateTypeSchemas(bundle, {
    nonEmptyLists: "array",
    bindings: { Side: { from: "./host.js", export: "Side" } },
  });
  const tuples = generateTypeSchemas(bundle);
  if (!arrays.ok || !tuples.ok) throw new Error(JSON.stringify(arrays.diagnostics));
  expect(arrays.files["schema.json"]).toBe(tuples.files["schema.json"]);
  expect(runSdkExport({
    ...arrays.files,
    "host.ts": 'import { Schema } from "effect"; export const Side = Schema.Literals(["left", "right"]);',
    "default.ts": tuples.files["schema.ts"],
  }, `
    import { Schema } from "effect";
    import { TreeSchema, type Tree, type Tags } from "./schema.js";
    import type { Tree as Standalone } from "./types.js";
    import type { Tree as DefaultTree, Tags as DefaultTags } from "./default.js";
    const tags: Tags = ["one"];
    const item: Standalone = { tags, links: {}, sides: { left: [] } };
    const tree: Tree = item;
    const roundTrip: Standalone = tree;
    // @ts-expect-error The default public list contract remains nonempty.
    const empty: DefaultTags = [];
    // @ts-expect-error Recursive default codecs also require nonempty lists.
    const badTags: DefaultTree = { tags: [], links: {}, sides: {} };
    // @ts-expect-error An open map can omit a key but cannot store undefined.
    const badLink: Tree = { ...tree, links: { x: undefined } };
    // @ts-expect-error The same holds in the independent type-only file.
    const badStandalone: Standalone = { ...tree, links: { x: undefined } };
    // @ts-expect-error Only declared literal keys are available.
    const badSide: Tree = { ...tree, sides: { extra: [] } };
    const decode = Schema.decodeUnknownSync(TreeSchema, { onExcessProperty: "error" });
    function accepts(value: unknown) {
      try { decode(value); return true; } catch { return false; }
    }
    export default [
      accepts({ ...tree, links: { x: [item] } }),
      accepts(badLink), accepts({ ...tree, links: { "1": [] } }), accepts(badSide),
      ...[[], ["same", "same"], ["a", "b", "c"]].map(tags => accepts({ ...tree, tags })),
    ];
  `)).toStrictEqual([true, false, false, false, false, false, false]);
});
