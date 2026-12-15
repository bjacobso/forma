/**
 * Symbolic elaborator for `@forma-language/prelude-symbolic`.
 *
 * Parses a Forma module, runs Forma's HM typechecker on its definitions to
 * resolve type aliases, nullary Tagged enums, closed records, and function
 * purity, then elaborates `(prove ...)` and `(solve ...)` obligations into
 * span-annotated `SymbolicObligation` IR.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import { Effect, Layer, Ref } from "effect";
import {
  bootstrapFromSources,
  elaborateProgram,
  type BootstrapOptions,
  type BootstrappedPrelude,
} from "@forma-language/core/descriptor";
import {
  diagnosticLocator,
  type Diagnostic,
  type Span,
} from "@forma-language/core/diagnostic";
import { lowerProgram, resetNodeIds, type CoreExpr } from "@forma-language/core/core-expr";
import { preludeSource as corePreludeSource } from "@forma-language/core/preludes";
import {
  parse,
  toSExprMany,
  type List,
  type Loc,
  type SExpr,
  type SMap,
  type Vector,
} from "@forma-language/core/reader";
import * as Type from "@forma-language/core/type";
import { preludeSource as defaultSymbolicSource } from "./prelude-source.js";
import type {
  FlattenedVar,
  SymbolicEnumDecl,
  SymbolicEnumSort,
  SymbolicObligation,
  SymbolicRecordSort,
  SymbolicScalarSort,
  SymbolicSort,
  SymbolicTerm,
  SymbolicVarBinding,
} from "./symbolic-types.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Known Forma builtins outside the decidable symbolic fragment. */
const UNSUPPORTED_BUILTIN_OPS = new Set([
  "/",
  "mod",
  "rem",
  "pow",
  "sqrt",
  "floor",
  "ceil",
  "round",
  "str",
  "str/concat",
  "str/join",
  "str/split",
  "str/length",
  "format",
  "map",
  "filter",
  "reduce",
  "fold",
  "count",
  "empty?",
  "first",
  "rest",
  "conj",
  "cons",
  "nth",
  "concat",
  "range",
  "every?",
  "some",
  "any?",
  "includes?",
  "dissoc",
  "merge",
  "keys",
  "vals",
  "contains?",
  "println",
  "print",
  "fn",
  "lambda",
  "loop",
  "recur",
]);

/** Effectful special forms rejected inside pure symbolic obligations. */
const EFFECTFUL_FORMS = new Set([
  "do",
  "bind",
  "perform",
  "fail",
  "catch",
  "handle",
  "effect",
  "run-effect",
]);

// ---------------------------------------------------------------------------
// Public Options & Result
// ---------------------------------------------------------------------------

export interface ElaborateSymbolicOptions {
  readonly sourceId?: string | undefined;
  readonly prelude?: BootstrappedPrelude | undefined;
}

export interface ElaboratedSymbolicProgram {
  readonly ok: boolean;
  readonly sourceId: string;
  readonly obligations: readonly SymbolicObligation[];
  readonly moduleExprs: readonly SExpr[];
  readonly diagnostics: readonly Diagnostic[];
}

// ---------------------------------------------------------------------------
// Prelude Bootstrapping
// ---------------------------------------------------------------------------

export function bootstrapSymbolicPrelude(
  symbolicSource: string = defaultSymbolicSource,
  options: BootstrapOptions = {},
): BootstrappedPrelude {
  return bootstrapFromSources(
    corePreludeSource("compiler.lisp"),
    symbolicSource,
    options,
  );
}

// ---------------------------------------------------------------------------
// Span & Diagnostic Helpers
// ---------------------------------------------------------------------------

function spanFromLoc(loc: Loc, sourceId: string): Span {
  return {
    sourceId: loc.sourceId ?? sourceId,
    startOffset: loc.start,
    endOffset: loc.end,
    startLine: loc.line,
    startColumn: loc.col,
  };
}

function makeDiag(
  code: string,
  message: string,
  span: Span,
): Diagnostic {
  return {
    code,
    phase: "elaborate",
    severity: "error",
    message,
    span,
  };
}

function isKeywordSym(expr: SExpr): expr is SExpr & { readonly _tag: "Sym" } {
  return expr._tag === "Sym" && expr.name.startsWith(":");
}

function stripKeyword(name: string): string {
  return name.startsWith(":") ? name.slice(1) : name;
}

function sanitizeSmtIdent(raw: string): string {
  // Replace non-alphanumeric chars deterministically so SMT-LIB2 symbols are always valid simple symbols.
  const replaced = raw
    .replaceAll("-", "_")
    .replaceAll("?", "_q")
    .replaceAll("!", "_b")
    .replaceAll(".", "__")
    .replaceAll("/", "_s_")
    .replace(/[^A-Za-z0-9_]/g, "_");
  if (replaced.length === 0 || /^[0-9]/.test(replaced)) {
    return `v_${replaced}`;
  }
  return replaced;
}

// ---------------------------------------------------------------------------
// Internal Module Metadata
// ---------------------------------------------------------------------------

interface DefineInfo {
  readonly name: string;
  readonly params: readonly SExpr[];
  readonly body: SExpr;
  readonly isConstant: boolean;
  readonly effectful: boolean;
  readonly span: Span;
}

interface TypeAliasSyntax {
  readonly name: string;
  readonly expr: SExpr;
  readonly span: Span;
}

interface ModuleContext {
  readonly sourceId: string;
  readonly defines: ReadonlyMap<string, DefineInfo>;
  readonly typeAliasesSyntax: ReadonlyMap<string, TypeAliasSyntax>;
  readonly hmTypeAliases: ReadonlyMap<string, unknown>;
  readonly hmNominalRecords: ReadonlyMap<string, Type.Type>;
  readonly hmAdts: ReadonlyMap<string, Type.ADTInfo>;
  readonly hmServices: ReadonlyMap<string, ReadonlyMap<string, Type.Type>>;
  readonly hmErrorTypes: ReadonlySet<string>;
  readonly hmSubst: Type.Subst;
  readonly diagnostics: Diagnostic[];
}

// ---------------------------------------------------------------------------
// HM Typechecking & Module Extraction
// ---------------------------------------------------------------------------

function containsEffectSyntax(expr: SExpr, services: ReadonlyMap<string, unknown>): boolean {
  if (expr._tag === "Sym") {
    const dotIdx = expr.name.indexOf(".");
    if (dotIdx > 0) {
      const prefix = expr.name.slice(0, dotIdx);
      if (services.has(prefix)) return true;
    }
    return false;
  }
  if (expr._tag === "List" && expr.items.length > 0) {
    const head = expr.items[0]!;
    if (head._tag === "Sym") {
      if (EFFECTFUL_FORMS.has(head.name)) return true;
      const dotIdx = head.name.indexOf(".");
      if (dotIdx > 0 && services.has(head.name.slice(0, dotIdx))) {
        return true;
      }
    }
    return expr.items.some((item) => containsEffectSyntax(item, services));
  }
  if (expr._tag === "Vector" || expr._tag === "Set") {
    return expr.items.some((item) => containsEffectSyntax(item, services));
  }
  if (expr._tag === "Map") {
    return expr.pairs.some(
      ([k, v]) => containsEffectSyntax(k, services) || containsEffectSyntax(v, services),
    );
  }
  return false;
}

function isEffectfulType(type: Type.Type, subst: Type.Subst): boolean {
  const resolved = Type.applyType(subst, type);
  if (resolved._tag === "TFun") {
    if (resolved.effect !== undefined) {
      const flat = Type.flattenERow(resolved.effect);
      if (flat.labels.size > 0) return true;
    }
    return isEffectfulType(resolved.res, subst);
  }
  if (resolved._tag === "TVariadic") {
    if (resolved.effect !== undefined) {
      const flat = Type.flattenERow(resolved.effect);
      if (flat.labels.size > 0) return true;
    }
    return isEffectfulType(resolved.res, subst);
  }
  if (resolved._tag === "TApp" && resolved.con._tag === "TCon") {
    if (resolved.con.name === "Effect" || resolved.con.name === "IO") {
      return true;
    }
  }
  if (resolved._tag === "TCon") {
    if (resolved.name === "Effect" || resolved.name === "IO") {
      return true;
    }
  }
  return false;
}

function extractDefineInfo(
  expr: List,
  sourceId: string,
  effectfulNames: ReadonlySet<string>,
  services: ReadonlyMap<string, unknown>,
): DefineInfo | undefined {
  // (define name [params...] body)
  // (define name (fn [params...] body))
  // (define name value)
  if (expr.items.length < 3) return undefined;
  const nameExpr = expr.items[1];
  if (!nameExpr || nameExpr._tag !== "Sym") return undefined;
  const name = nameExpr.name;
  const span = spanFromLoc(expr.loc, sourceId);

  if (expr.items.length >= 4 && expr.items[2]?._tag === "Vector") {
    const params = expr.items[2].items;
    const body = expr.items[expr.items.length - 1]!;
    const effectful =
      effectfulNames.has(name) || containsEffectSyntax(body, services);
    return { name, params, body, isConstant: false, effectful, span };
  }

  const rhs = expr.items[2]!;
  if (
    rhs._tag === "List" &&
    rhs.items.length >= 3 &&
    rhs.items[0]?._tag === "Sym" &&
    (rhs.items[0].name === "fn" || rhs.items[0].name === "lambda") &&
    rhs.items[1]?._tag === "Vector"
  ) {
    const params = rhs.items[1].items;
    const body = rhs.items[rhs.items.length - 1]!;
    const effectful =
      effectfulNames.has(name) || containsEffectSyntax(body, services);
    return { name, params, body, isConstant: false, effectful, span };
  }

  const effectful =
    effectfulNames.has(name) || containsEffectSyntax(rhs, services);
  return { name, params: [], body: rhs, isConstant: true, effectful, span };
}

