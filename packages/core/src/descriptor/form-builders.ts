import type { Diagnostic, Span } from "../diagnostic/diagnostic.js";
import type { KValue } from "../evaluator/types.js";
import { camelIdentifier, typeName } from "../mechanics/naming.js";
import { parse, toSExprMany } from "../reader/parser.js";
import type { Loc, SExpr } from "../reader/types.js";
import { datum } from "../surface/datum.js";
import { head, name, sym } from "../surface/effect.js";
import type { FormDescriptor } from "./FormDescriptor.js";
import {
  builderIRCode,
  emitFormExpression,
  projectBuilderIR,
  renderTypeScript,
  targetCode,
} from "./form-emitter.js";

export interface FormBuilderTypeSource {
  readonly id?: string | undefined;
  readonly sourceId?: string | undefined;
  readonly source: string;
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

export interface GenerateFormBuildersOptions {
  readonly descriptors: readonly FormDescriptor[];
  readonly forms: readonly string[];
  readonly imports: readonly string[];
  /** Target-specific refinements, e.g. GET payloads use schema field records. */
  readonly typeOverrides?: Readonly<Record<string, string>>;
  readonly inputTypeOverrides?: Readonly<Record<string, string>>;
  readonly typeArguments?: Readonly<Record<string, readonly string[]>>;
  readonly childValueTypes?: Readonly<Record<string, string>>;
  readonly parentValueTypes?: Readonly<Record<string, string>>;
  /**
   * Builder generation mode:
   * - `"emit"` (default): requires `:emit` hooks and generates `{ reference?, ir, value }` builders.
   * - `"ir"`: does not require `:emit` hooks and generates typed IR record builders directly.
   */
  readonly mode?: "emit" | "ir" | undefined;
  /**
   * Allow forms with `:check`, `:scope`, or computed `(fn ...)` `:type` hooks.
   * Always enabled when `mode === "ir"`. When allowed, generated builders include
   * a JSDoc comment noting which prelude validation hooks apply at elaboration time.
   */
  readonly allowCheckedForms?: boolean | undefined;
  /**
   * In `"ir"` mode, map form names to generated Effect Schema / TypeScript IR types
   * (e.g. `{ policy: "PolicyResource" }`).
   */
  readonly returnTypeOverrides?: Readonly<Record<string, string>> | undefined;
  /**
   * Explicit lowering adapters for prelude or host helper calls in `"ir"` mode
   * (e.g. `{ "expr->rule": { value: ([e], ctx) => `compileRule(${ctx.lower(e!)})`, type: () => "Rule" } }`).
   * Helper calls without an adapter are reported as `codegen/unsupported-lowering`
   * diagnostics and their builders are not emitted.
   */
  readonly adapters?: Readonly<Record<string, FormBuilderLoweringAdapter>> | undefined;
  /**
   * Named TypeScript types available in the generated module (for example `typeNames`
   * returned by `generateTypeSchemas`, or a map `{ DestinationAuth: "IR.DestinationAuth" }`).
   * Hole types referencing these names emit the named TypeScript type instead of `unknown`.
   */
  readonly namedTypes?:
    | readonly string[]
    | ReadonlySet<string>
    | Readonly<Record<string, string>>
    | undefined;
  /**
   * Optional Forma prelude sources defining `(type Name ...)` declarations and
   * pure `(define ...)` helper functions. Merged with `sources` when both are provided.
   */
  readonly typeSources?: readonly FormBuilderTypeSource[] | undefined;
  /**
   * Optional Forma prelude sources (e.g. `prelude.sourceInputs`). Supplies both
   * `(type Name ...)` definitions for named type retention and pure `(define ...)`
   * helper functions for automatic TypeScript lowering in `"ir"` mode.
   */
  readonly sources?: readonly FormBuilderTypeSource[] | undefined;
  /**
   * When `true`, throw {@link FormBuilderCodegenError} if any form contains an
   * unsupported lowering expression. When `false` (default), unsupported forms
   * are declined (omitted from `code`), listed in `skippedForms`, and reported
   * in `diagnostics`.
   */
  readonly throwOnUnsupported?: boolean | undefined;
}

export interface GenerateFormBuildersResult {
  readonly code: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly emittedForms: readonly string[];
  readonly skippedForms: readonly string[];
}

export class FormBuilderCodegenError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: readonly Diagnostic[]) {
    const summary = diagnostics.map((d) => d.message).join("\n");
    super(summary || "Form builder code generation failed.");
    this.name = "FormBuilderCodegenError";
    this.diagnostics = diagnostics;
  }
}

class UnsupportedLoweringError extends Error {
  readonly diagnostic: Diagnostic;

  constructor(diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.name = "UnsupportedLoweringError";
    this.diagnostic = diagnostic;
  }
}

interface GenericTypeDef {
  readonly params: readonly string[];
  readonly body: SExpr;
}

interface HelperFunctionDef {
  readonly name: string;
  readonly fixedParams: readonly SExpr[];
  readonly restParam?: string | undefined;
  readonly body: SExpr;
}

interface CollectedPreludeDefinitions {
  readonly typeDefs: ReadonlyMap<string, SExpr>;
  readonly genericDefs: ReadonlyMap<string, GenericTypeDef>;
  readonly helperDefs: ReadonlyMap<string, HelperFunctionDef>;
  readonly constantDefs: ReadonlyMap<string, SExpr>;
}

interface TypeResolutionContext {
  readonly formNames: ReadonlySet<string>;
  readonly returnTypeOverrides?: Readonly<Record<string, string>> | undefined;
  readonly namedTypeMap: ReadonlyMap<string, string>;
  readonly typeDefs: ReadonlyMap<string, SExpr>;
  readonly genericDefs: ReadonlyMap<string, GenericTypeDef>;
  readonly helperDefs: ReadonlyMap<string, HelperFunctionDef>;
  readonly constantDefs: ReadonlyMap<string, SExpr>;
}

function spanFromLoc(loc: Loc | undefined): Span | undefined {
  if (!loc) return undefined;
  return {
    sourceId: loc.sourceId ?? "<prelude>",
    startOffset: loc.start,
    endOffset: loc.end,
    ...(loc.line > 0 ? { startLine: loc.line } : {}),
    ...(loc.col > 0 ? { startColumn: loc.col } : {}),
  };
}

function previewSExpr(expr: SExpr, maxLen = 80): string {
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

function unsupportedLoweringDiagnostic(
  formName: string,
  expr: SExpr,
  reason?: string,
): Diagnostic {
  const preview = previewSExpr(expr);
  const span = spanFromLoc(expr.loc);
  const suffix = reason ? ` (${reason})` : "";
  return {
    code: "codegen/unsupported-lowering",
    severity: "error",
    phase: "emit",
    message: `Form "${formName}" contains unsupported expression "${preview}" for TypeScript builder lowering${suffix}.`,
    ...(span ? { span } : {}),
    details: {
      form: formName,
      expression: preview,
    },
  };
}

function buildNamedTypeMap(
  namedTypes: GenerateFormBuildersOptions["namedTypes"],
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!namedTypes) return map;
  if (Array.isArray(namedTypes) || namedTypes instanceof Set) {
    for (const entry of namedTypes) {
      map.set(entry, entry);
    }
  } else {
    for (const [k, v] of Object.entries(namedTypes)) {
      map.set(k, v);
    }
  }
  return map;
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

function collectPreludeDefinitions(
  sources: readonly FormBuilderTypeSource[] | undefined,
): CollectedPreludeDefinitions {
  const typeDefs = new Map<string, SExpr>();
  const genericDefs = new Map<string, GenericTypeDef>();
  const helperDefs = new Map<string, HelperFunctionDef>();
  const constantDefs = new Map<string, SExpr>();
  if (!sources || sources.length === 0) {
    return { typeDefs, genericDefs, helperDefs, constantDefs };
  }
  for (const entry of sources) {
    const sourceId = entry.sourceId ?? entry.id ?? "<prelude-source>";
    const { redTree, errors } = parse(entry.source);
    if (errors.length > 0) continue;
    const exprs = toSExprMany(redTree, sourceId);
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

      if (op === "define") {
        const target = expr.items[1]!;
        // (define (name p1 p2 ...) ["doc"] body)
        if (target._tag === "List" && target.items[0]?._tag === "Sym") {
          const helperName = target.items[0].name;
          const parsedParams = parseHelperParams(target.items.slice(1));
          const body = expr.items.length === 4 && expr.items[2]?._tag === "Str"
            ? expr.items[3]!
            : expr.items[2]!;
          if (parsedParams && body) {
            helperDefs.set(helperName, {
              name: helperName,
              fixedParams: parsedParams.fixedParams,
              ...(parsedParams.restParam !== undefined ? { restParam: parsedParams.restParam } : {}),
              body,
            });
          }
          continue;
        }
        if (target._tag === "Sym") {
          const helperName = target.name;
          const restItems = expr.items.slice(2);
          const effective =
            restItems.length >= 2 && restItems[0]?._tag === "Str" ? restItems.slice(1) : restItems;
          // (define name [p1 p2 ...] body)
          if (effective.length === 2 && effective[0]?._tag === "Vector") {
            const parsedParams = parseHelperParams(effective[0].items);
            if (parsedParams) {
              helperDefs.set(helperName, {
                name: helperName,
                fixedParams: parsedParams.fixedParams,
                ...(parsedParams.restParam !== undefined ? { restParam: parsedParams.restParam } : {}),
                body: effective[1]!,
              });
            }
            continue;
          }
          // (define name (fn [p1 p2 ...] body))
          if (
            effective.length === 1 &&
            effective[0]?._tag === "List" &&
            head(effective[0]) === "fn" &&
            effective[0].items.length === 3 &&
            effective[0].items[1]?._tag === "Vector"
          ) {
            const parsedParams = parseHelperParams(effective[0].items[1].items);
            if (parsedParams) {
              helperDefs.set(helperName, {
                name: helperName,
                fixedParams: parsedParams.fixedParams,
                ...(parsedParams.restParam !== undefined ? { restParam: parsedParams.restParam } : {}),
                body: effective[0].items[2]!,
              });
            }
            continue;
          }
          // (define name expr) pure constant
          if (effective.length === 1) {
            constantDefs.set(helperName, effective[0]!);
          }
        }
      }
    }
  }
  return { typeDefs, genericDefs, helperDefs, constantDefs };
}

