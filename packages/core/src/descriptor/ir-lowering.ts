import { CheckedHelperError, emitCheckedHelpers } from "./checked-helper.js";
import { tarjanSccs } from "../internal/scc.js";
import { patternBindings } from "../surface/members.js";
import { visitFreeSymbols } from "../surface/helpers.js";
import type { Diagnostic, Span } from "../diagnostic/diagnostic.js";
import { camelIdentifier } from "../mechanics/naming.js";
import { parse, toSExprMany } from "../reader/parser.js";
import type { Loc, SExpr } from "../reader/types.js";
import { head, name } from "../surface/effect.js";
import type { FormDescriptor } from "./FormDescriptor.js";

export interface FormBuilderTypeSource {
  readonly id?: string | undefined;
  readonly sourceId?: string | undefined;
  readonly source: string;
  /** Preparsed syntax from the same source, after checking parser diagnostics. */
  readonly expressions?: readonly SExpr[];
}

export interface FormBuilderLoweringContext {
  readonly formName: string;
  readonly isTypePosition: boolean;
  readonly lower: (expr: SExpr) => string;
  readonly lowerType: (expr: SExpr) => string;
  readonly bindings: ReadonlyMap<string, string>;
}

export type FormBuilderLoweringAdapter =
  | ((args: readonly SExpr[], ctx: FormBuilderLoweringContext) => string)
  | {
      readonly value: (args: readonly SExpr[], ctx: FormBuilderLoweringContext) => string;
      readonly type?: ((args: readonly SExpr[], ctx: FormBuilderLoweringContext) => string) | undefined;
    };

export interface GenericTypeDef {
  readonly params: readonly string[];
  readonly body: SExpr;
}

export interface HelperFunctionDef {
  readonly checked?: boolean;
  readonly name: string;
  readonly fixedParams: readonly SExpr[];
  readonly restParam?: string | undefined;
  readonly body: SExpr;
}

export interface CollectedPreludeDefinitions {
  readonly typeDefs: ReadonlyMap<string, SExpr>;
  readonly genericDefs: ReadonlyMap<string, GenericTypeDef>;
  readonly helperDefs: ReadonlyMap<string, HelperFunctionDef>;
  readonly constantDefs: ReadonlyMap<string, SExpr>;
  readonly recursiveHelpers: ReadonlySet<string>;
}

export class UnsupportedLoweringError extends Error {
  readonly diagnostic: Diagnostic;
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostic: Diagnostic, allDiagnostics?: readonly Diagnostic[]) {
    super(diagnostic.message);
    this.name = "UnsupportedLoweringError";
    this.diagnostic = diagnostic;
    this.diagnostics = allDiagnostics ?? [diagnostic];
  }
}

export interface RecursiveHelperEmissionState {
  readonly emittedCode: Map<string, string>;
  readonly emittedNames: Map<string, string>;
  readonly runtime: Set<"keys" | "entries" | "merge" | "str" | "remember" | "contains" | "wire">;
}

export interface LoweringTrace {
  readonly diagnostics: Diagnostic[];
  readonly requiredAdapters: Set<string>;
  readonly usedAdapters: Set<string>;
  readonly usedHelpers: Set<string>;
  readonly firstHelperPath?: readonly string[] | undefined;
}

export function createRecursiveHelperState(): RecursiveHelperEmissionState {
  return {
    emittedCode: new Map(),
    emittedNames: new Map(),
    runtime: new Set(),
  };
}

export function spanFromLoc(loc: Loc | undefined): Span | undefined {
  if (!loc) return undefined;
  return {
    sourceId: loc.sourceId ?? "<prelude>",
    startOffset: loc.start,
    endOffset: loc.end,
    ...(loc.line > 0 ? { startLine: loc.line } : {}),
    ...(loc.col > 0 ? { startColumn: loc.col } : {}),
  };
}

export function previewSExpr(expr: SExpr, maxLen = 80): string {
  const render = (e: SExpr): string => {
    switch (e._tag) {
      case "Sym":
        return e.name;
      case "Str":
        return JSON.stringify(e.value);
      case "Num":
      case "Bool":
        return String(e.value);
      case "List":
        return `(${e.items.map(render).join(" ")})`;
      case "Vector":
        return `[${e.items.map(render).join(" ")}]`;
      case "Map":
        return `{${e.pairs.map(([k, v]) => `${render(k)} ${render(v)}`).join(" ")}}`;
      case "Set":
        return `#{${e.items.map(render).join(" ")}}`;
      case "Error":
        return e.message;
    }
  };
  const text = render(expr);
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
}

export function unsupportedLoweringDiagnostic(
  formName: string,
  expr: SExpr,
  reason?: string,
  helperPath?: readonly string[],
  missingHelper?: string,
): Diagnostic {
  const preview = previewSExpr(expr);
  const span = spanFromLoc(expr.loc);
  const pathText = helperPath && helperPath.length > 0 ? ` via ${[formName, ...helperPath].join(" -> ")}` : "";
  const suffix = reason ? ` (${reason})` : "";
  return {
    code: "codegen/unsupported-lowering",
    severity: "error",
    phase: "emit",
    message: `Form "${formName}"${pathText} contains unsupported expression "${preview}" for TypeScript builder lowering${suffix}.`,
    ...(span ? { span } : {}),
    details: {
      form: formName,
      expression: preview,
      ...(helperPath && helperPath.length > 0 ? { helperPath: [formName, ...helperPath] } : {}),
      ...(missingHelper ? { missingHelper } : {}),
    },
  };
}

export function mapKey(k: SExpr): string {
  return k._tag === "Str" ? k.value : (name(k) ?? "").replace(/^:/, "");
}

function isStaticKeyExpr(k: SExpr): boolean {
  if (k._tag === "Str") return true;
  if (k._tag === "Sym" && k.name.startsWith(":")) return k.name.length > 1;
  return false;
}

function formatObject(
  entries: readonly string[],
  isTypePosition: boolean,
  asConst: boolean,
): string {
  return `{ ${entries.join(isTypePosition ? "; " : ", ")} }${!isTypePosition && asConst ? " as const" : ""}`;
}

function parseHelperParams(
  rawParams: readonly SExpr[],
): { readonly fixedParams: readonly SExpr[]; readonly restParam?: string | undefined } | undefined {
  const fixedParams: SExpr[] = [];
  for (let i = 0; i < rawParams.length; i++) {
    const param = rawParams[i]!;
    if (param._tag === "Sym" && param.name === "&") {
      const restNode = rawParams[i + 1];
      if (!restNode || restNode._tag !== "Sym" || i + 2 !== rawParams.length) {
        return undefined;
      }
      return { fixedParams, restParam: restNode.name };
    }
    fixedParams.push(param);
  }
  return { fixedParams };
}

function findRecursiveHelpers(helpers: ReadonlyMap<string, HelperFunctionDef>): ReadonlySet<string> {
  const edges = new Map<string, Set<string>>();
  for (const [name, helper] of helpers) {
    const locals = new Set(helper.fixedParams.flatMap(patternBindings));
    if (helper.restParam) locals.add(helper.restParam);
    const targets = new Set<string>();
    visitFreeSymbols([helper.body], id => {
      if (helpers.has(id)) targets.add(id);
    }, locals);
    edges.set(name, targets);
  }
  const components = tarjanSccs(helpers.keys(), id => edges.get(id)!);
  return new Set(components.filter(group => group.length > 1 || edges.get(group[0]!)!.has(group[0]!)).flat());
}

