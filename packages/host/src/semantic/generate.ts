/**
 * AST-based integer comparison boundary extraction and bounded typed test-case
 * generation for semantic witness discovery (RFC 0031, Wave 4A).
 *
 * Browser-safe: contains ZERO `node:*` imports.
 * Purely syntactic/AST extraction from checked Forma expressions — contains
 * zero domain-specific or expense-specific string matching.
 */
import { canonicalJson } from "@forma-language/core/prelude-sdk";
import { parse, toSExprMany, type SExpr } from "@forma-language/core/reader";
import {
  SEMANTIC_DEFAULT_LIMITS,
  SEMANTIC_MAX_LIMITS,
  SEMANTIC_MAX_VALUE_DEPTH,
  typedValueToCanonicalJson,
  validateTypedValue,
  type CapturedGraph,
  type SemanticCase,
  type SemanticTypedValue,
  type SemanticValidationIssue,
  type SemanticValidationResult,
} from "./contract.js";

// ---------------------------------------------------------------------------
// Comparison operator AST extraction types
// ---------------------------------------------------------------------------

export const COMPARISON_OPERATORS = ["<", "<=", ">", ">=", "=", "!="] as const;

export type ComparisonOperator = (typeof COMPARISON_OPERATORS)[number];

const COMPARISON_OPERATOR_SET: ReadonlySet<string> = new Set(COMPARISON_OPERATORS);

const SKIPPED_DECLARATION_HEADS: ReadonlySet<string> = new Set([
  "type",
  ":",
  "import",
  "export",
  "export-from",
  "service",
  "layer",
]);

export interface ExtractedBoundaryOccurrence {
  readonly value: number;
  readonly operator: ComparisonOperator;
  readonly moduleId: string;
  readonly viaBinding?: string | undefined;
}

export interface ExtractedBoundary {
  readonly value: number;
  readonly leftOperators: readonly ComparisonOperator[];
  readonly rightOperators: readonly ComparisonOperator[];
  readonly moduleIds: readonly string[];
  readonly source: "left" | "right" | "both";
  readonly differsBetweenRevisions: boolean;
  readonly viaBindings: readonly string[];
}

export interface ModuleParseNote {
  readonly side: "left" | "right";
  readonly moduleId: string;
  readonly message: string;
}

export interface BoundaryExtractionResult {
  readonly boundaries: readonly ExtractedBoundary[];
  readonly values: readonly number[];
  readonly nonIntegerComparisons: number;
  readonly parseErrors: readonly ModuleParseNote[];
}

// ---------------------------------------------------------------------------
// Explicit typed finite & boundary domains
// ---------------------------------------------------------------------------

export interface IntValueDomain {
  readonly kind: "int";
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly seeds?: readonly number[] | undefined;
  /** Default: true. When true, populates predecessor/boundary/successor from AST boundaries. */
  readonly useExtractedBoundaries?: boolean | undefined;
}

export interface FiniteValueDomain {
  readonly kind: "finite";
  readonly values: readonly SemanticTypedValue[];
}

export interface ConstValueDomain {
  readonly kind: "const";
  readonly value: SemanticTypedValue;
}

export interface RecordFieldDomain {
  readonly key: string;
  readonly domain: SemanticValueDomain;
}

export interface RecordValueDomain {
  readonly kind: "record";
  readonly fields: readonly RecordFieldDomain[];
}

export interface SequenceValueDomain {
  readonly kind: "list" | "vector";
  readonly elements: readonly SemanticValueDomain[];
}

export interface OptionValueDomain {
  readonly kind: "option";
  readonly inner: SemanticValueDomain;
  /** Default: true. */
  readonly includeNone?: boolean | undefined;
}

export interface VariantValueDomain {
  readonly kind: "variant";
  readonly tag: string;
  readonly payload?: SemanticValueDomain | undefined;
}

export type SemanticValueDomain =
  | IntValueDomain
  | FiniteValueDomain
  | ConstValueDomain
  | RecordValueDomain
  | SequenceValueDomain
  | OptionValueDomain
  | VariantValueDomain;

export interface GenerateBoundaryCasesOptions {
  readonly leftGraph: CapturedGraph;
  readonly rightGraph: CapturedGraph;
  readonly argDomains: readonly SemanticValueDomain[];
  readonly maxCases?: number | undefined;
  readonly suppliedCases?: readonly SemanticCase[] | undefined;
  readonly formatCaseId?: ((args: readonly SemanticTypedValue[], index: number) => string) | undefined;
}

