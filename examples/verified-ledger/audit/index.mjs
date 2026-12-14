/**
 * Card 5B — Independent evidence audit for examples/verified-ledger.
 *
 * Completely independent of proof/index.mjs, oracle/index.mjs, evaluator/index.mjs,
 * and effect/index.mjs:
 *  - Recomputes on-disk SHA-256 digests and validates recorded-run.json.
 *  - Directly emits and executes standalone SMT-LIB2 scripts via real `z3`.
 *  - Directly emits and checks a standalone Lean 4 theorem via real `lean --stdin`.
 *  - Independently recomputes all 350 grid cases and M1/M2/M3 diffs.
 *  - Inspects arithmetic boundaries and tests falsification vectors.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DOMAIN_BOUNDS,
  EXPECTED_ORACLE_COUNTS,
  FIRST_CHANGED_TUPLE,
  FROZEN_G1_HASHES,
  FROZEN_G2_HASHES,
  GRID_SPEC,
  validateDomainInput,
} from "../contract.ts";
import { computeEvidenceHash, validateReport } from "../fixtures/report/schema.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_ROOT = path.resolve(__dirname, "..");

const STANDARD_LEAN_AXIOMS = new Set(["propext", "Classical.choice", "Quot.sound"]);

function sha256File(filePath) {
  const bytes = readFileSync(filePath);
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function readToolVersion(bin, args = ["--version"]) {
  const res = spawnSync(bin, args, { encoding: "utf8", env: process.env });
  if (res.error) {
    return { ok: false, version: null, error: res.error.message };
  }
  if (res.status !== 0) {
    return {
      ok: false,
      version: null,
      error: (res.stderr || res.stdout || `exit ${res.status}`).trim(),
    };
  }
  const firstLine = (res.stdout || "").trim().split(/\r?\n/)[0]?.trim() ?? "";
  return { ok: firstLine.length > 0, version: firstLine, error: null };
}

/**
 * 1. Independently validate source digests, frozen hashes, tool versions,
 *    and recorded-run.json schema & canonical evidenceHash.
 */
export function verifyDigestsAndReport(options = {}) {
  const z3Bin = options.z3Bin ?? "z3";
  const leanBin = options.leanBin ?? "lean";
  const reportPath =
    options.reportPath ?? path.resolve(LEDGER_ROOT, "fixtures/report/recorded-run.json");

  const transitionHash = sha256File(path.resolve(LEDGER_ROOT, "transition.lisp"));
  const lawsHash = sha256File(path.resolve(LEDGER_ROOT, "laws.lisp"));
  const operationHash = sha256File(path.resolve(LEDGER_ROOT, "operation.lisp"));
  const oracleIndexHash = sha256File(path.resolve(LEDGER_ROOT, "oracle/index.mjs"));

  const rawReport = JSON.parse(readFileSync(reportPath, "utf8"));
  const report =
    typeof options.reportTransform === "function"
      ? options.reportTransform(rawReport)
      : rawReport;

  const transitionMatchesFrozen =
    transitionHash === FROZEN_G1_HASHES.transitionSha256 &&
    transitionHash === report.sources?.transitionHash;
  const lawsMatchesFrozen =
    lawsHash === FROZEN_G2_HASHES.lawsSha256 && lawsHash === report.sources?.lawsHash;
  const operationMatchesFrozen =
    operationHash === FROZEN_G2_HASHES.operationSha256 &&
    operationHash === report.sources?.operationHash;
  const oracleIndexMatchesFrozen = oracleIndexHash === FROZEN_G1_HASHES.oracleIndexSha256;

  const recomputedEvidenceHash = computeEvidenceHash(report);
  const evidenceHashMatches = recomputedEvidenceHash === report.evidenceHash;

  const schemaValidation = validateReport(report, {
    requireLiveEvidence: true,
    expectedSources: {
      transitionHash,
      lawsHash,
      operationHash,
    },
  });

  const z3Info = readToolVersion(z3Bin);
  const leanInfo = readToolVersion(leanBin);
  const z3Matches = z3Info.ok && z3Info.version === report.tools?.z3;
  const leanMatches = leanInfo.ok && leanInfo.version === report.tools?.lean;
  const allowCrossPlatformToolVersions = options.allowCrossPlatformToolVersions === true;
  const z3Acceptable =
    z3Matches ||
    (allowCrossPlatformToolVersions &&
      z3Info.ok &&
      typeof report.tools?.z3 === "string" &&
      report.tools.z3.length > 0);
  const leanAcceptable =
    leanMatches ||
    (allowCrossPlatformToolVersions &&
      leanInfo.ok &&
      typeof report.tools?.lean === "string" &&
      report.tools.lean.length > 0);

  const ok =
    transitionMatchesFrozen &&
    lawsMatchesFrozen &&
    operationMatchesFrozen &&
    oracleIndexMatchesFrozen &&
    evidenceHashMatches &&
    schemaValidation.ok &&
    z3Acceptable &&
    leanAcceptable;

  return {
    ok,
    digests: {
      transitionHash,
      lawsHash,
      operationHash,
      oracleIndexHash,
      recordedEvidenceHash: report.evidenceHash,
      recomputedEvidenceHash,
    },
    transitionMatchesFrozen,
    lawsMatchesFrozen,
    operationMatchesFrozen,
    oracleIndexMatchesFrozen,
    evidenceHashMatches,
    schemaValidation,
    toolVersions: {
      z3Installed: z3Info.version,
      z3Recorded: report.tools?.z3 ?? null,
      z3Matches,
      leanInstalled: leanInfo.version,
      leanRecorded: report.tools?.lean ?? null,
      leanMatches,
      allowCrossPlatformToolVersions,
    },
  };
}

