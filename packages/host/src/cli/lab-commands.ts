/**
 * Strictly read-only, zero-capability inspection and replay engine for RFC 0032
 * dual-interpretation reports. Shared by CLI REPL (`:lab ...`) and MCP tools.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { evaluate, parse, type AstNode } from "@forma-language/core/engine";

export const REPORT_SCHEMA_VERSION = "forma.dual-interpretation.report/v1";
export const MAX_LAB_REPORT_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_LAB_SESSIONS = 16;
export const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes

export const EVIDENCE_GRADES = [
  "sampled-agreement",
  "z3-unsat",
  "lean-checked",
  "replayed-counterexample",
  "replayed-witness",
  "unknown",
  "unsupported",
  "timeout",
  "unavailable",
] as const;

export const PROOF_GRADES = ["z3-unsat", "lean-checked"] as const;
export const INCONCLUSIVE_GRADES = ["unknown", "unsupported", "timeout", "unavailable"] as const;
export const VALID_OUTCOMES = [
  "Success",
  "SameAccount",
  "InvalidAmount",
  "InsufficientFunds",
  "BoundaryDiagnostic",
  "HostRefusal",
] as const;

export const VOLATILE_FIELD_NAMES = [
  "timestamp",
  "createdAt",
  "startedAt",
  "finishedAt",
  "elapsedMs",
  "durationMs",
  "absolutePath",
  "absolutePaths",
  "runDir",
  "cwd",
  "hostMachine",
  "hostname",
  "pid",
] as const;

export const SUPPORTED_REVISIONS = ["base", "M1", "M2", "M3", "repaired"] as const;
export type LabRevisionId = (typeof SUPPORTED_REVISIONS)[number];

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const NON_SEMANTIC_TOP_KEYS = new Set([
  "evidenceHash",
  "approval",
  "volatile",
  "fixture",
  "fixtureNote",
  "expectedErrorCode",
]);

const DOMAIN_BOUNDS = {
  minBalance: 0,
  maxBalance: 1_000_000,
  minAmount: -1_000_000,
  maxAmount: 1_000_000,
} as const;

const GRID_DEBIT = [0, 1, 2, 3, 4] as const;
const GRID_CREDIT = [0, 1, 2, 3, 4] as const;
const GRID_AMOUNT = [-1, 0, 1, 2, 3, 4, 5] as const;
const GRID_SAME = [false, true] as const;

const REJECTION_CODE_TO_OUTCOME: Record<number, (typeof VALID_OUTCOMES)[number]> = {
  0: "Success",
  1: "SameAccount",
  2: "InvalidAmount",
  3: "InsufficientFunds",
};

/**
 * Canonical verified-ledger pure transition source, used ONLY when its SHA-256
 * matches the report's `sources.transitionHash` and no local copy exists in the
 * confined workspace root.
 */
const CANONICAL_TRANSITION_SOURCE = `; Pure scalar transfer transition for examples/verified-ledger.
; Single source of truth composed verbatim into the Forma evaluator,
; Effect 4 TypeScript generator, and Z3/Lean symbolic laws.
;
; Input order: (a = debitBefore, b = creditBefore, n = amount, s = sameAccount).
; Rejection codes:
;   0 = Success
;   1 = SameAccount       (s is true)
;   2 = InvalidAmount     (n <= 0)
;   3 = InsufficientFunds (n > a)

(: rejection-code (-> Int Int Bool Int))
(define rejection-code [a n s]
  (if s
    1
    (if (<= n 0)
      2
      (if (> n a)
        3
        0))))

(: transfer-allowed? (-> Int Int Bool Bool))
(define transfer-allowed? [a n s]
  (= (rejection-code a n s) 0))

(: debit-delta (-> Int Int Bool Int))
(define debit-delta [a n s]
  (if (transfer-allowed? a n s) (- 0 n) 0))

(: credit-delta (-> Int Int Bool Int))
(define credit-delta [a n s]
  (if (transfer-allowed? a n s) n 0))

(: next-debit (-> Int Int Bool Int))
(define next-debit [a n s]
  (+ a (debit-delta a n s)))

(: next-credit (-> Int Int Int Bool Int))
(define next-credit [a b n s]
  (+ b (credit-delta a n s)))
`;