export interface GeneratedCorpusResult {
  readonly cases: readonly SemanticCase[];
  readonly extractedBoundaries: readonly ExtractedBoundary[];
  readonly nonIntegerComparisons: number;
  readonly parseErrors: readonly ModuleParseNote[];
  readonly totalCandidateSpace: number;
  readonly budgetExhausted: boolean;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

function isIntegerLiteralNode(node: SExpr): number | undefined {
  if (node._tag === "Num") {
    if (node.numericKind === "float") return undefined;
    if (Number.isSafeInteger(node.value)) {
      return normalizeZero(node.value);
    }
    return undefined;
  }
  if (
    node._tag === "List" &&
    node.items.length === 2 &&
    node.items[0]?._tag === "Sym" &&
    node.items[0].name === "-" &&
    node.items[1]?._tag === "Num" &&
    node.items[1].numericKind !== "float"
  ) {
    const negated = -node.items[1].value;
    if (Number.isSafeInteger(negated)) {
      return normalizeZero(negated);
    }
  }
  return undefined;
}

function collectParamNames(paramNode: SExpr): readonly string[] {
  if (paramNode._tag !== "Vector") return [];
  const names: string[] = [];
  for (const item of paramNode.items) {
    if (item._tag === "Sym") {
      names.push(item.name);
    }
  }
  return names;
}

function shadowEnv(
  env: ReadonlyMap<string, number>,
  shadowedNames: readonly string[],
): Map<string, number> {
  const next = new Map(env);
  for (const name of shadowedNames) {
    next.delete(name);
  }
  return next;
}

interface ModuleScanResult {
  readonly occurrences: ExtractedBoundaryOccurrence[];
  readonly nonIntegerComparisons: number;
}

function scanModuleSExprs(moduleId: string, exprs: readonly SExpr[]): ModuleScanResult {
  const occurrences: ExtractedBoundaryOccurrence[] = [];
  let nonIntegerComparisons = 0;

  // First pass: collect top-level constant safe-integer bindings `(define name <int-lit>)`.
  const topLevelConstants = new Map<string, number>();
  for (const expr of exprs) {
    if (
      expr._tag === "List" &&
      expr.items.length === 3 &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === "define" &&
      expr.items[1]?._tag === "Sym"
    ) {
      const literal = isIntegerLiteralNode(expr.items[2]!);
      if (literal !== undefined) {
        topLevelConstants.set(expr.items[1].name, literal);
      }
    }
  }

  function resolveOperandInt(
    node: SExpr,
    env: ReadonlyMap<string, number>,
  ): { readonly value: number; readonly viaBinding?: string | undefined } | undefined {
    const direct = isIntegerLiteralNode(node);
    if (direct !== undefined) {
      return { value: direct };
    }
    if (node._tag === "Sym") {
      const bound = env.get(node.name);
      if (bound !== undefined && Number.isSafeInteger(bound)) {
        return { value: bound, viaBinding: node.name };
      }
    }
    return undefined;
  }

  function visit(node: SExpr, env: ReadonlyMap<string, number>): void {
    switch (node._tag) {
      case "List": {
        if (node.items.length === 0) return;
        const head = node.items[0]!;

        if (head._tag === "Sym") {
          const headName = head.name;

          if (SKIPPED_DECLARATION_HEADS.has(headName)) {
            return;
          }

          // `(define fn-name [params...] body...)`
          if (
            headName === "define" &&
            node.items.length >= 4 &&
            node.items[1]?._tag === "Sym" &&
            node.items[2]?._tag === "Vector"
          ) {
            const innerEnv = shadowEnv(env, collectParamNames(node.items[2]));
            for (let i = 3; i < node.items.length; i++) {
              visit(node.items[i]!, innerEnv);
            }
            return;
          }

          // `(fn [params...] body...)`
          if (headName === "fn" && node.items.length >= 3 && node.items[1]?._tag === "Vector") {
            const innerEnv = shadowEnv(env, collectParamNames(node.items[1]));
            for (let i = 2; i < node.items.length; i++) {
              visit(node.items[i]!, innerEnv);
            }
            return;
          }

          // `(let [k1 v1 k2 v2 ...] body...)`
          if (headName === "let" && node.items.length >= 3 && node.items[1]?._tag === "Vector") {
            const bindings = node.items[1].items;
            const innerEnv = new Map(env);
            for (let i = 0; i + 1 < bindings.length; i += 2) {
              const nameNode = bindings[i]!;
              const valNode = bindings[i + 1]!;
              visit(valNode, innerEnv);
              if (nameNode._tag === "Sym") {
                const resolved = resolveOperandInt(valNode, innerEnv);
                if (resolved !== undefined) {
                  innerEnv.set(nameNode.name, resolved.value);
                } else {
                  innerEnv.delete(nameNode.name);
                }
              }
            }
            for (let i = 2; i < node.items.length; i++) {
              visit(node.items[i]!, innerEnv);
            }
            return;
          }

          // Comparison operator call: `(< a b)`, `(<= a b)`, `(> a b)`, `(>= a b)`, `(= a b)`, `(!= a b)`
          if (COMPARISON_OPERATOR_SET.has(headName) && node.items.length >= 3) {
            const op = headName as ComparisonOperator;
            let foundSafeInt = false;
            for (let i = 1; i < node.items.length; i++) {
              const operand = node.items[i]!;
              const resolved = resolveOperandInt(operand, env);
              if (resolved !== undefined) {
                foundSafeInt = true;
                occurrences.push({
                  value: resolved.value,
                  operator: op,
                  moduleId,
                  ...(resolved.viaBinding !== undefined
                    ? { viaBinding: resolved.viaBinding }
                    : {}),
                });
              }
              visit(operand, env);
            }
            if (!foundSafeInt) {
              nonIntegerComparisons += 1;
            }
            return;
          }
        }

        for (const item of node.items) {
          visit(item, env);
        }
        return;
      }

      case "Vector":
      case "Set":
        for (const item of node.items) {
          visit(item, env);
        }
        return;

      case "Map":
        for (const [k, v] of node.pairs) {
          visit(k, env);
          visit(v, env);
        }
        return;

      default:
        return;
    }
  }

  for (const expr of exprs) {
    visit(expr, topLevelConstants);
  }

  return { occurrences, nonIntegerComparisons };
}

function scanGraph(
  side: "left" | "right",
  graph: CapturedGraph,
): {
  readonly occurrences: ExtractedBoundaryOccurrence[];
  readonly nonIntegerComparisons: number;
  readonly parseErrors: ModuleParseNote[];
} {
  const occurrences: ExtractedBoundaryOccurrence[] = [];
  const parseErrors: ModuleParseNote[] = [];
  let nonIntegerComparisons = 0;

  const sortedModules = [...graph.modules].sort((a, b) =>
    compareStrings(a.moduleId, b.moduleId),
  );

  for (const mod of sortedModules) {
    const parsed = parse(mod.source);
    if (parsed.errors.length > 0) {
      parseErrors.push({
        side,
        moduleId: mod.moduleId,
        message: parsed.errors[0]?.message ?? "Parse error",
      });
      continue;
    }
    const exprs = toSExprMany(parsed.redTree, mod.moduleId);
    const scanned = scanModuleSExprs(mod.moduleId, exprs);
    occurrences.push(...scanned.occurrences);
    nonIntegerComparisons += scanned.nonIntegerComparisons;
  }

  return { occurrences, nonIntegerComparisons, parseErrors };
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Public boundary extraction & safe neighborhood expansion
// ---------------------------------------------------------------------------

/**
 * Extract safe integer comparison literals from supported checked Forma
 * expressions across the left and right `CapturedGraph` modules.
 *
 * Purely syntactic/AST extraction from comparison operators (`<`, `<=`, `>`,
 * `>=`, `=`, `!=`), including simple constant integer `define`/`let` bindings
 * referenced inside comparisons. Unrelated integer literals outside comparison
 * expressions are ignored.
 *
 * Boundaries whose presence or comparison operator set differs between `left`
 * and `right` are ordered first so tight `maxCases` budgets prioritize the
 * regions where the two revisions structurally diverge.
 */
export function extractComparisonBoundaries(
  leftGraph: CapturedGraph,
  rightGraph: CapturedGraph,
): BoundaryExtractionResult {
  const leftScan = scanGraph("left", leftGraph);
  const rightScan = scanGraph("right", rightGraph);

  interface Acc {
    readonly leftOps: Set<ComparisonOperator>;
    readonly rightOps: Set<ComparisonOperator>;
    readonly moduleIds: Set<string>;
    readonly viaBindings: Set<string>;
  }

  const byValue = new Map<number, Acc>();
  const ensure = (value: number): Acc => {
    let acc = byValue.get(value);
    if (!acc) {
      acc = {
        leftOps: new Set(),
        rightOps: new Set(),
        moduleIds: new Set(),
        viaBindings: new Set(),
      };
      byValue.set(value, acc);
    }
    return acc;
  };

  for (const occ of leftScan.occurrences) {
    const acc = ensure(occ.value);
    acc.leftOps.add(occ.operator);
    acc.moduleIds.add(occ.moduleId);
    if (occ.viaBinding !== undefined) acc.viaBindings.add(occ.viaBinding);
  }
  for (const occ of rightScan.occurrences) {
    const acc = ensure(occ.value);
    acc.rightOps.add(occ.operator);
    acc.moduleIds.add(occ.moduleId);
    if (occ.viaBinding !== undefined) acc.viaBindings.add(occ.viaBinding);
  }

  const boundaries: ExtractedBoundary[] = [];
  for (const [value, acc] of byValue.entries()) {
    const inLeft = acc.leftOps.size > 0;
    const inRight = acc.rightOps.size > 0;
    const source: "left" | "right" | "both" =
      inLeft && inRight ? "both" : inLeft ? "left" : "right";
    const differsBetweenRevisions =
      source !== "both" || !setsEqual(acc.leftOps, acc.rightOps);

    boundaries.push({
      value,
      leftOperators: [...acc.leftOps].sort(compareStrings),
      rightOperators: [...acc.rightOps].sort(compareStrings),
      moduleIds: [...acc.moduleIds].sort(compareStrings),
      source,
      differsBetweenRevisions,
      viaBindings: [...acc.viaBindings].sort(compareStrings),
    });
  }

  boundaries.sort((a, b) => {
    if (a.differsBetweenRevisions !== b.differsBetweenRevisions) {
      return a.differsBetweenRevisions ? -1 : 1;
    }
    return a.value - b.value;
  });

  return {
    boundaries,
    values: boundaries.map((b) => b.value),
    nonIntegerComparisons:
      leftScan.nonIntegerComparisons + rightScan.nonIntegerComparisons,
    parseErrors: [...leftScan.parseErrors, ...rightScan.parseErrors],
  };
}

/**
 * Expand a safe integer `n` into its predecessor (`n - 1`), boundary (`n`),
 * and successor (`n + 1`) without integer overflow, respecting optional
 * `[min, max]` domain bounds.
 */
export function expandSafeIntegerNeighborhood(
  value: number,
  bounds?: { readonly min?: number | undefined; readonly max?: number | undefined },
): readonly number[] {
  if (!Number.isSafeInteger(value)) {
    return [];
  }
  const normalized = normalizeZero(value);
  const candidates: number[] = [];

  const pred = normalized - 1;
  if (Number.isSafeInteger(pred) && pred < normalized) {
    candidates.push(normalizeZero(pred));
  }

  candidates.push(normalized);

  const succ = normalized + 1;
  if (Number.isSafeInteger(succ) && succ > normalized) {
    candidates.push(normalizeZero(succ));
  }

  return candidates.filter((n) => {
    if (bounds?.min !== undefined && n < bounds.min) return false;
    if (bounds?.max !== undefined && n > bounds.max) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Domain validation & value materialization
// ---------------------------------------------------------------------------

class DomainDepthLimitError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`Value domain nesting depth exceeds maximum (${SEMANTIC_MAX_VALUE_DEPTH})`);
    this.name = "DomainDepthLimitError";
    this.path = path;
  }
}

export function validateValueDomain(
  domain: unknown,
  path = "domain",
  depth = 0,
): SemanticValidationResult<SemanticValueDomain> {
  if (depth > SEMANTIC_MAX_VALUE_DEPTH) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/limit-exceeded",
          path,
          message: `Value domain nesting depth exceeds maximum (${SEMANTIC_MAX_VALUE_DEPTH})`,
        },
      ],
    };
  }
  if (typeof domain !== "object" || domain === null || Array.isArray(domain)) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/invalid-request",
          path,
          message: "Expected a value domain object with a `kind` field",
        },
      ],
    };
  }

  const d = domain as Record<string, unknown>;
  const issues: SemanticValidationIssue[] = [];

  switch (d.kind) {
    case "int": {
      if (d.min !== undefined && (typeof d.min !== "number" || !Number.isSafeInteger(d.min))) {
        issues.push({
          code: "semantic/invalid-request",
          path: `${path}.min`,
          message: "Expected safe integer for int domain `min`",
        });
      }
      if (d.max !== undefined && (typeof d.max !== "number" || !Number.isSafeInteger(d.max))) {
        issues.push({
          code: "semantic/invalid-request",
          path: `${path}.max`,
          message: "Expected safe integer for int domain `max`",
        });
      }
      if (
        typeof d.min === "number" &&
        typeof d.max === "number" &&
        Number.isSafeInteger(d.min) &&
        Number.isSafeInteger(d.max) &&
        d.min > d.max
      ) {
        issues.push({
          code: "semantic/invalid-request",
          path,
          message: `Int domain min (${d.min}) exceeds max (${d.max})`,
        });
      }
      const seeds: number[] = [];
      if (d.seeds !== undefined) {
        if (!Array.isArray(d.seeds)) {
          issues.push({
            code: "semantic/invalid-request",
            path: `${path}.seeds`,
            message: "Expected array of safe integers for int domain `seeds`",
          });
        } else if (d.seeds.length > SEMANTIC_MAX_LIMITS.maxCases) {
          issues.push({
            code: "semantic/limit-exceeded",
            path: `${path}.seeds`,
            message: `Int domain seeds count (${d.seeds.length}) exceeds maximum (${SEMANTIC_MAX_LIMITS.maxCases})`,
          });
        } else {
          for (let i = 0; i < d.seeds.length; i++) {
            const s = d.seeds[i];
            if (typeof s !== "number" || !Number.isSafeInteger(s)) {
              issues.push({
                code: "semantic/invalid-value",
                path: `${path}.seeds[${i}]`,
                message: "Expected safe integer seed",
              });
            } else {
              seeds.push(normalizeZero(s));
            }
          }
        }
      }
      if (
        d.useExtractedBoundaries !== undefined &&
        typeof d.useExtractedBoundaries !== "boolean"
      ) {
        issues.push({
          code: "semantic/invalid-request",
          path: `${path}.useExtractedBoundaries`,
          message: "Expected boolean for `useExtractedBoundaries`",
        });
      }
      if (issues.length > 0) return { ok: false, issues };
      return {
        ok: true,
        value: {
          kind: "int",
          ...(typeof d.min === "number" ? { min: normalizeZero(d.min) } : {}),
          ...(typeof d.max === "number" ? { max: normalizeZero(d.max) } : {}),
          ...(d.seeds !== undefined ? { seeds } : {}),
          ...(typeof d.useExtractedBoundaries === "boolean"
            ? { useExtractedBoundaries: d.useExtractedBoundaries }
            : {}),
        },
      };
    }

    case "finite": {
      if (!Array.isArray(d.values) || d.values.length === 0) {
        return {
          ok: false,
          issues: [
            {
              code: "semantic/invalid-request",
              path: `${path}.values`,
              message: "Expected non-empty array of typed values for `finite` domain",
            },
          ],
        };
      }
      if (d.values.length > SEMANTIC_MAX_LIMITS.maxCases) {
        return {
          ok: false,
          issues: [
            {
              code: "semantic/limit-exceeded",
              path: `${path}.values`,
              message: `Finite domain value count (${d.values.length}) exceeds maximum (${SEMANTIC_MAX_LIMITS.maxCases})`,
            },
          ],
        };
      }
      const values: SemanticTypedValue[] = [];
      for (let i = 0; i < d.values.length; i++) {
        const res = validateTypedValue(d.values[i], `${path}.values[${i}]`);
        if (res.ok) values.push(res.value);
        else issues.push(...res.issues);
      }
      if (issues.length > 0) return { ok: false, issues };
      return { ok: true, value: { kind: "finite", values } };
    }

    case "const": {
      const res = validateTypedValue(d.value, `${path}.value`);
      if (!res.ok) return res;
      return { ok: true, value: { kind: "const", value: res.value } };
    }

    case "record": {
      if (!Array.isArray(d.fields)) {
        return {
          ok: false,
          issues: [
            {
              code: "semantic/invalid-request",
              path: `${path}.fields`,
              message: "Expected array of `{ key, domain }` entries for `record` domain",
            },
          ],
        };
      }
      const fields: RecordFieldDomain[] = [];
      const seenKeys = new Set<string>();
      for (let i = 0; i < d.fields.length; i++) {
        const raw = d.fields[i] as Record<string, unknown> | undefined;
        const fieldPath = `${path}.fields[${i}]`;
        if (!raw || typeof raw !== "object" || typeof raw.key !== "string" || raw.key.length === 0) {
          issues.push({
            code: "semantic/invalid-request",
            path: `${fieldPath}.key`,
            message: "Expected non-empty string key for record field domain",
          });
          continue;
        }
        if (seenKeys.has(raw.key)) {
          issues.push({
            code: "semantic/invalid-request",
            path: `${fieldPath}.key`,
            message: `Duplicate record field domain key "${raw.key}"`,
          });
          continue;
        }
        seenKeys.add(raw.key);
        const sub = validateValueDomain(raw.domain, `${fieldPath}.domain`, depth + 1);
        if (sub.ok) fields.push({ key: raw.key, domain: sub.value });
        else issues.push(...sub.issues);
      }
      if (issues.length > 0) return { ok: false, issues };
      return { ok: true, value: { kind: "record", fields } };
    }

    case "list":
    case "vector": {
      if (!Array.isArray(d.elements)) {
        return {
          ok: false,
          issues: [
            {
              code: "semantic/invalid-request",
              path: `${path}.elements`,
              message: `Expected array of element domains for \`${d.kind}\` domain`,
            },
          ],
        };
      }
      const elements: SemanticValueDomain[] = [];
      for (let i = 0; i < d.elements.length; i++) {
        const sub = validateValueDomain(d.elements[i], `${path}.elements[${i}]`, depth + 1);
        if (sub.ok) elements.push(sub.value);
        else issues.push(...sub.issues);
      }
      if (issues.length > 0) return { ok: false, issues };
      return { ok: true, value: { kind: d.kind, elements } };
    }

    case "option": {
      const sub = validateValueDomain(d.inner, `${path}.inner`, depth + 1);
      if (!sub.ok) return sub;
      if (d.includeNone !== undefined && typeof d.includeNone !== "boolean") {
        return {
          ok: false,
          issues: [
            {
              code: "semantic/invalid-request",
              path: `${path}.includeNone`,
              message: "Expected boolean for `includeNone`",
            },
          ],
        };
      }
      return {
        ok: true,
        value: {
          kind: "option",
          inner: sub.value,
          ...(typeof d.includeNone === "boolean" ? { includeNone: d.includeNone } : {}),
        },
      };
    }

    case "variant": {
      if (typeof d.tag !== "string" || d.tag.length === 0) {
        return {
          ok: false,
          issues: [
            {
              code: "semantic/invalid-request",
              path: `${path}.tag`,
              message: "Expected non-empty string tag for `variant` domain",
            },
          ],
        };
      }
      if (d.payload === undefined) {
        return { ok: true, value: { kind: "variant", tag: d.tag } };
      }
      const sub = validateValueDomain(d.payload, `${path}.payload`, depth + 1);
      if (!sub.ok) return sub;
      return { ok: true, value: { kind: "variant", tag: d.tag, payload: sub.value } };
    }

    default:
      return {
        ok: false,
        issues: [
          {
            code: "semantic/invalid-request",
            path: `${path}.kind`,
            message: `Unknown value domain kind "${String(d.kind)}"`,
          },
        ],
      };
  }
}

