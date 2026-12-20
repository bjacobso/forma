import { Effect } from "effect";
import type { JsonValue } from "../artifact/artifact.js";
import { defaultBuiltins } from "../builtins/index.js";
import { KernelTypeError } from "../diagnostic/errors.js";
import { Env } from "../Env.js";
import { evaluateCompileTimeExprs } from "../evaluator/eval.js";
import { expandKernelExprsSync } from "../evaluator/frontend.js";
import { kValueToSExpr } from "../evaluator/quasiquote.js";
import {
  isKFloat,
  isKKeyword,
  isKSExpr,
  isKSymbol,
  type BuiltinFn,
  type KValue,
} from "../evaluator/types.js";
import { formatSExpr } from "../Formatter.js";
import { isRecord } from "../mechanics/types.js";
import { parse, parseToSExpr, toSExprMany } from "../reader/index.js";
import type { BootstrappedPrelude } from "./bootstrap.js";
import { elaborateUnits, prepareProgramSource, type ProgramSource } from "./elaborate.js";
import type { Loc, SExpr } from "../reader/types.js";
import * as T from "../reader/types.js";
import { head, list, name, sym } from "../surface/effect.js";
import { stripTypeMetadata } from "../surface/domain.js";
import { resolveTypeAlias } from "../surface/type-alias.js";
import type { FormDescriptor } from "./FormDescriptor.js";
import { emissionDatum } from "./form-emitter.js";

const synLoc: Loc = { start: 0, end: 0, line: 1, col: 1 };

export interface LispPrintContext {
  readonly descriptor: FormDescriptor;
  readonly descriptors: readonly FormDescriptor[];
  readonly options: EmitFormLispOptions;
  /** Print a single child IR object by dispatching on its `kind` across `descriptors`. */
  readonly printChild: (irJson: JsonValue) => SExpr;
  /** Print a list of child IR objects by dispatching each on its `kind`. */
  readonly printChildren: (irJsonList: readonly JsonValue[]) => readonly SExpr[];
  /** Format an S-expression using the active formatting options. */
  readonly format: (expr: SExpr) => string;
}

export type LispPrinterOverride = (
  irJson: JsonValue,
  context: LispPrintContext,
) => SExpr | string;

export interface EmitFormLispOptions {
  /** Custom JS printer overrides keyed by IR `kind`, `descriptor.name`, or hole type name. */
  readonly printers?: Readonly<Record<string, LispPrinterOverride>>;
  /** Soft wrap column for inline rendering. Default: 80. */
  readonly softWrap?: number;
  /** Indentation width. Default: 2. */
  readonly indentSize?: number;
}

function datumToJson(value: KValue): JsonValue {
  if (value === null || value === undefined) return null;
  if (isKKeyword(value) || isKSymbol(value)) return value.name;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (isKFloat(value)) return Number.isFinite(value.value) ? value.value : null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(datumToJson);
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value].map(([k, v]) => [k.replace(/^:/, ""), datumToJson(v)]),
    );
  }
  return null;
}

function isSExprNode(value: unknown): value is SExpr {
  return (
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    typeof (value as { readonly _tag: unknown })._tag === "string"
  );
}