function substituteTypeExpr(expr: SExpr, subst: ReadonlyMap<string, SExpr>): SExpr {
  if (expr._tag === "Sym") {
    return subst.get(expr.name) ?? expr;
  }
  if (expr._tag === "List") {
    return { ...expr, items: expr.items.map((item) => substituteTypeExpr(item, subst)) };
  }
  if (expr._tag === "Vector") {
    return { ...expr, items: expr.items.map((item) => substituteTypeExpr(item, subst)) };
  }
  if (expr._tag === "Map") {
    return {
      ...expr,
      pairs: expr.pairs.map(([k, v]) => [k, substituteTypeExpr(v, subst)] as const),
    };
  }
  return expr;
}

function extractListMinLength(items: readonly SExpr[]): number | undefined {
  for (let i = 2; i < items.length - 1; i++) {
    const key = items[i];
    const val = items[i + 1];
    if (key?._tag === "Sym" && key.name === ":min-length" && val?._tag === "Num" && Number.isInteger(val.value)) {
      return val.value;
    }
  }
  return undefined;
}

function formatTupleWithMinLength(elemType: string, minLength: number | undefined): string {
  if (minLength !== undefined && minLength >= 1) {
    const fixedCount = Math.min(minLength, 4);
    const fixed = Array.from({ length: fixedCount }, () => elemType);
    return `readonly [${fixed.join(", ")}, ...(${elemType})[]]`;
  }
  return `readonly (${elemType})[]`;
}

function validationHookNotes(descriptor: FormDescriptor): readonly string[] {
  const opts = descriptor.surface?.options;
  if (!opts) return [];
  const notes: string[] = [];
  if (opts.has(":check")) notes.push(":check");
  if (opts.has(":scope")) {
    const scopeExpr = opts.get(":scope");
    if (scopeExpr?._tag === "Map" && scopeExpr.pairs.length > 0) {
      const keys = scopeExpr.pairs
        .map(([k]) => name(k)?.replace(/^:/, ""))
        .filter((k): k is string => Boolean(k));
      notes.push(keys.length > 0 ? `:scope (${keys.join(", ")})` : ":scope");
    } else {
      notes.push(":scope");
    }
  }
  if (head(opts.get(":type")) === "fn") notes.push("computed :type");
  return notes;
}

