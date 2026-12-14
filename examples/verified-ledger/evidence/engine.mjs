/**
 * Domain-agnostic evidence & revision verification engine.
 *
 * Strictly binds every piece of solver evidence to the exact triple:
 *   (revisionSha256, obligationHash, backend)
 *
 * Zero domain vocabulary lives here: any Forma transition/policy + symbolic laws
 * pair (verified-ledger, api-quota-policy, etc.) validates through the same API.
 */

import { createHash } from "node:crypto";

async function loadPublicForma(specifier, workspaceDistFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceDistFallback, import.meta.url));
  }
}

const { elaborateSymbolicProgram, smtBackend, verifyWithBackends } =
  await loadPublicForma(
    "@forma-language/forma/verification",
    "../../../packages/forma/dist/verification.mjs",
  );
const SYMBOLIC_SEMANTICS_VERSION = "symbolic-semantics/v2";
const SYMBOLIC_SOURCE_HASH_VERSION = "symbolic-source:v1";
const { createLeanBackend, createZ3CliAdapter } = await loadPublicForma(
  "@forma-language/forma/node",
  "../../../packages/forma/dist/node.mjs",
);

export const SHA256_PREFIX_RE = /^sha256:[0-9a-f]{64}$/;

export function sha256Digest(text) {
  if (typeof text !== "string") {
    throw new TypeError("sha256Digest requires a string input.");
  }
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function normalizeSha256(digest) {
  if (typeof digest !== "string" || digest.length === 0) {
    return "";
  }
  return digest.startsWith("sha256:") ? digest : `sha256:${digest}`;
}

/**
 * Create an immutable Revision object bound to its exact UTF-8 source digest.
 */
export function createRevision({ id, parentId = null, source, edits = [] }) {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new TypeError("Revision id must be a non-empty string.");
  }
  if (typeof source !== "string" || source.length === 0) {
    throw new TypeError(`Revision "${id}" source must be a non-empty string.`);
  }
  return Object.freeze({
    id,
    parentId,
    source,
    sourceSha256: sha256Digest(source),
    edits: Object.freeze(edits.map((e) => Object.freeze({ ...e }))),
  });
}

/**
 * Strictly validate and apply a repair patch in memory.
 *
 * Checks:
 *  1. Patch structure & required digest fields (REPAIR_UNAVAILABLE)
 *  2. Exact brokenSourceSha256 match against brokenSource (STALE_BASE_DIGEST)
 *  3. Exact span bounds and beforeText match (PATCH_SPAN_MISMATCH)
 *  4. Exact repairedSourceSha256 match against resulting text (PATCH_DIGEST_MISMATCH)
 */
export function verifyRepairPatch(brokenSource, patch) {
  if (typeof brokenSource !== "string" || brokenSource.length === 0) {
    return {
      ok: false,
      errorCode: "REPAIR_UNAVAILABLE",
      message: "Broken source must be a non-empty string.",
    };
  }
  if (!patch || typeof patch !== "object") {
    return {
      ok: false,
      errorCode: "REPAIR_UNAVAILABLE",
      message: "Repair patch is missing or invalid.",
    };
  }

  const brokenExpected = normalizeSha256(patch.brokenSourceSha256);
  const repairedExpected = normalizeSha256(patch.repairedSourceSha256);
  if (
    !SHA256_PREFIX_RE.test(brokenExpected) ||
    !SHA256_PREFIX_RE.test(repairedExpected) ||
    typeof patch.beforeText !== "string" ||
    typeof patch.afterText !== "string" ||
    !patch.span ||
    typeof patch.span !== "object"
  ) {
    return {
      ok: false,
      errorCode: "REPAIR_UNAVAILABLE",
      message:
        "Repair patch must include valid brokenSourceSha256, repairedSourceSha256, span, beforeText, and afterText.",
    };
  }

  const actualBrokenSha256 = sha256Digest(brokenSource);
  if (actualBrokenSha256 !== brokenExpected) {
    return {
      ok: false,
      errorCode: "STALE_BASE_DIGEST",
      message: `Broken source digest mismatch: expected ${brokenExpected}, got ${actualBrokenSha256}.`,
      expected: brokenExpected,
      actual: actualBrokenSha256,
    };
  }

  const { startOffset, endOffset } = patch.span;
  if (
    !Number.isInteger(startOffset) ||
    !Number.isInteger(endOffset) ||
    startOffset < 0 ||
    endOffset < startOffset ||
    endOffset > brokenSource.length
  ) {
    return {
      ok: false,
      errorCode: "PATCH_SPAN_MISMATCH",
      message: `Repair patch span [${String(startOffset)}, ${String(endOffset)}) is out of bounds.`,
    };
  }

  const slice = brokenSource.slice(startOffset, endOffset);
  if (slice !== patch.beforeText) {
    return {
      ok: false,
      errorCode: "PATCH_SPAN_MISMATCH",
      message: `Repair patch beforeText mismatch at [${startOffset}, ${endOffset}): expected ${JSON.stringify(patch.beforeText)}, got ${JSON.stringify(slice)}.`,
    };
  }

  const repairedSource =
    brokenSource.slice(0, startOffset) +
    patch.afterText +
    brokenSource.slice(endOffset);
  const actualRepairedSha256 = sha256Digest(repairedSource);

  if (actualRepairedSha256 !== repairedExpected) {
    return {
      ok: false,
      errorCode: "PATCH_DIGEST_MISMATCH",
      message: `Repaired source digest mismatch: expected ${repairedExpected}, got ${actualRepairedSha256}.`,
      expected: repairedExpected,
      actual: actualRepairedSha256,
    };
  }

  return {
    ok: true,
    brokenSourceSha256: actualBrokenSha256,
    repairedSource,
    repairedSourceSha256: actualRepairedSha256,
  };
}