export interface LabValidationError {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface LabErrorResult {
  readonly ok: false;
  readonly errorCode: string;
  readonly message: string;
  readonly errors?: readonly LabValidationError[];
}

export interface TransferInput {
  readonly debitBefore: number;
  readonly creditBefore: number;
  readonly amount: number;
  readonly sameAccount: boolean;
}

export interface TransferObservation {
  readonly key: string;
  readonly input: TransferInput;
  readonly outcome: (typeof VALID_OUTCOMES)[number];
  readonly debitAfter: number;
  readonly creditAfter: number;
  readonly postings: readonly number[];
  readonly hostCalls: {
    readonly attemptedPosts: number;
    readonly committedPosts: number;
    readonly deltas: readonly number[];
  };
  readonly diagnostic?: string;
}

export interface LabLawEvidenceEntry {
  readonly lawId: string;
  readonly lawGroup?: string;
  readonly obligationHash?: string;
  readonly span?: Record<string, unknown>;
  readonly backend: string;
  readonly translator?: string;
  readonly assumptions?: readonly string[];
  readonly grade: string;
  readonly axioms?: readonly string[];
  readonly reason?: string;
  readonly model?: Record<string, unknown> | null;
  readonly revalidated?: boolean;
  readonly premiseSatisfiable?: boolean;
  readonly runtimeHits?: number;
}

export interface OpenReportRequest {
  readonly path: string;
  readonly expectedSources?: {
    readonly transitionHash?: string;
    readonly lawsHash?: string;
    readonly operationHash?: string;
  };
  readonly requireLiveEvidence?: boolean;
}

export interface OpenReportSuccess {
  readonly ok: true;
  readonly handle: string;
  readonly evidenceHash: string;
  readonly revisionId: string;
  readonly sources: Record<string, unknown>;
  readonly tools: Record<string, unknown>;
  readonly domain: Record<string, unknown>;
  readonly unresolvedAssumptions: readonly string[];
}

export type OpenReportResult = OpenReportSuccess | LabErrorResult;

export interface SelectRevisionRequest {
  readonly handle: string;
  readonly revisionId: string;
}

export interface SelectRevisionSuccess {
  readonly ok: true;
  readonly revisionId: LabRevisionId;
  readonly parentId: string | null;
  readonly sourceSha256: string;
  readonly changedCount: number;
  readonly firstChangedKey: string | null;
}

export type SelectRevisionResult = SelectRevisionSuccess | LabErrorResult;

export interface InspectLawRequest {
  readonly handle: string;
  readonly lawId: string;
  readonly revisionId?: string;
}

export interface InspectLawSuccess {
  readonly ok: true;
  readonly revisionId: string;
  readonly lawId: string;
  readonly entries: readonly LabLawEvidenceEntry[];
}

export type InspectLawResult = InspectLawSuccess | LabErrorResult;

export interface ReplayCaseRequest {
  readonly handle: string;
  readonly revisionId: string;
  readonly input: unknown;
}

export interface ReplayCaseSuccess {
  readonly ok: true;
  readonly revisionId: LabRevisionId;
  readonly key: string;
  readonly observation: TransferObservation;
}

export type ReplayCaseResult = ReplayCaseSuccess | LabErrorResult;

export interface CompareRevisionsRequest {
  readonly handle: string;
  readonly baseRevisionId: string;
  readonly targetRevisionId: string;
}

export interface RevisionDiffSample {
  readonly key: string;
  readonly input: TransferInput;
  readonly base: TransferObservation;
  readonly target: TransferObservation;
}

export interface CompareRevisionsSuccess {
  readonly ok: true;
  readonly baseRevisionId: LabRevisionId;
  readonly targetRevisionId: LabRevisionId;
  readonly changedCount: number;
  readonly firstDiff: RevisionDiffSample | null;
  readonly conservationViolations: number;
}

export type CompareRevisionsResult = CompareRevisionsSuccess | LabErrorResult;

export interface CloseSessionRequest {
  readonly handle: string;
}

export interface CloseSessionSuccess {
  readonly ok: true;
  readonly handle: string;
  readonly closed: true;
}

export type CloseSessionResult = CloseSessionSuccess | LabErrorResult;

export interface LabCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface LabEngineOptions {
  readonly root?: string;
  readonly maxReportBytes?: number;
  readonly maxSessions?: number;
  readonly sessionTtlMs?: number;
  readonly now?: () => number;
}

export interface LabEngine {
  readonly root: string;
  openReport(req: OpenReportRequest, opts?: LabCallOptions): Promise<OpenReportResult>;
  selectRevision(req: SelectRevisionRequest, opts?: LabCallOptions): Promise<SelectRevisionResult>;
  inspectLaw(req: InspectLawRequest, opts?: LabCallOptions): Promise<InspectLawResult>;
  replayCase(req: ReplayCaseRequest, opts?: LabCallOptions): Promise<ReplayCaseResult>;
  compareRevisions(req: CompareRevisionsRequest, opts?: LabCallOptions): Promise<CompareRevisionsResult>;
  closeSession(req: CloseSessionRequest, opts?: LabCallOptions): Promise<CloseSessionResult>;
  dispose(): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Prefixed(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",") + "}";
}

export function extractCanonicalPayload(report: unknown): Record<string, unknown> {
  if (!isPlainObject(report)) return {};
  const payload: Record<string, unknown> = {};
  for (const key of Object.keys(report)) {
    if (!NON_SEMANTIC_TOP_KEYS.has(key)) {
      payload[key] = report[key];
    }
  }
  return payload;
}

export function computeReportEvidenceHash(report: unknown): string {
  const payload = extractCanonicalPayload(report);
  return sha256Prefixed(canonicalJson(payload));
}

function scanVolatileFields(node: unknown, path: string, errors: LabValidationError[]): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      scanVolatileFields(node[i], `${path}[${i}]`, errors);
    }
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    const nextPath = path ? `${path}.${key}` : key;
    if ((VOLATILE_FIELD_NAMES as readonly string[]).includes(key)) {
      errors.push({
        code: "VOLATILE_IN_CANONICAL_PAYLOAD",
        path: nextPath,
        message: `Volatile field "${key}" must not appear inside canonical semantic payload.`,
      });
    }
    if (key === "file" && typeof value === "string" && (value.startsWith("/") || /^[A-Za-z]:\\/.test(value))) {
      errors.push({
        code: "VOLATILE_IN_CANONICAL_PAYLOAD",
        path: nextPath,
        message: `Absolute file path "${value}" must not appear inside canonical semantic payload; use repo-relative paths.`,
      });
    }
    scanVolatileFields(value, nextPath, errors);
  }
}

