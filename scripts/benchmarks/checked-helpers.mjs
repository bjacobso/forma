// Run after building @forma-language/forma. No consumer checkout or external input.
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import { bootstrapFromSources, elaborateSources } from "../../packages/forma/dist/descriptor.mjs";
import { generateFormBuilders } from "../../packages/forma/dist/descriptor-codegen.mjs";

const forms = Array.from({ length: 64 }, (_, i) => "item" + i);
const source = `
(type ItemIR {:kind String :key String :label String :enabled Bool})
(define describe-item [key flag]
  (let [label (if flag "published" "draft")]
    {:kind "item" :key (str key) :label label :enabled flag}))
${forms.map(id => `(form (${id} key flag) :types {:key Symbol :flag Bool}
  :ir ItemIR (describe-item key flag))`).join("\n")}`;
const sources = [{ sourceId: "library.lisp", source }];
const prelude = bootstrapFromSources(sources);
const descriptors = prelude.descriptions.list();
const cases = forms.flatMap((id, i) => [true, false].map(flag => ({id, key: "doc" + i, flag})));
const input = cases.map(({id, key, flag}) => `(${id} ${key} ${flag})`).join("\n");
const oracle = elaborateSources([{sourceId: "use.lisp", source: input}], {prelude});
assert.equal(oracle.ok, true, JSON.stringify(oracle.diagnostics));
assert.equal(oracle.declarations.length, cases.length);

const modes = [
  { name: "inline", checkedCoreHelpers: [], samples: [] },
  { name: "checked", checkedCoreHelpers: ["describe-item"], samples: [] },
];
for (let i = 0; i < 13; i++) {
  for (const mode of modes) {
    const start = performance.now();
    const { code } = generateFormBuilders({
      sources, descriptors, forms, mode: "ir", imports: [], throwOnUnsupported: true,
      checkedCoreHelpers: mode.checkedCoreHelpers,
    });
    if (i >= 2) mode.samples.push(performance.now() - start);
    assert.equal(mode.code ??= code, code);
  }
  modes.reverse();
}
for (const mode of modes) {
  const {outputText} = ts.transpileModule(mode.code, { compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022} });
  const sdk = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
  for (const [index, {id, key, flag}] of cases.entries()) {
    const builder = sdk[id[0].toUpperCase() + id.slice(1)];
    assert.deepStrictEqual(builder.make(key, flag), oracle.declarations[index].payload);
  }
  const samples = mode.samples.sort((a,b) => a - b);
  console.log({ mode: mode.name, cases: cases.length, medianGenerationMs: +samples[5].toFixed(2),
    bytes: Buffer.byteLength(mode.code), gzipBytes: gzipSync(mode.code).length });
}
