#!/usr/bin/env node
/**
 * Executable regression checker for Card 1C (PR #243 sampling gap and never-reached premise).
 *
 * Can be imported by examples/verified-ledger/verify.mjs (--gate G1) via `runSamplingGapCheck()`
 * or invoked directly:
 *   node examples/verified-ledger/fixtures/search/check-sampling-gap.mjs [--json]
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const { analyzeCoverage, elaborateSymbolicProgram, synthesizeDecision } = await loadPublicForma(
  "@forma-language/forma/verification",
  "../../../../packages/forma/dist/verification.mjs",
);

const FIXTURE_DIR = new URL("./", import.meta.url);
const FORBIDDEN_VERIFICATION_KEYS = [
  "verified",
  "proven",
  "proved",
  "proof",
  "evidence",
  "certificate",
  "sound",
];

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readFixtureText(filename) {
  return readFileSync(new URL(filename, FIXTURE_DIR), "utf8");
}

function readFixtureJson(filename) {
  return JSON.parse(readFixtureText(filename));
}

/**
 * Evaluate a concrete candidate program on an explicit sample grid using Forma's evaluator.
 * This pins the exact evaluation against a fixed grid even if the default sampler later changes.
 */
export async function evaluateCandidateOnGrid(candidateSource, grid) {
  const elaborated = elaborateSymbolicProgram(candidateSource);
  assert.equal(elaborated.ok, true, `Elaboration failed: ${elaborated.diagnostics[0]?.message ?? "unknown"}`);
  assert.equal(elaborated.moduleExprs.length, 1, "Expected a single definition form.");
  const definition = elaborated.moduleExprs[0];
  const entry = definition.items[1].name;
  const params = definition.items[2].items.map((p) => p.name);
  const laws = elaborated.obligations;
  const slice = (expr) => candidateSource.slice(expr.loc.start, expr.loc.end);

  const rows = grid
    .map((input) => {
      const args = params.map((p) => String(input[p])).join(" ");
      const clauses = laws.map((law) => {
        const bindings = law.vars.map((v) => `${v.name} ${String(input[v.name])}`).join(" ");
        const when = law.rawWhen ? slice(law.rawWhen) : "true";
        const holds = slice(law.rawHolds);
        return `(let [${bindings}] (if ${when} ${holds} nil))`;
      });
      return `[(${entry} ${args}) ${clauses.join(" ")}]`;
    })
    .join("\n");

  const program = `(define implies [a b] (or (not a) b))\n${slice(definition)}\n[${rows}]`;
  const run = await evaluate({ source: program, stepLimit: 100_000 });
  assert.deepEqual(run.diagnostics, [], "Pinned-grid evaluation must produce no diagnostics.");
  assert.ok(Array.isArray(run.value) && run.value.length === grid.length, "Expected one row per grid input.");

  const counts = laws.map((law) => ({ name: law.name, applicable: 0 }));
  const decisions = run.value.map((row, index) => {
    assert.equal(typeof row[0], "boolean", "Decision must evaluate to Bool.");
    counts.forEach((current, i) => {
      const value = row[i + 1];
      if (value === null) return;
      assert.equal(typeof value, "boolean", "Law must evaluate to Bool.");
      const violation =
        !value && !current.violation
          ? Object.fromEntries(laws[i].vars.map((v) => [v.name, grid[index][v.name]]))
          : current.violation;
      counts[i] = {
        name: current.name,
        applicable: current.applicable + 1,
        ...(violation ? { violation } : {}),
      };
    });
    return row[0];
  });

  return { samples: grid.length, decisions, laws: counts };
}

/**
 * Evaluate a single law's :when, decision value, and :holds at one concrete input using Forma.
 */
