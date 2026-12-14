import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
async function loadPublicForma(specifier, workspaceDistFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceDistFallback, import.meta.url));
  }
}

const { evaluate } = await loadPublicForma(
  "@forma-language/forma",
  "../../../../packages/forma/dist/index.mjs",
);
const {
  elaborateSymbolicProgram,
  emitLean,
  emitSmtLib2,
  smtBackend,
  verifyWithBackends,
} = await loadPublicForma(
  "@forma-language/forma/verification",
  "../../../../packages/forma/dist/verification.mjs",
);
const { createLeanBackend, createZ3CliAdapter } = await loadPublicForma(
  "@forma-language/forma/node",
  "../../../../packages/forma/dist/node.mjs",
);

const execFileAsync = promisify(execFile);

const PROBE_DIR = new URL("./", import.meta.url);
const TRANSFER_SOURCE_URL = new URL("./transfer-probe.lisp", PROBE_DIR);
const SOURCE_ID = "examples/verified-ledger/probes/symbolic/transfer-probe.lisp";
const MISSING_Z3_BINARY = "/nonexistent/forma-probe-missing-z3";
const MISSING_LEAN_BINARY = "/nonexistent/forma-probe-missing-lean";

async function readBinaryVersion(binary) {
  const { stdout } = await execFileAsync(binary, ["--version"], {
    timeout: 5000,
    encoding: "utf8",
  });
  return stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
}

function findEvidence(report, name, backend) {
  const row = report.evidence.find(
    (entry) => entry.name === name && entry.backend === backend,
  );
  assert.ok(row, `Missing evidence row for obligation '${name}' on backend '${backend}'.`);
  return row;
}

async function replayTransferWithEvaluator(source, model, sourceId) {
  // Strip `(prove ...)` forms and evaluate the authored transfer definitions
  // directly on the Z3 counterexample assignment through Forma's public evaluator.
  const definitionsOnly = source.slice(0, source.indexOf("(prove "));
  const evalSource = [
    definitionsOnly.trim(),
    `(let [debitBefore ${model.debitBefore} creditBefore ${model.creditBefore} amount ${model.amount} sameAccount ${model.sameAccount}]`,
    `  (let [eligible (transfer-eligible? debitBefore amount sameAccount)`,
    `        debitAfter (debit-after debitBefore amount sameAccount)`,
    `        creditAfter (credit-after debitBefore creditBefore amount sameAccount)]`,
    `    {:eligible eligible`,
    `     :debitBefore debitBefore`,
    `     :creditBefore creditBefore`,
    `     :amount amount`,
    `     :sameAccount sameAccount`,
    `     :debitAfter debitAfter`,
    `     :creditAfter creditAfter`,
    `     :sumBefore (+ debitBefore creditBefore)`,
    `     :sumAfter (+ debitAfter creditAfter)`,
    `     :conserved (= (+ debitAfter creditAfter) (+ debitBefore creditBefore))}))`,
  ].join("\n");

  const result = await evaluate({ source: evalSource, sourceId });
  assert.deepEqual(
    result.diagnostics,
    [],
    `Evaluator replay failed: ${JSON.stringify(result.diagnostics)}`,
  );
  const value = result.value;
  // Convert Forma KMap or plain object to a plain JSON-serializable record.
  const out = {};
  if (value && typeof value === "object" && typeof value.entries === "function") {
    for (const [k, v] of value.entries()) {
      out[String(k).replace(/^:/, "")] = v;
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out[String(k).replace(/^:/, "")] = v;
    }
  } else {
    throw new Error(`Unexpected evaluator replay value: ${String(value)}`);
  }
  return out;
}

/**
 * Probe edge cases in the current symbolic elaborator and Lean/SMT translators
 * so README claims are backed by live observations rather than assumptions.
 */
