import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build as bundle } from "esbuild";
import { build } from "tsdown";

const root = new URL("../", import.meta.url);
// tsdown resolves entries against the working directory; package scripts run from packages/forma.
process.chdir(root.pathname);
const manifest = JSON.parse(await readFile(new URL("packages/forma/package.json", root), "utf8"));
assert.equal(manifest.name, "@forma-language/forma");
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.deepEqual(Object.keys(manifest.exports).sort(), [
  ".", "engine", "reader", "modules", "diagnostic", "formatter",
  "editor-services", "analysis", "descriptor", "descriptor-codegen", "preludes", "mechanics", "http-api", "rpc", "cluster",
  "effect-system", "semantic", "semantic/verification", "verification", "type", "email", "elm", "expander", "node", "host", "host/types", "host/json-abi",
  "editor", "editor/codemirror", "editor/react", "language-server",
].map(key => key === "." ? key : `./${key}`).sort());
// main at db3335f3, esbuild 0.28.1. Keep the default host within 1% of its
// pre-experiment size and keep the optional operation registry out entirely.
const defaultHost = await bundle({
  stdin: {
    contents: 'import {createDefaultLanguageHost} from "@forma-language/forma"; console.log(createDefaultLanguageHost)',
    resolveDir: new URL("packages/forma/", root).pathname,
  },
  minify: true, platform: "browser", target: "es2022", bundle: true, format: "esm", write: false,
});
const output = defaultHost.outputFiles[0];
assert(!/semantic_(?:pin|propose)/.test(output.text), "Default host includes semantic operations");
const bytes = gzipSync(output.contents).length;
assert(bytes <= 570896 * 1.01, `Default host exceeds the 1% budget at ${bytes} gzip bytes`);
console.log(`Default host: ${bytes} gzip bytes`);