export function collectPreludeDefinitions(
  sources: readonly FormBuilderTypeSource[] | undefined,
  checkedCoreHelpers: readonly string[] = [],
): CollectedPreludeDefinitions {
  const typeDefs = new Map<string, SExpr>();
  const genericDefs = new Map<string, GenericTypeDef>();
  const helperDefs = new Map<string, HelperFunctionDef>();
  const constantDefs = new Map<string, SExpr>();
  for (const entry of sources ?? []) {
    const sourceId = entry.sourceId ?? entry.id ?? "<prelude-source>";
    let exprs = entry.expressions;
    if (!exprs) {
      const { redTree, errors } = parse(entry.source);
      if (errors.length > 0) continue;
      exprs = toSExprMany(redTree, sourceId);
    }
    for (const expr of exprs) {
      if (expr._tag !== "List" || expr.items.length < 3) continue;
      const op = head(expr);
      if (op === "type") {
        const target = expr.items[1]!;
        if (target._tag === "Sym") {
          if (expr.items.length === 4 && expr.items[2]?._tag === "Vector") {
            const params = expr.items[2].items
              .map((p) => (p._tag === "Sym" ? p.name : undefined))
              .filter((p): p is string => Boolean(p));
            genericDefs.set(target.name, { params, body: expr.items[3]! });
          } else {
            typeDefs.set(target.name, expr.items[2]!);
          }
        } else if (target._tag === "List" && target.items[0]?._tag === "Sym") {
          const params = target.items
            .slice(1)
            .map((p) => (p._tag === "Sym" ? p.name : undefined))
            .filter((p): p is string => Boolean(p));
          genericDefs.set(target.items[0].name, { params, body: expr.items[2]! });
        }
        continue;
      }

      if (op !== "define") continue;
      const target = expr.items[1]!;
      const helperName = target._tag === "List" ? name(target.items[0]) : name(target);
      if (!helperName) continue;
      const parts = expr.items.slice(expr.items.length > 3 && expr.items[2]?._tag === "Str" ? 3 : 2);
      const first = parts[0]!;
      // Normalize (define (f x) ...), (define f [x] ...) and (define f (fn [x] ...)).
      const signature = target._tag === "List" ? {params: target.items.slice(1), body: first}
        : parts.length === 2 && first._tag === "Vector" ? {params: first.items, body: parts[1]!}
        : parts.length === 1 && first._tag === "List" && head(first) === "fn" &&
          first.items.length === 3 && first.items[1]?._tag === "Vector"
          ? {params: first.items[1].items, body: first.items[2]!} : undefined;
      if (signature) {
        const params = parseHelperParams(signature.params);
        if (params) helperDefs.set(helperName, {name: helperName, ...params, body: signature.body});
      } else if (parts.length === 1) {
        constantDefs.set(helperName, first);
      }
    }
  }
  for (const id of checkedCoreHelpers) {
    const helper = helperDefs.get(id);
    if (!helper) throw Error("Unknown checked Core helper " + id);
    helperDefs.set(id, {...helper, checked: true});
  }
  const recursiveHelpers = findRecursiveHelpers(helperDefs);
  return { typeDefs, genericDefs, helperDefs, constantDefs, recursiveHelpers };
}

const BOOLEAN_PRODUCING_OPS = new Set([
  "some?",
  "nil?",
  "not",
  "=",
  "!=",
  "empty?",
  "contains?",
  "list?",
  "string?",
  "number?",
  "boolean?",
  "symbol?",
]);

const UNARY_CALLBACK_BUILTINS = new Set([
  "str",
  "name",
  "keyword",
  "keyword/name",
  "first",
  "rest",
  "count",
  "not",
  "some?",
  "nil?",
  "empty?",
  "list?",
  "string?",
  "number?",
  "boolean?",
  "symbol?",
  "keys",
  "vals",
  "meta/entries",
]);

function isBooleanProducing(expr: SExpr): boolean {
  const op = head(expr);
  return op !== undefined && BOOLEAN_PRODUCING_OPS.has(op);
}

function allocateFreshLocal(rawName: string, usedNames: Set<string>): string {
  const base = camelIdentifier(rawName) || "_v";
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  let index = 1;
  while (usedNames.has(`${base}_${index}`)) {
    index++;
  }
  const fresh = `${base}_${index}`;
  usedNames.add(fresh);
  return fresh;
}

export function extractElementTsType(collectionType: string): string {
  const trimmed = collectionType.trim();
  if (trimmed === "unknown" || trimmed === "any") return "unknown";
  const tupleMatch = /^readonly \[(.+),\s*\.\.\.\((.+)\)\[\]\]$/.exec(trimmed);
  if (tupleMatch?.[2]) return tupleMatch[2];
  const arrayMatch = /^readonly \((.+)\)\[\]$/.exec(trimmed);
  if (arrayMatch?.[1]) return arrayMatch[1];
  const simpleArrayMatch = /^readonly ([A-Za-z0-9_$.]+)\[\]$/.exec(trimmed);
  if (simpleArrayMatch?.[1]) return simpleArrayMatch[1];
  return `(${collectionType})[number]`;
}

export function recordValueTsType(recordType: string): string {
  const trimmed = recordType.trim();
  if (trimmed === "unknown" || trimmed === "any" || trimmed === "{}" || trimmed === "{ }") return "unknown";
  const roRecord = /^Readonly<Record<[^,]+,\s*(.+)>>$/.exec(trimmed);
  if (roRecord?.[1]) return roRecord[1];
  const plainRecord = /^Record<[^,]+,\s*(.+)>$/.exec(trimmed);
  if (plainRecord?.[1]) return plainRecord[1];
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return `(${trimmed})[keyof (${trimmed})]`;
  }
  return "unknown";
}

function extractTupleElementTsTypes(tupleType: string, count: number): readonly string[] {
  const trimmed = tupleType.trim();
  if (trimmed.startsWith("readonly [") && trimmed.endsWith("]")) {
    const inner = trimmed.slice("readonly [".length, -1);
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
      else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth--;
      else if (ch === "," && depth === 0) {
        parts.push(inner.slice(start, i).trim());
        start = i + 1;
      }
    }
    parts.push(inner.slice(start).trim());
    if (parts.length >= count) {
      return parts.slice(0, count);
    }
  }
  return Array.from({ length: count }, (_, idx) =>
    trimmed === "unknown" ? "unknown" : `(${trimmed})[${idx}]`,
  );
}

function widenReduceInitType(tsType: string): string {
  const trimmed = tsType.trim();
  if (trimmed === "true" || trimmed === "false") return "boolean";
  if (trimmed === "readonly []") return "readonly unknown[]";
  if (/^"(?:[^"\\]|\\.)*"$/.test(trimmed)) return "string";
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return "number";
  if (trimmed === "string | undefined" || trimmed === "(string) | undefined") return "string | undefined";
  return trimmed
    .replace(/:\s*(true|false)(?=\s*[;}])/g, ": boolean")
    .replace(/:\s*readonly \[\](?=\s*[;}])/g, ": readonly unknown[]");
}

function findAssocValueExprInReduce(body: SExpr): SExpr | undefined {
  if (body._tag !== "List") return undefined;
  const op = head(body);
  if (op === "assoc" && body.items.length >= 4) {
    return body.items[3];
  }
  if (op === "if" && body.items.length >= 3) {
    return findAssocValueExprInReduce(body.items[2]!) ?? (body.items[3] ? findAssocValueExprInReduce(body.items[3]!) : undefined);
  }
  if (op === "let" && body.items.length >= 3) {
    return findAssocValueExprInReduce(body.items[body.items.length - 1]!);
  }
  return undefined;
}

function isNilFilterReduce(body: SExpr, valSym: string): boolean {
  if (body._tag !== "List" || head(body) !== "if" || body.items.length !== 4) return false;
  const cond = body.items[1]!;
  if (cond._tag === "List" && head(cond) === "nil?" && cond.items[1]?._tag === "Sym" && cond.items[1].name === valSym) {
    return true;
  }
  return false;
}

export interface ProjectIRCodeOptions {
  readonly descriptor: FormDescriptor;
  readonly initialBindings: ReadonlyMap<string, string>;
  readonly typeBindings: ReadonlyMap<string, string>;
  readonly adapters: Readonly<Record<string, FormBuilderLoweringAdapter>> | undefined;
  readonly helperDefs: ReadonlyMap<string, HelperFunctionDef>;
  readonly constantDefs: ReadonlyMap<string, SExpr>;
  readonly recursiveHelpers: ReadonlySet<string>;
  readonly recursiveState: RecursiveHelperEmissionState;
  readonly isTypePosition: boolean;
  readonly asConst: boolean;
  readonly trace?: LoweringTrace | undefined;
  readonly collectAllErrors?: boolean | undefined;
}