function runFragmentProbes() {
  const cases = {
    // 1. Discarded HM type diagnostics: invalid type annotation on an unused helper
    // is silently swallowed by analyzeModule's try/catch around Type.inferProgramAll.
    discardedHmDiagnostic: elaborateSymbolicProgram(
      [
        "(define bad-helper [x] (+ x true))",
        "(prove ok-law :vars {:a Int} :when (> a 0) :holds (> a 0))",
      ].join("\n"),
      { sourceId: "probe:discarded-hm.lisp" },
    ),
    // 2. Let-bindings inside a symbolic function / obligation.
    letBinding: elaborateSymbolicProgram(
      [
        "(define with-let [a b] (let [s (+ a b)] s))",
        "(prove let-law :vars {:a Int :b Int} :holds (= (with-let a b) (+ a b)))",
      ].join("\n"),
      { sourceId: "probe:let-binding.lisp" },
    ),
    // 3. Closed record in symbolic vars (flattened to Int/Bool scalars).
    closedRecord: elaborateSymbolicProgram(
      [
        "(type State {:debit Int :credit Int})",
        "(prove rec-law :vars {:st State} :when (>= (:debit st) 0) :holds (>= (:debit st) 0))",
      ].join("\n"),
      { sourceId: "probe:closed-record.lisp" },
    ),
    // 4. Keyword union / finite enum: supported by SMT-LIB2, unsupported by Lean emitter.
    keywordUnion: elaborateSymbolicProgram(
      [
        "(type Outcome (Union :ok :err))",
        "(prove union-law :vars {:o Outcome} :holds (or (= o :ok) (= o :err)))",
      ].join("\n"),
      { sourceId: "probe:keyword-union.lisp" },
    ),
    // 5. Non-nullary Tagged ADT (payload constructor): rejected by symbolic elaborator.
    nonNullaryTagged: elaborateSymbolicProgram(
      [
        "(type StepResult (Tagged (Ok Int) (Err Int)))",
        "(prove tag-law :vars {:r StepResult} :holds (= r r))",
      ].join("\n"),
      { sourceId: "probe:non-nullary-tagged.lisp" },
    ),
    // 6. Vector / tuple literal in symbolic expression.
    vectorLiteral: elaborateSymbolicProgram(
      [
        "(define pair [a b] [a b])",
        "(prove vec-law :vars {:a Int :b Int} :holds (= (pair a b) [a b]))",
      ].join("\n"),
      { sourceId: "probe:vector-literal.lisp" },
    ),
    // 7. Multiplication: supported by SMT-LIB2, unsupported by Lean emitter (linear Int fragment only).
    multiplication: elaborateSymbolicProgram(
      "(prove mul-law :vars {:a Int} :holds (= (* a 2) (+ a a)))",
      { sourceId: "probe:multiplication.lisp" },
    ),
    // 8. Solve (witness) query: supported by SMT-LIB2, unsupported by Lean emitter.
    solveQuery: elaborateSymbolicProgram(
      "(solve find-transfer :vars {:a Int :n Int} :where (and (> n 0) (<= n a)))",
      { sourceId: "probe:solve-query.lisp" },
    ),
  };

  return Object.fromEntries(
    Object.entries(cases).map(([key, prog]) => {
      const obligation = prog.obligations[0];
      return [
        key,
        {
          elaborateOk: prog.ok,
          diagnosticCodes: prog.diagnostics.map((d) => d.code),
          diagnosticMessages: prog.diagnostics.map((d) => d.message),
          obligationCount: prog.obligations.length,
          smtEmitted: obligation ? Boolean(emitSmtLib2(obligation)) : false,
          leanEmitted: obligation ? emitLean(obligation) !== undefined : false,
        },
      ];
    }),
  );
}

/**
 * Run the Card 0B symbolic proof feasibility probe.
 * Exported so Gate G0 (`verify.mjs --gate G0`) can import and execute it directly.
 */
