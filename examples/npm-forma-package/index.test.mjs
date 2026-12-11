import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileConsumerEntry, readFormaManifest } from "./index.mjs";

const exampleDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(exampleDir, "..", "..");
const preludePkgDir = join(exampleDir, "packages", "effect-queues");

function listFilesRecursive(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRecursive(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

async function typecheckWithEffect4(code) {
  const { default: ts } = await import(
    new URL("../../node_modules/typescript/lib/typescript.js", import.meta.url)
  );
  const corePkgDir = join(repoRoot, "packages", "core");
  const configPath = join(corePkgDir, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, corePkgDir);
  const virtualPath = join(corePkgDir, "test", "__npm_forma_package_example__.ts");
  const host = ts.createCompilerHost(parsed.options);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
    fileName === virtualPath
      ? ts.createSourceFile(fileName, code, languageVersion, true)
      : originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([virtualPath], { ...parsed.options, noEmit: true }, host);
  return ts
    .getPreEmitDiagnostics(program)
    .map((diag) => ts.flattenDiagnosticMessageText(diag.messageText, "\n"));
}

test("pure-Lisp npm package contains zero TypeScript or JavaScript files", () => {
  const files = listFilesRecursive(preludePkgDir);
  assert.deepEqual(files, ["package.json", "src/prelude.lisp"]);
  assert.equal(
    files.some((file) => /\.(?:[cm]?[jt]sx?)$/.test(file)),
    false,
  );

  const manifest = readFormaManifest(preludePkgDir);
  assert.equal(manifest.name, "@acme/effect-queues");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.prelude, "./src/prelude.lisp");
  assert.deepEqual(manifest.exports, { ".": "./src/prelude.lisp" });
  assert.deepEqual(manifest.imports, {
    Effect: { from: "effect", named: true },
    Schema: { from: "effect", named: true },
    Queue: "effect/Queue",
    Stream: "effect/Stream",
  });
});

test("discovers symlinked node_modules Forma package, checks, emits Effect 4 TS, and passes tsc --noEmit", async () => {
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "forma-npm-example-")));
  try {
    // Copy consumer files into a clean temp workspace.
    cpSync(join(exampleDir, "package.json"), join(tempRoot, "package.json"));
    cpSync(join(exampleDir, "src"), join(tempRoot, "src"), { recursive: true });

    // Install @acme/effect-queues via a pnpm-style symlink in node_modules/.
    mkdirSync(join(tempRoot, "node_modules", "@acme"), { recursive: true });
    symlinkSync(preludePkgDir, join(tempRoot, "node_modules", "@acme", "effect-queues"), "dir");

    // Add a non-Forma npm package in node_modules/ to verify it is ignored.
    mkdirSync(join(tempRoot, "node_modules", "effect"), { recursive: true });
    writeFileSync(
      join(tempRoot, "node_modules", "effect", "package.json"),
      JSON.stringify({ name: "effect", version: "4.1.1" }),
    );

    const entryPath = join(tempRoot, "src", "app.lisp");
    const result = compileConsumerEntry(entryPath);

    // 1. Discovery followed the symlink to the real package directory and ignored non-Forma `effect`.
    assert.deepEqual(
      result.packages.table.packages.map((p) => p.name),
      ["@acme/effect-queues"],
    );
    assert.equal(
      result.packages.directories.get("@acme/effect-queues"),
      realpathSync(preludePkgDir),
    );

    // 2. Elaboration and `:check` passed with 0 diagnostics.
    assert.deepEqual(result.elaborated.diagnostics, []);

    // 3. Declarative imports are merged, sorted, and pruned (unused `Stream` is omitted).
    assert.equal(
      result.emittedModule,
      [
        'import { Effect, Schema } from "effect";',
        'import * as Queue from "effect/Queue";',
        "",
        'export const jobs = Effect.all({ "name": Effect.succeed("jobs"), "queue": Queue.bounded(32), "schema": Effect.succeed(Schema.String) });',
        "",
      ].join("\n"),
    );
    assert.equal(result.emittedModule.includes("Stream"), false);

    // 4. `:check` catches invalid capacity.
    const invalid = compileConsumerEntry(entryPath, '(bounded-queue "bad" 0)');
    assert.ok(
      invalid.elaborated.diagnostics.some((d) => d.code === "queue/non-positive-capacity"),
      "expected queue/non-positive-capacity diagnostic",
    );

    // 5. Emitted Effect 4 TypeScript passes `tsc --noEmit` against effect@4.1.1.
    const tscDiagnostics = await typecheckWithEffect4(result.emittedModule);
    assert.deepEqual(tscDiagnostics, []);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
