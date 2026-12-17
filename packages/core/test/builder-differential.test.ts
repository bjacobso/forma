import { deepStrictEqual } from "node:assert/strict";
import { expect, test } from "vitest";
import { analyzeFormBuilders, generateEffectSdk } from "../src/DescriptorCodegen.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateSources } from "../src/descriptor/elaborate.js";
import { runSdkExport } from "./run-generated-sdk.js";

const sources = [{ sourceId: "settings.lisp", source: `
  (define status [enabled] (if enabled "active" "inactive"))
  (define wrap [label options] {:status label :options options})
  (define compact [record]
    (reduce (fn [result [key value]]
              (if (nil? value) result (assoc result key value)))
            {} (meta/entries record)))
  (type Options {:note (Option String) :limit (Option Int) :visible (Option Bool)})
  (type SettingIR {:status String :options Options})
  (form (setting enabled {:keys [note limit visible]})
    :types {:enabled Bool :note (Option String) :limit (Option Int) :visible (Option Bool)}
    :ir SettingIR
    (wrap (status enabled) (compact {:note note :limit limit :visible visible})))
` }];
const prelude = bootstrapFromSources(sources);
const forms = ["setting"];

test("the parity runner distinguishes omitted properties from explicit undefined", () => {
  const result = runSdkExport({}, "export default { options: { note: undefined } };");
  deepStrictEqual(result, { options: { note: undefined } });
  expect(() => deepStrictEqual(result, { options: {} })).toThrow();
});

// Keep the public calls independent of the generator's parameter layout.
const cases = [
  ["(setting true)", "{ enabled: true }"],
  ['(setting false :note "" :limit 0 :visible false)', '{ enabled: false, note: "", limit: 0, visible: false }'],
  ['(setting true :note "ok")', '{ enabled: true, note: "ok" }'],
  ["(setting false :limit 4 :visible true)", "{ enabled: false, limit: 4, visible: true }"],
  ["(setting true :visible false)", "{ enabled: true, visible: false }"],
  ["(setting false :limit 0)", "{ enabled: false, limit: 0 }"],
  ['(setting true :limit 1 :note "")', '{ enabled: true, note: "", limit: 1 }'],
  ['(setting false :visible true :note "ok")', '{ enabled: false, note: "ok", visible: true }'],
] as const;

test.each([
  { mode: "inline", checkedCoreHelpers: [] },
  { mode: "selected helpers", checkedCoreHelpers: ["status", "wrap"] },
  { mode: "checked fold", checkedCoreHelpers: ["status", "wrap", "compact"] },
])("$mode agrees with elaboration before and after wire encoding", ({ checkedCoreHelpers }) => {
  const { files } = generateEffectSdk({ prelude, forms, checkedCoreHelpers });
  expect(files["_builders.ts"]?.match(/function __formaCore/g) ?? []).toHaveLength(checkedCoreHelpers.length);
  const results = runSdkExport(files, `
    import { Effect } from "effect";
    import { Setting } from "./index.js";
    import { Setting as Raw } from "./_builders.js";
    // @ts-expect-error The public input must reject a string at the Bool slot.
    const invalid: Setting.Input = { enabled: "false" };
    async function exercise(input: Setting.Input) {
      const { enabled, ...options } = input;
      const raw = Raw.make(enabled, options);
      const status: "active" | "inactive" = raw.status;
      // @ts-expect-error Neither status is an arbitrary string.
      const wrong: "pending" = raw.status;
      const made = Setting.make(input);
      const effect = await Effect.runPromise(Setting.makeEffect(input));
      const decoded = await Effect.runPromise(Setting.decode(JSON.parse(JSON.stringify(effect))));
      return { raw, made, effect, decoded };
    }
    export default await Promise.all([${cases.map(([, input]) => `exercise(${input})`).join(",")}]);
  `);
  const expected = cases.map(([source]) => {
    const result = elaborateSources([{ sourceId: "case.lisp", source }], { prelude });
    expect(result.diagnostics, source).toEqual([]);
    expect(result.declarations, source).toHaveLength(1);
    const { payload } = result.declarations[0]!;
    return { raw: payload, made: payload, effect: payload, decoded: payload };
  });
  deepStrictEqual(results, expected);
}, 30_000);

test("a fold that reads the accumulator cannot use the write-only projection", () => {
  const invalid = sources.map(s => ({...s, source: s.source.replace("(assoc result key value)", "(assoc result key result)")}));
  const prelude = bootstrapFromSources(invalid);
  const checkedCoreHelpers = ["compact"];
  const result = analyzeFormBuilders({ descriptors: prelude.descriptions.list(), sources: invalid, forms, checkedCoreHelpers });
  expect(result.unsupported).toEqual(forms);
  expect(result.diagnostics[0]).toMatchObject({
    code: "codegen/unsupported-lowering", details: { helperPath: ["setting", "compact"] },
  });
  expect(() => generateEffectSdk({ prelude, forms, checkedCoreHelpers })).toThrow(/accumulator/);
});