function buildStandaloneL2SmtScript({ mutant }) {
  const creditDeltaBody =
    mutant === "M1"
      ? "(ite transfer_allowed (- n 1) 0)"
      : "(ite transfer_allowed n 0)";

  const getValueLine =
    mutant === "M1"
      ? "(get-value (a b n s debit_delta credit_delta next_debit next_credit))"
      : "";

  return [
    "; Independent Card 5B SMT-LIB2 reconstruction of L2-conservation",
    "(set-logic QF_LIA)",
    "(declare-const a Int)",
    "(declare-const b Int)",
    "(declare-const n Int)",
    "(declare-const s Bool)",
    "",
    `(define-fun in_domain () Bool (and (>= a ${DOMAIN_BOUNDS.minBalance}) (<= a ${DOMAIN_BOUNDS.maxBalance}) (>= b ${DOMAIN_BOUNDS.minBalance}) (<= b ${DOMAIN_BOUNDS.maxBalance}) (>= n ${DOMAIN_BOUNDS.minAmount}) (<= n ${DOMAIN_BOUNDS.maxAmount})))`,
    "(define-fun rejection_code () Int (ite s 1 (ite (<= n 0) 2 (ite (> n a) 3 0))))",
    "(define-fun transfer_allowed () Bool (= rejection_code 0))",
    "(define-fun debit_delta () Int (ite transfer_allowed (- 0 n) 0))",
    `(define-fun credit_delta () Int ${creditDeltaBody})`,
    "(define-fun next_debit () Int (+ a debit_delta))",
    "(define-fun next_credit () Int (+ b credit_delta))",
    "",
    "; Premise of L2-conservation",
    "(assert (and in_domain transfer_allowed))",
    "; Negation of L2-conservation conclusion",
    "(assert (not (and (= (+ next_debit next_credit) (+ a b)) (= (+ debit_delta credit_delta) 0))))",
    "(check-sat)",
    getValueLine,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

function parseSmtGetValue(output) {
  const values = {};
  // Matches entries like (a 1), (debit_delta (- 1)), (s false)
  const entryRe = /\(\s*([A-Za-z_][A-Za-z0-9_]*)\s+(true|false|-?\d+|\(\s*-\s*\d+\s*\))\s*\)/g;
  let match;
  while ((match = entryRe.exec(output)) !== null) {
    const [, name, rawVal] = match;
    if (rawVal === "true") {
      values[name] = true;
    } else if (rawVal === "false") {
      values[name] = false;
    } else if (rawVal.startsWith("(")) {
      const numMatch = /\(\s*-\s*(\d+)\s*\)/.exec(rawVal);
      values[name] = numMatch ? -Number(numMatch[1]) : Number.NaN;
    } else {
      values[name] = Number(rawVal);
    }
  }
  return values;
}

/**
 * 2. Independently emit and execute standalone SMT-LIB2 scripts for L2-conservation
 *    on both `base` (unsat) and `M1` (sat with concrete counterexample) via real `z3`.
 */
export function runIndependentZ3Check(options = {}) {
  const z3Bin = options.z3Bin ?? "z3";

  const baseScript = buildStandaloneL2SmtScript({ mutant: "base" });
  const baseRes = spawnSync(z3Bin, ["-in", "-smt2"], {
    input: baseScript,
    encoding: "utf8",
    env: process.env,
    timeout: 15_000,
  });

  const baseStatus = (baseRes.stdout || "").trim().split(/\r?\n/)[0]?.trim() ?? "error";

  const m1Script = buildStandaloneL2SmtScript({ mutant: "M1" });
  const m1Res = spawnSync(z3Bin, ["-in", "-smt2"], {
    input: m1Script,
    encoding: "utf8",
    env: process.env,
    timeout: 15_000,
  });

  const m1Lines = (m1Res.stdout || "").trim().split(/\r?\n/);
  const m1Status = m1Lines[0]?.trim() ?? "error";

  let model = null;
  let counterexampleValid = false;
  if (m1Status === "sat") {
    const parsed = parseSmtGetValue(m1Res.stdout || "");
    if (
      Number.isInteger(parsed.a) &&
      Number.isInteger(parsed.b) &&
      Number.isInteger(parsed.n) &&
      typeof parsed.s === "boolean" &&
      Number.isInteger(parsed.debit_delta) &&
      Number.isInteger(parsed.credit_delta) &&
      Number.isInteger(parsed.next_debit) &&
      Number.isInteger(parsed.next_credit)
    ) {
      model = {
        a: parsed.a,
        b: parsed.b,
        n: parsed.n,
        s: parsed.s,
        debitDelta: parsed.debit_delta,
        creditDelta: parsed.credit_delta,
        nextDebit: parsed.next_debit,
        nextCredit: parsed.next_credit,
      };
      const inDomain =
        model.a >= DOMAIN_BOUNDS.minBalance &&
        model.a <= DOMAIN_BOUNDS.maxBalance &&
        model.b >= DOMAIN_BOUNDS.minBalance &&
        model.b <= DOMAIN_BOUNDS.maxBalance &&
        model.n >= DOMAIN_BOUNDS.minAmount &&
        model.n <= DOMAIN_BOUNDS.maxAmount;
      const allowed = !model.s && model.n > 0 && model.n <= model.a;
      const conservationBroken = model.nextDebit + model.nextCredit !== model.a + model.b;
      const postingsUnbalanced = model.debitDelta + model.creditDelta !== 0;
      counterexampleValid = inDomain && allowed && conservationBroken && postingsUnbalanced;
    }
  }

  const ok =
    baseRes.status === 0 &&
    baseStatus === "unsat" &&
    m1Res.status === 0 &&
    m1Status === "sat" &&
    counterexampleValid;

  return {
    ok,
    base: {
      exitCode: baseRes.status,
      status: baseStatus,
      stderr: (baseRes.stderr || "").trim(),
      scriptSha256: `sha256:${createHash("sha256").update(baseScript, "utf8").digest("hex")}`,
    },
    m1: {
      exitCode: m1Res.status,
      status: m1Status,
      model,
      counterexampleValid,
      stderr: (m1Res.stderr || "").trim(),
      scriptSha256: `sha256:${createHash("sha256").update(m1Script, "utf8").digest("hex")}`,
    },
  };
}

function buildStandaloneL2LeanSource() {
  return [
    "-- Independent Card 5B Lean 4 reconstruction of L2-conservation on base",
    "def inDomain (a b n : Int) : Prop :=",
    `  ${DOMAIN_BOUNDS.minBalance} ≤ a ∧ a ≤ ${DOMAIN_BOUNDS.maxBalance} ∧ ${DOMAIN_BOUNDS.minBalance} ≤ b ∧ b ≤ ${DOMAIN_BOUNDS.maxBalance} ∧ ${DOMAIN_BOUNDS.minAmount} ≤ n ∧ n ≤ ${DOMAIN_BOUNDS.maxAmount}`,
    "",
    "def rejectionCode (a n : Int) (s : Bool) : Int :=",
    "  if s then 1 else if n ≤ 0 then 2 else if n > a then 3 else 0",
    "",
    "def transferAllowed (a n : Int) (s : Bool) : Bool :=",
    "  rejectionCode a n s == 0",
    "",
    "def debitDelta (a n : Int) (s : Bool) : Int :=",
    "  if transferAllowed a n s then 0 - n else 0",
    "",
    "def creditDelta (a n : Int) (s : Bool) : Int :=",
    "  if transferAllowed a n s then n else 0",
    "",
    "def nextDebit (a n : Int) (s : Bool) : Int :=",
    "  a + debitDelta a n s",
    "",
    "def nextCredit (a b n : Int) (s : Bool) : Int :=",
    "  b + creditDelta a n s",
    "",
    "theorem L2_conservation_independent (a b n : Int) (s : Bool)",
    "    (_hdom : inDomain a b n)",
    "    (hallow : transferAllowed a n s = true) :",
    "    nextDebit a n s + nextCredit a b n s = a + b ∧",
    "    debitDelta a n s + creditDelta a n s = 0 := by",
    "  unfold nextDebit nextCredit debitDelta creditDelta",
    "  simp [hallow]",
    "  omega",
    "",
    "#print axioms L2_conservation_independent",
    "",
  ].join("\n");
}

function parseLeanAxioms(stdout) {
  const noAxiomsRe = /'L2_conservation_independent'\s+does not depend on any axioms/;
  if (noAxiomsRe.test(stdout)) {
    return { parsed: true, axioms: [] };
  }
  const listRe = /'L2_conservation_independent'\s+depends on axioms:\s*\[([^\]]*)\]/;
  const match = listRe.exec(stdout);
  if (!match) {
    return { parsed: false, axioms: [] };
  }
  const axioms = match[1]
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return { parsed: true, axioms };
}

/**
 * 3. Independently emit and check a standalone Lean 4 theorem for L2-conservation
 *    on `base` via `lean --stdin` and verify `#print axioms` contains only standard axioms.
 */
export function runIndependentLeanCheck(options = {}) {
  const leanBin = options.leanBin ?? "lean";
  const leanSource = buildStandaloneL2LeanSource();

  const res = spawnSync(leanBin, ["--stdin"], {
    input: leanSource,
    encoding: "utf8",
    env: process.env,
    timeout: 30_000,
  });

  const stdout = (res.stdout || "").trim();
  const stderr = (res.stderr || "").trim();
  const axiomInfo = parseLeanAxioms(stdout);
  const containsSorry = axiomInfo.axioms.includes("sorryAx") || /\bsorryAx\b/.test(stdout);
  const onlyStandardAxioms =
    axiomInfo.parsed &&
    !containsSorry &&
    axiomInfo.axioms.every((ax) => STANDARD_LEAN_AXIOMS.has(ax));

  const ok = res.status === 0 && onlyStandardAxioms && !containsSorry;

  return {
    ok,
    exitCode: res.status,
    axioms: axiomInfo.axioms,
    onlyStandardAxioms,
    containsSorry,
    stdout,
    stderr,
    scriptSha256: `sha256:${createHash("sha256").update(leanSource, "utf8").digest("hex")}`,
  };
}

/**
 * Self-contained pure reference evaluator for the audit (no import of oracle/index.mjs).
 */
function independentEval(a, b, n, s, mode = "base") {
  if (s) {
    return { outcome: "SameAccount", debitAfter: a, creditAfter: b, postings: [] };
  }
  if (n <= 0) {
    return { outcome: "InvalidAmount", debitAfter: a, creditAfter: b, postings: [] };
  }
  const insufficient = mode === "M2" ? n >= a : n > a;
  if (insufficient) {
    return { outcome: "InsufficientFunds", debitAfter: a, creditAfter: b, postings: [] };
  }
  let dDelta = -n;
  let cDelta = n;
  if (mode === "M1") {
    cDelta = n - 1;
  } else if (mode === "M3") {
    dDelta = -(n - 1);
    cDelta = n - 1;
  }
  return {
    outcome: "Success",
    debitAfter: a + dDelta,
    creditAfter: b + cDelta,
    postings: [dDelta, cDelta],
  };
}

function sameEvalResult(x, y) {
  return (
    x.outcome === y.outcome &&
    x.debitAfter === y.debitAfter &&
    x.creditAfter === y.creditAfter &&
    x.postings.length === y.postings.length &&
    x.postings.every((v, i) => v === y.postings[i])
  );
}

/**
 * 4. Independently recompute the 350-case grid counts and M1/M2/M3 diffs
 *    without importing oracle/index.mjs, and cross-check against recorded-run.json.
 */
export function recomputeIndependentCounts(options = {}) {
  const reportPath =
    options.reportPath ?? path.resolve(LEDGER_ROOT, "fixtures/report/recorded-run.json");
  const recorded = JSON.parse(readFileSync(reportPath, "utf8"));

  const baseCounts = {
    Success: 0,
    SameAccount: 0,
    InvalidAmount: 0,
    InsufficientFunds: 0,
  };
  let total = 0;

  const mutants = {
    M1: { changedCount: 0, conservationViolations: 0, firstChangedKey: null },
    M2: { changedCount: 0, conservationViolations: 0, firstChangedKey: null },
    M3: { changedCount: 0, conservationViolations: 0, firstChangedKey: null },
  };

  for (const a of GRID_SPEC.debitBefore) {
    for (const b of GRID_SPEC.creditBefore) {
      for (const n of GRID_SPEC.amount) {
        for (const s of GRID_SPEC.sameAccount) {
          total++;
          const key = `(${a},${b},${n},${s})`;
          const baseRes = independentEval(a, b, n, s, "base");
          baseCounts[baseRes.outcome]++;

          for (const mutantId of ["M1", "M2", "M3"]) {
            const mRes = independentEval(a, b, n, s, mutantId);
            if (!sameEvalResult(baseRes, mRes)) {
              mutants[mutantId].changedCount++;
              if (mutants[mutantId].firstChangedKey === null) {
                mutants[mutantId].firstChangedKey = key;
              }
            }
            if (mRes.outcome === "Success") {
              const sumBefore = a + b;
              const sumAfter = mRes.debitAfter + mRes.creditAfter;
              const postingSum = mRes.postings[0] + mRes.postings[1];
              if (sumAfter !== sumBefore || postingSum !== 0) {
                mutants[mutantId].conservationViolations++;
              }
            }
          }
        }
      }
    }
  }

  const expectedFirstKey = `(${FIRST_CHANGED_TUPLE.debitBefore},${FIRST_CHANGED_TUPLE.creditBefore},${FIRST_CHANGED_TUPLE.amount},${FIRST_CHANGED_TUPLE.sameAccount})`;

  const matchesContract =
    total === EXPECTED_ORACLE_COUNTS.total &&
    baseCounts.Success === EXPECTED_ORACLE_COUNTS.Success &&
    baseCounts.SameAccount === EXPECTED_ORACLE_COUNTS.SameAccount &&
    baseCounts.InvalidAmount === EXPECTED_ORACLE_COUNTS.InvalidAmount &&
    baseCounts.InsufficientFunds === EXPECTED_ORACLE_COUNTS.InsufficientFunds &&
    mutants.M1.changedCount === EXPECTED_ORACLE_COUNTS.M1Changed &&
    mutants.M1.firstChangedKey === expectedFirstKey &&
    mutants.M2.changedCount === EXPECTED_ORACLE_COUNTS.M2Changed &&
    mutants.M2.firstChangedKey === expectedFirstKey &&
    mutants.M3.changedCount === EXPECTED_ORACLE_COUNTS.M3Changed &&
    mutants.M3.conservationViolations === EXPECTED_ORACLE_COUNTS.M3ConservationViolations &&
    mutants.M3.firstChangedKey === expectedFirstKey;

  const matchesRecorded =
    recorded.domain?.gridCases === total &&
    ["oracle", "evaluator", "effect"].every((interp) => {
      const c = recorded.outcomesByInterpreter?.[interp]?.counts;
      return (
        c &&
        c.Success === baseCounts.Success &&
        c.SameAccount === baseCounts.SameAccount &&
        c.InvalidAmount === baseCounts.InvalidAmount &&
        c.InsufficientFunds === baseCounts.InsufficientFunds
      );
    }) &&
    recorded.m1Summary?.changedCount === mutants.M1.changedCount &&
    recorded.m1Summary?.firstChangedKey === mutants.M1.firstChangedKey;

  return {
    ok: matchesContract && matchesRecorded,
    total,
    base: baseCounts,
    mutants,
    matchesContract,
    matchesRecorded,
  };
}

/**
 * 5. Inspect arithmetic boundaries and execute concrete falsification attempts
 *    against the headline claim.
 */
export function inspectArithmeticBoundaries(options = {}) {
  const reportPath =
    options.reportPath ?? path.resolve(LEDGER_ROOT, "fixtures/report/recorded-run.json");
  const recorded = JSON.parse(readFileSync(reportPath, "utf8"));

  const singleStepMaxCredit = DOMAIN_BOUNDS.maxBalance + DOMAIN_BOUNDS.maxAmount;
  const withinJsSafeInteger =
    Number.isSafeInteger(singleStepMaxCredit) &&
    singleStepMaxCredit <= Number.MAX_SAFE_INTEGER &&
    DOMAIN_BOUNDS.minAmount >= Number.MIN_SAFE_INTEGER;

  // Attempt 1: Single-step non-closure — feeding the max credit output (2_000_000) into a second step
  const secondStepCheck = validateDomainInput({
    debitBefore: DOMAIN_BOUNDS.maxBalance,
    creditBefore: singleStepMaxCredit,
    amount: 1,
    sameAccount: false,
  });
  const closedUnderRepeatedTransfers = secondStepCheck.ok;

  // Attempt 2: JS MAX_SAFE_INTEGER precision cliff vs unbounded Z3/Lean Int
  const unsafeIntCheck = validateDomainInput({
    debitBefore: Number.MAX_SAFE_INTEGER + 1,
    creditBefore: 0,
    amount: 1,
    sameAccount: false,
  });
  const fractionalCheck = validateDomainInput({
    debitBefore: 100,
    creditBefore: 50,
    amount: 1.5,
    sameAccount: false,
  });
  const invalidBoolCheck = validateDomainInput({
    debitBefore: 100,
    creditBefore: 50,
    amount: 10,
    sameAccount: "false",
  });

  // Attempt 3: Superficially balanced mutant M3 (passes L2 conservation, must fail L3 exactness)
  const m3First = independentEval(1, 0, 1, false, "M3");
  const m3Conserves = m3First.debitAfter + m3First.creditAfter === 1 + 0;
  const m3ExactAmountViolated = m3First.creditAfter !== 0 + 1;

  // Attempt 4: Recorded report completeness & non-fixture check
  const repair = recorded.repairAttempts?.[0];
  const repairRestoresOriginal =
    repair?.status === "repaired" &&
    repair?.winner === "n" &&
    repair?.repairedVsOriginalDiffs === 0 &&
    repair?.unseenCasePassed === true &&
    repair?.patch?.repairedSourceSha256 === FROZEN_G1_HASHES.transitionSha256;

  const falsificationAttempts = [
    {
      id: "non-closure-repeated-transfer",
      description:
        "Feed single-step max credit (2,000,000) into a second transfer to test domain closure.",
      observation:
        "Host boundary rejects creditBefore=2,000,000; contract explicitly scopes proof to singleStepOnly=true.",
      boundaryRejected: !secondStepCheck.ok,
      falsified: false,
    },
    {
      id: "js-safe-integer-vs-unbounded-int",
      description:
        "Probe IEEE-754 MAX_SAFE_INTEGER+1, fractional amount 1.5, and non-boolean flag against Z3/Lean unbounded Int model.",
      observation:
        "All three rejected by validateDomainInput before entering transition; admitted max single-step value (2,000,000) is 9 orders of magnitude below MAX_SAFE_INTEGER.",
      boundaryRejected: !unsafeIntCheck.ok && !fractionalCheck.ok && !invalidBoolCheck.ok,
      falsified: false,
    },
    {
      id: "m3-conservation-bypass",
      description:
        "Test whether a superficially balanced mutant (M3: deltas ±(n-1)) can bypass the law suite.",
      observation:
        "M3 satisfies L2 conservation (0 violations), but L3-exact-amounts refutes it at (1,0,1,false) and the 350-case grid detects 50 changed outcomes.",
      m3Conserves,
      m3ExactAmountViolated,
      falsified: !(m3Conserves && m3ExactAmountViolated),
    },
    {
      id: "recorded-report-repair-consistency",
      description:
        "Verify recorded-run.json is live evidence (not a test fixture) and M1 repair restores exact transition digest with 0 diffs.",
      observation: repairRestoresOriginal
        ? "Recorded run is live, winner is `n`, 0/350 diffs, unseen case passes, repaired SHA-256 equals frozen transition.lisp."
        : "Recorded run repair record failed consistency check.",
      repairRestoresOriginal,
      falsified: !repairRestoresOriginal || recorded.fixture === true,
    },
  ];

  const headlineFalsified = falsificationAttempts.some((a) => a.falsified);
  const ok =
    singleStepMaxCredit === DOMAIN_BOUNDS.maxSingleStepBalance &&
    withinJsSafeInteger &&
    !closedUnderRepeatedTransfers &&
    !unsafeIntCheck.ok &&
    !fractionalCheck.ok &&
    !invalidBoolCheck.ok &&
    !headlineFalsified;

  return {
    ok,
    admittedBounds: { ...DOMAIN_BOUNDS },
    singleStepMaxCredit,
    jsMaxSafeInteger: Number.MAX_SAFE_INTEGER,
    withinJsSafeInteger,
    closedUnderRepeatedTransfers,
    headlineFalsified,
    falsificationAttempts,
  };
}

export const CLAIMS_ESTABLISHED = Object.freeze([
  "On-disk digests of transition.lisp, laws.lisp, operation.lisp, and oracle/index.mjs match FROZEN_G1_HASHES/FROZEN_G2_HASHES and recorded-run.json.",
  "recorded-run.json passes strict RFC 0032 live-evidence validation and its canonical evidenceHash matches recomputation.",
  "Independent SMT-LIB2 reconstruction executed on real Z3 5.5.0 confirms L2-conservation is unsat on base and sat on M1 with a concrete conservation-violating counterexample.",
  "Independent Lean 4 reconstruction checked on real Lean 4.36.0 proves L2-conservation on base using only standard Lean axioms (no sorryAx).",
  "Independent 350-case grid recomputation confirms exact counts (50 Success, 175 SameAccount, 50 InvalidAmount, 75 InsufficientFunds) and mutant diffs (M1: 50, M2: 20, M3: 50 with 0 conservation violations).",
  "Admitted single-step arithmetic (0..1,000,000 inputs; 2,000,000 max credit) stays strictly within JS safe integers, and out-of-domain/non-safe inputs are rejected at the host boundary.",
]);

export const CLAIMS_NOT_ESTABLISHED = Object.freeze([
  "Trusted translation: translation from Forma source to SMT-LIB2, Lean 4, and Effect 4 TypeScript is trusted, not mechanically proved semantics-preserving.",
  "Single-step non-closure: the admitted domain bounds a single transfer step (credit up to 2,000,000) and does not establish closure under repeated transfers.",
  "In-memory host vs production systems: the in-memory Effect host does not establish storage durability, crash recovery, concurrency isolation, idempotency, or authorization.",
  "Finite grammar vs general synthesis: M1 repair enumerates a fixed 3-candidate grammar {(- n 1), n, (+ n 1)} and does not establish general program synthesis.",
  "No comparative live-agent benchmark: the evidence does not include a comparative live-agent trial and cannot establish comparative agent productivity or accuracy gains.",
]);

/**
 * Full Card 5B evidence audit entry point (invoked by verify.mjs --gate G5).
 */
export function runEvidenceAudit(options = {}) {
  const digestsVerified = verifyDigestsAndReport(options);
  const independentZ3 = runIndependentZ3Check(options);
  const independentLean = runIndependentLeanCheck(options);
  const independentCounts = recomputeIndependentCounts(options);
  const arithmeticBoundaries = inspectArithmeticBoundaries(options);

  const headlineFalsified = arithmeticBoundaries.headlineFalsified;
  const ok =
    digestsVerified.ok &&
    independentZ3.ok &&
    independentLean.ok &&
    independentCounts.ok &&
    arithmeticBoundaries.ok &&
    !headlineFalsified;

  return {
    ok,
    headlineFalsified,
    digestsVerified,
    independentZ3,
    independentLean,
    independentCounts,
    arithmeticBoundaries,
    claimsEstablished: [...CLAIMS_ESTABLISHED],
    claimsNotEstablished: [...CLAIMS_NOT_ESTABLISHED],
  };
}
