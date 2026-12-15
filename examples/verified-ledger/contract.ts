/**
 * Frozen shared contract for examples/verified-ledger (Gate G0).
 * Coordinator-owned. Uses erasable TypeScript syntax so Node 24 can import it directly.
 */

export const DOMAIN_BOUNDS = Object.freeze({
  minBalance: 0,
  maxBalance: 1_000_000,
  minAmount: -1_000_000,
  maxAmount: 1_000_000,
  maxSingleStepBalance: 2_000_000,
} as const);

export const GRID_SPEC = Object.freeze({
  debitBefore: [0, 1, 2, 3, 4] as const,
  creditBefore: [0, 1, 2, 3, 4] as const,
  amount: [-1, 0, 1, 2, 3, 4, 5] as const,
  sameAccount: [false, true] as const,
  totalCases: 350,
} as const);

export const EXPECTED_ORACLE_COUNTS = Object.freeze({
  total: 350,
  Success: 50,
  SameAccount: 175,
  InvalidAmount: 50,
  InsufficientFunds: 75,
  baseSelfDiffs: 0,
  M1Changed: 50,
  M2Changed: 20,
  M3Changed: 50,
  M3ConservationViolations: 0,
  restoredDiffs: 0,
} as const);

export const FIRST_CHANGED_TUPLE = Object.freeze({
  debitBefore: 1,
  creditBefore: 0,
  amount: 1,
  sameAccount: false,
} as const);

export const OUTCOME_TAGS = Object.freeze([
  "Success",
  "SameAccount",
  "InvalidAmount",
  "InsufficientFunds",
  "BoundaryDiagnostic",
  "HostRefusal",
] as const);

export type OutcomeTag = (typeof OUTCOME_TAGS)[number];

export const REJECTION_CODE_TO_OUTCOME = Object.freeze({
  0: "Success",
  1: "SameAccount",
  2: "InvalidAmount",
  3: "InsufficientFunds",
} as const);

export const LAW_IDS = Object.freeze(["L1", "L2", "L3", "L4", "L5"] as const);
export type LawId = (typeof LAW_IDS)[number];

export const REVISION_IDS = Object.freeze(["base", "M1", "M2", "M3"] as const);
export type RevisionId = (typeof REVISION_IDS)[number];

export const GATES = Object.freeze(["G0", "G1", "G2", "G3", "G4", "G5"] as const);
export type GateId = (typeof GATES)[number];

export const FROZEN_G1_HASHES = Object.freeze({
  corpusDigest: "sha256:899846ab2f4cfa3bb36e0ce05518c579cc44ea543d73ceda69a987c11ed58a86",
  transitionSha256: "sha256:19d3ee065e96cc0b2467eefa26e91ed5eb2013bc7d50607d69f8db19491a3a80",
  oracleIndexSha256: "sha256:8ccdbbb834232cd5bf23d9d73d356748032f4aa10ad4458861f934e09788a426",
} as const);

export const FROZEN_G2_HASHES = Object.freeze({
  lawsSha256: "sha256:dc4d59a07ec6f7841cbc0dbb5fb2d1a53a2a2abad9ad9a175874b51c054029af",
  operationSha256: "sha256:b65e98b14763d2d44c867e8adb2ed386ef88858f7319f436fe027be22d7d4a60",
} as const);

export interface TransferInput {
  readonly debitBefore: number;
  readonly creditBefore: number;
  readonly amount: number;
  readonly sameAccount: boolean;
}

export interface HostCallObservation {
  readonly attemptedPosts: number;
  readonly committedPosts: number;
  readonly deltas: readonly number[];
}

export interface TransferObservation {
  readonly key: string;
  readonly input: TransferInput;
  readonly outcome: OutcomeTag;
  readonly debitAfter: number;
  readonly creditAfter: number;
  readonly postings: readonly number[];
  readonly hostCalls: HostCallObservation;
}

export function formatCaseKey(input: TransferInput): string {
  return `(${input.debitBefore},${input.creditBefore},${input.amount},${input.sameAccount})`;
}

export function validateDomainInput(raw: unknown): {
  readonly ok: boolean;
  readonly reason?: string;
  readonly input?: TransferInput;
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "Input must be an object with (debitBefore, creditBefore, amount, sameAccount)." };
  }
  const obj = raw as Record<string, unknown>;
  const { debitBefore, creditBefore, amount, sameAccount } = obj;
  if (typeof debitBefore !== "number" || !Number.isSafeInteger(debitBefore)) {
    return { ok: false, reason: "debitBefore must be a safe integer." };
  }
  if (typeof creditBefore !== "number" || !Number.isSafeInteger(creditBefore)) {
    return { ok: false, reason: "creditBefore must be a safe integer." };
  }
  if (typeof amount !== "number" || !Number.isSafeInteger(amount)) {
    return { ok: false, reason: "amount must be a safe integer." };
  }
  if (typeof sameAccount !== "boolean") {
    return { ok: false, reason: "sameAccount must be a boolean." };
  }
  if (debitBefore < DOMAIN_BOUNDS.minBalance || debitBefore > DOMAIN_BOUNDS.maxBalance) {
    return {
      ok: false,
      reason: `debitBefore out of admitted domain [${DOMAIN_BOUNDS.minBalance}, ${DOMAIN_BOUNDS.maxBalance}].`,
    };
  }
  if (creditBefore < DOMAIN_BOUNDS.minBalance || creditBefore > DOMAIN_BOUNDS.maxBalance) {
    return {
      ok: false,
      reason: `creditBefore out of admitted domain [${DOMAIN_BOUNDS.minBalance}, ${DOMAIN_BOUNDS.maxBalance}].`,
    };
  }
  if (amount < DOMAIN_BOUNDS.minAmount || amount > DOMAIN_BOUNDS.maxAmount) {
    return {
      ok: false,
      reason: `amount out of admitted domain [${DOMAIN_BOUNDS.minAmount}, ${DOMAIN_BOUNDS.maxAmount}].`,
    };
  }
  return {
    ok: true,
    input: { debitBefore, creditBefore, amount, sameAccount },
  };
}