function formatBuilderJsDoc(
  descriptor: FormDescriptor,
  includeDoc: boolean,
  notes: readonly string[],
): readonly string[] {
  const escape = (text: string) => text.replace(/\*\//g, "*\\/");
  const bodyLines: string[] = [];
  if (includeDoc && descriptor.doc?.trim()) {
    for (const line of descriptor.doc.trim().split(/\r?\n/)) {
      bodyLines.push(escape(line.trim()));
    }
  }
  if (notes.length > 0) {
    if (bodyLines.length > 0) bodyLines.push("");
    bodyLines.push(
      `@remarks Prelude validation hooks apply at elaboration time: ${notes.join(", ")}.`,
    );
  }
  if (bodyLines.length === 0) return [];
  if (bodyLines.length === 1) return [`/** ${bodyLines[0]} */`];
  return [
    "/**",
    ...bodyLines.map((line) => (line ? ` * ${line}` : " *")),
    " */",
  ];
}

function mapKey(k: SExpr): string {
  return (name(k) ?? (k._tag === "Str" ? k.value : "")).replace(/^:/, "");
}

function formatObject(
  entries: readonly string[],
  isTypePosition: boolean,
  asConst: boolean,
): string {
  return `{ ${entries.join(isTypePosition ? "; " : ", ")} }${!isTypePosition && asConst ? " as const" : ""}`;
}

function irHoleTsType(
  t: SExpr,
  ctx: TypeResolutionContext,
  expanding: ReadonlySet<string> = new Set(),
): string {
  if (t._tag === "Str" || t._tag === "Num" || t._tag === "Bool") {
    return JSON.stringify(t.value);
  }
  if (t._tag === "Sym" && t.name.startsWith(":")) {
    return JSON.stringify(t.name.slice(1));
  }
  const op = head(t);
  if ((op === "Option" || op === "Optional") && t._tag === "List" && t.items[1]) {
    return `${irHoleTsType(t.items[1], ctx, expanding)} | undefined`;
  }
  if (op === "Nullable" && t._tag === "List" && t.items[1]) {
    return `${irHoleTsType(t.items[1], ctx, expanding)} | null`;
  }
  if (op === "Declares" || op === "Refers" || op === "Id") return "string";
  if (op === "Brand" && t._tag === "List" && t.items[1]) {
    return irHoleTsType(t.items[1], ctx, expanding);
  }
  if ((op === "Union" || op === "Enum") && t._tag === "List") {
    const members = t.items.slice(1).map((v) => {
      if (v._tag === "Str" || v._tag === "Num" || v._tag === "Bool") {
        return JSON.stringify(v.value);
      }
      if (v._tag === "Sym" && v.name.startsWith(":")) {
        return JSON.stringify(v.name.slice(1));
      }
      return irHoleTsType(v, ctx, expanding);
    });
    return members.length > 0 ? members.join(" | ") : "never";
  }
  if ((op === "List" || op === "Vector" || op === "Array") && t._tag === "List" && t.items[1]) {
    const elemType = irHoleTsType(t.items[1], ctx, expanding);
    const minLength = extractListMinLength(t.items);
    return formatTupleWithMinLength(elemType, minLength);
  }
  if (
    (op === "NonEmptyList" || op === "NonEmptyArray" || op === "NonEmptyVector") &&
    t._tag === "List" &&
    t.items[1]
  ) {
    const elemType = irHoleTsType(t.items[1], ctx, expanding);
    return formatTupleWithMinLength(elemType, 1);
  }
  if (op === "Record" && t._tag === "List" && t.items[1]) {
    return `Readonly<Record<string, ${irHoleTsType(t.items[1], ctx, expanding)}>>`;
  }
  if (op === "Map" && t._tag === "List" && t.items[2]) {
    return `Readonly<Record<string, ${irHoleTsType(t.items[2], ctx, expanding)}>>`;
  }
  if (t._tag === "List" && op && ctx.genericDefs.has(op) && !expanding.has(op)) {
    const generic = ctx.genericDefs.get(op)!;
    const args = t.items.slice(1);
    const subst = new Map<string, SExpr>();
    for (let i = 0; i < generic.params.length; i++) {
      if (args[i]) subst.set(generic.params[i]!, args[i]!);
    }
    const nextExpanding = new Set(expanding);
    nextExpanding.add(op);
    return irHoleTsType(substituteTypeExpr(generic.body, subst), ctx, nextExpanding);
  }
  if (t._tag === "Map") {
    const entries = t.pairs.map(
      ([k, v]) => `readonly ${JSON.stringify(mapKey(k))}: ${irHoleTsType(v, ctx, expanding)}`,
    );
    return `{ ${entries.join("; ")} }`;
  }

  const symName = name(t);
  if (symName === "String" || symName === "Symbol" || symName === "Keyword") return "string";
  if (symName === "Int" || symName === "Float" || symName === "Number") return "number";
  if (symName === "Bool" || symName === "Boolean") return "boolean";
  if (
    symName === "Json" ||
    symName === "Syntax" ||
    symName === "RuntimeExpr" ||
    symName === "Type" ||
    symName === "Any" ||
    op === "Expr"
  ) {
    return "unknown";
  }
  if (symName && ctx.namedTypeMap.has(symName)) {
    return ctx.namedTypeMap.get(symName)!;
  }
  if (symName && ctx.typeDefs.has(symName) && !expanding.has(symName)) {
    const nextExpanding = new Set(expanding);
    nextExpanding.add(symName);
    return irHoleTsType(ctx.typeDefs.get(symName)!, ctx, nextExpanding);
  }
  if (symName && ctx.formNames.has(symName)) {
    return ctx.returnTypeOverrides?.[symName] ?? `${typeName(symName)}IR`;
  }
  return "unknown";
}

const BOOLEAN_PRODUCING_OPS = new Set(["some?", "nil?", "not", "=", "!="]);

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

function extractElementTsType(collectionType: string): string {
  const trimmed = collectionType.trim();
  const tupleMatch = /^readonly \[(.+),\s*\.\.\.\((.+)\)\[\]\]$/.exec(trimmed);
  if (tupleMatch?.[2]) return tupleMatch[2];
  const arrayMatch = /^readonly \((.+)\)\[\]$/.exec(trimmed);
  if (arrayMatch?.[1]) return arrayMatch[1];
  return `(${collectionType})[number]`;
}

function projectIRCode(
  descriptor: FormDescriptor,
  initialBindings: ReadonlyMap<string, string>,
  typeBindings: ReadonlyMap<string, string>,
  adapters: Readonly<Record<string, FormBuilderLoweringAdapter>> | undefined,
  helperDefs: ReadonlyMap<string, HelperFunctionDef>,
  constantDefs: ReadonlyMap<string, SExpr>,
  isTypePosition: boolean,
  asConst: boolean,
): string {
  const spec = descriptor.surface!;
  const formName = descriptor.name;
  const usedNames = new Set<string>(initialBindings.values());

  function fail(expr: SExpr, reason?: string): never {
    throw new UnsupportedLoweringError(unsupportedLoweringDiagnostic(formName, expr, reason));
  }

  const invokeAdapter = (
    adapter: FormBuilderLoweringAdapter,
    args: readonly SExpr[],
    bindings: ReadonlyMap<string, string>,
    currentTypeBindings: ReadonlyMap<string, string>,
    activeHelpers: ReadonlySet<string>,
    inTypePos: boolean,
  ): string => {
    const ctx: FormBuilderLoweringContext = {
      formName,
      isTypePosition: inTypePos,
      lower: (sub) => projectExpr(sub, bindings, currentTypeBindings, activeHelpers, false, false),
      lowerType: (sub) => projectExpr(sub, currentTypeBindings, currentTypeBindings, activeHelpers, true, false),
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
  ): string => {
    const lowered = projectExpr(condExpr, bindings, currentTypeBindings, activeHelpers, false, false);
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
    inTypePos: boolean,
  ): void => {
    if (pattern._tag === "Sym") {
      if (!inTypePos) {
        const local = allocateFreshLocal(pattern.name, usedNames);
        statements.push(`const ${local} = ${valExpr};`);
        scopedBindings.set(pattern.name, local);
      } else {
        scopedBindings.set(pattern.name, valType);
      }
      scopedTypeBindings.set(pattern.name, valType);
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
        statements.push(`const ${tmp} = ${valExpr};`);
        for (const keyNode of pattern.pairs[0]![1].items) {
          if (keyNode._tag !== "Sym") fail(pattern, "destructured :keys entry must be a symbol");
          const local = allocateFreshLocal(keyNode.name, usedNames);
          statements.push(
            `const ${local} = (${tmp})?.[${JSON.stringify(keyNode.name)}];`,
          );
          scopedBindings.set(keyNode.name, local);
          scopedTypeBindings.set(keyNode.name, `(${valType})[${JSON.stringify(keyNode.name)}]`);
        }
      } else {
        for (const keyNode of pattern.pairs[0]![1].items) {
          if (keyNode._tag !== "Sym") fail(pattern, "destructured :keys entry must be a symbol");
          const fieldType = `(${valType})[${JSON.stringify(keyNode.name)}]`;
          scopedBindings.set(keyNode.name, fieldType);
          scopedTypeBindings.set(keyNode.name, fieldType);
        }
      }
      return;
    }
    fail(pattern, "unsupported binding pattern");
  };

  const invokeHelper = (
    callExpr: SExpr,
    helper: HelperFunctionDef,
    args: readonly SExpr[],
    bindings: ReadonlyMap<string, string>,
    currentTypeBindings: ReadonlyMap<string, string>,
    activeHelpers: ReadonlySet<string>,
    inTypePos: boolean,
    useAsConst: boolean,
  ): string => {
    if (activeHelpers.has(helper.name)) {
      return fail(callExpr, `recursive helper "${helper.name}" cannot be inlined; supply an explicit adapter in options.adapters`);
    }
    const fixedCount = helper.fixedParams.length;
    if (helper.restParam === undefined) {
      if (args.length !== fixedCount) {
        return fail(callExpr, `helper "${helper.name}" expects ${fixedCount} argument(s), got ${args.length}`);
      }
    } else if (args.length < fixedCount) {
      return fail(callExpr, `helper "${helper.name}" expects at least ${fixedCount} argument(s), got ${args.length}`);
    }

    const nextActive = new Set(activeHelpers);
    nextActive.add(helper.name);
    const scopedBindings = new Map<string, string>();
    const scopedTypeBindings = new Map<string, string>();
    const statements: string[] = [];

    for (let i = 0; i < fixedCount; i++) {
      const argExpr = args[i]!;
      const argType = projectExpr(argExpr, currentTypeBindings, currentTypeBindings, activeHelpers, true, false);
      const argVal = inTypePos
        ? argType
        : projectExpr(argExpr, bindings, currentTypeBindings, activeHelpers, false, false);
      bindPatternValue(
        helper.fixedParams[i]!,
        argVal,
        argType,
        scopedBindings,
        scopedTypeBindings,
        statements,
        inTypePos,
      );
    }

    if (helper.restParam !== undefined) {
      const restArgs = args.slice(fixedCount);
      const restTypes = restArgs.map((a) =>
        projectExpr(a, currentTypeBindings, currentTypeBindings, activeHelpers, true, false),
      );
      const restType = restTypes.length === 0 ? "readonly []" : `readonly [${restTypes.join(", ")}]`;
      if (!inTypePos) {
        const restVals = restArgs.map((a) =>
          projectExpr(a, bindings, currentTypeBindings, activeHelpers, false, false),
        );
        const local = allocateFreshLocal(helper.restParam, usedNames);
        statements.push(`const ${local} = [${restVals.join(", ")}];`);
        scopedBindings.set(helper.restParam, local);
      } else {
        scopedBindings.set(helper.restParam, restType);
      }
      scopedTypeBindings.set(helper.restParam, restType);
    }

    if (inTypePos) {
      return projectExpr(helper.body, scopedBindings, scopedTypeBindings, nextActive, true, false);
    }
    const loweredBody = projectExpr(helper.body, scopedBindings, scopedTypeBindings, nextActive, false, useAsConst);
    if (statements.length === 0) return loweredBody;
    return `(() => { ${statements.join(" ")} return ${loweredBody}; })()`;
  };

  const lowerLambdaParam = (
    paramExpr: SExpr,
    itemJsExpr: string,
    itemTsType: string,
    outerBindings: ReadonlyMap<string, string>,
    outerTypeBindings: ReadonlyMap<string, string>,
  ): {
    readonly paramName: string;
    readonly preludeStatements: readonly string[];
    readonly innerBindings: Map<string, string>;
    readonly innerTypeBindings: Map<string, string>;
  } => {
    const innerBindings = new Map(outerBindings);
    const innerTypeBindings = new Map(outerTypeBindings);
    if (paramExpr._tag === "Sym") {
      const local = allocateFreshLocal(paramExpr.name, usedNames);
      innerBindings.set(paramExpr.name, local);
      innerTypeBindings.set(paramExpr.name, itemTsType);
      return { paramName: local, preludeStatements: [], innerBindings, innerTypeBindings };
    }
    if (
      paramExpr._tag === "Map" &&
      paramExpr.pairs.length === 1 &&
      paramExpr.pairs[0]![0]._tag === "Sym" &&
      paramExpr.pairs[0]![0].name === ":keys" &&
      paramExpr.pairs[0]![1]._tag === "Vector"
    ) {
      const itemVar = allocateFreshLocal(itemJsExpr, usedNames);
      const stmts: string[] = [];
      for (const keyNode of paramExpr.pairs[0]![1].items) {
        if (keyNode._tag !== "Sym") fail(paramExpr, "destructured :keys entry must be a symbol");
        const local = allocateFreshLocal(keyNode.name, usedNames);
        stmts.push(`const ${local} = (${itemVar})?.[${JSON.stringify(keyNode.name)}];`);
        innerBindings.set(keyNode.name, local);
        innerTypeBindings.set(keyNode.name, `(${itemTsType})[${JSON.stringify(keyNode.name)}]`);
      }
      return { paramName: itemVar, preludeStatements: stmts, innerBindings, innerTypeBindings };
    }
    return fail(paramExpr, "unsupported lambda parameter pattern");
  };

  const projectExpr = (
    e: SExpr,
    bindings: ReadonlyMap<string, string>,
    currentTypeBindings: ReadonlyMap<string, string>,
    activeHelpers: ReadonlySet<string>,
    inTypePos: boolean,
    useAsConst: boolean,
  ): string => {
    if (e._tag === "Sym") {
      if (bindings.has(e.name)) return bindings.get(e.name)!;
      if (e.name === "nil") return "undefined";
      if (e.name.startsWith(":")) return JSON.stringify(e.name.slice(1));
      if (constantDefs.has(e.name) && !activeHelpers.has(e.name)) {
        const nextActive = new Set(activeHelpers);
        nextActive.add(e.name);
        return projectExpr(constantDefs.get(e.name)!, new Map(), new Map(), nextActive, inTypePos, useAsConst);
      }
      return fail(e, `unbound symbol "${e.name}"`);
    }
    if (e._tag === "Str" || e._tag === "Num" || e._tag === "Bool") {
      return JSON.stringify(e.value);
    }
    if (e._tag === "Vector") {
      if (inTypePos) {
        return e.items.length === 0
          ? "readonly []"
          : `readonly [${e.items.map((item) => projectExpr(item, bindings, currentTypeBindings, activeHelpers, true, false)).join(", ")}]`;
      }
      return `[${e.items.map((item) => projectExpr(item, bindings, currentTypeBindings, activeHelpers, false, false)).join(", ")}]${useAsConst ? " as const" : ""}`;
    }
    if (e._tag === "Map") {
      const entries = e.pairs.map(([k, v]) => {
        const key = mapKey(k);
        if (!key) fail(k, "record keys must be static keywords or strings");
        return `${inTypePos ? "readonly " : ""}${JSON.stringify(key)}: ${projectExpr(v, bindings, currentTypeBindings, activeHelpers, inTypePos, false)}`;
      });
      return formatObject(entries, inTypePos, useAsConst);
    }
    if (e._tag === "List") {
      const op = head(e);
      if (!op) return fail(e, "missing operator");
      const args = e.items.slice(1);

      if (adapters && Object.prototype.hasOwnProperty.call(adapters, op)) {
        return invokeAdapter(adapters[op]!, args, bindings, currentTypeBindings, activeHelpers, inTypePos);
      }

      if (op === "let" && args.length >= 2 && args[0]?._tag === "Vector") {
        const pairItems = args[0].items;
        if (pairItems.length % 2 !== 0) {
          return fail(args[0], "let bindings vector must have an even number of forms");
        }
        const scopedBindings = new Map(bindings);
        const scopedTypeBindings = new Map(currentTypeBindings);
        const statements: string[] = [];

        for (let i = 0; i < pairItems.length; i += 2) {
          const lhs = pairItems[i]!;
          const rhs = pairItems[i + 1]!;
          const rhsType = projectExpr(rhs, scopedTypeBindings, scopedTypeBindings, activeHelpers, true, false);
          const rhsVal = inTypePos
            ? rhsType
            : projectExpr(rhs, scopedBindings, scopedTypeBindings, activeHelpers, false, false);
          bindPatternValue(lhs, rhsVal, rhsType, scopedBindings, scopedTypeBindings, statements, inTypePos);
        }

        const bodyExpr = args[args.length - 1]!;
        if (inTypePos) {
          return projectExpr(bodyExpr, scopedBindings, scopedTypeBindings, activeHelpers, true, false);
        }
        const loweredBody = projectExpr(bodyExpr, scopedBindings, scopedTypeBindings, activeHelpers, false, useAsConst);
        return `(() => { ${statements.join(" ")} return ${loweredBody}; })()`;
      }

      if ((op === "map" || op === "mapcat") && args.length === 2) {
        const fnExpr = args[0]!;
        const collExpr = args[1]!;
        const collType = projectExpr(collExpr, currentTypeBindings, currentTypeBindings, activeHelpers, true, false);
        const elemType = extractElementTsType(collType);
        const jsMethod = op === "mapcat" ? "flatMap" : "map";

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
          );
          if (inTypePos) {
            const bodyType = projectExpr(fnBody, innerTypeBindings, innerTypeBindings, activeHelpers, true, false);
            return op === "mapcat" ? `readonly (${extractElementTsType(bodyType)})[]` : `readonly (${bodyType})[]`;
          }
          const collVal = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          const bodyVal = projectExpr(fnBody, innerBindings, innerTypeBindings, activeHelpers, false, false);
          if (preludeStatements.length > 0) {
            return `(${collVal}).${jsMethod}((${paramName}) => { ${preludeStatements.join(" ")} return (${bodyVal}); })`;
          }
          return `(${collVal}).${jsMethod}((${paramName}) => (${bodyVal}))`;
        }

        if (fnExpr._tag === "Sym" && adapters && Object.prototype.hasOwnProperty.call(adapters, fnExpr.name)) {
          const adapter = adapters[fnExpr.name]!;
          if (inTypePos) {
            const itemSym: SExpr = { _tag: "Sym", name: "__item", loc: fnExpr.loc };
            const innerTypeBindings = new Map(currentTypeBindings);
            innerTypeBindings.set("__item", elemType);
            const mappedType = invokeAdapter(adapter, [itemSym], innerTypeBindings, innerTypeBindings, activeHelpers, true);
            return op === "mapcat" ? `readonly (${extractElementTsType(mappedType)})[]` : `readonly (${mappedType})[]`;
          }
          const collVal = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          const paramName = allocateFreshLocal("item", usedNames);
          const itemSym: SExpr = { _tag: "Sym", name: paramName, loc: fnExpr.loc };
          const innerBindings = new Map(bindings);
          innerBindings.set(paramName, paramName);
          const innerTypeBindings = new Map(currentTypeBindings);
          innerTypeBindings.set(paramName, elemType);
          const mappedVal = invokeAdapter(adapter, [itemSym], innerBindings, innerTypeBindings, activeHelpers, false);
          return `(${collVal}).${jsMethod}((${paramName}) => (${mappedVal}))`;
        }

        if (fnExpr._tag === "Sym" && helperDefs.has(fnExpr.name)) {
          const helper = helperDefs.get(fnExpr.name)!;
          if (inTypePos) {
            const itemSym: SExpr = { _tag: "Sym", name: "__item", loc: fnExpr.loc };
            const innerTypeBindings = new Map(currentTypeBindings);
            innerTypeBindings.set("__item", elemType);
            const mappedType = invokeHelper(
              e,
              helper,
              [itemSym],
              innerTypeBindings,
              innerTypeBindings,
              activeHelpers,
              true,
              false,
            );
            return op === "mapcat" ? `readonly (${extractElementTsType(mappedType)})[]` : `readonly (${mappedType})[]`;
          }
          const collVal = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          const paramName = allocateFreshLocal("item", usedNames);
          const itemSym: SExpr = { _tag: "Sym", name: paramName, loc: fnExpr.loc };
          const innerBindings = new Map(bindings);
          innerBindings.set(paramName, paramName);
          const innerTypeBindings = new Map(currentTypeBindings);
          innerTypeBindings.set(paramName, elemType);
          const mappedVal = invokeHelper(
            e,
            helper,
            [itemSym],
            innerBindings,
            innerTypeBindings,
            activeHelpers,
            false,
            false,
          );
          return `(${collVal}).${jsMethod}((${paramName}) => (${mappedVal}))`;
        }

        return fail(e, `${op} expects a single-argument (fn [x] ...) lambda, pure helper, or registered adapter`);
      }

      if (op === "filter" && args.length === 2) {
        const fnExpr = args[0]!;
        const collExpr = args[1]!;
        if (
          fnExpr._tag === "List" &&
          head(fnExpr) === "fn" &&
          fnExpr.items.length === 3 &&
          fnExpr.items[1]?._tag === "Vector" &&
          fnExpr.items[1].items.length === 1
        ) {
          const collType = projectExpr(collExpr, currentTypeBindings, currentTypeBindings, activeHelpers, true, false);
          const elemType = extractElementTsType(collType);
          if (inTypePos) return `readonly (${elemType})[]`;
          const paramExpr = fnExpr.items[1].items[0]!;
          const fnBody = fnExpr.items[2]!;
          const { paramName, preludeStatements, innerBindings, innerTypeBindings } = lowerLambdaParam(
            paramExpr,
            "item",
            elemType,
            bindings,
            currentTypeBindings,
          );
          const collVal = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          const predVal = lowerFormaTruthy(fnBody, innerBindings, innerTypeBindings, activeHelpers);
          if (preludeStatements.length > 0) {
            return `(${collVal}).filter((${paramName}) => { ${preludeStatements.join(" ")} return ${predVal}; })`;
          }
          return `(${collVal}).filter((${paramName}) => ${predVal})`;
        }
        return fail(e, "filter expects a single-argument (fn [x] ...) predicate");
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
          const initType = projectExpr(initExpr, currentTypeBindings, currentTypeBindings, activeHelpers, true, false);
          if (inTypePos) return initType;
          const collType = projectExpr(collExpr, currentTypeBindings, currentTypeBindings, activeHelpers, true, false);
          const elemType = extractElementTsType(collType);
          const accParam = fnExpr.items[1].items[0]!;
          const itemParam = fnExpr.items[1].items[1]!;
          if (accParam._tag !== "Sym") return fail(accParam, "reduce accumulator parameter must be a symbol");
          const accLocal = allocateFreshLocal(accParam.name, usedNames);
          const { paramName, preludeStatements, innerBindings, innerTypeBindings } = lowerLambdaParam(
            itemParam,
            "item",
            elemType,
            bindings,
            currentTypeBindings,
          );
          innerBindings.set(accParam.name, accLocal);
          innerTypeBindings.set(accParam.name, initType);
          const initVal = projectExpr(initExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          const collVal = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          const bodyVal = projectExpr(fnExpr.items[2]!, innerBindings, innerTypeBindings, activeHelpers, false, false);
          if (preludeStatements.length > 0) {
            return `(${collVal}).reduce((${accLocal}, ${paramName}) => { ${preludeStatements.join(" ")} return (${bodyVal}); }, ${initVal})`;
          }
          return `(${collVal}).reduce((${accLocal}, ${paramName}) => (${bodyVal}), ${initVal})`;
        }
        return fail(e, "reduce expects (reduce (fn [acc x] ...) init coll)");
      }

      if (op === "apply" && args.length === 2 && args[0]?._tag === "Sym") {
        const targetOp = args[0].name;
        const collExpr = args[1]!;
        if (targetOp === "merge") {
          if (inTypePos) return "Record<string, unknown>";
          const collVal = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          return `Object.assign({}, ...(${collVal}))`;
        }
        if (targetOp === "concat") {
          if (inTypePos) {
            const collType = projectExpr(collExpr, currentTypeBindings, currentTypeBindings, activeHelpers, true, false);
            return `readonly (${extractElementTsType(extractElementTsType(collType))})[]`;
          }
          const collVal = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          return `(${collVal}).flat()`;
        }
        if (targetOp === "str") {
          if (inTypePos) return "string";
          const collVal = projectExpr(collExpr, bindings, currentTypeBindings, activeHelpers, false, false);
          return `(${collVal}).join("")`;
        }
      }

      if (op === "concat" && args.length >= 1) {
        if (inTypePos) {
          const elemTypes = args.map((a) =>
            extractElementTsType(projectExpr(a, bindings, currentTypeBindings, activeHelpers, true, false)),
          );
          return `readonly (${elemTypes.join(" | ")})[]`;
        }
        return `[${args.map((a) => `...(${projectExpr(a, bindings, currentTypeBindings, activeHelpers, false, false)})`).join(", ")}]`;
      }

      if (op === "first" && args.length === 1) {
        if (inTypePos) {
          const collType = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, true, false);
          return `(${extractElementTsType(collType)}) | undefined`;
        }
        return `(${projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false)})[0]`;
      }

      if (op === "rest" && args.length === 1) {
        if (inTypePos) {
          const collType = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, true, false);
          return `readonly (${extractElementTsType(collType)})[]`;
        }
        return `(${projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false)}).slice(1)`;
      }

      if (op === "count" && args.length === 1) {
        if (inTypePos) return "number";
        return `(${projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false)}).length`;
      }

      if (op === "empty?" && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false);
        return `((${val}) === undefined || (${val}) === null || (${val}).length === 0)`;
      }

      if (op === "contains?" && args.length === 2) {
        if (inTypePos) return "boolean";
        const target = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false);
        const key = mapKey(args[1]!);
        const keyExpr = key ? JSON.stringify(key) : projectExpr(args[1]!, bindings, currentTypeBindings, activeHelpers, false, false);
        return `((${target}) != null && Object.prototype.hasOwnProperty.call(${target}, ${keyExpr}))`;
      }

      if ((op === "name" || op === "keyword") && args.length === 1) {
        if (inTypePos) return "string";
        const val = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false);
        return `String(${val}).replace(/^:/, "")`;
      }

      if (op === "assoc" && args.length >= 3 && (args.length - 1) % 2 === 0) {
        const baseExpr = args[0]!;
        const base = projectExpr(baseExpr, bindings, currentTypeBindings, activeHelpers, inTypePos, false);
        const keys: string[] = [];
        const entries: string[] = [];
        for (let i = 1; i < args.length; i += 2) {
          const keyNode = args[i]!;
          const valNode = args[i + 1]!;
          const key = mapKey(keyNode);
          if (!key) fail(keyNode, "assoc keys must be static keywords or strings");
          keys.push(JSON.stringify(key));
          const val = projectExpr(valNode, bindings, currentTypeBindings, activeHelpers, inTypePos, false);
          entries.push(`${inTypePos ? "readonly " : ""}${JSON.stringify(key)}: ${val}`);
        }
        if (inTypePos) {
          return `(Omit<${base}, ${keys.join(" | ")}> & { ${entries.join("; ")} })`;
        }
        return `{ ...(${base}), ${entries.join(", ")} }${useAsConst ? " as const" : ""}`;
      }

      if (op === "dissoc" && args.length >= 2) {
        const base = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, inTypePos, false);
        const keys: string[] = [];
        for (const keyNode of args.slice(1)) {
          const key = mapKey(keyNode);
          if (!key) fail(keyNode, "dissoc keys must be static keywords or strings");
          keys.push(JSON.stringify(key));
        }
        if (inTypePos) {
          return `Omit<${base}, ${keys.join(" | ")}>`;
        }
        const destruct = keys.map((k, idx) => `${k}: __drop_${idx}`).join(", ");
        return `((__m) => { const { ${destruct}, ...__rest } = __m as Record<string, unknown>; return __rest; })(${base})`;
      }

      if (op === "merge" && args.length >= 1) {
        const lowered = args.map((a) => projectExpr(a, bindings, currentTypeBindings, activeHelpers, inTypePos, false));
        if (inTypePos) {
          return `(${lowered.join(" & ")})`;
        }
        return `{ ${lowered.map((a) => `...(${a})`).join(", ")} }${useAsConst ? " as const" : ""}`;
      }

      if (op === "some?" && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false);
        return `((${val}) !== undefined && (${val}) !== null)`;
      }

      if (op === "nil?" && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false);
        return `((${val}) === undefined || (${val}) === null)`;
      }

      if (op === "not" && args.length === 1) {
        if (inTypePos) return "boolean";
        const val = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false);
        return `(((${val}) as unknown) === false || (${val}) === undefined || (${val}) === null)`;
      }

      if ((op === "=" || op === "!=") && args.length === 2) {
        if (inTypePos) return "boolean";
        const left = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, false, false);
        const right = projectExpr(args[1]!, bindings, currentTypeBindings, activeHelpers, false, false);
        return `(((${left}) as unknown) ${op === "=" ? "===" : "!=="} ((${right}) as unknown))`;
      }

      if (op === "or" && args.length >= 1) {
        if (inTypePos) {
          if (args.length === 1) return projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, true, false);
          return args.reduceRight((acc, cur, idx) => {
            const curType = projectExpr(cur, bindings, currentTypeBindings, activeHelpers, true, false);
            if (idx === args.length - 1) return curType;
            return acc === "undefined"
              ? `${curType} | undefined`
              : `(Exclude<${curType}, false | undefined | null> | ${acc})`;
          }, "");
        }
        return args.reduceRight((acc, cur, idx) => {
          const curVal = projectExpr(cur, bindings, currentTypeBindings, activeHelpers, false, false);
          if (idx === args.length - 1) return curVal;
          return `((__v) => ((__v as unknown) !== false && __v !== undefined && __v !== null ? __v : ${acc}))(${curVal})`;
        }, "");
      }

      if (op === "and" && args.length >= 1) {
        if (inTypePos) {
          if (args.length === 1) return projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, true, false);
          const types = args.map((a) => projectExpr(a, bindings, currentTypeBindings, activeHelpers, true, false));
          return `(${types.join(" | ")})`;
        }
        return args.reduceRight((acc, cur, idx) => {
          const curVal = projectExpr(cur, bindings, currentTypeBindings, activeHelpers, false, false);
          if (idx === args.length - 1) return curVal;
          return `((__v) => ((__v as unknown) === false || __v === undefined || __v === null ? __v : ${acc}))(${curVal})`;
        }, "");
      }

      if (op === "if" && (args.length === 2 || args.length === 3)) {
        const thenVal = projectExpr(args[1]!, bindings, currentTypeBindings, activeHelpers, inTypePos, useAsConst);
        const elseVal =
          args.length === 3
            ? projectExpr(args[2]!, bindings, currentTypeBindings, activeHelpers, inTypePos, useAsConst)
            : "undefined";
        if (inTypePos) {
          return `(${thenVal} | ${elseVal})`;
        }
        const condVal = lowerFormaTruthy(args[0]!, bindings, currentTypeBindings, activeHelpers);
        return `(${condVal} ? ${thenVal} : ${elseVal})`;
      }

      if (op === "when" && args.length >= 2) {
        const bodyVal = projectExpr(args[args.length - 1]!, bindings, currentTypeBindings, activeHelpers, inTypePos, useAsConst);
        if (inTypePos) {
          return `(${bodyVal} | undefined)`;
        }
        const condVal = lowerFormaTruthy(args[0]!, bindings, currentTypeBindings, activeHelpers);
        return `(${condVal} ? ${bodyVal} : undefined)`;
      }

      if (op === "cond" && args.length >= 2 && args.length % 2 === 0) {
        if (inTypePos) {
          const branchTypes: string[] = [];
          let hasElse = false;
          for (let i = 0; i < args.length; i += 2) {
            const testExpr = args[i]!;
            if (testExpr._tag === "Sym" && testExpr.name === ":else") hasElse = true;
            branchTypes.push(projectExpr(args[i + 1]!, bindings, currentTypeBindings, activeHelpers, true, false));
          }
          if (!hasElse) branchTypes.push("undefined");
          return `(${branchTypes.join(" | ")})`;
        }
        let exprCode = "undefined";
        for (let i = args.length - 2; i >= 0; i -= 2) {
          const testExpr = args[i]!;
          const resultExpr = projectExpr(args[i + 1]!, bindings, currentTypeBindings, activeHelpers, false, useAsConst);
          if (testExpr._tag === "Sym" && testExpr.name === ":else") {
            exprCode = resultExpr;
          } else {
            const condVal = lowerFormaTruthy(testExpr, bindings, currentTypeBindings, activeHelpers);
            exprCode = `(${condVal} ? ${resultExpr} : ${exprCode})`;
          }
        }
        return exprCode;
      }

      if (op === "get" && (args.length === 2 || args.length === 3)) {
        const target = projectExpr(args[0]!, bindings, currentTypeBindings, activeHelpers, inTypePos, false);
        const key = mapKey(args[1]!);
        if (!key) fail(args[1]!, "get key must be a static keyword or string");
        if (inTypePos) {
          const propType = `(${target})[${JSON.stringify(key)}]`;
          if (args.length === 3) {
            const fallbackType = projectExpr(args[2]!, bindings, currentTypeBindings, activeHelpers, true, false);
            return `(Exclude<${propType}, undefined> | ${fallbackType})`;
          }
          return propType;
        }
        const access = `(${target})?.[${JSON.stringify(key)}]`;
        if (args.length === 3) {
          const fallback = projectExpr(args[2]!, bindings, currentTypeBindings, activeHelpers, false, false);
          return `(${access} ?? ${fallback})`;
        }
        return access;
      }

      if (op === "str") {
        if (inTypePos) return "string";
        return `[${args.map((a) => projectExpr(a, bindings, currentTypeBindings, activeHelpers, false, false)).join(", ")}].join("")`;
      }

      if (op === "list" || op === "vec") {
        if (inTypePos) {
          return args.length === 0
            ? "readonly []"
            : `readonly [${args.map((a) => projectExpr(a, bindings, currentTypeBindings, activeHelpers, true, false)).join(", ")}]`;
        }
        return `[${args.map((a) => projectExpr(a, bindings, currentTypeBindings, activeHelpers, false, false)).join(", ")}]${useAsConst ? " as const" : ""}`;
      }

      if (helperDefs.has(op)) {
        return invokeHelper(
          e,
          helperDefs.get(op)!,
          args,
          bindings,
          currentTypeBindings,
          activeHelpers,
          inTypePos,
          useAsConst,
        );
      }

      return fail(e, `unsupported call "${op}"; supply an explicit adapter in options.adapters`);
    }
    return fail(e, "unsupported expression");
  };

  return projectExpr(spec.body, initialBindings, typeBindings, new Set(), isTypePosition, asConst);
}

