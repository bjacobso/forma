#!/usr/bin/env node
/**
 * Card 5A · Cold reproduction deterministic control for examples/verified-ledger.
 *
 * Executes in a fresh temporary directory:
 *   1. Confirms the broken M1 transition fails bench/agent/tasks/ledger-transfer/accept.mjs
 *      with a concrete replayable counterexample (debitBefore, creditBefore, amount, sameAccount).
 *   2. Runs the isolated M1 repair search (searchM1Repair + applyRepairPatch) without access
 *      to the canonical solution or withheld cases, then verifies the recovered transition passes
 *      accept.mjs (350-case grid + withheld cases including UNSEEN_REPAIR_CASE + L1-L5 laws).
 *   3. Packs @forma-language/forma with `pnpm pack` into the fresh temp directory and verifies
 *      clean public-export imports (., ./verification, ./node), rejection of unexported internal
 *      subpaths, and live evaluation of the recovered transfer through the packed package.
 *
 * Explicitly labeled as `kind: "deterministic-control"` (distinct from simulated or live LLM
 * trials) and makes zero comparative performance claims.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FROZEN_G1_HASHES, FROZEN_G2_HASHES } from "../contract.ts";
import { evaluateTransfer } from "../evaluator/index.mjs";
import { UNSEEN_REPAIR_CASE, evaluateOracle } from "../oracle/index.mjs";
import { loadLawsSource } from "../proof/index.mjs";
import { applyRepairPatch, searchM1Repair } from "../repair/index.mjs";
import { buildRevision } from "../revisions/index.mjs";
import { accept } from "../../../bench/agent/tasks/ledger-transfer/accept.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const TRANSITION_PATH = path.resolve(__dirname, "../transition.lisp");
const REFERENCE_PATH = path.resolve(
  REPO_ROOT,
  "bench/agent/tasks/ledger-transfer/reference/transition.lisp",
);
const FORMA_PKG_DIR = path.resolve(REPO_ROOT, "packages/forma");

function sha256Digest(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function writeSandboxFiles(dir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
}

/**
 * Packs @forma-language/forma into a tarball in `tempRoot`, extracts it into a
 * fresh consumer directory outside the workspace, and verifies:
 *  - Public entrypoints (@forma-language/forma, /verification, /node) load cleanly
 *  - Internal unexported subpaths fail with ERR_PACKAGE_PATH_NOT_EXPORTED
 *  - The packed @forma-language/forma evaluates the recovered transfer on UNSEEN_REPAIR_CASE
 */
function runPackedConsumerCheck(tempRoot, recoveredTransitionSource) {
  const archivePath = path.join(tempRoot, "forma.tgz");
  execFileSync("pnpm", ["pack", "--out", archivePath], {
    cwd: FORMA_PKG_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });

  const consumerDir = path.join(tempRoot, "packed-consumer");
  const pkgInstallDir = path.join(consumerDir, "node_modules", "@forma-language", "forma");
  mkdirSync(pkgInstallDir, { recursive: true });

  execFileSync("tar", ["-xzf", archivePath, "--strip-components=1", "-C", pkgInstallDir], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });

  // Peer dependency `effect` is resolved from the workspace's installed node_modules.
  symlinkSync(
    path.join(REPO_ROOT, "node_modules", "effect"),
    path.join(consumerDir, "node_modules", "effect"),
  );

  writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({ private: true, type: "module" }, null, 2),
    "utf8",
  );
  writeFileSync(path.join(consumerDir, "transition.lisp"), recoveredTransitionSource, "utf8");

  const unseen = UNSEEN_REPAIR_CASE.input;
  const checkScript = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rootMod = await import("@forma-language/forma");
const verificationMod = await import("@forma-language/forma/verification");
const nodeMod = await import("@forma-language/forma/node");

assert.equal(typeof rootMod.parse, "function");
assert.equal(typeof rootMod.typecheck, "function");
assert.equal(typeof rootMod.evaluate, "function");
assert.equal(typeof verificationMod.verifyWithBackends, "function");
assert.equal(typeof nodeMod.createZ3CliAdapter, "function");
assert.equal(typeof nodeMod.createLeanBackend, "function");

let internalRejected = false;
try {
  await import("@forma-language/forma/session");
} catch (error) {
  if (error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
    internalRejected = true;
  } else {
    throw error;
  }
}
assert.equal(internalRejected, true, "internal subpath must be rejected");

const source = readFileSync("transition.lisp", "utf8");
const checked = rootMod.typecheck({ source, sourceId: "transition.lisp" });
assert.equal(checked.diagnostics.length, 0, "recovered transition must typecheck via packed package");

