import { Effect } from "effect";
import { expect, test } from "vitest";
import { bootstrapFromSources } from "../src/Descriptor.js";
import { verifyEffectSdk } from "../src/Node.js";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";

const prelude = bootstrapFromSources("", `
  (type FlagIR {:active (Optional Bool)})
  (form (flag {:keys [active]})
    :examples [[(flag)] [(flag :active false)]]
    :types {:active (Optional Bool)} :ir FlagIR {:active active})
  (type PredicateIR {:enabled Bool})
  (form (predicate enabled) :types {:enabled (Expr Bool)}
    :examples [[(predicate true)]]
    :ir PredicateIR {:enabled enabled})`);

const identity = (x: unknown) => x;
const good = {
  make: identity, makeEffect: (x: unknown) => Effect.succeed(x),
  decodeSync: identity, decode: (x: unknown) => Effect.succeed(x),
};
const sdk = { Flag: good, Predicate: good };

test("facade replay distinguishes host arguments, escaped options and repeated cases", async () => {
  const prelude = bootstrapFromSources("", `
    (type Parcel {:label String :value (Optional Bool)})
    (form (package label {:keys [package]})
      :types {:label String :package (Optional Bool)}
      :scope {:label (fn [holes] {})}
      :ir Parcel {:label label :value package})`);
  const forms = ["package"];
  const {facade:entries} = generateEffectSdk({prelude, forms, allowCheckedForms:true, facade:{
    inputs:{"package.label":{from:"./label.js", export:"unwrap"}},
  }});
  expect(entries[0]?.hasScope).toBe(true);
  const build = ({label, package_:value}: {label:string; package_?:boolean}) =>
    value === undefined ? {label} : {label,value};
  const sdk = {Package:{...good, make:build, makeEffect:(i:Parameters<typeof build>[0]) => Effect.succeed(build(i))}};
  const examples = ["", " :package false", " :package true"].map((suffix,i) =>
    ({sourceId:i+".lisp", source:'(package "box"'+suffix+')'}));
  const exports = { package_: (host:{text:string}, options:{package?:boolean}) =>
    build({label:host.text, ...(options.package === undefined ? {} : {package_:options.package})}) };
  const options = {prelude, forms, sdk, examples};
  expect(await verifyEffectSdk({...options, facade:{entries,exports}})).toMatchObject({
    ok:false, unsupported:3, missingAdapters:["package.label"],
  });
  const adapters = {"package.label":(value:unknown) => ({text:value})};
  const report = await verifyEffectSdk({...options, facade:{entries,exports,adapters}});
  expect(report, JSON.stringify(report)).toMatchObject({ok:true, passed:3, direct:["package"]});
  for (const mapping of [[], [...entries,...entries]]) {
    expect(await verifyEffectSdk({...options, facade:{entries:mapping,exports,adapters}}))
      .toMatchObject({ok:false, unsupported:3});
  }
});

test.each(["make", "makeEffect", "decode", "decodeSync"] as const)("isolates broken %s before serialization", async stage => {
  const broken = () => {
    const value = { active: undefined };
    return stage === "makeEffect" || stage === "decode" ? Effect.succeed(value) : value;
  };
  const report = await verifyEffectSdk({prelude, forms: ["flag"], sdk: {Flag: {...good, [stage]: broken}}});
  expect(report).toMatchObject({ok: false, failed: 2, passed: 0, direct: [], uncovered: ["flag"]});
  for (const c of report.cases) expect(c.diagnostic).toMatchObject({stage, path: ["flag"]});
});

