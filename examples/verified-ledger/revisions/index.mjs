/**
 * Card 2C · Validated syntax-node mutations for examples/verified-ledger.
 *
 * Builds M1, M2, and M3 from `transition.lisp` using Forma's real parser/AST
 * spans and validates the base SHA-256 digest before applying any edit.
 * Rejects stale base digests, ambiguous matches, missing targets, and no-op
 * edits with explicit coded errors.
 */

import { createHash } from "node:crypto";
import { FROZEN_G1_HASHES, REVISION_IDS } from "../contract.ts";

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const { parse, typecheck } = await loadPackage(
  "@forma-language/forma",
  "../../../packages/forma/dist/index.mjs",
);

export class RevisionError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "RevisionError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function computeSha256(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function normalizeExpectedDigest(expectedBaseSha256) {
  if (expectedBaseSha256 === null) {
    return null;
  }
  if (expectedBaseSha256 === undefined) {
    return FROZEN_G1_HASHES.transitionSha256;
  }
  if (typeof expectedBaseSha256 !== "string") {
    throw new RevisionError(
      "STALE_BASE_DIGEST",
      `expectedBaseSha256 must be a sha256 string or null, got ${typeof expectedBaseSha256}.`,
    );
  }
  if (/^[0-9a-f]{64}$/.test(expectedBaseSha256)) {
    return `sha256:${expectedBaseSha256}`;
  }
  return expectedBaseSha256;
}

function isSymbol(node, name) {
  return node?.kind === "symbol" && node.value === name;
}

function isInt(node, value) {
  return node?.kind === "int" && node.value === value;
}

function isListWithHead(node, headName, arity = undefined) {
  return (
    node?.kind === "list" &&
    Array.isArray(node.items) &&
    node.items.length > 0 &&
    isSymbol(node.items[0], headName) &&
    (arity === undefined || node.items.length === arity)
  );
}

function collectNodes(node, visitor) {
  if (!node || typeof node !== "object") return;
  visitor(node);
  if (Array.isArray(node.items)) {
    for (const child of node.items) {
      collectNodes(child, visitor);
    }
  }
  if (Array.isArray(node.entries)) {
    for (const entry of node.entries) {
      if (entry?.key) collectNodes(entry.key, visitor);
      if (entry?.value) collectNodes(entry.value, visitor);
    }
  }
}

function findDefineForms(ast, formName) {
  const matches = [];
  for (const form of ast) {
    if (isListWithHead(form, "define") && form.items.length >= 4 && isSymbol(form.items[1], formName)) {
      matches.push(form);
    }
  }
  return matches;
}

function selectCreditSuccessBranchN(bodyNode) {
  const matches = [];
  collectNodes(bodyNode, (node) => {
    if (isListWithHead(node, "if", 4) && isSymbol(node.items[2], "n")) {
      matches.push(node.items[2]);
    }
  });
  return matches;
}

function selectRejectionGtNode(bodyNode) {
  const matches = [];
  collectNodes(bodyNode, (node) => {
    if (isListWithHead(node, ">", 3) && isSymbol(node.items[1], "n") && isSymbol(node.items[2], "a")) {
      matches.push(node);
    }
  });
  return matches;
}

function selectDebitNegNNode(bodyNode) {
  const matches = [];
  collectNodes(bodyNode, (node) => {
    if (isListWithHead(node, "-", 3) && isInt(node.items[1], 0) && isSymbol(node.items[2], "n")) {
      matches.push(node);
    }
  });
  return matches;
}

function freezeSpan(span) {
  return Object.freeze({
    sourceId: span.sourceId,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
    startLine: span.startLine,
    startColumn: span.startColumn,
  });
}

export const MUTANT_SPECS = Object.freeze({
  M1: Object.freeze({
    id: "M1",
    name: "lost-cent",
    description: "In (define credit-delta ...), replace the success branch expression n with (- n 1).",
    edits: Object.freeze([
      Object.freeze({
        targetForm: "credit-delta",
        selectNodes: selectCreditSuccessBranchN,
        replacement: "(- n 1)",
      }),
    ]),
  }),
  M2: Object.freeze({
    id: "M2",
    name: "equality-boundary",
    description: "In (define rejection-code ...), replace (> n a) with (>= n a).",
    edits: Object.freeze([
      Object.freeze({
        targetForm: "rejection-code",
        selectNodes: selectRejectionGtNode,
        replacement: "(>= n a)",
      }),
    ]),
  }),
  M3: Object.freeze({
    id: "M3",
    name: "wrong-amount-conserved",
    description:
      "In (define debit-delta ...), replace (- 0 n) with (- 0 (- n 1)), and in (define credit-delta ...), replace n with (- n 1).",
    edits: Object.freeze([
      Object.freeze({
        targetForm: "debit-delta",
        selectNodes: selectDebitNegNNode,
        replacement: "(- 0 (- n 1))",
      }),
      Object.freeze({
        targetForm: "credit-delta",
        selectNodes: selectCreditSuccessBranchN,
        replacement: "(- n 1)",
      }),
    ]),
  }),
});

