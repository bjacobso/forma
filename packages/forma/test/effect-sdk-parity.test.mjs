import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { bootstrapFromSources } from "@forma-language/forma/descriptor";
import { generateEffectSdk } from "@forma-language/forma/descriptor-codegen";

const source = `
  (type Label (String :min-length 1))
  (type DocumentIR {:key Label})
  (type Rule {:all (List {:test Bool :value Json :extra (Optional Json)})})
  (type PartIR {:document Label :rule (Optional Rule)})
  (type BundleIR {:key Label :title Label :pdf (Optional FileRef) :parts (List PartIR)})
  (define translate [x]
    (if (= (str x) "true")
      {:all [{:test true :value nil :extra (Some nil)}]}
      {:all [{:test false :value nil}]}))
  (form (document key) :types {:key (Declares Document)}
    :ir DocumentIR {:key (str key)})
  (form (part document {:keys [when]})
    :types {:document (Refers Document) :when (Optional (Expr Bool))}
    :ir PartIR {:document (str document) :rule (if (nil? when) nil (translate when))})
  (form (bundle key {:keys [title pdf]} child ...)
    :examples [[(document guide) (document notes)
      (bundle kit :title "Kit" :pdf "../assets/a.pdf" (part notes :when false) (part guide))]]
    :types {:key (Declares Bundle) :title Label :pdf (Optional File) :child (List part)}
    :ir BundleIR {:key (str key) :title title :pdf pdf :parts child})`;

