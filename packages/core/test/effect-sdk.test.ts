import { formPatternSlots } from "../src/Descriptor.js";
import { expect, test } from "vitest";
import { runSdk, runSdkExport } from "./run-generated-sdk.js";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";
import { elaborateSources } from "../src/descriptor/elaborate.js";
import { memoryFileResolver, withFileResolver } from "../src/source/files.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";

const prelude = bootstrapFromSources("", `
(type Label String)
(type NoteIR {:kind "note" :key String :title Label :visible Bool})
(type LinkIR {:kind String :key String :target String})
(type BoxIR {:key String :notes (List NoteIR)})
(type ModeIR {:key String :mode String})
(form (box key note ...) :types {:key (Declares Box) :note (List note)}
  :ir BoxIR {:key (str key) :notes note})
(form (mode key level) :types {:key (Declares Mode) :level (Union :draft :ready)}
  :ir ModeIR {:key (str key) :mode level})
(type Unused {:unrelated String})
(form (note key {:keys [title is-visible]})
  :types {:key (Declares Note) :title String :is-visible Bool}
  :ir NoteIR {:kind "note" :key (str key) :title title :visible is-visible})
(form (link key target)
  :types {:key (Declares Link) :target (Refers Note)}
  :ir LinkIR {:kind "link" :key (str key) :target (str target)})`);

test("compile and run the generated public modules in an Effect-only project", () => {
  const { files } = generateEffectSdk({ prelude, forms: ["note", "link", "mode", "box"] });
  expect(files).toEqual(generateEffectSdk({ prelude, forms: ["box", "mode", "link", "note"] }).files);
  expect(files["_schemas.ts"]).not.toContain("Unused");
  expect(files["_builders.ts"]?.match(/type __BoxChildInput =/g)).toHaveLength(1);
  expect(runSdk(files, `
    import { Note, Link, Box, Mode } from "./index.js";
    import { Effect, Exit } from "effect";
    // @ts-expect-error sharing the child type must retain required fields
    const wrongChild: Box.Input = {key: "box", note: [{key: "missing-fields"}]};
    const input: Note.Input = { key: "a", title: "A", isVisible: false };
    // @ts-expect-error required Boolean
    const bad: Note.Input = { key: "a", title: "A" };
    const note: Note.IR = await Effect.runPromise(Note.makeEffect(input));
    if (Mode.make({ key: "status", level: "ready" }).mode !== "ready") throw Error("variant");
    if (Box.make({ key: "box", note: [note] }).notes.length !== 1) throw Error("children");
    const link = Link.make({key: "b", target: note.key});
    if (!Exit.isFailure(await Effect.runPromiseExit(Note.decode({...note, extra: 1})))) throw Error("extra");
    if (!Exit.isFailure(await Effect.runPromiseExit(Note.makeEffect(bad)))) throw Error("invalid");
    console.log(JSON.stringify([Note.decodeSync(note), link]));
  `)).toEqual([
    { kind: "note", key: "a", title: "A", visible: false }, { kind: "link", key: "b", target: "a" },
  ]);
}, 30000);

test("reject incomplete or ambiguous selections", () => {
  for (const forms of [[], ["missing"], ["note", "note"]]) {
    expect(() => generateEffectSdk({ prelude, forms })).toThrow();
  }
});

test("preserve present JSON null through recursive records and omit ordinary nil", () => {
  const prelude = bootstrapFromSources("", `
    (type Operand Json)
    (type Condition {:test String :operand (Optional Operand) :label (Optional String)})
    (type Rule (Union Condition {:all (List Rule)} {:not Rule}))
    (type EntryIR {:kind "entry" :rule Rule})
    (define translate [x]
      {:all [{:not {:test "is" :operand (Some nil) :label nil}}
             {:test "absent" :operand nil} {:test "unset"}
             {:test "is" :operand false} {:test "is" :operand 0} {:test "is" :operand ""}]})
    (form (entry x) :types {:x Json} :ir EntryIR {:kind "entry" :rule (translate x)})`);
  const concrete = elaborateSources([{ sourceId: "case.lisp", source: "(entry true)" }], { prelude });
  expect(concrete.diagnostics).toEqual([]);
  const expected = concrete.declarations[0]!.payload;
  expect(expected).toStrictEqual({ kind: "entry", rule: { all: [
    { not: { test: "is", operand: null } }, { test: "absent" }, { test: "unset" },
    { test: "is", operand: false }, { test: "is", operand: 0 }, { test: "is", operand: "" },
  ] } });
  const { files } = generateEffectSdk({
    prelude, forms: ["entry"],
    adapters: { translate: { value: ([x], ctx) => ctx.lower(x!), type: () => "unknown" } },
  });
  const actual = runSdkExport(files, `
    import { Entry } from "./index.js";
    import { Entry as Builder } from "./_builders.js";
    import { Effect } from "effect";
    const x = { all: [
      { not: { test: "is", operand: null, label: null } },
      { test: "absent", operand: undefined }, { test: "unset" },
      { test: "is", operand: false }, { test: "is", operand: 0 }, { test: "is", operand: "" },
    ] } as const;
    const raw = Builder.make(x);
    const present: typeof raw.rule.all[0]["not"]["operand"] = null;
    const made = Entry.make({ x });
    const effect = await Effect.runPromise(Entry.makeEffect({ x }));
    const decoded = await Effect.runPromise(Entry.decode(JSON.parse(JSON.stringify(effect))));
    for (const result of [raw, made, effect, decoded]) {
      const items = result.rule;
      if (!("all" in items) || !("not" in items.all[0])) throw Error("Lost nested rule");
      if ("operand" in items.all[1] || "label" in items.all[0].not) throw Error("Not omitted");
    }
    export default [raw, made, effect, decoded, Entry.decodeSync(raw)];
  `);
  expect(actual).toStrictEqual(Array(5).fill(expected));
}, 30000);