function declaredKind(typeExpr: SExpr | undefined): string {
  return typeExpr?._tag === "List" ? (name(typeExpr.items[1]) ?? "") : "";
}

function isHoleInOptionsMap(pattern: readonly SExpr[], hole: string): boolean {
  return pattern.some(
    (p) =>
      p._tag === "Map" &&
      p.pairs[0]?.[1]._tag === "Vector" &&
      p.pairs[0][1].items.some((k) => name(k) === hole),
  );
}

function analyzeRepeatedForm(
  descriptor: FormDescriptor,
  descriptors: readonly FormDescriptor[],
) {
  const spec = descriptor.surface;
  if (!spec) return undefined;
  const repeated = spec.pattern.findIndex((p) => name(p) === "...");
  if (repeated < 0 || spec.pattern.length !== 3) return undefined;
  const id = name(spec.pattern[0]);
  const declaredType = id ? spec.holes.get(id) : undefined;
  if (!id || head(declaredType) !== "Declares") return undefined;
  const childHole = name(spec.pattern[repeated - 1])!;
  const childType = spec.holes.get(childHole)!;
  const childName = childType._tag === "List" ? name(childType.items[1]) : undefined;
  return {
    id,
    declaration: declaredKind(declaredType),
    childHole,
    childType,
    childDescriptor: childName ? descriptors.find((d) => d.name === childName) : undefined,
  };
}