const neutral = Object.keys(manifest.exports).filter(key => !["./node", "./language-server", "./editor/react", "./editor/codemirror"].includes(key));
await build({
  config: false, dts: false,
  entry: Object.fromEntries(neutral.map(key => [
    key === "." ? "index" : key.slice(2),
    new URL(`packages/forma/${manifest.exports[key].import}`, root).pathname,
  ])),
  outDir: new URL(".context/distribution-browser", root).pathname,
  platform: "browser", target: "es2022", write: false, logLevel: "silent",
  deps: { alwaysBundle: [/.*/] },
  plugins: [{ name: "browser-boundary", resolveId(id) {
    assert(!/^(node:|react(?:\/|$)|react-dom(?:\/|$)|@codemirror\/|@lezer\/|@modelcontextprotocol\/|vscode-)/.test(id), `runtime-neutral entry imports ${id}`);
    return null;
  } }],
});
for (const key of ["./node", "./language-server"]) {
  assert(manifest.exports[key].node);
  assert(!manifest.exports[key].import);
}
// Resolve the package's own export map under browser conditions, including
// a positive control so a missing package cannot make rejection tests pass.
const browserResolution = fixture => build({
  config: false, dts: false,
  root: new URL("packages/forma/test", root).pathname,
  entry: new URL(`packages/forma/test/browser-${fixture}.ts`, root).pathname,
  platform: "browser", target: "es2022", write: false, logLevel: "silent",
  failOnWarn: true,
  deps: { alwaysBundle: [/.*/] },
});
await browserResolution("root");
for (const entry of ["node", "language-server"]) {
  await assert.rejects(browserResolution(entry), /resolve|export|condition/i);
}
const descriptorCodegen = await import(
  new URL("packages/forma/dist/descriptor-codegen.mjs", root).href
);
for (const fnName of [
  "emitFormLisp",
  "generateTypeSchemas",
  "generateEffectSchemaModule",
  "generateFormBuilders",
]) {
  assert.equal(
    typeof descriptorCodegen[fnName],
    "function",
    `descriptor-codegen must export function ${fnName}`,
  );
}
const policySchemas = descriptorCodegen.generateTypeSchemas({
  source: "(type Policy {:name String})",
});
assert.match(policySchemas.code, /import \{ Schema \} from "effect";/);
assert.match(policySchemas.code, /export const PolicySchema = Schema\.Struct\(/);
assert.match(policySchemas.code, /name: Schema\.String/);
console.log(`Browser bundles: ${neutral.length} runtime-neutral exports passed; Node exports are conditional`);

// Runtime verification: build a portable PreludeBundle, round-trip through JSON,
// hydrate createLanguage({ preludeBundle }), and run emitMany on .md + .lisp sources.
const distIndex = await import(new URL("packages/forma/dist/index.mjs", root).href);
const distNode = await import(new URL("packages/forma/dist/node.mjs", root).href);
const tempDir = await mkdtemp(join(tmpdir(), "forma-dist-bundle-"));
let language;
try {
  await writeFile(
    join(tempDir, "prelude.lisp"),
    [
      '(type EndpointIR {:kind "Endpoint" :name Symbol :port Int})',
      "(form (endpoint name port)",
      "  :types {:name (Declares Endpoint) :port Int}",
      "  :ir EndpointIR",
      "  :check (fn [{:keys [port]}]",
      "    (if (<= port 0)",
      '      [{:severity :error :code "endpoint/invalid-port"',
      '        :message "Port must be positive." :slot :port}]',
      "      []))",
      '  {:kind "Endpoint" :name name :port port})',
      "",
    ].join("\n"),
    "utf8",
  );

  const built = distNode.buildPreludeBundle({
    rootDir: tempDir,
    preludes: ["prelude.lisp"],
    name: "@forma-test/dist-bundle",
    version: "1.0.0",
    includeSnapshot: true,
  });
  const hydrated = JSON.parse(JSON.stringify(built));
  assert.equal(distIndex.isPreludeBundle(hydrated), true);
  assert.equal(hydrated.format, distIndex.PRELUDE_BUNDLE_FORMAT);
  assert.equal(hydrated.snapshot?.format, distIndex.PORTABLE_PRELUDE_SNAPSHOT_FORMAT);
  assert.equal(typeof hydrated.snapshotKey, "string");

  language = await distIndex.createLanguage({ preludeBundle: hydrated });

  const validMd = [
    "# Endpoints",
    "",
    "```forma",
    "(endpoint Api 8080)",
    "```",
    "",
  ].join("\n");
  const validLisp = "(endpoint Worker 9090)\n";

  const emitted = await language.emitMany([
    { path: "endpoints.md", source: validMd },
    { path: "worker.lisp", source: validLisp },
  ]);
  assert.equal(emitted.ok, true, `expected valid emitMany to succeed: ${JSON.stringify(emitted.diagnostics)}`);
  assert.equal(emitted.files.length, 2);
  assert.equal(emitted.files[0].format, "markdown");
  assert.equal(emitted.files[1].format, "lisp");
  assert.equal(emitted.declarations.length, 2);
  assert.deepEqual(
    emitted.declarations.map(d => ({ path: d.path, name: d.summary.name, payload: d.payload })),
    [
      { path: "endpoints.md", name: "Api", payload: { kind: "Endpoint", name: "Api", port: 8080 } },
      { path: "worker.lisp", name: "Worker", payload: { kind: "Endpoint", name: "Worker", port: 9090 } },
    ],
  );

  // Deliberate error on line 4 of Markdown: `(endpoint Bad 0)` -> `0` starts at line 4, column 15.
  const invalidMd = [
    "# Broken endpoint",
    "",
    "```forma",
    "(endpoint Bad 0)",
    "```",
    "",
  ].join("\n");
  const failed = await language.emitMany([
    { path: "broken.md", source: invalidMd },
    { path: "worker.lisp", source: validLisp },
  ]);
  assert.equal(failed.ok, false);
  const portDiag = failed.diagnostics.find(d => d.code === "endpoint/invalid-port");
  assert(portDiag, `expected endpoint/invalid-port diagnostic, got ${JSON.stringify(failed.diagnostics)}`);
  assert.equal(portDiag.span?.startLine, 4, `expected Markdown line 4, got ${JSON.stringify(portDiag.span)}`);
  assert.equal(portDiag.span?.startColumn, 15, `expected Markdown column 15, got ${JSON.stringify(portDiag.span)}`);
  console.log("Runtime verification: PreludeBundle JSON round-trip + emitMany (.md + .lisp) passed");
} finally {
  if (language) await language.close();
  await rm(tempDir, { recursive: true, force: true });
}
