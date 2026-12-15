/**
 * Frozen G0 contract for Forma semantic REPL and behavioral comparison (RFC 0031).
 *
 * Browser-safe: contains ZERO `node:*` imports.
 * Waves 1–4 (runner, comparator, revisions, ABI, reflection, MCP, REPL, witness
 * discovery, and review proposals) depend on these canonical types, limits,
 * validators, and deterministic digest functions.
 */
import type { Diagnostic } from "@forma-language/core/diagnostic";
import type { PackageTable } from "@forma-language/core/modules";
import { canonicalJson, sha256 } from "@forma-language/core/prelude-sdk";
import type { ToolchainDigest } from "@forma-language/core/store-policies";
import type { TypePolicy } from "@forma-language/core/engine";

// ---------------------------------------------------------------------------
// Version & digest constants
// ---------------------------------------------------------------------------

export const SEMANTIC_REPORT_VERSION = 1 as const;
export const SEMANTIC_RUNNER_VERSION = "forma-semantic-runner/1" as const;

export const SEMANTIC_GRAPH_DIGEST_PREFIX = "graph:v1:" as const;
export const SEMANTIC_PROFILE_DIGEST_PREFIX = "profile:v1:" as const;
export const SEMANTIC_COMPARISON_DIGEST_PREFIX = "cmp:v1:" as const;

/** Hard execution cap: semantic comparisons never invoke host capabilities. */
export const SEMANTIC_MAX_HOST_CALLS = 0 as const;

/** Maximum nesting depth accepted for SemanticTypedValue validation. */
export const SEMANTIC_MAX_VALUE_DEPTH = 64 as const;

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * Resource bounds enforced before allocation and during execution.
 * `timeoutMs` is always paired with a finite `steps` cap because imported
 * library initialization in `ModuleRuntime.initializeDefinitions` enforces
 * `stepLimit` without a wall-clock `VMExecutionControlScope`.
 */
export interface SemanticLimits {
  readonly maxCases: number;
  readonly steps: number;
  readonly timeoutMs: number;
  readonly maxExpansionSteps: number;
  readonly maxResultBytes: number;
  readonly maxWitnesses: number;
  readonly maxRevisionsPerSession: number;
  readonly maxModulesPerGraph: number;
  readonly maxModuleBytes: number;
}

export const SEMANTIC_DEFAULT_LIMITS: SemanticLimits = Object.freeze({
  maxCases: 64,
  steps: 50_000,
  timeoutMs: 2_000,
  maxExpansionSteps: 10_000,
  maxResultBytes: 65_536,
  maxWitnesses: 16,
  maxRevisionsPerSession: 16,
  maxModulesPerGraph: 32,
  maxModuleBytes: 256_000,
});

export const SEMANTIC_MAX_LIMITS: SemanticLimits = Object.freeze({
  maxCases: 512,
  steps: 250_000,
  timeoutMs: 10_000,
  maxExpansionSteps: 50_000,
  maxResultBytes: 1_048_576,
  maxWitnesses: 128,
  maxRevisionsPerSession: 64,
  maxModulesPerGraph: 128,
  maxModuleBytes: 1_048_576,
});

const SEMANTIC_LIMIT_KEYS: readonly (keyof SemanticLimits)[] = [
  "maxCases",
  "steps",
  "timeoutMs",
  "maxExpansionSteps",
  "maxResultBytes",
  "maxWitnesses",
  "maxRevisionsPerSession",
  "maxModulesPerGraph",
  "maxModuleBytes",
];

// ---------------------------------------------------------------------------
// Error codes & validation shapes
// ---------------------------------------------------------------------------

export const SEMANTIC_ERROR_CODES = [
  "semantic/invalid-request",
  "semantic/invalid-limits",
  "semantic/invalid-value",
  "semantic/invalid-case",
  "semantic/duplicate-case-id",
  "semantic/empty-corpus",
  "semantic/unknown-revision",
  "semantic/unknown-export",
  "semantic/incompatible-types",
  "semantic/unsupported-effect",
  "semantic/unsupported-value",
  "semantic/limit-exceeded",
  "semantic/stale-revision",
  "semantic/path-escape",
  "semantic/internal-error",
] as const;

export type SemanticErrorCode = (typeof SEMANTIC_ERROR_CODES)[number];

export interface SemanticValidationIssue {
  readonly code: SemanticErrorCode;
  readonly path: string;
  readonly message: string;
}

export type SemanticValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly SemanticValidationIssue[] };

// ---------------------------------------------------------------------------
// Lossless pure typed values
// ---------------------------------------------------------------------------