function emitRepeatedBuilderClass(
  lines: string[],
  spec: {
    readonly jsDoc: readonly string[];
    readonly className: string;
    readonly childConstraint: string;
    readonly childrenType: string;
    readonly extraCtorParam?: string;
    readonly declaration: string;
    readonly irGetter: string;
    readonly addExtraArg?: string;
    readonly factoryJsDoc?: readonly string[];
    readonly factoryBody: readonly string[];
  },
): void {
  lines.push(
    ...spec.jsDoc,
    `export class ${spec.className}Builder<const Name extends string, const Children extends readonly ${spec.childrenType}[]> {`,
    `  constructor(readonly name: Name, readonly children: Children${spec.extraCtorParam ? `, ${spec.extraCtorParam}` : ""}) {}`,
    `  get reference() { return { kind: ${JSON.stringify(spec.declaration)}, name: this.name } as const; }`,
    spec.irGetter,
    `  add<const Child extends ${spec.childConstraint}>(child: Child) {`,
    `    return new ${spec.className}Builder<Name, readonly [...Children, Child]>(this.name, [...this.children, child] as const${spec.addExtraArg ? `, ${spec.addExtraArg}` : ""});`,
    "  }",
    "}",
    ...(spec.factoryJsDoc ?? []),
    `export const ${spec.className} = {`,
    ...spec.factoryBody,
    "};",
    "",
  );
}

