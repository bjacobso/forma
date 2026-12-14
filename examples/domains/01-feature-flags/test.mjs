import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const { createLanguage } = await loadPackage(
  "@forma-language/forma",
  "../../../packages/forma/dist/index.mjs",
);

const domainDir = import.meta.dirname;
const repoRoot = resolve(domainDir, "../../..");
const cliPath = resolve(repoRoot, "packages/forma/dist/cli.mjs");
const preludePath = resolve(domainDir, "prelude.lisp");
const catalogPath = resolve(domainDir, "diagnostics.json");
const flagsPath = resolve(domainDir, "flags.lisp");

test("forma prelude check passes with 0 warnings/errors and full catalog coverage", () => {
  const proc = spawnSync(
    process.execPath,
    [cliPath, "prelude", "check", preludePath, "--catalog", catalogPath],
    { cwd: repoRoot, encoding: "utf8" },
  );

  assert.equal(proc.status, 0, `expected exit 0, got ${proc.status}\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`);

  const report = JSON.parse(proc.stdout);
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.deepEqual(report.diagnostics ?? [], [], `expected 0 diagnostics, got: ${JSON.stringify(report.diagnostics, null, 2)}`);
});

test("flags.lisp checks and emits clean IR via @forma-language/forma", async () => {
  const [preludeSource, programSource] = await Promise.all([
    readFile(preludePath, "utf8"),
    readFile(flagsPath, "utf8"),
  ]);

  const lang = await createLanguage({
    preludes: [{ id: "prelude.lisp", source: preludeSource }],
  });

  try {
    const checkResult = await lang.check(programSource);
    assert.equal(checkResult.ok, true, JSON.stringify(checkResult.diagnostics, null, 2));
    assert.deepEqual(checkResult.diagnostics, []);

    const emitResult = await lang.emit(programSource);
    assert.equal(emitResult.ok, true, JSON.stringify(emitResult.diagnostics, null, 2));
    assert.deepEqual(emitResult.diagnostics, []);
    assert.equal(emitResult.backend, "canonical-ir");
    assert.equal(emitResult.artifactCount, 1);

    const irDoc = emitResult.artifacts[0].content;
    assert.equal(irDoc.kind, "CanonicalIr");
    assert.equal(irDoc.declarationCount, 8);
    assert.deepEqual(
      irDoc.modules[0].declarations.map((d) => d.localName),
      ["new-checkout", "ai-search-ranker", "billing-v2", "debug-overlay"],
    );
  } finally {
    await lang.close();
  }
});

test("percent 150 produces flags/percent-range with a machine-applicable repair clamping to 100", async () => {
  const preludeSource = await readFile(preludePath, "utf8");
  const lang = await createLanguage({
    preludes: [{ id: "prelude.lisp", source: preludeSource }],
  });

  try {
    const badProgram = [
      "(flag new-checkout :prod false)",
      "(rollout new-checkout :prod 150)",
    ].join("\n");

    const result = await lang.check(badProgram);
    assert.equal(result.ok, false);

    const diag = result.diagnostics.find((d) => d.code === "flags/percent-range");
    assert.ok(diag, `expected flags/percent-range diagnostic, got: ${JSON.stringify(result.diagnostics, null, 2)}`);
    assert.equal(diag.severity, "error");

    const repairs = diag.repairs ?? [];
    assert.equal(repairs.length, 1, `expected 1 repair, got: ${JSON.stringify(repairs, null, 2)}`);
    assert.equal(repairs[0].title, "Clamp percent to 100");
    assert.equal(repairs[0].confidence, "likely");
    assert.equal(repairs[0].edits.length, 1);
    assert.equal(repairs[0].edits[0].newText, "100");

    // Verify applying the repair edit produces a clean program.
    const edit = repairs[0].edits[0];
    const repaired =
      badProgram.slice(0, edit.span.startOffset) +
      edit.newText +
      badProgram.slice(edit.span.endOffset);
    assert.equal(
      repaired,
      "(flag new-checkout :prod false)\n(rollout new-checkout :prod 100)",
    );

    const recheck = await lang.check(repaired);
    assert.equal(recheck.ok, true, JSON.stringify(recheck.diagnostics, null, 2));
  } finally {
    await lang.close();
  }
});

test("empty kill-switch reason produces flags/empty-reason with no repair (honest no-fix)", async () => {
  const preludeSource = await readFile(preludePath, "utf8");
  const lang = await createLanguage({
    preludes: [{ id: "prelude.lisp", source: preludeSource }],
  });

  try {
    const badProgram = [
      "(flag new-checkout :prod false)",
      '(kill-switch new-checkout "   ")',
    ].join("\n");

    const result = await lang.check(badProgram);
    assert.equal(result.ok, false);

    const diag = result.diagnostics.find((d) => d.code === "flags/empty-reason");
    assert.ok(diag, `expected flags/empty-reason diagnostic, got: ${JSON.stringify(result.diagnostics, null, 2)}`);
    assert.equal(diag.repairs?.length ?? 0, 0, "flags/empty-reason must not offer a machine repair");
  } finally {
    await lang.close();
  }
});
