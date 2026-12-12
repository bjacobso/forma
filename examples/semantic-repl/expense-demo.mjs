import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { createDefaultLanguageHost } from "@forma-language/forma";
import {
  SEMANTIC_CAPABILITY,
  SEMANTIC_REPORT_VERSION,
  semanticCapabilitiesFor,
} from "@forma-language/forma/host";

const EXPENSE_CATEGORIES = ["meals", "travel", "software", "equipment"];
const EXPENSE_AMOUNTS_CENTS = [7499, 7500, 7501, 9999, 10000, 10001, 250000, 250001];

const SHIPPING_TIERS = ["standard", "express"];
const SHIPPING_SUBTOTALS_CENTS = [4999, 5000, 7499, 7500, 7501];

const MEAL_THRESHOLD_BASE = '(if (> expense.amount 7500) ["manager"] [])';
const MEAL_THRESHOLD_CANDIDATE_A = '(if (> expense.amount 10000) ["manager"] [])';
const MEAL_THRESHOLD_CANDIDATE_B = '(if (>= expense.amount 10000) ["manager"] [])';

const SHIPPING_THRESHOLD_BASE = "(>= subtotal-cents 5000)";
const SHIPPING_THRESHOLD_RAISED = "(>= subtotal-cents 7500)";

function replaceExactOnce(source, needle, replacement, label) {
  const parts = source.split(needle);
  if (parts.length !== 2) {
    throw new Error(`Expected exactly 1 occurrence of ${label}, found ${parts.length - 1}`);
  }
  return `${parts[0]}${replacement}${parts[1]}`;
}

function extractRecordFields(value, label) {
  const fields = new Map();
  if (value.kind === "record") {
    for (const entry of value.entries) {
      const key = entry.key.startsWith(":") ? entry.key : `:${entry.key}`;
      fields.set(key, entry.value);
    }
    return fields;
  }
  if (value.kind === "map") {
    for (const entry of value.entries) {
      if (entry.key.kind !== "keyword") {
        throw new Error(`Expected keyword key in ${label}, got ${entry.key.kind}`);
      }
      const key = entry.key.value.startsWith(":") ? entry.key.value : `:${entry.key.value}`;
      fields.set(key, entry.value);
    }
    return fields;
  }
  throw new Error(`Expected ${label} record or map, got ${value.kind}`);
}

/**
 * Decode a lossless `SemanticTypedValue` representing `PolicyObservation`.
 */
export function decodeExpenseObservation(value) {
  const fields = extractRecordFields(value, "PolicyObservation");
  const approvals = fields.get(":required-approvals");
  const bob = fields.get(":bob-can-approve");
  const alice = fields.get(":alice-can-approve");

  if (!approvals || (approvals.kind !== "vector" && approvals.kind !== "list")) {
    throw new Error(`Expected vector/list for :required-approvals, got ${approvals?.kind ?? "missing"}`);
  }
  if (!bob || bob.kind !== "bool") {
    throw new Error(`Expected bool for :bob-can-approve, got ${bob?.kind ?? "missing"}`);
  }
  if (!alice || alice.kind !== "bool") {
    throw new Error(`Expected bool for :alice-can-approve, got ${alice?.kind ?? "missing"}`);
  }

  return {
    requiredApprovals: approvals.items.map((item) => {
      if (item.kind !== "string") {
        throw new Error(`Expected string approval role, got ${item.kind}`);
      }
      return item.value;
    }),
    bobCanApprove: bob.value,
    aliceCanApprove: alice.value,
  };
}

/**
 * Decode a lossless `SemanticTypedValue` representing `ShippingQuote`.
 */
export function decodeShippingQuote(value) {
  const fields = extractRecordFields(value, "ShippingQuote");
  const freeShipping = fields.get(":free-shipping");
  const shippingCents = fields.get(":shipping-cents");
  const totalCents = fields.get(":total-cents");

  if (!freeShipping || freeShipping.kind !== "bool") {
    throw new Error(`Expected bool for :free-shipping, got ${freeShipping?.kind ?? "missing"}`);
  }
  if (!shippingCents || shippingCents.kind !== "int") {
    throw new Error(`Expected int for :shipping-cents, got ${shippingCents?.kind ?? "missing"}`);
  }
  if (!totalCents || totalCents.kind !== "int") {
    throw new Error(`Expected int for :total-cents, got ${totalCents?.kind ?? "missing"}`);
  }

  return {
    freeShipping: freeShipping.value,
    shippingCents: shippingCents.value,
    totalCents: totalCents.value,
  };
}