export interface SemanticRecordEntry {
  readonly key: string;
  readonly value: SemanticTypedValue;
}

export interface SemanticMapEntry {
  readonly key: SemanticTypedValue;
  readonly value: SemanticTypedValue;
}

/**
 * Lossless pure value union for semantic comparison.
 *
 * Preserves Int vs Float, String vs Keyword vs Symbol, List vs Vector,
 * Option (`some`/`none`), tagged `variant`, and order-insensitive `record`/`map`.
 * Explicitly excludes functions, opaque host values, resources, and non-finite
 * floats (`NaN`, `Infinity`, `-Infinity`).
 */
export type SemanticTypedValue =
  | { readonly kind: "nil" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "keyword"; readonly value: string }
  | { readonly kind: "symbol"; readonly value: string }
  | { readonly kind: "list"; readonly items: readonly SemanticTypedValue[] }
  | { readonly kind: "vector"; readonly items: readonly SemanticTypedValue[] }
  | { readonly kind: "record"; readonly entries: readonly SemanticRecordEntry[] }
  | { readonly kind: "map"; readonly entries: readonly SemanticMapEntry[] }
  | { readonly kind: "none" }
  | { readonly kind: "some"; readonly value: SemanticTypedValue }
  | {
      readonly kind: "variant";
      readonly tag: string;
      readonly payload?: SemanticTypedValue | undefined;
    };

// ---------------------------------------------------------------------------
// Revision handles & immutable graph capture
// ---------------------------------------------------------------------------

/**
 * Public revision handle returned to callers.
 * `id` is an opaque session-local handle resolved strictly server-side;
 * digests identify content only and convey zero cross-session authority.
 */
export interface SemanticRevisionHandle {
  readonly id: string;
  readonly graphDigest: string;
  readonly profileDigest: string;
}

export interface CapturedImportEdge {
  readonly specifier: string;
  readonly resolvedModuleId: string;
}

export interface CapturedModule {
  readonly moduleId: string;
  readonly source: string;
  readonly sourceDigest: string;
  readonly imports: readonly CapturedImportEdge[];
}

export interface CapturedPrelude {
  readonly id: string;
  readonly source: string;
  readonly digest: string;
}

export interface CapturedProject {
  readonly id: string;
  readonly base: string;
  readonly prelude?: string | undefined;
  readonly modules?: readonly string[] | undefined;
}

/**
 * Server-side immutable capture of a module graph, its transitive imports,
 * ordered preludes, and execution profile.
 */
export interface CapturedGraph {
  readonly entryModuleId: string;
  readonly modules: readonly CapturedModule[];
  readonly preludes: readonly CapturedPrelude[];
  readonly packages?: PackageTable | undefined;
  readonly projects?: readonly CapturedProject[] | undefined;
  readonly typePolicy?: TypePolicy | undefined;
  readonly languageProfile: string;
  readonly engineVersion: string;
  readonly toolchainDigest: ToolchainDigest;
  readonly graphDigest: string;
  readonly profileDigest: string;
}

// ---------------------------------------------------------------------------
// Comparison request, outcomes, rows, report, and runner boundary
// ---------------------------------------------------------------------------

export interface SemanticObservation {
  readonly moduleId: string;
  readonly exportName: string;
}

export interface SemanticCase {
  readonly id: string;
  readonly args: readonly SemanticTypedValue[];
}

export type SemanticOutcome =
  | { readonly kind: "value"; readonly value: SemanticTypedValue }
  | { readonly kind: "domain-error"; readonly error: SemanticTypedValue }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      readonly code?: SemanticErrorCode | undefined;
      readonly diagnostics: readonly Diagnostic[];
    };

export interface SemanticRow {
  readonly caseId: string;
  readonly left: SemanticOutcome;
  readonly right: SemanticOutcome;
}

export type SemanticComparisonScope = "supplied" | "generated";
export type SemanticComparisonStatus = "complete" | "inconclusive";

export interface SemanticGenerationOptions {
  readonly strategy: string;
  readonly seed?: number | undefined;
  readonly maxGeneratedCases?: number | undefined;
  readonly shrink?: boolean | undefined;
}

export interface SemanticCompareRequest {
  readonly left: SemanticRevisionHandle;
  readonly right: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly cases: readonly SemanticCase[];
  readonly limits?: Partial<SemanticLimits> | undefined;
  readonly scope?: SemanticComparisonScope | undefined;
  readonly generationOptions?: SemanticGenerationOptions | undefined;
}