export function validateRfc0032Report(
  report: unknown,
  options: {
    readonly requireLiveEvidence?: boolean;
    readonly expectedSources?: OpenReportRequest["expectedSources"];
  } = {},
): { readonly ok: boolean; readonly errors: readonly LabValidationError[]; readonly computedEvidenceHash: string } {
  const errors: LabValidationError[] = [];
  const push = (code: string, path: string, message: string) => errors.push({ code, path, message });

  if (!isPlainObject(report)) {
    push("INVALID_REPORT_TYPE", "", "Report must be a JSON object.");
    return { ok: false, errors, computedEvidenceHash: "" };
  }

  if (options.requireLiveEvidence && report.fixture === true) {
    push(
      "FIXTURE_NOT_ALLOWED",
      "fixture",
      "Test fixtures (fixture: true) cannot be accepted as live gate evidence.",
    );
  }

  if (report.schemaVersion !== REPORT_SCHEMA_VERSION) {
    push(
      "INVALID_SCHEMA_VERSION",
      "schemaVersion",
      `Expected schemaVersion "${REPORT_SCHEMA_VERSION}", got ${JSON.stringify(report.schemaVersion)}.`,
    );
  }

  if (!isPlainObject(report.sources)) {
    push("MISSING_SOURCES", "sources", "Report must include a sources object with sha256 digests.");
  } else {
    for (const field of ["transitionHash", "lawsHash", "operationHash"] as const) {
      const val = report.sources[field];
      if (typeof val !== "string" || !SHA256_RE.test(val)) {
        push("INVALID_SOURCE_HASH", `sources.${field}`, `Expected sha256 digest at sources.${field}.`);
      } else if (options.expectedSources?.[field] && options.expectedSources[field] !== val) {
        push(
          "STALE_SOURCE_HASH",
          `sources.${field}`,
          `Stale ${field}: expected ${options.expectedSources[field]}, got ${val}.`,
        );
      }
    }
  }

  if (!isPlainObject(report.revision) || typeof report.revision.id !== "string" || report.revision.id.length === 0) {
    push("INVALID_REVISION", "revision.id", "Report must include a non-empty revision.id.");
  } else if (report.revision.parentId !== null && typeof report.revision.parentId !== "string") {
    push("INVALID_REVISION", "revision.parentId", "revision.parentId must be a string or null.");
  }

  if (!isPlainObject(report.tools) || typeof report.tools.node !== "string" || typeof report.tools.forma !== "string") {
    push("INVALID_TOOLS", "tools", "Report must record tool versions (at least node and forma).");
  }

  if (!isPlainObject(report.domain)) {
    push("MISSING_DOMAIN", "domain", "Report must declare the admitted input domain and corpus digest.");
  } else {
    if (typeof report.domain.corpusDigest !== "string" || !SHA256_RE.test(report.domain.corpusDigest)) {
      push("INVALID_CORPUS_DIGEST", "domain.corpusDigest", "domain.corpusDigest must be a sha256 digest.");
    }
    if (!Number.isInteger(report.domain.gridCases) || (report.domain.gridCases as number) < 1) {
      push("INVALID_DOMAIN", "domain.gridCases", "domain.gridCases must be a positive integer.");
    }
    if (report.domain.singleStepOnly !== true) {
      push("INVALID_DOMAIN", "domain.singleStepOnly", "domain.singleStepOnly must be true for the single-step transfer model.");
    }
  }

  if (!isPlainObject(report.outcomesByInterpreter) || Object.keys(report.outcomesByInterpreter).length === 0) {
    push("MISSING_INTERPRETER_OUTCOMES", "outcomesByInterpreter", "Report must include outcomes for at least one interpreter.");
  } else {
    for (const [name, entry] of Object.entries(report.outcomesByInterpreter)) {
      if (!isPlainObject(entry) || !Array.isArray(entry.cases)) {
        push("INVALID_INTERPRETER_OUTCOMES", `outcomesByInterpreter.${name}`, `Interpreter "${name}" must include a cases array.`);
        continue;
      }
      for (let i = 0; i < entry.cases.length; i++) {
        const c = entry.cases[i];
        if (!isPlainObject(c) || !(VALID_OUTCOMES as readonly string[]).includes(String(c.outcome))) {
          push(
            "INVALID_CASE_OUTCOME",
            `outcomesByInterpreter.${name}.cases[${i}].outcome`,
            `Invalid outcome ${JSON.stringify(isPlainObject(c) ? c.outcome : undefined)}.`,
          );
        }
      }
    }
  }

  if (!Array.isArray(report.lawEvidence) || report.lawEvidence.length === 0) {
    push("EMPTY_EVIDENCE", "lawEvidence", "lawEvidence must be a non-empty array; empty evidence never passes.");
  } else {
    const gradesByObligation = new Map<string, Set<string>>();
    for (let i = 0; i < report.lawEvidence.length; i++) {
      const row = report.lawEvidence[i];
      const basePath = `lawEvidence[${i}]`;
      if (!isPlainObject(row)) {
        push("INVALID_LAW_EVIDENCE", basePath, "Each lawEvidence entry must be an object.");
        continue;
      }
      if (typeof row.lawId !== "string" || row.lawId.length === 0) {
        push("INVALID_LAW_EVIDENCE", `${basePath}.lawId`, "lawId must be a non-empty string.");
      }
      if (typeof row.obligationHash !== "string" || !SHA256_RE.test(row.obligationHash)) {
        push("INVALID_LAW_EVIDENCE", `${basePath}.obligationHash`, "obligationHash must be a sha256 digest.");
      }
      if (typeof row.backend !== "string" || row.backend.length === 0) {
        push("INVALID_LAW_EVIDENCE", `${basePath}.backend`, "backend must be a non-empty string.");
      }
      if (typeof row.translator !== "string" || row.translator.length === 0) {
        push("INVALID_LAW_EVIDENCE", `${basePath}.translator`, "translator must be a non-empty string.");
      }
      if (!Array.isArray(row.assumptions)) {
        push("INVALID_LAW_EVIDENCE", `${basePath}.assumptions`, "assumptions must be an array of strings.");
      }
      if (typeof row.grade !== "string" || !(EVIDENCE_GRADES as readonly string[]).includes(row.grade)) {
        push(
          "UNKNOWN_EVIDENCE_GRADE",
          `${basePath}.grade`,
          `Unrecognized evidence grade ${JSON.stringify(row.grade)}. Allowed: ${EVIDENCE_GRADES.join(", ")}.`,
        );
      } else {
        if (row.grade === "lean-checked" && !Array.isArray(row.axioms)) {
          push("MISSING_AXIOMS", `${basePath}.axioms`, "lean-checked evidence must record its axioms array.");
        }
        if (
          (INCONCLUSIVE_GRADES as readonly string[]).includes(row.grade) &&
          (typeof row.reason !== "string" || row.reason.length === 0)
        ) {
          push("MISSING_INCONCLUSIVE_REASON", `${basePath}.reason`, `Inconclusive grade "${row.grade}" must include a reason.`);
        }
        if (row.grade === "replayed-counterexample" || row.grade === "replayed-witness") {
          if (row.revalidated !== true || !isPlainObject(row.model)) {
            push(
              "UNREVALIDATED_COUNTEREXAMPLE",
              basePath,
              `Grade "${row.grade}" requires revalidated: true and a concrete model object.`,
            );
          }
        }
        const obligationKey = `${String(row.lawId)}::${String(row.obligationHash)}`;
        let grades = gradesByObligation.get(obligationKey);
        if (!grades) {
          grades = new Set<string>();
          gradesByObligation.set(obligationKey, grades);
        }
        grades.add(row.grade);
      }
    }

    for (const [obligationKey, grades] of gradesByObligation.entries()) {
      const hasProof = PROOF_GRADES.some((g) => grades.has(g));
      const hasCounterexample = grades.has("replayed-counterexample");
      if (hasProof && hasCounterexample) {
        push(
          "CONTRADICTORY_EVIDENCE",
          "lawEvidence",
          `Contradictory proof and replayed counterexample for obligation ${obligationKey}; gate must stop.`,
        );
      }
    }
  }

  if (!Array.isArray(report.effectTraces)) {
    push("MISSING_EFFECT_TRACES", "effectTraces", "effectTraces must be an array.");
  }
  if (!Array.isArray(report.modelReplay)) {
    push("MISSING_MODEL_REPLAY", "modelReplay", "modelReplay must be an array.");
  }
  if (!Array.isArray(report.repairAttempts)) {
    push("MISSING_REPAIR_ATTEMPTS", "repairAttempts", "repairAttempts must be an array.");
  }
  if (!Array.isArray(report.unresolvedAssumptions)) {
    push("MISSING_UNRESOLVED_ASSUMPTIONS", "unresolvedAssumptions", "unresolvedAssumptions must be an array.");
  }

  scanVolatileFields(extractCanonicalPayload(report), "", errors);

  const computedEvidenceHash = computeReportEvidenceHash(report);
  if (typeof report.evidenceHash !== "string" || report.evidenceHash.length === 0) {
    push("MISSING_EVIDENCE_HASH", "evidenceHash", "Report must include an evidenceHash bound to its canonical semantic payload.");
  } else if (!SHA256_RE.test(report.evidenceHash)) {
    push("INVALID_EVIDENCE_HASH", "evidenceHash", `Malformed evidenceHash: ${JSON.stringify(report.evidenceHash)}.`);
  } else if (report.evidenceHash !== computedEvidenceHash) {
    push(
      "EVIDENCE_HASH_MISMATCH",
      "evidenceHash",
      `Report evidenceHash ${report.evidenceHash} does not match recomputed canonical hash ${computedEvidenceHash}.`,
    );
  }

  if (report.approval !== undefined && report.approval !== null) {
    if (!isPlainObject(report.approval)) {
      push("INVALID_APPROVAL", "approval", "approval must be an object when present.");
    } else if (report.approval.evidenceHash !== report.evidenceHash) {
      push(
        "APPROVAL_HASH_MISMATCH",
        "approval.evidenceHash",
        `Approval is bound to ${JSON.stringify(report.approval.evidenceHash)} but report evidenceHash is ${JSON.stringify(report.evidenceHash)}.`,
      );
    }
  }

  return { ok: errors.length === 0, errors, computedEvidenceHash };
}