test("File holes accept projected FileRef records and preserve optional metadata", () => {
  const prelude = bootstrapFromSources("", `
    (type AssetIR {:kind "asset" :title (String :min-length 1) :attachment (Optional FileRef)})
    (form (asset title {:keys [attachment]})
      :types {:title String :attachment (Optional (File :media-types ["application/pdf"]))}
      :ir AssetIR {:kind "asset" :title title :attachment attachment})`);
  const concrete = (source: string) => {
    const result = elaborateSources([{ sourceId: "example.lisp", source }], { prelude });
    expect(result.diagnostics).toEqual([]);
    return result.declarations[0]!.payload;
  };
  const source = '(asset "A" :attachment "./a.pdf")';
  const resolver = memoryFileResolver({ "a.pdf": new TextEncoder().encode("%PDF-1.4") });
  const resolved = withFileResolver(resolver, () => concrete(source), "example.lisp").value;
  const absent = concrete('(asset "A")');
  const pathOnly = concrete(source);
  expect(resolved).toMatchObject({ attachment: {
    path: "./a.pdf", id: "a.pdf", size: 8, sha256: expect.stringMatching(/^[a-f0-9]{64}$/), "media-type": "application/pdf",
  } });
  expect(pathOnly).toStrictEqual({ kind: "asset", title: "A", attachment: { path: "./a.pdf" } });
  const { files } = generateEffectSdk({ prelude, forms: ["asset"] });
  const actual = runSdk(files, `
    import { Effect, Exit } from "effect";
    import { Asset } from "./index.js";
    import { Asset as Builder } from "./_builders.js";
    // @ts-expect-error the host projects a record, never a path string
    const bad: Asset.Input = { title: "A", attachment: "./a.pdf" };
    // @ts-expect-error metadata is optional but path is required
    const missing: Asset.IR = { kind: "asset", title: "A", attachment: { size: 1 } };
    // @ts-expect-error size is numeric
    const wrong: Asset.Input = { title: "A", attachment: { path: "./a.pdf", size: "8" } };
    const complete = ${JSON.stringify(resolved)} as const;
    const input: Asset.Input = { title: "A", attachment: complete.attachment };
    const raw = Builder.make("A", { attachment: complete.attachment });
    const output = await Effect.runPromise(Asset.makeEffect(input));
    const absent = Asset.make({ title: "A" });
    if ("attachment" in absent) throw Error("Expected omission");
    for (const attachment of ["./a.pdf", null, {}, { path: 1 }, { path: "x", size: 1.5 },
      { path: "x", sha256: 1 }, { path: "x", id: false }, { path: "x", "media-type": 1 },
      { path: "x", mediaType: "application/pdf" }]) {
      const exit = await Effect.runPromiseExit(Asset.decode({ ...complete, attachment }));
      if (!Exit.isFailure(exit)) throw Error("Malformed reference passed: " + JSON.stringify(attachment));
    }
    if (!Exit.isFailure(await Effect.runPromiseExit(Asset.makeEffect({ title: "" })))) throw Error("Lost refinement");
    console.log(JSON.stringify([absent, Asset.make({ title: "A", attachment: { path: "./a.pdf" } }),
      raw, Asset.make(input), output, Asset.decodeSync(JSON.parse(JSON.stringify(output)))]));
  `);
  expect(actual).toStrictEqual([absent, pathOnly, resolved, resolved, resolved, resolved]);
}, 30000);

test("source FileRef declarations win and unrelated SDKs remain independent", () => {
  const custom = bootstrapFromSources("", `
    (type FileRef {:token (String :min-length 3)})
    (type Resource {:ref FileRef})
    (form (resource token) :types {:token String} :ir Resource {:ref {:token token}})`);
  const schema = generateEffectSdk({ prelude: custom, forms: ["resource"] }).files["_schemas.ts"]!;
  expect(schema).toContain("Schema.isMinLength(3)");
  expect(schema).not.toContain("sha256");
  expect(generateEffectSdk({ prelude, forms: ["note"] }).files["_schemas.ts"]).not.toContain("FileRef");
});