export async function evaluateLawAtInput(candidateSource, lawName, input) {
  const elaborated = elaborateSymbolicProgram(candidateSource);
  assert.equal(elaborated.ok, true, "Candidate elaboration must succeed.");
  const definition = elaborated.moduleExprs[0];
  const entry = definition.items[1].name;
  const params = definition.items[2].items.map((p) => p.name);
  const law = elaborated.obligations.find((o) => o.name === lawName);
  assert.ok(law, `Law "${lawName}" not found.`);
  const slice = (expr) => candidateSource.slice(expr.loc.start, expr.loc.end);

  const bindings = law.vars.map((v) => `${v.name} ${String(input[v.name])}`).join(" ");
  const args = params.map((p) => String(input[p])).join(" ");
  const whenExpr = law.rawWhen ? slice(law.rawWhen) : "true";
  const holdsExpr = slice(law.rawHolds);
  const program =
    `(define implies [a b] (or (not a) b))\n` +
    `${slice(definition)}\n` +
    `(let [${bindings}] [${whenExpr} (${entry} ${args}) ${holdsExpr}])`;

  const run = await evaluate({ source: program, stepLimit: 100_000 });
  assert.deepEqual(run.diagnostics, [], "Counterexample replay must produce no diagnostics.");
  assert.ok(Array.isArray(run.value) && run.value.length === 3, "Expected [when, decision, holds] triple.");
  return {
    whenValue: run.value[0],
    decisionValue: run.value[1],
    holdsValue: run.value[2],
  };
}