/**
 * Applies validated AST syntax-node edits against a Forma source string.
 * Rejects stale base digests, parse errors, missing targets, ambiguous matches,
 * overlapping spans, no-op edits, and invalid mutated output.
 */
export function applySyntaxNodeEdits(baseSource, editSpecs, options = {}) {
  if (typeof baseSource !== "string" || baseSource.length === 0) {
    throw new RevisionError("INVALID_BASE_SOURCE", "baseSource must be a non-empty string.");
  }
  if (!Array.isArray(editSpecs) || editSpecs.length === 0) {
    throw new RevisionError("EMPTY_EDITS", "editSpecs must be a non-empty array.");
  }

  const sourceId = options.sourceId ?? "transition.lisp";
  const baseSha256 = computeSha256(baseSource);
  const expected = normalizeExpectedDigest(options.expectedBaseSha256);

  if (expected !== null && baseSha256 !== expected) {
    throw new RevisionError(
      "STALE_BASE_DIGEST",
      `Base source digest ${baseSha256} does not match expected ${expected}.`,
      { actual: baseSha256, expected },
    );
  }

  const parsed = parse({ source: baseSource, sourceId });
  if (parsed.diagnostics.length > 0 || !Array.isArray(parsed.ast)) {
    const messages = parsed.diagnostics.map((d) => d.message).join("; ");
    throw new RevisionError(
      "PARSE_FAILED",
      `Failed to parse base source "${sourceId}": ${messages || "no AST produced"}`,
      { diagnostics: parsed.diagnostics },
    );
  }

  const resolvedEdits = [];
  for (const spec of editSpecs) {
    if (!spec || typeof spec.targetForm !== "string" || typeof spec.replacement !== "string") {
      throw new RevisionError(
        "INVALID_EDIT_SPEC",
        "Each edit spec must provide targetForm (string) and replacement (string).",
      );
    }

    const replacementParsed = parse({
      source: spec.replacement,
      sourceId: `${sourceId}:replacement`,
    });
    if (replacementParsed.diagnostics.length > 0 || !replacementParsed.ast || replacementParsed.ast.length !== 1) {
      throw new RevisionError(
        "INVALID_REPLACEMENT_SYNTAX",
        `Replacement "${spec.replacement}" for ${spec.targetForm} is not a single valid Forma expression.`,
        { diagnostics: replacementParsed.diagnostics },
      );
    }

    const defineForms = findDefineForms(parsed.ast, spec.targetForm);
    if (defineForms.length === 0) {
      throw new RevisionError(
        "MISSING_TARGET_NODE",
        `Target form (define ${spec.targetForm} ...) not found in ${sourceId}.`,
        { targetForm: spec.targetForm },
      );
    }
    if (defineForms.length > 1) {
      throw new RevisionError(
        "AMBIGUOUS_TARGET_NODE",
        `Ambiguous target form: found ${defineForms.length} definitions of (define ${spec.targetForm} ...) in ${sourceId}.`,
        { targetForm: spec.targetForm, matchCount: defineForms.length },
      );
    }

    const bodyNode = defineForms[0].items[3];
    let matchedNodes;
    if (typeof spec.selectNodes === "function") {
      matchedNodes = spec.selectNodes(bodyNode);
    } else if (typeof spec.matchNode === "function") {
      matchedNodes = [];
      collectNodes(bodyNode, (node) => {
        if (spec.matchNode(node)) {
          matchedNodes.push(node);
        }
      });
    } else {
      throw new RevisionError(
        "INVALID_EDIT_SPEC",
        `Edit spec for ${spec.targetForm} must provide selectNodes or matchNode.`,
      );
    }

    if (matchedNodes.length === 0) {
      throw new RevisionError(
        "MISSING_TARGET_NODE",
        `Target syntax node not found inside (define ${spec.targetForm} ...).`,
        { targetForm: spec.targetForm },
      );
    }
    if (matchedNodes.length > 1) {
      throw new RevisionError(
        "AMBIGUOUS_TARGET_NODE",
        `Ambiguous target syntax node inside (define ${spec.targetForm} ...): found ${matchedNodes.length} matches.`,
        { targetForm: spec.targetForm, matchCount: matchedNodes.length },
      );
    }

    const targetNode = matchedNodes[0];
    const span = targetNode.span;
    if (
      !span ||
      !Number.isInteger(span.startOffset) ||
      !Number.isInteger(span.endOffset) ||
      span.startOffset < 0 ||
      span.endOffset <= span.startOffset ||
      span.endOffset > baseSource.length
    ) {
      throw new RevisionError(
        "INVALID_AST_SPAN",
        `Invalid AST span on target node in ${spec.targetForm}: ${JSON.stringify(span)}`,
      );
    }

    const beforeText = baseSource.slice(span.startOffset, span.endOffset);
    const afterText = spec.replacement;
    if (beforeText === afterText) {
      throw new RevisionError(
        "NOOP_EDIT",
        `No-op edit rejected in ${spec.targetForm}: beforeText and afterText are both "${beforeText}".`,
        { targetForm: spec.targetForm, beforeText, afterText },
      );
    }

    resolvedEdits.push(
      Object.freeze({
        targetForm: spec.targetForm,
        span: freezeSpan(span),
        beforeText,
        afterText,
      }),
    );
  }

  // Verify non-overlapping spans and apply from right to left so earlier offsets remain exact.
  const sortedByStart = [...resolvedEdits].sort((a, b) => a.span.startOffset - b.span.startOffset);
  for (let i = 1; i < sortedByStart.length; i++) {
    const prev = sortedByStart[i - 1];
    const curr = sortedByStart[i];
    if (curr.span.startOffset < prev.span.endOffset) {
      throw new RevisionError(
        "OVERLAPPING_EDITS",
        `Overlapping AST spans between ${prev.targetForm} and ${curr.targetForm}.`,
      );
    }
  }

  let mutatedSource = baseSource;
  for (let i = sortedByStart.length - 1; i >= 0; i--) {
    const edit = sortedByStart[i];
    mutatedSource =
      mutatedSource.slice(0, edit.span.startOffset) +
      edit.afterText +
      mutatedSource.slice(edit.span.endOffset);
  }

  const mutatedSha256 = computeSha256(mutatedSource);
  if (mutatedSha256 === baseSha256) {
    throw new RevisionError("NOOP_EDIT", "Applied edits produced identical source digest.");
  }

  const mutatedSourceId = options.mutatedSourceId ?? `${sourceId}:mutated`;
  const reparsed = parse({ source: mutatedSource, sourceId: mutatedSourceId });
  if (reparsed.diagnostics.length > 0) {
    throw new RevisionError(
      "MUTANT_INVALID_SYNTAX",
      `Mutated source failed to parse: ${reparsed.diagnostics.map((d) => d.message).join("; ")}`,
      { diagnostics: reparsed.diagnostics },
    );
  }

  const checked = typecheck({ source: mutatedSource, sourceId: mutatedSourceId });
  if (checked.diagnostics.length > 0) {
    throw new RevisionError(
      "MUTANT_TYPECHECK_FAILED",
      `Mutated source failed typecheck: ${checked.diagnostics.map((d) => d.message).join("; ")}`,
      { diagnostics: checked.diagnostics },
    );
  }

  return Object.freeze({
    baseSha256,
    source: mutatedSource,
    sha256: mutatedSha256,
    edits: Object.freeze(resolvedEdits),
  });
}