function analyzeModule(
  exprs: readonly SExpr[],
  source: string,
  sourceId: string,
  diagnostics: Diagnostic[],
): {
  readonly moduleCtx: ModuleContext;
  readonly obligationForms: readonly List[];
  readonly moduleExprs: readonly SExpr[];
} {
  const obligationForms: List[] = [];
  const moduleExprs: SExpr[] = [];
  const typeAliasesSyntax = new Map<string, TypeAliasSyntax>();

  for (const expr of exprs) {
    if (
      expr._tag === "List" &&
      expr.items.length > 0 &&
      expr.items[0]?._tag === "Sym" &&
      (expr.items[0].name === "prove" || expr.items[0].name === "solve")
    ) {
      obligationForms.push(expr);
      continue;
    }

    moduleExprs.push(expr);

    if (
      expr._tag === "List" &&
      expr.items.length >= 3 &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === "type" &&
      expr.items[1]?._tag === "Sym"
    ) {
      typeAliasesSyntax.set(expr.items[1].name, {
        name: expr.items[1].name,
        expr: expr.items[2]!,
        span: spanFromLoc(expr.loc, sourceId),
      });
    }
  }

  // Run Forma's HM typechecker on module definitions to resolve types, aliases, ADTs, and purity.
  let hmTypeAliases: ReadonlyMap<string, unknown> = new Map();
  let hmNominalRecords: ReadonlyMap<string, Type.Type> = new Map();
  let hmAdts: ReadonlyMap<string, Type.ADTInfo> = new Map();
  let hmServices: ReadonlyMap<string, ReadonlyMap<string, Type.Type>> = new Map();
  let hmErrorTypes: ReadonlySet<string> = new Set();
  let hmSubst: Type.Subst = Type.emptySubst;
  const effectfulNames = new Set<string>();

  if (moduleExprs.length > 0) {
    try {
      resetNodeIds();
      const core: CoreExpr[] = lowerProgram(moduleExprs);
      const ctx = Effect.runSync(
        Type.makeInferContext({ sourceId, sourceText: source }),
      );
      Effect.runSync(
        Effect.provide(
          Type.inferProgramAll(core),
          Layer.succeed(Type.InferContext, ctx),
        ),
      );
      hmSubst = Effect.runSync(Ref.get(ctx.subst));
      hmTypeAliases = Effect.runSync(Ref.get(ctx.typeAliases));
      hmNominalRecords = Effect.runSync(Ref.get(ctx.nominalRecords));
      hmAdts = Effect.runSync(Ref.get(ctx.adtRegistry));
      hmServices = Effect.runSync(Ref.get(ctx.serviceRegistry));
      hmErrorTypes = Effect.runSync(Ref.get(ctx.errorTypes));
      const nodeTypes = Effect.runSync(Ref.get(ctx.nodeTypes));

      for (const node of core) {
        if (node._tag === "Def") {
          const t = nodeTypes.get(node.id) ?? nodeTypes.get(node.expr.id);
          if (t && isEffectfulType(t, hmSubst)) {
            effectfulNames.add(node.name);
          }
        }
      }
    } catch {
      // If HM inference encounters an error on auxiliary forms (e.g. partial
      // module with effect stubs), we still extract syntactic type/define info
      // and let obligation elaboration report exact symbolic/* diagnostics.
    }
  }

  // Also scan syntactic `(service Name ...)` forms in case HM aborted early.
  const serviceNames = new Map<string, ReadonlyMap<string, Type.Type>>(hmServices);
  for (const expr of moduleExprs) {
    if (
      expr._tag === "List" &&
      expr.items.length >= 2 &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === "service" &&
      expr.items[1]?._tag === "Sym"
    ) {
      if (!serviceNames.has(expr.items[1].name)) {
        serviceNames.set(expr.items[1].name, new Map());
      }
    }
  }

  // Extract top-level `define`s and check declared `(: name (-> ... (Effect ...)))` annotations.
  for (const expr of moduleExprs) {
    if (
      expr._tag === "List" &&
      expr.items.length === 3 &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === ":" &&
      expr.items[1]?._tag === "Sym"
    ) {
      if (typeExprMentionsEffect(expr.items[2]!)) {
        effectfulNames.add(expr.items[1].name);
      }
    }
  }

  const defines = new Map<string, DefineInfo>();
  for (const expr of moduleExprs) {
    if (
      expr._tag === "List" &&
      expr.items.length >= 3 &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === "define"
    ) {
      const info = extractDefineInfo(expr, sourceId, effectfulNames, serviceNames);
      if (info) {
        defines.set(info.name, info);
      }
    }
  }

  return {
    moduleCtx: {
      sourceId,
      defines,
      typeAliasesSyntax,
      hmTypeAliases,
      hmNominalRecords,
      hmAdts,
      hmServices: serviceNames,
      hmErrorTypes,
      hmSubst,
      diagnostics,
    },
    obligationForms,
    moduleExprs,
  };
}

function typeExprMentionsEffect(expr: SExpr): boolean {
  if (expr._tag === "Sym") {
    return expr.name === "Effect" || expr.name === "IO";
  }
  if (expr._tag === "List") {
    return expr.items.some(typeExprMentionsEffect);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Sort Resolution
// ---------------------------------------------------------------------------

function resolveSortFromHmType(
  type: Type.Type,
  ctx: ModuleContext,
  span: Span,
  hintName?: string,
): SymbolicSort | undefined {
  const t = Type.applyType(ctx.hmSubst, type);
  if (t._tag === "TCon") {
    if (t.name === "Bool") return { kind: "Bool" };
    if (t.name === "Int") return { kind: "Int" };
    const adt = ctx.hmAdts.get(t.name);
    if (adt) {
      return resolveSortFromAdt(t.name, adt, ctx, span);
    }
    const nominal = ctx.hmNominalRecords.get(t.name);
    if (nominal) {
      return resolveSortFromHmType(nominal, ctx, span, t.name);
    }
    ctx.diagnostics.push(
      makeDiag(
        "symbolic/unsupported-type",
        `Unsupported symbolic type '${t.name}'. Expected Bool, Int, finite keyword Union, nullary Tagged enum, or closed record.`,
        span,
      ),
    );
    return undefined;
  }

  if (t._tag === "TRow") {
    const flat = Type.flattenRow(t.row);
    if (flat.tail._tag !== "REmpty") {
      ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-type",
          "Open record types are not supported in symbolic obligations; use a closed record type.",
          span,
        ),
      );
      return undefined;
    }
    const fields: Record<string, SymbolicSort> = {};
    for (const [label, fieldType] of flat.fields) {
      const key = stripKeyword(label);
      const fieldSort = resolveSortFromHmType(fieldType, ctx, span, `${hintName ?? "Rec"}_${key}`);
      if (!fieldSort) return undefined;
      fields[key] = fieldSort;
    }
    return { kind: "Record", ...(hintName ? { name: hintName } : {}), fields };
  }

  ctx.diagnostics.push(
    makeDiag(
      "symbolic/unsupported-type",
      `Unsupported symbolic type '${Type.showType(t)}'. Expected Bool, Int, finite keyword Union, nullary Tagged enum, or closed record.`,
      span,
    ),
  );
  return undefined;
}

function resolveSortFromAdt(
  name: string,
  adt: Type.ADTInfo,
  ctx: ModuleContext,
  span: Span,
): SymbolicEnumSort | undefined {
  if (adt.typeParams.length > 0) {
    ctx.diagnostics.push(
      makeDiag(
        "symbolic/unsupported-type",
        `Parameterized Tagged type '${name}' is not supported in symbolic obligations.`,
        span,
      ),
    );
    return undefined;
  }
  const variants: string[] = [];
  for (const [ctor, arity] of adt.constructors) {
    const payload = adt.variantPayloads?.get(ctor);
    if (arity > 0 || payload !== undefined) {
      ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-type",
          `Tagged type '${name}' has non-nullary constructor '${ctor}'; only nullary Tagged enums are supported in symbolic obligations.`,
          span,
        ),
      );
      return undefined;
    }
    variants.push(ctor);
  }
  if (variants.length === 0) {
    ctx.diagnostics.push(
      makeDiag(
        "symbolic/unsupported-type",
        `Tagged enum '${name}' must declare at least one constructor.`,
        span,
      ),
    );
    return undefined;
  }
  return {
    kind: "Enum",
    name,
    variants,
    representation: "tagged",
  };
}