export async function runSymbolicProbe(options = {}) {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const z3Binary = options.z3Binary ?? "z3";
  const leanBinary = options.leanBinary ?? "lean";

  const [z3Version, leanVersion] = await Promise.all([
    readBinaryVersion(z3Binary),
    readBinaryVersion(leanBinary),
  ]);

  const correctSource = readFileSync(TRANSFER_SOURCE_URL, "utf8");
  const defectTarget = "(+ creditBefore amount)";
  const defectReplacement = "(- (+ creditBefore amount) 1)";
  assert.ok(
    correctSource.includes(defectTarget),
    `Expected transfer probe source to contain '${defectTarget}'.`,
  );
  const defectSource = correctSource.replace(defectTarget, defectReplacement);
  assert.notEqual(correctSource, defectSource);

  const backends = [
    smtBackend(createZ3CliAdapter({ binary: z3Binary, timeoutMs })),
    createLeanBackend({ binary: leanBinary }),
  ];

  // 1. Correct transfer addition (creditAfter = creditBefore + amount)
  const correctReport = await verifyWithBackends(correctSource, backends, {
    sourceId: SOURCE_ID,
    timeoutMs,
  });
  assert.deepEqual(correctReport.diagnostics, [], "Correct transfer should elaborate with zero diagnostics.");

  const correctConservationZ3 = findEvidence(correctReport, "transfer-conservation", "z3-cli");
  const correctConservationLean = findEvidence(correctReport, "transfer-conservation", "lean");
  const correctNonnegZ3 = findEvidence(correctReport, "transfer-nonnegative", "z3-cli");
  const correctNonnegLean = findEvidence(correctReport, "transfer-nonnegative", "lean");

  assert.equal(correctConservationZ3.answer.status, "unsat");
  assert.equal(correctConservationLean.answer.status, "checked");
  assert.equal(correctNonnegZ3.answer.status, "unsat");
  assert.equal(correctNonnegLean.answer.status, "checked");
  assert.ok(correctConservationZ3.answer.artifact?.includes("(check-sat)"));
  assert.ok(correctConservationLean.answer.artifact?.includes("theorem formaLaw"));
  assert.ok(correctConservationZ3.span.startLine !== undefined);
  assert.ok(correctConservationLean.span.startLine !== undefined);

  // 2. One-cent defect (creditAfter = creditBefore + amount - 1)
  const defectReport = await verifyWithBackends(defectSource, backends, {
    sourceId: `${SOURCE_ID}#defect-one-cent`,
    timeoutMs,
  });
  assert.deepEqual(defectReport.diagnostics, [], "Defective transfer should elaborate with zero diagnostics.");

  const defectConservationZ3 = findEvidence(defectReport, "transfer-conservation", "z3-cli");
  const defectConservationLean = findEvidence(defectReport, "transfer-conservation", "lean");
  const defectNonnegZ3 = findEvidence(defectReport, "transfer-nonnegative", "z3-cli");
  const defectNonnegLean = findEvidence(defectReport, "transfer-nonnegative", "lean");

  assert.equal(defectConservationZ3.answer.status, "counterexample");
  assert.equal(defectConservationZ3.answer.revalidated, true);
  assert.equal(defectConservationLean.answer.status, "unknown");
  assert.equal(defectNonnegZ3.answer.status, "unsat");
  assert.equal(defectNonnegLean.answer.status, "checked");

  // 3. Independent evaluator replay of the Z3 counterexample model on BOTH defect and baseline
  const counterexampleModel = defectConservationZ3.answer.model;
  const defectReplay = await replayTransferWithEvaluator(
    defectSource,
    counterexampleModel,
    `${SOURCE_ID}#replay-defect`,
  );
  const baselineReplay = await replayTransferWithEvaluator(
    correctSource,
    counterexampleModel,
    `${SOURCE_ID}#replay-baseline`,
  );

  assert.equal(defectReplay.eligible, true);
  assert.equal(defectReplay.conserved, false);
  assert.equal(defectReplay.sumBefore - defectReplay.sumAfter, 1);
  assert.equal(baselineReplay.eligible, true);
  assert.equal(baselineReplay.conserved, true);
  assert.equal(baselineReplay.sumBefore, baselineReplay.sumAfter);

  // 4. Absent-binary path: verify both Z3 and Lean fail closed as `unknown` without throwing
  const missingBackends = [
    smtBackend(createZ3CliAdapter({ binary: MISSING_Z3_BINARY, timeoutMs: 2000 })),
    createLeanBackend({ binary: MISSING_LEAN_BINARY }),
  ];
  const absentReport = await verifyWithBackends(correctSource, missingBackends, {
    sourceId: `${SOURCE_ID}#absent-binary`,
    timeoutMs: 2000,
  });
  assert.deepEqual(absentReport.diagnostics, []);
  assert.equal(absentReport.evidence.length, 4);
  for (const row of absentReport.evidence) {
    assert.equal(
      row.answer.status,
      "unknown",
      `Absent binary for '${row.backend}' must return 'unknown', got '${row.answer.status}'.`,
    );
    assert.ok(
      typeof row.answer.reason === "string" && row.answer.reason.length > 0,
      `Absent binary for '${row.backend}' must include a diagnostic reason.`,
    );
  }

  // 5. Fragment & diagnostic boundary probes
  const fragmentProbes = runFragmentProbes();

  return {
    ok: true,
    sourceId: SOURCE_ID,
    solverVersions: {
      z3: z3Version,
      lean: leanVersion,
      z3ReportedByBackend: correctConservationZ3.answer.version,
      leanReportedByBackend: correctConservationLean.answer.version,
    },
    correct: {
      sourceHash: correctReport.sourceHash,
      semanticsVersion: correctReport.semanticsVersion,
      diagnostics: correctReport.diagnostics,
      evidence: correctReport.evidence,
    },
    defect: {
      sourceHash: defectReport.sourceHash,
      semanticsVersion: defectReport.semanticsVersion,
      diagnostics: defectReport.diagnostics,
      evidence: defectReport.evidence,
      counterexampleModel,
      evaluatorReplay: {
        defect: defectReplay,
        baseline: baselineReplay,
      },
    },
    absentBinary: {
      z3Binary: MISSING_Z3_BINARY,
      leanBinary: MISSING_LEAN_BINARY,
      evidence: absentReport.evidence.map((row) => ({
        name: row.name,
        backend: row.backend,
        status: row.answer.status,
        reason: row.answer.reason,
      })),
    },
    fragmentProbes,
  };
}

