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
 *   pin -> inspect -> try (Candidate A & B) -> compare (3 / 2 / 1 / 0) -> discard -> closeSession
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
  let pinned;
  let inspectedRequiredApprovals;
  let inspectedApprovable;
  let candidateA;
  let candidateB;
  const comparisons = {};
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

    // 5. Explicitly discard session-local revision handles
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

  const shipping = await runShippingExperiment();
  const shippingWitnesses = shipping.comparison.witnesses.map((w) => w.caseId).join(", ") || "none";
  console.log("=== Shipping Quote (changed imported rules.lisp, 10-case corpus) ===");
  console.log(
    `  base->raised-threshold: changed=${shipping.comparison.changed}/${shipping.comparison.total} equal=${shipping.comparison.equal} unavailable=${shipping.comparison.unavailable} status=${shipping.comparison.status} witnesses=[${shippingWitnesses}]`,
  );
}