function resolveEnumVariants(descriptor: FormDescriptor, strictSingleUnion: boolean) {
  const enums = [...descriptor.surface!.holes].filter(([, t]) => head(t) === "Union");
  if (strictSingleUnion && enums.length > 1) {
    throw new Error(`Builder ${descriptor.name} supports one literal union hole`);
  }
  const enumHole = enums.length === 1 ? enums[0] : undefined;
  const variants = enumHole && enumHole[1]._tag === "List" ? enumHole[1].items.slice(1) : [undefined];
  return { enumHole, variants };
}

function emitModeHoleType(t: SExpr, forArgConstraint: boolean): string | undefined {
  if (head(t) === "Declares" || name(t) === "String") return "string";
  if (head(t) === "Refers" && (!forArgConstraint || t._tag === "List")) return "string";
  if (name(t) === "Type") return "Schema.Top";
  if (head(t) === "Record") {
    return !forArgConstraint || (t._tag === "List" && name(t.items[1]) === "Type")
      ? "Schema.Struct.Fields"
      : undefined;
  }
  if (head(t) === "List" && t._tag === "List") {
    const itemName = name(t.items[1]);
    if (forArgConstraint) return itemName === "Type" ? "readonly Schema.Top[]" : undefined;
    return `readonly ${itemName === "Type" ? "Schema.Top" : `${typeName(itemName!)}IR`}[]`;
  }
  if (!forArgConstraint && head(t) === "Union" && t._tag === "List") {
    return t.items.slice(1).map((v) => JSON.stringify(name(v)?.replace(/^:/, ""))).join(" | ");
  }
  return undefined;
}