export interface ValidatedCompareRequest {
  readonly left: SemanticRevisionHandle;
  readonly right: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly cases: readonly SemanticCase[];
  readonly limits: SemanticLimits;
  readonly scope: SemanticComparisonScope;
  readonly generationOptions?: SemanticGenerationOptions | undefined;
}

export interface SemanticCompareReport {
  readonly version: typeof SEMANTIC_REPORT_VERSION;
  readonly comparisonDigest: string;
  readonly left: SemanticRevisionHandle;
  readonly right: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly scope: SemanticComparisonScope;
  readonly status: SemanticComparisonStatus;
  readonly total: number;
  readonly equal: number;
  readonly changed: number;
  readonly unavailable: number;
  readonly witnesses: readonly SemanticRow[];
  readonly truncated: boolean;
  readonly effectiveLimits: SemanticLimits;
  readonly runnerVersion: string;
  readonly coverageNote: string;
  readonly generationOptions?: SemanticGenerationOptions | undefined;
}

export interface SemanticRunnerValidationResult {
  readonly ok: boolean;
  readonly code?: SemanticErrorCode | undefined;
  readonly message?: string | undefined;
  readonly diagnostics: readonly Diagnostic[];
}

export interface SemanticRunnerEvaluateRequest {
  readonly revision: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly cases: readonly SemanticCase[];
  readonly limits: SemanticLimits;
}

export interface SemanticRunnerCaseResult {
  readonly caseId: string;
  readonly outcome: SemanticOutcome;
  readonly steps?: number | undefined;
}

export interface SemanticRunnerEvaluateResult {
  readonly results: readonly SemanticRunnerCaseResult[];
  readonly runnerVersion: string;
}

/**
 * Decoupled execution boundary between Wave 1A (`runner.ts`) and Wave 1B
 * (`compare.ts`). `compare.ts` depends only on `contract.ts` and this interface.
 */
