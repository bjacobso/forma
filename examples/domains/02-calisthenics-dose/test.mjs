import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createLanguage } from "../../../packages/forma/dist/index.mjs";
import { applyRepairPlan } from "../../../packages/forma/dist/diagnostic.mjs";

const dir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(dir, "../../..");
const cliPath = resolve(repoRoot, "packages/forma/dist/cli.mjs");
const preludePath = resolve(dir, "prelude.lisp");
const catalogPath = resolve(dir, "diagnostics.json");
const programPath = resolve(dir, "program.lisp");

const preludeSource = readFileSync(preludePath, "utf8");
const programSource = readFileSync(programPath, "utf8");

test("forma prelude check passes with ok: true and zero diagnostics", () => {
  const res = spawnSync(
    process.execPath,
    [cliPath, "prelude", "check", preludePath, "--catalog", catalogPath],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics, null, 2));
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.value.forms, 3);
  assert.equal(parsed.value.examples, 3);
  assert.equal(parsed.value.rejects, 7);
});

test("program.lisp checks and emits clean IR with zero diagnostics", async () => {
  const lang = await createLanguage({
    preludes: [{ id: "prelude.lisp", source: preludeSource }],
  });
  try {
    const checked = await lang.check(programSource);
    assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics, null, 2));
    assert.deepEqual(checked.diagnostics, []);

    const emitted = await lang.emit(programSource);
    assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics, null, 2));
    assert.deepEqual(emitted.diagnostics, []);

    const ir = emitted.artifacts[0].content;
    assert.equal(ir.kind, "CanonicalIr");
    assert.equal(ir.declarationCount, 9);
    const decls = ir.modules[0].declarations;
    const moves = decls.filter((item) => item.kind === "Move");
    const ladders = decls.filter((item) => item.kind === "Ladder");
    assert.equal(moves.length, 7);
    assert.equal(ladders.length, 2);
    assert.deepEqual(
      ladders.map((l) => l.localName),
      ["pushup-progression", "hip-mobility-progression"],
    );
  } finally {
    await lang.close();
  }
});

test("skipped-level ladder emits dose/ladder-order spanning only the offending rung with two repairs", async () => {
  const lang = await createLanguage({
    preludes: [{ id: "prelude.lisp", source: preludeSource }],
  });
  try {
    const skippedSource = [
      "(move wall-pushup :push 1)",
      "(move incline-pushup :push 2)",
      "(move diamond-pushup :push 4)",
      "(ladder pushups",
      "  (rung wall-pushup 1 3 12 :reps)",
      "  (rung incline-pushup 2 3 10 :reps)",
      "  (rung diamond-pushup 4 3 6 :reps))",
    ].join("\n");

    const res = await lang.emit(skippedSource);
    assert.equal(res.ok, false);
    assert.equal(res.diagnostics.length, 1);

    const diag = res.diagnostics[0];
    assert.equal(diag.code, "dose/ladder-order");
    assert.ok(diag.span, "expected diagnostic span");
    assert.equal(
      skippedSource.slice(diag.span.startOffset, diag.span.endOffset),
      "(rung diamond-pushup 4 3 6 :reps)",
    );

    assert.ok(Array.isArray(diag.repairs), "expected repairs array");
    assert.equal(diag.repairs.length, 2);
    assert.equal(diag.repairs[0].confidence, "likely");
    assert.equal(diag.repairs[0].title, "Renumber rung to difficulty 3");
    assert.equal(diag.repairs[1].confidence, "speculative");
    assert.equal(diag.repairs[1].title, "Insert missing difficulty-3 rung");

    // Both repairs apply cleanly and make the program elaborate with 0 diagnostics.
    for (const repair of diag.repairs) {
      const applied = applyRepairPlan(skippedSource, repair, diag.span.sourceId);
      assert.equal(applied.ok, true, JSON.stringify(applied));
      const rechecked = await lang.emit(applied.source);
      assert.equal(rechecked.ok, true, JSON.stringify(rechecked.diagnostics, null, 2));
      assert.deepEqual(rechecked.diagnostics, []);
    }
  } finally {
    await lang.close();
  }
});

test("dose/short-ladder is an honest no-fix diagnostic with no repairs", async () => {
  const lang = await createLanguage({
    preludes: [{ id: "prelude.lisp", source: preludeSource }],
  });
  try {
    const shortSource = [
      "(move wall-pushup :push 1)",
      "(ladder single (rung wall-pushup 1 3 12 :reps))",
    ].join("\n");

    const res = await lang.emit(shortSource);
    assert.equal(res.ok, false);
    assert.equal(res.diagnostics.length, 1);
    const diag = res.diagnostics[0];
    assert.equal(diag.code, "dose/short-ladder");
    assert.equal(diag.repairs?.length ?? 0, 0);
    assert.equal(diag.fix?.length ?? 0, 0);
  } finally {
    await lang.close();
  }
});