test("checked entry folds preserve order, transformed values and dangerous own keys", () => {
  const library = bootstrapFromSources("", `
    (define rename [input]
      (reduce (fn [out [id text]] (assoc out (keyword/name id) {:title text}))
              {} (meta/entries input)))
    (define keep-absent [input]
      (reduce (fn [out [id text]] (if (nil? text) (assoc out id "missing") out))
              {} (meta/entries input)))
    (type ViewIR {:labels Json :keys (List String) :missing Json})
    (form (view rows) :types {:rows Syntax} :ir ViewIR
      (let [labels (rename rows)]
        {:labels labels :keys (keys labels) :missing (keep-absent rows)}))`);
  const { files } = generateEffectSdk({ prelude: library, forms: ["view"],
    checkedCoreHelpers: ["rename", "keep-absent"] });
  const actual = runSdkExport(files, `
    import { View, formaOrderedRecord } from "./_builders.js";
    const input = formaOrderedRecord([["z", "first"], ["10", "ten"], ["2", "two"],
      ["__proto__", "safe"], ["constructor", "own"], ["ñ", "unicode"]] as const);
    const result = View.make(input);
    const title: string = result.labels.z.title;
    // @ts-expect-error preserve the entry value type through the transform
    const bad: number = result.labels.z.title;
    for (const value of [null, "wrong", [], { "1": "ambiguous", z: "last" }]) {
      let rejected = false;
      try { View.make(value); } catch (error) { rejected = error instanceof TypeError; }
      if (!rejected) throw Error("invalid record accepted");
    }
    export default [result, View.make({}), View.make({ empty: null, present: false }).missing];
  `);
  const expected: readonly unknown[] = [
    { labels: { z: {title:"first"}, "10": {title:"ten"}, "2": {title:"two"},
      ["__proto__"]: {title:"safe"}, constructor: {title:"own"}, ñ: {title:"unicode"} },
      keys: ["z", "10", "2", "__proto__", "constructor", "ñ"], missing: {} },
    { labels: {}, keys: [], missing: {} }, { empty: "missing" },
  ];
  deepStrictEqual(actual, expected);
});

test("checked folds infer the union of both writes before projecting their values", () => {
  const prelude = bootstrapFromSources("", `
    (define fill [input]
      (reduce (fn [out [k v]]
        (if (nil? v) (assoc out "first" "missing") (assoc out (keyword/name k) v)))
        {} (meta/entries input)))
    (type FilledIR {:values Json})
    (form (filled rows) :types {:rows Syntax} :ir FilledIR {:values (fill rows)})`);
  const { files } = generateEffectSdk({ prelude, forms: ["filled"], checkedCoreHelpers: ["fill"] });
  const actual = runSdkExport(files, `
    import { Filled } from "./_builders.js";
    const result = Filled.make({ a: null, b: "present" });
    const value: "missing" | "present" = result.values.b;
    // @ts-expect-error the callback also writes the input value
    const missing: "missing" = result.values.b;
    export default result;
  `);
  const result = elaborateSources([{ sourceId: "example.lisp",
    source: '(filled {:a nil :b "present"})' }], { prelude });
  expect(result.diagnostics).toEqual([]);
  deepStrictEqual(actual, result.declarations[0]!.payload);
});

test("only the non-nil branch narrows an optional entry value", () => {
  const prelude = bootstrapFromSources("", `
    (define compact [record]
      (reduce (fn [out [k v]] (if (nil? v) out (assoc out k v)))
        {} (meta/entries record)))
    (define keep [record]
      (reduce (fn [out [k v]] (if (nil? v) (assoc out k v) out))
        {} (meta/entries record)))
    (type LabelIR {:fields Json :absent Json})
    (form (label name {:keys [note]}) :types {:name String :note (Option String)} :ir LabelIR
      {:fields (compact {:name name :note note}) :absent (keep {:note note})})`);
  for (const checkedCoreHelpers of [[], ["compact"]]) {
    const { files } = generateEffectSdk({ prelude, forms: ["label"], checkedCoreHelpers });
    const actual = runSdkExport(files, `
      import { Label } from "./_builders.js";
      const build = (options: { note?: string }) => Label.make("Guide", options);
      const fields: Readonly<Record<string, string>> = build({}).fields;
      // @ts-expect-error present entries are strings, never numbers
      const bad: number = build({}).fields.name;
      // @ts-expect-error the other fold deliberately writes nil, projected to JSON null
      const invalid: string = build({}).absent.note;
      export default [fields, build({ note: "" }).fields, build({}).absent];
    `);
    deepStrictEqual(actual, [{name: "Guide"}, {name: "Guide", note: ""}, {note: null}]);
  }
});