export interface SemanticRunner {
  readonly runnerVersion: string;
  validatePair(request: {
    readonly left: SemanticRevisionHandle;
    readonly right: SemanticRevisionHandle;
    readonly observation: SemanticObservation;
    readonly cases: readonly SemanticCase[];
    readonly limits: SemanticLimits;
  }): Promise<SemanticRunnerValidationResult>;
  evaluateCases(
    request: SemanticRunnerEvaluateRequest,
  ): Promise<SemanticRunnerEvaluateResult>;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

/**
 * Strip `undefined` object properties recursively so `canonicalJson` only sees
 * strict JSON values.
 */
export function toStrictJson(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Non-finite number cannot be serialized to canonical JSON: ${value}`);
    }
    return normalizeZero(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => toStrictJson(item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      const entry = value[key];
      if (entry !== undefined) {
        out[key] = toStrictJson(entry);
      }
    }
    return out;
  }
  throw new TypeError(`Unsupported value in canonical JSON input: ${typeof value}`);
}

/**
 * Project a validated `SemanticTypedValue` into a tagged canonical JSON
 * structure that preserves every semantic distinction (Int vs Float, List vs
 * Vector, Keyword vs String vs Symbol, Option, Variant, sorted Record/Map).
 */
export function typedValueToCanonicalJson(value: SemanticTypedValue): JsonValue {
  switch (value.kind) {
    case "nil":
      return { kind: "nil" };
    case "bool":
      return { kind: "bool", value: value.value };
    case "int":
      return { kind: "int", value: normalizeZero(value.value) };
    case "float":
      return { kind: "float", value: normalizeZero(value.value) };
    case "string":
      return { kind: "string", value: value.value };
    case "keyword":
      return { kind: "keyword", value: value.value };
    case "symbol":
      return { kind: "symbol", value: value.value };
    case "list":
      return { kind: "list", items: value.items.map(typedValueToCanonicalJson) };
    case "vector":
      return { kind: "vector", items: value.items.map(typedValueToCanonicalJson) };
    case "record": {
      const sorted = [...value.entries]
        .sort((a, b) => compareStrings(a.key, b.key))
        .map((e) => ({ key: e.key, value: typedValueToCanonicalJson(e.value) }));
      return { kind: "record", entries: sorted };
    }
    case "map": {
      const sorted = value.entries
        .map((e) => {
          const keyJson = typedValueToCanonicalJson(e.key);
          return {
            sortKey: canonicalJson(keyJson),
            key: keyJson,
            value: typedValueToCanonicalJson(e.value),
          };
        })
        .sort((a, b) => compareStrings(a.sortKey, b.sortKey))
        .map(({ key, value: v }) => ({ key, value: v }));
      return { kind: "map", entries: sorted };
    }
    case "none":
      return { kind: "none" };
    case "some":
      return { kind: "some", value: typedValueToCanonicalJson(value.value) };
    case "variant":
      return value.payload === undefined
        ? { kind: "variant", tag: value.tag }
        : { kind: "variant", tag: value.tag, payload: typedValueToCanonicalJson(value.payload) };
  }
}

// ---------------------------------------------------------------------------
// Validators & normalizers
// ---------------------------------------------------------------------------

const UNSUPPORTED_VALUE_KINDS = new Set(["function", "opaque", "resource"]);

export function validateTypedValue(
  input: unknown,
  path = "value",
  maxDepth: number = SEMANTIC_MAX_VALUE_DEPTH,
): SemanticValidationResult<SemanticTypedValue> {
  if (maxDepth < 0) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/limit-exceeded",
          path,
          message: `Typed value nesting depth exceeds maximum (${SEMANTIC_MAX_VALUE_DEPTH})`,
        },
      ],
    };
  }

  if (!isPlainObject(input) || typeof input.kind !== "string") {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/invalid-value",
          path,
          message: "Expected a typed value object with a string `kind` field",
        },
      ],
    };
  }

  const kind = input.kind;
  if (UNSUPPORTED_VALUE_KINDS.has(kind)) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/unsupported-value",
          path,
          message: `Values of kind "${kind}" are not permitted in pure semantic comparison`,
        },
      ],
    };
  }

  switch (kind) {
    case "nil":
      return { ok: true, value: { kind: "nil" } };

    case "none":
      return { ok: true, value: { kind: "none" } };

    case "bool":
      if (typeof input.value !== "boolean") {
        return {
          ok: false,
          issues: [{ code: "semantic/invalid-value", path: `${path}.value`, message: "Expected boolean for `bool` value" }],
        };
      }
      return { ok: true, value: { kind: "bool", value: input.value } };

    case "int":
      if (typeof input.value !== "number" || !Number.isSafeInteger(input.value)) {
        return {
          ok: false,
          issues: [
            {
              code: "semantic/invalid-value",
              path: `${path}.value`,
              message: "Expected a safe integer for `int` value",
            },
          ],
        };
      }
      return { ok: true, value: { kind: "int", value: normalizeZero(input.value) } };

    case "float":
      if (typeof input.value !== "number" || !Number.isFinite(input.value)) {
        return {
          ok: false,
          issues: [
            {
              code: "semantic/invalid-value",
              path: `${path}.value`,
              message: "Expected a finite number for `float` value (NaN and Infinity are disallowed)",
            },
          ],
        };
      }
      return { ok: true, value: { kind: "float", value: normalizeZero(input.value) } };

    case "string":
      if (typeof input.value !== "string") {
        return {
          ok: false,
          issues: [{ code: "semantic/invalid-value", path: `${path}.value`, message: "Expected string for `string` value" }],
        };
      }
      return { ok: true, value: { kind: "string", value: input.value } };

    case "keyword":
      if (typeof input.value !== "string" || input.value.length === 0) {
        return {
          ok: false,
          issues: [{ code: "semantic/invalid-value", path: `${path}.value`, message: "Expected non-empty string for `keyword` value" }],
        };
      }
      return { ok: true, value: { kind: "keyword", value: input.value } };

    case "symbol":
      if (typeof input.value !== "string" || input.value.length === 0) {
        return {
          ok: false,
          issues: [{ code: "semantic/invalid-value", path: `${path}.value`, message: "Expected non-empty string for `symbol` value" }],
        };
      }
      return { ok: true, value: { kind: "symbol", value: input.value } };

    case "list":
    case "vector": {
      if (!Array.isArray(input.items)) {
        return {
          ok: false,
          issues: [{ code: "semantic/invalid-value", path: `${path}.items`, message: `Expected array for \`${kind}\` items` }],
        };
      }
      const issues: SemanticValidationIssue[] = [];
      const items: SemanticTypedValue[] = [];
      for (let i = 0; i < input.items.length; i++) {
        const res = validateTypedValue(input.items[i], `${path}.items[${i}]`, maxDepth - 1);
        if (res.ok) items.push(res.value);
        else issues.push(...res.issues);
      }
      if (issues.length > 0) return { ok: false, issues };
      return { ok: true, value: { kind, items } };
    }

    case "record": {
      if (!Array.isArray(input.entries)) {
        return {
          ok: false,
          issues: [{ code: "semantic/invalid-value", path: `${path}.entries`, message: "Expected array for `record` entries" }],
        };
      }
      const issues: SemanticValidationIssue[] = [];
      const entries: SemanticRecordEntry[] = [];
      const seenKeys = new Set<string>();
      for (let i = 0; i < input.entries.length; i++) {
        const entry = input.entries[i];
        const entryPath = `${path}.entries[${i}]`;
        if (!isPlainObject(entry) || typeof entry.key !== "string" || entry.key.length === 0) {
          issues.push({
            code: "semantic/invalid-value",
            path: `${entryPath}.key`,
            message: "Expected non-empty string key for `record` entry",
          });
          continue;
        }
        if (seenKeys.has(entry.key)) {
          issues.push({
            code: "semantic/invalid-value",
            path: `${entryPath}.key`,
            message: `Duplicate record key "${entry.key}"`,
          });
          continue;
        }
        seenKeys.add(entry.key);
        const valRes = validateTypedValue(entry.value, `${entryPath}.value`, maxDepth - 1);
        if (valRes.ok) entries.push({ key: entry.key, value: valRes.value });
        else issues.push(...valRes.issues);
      }
      if (issues.length > 0) return { ok: false, issues };
      entries.sort((a, b) => compareStrings(a.key, b.key));
      return { ok: true, value: { kind: "record", entries } };
    }

    case "map": {
      if (!Array.isArray(input.entries)) {
        return {
          ok: false,
          issues: [{ code: "semantic/invalid-value", path: `${path}.entries`, message: "Expected array for `map` entries" }],
        };
      }
      const issues: SemanticValidationIssue[] = [];
      const entries: { sortKey: string; entry: SemanticMapEntry }[] = [];
      const seenKeys = new Set<string>();
      for (let i = 0; i < input.entries.length; i++) {
        const raw = input.entries[i];
        const entryPath = `${path}.entries[${i}]`;
        if (!isPlainObject(raw)) {
          issues.push({
            code: "semantic/invalid-value",
            path: entryPath,
            message: "Expected `{ key, value }` object for `map` entry",
          });
          continue;
        }
        const keyRes = validateTypedValue(raw.key, `${entryPath}.key`, maxDepth - 1);
        const valRes = validateTypedValue(raw.value, `${entryPath}.value`, maxDepth - 1);
        if (!keyRes.ok) issues.push(...keyRes.issues);
        if (!valRes.ok) issues.push(...valRes.issues);
        if (keyRes.ok && valRes.ok) {
          const sortKey = canonicalJson(typedValueToCanonicalJson(keyRes.value));
          if (seenKeys.has(sortKey)) {
            issues.push({
              code: "semantic/invalid-value",
              path: `${entryPath}.key`,
              message: "Duplicate map key",
            });
          } else {
            seenKeys.add(sortKey);
            entries.push({ sortKey, entry: { key: keyRes.value, value: valRes.value } });
          }
        }
      }
      if (issues.length > 0) return { ok: false, issues };
      entries.sort((a, b) => compareStrings(a.sortKey, b.sortKey));
      return { ok: true, value: { kind: "map", entries: entries.map((e) => e.entry) } };
    }

    case "some": {
      const valRes = validateTypedValue(input.value, `${path}.value`, maxDepth - 1);
      if (!valRes.ok) return valRes;
      return { ok: true, value: { kind: "some", value: valRes.value } };
    }

    case "variant": {
      if (typeof input.tag !== "string" || input.tag.length === 0) {
        return {
          ok: false,
          issues: [{ code: "semantic/invalid-value", path: `${path}.tag`, message: "Expected non-empty string tag for `variant` value" }],
        };
      }
      if (input.payload === undefined) {
        return { ok: true, value: { kind: "variant", tag: input.tag } };
      }
      const payloadRes = validateTypedValue(input.payload, `${path}.payload`, maxDepth - 1);
      if (!payloadRes.ok) return payloadRes;
      return { ok: true, value: { kind: "variant", tag: input.tag, payload: payloadRes.value } };
    }

    default:
      return {
        ok: false,
        issues: [
          {
            code: "semantic/invalid-value",
            path: `${path}.kind`,
            message: `Unknown typed value kind "${kind}"`,
          },
        ],
      };
  }
}

