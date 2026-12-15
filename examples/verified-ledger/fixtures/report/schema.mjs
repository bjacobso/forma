import { createHash } from "node:crypto";

export const REPORT_SCHEMA_VERSION = "forma.dual-interpretation.report/v1";

export const EVIDENCE_GRADES = Object.freeze([
  "sampled-agreement",
  "z3-unsat",
  "lean-checked",
  "replayed-counterexample",
  "replayed-witness",
  "unknown",
  "unsupported",
  "timeout",
  "unavailable",
]);

export const PROOF_GRADES = Object.freeze(["z3-unsat", "lean-checked"]);
export const INCONCLUSIVE_GRADES = Object.freeze(["unknown", "unsupported", "timeout", "unavailable"]);
export const VALID_OUTCOMES = Object.freeze([
  "Success",
  "SameAccount",
  "InvalidAmount",
  "InsufficientFunds",
  "BoundaryDiagnostic",
  "HostRefusal",
]);

export const VOLATILE_FIELD_NAMES = Object.freeze([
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
]);

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const NON_SEMANTIC_TOP_KEYS = new Set([
  "evidenceHash",
  "approval",
  "volatile",
  "fixture",
  "fixtureNote",
  "expectedErrorCode",
]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deterministic canonical JSON serialization with lexicographically sorted keys.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",") + "}";
}

/**
 * Extracts only the canonical semantic payload (excluding volatile metadata,
 * test fixture markers, approval wrapper, and evidenceHash itself).
 */
export function extractCanonicalPayload(report) {
  if (!isPlainObject(report)) return {};
  const payload = {};
  for (const key of Object.keys(report)) {
    if (!NON_SEMANTIC_TOP_KEYS.has(key)) {
      payload[key] = report[key];
    }
  }
  return payload;
}

/**
 * Computes the deterministic SHA-256 semantic identity of a report.
 */
export function computeEvidenceHash(report) {
  const payload = extractCanonicalPayload(report);
  const digest = createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
  return `sha256:${digest}`;
}

function scanVolatileFields(node, path, errors) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      scanVolatileFields(node[i], `${path}[${i}]`, errors);
    }
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (VOLATILE_FIELD_NAMES.includes(key)) {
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

/**
 * Validates a normalized dual-interpretation report against RFC 0032.
 *
 * @param {unknown} report
 * @param {{
 *   requireLiveEvidence?: boolean,
 *   expectedSources?: { transitionHash?: string, lawsHash?: string, operationHash?: string },
 * }} [options]
 */
export function validateReport(report, options = {}) {
  const errors = [];
  const push = (code, path, message) => errors.push({ code, path, message });

  if (!isPlainObject(report)) {
    push("INVALID_REPORT_TYPE", "", "Report must be a JSON object.");
    return { ok: false, errors };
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

  // Sources
  if (!isPlainObject(report.sources)) {
    push("MISSING_SOURCES", "sources", "Report must include a sources object with sha256 digests.");
  } else {
    for (const field of ["transitionHash", "lawsHash", "operationHash"]) {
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

  // Revision
  if (!isPlainObject(report.revision) || typeof report.revision.id !== "string" || report.revision.id.length === 0) {
    push("INVALID_REVISION", "revision.id", "Report must include a non-empty revision.id.");
  } else if (report.revision.parentId !== null && typeof report.revision.parentId !== "string") {
    push("INVALID_REVISION", "revision.parentId", "revision.parentId must be a string or null.");
  }

  // Tools
  if (!isPlainObject(report.tools) || typeof report.tools.node !== "string" || typeof report.tools.forma !== "string") {
    push("INVALID_TOOLS", "tools", "Report must record tool versions (at least node and forma).");
  }

  // Domain
  if (!isPlainObject(report.domain)) {
    push("MISSING_DOMAIN", "domain", "Report must declare the admitted input domain and corpus digest.");
  } else {
    if (typeof report.domain.corpusDigest !== "string" || !SHA256_RE.test(report.domain.corpusDigest)) {
      push("INVALID_CORPUS_DIGEST", "domain.corpusDigest", "domain.corpusDigest must be a sha256 digest.");
    }
    if (!Number.isInteger(report.domain.gridCases) || report.domain.gridCases < 1) {
      push("INVALID_DOMAIN", "domain.gridCases", "domain.gridCases must be a positive integer.");
    }
    if (report.domain.singleStepOnly !== true) {
      push("INVALID_DOMAIN", "domain.singleStepOnly", "domain.singleStepOnly must be true for the single-step transfer model.");
    }
  }

  // Outcomes by interpreter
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
        if (!isPlainObject(c) || !VALID_OUTCOMES.includes(c.outcome)) {
          push(
            "INVALID_CASE_OUTCOME",
            `outcomesByInterpreter.${name}.cases[${i}].outcome`,
            `Invalid outcome ${JSON.stringify(c?.outcome)}.`,
          );
        }
      }
    }
  }

  // Law evidence
  if (!Array.isArray(report.lawEvidence) || report.lawEvidence.length === 0) {
    push("EMPTY_EVIDENCE", "lawEvidence", "lawEvidence must be a non-empty array; empty evidence never passes.");
  } else {
    const gradesByObligation = new Map();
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
      if (!EVIDENCE_GRADES.includes(row.grade)) {
        push(
          "UNKNOWN_EVIDENCE_GRADE",
          `${basePath}.grade`,
          `Unrecognized evidence grade ${JSON.stringify(row.grade)}. Allowed: ${EVIDENCE_GRADES.join(", ")}.`,
        );
      } else {
        if (row.grade === "lean-checked" && !Array.isArray(row.axioms)) {
          push("MISSING_AXIOMS", `${basePath}.axioms`, "lean-checked evidence must record its axioms array.");
        }
        if (INCONCLUSIVE_GRADES.includes(row.grade) && (typeof row.reason !== "string" || row.reason.length === 0)) {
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
        const obligationKey = `${row.lawId}::${row.obligationHash}`;
        if (!gradesByObligation.has(obligationKey)) {
          gradesByObligation.set(obligationKey, new Set());
        }
        gradesByObligation.get(obligationKey).add(row.grade);
      }
    }

    // Contradiction check: proof + replayed-counterexample for the same obligation stops the gate.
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

  // Effect traces, model replay, repair attempts, unresolved assumptions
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

  // Scan canonical semantic payload for leaked volatile fields
  const canonicalPayload = extractCanonicalPayload(report);
  scanVolatileFields(canonicalPayload, "", errors);

  // Evidence hash verification
  const computedEvidenceHash = computeEvidenceHash(report);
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

  // Approval binding check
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

  return {
    ok: errors.length === 0,
    errors,
    computedEvidenceHash,
  };
}