function resolveSortFromSExpr(
  expr: SExpr,
  ctx: ModuleContext,
  hintName?: string,
  visited: ReadonlySet<string> = new Set(),
): SymbolicSort | undefined {
  const span = spanFromLoc(expr.loc, ctx.sourceId);

  if (expr._tag === "Sym") {
    if (expr.name === "Bool") return { kind: "Bool" };
    if (expr.name === "Int") return { kind: "Int" };

    if (visited.has(expr.name)) {
      ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-type",
          `Cyclic type alias '${expr.name}' is not supported in symbolic obligations.`,
          span,
        ),
      );
      return undefined;
    }

    // Check HM ADT registry first (covers nullary Tagged enums).
    const adt = ctx.hmAdts.get(expr.name);
    if (adt) {
      return resolveSortFromAdt(expr.name, adt, ctx, span);
    }

    // Check syntactic type aliases (preserves exact keyword Unions, Tagged, closed records).
    const alias = ctx.typeAliasesSyntax.get(expr.name);
    if (alias) {
      const nextVisited = new Set(visited);
      nextVisited.add(expr.name);
      return resolveSortFromSExpr(alias.expr, ctx, expr.name, nextVisited);
    }

    // Fallback to HM nominal records.
    const nominal = ctx.hmNominalRecords.get(expr.name);
    if (nominal) {
      return resolveSortFromHmType(nominal, ctx, span, expr.name);
    }

    ctx.diagnostics.push(
      makeDiag(
        "symbolic/unsupported-type",
        `Unsupported or unknown symbolic type '${expr.name}'. Expected Bool, Int, finite keyword Union, nullary Tagged enum, or closed record.`,
        span,
      ),
    );
    return undefined;
  }

  if (expr._tag === "Map") {
    const fields: Record<string, SymbolicSort> = {};
    for (const [k, v] of expr.pairs) {
      if (k._tag === "Sym" && k.name === "|") {
        ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-type",
            "Open record types are not supported in symbolic obligations; use a closed record type.",
            span,
          ),
        );
        return undefined;
      }
      if (!isKeywordSym(k)) {
        ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            "Record type fields must be keyword labels (e.g. :field Type).",
            spanFromLoc(k.loc, ctx.sourceId),
          ),
        );
        return undefined;
      }
      const fieldName = stripKeyword(k.name);
      const fieldSort = resolveSortFromSExpr(
        v,
        ctx,
        `${hintName ?? "Record"}_${fieldName}`,
        visited,
      );
      if (!fieldSort) return undefined;
      fields[fieldName] = fieldSort;
    }
    return {
      kind: "Record",
      ...(hintName ? { name: hintName } : {}),
      fields,
    };
  }

  if (expr._tag === "List" && expr.items.length > 0 && expr.items[0]?._tag === "Sym") {
    const head = expr.items[0].name;
    if (head === "Union") {
      const members = expr.items.slice(1);
      if (members.length === 0) {
        ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-type",
            "Empty Union type is not supported in symbolic obligations.",
            span,
          ),
        );
        return undefined;
      }
      const variants: string[] = [];
      for (const m of members) {
        if (!isKeywordSym(m)) {
          ctx.diagnostics.push(
            makeDiag(
              "symbolic/unsupported-type",
              "Only finite keyword unions (Union :a :b ...) are supported as Union types in symbolic obligations.",
              spanFromLoc(m.loc, ctx.sourceId),
            ),
          );
          return undefined;
        }
        if (!variants.includes(m.name)) {
          variants.push(m.name);
        }
      }
      const enumName =
        hintName ??
        `Enum_${variants.map((v) => sanitizeSmtIdent(stripKeyword(v))).join("_")}`;
      return {
        kind: "Enum",
        name: enumName,
        variants,
        representation: "keyword",
      };
    }

    if (head === "Tagged") {
      const members = expr.items.slice(1);
      if (members.length === 0) {
        ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-type",
            "Empty Tagged type is not supported in symbolic obligations.",
            span,
          ),
        );
        return undefined;
      }
      const variants: string[] = [];
      for (const m of members) {
        if (m._tag === "Sym" && !m.name.startsWith(":")) {
          if (!variants.includes(m.name)) variants.push(m.name);
        } else if (m._tag === "List" && m.items.length === 1 && m.items[0]?._tag === "Sym") {
          if (!variants.includes(m.items[0].name)) variants.push(m.items[0].name);
        } else {
          ctx.diagnostics.push(
            makeDiag(
              "symbolic/unsupported-type",
              "Only nullary Tagged enums (e.g. (Tagged Admin Member Guest)) are supported in symbolic obligations.",
              spanFromLoc(m.loc, ctx.sourceId),
            ),
          );
          return undefined;
        }
      }
      const enumName =
        hintName ?? `Tagged_${variants.map((v) => sanitizeSmtIdent(v)).join("_")}`;
      return {
        kind: "Enum",
        name: enumName,
        variants,
        representation: "tagged",
      };
    }
  }

  ctx.diagnostics.push(
    makeDiag(
      "symbolic/unsupported-type",
      "Unsupported type in symbolic obligation. Expected Bool, Int, finite keyword Union, nullary Tagged enum, or closed record.",
      span,
    ),
  );
  return undefined;
}

// ---------------------------------------------------------------------------
// Flattening & Enum Registration
// ---------------------------------------------------------------------------

interface EnumRegistry {
  readonly byName: Map<string, SymbolicEnumDecl>;
  readonly keywordToEnum: Map<string, SymbolicEnumDecl[]>;
  readonly taggedToEnum: Map<string, SymbolicEnumDecl[]>;
  readonly usedSmtSymbols: Set<string>;
}

function createEnumRegistry(): EnumRegistry {
  return {
    byName: new Map(),
    keywordToEnum: new Map(),
    taggedToEnum: new Map(),
    usedSmtSymbols: new Set(),
  };
}

function allocateUniqueSmtName(base: string, used: Set<string>): string {
  let candidate = sanitizeSmtIdent(base);
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  let n = 1;
  while (used.has(`${candidate}_${n}`)) {
    n++;
  }
  const unique = `${candidate}_${n}`;
  used.add(unique);
  return unique;
}

function registerEnumSort(sort: SymbolicEnumSort, reg: EnumRegistry): SymbolicEnumDecl {
  const existing = reg.byName.get(sort.name);
  if (existing) return existing;

  const smtName = allocateUniqueSmtName(`Enum_${sort.name}`, reg.usedSmtSymbols);
  const smtConstructors: Record<string, string> = {};
  const constructorToVariant: Record<string, string> = {};

  for (const variant of sort.variants) {
    const ctorBase = `${smtName}__${stripKeyword(variant)}`;
    const smtCtor = allocateUniqueSmtName(ctorBase, reg.usedSmtSymbols);
    smtConstructors[variant] = smtCtor;
    constructorToVariant[smtCtor] = variant;
  }

  const decl: SymbolicEnumDecl = {
    name: sort.name,
    smtName,
    variants: sort.variants,
    smtConstructors,
    constructorToVariant,
    representation: sort.representation,
  };

  reg.byName.set(sort.name, decl);
  const lookup =
    sort.representation === "keyword" ? reg.keywordToEnum : reg.taggedToEnum;
  for (const variant of sort.variants) {
    const list = lookup.get(variant) ?? [];
    list.push(decl);
    lookup.set(variant, list);
  }
  return decl;
}

function registerSortEnums(sort: SymbolicSort, reg: EnumRegistry): void {
  if (sort.kind === "Enum") {
    registerEnumSort(sort, reg);
  } else if (sort.kind === "Record") {
    for (const fieldSort of Object.values(sort.fields)) {
      registerSortEnums(fieldSort, reg);
    }
  }
}

// ---------------------------------------------------------------------------
// Compile-time Symbolic Values (Scalar or Flattened Record)
// ---------------------------------------------------------------------------

type SymVal =
  | {
      readonly kind: "scalar";
      readonly term: SymbolicTerm;
      readonly sort: SymbolicScalarSort;
    }
  | {
      readonly kind: "record";
      readonly fields: Readonly<Record<string, SymVal>>;
      readonly sort: SymbolicRecordSort;
      readonly span: Span;
    };

function flattenVarBinding(
  rootVar: string,
  fieldPath: readonly string[],
  sort: SymbolicSort,
  span: Span,
  flattened: FlattenedVar[],
  usedNames: Set<string>,
): SymVal {
  if (sort.kind === "Record") {
    const fields: Record<string, SymVal> = {};
    for (const fieldName of Object.keys(sort.fields).sort()) {
      const fieldSort = sort.fields[fieldName]!;
      fields[fieldName] = flattenVarBinding(
        rootVar,
        [...fieldPath, fieldName],
        fieldSort,
        span,
        flattened,
        usedNames,
      );
    }
    return { kind: "record", fields, sort, span };
  }

  const rawPath =
    fieldPath.length === 0 ? rootVar : `${rootVar}__${fieldPath.join("__")}`;
  const smtName = allocateUniqueSmtName(rawPath, usedNames);
  flattened.push({
    smtName,
    rootVar,
    fieldPath,
    sort,
  });
  return {
    kind: "scalar",
    term: { kind: "Var", name: smtName, sort, span },
    sort,
  };
}

// ---------------------------------------------------------------------------
// Expression Translator
// ---------------------------------------------------------------------------

interface TranslatorState {
  readonly ctx: ModuleContext;
  readonly enums: EnumRegistry;
  readonly callStack: Set<string>;
  readonly usedNames: Set<string>;
  freshCounter: number;
}

function freshLocal(state: TranslatorState, base: string): string {
  state.freshCounter += 1;
  return allocateUniqueSmtName(`${base}__${state.freshCounter}`, state.usedNames);
}

function symValSpan(val: SymVal): Span {
  return val.kind === "scalar" ? val.term.span : val.span;
}

function buildRecordEq(
  left: SymVal & { readonly kind: "record" },
  right: SymVal & { readonly kind: "record" },
  span: Span,
  ctx: ModuleContext,
): SymbolicTerm | undefined {
  const leftKeys = Object.keys(left.fields).sort();
  const rightKeys = Object.keys(right.fields).sort();
  if (
    leftKeys.length !== rightKeys.length ||
    leftKeys.some((k, i) => k !== rightKeys[i])
  ) {
    ctx.diagnostics.push(
      makeDiag(
        "symbolic/unsupported-type",
        "Cannot compare records with different field sets in symbolic obligation.",
        span,
      ),
    );
    return undefined;
  }
  const conjuncts: SymbolicTerm[] = [];
  for (const k of leftKeys) {
    const eq = buildValEq(left.fields[k]!, right.fields[k]!, span, ctx);
    if (!eq) return undefined;
    conjuncts.push(eq);
  }
  if (conjuncts.length === 0) return { kind: "BoolLit", value: true, span };
  if (conjuncts.length === 1) return conjuncts[0]!;
  return { kind: "And", args: conjuncts, span };
}

function sameScalarSort(left: SymbolicScalarSort, right: SymbolicScalarSort, span: Span, ctx: ModuleContext): boolean {
  if (left.kind === right.kind && (left.kind !== "Enum" || (right.kind === "Enum" && left.name === right.name))) return true;
  ctx.diagnostics.push(makeDiag("symbolic/unsupported-type", "Expected matching symbolic sorts.", span));
  return false;
}

function buildValEq(
  left: SymVal,
  right: SymVal,
  span: Span,
  ctx: ModuleContext,
): SymbolicTerm | undefined {
  if (left.kind === "record" && right.kind === "record") {
    return buildRecordEq(left, right, span, ctx);
  }
  if (left.kind === "scalar" && right.kind === "scalar") {
    if (!sameScalarSort(left.sort, right.sort, span, ctx)) return undefined;
    return { kind: "Eq", left: left.term, right: right.term, span };
  }
  ctx.diagnostics.push(
    makeDiag(
      "symbolic/unsupported-type",
      "Cannot compare a record with a scalar value in symbolic obligation.",
      span,
    ),
  );
  return undefined;
}

