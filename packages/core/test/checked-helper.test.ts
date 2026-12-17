import { expect, test } from "vitest";
import { analyzeFormBuilders, generateEffectSdk, generateFormBuilders } from "../src/DescriptorCodegen.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateSources } from "../src/descriptor/elaborate.js";
import { evaluate } from "../src/Engine.js";
import { runSdkExport } from "./run-generated-sdk.js";

const decide = `(define decide [flag] (let [label (if flag "yes" "no") flag false] {:outcome label :enabled flag}))`;
const source = `
${decide}
(define tag [unused] "entry")
(type Marker {:kind "entry"})
(form (marker input) :types {:input String} :ir Marker {:kind (tag input)})
(define wrap [key node] {:key (str key) :node node :children []})
(type Decision {:outcome String :enabled Bool})
(type Entry {:key String :node Decision :children (List String)})
(form (entry key flag) :types {:key Symbol :flag Bool} :ir Entry (wrap key (decide flag)))
(form (other key flag) :types {:key Symbol :flag Bool} :ir Entry (wrap key (decide flag)))
`;
const prelude = bootstrapFromSources([{ sourceId: "helpers.lisp", source }]);
const options = { prelude, forms: ["entry", "other", "marker"], checkedCoreHelpers: ["wrap", "decide", "tag"] };

test("compile shared checked helpers once and compare both branches with the VM and elaboration", async () => {
  const {files} = generateEffectSdk(options);
  expect(files).toEqual(generateEffectSdk({...options, forms:["marker","other","entry"]}).files);
  expect(files["_builders.ts"]?.match(/function __formaCore/g)).toHaveLength(3);
  expect(files["_builders.ts"]).not.toContain("@forma-language");
  const cases = runSdkExport(files, `
    import { Effect } from "effect";
    import { Entry, Other } from "./index.js";
    import { Entry as Raw, Marker, type EntryIR } from "./_builders.js";
    const kind: "entry" = Marker.make("input").kind;
    const result = Raw.make("test", true);
    const compatible: EntryIR = result;
    const label: "yes" | "no" = result.node.outcome;
    // @ts-expect-error preserve literal discriminants
    const bad: "other" = result.node.outcome;
    export default await Promise.all([true,false].map(async flag => {
      const input = {key:"test",flag};
      return [Raw.make("test",flag), Entry.make(input), await Effect.runPromise(Other.makeEffect(input))];
    }));
  `);
  const expected = [];
  for (const flag of [true,false]) {
    const result = elaborateSources([{sourceId: "use.lisp", source: `(entry test ${flag})`}], {prelude});
    if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
    const payload = result.declarations[0]!.payload;
    const vm = await evaluate({source: `${decide} (decide ${flag})`});
    expect(vm.diagnostics).toEqual([]);
    if (!(vm.value instanceof Map)) throw Error("Expected record");
    expect(payload).toMatchObject({node: Object.fromEntries([...vm.value].map(([k,v]) => [k.slice(1),v]))});
    expected.push([payload,payload,payload]);
  }
  expect(cases).toStrictEqual(expected);
});

function config(body: string) {
  const source = `
    (define helper [x] ${body})
    (type Row {:name String})
    (form (row x) :types {:x String} :ir Row {:name (helper x)})`;
  const sources = [{sourceId:"test.lisp", source}];
  const descriptors = bootstrapFromSources(sources).descriptions.list();
  return {sources, descriptors, imports:[], forms:["row"], checkedCoreHelpers:["helper"], mode:"ir" as const};
}

test.each(['(if x "a" false)', '(if x "a" missing)', '(first x)', '(helper x)', '(fn [y] y)', '{:1 x}'])(
  "unsupported checked body %s fails explicitly in analysis and generation", body => {
    const opts = config(body);
    expect(analyzeFormBuilders(opts).unsupported).toEqual(["row"]);
    const result = generateFormBuilders(opts);
    expect(result.skippedForms).toEqual(["row"]);
    expect(result.diagnostics[0]).toMatchObject({code:"codegen/unsupported-lowering", details:{helperPath:["row","helper"]}});
    expect(result.code).not.toContain("__formaCore");
    expect(() => generateFormBuilders({...opts, throwOnUnsupported:true})).toThrow();
  },
);

test("preserve direct adapter priority and reject overridden operations inside checked helpers", () => {
  const opts = config("(str x)");
  const helper = { value: () => '"adapter"', type: () => '"adapter"' };
  const code = generateFormBuilders({...opts, adapters:{helper}}).code;
  expect(code).toContain('"adapter"');
  expect(code).not.toContain("__formaCore");
  expect(generateFormBuilders({...opts, adapters:{str:helper}}).skippedForms).toEqual(["row"]);
  expect(() => generateFormBuilders({...opts, checkedCoreHelpers:["typo"]})).toThrow(/typo/);
  expect(generateFormBuilders({...opts, checkedCoreHelpers:[]}).code).not.toContain("__formaCore");
});

function chain(call = "(label flag)") {
  const source = `
    (define label [flag] (if flag "yes" "no"))
    (define entry-data [flag] {:name ${call}})
    (define ignored [x] (first x))
    (type RowIR {:name String})
    (form (row flag) :types {:flag Bool} :ir RowIR (entry-data flag))
    (form (simple flag) :types {:flag Bool} :ir RowIR {:name (label flag)})`;
  const sources = [{ sourceId: "chain.lisp", source }];
  const prelude = bootstrapFromSources(sources);
  return { prelude, sources, descriptors: prelude.descriptions.list(), forms: ["row", "simple"],
    checkedCoreHelpers: ["entry-data", "label", "ignored"], mode: "ir" as const, imports: [] };
}