test("strict external Effect SDK composes children, references, nested null and projected files", t => {
  const prelude = bootstrapFromSources("", source);
  const forms = ["bundle", "part"];
  const expressionInputs = {"part.when": "Rule"};
  const {files, facade} = generateEffectSdk({prelude, forms: [...forms, "document"], expressionInputs,
    facade: {names:{part:"partOf"}},
    adapters: {translate: {value: ([e], ctx) => ctx.lower(e), type: () => "unknown"}}});
  const dir = mkdtempSync(join(tmpdir(), "forma-sdk-parity-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const root = resolve(import.meta.dirname, "..");
  mkdirSync(join(dir, "node_modules/@forma-language"), {recursive: true});
  symlinkSync(root, join(dir, "node_modules/@forma-language/forma"), "junction");
  symlinkSync(realpathSync(join(root, "node_modules/effect")), join(dir, "node_modules/effect"), "junction");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  for (const [file, code] of Object.entries(files)) {
    assert.doesNotMatch(code, /@forma-language|"node:/);
    writeFileSync(join(dir, file), code);
  }
  writeFileSync(join(dir, "test.ts"), `
    import { memoryFileResolver } from "@forma-language/forma";
    import { bootstrapFromSources } from "@forma-language/forma/descriptor";
    import { emitCheckedFormLisp } from "@forma-language/forma/descriptor-codegen";
    import { verifyEffectSdk, type EffectSdkExpressionAdapter } from "@forma-language/forma/node";
    import * as sdk from "./index.js";
    import * as functions from "./facade.js";
    const prelude = bootstrapFromSources("", ${JSON.stringify(source)});
    const printed = emitCheckedFormLisp(prelude, "document", functions.document("guide"));
    if (printed !== "(document guide)") throw Error("Unexpected printed document " + printed);
    type Predicate = NonNullable<sdk.Part.Input["when"]>;
    // @ts-expect-error adapter output must match the generated Rule
    const invalid: EffectSdkExpressionAdapter<Predicate> = () => "wrong";
    const translate: EffectSdkExpressionAdapter<Predicate> = (expr, {contract}) => {
      if (expr._tag !== "Bool" || contract !== "Rule") throw Error("unexpected input");
      return {all: [{test: expr.value, value: null, ...(expr.value && {extra: null})}]};
    };
    const options = {sdk, prelude, forms: ${JSON.stringify(forms)}, expressionInputs: ${JSON.stringify(expressionInputs)},
      expressionAdapters: {"part.when": translate}};
    const authored = await verifyEffectSdk(options);
    const functional = await verifyEffectSdk({...options,
      facade: {entries: ${JSON.stringify(facade)}, exports: functions}});
    const fileResolver = memoryFileResolver({"assets/a.pdf": new TextEncoder().encode("%PDF-1.4")});
    const source = prelude.descriptions.get("bundle")!.examples![0]!;
    const programs = [source, source.replace("(part guide)", "(part missing)"), source.replace('"Kit"', '""')];
    const checked = await verifyEffectSdk({...options, fileResolver,
      examples: programs.map((source, i) => ({source, sourceId: "docs/" + i + ".lisp"}))});
    const nullable = await verifyEffectSdk({...options, forms: ["part"], examples: [
      {sourceId: "direct.lisp", source: "(document notes) (part notes :when true)"},
      {sourceId: "nested.lisp", source: source.replace(":when false", ":when true")},
    ]});
    console.log(JSON.stringify({authored, checked, nullable, functional}));
  `);
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "--strict", "--exactOptionalPropertyTypes", "--skipLibCheck",
    "--module", "NodeNext", "--target", "ES2022", "test.ts"], {cwd: dir, stdio: "inherit"});
  const {authored, checked, nullable, functional} = JSON.parse(execFileSync(process.execPath, ["test.js"], {cwd: dir, encoding: "utf8"}));
  assert.equal(authored.ok, true, JSON.stringify(authored));
  assert.deepEqual(functional, authored);
  assert.deepEqual(authored.direct, ["bundle"]);
  assert.deepEqual(authored.nestedOnly, ["part"]);
  assert.equal(nullable.cases[0].status, "passed", JSON.stringify(nullable));
  assert.equal(nullable.cases[1].status, "passed", JSON.stringify(nullable));
  assert.deepEqual(checked.cases.map(c => c.status), ["passed", "failed", "failed"], JSON.stringify(checked));
});

test("recognized input checks reject before projection, including nested calls", async t => {
  const program = `
    (type ValueIR {:enabled Bool})
    (form (choose {:keys [enabled disabled]})
      :types {:enabled (Optional Bool) :disabled (Optional Bool)}
      :check (fn [{:keys [enabled disabled]}]
        (if (= (nil? enabled) (nil? disabled))
          [{:severity :error :code "choice/one" :message "Choose one setting."}] []))
      :ir ValueIR {:enabled (if (nil? enabled) (not disabled) enabled)})
    (type SeriesIR {:values (List ValueIR)})
    (form (series item ...)
      :types {:item (List choose)}
      :ir SeriesIR {:values item})`;
  const prelude = bootstrapFromSources("", program);
  const forms = ["series", "choose"];
  const { files, facade, modules } = generateEffectSdk({ prelude, forms, allowCheckedForms:true, inputChecks:"presence",
    modules: {
      series: {module:"Series", member:"define", primary:true},
      choose: {module:"Series", member:"item", sdk:"Choice"},
    },
  });
  assert.equal(facade.find(f => f.form === "choose").hasCheck, true);
  const dir = mkdtempSync(join(tmpdir(), "forma-sdk-input-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  symlinkSync(realpathSync(resolve(import.meta.dirname, "../node_modules")), join(dir, "node_modules"), "junction");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), {recursive:true});
    writeFileSync(join(dir, file), code);
  }
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "--strict", "--exactOptionalPropertyTypes", "--skipLibCheck",
    "--module", "NodeNext", "--target", "ES2022", "modules/index.ts"], {cwd:dir, stdio:"inherit"});
  const { verifyEffectSdk } = await import("@forma-language/forma/node");
  const { pathToFileURL } = await import("node:url");
  const sdk = await import(pathToFileURL(join(dir, "index.js")).href);
  const examples = [{sourceId:"ok.lisp", source:"(series (choose :enabled false))"}];
  const rejections = ["", ":enabled false :disabled true"].map((extra,i) => ({
    form:"choose", sourceId:i+".lisp", code:"choice/one", source:"(series (choose " + extra + "))"
  }));
  const functions = await import(pathToFileURL(join(dir, "facade.js")).href);
  const options = { sdk, prelude, forms, examples, rejections, facade:{entries:facade, exports:functions} };
  const result = await verifyEffectSdk(options);
  assert.equal(result.ok, true, JSON.stringify(result));
  const groups = await import(pathToFileURL(join(dir, "modules/index.js")).href);
  assert.equal(groups.Series.Choice.inputChecks, sdk.Choose.inputChecks);
  const grouped = {...options, facade:{entries:modules, exports:groups}};
  assert.deepEqual(await verifyEffectSdk(grouped), result);
  const missingMember = await verifyEffectSdk({...grouped, facade:{entries:modules,
    exports:{Series:{...groups.Series, item:undefined}}}});
  assert.equal(missingMember.unsupported, 3);
  assert.equal(result.rejected, 2);
  assert.equal(result.passed, 1);
  assert.deepEqual(result.direct, ["series"]);
  assert.deepEqual(result.nestedOnly, ["choose"]);
  assert.deepEqual(sdk.Choose.inputChecks, {codes:["choice/one"], residual:false, scope:false});
  assert.deepEqual(sdk.Choose.decodeSync({enabled:false}), {enabled:false});
  const brokenFacade = await verifyEffectSdk({...options, facade:{entries:facade,
    exports:{...functions, choose:() => ({enabled:true})}}});
  assert.equal(brokenFacade.failed, 3);
  for (const example of brokenFacade.cases) assert.equal(example.diagnostic.stage, "facade");
  for (const stage of ["make", "makeEffect"]) {
    const broken = { ...sdk.Choose, [stage]: () => { throw Error("unrelated error"); } };
    const report = await verifyEffectSdk({...options, sdk: {...sdk, Choose:broken}});
    assert.equal(report.rejected, 0);
    assert.equal(report.cases[1].diagnostic.stage, stage);
  }
  const wrong = await verifyEffectSdk({...options, rejections:[{...rejections[0],code:"other"}]});
  assert.equal(wrong.cases[1].diagnostic.stage, "elaborate");
});