function buildConditionalVal(
  cond: SymbolicTerm,
  thenVal: SymVal,
  elseVal: SymVal,
  span: Span,
  ctx: ModuleContext,
): SymVal | undefined {
  if (thenVal.kind === "scalar" && elseVal.kind === "scalar") {
    if (!sameScalarSort(thenVal.sort, elseVal.sort, span, ctx)) return undefined;
    return {
      kind: "scalar",
      term: {
        kind: "If",
        cond,
        thenBranch: thenVal.term,
        elseBranch: elseVal.term,
        span,
      },
      sort: thenVal.sort,
    };
  }
  if (thenVal.kind === "record" && elseVal.kind === "record") {
    const keys = Object.keys(thenVal.fields).sort();
    const elseKeys = Object.keys(elseVal.fields).sort();
    if (
      keys.length !== elseKeys.length ||
      keys.some((k, i) => k !== elseKeys[i])
    ) {
      ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-type",
          "Conditional branches return records with incompatible fields.",
          span,
        ),
      );
      return undefined;
    }
    const fields: Record<string, SymVal> = {};
    for (const k of keys) {
      const merged = buildConditionalVal(
        cond,
        thenVal.fields[k]!,
        elseVal.fields[k]!,
        span,
        ctx,
      );
      if (!merged) return undefined;
      fields[k] = merged;
    }
    return { kind: "record", fields, sort: thenVal.sort, span };
  }
  ctx.diagnostics.push(
    makeDiag(
      "symbolic/unsupported-type",
      "Conditional branches must both be scalar or both be records.",
      span,
    ),
  );
  return undefined;
}

function bindPattern(
  pattern: SExpr,
  value: SymVal,
  env: Map<string, SymVal>,
  state: TranslatorState,
): boolean {
  const span = spanFromLoc(pattern.loc, state.ctx.sourceId);

  if (pattern._tag === "Sym") {
    if (pattern.name === "_") return true;
    if (pattern.name.startsWith(":")) {
      state.ctx.diagnostics.push(
        makeDiag(
          "symbolic/invalid-binding",
          `Invalid binding name '${pattern.name}'; expected a symbol or {:keys [...]} map.`,
          span,
        ),
      );
      return false;
    }
    env.set(pattern.name, value);
    return true;
  }

  if (pattern._tag === "Map") {
    if (value.kind !== "record") {
      state.ctx.diagnostics.push(
        makeDiag(
          "symbolic/invalid-binding",
          "Map destructuring {:keys [...]} requires a closed record value.",
          span,
        ),
      );
      return false;
    }
    for (const [k, v] of pattern.pairs) {
      if (isKeywordSym(k) && k.name === ":keys") {
        if (v._tag !== "Vector") {
          state.ctx.diagnostics.push(
            makeDiag(
              "symbolic/invalid-binding",
              ":keys destructuring expects a vector of symbols.",
              spanFromLoc(v.loc, state.ctx.sourceId),
            ),
          );
          return false;
        }
        for (const item of v.items) {
          if (item._tag !== "Sym" || item.name.startsWith(":")) {
            state.ctx.diagnostics.push(
              makeDiag(
                "symbolic/invalid-binding",
                ":keys destructuring entries must be plain symbols.",
                spanFromLoc(item.loc, state.ctx.sourceId),
              ),
            );
            return false;
          }
          const fieldVal = value.fields[item.name];
          if (!fieldVal) {
            state.ctx.diagnostics.push(
              makeDiag(
                "symbolic/invalid-binding",
                `Record has no field ':${item.name}' for {:keys [...]} destructuring.`,
                spanFromLoc(item.loc, state.ctx.sourceId),
              ),
            );
            return false;
          }
          env.set(item.name, fieldVal);
        }
      } else if (isKeywordSym(k) && k.name === ":as") {
        if (v._tag !== "Sym" || v.name.startsWith(":")) {
          state.ctx.diagnostics.push(
            makeDiag(
              "symbolic/invalid-binding",
              ":as destructuring expects a symbol.",
              spanFromLoc(v.loc, state.ctx.sourceId),
            ),
          );
          return false;
        }
        env.set(v.name, value);
      } else if (isKeywordSym(k)) {
        const fieldName = stripKeyword(k.name);
        const fieldVal = value.fields[fieldName];
        if (!fieldVal) {
          state.ctx.diagnostics.push(
            makeDiag(
              "symbolic/invalid-binding",
              `Record has no field ':${fieldName}' for map destructuring.`,
              spanFromLoc(k.loc, state.ctx.sourceId),
            ),
          );
          return false;
        }
        if (!bindPattern(v, fieldVal, env, state)) return false;
      } else {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            "Unsupported map destructuring entry in symbolic obligation.",
            spanFromLoc(k.loc, state.ctx.sourceId),
          ),
        );
        return false;
      }
    }
    return true;
  }

  state.ctx.diagnostics.push(
    makeDiag(
      "symbolic/invalid-binding",
      "Unsupported binding pattern; expected a symbol or {:keys [...]} destructuring map.",
      span,
    ),
  );
  return false;
}

function resolveEnumLiteral(
  name: string,
  representation: "keyword" | "tagged",
  state: TranslatorState,
  span: Span,
  expectedEnumName?: string,
): SymVal | undefined {
  if (expectedEnumName) {
    const decl = state.enums.byName.get(expectedEnumName);
    if (decl && decl.representation === representation && decl.variants.includes(name)) {
      return {
        kind: "scalar",
        term: {
          kind: "EnumLit",
          enumName: decl.name,
          variant: name,
          representation,
          span,
        },
        sort: {
          kind: "Enum",
          name: decl.name,
          variants: decl.variants,
          representation,
        },
      };
    }
  }

  const map =
    representation === "keyword"
      ? state.enums.keywordToEnum
      : state.enums.taggedToEnum;
  const candidates = map.get(name);
  if (candidates && candidates.length > 0) {
    const decl = candidates[0]!;
    return {
      kind: "scalar",
      term: {
        kind: "EnumLit",
        enumName: decl.name,
        variant: name,
        representation,
        span,
      },
      sort: {
        kind: "Enum",
        name: decl.name,
        variants: decl.variants,
        representation,
      },
    };
  }

  // Also check module-level Tagged ADTs that may not have appeared in :vars yet.
  if (representation === "tagged") {
    for (const [adtName, adt] of state.ctx.hmAdts) {
      if (adt.constructors.has(name) && adt.constructors.get(name) === 0) {
        const sort = resolveSortFromAdt(adtName, adt, state.ctx, span);
        if (sort) {
          const decl = registerEnumSort(sort, state.enums);
          return {
            kind: "scalar",
            term: {
              kind: "EnumLit",
              enumName: decl.name,
              variant: name,
              representation: "tagged",
              span,
            },
            sort,
          };
        }
      }
    }
  }

  return undefined;
}

function requireScalar(
  val: SymVal | undefined,
  context: string,
  ctx: ModuleContext,
  expected?: "Bool" | "Int",
): (SymVal & { readonly kind: "scalar" }) | undefined {
  if (!val) return undefined;
  if (val.kind !== "scalar") {
    ctx.diagnostics.push(
      makeDiag(
        "symbolic/unsupported-type",
        `Expected scalar symbolic value in ${context}, got closed record.`,
        symValSpan(val),
      ),
    );
    return undefined;
  }
  if (expected && val.sort.kind !== expected) {
    ctx.diagnostics.push(makeDiag("symbolic/unsupported-type", `Expected ${expected} in ${context}, got ${val.sort.kind}.`, symValSpan(val)));
    return undefined;
  }
  return val;
}

