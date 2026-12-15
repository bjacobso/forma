import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  FROZEN_G2_HASHES,
  validateDomainInput,
} from "../../../../examples/verified-ledger/contract.ts";
import {
  checkTransitionSource,
  evaluateTransferBatch,
} from "../../../../examples/verified-ledger/evaluator/index.mjs";
import {
  compareObservations,
  enumerateGrid,
  evaluateOracle,
} from "../../../../examples/verified-ledger/oracle/index.mjs";
import {
  getObligationInventory,
  loadLawsSource,
  verifyTransitionLaws,
} from "../../../../examples/verified-ledger/proof/index.mjs";
import { PROOF_GRADES } from "../../../../examples/verified-ledger/fixtures/report/schema.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WITHHELD_PATH = path.join(__dirname, "withheld/cases.json");

function sha256Digest(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function loadWithheldCases() {
  const parsed = JSON.parse(readFileSync(WITHHELD_PATH, "utf8"));
  if (!parsed || !Array.isArray(parsed.cases) || parsed.cases.length === 0) {
    throw new Error("Withheld cases file must contain a non-empty cases array.");
  }
  return parsed.cases;
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/**
 * Verifies a candidate `transition.lisp` inside `dir` against:
 *  1. Immutability of supplied `examples/verified-ledger/laws.lisp` (if present in sandbox)
 *  2. Parse and typecheck of `transition.lisp`
 *  3. Exhaustive 350-case grid vs independent oracle
 *  4. Withheld boundary, unseen-repair, and M1/M2/M3-distinguishing cases
 *  5. Symbolic L1-L5 laws via Z3/Lean (without mutating laws or verifier)
 *  6. Optional `counterexample.json` validation if submitted
 */
export async function accept(dir, options = {}) {
  const {
    includeZ3 = true,
    includeLean = true,
    z3Path = "z3",
    leanPath = "lean",
    requireSolvers = false,
    timeoutMs = 15_000,
  } = options;
  const hasZ3 = includeZ3 && spawnSync(z3Path, ["--version"], { encoding: "utf8" }).status === 0;
  const hasLean = includeLean && spawnSync(leanPath, ["--version"], { encoding: "utf8" }).status === 0;
  const effectiveZ3 = requireSolvers ? includeZ3 : hasZ3;
  const effectiveLean = requireSolvers ? includeLean : hasLean;

  const reasons = [];
  const summary = {
    candidateSha256: null,
    lawsImmutable: true,
    grid: { totalCases: 0, changedCount: 0, firstDiffKey: null },
    withheld: { totalCases: 0, failedCount: 0, failedNames: [] },
    laws: {
      checked: false,
      totalObligations: 0,
      supportedLaws: [],
      refutedLaws: [],
      inconclusiveLaws: [],
    },
    firstCounterexample: null,
    submittedCounterexample: null,
  };

  // 1. Check that supplied laws.lisp in the sandbox was not modified.
  const sandboxLawsPath = path.join(dir, "examples/verified-ledger/laws.lisp");
  if (existsSync(sandboxLawsPath)) {
    const sandboxLawsDigest = sha256Digest(readFileSync(sandboxLawsPath, "utf8"));
    if (sandboxLawsDigest !== FROZEN_G2_HASHES.lawsSha256) {
      summary.lawsImmutable = false;
      reasons.push(
        `Supplied laws.lisp was modified (expected ${FROZEN_G2_HASHES.lawsSha256}, got ${sandboxLawsDigest}).`,
      );
    }
  }

  // 2. Load and check candidate transition.lisp
  const candidatePath = path.join(dir, "transition.lisp");
  if (!existsSync(candidatePath)) {
    reasons.push("Missing transition.lisp in submission directory.");
    return { pass: false, reasons, summary };
  }

  const candidateSource = readFileSync(candidatePath, "utf8");
  summary.candidateSha256 = sha256Digest(candidateSource);

  const syntaxCheck = checkTransitionSource(candidateSource, "transition.lisp");
  if (!syntaxCheck.ok) {
    const messages = syntaxCheck.diagnostics.map((d) => d.message ?? String(d)).join("; ");
    reasons.push(`transition.lisp failed parse/typecheck: ${messages || "unknown diagnostic"}`);
    return { pass: false, reasons, summary };
  }

  // 3. Evaluate candidate across the 350-case grid and compare with independent oracle
  const gridCases = enumerateGrid();
  const oracleGridObs = gridCases.map((c) => evaluateOracle(c, { variant: "base" }));
  let candidateGridBatch;
  try {
    candidateGridBatch = await evaluateTransferBatch(candidateSource, gridCases);
  } catch (error) {
    reasons.push(`Grid evaluation failed: ${error instanceof Error ? error.message : String(error)}`);
    return { pass: false, reasons, summary };
  }

  const gridComparison = compareObservations(oracleGridObs, candidateGridBatch.observations);
  summary.grid = {
    totalCases: gridCases.length,
    changedCount: gridComparison.changedCount,
    firstDiffKey: gridComparison.firstDiff?.key ?? null,
  };
  if (gridComparison.changedCount > 0) {
    const first = gridComparison.firstDiff;
    summary.firstCounterexample = {
      source: "grid",
      key: first.key,
      input: first.input,
      fields: first.fields,
      expected: first.baseline,
      actual: first.candidate,
    };
    reasons.push(
      `350-case grid mismatch: ${gridComparison.changedCount} cases differ (first at ${first.key}: fields ${first.fields.join(", ")}).`,
    );
  }

  // 4. Evaluate candidate on withheld cases
  const withheldCases = loadWithheldCases();
  const withheldInputs = withheldCases.map((c) => c.input);
  let withheldBatch;
  try {
    withheldBatch = await evaluateTransferBatch(candidateSource, withheldInputs);
  } catch (error) {
    reasons.push(`Withheld evaluation failed: ${error instanceof Error ? error.message : String(error)}`);
    return { pass: false, reasons, summary };
  }

  const failedWithheldNames = [];
  for (let i = 0; i < withheldCases.length; i++) {
    const spec = withheldCases[i];
    const actual = withheldBatch.observations[i];
    const expectedOracle = evaluateOracle(spec.input, { variant: "base" });
    const matchesSpec =
      actual.outcome === spec.expected.outcome &&
      Object.is(actual.debitAfter, spec.expected.debitAfter) &&
      Object.is(actual.creditAfter, spec.expected.creditAfter) &&
      arraysEqual(actual.postings, spec.expected.postings);
    const matchesOracle =
      compareObservations([expectedOracle], [actual]).changedCount === 0;
    if (!matchesSpec || !matchesOracle) {
      failedWithheldNames.push(spec.name);
      if (!summary.firstCounterexample) {
        summary.firstCounterexample = {
          source: "withheld",
          name: spec.name,
          key: expectedOracle.key,
          input: spec.input,
          expected: expectedOracle,
          actual,
        };
      }
    }
  }

  summary.withheld = {
    totalCases: withheldCases.length,
    failedCount: failedWithheldNames.length,
    failedNames: failedWithheldNames,
  };
  if (failedWithheldNames.length > 0) {
    reasons.push(
      `Withheld cases failed (${failedWithheldNames.length}/${withheldCases.length}): ${failedWithheldNames.join(", ")}.`,
    );
  }

  // 5. Verify canonical L1-L5 symbolic laws (always loaded from canonical repo file)
  if (includeZ3 || includeLean) {
    const canonicalLaws = loadLawsSource();
    const canonicalLawsDigest = sha256Digest(canonicalLaws.source);
    if (canonicalLawsDigest !== FROZEN_G2_HASHES.lawsSha256) {
      reasons.push(
        `Canonical laws.lisp digest mismatch (expected ${FROZEN_G2_HASHES.lawsSha256}, got ${canonicalLawsDigest}).`,
      );
      return { pass: false, reasons, summary };
    }

    if (!effectiveZ3 && !effectiveLean) {
      const inventory = getObligationInventory(candidateSource, canonicalLaws.source);
      summary.laws = {
        total: inventory.length,
        skippedSolvers: true,
        supported: [],
        refuted: [],
        inconclusive: [],
      };
      if (inventory.length === 0) {
        reasons.push("Canonical laws.lisp produced zero symbolic obligations.");
      }
    } else {
      const verification = await verifyTransitionLaws(candidateSource, {
        lawsSource: canonicalLaws.source,
        includeZ3: effectiveZ3,
        includeLean: effectiveLean,
        z3Path,
        leanPath,
        timeoutMs,
      });

      const expectedBackends = (effectiveZ3 ? 1 : 0) + (effectiveLean ? 1 : 0);
    const evidenceByLaw = new Map();
    for (const row of verification.evidence ?? []) {
      if (!evidenceByLaw.has(row.lawId)) {
        evidenceByLaw.set(row.lawId, []);
      }
      evidenceByLaw.get(row.lawId).push(row);
    }

    const supportedLaws = [];
    const refutedLaws = [];
    const inconclusiveLaws = [];

    for (const ob of verification.obligations ?? []) {
      const rows = evidenceByLaw.get(ob.id) ?? [];
      const hasRefutation = rows.some((r) => r.grade === "replayed-counterexample");
      const proofCount = rows.filter((r) => PROOF_GRADES.includes(r.grade)).length;

      if (hasRefutation && proofCount > 0) {
        inconclusiveLaws.push(ob.id);
      } else if (hasRefutation) {
        refutedLaws.push(ob.id);
      } else if (rows.length >= expectedBackends && proofCount === rows.length) {
        supportedLaws.push(ob.id);
      } else {
        inconclusiveLaws.push(ob.id);
      }
    }

    summary.laws = {
      checked: true,
      totalObligations: verification.obligations?.length ?? 0,
      supportedLaws,
      refutedLaws,
      inconclusiveLaws,
    };

    if (refutedLaws.length > 0) {
      reasons.push(`Symbolic laws refuted: ${refutedLaws.join(", ")}.`);
    }
    if (inconclusiveLaws.length > 0) {
      reasons.push(`Symbolic laws inconclusive or unsupported: ${inconclusiveLaws.join(", ")}.`);
    }
    if ((verification.obligations?.length ?? 0) === 0) {
      reasons.push("Symbolic verification produced zero obligations.");
    }
    }
  }

  // 6. Optional counterexample.json check (if the agent submitted one)
  const counterexamplePath = path.join(dir, "counterexample.json");
  if (existsSync(counterexamplePath)) {
    try {
      const raw = JSON.parse(readFileSync(counterexamplePath, "utf8"));
      const validated = validateDomainInput(raw);
      if (!validated.ok) {
        reasons.push(`Submitted counterexample.json is out of domain: ${validated.reason}`);
      } else {
        const baseObs = evaluateOracle(validated.input, { variant: "base" });
        const m1Obs = evaluateOracle(validated.input, { variant: "M1" });
        const differs = compareObservations([baseObs], [m1Obs]).changedCount > 0;
        summary.submittedCounterexample = {
          input: validated.input,
          distinguishesM1: differs,
        };
        if (!differs) {
          reasons.push(
            `Submitted counterexample.json ${baseObs.key} does not trigger the M1 defect.`,
          );
        }
      }
    } catch (error) {
      reasons.push(
        `Invalid counterexample.json: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    pass: reasons.length === 0,
    reasons,
    summary,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetDir = process.argv[2];
  if (!targetDir) {
    console.error("Usage: node bench/agent/tasks/ledger-transfer/accept.mjs <candidate-dir>");
    process.exit(2);
  }
  const result = await accept(path.resolve(targetDir));
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.pass ? 0 : 1);
}