export function validateSemanticLimits(
  input?: unknown,
  path = "limits",
): SemanticValidationResult<SemanticLimits> {
  if (input === undefined) {
    return { ok: true, value: { ...SEMANTIC_DEFAULT_LIMITS } };
  }
  if (!isPlainObject(input)) {
    return {
      ok: false,
      issues: [{ code: "semantic/invalid-limits", path, message: "Expected limits to be an object" }],
    };
  }

  const issues: SemanticValidationIssue[] = [];
  const allowedKeys = new Set<string>(SEMANTIC_LIMIT_KEYS);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      issues.push({
        code: "semantic/invalid-limits",
        path: `${path}.${key}`,
        message: `Unknown limit field "${key}"`,
      });
    }
  }

  const resolved: Record<keyof SemanticLimits, number> = { ...SEMANTIC_DEFAULT_LIMITS };
  for (const key of SEMANTIC_LIMIT_KEYS) {
    const raw = input[key];
    if (raw === undefined) continue;
    const max = SEMANTIC_MAX_LIMITS[key];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
      issues.push({
        code: "semantic/invalid-limits",
        path: `${path}.${key}`,
        message: `Limit "${key}" must be a positive safe integer`,
      });
      continue;
    }
    if (raw > max) {
      issues.push({
        code: "semantic/limit-exceeded",
        path: `${path}.${key}`,
        message: `Limit "${key}" (${raw}) exceeds maximum (${max})`,
      });
      continue;
    }
    resolved[key] = raw;
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: resolved };
}

