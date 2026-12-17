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