test("infer refined scalar inputs without weakening the generated decoder", () => {
  const prelude = bootstrapFromSources("", `
    (type Label (String :min-length 1))
    (type BatchIR {:label Label :count (Int :min 1)})
    (form (batch label count) :types {:label Label :count (Int :min 1)}
      :ir BatchIR {:label label :count count})`);
  const { files } = generateEffectSdk({ prelude, forms: ["batch"] });
  expect(runSdkExport(files, `
    import { Batch } from "./index.js";
    import { Effect, Exit } from "effect";
    // @ts-expect-error refined label must still be a string
    const badLabel: Batch.Input = { label: 1, count: 1 };
    // @ts-expect-error refined integer must still be a number
    const badCount: Batch.Input = { label: "a", count: "1" };
    for (const input of [{label: "", count: 1}, {label: "a", count: 0}]) {
      if (!Exit.isFailure(await Effect.runPromiseExit(Batch.makeEffect(input)))) throw Error("lost refinement");
    }
    export default Batch.make({label: "a", count: 1});
  `)).toStrictEqual({label: "a", count: 1});
}, 30000);

test("expose the authored pattern independently of schema field order", () => {
  const spec = bootstrapFromSources("", `
    (type ShelfIR {:key String :books (List String)})
    (form (shelf key {:keys [short-title]} books ...)
      :types {:books (List String) :short-title (Optional String) :key (Declares Shelf)}
      :ir ShelfIR {:key (str key) :books books})`).descriptions.get("shelf")!.surface!;
  expect(formPatternSlots(spec).map(({hole, kind, optional, type}) =>
    [hole, kind, optional, type === spec.holes.get(hole)])).toEqual([
    ["key", "positional", false, true],
    ["short-title", "option", true, true],
    ["books", "repeated", false, true],
  ]);
});

test("compose typed adapted expressions and repeated children through the SDK", () => {
  const prelude = bootstrapFromSources("", `
    (type Label (String :min-length 1))
    (type Rule (Union Bool {:not Rule}))
    (type Target {:kind "doc" :key Label})
    (type DocIR {:key Label})
    (type Requirement {:kind "requires" :target Target :rule (Optional Rule)})
    (type Item {:target Target :rule (Optional Rule)})
    (type PolicyIR {:key Label :title Label :rule Rule :items (List Item)})
    (type item Requirement)
    (define translate [x] x)
    (form (doc key) :types {:key (Declares Doc)} :ir DocIR {:key (str key)})
    (form (requires doc {:keys [when]}) :types {:doc (Refers Doc) :when (Optional (Expr Bool))}
      :ir Requirement {:kind "requires" :target {:kind "doc" :key (str doc)}
        :rule (if (nil? when) nil (translate when))})
    (form (policy key {:keys [title applies-when]} child ...)
      :types {:key (Declares Policy) :title Label :applies-when (Expr Bool) :child (List item)}
      :ir PolicyIR {:key (str key) :title title :rule (translate applies-when)
        :items (map (fn [r] {:target (get r :target) :rule (get r :rule)}) child)})`);
  const result = elaborateSources([{ sourceId: "test.lisp", source: `
    (doc a) (doc b)
    (policy guide :title "Review" :applies-when true (requires a :when false) (requires b))` }], {prelude});
  expect(result.diagnostics).toEqual([]);
  const options = {prelude, forms: ["policy", "requires"]};
  for (const [key, type] of [["policy.title", "Rule"], ["policy.applies-when", "Missing"]] as const) {
    expect(() => generateEffectSdk({...options, expressionInputs: {[key]: type}})).toThrow(/Expected/);
  }
  const {files} = generateEffectSdk({
    ...options,
    expressionInputs: {"policy.applies-when": "Rule", "requires.when": "Rule"},
    adapters: { translate: { value: ([x], ctx) => ctx.lower(x!), type: () => "unknown" } },
  });
  const actual = runSdkExport(files, `
    import { Policy, Requires } from "./index.js";
    import { Effect, Exit } from "effect";
    // @ts-expect-error invalid adapted rule
    const bad: Requires.Input = {doc: "a", when: {not: 42}};
    const input: Policy.Input = {
      key: "guide", title: "Review", appliesWhen: true,
      child: [Requires.make({doc: "a", when: false}), Requires.make({doc: "b"})],
    };
    // @ts-expect-error invalid parent predicate
    const wrong: Policy.Input = {...input, appliesWhen: "yes"};
    if (!Exit.isFailure(await Effect.runPromiseExit(Policy.makeEffect({...input, title: ""})))) throw Error("empty title");
    const made = Policy.make(input);
    const effect = await Effect.runPromise(Policy.makeEffect(input));
    export default [made, effect, Policy.decodeSync(JSON.parse(JSON.stringify(effect)))];
  `);
  const expected = result.declarations.at(-1)!.payload;
  expect(actual).toStrictEqual([expected, expected, expected]);
}, 30000);
