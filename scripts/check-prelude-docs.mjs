// Run after the engine and prelude package builds, as pnpm check does. Protocol preludes are exempt from doc checks.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { loadPreludes, renderPrelude } from "../docs/.vitepress/preludes.ts";
import { parseManyToSExpr } from "../packages/core/dist/Reader.mjs";
import { preludeSource } from "../packages/core/dist/Preludes.mjs";
import { elaborateProgram } from "../packages/core/dist/Descriptor.mjs";
import { bootstrapElmPreludes, generateElmProgram } from "../packages/prelude-elm/dist/index.mjs";
import { bootstrapEmailPreludes, generateEmailProgram } from "../packages/prelude-email/dist/index.mjs";
import { bootstrapHttpApiPreludes, generateHttpApiProgram } from "../packages/prelude-http-api/dist/index.mjs";
import { bootstrapRpcPreludes, generateRpcProgram } from "../packages/prelude-rpc/dist/index.mjs";
import { bootstrapClusterPreludes, generateClusterProgram } from "../packages/prelude-cluster/dist/index.mjs";
import { bootstrapOntologyPreludes } from "../packages/prelude-ontology/dist/index.mjs";
import { bootstrapWorkflowLawsPreludes } from "../packages/prelude-workflow-laws/dist/index.mjs";

const ontology = bootstrapOntologyPreludes();
const stacks = {
  ontology, ui: ontology, viewspec: ontology,
  elm: bootstrapElmPreludes(), email: bootstrapEmailPreludes(),
  "http-api": bootstrapHttpApiPreludes(),
  rpc: bootstrapRpcPreludes(),
  cluster: bootstrapClusterPreludes(),
  "workflow-laws": bootstrapWorkflowLawsPreludes(),
};
const packageSources = {
  elm: "packages/prelude-elm/src/prelude.lisp",
  email: "packages/prelude-email/src/prelude.lisp",
  "http-api": "packages/prelude-http-api/src/prelude.lisp",
  rpc: "packages/prelude-rpc/src/prelude.lisp",
  cluster: "packages/prelude-cluster/src/prelude.lisp",
  "workflow-laws": "packages/prelude-workflow-laws/src/prelude.lisp",
  ontology: "packages/prelude-ontology/src/ontology.lisp",
  ui: "packages/prelude-ontology/src/ui.lisp",
  viewspec: "packages/prelude-ontology/src/viewspec.lisp",
  system: "packages/prelude-ontology/src/system.lisp",
};
const linkers = { elm: generateElmProgram, email: generateEmailProgram, "http-api": generateHttpApiProgram, rpc: generateRpcProgram, cluster: generateClusterProgram };
const parse = source => Effect.runSync(parseManyToSExpr(source));
const syntax = source => JSON.parse(JSON.stringify(parse(source), (key, value) => key === "loc" ? undefined : value));
let forms = 0, examples = 0;
for (const prelude of loadPreludes().filter(prelude => prelude.group === "domain")) {
  const source = readFileSync(new URL(`../preludes/${prelude.file}`, import.meta.url), "utf8");
  assert.equal(preludeSource(prelude.file), source, `${prelude.file}: regenerate embedded prelude sources`);
  const packagePath = packageSources[prelude.slug];
  assert.ok(packagePath, `${prelude.file}: add its isolated package source path to check-prelude-docs.mjs`);
  const packageSource = readFileSync(new URL(`../${packagePath}`, import.meta.url), "utf8");
  assert.equal(packageSource, source, `${prelude.file}: ${packagePath} drifted from preludes/${prelude.file}`);
  const authoredForms = parse(source).filter(form => form._tag === "List" && form.items[0]?.name === "form");
  if (!authoredForms.length) continue;
  const stack = stacks[prelude.slug];
  assert.ok(stack, `${prelude.file}: add its example bootstrap stack to check-prelude-docs.mjs`);
  const page = renderPrelude(prelude);
  for (const form of authoredForms) {
    const name = form.items[1]?.items?.[0]?.name;
    const label = `${prelude.file}: ${name}`;
    assert.ok(form.items[2]?._tag === "Str" && form.items[2].value.trim(), `${label}: missing form docstring`);
    const descriptor = stack.descriptions.get(name);
    const entry = prelude.entries.find(entry => entry.kind === "form" && entry.name === name);
    assert.ok(descriptor?.doc?.trim() && entry?.doc?.trim(), `${label}: documentation was not extracted`);
    assert.ok(descriptor.examples?.length, `${label}: missing per-form examples`);
    assert.equal(entry.examples?.length, descriptor.examples.length, `${label}: reference dropped examples`);
    for (const [index, example] of descriptor.examples.entries()) {
      const exampleLabel = `${label}, example ${index + 1}`;
      assert.deepEqual(syntax(entry.examples[index]), syntax(example), `${exampleLabel}: reference changed example syntax`);
      assert.ok(page.includes(entry.examples[index]), `${exampleLabel}: reference did not render the source`);
      const options = { sourceId: `${prelude.file}#${name}-example-${index + 1}` };
      const result = linkers[prelude.slug]
        ? linkers[prelude.slug](example, options)
        : elaborateProgram(example, { ...options, prelude: stack });
      assert.ok(result.ok, `${exampleLabel}:\n${JSON.stringify(result.diagnostics, null, 2)}`);
      if (linkers[prelude.slug]) assert.ok(result.code, `${exampleLabel}: linker did not emit TypeScript`);
      examples++;
    }
    forms++;
  }
}
console.log(`Prelude docs pass: ${forms} form docstrings, ${examples} checked examples; protocol preludes exempt.`);
