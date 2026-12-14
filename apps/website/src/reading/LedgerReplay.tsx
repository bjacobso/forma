import transitionSource from "../../../../examples/verified-ledger/transition.lisp?raw";

export const DOMAIN_BOUNDS = {
  minBalance: 0,
  maxBalance: 1_000_000,
  minAmount: -1_000_000,
  maxAmount: 1_000_000,
  maxSingleStepBalance: 2_000_000,
} as const;

export type LedgerRevisionId = "base" | "M1" | "M2" | "M3" | "repaired" | "custom";

export type LedgerOutcomeTag =
  | "Success"
  | "SameAccount"
  | "InvalidAmount"
  | "InsufficientFunds"
  | "BoundaryDiagnostic";

export interface RawTransferFields {
  debitBefore: string;
  creditBefore: string;
  amount: string;
  sameAccount: boolean;
}

export interface ValidatedTransferInput {
  debitBefore: number;
  creditBefore: number;
  amount: number;
  sameAccount: boolean;
}

export type ReplayResult =
  | {
      status: "evaluated";
      revision: LedgerRevisionId;
      input: ValidatedTransferInput;
      outcome: LedgerOutcomeTag;
      debitAfter: number;
      creditAfter: number;
      postings: readonly number[];
      attemptedPosts: number;
      committedPosts: number;
      conservationDelta: number;
    }
  | {
      status: "boundary-diagnostic";
      revision: LedgerRevisionId;
      reason: string;
      postings: readonly number[];
      attemptedPosts: number;
      committedPosts: number;
    }
  | {
      status: "cancelled";
      revision: LedgerRevisionId;
      reason: string;
    }
  | {
      status: "unknown";
      revision: LedgerRevisionId;
      reason: string;
    };

const REJECTION_CODES: Record<number, LedgerOutcomeTag> = {
  0: "Success",
  1: "SameAccount",
  2: "InvalidAmount",
  3: "InsufficientFunds",
};

export const BASE_TRANSITION_SOURCE = transitionSource;

export function buildRevisionSource(revision: Exclude<LedgerRevisionId, "custom">): string {
  switch (revision) {
    case "base":
    case "repaired":
      return transitionSource;
    case "M1":
      return transitionSource.replace(
        "(if (transfer-allowed? a n s) n 0)",
        "(if (transfer-allowed? a n s) (- n 1) 0)",
      );
    case "M2":
      return transitionSource.replace("(if (> n a)", "(if (>= n a)");
    case "M3":
      return transitionSource
        .replace(
          "(if (transfer-allowed? a n s) (- 0 n) 0)",
          "(if (transfer-allowed? a n s) (- 0 (- n 1)) 0)",
        )
        .replace(
          "(if (transfer-allowed? a n s) n 0)",
          "(if (transfer-allowed? a n s) (- n 1) 0)",
        );
  }
}

export const REVISION_META: Record<
  Exclude<LedgerRevisionId, "custom">,
  { label: string; summary: string }
> = {
  base: {
    label: "Base",
    summary: "Original transition.lisp (all laws L1–L5 supported)",
  },
  M1: {
    label: "M1 · lost cent",
    summary: "credit-delta uses (- n 1) instead of n — loses 1 cent on every success",
  },
  M2: {
    label: "M2 · equality",
    summary: "rejection-code uses (>= n a) instead of (> n a) — rejects n = a",
  },
  M3: {
    label: "M3 · wrong amount",
    summary: "Both deltas use (n - 1) — conserves sum, violates exact amount L3",
  },
  repaired: {
    label: "Repaired",
    summary: "M1 with proposed patch (- n 1) -> n — 0 diffs from original",
  },
};

function parseStrictIntField(raw: string, name: string): { ok: true; value: number } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, reason: `${name} is required and must be a safe integer.` };
  }
  if (!/^-?\d+$/.test(trimmed)) {
    return { ok: false, reason: `${name} ("${trimmed}") must be a safe integer (no decimals or non-digits).` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return { ok: false, reason: `${name} must be a safe integer.` };
  }
  return { ok: true, value };
}

