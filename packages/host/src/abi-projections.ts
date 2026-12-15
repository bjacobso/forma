import type { Diagnostic, TypeProjection } from "./types.js";
import {
  SEMANTIC_GRAPH_DIGEST_PREFIX,
  SEMANTIC_MAX_VALUE_DEPTH,
  SEMANTIC_PROFILE_DIGEST_PREFIX,
  validateSemanticLimits,
  validateTypedValue,
  type SemanticLimits,
  type SemanticRevisionHandle,
  type SemanticTypedValue,
  type SemanticValidationIssue,
  type SemanticValidationResult,
} from "@forma-language/semantic";
import { validateValueDomain, type SemanticValueDomain } from "@forma-language/semantic";
import type { SemanticReviewValidationIssue } from "./semantic/review.js";

const utf8Encoder = new TextEncoder();
const GRAPH_DIGEST_PATTERN = /^graph:v1:[0-9a-f]{64}$/u;
const PROFILE_DIGEST_PATTERN = /^profile:v1:[0-9a-f]{64}$/u;
const REVISION_HANDLE_KEYS = new Set(["id", "graphDigest", "profileDigest"]);

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function decodeSemanticTypedValue(
  input: unknown,
  path = "value",
  maxDepth: number = SEMANTIC_MAX_VALUE_DEPTH,
): SemanticValidationResult<SemanticTypedValue> {
  return validateTypedValue(input, path, maxDepth);
}

/**
 * Validate and normalize a `SemanticTypedValue` for lossless JSON wire encoding.
 * Preserves Int vs Float, String vs Keyword vs Symbol, List vs Vector,
 * Option, Variant, and sorted Record/Map entries; normalizes `-0` to `0`.
 */
export function encodeSemanticTypedValue(
  value: SemanticTypedValue,
  path = "value",
): SemanticTypedValue {
  const result = validateTypedValue(value, path);
  if (!result.ok) {
    const first = result.issues[0];
    throw new RangeError(
      first
        ? `Invalid SemanticTypedValue at ${first.path} (${first.code}): ${first.message}`
        : "Invalid SemanticTypedValue",
    );
  }
  return result.value;
}

/**
 * Strictly decode a wire `SemanticRevisionHandle`.
 * Rejects empty/whitespace IDs, malformed content digests, and excess keys.
 */
export function decodeSemanticRevisionHandle(
  input: unknown,
  path = "revision",
): SemanticValidationResult<SemanticRevisionHandle> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/invalid-request",
          path,
          message: "Expected revision handle object",
        },
      ],
    };
  }
  const record = input as Record<string, unknown>;
  const issues: SemanticValidationIssue[] = [];

  for (const key of Object.keys(record)) {
    if (!REVISION_HANDLE_KEYS.has(key)) {
      issues.push({
        code: "semantic/invalid-request",
        path: `${path}.${key}`,
        message: `Unexpected revision handle field "${key}"`,
      });
    }
  }

  if (typeof record.id !== "string" || record.id.trim().length === 0) {
    issues.push({
      code: "semantic/invalid-request",
      path: `${path}.id`,
      message: "Expected non-empty revision id",
    });
  }

  if (typeof record.graphDigest !== "string" || !GRAPH_DIGEST_PATTERN.test(record.graphDigest)) {
    issues.push({
      code: "semantic/invalid-request",
      path: `${path}.graphDigest`,
      message: `Expected graphDigest matching "${SEMANTIC_GRAPH_DIGEST_PREFIX}<64-hex>"`,
    });
  }

  if (typeof record.profileDigest !== "string" || !PROFILE_DIGEST_PATTERN.test(record.profileDigest)) {
    issues.push({
      code: "semantic/invalid-request",
      path: `${path}.profileDigest`,
      message: `Expected profileDigest matching "${SEMANTIC_PROFILE_DIGEST_PREFIX}<64-hex>"`,
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: {
      id: record.id as string,
      graphDigest: record.graphDigest as string,
      profileDigest: record.profileDigest as string,
    },
  };
}

export function decodeSemanticLimits(
  input?: unknown,
  path = "limits",
): SemanticValidationResult<SemanticLimits> {
  return validateSemanticLimits(input, path);
}

export function decodeSemanticValueDomain(
  input: unknown,
  path = "domain",
): SemanticValidationResult<SemanticValueDomain> {
  return validateValueDomain(input, path);
}

export function semanticValidationDiagnostics(
  issues: readonly SemanticValidationIssue[],
): readonly Diagnostic[] {
  return issues.map((issue) => ({
    code: issue.code,
    severity: "error" as const,
    message: `${issue.path}: ${issue.message}`,
    details: { path: issue.path },
  }));
}

export function semanticReviewValidationDiagnostics(
  issues: readonly SemanticReviewValidationIssue[],
): readonly Diagnostic[] {
  return issues.map((issue) => ({
    code: issue.code,
    severity: "error" as const,
    message: `${issue.path}: ${issue.message}`,
    details: { path: issue.path },
  }));
}

type DiagnosticPhase = NonNullable<Diagnostic["phase"]>;

export function typeProjection(display: string): TypeProjection {
  const named = new Set([
    "Int",
    "Float",
    "Bool",
    "Str",
    "String",
    "Unit",
    "Nil",
    "Keyword",
    "Symbol",
    "Syntax",
    "Any",
    "Map",
    "List",
    "Vector",
    "Declaration",
  ]);
  if (named.has(display)) {
    return { kind: "named", name: display === "String" ? "Str" : display, display };
  }
  return { kind: "display", display };
}

export function diagnosticFromAbi(value: unknown, phase: DiagnosticPhase): Diagnostic {
  const candidate = value as {
    code?: unknown;
    severity?: unknown;
    message?: unknown;
    span?: {
      sourceId?: unknown;
      startOffset?: unknown;
      endOffset?: unknown;
      startLine?: unknown;
      startColumn?: unknown;
      endLine?: unknown;
      endColumn?: unknown;
    };
  };
  const span =
    candidate.span &&
    typeof candidate.span.sourceId === "string" &&
    typeof candidate.span.startOffset === "number" &&
    typeof candidate.span.endOffset === "number"
      ? {
          sourceId: candidate.span.sourceId,
          startOffset: candidate.span.startOffset,
          endOffset: candidate.span.endOffset,
          ...(typeof candidate.span.startLine === "number"
            ? { startLine: candidate.span.startLine }
            : {}),
          ...(typeof candidate.span.startColumn === "number"
            ? { startColumn: candidate.span.startColumn }
            : {}),
          ...(typeof candidate.span.endLine === "number"
            ? { endLine: candidate.span.endLine }
            : {}),
          ...(typeof candidate.span.endColumn === "number"
            ? { endColumn: candidate.span.endColumn }
            : {}),
        }
      : undefined;
  return {
    code: typeof candidate.code === "string" ? candidate.code : `${phase}/diagnostic`,
    severity:
      candidate.severity === "warning" || candidate.severity === "info"
        ? candidate.severity
        : "error",
    message: typeof candidate.message === "string" ? candidate.message : JSON.stringify(value),
    phase,
    ...(span ? { span } : {}),
  };
}
