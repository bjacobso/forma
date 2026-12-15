import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createLanguage } from "../../../packages/forma/dist/index.mjs";
import { createLanguageFromPackage } from "../../../packages/forma/dist/node.mjs";
import * as Mechanics from "../../../packages/forma/dist/mechanics.mjs";

const exampleDir = fileURLToPath(new URL("./", import.meta.url));
const cliPath = resolve(exampleDir, "../../../packages/forma/dist/cli.mjs");

test("forma prelude check passes on the stacked preludes with --catalog diagnostics.json", () => {
  const result = spawnSync(
    process.execPath,
    [
      cliPath,
      "prelude",
      "check",
      resolve(exampleDir, "prelude/types.lisp"),
      resolve(exampleDir, "prelude/workflow.lisp"),
      "--catalog",
      resolve(exampleDir, "diagnostics.json"),
    ],
    { cwd: exampleDir, encoding: "utf8" },
  );

  assert.equal(
    result.status,
    0,
    `forma prelude check failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true, JSON.stringify(parsed, null, 2));
  assert.equal(parsed.value.forms, 4);
  assert.ok(parsed.value.examples >= 4, `expected at least 4 examples, got ${parsed.value.examples}`);
  assert.ok(parsed.value.rejects >= 8, `expected at least 8 rejects, got ${parsed.value.rejects}`);
});

test("orders.lisp elaborates cleanly through createLanguage with stacked preludes and emits expected IR declarations", async () => {
  const [typesPrelude, workflowPrelude, ordersSource] = await Promise.all([
    readFile(new URL("./prelude/types.lisp", import.meta.url), "utf8"),
    readFile(new URL("./prelude/workflow.lisp", import.meta.url), "utf8"),
    readFile(new URL("./orders.lisp", import.meta.url), "utf8"),
  ]);

  const language = await createLanguage({
    preludes: [
      { id: "prelude/types.lisp", source: typesPrelude },
      { id: "prelude/workflow.lisp", source: workflowPrelude },
    ],
  });

  try {
    const checked = await language.check(ordersSource, { path: "orders.lisp" });
    assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics, null, 2));
    assert.deepEqual(checked.diagnostics, []);

    const emitted = await language.emitMany([{ path: "orders.lisp", source: ordersSource }]);
    assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics, null, 2));
    assert.deepEqual(emitted.diagnostics, []);
    assert.equal(emitted.declarations.length, 14);

    const payloads = emitted.declarations.map((decl) => decl.payload);
    assert.deepEqual(
      payloads.filter((p) => p.kind === "Role"),
      [
        { kind: "Role", name: "ops", level: 1 },
        { kind: "Role", name: "finance", level: 3 },
        { kind: "Role", name: "vp", level: 5 },
      ],
    );
    assert.deepEqual(
      payloads.filter((p) => p.kind === "Stage"),
      [
        { kind: "Stage", name: "received", owner: "ops", "max-hours": 4 },
        { kind: "Stage", name: "verified", owner: "finance", "max-hours": 8 },
        { kind: "Stage", name: "packed", owner: "ops", "max-hours": 12 },
        { kind: "Stage", name: "shipped", owner: "ops", "max-hours": 24 },
      ],
    );
    assert.deepEqual(
      payloads.filter((p) => p.kind === "Transition"),
      [
        { kind: "Transition", from: "received", to: "verified", guard: "payment-cleared" },
        { kind: "Transition", from: "verified", to: "packed", guard: "inventory-reserved" },
        { kind: "Transition", from: "packed", to: "shipped", guard: "carrier-scanned" },
      ],
    );
    assert.deepEqual(
      payloads.filter((p) => p.kind === "Sla"),
      [
        { kind: "Sla", name: "intake-sla", stage: "received", "target-hours": 2, "escalate-to": "ops" },
        { kind: "Sla", name: "fraud-review-sla", stage: "verified", "target-hours": 6, "escalate-to": "finance" },
        { kind: "Sla", name: "warehouse-pack-sla", stage: "packed", "target-hours": 10, "escalate-to": "vp" },
        { kind: "Sla", name: "dispatch-sla", stage: "shipped", "target-hours": 18, "escalate-to": "vp" },
      ],
    );
  } finally {
    await language.close();
  }
});

test("package.json#forma loads the stacked preludes and rejects self-transitions with orders/self-transition", async () => {
  const language = await createLanguageFromPackage(new URL("./", import.meta.url));
  try {
    const ordersSource = await readFile(new URL("./orders.lisp", import.meta.url), "utf8");
    const valid = await language.check(ordersSource, { path: "orders.lisp" });
    assert.equal(valid.ok, true, JSON.stringify(valid.diagnostics, null, 2));

    const selfTransitionSource = [
      "(role ops 1)",
      "(stage packed ops 12)",
      "(transition packed packed :always)",
    ].join("\n");

    const invalid = await language.check(selfTransitionSource, { path: "bad-transition.lisp" });
    assert.equal(invalid.ok, false);
    const diag = invalid.diagnostics.find((d) => d.code === "orders/self-transition");
    assert.ok(diag, `expected orders/self-transition, got ${JSON.stringify(invalid.diagnostics)}`);

    const badSlaSource = [
      "(role ops 1)",
      "(role vp 5)",
      "(stage packed ops 12)",
      "(sla broken-sla packed 0 vp)",
    ].join("\n");

    const badSla = await language.check(badSlaSource, { path: "bad-sla.lisp" });
    assert.equal(badSla.ok, false);
    const slaDiag = badSla.diagnostics.find((d) => d.code === "orders/nonpositive-sla");
    assert.ok(slaDiag, `expected orders/nonpositive-sla, got ${JSON.stringify(badSla.diagnostics)}`);
    assert.ok(
      Array.isArray(slaDiag.repairs) && slaDiag.repairs.length > 0,
      `expected numeric repair on orders/nonpositive-sla, got ${JSON.stringify(slaDiag)}`,
    );
  } finally {
    await language.close();
  }
});

test("runtime.lisp compiles cleanly through Mechanics.generateEffectProgram with 0 diagnostics", async () => {
  const runtimeSource = await readFile(new URL("./runtime.lisp", import.meta.url), "utf8");
  const generated = Mechanics.generateEffectProgram(runtimeSource, {
    sourceId: "runtime.lisp",
  });

  assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics, null, 2));
  assert.deepEqual(generated.diagnostics, []);
  assert.match(generated.code, /SameStage/);
  assert.match(generated.code, /InvalidSla/);
  assert.match(generated.code, /OrderStore/);
  assert.match(generated.code, /advanceOrder/);
});