function formatCaseKey(input: TransferInput): string {
  return `(${input.debitBefore},${input.creditBefore},${input.amount},${input.sameAccount})`;
}

function validateDomainInput(raw: unknown):
  | { readonly ok: true; readonly input: TransferInput }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "Input must be an object with (debitBefore, creditBefore, amount, sameAccount)." };
  }
  const { debitBefore, creditBefore, amount, sameAccount } = raw;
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
  return { ok: true, input: { debitBefore, creditBefore, amount, sameAccount } };
}

function buildBoundaryDiagnosticObservation(rawInput: unknown, reason: string): TransferObservation {
  const isObj = isPlainObject(rawInput);
  const debit = isObj && typeof rawInput.debitBefore === "number" ? rawInput.debitBefore : Number.NaN;
  const credit = isObj && typeof rawInput.creditBefore === "number" ? rawInput.creditBefore : Number.NaN;
  const amount = isObj && typeof rawInput.amount === "number" ? rawInput.amount : Number.NaN;
  const same = isObj && typeof rawInput.sameAccount === "boolean" ? rawInput.sameAccount : false;
  const key = isObj
    ? `(${String(rawInput.debitBefore)},${String(rawInput.creditBefore)},${String(rawInput.amount)},${String(rawInput.sameAccount)})`
    : `invalid(${String(rawInput)})`;
  return {
    key,
    input: { debitBefore: debit, creditBefore: credit, amount, sameAccount: same },
    outcome: "BoundaryDiagnostic",
    debitAfter: debit,
    creditAfter: credit,
    postings: [],
    hostCalls: { attemptedPosts: 0, committedPosts: 0, deltas: [] },
    diagnostic: reason,
  };
}

function normalizeInt(value: unknown): number {
  const num = Number(value);
  return Object.is(num, -0) ? 0 : num;
}

function formatFormaInt(n: number): string {
  return n < 0 ? `(- 0 ${-n})` : String(n);
}

function formatCallTuple(input: TransferInput): string {
  const a = formatFormaInt(input.debitBefore);
  const b = formatFormaInt(input.creditBefore);
  const n = formatFormaInt(input.amount);
  const s = input.sameAccount ? "true" : "false";
  return `[(rejection-code ${a} ${n} ${s}) (debit-delta ${a} ${n} ${s}) (credit-delta ${a} ${n} ${s}) (next-debit ${a} ${n} ${s}) (next-credit ${a} ${b} ${n} ${s})]`;
}

function buildTransferObservation(input: TransferInput, tuple: unknown): TransferObservation {
  if (!Array.isArray(tuple) || tuple.length !== 5) {
    throw new Error(`Expected 5-element evaluation tuple, got: ${JSON.stringify(tuple)}`);
  }
  const rejectionCode = normalizeInt(tuple[0]);
  const debitDelta = normalizeInt(tuple[1]);
  const creditDelta = normalizeInt(tuple[2]);
  const nextDebit = normalizeInt(tuple[3]);
  const nextCredit = normalizeInt(tuple[4]);

  const outcome = REJECTION_CODE_TO_OUTCOME[rejectionCode];
  if (!outcome) {
    throw new Error(`Unknown rejection-code returned by transition: ${String(rejectionCode)}`);
  }
  const isSuccess = outcome === "Success";
  const postings = isSuccess ? [debitDelta, creditDelta] : [];
  const hostCalls = isSuccess
    ? { attemptedPosts: 1, committedPosts: 1, deltas: [debitDelta, creditDelta] }
    : { attemptedPosts: 0, committedPosts: 0, deltas: [] };

  return {
    key: formatCaseKey(input),
    input,
    outcome,
    debitAfter: nextDebit,
    creditAfter: nextCredit,
    postings,
    hostCalls,
  };
}

function generateGridInputs(): TransferInput[] {
  const inputs: TransferInput[] = [];
  for (const debitBefore of GRID_DEBIT) {
    for (const creditBefore of GRID_CREDIT) {
      for (const amount of GRID_AMOUNT) {
        for (const sameAccount of GRID_SAME) {
          inputs.push({ debitBefore, creditBefore, amount, sameAccount });
        }
      }
    }
  }
  return inputs;
}

const GRID_INPUTS = generateGridInputs();

// AST-span helpers matching examples/verified-ledger/revisions/index.mjs
function isSymbol(node: AstNode | undefined, name: string): boolean {
  return node?.kind === "symbol" && node.value === name;
}

function isIntNode(node: AstNode | undefined, value: number): boolean {
  return node?.kind === "int" && node.value === value;
}

function isListWithHead(node: AstNode | undefined, head: string, arity?: number): node is AstNode & { items: AstNode[] } {
  return (
    node?.kind === "list" &&
    Array.isArray(node.items) &&
    node.items.length > 0 &&
    isSymbol(node.items[0], head) &&
    (arity === undefined || node.items.length === arity)
  );
}

function collectNodes(node: AstNode | undefined, visitor: (n: AstNode) => void): void {
  if (!node || typeof node !== "object") return;
  visitor(node);
  if ("items" in node && Array.isArray(node.items)) {
    for (const child of node.items) collectNodes(child, visitor);
  }
  if ("entries" in node && Array.isArray(node.entries)) {
    for (const entry of node.entries) {
      if (entry?.key) collectNodes(entry.key, visitor);
      if (entry?.value) collectNodes(entry.value, visitor);
    }
  }
}