/**
 * Compute the canonical composite key for an evidence record.
 */
export function evidenceKey(revisionSha256, obligationHash, backend) {
  return `${normalizeSha256(revisionSha256)}::${normalizeSha256(obligationHash)}::${backend}`;
}

/**
 * Create a strict content-addressed EvidenceStore keyed by
 * (revisionSha256, obligationHash, backend).
 *
 * inspectLaw(revision, lawId) NEVER falls back to another revision's proofs.
 */
export function createEvidenceStore() {
  const entries = new Map();

  function recordEvidence(row) {
    if (!row || typeof row !== "object") {
      throw new TypeError("Evidence row must be an object.");
    }
    const revisionSha256 = normalizeSha256(row.revisionSha256);
    const obligationHash = normalizeSha256(row.obligationHash);
    const backend = row.backend;
    if (!SHA256_PREFIX_RE.test(revisionSha256)) {
      throw new TypeError(`Invalid revisionSha256: ${String(row.revisionSha256)}`);
    }
    if (!SHA256_PREFIX_RE.test(obligationHash)) {
      throw new TypeError(`Invalid obligationHash: ${String(row.obligationHash)}`);
    }
    if (typeof backend !== "string" || backend.length === 0) {
      throw new TypeError("Evidence backend must be a non-empty string.");
    }
    if (typeof row.lawId !== "string" || row.lawId.length === 0) {
      throw new TypeError("Evidence lawId must be a non-empty string.");
    }
    const key = evidenceKey(revisionSha256, obligationHash, backend);
    const frozen = Object.freeze({
      ...row,
      revisionSha256,
      obligationHash,
      backend,
    });
    entries.set(key, frozen);
    return frozen;
  }

  function recordMany(rows) {
    return rows.map((row) => recordEvidence(row));
  }

  function getForRevision(revision) {
    const revSha = normalizeSha256(
      typeof revision === "string" ? revision : revision?.sourceSha256,
    );
    if (!SHA256_PREFIX_RE.test(revSha)) {
      return [];
    }
    const out = [];
    for (const row of entries.values()) {
      if (row.revisionSha256 === revSha) {
        out.push(row);
      }
    }
    return out;
  }

  /**
   * Inspect law evidence strictly for the exact revision.sourceSha256.
   * Never falls back to parent or base revision proofs.
   */
  function inspectLaw(revision, lawId) {
    if (typeof lawId !== "string" || lawId.trim().length === 0) {
      return {
        ok: false,
        errorCode: "UNKNOWN_LAW",
        message: "lawId must be a non-empty string.",
      };
    }
    const revSha = normalizeSha256(
      typeof revision === "string" ? revision : revision?.sourceSha256,
    );
    if (!SHA256_PREFIX_RE.test(revSha)) {
      return {
        ok: false,
        errorCode: "EVIDENCE_UNAVAILABLE",
        message: "Revision does not carry a valid sourceSha256.",
      };
    }

    const revRows = getForRevision(revSha);
    if (revRows.length === 0) {
      const label = typeof revision === "object" && revision?.id ? revision.id : revSha;
      return {
        ok: false,
        errorCode: "EVIDENCE_UNAVAILABLE",
        message: `No solver evidence is bound to revision "${label}" (${revSha}).`,
        revisionSha256: revSha,
      };
    }

    const matched = revRows.filter(
      (row) =>
        row.lawId === lawId ||
        row.lawGroup === lawId ||
        row.lawId.startsWith(`${lawId}-`),
    );

    if (matched.length === 0) {
      return {
        ok: false,
        errorCode: "UNKNOWN_LAW",
        message: `No law evidence matching "${lawId}" for revision digest ${revSha}.`,
        revisionSha256: revSha,
      };
    }

    return {
      ok: true,
      revisionId: typeof revision === "object" ? revision.id ?? null : null,
      revisionSha256: revSha,
      lawId,
      evidence: matched.map((r) => structuredClone(r)),
    };
  }

  function size() {
    return entries.size;
  }

  return Object.freeze({
    recordEvidence,
    recordMany,
    getForRevision,
    inspectLaw,
    size,
  });
}