const isDirectRun =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  const summary = await runSymbolicProbe();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log("Card 0B symbolic proof probe: PASS");
    console.log(`  z3:   ${summary.solverVersions.z3}`);
    console.log(`  lean: ${summary.solverVersions.lean}`);
    console.log("  correct:");
    for (const row of summary.correct.evidence) {
      console.log(
        `    ${row.name} [${row.backend}] -> ${row.answer.status} (line ${row.span.startLine})`,
      );
    }
    console.log("  defect (one-cent loss):");
    for (const row of summary.defect.evidence) {
      console.log(
        `    ${row.name} [${row.backend}] -> ${row.answer.status} (line ${row.span.startLine})`,
      );
    }
    console.log("  Z3 counterexample:", JSON.stringify(summary.defect.counterexampleModel));
    console.log("  Evaluator replay (defect):", JSON.stringify(summary.defect.evaluatorReplay.defect));
    console.log("  Evaluator replay (baseline):", JSON.stringify(summary.defect.evaluatorReplay.baseline));
    console.log("  Absent-binary check:");
    for (const row of summary.absentBinary.evidence) {
      console.log(`    ${row.name} [${row.backend}] -> ${row.status}: ${row.reason}`);
    }
    console.log("  Fragment probes:", JSON.stringify(summary.fragmentProbes, null, 2));
  }
}