function applyAstEdits(
  baseSource: string,
  edits: readonly { readonly targetForm: string; readonly select: (body: AstNode) => AstNode[]; readonly replacement: string }[],
): string {
  const parsed = parse({ source: baseSource, sourceId: "transition.lisp" });
  if (parsed.diagnostics.length > 0 || !Array.isArray(parsed.ast)) {
    throw new Error("Failed to parse base transition source.");
  }
  const spans: { startOffset: number; endOffset: number; replacement: string }[] = [];
  for (const edit of edits) {
    const forms = parsed.ast.filter(
      (form) => isListWithHead(form, "define") && form.items.length >= 4 && isSymbol(form.items[1], edit.targetForm),
    );
    if (forms.length !== 1) {
      throw new Error(`Expected unique (define ${edit.targetForm} ...) form, found ${forms.length}.`);
    }
    const body = (forms[0] as AstNode & { items: AstNode[] }).items[3]!;
    const matches = edit.select(body);
    if (matches.length !== 1) {
      throw new Error(`Expected unique AST node match in ${edit.targetForm}, found ${matches.length}.`);
    }
    const span = matches[0]!.span;
    if (!span) {
      throw new Error(`Matched AST node in ${edit.targetForm} is missing a source span.`);
    }
    spans.push({ startOffset: span.startOffset, endOffset: span.endOffset, replacement: edit.replacement });
  }
  spans.sort((a, b) => b.startOffset - a.startOffset);
  let out = baseSource;
  for (const s of spans) {
    out = out.slice(0, s.startOffset) + s.replacement + out.slice(s.endOffset);
  }
  return out;
}

function buildRevisionsFromBase(
  baseSource: string,
  report: Record<string, unknown>,
): Record<LabRevisionId, { readonly parentId: string | null; readonly source: string; readonly sourceSha256: string }> {
  const selectCreditN = (body: AstNode) => {
    const matches: AstNode[] = [];
    collectNodes(body, (node) => {
      if (isListWithHead(node, "if", 4) && isSymbol(node.items[2], "n")) {
        matches.push(node.items[2]!);
      }
    });
    return matches;
  };
  const selectRejectionGt = (body: AstNode) => {
    const matches: AstNode[] = [];
    collectNodes(body, (node) => {
      if (isListWithHead(node, ">", 3) && isSymbol(node.items[1], "n") && isSymbol(node.items[2], "a")) {
        matches.push(node);
      }
    });
    return matches;
  };
  const selectDebitNegN = (body: AstNode) => {
    const matches: AstNode[] = [];
    collectNodes(body, (node) => {
      if (isListWithHead(node, "-", 3) && isIntNode(node.items[1], 0) && isSymbol(node.items[2], "n")) {
        matches.push(node);
      }
    });
    return matches;
  };

  const m1Source = applyAstEdits(baseSource, [
    { targetForm: "credit-delta", select: selectCreditN, replacement: "(- n 1)" },
  ]);
  const m2Source = applyAstEdits(baseSource, [
    { targetForm: "rejection-code", select: selectRejectionGt, replacement: "(>= n a)" },
  ]);
  const m3Source = applyAstEdits(baseSource, [
    { targetForm: "debit-delta", select: selectDebitNegN, replacement: "(- 0 (- n 1))" },
    { targetForm: "credit-delta", select: selectCreditN, replacement: "(- n 1)" },
  ]);

  // Reconstruct repaired revision from the report's validated M1 repair patch in memory only
  let repairedSource = baseSource;
  if (Array.isArray(report.repairAttempts)) {
    const m1Attempt = report.repairAttempts.find(
      (a): a is Record<string, unknown> => isPlainObject(a) && a.revisionId === "M1" && a.status === "repaired" && isPlainObject(a.patch),
    );
    if (m1Attempt && isPlainObject(m1Attempt.patch)) {
      const patch = m1Attempt.patch;
      const span = isPlainObject(patch.span) ? patch.span : undefined;
      if (
        span &&
        typeof span.startOffset === "number" &&
        typeof span.endOffset === "number" &&
        typeof patch.beforeText === "string" &&
        typeof patch.afterText === "string" &&
        m1Source.slice(span.startOffset, span.endOffset) === patch.beforeText
      ) {
        repairedSource = m1Source.slice(0, span.startOffset) + patch.afterText + m1Source.slice(span.endOffset);
      }
    }
  }

  return {
    base: { parentId: null, source: baseSource, sourceSha256: sha256Prefixed(baseSource) },
    M1: { parentId: "base", source: m1Source, sourceSha256: sha256Prefixed(m1Source) },
    M2: { parentId: "base", source: m2Source, sourceSha256: sha256Prefixed(m2Source) },
    M3: { parentId: "base", source: m3Source, sourceSha256: sha256Prefixed(m3Source) },
    repaired: { parentId: "M1", source: repairedSource, sourceSha256: sha256Prefixed(repairedSource) },
  };
}

function isSupportedRevision(rev: string): rev is LabRevisionId {
  return (SUPPORTED_REVISIONS as readonly string[]).includes(rev);
}

function observationsEqual(a: TransferObservation, b: TransferObservation): boolean {
  if (
    a.outcome !== b.outcome ||
    a.debitAfter !== b.debitAfter ||
    a.creditAfter !== b.creditAfter ||
    a.postings.length !== b.postings.length ||
    a.hostCalls.attemptedPosts !== b.hostCalls.attemptedPosts ||
    a.hostCalls.committedPosts !== b.hostCalls.committedPosts
  ) {
    return false;
  }
  for (let i = 0; i < a.postings.length; i++) {
    if (a.postings[i] !== b.postings[i]) return false;
  }
  return true;
}

function isConservationViolation(obs: TransferObservation): boolean {
  if (obs.outcome !== "Success") return false;
  const sumBefore = obs.input.debitBefore + obs.input.creditBefore;
  const sumAfter = obs.debitAfter + obs.creditAfter;
  const postingSum = obs.postings.reduce((acc, v) => acc + v, 0);
  return sumAfter !== sumBefore || postingSum !== 0;
}

interface LabSessionState {
  readonly handle: string;
  readonly report: Record<string, unknown>;
  readonly evidenceHash: string;
  readonly createdAt: number;
  lastAccessAt: number;
  readonly revisions: Record<LabRevisionId, { readonly parentId: string | null; readonly source: string; readonly sourceSha256: string }>;
  readonly envCache: Map<LabRevisionId, unknown>;
  readonly gridCache: Map<LabRevisionId, readonly TransferObservation[]>;
}

function makeAbortCheck(opts?: LabCallOptions): () => LabErrorResult | null {
  const deadline = opts?.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : undefined;
  return () => {
    if (opts?.signal?.aborted) {
      return { ok: false, errorCode: "ABORTED", message: "Operation cancelled via AbortSignal." };
    }
    if (deadline !== undefined && Date.now() > deadline) {
      return { ok: false, errorCode: "TIMEOUT", message: `Operation exceeded timeout of ${opts!.timeoutMs}ms.` };
    }
    return null;
  };
}