export async function runSamplingGapCheck() {
  const gapSource = readFixtureText("sampling-gap.lisp");
  const gapFixture = readFixtureJson("sampling-gap.fixture.json");
  const neverSource = readFixtureText("never-reached.lisp");
  const neverFixture = readFixtureJson("never-reached.fixture.json");

  // 1. Live synthesizeDecision on the #243 case with threshold [5]
  const liveRun = await synthesizeDecision(gapSource, gapFixture.thresholds);

  // Verify old public result enum/shape and absence of verification claims
  const searchKeys = Object.keys(liveRun).sort();
  assert.deepEqual(searchKeys, ["candidates", "samples", "status"]);
  assert.ok(
    gapFixture.publicResultContract.allowedSearchStatuses.includes(liveRun.status),
    `Unexpected search status: ${liveRun.status}`,
  );
  for (const key of FORBIDDEN_VERIFICATION_KEYS) {
    assert.equal(key in liveRun, false, `Search result must not contain verification key "${key}".`);
  }

  assert.equal(liveRun.samples, gapFixture.expectedOnPinnedGrid.samples);
  assert.equal(liveRun.status, gapFixture.expectedOnPinnedGrid.status);
  assert.equal(liveRun.candidates.length, gapFixture.expectedOnPinnedGrid.candidates.length);

  for (let i = 0; i < gapFixture.expectedOnPinnedGrid.candidates.length; i++) {
    const actual = liveRun.candidates[i];
    const expected = gapFixture.expectedOnPinnedGrid.candidates[i];
    assert.deepEqual(Object.keys(actual).sort(), ["expression", "laws", "source", "status"]);
    assert.ok(
      gapFixture.publicResultContract.allowedCandidateStatuses.includes(actual.status),
      `Unexpected candidate status: ${actual.status}`,
    );
    assert.equal(actual.expression, expected.expression);
    assert.equal(actual.status, expected.status);
    assert.deepEqual(actual.laws, expected.laws);
  }

  const survivors = liveRun.candidates.filter((c) => c.status === "survived");
  assert.equal(survivors.length, 1);
  assert.equal(survivors[0].expression, gapFixture.expectedOnPinnedGrid.survivor);

  // 2. Explicit pinned 11-row grid evaluation (survives future default-sampler changes)
  const pinnedResults = [];
  for (const candidate of liveRun.candidates) {
    const evalOnPinned = await evaluateCandidateOnGrid(candidate.source, gapFixture.pinnedSampleGrid);
    const expected = gapFixture.expectedOnPinnedGrid.candidates.find(
      (c) => c.expression === candidate.expression,
    );
    assert.equal(evalOnPinned.samples, gapFixture.expectedOnPinnedGrid.samples);
    assert.deepEqual(evalOnPinned.laws, expected.laws);
    pinnedResults.push({
      expression: candidate.expression,
      samples: evalOnPinned.samples,
      laws: evalOnPinned.laws,
    });
  }

  // 3. Counterexample replay at x = 100 on the sole sampled survivor (> x 5)
  const cx = gapFixture.counterexample;
  const replay = await evaluateLawAtInput(survivors[0].source, cx.law, cx.input);
  assert.equal(replay.whenValue, cx.whenValue);
  assert.equal(replay.decisionValue, cx.decisionValue);
  assert.equal(replay.holdsValue, cx.holdsValue);

  // 4. Adding x = 100 to the pinned 11-row grid leaves 0 survivors in the [5] grammar
  const augmentedGrid = [...gapFixture.pinnedSampleGrid, cx.input];
  let augmentedSurvivors = 0;
  for (const candidate of liveRun.candidates) {
    const evalOnAugmented = await evaluateCandidateOnGrid(candidate.source, augmentedGrid);
    if (!evalOnAugmented.laws.some((l) => l.violation)) {
      augmentedSurvivors++;
    }
  }
  assert.equal(augmentedSurvivors, 0, "No candidate in threshold [5] grammar should survive once x = 100 is added.");

  // 5. Never-reached premise case (0 applicable rows on synthesis and coverage)
  const neverRun = await synthesizeDecision(neverSource, neverFixture.thresholds);
  assert.equal(neverRun.samples, neverFixture.expectedOnPinnedGrid.samples);
  assert.equal(neverRun.status, neverFixture.expectedOnPinnedGrid.status);
  for (let i = 0; i < neverFixture.expectedOnPinnedGrid.candidates.length; i++) {
    const actual = neverRun.candidates[i];
    const expected = neverFixture.expectedOnPinnedGrid.candidates[i];
    assert.equal(actual.expression, expected.expression);
    assert.equal(actual.status, expected.status);
    assert.deepEqual(actual.laws, expected.laws);
    const unreachableLaw = actual.laws.find((l) => l.name === neverFixture.neverReachedLaw);
    assert.ok(unreachableLaw);
    assert.equal(unreachableLaw.applicable, neverFixture.expectedApplicable);
    assert.equal(unreachableLaw.violation, undefined);
  }

  const neverSurvivor = neverRun.candidates.find((c) => c.status === "survived");
  assert.ok(neverSurvivor);
  const neverCoverage = await analyzeCoverage(neverSurvivor.source, { thresholds: neverFixture.thresholds });
  const coverageUnreachable = neverCoverage.laws.find((l) => l.name === neverFixture.neverReachedLaw);
  assert.ok(coverageUnreachable);
  assert.equal(coverageUnreachable.applicable, neverFixture.expectedApplicable);
  assert.equal(coverageUnreachable.violation, undefined);

  return {
    ok: true,
    fixtureId: gapFixture.id,
    samplingGap: {
      samples: liveRun.samples,
      status: liveRun.status,
      survivor: survivors[0].expression,
      smallApplicable: survivors[0].laws[0].applicable,
      specialApplicable: survivors[0].laws[1].applicable,
      counterexample: {
        input: cx.input,
        law: cx.law,
        ...replay,
      },
      survivorsAfterCounterexample: augmentedSurvivors,
    },
    neverReached: {
      samples: neverRun.samples,
      status: neverRun.status,
      law: neverFixture.neverReachedLaw,
      applicable: neverFixture.expectedApplicable,
      coverageApplicable: coverageUnreachable.applicable,
    },
    digests: {
      "sampling-gap.lisp": sha256Text(gapSource),
      "sampling-gap.fixture.json": sha256Text(readFixtureText("sampling-gap.fixture.json")),
      "never-reached.lisp": sha256Text(neverSource),
      "never-reached.fixture.json": sha256Text(readFixtureText("never-reached.fixture.json")),
    },
  };
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const json = process.argv.includes("--json");
  runSamplingGapCheck()
    .then((summary) => {
      if (json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log("Sampling gap control (1C) PASSED");
        console.log(
          `  PR #243 case: ${summary.samplingGap.samples} rows, small=${summary.samplingGap.smallApplicable}, special=${summary.samplingGap.specialApplicable}, survivor=${summary.samplingGap.survivor}, status=${summary.samplingGap.status}`,
        );
        console.log(
          `  Counterexample x=100: when=${summary.samplingGap.counterexample.whenValue}, decision=${summary.samplingGap.counterexample.decisionValue}, holds=${summary.samplingGap.counterexample.holdsValue}, survivorsAfter=${summary.samplingGap.survivorsAfterCounterexample}`,
        );
        console.log(
          `  Never-reached premise: ${summary.neverReached.samples} rows, ${summary.neverReached.law} applicable=${summary.neverReached.applicable} (coverage=${summary.neverReached.coverageApplicable})`,
        );
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