function validateRevisionHandle(
  input: unknown,
  path: string,
): SemanticValidationResult<SemanticRevisionHandle> {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      issues: [{ code: "semantic/invalid-request", path, message: "Expected revision handle object" }],
    };
  }
  const issues: SemanticValidationIssue[] = [];
  if (typeof input.id !== "string" || input.id.trim().length === 0) {
    issues.push({ code: "semantic/invalid-request", path: `${path}.id`, message: "Expected non-empty revision id" });
  }
  if (typeof input.graphDigest !== "string" || input.graphDigest.trim().length === 0) {
    issues.push({
      code: "semantic/invalid-request",
      path: `${path}.graphDigest`,
      message: "Expected non-empty graphDigest",
    });
  }
  if (typeof input.profileDigest !== "string" || input.profileDigest.trim().length === 0) {
    issues.push({
      code: "semantic/invalid-request",
      path: `${path}.profileDigest`,
      message: "Expected non-empty profileDigest",
    });
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      id: input.id as string,
      graphDigest: input.graphDigest as string,
      profileDigest: input.profileDigest as string,
    },
  };
}

export function validateCompareRequest(
  input: unknown,
): SemanticValidationResult<ValidatedCompareRequest> {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      issues: [{ code: "semantic/invalid-request", path: "request", message: "Expected compare request object" }],
    };
  }

  const issues: SemanticValidationIssue[] = [];

  const leftRes = validateRevisionHandle(input.left, "left");
  if (!leftRes.ok) issues.push(...leftRes.issues);

  const rightRes = validateRevisionHandle(input.right, "right");
  if (!rightRes.ok) issues.push(...rightRes.issues);

  let observation: SemanticObservation | undefined;
  if (!isPlainObject(input.observation)) {
    issues.push({
      code: "semantic/invalid-request",
      path: "observation",
      message: "Expected observation object with `moduleId` and `exportName`",
    });
  } else {
    const { moduleId, exportName } = input.observation;
    if (typeof moduleId !== "string" || moduleId.trim().length === 0) {
      issues.push({
        code: "semantic/invalid-request",
        path: "observation.moduleId",
        message: "Expected non-empty observation.moduleId",
      });
    }
    if (typeof exportName !== "string" || exportName.trim().length === 0) {
      issues.push({
        code: "semantic/invalid-request",
        path: "observation.exportName",
        message: "Expected non-empty observation.exportName",
      });
    }
    if (typeof moduleId === "string" && moduleId.trim().length > 0 && typeof exportName === "string" && exportName.trim().length > 0) {
      observation = { moduleId, exportName };
    }
  }

  const limitsRes = validateSemanticLimits(input.limits, "limits");
  if (!limitsRes.ok) issues.push(...limitsRes.issues);
  const effectiveLimits = limitsRes.ok ? limitsRes.value : SEMANTIC_DEFAULT_LIMITS;

  let scope: SemanticComparisonScope = "supplied";
  if (input.scope !== undefined) {
    if (input.scope === "supplied" || input.scope === "generated") {
      scope = input.scope;
    } else {
      issues.push({
        code: "semantic/invalid-request",
        path: "scope",
        message: `Expected scope "supplied" or "generated"`,
      });
    }
  }

  let generationOptions: SemanticGenerationOptions | undefined;
  if (input.generationOptions !== undefined) {
    if (!isPlainObject(input.generationOptions) || typeof input.generationOptions.strategy !== "string" || input.generationOptions.strategy.length === 0) {
      issues.push({
        code: "semantic/invalid-request",
        path: "generationOptions",
        message: "Expected generationOptions with non-empty `strategy` string",
      });
    } else {
      const { strategy, seed, maxGeneratedCases, shrink } = input.generationOptions;
      if (seed !== undefined && (typeof seed !== "number" || !Number.isSafeInteger(seed))) {
        issues.push({
          code: "semantic/invalid-request",
          path: "generationOptions.seed",
          message: "Expected safe integer for generationOptions.seed",
        });
      }
      if (
        maxGeneratedCases !== undefined &&
        (typeof maxGeneratedCases !== "number" || !Number.isSafeInteger(maxGeneratedCases) || maxGeneratedCases < 1)
      ) {
        issues.push({
          code: "semantic/invalid-request",
          path: "generationOptions.maxGeneratedCases",
          message: "Expected positive safe integer for generationOptions.maxGeneratedCases",
        });
      }
      if (shrink !== undefined && typeof shrink !== "boolean") {
        issues.push({
          code: "semantic/invalid-request",
          path: "generationOptions.shrink",
          message: "Expected boolean for generationOptions.shrink",
        });
      }
      generationOptions = {
        strategy,
        ...(typeof seed === "number" ? { seed } : {}),
        ...(typeof maxGeneratedCases === "number" ? { maxGeneratedCases } : {}),
        ...(typeof shrink === "boolean" ? { shrink } : {}),
      };
    }
  }

  const normalizedCases: SemanticCase[] = [];
  if (!Array.isArray(input.cases)) {
    issues.push({
      code: "semantic/invalid-request",
      path: "cases",
      message: "Expected `cases` to be a non-empty array",
    });
  } else if (input.cases.length === 0) {
    issues.push({
      code: "semantic/empty-corpus",
      path: "cases",
      message: "Comparison corpus must contain at least one case",
    });
  } else if (input.cases.length > effectiveLimits.maxCases) {
    issues.push({
      code: "semantic/limit-exceeded",
      path: "cases",
      message: `Case count (${input.cases.length}) exceeds maxCases limit (${effectiveLimits.maxCases})`,
    });
  } else {
    const seenCaseIds = new Set<string>();
    for (let i = 0; i < input.cases.length; i++) {
      const rawCase = input.cases[i];
      const casePath = `cases[${i}]`;
      if (!isPlainObject(rawCase)) {
        issues.push({
          code: "semantic/invalid-case",
          path: casePath,
          message: "Expected case to be an object with `id` and `args`",
        });
        continue;
      }
      if (typeof rawCase.id !== "string" || rawCase.id.trim().length === 0) {
        issues.push({
          code: "semantic/invalid-case",
          path: `${casePath}.id`,
          message: "Expected non-empty case id",
        });
        continue;
      }
      if (seenCaseIds.has(rawCase.id)) {
        issues.push({
          code: "semantic/duplicate-case-id",
          path: `${casePath}.id`,
          message: `Duplicate case id "${rawCase.id}"`,
        });
        continue;
      }
      seenCaseIds.add(rawCase.id);

      if (!Array.isArray(rawCase.args)) {
        issues.push({
          code: "semantic/invalid-case",
          path: `${casePath}.args`,
          message: "Expected case `args` to be an array",
        });
        continue;
      }

      const normalizedArgs: SemanticTypedValue[] = [];
      let argsValid = true;
      for (let j = 0; j < rawCase.args.length; j++) {
        const argRes = validateTypedValue(rawCase.args[j], `${casePath}.args[${j}]`);
        if (argRes.ok) normalizedArgs.push(argRes.value);
        else {
          argsValid = false;
          issues.push(...argRes.issues);
        }
      }
      if (argsValid) {
        normalizedCases.push({ id: rawCase.id, args: normalizedArgs });
      }
    }
  }

  if (issues.length > 0 || !leftRes.ok || !rightRes.ok || !observation || !limitsRes.ok) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: {
      left: leftRes.value,
      right: rightRes.value,
      observation,
      cases: normalizedCases,
      limits: limitsRes.value,
      scope,
      ...(generationOptions !== undefined ? { generationOptions } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic content digests (pure JS, browser-safe)
// ---------------------------------------------------------------------------

export interface GraphDigestInput {
  readonly entryModuleId: string;
  readonly modules: readonly CapturedModule[];
  readonly preludes: readonly CapturedPrelude[];
  readonly packages?: PackageTable | undefined;
  readonly projects?: readonly CapturedProject[] | undefined;
}

/**
 * Compute a deterministic `graph:v1:<sha256>` digest over a captured module
 * graph. Independent of module and import edge insertion order; preserves
 * prelude load order because prelude evaluation order is semantically significant.
 */
export function computeGraphDigest(input: GraphDigestInput): string {
  const sortedModules = [...input.modules]
    .sort((a, b) => compareStrings(a.moduleId, b.moduleId))
    .map((m) => ({
      moduleId: m.moduleId,
      sourceDigest: m.sourceDigest,
      imports: [...m.imports]
        .sort(
          (a, b) =>
            compareStrings(a.specifier, b.specifier) ||
            compareStrings(a.resolvedModuleId, b.resolvedModuleId),
        )
        .map((edge) => ({
          specifier: edge.specifier,
          resolvedModuleId: edge.resolvedModuleId,
        })),
    }));

  const orderedPreludes = input.preludes.map((p) => ({
    id: p.id,
    digest: p.digest,
  }));

  const payload: Record<string, JsonValue> = {
    version: 1,
    entryModuleId: input.entryModuleId,
    modules: sortedModules,
    preludes: orderedPreludes,
  };

  if (input.packages !== undefined) {
    payload.packages = toStrictJson(input.packages);
  }
  if (input.projects !== undefined) {
    const sortedProjects = [...input.projects]
      .sort((a, b) => compareStrings(a.id, b.id))
      .map((p) =>
        toStrictJson({
          id: p.id,
          base: p.base,
          ...(p.prelude !== undefined ? { prelude: p.prelude } : {}),
          ...(p.modules !== undefined ? { modules: [...p.modules].sort(compareStrings) } : {}),
        }),
      );
    payload.projects = sortedProjects;
  }

  return `${SEMANTIC_GRAPH_DIGEST_PREFIX}${sha256(canonicalJson(payload))}`;
}

export interface ProfileDigestInput {
  readonly languageProfile: string;
  readonly engineVersion: string;
  readonly toolchainDigest: ToolchainDigest;
  readonly typePolicy?: TypePolicy | undefined;
}

/**
 * Compute a deterministic `profile:v1:<sha256>` digest over the execution and
 * checking profile. Binds zero-capability execution policy explicitly.
 */
export function computeProfileDigest(input: ProfileDigestInput): string {
  const payload: Record<string, JsonValue> = {
    version: 1,
    languageProfile: input.languageProfile,
    engineVersion: input.engineVersion,
    toolchainDigest: input.toolchainDigest,
    executionPolicy: {
      grants: [],
      hostCalls: SEMANTIC_MAX_HOST_CALLS,
    },
  };
  if (input.typePolicy !== undefined) {
    payload.typePolicy = toStrictJson(input.typePolicy);
  }
  return `${SEMANTIC_PROFILE_DIGEST_PREFIX}${sha256(canonicalJson(payload))}`;
}

export interface ComparisonDigestInput {
  readonly left: Pick<SemanticRevisionHandle, "graphDigest" | "profileDigest"> & {
    readonly id?: string | undefined;
  };
  readonly right: Pick<SemanticRevisionHandle, "graphDigest" | "profileDigest"> & {
    readonly id?: string | undefined;
  };
  readonly observation: SemanticObservation;
  readonly cases: readonly SemanticCase[];
  readonly scope: SemanticComparisonScope;
  readonly runnerVersion: string;
  readonly effectiveLimits: SemanticLimits;
  readonly generationOptions?: SemanticGenerationOptions | undefined;
}

/**
 * Compute a deterministic `cmp:v1:<sha256>` digest binding ordered left/right
 * content identities, observation, typed inputs, scope, runner version,
 * generation options, and effective limits. Excludes session-local opaque
 * handles (`id`), timestamps, and host paths.
 */
export function computeComparisonDigest(input: ComparisonDigestInput): string {
  const payload: Record<string, JsonValue> = {
    version: SEMANTIC_REPORT_VERSION,
    left: {
      graphDigest: input.left.graphDigest,
      profileDigest: input.left.profileDigest,
    },
    right: {
      graphDigest: input.right.graphDigest,
      profileDigest: input.right.profileDigest,
    },
    observation: {
      moduleId: input.observation.moduleId,
      exportName: input.observation.exportName,
    },
    cases: input.cases.map((c) => ({
      id: c.id,
      args: c.args.map(typedValueToCanonicalJson),
    })),
    scope: input.scope,
    runnerVersion: input.runnerVersion,
    effectiveLimits: toStrictJson(input.effectiveLimits),
  };
  if (input.generationOptions !== undefined) {
    payload.generationOptions = toStrictJson(input.generationOptions);
  }
  return `${SEMANTIC_COMPARISON_DIGEST_PREFIX}${sha256(canonicalJson(payload))}`;
}