interface MaterializedDomain {
  readonly values: readonly SemanticTypedValue[];
  readonly totalSpace: number;
}

function deduplicateTypedValues(
  values: readonly SemanticTypedValue[],
): readonly SemanticTypedValue[] {
  const seen = new Set<string>();
  const out: SemanticTypedValue[] = [];
  for (const val of values) {
    const key = canonicalJson(typedValueToCanonicalJson(val));
    if (!seen.has(key)) {
      seen.add(key);
      out.push(val);
    }
  }
  return out;
}

function cappedProduct<T>(
  lists: readonly (readonly T[])[],
  budget: number,
): { readonly items: readonly (readonly T[])[]; readonly totalSpace: number } {
  if (lists.length === 0) {
    return { items: [[]], totalSpace: 1 };
  }

  let totalSpace = 1;
  for (const list of lists) {
    if (list.length === 0) {
      return { items: [], totalSpace: 0 };
    }
    totalSpace =
      totalSpace > Number.MAX_SAFE_INTEGER / list.length
        ? Number.MAX_SAFE_INTEGER
        : totalSpace * list.length;
  }

  const items: (readonly T[])[] = [];
  const current: T[] = new Array(lists.length);

  function recurse(dim: number): void {
    if (items.length >= budget) return;
    if (dim === lists.length) {
      items.push([...current]);
      return;
    }
    const choices = lists[dim]!;
    for (let i = 0; i < choices.length; i++) {
      if (items.length >= budget) return;
      current[dim] = choices[i]!;
      recurse(dim + 1);
    }
  }

  recurse(0);
  return { items, totalSpace };
}