/**
 * Independently reconstruct exact (lawId -> sha256 obligationHash) bindings from
 * a revision's actual transition source and laws source, using the exact same
 * canonical hash formula as `verifyWithBackends`.
 */
export function computeRevisionObligationHashes({
  transitionSource,
  lawsSource,
  sourceId = "examples/verified-ledger/laws.lisp",
}) {
  const normalizedTransition = transitionSource.endsWith("\n")
    ? transitionSource
    : `${transitionSource}\n`;
  const composedSource = `${normalizedTransition}\n${lawsSource}`;
  const program = elaborateSymbolicProgram(composedSource, { sourceId });
  if (!program.ok) {
    return {
      ok: false,
      errorCode: "OBLIGATION_ELABORATION_FAILED",
      message: `Symbolic elaboration failed: ${program.diagnostics.map((d) => d.message).join("; ")}`,
    };
  }
  const sourceHex = createHash("sha256").update(composedSource, "utf8").digest("hex");
  const sourceHash = `${SYMBOLIC_SOURCE_HASH_VERSION}:${sourceHex}`;
  const hashes = new Map();
  for (const obligation of program.obligations) {
    const obHex = createHash("sha256")
      .update(JSON.stringify([SYMBOLIC_SEMANTICS_VERSION, sourceHash, obligation]), "utf8")
      .digest("hex");
    hashes.set(obligation.name, `sha256:${obHex}`);
  }
  return { ok: true, hashes };
}

/**
 * Strictly ingest externally supplied recorded evidence rows into an EvidenceStore.
 *
 * Refuses missing identities (NEVER stamps revisionSha256 or synthesizes
 * obligationHash) and requires every row to match both the target revision's
 * exact source digest and its independently reconstructed obligation hash.
 */
export function ingestRecordedEvidence(
  store,
  rows,
  { expectedRevisionSha256, expectedObligationHashes, revisionId },
) {
  const normalizedExpectedRev = normalizeSha256(expectedRevisionSha256);
  if (!SHA256_PREFIX_RE.test(normalizedExpectedRev)) {
    return {
      ok: false,
      errorCode: "EVIDENCE_IDENTITY_MISSING",
      message: `Invalid expectedRevisionSha256 for revision "${String(revisionId)}".`,
    };
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      ok: false,
      errorCode: "EVIDENCE_UNAVAILABLE",
      message: `No recorded evidence rows provided for revision "${String(revisionId)}".`,
    };
  }

  const validated = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") {
      return {
        ok: false,
        errorCode: "EVIDENCE_IDENTITY_MISSING",
        message: `Recorded evidence row [${i}] for revision "${String(revisionId)}" is not an object.`,
      };
    }
    const rowRevSha = normalizeSha256(row.revisionSha256);
    const rowObHash = normalizeSha256(row.obligationHash);
    if (!SHA256_PREFIX_RE.test(rowRevSha) || !SHA256_PREFIX_RE.test(rowObHash)) {
      return {
        ok: false,
        errorCode: "EVIDENCE_IDENTITY_MISSING",
        message: `Recorded evidence row [${i}] (${String(row.lawId)}) for revision "${String(revisionId)}" is missing valid revisionSha256 or obligationHash.`,
      };
    }
    if (rowRevSha !== normalizedExpectedRev) {
      return {
        ok: false,
        errorCode: "EVIDENCE_REVISION_MISMATCH",
        message: `Recorded evidence row [${i}] (${row.lawId}) is bound to ${rowRevSha}, not revision "${String(revisionId)}" (${normalizedExpectedRev}).`,
        expected: normalizedExpectedRev,
        actual: rowRevSha,
      };
    }
    const expectedObHash = expectedObligationHashes.get(row.lawId);
    if (!expectedObHash || rowObHash !== expectedObHash) {
      return {
        ok: false,
        errorCode: "EVIDENCE_OBLIGATION_MISMATCH",
        message: `Recorded evidence row [${i}] (${row.lawId}) obligationHash ${rowObHash} does not match independently reconstructed obligation ${String(expectedObHash ?? "missing")} for revision "${String(revisionId)}".`,
        expected: expectedObHash ?? null,
        actual: rowObHash,
      };
    }
    validated.push({
      ...row,
      revisionId,
      revisionSha256: rowRevSha,
      obligationHash: rowObHash,
      provenance: "recorded-report",
    });
  }

  for (const row of validated) {
    store.recordEvidence(row);
  }
  return { ok: true, count: validated.length };
}

