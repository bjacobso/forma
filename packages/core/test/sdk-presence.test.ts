import { expect, test } from "vitest";
import { bootstrapFromSources } from "../src/Descriptor.js";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";
import { runSdkExport } from "./run-generated-sdk.js";

test("guards preserve zero, empty strings and ordered cond prefixes without claiming unknown checks", () => {
  const prelude = bootstrapFromSources("", `
    (type Output {:done Bool})
    (form (delay {:keys [a b c]})
      :types {:a (Optional Int) :b (Optional Int) :c (Optional Int)}
      :check (fn [{:keys [a b c]}]
        (if (= (count (filter (fn [n] (not (nil? n))) [a b c])) 1)
          [] [{:severity :error :code "delay/one" :message "Choose one."}]))
      :ir Output {:done true})
    (form (label mode {:keys [text]})
      :types {:mode (Union "auto" "manual") :text (Optional String)}
      :check (fn [{:keys [mode text]}]
        (cond
          (= (= mode "manual") (nil? text))
            [{:severity :error :code "label/mode" :message "Choose text for manual labels."}]
          (string? text) []
          (nil? text) [{:severity :error :code "label/late" :message "Late."}]
          :else []))
      :ir Output {:done true})`);
  const options = { prelude, forms:["delay","label"], allowCheckedForms:true };
  expect(generateEffectSdk(options).files["Delay.ts"]).not.toContain("inputChecks");
  const {files} = generateEffectSdk({...options,inputChecks:"presence"});
  const actual = runSdkExport(files, `
    import { Delay, Label } from "./index.js";
    function check(fn: () => {done:boolean}) {
      try { return fn().done; }
      catch (e) { if (e instanceof Error && "code" in e) return e.code; throw e; }
    }
    export default [
      check(() => Delay.make({b:0})), check(() => Delay.make({})), check(() => Delay.make({a:1,c:0})),
      check(() => Label.make({mode:"manual",text:""})), check(() => Label.make({mode:"manual"})),
      Label.inputChecks,
    ];
  `);
  expect(actual).toStrictEqual([true,"delay/one","delay/one",true,"label/mode",
    {codes:["label/mode"],residual:true,scope:false}]);
});