/**
 * Build the 32-case Section 1 expense corpus (4 categories x 8 boundary amounts).
 */
export function createExpenseCases() {
  const cases = [];
  for (const category of EXPENSE_CATEGORIES) {
    for (const amountCents of EXPENSE_AMOUNTS_CENTS) {
      cases.push({
        id: `${category}:${amountCents}`,
        args: [
          { kind: "int", value: amountCents },
          { kind: "string", value: category },
        ],
      });
    }
  }
  return cases;
}

/**
 * Build the Section 1 expense corpus omitting one boundary amount (e.g. 10000 -> 28 cases).
 */
export function createExpenseCasesWithout(excludedAmountCents) {
  return createExpenseCases().filter((c) => c.args[0].value !== excludedAmountCents);
}

/**
 * Build the 10-case shipping corpus (2 tiers x 5 boundary subtotals).
 */
export function createShippingCases() {
  const cases = [];
  for (const tier of SHIPPING_TIERS) {
    for (const subtotalCents of SHIPPING_SUBTOTALS_CENTS) {
      cases.push({
        id: `${tier}:${subtotalCents}`,
        args: [
          { kind: "int", value: subtotalCents },
          { kind: "string", value: tier },
        ],
      });
    }
  }
  return cases;
}

/**
 * Run the Section 1 expense-rules semantic REPL workflow using ONLY public
 * `@forma-language/forma` and `@forma-language/forma/host` exports:
 *   pin -> inspect -> try (Candidate A & B) -> compare (3 / 2 / 1 / 0)
 *   -> withheld 28-case compare (0) -> distinguish (discovers meals:10000)
 *   -> propose (exportOnly: true) -> revalidate + stale-base rejection
 *   -> discard -> closeSession
 */
