import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";

/**
 * Resolve `@forma-language/forma` in-repo only when not already installed in
 * `node_modules` (e.g. when running `node --test examples/semantic-repl/verify.mjs`
 * from the monorepo root). Resolves strictly through `packages/forma/package.json`'s
 * public `exports` map to built `dist/*.mjs` artifacts—never source files.
 */
function ensureBuiltFormaPackageResolvable() {
  try {
    import.meta.resolve("@forma-language/forma");
    return;
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") {
      throw error;
    }
  }

  const pkgJsonUrl = new URL("../../packages/forma/package.json", import.meta.url);
  if (!existsSync(pkgJsonUrl)) {
    throw new Error(
      "Could not resolve @forma-language/forma from node_modules or ../../packages/forma/package.json. " +
        "Run `pnpm install` or `pnpm turbo build --filter=@forma-language/forma` first.",
    );
  }

  const manifest = JSON.parse(readFileSync(pkgJsonUrl, "utf8"));
  const exportTargets = new Map();
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    const specifier = subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`;
    const relImport =
      typeof target === "string"
        ? target
        : typeof target?.import === "string"
          ? target.import
          : typeof target?.node?.import === "string"
            ? target.node.import
            : undefined;
    if (relImport) {
      exportTargets.set(specifier, new URL(relImport, pkgJsonUrl).href);
    }
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = exportTargets.get(specifier);
      if (mapped) {
        return { url: mapped, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}

ensureBuiltFormaPackageResolvable();

const {
  decodeExpenseObservation,
  decodeShippingQuote,
  runExpenseExperiment,
  runShippingExperiment,
} = await import("./expense-demo.mjs");

test("expense-demo.mjs imports only from node:*, @forma-language/forma, and @forma-language/forma/semantic", async () => {
  const source = await readFile(new URL("./expense-demo.mjs", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(specifiers.length > 0, "Expected static ESM imports in expense-demo.mjs");

  const allowed = new Set(["@forma-language/forma", "@forma-language/forma/semantic"]);
  for (const specifier of specifiers) {
    const ok = specifier.startsWith("node:") || allowed.has(specifier);
    assert.equal(
      ok,
      true,
      `Disallowed import "${specifier}" in expense-demo.mjs (must use only node:*, @forma-language/forma, or @forma-language/forma/semantic)`,
    );
  }
  assert.equal(source.includes("@forma-language/core"), false);
  assert.equal(source.includes("../../packages/"), false);
});

test("in-repo fixture parity: expense/policy.lisp matches trials/expense-rules/src/policy.lisp", async (t) => {
  const trialPolicyUrl = new URL("../../trials/expense-rules/src/policy.lisp", import.meta.url);
  if (!existsSync(trialPolicyUrl)) {
    t.skip("Running in standalone consumer directory outside monorepo");
    return;
  }
  const [examplePolicy, trialPolicy] = await Promise.all([
    readFile(new URL("./expense/policy.lisp", import.meta.url), "utf8"),
    readFile(trialPolicyUrl, "utf8"),
  ]);
  assert.equal(examplePolicy, trialPolicy);
});

test("Section 1 expense-rules experiment: pin -> inspect -> try -> compare (3/2/1/0) -> distinguish -> propose (exportOnly + stale rejection) -> discard -> teardown", async () => {
  const [policyBefore, observeBefore] = await Promise.all([
    readFile(new URL("./expense/policy.lisp", import.meta.url), "utf8"),
    readFile(new URL("./expense/observe.lisp", import.meta.url), "utf8"),
  ]);

  const result = await runExpenseExperiment();

  // Capability discovery
  assert.ok(result.capabilities.includes("semantic"));

  // 1. Pin
  assert.equal(result.pinned.ok, true);
  assert.equal(result.pinned.entryModuleId, "observe.lisp");
  assert.deepEqual([...result.pinned.moduleIds].sort(), ["observe.lisp", "policy.lisp"]);

  // 2. Inspect
  const reqDef = result.inspected.requiredApprovals.definitions.find(
    (d) => d.qualifiedName === "policy.lisp#required-approvals",
  );
  assert.ok(reqDef, "Expected policy.lisp#required-approvals in inspect result");
  assert.equal(reqDef.moduleId, "policy.lisp");
  assert.equal(reqDef.evidence.status, "unavailable");
  assert.ok(reqDef.span, "Expected author span for required-approvals");

  const approvableDef = result.inspected.approvable.definitions.find(
    (d) => d.qualifiedName === "policy.lisp#approvable?",
  );
  assert.ok(approvableDef, "Expected policy.lisp#approvable? in inspect result");
  assert.equal(approvableDef.moduleId, "policy.lisp");

  // 3. Try (isolated candidates modifying only policy.lisp)
  assert.deepEqual(result.candidates.candidateA.modifiedModuleIds, ["policy.lisp"]);
  assert.deepEqual(result.candidates.candidateB.modifiedModuleIds, ["policy.lisp"]);
  assert.notEqual(
    result.candidates.candidateA.revision.graphDigest,
    result.pinned.revision.graphDigest,
  );
  assert.notEqual(
    result.candidates.candidateB.revision.graphDigest,
    result.pinned.revision.graphDigest,
  );
  assert.notEqual(
    result.candidates.candidateA.revision.graphDigest,
    result.candidates.candidateB.revision.graphDigest,
  );

  // 4. Compare across all four pairs (exact 3 / 2 / 1 / 0)
  const expectedPairs = [
    {
      key: "base->candidate-a",
      changed: 3,
      caseIds: ["meals:7501", "meals:9999", "meals:10000"],
      leftRow: { requiredApprovals: ["manager"], bobCanApprove: true, aliceCanApprove: false },
      rightRow: { requiredApprovals: [], bobCanApprove: false, aliceCanApprove: false },
    },
    {
      key: "base->candidate-b",
      changed: 2,
      caseIds: ["meals:7501", "meals:9999"],
      leftRow: { requiredApprovals: ["manager"], bobCanApprove: true, aliceCanApprove: false },
      rightRow: { requiredApprovals: [], bobCanApprove: false, aliceCanApprove: false },
    },
    {
      key: "candidate-a->candidate-b",
      changed: 1,
      caseIds: ["meals:10000"],
      leftRow: { requiredApprovals: [], bobCanApprove: false, aliceCanApprove: false },
      rightRow: { requiredApprovals: ["manager"], bobCanApprove: true, aliceCanApprove: false },
    },
    {
      key: "base->base",
      changed: 0,
      caseIds: [],
      leftRow: null,
      rightRow: null,
    },
  ];

  for (const expected of expectedPairs) {
    const report = result.comparisons[expected.key];
    assert.ok(report, `Missing comparison report for ${expected.key}`);
    assert.equal(report.version, 1);
    assert.equal(report.scope, "supplied");
    assert.equal(report.status, "complete");
    assert.equal(report.total, 32);
    assert.equal(report.unavailable, 0);
    assert.equal(report.changed, expected.changed);
    assert.equal(report.equal, 32 - expected.changed);
    assert.equal(report.truncated, false);
    assert.match(report.comparisonDigest, /^cmp:v1:[0-9a-f]{64}$/);
    assert.ok(report.coverageNote.length > 0);
    assert.deepEqual(
      report.witnesses.map((w) => w.caseId),
      expected.caseIds,
    );

    for (const witness of report.witnesses) {
      assert.equal(witness.left.kind, "value");
      assert.equal(witness.right.kind, "value");
      assert.deepEqual(decodeExpenseObservation(witness.left.value), expected.leftRow);
      assert.deepEqual(decodeExpenseObservation(witness.right.value), expected.rightRow);
    }
  }

  // 5. Withheld 28-case compare (without 10000 -> 0 changes) & bounded witness discovery
  const withheld = result.withheldComparison;
  assert.equal(withheld.version, 1);
  assert.equal(withheld.scope, "supplied");
  assert.equal(withheld.status, "complete");
  assert.equal(withheld.total, 28);
  assert.equal(withheld.changed, 0);
  assert.equal(withheld.equal, 28);
  assert.equal(withheld.unavailable, 0);
  assert.deepEqual(withheld.witnesses, []);
  assert.ok(withheld.coverageNote.length > 0);

  assert.equal(result.distinguished.ok, true);
  const distReport = result.distinguished.report;
  assert.equal(distReport.version, 1);
  assert.equal(distReport.scope, "generated");
  assert.equal(distReport.status, "complete");
  assert.ok(distReport.extractedBoundaries.some((b) => b.value === 10000 && b.differsBetweenRevisions));
  assert.ok(distReport.smallestObservedWitness, "Expected distinguish to find meals:10000 witness");
  assert.deepEqual(distReport.smallestObservedWitness.args, [
    { kind: "int", value: 10000 },
    { kind: "string", value: "meals" },
  ]);
  assert.equal(distReport.smallestObservedWitness.left.kind, "value");
  assert.equal(distReport.smallestObservedWitness.right.kind, "value");
  assert.deepEqual(decodeExpenseObservation(distReport.smallestObservedWitness.left.value), {
    requiredApprovals: [],
    bobCanApprove: false,
    aliceCanApprove: false,
  });
  assert.deepEqual(decodeExpenseObservation(distReport.smallestObservedWitness.right.value), {
    requiredApprovals: ["manager"],
    bobCanApprove: true,
    aliceCanApprove: false,
  });
  assert.match(distReport.disclaimer.toLowerCase(), /smallest observed witness/);

  // 6. Export-only review proposal, zero disk/branch writes, and stale-base rejection
  assert.equal(result.proposed.ok, true);
  const proposal = result.proposed.proposal;
  assert.ok(proposal, "Expected exported SemanticReviewProposal");
  assert.equal(proposal.version, 1);
  assert.match(proposal.proposalDigest, /^proposal:v1:[0-9a-f]{64}$/);
  assert.equal(proposal.exportOnly, true);
  assert.equal(proposal.transactionHandoff.mode, "export-only");
  assert.equal(proposal.transactionHandoff.requiresRevalidation, true);
  assert.equal(proposal.transactionHandoff.mutatesStore, false);
  assert.deepEqual(
    proposal.proposedImplementationEdits.map((e) => e.moduleId),
    ["policy.lisp"],
  );
  assert.deepEqual(
    proposal.proposedRequirementEdits.map((e) => e.moduleId),
    ["policy-test.lisp"],
  );
  assert.equal(proposal.proposedRequirementEdits[0].autoApply, false);
  assert.equal(proposal.affectedRequirements.length, 1);
  assert.equal(proposal.affectedRequirements[0].requirementId, "policy-test.lisp#meal-over-threshold");
  assert.equal(proposal.distinguishingWitness?.caseId, "meals:10000");
  assert.equal(proposal.ownerQuestion, "Should a $100.00 meal require manager approval?");
  assert.equal(proposal.ownerAnswer?.chosenCandidateLabel, "candidate-a-gt-10000");

  assert.equal(result.proposalRevalidated.ok, true);
  assert.equal(result.proposalRevalidated.validation.ok, true);
  assert.equal(result.proposalRevalidated.validation.exportOnly, true);
  assert.equal(result.proposalRevalidated.validation.proposalDigest, proposal.proposalDigest);

  assert.equal(result.staleProposalCheck.ok, false);
  assert.equal(result.staleProposalCheck.code, "semantic/stale-proposal");

  // Verify zero branch writes and zero disk writes
  assert.equal(result.branchHeads.after, result.branchHeads.before);
  const [policyAfter, observeAfter] = await Promise.all([
    readFile(new URL("./expense/policy.lisp", import.meta.url), "utf8"),
    readFile(new URL("./expense/observe.lisp", import.meta.url), "utf8"),
  ]);
  assert.equal(policyAfter, policyBefore);
  assert.equal(observeAfter, observeBefore);

  // 7. Discard & clean session teardown
  assert.equal(result.discarded.candidateA.ok, true);
  assert.equal(result.discarded.candidateA.discarded, true);
  assert.equal(result.discarded.candidateB.ok, true);
  assert.equal(result.discarded.candidateB.discarded, true);
  assert.equal(result.discarded.base.ok, true);
  assert.equal(result.discarded.base.discarded, true);

  assert.equal(result.postDiscardInspect.ok, false);
  assert.equal(result.postDiscardInspect.code, "semantic/unknown-revision");

  assert.equal(result.postCloseInspect.ok, false);
  assert.equal(result.postCloseInspect.code, "semantic/invalid-request");
});

test("Shipping second-domain experiment: changed imported rules.lisp -> 2 / 10 changed while quote.lisp is untouched", async () => {
  const result = await runShippingExperiment();

  assert.equal(result.pinned.ok, true);
  assert.equal(result.pinned.entryModuleId, "quote.lisp");
  assert.deepEqual([...result.pinned.moduleIds].sort(), ["quote.lisp", "rules.lisp"]);

  const freeShippingDef = result.inspected.definitions.find(
    (d) => d.qualifiedName === "rules.lisp#free-shipping?",
  );
  assert.ok(freeShippingDef, "Expected rules.lisp#free-shipping? in inspect result");
  assert.equal(freeShippingDef.moduleId, "rules.lisp");

  // Only the imported helper changed; quote.lisp stayed untouched.
  assert.deepEqual(result.candidate.modifiedModuleIds, ["rules.lisp"]);

  const report = result.comparison;
  assert.equal(report.version, 1);
  assert.equal(report.status, "complete");
  assert.equal(report.total, 10);
  assert.equal(report.changed, 2);
  assert.equal(report.equal, 8);
  assert.equal(report.unavailable, 0);
  assert.equal(report.truncated, false);
  assert.deepEqual(
    report.witnesses.map((w) => w.caseId),
    ["standard:5000", "standard:7499"],
  );

  const expectedWitnesses = {
    "standard:5000": {
      left: { freeShipping: true, shippingCents: 0, totalCents: 5000 },
      right: { freeShipping: false, shippingCents: 500, totalCents: 5500 },
    },
    "standard:7499": {
      left: { freeShipping: true, shippingCents: 0, totalCents: 7499 },
      right: { freeShipping: false, shippingCents: 500, totalCents: 7999 },
    },
  };

  for (const witness of report.witnesses) {
    assert.equal(witness.left.kind, "value");
    assert.equal(witness.right.kind, "value");
    assert.deepEqual(decodeShippingQuote(witness.left.value), expectedWitnesses[witness.caseId].left);
    assert.deepEqual(decodeShippingQuote(witness.right.value), expectedWitnesses[witness.caseId].right);
  }

  // Discard & clean session teardown
  assert.equal(result.discarded.candidate.ok, true);
  assert.equal(result.discarded.candidate.discarded, true);
  assert.equal(result.discarded.base.ok, true);
  assert.equal(result.discarded.base.discarded, true);

  assert.equal(result.postDiscardInspect.ok, false);
  assert.equal(result.postDiscardInspect.code, "semantic/unknown-revision");

  assert.equal(result.postCloseInspect.ok, false);
  assert.equal(result.postCloseInspect.code, "semantic/invalid-request");
});