export function validateTransferFields(
  fields: RawTransferFields,
): { ok: true; input: ValidatedTransferInput } | { ok: false; reason: string } {
  const a = parseStrictIntField(fields.debitBefore, "debitBefore");
  if (!a.ok) return a;
  const b = parseStrictIntField(fields.creditBefore, "creditBefore");
  if (!b.ok) return b;
  const n = parseStrictIntField(fields.amount, "amount");
  if (!n.ok) return n;

  if (a.value < DOMAIN_BOUNDS.minBalance || a.value > DOMAIN_BOUNDS.maxBalance) {
    return {
      ok: false,
      reason: `debitBefore (${a.value}) is outside admitted domain [${DOMAIN_BOUNDS.minBalance}, ${DOMAIN_BOUNDS.maxBalance}].`,
    };
  }
  if (b.value < DOMAIN_BOUNDS.minBalance || b.value > DOMAIN_BOUNDS.maxBalance) {
    return {
      ok: false,
      reason: `creditBefore (${b.value}) is outside admitted domain [${DOMAIN_BOUNDS.minBalance}, ${DOMAIN_BOUNDS.maxBalance}].`,
    };
  }
  if (n.value < DOMAIN_BOUNDS.minAmount || n.value > DOMAIN_BOUNDS.maxAmount) {
    return {
      ok: false,
      reason: `amount (${n.value}) is outside admitted domain [${DOMAIN_BOUNDS.minAmount}, ${DOMAIN_BOUNDS.maxAmount}].`,
    };
  }

  return {
    ok: true,
    input: {
      debitBefore: a.value,
      creditBefore: b.value,
      amount: n.value,
      sameAccount: Boolean(fields.sameAccount),
    },
  };
}

function formatFormaInt(n: number): string {
  return n < 0 ? `(- 0 ${-n})` : String(n);
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

/**
 * Evaluates a Forma transfer transition live in the browser via @forma-language/core/engine.
 * Zero node:* imports; supports AbortSignal cancellation and explicit unknown/diagnostic states.
 */
export async function replayTransferInBrowser(
  revision: LedgerRevisionId,
  source: string,
  fields: RawTransferFields,
  signal?: AbortSignal,
): Promise<ReplayResult> {
  if (signal?.aborted) {
    return { status: "cancelled", revision, reason: "Replay was cancelled before evaluation." };
  }

  const validation = validateTransferFields(fields);
  if (!validation.ok) {
    return {
      status: "boundary-diagnostic",
      revision,
      reason: validation.reason,
      postings: [],
      attemptedPosts: 0,
      committedPosts: 0,
    };
  }

  const input = validation.input;
  const a = formatFormaInt(input.debitBefore);
  const b = formatFormaInt(input.creditBefore);
  const n = formatFormaInt(input.amount);
  const s = input.sameAccount ? "true" : "false";
  const program = `${source}\n[(rejection-code ${a} ${n} ${s}) (debit-delta ${a} ${n} ${s}) (credit-delta ${a} ${n} ${s}) (next-debit ${a} ${n} ${s}) (next-credit ${a} ${b} ${n} ${s})]`;

  try {
    const { evaluate } = await import("@forma-language/core/engine");
    if (signal?.aborted) {
      return { status: "cancelled", revision, reason: "Replay cancelled." };
    }
    const run = await evaluate({ source: program, stepLimit: 10_000 });
    if (signal?.aborted) {
      return { status: "cancelled", revision, reason: "Replay cancelled." };
    }
    if (run.diagnostics.length > 0) {
      const first = run.diagnostics[0];
      const msg = typeof first === "object" && first !== null && "message" in first
        ? String((first as { message: unknown }).message)
        : "Forma evaluator reported diagnostics.";
      return { status: "unknown", revision, reason: `Evaluator diagnostic: ${msg}` };
    }
    if (!Array.isArray(run.value) || run.value.length !== 5 || !run.value.every((v) => typeof v === "number" && Number.isSafeInteger(v))) {
      return {
        status: "unknown",
        revision,
        reason: "Unexpected evaluation result; expected 5-integer transfer tuple.",
      };
    }

    const [rawCode, rawDebitDelta, rawCreditDelta, rawDebitAfter, rawCreditAfter] = run.value as number[];
    const outcome = REJECTION_CODES[rawCode];
    if (!outcome) {
      return {
        status: "unknown",
        revision,
        reason: `Unrecognized rejection code ${rawCode}.`,
      };
    }

    const debitDelta = normalizeZero(rawDebitDelta);
    const creditDelta = normalizeZero(rawCreditDelta);
    const debitAfter = normalizeZero(rawDebitAfter);
    const creditAfter = normalizeZero(rawCreditAfter);
    const isSuccess = outcome === "Success";
    const sumBefore = input.debitBefore + input.creditBefore;
    const sumAfter = debitAfter + creditAfter;

    return {
      status: "evaluated",
      revision,
      input,
      outcome,
      debitAfter,
      creditAfter,
      postings: isSuccess ? [debitDelta, creditDelta] : [],
      attemptedPosts: isSuccess ? 1 : 0,
      committedPosts: isSuccess ? 1 : 0,
      conservationDelta: sumAfter - sumBefore,
    };
  } catch (err) {
    return {
      status: "unknown",
      revision,
      reason: err instanceof Error ? err.message : "Live browser evaluation failed.",
    };
  }
}