function buildVariantParams(
  mode: "ir" | "emit",
  descriptor: FormDescriptor,
  variantName: string,
  enumHoleName: string | undefined,
  options: GenerateFormBuildersOptions,
  typeCtx?: TypeResolutionContext,
  repeatedHole?: string,
) {
  const isIR = mode === "ir";
  const spec = descriptor.surface!;
  const formName = descriptor.name;
  const lookup = (map: Readonly<Record<string, string>> | undefined, hole: string) =>
    map?.[`${formName}.${variantName}.${hole}`] ?? (isIR ? map?.[`${formName}.${hole}`] : undefined);
  // Required type parameters must precede defaulted optional/repeated parameters.
  const holes = [...spec.holes]
    .filter(([n]) => n !== enumHoleName)
    .sort(
      (a, b) =>
        Number(head(a[1]) === "Option" || head(a[1]) === "Optional" || a[0] === repeatedHole) -
        Number(head(b[1]) === "Option" || head(b[1]) === "Optional" || b[0] === repeatedHole),
    );
  const allOptionsOptional =
    isIR &&
    holes.every(
      ([hole, t]) =>
        !isHoleInOptionsMap(spec.pattern, hole) || head(t) === "Option" || head(t) === "Optional",
    );

  const generics: string[] = [];
  const params: string[] = [];
  const fields: string[] = [];
  const bindings = new Map<string, string | KValue>();
  let repeatedParam: string | undefined;

  for (const [hole, t] of holes) {
    const inOptions = isHoleInOptionsMap(spec.pattern, hole);
    const optional = head(t) === "Option" || head(t) === "Optional";
    const inner = optional && t._tag === "List" ? t.items[1]! : t;
    const local = camelIdentifier(hole);
    const generic = typeName(hole);
    const baseConstraint = isIR
      ? irHoleTsType(inner, typeCtx!)
      : emitModeHoleType(inner, true);
    if (!baseConstraint) throw new Error(`Unsupported builder hole ${formName}.${hole}`);
    const constraint = lookup(options.typeOverrides, hole) ?? baseConstraint;
    const isRepeatedHole = hole === repeatedHole;
    const isRefers = head(inner) === "Refers" && inner._tag === "List";
    const refersKind = isRefers ? name(inner.items[1]) : undefined;

    generics.push(
      `const ${generic} extends ${constraint}${optional ? " = never" : isRepeatedHole ? " = readonly []" : ""}`,
    );
    const inputOverride = lookup(options.inputTypeOverrides, hole);
    const refersObj = refersKind ? `{ readonly kind: ${JSON.stringify(refersKind)}; readonly name: ${generic} }` : undefined;
    const inputType = inputOverride ?? (refersObj ? (isIR ? `${generic} | ${refersObj}` : refersObj) : generic);

    if (inOptions) {
      fields.push(`readonly ${JSON.stringify(hole)}${optional ? "?" : ""}: (${inputType})${optional ? " | undefined" : ""}`);
    } else if (isRepeatedHole) {
      repeatedParam = `${local}: ${inputType} = [] as unknown as ${inputType}`;
    } else {
      params.push(`${local}${isIR && optional ? "?" : ""}: ${inputType}${isIR && optional ? " | undefined" : ""}`);
    }

    const access = inOptions ? `options${allOptionsOptional ? "?." : ""}[${JSON.stringify(hole)}]` : local;
    if (isIR) {
      bindings.set(
        hole,
        isRefers && !inputOverride
          ? optional
            ? `(${access} === undefined ? undefined : typeof ${access} === "string" ? ${access} : ${access}.name)`
            : `(typeof ${access} === "string" ? ${access} : ${access}.name)`
          : access,
      );
    } else {
      bindings.set(hole, targetCode(head(inner) === "Refers" ? `${access}${optional ? "?." : "."}name` : access));
    }
  }

  if (fields.length) params.push(`options${allOptionsOptional ? "?" : ""}: { ${fields.join("; ")} }`);
  if (repeatedParam) params.push(repeatedParam);
  return { generics, params, bindings };
}

function emitIRFormBuilder(
  descriptor: FormDescriptor,
  descriptors: readonly FormDescriptor[],
  typeCtx: TypeResolutionContext,
  options: GenerateFormBuildersOptions,
  lines: string[],
): void {
  const spec = descriptor.surface!;
  const className = typeName(descriptor.name);
  const returnOverride = options.returnTypeOverrides?.[descriptor.name];
  const jsDoc = formatBuilderJsDoc(descriptor, true, validationHookNotes(descriptor));

  const irTypeBindings = new Map(
    [...spec.holes].map(([h, t]) => [h, irHoleTsType(t, typeCtx)]),
  );
  const irTypeExpr =
    returnOverride ??
    projectIRCode(
      descriptor,
      irTypeBindings,
      irTypeBindings,
      options.adapters,
      typeCtx.helperDefs,
      typeCtx.constantDefs,
      true,
      false,
    );
  lines.push(`export type ${className}IR = ${irTypeExpr};`, "");

  const repeatedInfo = analyzeRepeatedForm(descriptor, descriptors);
  if (repeatedInfo) {
    const childIRType =
      repeatedInfo.childType._tag === "List" && repeatedInfo.childType.items[1]
        ? irHoleTsType(repeatedInfo.childType.items[1], typeCtx)
        : "unknown";
    const childIsBuilder = Boolean(
      repeatedInfo.childDescriptor && analyzeRepeatedForm(repeatedInfo.childDescriptor, descriptors),
    );
    const childInputType = childIsBuilder ? `${childIRType} | { readonly ir: ${childIRType} }` : childIRType;
    const irBody = projectIRCode(
      descriptor,
      new Map([
        [repeatedInfo.id, "this.name"],
        [repeatedInfo.childHole, childIsBuilder ? `this.children.map((child): ${childIRType} => ("ir" in child ? child.ir : child))` : "this.children"],
      ]),
      irTypeBindings,
      options.adapters,
      typeCtx.helperDefs,
      typeCtx.constantDefs,
      false,
      !returnOverride,
    );
    emitRepeatedBuilderClass(lines, {
      jsDoc,
      className,
      childConstraint: childInputType,
      childrenType: `(${childInputType})`,
      declaration: repeatedInfo.declaration,
      irGetter: returnOverride
        ? `  get ir(): ${returnOverride} { return (${irBody}) as ${returnOverride}; }`
        : `  get ir() { return ${irBody}; }`,
      factoryJsDoc: jsDoc,
      factoryBody: [
        `  make: <const Name extends string, const Children extends readonly (${childInputType})[] = readonly []>(name: Name, children: Children = [] as unknown as Children) => new ${className}Builder<Name, Children>(name, children),`,
      ],
    });
    return;
  }

  const repeated = spec.pattern.findIndex((p) => name(p) === "...");
  const repeatedHole = repeated >= 0 ? name(spec.pattern[repeated - 1]) : undefined;
  const { enumHole, variants } = resolveEnumVariants(descriptor, false);

  lines.push(...jsDoc, `export const ${className} = {`);
  for (const variant of variants) {
    const variantName = variant
      ? (variant._tag === "Str" ? variant.value : name(variant)?.replace(/^:/, ""))
      : "make";
    if (!variantName) throw new Error(`Builder ${descriptor.name} only supports keyword or string unions`);
    const { generics, params, bindings } = buildVariantParams(
      "ir",
      descriptor,
      variantName,
      enumHole?.[0],
      options,
      typeCtx,
      repeatedHole,
    );
    if (variant && enumHole) bindings.set(enumHole[0], JSON.stringify(variantName));
    const irBody = projectIRCode(
      descriptor,
      bindings as Map<string, string>,
      irTypeBindings,
      options.adapters,
      typeCtx.helperDefs,
      typeCtx.constantDefs,
      false,
      !returnOverride,
    );
    lines.push(
      `  ${camelIdentifier(variantName)}: ${generics.length ? `<${generics.join(", ")}>` : ""}(${params.join(", ")})${returnOverride ? `: ${returnOverride}` : ""} => (${irBody})${returnOverride ? ` as ${returnOverride}` : ""},`,
    );
  }
  lines.push("};", "");
}