function translateExpr(
  expr: SExpr,
  env: ReadonlyMap<string, SymVal>,
  state: TranslatorState,
  expectedEnumName?: string,
): SymVal | undefined {
  const span = spanFromLoc(expr.loc, state.ctx.sourceId);

  // Literals
  if (expr._tag === "Bool") {
    return {
      kind: "scalar",
      term: { kind: "BoolLit", value: expr.value, span },
      sort: { kind: "Bool" },
    };
  }

  if (expr._tag === "Num") {
    if (expr.numericKind === "float" || !Number.isSafeInteger(expr.value)) {
      state.ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-type",
          `Expected a safe Int literal in symbolic obligations, got '${expr.value}'.`,
          span,
        ),
      );
      return undefined;
    }
    return {
      kind: "scalar",
      term: { kind: "IntLit", value: expr.value, span },
      sort: { kind: "Int" },
    };
  }

  if (expr._tag === "Str") {
    state.ctx.diagnostics.push(
      makeDiag(
        "symbolic/unsupported-type",
        `String literal "${expr.value}" is not supported in symbolic obligations; use Bool, Int, or finite enums.`,
        span,
      ),
    );
    return undefined;
  }

  if (expr._tag === "Vector" || expr._tag === "Set") {
    state.ctx.diagnostics.push(
      makeDiag(
        "symbolic/unsupported-type",
        "Collection literals (List/Vector/Set) are not supported in symbolic obligations.",
        span,
      ),
    );
    return undefined;
  }

  // Record literal {:k v ...}
  if (expr._tag === "Map") {
    const fields: Record<string, SymVal> = {};
    const fieldSorts: Record<string, SymbolicSort> = {};
    for (const [k, v] of expr.pairs) {
      if (!isKeywordSym(k)) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            "Record literal keys must be keywords (e.g. {:field value}).",
            spanFromLoc(k.loc, state.ctx.sourceId),
          ),
        );
        return undefined;
      }
      const fieldName = stripKeyword(k.name);
      const val = translateExpr(v, env, state);
      if (!val) return undefined;
      fields[fieldName] = val;
      fieldSorts[fieldName] = val.sort;
    }
    return {
      kind: "record",
      fields,
      sort: { kind: "Record", fields: fieldSorts },
      span,
    };
  }

  // Symbol: local var, keyword literal, dotted field access, qualified Tagged enum, or top-level constant
  if (expr._tag === "Sym") {
    if (expr.name === "true" || expr.name === "false") {
      return {
        kind: "scalar",
        term: { kind: "BoolLit", value: expr.name === "true", span },
        sort: { kind: "Bool" },
      };
    }

    // Keyword literal (:foo)
    if (expr.name.startsWith(":")) {
      const enumVal = resolveEnumLiteral(
        expr.name,
        "keyword",
        state,
        span,
        expectedEnumName,
      );
      if (enumVal) return enumVal;
      state.ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-type",
          `Keyword '${expr.name}' does not belong to any finite keyword Union enum in scope.`,
          span,
        ),
      );
      return undefined;
    }

    // Direct lexical binding
    const bound = env.get(expr.name);
    if (bound) return bound;

    // Dotted access: emp.review-required? OR Qualified Tagged constructor: Role.Admin OR Service.op
    if (expr.name.includes(".")) {
      const parts = expr.name.split(".");
      const rootName = parts[0]!;

      // Check service reference
      if (state.ctx.hmServices.has(rootName)) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/effectful-call",
            `Service reference '${expr.name}' is effectful and cannot be used in a symbolic obligation.`,
            span,
          ),
        );
        return undefined;
      }

      // Check qualified nullary Tagged enum constructor (Type.Ctor)
      if (parts.length === 2) {
        const [typeName, ctorName] = parts as [string, string];
        const qualified = resolveEnumLiteral(
          ctorName,
          "tagged",
          state,
          span,
          typeName,
        );
        if (qualified) return qualified;
      }

      // Dotted record field traversal
      const rootVal = env.get(rootName);
      if (rootVal) {
        let cur: SymVal = rootVal;
        for (let i = 1; i < parts.length; i++) {
          const field = parts[i]!;
          if (cur.kind !== "record") {
            state.ctx.diagnostics.push(
              makeDiag(
                "symbolic/unsupported-type",
                `Cannot access field '.${field}' on non-record value '${parts.slice(0, i).join(".")}'.`,
                span,
              ),
            );
            return undefined;
          }
          const next = cur.fields[field];
          if (!next) {
            state.ctx.diagnostics.push(
              makeDiag(
                "symbolic/invalid-binding",
                `Record '${parts.slice(0, i).join(".")}' has no field ':${field}'.`,
                span,
              ),
            );
            return undefined;
          }
          cur = next;
        }
        return cur;
      }
    }

    // Unqualified nullary Tagged enum constructor
    const taggedVal = resolveEnumLiteral(
      expr.name,
      "tagged",
      state,
      span,
      expectedEnumName,
    );
    if (taggedVal) return taggedVal;

    // Top-level constant define
    const def = state.ctx.defines.get(expr.name);
    if (def) {
      if (def.effectful) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/effectful-call",
            `Definition '${expr.name}' is effectful and cannot be used in a symbolic obligation.`,
            span,
          ),
        );
        return undefined;
      }
      if (!def.isConstant) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-type",
            `Function value '${expr.name}' cannot be used as a first-class symbolic value; call it directly.`,
            span,
          ),
        );
        return undefined;
      }
      if (state.callStack.has(def.name)) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/recursive-call",
            `Recursive definition '${def.name}' is not supported in symbolic obligations.`,
            span,
          ),
        );
        return undefined;
      }
      state.callStack.add(def.name);
      const res = translateExpr(def.body, new Map(), state, expectedEnumName);
      state.callStack.delete(def.name);
      return res;
    }

    state.ctx.diagnostics.push(
      makeDiag(
        "symbolic/unknown-function",
        `Unknown binding '${expr.name}' in symbolic obligation.`,
        span,
      ),
    );
    return undefined;
  }

  // List application
  if (expr._tag === "List") {
    if (expr.items.length === 0) {
      state.ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-op",
          "Empty list () is not a valid symbolic expression.",
          span,
        ),
      );
      return undefined;
    }

    const head = expr.items[0]!;
    const args = expr.items.slice(1);

    // Keyword-as-function field access: (:review-required? emp)
    if (head._tag === "Sym" && head.name.startsWith(":")) {
      if (args.length !== 1) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            `Keyword field access '${head.name}' expects exactly 1 record argument.`,
            span,
          ),
        );
        return undefined;
      }
      const target = translateExpr(args[0]!, env, state);
      if (!target) return undefined;
      if (target.kind !== "record") {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-type",
            `Keyword field access '${head.name}' requires a closed record target.`,
            span,
          ),
        );
        return undefined;
      }
      const fieldName = stripKeyword(head.name);
      const fieldVal = target.fields[fieldName];
      if (!fieldVal) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            `Record has no field '${head.name}'.`,
            span,
          ),
        );
        return undefined;
      }
      return fieldVal;
    }

    if (head._tag !== "Sym") {
      state.ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-op",
          "Symbolic calls must apply a named operator, keyword accessor, or pure defined function.",
          span,
        ),
      );
      return undefined;
    }

    const op = head.name;

    // Effectful special forms or Service.method calls
    if (EFFECTFUL_FORMS.has(op)) {
      state.ctx.diagnostics.push(
        makeDiag(
          "symbolic/effectful-call",
          `Effectful form '${op}' is not allowed in pure symbolic obligations.`,
          span,
        ),
      );
      return undefined;
    }
    if (op.includes(".")) {
      const prefix = op.slice(0, op.indexOf("."));
      if (state.ctx.hmServices.has(prefix)) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/effectful-call",
            `Effectful service call '${op}' is not allowed in pure symbolic obligations.`,
            span,
          ),
        );
        return undefined;
      }
    }

    // Record field access: (get emp :review-required?)
    if (op === "get") {
      if (args.length !== 2) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            "(get record :field) expects exactly 2 arguments.",
            span,
          ),
        );
        return undefined;
      }
      const target = translateExpr(args[0]!, env, state);
      if (!target) return undefined;
      if (target.kind !== "record") {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-type",
            "(get ...) requires a closed record target in symbolic obligations.",
            span,
          ),
        );
        return undefined;
      }
      const keyExpr = args[1]!;
      if (!isKeywordSym(keyExpr)) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            "(get record :field) requires a literal keyword field name.",
            spanFromLoc(keyExpr.loc, state.ctx.sourceId),
          ),
        );
        return undefined;
      }
      const fieldName = stripKeyword(keyExpr.name);
      const fieldVal = target.fields[fieldName];
      if (!fieldVal) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            `Record has no field '${keyExpr.name}'.`,
            span,
          ),
        );
        return undefined;
      }
      return fieldVal;
    }

    // Record update: (assoc emp :k1 v1 :k2 v2 ...)
    if (op === "assoc") {
      if (args.length < 3 || (args.length - 1) % 2 !== 0) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            "(assoc record :key val ...) expects a record followed by key-value pairs.",
            span,
          ),
        );
        return undefined;
      }
      const target = translateExpr(args[0]!, env, state);
      if (!target) return undefined;
      if (target.kind !== "record") {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-type",
            "(assoc ...) requires a closed record target in symbolic obligations.",
            span,
          ),
        );
        return undefined;
      }
      const nextFields: Record<string, SymVal> = { ...target.fields };
      const nextSorts: Record<string, SymbolicSort> = { ...target.sort.fields };
      for (let i = 1; i < args.length; i += 2) {
        const k = args[i]!;
        const v = args[i + 1]!;
        if (!isKeywordSym(k)) {
          state.ctx.diagnostics.push(
            makeDiag(
              "symbolic/invalid-binding",
              "(assoc ...) keys must be keyword literals.",
              spanFromLoc(k.loc, state.ctx.sourceId),
            ),
          );
          return undefined;
        }
        const fieldName = stripKeyword(k.name);
        const existingSort = nextSorts[fieldName];
        const expectedEnum =
          existingSort?.kind === "Enum" ? existingSort.name : undefined;
        const val = translateExpr(v, env, state, expectedEnum);
        if (!val) return undefined;
        nextFields[fieldName] = val;
        nextSorts[fieldName] = val.sort;
      }
      return {
        kind: "record",
        fields: nextFields,
        sort: { kind: "Record", ...(target.sort.name ? { name: target.sort.name } : {}), fields: nextSorts },
        span,
      };
    }

    // Boolean operators
    if (op === "not") {
      if (args.length !== 1) {
        state.ctx.diagnostics.push(
          makeDiag("symbolic/unsupported-op", "(not x) expects exactly 1 argument.", span),
        );
        return undefined;
      }
      const a = requireScalar(translateExpr(args[0]!, env, state), "not", state.ctx, "Bool");
      if (!a) return undefined;
      return {
        kind: "scalar",
        term: { kind: "Not", arg: a.term, span },
        sort: { kind: "Bool" },
      };
    }

    if (op === "and" || op === "or") {
      const translated: SymbolicTerm[] = [];
      for (const arg of args) {
        const a = requireScalar(translateExpr(arg, env, state), op, state.ctx, "Bool");
        if (!a) return undefined;
        translated.push(a.term);
      }
      if (translated.length === 0) {
        return {
          kind: "scalar",
          term: { kind: "BoolLit", value: op === "and", span },
          sort: { kind: "Bool" },
        };
      }
      if (translated.length === 1) {
        return { kind: "scalar", term: translated[0]!, sort: { kind: "Bool" } };
      }
      return {
        kind: "scalar",
        term: { kind: op === "and" ? "And" : "Or", args: translated, span },
        sort: { kind: "Bool" },
      };
    }

    if (op === "implies" || op === "=>") {
      if (args.length !== 2) {
        state.ctx.diagnostics.push(
          makeDiag("symbolic/unsupported-op", `(${op} a b) expects exactly 2 arguments.`, span),
        );
        return undefined;
      }
      const a = requireScalar(translateExpr(args[0]!, env, state), op, state.ctx, "Bool");
      const b = requireScalar(translateExpr(args[1]!, env, state), op, state.ctx, "Bool");
      if (!a || !b) return undefined;
      return {
        kind: "scalar",
        term: { kind: "Implies", premise: a.term, conclusion: b.term, span },
        sort: { kind: "Bool" },
      };
    }

    // Equality: =, !=, not=
    if (op === "=" || op === "!=" || op === "not=") {
      if (args.length < 2) {
        state.ctx.diagnostics.push(
          makeDiag("symbolic/unsupported-op", `(${op} a b) expects at least 2 arguments.`, span),
        );
        return undefined;
      }
      // Translate first arg; if it's an enum, pass its enumName as hint to subsequent args (and vice versa).
      const firstTry = translateExpr(args[0]!, env, state);
      if (!firstTry) return undefined;
      const enumHint =
        firstTry.kind === "scalar" && firstTry.sort.kind === "Enum"
          ? firstTry.sort.name
          : undefined;
      const vals: SymVal[] = [firstTry];
      for (let i = 1; i < args.length; i++) {
        const next = translateExpr(args[i]!, env, state, enumHint);
        if (!next) return undefined;
        vals.push(next);
      }

      if (op === "=") {
        const eqs: SymbolicTerm[] = [];
        for (let i = 0; i < vals.length - 1; i++) {
          const eq = buildValEq(vals[i]!, vals[i + 1]!, span, state.ctx);
          if (!eq) return undefined;
          eqs.push(eq);
        }
        return {
          kind: "scalar",
          term: eqs.length === 1 ? eqs[0]! : { kind: "And", args: eqs, span },
          sort: { kind: "Bool" },
        };
      } else {
        if (vals.length !== 2) {
          state.ctx.diagnostics.push(
            makeDiag("symbolic/unsupported-op", `(${op} a b) expects exactly 2 arguments.`, span),
          );
          return undefined;
        }
        const eq = buildValEq(vals[0]!, vals[1]!, span, state.ctx);
        if (!eq) return undefined;
        return {
          kind: "scalar",
          term: { kind: "Not", arg: eq, span },
          sort: { kind: "Bool" },
        };
      }
    }

    // Arithmetic: +, -, *, abs, min, max
    if (op === "+" || op === "*") {
      if (args.length === 0) {
        return {
          kind: "scalar",
          term: { kind: "IntLit", value: op === "+" ? 0 : 1, span },
          sort: { kind: "Int" },
        };
      }
      const terms: SymbolicTerm[] = [];
      for (const arg of args) {
        const a = requireScalar(translateExpr(arg, env, state), op, state.ctx, "Int");
        if (!a) return undefined;
        terms.push(a.term);
      }
      if (terms.length === 1) {
        return { kind: "scalar", term: terms[0]!, sort: { kind: "Int" } };
      }
      return {
        kind: "scalar",
        term: { kind: op === "+" ? "Add" : "Mul", args: terms, span },
        sort: { kind: "Int" },
      };
    }

    if (op === "-") {
      if (args.length === 0) {
        state.ctx.diagnostics.push(
          makeDiag("symbolic/unsupported-op", "(-) expects at least 1 argument.", span),
        );
        return undefined;
      }
      const first = requireScalar(translateExpr(args[0]!, env, state), "-", state.ctx, "Int");
      if (!first) return undefined;
      if (args.length === 1) {
        return {
          kind: "scalar",
          term: { kind: "Neg", arg: first.term, span },
          sort: { kind: "Int" },
        };
      }
      let acc: SymbolicTerm = first.term;
      for (let i = 1; i < args.length; i++) {
        const next = requireScalar(translateExpr(args[i]!, env, state), "-", state.ctx, "Int");
        if (!next) return undefined;
        acc = { kind: "Sub", left: acc, right: next.term, span };
      }
      return { kind: "scalar", term: acc, sort: { kind: "Int" } };
    }

    if (op === "abs") {
      if (args.length !== 1) {
        state.ctx.diagnostics.push(
          makeDiag("symbolic/unsupported-op", "(abs x) expects exactly 1 argument.", span),
        );
        return undefined;
      }
      const a = requireScalar(translateExpr(args[0]!, env, state), "abs", state.ctx, "Int");
      if (!a) return undefined;
      return {
        kind: "scalar",
        term: { kind: "Abs", arg: a.term, span },
        sort: { kind: "Int" },
      };
    }

    if (op === "min" || op === "max") {
      if (args.length === 0) {
        state.ctx.diagnostics.push(
          makeDiag("symbolic/unsupported-op", `(${op} ...) expects at least 1 argument.`, span),
        );
        return undefined;
      }
      const terms: SymbolicTerm[] = [];
      for (const arg of args) {
        const a = requireScalar(translateExpr(arg, env, state), op, state.ctx, "Int");
        if (!a) return undefined;
        terms.push(a.term);
      }
      if (terms.length === 1) {
        return { kind: "scalar", term: terms[0]!, sort: { kind: "Int" } };
      }
      return {
        kind: "scalar",
        term: { kind: op === "min" ? "Min" : "Max", args: terms, span },
        sort: { kind: "Int" },
      };
    }

    // Ordering comparisons: <, <=, >, >=
    if (op === "<" || op === "<=" || op === ">" || op === ">=") {
      if (args.length < 2) {
        state.ctx.diagnostics.push(
          makeDiag("symbolic/unsupported-op", `(${op} a b) expects at least 2 arguments.`, span),
        );
        return undefined;
      }
      const terms: SymbolicTerm[] = [];
      for (const arg of args) {
        const a = requireScalar(translateExpr(arg, env, state), op, state.ctx, "Int");
        if (!a) return undefined;
        terms.push(a.term);
      }
      const kindMap = { "<": "Lt", "<=": "Lte", ">": "Gt", ">=": "Gte" } as const;
      const cmpKind = kindMap[op];
      const comparisons: SymbolicTerm[] = [];
      for (let i = 0; i < terms.length - 1; i++) {
        comparisons.push({
          kind: cmpKind,
          left: terms[i]!,
          right: terms[i + 1]!,
          span,
        });
      }
      return {
        kind: "scalar",
        term:
          comparisons.length === 1
            ? comparisons[0]!
            : { kind: "And", args: comparisons, span },
        sort: { kind: "Bool" },
      };
    }

    // Control flow: if
    if (op === "if") {
      if (args.length !== 3) {
        state.ctx.diagnostics.push(
          makeDiag("symbolic/unsupported-op", "(if cond then else) expects exactly 3 arguments.", span),
        );
        return undefined;
      }
      const condVal = requireScalar(translateExpr(args[0]!, env, state), "if", state.ctx, "Bool");
      const thenVal = translateExpr(args[1]!, env, state, expectedEnumName);
      const elseHint =
        expectedEnumName ??
        (thenVal?.kind === "scalar" && thenVal.sort.kind === "Enum"
          ? thenVal.sort.name
          : undefined);
      const elseVal = translateExpr(args[2]!, env, state, elseHint);
      if (!condVal || !thenVal || !elseVal) return undefined;
      return buildConditionalVal(condVal.term, thenVal, elseVal, span, state.ctx);
    }

    // Control flow: cond
    if (op === "cond") {
      if (args.length < 2 || args.length % 2 !== 0) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-op",
            "(cond test1 expr1 ... :else default) expects an even number of clause forms.",
            span,
          ),
        );
        return undefined;
      }
      const pairs: [SExpr, SExpr][] = [];
      for (let i = 0; i < args.length; i += 2) {
        pairs.push([args[i]!, args[i + 1]!]);
      }
      const last = pairs[pairs.length - 1]!;
      const isDefault =
        (last[0]._tag === "Sym" && (last[0].name === ":else" || last[0].name === "else")) ||
        (last[0]._tag === "Bool" && last[0].value === true);
      if (!isDefault) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-op",
            "(cond ...) in symbolic obligations must end with an :else (or true) default branch.",
            span,
          ),
        );
        return undefined;
      }
      let acc = translateExpr(last[1], env, state, expectedEnumName);
      if (!acc) return undefined;
      const branchHint =
        expectedEnumName ??
        (acc.kind === "scalar" && acc.sort.kind === "Enum" ? acc.sort.name : undefined);
      for (let i = pairs.length - 2; i >= 0; i--) {
        const [testExpr, bodyExpr] = pairs[i]!;
        const condVal = requireScalar(translateExpr(testExpr, env, state), "cond", state.ctx, "Bool");
        const thenVal = translateExpr(bodyExpr, env, state, branchHint);
        if (!condVal || !thenVal) return undefined;
        const merged = buildConditionalVal(condVal.term, thenVal, acc, span, state.ctx);
        if (!merged) return undefined;
        acc = merged;
      }
      return acc;
    }

    // Local bindings: let (with alpha-renaming and {:keys [...]} destructuring)
    if (op === "let") {
      if (args.length < 2 || args[0]?._tag !== "Vector") {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            "(let [bindings...] body) expects a binding vector and body expression.",
            span,
          ),
        );
        return undefined;
      }
      const bindingVec = args[0] as Vector;
      if (bindingVec.items.length % 2 !== 0) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            "(let [...]) binding vector must contain an even number of forms.",
            spanFromLoc(bindingVec.loc, state.ctx.sourceId),
          ),
        );
        return undefined;
      }

      const localEnv = new Map(env);
      const scalarLetBindings: { readonly name: string; readonly value: SymbolicTerm; readonly span: Span }[] = [];

      for (let i = 0; i < bindingVec.items.length; i += 2) {
        const pat = bindingVec.items[i]!;
        const rhs = bindingVec.items[i + 1]!;
        const val = translateExpr(rhs, localEnv, state);
        if (!val) return undefined;

        if (pat._tag === "Sym" && pat.name !== "_" && !pat.name.startsWith(":") && val.kind === "scalar") {
          const fresh = freshLocal(state, pat.name);
          const patSpan = spanFromLoc(pat.loc, state.ctx.sourceId);
          scalarLetBindings.push({ name: fresh, value: val.term, span: patSpan });
          localEnv.set(pat.name, {
            kind: "scalar",
            term: { kind: "Var", name: fresh, sort: val.sort, span: patSpan },
            sort: val.sort,
          });
        } else {
          if (!bindPattern(pat, val, localEnv, state)) return undefined;
        }
      }

      const bodyExpr = args[args.length - 1]!;
      const bodyVal = translateExpr(bodyExpr, localEnv, state, expectedEnumName);
      if (!bodyVal) return undefined;

      if (scalarLetBindings.length === 0) return bodyVal;

      const wrapTerm = (term: SymbolicTerm): SymbolicTerm => ({
        kind: "Let",
        bindings: scalarLetBindings,
        body: term,
        span,
      });

      const wrapVal = (v: SymVal): SymVal => {
        if (v.kind === "scalar") {
          return { kind: "scalar", term: wrapTerm(v.term), sort: v.sort };
        }
        const wrappedFields: Record<string, SymVal> = {};
        for (const [k, fv] of Object.entries(v.fields)) {
          wrappedFields[k] = wrapVal(fv);
        }
        return { kind: "record", fields: wrappedFields, sort: v.sort, span };
      };

      return wrapVal(bodyVal);
    }

    // Pattern matching: (match scrutinee pat1 body1 pat2 body2 ...)
    if (op === "match") {
      if (args.length < 3 || (args.length - 1) % 2 !== 0) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/unsupported-op",
            "(match scrutinee pat1 body1 ...) expects a scrutinee and pattern-body pairs.",
            span,
          ),
        );
        return undefined;
      }
      const scrutineeVal = requireScalar(
        translateExpr(args[0]!, env, state),
        "match",
        state.ctx,
      );
      if (!scrutineeVal) return undefined;

      const scrutineeEnumName =
        scrutineeVal.sort.kind === "Enum" ? scrutineeVal.sort.name : undefined;

      const arms: [SExpr, SExpr][] = [];
      for (let i = 1; i < args.length; i += 2) {
        arms.push([args[i]!, args[i + 1]!]);
      }

      // Build nested If chain from bottom up.
      // Check if last arm is wildcard/catch-all or if arms exhaust a finite enum/Bool.
      const lastPat = arms[arms.length - 1]![0];
      const isWildcardPat = (p: SExpr): boolean =>
        p._tag === "Sym" && p.name === "_";

      const isVarBinderPat = (p: SExpr): boolean => {
        if (p._tag !== "Sym") return false;
        if (p.name === "_" || p.name === "true" || p.name === "false" || p.name.startsWith(":")) {
          return false;
        }
        if (scrutineeEnumName) {
          const decl = state.enums.byName.get(scrutineeEnumName);
          if (decl && decl.representation === "tagged") {
            const plain = p.name.includes(".") ? p.name.split(".")[1]! : p.name;
            if (decl.variants.includes(plain)) return false;
          }
        }
        return true;
      };

      let acc: SymVal | undefined;
      let startIdx = arms.length - 1;

      if (isWildcardPat(lastPat)) {
        acc = translateExpr(arms[startIdx]![1], env, state, expectedEnumName);
        if (!acc) return undefined;
        startIdx -= 1;
      } else if (isVarBinderPat(lastPat)) {
        const armEnv = new Map(env);
        armEnv.set((lastPat as SExpr & { _tag: "Sym" }).name, scrutineeVal);
        acc = translateExpr(arms[startIdx]![1], armEnv, state, expectedEnumName);
        if (!acc) return undefined;
        startIdx -= 1;
      } else {
        // Use the last arm's body as the fallback when finite domain is covered.
        acc = translateExpr(arms[startIdx]![1], env, state, expectedEnumName);
        if (!acc) return undefined;
        startIdx -= 1;
      }

      const branchHint =
        expectedEnumName ??
        (acc.kind === "scalar" && acc.sort.kind === "Enum" ? acc.sort.name : undefined);

      for (let i = startIdx; i >= 0; i--) {
        const [pat, body] = arms[i]!;
        const patSpan = spanFromLoc(pat.loc, state.ctx.sourceId);

        if (isWildcardPat(pat)) {
          acc = translateExpr(body, env, state, branchHint);
          if (!acc) return undefined;
          continue;
        }
        if (isVarBinderPat(pat)) {
          const armEnv = new Map(env);
          armEnv.set((pat as SExpr & { _tag: "Sym" }).name, scrutineeVal);
          acc = translateExpr(body, armEnv, state, branchHint);
          if (!acc) return undefined;
          continue;
        }

        const patVal = requireScalar(
          translateExpr(pat, env, state, scrutineeEnumName),
          "match pattern",
          state.ctx,
        );
        if (!patVal || !sameScalarSort(scrutineeVal.sort, patVal.sort, patSpan, state.ctx)) return undefined;

        const armBody = translateExpr(body, env, state, branchHint);
        if (!armBody) return undefined;

        const condTerm: SymbolicTerm = {
          kind: "Eq",
          left: scrutineeVal.term,
          right: patVal.term,
          span: patSpan,
        };
        acc = buildConditionalVal(condTerm, armBody, acc, span, state.ctx);
        if (!acc) return undefined;
      }

      return acc;
    }

    // Pure top-level `define` function call (acyclic inlining with alpha-renaming)
    const def = state.ctx.defines.get(op);
    if (def) {
      if (def.effectful) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/effectful-call",
            `Function '${op}' is effectful and cannot be called in a pure symbolic obligation.`,
            span,
          ),
        );
        return undefined;
      }
      if (state.callStack.has(def.name)) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/recursive-call",
            `Recursive call to '${def.name}' is not supported in symbolic obligations.`,
            span,
          ),
        );
        return undefined;
      }
      if (def.params.length !== args.length) {
        state.ctx.diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            `Function '${op}' expects ${def.params.length} argument(s), got ${args.length}.`,
            span,
          ),
        );
        return undefined;
      }

      const fnEnv = new Map<string, SymVal>();
      const scalarBindings: { readonly name: string; readonly value: SymbolicTerm; readonly span: Span }[] = [];

      for (let i = 0; i < def.params.length; i++) {
        const paramPat = def.params[i]!;
        const argVal = translateExpr(args[i]!, env, state);
        if (!argVal) return undefined;

        if (
          paramPat._tag === "Sym" &&
          paramPat.name !== "_" &&
          !paramPat.name.startsWith(":") &&
          argVal.kind === "scalar"
        ) {
          const fresh = freshLocal(state, paramPat.name);
          const paramSpan = spanFromLoc(paramPat.loc, state.ctx.sourceId);
          scalarBindings.push({ name: fresh, value: argVal.term, span: paramSpan });
          fnEnv.set(paramPat.name, {
            kind: "scalar",
            term: { kind: "Var", name: fresh, sort: argVal.sort, span: paramSpan },
            sort: argVal.sort,
          });
        } else {
          if (!bindPattern(paramPat, argVal, fnEnv, state)) return undefined;
        }
      }

      state.callStack.add(def.name);
      const inlined = translateExpr(def.body, fnEnv, state, expectedEnumName);
      state.callStack.delete(def.name);
      if (!inlined) return undefined;

      if (scalarBindings.length === 0) return inlined;

      const wrapVal = (v: SymVal): SymVal => {
        if (v.kind === "scalar") {
          return {
            kind: "scalar",
            term: { kind: "Let", bindings: scalarBindings, body: v.term, span },
            sort: v.sort,
          };
        }
        const wrappedFields: Record<string, SymVal> = {};
        for (const [k, fv] of Object.entries(v.fields)) {
          wrappedFields[k] = wrapVal(fv);
        }
        return { kind: "record", fields: wrappedFields, sort: v.sort, span };
      };
      return wrapVal(inlined);
    }

    // Known unsupported builtin vs unknown function
    if (UNSUPPORTED_BUILTIN_OPS.has(op)) {
      state.ctx.diagnostics.push(
        makeDiag(
          "symbolic/unsupported-op",
          `Operation '${op}' is outside the decidable symbolic fragment.`,
          span,
        ),
      );
      return undefined;
    }

    state.ctx.diagnostics.push(
      makeDiag(
        "symbolic/unknown-function",
        `Unknown function '${op}' in symbolic obligation.`,
        span,
      ),
    );
    return undefined;
  }

  state.ctx.diagnostics.push(
    makeDiag(
      "symbolic/unsupported-op",
      `Unsupported expression kind '${expr._tag}' in symbolic obligation.`,
      span,
    ),
  );
  return undefined;
}