function materializeDomain(
  domain: SemanticValueDomain,
  extractedValues: readonly number[],
  budget: number,
  depth = 0,
): MaterializedDomain {
  if (depth > SEMANTIC_MAX_VALUE_DEPTH) {
    throw new DomainDepthLimitError("argDomains");
  }
  switch (domain.kind) {
    case "const":
      return { values: [domain.value], totalSpace: 1 };

    case "finite": {
      const unique = deduplicateTypedValues(domain.values);
      return { values: unique.slice(0, budget), totalSpace: unique.length };
    }

    case "int": {
      const bounds = { min: domain.min, max: domain.max };
      const nums: number[] = [];
      const seen = new Set<number>();
      const pushNum = (n: number): void => {
        if (!Number.isSafeInteger(n)) return;
        const norm = normalizeZero(n);
        if (bounds.min !== undefined && norm < bounds.min) return;
        if (bounds.max !== undefined && norm > bounds.max) return;
        if (!seen.has(norm)) {
          seen.add(norm);
          nums.push(norm);
        }
      };

      if (domain.useExtractedBoundaries !== false) {
        for (const b of extractedValues) {
          for (const candidate of expandSafeIntegerNeighborhood(b, bounds)) {
            pushNum(candidate);
          }
        }
      }

      if (domain.seeds !== undefined) {
        for (const s of domain.seeds) {
          pushNum(s);
        }
      }

      if (nums.length === 0) {
        for (const fallback of [0, 1, -1]) {
          pushNum(fallback);
        }
        if (nums.length === 0 && bounds.min !== undefined) {
          pushNum(bounds.min);
        }
        if (nums.length === 0 && bounds.max !== undefined) {
          pushNum(bounds.max);
        }
      }

      const values: SemanticTypedValue[] = nums
        .slice(0, budget)
        .map((value) => ({ kind: "int", value }));
      return { values, totalSpace: nums.length };
    }

    case "record": {
      const sortedFields = [...domain.fields].sort((a, b) =>
        compareStrings(a.key, b.key),
      );
      const fieldDomains = sortedFields.map((f) =>
        materializeDomain(f.domain, extractedValues, budget, depth + 1),
      );
      const prod = cappedProduct(
        fieldDomains.map((fd) => fd.values),
        budget,
      );
      let totalSpace = 1;
      for (const fd of fieldDomains) {
        if (fd.totalSpace === 0) {
          totalSpace = 0;
          break;
        }
        totalSpace =
          totalSpace > Number.MAX_SAFE_INTEGER / fd.totalSpace
            ? Number.MAX_SAFE_INTEGER
            : totalSpace * fd.totalSpace;
      }
      const values: SemanticTypedValue[] = prod.items.map((tuple) => ({
        kind: "record",
        entries: sortedFields.map((f, i) => ({
          key: f.key,
          value: tuple[i]!,
        })),
      }));
      return { values, totalSpace };
    }

    case "list":
    case "vector": {
      const elemDomains = domain.elements.map((el) =>
        materializeDomain(el, extractedValues, budget, depth + 1),
      );
      const prod = cappedProduct(
        elemDomains.map((ed) => ed.values),
        budget,
      );
      let totalSpace = 1;
      for (const ed of elemDomains) {
        if (ed.totalSpace === 0) {
          totalSpace = 0;
          break;
        }
        totalSpace =
          totalSpace > Number.MAX_SAFE_INTEGER / ed.totalSpace
            ? Number.MAX_SAFE_INTEGER
            : totalSpace * ed.totalSpace;
      }
      const values: SemanticTypedValue[] = prod.items.map((items) => ({
        kind: domain.kind,
        items,
      }));
      return { values, totalSpace };
    }

    case "option": {
      const inner = materializeDomain(domain.inner, extractedValues, budget, depth + 1);
      const includeNone = domain.includeNone !== false;
      const values: SemanticTypedValue[] = [];
      if (includeNone && values.length < budget) {
        values.push({ kind: "none" });
      }
      for (const v of inner.values) {
        if (values.length >= budget) break;
        values.push({ kind: "some", value: v });
      }
      const totalSpace =
        inner.totalSpace === Number.MAX_SAFE_INTEGER
          ? Number.MAX_SAFE_INTEGER
          : inner.totalSpace + (includeNone ? 1 : 0);
      return { values, totalSpace };
    }

    case "variant": {
      if (domain.payload === undefined) {
        return {
          values: [{ kind: "variant", tag: domain.tag }],
          totalSpace: 1,
        };
      }
      const payload = materializeDomain(domain.payload, extractedValues, budget, depth + 1);
      const values: SemanticTypedValue[] = payload.values.map((v) => ({
        kind: "variant",
        tag: domain.tag,
        payload: v,
      }));
      return { values, totalSpace: payload.totalSpace };
    }
  }
}

