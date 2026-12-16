import type { Diagnostic } from "./diagnostic/diagnostic.js";
import type { KValue } from "./evaluator/types.js";
import { contractErrors } from "./surface/contract.js";
import type { FormDescriptor } from "./descriptor/FormDescriptor.js";

export interface IRDeclarationInput {
  readonly formName: string;
  readonly payload: unknown;
}

export interface IRCheckRequest {
  readonly declarations: readonly IRDeclarationInput[];
}

export interface IRCheckResult {
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
  /** Only these checks ran. No source, kernel or prover evidence is produced. */
  readonly scope: "payload-contracts-and-declared-relations";
  readonly sourceHooks: readonly { readonly index: number; readonly formName: string; readonly hooks: readonly string[] }[];
}

// Read data properties only. JSON.stringify would silently erase undefined,
// invoke getters, convert non-finite numbers and fill holes in sparse arrays.
function readWire(value: unknown, path: string, budget: { remaining: number }, depth = 0): KValue {
  if (depth > 128 || --budget.remaining < 0) throw new RangeError("IR input limit exceeded");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!value || typeof value !== "object") throw new TypeError(`${path} must be JSON data`);
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (!array && proto !== null && proto !== Object.prototype) throw new TypeError(`${path} must be a plain JSON object`);
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) throw new TypeError(`${path} must be a dense JSON array`);
  const child = (key: PropertyKey, location: string) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field?.enumerable || !("value" in field)) throw new TypeError(`${location} must be a JSON data property`);
    return readWire(field.value, location, budget, depth + 1);
  };
  if (array) {
    const items: KValue[] = [];
    for (let i = 0; i < value.length; i++) items.push(child(String(i), `${path}[${i}]`));
    return items;
  }
  const entries = new Map<string, KValue>();
  for (const key of keys) entries.set(String(key), child(key, `${path}.${String(key)}`));
  return entries;
}

type Link = { namespace: string; key: string; index: number; field: string };
type Pair = readonly [string, string];

function pair(value: unknown): Pair {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(v => typeof v === "string" && v.length > 0)) {
    throw new TypeError("Expected a pair of non-empty strings in :ir-check");
  }
  return [value[0], value[1]];
}

function pairs(value: unknown): Pair[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError("Expected a vector of pairs in :ir-check");
  return value.map(pair);
}

/** Check a closed batch against trusted descriptors. The form name selects a trusted contract. */
export function checkIR(request: IRCheckRequest, descriptors: ReadonlyMap<string, FormDescriptor | undefined>): IRCheckResult {
  const diagnostics: Diagnostic[] = [];
  const sourceHooks: IRCheckResult["sourceHooks"][number][] = [];
  const definitions = new Map<string, Map<string, number>>();
  const references: Link[] = [];
  const budget = { remaining: 200_000 };
  const error = (index: number, message: string, field?: string) => {
    diagnostics.push({ code: "descriptor/invalid-ir", severity: "error", phase: "typecheck",
      message, details: { index, ...(field === undefined ? {} : { field }) } });
  };
  const declarations = request && Object.getOwnPropertyDescriptor(request, "declarations")?.value;
  if (!Array.isArray(declarations)) {
    error(-1, "Expected a declarations array");
    return { ok: false, diagnostics, scope: "payload-contracts-and-declared-relations", sourceHooks };
  }
  for (let index = 0; index < declarations.length; index++) {
    if (budget.remaining <= 0) { error(index, "IR input limit exceeded"); break; }
    budget.remaining--;
    try {
      const input = Object.getOwnPropertyDescriptor(declarations, index)?.value;
      const formName = input && Object.getOwnPropertyDescriptor(input, "formName")?.value;
      const descriptor = typeof formName === "string" ? descriptors.get(formName) : undefined;
      const surface = descriptor?.surface;
      if (!surface?.ir || !descriptor) {
        error(index, `No visible :ir contract for ${typeof formName === "string" ? formName : "this declaration"}`);
        continue;
      }
      const hooks = [":check", ":scope", ":infer-fn", ":type"].filter(key => surface.options.has(key));
      if (hooks.length) sourceHooks.push({ index, formName, hooks });
      const value = readWire(Object.getOwnPropertyDescriptor(input, "payload")?.value, "payload", budget);
      const errors = contractErrors(value, surface.ir, surface.types, "payload", new Set(), budget);
      for (const message of errors) error(index, message);
      if (errors.length) continue;

      const rules = descriptor.extensions?.["ir-check"];
      if (rules === undefined) continue;
      if (!rules || typeof rules !== "object" || Array.isArray(rules) ||
          Object.keys(rules).some(k => !["identity", "references", "distinct"].includes(k))) {
        throw new TypeError("Invalid :ir-check extension");
      }
      const field = (key: string): string => {
        const item = value instanceof Map ? value.get(key) : undefined;
        if (typeof item !== "string" || !item.length) throw new TypeError(`payload.${key} must be a non-empty string for :ir-check`);
        return item;
      };
      if ("identity" in rules) {
        const [namespace, key] = pair(rules.identity);
        const id = field(key);
        const table = definitions.get(namespace) ?? new Map<string, number>();
        const previous = table.get(id);
        if (previous !== undefined) error(index, `Duplicate ${namespace} ${id}, first declared at index ${previous}`, key);
        else table.set(id, index);
        definitions.set(namespace, table);
      }
      for (const [namespace, key] of pairs("references" in rules ? rules.references : undefined)) {
        references.push({ namespace, key: field(key), index, field: key });
      }
      for (const [left, right] of pairs("distinct" in rules ? rules.distinct : undefined)) {
        if (field(left) === field(right)) error(index, `payload.${left} and payload.${right} must differ`, right);
      }
    } catch (cause) {
      error(index, cause instanceof Error ? cause.message : "Invalid IR input");
    }
  }
  for (const {namespace, key, index, field} of references) {
    if (!definitions.get(namespace)?.has(key)) error(index, `Unknown ${namespace} reference ${key}`, field);
  }
  return { ok: diagnostics.length === 0, diagnostics, scope: "payload-contracts-and-declared-relations", sourceHooks };
}