function classifyUnknownGrade(reason) {
  const text = typeof reason === "string" ? reason : "";
  if (/ENOENT|unavailable|not found|spawn .* ENOENT/i.test(text)) {
    return "unavailable";
  }
  if (/timed?\s*out|timeout|SIGKILL/i.test(text)) {
    return "timeout";
  }
  return "unknown";
}

function mapAnswerToGrade(answer, backendName) {
  switch (answer.status) {
    case "unsat":
      return backendName === "lean" ? "unknown" : "z3-unsat";
    case "checked":
      return "lean-checked";
    case "counterexample":
      return answer.revalidated === true ? "replayed-counterexample" : "unknown";
    case "witness":
      return answer.revalidated === true ? "replayed-witness" : "unknown";
    case "unsupported":
      return "unsupported";
    case "unknown":
    default:
      return classifyUnknownGrade(answer.reason);
  }
}

/**
 * Domain-agnostic symbolic verification of any Revision against any symbolic laws source.
 * Returns Evidence rows strictly bound to (revision.sourceSha256, obligationHash, backend).
 */
export async function verifyDomainRevision({
  revision,
  lawsSource,
  lawsFile = "laws.lisp",
  includeZ3 = true,
  includeLean = true,
  z3Path = "z3",
  leanPath = "lean",
  timeoutMs = 15_000,
  store = null,
}) {
  const normalizedBase = revision.source.endsWith("\n")
    ? revision.source
    : `${revision.source}\n`;
  const baseLines = normalizedBase.split("\n").length - 1;
  const lawsStartLine = baseLines + 2;
  const composedSource = `${normalizedBase}\n${lawsSource}`;

  const program = elaborateSymbolicProgram(composedSource, { sourceId: lawsFile });
  if (!program.ok) {
    return {
      ok: false,
      error: `Symbolic elaboration failed: ${program.diagnostics.map((d) => d.message).join("; ")}`,
      diagnostics: program.diagnostics,
      evidence: [],
    };
  }

  const backends = [];
  if (includeZ3) {
    backends.push(smtBackend(createZ3CliAdapter({ binary: z3Path, timeoutMs })));
  }
  if (includeLean) {
    backends.push(createLeanBackend({ binary: leanPath, timeoutMs }));
  }

  const report = await verifyWithBackends(composedSource, backends, {
    sourceId: lawsFile,
    timeoutMs,
  });

  const obligationByName = new Map(program.obligations.map((ob) => [ob.name, ob]));
  const evidence = [];

  for (const row of report.evidence) {
    const lawName = row.name ?? row.obligation;
    const ob = obligationByName.get(lawName);
    const composedStart = ob?.span?.startLine ?? row.span?.startLine ?? lawsStartLine;
    let composedEnd = ob?.span?.endLine ?? row.span?.endLine ?? composedStart;
    if (
      composedEnd === composedStart &&
      typeof ob?.span?.startOffset === "number" &&
      typeof ob?.span?.endOffset === "number" &&
      ob.span.endOffset > ob.span.startOffset
    ) {
      const spanSlice = composedSource.slice(ob.span.startOffset, ob.span.endOffset);
      const newlineCount = (spanSlice.match(/\n/g) ?? []).length;
      composedEnd = composedStart + newlineCount;
    }
    const startLine = Math.max(1, composedStart - lawsStartLine + 1);
    const endLine = Math.max(startLine, composedEnd - lawsStartLine + 1);

    const obligationHash = row.obligationHash
      ? normalizeSha256(row.obligationHash)
      : sha256Digest(`${revision.sourceSha256}:${lawName}:${row.answer?.artifact ?? row.backend}`);
    const record = Object.freeze({
      revisionId: revision.id,
      revisionSha256: revision.sourceSha256,
      lawId: lawName,
      obligationHash,
      backend: row.backend,
      grade: mapAnswerToGrade(row.answer, row.backend),
      status: row.answer.status,
      span: Object.freeze({ file: lawsFile, startLine, endLine }),
      ...(row.answer.status === "counterexample" || row.answer.status === "witness"
        ? { model: row.answer.model, revalidated: row.answer.revalidated === true }
        : {}),
      ...(row.answer.status === "checked" && Array.isArray(row.answer.axioms)
        ? { axioms: [...row.answer.axioms] }
        : {}),
    });
    evidence.push(record);
    if (store) {
      store.recordEvidence(record);
    }
  }

  return {
    ok: true,
    revisionId: revision.id,
    revisionSha256: revision.sourceSha256,
    lawsSha256: sha256Digest(lawsSource),
    evidence,
  };
}
