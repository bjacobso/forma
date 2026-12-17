import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { bootstrapFromSources } from "@forma-language/forma/descriptor";
import { generateEffectSdk } from "@forma-language/forma/descriptor-codegen";

const source = `
  (type Label (String :min-length 1))
  (type DocumentIR {:key Label})
  (type Rule {:all (List {:test Bool :value Json :extra (Option Json)})})
  (type PartIR {:document Label :rule (Option Rule)})
  (type BundleIR {:key Label :title Label :pdf (Option FileRef) :parts (List PartIR)})
  (define translate [x]
    (if (= (str x) "true")
      {:all [{:test true :value nil :extra (Some nil)}]}
      {:all [{:test false :value nil}]}))
  (form (document key) :types {:key (Declares Document)}
    :ir DocumentIR {:key (str key)})
  (form (part document {:keys [when]})
    :types {:document (Refers Document) :when (Option (Expr Bool))}
    :ir PartIR {:document (str document) :rule (if (nil? when) nil (translate when))})
  (form (bundle key {:keys [title pdf]} child ...)
    :examples [[(document guide) (document notes)
      (bundle kit :title "Kit" :pdf "../assets/a.pdf" (part notes :when false) (part guide))]]
    :types {:key (Declares Bundle) :title Label :pdf (Option File) :child (List part)}
    :ir BundleIR {:key (str key) :title title :pdf pdf :parts child})`;

test("strict external Effect SDK composes children, references, nested null and projected files", t => {
  const prelude = bootstrapFromSources("", source);
  const forms = ["bundle", "part"];
  const expressionInputs = {"part.when": "Rule"};
  const {files} = generateEffectSdk({prelude, forms, expressionInputs,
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
    import { verifyEffectSdk, type EffectSdkExpressionAdapter } from "@forma-language/forma/node";
    import * as sdk from "./index.js";
    const prelude = bootstrapFromSources("", ${JSON.stringify(source)});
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
    const fileResolver = memoryFileResolver({"assets/a.pdf": new TextEncoder().encode("%PDF-1.4")});
    const source = prelude.descriptions.get("bundle")!.examples![0]!;
    const programs = [source, source.replace("(part guide)", "(part missing)"), source.replace('"Kit"', '""')];
    const checked = await verifyEffectSdk({...options, fileResolver,
      examples: programs.map((source, i) => ({source, sourceId: "docs/" + i + ".lisp"}))});
    const nullable = await verifyEffectSdk({...options, forms: ["part"], examples: [
      {sourceId: "direct.lisp", source: "(document notes) (part notes :when true)"},
      {sourceId: "nested.lisp", source: source.replace(":when false", ":when true")},
    ]});
    console.log(JSON.stringify({authored, checked, nullable}));
  `);
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "--strict", "--exactOptionalPropertyTypes", "--skipLibCheck",
    "--module", "NodeNext", "--target", "ES2022", "test.ts"], {cwd: dir, stdio: "inherit"});
  const {authored, checked, nullable} = JSON.parse(execFileSync(process.execPath, ["test.js"], {cwd: dir, encoding: "utf8"}));
  assert.equal(authored.ok, true, JSON.stringify(authored));
  assert.deepEqual(authored.direct, ["bundle"]);
  assert.deepEqual(authored.nestedOnly, ["part"]);
  assert.equal(nullable.cases[0].status, "passed", JSON.stringify(nullable));
  // Known discrepancy. An already projected child's Some(nil) becomes nil on
  // the second projection. Keep this visible until the projector preserves it.
  assert.equal(nullable.cases[1].diagnostic?.stage, "make", JSON.stringify(nullable));
  assert.match(nullable.cases[1].diagnostic.message, /extra: null/);
  assert.deepEqual(checked.cases.map(c => c.status), ["passed", "failed", "failed"], JSON.stringify(checked));
});
