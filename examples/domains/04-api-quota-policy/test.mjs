import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function loadForma(specifier, fallbackRelPath) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(fallbackRelPath, import.meta.url));
  }
}

const { parse, typecheck, evaluate } = await loadForma(
  "@forma-language/forma",
  "../../../packages/forma/dist/index.mjs",
);
const { elaborateSymbolicProgram, smtBackend, verifyWithBackends } = await loadForma(
  "@forma-language/forma/verification",
  "../../../packages/forma/dist/verification.mjs",
);
const { createLeanBackend, createZ3CliAdapter } = await loadForma(
  "@forma-language/forma/node",
  "../../../packages/forma/dist/node.mjs",
);
const Mechanics = await loadForma(
  "@forma-language/forma/mechanics",
  "../../../packages/forma/dist/mechanics.mjs",
);

const STANDARD_LEAN_AXIOMS = new Set(["propext", "Quot.sound", "Classical.choice"]);
const EXPECTED_LAWS = [
  "quota-nonnegative",
  "quota-exact-deduction",
  "burst-cap-enforced",
  "denial-preserves-quota",
];

const policySource = readFileSync(resolve(__dirname, "policy.lisp"), "utf8");
const lawsSource = readFileSync(resolve(__dirname, "laws.lisp"), "utf8");
const operationSource = readFileSync(resolve(__dirname, "operation.lisp"), "utf8");

function formatFormaValue(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return value < 0 ? `(- 0 ${-value})` : String(value);
  throw new Error(`Unsupported value for Forma replay: ${String(value)}`);
}

test("policy.lisp parses, typechecks, and evaluates core admission outcomes", async () => {
  const parsed = parse({ source: policySource, sourceId: "policy.lisp" });
  assert.equal(parsed.diagnostics.length, 0, `parse diagnostics: ${JSON.stringify(parsed.diagnostics)}`);

  const checked = typecheck({ source: policySource, sourceId: "policy.lisp" });
  assert.equal(checked.diagnostics.length, 0, `typecheck diagnostics: ${JSON.stringify(checked.diagnostics)}`);

  const envRes = await evaluate({ source: policySource, sourceId: "policy.lisp" });
  assert.equal(envRes.diagnostics.length, 0);
  assert.ok(envRes.env);

  const cases = [
    // [remaining, burstLimit, cost, suspended, expectedCode, expectedAllowed, expectedNext]
    [100, 20, 15, false, 0, true, 85],
    [100, 20, 15, true, 1, false, 100],
    [100, 20, 0, false, 2, false, 100],
    [100, 20, -5, false, 2, false, 100],
    [100, 20, 21, false, 3, false, 100],
    [10, 20, 15, false, 4, false, 10],
  ];

  for (const [rem, burst, cost, susp, expCode, expAllowed, expNext] of cases) {
    const r = formatFormaValue(rem);
    const b = formatFormaValue(burst);
    const c = formatFormaValue(cost);
    const s = formatFormaValue(susp);
    const res = await evaluate({
      source: `[(deny-code ${r} ${b} ${c} ${s}) (request-allowed? ${r} ${b} ${c} ${s}) (next-remaining ${r} ${b} ${c} ${s})]`,
      sourceId: "policy-eval-case.lisp",
      env: envRes.env,
    });
    assert.equal(res.diagnostics.length, 0);
    assert.deepEqual(res.value, [expCode, expAllowed, expNext]);
  }
});

test("policy.lisp + laws.lisp passes both Z3 (unsat) and Lean 4 (checked, standard axioms only) on all 4 laws", async () => {
  const composed = `${policySource}\n${lawsSource}`;

  const program = elaborateSymbolicProgram(composed, { sourceId: "laws.lisp" });
  assert.equal(program.ok, true, `elaboration failed: ${JSON.stringify(program.diagnostics)}`);
  assert.deepEqual(
    program.obligations.map((ob) => ob.name),
    EXPECTED_LAWS,
  );

  const backends = [
    smtBackend(createZ3CliAdapter({ binary: "z3", timeoutMs: 15_000 })),
    createLeanBackend({ binary: "lean" }),
  ];

  const report = await verifyWithBackends(composed, backends, {
    sourceId: "laws.lisp",
    timeoutMs: 15_000,
  });

  const z3Rows = new Map();
  const leanRows = new Map();
  for (const row of report.evidence) {
    if (row.backend === "z3-cli") z3Rows.set(row.name, row);
    if (row.backend === "lean") leanRows.set(row.name, row);
  }

  for (const lawName of EXPECTED_LAWS) {
    const z3Row = z3Rows.get(lawName);
    assert.ok(z3Row, `missing Z3 evidence for ${lawName}`);
    assert.equal(
      z3Row.answer.status,
      "unsat",
      `expected Z3 unsat for ${lawName}, got ${JSON.stringify(z3Row.answer)}`,
    );

    const leanRow = leanRows.get(lawName);
    assert.ok(leanRow, `missing Lean 4 evidence for ${lawName}`);
    assert.equal(
      leanRow.answer.status,
      "checked",
      `expected Lean 4 checked for ${lawName}, got ${JSON.stringify(leanRow.answer)}`,
    );
    assert.ok(Array.isArray(leanRow.answer.axioms), `missing Lean axioms list for ${lawName}`);
    for (const ax of leanRow.answer.axioms) {
      assert.ok(
        STANDARD_LEAN_AXIOMS.has(ax),
        `non-standard Lean axiom "${ax}" used in ${lawName}`,
      );
    }
  }
});