export async function runExpenseExperiment() {
  const [policySource, observeSource] = await Promise.all([
    readFile(new URL("./expense/policy.lisp", import.meta.url), "utf8"),
    readFile(new URL("./expense/observe.lisp", import.meta.url), "utf8"),
  ]);

  const host = createDefaultLanguageHost();
  const capabilities = semanticCapabilitiesFor(host);
  if (!capabilities.includes(SEMANTIC_CAPABILITY)) {
    throw new Error(`Expected host capability ${SEMANTIC_CAPABILITY}`);
  }

  const { sessionId } = await host.openSession();
  const branchesBefore = await host.listBranches({ sessionId });
  const initialBranchHead = branchesBefore.branches[0]?.head;
  let finalBranchHead;
  let pinned;
  let inspectedRequiredApprovals;
  let inspectedApprovable;
  let candidateA;
  let candidateB;
  const comparisons = {};
  let withheldComparison;
  let distinguished;
  let proposed;
  let proposalRevalidated;
  let staleProposalCheck;
  const discarded = {};
  let postDiscardInspect;

  try {
    // 1. Pin immutable base graph (observe.lisp -> policy.lisp)
    pinned = await host.semanticPin({
      sessionId,
      entryModuleId: "observe.lisp",
      label: "expense-base",
      modules: [
        { sourceId: "policy.lisp", source: policySource },
        { sourceId: "observe.lisp", source: observeSource },
      ],
    });
    if (!pinned.ok) {
      throw new Error(`semanticPin failed: ${pinned.code}: ${pinned.message}`);
    }

    // 2. Inspect relevant definitions on the pinned base revision
    inspectedRequiredApprovals = await host.semanticInspect({
      sessionId,
      revision: pinned.revision,
      target: "required-approvals",
    });
    if (!inspectedRequiredApprovals.ok) {
      throw new Error(
        `semanticInspect(required-approvals) failed: ${inspectedRequiredApprovals.code}: ${inspectedRequiredApprovals.message}`,
      );
    }

    inspectedApprovable = await host.semanticInspect({
      sessionId,
      revision: pinned.revision,
      target: "approvable?",
    });
    if (!inspectedApprovable.ok) {
      throw new Error(
        `semanticInspect(approvable?) failed: ${inspectedApprovable.code}: ${inspectedApprovable.message}`,
      );
    }

    // 3. Derive isolated Candidate A (> 10000) and Candidate B (>= 10000) in memory
    const candidateAPolicy = replaceExactOnce(
      policySource,
      MEAL_THRESHOLD_BASE,
      MEAL_THRESHOLD_CANDIDATE_A,
      "meal threshold",
    );
    const candidateBPolicy = replaceExactOnce(
      policySource,
      MEAL_THRESHOLD_BASE,
      MEAL_THRESHOLD_CANDIDATE_B,
      "meal threshold",
    );

    candidateA = await host.semanticTry({
      sessionId,
      base: pinned.revision,
      label: "candidate-a-gt-10000",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy }],
    });
    if (!candidateA.ok) {
      throw new Error(`semanticTry(A) failed: ${candidateA.code}: ${candidateA.message}`);
    }

    candidateB = await host.semanticTry({
      sessionId,
      base: pinned.revision,
      label: "candidate-b-gte-10000",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateBPolicy }],
    });
    if (!candidateB.ok) {
      throw new Error(`semanticTry(B) failed: ${candidateB.code}: ${candidateB.message}`);
    }

    // 4. Compare all four pairs over the 32-case corpus
    const cases = createExpenseCases();
    const observation = { moduleId: "observe.lisp", exportName: "observe-alice-sample" };
    const pairs = [
      ["base->candidate-a", pinned.revision, candidateA.revision],
      ["base->candidate-b", pinned.revision, candidateB.revision],
      ["candidate-a->candidate-b", candidateA.revision, candidateB.revision],
      ["base->base", pinned.revision, pinned.revision],
    ];

    for (const [pairKey, left, right] of pairs) {
      const res = await host.semanticCompare({
        sessionId,
        left,
        right,
        observation,
        cases,
      });
      if (!res.ok) {
        throw new Error(`semanticCompare(${pairKey}) failed: ${res.code}: ${res.message}`);
      }
      if (res.report.version !== SEMANTIC_REPORT_VERSION) {
        throw new Error(`Unexpected report version: ${res.report.version}`);
      }
      comparisons[pairKey] = res.report;
    }

    // 5. Withheld-case compare (28 cases without 10000 -> 0 changes) + bounded witness discovery
    const withheldCases = createExpenseCasesWithout(10000);
    const withheldCmpRes = await host.semanticCompare({
      sessionId,
      left: candidateA.revision,
      right: candidateB.revision,
      observation,
      cases: withheldCases,
    });
    if (!withheldCmpRes.ok) {
      throw new Error(
        `semanticCompare(withheld 28-case) failed: ${withheldCmpRes.code}: ${withheldCmpRes.message}`,
      );
    }
    withheldComparison = withheldCmpRes.report;

    distinguished = await host.semanticDistinguish({
      sessionId,
      left: candidateA.revision,
      right: candidateB.revision,
      observation,
      argDomains: [
        { kind: "int", min: 0 },
        {
          kind: "finite",
          values: EXPENSE_CATEGORIES.map((category) => ({ kind: "string", value: category })),
        },
      ],
      seedCases: withheldCases,
    });
    if (!distinguished.ok) {
      throw new Error(
        `semanticDistinguish(A vs B) failed: ${distinguished.code}: ${distinguished.message}`,
      );
    }

    // 6. Export-only review proposal (zero disk/branch writes) + revalidation & stale-base rejection
    proposed = await host.semanticPropose({
      sessionId,
      base: pinned.revision,
      candidate: candidateA.revision,
      observation,
      comparison: comparisons["base->candidate-a"],
      cases,
      distinguishingCaseId: "meals:10000",
      affectedRequirements: [
        {
          requirementId: "policy-test.lisp#meal-over-threshold",
          moduleId: "policy-test.lisp",
          name: "meal over threshold",
          status: "failed",
          reason: "Meal at 7501c no longer requires manager approval under > 10000.",
          caseId: "meals:7501",
          expectedSummary: '["manager"]',
          actualSummary: "[]",
        },
      ],
      proposedRequirementEdits: [
        {
          moduleId: "policy-test.lisp",
          requirementId: "policy-test.lisp#meal-over-threshold",
          proposedSource:
            '; Proposed regression update (autoApply: false)\n; Expect meals > 10000 to require ["manager"], meals <= 10000 to require []\n',
          rationale: "Update meal threshold regression expectation after owner approves > $100.00.",
        },
      ],
      requirementModuleIds: ["policy-test.lisp"],
      ownerQuestion: "Should a $100.00 meal require manager approval?",
      ownerAnswer: {
        answer: "No — keep strict > $100.00 threshold (Candidate A).",
        chosenCandidateLabel: "candidate-a-gt-10000",
        decidedBy: "policy-owner",
        scripted: true,
        rationale: "Manager review starts strictly above $100.00.",
      },
    });
    if (!proposed.ok) {
      throw new Error(`semanticPropose(build) failed: ${proposed.code}: ${proposed.message}`);
    }

    proposalRevalidated = await host.semanticPropose({
      sessionId,
      base: pinned.revision,
      candidate: candidateA.revision,
      comparison: comparisons["base->candidate-a"],
      cases,
      validateProposal: proposed.proposal,
    });
    if (!proposalRevalidated.ok) {
      throw new Error(
        `semanticPropose(validate current) failed: ${proposalRevalidated.code}: ${proposalRevalidated.message}`,
      );
    }

    // Revalidating against a changed base (Candidate B instead of original base) must fail closed.
    staleProposalCheck = await host.semanticPropose({
      sessionId,
      base: candidateB.revision,
      candidate: candidateA.revision,
      validateProposal: proposed.proposal,
    });

    const branchesAfter = await host.listBranches({ sessionId });
    finalBranchHead = branchesAfter.branches[0]?.head;

    // 7. Explicitly discard session-local revision handles
    discarded.candidateA = await host.semanticDiscard({ sessionId, revision: candidateA.revision });
    discarded.candidateB = await host.semanticDiscard({ sessionId, revision: candidateB.revision });
    discarded.base = await host.semanticDiscard({ sessionId, revision: pinned.revision });

    // Confirm discarded handles fail closed
    postDiscardInspect = await host.semanticInspect({
      sessionId,
      revision: candidateA.revision,
    });
  } finally {
    await host.closeSession({ sessionId });
  }

  // Confirm closed sessions fail closed
  const postCloseInspect = await host.semanticInspect({
    sessionId,
    revision: pinned.revision,
  });

  return {
    capabilities,
    branchHeads: {
      before: initialBranchHead,
      after: finalBranchHead,
    },
    pinned,
    inspected: {
      requiredApprovals: inspectedRequiredApprovals,
      approvable: inspectedApprovable,
    },
    candidates: {
      candidateA,
      candidateB,
    },
    comparisons,
    withheldComparison,
    distinguished,
    proposed,
    proposalRevalidated,
    staleProposalCheck,
    discarded,
    postDiscardInspect,
    postCloseInspect,
  };
}

