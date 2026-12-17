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

test("selecting compact reports the unsupported fold instead of silently inlining it", () => {
  const checkedCoreHelpers = ["compact"];
  const result = analyzeFormBuilders({ descriptors: prelude.descriptions.list(), sources, forms, checkedCoreHelpers });
  expect(result.unsupported).toEqual(forms);
  expect(result.diagnostics[0]).toMatchObject({
    code: "codegen/unsupported-lowering", details: { helperPath: ["setting", "compact"] },
  });
  expect(() => generateEffectSdk({ prelude, forms, checkedCoreHelpers })).toThrow(/reduce/);
});