const evalSource = source + "\\n[(rejection-code ${unseen.debitBefore} ${unseen.amount} ${unseen.sameAccount}) (next-debit ${unseen.debitBefore} ${unseen.amount} ${unseen.sameAccount}) (next-credit ${unseen.debitBefore} ${unseen.creditBefore} ${unseen.amount} ${unseen.sameAccount})]";
const evaluated = await rootMod.evaluate({ source: evalSource, sourceId: "unseen-check.lisp" });
assert.equal(evaluated.diagnostics.length, 0);
assert.deepEqual(evaluated.value, [0, 825, 725]);

console.log(JSON.stringify({
  ok: true,
  verifiedExports: [
    "@forma-language/forma",
    "@forma-language/forma/verification",
    "@forma-language/forma/node",
  ],
  internalSubpathRejected: internalRejected,
  evaluatedRecoveredTransfer: true,
  unseenResult: evaluated.value,
}));
`;

  const scriptPath = path.join(consumerDir, "verify-packed.mjs");
  writeFileSync(scriptPath, checkScript, "utf8");

  const stdout = execFileSync(process.execPath, [scriptPath], {
    cwd: consumerDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });

  return JSON.parse(stdout.trim());
}

/**
 * Runs the Card 5A cold reproduction deterministic control in a fresh temp directory.
 */
export async function runColdReproduction(options = {}) {
  const {
    includeZ3 = true,
    includeLean = true,
    z3Path = "z3",
    leanPath = "lean",
    timeoutMs = 15_000,
  } = options;

  const baseSource = readFileSync(TRANSITION_PATH, "utf8");
  const baseSha256 = sha256Digest(baseSource);
  assert.equal(
    baseSha256,
    FROZEN_G1_HASHES.transitionSha256,
    `Canonical transition.lisp digest mismatch: ${baseSha256}`,
  );

  const referenceSource = readFileSync(REFERENCE_PATH, "utf8");
  const referenceSha256 = sha256Digest(referenceSource);
  assert.equal(
    referenceSha256,
    FROZEN_G1_HASHES.transitionSha256,
    `Benchmark reference/transition.lisp must match canonical transition.lisp`,
  );

  const canonicalLaws = loadLawsSource();
  const canonicalLawsDigest = sha256Digest(canonicalLaws.source);
  assert.equal(
    canonicalLawsDigest,
    FROZEN_G2_HASHES.lawsSha256,
    `Canonical laws.lisp digest mismatch: ${canonicalLawsDigest}`,
  );

  const m1Revision = buildRevision(baseSource, "M1");

  const tempRoot = mkdtempSync(path.join(tmpdir(), "forma-cold-repro-"));
  try {
    // 1. Verify broken M1 fails accept.mjs with a concrete replayable counterexample
    const m1Dir = path.join(tempRoot, "m1-broken");
    writeSandboxFiles(m1Dir, {
      "transition.lisp": m1Revision.source,
      "examples/verified-ledger/laws.lisp": canonicalLaws.source,
    });

    const m1Accept = await accept(m1Dir, {
      includeZ3,
      includeLean: false, // Z3 refutes M1/L2 and M1/L3 deterministically; Lean is inconclusive on failing laws
      z3Path,
      leanPath,
      timeoutMs,
    });
    assert.equal(m1Accept.pass, false, "Broken M1 transition must fail accept.mjs");
    assert.ok(
      m1Accept.summary.firstCounterexample,
      "M1 failure must yield a concrete replayable counterexample",
    );

    const counterexampleInput = m1Accept.summary.firstCounterexample.input;
    const m1ReplayObs = await evaluateTransfer(m1Revision.source, counterexampleInput);
    const expectedReplayObs = evaluateOracle(counterexampleInput, { variant: "base" });
    assert.notEqual(
      m1ReplayObs.creditAfter,
      expectedReplayObs.creditAfter,
      "Replayed M1 counterexample must exhibit credit balance discrepancy",
    );

    // 2. Run isolated repair search and verify recovered transition passes accept.mjs + withheld cases
    const repairResult = await searchM1Repair(m1Revision.source, {
      lawsSource: canonicalLaws.source,
      includeZ3,
      includeLean,
      z3Path,
      leanPath,
      runEffectCheck: true,
      timeoutMs,
    });
    assert.equal(repairResult.status, "repaired", `Expected repaired status, got ${repairResult.status}`);
    assert.ok(repairResult.patch, "Repair must produce a bound patch");

    const recoveredSource = applyRepairPatch(m1Revision.source, repairResult.patch);
    const recoveredSha256 = sha256Digest(recoveredSource);

    const repairedDir = path.join(tempRoot, "m1-repaired");
    writeSandboxFiles(repairedDir, {
      "transition.lisp": recoveredSource,
      "examples/verified-ledger/laws.lisp": canonicalLaws.source,
      "counterexample.json": JSON.stringify(counterexampleInput, null, 2),
    });

    const repairedAccept = await accept(repairedDir, {
      includeZ3,
      includeLean,
      z3Path,
      leanPath,
      timeoutMs,
    });
    assert.equal(
      repairedAccept.pass,
      true,
      `Recovered transition must pass accept.mjs: ${repairedAccept.reasons.join("; ")}`,
    );

    // Explicitly verify UNSEEN_REPAIR_CASE on the recovered transition
    const unseenEval = await evaluateTransfer(recoveredSource, UNSEEN_REPAIR_CASE.input);
    const unseenOracle = evaluateOracle(UNSEEN_REPAIR_CASE.input, { variant: "base" });
    const unseenRepairCasePassed =
      unseenEval.outcome === unseenOracle.outcome &&
      unseenEval.debitAfter === unseenOracle.debitAfter &&
      unseenEval.creditAfter === unseenOracle.creditAfter;
    assert.equal(unseenRepairCasePassed, true, "Recovered transition must pass UNSEEN_REPAIR_CASE");

    // 3. Verify clean packed-consumer import check from a fresh directory
    const packedConsumerCheck = runPackedConsumerCheck(tempRoot, recoveredSource);
    assert.equal(packedConsumerCheck.ok, true, "Packed consumer check must succeed");

    return Object.freeze({
      ok: true,
      kind: "deterministic-control",
      comparativeClaims: false,
      claimsNote:
        "Deterministic control only (not a simulated or live LLM benchmark trial). No comparative performance claims are made without measured comparative trials.",
      provenance: Object.freeze({
        baseTransitionSha256: baseSha256,
        referenceTransitionSha256: referenceSha256,
        lawsSha256: canonicalLawsDigest,
        m1Sha256: m1Revision.sha256,
      }),
      m1Check: Object.freeze({
        passedVerifier: m1Accept.pass,
        gridChangedCount: m1Accept.summary.grid.changedCount,
        withheldFailedCount: m1Accept.summary.withheld.failedCount,
        refutedLaws: Object.freeze([...m1Accept.summary.laws.refutedLaws]),
        replayableCounterexample: Object.freeze({
          input: counterexampleInput,
          m1Observation: m1ReplayObs,
          expectedObservation: expectedReplayObs,
        }),
      }),
      repairCheck: Object.freeze({
        status: repairResult.status,
        grammar: repairResult.grammar,
        chosenExpression: repairResult.patch.afterText,
        repairedSha256: recoveredSha256,
        passedVerifier: repairedAccept.pass,
        gridTotalCases: repairedAccept.summary.grid.totalCases,
        gridChangedCount: repairedAccept.summary.grid.changedCount,
        withheldTotalCases: repairedAccept.summary.withheld.totalCases,
        withheldFailedCount: repairedAccept.summary.withheld.failedCount,
        supportedLaws: Object.freeze([...repairedAccept.summary.laws.supportedLaws]),
        unseenRepairCasePassed,
      }),
      packedConsumerCheck: Object.freeze(packedConsumerCheck),
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const asJson = process.argv.includes("--json");
  const report = await runColdReproduction();
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      [
        `Cold reproduction (${report.kind}): ${report.ok ? "PASS" : "FAIL"}`,
        `  M1 check:          verifier=${report.m1Check.passedVerifier ? "PASS" : "FAIL"} gridDiffs=${report.m1Check.gridChangedCount} withheldFailed=${report.m1Check.withheldFailedCount} counterexample=${JSON.stringify(report.m1Check.replayableCounterexample.input)}`,
        `  Repair check:      status=${report.repairCheck.status} expr=${report.repairCheck.chosenExpression} verifier=${report.repairCheck.passedVerifier ? "PASS" : "FAIL"} gridDiffs=${report.repairCheck.gridChangedCount}/${report.repairCheck.gridTotalCases} withheldFailed=${report.repairCheck.withheldFailedCount}/${report.repairCheck.withheldTotalCases} laws=${report.repairCheck.supportedLaws.length}/8`,
        `  Packed consumer:   ok=${report.packedConsumerCheck.ok} exports=${report.packedConsumerCheck.verifiedExports.join(",")} internalRejected=${report.packedConsumerCheck.internalSubpathRejected}`,
        `  Comparative claim: ${report.comparativeClaims} (${report.claimsNote})`,
      ].join("\n"),
    );
  }
}