function defaultFormatCaseId(
  args: readonly SemanticTypedValue[],
  index: number,
): string {
  const parts = args.map((arg) => {
    switch (arg.kind) {
      case "int":
      case "float":
      case "bool":
        return String(arg.value);
      case "string":
      case "keyword":
      case "symbol":
        return arg.value;
      case "nil":
        return "nil";
      case "none":
        return "none";
      case "variant":
        return arg.tag;
      default:
        return arg.kind;
    }
  });
  const compact = parts.join(":");
  if (compact.length > 0 && compact.length <= 64) {
    return `gen:${compact}`;
  }
  return `gen:${index}`;
}

function canonicalArgsKey(args: readonly SemanticTypedValue[]): string {
  return canonicalJson(args.map(typedValueToCanonicalJson));
}

// ---------------------------------------------------------------------------
// Public corpus generator
// ---------------------------------------------------------------------------

/**
 * Generate a deterministic, strictly validated `SemanticCase[]` corpus by
 * combining AST-extracted integer comparison boundary neighborhoods (`n - 1`,
 * `n`, `n + 1` without overflow) with explicit typed finite domains under a
 * deterministic `maxCases` budget.
 */
export function generateBoundaryCases(
  options: GenerateBoundaryCasesOptions,
): SemanticValidationResult<GeneratedCorpusResult> {
  const maxCases = options.maxCases ?? SEMANTIC_DEFAULT_LIMITS.maxCases;
  if (!Number.isSafeInteger(maxCases) || maxCases < 1) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/invalid-limits",
          path: "maxCases",
          message: "maxCases must be a positive safe integer",
        },
      ],
    };
  }
  if (maxCases > SEMANTIC_MAX_LIMITS.maxCases) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/limit-exceeded",
          path: "maxCases",
          message: `maxCases (${maxCases}) exceeds maximum (${SEMANTIC_MAX_LIMITS.maxCases})`,
        },
      ],
    };
  }

  if (options.suppliedCases !== undefined && options.suppliedCases.length > maxCases) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/limit-exceeded",
          path: "suppliedCases",
          message: `Supplied case count (${options.suppliedCases.length}) exceeds maxCases (${maxCases})`,
        },
      ],
    };
  }

  const validatedDomains: SemanticValueDomain[] = [];
  const issues: SemanticValidationIssue[] = [];
  for (let i = 0; i < options.argDomains.length; i++) {
    const res = validateValueDomain(options.argDomains[i], `argDomains[${i}]`);
    if (res.ok) validatedDomains.push(res.value);
    else issues.push(...res.issues);
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const extraction = extractComparisonBoundaries(
    options.leftGraph,
    options.rightGraph,
  );

  let materializedArgs: MaterializedDomain[];
  try {
    materializedArgs = validatedDomains.map((dom) =>
      materializeDomain(dom, extraction.values, maxCases),
    );
  } catch (error) {
    if (error instanceof DomainDepthLimitError) {
      return {
        ok: false,
        issues: [
          {
            code: "semantic/limit-exceeded",
            path: error.path,
            message: error.message,
          },
        ],
      };
    }
    throw error;
  }

  let totalCandidateSpace = 1;
  for (const m of materializedArgs) {
    if (m.totalSpace === 0) {
      totalCandidateSpace = 0;
      break;
    }
    totalCandidateSpace =
      totalCandidateSpace > Number.MAX_SAFE_INTEGER / m.totalSpace
        ? Number.MAX_SAFE_INTEGER
        : totalCandidateSpace * m.totalSpace;
  }

  const product = cappedProduct(
    materializedArgs.map((m) => m.values),
    maxCases,
  );

  const cases: SemanticCase[] = [];
  const seenArgKeys = new Set<string>();
  const seenCaseIds = new Set<string>();
  const formatId = options.formatCaseId ?? defaultFormatCaseId;

  const ensureUniqueId = (baseId: string): string => {
    const trimmed = baseId.trim().length > 0 ? baseId.trim() : `gen:${cases.length}`;
    if (!seenCaseIds.has(trimmed)) {
      seenCaseIds.add(trimmed);
      return trimmed;
    }
    let suffix = 1;
    while (seenCaseIds.has(`${trimmed}#${suffix}`)) {
      suffix += 1;
    }
    const unique = `${trimmed}#${suffix}`;
    seenCaseIds.add(unique);
    return unique;
  };

  for (let i = 0; i < product.items.length; i++) {
    if (cases.length >= maxCases) break;
    const rawArgs = product.items[i]!;
    const validatedArgs: SemanticTypedValue[] = [];
    let valid = true;
    for (const arg of rawArgs) {
      const check = validateTypedValue(arg);
      if (!check.ok) {
        valid = false;
        break;
      }
      validatedArgs.push(check.value);
    }
    if (!valid) continue;

    const argKey = canonicalArgsKey(validatedArgs);
    if (seenArgKeys.has(argKey)) continue;
    seenArgKeys.add(argKey);

    const caseId = ensureUniqueId(formatId(validatedArgs, cases.length));
    cases.push({ id: caseId, args: validatedArgs });
  }

  let extraSuppliedCount = 0;
  if (options.suppliedCases !== undefined) {
    for (const supplied of options.suppliedCases) {
      const validatedArgs: SemanticTypedValue[] = [];
      let valid = true;
      for (const arg of supplied.args) {
        const check = validateTypedValue(arg);
        if (!check.ok) {
          valid = false;
          break;
        }
        validatedArgs.push(check.value);
      }
      if (!valid) continue;

      const argKey = canonicalArgsKey(validatedArgs);
      if (seenArgKeys.has(argKey)) continue;
      seenArgKeys.add(argKey);
      extraSuppliedCount += 1;

      if (cases.length < maxCases) {
        const caseId = ensureUniqueId(supplied.id);
        cases.push({ id: caseId, args: validatedArgs });
      }
    }
  }

  if (cases.length === 0) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/empty-corpus",
          path: "argDomains",
          message: "Generated corpus is empty; check domain bounds and values",
        },
      ],
    };
  }

  const combinedSpace =
    totalCandidateSpace === Number.MAX_SAFE_INTEGER
      ? Number.MAX_SAFE_INTEGER
      : totalCandidateSpace + extraSuppliedCount;

  return {
    ok: true,
    value: {
      cases,
      extractedBoundaries: extraction.boundaries,
      nonIntegerComparisons: extraction.nonIntegerComparisons,
      parseErrors: extraction.parseErrors,
      totalCandidateSpace: combinedSpace,
      budgetExhausted: combinedSpace > cases.length,
    },
  };
}