test("check reachable selected calls and emit the shared callee once", () => {
  const opts = chain();
  expect(analyzeFormBuilders(opts).forms[0]?.usedHelpers).toEqual(["entry-data", "label"]);
  const { files } = generateEffectSdk(opts);
  expect(files["_builders.ts"]?.match(/function __formaCore/g)).toHaveLength(2);
  const actual = runSdkExport(files, `
    import { Row, Simple } from "./_builders.js";
    const literal: "yes" | "no" = Row.make(true).name;
    export default [Row.make(true), Row.make(false), Simple.make(true)];
  `);
  const result = elaborateSources([{sourceId: "use.lisp", source: "(row true) (row false) (simple true)"}], opts);
  expect(result.diagnostics).toEqual([]);
  expect(result.declarations).toHaveLength(3);
  expect(actual).toStrictEqual(result.declarations.map(d => d.payload));
});

test("report a bad helper argument at the authored call and keep unrelated forms", () => {
  const opts = chain('(label "false")');
  const analysis = analyzeFormBuilders(opts);
  expect(analysis.unsupported).toEqual(["row"]);
  expect(analysis.diagnostics[0]).toMatchObject({
    code: "codegen/unsupported-lowering", details: { helperPath: ["row", "entry-data", "label"] },
    span: { sourceId: "chain.lisp", startOffset: opts.sources[0]!.source.indexOf('"false"') },
  });
  const result = generateFormBuilders(opts);
  expect(result.skippedForms).toEqual(["row"]);
  expect(result.code.match(/function __formaCore/g)).toHaveLength(1);
});

test("reject dynamic, overridden and unselected nested calls", () => {
  const opts = chain();
  const label = { value: () => '"override"', type: () => '"override"' };
  expect(analyzeFormBuilders({...opts, adapters: { label }}).unsupported).toEqual(["row"]);
  expect(analyzeFormBuilders({...opts, checkedCoreHelpers: ["entry-data"]}).unsupported).toEqual(["row"]);
  expect(analyzeFormBuilders(chain("(let [label flag] (label flag))")).unsupported).toEqual(["row"]);
});

function bodies(flagType = "Bool") {
  const source = `
    (define label [flag] (if flag "published" "draft"))
    (type DocIR {:title String :status String})
    (form (doc title flag) :types {:title String :flag ${flagType}}
      :ir DocIR {:title title :status (label flag)})
    (form (draft title) :types {:title String}
      :ir DocIR {:title title :status "draft"})`;
  const sources = [{sourceId: "docs.lisp", source}];
  const prelude = bootstrapFromSources(sources);
  const forms = ["doc", "draft"];
  return { prelude, sources, descriptors: prelude.descriptions.list(), forms, checkedCoreForms: forms,
    checkedCoreHelpers: ["label"], mode: "ir" as const, imports: [] };
}

test("emit whole typed form bodies with and without helper calls", () => {
  const opts = bodies();
  const analysis = analyzeFormBuilders(opts);
  expect(analysis.diagnostics).toEqual([]);
  expect(analysis.forms.map(f => f.usedHelpers)).toEqual([["label"], []]);
  const { files } = generateEffectSdk(opts);
  expect(files["_builders.ts"]?.match(/function __formaCore/g)).toHaveLength(3);
  const result = runSdkExport(files, `
    import { Doc, Draft } from "./_builders.js";
    import { Doc as SDK } from "./index.js";
    const item = Doc.make("Guide", true);
    const title: "Guide" = item.title;
    const status: "draft" | "published" = item.status;
    const draft: "draft" = Draft.make("Test").status;
    // @ts-expect-error Only booleans are accepted.
    const invalid = () => Doc.make("Test", "false");
    export default [item, SDK.make({ title: "Test", flag: false }), Draft.make("Third")];
  `);
  const concrete = elaborateSources([{ sourceId: "example.lisp",
    source: '(doc "Guide" true) (doc "Test" false) (draft "Third")' }], opts);
  expect(concrete.diagnostics).toEqual([]);
  expect(concrete.declarations).toHaveLength(3);
  expect(result).toStrictEqual(concrete.declarations.map(d => d.payload));
}, 30_000);

test("use the declared hole type to reject an invalid call in the form body", () => {
  const opts = bodies("String");
  const report = analyzeFormBuilders(opts);
  expect(report.unsupported).toEqual(["doc"]);
  expect(report.diagnostics[0]).toMatchObject({
    code: "codegen/unsupported-lowering", details: { helperPath: ["doc", "label"] },
    span: { sourceId: "docs.lisp", startOffset: opts.sources[0]!.source.indexOf("(label flag)") + "(label ".length },
  });
  const result = generateFormBuilders(opts);
  expect(result.skippedForms).toEqual(["doc"]);
  expect(result.code.match(/function __formaCore/g)).toHaveLength(1);
  expect(() => generateEffectSdk(opts)).toThrow();
});

test("checked form selection fails closed without affecting unselected builders", () => {
  const opts = bodies();
  expect(() => generateFormBuilders({...opts, mode: "emit"})).toThrow(/checkedCoreForms requires IR/);
  expect(() => analyzeFormBuilders({...opts, checkedCoreForms: ["typo"]})).toThrow(/typo/);
  expect(analyzeFormBuilders(bodies("Int")).unsupported).toEqual(["doc"]);
  expect(analyzeFormBuilders({...opts, checkedCoreHelpers: []}).unsupported).toEqual(["doc"]);
  expect(analyzeFormBuilders({...opts, typeOverrides: {"doc.flag": "string"}}).unsupported).toEqual(["doc"]);
  expect(analyzeFormBuilders({...opts, checkedCoreForms: ["draft"], checkedCoreHelpers: []}).unsupported).toEqual([]);
});