export function createLabEngine(options: LabEngineOptions = {}): LabEngine {
  const root = realpathSync(options.root ?? process.cwd());
  const maxReportBytes = options.maxReportBytes ?? MAX_LAB_REPORT_BYTES;
  const maxSessions = options.maxSessions ?? MAX_LAB_SESSIONS;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const now = options.now ?? (() => Date.now());

  const sessions = new Map<string, LabSessionState>();
  let nextHandleSeq = 0;

  function confinePath(candidatePath: string): { readonly ok: true; readonly canonical: string } | LabErrorResult {
    if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) {
      return { ok: false, errorCode: "INVALID_PATH", message: "Report path must be a non-empty string." };
    }
    const absolute = resolve(root, candidatePath);
    const isInside = (target: string) => {
      const rel = relative(root, target);
      return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    if (!isInside(absolute)) {
      return {
        ok: false,
        errorCode: "PATH_OUTSIDE_WORKSPACE",
        message: "Path leaves the configured workspace root.",
      };
    }
    if (!existsSync(absolute)) {
      return { ok: false, errorCode: "FILE_NOT_FOUND", message: `Report file not found: ${candidatePath}` };
    }
    let canonical: string;
    try {
      canonical = realpathSync(absolute);
    } catch {
      return { ok: false, errorCode: "FILE_NOT_FOUND", message: `Unable to resolve path: ${candidatePath}` };
    }
    if (!isInside(canonical)) {
      return {
        ok: false,
        errorCode: "PATH_OUTSIDE_WORKSPACE",
        message: "Resolved symlink target leaves the configured workspace root.",
      };
    }
    return { ok: true, canonical };
  }

  function evictExpired(): void {
    const current = now();
    for (const [handle, session] of sessions.entries()) {
      if (current - session.lastAccessAt > sessionTtlMs) {
        sessions.delete(handle);
      }
    }
  }

  function getSession(handle: string): { readonly ok: true; readonly session: LabSessionState } | LabErrorResult {
    evictExpired();
    if (typeof handle !== "string" || !sessions.has(handle)) {
      return { ok: false, errorCode: "STALE_SESSION", message: `Session handle "${String(handle)}" is invalid, closed, or expired.` };
    }
    const session = sessions.get(handle)!;
    session.lastAccessAt = now();
    return { ok: true, session };
  }

  function resolveBaseTransitionSource(report: Record<string, unknown>): string {
    const expectedHash = isPlainObject(report.sources) ? report.sources.transitionHash : undefined;
    const candidate = resolve(root, "examples/verified-ledger/transition.lisp");
    const rel = relative(root, candidate);
    if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && existsSync(candidate)) {
      try {
        const canonical = realpathSync(candidate);
        const relCanon = relative(root, canonical);
        if (relCanon !== ".." && !relCanon.startsWith(`..${sep}`) && !isAbsolute(relCanon)) {
          const src = readFileSync(canonical, "utf8");
          if (expectedHash === undefined || sha256Prefixed(src) === expectedHash) {
            return src;
          }
        }
      } catch {
        // Fall through to canonical source check.
      }
    }
    if (expectedHash === undefined || sha256Prefixed(CANONICAL_TRANSITION_SOURCE) === expectedHash) {
      return CANONICAL_TRANSITION_SOURCE;
    }
    return CANONICAL_TRANSITION_SOURCE;
  }

  async function loadRevisionEnv(session: LabSessionState, revisionId: LabRevisionId): Promise<unknown> {
    const cached = session.envCache.get(revisionId);
    if (cached) return cached;
    const rev = session.revisions[revisionId];
    // Pure zero-capability evaluation via @forma-language/core/engine
    const result = await evaluate({
      source: rev.source,
      sourceId: `lab:${revisionId}:transition.lisp`,
    });
    if (result.diagnostics.length > 0 || !result.env) {
      const messages = result.diagnostics.map((d) => d.message).join("; ");
      throw new Error(`Failed to evaluate ${revisionId} transition: ${messages || "missing env"}`);
    }
    session.envCache.set(revisionId, result.env);
    return result.env;
  }

  async function evaluateGridForRevision(
    session: LabSessionState,
    revisionId: LabRevisionId,
    checkAbort: () => LabErrorResult | null,
  ): Promise<{ readonly ok: true; readonly observations: readonly TransferObservation[] } | LabErrorResult> {
    const cached = session.gridCache.get(revisionId);
    if (cached) return { ok: true, observations: cached };

    const abortedBefore = checkAbort();
    if (abortedBefore) return abortedBefore;

    const env = await loadRevisionEnv(session, revisionId);
    const observations: TransferObservation[] = [];
    const CHUNK_SIZE = 70; // 5 chunks of 70 = 350 cases, allowing cancellation checks between chunks
    for (let offset = 0; offset < GRID_INPUTS.length; offset += CHUNK_SIZE) {
      const aborted = checkAbort();
      if (aborted) return aborted;

      const slice = GRID_INPUTS.slice(offset, offset + CHUNK_SIZE);
      const batchExpr = `[\n${slice.map((input) => formatCallTuple(input)).join("\n")}\n]`;
      const res = await evaluate({
        source: batchExpr,
        sourceId: `lab:${revisionId}:grid-${offset}.lisp`,
        env: env as NonNullable<Parameters<typeof evaluate>[0]["env"]>,
        stepLimit: Math.max(50_000, slice.length * 2_000),
      });
      if (res.diagnostics.length > 0 || !Array.isArray(res.value) || res.value.length !== slice.length) {
        return {
          ok: false,
          errorCode: "EVALUATION_FAILED",
          message: `Forma evaluator failed on ${revisionId} grid chunk ${offset}.`,
        };
      }
      for (let i = 0; i < slice.length; i++) {
        observations.push(buildTransferObservation(slice[i]!, res.value[i]));
      }
    }

    session.gridCache.set(revisionId, observations);
    return { ok: true, observations };
  }

  return {
    root,

    async openReport(req, opts) {
      const checkAbort = makeAbortCheck(opts);
      const aborted = checkAbort();
      if (aborted) return aborted;

      evictExpired();
      if (sessions.size >= maxSessions) {
        return {
          ok: false,
          errorCode: "MAX_SESSIONS_EXCEEDED",
          message: `Session limit (${maxSessions}) reached. Close an existing session before opening another.`,
        };
      }

      const confined = confinePath(req.path);
      if (!confined.ok) return confined;

      const stat = statSync(confined.canonical);
      if (!stat.isFile()) {
        return { ok: false, errorCode: "INVALID_PATH", message: "Report path must point to a regular file." };
      }
      if (stat.size > maxReportBytes) {
        return {
          ok: false,
          errorCode: "REPORT_TOO_LARGE",
          message: `Report file size (${stat.size} bytes) exceeds maximum allowed (${maxReportBytes} bytes).`,
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(confined.canonical, "utf8"));
      } catch (error) {
        return { ok: false, errorCode: "INVALID_JSON", message: `Failed to parse report JSON: ${String(error)}` };
      }

      const validation = validateRfc0032Report(parsed, {
        ...(req.requireLiveEvidence !== undefined ? { requireLiveEvidence: req.requireLiveEvidence } : {}),
        ...(req.expectedSources !== undefined ? { expectedSources: req.expectedSources } : {}),
      });
      if (!validation.ok) {
        const first = validation.errors[0]!;
        return {
          ok: false,
          errorCode: first.code,
          message: first.message,
          errors: validation.errors,
        };
      }

      const report = parsed as Record<string, unknown>;
      const baseSource = resolveBaseTransitionSource(report);
      const revisions = buildRevisionsFromBase(baseSource, report);
      const handle = `lab-${++nextHandleSeq}-${validation.computedEvidenceHash.slice(7, 15)}`;
      const ts = now();

      sessions.set(handle, {
        handle,
        report,
        evidenceHash: validation.computedEvidenceHash,
        createdAt: ts,
        lastAccessAt: ts,
        revisions,
        envCache: new Map(),
        gridCache: new Map(),
      });

      const revisionObj = report.revision as Record<string, unknown>;
      return {
        ok: true,
        handle,
        evidenceHash: validation.computedEvidenceHash,
        revisionId: String(revisionObj.id),
        sources: report.sources as Record<string, unknown>,
        tools: report.tools as Record<string, unknown>,
        domain: report.domain as Record<string, unknown>,
        unresolvedAssumptions: report.unresolvedAssumptions as readonly string[],
      };
    },

    async selectRevision(req, opts) {
      const checkAbort = makeAbortCheck(opts);
      const aborted = checkAbort();
      if (aborted) return aborted;

      const lookup = getSession(req.handle);
      if (!lookup.ok) return lookup;

      if (!isSupportedRevision(req.revisionId)) {
        return {
          ok: false,
          errorCode: "UNKNOWN_REVISION",
          message: `Unknown revision "${req.revisionId}". Supported: ${SUPPORTED_REVISIONS.join(", ")}.`,
        };
      }

      const { session } = lookup;
      const rev = session.revisions[req.revisionId];

      if (req.revisionId === "base") {
        return {
          ok: true,
          revisionId: "base",
          parentId: rev.parentId,
          sourceSha256: rev.sourceSha256,
          changedCount: 0,
          firstChangedKey: null,
        };
      }

      const baseGrid = await evaluateGridForRevision(session, "base", checkAbort);
      if (!baseGrid.ok) return baseGrid;
      const targetGrid = await evaluateGridForRevision(session, req.revisionId, checkAbort);
      if (!targetGrid.ok) return targetGrid;

      let changedCount = 0;
      let firstChangedKey: string | null = null;
      for (let i = 0; i < baseGrid.observations.length; i++) {
        const b = baseGrid.observations[i]!;
        const t = targetGrid.observations[i]!;
        if (!observationsEqual(b, t)) {
          changedCount++;
          if (firstChangedKey === null) firstChangedKey = b.key;
        }
      }

      return {
        ok: true,
        revisionId: req.revisionId,
        parentId: rev.parentId,
        sourceSha256: rev.sourceSha256,
        changedCount,
        firstChangedKey,
      };
    },

    async inspectLaw(req, opts) {
      const checkAbort = makeAbortCheck(opts);
      const aborted = checkAbort();
      if (aborted) return aborted;

      const lookup = getSession(req.handle);
      if (!lookup.ok) return lookup;

      const { session } = lookup;
      const revisionId = req.revisionId ?? String((session.report.revision as Record<string, unknown>).id);
      if (!isSupportedRevision(revisionId)) {
        return {
          ok: false,
          errorCode: "UNKNOWN_REVISION",
          message: `Unknown revision "${revisionId}". Supported: ${SUPPORTED_REVISIONS.join(", ")}.`,
        };
      }

      let sourceEntries: LabLawEvidenceEntry[];
      if (revisionId === "M1" && isPlainObject(session.report.m1Summary) && Array.isArray(session.report.m1Summary.evidence)) {
        sourceEntries = session.report.m1Summary.evidence as LabLawEvidenceEntry[];
      } else if (revisionId === "base" || revisionId === "repaired") {
        sourceEntries = (session.report.lawEvidence as LabLawEvidenceEntry[]) ?? [];
      } else {
        sourceEntries = [];
      }

      const matches = sourceEntries.filter(
        (entry) => entry.lawId === req.lawId || entry.lawGroup === req.lawId || entry.lawId.startsWith(`${req.lawId}-`),
      );

      if (matches.length === 0 && (revisionId === "base" || revisionId === "repaired" || revisionId === "M1")) {
        return {
          ok: false,
          errorCode: "UNKNOWN_LAW",
          message: `No law evidence found matching "${req.lawId}" for revision "${revisionId}".`,
        };
      }

      return {
        ok: true,
        revisionId,
        lawId: req.lawId,
        entries: matches,
      };
    },

    async replayCase(req, opts) {
      const checkAbort = makeAbortCheck(opts);
      const aborted = checkAbort();
      if (aborted) return aborted;

      const lookup = getSession(req.handle);
      if (!lookup.ok) return lookup;

      if (!isSupportedRevision(req.revisionId)) {
        return {
          ok: false,
          errorCode: "UNKNOWN_REVISION",
          message: `Unknown revision "${req.revisionId}". Supported: ${SUPPORTED_REVISIONS.join(", ")}.`,
        };
      }

      const validated = validateDomainInput(req.input);
      if (!validated.ok) {
        const obs = buildBoundaryDiagnosticObservation(req.input, validated.reason);
        return {
          ok: true,
          revisionId: req.revisionId,
          key: obs.key,
          observation: obs,
        };
      }

      const { session } = lookup;
      const env = await loadRevisionEnv(session, req.revisionId);
      const callExpr = formatCallTuple(validated.input);
      const res = await evaluate({
        source: callExpr,
        sourceId: `lab:${req.revisionId}:replay.lisp`,
        env: env as NonNullable<Parameters<typeof evaluate>[0]["env"]>,
        stepLimit: 10_000,
      });
      if (res.diagnostics.length > 0) {
        return {
          ok: false,
          errorCode: "EVALUATION_FAILED",
          message: res.diagnostics.map((d) => d.message).join("; "),
        };
      }
      const observation = buildTransferObservation(validated.input, res.value);
      return {
        ok: true,
        revisionId: req.revisionId,
        key: observation.key,
        observation,
      };
    },

    async compareRevisions(req, opts) {
      const checkAbort = makeAbortCheck(opts);
      const aborted = checkAbort();
      if (aborted) return aborted;

      const lookup = getSession(req.handle);
      if (!lookup.ok) return lookup;

      if (!isSupportedRevision(req.baseRevisionId)) {
        return {
          ok: false,
          errorCode: "UNKNOWN_REVISION",
          message: `Unknown baseRevisionId "${req.baseRevisionId}".`,
        };
      }
      if (!isSupportedRevision(req.targetRevisionId)) {
        return {
          ok: false,
          errorCode: "UNKNOWN_REVISION",
          message: `Unknown targetRevisionId "${req.targetRevisionId}".`,
        };
      }

      const { session } = lookup;
      const baseGrid = await evaluateGridForRevision(session, req.baseRevisionId, checkAbort);
      if (!baseGrid.ok) return baseGrid;
      const targetGrid = await evaluateGridForRevision(session, req.targetRevisionId, checkAbort);
      if (!targetGrid.ok) return targetGrid;

      let changedCount = 0;
      let firstDiff: RevisionDiffSample | null = null;
      let conservationViolations = 0;

      for (let i = 0; i < baseGrid.observations.length; i++) {
        const b = baseGrid.observations[i]!;
        const t = targetGrid.observations[i]!;
        if (!observationsEqual(b, t)) {
          changedCount++;
          if (firstDiff === null) {
            firstDiff = { key: b.key, input: b.input, base: b, target: t };
          }
        }
        if (isConservationViolation(t)) {
          conservationViolations++;
        }
      }

      return {
        ok: true,
        baseRevisionId: req.baseRevisionId,
        targetRevisionId: req.targetRevisionId,
        changedCount,
        firstDiff,
        conservationViolations,
      };
    },

    async closeSession(req, opts) {
      const checkAbort = makeAbortCheck(opts);
      const aborted = checkAbort();
      if (aborted) return aborted;

      evictExpired();
      if (typeof req.handle !== "string" || !sessions.has(req.handle)) {
        return {
          ok: false,
          errorCode: "STALE_SESSION",
          message: `Session handle "${String(req.handle)}" is invalid, closed, or expired.`,
        };
      }
      sessions.delete(req.handle);
      return { ok: true, handle: req.handle, closed: true };
    },

    dispose() {
      sessions.clear();
    },
  };
}

