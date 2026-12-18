import { expect, test } from "vitest";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { runSdkExport } from "./run-generated-sdk.js";

const prelude = bootstrapFromSources("", `
  (type Gate (Union Bool {:not Gate}))
  (type NoteIR {:key String :label String :gate (Optional Gate) :source (Optional String)})
  (type BookIR {:title String :notes (List NoteIR)})
  (type Extra {:port Int})
  (define lower [x] x)
  (form (package key label {:keys [show-when package]})
    :types {:label String :key (Declares Note) :package (Optional String) :show-when (Optional (Expr Bool))}
    :ir NoteIR {:key (str key) :label label :source package :gate (lower show-when)})
  (form (book {:keys [long-title]} prefix notes ...)
    :types {:notes (List NoteIR) :long-title String :prefix String}
    :ir BookIR {:title (str prefix long-title) :notes notes})`);
const config = {
  prelude, forms: ["package", "book"],
  expressionInputs: {"package.show-when": "Gate"},
  schemaRoots: ["Extra"],
};

test("the opt-in facade composes typed children, host inputs and shared contracts in authored order", () => {
  const facade = {
    names: {package: "packageDecl"},
    inputs: {"package.label": {from: "./labels.js", export: "label"}},
  };
  const {files} = generateEffectSdk({...config, facade});
  expect(generateEffectSdk(config).files).not.toHaveProperty("facade.ts");
  expect(generateEffectSdk({...config, forms: ["book", "package"], facade}).files).toEqual(files);
  const output = runSdkExport({
    ...files, "labels.ts": "export function label(input: { text: string }) { return input.text; }",
  }, `
    import { book, packageDecl, schemas, type PackageOptions } from "./facade.js";
    const opts: PackageOptions = {showWhen: false, package: ""};
    const a = packageDecl("a", {text: "A"}, opts);
    const b = packageDecl("b", {text: "B"});
    const extra: schemas.Extra = {port: 1};
    if (false) {
      // @ts-expect-error required keyword
      book({}, "");
      // @ts-expect-error repeated children must conform to NoteIR
      book({longTitle: "x"}, "", extra);
      // @ts-expect-error host arguments retain the conversion's input type
      packageDecl("a", "wrong");
      // @ts-expect-error named recursive expression constraint
      packageDecl("a", {text:"A"}, {showWhen:{not:"no"}});
    }
    export default book({longTitle:"otes"}, "N", a, b);
  `);
  expect(output).toStrictEqual({title:"Notes", notes:[
    {key:"a", label:"A", gate:false, source:""}, {key:"b", label:"B"},
  ]});
}, 30000);

test("invalid facade names and adapter paths fail during generation", () => {
  expect(generateEffectSdk({...config, facade:true}).files["facade.ts"]).toContain("function package_(");
  for (const names of [{package:"book"}, {package:"import"}, {package:"schemas"}]) {
    expect(() => generateEffectSdk({...config, facade:{names}})).toThrow(/conflicting facade name/);
  }
  for (const key of ["book.typo","book.notes"]) {
    const inputs = {[key]: {from:"./input.js", export:"convert"}};
    expect(() => generateEffectSdk({...config, facade:{inputs}})).toThrow(key);
  }
});