test("keeps invalid source, missing expression adapters and unsupported targets distinct", async () => {
  const report = await verifyEffectSdk({prelude, forms: ["flag", "predicate"], sdk, examples: [
    {sourceId: "setup.lisp", source: "(flag) (predicate true)"},
    {sourceId: "invalid.lisp", source: "(flag :invalid true)"},
    {sourceId: "empty.lisp", source: "; no declaration"},
    {sourceId: "valid.lisp", source: "(flag :active false)"},
  ]});
  expect(report).toMatchObject({
    ok: false, direct: ["flag"], passed: 1, failed: 1, unsupported: 2,
    missingAdapters: ["predicate.enabled"], uncovered: ["predicate"],
  });
  expect(report.cases[0]?.diagnostic).toMatchObject({stage: "input", path: ["predicate","enabled"]});
  expect(report.cases[1]?.diagnostic?.sourceDiagnostics?.[0]).toMatchObject({
    code: expect.any(String), span: {sourceId: "invalid.lisp"},
  });
  expect(report.cases.map(c => c.status)).toEqual(["unsupported", "failed", "unsupported", "passed"]);
});

test("a missing namespace or no examples cannot pass vacuously", async () => {
  expect(await verifyEffectSdk({prelude, forms: ["flag"], sdk: {}})).toMatchObject({ok: false, unsupported: 2});
  expect(await verifyEffectSdk({prelude, forms: ["flag"], sdk, examples: []})).toMatchObject({ok: false, uncovered: ["flag"]});
});

test("treats lists inside Syntax records as data without invoking a same-named builder", async () => {
  const prelude = bootstrapFromSources("", `
    (type KindIR {:value String})
    (form (kind fields) :types {:fields Syntax} :ir KindIR {:value "literal"})`);
  function make({fields}: {fields: {type: string[]}}) {
    expect(fields.type).toStrictEqual(["kind", "fast", "slow"]);
    return {value: "literal"};
  }
  const report = await verifyEffectSdk({
    prelude, forms: ["kind"], examples: [{sourceId: "data.lisp", source: '(kind {:type (kind "fast" "slow")})'}],
    sdk: {Kind: {...good, make, makeEffect: (input: Parameters<typeof make>[0]) => Effect.succeed(make(input))}},
  });
  expect(report).toMatchObject({ok: true, direct: ["kind"], nestedOnly: []});
});

test("standalone replay catches a wrong child hidden by a parent that discards it", async () => {
  const prelude = bootstrapFromSources("", `
    (type KeyIR {:name String})
    (form (key name) :types {:name (Declares Key)} :ir KeyIR {:name (str name)})
    (type ItemIR {:ref String})
    (form (item ref) :types {:ref (Refers Key)} :ir ItemIR {:ref (str ref)})
    (type BatchIR {:done Bool})
    (form (batch child ...) :types {:child (List item)}
      :examples [[(key alpha) (batch (item alpha) (item alpha))]]
      :ir BatchIR {:done true})`);
  const batch = {...good, make: () => ({done:true}), makeEffect: () => Effect.succeed({done:true})};
  const item = {...good, make: () => ({ref:"wrong"}), makeEffect: () => Effect.succeed({ref:"wrong"})};
  const options = { prelude, forms:["batch","item"], sdk:{Batch:batch, Item:item} };
  expect(await verifyEffectSdk(options)).toMatchObject({ok:true, passed:1, nestedOnly:["item"]});
  const report = await verifyEffectSdk({...options, replayNested:true});
  expect(report).toMatchObject({ok:false, passed:1, failed:1, nestedOnly:["item"]});
  expect(report.cases[1],JSON.stringify(report.cases[1])).toMatchObject({standalone:true, target:"item", diagnostic:{stage:"make"}});
  const correct = {...options, sdk:{Batch:batch,Item:good}, replayNested:true};
  expect(await verifyEffectSdk(correct)).toMatchObject({ok:true, passed:2, direct:["batch","item"], nestedOnly:[]});
  const explicit = await verifyEffectSdk({...correct, additionalExamples:[
    {sourceId:"direct.lisp",source:"(key beta) (item beta)"},
  ]});
  expect(explicit.passed).toBe(2);
  expect(explicit.cases[1]?.sourceId).toBe("direct.lisp");
  expect(explicit.cases[1]?.standalone).toBeUndefined();
});
