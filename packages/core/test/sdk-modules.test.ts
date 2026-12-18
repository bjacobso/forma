import { expect, test } from "vitest";
import { bootstrapFromSources } from "../src/Descriptor.js";
import { FormBuilderCodegenError, generateEffectSdk, type EffectModuleBinding } from "../src/DescriptorCodegen.js";
import { runSdkExport } from "./run-generated-sdk.js";

const prelude = bootstrapFromSources([{sourceId:"shelves.lisp", source:`
  (type Stamp {:day String :caption (Optional String)})
  (type ShelfIR {:kind "shelf" :key String :items (List Stamp)})
  (form (date day {:keys [caption]})
    :types {:day String :caption (Optional String)}
    :ir Stamp {:day day :caption caption})
  (form (shelf key items ...)
    :types {:key String :items (List date)}
    :ir ShelfIR {:kind "shelf" :key key :items items})
  (form (package day {:keys [package]})
    :types {:day String :package (Optional String)}
    :ir Stamp {:day day :caption package})`}]);
const config = {prelude, forms:["shelf","date","package"], optionalInputs:"omitUndefined" as const};
const modules = {
  shelf:{module:"Shelf",member:"define",primary:true},
  date:{module:"Shelf",member:"on",sdk:"Date"},
  package:{module:"Parts",member:"wrap",sdk:"Box"},
};
const facade = {names:{package:"wrapBox"}, inputs:{"package.day":{from:"./host.js", export:"convert"}}};

test("module barrels preserve the actual facade and SDK exports", () => {
  const generated = generateEffectSdk({...config, facade, modules});
  const flat = generateEffectSdk({...config, facade});
  expect(generateEffectSdk(config).files).not.toHaveProperty("modules/index.ts");
  expect(flat.modules).toEqual([]);
  expect(generated.facade).toEqual(flat.facade);
  for (const [file, text] of Object.entries(flat.files)) expect(generated.files[file]).toBe(text);
  expect(generated.modules).toMatchObject([
    {form:"date", sdkExport:"Date_", module:"Shelf", member:"on", sdk:"Date", primary:false},
    {form:"package", functionName:"wrapBox", file:"modules/Parts.ts", sdk:"Box"},
    {form:"shelf", result:"ShelfIR", primary:true},
  ]);
  expect(generateEffectSdk({...config, facade, forms:[...config.forms].reverse(),
    modules:{package:modules.package, date:modules.date, shelf:modules.shelf}})).toEqual(generated);
  const result = runSdkExport({...generated.files,
    "host.ts": "export const convert = (value: {day:string}) => value.day;",
  }, `
    import { Effect } from "effect";
    import { Shelf, Parts } from "./modules/index.js";
    import * as sdk from "./index.js";
    import * as flat from "./facade.js";
    if (Shelf.define !== flat.shelf || Shelf.on !== flat.date || Parts.wrap !== flat.wrapBox ||
        Shelf.make !== sdk.Shelf.make || Shelf.Schema !== sdk.Shelf.Schema ||
        Shelf.Date !== sdk.Date_ || Parts.Box !== sdk.Package) throw Error("wrapped export");
    const a = Shelf.on("Mon", {caption:undefined});
    const b = Parts.wrap({day:"Tue"}, {package:""});
    const input: Shelf.Input = {key:"a",items:[a,b]};
    const made: Shelf.IR = Shelf.define("a", a, b);
    const literal: "shelf" = made.kind;
    if (false) {
      // @ts-expect-error host conversion still requires an object
      Parts.wrap("Tue");
      // @ts-expect-error no primary for this module
      Parts.make({});
      // @ts-expect-error child SDK IR remains exact
      const invalid: Shelf.Date.IR = {day:"Mon", caption:undefined};
      // @ts-expect-error repeated children need a day
      Shelf.define("a", {caption:"bad"});
    }
    export default [made, Shelf.make(input), await Effect.runPromise(Shelf.makeEffect(input)),
      Shelf.decodeSync(made), await Effect.runPromise(Shelf.decode(made)),
      await Effect.runPromise(Shelf.Date.makeEffect({day:"Mon"})),
      await Effect.runPromise(Parts.Box.makeEffect({day:"Tue",package_:""}))];
  `);
  const items = [{day:"Mon"},{day:"Tue",caption:""}];
  expect(result).toStrictEqual([...Array(5).fill({kind:"shelf",key:"a",items}), ...items]);
}, 30000);

test("a standalone primary implies a facade and retains escaped names", () => {
  const options = {prelude, forms:["package"], modules:{package:{module:"Parcel",member:"define",primary:true}}};
  const {files, modules} = generateEffectSdk(options);
  expect(modules[0]?.functionName).toBe("package_");
  expect(runSdkExport(files, `
    import { Parcel } from "./modules/index.js";
    export default [Parcel.define("Thu"), Parcel.make({day:"Thu"})];
  `)).toStrictEqual([{day:"Thu"},{day:"Thu"}]);
  expect(() => generateEffectSdk({...options, facade:false})).toThrow(/require the facade/);
}, 30000);

test("mapping errors are deterministic and point to the authored form when available", () => {
  function reject(bindings: Record<string,EffectModuleBinding>, message: RegExp, located = true) {
    let failure: unknown;
    try { generateEffectSdk({...config, modules:bindings}); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(FormBuilderCodegenError);
    if (!(failure instanceof FormBuilderCodegenError)) throw failure;
    const diagnostic = failure.diagnostics[0]!;
    expect(diagnostic.code).toBe("codegen/invalid-sdk-module");
    expect(diagnostic.message).toMatch(message);
    if (located) expect(diagnostic.span).toMatchObject({sourceId:"shelves.lisp",startLine:expect.any(Number)});
  }
  reject({missing:modules.shelf}, /selected surface form/, false);
  reject({...modules,date:{...modules.date,primary:true}}, /Duplicate primary/);
  reject({...modules,date:{...modules.date,module:"shelf"}}, /filename/);
  reject({...modules,shelf:{...modules.shelf,member:"Date"}}, /conflicting export/);
  reject({...modules,shelf:{...modules.shelf,sdk:"on"}}, /conflicting export/);
  reject({...modules,shelf:{...modules.shelf,member:"on"}}, /conflicting export/);
  reject({...modules,shelf:{...modules.shelf,sdk:"Date"}}, /conflicting export/);
  for (const module of ["Index","FACADE","_builders","_schemas","../other","a/b","a\\b","1x","NUL","class"]) {
    reject({date:{...modules.date,module}}, /filename|module name/);
  }
  for (const member of ["IR","make","Schema","inputChecks","import","then","__proto__","bad-name"]) {
    reject({date:{...modules.date,member}}, /conflicting export|reserved member/);
  }
  reject({date:{...modules.date,sdk:"default"}}, /reserved sdk/);
});
