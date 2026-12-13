/**
 * Browser-safe static discovery of prelude-owned diagnostic codes.
 *
 * Parses prelude sources without executing them and collects every non-built-in
 * diagnostic code referenced by `(diag/error ...)` calls, diagnostic map literals
 * inside `:check` hooks, and `(form ... :rejects [[source expected-code ...] ...])`
 * entries.
 *
 * @module preludes/discover-codes
 */

import { diagnosticCatalog } from "../diagnostic/catalog.js";
import { parse, toSExprMany } from "../reader/index.js";
import type { SExpr } from "../reader/types.js";
import type { PreludeDiagnosticEntry } from "./bundle.js";

export interface PreludeDiagnosticSource {
  readonly sourceId: string;
  readonly source: string;
}

export interface DiscoveredPreludeDiagnostic extends PreludeDiagnosticEntry {
  readonly code: string;
  readonly forms: readonly string[];
  readonly messages: readonly string[];
  readonly summary: string;
  readonly explanation: string;
  readonly stability: "unstable";
}

function normalizeCode(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith(":") ? trimmed.slice(1).trim() : trimmed;
}

function extractLiteralCode(expr: SExpr | undefined): string | undefined {
  if (!expr) return undefined;
  if (expr._tag === "Str") {
    const code = normalizeCode(expr.value);
    return code.length > 0 ? code : undefined;
  }
  if (expr._tag === "Sym" && expr.name.startsWith(":")) {
    const code = normalizeCode(expr.name);
    return code.length > 0 ? code : undefined;
  }
  return undefined;
}

function extractLiteralString(expr: SExpr | undefined): string | undefined {
  if (expr?._tag === "Str" && expr.value.trim().length > 0) {
    return expr.value;
  }
  return undefined;
}

function isKeyword(expr: SExpr | undefined, name: string): boolean {
  if (!expr) return false;
  if (expr._tag === "Sym" && expr.name === `:${name}`) return true;
  if (expr._tag === "Str" && expr.value === name) return true;
  return false;
}

function symName(expr: SExpr | undefined): string | undefined {
  return expr?._tag === "Sym" ? expr.name : undefined;
}

function headName(expr: SExpr | undefined): string | undefined {
  return expr?._tag === "List" ? symName(expr.items[0]) : undefined;
}

function isBuiltinCode(code: string): boolean {
  return diagnosticCatalog.get(code) !== undefined;
}

/**
 * Statically discover prelude-owned diagnostic codes from prelude source files.
 *
 * Browser-safe: uses only the lossless reader and built-in diagnostic catalog.
 */