export const LAB_REPL_HELP_COMMANDS = [
  ":lab open <path>",
  ":lab rev <handle> <rev>",
  ":lab law <handle> <lawId> [rev]",
  ":lab replay <handle> <rev> <a> <b> <n> <s>",
  ":lab compare <handle> <base> <target>",
  ":lab close <handle>",
  ":lab help",
] as const;

function parseStrictIntToken(token: string): number {
  if (!/^-?\d+$/.test(token)) return Number.NaN;
  return Number(token);
}

function parseStrictBoolToken(token: string): boolean | undefined {
  if (token === "true") return true;
  if (token === "false") return false;
  return undefined;
}

/**
 * Dispatches a `:lab ...` REPL command against a read-only `LabEngine` and
 * returns deterministic JSON with parity to the MCP tool handler.
 */
export async function dispatchLabReplCommand(
  lab: LabEngine,
  line: string,
  opts?: LabCallOptions,
): Promise<Record<string, unknown>> {
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens[0] !== ":lab") {
    return { ok: false, errorCode: "INVALID_COMMAND", message: "Expected command starting with :lab." };
  }
  const sub = tokens[1];
  if (!sub || sub === "help") {
    return { ok: true, commands: [...LAB_REPL_HELP_COMMANDS] };
  }

  switch (sub) {
    case "open": {
      if (tokens.length !== 3) {
        return { ok: false, errorCode: "INVALID_COMMAND", message: "Usage: :lab open <path>" };
      }
      return (await lab.openReport({ path: tokens[2]! }, opts)) as unknown as Record<string, unknown>;
    }
    case "rev": {
      if (tokens.length !== 4) {
        return { ok: false, errorCode: "INVALID_COMMAND", message: "Usage: :lab rev <handle> <rev>" };
      }
      return (await lab.selectRevision({ handle: tokens[2]!, revisionId: tokens[3]! }, opts)) as unknown as Record<string, unknown>;
    }
    case "law": {
      if (tokens.length !== 4 && tokens.length !== 5) {
        return { ok: false, errorCode: "INVALID_COMMAND", message: "Usage: :lab law <handle> <lawId> [rev]" };
      }
      return (await lab.inspectLaw(
        {
          handle: tokens[2]!,
          lawId: tokens[3]!,
          ...(tokens[4] !== undefined ? { revisionId: tokens[4] } : {}),
        },
        opts,
      )) as unknown as Record<string, unknown>;
    }
    case "replay": {
      if (tokens.length !== 8) {
        return { ok: false, errorCode: "INVALID_COMMAND", message: "Usage: :lab replay <handle> <rev> <a> <b> <n> <s>" };
      }
      const debitBefore = parseStrictIntToken(tokens[4]!);
      const creditBefore = parseStrictIntToken(tokens[5]!);
      const amount = parseStrictIntToken(tokens[6]!);
      const sameAccount = parseStrictBoolToken(tokens[7]!);
      return (await lab.replayCase(
        {
          handle: tokens[2]!,
          revisionId: tokens[3]!,
          input: { debitBefore, creditBefore, amount, sameAccount },
        },
        opts,
      )) as unknown as Record<string, unknown>;
    }
    case "compare": {
      if (tokens.length !== 5) {
        return { ok: false, errorCode: "INVALID_COMMAND", message: "Usage: :lab compare <handle> <base> <target>" };
      }
      return (await lab.compareRevisions(
        { handle: tokens[2]!, baseRevisionId: tokens[3]!, targetRevisionId: tokens[4]! },
        opts,
      )) as unknown as Record<string, unknown>;
    }
    case "close": {
      if (tokens.length !== 3) {
        return { ok: false, errorCode: "INVALID_COMMAND", message: "Usage: :lab close <handle>" };
      }
      return (await lab.closeSession({ handle: tokens[2]! }, opts)) as unknown as Record<string, unknown>;
    }
    default:
      return {
        ok: false,
        errorCode: "INVALID_COMMAND",
        message: `Unknown :lab subcommand "${sub}". Run ":lab help" for usage.`,
      };
  }
}