function parseSExprString(source: string, contextLabel: string): SExpr {
  try {
    return Effect.runSync(parseToSExpr(source));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid Lisp returned by ${contextLabel}: ${message}`);
  }
}

function invokeOverride(
  override: LispPrinterOverride,
  irJson: JsonValue,
  context: LispPrintContext,
  label: string,
): SExpr {
  const result = override(irJson, context);
  if (typeof result === "string") {
    return parseSExprString(result, `printer override ${label}`);
  }
  if (isSExprNode(result)) {
    return result;
  }
  throw new Error(`Printer override ${label} must return an SExpr or Lisp string`);
}

function descriptorKind(descriptor: FormDescriptor): string | undefined {
  const checkMap = (expr: SExpr | undefined): string | undefined => {
    if (expr?._tag !== "Map") return undefined;
    for (const [k, v] of expr.pairs) {
      if (name(k) === ":kind" && v._tag === "Str") return v.value;
    }
    return undefined;
  };
  return checkMap(descriptor.surface?.ir) ?? checkMap(descriptor.surface?.body);
}

function findDescriptorByKind(
  descriptors: readonly FormDescriptor[],
  kind: string,
): FormDescriptor | undefined {
  return descriptors.find((d) => descriptorKind(d) === kind);
}

function unwrapOptional(type: SExpr): SExpr {
  return head(type) === "Optional" && type._tag === "List" && type.items[1]
    ? type.items[1]
    : type;
}

function typeArg(type: SExpr, index = 1): SExpr | undefined {
  return type._tag === "List" ? type.items[index] : undefined;
}

function fieldKeyName(key: SExpr): string | undefined {
  if (key._tag === "Str") return key.value;
  const symName = name(key);
  return symName !== undefined ? symName.replace(/^:/, "") : undefined;
}

function jsonEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]!));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k]!, b[k]!))
    );
  }
  return false;
}

function formatWithOptions(
  expr: SExpr,
  descriptors: readonly FormDescriptor[],
  options: EmitFormLispOptions,
): string {
  return formatSExpr(expr, {
    descriptors,
    ...(options.softWrap !== undefined ? { softWrap: options.softWrap } : {}),
    ...(options.indentSize !== undefined ? { indentSize: options.indentSize } : {}),
  });
}

function makePrintContext(
  descriptor: FormDescriptor,
  descriptors: readonly FormDescriptor[],
  options: EmitFormLispOptions,
): LispPrintContext {
  const printChild = (childIr: JsonValue): SExpr => {
    if (!isRecord(childIr)) {
      throw new Error("Expected a child IR object record");
    }
    const childKind = typeof childIr["kind"] === "string" ? childIr["kind"] : undefined;
    const childDescriptor = childKind
      ? findDescriptorByKind(descriptors, childKind)
      : undefined;
    if (childDescriptor) {
      return printFormSExpr(childDescriptor, childIr, descriptors, options);
    }
    if (childKind !== undefined && options.printers?.[childKind]) {
      return invokeOverride(
        options.printers[childKind]!,
        childIr,
        makePrintContext(descriptor, descriptors, options),
        childKind,
      );
    }
    throw new Error(
      `No form descriptor or printer override for child kind ${String(childKind)}`,
    );
  };

  const printChildren = (childList: readonly JsonValue[]): readonly SExpr[] =>
    childList.map(printChild);

  const format = (expr: SExpr): string => formatWithOptions(expr, descriptors, options);

  return {
    descriptor,
    descriptors,
    options,
    printChild,
    printChildren,
    format,
  };
}

/** Evaluate an authored `:print` hook over an IR value, including nested forms. */
function evaluatePrintHook(
  descriptor: FormDescriptor,
  irJson: JsonValue,
  descriptors: readonly FormDescriptor[],
  options: EmitFormLispOptions,
): SExpr {
  const spec = descriptor.surface;
  const hook = spec?.options.get(":print");
  if (!spec || !hook) {
    throw new Error(`Form ${descriptor.name} has no :print hook`);
  }

  const context = makePrintContext(descriptor, descriptors, options);

  const pure =
    (fn: (args: readonly KValue[]) => KValue): BuiltinFn =>
    (args) =>
      Effect.try({
        try: () => fn(args),
        catch: (error) =>
          new KernelTypeError({
            message: error instanceof Error ? error.message : String(error),
            expected: "valid Lisp print value",
            got: "invalid print value",
          }),
      });

  const builtins: Record<string, BuiltinFn> = {
    ...defaultBuiltins,
    "lisp/print": pure((args) => {
      const value = args[0];
      if (value === undefined) {
        throw new Error("lisp/print expects a child IR record");
      }
      if (isKSExpr(value)) return value;
      return { _tag: "KSExpr", expr: context.printChild(datumToJson(value)) };
    }),
    "lisp/children": pure((args) => {
      const value = args[0];
      if (!Array.isArray(value)) {
        throw new Error("lisp/children expects a list of child IR records");
      }
      return value.map((item) =>
        isKSExpr(item)
          ? item
          : { _tag: "KSExpr", expr: context.printChild(datumToJson(item)) },
      );
    }),
    "lisp/sym": pure((args) => {
      const value = args[0];
      if (value === undefined || value === null) {
        throw new Error("lisp/sym expects a symbol name");
      }
      const raw = isKSymbol(value) || isKKeyword(value) ? value.name : String(value);
      const symName = raw.replace(/^:/, "");
      return { _tag: "KSExpr", expr: T.Sym(symName, synLoc) };
    }),
    "lisp/keyword": pure((args) => {
      const value = args[0];
      if (value === undefined || value === null) {
        throw new Error("lisp/keyword expects a keyword name");
      }
      const raw = isKSymbol(value) || isKKeyword(value) ? value.name : String(value);
      const kwName = raw.startsWith(":") ? raw : `:${raw}`;
      return { _tag: "KSExpr", expr: T.Sym(kwName, synLoc) };
    }),
    "lisp/list": pure((args) => ({
      _tag: "KSExpr",
      expr: T.List(args.map(kValueToSExpr), synLoc),
    })),
  };

  const irDatum = emissionDatum(irJson);
  const expression = list(hook, [hook, sym(hook, "__ir")]);
  const env = Env.empty().bind("__ir", irDatum);
  const expanded = expandKernelExprsSync([...spec.helpers, expression], {
    env,
    builtins,
  }).expanded;
  const result = Effect.runSync(
    evaluateCompileTimeExprs(expanded, { env, builtins, stepLimit: 100_000 }),
  );

  if (isKSExpr(result.value)) {
    return result.value.expr;
  }
  if (typeof result.value === "string") {
    return parseSExprString(result.value, `:print hook of form ${descriptor.name}`);
  }
  return kValueToSExpr(result.value);
}

/** Convert a Forma `Type` IR JSON value back into type syntax SExpr. */
function typeJsonToSExpr(value: JsonValue): SExpr {
  if (value === null) return T.Sym("nil", synLoc);
  if (typeof value === "string") return T.Sym(value, synLoc);
  if (typeof value === "boolean") return T.Bool(value, synLoc);
  if (typeof value === "number") {
    return T.Num(value, synLoc, Number.isInteger(value) ? "int" : "float");
  }
  if (Array.isArray(value)) {
    return T.List(value.map(typeJsonToSExpr), synLoc);
  }
  if (isRecord(value)) {
    return T.SMap(
      Object.entries(value).map(([k, v]) => [
        T.Sym(k.startsWith(":") ? k : `:${k}`, synLoc),
        typeJsonToSExpr(v),
      ]),
      synLoc,
    );
  }
  return T.Sym("nil", synLoc);
}

/** Convert an untyped JSON value to a canonical Forma SExpr. */
function untypedJsonToSExpr(
  value: JsonValue,
  context: LispPrintContext,
): SExpr {
  if (value === null) return T.Sym("nil", synLoc);
  if (typeof value === "boolean") return T.Bool(value, synLoc);
  if (typeof value === "number") {
    return T.Num(value, synLoc, Number.isInteger(value) ? "int" : "float");
  }
  if (typeof value === "string") return T.Str(value, synLoc);
  if (Array.isArray(value)) {
    return T.Vector(
      value.map((item) => untypedJsonToSExpr(item, context)),
      synLoc,
    );
  }
  if (isRecord(value)) {
    if (typeof value["kind"] === "string") {
      const k = value["kind"];
      if (
        context.options.printers?.[k] ||
        findDescriptorByKind(context.descriptors, k)
      ) {
        return context.printChild(value);
      }
    }
    return T.SMap(
      Object.entries(value).map(([k, v]) => [
        T.Sym(k.startsWith(":") ? k : `:${k}`, synLoc),
        untypedJsonToSExpr(v, context),
      ]),
      synLoc,
    );
  }
  return T.Sym("nil", synLoc);
}

function isChildFormType(
  type: SExpr,
  types: ReadonlyMap<string, SExpr>,
  descriptors: readonly FormDescriptor[],
): boolean {
  const n = name(type);
  if (!n) return false;
  if (descriptors.some((d) => d.surface && d.name === n)) return true;
  return /^[a-z]/.test(n) && !types.has(n);
}

function identifier(value: JsonValue): SExpr {
  if (typeof value === "string") {
    const {redTree, errors} = parse(value);
    const syntax = toSExprMany(redTree);
    if (!errors.length && syntax.length === 1 && syntax[0]?._tag === "Sym" &&
        syntax[0].name === value && !value.startsWith(":") && value !== "nil") return T.Sym(value, synLoc);
  }
  throw new Error("Expected a single authored identifier, got " + JSON.stringify(value));
}

/** Convert a JSON value into an SExpr guided by its declared hole type. */
function holeJsonToSExpr(
  value: JsonValue,
  holeType: SExpr | undefined,
  types: ReadonlyMap<string, SExpr>,
  context: LispPrintContext,
  seen = new Set<string>(),
): SExpr {
  if (!holeType) {
    return untypedJsonToSExpr(value, context);
  }

  const stripped = stripTypeMetadata(unwrapOptional(holeType));
  const rawName = name(stripped);

  // Check if a JS printer override is registered for this named hole type.
  if (rawName && context.options.printers?.[rawName]) {
    return invokeOverride(
      context.options.printers[rawName]!,
      value,
      context,
      rawName,
    );
  }

  // Check if the value itself is a child IR record with a known kind.
  if (isRecord(value) && typeof value["kind"] === "string") {
    const k = value["kind"];
    if (
      context.options.printers?.[k] ||
      findDescriptorByKind(context.descriptors, k)
    ) {
      return context.printChild(value);
    }
  }

  // Child form hole.
  if (isChildFormType(stripped, types, context.descriptors)) {
    return context.printChild(value);
  }

  // Resolve type aliases (with cycle guard).
  if (rawName && types.has(rawName) && !seen.has(rawName)) {
    const nextSeen = new Set(seen);
    nextSeen.add(rawName);
    const resolved = resolveTypeAlias(stripped, types);
    return holeJsonToSExpr(value, resolved, types, context, nextSeen);
  }

  const h = head(stripped);

  if (h === "Nullable") {
    return value === null ? T.Sym("nil", synLoc) : holeJsonToSExpr(value, typeArg(stripped), types, context, seen);
  }
  if (h === "Option") {
    if (isRecord(value) && value["_tag"] === "None" && Object.keys(value).length === 1) {
      return T.Sym("None", synLoc);
    }
    if (isRecord(value) && value["_tag"] === "Some" && value["value"] !== undefined && Object.keys(value).length === 2) {
      const inner = holeJsonToSExpr(value["value"], typeArg(stripped), types, context, seen);
      return T.List([T.Sym("Some", synLoc), inner], synLoc);
    }
    throw new Error("Expected a tagged None or Some value");
  }
  if (h === "Declares") {
    if (stripped._tag === "List" && name(stripped.items[2]) === "String") {
      return T.Str(String(value), synLoc);
    }
    return identifier(value);
  }

  if (h === "Refers" || rawName === "Symbol") {
    return identifier(value);
  }

  if (rawName === "Keyword") {
    const s = String(value);
    return T.Sym(s.startsWith(":") ? s : `:${s}`, synLoc);
  }

  if (rawName === "String") {
    return T.Str(String(value), synLoc);
  }

  if (rawName === "Int" && typeof value === "number") {
    return T.Num(value, synLoc, "int");
  }

  if (rawName === "Float" && typeof value === "number") {
    return T.Num(value, synLoc, "float");
  }

  if (rawName === "Bool" && typeof value === "boolean") {
    return T.Bool(value, synLoc);
  }

  if (rawName === "Type") {
    return typeJsonToSExpr(value);
  }

  if (stripped._tag === "Sym" && stripped.name.startsWith(":")) {
    const s = String(value);
    return T.Sym(s.startsWith(":") ? s : `:${s}`, synLoc);
  }

  if (h === "Union" && stripped._tag === "List") {
    const members = stripped.items.slice(1);
    if (typeof value === "string") {
      for (const member of members) {
        const mn = name(member);
        if (mn?.startsWith(":") && (value === mn || `:${value}` === mn)) {
          return T.Sym(mn, synLoc);
        }
        if (member._tag === "Str" && member.value === value) {
          return T.Str(value, synLoc);
        }
      }
      // Check non-literal union members (Keyword, Symbol, String).
      if (value.startsWith(":") && members.some((m) => name(m) === "Keyword")) {
        return T.Sym(value, synLoc);
      }
      if (members.some((m) => name(m) === "String")) {
        return T.Str(value, synLoc);
      }
      if (members.some((m) => name(m) === "Symbol" || head(m) === "Refers")) {
        return T.Sym(value, synLoc);
      }
    }
    return untypedJsonToSExpr(value, context);
  }

  if (h === "List" && Array.isArray(value)) {
    const elemType = typeArg(stripped);
    return T.Vector(
      value.map((item) => holeJsonToSExpr(item, elemType, types, context, seen)),
      synLoc,
    );
  }

  if (h === "Record") {
    const valType = typeArg(stripped);
    if (Array.isArray(value)) {
      const pairs: [SExpr, SExpr][] = [];
      for (const entry of value) {
        if (Array.isArray(entry) && entry.length === 2) {
          const rawKey = String(entry[0]);
          pairs.push([
            T.Sym(rawKey.startsWith(":") ? rawKey : `:${rawKey}`, synLoc),
            holeJsonToSExpr(entry[1]!, valType, types, context, seen),
          ]);
        }
      }
      return T.SMap(pairs, synLoc);
    }
    if (isRecord(value)) {
      return T.SMap(
        Object.entries(value).map(([k, v]) => [
          T.Sym(k.startsWith(":") ? k : `:${k}`, synLoc),
          holeJsonToSExpr(v, valType, types, context, seen),
        ]),
        synLoc,
      );
    }
  }

  if (stripped._tag === "Map" && isRecord(value)) {
    const fieldTypes = new Map<string, SExpr>();
    for (const [k, v] of stripped.pairs) {
      const kn = fieldKeyName(k);
      if (kn) fieldTypes.set(kn, v);
    }
    const pairs: [SExpr, SExpr][] = [];
    for (const [k, v] of Object.entries(value)) {
      const ft = fieldTypes.get(k);
      if (v === null && ft && head(ft) === "Optional") continue;
      pairs.push([
        T.Sym(k.startsWith(":") ? k : `:${k}`, synLoc),
        holeJsonToSExpr(v, ft, types, context, seen),
      ]);
    }
    return T.SMap(pairs, synLoc);
  }

  return untypedJsonToSExpr(value, context);
}

function stringProjection(expr: SExpr, holes: ReadonlyMap<string,SExpr>) {
  if (expr._tag !== "List") return;
  // A guarded optional identifier may be absent from the wire record.
  const guard = head(expr) === "if" && expr.items.length === 4 && name(expr.items[2]) === "nil"
    ? expr.items[1] : undefined;
  const call = guard ? expr.items[3] : expr;
  if (call?._tag !== "List" || head(call) !== "str" || call.items.length !== 2) return;
  const arg = call.items[1];
  if (arg?._tag !== "Sym") return;
  const type = holes.get(arg.name);
  if (!type || (head(type) === "Optional") !== !!guard) return;
  if (guard && (guard._tag !== "List" || head(guard) !== "nil?" ||
      guard.items.length !== 2 || name(guard.items[1]) !== arg.name)) return;
  const inner = unwrapOptional(type);
  if (name(inner) === "Symbol" || name(inner) === "String" || head(inner) === "Refers" || head(inner) === "Declares") {
    return {arg, optional:!!guard};
  }
}

/**
 * Invert a simple declarative projection (`spec.body`) against `irJson`,
 * extracting a map from pattern hole names to their IR `JsonValue`s.
 */
function invertProjection(
  descriptor: FormDescriptor,
  irJson: JsonValue,
): Map<string, JsonValue> {
  const spec = descriptor.surface;
  if (!spec) {
    throw new Error(
      `Form ${descriptor.name} has no surface specification and cannot be printed without a :print hook or printer override`,
    );
  }

  return recoverBindings(descriptor.name, spec.body, spec.holes, irJson);
}

function recoverBindings(
  form: string, body: SExpr, holes: ReadonlyMap<string, SExpr>, irJson: JsonValue,
): Map<string, JsonValue> {
  const bindings = new Map<string, JsonValue>();

  const matchNode = (template: SExpr, actual: JsonValue): void => {
    switch (template._tag) {
      case "Sym": {
        if (holes.has(template.name)) {
          const existing = bindings.get(template.name);
          if (existing !== undefined && !jsonEqual(existing, actual)) {
            throw new Error(
              `Form ${form}: inconsistent IR values for hole ${template.name}`,
            );
          }
          bindings.set(template.name, actual);
          return;
        }
        if (template.name === "nil") {
          if (actual !== null) {
            throw new Error(
              `Form ${form}: expected nil in IR projection, got ${JSON.stringify(actual)}`,
            );
          }
          return;
        }
        if (actual !== template.name) {
          throw new Error(
            `Form ${form}: expected ${template.name} in IR projection, got ${JSON.stringify(actual)}`,
          );
        }
        return;
      }
      case "Str":
      case "Num":
      case "Bool": {
        if (actual !== template.value) {
          throw new Error(
            `Form ${form}: expected ${JSON.stringify(template.value)} in IR projection, got ${JSON.stringify(actual)}`,
          );
        }
        return;
      }
      case "List": {
        // Invert a pointwise list projection in a fresh lexical scope per item.
        const [, fn, input] = template.items;
        if (head(template) === "map" && template.items.length === 3 && Array.isArray(actual) &&
            fn?._tag === "List" && head(fn) === "fn" && fn.items.length === 3 && input?._tag === "Sym") {
          const params = fn.items[1], type = holes.get(input.name);
          const param = params?._tag === "Vector" && params.items.length === 1 ? name(params.items[0]) : undefined;
          const element = type && head(type) === "List" ? typeArg(type) : undefined;
          if (param && element && head(element) !== "Optional") {
            const local = new Map([[param, element]]);
            const values = actual.map(item => recoverBindings(form, fn.items[2]!, local, item).get(param)!);
            matchNode(input, values);
            return;
          }
        }
        const projection = stringProjection(template, holes);
        if (!projection || typeof actual !== "string") {
          throw new Error(`Form ${form} has non-invertible executable lowering (List); define a :print hook or supply a custom printer override`);
        }
        matchNode(projection.arg, actual);
        return;
      }
      case "Map": {
        if (!isRecord(actual)) {
          throw new Error(
            `Form ${form}: expected an IR object matching record projection`,
          );
        }
        for (const [keyExpr, valTemplate] of template.pairs) {
          const key = fieldKeyName(keyExpr);
          if (key === undefined) {
            throw new Error(
              `Form ${form}: non-invertible map key in projection; provide a :print hook or printer override`,
            );
          }
          const hasField = Object.prototype.hasOwnProperty.call(actual, key);
          if (!hasField) {
            if (stringProjection(valTemplate, holes)?.optional) continue;
            if (
              valTemplate._tag === "Sym" &&
              holes.has(valTemplate.name) &&
              head(holes.get(valTemplate.name)) === "Optional"
            ) {
              bindings.set(valTemplate.name, null);
              continue;
            }
            if (valTemplate._tag === "Sym" && valTemplate.name === "nil") {
              continue;
            }
            throw new Error(
              `Form ${form}: IR object is missing projected field "${key}"`,
            );
          }
          matchNode(valTemplate, actual[key]!);
        }
        return;
      }
      case "Vector": {
        if (!Array.isArray(actual) || actual.length !== template.items.length) {
          throw new Error(
            `Form ${form}: expected IR array of length ${template.items.length}`,
          );
        }
        for (let i = 0; i < template.items.length; i++) {
          matchNode(template.items[i]!, actual[i]!);
        }
        return;
      }
      default: {
        throw new Error(
          `Form ${form} has non-invertible executable lowering (${template._tag}); define a :print hook or supply a custom printer override`,
        );
      }
    }
  };

  matchNode(body, irJson);

  // Ensure every required hole in the pattern was recovered from the IR.
  for (const [holeName, holeType] of holes) {
    if (!bindings.has(holeName) && head(holeType) !== "Optional") {
      throw new Error(
        `Form ${form}: required hole "${holeName}" is not recoverable from its IR projection; define a :print hook or supply a custom printer override`,
      );
    }
  }

  return bindings;
}

/** Reconstruct the canonical `(form-name ...)` SExpr from inverted hole bindings. */
function autoInvertForm(
  descriptor: FormDescriptor,
  irJson: JsonValue,
  descriptors: readonly FormDescriptor[],
  options: EmitFormLispOptions,
): SExpr {
  const spec = descriptor.surface!;
  const bindings = invertProjection(descriptor, irJson);
  const context = makePrintContext(descriptor, descriptors, options);
  const items: SExpr[] = [T.Sym(descriptor.name, synLoc)];

  for (let i = 0; i < spec.pattern.length; i++) {
    const p = spec.pattern[i]!;
    if (p._tag === "Map") {
      const keysVec = p.pairs[0]?.[1];
      if (keysVec?._tag !== "Vector") continue;
      for (let k = 0; k < keysVec.items.length; k++) {
        const keySym = keysVec.items[k]!;
        const holeName = name(keySym)!;
        const isRepeated = name(keysVec.items[k + 1]) === "...";
        if (isRepeated) k++;
        const holeType = spec.holes.get(holeName)!;
        const optional = head(holeType) === "Optional";
        const val = bindings.get(holeName);
        if (optional && (val === undefined || val === null)) {
          continue;
        }
        if (isRepeated) {
          if (!Array.isArray(val) || val.length === 0) {
            if (optional) continue;
            throw new Error(
              `Form ${descriptor.name}: expected non-empty array for repeated option "${holeName}"`,
            );
          }
          items.push(T.Sym(`:${holeName}`, synLoc));
          const unwrapped = unwrapOptional(holeType);
          const elemType = head(unwrapped) === "List" ? typeArg(unwrapped) : undefined;
          for (const item of val) {
            items.push(
              holeJsonToSExpr(item, elemType, spec.types, context),
            );
          }
        } else {
          items.push(T.Sym(`:${holeName}`, synLoc));
          items.push(
            holeJsonToSExpr(val ?? null, holeType, spec.types, context),
          );
        }
      }
    } else {
      const holeName = name(p)!;
      const holeType = spec.holes.get(holeName)!;
      const isRepeated = name(spec.pattern[i + 1]) === "...";
      const val = bindings.get(holeName);

      if (isRepeated) {
        i++; // skip "..."
        if (val === undefined || val === null) continue;
        if (!Array.isArray(val)) {
          throw new Error(
            `Form ${descriptor.name}: expected array for repeated hole "${holeName}"`,
          );
        }
        const unwrapped = unwrapOptional(holeType);
        const elemType = head(unwrapped) === "List" ? typeArg(unwrapped) : undefined;
        for (const item of val) {
          items.push(
            holeJsonToSExpr(item, elemType, spec.types, context),
          );
        }
      } else {
        const optional = head(holeType) === "Optional";
        if (optional && (val === undefined || val === null)) {
          continue;
        }
        items.push(
          holeJsonToSExpr(val ?? null, holeType, spec.types, context),
        );
      }
    }
  }

  return T.List(items, synLoc);
}

/**
 * Reverse-print a form's elaborated IR JSON back into its canonical Forma S-expression.
 *
 * Resolution order:
 * 1. Custom JS printer override in `options.printers` (keyed by IR `kind` or `descriptor.name`).
 * 2. Authored `:print` hook on the form descriptor.
 * 3. Automatic projection inversion for simple declarative forms.
 */
export function printFormSExpr(
  descriptor: FormDescriptor,
  irJson: JsonValue,
  descriptors: readonly FormDescriptor[],
  options: EmitFormLispOptions = {},
): SExpr {
  const irKind =
    isRecord(irJson) && typeof irJson["kind"] === "string"
      ? irJson["kind"]
      : undefined;

  // 1. Custom JS printer override (by IR kind, then by descriptor name).
  const overrideKey =
    irKind !== undefined && options.printers?.[irKind]
      ? irKind
      : options.printers?.[descriptor.name]
        ? descriptor.name
        : undefined;
  if (overrideKey !== undefined) {
    return invokeOverride(
      options.printers![overrideKey]!,
      irJson,
      makePrintContext(descriptor, descriptors, options),
      overrideKey,
    );
  }

  // 2. Authored `:print` hook on the form.
  if (descriptor.surface?.options.has(":print")) {
    return evaluatePrintHook(descriptor, irJson, descriptors, options);
  }

  // 3. Automatic projection inversion for simple declarative forms.
  return autoInvertForm(descriptor, irJson, descriptors, options);
}

/**
 * Reverse-print a form's elaborated IR JSON back into formatted Forma Lisp source.
 */
export function emitFormLisp(
  descriptor: FormDescriptor,
  irJson: JsonValue,
  descriptors: readonly FormDescriptor[],
  options: EmitFormLispOptions = {},
): string {
  const expr = printFormSExpr(descriptor, irJson, descriptors, options);
  return formatWithOptions(expr, descriptors, options);
}

/** Print one declaration and require exact payload recovery in the supplied context. */
export function emitCheckedFormLisp(
  prelude: BootstrappedPrelude,
  form: string,
  payload: JsonValue,
  options: EmitFormLispOptions & { readonly setup?: readonly ProgramSource[]; readonly sourceId?: string } = {},
): string {
  const descriptor = prelude.descriptions.get(form);
  if (!descriptor?.surface) throw new Error("Expected a surface form for " + form);
  const sourceId = options.sourceId ?? "printed.lisp";
  if (options.setup?.some(s => s.sourceId === sourceId)) throw new Error("Duplicate printed source ID " + sourceId);
  const source = emitFormLisp(descriptor, structuredClone(payload), prelude.descriptions.list(), options);
  const unit = prepareProgramSource({ sourceId, source });
  if (unit.errors.length || unit.syntax.length !== 1 || head(unit.syntax[0]) !== form) {
    throw new Error("Printer must emit exactly one " + form + " application");
  }
  const result = elaborateUnits([...(options.setup ?? []).map(prepareProgramSource), unit], { prelude });
  if (!result.ok) throw new Error(result.diagnostics.map(d => d.code + " " + d.message).join("\n"));
  const emitted = result.declarations.filter(d => d.span.sourceId === sourceId);
  if (emitted.length !== 1 || emitted[0]?.formName !== form || emitted[0].origin.kind !== "authored" ||
      !jsonEqual(emitted[0].payload, payload)) {
    throw new Error("Printed " + form + " did not round-trip to the supplied IR");
  }
  return source;
}