// ---------------------------------------------------------------------------
// Obligation Extraction & Elaboration
// ---------------------------------------------------------------------------

interface ParsedObligationSlots {
  readonly kind: "prove" | "solve";
  readonly name: string;
  readonly description?: string | undefined;
  readonly vars?: SExpr | undefined;
  readonly when?: SExpr | undefined;
  readonly holds?: SExpr | undefined;
  readonly where?: SExpr | undefined;
  readonly span: Span;
}

function parseObligationForm(
  form: List,
  sourceId: string,
  diagnostics: Diagnostic[],
): ParsedObligationSlots | undefined {
  const span = spanFromLoc(form.loc, sourceId);
  const head = form.items[0];
  if (!head || head._tag !== "Sym" || (head.name !== "prove" && head.name !== "solve")) {
    return undefined;
  }
  const kind = head.name;
  const nameExpr = form.items[1];
  if (!nameExpr || nameExpr._tag !== "Sym") {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `(${kind} ...) requires a symbol name as its first argument.`,
        span,
      ),
    );
    return undefined;
  }

  let description: string | undefined;
  let vars: SExpr | undefined;
  let when: SExpr | undefined;
  let holds: SExpr | undefined;
  let where: SExpr | undefined;

  const rest = form.items.slice(2);
  if (rest.length % 2 !== 0) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `(${kind} ${nameExpr.name} ...) keyword options must be key-value pairs.`,
        span,
      ),
    );
    return undefined;
  }

  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]!;
    const val = rest[i + 1]!;
    if (!isKeywordSym(key)) {
      diagnostics.push(
        makeDiag(
          "symbolic/invalid-binding",
          `Expected keyword option in (${kind} ${nameExpr.name} ...).`,
          spanFromLoc(key.loc, sourceId),
        ),
      );
      return undefined;
    }
    switch (key.name) {
      case ":description":
        if (val._tag === "Str") description = val.value;
        break;
      case ":vars":
        vars = val;
        break;
      case ":when":
        when = val;
        break;
      case ":holds":
        holds = val;
        break;
      case ":where":
        where = val;
        break;
      default:
        diagnostics.push(
          makeDiag(
            "symbolic/invalid-binding",
            `Unknown option '${key.name}' in (${kind} ${nameExpr.name} ...).`,
            spanFromLoc(key.loc, sourceId),
          ),
        );
        return undefined;
    }
  }

  if (!vars) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `(${kind} ${nameExpr.name} ...) requires a :vars map.`,
        span,
      ),
    );
    return undefined;
  }
  if (kind === "prove" && !holds) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `(prove ${nameExpr.name} ...) requires a :holds clause.`,
        span,
      ),
    );
    return undefined;
  }
  if (kind === "solve" && !where) {
    diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `(solve ${nameExpr.name} ...) requires a :where clause.`,
        span,
      ),
    );
    return undefined;
  }

  return {
    kind,
    name: nameExpr.name,
    description,
    vars,
    when,
    holds,
    where,
    span,
  };
}