test("off-by-one burst defect is refuted by Z3 on burst-cap-enforced and replayed in Forma evaluate", async () => {
  const defectivePolicy = policySource.replace("(> cost burstLimit)", "(> cost (+ burstLimit 1))");
  assert.notEqual(defectivePolicy, policySource, "expected burst defect replacement to mutate policy.lisp");

  const composedDefective = `${defectivePolicy}\n${lawsSource}`;
  const backends = [smtBackend(createZ3CliAdapter({ binary: "z3", timeoutMs: 15_000 }))];
  const report = await verifyWithBackends(composedDefective, backends, {
    sourceId: "defective-laws.lisp",
    timeoutMs: 15_000,
  });

  const burstRow = report.evidence.find(
    (row) => row.backend === "z3-cli" && row.name === "burst-cap-enforced",
  );
  assert.ok(burstRow, "missing Z3 evidence for burst-cap-enforced");
  assert.equal(
    burstRow.answer.status,
    "counterexample",
    `expected Z3 counterexample for burst-cap-enforced, got ${JSON.stringify(burstRow.answer)}`,
  );
  assert.equal(burstRow.answer.revalidated, true, "expected Z3 counterexample to be revalidated");
  assert.ok(burstRow.answer.model && typeof burstRow.answer.model === "object");

  const { remaining, burstLimit, cost, suspended } = burstRow.answer.model;
  assert.equal(typeof remaining, "number");
  assert.equal(typeof burstLimit, "number");
  assert.equal(typeof cost, "number");
  assert.equal(typeof suspended, "boolean");

  // Replay the counterexample directly in the Forma evaluator against defectivePolicy.
  const envRes = await evaluate({ source: defectivePolicy, sourceId: "defective-policy.lisp" });
  assert.equal(envRes.diagnostics.length, 0);

  const r = formatFormaValue(remaining);
  const b = formatFormaValue(burstLimit);
  const c = formatFormaValue(cost);
  const s = formatFormaValue(suspended);

  const replay = await evaluate({
    source: `[(request-allowed? ${r} ${b} ${c} ${s}) (<= ${c} ${b}) (= ${c} (+ ${b} 1))]`,
    sourceId: "counterexample-replay.lisp",
    env: envRes.env,
  });
  assert.equal(replay.diagnostics.length, 0, `replay diagnostics: ${JSON.stringify(replay.diagnostics)}`);
  assert.deepEqual(replay.value, [true, false, true]);
});

test("policy.lisp + operation.lisp compiles cleanly via Mechanics.generateEffectProgram (0 diagnostics)", () => {
  const composed = `${policySource}\n${operationSource}`;
  const generated = Mechanics.generateEffectProgram(composed, {
    sourceId: "04-api-quota-policy-operation.lisp",
  });

  assert.equal(
    generated.ok,
    true,
    `Effect generation failed: ${JSON.stringify(generated.diagnostics)}`,
  );
  assert.equal(
    generated.diagnostics.length,
    0,
    `expected 0 diagnostics, got: ${JSON.stringify(generated.diagnostics)}`,
  );
  assert.ok(typeof generated.code === "string" && generated.code.length > 0);

  for (const symbol of [
    "TenantSuspended",
    "InvalidCost",
    "BurstLimitExceeded",
    "QuotaExhausted",
    "MeterUnavailable",
    "QuotaMeter",
  ]) {
    assert.ok(
      generated.code.includes(symbol),
      `expected generated Effect TypeScript to include ${symbol}`,
    );
  }
});