/**
 * Builds a single named revision ("base", "M1", "M2", or "M3") from `baseSource`.
 * Validates `expectedBaseSha256` (defaults to `FROZEN_G1_HASHES.transitionSha256`).
 */
export function buildRevision(baseSource, revisionId, options = {}) {
  if (typeof baseSource !== "string" || baseSource.length === 0) {
    throw new RevisionError("INVALID_BASE_SOURCE", "baseSource must be a non-empty string.");
  }
  if (!REVISION_IDS.includes(revisionId)) {
    throw new RevisionError(
      "UNKNOWN_REVISION_ID",
      `Unknown revisionId "${String(revisionId)}". Expected one of: ${REVISION_IDS.join(", ")}.`,
      { revisionId },
    );
  }

  const baseSha256 = computeSha256(baseSource);
  const expected = normalizeExpectedDigest(options.expectedBaseSha256);
  if (expected !== null && baseSha256 !== expected) {
    throw new RevisionError(
      "STALE_BASE_DIGEST",
      `Base source digest ${baseSha256} does not match expected ${expected}.`,
      { actual: baseSha256, expected },
    );
  }

  if (revisionId === "base") {
    const parsed = parse({ source: baseSource, sourceId: "transition.lisp" });
    if (parsed.diagnostics.length > 0) {
      throw new RevisionError(
        "PARSE_FAILED",
        `Failed to parse base source: ${parsed.diagnostics.map((d) => d.message).join("; ")}`,
        { diagnostics: parsed.diagnostics },
      );
    }
    return Object.freeze({
      id: "base",
      parentId: null,
      baseSha256,
      source: baseSource,
      sha256: baseSha256,
      edits: Object.freeze([]),
    });
  }

  const spec = MUTANT_SPECS[revisionId];
  const applied = applySyntaxNodeEdits(baseSource, spec.edits, {
    ...options,
    expectedBaseSha256: expected,
    mutatedSourceId: `${revisionId}.lisp`,
  });

  return Object.freeze({
    id: revisionId,
    parentId: "base",
    baseSha256: applied.baseSha256,
    source: applied.source,
    sha256: applied.sha256,
    edits: applied.edits,
  });
}

/**
 * Builds all canonical revisions (`base`, `M1`, `M2`, `M3`) from `baseSource`.
 */
export function buildAllRevisions(baseSource, options = {}) {
  const result = {};
  for (const id of REVISION_IDS) {
    result[id] = buildRevision(baseSource, id, options);
  }
  return Object.freeze(result);
}
