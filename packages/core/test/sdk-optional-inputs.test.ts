import { expect, test } from "vitest";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";
import { bootstrapFromSources } from "../src/Descriptor.js";
import { runSdkExport } from "./run-generated-sdk.js";

const prelude = bootstrapFromSources("", `
  (type Test {:field String :path (Optional String) :ignoreCase (Optional Bool) :value (Optional Json)})
  (type Gate (Union Bool Test {:all (List Gate)}))
  (type Notice {:gate Gate :labels (Map String Test) :flag (Option Bool) :file FileRef})
  (define lower [x] x)
  (form (notice gate labels flag file)
    :types {:gate (Expr Bool) :labels (Map String Test) :flag (Option Bool) :file FileRef}
    :ir Notice {:gate (lower gate) :labels labels :flag flag :file file})`);
const config = {prelude, forms:["notice"], expressionInputs:{"notice.gate":"Gate"}, facade:true};

test("nested undefined is opt-in and never widens decoded contracts", () => {
  const {files} = generateEffectSdk(config);
  expect(runSdkExport(files, `
    import { Notice } from "./index.js";
    // @ts-expect-error the default stays exact
    const gate: Notice.Input["gate"] = {all:[{field:"x", path:undefined}]};
    export default true;
  `)).toBe(true);
}, 30000);

test("only optional input keys admit explicit undefined, including recursive expressions", () => {
  const {files} = generateEffectSdk({...config, optionalInputs:"omitUndefined"});
  const output = runSdkExport(files, `
    import { Effect } from "effect";
    import { Notice } from "./index.js";
    import { notice, schemas } from "./facade.js";
    const leaf = {field:"x", path:undefined, ignoreCase:undefined, value:null};
    const gate = {all:[false, {all:[leaf, {field:"y", value:0, ignoreCase:false}]}]};
    const input: Notice.Input = {gate, labels:{a:leaf}, flag:{_tag:"Some",value:false}, file:{path:"a", id:undefined}};
    const made = Notice.make(input);
    const exact: schemas.Gate = made.gate;
    if (false) {
      // @ts-expect-error decoded optional fields must be omitted
      const badOutput: schemas.Test = leaf;
      // @ts-expect-error required keys remain required
      Notice.make({...input, gate:{all:[{field:undefined}]}});
      // @ts-expect-error map entries cannot disappear
      Notice.make({...input, labels:{a:undefined}});
      // @ts-expect-error arbitrary JSON has no optional keys
      Notice.make({...input, gate:{field:"x",value:{k:undefined}}});
      // @ts-expect-error array elements are not optional
      Notice.make({...input, gate:{all:[undefined]}});
      // @ts-expect-error file path is required
      Notice.make({...input, file:{id:"a"}});
      // @ts-expect-error Some always carries a value
      Notice.make({...input, flag:{_tag:"Some"}});
    }
    if (!Object.hasOwn(leaf, "path")) throw Error("mutated input");
    export default [made, notice(gate, input.labels, input.flag, input.file),
      await Effect.runPromise(Notice.makeEffect(input)), Notice.decodeSync(made),
      await Effect.runPromise(Notice.decode(made))];
  `);
  const leaf = {field:"x",value:null};
  const expected = {gate:{all:[false,{all:[leaf,{field:"y",value:0,ignoreCase:false}]}]},
    labels:{a:leaf},flag:{_tag:"Some",value:false},file:{path:"a"}};
  expect(output).toStrictEqual(Array(5).fill(expected));
}, 30000);