/**
 * Run the second-domain shipping experiment where ONLY the imported helper
 * (`rules.lisp`) changes while the observed entry (`quote.lisp`) stays untouched.
 */
export async function runShippingExperiment() {
  const [rulesSource, quoteSource] = await Promise.all([
    readFile(new URL("./shipping/rules.lisp", import.meta.url), "utf8"),
    readFile(new URL("./shipping/quote.lisp", import.meta.url), "utf8"),
  ]);

  const host = createDefaultLanguageHost();
  const { sessionId } = await host.openSession();
  let pinned;
  let inspected;
  let candidate;
  let comparison;
  const discarded = {};
  let postDiscardInspect;

  try {
    pinned = await host.semanticPin({
      sessionId,
      entryModuleId: "quote.lisp",
      label: "shipping-base",
      modules: [
        { sourceId: "rules.lisp", source: rulesSource },
        { sourceId: "quote.lisp", source: quoteSource },
      ],
    });
    if (!pinned.ok) {
      throw new Error(`semanticPin(shipping) failed: ${pinned.code}: ${pinned.message}`);
    }

    inspected = await host.semanticInspect({
      sessionId,
      revision: pinned.revision,
      target: "free-shipping?",
    });
    if (!inspected.ok) {
      throw new Error(`semanticInspect(free-shipping?) failed: ${inspected.code}: ${inspected.message}`);
    }

    // Modify ONLY the imported helper rules.lisp; quote.lisp is untouched.
    const raisedRulesSource = replaceExactOnce(
      rulesSource,
      SHIPPING_THRESHOLD_BASE,
      SHIPPING_THRESHOLD_RAISED,
      "shipping threshold",
    );

    candidate = await host.semanticTry({
      sessionId,
      base: pinned.revision,
      label: "shipping-raised-7500",
      edits: [{ kind: "replace-source", moduleId: "rules.lisp", source: raisedRulesSource }],
    });
    if (!candidate.ok) {
      throw new Error(`semanticTry(shipping) failed: ${candidate.code}: ${candidate.message}`);
    }

    const cmpRes = await host.semanticCompare({
      sessionId,
      left: pinned.revision,
      right: candidate.revision,
      observation: { moduleId: "quote.lisp", exportName: "quote-shipping" },
      cases: createShippingCases(),
    });
    if (!cmpRes.ok) {
      throw new Error(`semanticCompare(shipping) failed: ${cmpRes.code}: ${cmpRes.message}`);
    }
    comparison = cmpRes.report;

    discarded.candidate = await host.semanticDiscard({ sessionId, revision: candidate.revision });
    discarded.base = await host.semanticDiscard({ sessionId, revision: pinned.revision });

    postDiscardInspect = await host.semanticInspect({
      sessionId,
      revision: candidate.revision,
    });
  } finally {
    await host.closeSession({ sessionId });
  }

  const postCloseInspect = await host.semanticInspect({
    sessionId,
    revision: pinned.revision,
  });

  return {
    pinned,
    inspected,
    candidate,
    comparison,
    discarded,
    postDiscardInspect,
    postCloseInspect,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const expense = await runExpenseExperiment();
  console.log("=== Expense Rules (32-case corpus) ===");
  for (const [pair, report] of Object.entries(expense.comparisons)) {
    const witnesses = report.witnesses.map((w) => w.caseId).join(", ") || "none";
    console.log(
      `  ${pair}: changed=${report.changed}/${report.total} equal=${report.equal} unavailable=${report.unavailable} status=${report.status} witnesses=[${witnesses}]`,
    );
  }
  const w = expense.distinguished.report.smallestObservedWitness;
  console.log("=== Withheld 28-case Compare & Bounded Distinguish (Candidate A vs Candidate B) ===");
  console.log(
    `  withheld (28 cases without 10000): changed=${expense.withheldComparison.changed}/${expense.withheldComparison.total} status=${expense.withheldComparison.status}`,
  );
  console.log(
    `  distinguish: status=${expense.distinguished.report.status} witness=${w ? JSON.stringify(w.args) : "none"} (${expense.distinguished.report.disclaimer})`,
  );
  console.log("=== Export-Only Review Proposal ===");
  console.log(
    `  proposalDigest=${expense.proposed.proposal.proposalDigest} exportOnly=${expense.proposed.proposal.exportOnly} implEdits=${expense.proposed.proposal.proposedImplementationEdits.length} reqEdits=${expense.proposed.proposal.proposedRequirementEdits.length} staleCheck=${expense.staleProposalCheck.ok ? "unexpected-ok" : expense.staleProposalCheck.code}`,
  );

  const shipping = await runShippingExperiment();
  const shippingWitnesses = shipping.comparison.witnesses.map((w) => w.caseId).join(", ") || "none";
  console.log("=== Shipping Quote (changed imported rules.lisp, 10-case corpus) ===");
  console.log(
    `  base->raised-threshold: changed=${shipping.comparison.changed}/${shipping.comparison.total} equal=${shipping.comparison.equal} unavailable=${shipping.comparison.unavailable} status=${shipping.comparison.status} witnesses=[${shippingWitnesses}]`,
  );
}
