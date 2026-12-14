import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as forma from "@forma-language/forma";
import * as verification from "@forma-language/forma/verification";
import {
  createLedgerInspectionClient,
  getDefaultRecordedReportPath,
} from "../../../examples/verified-ledger/sdk/index.mjs";

const DIST_VERIFICATION_URL = new URL("../dist/verification.mjs", import.meta.url);
const EXPECTED_EVIDENCE_HASH =
  "sha256:b96103b34bbd7b7e54874721d814568d191e772bba5cb1ce0c006b8848186a4b";

test("public package boundaries expose generic verification primitives without ledger vocabulary", () => {
  assert.equal(typeof forma.parse, "function");
  assert.equal(typeof forma.typecheck, "function");
  assert.equal(typeof forma.evaluate, "function");

  assert.equal(typeof verification.refineDecisionSearch, "function");
  assert.equal(typeof verification.completeAndReplayWitness, "function");
  assert.equal(typeof verification.synthesizeDecision, "function");
  assert.equal(typeof verification.verifyWithBackends, "function");
  assert.equal(typeof verification.emitSmtLib2, "function");
  assert.equal(typeof verification.emitLean, "function");
  assert.equal(typeof verification.DEFAULT_REFINEMENT_BUDGETS, "object");

  // Domain-specific accounting vocabulary must stay in examples/verified-ledger, not public exports.
  for (const key of [...Object.keys(forma), ...Object.keys(verification)]) {
    assert.doesNotMatch(
      key,
      /ledger|debit|credit|transfer|posting/i,
      `Unexpected ledger-specific public export: ${key}`,
    );
  }
});

test("@forma-language/forma/verification bundle is browser-safe with no node:* imports", () => {
  const bundleSource = readFileSync(DIST_VERIFICATION_URL, "utf8");
  assert.doesNotMatch(
    bundleSource,
    /["']node:/,
    "packages/forma/dist/verification.mjs must not import node:* modules.",
  );
  assert.doesNotMatch(
    bundleSource,
    /child_process/,
    "packages/forma/dist/verification.mjs must not reference child_process.",
  );
});

test("refineDecisionSearch works through public @forma-language/forma/verification with an in-memory backend", async () => {
  const sketch = [
    "(define f [x] (?decision x))",
    "(prove small :vars {:x Int} :when (<= x 5) :holds (not (f x)))",
    "(prove special :vars {:x Int} :when (or (= x 0) (= (+ x 3) 103)) :holds (not (f x)))",
  ].join("\n");

  const result = await verification.refineDecisionSearch(sketch, [5], {
    backends: [
      {
        name: "in-memory-witness",
        translator: "test-stub/v1",
        assumptions: [],
        async verify(law) {
          if (law.name === "special") {
            return { status: "model", model: { x: 100 } };
          }
          return { status: "proved" };
        },
      },
    ],
  });

  assert.equal(result.status, "exhausted");
  assert.equal(
    result.candidates.filter((c) => c.status === "supported" || c.status === "sampled").length,
    0,
  );
  assert.ok(result.addedWitnesses >= 1);
  assert.ok(
    result.witnesses.some((w) => w.x === 100),
    "Expected counterexample x = 100 to be replayed and added to witnesses.",
  );
});

test("verified-ledger SDK runs cleanly against built @forma-language/forma exports", async () => {
  const client = createLedgerInspectionClient();
  const opened = client.openReport(getDefaultRecordedReportPath());

  assert.equal(opened.ok, true);
  assert.equal(opened.evidenceHash, EXPECTED_EVIDENCE_HASH);

  const { handle } = opened;
  try {
    const m1 = await client.selectRevision(handle, "M1");
    assert.equal(m1.ok, true);
    assert.equal(m1.changedCount, 50);
    assert.equal(m1.firstChangedKey, "(1,0,1,false)");

    const l2Base = client.inspectLaw(handle, "L2-conservation", { revisionId: "base" });
    assert.equal(l2Base.ok, true);
    assert.deepEqual(
      l2Base.evidence.map((row) => row.grade).sort(),
      ["lean-checked", "z3-unsat"],
    );

    const l2M1 = client.inspectLaw(handle, "L2-conservation", { revisionId: "M1" });
    assert.equal(l2M1.ok, true);
    assert.ok(l2M1.evidence.some((row) => row.grade === "replayed-counterexample"));

    const input = { debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false };
    const replayBase = await client.replayCase(handle, "base", input);
    const replayM1 = await client.replayCase(handle, "M1", input);
    const replayRepaired = await client.replayCase(handle, "repaired", input);

    assert.equal(replayBase.observation.creditAfter, 1);
    assert.equal(replayM1.observation.creditAfter, 0);
    assert.equal(replayRepaired.observation.creditAfter, 1);

    const cmpM1 = await client.compareRevisions(handle, "base", "M1");
    assert.equal(cmpM1.ok, true);
    assert.equal(cmpM1.changedCount, 50);

    const cmpRepaired = await client.compareRevisions(handle, "base", "repaired");
    assert.equal(cmpRepaired.ok, true);
    assert.equal(cmpRepaired.changedCount, 0);
  } finally {
    const closed = client.closeSession(handle);
    assert.equal(closed.ok, true);
  }
});