export function discoverPreludeDiagnostics(
  sources: readonly PreludeDiagnosticSource[],
): readonly DiscoveredPreludeDiagnostic[] {
  const found = new Map<string, { readonly forms: Set<string>; readonly messages: string[] }>();

  const record = (code: string | undefined, formName: string | undefined, message: string | undefined): void => {
    if (!code || isBuiltinCode(code)) return;
    let bucket = found.get(code);
    if (!bucket) {
      bucket = { forms: new Set<string>(), messages: [] };
      found.set(code, bucket);
    }
    if (formName) bucket.forms.add(formName);
    if (message && !bucket.messages.includes(message)) {
      bucket.messages.push(message);
    }
  };

  const recordRejectPair = (pair: SExpr, formName: string | undefined): void => {
    if (pair._tag !== "Vector" || pair.items.length < 2) return;
    record(extractLiteralCode(pair.items[1]), formName, undefined);
  };

  const walk = (node: SExpr, formName: string | undefined, inCheck: boolean): void => {
    switch (node._tag) {
      case "List": {
        const head = headName(node);
        if (head === "diag/error") {
          let code: string | undefined;
          let message: string | undefined;
          for (let i = 1; i < node.items.length - 1; i++) {
            const key = node.items[i];
            const val = node.items[i + 1];
            if (isKeyword(key, "code")) {
              code = extractLiteralCode(val);
              i++;
            } else if (isKeyword(key, "message")) {
              message = extractLiteralString(val);
              i++;
            }
          }
          record(code, formName, message);
          for (let i = 1; i < node.items.length; i++) {
            walk(node.items[i]!, formName, inCheck);
          }
          return;
        }

        if (head === "form") {
          const pattern = node.items[1];
          const nestedFormName = pattern?._tag === "List" ? symName(pattern.items[0]) : formName;
          let i = 2;
          if (node.items[i]?._tag === "Str") i++;
          while (i < node.items.length - 1) {
            const key = symName(node.items[i]);
            if (!key?.startsWith(":")) break;
            const val = node.items[i + 1]!;
            if (key === ":rejects" && val._tag === "Vector") {
              for (const item of val.items) {
                recordRejectPair(item, nestedFormName);
              }
            } else if (key === ":check") {
              walk(val, nestedFormName, true);
            } else {
              walk(val, nestedFormName, inCheck);
            }
            i += 2;
          }
          for (; i < node.items.length; i++) {
            walk(node.items[i]!, nestedFormName, inCheck);
          }
          return;
        }

        if (head === "__form-descriptor") {
          const nestedFormName = symName(node.items[1]) ?? formName;
          for (const item of node.items.slice(2)) {
            const clause = item._tag === "Vector" ? { ...item, _tag: "List" as const } : item;
            const clauseHead = headName(clause);
            if (clause._tag === "List" && clauseHead === ":rejects") {
              const tail = clause.items.slice(1);
              if (tail.length === 1 && tail[0]?._tag === "Vector") {
                const vec = tail[0];
                const isSinglePair = vec.items.length >= 2 && extractLiteralCode(vec.items[1]) !== undefined;
                if (isSinglePair) {
                  recordRejectPair(vec, nestedFormName);
                } else {
                  for (const pair of vec.items) {
                    recordRejectPair(pair, nestedFormName);
                  }
                }
              } else {
                for (const pair of tail) {
                  recordRejectPair(pair, nestedFormName);
                }
              }
            } else if (clause._tag === "List" && clauseHead === ":check") {
              for (const child of clause.items.slice(1)) {
                walk(child, nestedFormName, true);
              }
            } else {
              walk(item, nestedFormName, inCheck);
            }
          }
          return;
        }

        for (const item of node.items) {
          walk(item, formName, inCheck);
        }
        return;
      }

      case "Map": {
        if (inCheck) {
          let code: string | undefined;
          let message: string | undefined;
          for (const [k, v] of node.pairs) {
            if (isKeyword(k, "code")) code = extractLiteralCode(v);
            else if (isKeyword(k, "message")) message = extractLiteralString(v);
          }
          record(code, formName, message);
        }
        for (const [k, v] of node.pairs) {
          walk(k, formName, inCheck);
          walk(v, formName, inCheck);
        }
        return;
      }

      case "Vector":
      case "Set":
        for (const item of node.items) {
          walk(item, formName, inCheck);
        }
        return;

      default:
        return;
    }
  };

  for (const { sourceId, source } of sources) {
    let exprs: readonly SExpr[];
    try {
      const parsed = parse(source);
      exprs = toSExprMany(parsed.redTree, sourceId);
    } catch {
      continue;
    }
    for (const expr of exprs) {
      walk(expr, undefined, false);
    }
  }

  return [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, { forms, messages }]) => {
      const sortedForms = [...forms].sort((a, b) => a.localeCompare(b));
      const summary =
        messages[0] ??
        (sortedForms.length > 0
          ? `Diagnostic ${code} emitted by ${sortedForms.join(", ")}.`
          : `Diagnostic ${code}.`);
      const parts: string[] = [];
      if (sortedForms.length > 0) {
        parts.push(`Emitted by ${sortedForms.length === 1 ? "form" : "forms"}: ${sortedForms.join(", ")}.`);
      }
      if (messages.length === 1) {
        parts.push(`Message: ${messages[0]}`);
      } else if (messages.length > 1) {
        parts.push(`Messages:\n${messages.map((m) => `- ${m}`).join("\n")}`);
      }
      const explanation = parts.length > 0 ? parts.join("\n") : `Prelude-defined diagnostic ${code}.`;
      return {
        code,
        forms: sortedForms,
        messages,
        summary,
        explanation,
        stability: "unstable" as const,
      };
    });
}
