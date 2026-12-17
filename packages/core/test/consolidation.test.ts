import { expect, test } from "vitest";
import { emit, emitMany } from "../src/Artifact.js";
import { openSession } from "../src/Session.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { generateEffectSdk } from "../src/descriptor/effect-sdk.js";
import { collectPreludeDefinitions } from "../src/descriptor/ir-lowering.js";

test("shared batch projections agree with isolated selections, including failures and revisions", () => {
  const session = openSession({id: "batch"});
  session.rememberSource({kind:"prelude", id:"p", text: `
    (type IR {:kind String :name String})
    (form (doc key) :types {:key (Declares Doc)} :ir IR {:kind "entry" :name (str key)})
    (form (read key) :types {:key (Refers Doc)} :ir IR {:kind "entry" :name (str key)})`});
  session.rememberSource({id:"a", text:"(doc example)"});
  session.rememberSource({id:"b", text:"(read example)"});
  session.rememberSource({id:"bad", text:"(read missing)"});
  const sourceIds = ["b", "a", "bad", "b"];
  for (const key of ["example", "other", "example"]) {
    session.rememberSource({id:"a", text:"(doc " + key + ")"});
    const batch = emitMany({session, sourceIds});
    expect(batch.results).toStrictEqual(sourceIds.map(sourceId => ({sourceId, ...emit({session, sourceId})})));
    expect(batch.results.map(r => r.ok)).toEqual([key === "example", true, false, key === "example"]);
  }
});

test("preparsed declarations and legacy snapshots preserve refinements and SDK output", () => {
  const prelude = bootstrapFromSources([
    {sourceId: "types", source: '(type Label (String :min-length 2)) (type IR {:title Label :file (Optional FileRef)})'},
    {sourceId: "forms", source: '(form (doc title) :types {:title String} :ir IR {:title title})'},
  ]);
  const {units, ...legacy} = prelude;
  expect(units).toHaveLength(2);
  const sdk = generateEffectSdk({prelude, forms:["doc"]});
  expect(sdk).toEqual(generateEffectSdk({prelude:legacy, forms:["doc"]}));
  expect(sdk.files["_schemas.ts"]).toContain("FileRefSchema");
});

test("helper recursion respects lexical names and mutually recursive components", () => {
  const source = `
    (define shadow [shadow] shadow)
    (define other [x] (let [other x] other))
    (define a [x] (b x))
    (define b [x] (a x))
    (define loop [x] (loop x))`;
  expect(collectPreludeDefinitions([{source}]).recursiveHelpers).toEqual(new Set(["a","b","loop"]));
});