function elaborateObligation(
  slots: ParsedObligationSlots,
  ctx: ModuleContext,
): SymbolicObligation | undefined {
  const varsExpr = slots.vars!;
  if (varsExpr._tag !== "Map") {
    ctx.diagnostics.push(
      makeDiag(
        "symbolic/invalid-binding",
        `:vars in (${slots.kind} ${slots.name} ...) must be a closed map {:var Type ...}.`,
        spanFromLoc(varsExpr.loc, ctx.sourceId),
      ),
    );
    return undefined;
  }

  const vars: SymbolicVarBinding[] = [];
  const seenVars = new Set<string>();
  const enums = createEnumRegistry();

  // Pre-register any nullary Tagged enums or keyword Union aliases from module
  // so literals appearing inside clauses always resolve even if not directly in :vars.
  for (const [adtName, adt] of ctx.hmAdts) {
    const allNullary =
      adt.typeParams.length === 0 &&
      adt.constructors.size > 0 &&
      [...adt.constructors.entries()].every(
        ([ctor, arity]) => arity === 0 && adt.variantPayloads?.get(ctor) === undefined,
      );
    if (allNullary) {
      registerEnumSort(
        {
          kind: "Enum",
          name: adtName,
          variants: [...adt.constructors.keys()],
          representation: "tagged",
        },
        enums,
      );
    }
  }

  for (const [k, v] of (varsExpr as SMap).pairs) {
    if (!isKeywordSym(k)) {
      ctx.diagnostics.push(
        makeDiag(
          "symbolic/invalid-binding",
          ":vars keys must be keywords (e.g. {:emp Employee}).",
          spanFromLoc(k.loc, ctx.sourceId),
        ),
      );
      return undefined;
    }
    const varName = stripKeyword(k.name);
    if (varName.length === 0 || seenVars.has(varName)) {
      ctx.diagnostics.push(
        makeDiag(
          "symbolic/invalid-binding",
          `Invalid or duplicate :vars binding '${k.name}'.`,
          spanFromLoc(k.loc, ctx.sourceId),
        ),
      );
      return undefined;
    }
    seenVars.add(varName);

    const sort = resolveSortFromSExpr(v, ctx, varName);
    if (!sort) return undefined;
    registerSortEnums(sort, enums);
    vars.push({
      name: varName,
      sort,
      span: spanFromLoc(k.loc, ctx.sourceId),
    });
  }

  const flattenedVars: FlattenedVar[] = [];
  const usedSmtVarNames = new Set<string>(enums.usedSmtSymbols);
  const env = new Map<string, SymVal>();

  for (const binding of vars) {
    const val = flattenVarBinding(
      binding.name,
      [],
      binding.sort,
      binding.span,
      flattenedVars,
      usedSmtVarNames,
    );
    env.set(binding.name, val);
  }

  const state: TranslatorState = {
    ctx,
    enums,
    callStack: new Set(),
    usedNames: usedSmtVarNames,
    freshCounter: 0,
  };

  let whenTerm: SymbolicTerm | undefined;
  let holdsTerm: SymbolicTerm | undefined;
  let whereTerm: SymbolicTerm | undefined;

  if (slots.kind === "prove") {
    if (slots.when) {
      const w = requireScalar(
        translateExpr(slots.when, env, state),
        ":when",
        ctx,
        "Bool",
      );
      if (!w) return undefined;
      whenTerm = w.term;
    }
    const h = requireScalar(
      translateExpr(slots.holds!, env, state),
      ":holds",
      ctx,
      "Bool",
    );
    if (!h) return undefined;
    holdsTerm = h.term;
  } else {
    const w = requireScalar(
      translateExpr(slots.where!, env, state),
      ":where",
      ctx,
      "Bool",
    );
    if (!w) return undefined;
    whereTerm = w.term;
  }

  // Only include enums actually referenced in flattenedVars or terms.
  const usedEnumNames = new Set<string>();
  for (const fv of flattenedVars) {
    if (fv.sort.kind === "Enum") usedEnumNames.add(fv.sort.name);
  }
  const collectTermEnums = (term: SymbolicTerm | undefined): void => {
    if (!term) return;
    switch (term.kind) {
      case "EnumLit":
        usedEnumNames.add(term.enumName);
        break;
      case "Var":
        if (term.sort.kind === "Enum") usedEnumNames.add(term.sort.name);
        break;
      case "Not":
      case "Neg":
      case "Abs":
        collectTermEnums(term.arg);
        break;
      case "And":
      case "Or":
      case "Add":
      case "Mul":
      case "Min":
      case "Max":
        for (const a of term.args) collectTermEnums(a);
        break;
      case "Implies":
        collectTermEnums(term.premise);
        collectTermEnums(term.conclusion);
        break;
      case "Eq":
      case "Neq":
      case "Sub":
      case "Lt":
      case "Lte":
      case "Gt":
      case "Gte":
        collectTermEnums(term.left);
        collectTermEnums(term.right);
        break;
      case "If":
        collectTermEnums(term.cond);
        collectTermEnums(term.thenBranch);
        collectTermEnums(term.elseBranch);
        break;
      case "Let":
        for (const b of term.bindings) collectTermEnums(b.value);
        collectTermEnums(term.body);
        break;
      case "RecordLit":
        for (const v of Object.values(term.fields)) collectTermEnums(v);
        break;
      case "FieldGet":
        collectTermEnums(term.target);
        break;
      case "RecordAssoc":
        collectTermEnums(term.target);
        collectTermEnums(term.value);
        break;
      default:
        break;
    }
  };
  collectTermEnums(whenTerm);
  collectTermEnums(holdsTerm);
  collectTermEnums(whereTerm);

  const enumDecls = [...enums.byName.values()]
    .filter((d) => usedEnumNames.has(d.name))
    .sort((a, b) => a.smtName.localeCompare(b.smtName));

  return {
    kind: slots.kind,
    name: slots.name,
    ...(slots.description !== undefined ? { description: slots.description } : {}),
    vars,
    flattenedVars,
    enums: enumDecls,
    ...(whenTerm !== undefined ? { when: whenTerm } : {}),
    ...(holdsTerm !== undefined ? { holds: holdsTerm } : {}),
    ...(whereTerm !== undefined ? { where: whereTerm } : {}),
    ...(slots.when !== undefined ? { rawWhen: slots.when } : {}),
    ...(slots.holds !== undefined ? { rawHolds: slots.holds } : {}),
    ...(slots.where !== undefined ? { rawWhere: slots.where } : {}),
    span: slots.span,
  };
}