export function projectIRCode(options: ProjectIRCodeOptions): string {
  const {
    descriptor,
    initialBindings,
    typeBindings,
    adapters,
    helperDefs,
    constantDefs,
    recursiveHelpers,
    recursiveState,
    isTypePosition,
    asConst,
    trace,
    collectAllErrors,
  } = options;
  const spec = descriptor.surface!;
  const formName = descriptor.name;
  const usedNames = new Set<string>(["options"]);
  // Symbol holes use string names in the public SDK. Follow direct aliases
  // through let and inlined helper bindings without reclassifying syntax strings.
  const symbolNames = new Set<string>();
  for (const [hole, type] of spec.holes) {
    const binding = initialBindings.get(hole);
    if (binding && name(type) === "Symbol") symbolNames.add(binding);
  }
  for (const val of initialBindings.values()) {
    for (const match of val.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g)) {
      usedNames.add(match[0]);
    }
  }

  function reportUnsupported(
    expr: SExpr,
    reason: string | undefined,
    helperPath: readonly string[],
    missingHelper?: string,
  ): string {
    const diag = unsupportedLoweringDiagnostic(formName, expr, reason, helperPath, missingHelper);
    if (trace) {
      const duplicate = trace.diagnostics.some(
        (d) => d.message === diag.message && d.span?.startOffset === diag.span?.startOffset,
      );
      if (!duplicate) {
        trace.diagnostics.push(diag);
      }
      if (missingHelper) trace.requiredAdapters.add(missingHelper);
    }
    if (collectAllErrors) {
      return isTypePosition ? "unknown" : "undefined";
    }
    throw new UnsupportedLoweringError(diag, trace ? [...trace.diagnostics] : [diag]);
  }

  const invokeAdapter = (
    adapterName: string,
    adapter: FormBuilderLoweringAdapter,
    args: readonly SExpr[],
    bindings: ReadonlyMap<string, string>,
    currentTypeBindings: ReadonlyMap<string, string>,
    activeHelpers: ReadonlySet<string>,
    helperPath: readonly string[],
    inTypePos: boolean,
    unknownParams: boolean,
  ): string => {
    trace?.usedAdapters.add(adapterName);
    const ctx: FormBuilderLoweringContext = {
      formName,
      isTypePosition: inTypePos,
      lower: (sub) =>
        projectExpr(sub, bindings, currentTypeBindings, activeHelpers, helperPath, false, false, unknownParams),
      lowerType: (sub) =>
        projectExpr(sub, currentTypeBindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams),
      bindings: inTypePos ? currentTypeBindings : bindings,
    };
    if (typeof adapter === "function") {
      return adapter(args, ctx);
    }
    if (inTypePos) {
      return adapter.type ? adapter.type(args, ctx) : "unknown";
    }
    return adapter.value(args, ctx);
  };

  const lowerFormaTruthy = (
    condExpr: SExpr,
    bindings: ReadonlyMap<string, string>,
    currentTypeBindings: ReadonlyMap<string, string>,
    activeHelpers: ReadonlySet<string>,
    helperPath: readonly string[],
    unknownParams: boolean,
  ): string => {
    const lowered = projectExpr(
      condExpr,
      bindings,
      currentTypeBindings,
      activeHelpers,
      helperPath,
      false,
      false,
      unknownParams,
    );
    if (isBooleanProducing(condExpr)) return lowered;
    return `((__c) => (__c as unknown) !== false && __c !== undefined && __c !== null)(${lowered})`;
  };

  const bindPatternValue = (
    pattern: SExpr,
    valExpr: string,
    valType: string,
    scopedBindings: Map<string, string>,
    scopedTypeBindings: Map<string, string>,
    statements: string[],
    helperPath: readonly string[],
    inTypePos: boolean,
    unknownParams: boolean,
  ): void => {
    if (pattern._tag === "Sym") {
      if (pattern.name === "_") return;
      if (!inTypePos) {
        const local = allocateFreshLocal(pattern.name, usedNames);
        if (symbolNames.has(valExpr)) symbolNames.add(local);
        statements.push(`const ${local} = ${valExpr};`);
        scopedBindings.set(pattern.name, local);
      } else {
        scopedBindings.set(pattern.name, valType);
      }
      scopedTypeBindings.set(pattern.name, valType);
      return;
    }
    if (pattern._tag === "Vector") {
      const elemTypes = extractTupleElementTsTypes(valType, pattern.items.length);
      if (!inTypePos) {
        const tmp = allocateFreshLocal("tuple", usedNames);
        const tupleExpr = unknownParams || valType === "unknown" ? `(${valExpr} as readonly unknown[])` : valExpr;
        statements.push(`const ${tmp} = ${tupleExpr};`);
        for (let i = 0; i < pattern.items.length; i++) {
          const itemPat = pattern.items[i]!;
          if (itemPat._tag === "Sym" && itemPat.name === "_") continue;
          bindPatternValue(
            itemPat,
            `${tmp}[${i}]`,
            elemTypes[i] ?? "unknown",
            scopedBindings,
            scopedTypeBindings,
            statements,
            helperPath,
            false,
            unknownParams,
          );
        }
      } else {
        for (let i = 0; i < pattern.items.length; i++) {
          const itemPat = pattern.items[i]!;
          if (itemPat._tag === "Sym" && itemPat.name === "_") continue;
          bindPatternValue(
            itemPat,
            elemTypes[i] ?? "unknown",
            elemTypes[i] ?? "unknown",
            scopedBindings,
            scopedTypeBindings,
            statements,
            helperPath,
            true,
            unknownParams,
          );
        }
      }
      return;
    }
    if (
      pattern._tag === "Map" &&
      pattern.pairs.length === 1 &&
      pattern.pairs[0]![0]._tag === "Sym" &&
      pattern.pairs[0]![0].name === ":keys" &&
      pattern.pairs[0]![1]._tag === "Vector"
    ) {
      if (!inTypePos) {
        const tmp = allocateFreshLocal("bound", usedNames);
        const objExpr =
          unknownParams || valType === "unknown" ? `(${valExpr} as Record<string, unknown> | undefined)` : valExpr;
        statements.push(`const ${tmp} = ${objExpr};`);
        for (const keyNode of pattern.pairs[0]![1].items) {
          if (keyNode._tag !== "Sym") {
            reportUnsupported(pattern, "destructured :keys entry must be a symbol", helperPath);
            return;
          }
          const local = allocateFreshLocal(keyNode.name, usedNames);
          statements.push(`const ${local} = (${tmp})?.[${JSON.stringify(keyNode.name)}];`);
          scopedBindings.set(keyNode.name, local);
          scopedTypeBindings.set(
            keyNode.name,
            valType === "unknown" ? "unknown" : `(${valType})[${JSON.stringify(keyNode.name)}]`,
          );
        }
      } else {
        for (const keyNode of pattern.pairs[0]![1].items) {
          if (keyNode._tag !== "Sym") {
            reportUnsupported(pattern, "destructured :keys entry must be a symbol", helperPath);
            return;
          }
          const fieldType = valType === "unknown" ? "unknown" : `(${valType})[${JSON.stringify(keyNode.name)}]`;
          scopedBindings.set(keyNode.name, fieldType);
          scopedTypeBindings.set(keyNode.name, fieldType);
        }
      }
      return;
    }
    reportUnsupported(pattern, "unsupported binding pattern", helperPath);
  };

  const ensureRecursiveHelperEmitted = (
    helper: HelperFunctionDef,
    helperPath: readonly string[],
  ): string => {
    const existing = recursiveState.emittedNames.get(helper.name);
    if (existing) return existing;

    const base = `__formaHelper_${camelIdentifier(helper.name) || "fn"}`;
    const reserved = new Set(recursiveState.emittedNames.values());
    let fnName = base;
    for (let suffix = 1; reserved.has(fnName); suffix++) fnName = `${base}_${suffix}`;
    recursiveState.emittedNames.set(helper.name, fnName);

    const localUsed = new Set<string>();
    const scopedBindings = new Map<string, string>();
    const scopedTypeBindings = new Map<string, string>();
    const paramDecls: string[] = [];
    const preludeStatements: string[] = [];

    for (let i = 0; i < helper.fixedParams.length; i++) {
      const pat = helper.fixedParams[i]!;
      if (pat._tag === "Sym") {
        const local = allocateFreshLocal(pat.name === "_" ? `arg_${i}` : pat.name, localUsed);
        paramDecls.push(`${local}: unknown`);
        if (pat.name !== "_") {
          scopedBindings.set(pat.name, local);
          scopedTypeBindings.set(pat.name, "unknown");
        }
      } else {
        const paramVar = allocateFreshLocal(`arg_${i}`, localUsed);
        paramDecls.push(`${paramVar}: unknown`);
        bindPatternValue(
          pat,
          paramVar,
          "unknown",
          scopedBindings,
          scopedTypeBindings,
          preludeStatements,
          [...helperPath, helper.name],
          false,
          true,
        );
      }
    }
    if (helper.restParam !== undefined) {
      const restLocal = allocateFreshLocal(helper.restParam, localUsed);
      paramDecls.push(`...${restLocal}: readonly unknown[]`);
      scopedBindings.set(helper.restParam, restLocal);
      scopedTypeBindings.set(helper.restParam, "readonly unknown[]");
    }

    const nextActive = new Set<string>([helper.name]);
    const bodyCode = projectExpr(
      helper.body,
      scopedBindings,
      scopedTypeBindings,
      nextActive,
      [...helperPath, helper.name],
      false,
      false,
      true,
    );
    const retType = inferRecursiveHelperReturnType(helper.body);
    const fnCode =
      preludeStatements.length > 0
        ? `function ${fnName}(${paramDecls.join(", ")}): ${retType} { ${preludeStatements.join(" ")} return (${bodyCode}); }`
        : `function ${fnName}(${paramDecls.join(", ")}): ${retType} { return (${bodyCode}); }`;

    recursiveState.emittedCode.set(helper.name, fnCode);
    return fnName;
  };

  const inferRecursiveHelperReturnType = (body: SExpr): string => {
    if (body._tag === "List") {
      const op = head(body);
      if (op === "str") return "string";
      if (op === "if" && body.items.length >= 3) {
        const t = inferRecursiveHelperReturnType(body.items[2]!);
        const e = body.items[3] ? inferRecursiveHelperReturnType(body.items[3]!) : "undefined";
        if (t === "string" && e === "string") return "string";
      }
    }
    return "unknown";
  };

  const invokeHelper = (
    callExpr: SExpr,
    helper: HelperFunctionDef,
    args: readonly SExpr[],
    bindings: ReadonlyMap<string, string>,
    currentTypeBindings: ReadonlyMap<string, string>,
    activeHelpers: ReadonlySet<string>,
    helperPath: readonly string[],
    inTypePos: boolean,
    useAsConst: boolean,
    unknownParams: boolean,
  ): string => {
    trace?.usedHelpers.add(helper.name);
    const fixedCount = helper.fixedParams.length;
    if (helper.restParam === undefined) {
      if (args.length !== fixedCount) {
        return reportUnsupported(
          callExpr,
          `helper "${helper.name}" expects ${fixedCount} argument(s), got ${args.length}`,
          helperPath,
        );
      }
    } else if (args.length < fixedCount) {
      return reportUnsupported(
        callExpr,
        `helper "${helper.name}" expects at least ${fixedCount} argument(s), got ${args.length}`,
        helperPath,
      );
    }

    if (helper.checked) {
      let id = recursiveState.emittedNames.get(helper.name);
      if (!id) {
        try {
          for (const fn of emitCheckedHelpers(helper, adapters, helperDefs, recursiveState.emittedNames, trace?.usedHelpers)) {
            if (fn.usesStr) recursiveState.runtime.add("str");
            recursiveState.emittedNames.set(fn.name, fn.identifier);
            recursiveState.emittedCode.set(fn.name, fn.code);
          }
          id = recursiveState.emittedNames.get(helper.name)!;
        } catch (error) {
          if (error instanceof CheckedHelperError) {
            return reportUnsupported(error.expression, "checked Core: " + error.message, [...helperPath, ...error.path]);
          }
          return reportUnsupported(helper.body, "checked Core: " + (error instanceof Error ? error.message : String(error)),
            [...helperPath, helper.name]);
        }
      }
      const inputs = args.map(a => projectExpr(a, inTypePos ? currentTypeBindings : bindings, currentTypeBindings,
        activeHelpers, helperPath, inTypePos, !inTypePos, unknownParams));
      const call = inputs.join(", ");
      return inTypePos ? `ReturnType<typeof ${id}<${call}>>` : `${id}(${call})`;
    }

    if (recursiveHelpers.has(helper.name) || activeHelpers.has(helper.name)) {
      const fnName = ensureRecursiveHelperEmitted(helper, helperPath);
      if (inTypePos) return inferRecursiveHelperReturnType(helper.body);
      const loweredArgs = args.map((a) =>
        projectExpr(a, bindings, currentTypeBindings, activeHelpers, helperPath, false, false, unknownParams),
      );
      return `${fnName}(${loweredArgs.join(", ")})`;
    }

    const nextActive = new Set(activeHelpers);
    nextActive.add(helper.name);
    const nextPath = [...helperPath, helper.name];
    const scopedBindings = new Map<string, string>();
    const scopedTypeBindings = new Map<string, string>();
    const statements: string[] = [];

    for (let i = 0; i < fixedCount; i++) {
      const argExpr = args[i]!;
      const argType = projectExpr(
        argExpr,
        currentTypeBindings,
        currentTypeBindings,
        activeHelpers,
        helperPath,
        true,
        false,
        unknownParams,
      );
      const argVal = inTypePos
        ? argType
        : projectExpr(argExpr, bindings, currentTypeBindings, activeHelpers, helperPath, false, useAsConst, unknownParams);
      bindPatternValue(
        helper.fixedParams[i]!,
        argVal,
        argType,
        scopedBindings,
        scopedTypeBindings,
        statements,
        nextPath,
        inTypePos,
        unknownParams,
      );
    }

    if (helper.restParam !== undefined) {
      const restArgs = args.slice(fixedCount);
      const restTypes = restArgs.map((a) =>
        projectExpr(a, currentTypeBindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams),
      );
      const restType = restTypes.length === 0 ? "readonly []" : `readonly [${restTypes.join(", ")}]`;
      if (!inTypePos) {
        const restVals = restArgs.map((a) =>
          projectExpr(a, bindings, currentTypeBindings, activeHelpers, helperPath, false, useAsConst, unknownParams),
        );
        const local = allocateFreshLocal(helper.restParam, usedNames);
        statements.push(`const ${local} = [${restVals.join(", ")}]${useAsConst ? " as const" : ""};`);
        scopedBindings.set(helper.restParam, local);
      } else {
        scopedBindings.set(helper.restParam, restType);
      }
      scopedTypeBindings.set(helper.restParam, restType);
    }

    if (inTypePos) {
      return projectExpr(helper.body, scopedBindings, scopedTypeBindings, nextActive, nextPath, true, false, unknownParams);
    }
    const loweredBody = projectExpr(
      helper.body,
      scopedBindings,
      scopedTypeBindings,
      nextActive,
      nextPath,
      false,
      useAsConst,
      unknownParams,
    );
    if (statements.length === 0) return loweredBody;
    return `(() => { ${statements.join(" ")} return ${loweredBody}; })()`;
  };

  const lowerLambdaParam = (
    paramExpr: SExpr,
    itemJsExpr: string,
    itemTsType: string,
    outerBindings: ReadonlyMap<string, string>,
    outerTypeBindings: ReadonlyMap<string, string>,
    helperPath: readonly string[],
    unknownParams: boolean,
  ): {
    readonly paramName: string;
    readonly preludeStatements: readonly string[];
    readonly innerBindings: Map<string, string>;
    readonly innerTypeBindings: Map<string, string>;
  } => {
    const innerBindings = new Map(outerBindings);
    const innerTypeBindings = new Map(outerTypeBindings);
    if (paramExpr._tag === "Sym") {
      const local = allocateFreshLocal(paramExpr.name === "_" ? itemJsExpr : paramExpr.name, usedNames);
      if (paramExpr.name !== "_") {
        innerBindings.set(paramExpr.name, local);
        innerTypeBindings.set(paramExpr.name, itemTsType);
      }
      return { paramName: local, preludeStatements: [], innerBindings, innerTypeBindings };
    }
    if (paramExpr._tag === "Vector" || (
      paramExpr._tag === "Map" &&
      paramExpr.pairs.length === 1 &&
      paramExpr.pairs[0]![0]._tag === "Sym" &&
      paramExpr.pairs[0]![0].name === ":keys" &&
      paramExpr.pairs[0]![1]._tag === "Vector"
    )) {
      const itemVar = allocateFreshLocal(itemJsExpr, usedNames);
      const stmts: string[] = [];
      bindPatternValue(
        paramExpr,
        itemVar,
        itemTsType,
        innerBindings,
        innerTypeBindings,
        stmts,
        helperPath,
        false,
        unknownParams,
      );
      return { paramName: itemVar, preludeStatements: stmts, innerBindings, innerTypeBindings };
    }
    reportUnsupported(paramExpr, "unsupported lambda parameter pattern", helperPath);
    const fallback = allocateFreshLocal(itemJsExpr, usedNames);
    return { paramName: fallback, preludeStatements: [], innerBindings, innerTypeBindings };
  };

  const lowerUnaryCallback = (
    callExpr: SExpr,
    fnExpr: SExpr,
    collExpr: SExpr,
    op: "map" | "mapcat" | "filter",
    bindings: ReadonlyMap<string, string>,
    currentTypeBindings: ReadonlyMap<string, string>,
    activeHelpers: ReadonlySet<string>,
    helperPath: readonly string[],
    inTypePos: boolean,
    unknownParams: boolean,
  ): string => {
    const collType = projectExpr(
      collExpr,
      currentTypeBindings,
      currentTypeBindings,
      activeHelpers,
      helperPath,
      true,
      false,
      unknownParams,
    );
    const elemType = extractElementTsType(collType);
    const jsMethod = op === "mapcat" ? "flatMap" : op === "filter" ? "filter" : "map";

    const lowerColl = (): string => {
      const raw = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, helperPath, false, false, unknownParams);
      return unknownParams || collType === "unknown" ? `(${raw} as readonly unknown[])` : `(${raw})`;
    };

    // Eta-expand named callbacks before lowering so JS never supplies index/array.
    if (fnExpr._tag === "Sym" && (
      (adapters && Object.hasOwn(adapters, fnExpr.name)) ||
      helperDefs.has(fnExpr.name) || UNARY_CALLBACK_BUILTINS.has(fnExpr.name)
    )) {
      const item: SExpr = { _tag: "Sym", name: "item", loc: fnExpr.loc };
      fnExpr = { _tag: "List", loc: fnExpr.loc, items: [
        { ...item, name: "fn" }, { _tag: "Vector", items: [item], loc: item.loc },
        { _tag: "List", items: [fnExpr, item], loc: callExpr.loc },
      ] };
    }
    // Inline (fn [param] body)
    if (
      fnExpr._tag === "List" &&
      head(fnExpr) === "fn" &&
      fnExpr.items.length === 3 &&
      fnExpr.items[1]?._tag === "Vector" &&
      fnExpr.items[1].items.length === 1
    ) {
      const paramExpr = fnExpr.items[1].items[0]!;
      const fnBody = fnExpr.items[2]!;
      const { paramName, preludeStatements, innerBindings, innerTypeBindings } = lowerLambdaParam(
        paramExpr,
        "item",
        elemType,
        bindings,
        currentTypeBindings,
        helperPath,
        unknownParams,
      );
      if (inTypePos) {
        if (op === "filter") return `readonly (${elemType})[]`;
        const bodyType = projectExpr(
          fnBody,
          innerTypeBindings,
          innerTypeBindings,
          activeHelpers,
          helperPath,
          true,
          false,
          unknownParams,
        );
        return op === "mapcat" ? `readonly (${extractElementTsType(bodyType)})[]` : `readonly (${bodyType})[]`;
      }
      const collVal = lowerColl();
      if (op === "filter") {
        const predVal = lowerFormaTruthy(fnBody, innerBindings, innerTypeBindings, activeHelpers, helperPath, unknownParams);
        if (preludeStatements.length > 0) {
          return `${collVal}.filter((${paramName}) => { ${preludeStatements.join(" ")} return ${predVal}; })`;
        }
        return `${collVal}.filter((${paramName}) => ${predVal})`;
      }
      const bodyVal = projectExpr(
        fnBody,
        innerBindings,
        innerTypeBindings,
        activeHelpers,
        helperPath,
        false,
        true,
        unknownParams,
      );
      if (preludeStatements.length > 0) {
        return `${collVal}.${jsMethod}((${paramName}) => { ${preludeStatements.join(" ")} return (${bodyVal}); })`;
      }
      return `${collVal}.${jsMethod}((${paramName}) => (${bodyVal}))`;
    }

    return reportUnsupported(
      callExpr,
      `${op} expects a single-argument (fn [x] ...) lambda, unary builtin, pure helper, or registered adapter`,
      helperPath,
      fnExpr._tag === "Sym" ? fnExpr.name : undefined,
    );
  };

  const projectExpr = (
    e: SExpr,
    bindings: ReadonlyMap<string, string>,
    currentTypeBindings: ReadonlyMap<string, string>,
    activeHelpers: ReadonlySet<string>,
    helperPath: readonly string[],
    inTypePos: boolean,
    useAsConst: boolean,
    unknownParams: boolean,
  ): string => {
    const valueOf = (expr: SExpr) =>
      projectExpr(expr, bindings, currentTypeBindings, activeHelpers, helperPath, false, false, unknownParams);
    const typeOf = (expr: SExpr) =>
      projectExpr(expr, currentTypeBindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
    const project = (expr: SExpr) =>
      projectExpr(expr, bindings, currentTypeBindings, activeHelpers, helperPath, inTypePos, useAsConst, unknownParams);
    if (e._tag === "Sym") {
      if (bindings.has(e.name)) return bindings.get(e.name)!;
      if (e.name === "nil") return "undefined";
      if (e.name.startsWith(":")) return JSON.stringify(e.name.slice(1));
      if (constantDefs.has(e.name) && !activeHelpers.has(e.name)) {
        const nextActive = new Set(activeHelpers);
        nextActive.add(e.name);
        return projectExpr(
          constantDefs.get(e.name)!,
          new Map(),
          new Map(),
          nextActive,
          [...helperPath, e.name],
          inTypePos,
          useAsConst,
          unknownParams,
        );
      }
      return reportUnsupported(e, `unbound symbol "${e.name}"`, helperPath);
    }
    if (e._tag === "Str" || e._tag === "Num" || e._tag === "Bool") {
      return JSON.stringify(e.value);
    }
    if (e._tag === "Vector") {
      if (inTypePos) {
        return e.items.length === 0
          ? "readonly []"
          : `readonly [${e.items
              .map((item) => projectExpr(item, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams))
              .join(", ")}]`;
      }
      return `[${e.items
        .map((item) => valueOf(item))
        .join(", ")}]${useAsConst ? " as const" : ""}`;
    }
    if (e._tag === "Map") {
      const entries = e.pairs.map(([k, v]) => {
        const key = mapKey(k);
        if (!key && k._tag !== "Str") {
          reportUnsupported(k, "record keys must be static keywords or strings", helperPath);
          return `"__invalid__": undefined`;
        }
        const property = !inTypePos && key === "__proto__" ? '["__proto__"]' : JSON.stringify(key);
        return `${inTypePos ? "readonly " : ""}${property}: ${project(v)}`;
      });
      const literal = formatObject(entries, inTypePos, useAsConst);
      if (!inTypePos && e.pairs.some(([k]) => /^\d+$/.test(mapKey(k)))) {
        recursiveState.runtime.add("remember");
        return `__formaRemember(${literal}, ${JSON.stringify(e.pairs.map(([k]) => mapKey(k)))})`;
      }
      return literal;
    }
    if (e._tag === "List") {
      const op = head(e);
      if (!op) return reportUnsupported(e, "missing operator", helperPath);
      const args = e.items.slice(1);

      if (adapters && Object.prototype.hasOwnProperty.call(adapters, op)) {
        return invokeAdapter(op, adapters[op]!, args, bindings, currentTypeBindings, activeHelpers, helperPath, inTypePos, unknownParams);
      }

      if (op === "let" && args.length >= 2 && args[0]?._tag === "Vector") {
        const pairItems = args[0].items;
        if (pairItems.length % 2 !== 0) {
          return reportUnsupported(args[0], "let bindings vector must have an even number of forms", helperPath);
        }
        const scopedBindings = new Map(bindings);
        const scopedTypeBindings = new Map(currentTypeBindings);
        const statements: string[] = [];

        for (let i = 0; i < pairItems.length; i += 2) {
          const lhs = pairItems[i]!;
          const rhs = pairItems[i + 1]!;
          const rhsType = projectExpr(rhs, scopedTypeBindings, scopedTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
          const rhsVal = inTypePos
            ? rhsType
            : projectExpr(rhs, scopedBindings, scopedTypeBindings, activeHelpers, helperPath, false, useAsConst, unknownParams);
          bindPatternValue(lhs, rhsVal, rhsType, scopedBindings, scopedTypeBindings, statements, helperPath, inTypePos, unknownParams);
        }

        const bodyExpr = args[args.length - 1]!;
        if (inTypePos) {
          return projectExpr(bodyExpr, scopedBindings, scopedTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
        }
        const loweredBody = projectExpr(
          bodyExpr,
          scopedBindings,
          scopedTypeBindings,
          activeHelpers,
          helperPath,
          false,
          useAsConst,
          unknownParams,
        );
        return `(() => { ${statements.join(" ")} return ${loweredBody}; })()`;
      }

      if ((op === "map" || op === "mapcat" || op === "filter") && args.length === 2) {
        return lowerUnaryCallback(
          e,
          args[0]!,
          args[1]!,
          op,
          bindings,
          currentTypeBindings,
          activeHelpers,
          helperPath,
          inTypePos,
          unknownParams,
        );
      }

      if (op === "reduce" && args.length === 3) {
        const fnExpr = args[0]!;
        const initExpr = args[1]!;
        const collExpr = args[2]!;
        if (
          fnExpr._tag === "List" &&
          head(fnExpr) === "fn" &&
          fnExpr.items.length === 3 &&
          fnExpr.items[1]?._tag === "Vector" &&
          fnExpr.items[1].items.length === 2
        ) {
          const collType = typeOf(collExpr);
          const elemType = extractElementTsType(collType);
          const accParam = fnExpr.items[1].items[0]!;
          const itemParam = fnExpr.items[1].items[1]!;
          if (accParam._tag !== "Sym") {
            return reportUnsupported(accParam, "reduce accumulator parameter must be a symbol", helperPath);
          }

          let accTsType: string;
          if (initExpr._tag === "Map" && initExpr.pairs.length === 0) {
            // Empty record accumulator (e.g. `compact` or `choice/labels`):
            // infer value type from the assoc value expression inside the callback!
            const probeBindings = new Map(currentTypeBindings);
            probeBindings.set(accParam.name, "Record<string, unknown>");
            const probeStmts: string[] = [];
            bindPatternValue(itemParam, elemType, elemType, probeBindings, probeBindings, probeStmts, helperPath, true, unknownParams);
            const assocValExpr = findAssocValueExprInReduce(fnExpr.items[2]!);
            let valueType = "unknown";
            if (assocValExpr) {
              const rawValType = projectExpr(
                assocValExpr,
                probeBindings,
                probeBindings,
                activeHelpers,
                helperPath,
                true,
                false,
                unknownParams,
              );
              if (assocValExpr._tag === "Sym" && isNilFilterReduce(fnExpr.items[2]!, assocValExpr.name)) {
                valueType =
                  rawValType === "unknown" || rawValType.includes("[keyof ")
                    ? "unknown"
                    : `Exclude<${rawValType}, undefined | null>`;
              } else {
                valueType = rawValType;
              }
            }
            accTsType = `Record<string, ${valueType}>`;
          } else if (initExpr._tag === "Vector" && initExpr.items.length === 0) {
            accTsType = "readonly unknown[]";
          } else {
            if (unknownParams || collType === "unknown") {
              accTsType = "unknown";
            } else {
              const rawInitType = typeOf(initExpr);
              accTsType = widenReduceInitType(rawInitType);
            }
          }

          if (inTypePos) return accTsType;

          const accLocal = allocateFreshLocal(accParam.name, usedNames);
          const { paramName, preludeStatements, innerBindings, innerTypeBindings } = lowerLambdaParam(
            itemParam,
            "item",
            elemType,
            bindings,
            currentTypeBindings,
            helperPath,
            unknownParams,
          );
          innerBindings.set(accParam.name, accLocal);
          innerTypeBindings.set(accParam.name, accTsType);
          const initVal = valueOf(initExpr);
          const rawCollVal = valueOf(collExpr);
          const collVal = unknownParams || collType === "unknown" ? `(${rawCollVal} as readonly unknown[])` : `(${rawCollVal})`;
          const bodyVal = projectExpr(
            fnExpr.items[2]!,
            innerBindings,
            innerTypeBindings,
            activeHelpers,
            helperPath,
            false,
            false,
            unknownParams,
          );
          if (preludeStatements.length > 0) {
            return `${collVal}.reduce<${accTsType}>((${accLocal}, ${paramName}) => { ${preludeStatements.join(" ")} return (${bodyVal}); }, ${initVal})`;
          }
          return `${collVal}.reduce<${accTsType}>((${accLocal}, ${paramName}) => (${bodyVal}), ${initVal})`;
        }
        return reportUnsupported(e, "reduce expects (reduce (fn [acc x] ...) init coll)", helperPath);
      }

      if ((op === "meta/entries" || op === "keys" || op === "vals") && args.length === 1) {
        const recType = typeOf(args[0]!);
        if (inTypePos) {
          if (op === "keys") return "readonly string[]";
          const value = recordValueTsType(recType);
          return op === "vals" ? `readonly (${value})[]` : `readonly (readonly [string, ${value}])[]`;
        }
        recursiveState.runtime.add(op === "keys" ? "keys" : "entries");
        const recVal = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, false, true, unknownParams);
        const safeRec = unknownParams || recType === "unknown" ? `(${recVal} as Record<string, unknown>)` : recVal;
        if (op === "keys") return `__formaKeys(${safeRec})`;
        const entries = `__formaEntries(${safeRec})`;
        return op === "vals" ? `${entries}.map(([, value]) => value)` : entries;
      }

      if (op === "conj" && args.length >= 2) {
        if (inTypePos) {
          const baseElem = extractElementTsType(
            projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams),
          );
          const itemTypes = args
            .slice(1)
            .map((a) => projectExpr(a, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams));
          return `readonly (${[baseElem, ...itemTypes].join(" | ")})[]`;
        }
        const baseType = typeOf(args[0]!);
        const baseVal = valueOf(args[0]!);
        const safeBase = unknownParams || baseType === "unknown" ? `(${baseVal} as readonly unknown[])` : `(${baseVal})`;
        const items = args
          .slice(1)
          .map((a) => valueOf(a));
        return `[...${safeBase}, ${items.join(", ")}]`;
      }

      if (op === "nth" && args.length === 2) {
        if (inTypePos) {
          const collType = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
          return `(${extractElementTsType(collType)}) | undefined`;
        }
        const collType = typeOf(args[0]!);
        const collVal = valueOf(args[0]!);
        const idxVal = valueOf(args[1]!);
        const safeColl = unknownParams || collType === "unknown" ? `(${collVal} as readonly unknown[])` : `(${collVal})`;
        return `${safeColl}[${idxVal}]`;
      }

      if (op === "apply" && args.length === 2 && args[0]?._tag === "Sym") {
        const targetOp = args[0].name;
        const collExpr = args[1]!;
        if (targetOp === "merge") {
          if (inTypePos) return "Record<string, unknown>";
          const collVal = valueOf(collExpr);
          return `Object.assign({}, ...(${collVal} as readonly object[]))`;
        }
        if (targetOp === "concat") {
          if (inTypePos) {
            const collType = typeOf(collExpr);
            return `readonly (${extractElementTsType(extractElementTsType(collType))})[]`;
          }
          const collVal = valueOf(collExpr);
          return `(${collVal} as readonly (readonly unknown[])[]).flat()`;
        }
        if (targetOp === "str") {
          if (inTypePos) return "string";
          const collVal = valueOf(collExpr);
          return `(${collVal} as readonly unknown[]).join("")`;
        }
      }

      if (op === "concat" && args.length >= 1) {
        if (inTypePos) {
          const elemTypes = args.map((a) =>
            extractElementTsType(projectExpr(a, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams)),
          );
          return `readonly (${elemTypes.join(" | ")})[]`;
        }
        return `[${args
          .map((a) => {
            const aType = typeOf(a);
            const aVal = valueOf(a);
            return unknownParams || aType === "unknown" ? `...(${aVal} as readonly unknown[])` : `...(${aVal})`;
          })
          .join(", ")}]`;
      }

      if (op === "first" && args.length === 1) {
        if (inTypePos) {
          const collType = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
          return `(${extractElementTsType(collType)}) | undefined`;
        }
        const collType = typeOf(args[0]!);
        const collVal = valueOf(args[0]!);
        const safeColl = unknownParams || collType === "unknown" ? `(${collVal} as readonly unknown[])` : `(${collVal})`;
        return `${safeColl}[0]`;
      }

      if (op === "rest" && args.length === 1) {
        if (inTypePos) {
          const collType = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
          return `readonly (${extractElementTsType(collType)})[]`;
        }
        const collType = typeOf(args[0]!);
        const collVal = valueOf(args[0]!);
        const safeColl = unknownParams || collType === "unknown" ? `(${collVal} as readonly unknown[])` : `(${collVal})`;
        return `${safeColl}.slice(1)`;
      }

      if (op === "count" && args.length === 1) {
        if (inTypePos) return "number";
        const collType = typeOf(args[0]!);
        const collVal = valueOf(args[0]!);
        const safeColl = unknownParams || collType === "unknown" ? `(${collVal} as { readonly length: number })` : `(${collVal})`;
        return `${safeColl}.length`;
      }

      if (op === "empty?" && args.length === 1) {
        if (inTypePos) return "boolean";
        const collType = typeOf(args[0]!);
        const val = valueOf(args[0]!);
        const safeLen =
          unknownParams || collType === "unknown" ? `(${val} as { readonly length: number }).length` : `(${val}).length`;
        return `((${val}) === undefined || (${val}) === null || ${safeLen} === 0)`;
      }

      if (op === "contains?" && args.length === 2) {
        if (inTypePos) return "boolean";
        const target = valueOf(args[0]!);
        const key = valueOf(args[1]!);
        recursiveState.runtime.add("contains");
        return `__formaContains(${target}, ${key})`;
      }

      if (op === "list?" && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = valueOf(args[0]!);
        return `Array.isArray(${val})`;
      }

      if (["string?", "symbol?", "number?", "boolean?"].includes(op) && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = valueOf(args[0]!);
        if (!unknownParams && symbolNames.has(val) && (op === "symbol?" || op === "string?")) {
          return String(op === "symbol?");
        }
        return `(typeof (${val}) === "${op.slice(0, -1)}")`;
      }

      if (op === "split" && args.length === 2) {
        if (inTypePos) return "readonly string[]";
        const strVal = valueOf(args[0]!);
        const sepVal = valueOf(args[1]!);
        return `String(${strVal}).split(String(${sepVal}))`;
      }

      if ((op === "name" || op === "keyword" || op === "keyword/name") && args.length === 1) {
        if (inTypePos) return "string";
        const val = valueOf(args[0]!);
        return `String(${val}).replace(/^:/, "")`;
      }

      if (op === "assoc" && args.length >= 3 && (args.length - 1) % 2 === 0) {
        const baseExpr = args[0]!;
        const baseType = typeOf(baseExpr);
        const base = project(baseExpr);
        const safeBase = !inTypePos && (unknownParams || baseType === "unknown") ? `(${base} as Record<string, unknown>)` : `(${base})`;
        const staticKeys: string[] = [];
        const staticEntries: string[] = [];
        const dynamicValueTypes: string[] = [];
        const valueEntries: string[] = [];

        for (let i = 1; i < args.length; i += 2) {
          const keyNode = args[i]!;
          const valNode = args[i + 1]!;
          const val = project(valNode);
          if (isStaticKeyExpr(keyNode)) {
            const key = mapKey(keyNode);
            staticKeys.push(JSON.stringify(key));
            staticEntries.push(`readonly ${JSON.stringify(key)}: ${val}`);
            valueEntries.push(`[${JSON.stringify(key)}]: ${val}`);
          } else {
            if (inTypePos) {
              dynamicValueTypes.push(val);
            } else {
              const keyCode = valueOf(keyNode);
              valueEntries.push(`[String(${keyCode})]: ${val}`);
            }
          }
        }
        if (inTypePos) {
          let resultType = staticKeys.length > 0 ? `(Omit<${base}, ${staticKeys.join(" | ")}> & { ${staticEntries.join("; ")} })` : base;
          if (dynamicValueTypes.length > 0) {
            const dynType = `Readonly<Record<string, ${dynamicValueTypes.join(" | ")}>>`;
            resultType = base.trim() === "{ }" || base.trim() === "{}" ? dynType : `(${resultType} & ${dynType})`;
          }
          return resultType;
        }
        recursiveState.runtime.add("merge");
        return valueEntries.reduce((result, entry) => `__formaMerge(${result}, { ${entry} })`, safeBase);
      }

      if (op === "dissoc" && args.length >= 2) {
        const baseType = typeOf(args[0]!);
        const base = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, inTypePos, false, unknownParams);
        const keys: string[] = [];
        for (const keyNode of args.slice(1)) {
          const key = mapKey(keyNode);
          if (!isStaticKeyExpr(keyNode)) {
            return reportUnsupported(keyNode, "dissoc keys must be static keywords or strings", helperPath);
          }
          keys.push(JSON.stringify(key));
        }
        if (inTypePos) {
          return `Omit<${base}, ${keys.join(" | ")}>`;
        }
        const destruct = keys.map((k, idx) => `${k}: __drop_${idx}`).join(", ");
        const target = unknownParams || baseType === "unknown" ? `(${base} as Record<string, unknown>)` : base;
        recursiveState.runtime.add("keys");
        return `((__source) => { const { ${destruct}, ...__rest } = __source; return __formaRemember(__rest, __formaKeys(__source).filter(key => ![${keys.join(", ")}].includes(key))); })(${target})`;
      }

      if (op === "merge" && args.length >= 1) {
        const lowered = args.map((a) => {
          const aType = typeOf(a);
          const aVal = projectExpr(a, bindings, currentTypeBindings, activeHelpers, helperPath, inTypePos, false, unknownParams);
          return !inTypePos && (unknownParams || aType === "unknown") ? `(${aVal} as Record<string, unknown>)` : `(${aVal})`;
        });
        if (inTypePos) {
          return `(${lowered.join(" & ")})`;
        }
        recursiveState.runtime.add("merge");
        return lowered.reduce((left, right) => `__formaMerge(${left}, ${right})`, "{}");
      }

      if (op === "some?" && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = valueOf(args[0]!);
        return `((${val}) !== undefined && (${val}) !== null)`;
      }

      if (op === "nil?" && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = valueOf(args[0]!);
        return `((${val}) === undefined || (${val}) === null)`;
      }

      if (op === "not" && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = valueOf(args[0]!);
        return `(((${val}) as unknown) === false || (${val}) === undefined || (${val}) === null)`;
      }

      if ((op === "=" || op === "!=") && args.length === 2) {
        if (inTypePos) return "boolean";
        const left = valueOf(args[0]!);
        const right = valueOf(args[1]!);
        return `(((${left}) as unknown) ${op === "=" ? "===" : "!=="} ((${right}) as unknown))`;
      }

      if (op === "or" && args.length >= 1) {
        if (inTypePos) {
          if (args.length === 1) {
            return projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
          }
          return args.reduceRight((acc, cur, idx) => {
            const curType = projectExpr(cur, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
            if (idx === args.length - 1) return curType;
            return acc === "undefined"
              ? `${curType} | undefined`
              : `(Exclude<${curType}, false | undefined | null> | ${acc})`;
          }, "");
        }
        return args.reduceRight((acc, cur, idx) => {
          const curVal = projectExpr(cur, bindings, currentTypeBindings, activeHelpers, helperPath, false, useAsConst, unknownParams);
          if (idx === args.length - 1) {
            return cur._tag === "Bool" || cur._tag === "Str" || cur._tag === "Num" ? `${curVal} as const` : curVal;
          }
          return `(<const T,>(__v: T) => ((__v as unknown) !== false && __v !== undefined && __v !== null ? __v : ${acc}))(${curVal})`;
        }, "");
      }

      if (op === "and" && args.length >= 1) {
        if (inTypePos) {
          if (args.length === 1) {
            return projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
          }
          const types = args.map((a) =>
            projectExpr(a, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams),
          );
          return `(${types.join(" | ")})`;
        }
        return args.reduceRight((acc, cur, idx) => {
          const curVal = projectExpr(cur, bindings, currentTypeBindings, activeHelpers, helperPath, false, useAsConst, unknownParams);
          if (idx === args.length - 1) {
            return cur._tag === "Bool" || cur._tag === "Str" || cur._tag === "Num" ? `${curVal} as const` : curVal;
          }
          return `(<const T,>(__v: T) => ((__v as unknown) === false || __v === undefined || __v === null ? __v : ${acc}))(${curVal})`;
        }, "");
      }

      if (op === "if" && (args.length === 2 || args.length === 3)) {
        const thenVal = project(args[1]!);
        const elseVal =
          args.length === 3
            ? project(args[2]!)
            : "undefined";
        if (inTypePos) {
          return `(${thenVal} | ${elseVal})`;
        }
        const condVal = lowerFormaTruthy(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, unknownParams);
        return `(${condVal} ? ${thenVal} : ${elseVal})`;
      }

      if (op === "when" && args.length >= 2) {
        const bodyVal = project(args[args.length - 1]!);
        if (inTypePos) {
          return `(${bodyVal} | undefined)`;
        }
        const condVal = lowerFormaTruthy(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, unknownParams);
        return `(${condVal} ? ${bodyVal} : undefined)`;
      }

      if (op === "cond" && args.length >= 2 && args.length % 2 === 0) {
        if (inTypePos) {
          const branchTypes: string[] = [];
          let hasElse = false;
          for (let i = 0; i < args.length; i += 2) {
            const testExpr = args[i]!;
            if (testExpr._tag === "Sym" && testExpr.name === ":else") hasElse = true;
            branchTypes.push(projectExpr(args[i + 1]!, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams));
          }
          if (!hasElse) branchTypes.push("undefined");
          return `(${branchTypes.join(" | ")})`;
        }
        let exprCode = "undefined";
        for (let i = args.length - 2; i >= 0; i -= 2) {
          const testExpr = args[i]!;
          const resultExpr = projectExpr(
            args[i + 1]!,
            bindings,
            currentTypeBindings,
            activeHelpers,
            helperPath,
            false,
            useAsConst,
            unknownParams,
          );
          if (testExpr._tag === "Sym" && testExpr.name === ":else") {
            exprCode = resultExpr;
          } else {
            const condVal = lowerFormaTruthy(testExpr, bindings, currentTypeBindings, activeHelpers, helperPath, unknownParams);
            exprCode = `(${condVal} ? ${resultExpr} : ${exprCode})`;
          }
        }
        return exprCode;
      }

      if (op === "get" && (args.length === 2 || args.length === 3)) {
        const targetType = typeOf(args[0]!);
        const target = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, helperPath, inTypePos, false, unknownParams);
        const isStatic = isStaticKeyExpr(args[1]!);
        const keyLiteral = isStatic ? JSON.stringify(mapKey(args[1]!)) : undefined;
        const indexed = /^(?:Readonly<)?Record</.test(targetType);
        if (inTypePos) {
          const propType = indexed ? `(${recordValueTsType(targetType)} | undefined)`
            : targetType === "unknown" || !keyLiteral ? "unknown" : `(${target})[${keyLiteral}]`;
          if (args.length === 3) {
            const fallbackType = projectExpr(args[2]!, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams);
            return `(Exclude<${propType}, undefined> | ${fallbackType})`;
          }
          return propType;
        }
        const safeTarget = unknownParams || targetType === "unknown" ? `(${target} as Record<string, unknown> | undefined)` : `(${target})`;
        const keyAccess =
          keyLiteral ?? `String(${valueOf(args[1]!)})`;
        const dictionary = unknownParams || targetType === "unknown" || indexed || !keyLiteral;
        const access = !dictionary
          ? `${safeTarget}?.[${keyAccess}]`
          : `((__target, __key: string) => __target != null && Object.prototype.hasOwnProperty.call(__target, __key) ? __target[__key] : undefined)(${safeTarget}, ${keyAccess})`;
        if (args.length === 3) {
          const fallback = valueOf(args[2]!);
          return `(${access} ?? ${fallback})`;
        }
        return access;
      }

      if (op === "str") {
        if (inTypePos) return "string";
        recursiveState.runtime.add("str");
        const parts = args.map(a => valueOf(a));
        return `__formaStr(${parts.join(", ")})`;
      }

      if (op === "list" || op === "vec") {
        if (inTypePos) {
          return args.length === 0
            ? "readonly []"
            : `readonly [${args
                .map((a) => projectExpr(a, bindings, currentTypeBindings, activeHelpers, helperPath, true, false, unknownParams))
                .join(", ")}]`;
        }
        return `[${args
          .map((a) => valueOf(a))
          .join(", ")}]${useAsConst ? " as const" : ""}`;
      }

      if (helperDefs.has(op)) {
        return invokeHelper(
          e,
          helperDefs.get(op)!,
          args,
          bindings,
          currentTypeBindings,
          activeHelpers,
          helperPath,
          inTypePos,
          useAsConst,
          unknownParams,
        );
      }

      return reportUnsupported(e, `unsupported call "${op}"; supply an explicit adapter in options.adapters`, helperPath, op);
    }
    return reportUnsupported(e, "unsupported expression", helperPath);
  };

  return projectExpr(spec.body, initialBindings, typeBindings, new Set(), [], isTypePosition, asConst, false);
}