/** Derive builders from typed holes, direct record projections and emit hooks.
 * Unsupported executable checks/scopes are rejected unless `allowCheckedForms`
 * or `mode: "ir"` is enabled; they are never silently lost.
 */
export function generateFormBuilders(options: GenerateFormBuildersOptions): GenerateFormBuildersResult {
  const mode = options.mode ?? "emit";
  const allowChecked = options.allowCheckedForms === true || mode === "ir";
  const descriptors = options.forms.map((n) => {
    const descriptor = options.descriptors.find((d) => d.name === n);
    if (!descriptor?.surface || (mode === "emit" && !descriptor.surface.options.has(":emit"))) {
      throw new Error(
        mode === "emit"
          ? `Builder form ${n} needs a projection and :emit hook`
          : `Builder form ${n} needs a surface form definition`,
      );
    }
    if (
      !allowChecked &&
      ([":check", ":scope"].some((k) => descriptor.surface!.options.has(k)) ||
        head(descriptor.surface!.options.get(":type")) === "fn")
    ) {
      throw new Error(
        `Builder form ${n} has executable checks, scopes, or a computed type; supply a declarative form instead`,
      );
    }
    return descriptor;
  });
  const lines = [...options.imports, ""];
  const diagnostics: Diagnostic[] = [];
  const emittedForms: string[] = [];
  const skippedForms: string[] = [];

  if (mode === "ir") {
    const formNames = new Set(options.forms);
    const namedTypeMap = buildNamedTypeMap(options.namedTypes);
    const allSources = [
      ...(options.typeSources ?? []),
      ...(options.sources ?? []),
    ];
    const { typeDefs, genericDefs, helperDefs, constantDefs } = collectPreludeDefinitions(allSources);
    const typeCtx: TypeResolutionContext = {
      formNames,
      returnTypeOverrides: options.returnTypeOverrides,
      namedTypeMap,
      typeDefs,
      genericDefs,
      helperDefs,
      constantDefs,
    };

    for (const descriptor of descriptors) {
      const formLines: string[] = [];
      try {
        emitIRFormBuilder(descriptor, descriptors, typeCtx, options, formLines);
        lines.push(...formLines);
        emittedForms.push(descriptor.name);
      } catch (error) {
        if (error instanceof UnsupportedLoweringError) {
          diagnostics.push(error.diagnostic);
          skippedForms.push(descriptor.name);
          continue;
        }
        throw error;
      }
    }
    if (options.throwOnUnsupported && diagnostics.length > 0) {
      throw new FormBuilderCodegenError(diagnostics);
    }
    return {
      code: lines.join("\n"),
      diagnostics,
      emittedForms,
      skippedForms,
    };
  }
  for (const descriptor of descriptors) {
    const spec = descriptor.surface!;
    const notes = allowChecked ? validationHookNotes(descriptor) : [];
    const checkJsDoc = notes.length > 0 ? formatBuilderJsDoc(descriptor, false, notes) : [];
    const repeated = spec.pattern.findIndex((p) => name(p) === "...");
    const className = typeName(descriptor.name);
    const irBindings = new Map<string, KValue>();
    for (const [n, t] of spec.holes) {
      const optional = head(t) === "Option";
      const type = emitModeHoleType(optional && t._tag === "List" ? t.items[1]! : t, false);
      if (!type) throw new Error(`Unsupported builder hole ${descriptor.name}.${n}`);
      irBindings.set(n, targetCode(`${type}${optional ? " | undefined" : ""}`));
    }
    lines.push(
      `export type ${className}IR = ${builderIRCode(projectBuilderIR(descriptor, irBindings)).replace(/\} as const/g, "}")};`,
      "",
    );
    if (repeated >= 0) {
      const repeatedInfo = analyzeRepeatedForm(descriptor, descriptors);
      if (!repeatedInfo?.childDescriptor)
        throw new Error(`Repeated builder ${descriptor.name} supports (form name child ...) with a generated child form`);
      const { id, declaration, childHole, childDescriptor: child } = repeatedInfo;
      const childValueType = options.childValueTypes?.[descriptor.name];
      const parentValueType = options.parentValueTypes?.[descriptor.name];
      if (!childValueType || !parentValueType)
        throw new Error(`Repeated builder ${descriptor.name} needs target value type refinements`);
      const constraint = `{ readonly ir: ${typeName(child.name)}IR; readonly value: ${childValueType} }`;
      const ir = projectBuilderIR(descriptor, new Map<string, KValue>([[id, targetCode("this.name")], [childHole, targetCode("this.children")]]));
      const first = emitFormExpression(
        descriptor,
        projectBuilderIR(descriptor, new Map<string, KValue>([[id, targetCode("name")], [childHole, [targetCode("child.value")]]])),
        options.descriptors,
      );
      if (head(first) !== "ts/method" || first._tag !== "List")
        throw new Error(`Repeated builder ${descriptor.name} must emit a target method call`);
      const append = { ...first, items: [first.items[0]!, sym(first, "this.value"), ...first.items.slice(2)] };
      emitRepeatedBuilderClass(lines, {
        jsDoc: checkJsDoc,
        className,
        childConstraint: constraint,
        childrenType: constraint,
        extraCtorParam: `readonly value: ${parentValueType}`,
        declaration,
        irGetter: `  get ir() { return ${builderIRCode(ir, new Set(["this.children"])).replace(".map(child => child.ir)", ".map((child: Children[number]) => child.ir)")}; }`,
        addExtraArg: renderTypeScript(append),
        factoryBody: [
          `  make: <const Name extends string>(name: Name) => ({`,
          `    reference: { kind: ${JSON.stringify(declaration)}, name } as const,`,
          `    ir: ${builderIRCode(projectBuilderIR(descriptor, new Map([[id, targetCode("name")], [childHole, []]])))},`,
          `    add: <const Child extends ${constraint}>(child: Child) => new ${className}Builder(name, [child] as const, ${renderTypeScript(first)}),`,
          "  }),",
        ],
      });
      emittedForms.push(descriptor.name);
      continue;
    }
    const { enumHole, variants } = resolveEnumVariants(descriptor, true);
    lines.push(...checkJsDoc, `export const ${className} = {`);
    for (const variant of variants) {
      const variantName = variant ? name(variant)?.replace(/^:/, "") : "make";
      if (!variantName) throw new Error(`Builder ${descriptor.name} only supports keyword unions`);
      const { generics, params, bindings } = buildVariantParams("emit", descriptor, variantName, enumHole?.[0], options);
      if (variant && enumHole) bindings.set(enumHole[0], datum(variant));
      const ir = projectBuilderIR(descriptor, bindings as Map<string, KValue>);
      let expression = emitFormExpression(descriptor, ir, options.descriptors);
      const typeArguments = options.typeArguments?.[`${descriptor.name}.${variantName}`];
      if (typeArguments && expression._tag === "List" && expression.items[0]) {
        const target = targetCode(`${renderTypeScript(expression.items[0])}<${typeArguments.join(", ")}>`);
        if (target !== null && typeof target === "object" && "_tag" in target && target._tag === "KSExpr") {
          expression = { ...expression, items: [target.expr, ...expression.items.slice(1)] };
        }
      }
      const declarationHole = [...spec.holes].find(([, t]) => head(t) === "Declares");
      const declaration = declaredKind(declarationHole?.[1]);
      lines.push(
        `  ${camelIdentifier(variantName)}: ${generics.length ? `<${generics.join(", ")}>` : ""}(${params.join(", ")}) => ({`,
        ...(declaration && declarationHole
          ? [`    reference: { kind: ${JSON.stringify(declaration)}, name: ${camelIdentifier(declarationHole[0])} } as const,`]
          : []),
        `    ir: ${builderIRCode(ir)},`,
        `    value: ${renderTypeScript(expression)},`,
        "  }),",
      );
    }
    lines.push("};", "");
    emittedForms.push(descriptor.name);
  }
  return {
    code: lines.join("\n"),
    diagnostics,
    emittedForms,
    skippedForms,
  };
}