test("infer all reducer writes and tuple slots without splitting printed types", () => {
  const prelude = bootstrapFromSources("", `
    (define copy [record]
      (reduce (fn [out [key value]] (if (nil? value) out (assoc out key value)))
        {} (meta/entries record)))
    (type ReportIR {:out Json :empty Json :category String :enabled Bool})
    (form (report a b) :types {:a Bool :b Bool} :ir ReportIR
      (let [[category enabled] ["open,closed" true]
            rows {:first a :second b}]
        {:category category :enabled enabled :empty (copy {})
         :out (reduce (fn [out [key flag]]
                        (if flag (assoc out key "present") (assoc out key false)))
                      {} (meta/entries rows))}))`);
  const { files } = generateEffectSdk({ prelude, forms: ["report"] });
  const actual = runSdkExport(files, `
    import { Report, type ReportIR } from "./_builders.js";
    const result = Report.make(true, false);
    const contract: ReportIR = result;
    const category: "open,closed" = contract.category;
    const enabled: true = contract.enabled;
    const second: false | "present" = result.out.second;
    // @ts-expect-error the second branch can write false
    const firstOnly: "present" = result.out.second;
    // @ts-expect-error neither branch writes a number
    const number: number = result.out.first;
    export default result;
  `);
  const result = elaborateSources([{ sourceId: "example.lisp",
    source: "(report true false)" }], { prelude });
  expect(result.diagnostics).toEqual([]);
  deepStrictEqual(actual, result.declarations[0]!.payload);
});

test("opaque entries stay guarded through mapping and tuple destructuring", () => {
  const prelude = bootstrapFromSources("", `
    (type IndexIR {:values Json :labels Json})
    (define title [[key entry]] (rest (get entry :titles)))
    (form (index-rows rows fields) :types {:rows (List Json) :fields Syntax} :ir IndexIR
      {:values (map (fn [row] (get row :title)) rows)
       :labels (map title (meta/entries fields))})`);
  const { files } = generateEffectSdk({ prelude, forms: ["index-rows"] });
  const result = runSdkExport(files, `
    import { IndexRows } from "./_builders.js";
    export default IndexRows.make([{title: "first"}], { k: { titles: ["skip", "second"] } });
  `);
  deepStrictEqual(result, { values: ["first"], labels: [["second"]] });
});

test("checked form bodies can pass mixed record literals to a checked fold", () => {
  const prelude = bootstrapFromSources("", `
    (define compact [input]
      (reduce (fn [out [k v]] (if (nil? v) out (assoc out k v))) {} (meta/entries input)))
    (type PanelIR {:fields Json})
    (form (panel title other flag) :types {:title String :other String :flag Bool} :ir PanelIR
      {:fields (compact {:title title :other other :flag flag})})`);
  const { files } = generateEffectSdk({ prelude, forms: ["panel"],
    checkedCoreForms: ["panel"], checkedCoreHelpers: ["compact"] });
  const actual = runSdkExport(files, `
    import { Panel } from "./_builders.js";
    const result = Panel.make("Help", "", false);
    const value: "Help" | "" | false = result.fields.flag;
    // @ts-expect-error the record also contains a boolean
    const text: string = result.fields.flag;
    export default result;
  `);
  const result = elaborateSources([{ sourceId: "example.lisp",
    source: '(panel "Help" "" false)' }], { prelude });
  expect(result.diagnostics).toEqual([]);
  deepStrictEqual(actual, result.declarations[0]!.payload);
});

test("a checked fold cannot assume every field in a mixed record is a Bool", () => {
  const prelude = bootstrapFromSources("", `
    (define enabled [input]
      (reduce (fn [out [k v]] (if v (assoc out k "yes") out)) {} (meta/entries input)))
    (type PanelIR {:fields Json})
    (form (panel title flag) :types {:title String :flag Bool} :ir PanelIR
      {:fields (enabled {:title title :flag flag})})`);
  expect(() => generateEffectSdk({ prelude, forms: ["panel"], checkedCoreForms: ["panel"],
    checkedCoreHelpers: ["enabled"] })).toThrow(/Bool/);
});

test("keys retains keyword spelling through entry folds without changing IR field names", () => {
  const prelude = bootstrapFromSources("", `
    (define copy [input]
      (reduce (fn [out [k v]] (assoc out k v)) {} (meta/entries input)))
    (type ListingIR {:fields Json :names Json :present Bool})
    (form (listing title) :types {:title String} :ir ListingIR
      (let [l (copy {:a title "b" title})]
        {:fields l :names (keys l) :present (contains? (keys l) :a)}))`);
  const result = elaborateSources([{ sourceId: "example.lisp",
    source: '(listing "Guide")' }], { prelude });
  expect(result.diagnostics).toEqual([]);
  const expected = result.declarations[0]!.payload;
  deepStrictEqual(expected, { fields: { a: "Guide", b: "Guide" }, names: [":a", "b"], present: true });
  for (const checkedCoreHelpers of [[], ["copy"]]) {
    const { files } = generateEffectSdk({ prelude, forms: ["listing"], checkedCoreHelpers });
    const actual = runSdkExport(files, `
      import { Listing } from "./_builders.js";
      export default Listing.make("Guide");
    `);
    deepStrictEqual(actual, expected);
  }
});
