// Run after the engine and prelude package builds, as pnpm check does. Protocol preludes are exempt from doc checks.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { loadPreludes, renderPrelude } from "../docs/.vitepress/preludes.ts";
import { parseManyToSExpr } from "../packages/core/dist/Reader.mjs";
import { preludeSource } from "../packages/core/dist/Preludes.mjs";
import { elaborateProgram } from "../packages/core/dist/Descriptor.mjs";
import { readFormaManifest } from "../packages/core/dist/Node.mjs";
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
const repoRoot = resolve(import.meta.dirname, "..");
const packagesDir = resolve(repoRoot, "packages");
const preludePackageDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name.startsWith("prelude-"))
  .map(entry => entry.name)
  .filter(dir => existsSync(resolve(packagesDir, dir, "package.json")) || existsSync(resolve(packagesDir, dir, "src")))
  .sort();
// Require the documented packages even if a directory is removed entirely.
for (const path of Object.values(packageSources)) {
  assert.ok(preludePackageDirs.includes(path.split("/")[1]), `Missing prelude package for ${path}`);
}
for (const dirName of preludePackageDirs) {
  const pkgDir = resolve(packagesDir, dirName);
  assert.equal(existsSync(resolve(pkgDir, "forma.json")), false, `${dirName}: stray forma.json must not coexist with package.json#forma`);
  const pkg = JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8"));
  assert.ok(pkg.forma && typeof pkg.forma === "object", `${dirName}: package.json must declare a "forma" manifest`);
  assert.equal(pkg.exports?.["./forma.json"], undefined, `${dirName}: package.json exports must not expose "./forma.json"`);
  assert.equal(Array.isArray(pkg.files) && pkg.files.includes("forma.json"), false, `${dirName}: package.json files must not include "forma.json"`);
  const manifest = readFormaManifest(pkgDir);
  assert.equal(manifest.name, pkg.name, `${dirName}: forma manifest name must inherit package.json name`);
  assert.equal(manifest.version, pkg.version, `${dirName}: forma manifest version must inherit package.json version`);
  for (const relPath of Object.values(manifest.exports)) {
    assert.ok(existsSync(resolve(pkgDir, relPath)), `${dirName}: missing exported file ${relPath}`);
  }
  if (manifest.prelude) {
    assert.ok(existsSync(resolve(pkgDir, manifest.prelude)), `${dirName}: missing prelude file ${manifest.prelude}`);
  }
}
const allOverlappingSources = [
  ...Object.entries(packageSources).map(([slug, pkgPath]) => [`preludes/${slug}.lisp`, pkgPath]),
  ...[
    "action-protocol.lisp",
    "canonical-runtime-protocol.lisp",
    "content-protocol.lisp",
    "ontology-ir.lisp",
    "query-protocol.lisp",
    "viewspec-protocol.lisp",
  ].map(file => [`preludes/${file}`, `packages/prelude-ontology/src/${file}`]),
];
for (const [canonicalPath, packagePath] of allOverlappingSources) {
  const canonicalSource = readFileSync(resolve(repoRoot, canonicalPath), "utf8");
  const packageSource = readFileSync(resolve(repoRoot, packagePath), "utf8");
  assert.equal(packageSource, canonicalSource, `${packagePath} drifted from ${canonicalPath}`);
}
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
console.log(`Prelude docs pass: ${forms} form docstrings, ${examples} checked examples, ${preludePackageDirs.length} package.json#forma packages, ${allOverlappingSources.length} synced prelude copies; protocol preludes exempt.`);