// ---------------------------------------------------------------------------
// Entry Point
// ---------------------------------------------------------------------------

/**
 * Parse, HM-analyze, and elaborate all `(prove ...)` and `(solve ...)`
 * obligations in a Forma source module.
 */
export function elaborateSymbolicProgram(
  source: string,
  options: ElaborateSymbolicOptions = {},
): ElaboratedSymbolicProgram {
  const sourceId = options.sourceId ?? "symbolic.lisp";
  const diagnostics: Diagnostic[] = [];

  let exprs: readonly SExpr[];
  try {
    const parsed = parse(source);
    for (const error of parsed.errors) {
      diagnostics.push({
        code: "read/syntax", phase: "parse", severity: "error", message: error.message,
        span: { sourceId, startOffset: error.loc?.start ?? 0, endOffset: error.loc?.end ?? 0 },
      });
    }
    exprs = toSExprMany(parsed.redTree, sourceId);
  } catch (error) {
    diagnostics.push({
      code: "ParseError",
      phase: "parse",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      span: { sourceId, startOffset: 0, endOffset: Math.min(1, source.length) },
    });
    return {
      ok: false,
      sourceId,
      obligations: [],
      moduleExprs: [],
      diagnostics: diagnostics.map(
        diagnosticLocator((id) => (id === sourceId ? source : undefined)),
      ),
    };
  }

  // Validate obligation forms against the bootstrapped descriptor prelude if requested.
  const prelude = options.prelude ?? bootstrapSymbolicPrelude();
  const { moduleCtx, obligationForms, moduleExprs } = analyzeModule(
    exprs,
    source,
    sourceId,
    diagnostics,
  );

  // Run descriptor elaboration on obligation forms to validate form structure.
  if (obligationForms.length > 0) {
    try {
      elaborateProgram(source, { prelude, sourceId });
    } catch {
      // Structural validation errors are also reported below with exact symbolic/* codes.
    }
  }

  const obligations: SymbolicObligation[] = [];
  for (const form of obligationForms) {
    const slots = parseObligationForm(form, sourceId, diagnostics);
    if (!slots) continue;
    const obligation = elaborateObligation(slots, moduleCtx);
    if (obligation) {
      obligations.push(obligation);
    }
  }

  const located = diagnostics.map(
    diagnosticLocator((id) => (id === sourceId ? source : undefined)),
  );

  return {
    ok: located.length === 0,
    sourceId,
    obligations,
    moduleExprs,
    diagnostics: located,
  };
}
