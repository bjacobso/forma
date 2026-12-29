/**
 * RFC 0022 Stage 1 / RFC 0038 Stage 2: Elaboration bridge from Forma HM
 * `CoreExpr[]` + `NodeTypeMap` to a self-contained, fail-closed `KernelModule`.
 *
 * Lives under `packages/core/src/type/` so the trusted kernel checker under
 * `packages/core/src/kernel/` depends on zero inference-engine internals.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { SExpr } from "../reader/types.js";
import type { CoreExpr, TypeExpr } from "./core-expr.js";
import type {
  BindingConstraintInfo,
  ConstraintEvidence,
  EvidenceMap,
  NodeTypeMap,
} from "./context.js";
import { extractOperationalEffect, hasSetVariable, isSetVariableName } from "./effect-sets.js";
import { isSkolemName, skolemDisplayName } from "./gadt.js";
import { extractLayer } from "./infer-effect.js";
import { isDeclarativeSlotFormNode } from "./lower-core.js";
import { applyType, type Subst } from "./substitution.js";
import { zonkEvidenceMap } from "./typeclass.js";
import type { Type } from "./types.js";
import { flattenRow } from "./types.js";
import { KERNEL_BUILTINS, KERNEL_BUILTIN_TYPE_DECLS } from "../kernel/builtins.js";
import {
  collectFreeKernelVars,
  findUnsupportedKernelType,
  kernelTypesEqual,
  matchGadtReturn,
  substituteKernelType,
} from "../kernel/core-check.js";
import {
  KERNEL_PROFILE,
  KApp,
  KBool,
  KCon,
  KEffect,
  KFloat,
  KForall,
  KFun,
  KInt,
  KKeyword,
  KList,
  KLiteral,
  KRecord,
  KSkolem,
  KString,
  KUnion,
  KUnit,
  KUnsupported,
  KVar,
  KVariant,
  type KernelCtorDecl,
  type KernelDecl,
  type KernelDoStep,
  type KernelLayerDecl,
  type KernelLayerMethod,
  type KernelModule,
  type KernelParam,
  type KernelServiceDecl,
  type KernelSpan,
  type KernelTerm,
  type KernelType,
  type KernelTypeDecl,
  type KernelValueDecl,
} from "../kernel/types.js";

// ---------------------------------------------------------------------------
// Public Input / Option Types
// ---------------------------------------------------------------------------

export interface ElaborateInferInput {
  readonly nodeTypes: NodeTypeMap;
  /**
   * Optional untrusted typeclass resolution evidence recorded alongside
   * `nodeTypes` by HM inference (used to elaborate classes, instances, and
   * constrained definitions into explicit kernel dictionary passing).
   */
  readonly evidence?: EvidenceMap | undefined;
  /**
   * Optional final HM substitution (for example `checkLoweredProgram().subst`).
   * Callers going through `Type.inferSource` or `checkLoweredProgram` already
   * receive zonked `nodeTypes`; when a raw `inferProgramAll` map is passed
   * together with `subst`, every entry is zonked with `applyType(subst, t)`.
   */
  readonly subst?: Subst | undefined;
  readonly type?: Type | undefined;
  readonly types?: readonly Type[] | undefined;
}

export interface ElaborateOptions {
  readonly moduleName?: string | undefined;
  readonly profile?: string | undefined;
  /** Default sourceId stamped onto elaborated spans that lack one. */
  readonly defaultSourceId?: string | undefined;
  /** Per-top-level-CoreExpr sourceId map (keyed by CoreExpr.id) for multi-module graphs. */
  readonly nodeSourceIds?: ReadonlyMap<string, string> | undefined;
}

// ---------------------------------------------------------------------------
// Literal Type Name Parsing
// ---------------------------------------------------------------------------

function parseKernelLiteralCon(name: string): KernelType | undefined {
  if (name === "true" || name === "false") {
    return KLiteral("bool", name === "true");
  }
  if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(name);
      if (typeof parsed === "string") return KLiteral("string", parsed);
    } catch {
      return undefined;
    }
  }
  if (/^-?\d+$/.test(name)) {
    const n = Number(name);
    if (Number.isSafeInteger(n)) return KLiteral("int", n);
  }
  if (name.startsWith(":") && name.length >= 2) {
    return KLiteral("keyword", name);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// HM Type / TypeExpr -> KernelType Translation (Fail-Closed)
// ---------------------------------------------------------------------------

/** Convert an HM `Type` (post-inference) into a self-contained `KernelType`. */
export function hmTypeToKernelType(t: Type): KernelType {
  if (t.nullaryResult) {
    return KFun([], hmTypeToKernelType(t.nullaryResult));
  }
  switch (t._tag) {
    case "TVar":
      return KVar(t.id);
    case "TCon": {
      if (isSkolemName(t.name)) return KSkolem(t.name, skolemDisplayName(t.name));
      switch (t.name) {
        case "Int":
          return KInt;
        case "Float":
        case "Num":
          return KFloat;
        case "String":
        case "Str":
          return KString;
        case "Keyword":
          return KKeyword;
        case "Bool":
          return KBool;
        case "Unit":
        case "Nil":
          return KUnit;
        default: {
          const lit = parseKernelLiteralCon(t.name);
          return lit ?? KCon(t.name);
        }
      }
    }
    case "TApp": {
      const opEff = extractOperationalEffect(t);
      if (opEff) {
        if (hasSetVariable(opEff.errors) || hasSetVariable(opEff.requirements)) {
          return KUnsupported(
            "effect-set-variable",
            "Effect signature set variables are not supported in the closed kernel IR.",
          );
        }
        return KEffect(
          hmTypeToKernelType(opEff.success),
          [...opEff.errors.keys()],
          [...opEff.requirements.keys()],
        );
      }
      if (t.con._tag !== "TCon") {
        return KUnsupported(
          "TApp(non-con)",
          "Higher-kinded type constructor variables are not supported in the kernel IR.",
        );
      }
      const conName = t.con.name;
      if (conName === "List" && t.args.length === 1) {
        return KList(hmTypeToKernelType(t.args[0]!));
      }
      if (conName === "Optional" && t.args.length === 1) {
        return KApp("Option", [hmTypeToKernelType(t.args[0]!)]);
      }
      if (conName === "Union") {
        return KUnion(t.args.map(hmTypeToKernelType));
      }
      return KApp(conName, t.args.map(hmTypeToKernelType));
    }
    case "TRow": {
      const { fields, tail } = flattenRow(t.row);
      if (tail._tag !== "REmpty") {
        return KUnsupported(
          "open-record",
          "Open record row polymorphism is not supported in the closed kernel IR.",
        );
      }
      return KRecord(
        [...fields.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([label, ft]) => ({
            label: label.startsWith(":") ? label.slice(1) : label,
            type: hmTypeToKernelType(ft),
          })),
      );
    }
    case "TFun": {
      const params: KernelType[] = [];
      let cur: Type = t;
      const limit = t.arity ?? 32;
      let count = 0;
      while (cur._tag === "TFun" && count < limit) {
        if (cur.effect !== undefined && cur.effect._tag === "EExtend") {
          return KUnsupported(
            "TFun(effect-row)",
            "Latent algebraic effect rows on function types are not supported in the kernel IR.",
          );
        }
        params.push(hmTypeToKernelType(cur.arg));
        if (cur.rest !== undefined) {
          params.push(KList(hmTypeToKernelType(cur.rest)));
          cur = cur.res;
          break;
        }
        cur = cur.res;
        count++;
        if (t.arity === undefined && cur._tag === "TFun" && cur.arity !== undefined) break;
      }
      return KFun(params, hmTypeToKernelType(cur));
    }
    case "TVariadic": {
      if (t.effect !== undefined && t.effect._tag === "EExtend") {
        return KUnsupported(
          "TVariadic(effect-row)",
          "Latent algebraic effect rows on variadic function types are not supported in the kernel IR.",
        );
      }
      return KFun([KList(hmTypeToKernelType(t.rest))], hmTypeToKernelType(t.res));
    }
    case "TVariant": {
      const { fields, tail } = flattenRow(t.row);
      const tailName = tail._tag === "RVar" ? tail.id : undefined;
      return KVariant(
        [...fields.entries()].map(([tag, ft]) => ({
          tag: tag.startsWith(":") ? tag.slice(1) : tag,
          payload: hmTypeToKernelType(ft),
        })),
        tailName,
      );
    }
    case "TMatch":
      return KUnsupported(
        "TMatch",
        "Type-level dependent match types are not supported in the kernel IR.",
      );
  }
}

/** Convert a parsed `TypeExpr` (from `CTypeDef` / `CDefService`) into a `KernelType`. */
function typeExprToKernelType(
  te: TypeExpr,
  tvarNames: ReadonlySet<string>,
): KernelType {
  switch (te._tag) {
    case "TESym": {
      if (tvarNames.has(te.name)) return KVar(te.name);
      switch (te.name) {
        case "Int":
          return KInt;
        case "Float":
        case "Num":
          return KFloat;
        case "String":
        case "Str":
          return KString;
        case "Keyword":
          return KKeyword;
        case "Bool":
          return KBool;
        case "Unit":
        case "Nil":
          return KUnit;
        default: {
          const lit = parseKernelLiteralCon(te.name);
          if (lit) return lit;
          return /^[a-z]/.test(te.name) ? KVar(te.name) : KCon(te.name);
        }
      }
    }
    case "TEFun":
      return KFun(
        te.params.map((p) => typeExprToKernelType(p, tvarNames)),
        typeExprToKernelType(te.ret, tvarNames),
      );
    case "TEApp": {
      if (te.con._tag !== "TESym") {
        return KUnsupported(
          "TEApp(non-symbol-con)",
          "Type applications with non-symbol constructors are not supported in the kernel IR.",
        );
      }
      const conName = te.con.name;
      if (conName === "Effect" && te.args.length === 3) {
        const success = typeExprToKernelType(te.args[0]!, tvarNames);
        const extractSet = (arg: TypeExpr): string[] | undefined => {
          if (arg._tag === "TESym") {
            if (arg.name === "Never" || arg.name === "Empty") return [];
            if (isSetVariableName(arg.name)) return undefined;
            return [arg.name];
          }
          if (arg._tag === "TEApp") {
            const out: string[] = [];
            for (const a of arg.args) {
              if (a._tag !== "TESym" || isSetVariableName(a.name)) return undefined;
              out.push(a.name);
            }
            return out;
          }
          return undefined;
        };
        const errs = extractSet(te.args[1]!);
        const reqs = extractSet(te.args[2]!);
        if (!errs || !reqs) {
          return KUnsupported(
            "effect-set-variable",
            "Effect signature set variables are not supported in the closed kernel IR.",
          );
        }
        return KEffect(success, errs, reqs);
      }
      if (conName === "List" && te.args.length === 1) {
        return KList(typeExprToKernelType(te.args[0]!, tvarNames));
      }
      if (conName === "Optional" && te.args.length === 1) {
        return KApp("Option", [typeExprToKernelType(te.args[0]!, tvarNames)]);
      }
      if (conName === "Union") {
        return KUnion(te.args.map((a) => typeExprToKernelType(a, tvarNames)));
      }
      return KApp(
        conName,
        te.args.map((a) => typeExprToKernelType(a, tvarNames)),
      );
    }
    case "TERow": {
      if (te.tail !== undefined) {
        return KUnsupported(
          "TERow(open)",
          "Open record row polymorphism is not supported in the closed kernel IR.",
        );
      }
      return KRecord(
        te.fields
          .map((f) => ({
            label: f.label.startsWith(":") ? f.label.slice(1) : f.label,
            type: typeExprToKernelType(f.type, tvarNames),
          }))
          .sort((a, b) => a.label.localeCompare(b.label)),
      );
    }
    case "TERowOp":
      return KUnsupported(
        "TERowOp",
        `Type-level row operation '${te.op}' is not supported directly in kernel declarations.`,
      );
    case "TEVariant":
      return KVariant(
        te.cases.map((c) => ({
          tag: c.tag.startsWith(":") ? c.tag.slice(1) : c.tag,
          payload: c.payload ? typeExprToKernelType(c.payload, tvarNames) : KUnit,
        })),
        te.tail,
      );
    case "TEMatch":
      return KUnsupported(
        "TEMatch",
        "Type-level dependent match expressions are not supported in the kernel IR.",
      );
  }
}

/**
 * Instantiate a `DefClass` method or superclass `TypeExpr` with explicit
 * `KernelType` arguments for the class's type parameters (`paramSubst`).
 *
 * When a higher-kinded class parameter (such as `f` in `Functor`) is applied
 * to type arguments (`(f a)`):
 * - If `f` is instantiated to a concrete `KCon` (e.g. `KCon("List")`), lowers
 *   directly to `KList(a)` or `KApp(con, args)`.
 * - If `f` remains an abstract `KVar` (higher-kinded polymorphic function),
 *   fails closed with `KUnsupported("TApp(non-con)")`.
 */
function instantiateClassTypeExpr(
  te: TypeExpr,
  paramSubst: ReadonlyMap<string, KernelType>,
  tvarNames: ReadonlySet<string>,
): KernelType {
  switch (te._tag) {
    case "TESym": {
      const bound = paramSubst.get(te.name);
      if (bound) return bound;
      return typeExprToKernelType(te, tvarNames);
    }
    case "TEFun":
      return KFun(
        te.params.map((p) => instantiateClassTypeExpr(p, paramSubst, tvarNames)),
        instantiateClassTypeExpr(te.ret, paramSubst, tvarNames),
      );
    case "TEApp": {
      if (te.con._tag === "TESym" && paramSubst.has(te.con.name)) {
        const subCon = paramSubst.get(te.con.name)!;
        const args = te.args.map((a) => instantiateClassTypeExpr(a, paramSubst, tvarNames));
        if (subCon._tag === "KCon") {
          if (subCon.name === "List" && args.length === 1) return KList(args[0]!);
          if (subCon.name === "Optional" && args.length === 1) return KApp("Option", [args[0]!]);
          if (subCon.name === "Union") return KUnion(args);
          return KApp(subCon.name, args);
        }
        return KUnsupported(
          "TApp(non-con)",
          "Higher-kinded type constructor variables are not supported in the kernel IR.",
        );
      }
      if (te.con._tag !== "TESym") {
        return KUnsupported(
          "TEApp(non-symbol-con)",
          "Type applications with non-symbol constructors are not supported in the kernel IR.",
        );
      }
      const conName = te.con.name;
      if (conName === "Effect" && te.args.length === 3) {
        return typeExprToKernelType(te, tvarNames);
      }
      const args = te.args.map((a) => instantiateClassTypeExpr(a, paramSubst, tvarNames));
      if (conName === "List" && args.length === 1) return KList(args[0]!);
      if (conName === "Optional" && args.length === 1) return KApp("Option", [args[0]!]);
      if (conName === "Union") return KUnion(args);
      return KApp(conName, args);
    }
    case "TERow": {
      if (te.tail !== undefined) {
        return KUnsupported(
          "TERow(open)",
          "Open record row polymorphism is not supported in the closed kernel IR.",
        );
      }
      return KRecord(
        te.fields
          .map((f) => ({
            label: f.label.startsWith(":") ? f.label.slice(1) : f.label,
            type: instantiateClassTypeExpr(f.type, paramSubst, tvarNames),
          }))
          .sort((a, b) => a.label.localeCompare(b.label)),
      );
    }
    case "TEVariant":
      return KVariant(
        te.cases.map((c) => ({
          tag: c.tag.startsWith(":") ? c.tag.slice(1) : c.tag,
          payload: c.payload ? instantiateClassTypeExpr(c.payload, paramSubst, tvarNames) : KUnit,
        })),
        te.tail,
      );
    case "TERowOp":
    case "TEMatch":
      return typeExprToKernelType(te, tvarNames);
  }
}

// ---------------------------------------------------------------------------
// Skolem Alignment, TypeArg Extraction, and $Numeric Dictionary Helpers
// ---------------------------------------------------------------------------

/** Replace rigid signature `KSkolem`s with their corresponding `Def` `KVar`s. */
function replaceSkolems(
  t: KernelType,
  skolemMap: ReadonlyMap<string, KernelType>,
): KernelType {
  if (skolemMap.size === 0) return t;
  switch (t._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KKeyword":
    case "KBool":
    case "KUnit":
    case "KVar":
    case "KCon":
    case "KLiteral":
    case "KUnsupported":
      return t;
    case "KSkolem":
      return skolemMap.get(t.id) ?? t;
    case "KApp":
      return KApp(t.con, t.args.map((a) => replaceSkolems(a, skolemMap)));
    case "KList":
      return KList(replaceSkolems(t.elem, skolemMap));
    case "KRecord":
      return KRecord(
        t.fields.map((f) => ({ label: f.label, type: replaceSkolems(f.type, skolemMap) })),
      );
    case "KVariant":
      return KVariant(
        t.cases.map((c) => ({ tag: c.tag, payload: replaceSkolems(c.payload, skolemMap) })),
        t.tail,
      );
    case "KFun":
      return KFun(
        t.params.map((p) => replaceSkolems(p, skolemMap)),
        replaceSkolems(t.ret, skolemMap),
      );
    case "KForall":
      return KForall(t.tvars, replaceSkolems(t.body, skolemMap));
    case "KEffect":
      return KEffect(replaceSkolems(t.success, skolemMap), t.errors, t.requirements);
    case "KUnion":
      return KUnion(t.members.map((m) => replaceSkolems(m, skolemMap)));
  }
}

/**
 * Match a signed `Def`'s generalized `KVar`s against the rigid `KSkolem`s
 * recorded on its body by `inferDef`, returning a renaming `skolemId -> KVar`.
 * Only maps skolems that align structurally with `declType` (never touches
 * existential skolems introduced inside GADT match arms).
 */
function buildSkolemToVarMap(
  declType: KernelType,
  bodyType: KernelType,
): Map<string, KernelType> {
  const map = new Map<string, KernelType>();
  let consistent = true;

  const visit = (d: KernelType, b: KernelType): void => {
    if (!consistent) return;
    if (d._tag === "KVar" && b._tag === "KSkolem") {
      const existing = map.get(b.id);
      if (existing) {
        if (!kernelTypesEqual(existing, d)) consistent = false;
      } else {
        map.set(b.id, d);
      }
      return;
    }
    if (d._tag !== b._tag) return;
    switch (d._tag) {
      case "KList":
        visit(d.elem, (b as Extract<KernelType, { _tag: "KList" }>).elem);
        return;
      case "KApp": {
        const ba = b as Extract<KernelType, { _tag: "KApp" }>;
        if (d.con === ba.con && d.args.length === ba.args.length) {
          for (let i = 0; i < d.args.length; i++) visit(d.args[i]!, ba.args[i]!);
        }
        return;
      }
      case "KRecord": {
        const br = b as Extract<KernelType, { _tag: "KRecord" }>;
        const bMap = new Map(br.fields.map((f) => [f.label, f.type]));
        for (const f of d.fields) {
          const bt = bMap.get(f.label);
          if (bt) visit(f.type, bt);
        }
        return;
      }
      case "KVariant": {
        const bv = b as Extract<KernelType, { _tag: "KVariant" }>;
        const bMap = new Map(bv.cases.map((c) => [c.tag, c.payload]));
        for (const c of d.cases) {
          const bt = bMap.get(c.tag);
          if (bt) visit(c.payload, bt);
        }
        return;
      }
      case "KFun": {
        const bf = b as Extract<KernelType, { _tag: "KFun" }>;
        if (d.params.length === bf.params.length) {
          for (let i = 0; i < d.params.length; i++) visit(d.params[i]!, bf.params[i]!);
          visit(d.ret, bf.ret);
        }
        return;
      }
      case "KEffect":
        visit(d.success, (b as Extract<KernelType, { _tag: "KEffect" }>).success);
        return;
      case "KUnion": {
        const bu = b as Extract<KernelType, { _tag: "KUnion" }>;
        if (d.members.length === bu.members.length) {
          for (let i = 0; i < d.members.length; i++) visit(d.members[i]!, bu.members[i]!);
        }
        return;
      }
      default:
        return;
    }
  };

  visit(declType, bodyType);
  return consistent ? map : new Map();
}

/** Extract explicit `typeArgs` for a `KForall` template from an instantiated concrete type. */
function extractTypeArgs(
  template: KernelType,
  tvars: readonly string[],
  concrete: KernelType,
): readonly KernelType[] | undefined {
  if (tvars.length === 0) return undefined;
  const matched = matchGadtReturn(concrete, template, new Set(tvars), new Map());
  if (!matched) return undefined;
  const args: KernelType[] = [];
  for (const v of tvars) {
    const hit = matched.ctorSubst.get(v);
    if (!hit) return undefined;
    args.push(hit);
  }
  return args;
}

interface NumericOpSpec {
  readonly label: string;
  readonly arity: number;
  readonly ret: (v: KernelType) => KernelType;
}

const NUMERIC_OPS: Readonly<Record<string, NumericOpSpec>> = {
  "+": { label: "add", arity: 2, ret: (v) => v },
  "-": { label: "sub", arity: 2, ret: (v) => v },
  "*": { label: "mul", arity: 2, ret: (v) => v },
  "/": { label: "div", arity: 2, ret: () => KFloat },
  min: { label: "min", arity: 2, ret: (v) => v },
  max: { label: "max", arity: 2, ret: (v) => v },
  pow: { label: "pow", arity: 2, ret: () => KFloat },
  abs: { label: "abs", arity: 1, ret: (v) => v },
  sqrt: { label: "sqrt", arity: 1, ret: () => KFloat },
  floor: { label: "floor", arity: 1, ret: () => KInt },
  ceil: { label: "ceil", arity: 1, ret: () => KInt },
  round: { label: "round", arity: 1, ret: () => KInt },
  "<": { label: "lt", arity: 2, ret: () => KBool },
  "<=": { label: "lte", arity: 2, ret: () => KBool },
  ">": { label: "gt", arity: 2, ret: () => KBool },
  ">=": { label: "gte", arity: 2, ret: () => KBool },
};

function numericDictFieldType(op: string, v: KernelType): { label: string; type: KernelType } {
  if (op === "fromInt") {
    return { label: "fromInt", type: KFun([KInt], v) };
  }
  const spec = NUMERIC_OPS[op]!;
  return {
    label: spec.label,
    type: KFun(Array.from({ length: spec.arity }, () => v), spec.ret(v)),
  };
}

function buildNumericDictType(v: KernelType, ops: readonly string[]): KernelType {
  return KRecord(
    ops
      .map((op) => numericDictFieldType(op, v))
      .sort((a, b) => a.label.localeCompare(b.label)),
  );
}

/** Peel HM `TFun` parameter types up to `arity` (preserves `Optional<T>` before kernel lowering). */
function peelHmFunParams(t: Type | undefined, arity: number): readonly (Type | undefined)[] {
  if (!t) return [];
  const params: (Type | undefined)[] = [];
  let cur: Type = t;
  while (cur._tag === "TFun" && params.length < arity) {
    params.push(cur.arg);
    if (cur.rest !== undefined) break;
    cur = cur.res;
  }
  return params;
}

function extractVariadicMeta(
  t: Type | undefined,
  skolemMap: ReadonlyMap<string, KernelType>,
): { readonly fixedCount: number; readonly restElemType: KernelType } | undefined {
  if (!t) return undefined;
  if (t._tag === "TVariadic") {
    return {
      fixedCount: 0,
      restElemType: replaceSkolems(hmTypeToKernelType(t.rest), skolemMap),
    };
  }
  let cur: Type = t;
  let fixedCount = 0;
  while (cur._tag === "TFun") {
    fixedCount++;
    if (cur.rest !== undefined) {
      return {
        fixedCount,
        restElemType: replaceSkolems(hmTypeToKernelType(cur.rest), skolemMap),
      };
    }
    cur = cur.res;
  }
  return undefined;
}

type DictParamSpec =
  | {
      readonly kind: "numeric";
      readonly tvar: string;
      readonly ops: readonly string[];
      readonly paramName: string;
      readonly paramType: KernelType;
    }
  | {
      readonly kind: "class";
      readonly ownerNodeId: string;
      readonly paramIndex: number;
      readonly className: string;
      readonly constraintArgs: readonly KernelType[];
      readonly paramName: string;
      readonly paramType: KernelType;
    };

interface PolyBindingInfo {
  readonly ownerNodeId?: string | undefined;
  readonly tvars: readonly string[];
  readonly body: KernelType;
  /** Unified dictionary parameters (`$Numeric` dictionaries followed by typeclass dictionaries). */
  readonly dictParams?: readonly DictParamSpec[] | undefined;
  /** True when the binding body is not a `Lam` and was wrapped in `Lam(dictParams, body)`. */
  readonly dictWrappedOnly?: boolean | undefined;
}

interface ActiveNumericDict {
  readonly paramName: string;
  readonly ops: ReadonlySet<string>;
}

interface ActiveDefContext {
  readonly name: string;
  readonly tvars: readonly string[];
  readonly dictParamNames: readonly string[];
}

interface ElabScope {
  readonly locals: ReadonlyMap<string, KernelType>;
  readonly localPoly: ReadonlyMap<string, PolyBindingInfo>;
  readonly skolemMap: ReadonlyMap<string, KernelType>;
  readonly numDicts: ReadonlyMap<string, ActiveNumericDict>;
  /** Maps `"${ownerNodeId}:${paramIndex}"` -> dictionary parameter variable name in scope. */
  readonly classDictParams: ReadonlyMap<string, string>;
  readonly variadicLocals: ReadonlyMap<string, number>;
  readonly currentDef?: ActiveDefContext | undefined;
}

function emptyElabScope(skolemMap: ReadonlyMap<string, KernelType> = new Map()): ElabScope {
  return {
    locals: new Map(),
    localPoly: new Map(),
    skolemMap,
    numDicts: new Map(),
    classDictParams: new Map(),
    variadicLocals: new Map(),
  };
}

interface ClassDeclMeta {
  readonly name: string;
  readonly typeParams: readonly string[];
  readonly supers: readonly { readonly className: string; readonly args: readonly TypeExpr[] }[];
  readonly methods: readonly { readonly name: string; readonly typeExpr: TypeExpr }[];
}

interface InstanceDeclMeta {
  readonly id: string;
  readonly dictName: string;
  readonly className: string;
  readonly instArgs: readonly KernelType[];
  /** Head type variables quantified on the instance dictionary declaration. */
  readonly tvars: readonly string[];
  /** Unspecialized method-local type variables (e.g. `a, b` on an uncalled `Functor List`). */
  readonly extraTvars: readonly string[];
  readonly contextDictParams: readonly Extract<DictParamSpec, { kind: "class" }>[];
  readonly methodTypes: ReadonlyMap<string, KernelType>;
  readonly dictRecordType: KernelType;
  readonly declType: KernelType;
}

// ---------------------------------------------------------------------------
// Elaboration Bridge: CoreExpr[] + InferResult -> KernelModule
// ---------------------------------------------------------------------------

/**
 * Elaborate a lowered Forma `CoreExpr[]` program together with its HM
 * `InferResult` (`nodeTypes` and optional final `subst`) into a self-contained,
 * fully annotated `KernelModule` ready for independent verification via
 * `checkKernelModule`.
 *
 * Fail-closed invariants:
 * - Never auto-synthesizes `externals` for names outside `KERNEL_BUILTINS`.
 * - Never erases unsupported literals, expressions, patterns, or types to `Unit`
 *   or wildcards; emits explicit `Unsupported` / `PUnsupported` / `KUnsupported`
 *   nodes so `checkKernelModule` rejects them with `kernel/unsupported-construct`.
 * - Never silently skips `DefClass`, `Instance`, `form`, or unmodeled `DefLayer`
 *   declarations; emits `KUnsupportedDecl` so they are rejected until modeled.
 */
export function elaborateToKernelModule(
  program: readonly CoreExpr[],
  inferResult: ElaborateInferInput,
  options?: ElaborateOptions,
): KernelModule {
  const subst = inferResult.subst;
  const hasSubst =
    subst !== undefined && (subst.tvars.size > 0 || subst.rvars.size > 0 || subst.evars.size > 0);
  const nodeTypes: NodeTypeMap = hasSubst
    ? new Map([...inferResult.nodeTypes].map(([id, t]) => [id, applyType(subst, t)]))
    : inferResult.nodeTypes;
  const evidence: EvidenceMap | undefined = inferResult.evidence
    ? hasSubst
      ? zonkEvidenceMap(subst, inferResult.evidence)
      : inferResult.evidence
    : undefined;

  const decls: KernelDecl[] = [];
  const errors: Record<string, KernelType> = {};
  const externals: Record<string, KernelType> = {};

  const ctorSet = new Map<string, KernelCtorDecl>();
  const serviceOps = new Map<string, { service: string; op: string }>();
  const serviceDeclMap = new Map<string, KernelServiceDecl>();
  const definedNames = new Set<string>();
  const polyDecls = new Map<string, PolyBindingInfo>();
  const variadicDefs = new Map<string, number>();
  const classDecls = new Map<string, ClassDeclMeta>();
  const classMethodOwner = new Map<string, { readonly className: string; readonly methodName: string }>();
  const instanceDecls = new Map<string, InstanceDeclMeta>();
  const instanceByExpr = new Map<string, InstanceDeclMeta>();

  let tempCounter = 0;
  let dictCounter = 0;
  const freshTemp = (prefix: string): string => `__${prefix}_${tempCounter++}`;

  // Pre-seed builtin ADTs (`Option`, `Result`) owned by the kernel.
  for (const builtinType of KERNEL_BUILTIN_TYPE_DECLS) {
    for (const ctor of builtinType.constructors) {
      ctorSet.set(ctor.name, ctor);
      if (!ctor.name.includes(".")) ctorSet.set(`${builtinType.name}.${ctor.name}`, ctor);
    }
  }

  const toKernelType = (t: Type, skolemMap: ReadonlyMap<string, KernelType> = new Map()): KernelType =>
    replaceSkolems(hmTypeToKernelType(t), skolemMap);

  const getNodeType = (
    id: string,
    skolemMap: ReadonlyMap<string, KernelType> = new Map(),
  ): KernelType => {
    const t = nodeTypes.get(id);
    return t
      ? toKernelType(t, skolemMap)
      : KUnsupported("missing-node-type", `No inferred type recorded for node '${id}'.`);
  };

  /**
   * Look up a `CoreExpr`'s type from `nodeTypes`, preferring concrete local
   * scope types over HM `Unknown` pollution (e.g. parameters passed to variadic
   * `str`), and falling back for primitive kernel literals.
   */
  const getExprType = (
    expr: CoreExpr,
    skolemMap: ReadonlyMap<string, KernelType> = new Map(),
    locals?: ReadonlyMap<string, KernelType>,
  ): KernelType => {
    if (expr._tag === "Var" && locals?.has(expr.name)) {
      const localT = locals.get(expr.name)!;
      const raw = nodeTypes.get(expr.id);
      if (!raw || (raw._tag === "TCon" && raw.name === "Unknown")) {
        return localT;
      }
    }
    const t = nodeTypes.get(expr.id);
    if (t) return toKernelType(t, skolemMap);
    if (expr._tag === "Lit") {
      switch (expr.lit._tag) {
        case "LInt":
          return KInt;
        case "LFloat":
          return KFloat;
        case "LString":
          return KString;
        case "LKeyword":
          return KLiteral("keyword", expr.lit.value);
        case "LBool":
          return KBool;
        case "LNil":
          return KUnit;
        default:
          break;
      }
    }
    return KUnsupported("missing-node-type", `No inferred type recorded for node '${expr.id}'.`);
  };

  /**
   * Build the closed kernel record type representing a dictionary for
   * `(className typeArgs...)`:
   * - `$class_<className> : Unit` nominal class tag (prevents confusion across
   *   distinct classes that happen to declare same-named methods)
   * - `$super_<Super> : Dict_<Super><...>` for each direct `:extends` superclass
   * - `<method> : <instantiated method type>` for each class method
   */
  const buildClassDictType = (
    className: string,
    typeArgs: readonly KernelType[],
    methodOverrides?: ReadonlyMap<string, KernelType>,
    visited: ReadonlySet<string> = new Set(),
  ): KernelType => {
    const cls = classDecls.get(className);
    if (!cls) {
      return KUnsupported("UnknownClass", `Type class '${className}' is not declared in this module.`);
    }
    if (visited.has(className)) {
      return KUnsupported("CyclicClass", `Cyclic superclass hierarchy involving '${className}'.`);
    }
    if (cls.typeParams.length !== typeArgs.length) {
      return KUnsupported(
        "ClassArityMismatch",
        `Type class '${className}' expects ${cls.typeParams.length} type argument(s), got ${typeArgs.length}.`,
      );
    }
    const paramSubst = new Map<string, KernelType>();
    for (let i = 0; i < cls.typeParams.length; i++) {
      paramSubst.set(cls.typeParams[i]!, typeArgs[i]!);
    }
    const tvarSet = new Set(cls.typeParams);
    const fields: { label: string; type: KernelType }[] = [
      { label: `$class_${className}`, type: KUnit },
    ];
    const nextVisited = new Set(visited);
    nextVisited.add(className);
    for (const sup of cls.supers) {
      const superArgs = sup.args.map((a) => instantiateClassTypeExpr(a, paramSubst, tvarSet));
      fields.push({
        label: `$super_${sup.className}`,
        type: buildClassDictType(sup.className, superArgs, undefined, nextVisited),
      });
    }
    for (const m of cls.methods) {
      const mType =
        methodOverrides?.get(m.name) ?? instantiateClassTypeExpr(m.typeExpr, paramSubst, tvarSet);
      fields.push({ label: m.name, type: mType });
    }
    fields.sort((a, b) => a.label.localeCompare(b.label));
    return KRecord(fields);
  };

  /** Convert generalized `BindingConstraintInfo` constraints into unified `DictParamSpec`s. */
  const buildClassDictParams = (
    info: BindingConstraintInfo | undefined,
    skolemMap: ReadonlyMap<string, KernelType>,
  ): readonly Extract<DictParamSpec, { kind: "class" }>[] => {
    if (!info || info.constraints.length === 0) return [];
    return info.constraints.map((c, paramIndex) => {
      const constraintArgs = c.args.map((a) => toKernelType(a, skolemMap));
      return {
        kind: "class" as const,
        ownerNodeId: info.ownerNodeId,
        paramIndex,
        className: c.className,
        constraintArgs,
        paramName: `__dict_${info.ownerNodeId}_${paramIndex}`,
        paramType: buildClassDictType(c.className, constraintArgs),
      };
    });
  };

  /** Detect `$Numeric`-constrained free variables used with numeric builtins inside `root`. */
  const detectNumericDictVars = (
    root: CoreExpr,
    candidateVars: readonly string[],
    skolemMap: ReadonlyMap<string, KernelType>,
    initialShadowed: ReadonlySet<string>,
  ): readonly { readonly tvar: string; readonly ops: readonly string[] }[] => {
    if (candidateVars.length === 0) return [];
    const candSet = new Set(candidateVars);
    const opsByVar = new Map<string, Set<string>>();
    const addOp = (v: string, op: string): void => {
      let set = opsByVar.get(v);
      if (!set) {
        set = new Set();
        opsByVar.set(v, set);
      }
      set.add(op);
    };

    const visit = (node: CoreExpr, shadowed: ReadonlySet<string>): void => {
      switch (node._tag) {
        case "App": {
          if (
            node.fn._tag === "Var" &&
            !shadowed.has(node.fn.name) &&
            node.fn.name in NUMERIC_OPS
          ) {
            const op = node.fn.name;
            const argTypes = node.args.map((a) => getExprType(a, skolemMap));
            const resType = getExprType(node, skolemMap);
            const hitVars = new Set<string>();
            for (const at of argTypes) {
              if (at._tag === "KVar" && candSet.has(at.name)) hitVars.add(at.name);
            }
            if (resType._tag === "KVar" && candSet.has(resType.name)) hitVars.add(resType.name);
            for (const v of hitVars) {
              addOp(v, op);
              if (argTypes.some((at) => at._tag === "KInt")) {
                addOp(v, "fromInt");
              }
            }
          }
          visit(node.fn, shadowed);
          for (const a of node.args) visit(a, shadowed);
          return;
        }
        case "Lam": {
          const next = new Set(shadowed);
          for (const p of node.params) next.add(p.name);
          if (node.restParam) next.add(node.restParam.name);
          visit(node.body, next);
          return;
        }
        case "Let":
        case "EffectDo": {
          const next = new Set(shadowed);
          for (const b of node.bindings) {
            visit(b.expr, next);
            next.add(b.name);
          }
          visit(node.body, next);
          return;
        }
        case "If":
          visit(node.cond, shadowed);
          visit(node.then, shadowed);
          visit(node.else_, shadowed);
          return;
        case "Record":
          for (const f of node.fields) visit(f.value, shadowed);
          return;
        case "Get":
          visit(node.record, shadowed);
          if (node.key) visit(node.key, shadowed);
          return;
        case "Match":
          visit(node.scrutinee, shadowed);
          for (const arm of node.arms) {
            const armShadow = new Set(shadowed);
            if (arm.pattern._tag === "PCon") {
              for (const v of arm.pattern.vars) armShadow.add(v);
            }
            visit(arm.body, armShadow);
          }
          return;
        case "EffectFail":
          visit(node.payload, shadowed);
          return;
        case "EffectCatch":
          visit(node.body, shadowed);
          for (const arm of node.arms) {
            const next = new Set(shadowed);
            next.add(arm.binding.name);
            visit(arm.handler, next);
          }
          return;
        case "Ascribe":
          visit(node.expr, shadowed);
          return;
        default:
          return;
      }
    };

    visit(root, initialShadowed);
    return candidateVars
      .filter((v) => opsByVar.has(v))
      .map((v) => ({ tvar: v, ops: [...opsByVar.get(v)!].sort() }));
  };

  const stampSpan = (span: KernelSpan | undefined, sourceId: string): KernelSpan | undefined =>
    span ? (span.sourceId ? span : { ...span, sourceId }) : undefined;

  const stampTerm = (term: KernelTerm, sourceId: string): KernelTerm => {
    const span = stampSpan(term.span, sourceId);
    switch (term._tag) {
      case "Int":
      case "Float":
      case "String":
      case "Keyword":
      case "Bool":
      case "Unit":
      case "Var":
      case "Unsupported":
        return span ? { ...term, span } : term;
      case "Lam":
        return { ...term, body: stampTerm(term.body, sourceId), ...(span ? { span } : {}) };
      case "App":
        return {
          ...term,
          fn: stampTerm(term.fn, sourceId),
          args: term.args.map((a) => stampTerm(a, sourceId)),
          ...(span ? { span } : {}),
        };
      case "Let":
        return {
          ...term,
          value: stampTerm(term.value, sourceId),
          body: stampTerm(term.body, sourceId),
          ...(span ? { span } : {}),
        };
      case "If":
        return {
          ...term,
          cond: stampTerm(term.cond, sourceId),
          then: stampTerm(term.then, sourceId),
          else_: stampTerm(term.else_, sourceId),
          ...(span ? { span } : {}),
        };
      case "Record":
        return {
          ...term,
          fields: term.fields.map((f) => ({ ...f, value: stampTerm(f.value, sourceId) })),
          ...(span ? { span } : {}),
        };
      case "Field":
        return { ...term, record: stampTerm(term.record, sourceId), ...(span ? { span } : {}) };
      case "List":
        return {
          ...term,
          elements: term.elements.map((e) => stampTerm(e, sourceId)),
          ...(span ? { span } : {}),
        };
      case "Construct":
        return {
          ...term,
          args: term.args.map((a) => stampTerm(a, sourceId)),
          ...(span ? { span } : {}),
        };
      case "Match":
        return {
          ...term,
          scrutinee: stampTerm(term.scrutinee, sourceId),
          arms: term.arms.map((arm) => ({
            ...arm,
            pattern:
              arm.pattern._tag === "PUnsupported" && arm.pattern.span
                ? { ...arm.pattern, span: stampSpan(arm.pattern.span, sourceId) }
                : arm.pattern,
            body: stampTerm(arm.body, sourceId),
            ...(arm.span ? { span: stampSpan(arm.span, sourceId) } : {}),
          })),
          ...(span ? { span } : {}),
        };
      case "Pure":
        return { ...term, value: stampTerm(term.value, sourceId), ...(span ? { span } : {}) };
      case "Perform":
        return {
          ...term,
          args: term.args.map((a) => stampTerm(a, sourceId)),
          ...(span ? { span } : {}),
        };
      case "Fail":
        return { ...term, payload: stampTerm(term.payload, sourceId), ...(span ? { span } : {}) };
      case "Catch":
        return {
          ...term,
          body: stampTerm(term.body, sourceId),
          handler: stampTerm(term.handler, sourceId),
          ...(span ? { span } : {}),
        };
      case "Bind":
        return {
          ...term,
          effect: stampTerm(term.effect, sourceId),
          body: stampTerm(term.body, sourceId),
          ...(span ? { span } : {}),
        };
      case "Do":
        return {
          ...term,
          steps: term.steps.map((s) =>
            s.kind === "bind"
              ? { ...s, effect: stampTerm(s.effect, sourceId), ...(s.span ? { span: stampSpan(s.span, sourceId) } : {}) }
              : { ...s, value: stampTerm(s.value, sourceId), ...(s.span ? { span: stampSpan(s.span, sourceId) } : {}) },
          ),
          body: stampTerm(term.body, sourceId),
          ...(span ? { span } : {}),
        };
      case "InjectUnion":
        return { ...term, value: stampTerm(term.value, sourceId), ...(span ? { span } : {}) };
      case "Declare":
        return {
          ...term,
          slots: term.slots.map((s) => ({
            ...s,
            value: stampTerm(s.value, sourceId),
            ...(s.span ? { span: stampSpan(s.span, sourceId) } : {}),
          })),
          ...(span ? { span } : {}),
        };
    }
  };

  const stampDecl = (decl: KernelDecl, sourceId: string | undefined): KernelDecl => {
    if (!sourceId) return decl;
    const span = stampSpan(decl.span, sourceId);
    switch (decl._tag) {
      case "KTypeDecl":
      case "KServiceDecl":
      case "KUnsupportedDecl":
        return span ? { ...decl, span } : decl;
      case "KValueDecl":
        return { ...decl, body: stampTerm(decl.body, sourceId), ...(span ? { span } : {}) };
      case "KLayerDecl":
        return {
          ...decl,
          ...(decl.setup
            ? {
                setup: decl.setup.map((s) =>
                  s.kind === "bind"
                    ? { ...s, effect: stampTerm(s.effect, sourceId), ...(s.span ? { span: stampSpan(s.span, sourceId) } : {}) }
                    : { ...s, value: stampTerm(s.value, sourceId), ...(s.span ? { span: stampSpan(s.span, sourceId) } : {}) },
                ),
              }
            : {}),
          methods: decl.methods.map((m) => ({
            ...m,
            body: stampTerm(m.body, sourceId),
            ...(m.span ? { span: stampSpan(m.span, sourceId) } : {}),
          })),
          ...(span ? { span } : {}),
        };
    }
  };

  const sourceIdOf = (expr: CoreExpr): string | undefined =>
    expr.span.sourceId ?? options?.nodeSourceIds?.get(expr.id) ?? options?.defaultSourceId;

  const pushDecl = (decl: KernelDecl, expr: CoreExpr): void => {
    decls.push(stampDecl(decl, sourceIdOf(expr)));
  };

  // Pass 1a: collect all `DefClass` declarations first so superclasses,
  // instances, and constrained definitions can build dictionary record types
  // regardless of declaration order.
  for (const expr of program) {
    if (expr._tag === "DefClass") {
      const meta: ClassDeclMeta = {
        name: expr.name,
        typeParams: expr.typeParams.map((tp) => tp.name),
        supers: expr.supers.map((s) => ({ className: s.className, args: s.args })),
        methods: expr.methods.map((m) => ({ name: m.name, typeExpr: m.typeExpr })),
      };
      classDecls.set(expr.name, meta);
      for (const m of expr.methods) {
        classMethodOwner.set(m.name, { className: expr.name, methodName: m.name });
      }
    }
  }

  // Pass 1b: collect type declarations, error declarations, service declarations,
  // instance dictionary signatures, constrained definition metadata, and flag
  // any declaration forms outside the kernel core fragment.
  for (const expr of program) {
    if (expr._tag === "TypeDef") {
      const td = expr;
      if (td.source === "error") {
        errors[td.name] = td.typeExpr ? typeExprToKernelType(td.typeExpr, new Set()) : KUnit;
        continue;
      }
      if (td.source === "form") {
        pushDecl(
          {
            _tag: "KUnsupportedDecl",
            construct: "FormDecl",
            name: td.name,
            reason: "Form descriptors and hooks are outside the verified kernel core IR.",
            span: td.span,
          },
          expr,
        );
        continue;
      }
      if (td.constructors && td.constructors.length > 0) {
        const typeParams = td.typeParams ?? [];
        const paramSet = new Set(typeParams);
        const defaultRet: KernelType =
          typeParams.length === 0
            ? KCon(td.name)
            : KApp(td.name, typeParams.map((p) => KVar(p)));

        const constructors: KernelCtorDecl[] = td.constructors.map((c) => {
          const fields = c.fields.map((f) => typeExprToKernelType(f, paramSet));
          const ret = c.returnType ? typeExprToKernelType(c.returnType, paramSet) : defaultRet;
          const retVars = collectFreeKernelVars(ret);
          const fieldVars = new Set<string>();
          for (const f of fields) collectFreeKernelVars(f, new Set(), fieldVars);
          const allVars = [...new Set([...retVars, ...fieldVars])];
          const existentials = allVars.filter((v) => !retVars.has(v));
          const decl: KernelCtorDecl = {
            name: c.name,
            ...(allVars.length > 0 ? { tvars: allVars } : {}),
            ...(existentials.length > 0 ? { existentials } : {}),
            fields,
            returnType: ret,
          };
          ctorSet.set(c.name, decl);
          if (!c.name.includes(".")) ctorSet.set(`${td.name}.${c.name}`, decl);
          return decl;
        });

        const typeDecl: KernelTypeDecl = {
          _tag: "KTypeDecl",
          name: td.name,
          typeParams,
          constructors,
          span: td.span,
        };
        pushDecl(typeDecl, expr);
      }
    } else if (expr._tag === "DefService") {
      const ops = expr.methods.map((m) => {
        const qualified = `${expr.name}.${m.name}`;
        serviceOps.set(qualified, { service: expr.name, op: m.name });
        const rawType = typeExprToKernelType(m.typeExpr, new Set());
        if (rawType._tag === "KFun") {
          return { name: m.name, params: rawType.params, result: rawType.ret };
        }
        return { name: m.name, params: [] as readonly KernelType[], result: rawType };
      });
      const svcDecl: KernelServiceDecl = {
        _tag: "KServiceDecl",
        name: expr.name,
        ops,
        span: expr.span,
      };
      serviceDeclMap.set(expr.name, svcDecl);
      pushDecl(svcDecl, expr);
    } else if (expr._tag === "DefClass") {
      // Type-level dictionary schema already registered in Pass 1a; verified via
      // every elaborated instance dictionary and constrained definition.
    } else if (expr._tag === "Instance") {
      const cls = classDecls.get(expr.className);
      if (cls) {
        const bindInfo = evidence?.bindings.get(expr.id);
        const instArgs = bindInfo?.instanceArgs
          ? bindInfo.instanceArgs.map((a) => hmTypeToKernelType(a))
          : expr.typeArgs.map((te) => typeExprToKernelType(te, new Set()));
        const instHeadVars = new Set<string>();
        for (const a of instArgs) collectFreeKernelVars(a, new Set(), instHeadVars);
        const tvars = bindInfo ? [...bindInfo.tvars] : [...instHeadVars];
        const paramSubst = new Map<string, KernelType>();
        for (let i = 0; i < cls.typeParams.length && i < instArgs.length; i++) {
          paramSubst.set(cls.typeParams[i]!, instArgs[i]!);
        }
        const clsTvarSet = new Set(cls.typeParams);

        // Compute each method's kernel type from the class signature, specializing
        // any method-local type variables (e.g. `a, b` in `Functor List`'s `fmap`)
        // strictly as a verified instance of the class method template.
        const methodTypes = new Map<string, KernelType>();
        const extraTvarSet = new Set<string>();
        const implByName = new Map(expr.methods.map((m) => [m.name, m.expr]));
        for (const cm of cls.methods) {
          const template = instantiateClassTypeExpr(cm.typeExpr, paramSubst, clsTvarSet);
          let resolvedMethodType = template;
          const localVars = [...collectFreeKernelVars(template)].filter((v) => !instHeadVars.has(v));
          const implExpr = implByName.get(cm.name);
          if (localVars.length > 0 && implExpr) {
            const rawImplHm = nodeTypes.get(implExpr.id);
            if (rawImplHm) {
              const actualK = hmTypeToKernelType(rawImplHm);
              const matchedArgs = extractTypeArgs(template, localVars, actualK);
              if (matchedArgs) {
                const localSub = new Map<string, KernelType>();
                for (let i = 0; i < localVars.length; i++) {
                  localSub.set(localVars[i]!, matchedArgs[i]!);
                }
                resolvedMethodType = substituteKernelType(template, localSub);
              }
            }
          }
          for (const v of collectFreeKernelVars(resolvedMethodType)) {
            if (!instHeadVars.has(v)) extraTvarSet.add(v);
          }
          methodTypes.set(cm.name, resolvedMethodType);
        }

        const contextDictParams = buildClassDictParams(bindInfo, new Map());
        const dictRecordType = buildClassDictType(expr.className, instArgs, methodTypes);
        const declType =
          contextDictParams.length > 0
            ? KFun(
                contextDictParams.map((p) => p.paramType),
                dictRecordType,
              )
            : dictRecordType;
        const dictName = `__dict_${expr.className}_${dictCounter++}`;
        const meta: InstanceDeclMeta = {
          id: expr.id,
          dictName,
          className: expr.className,
          instArgs,
          tvars,
          extraTvars: [...extraTvarSet],
          contextDictParams,
          methodTypes,
          dictRecordType,
          declType,
        };
        instanceDecls.set(expr.id, meta);
        instanceByExpr.set(expr.id, meta);
      }
    } else if (expr._tag === "Def") {
      definedNames.add(expr.name);
      if (expr.expr._tag === "Lam" && expr.expr.restParam !== undefined) {
        variadicDefs.set(expr.name, expr.expr.params.length);
      }
      const rawDefType = nodeTypes.get(expr.id) ?? nodeTypes.get(expr.expr.id);
      if (rawDefType) {
        const kType = hmTypeToKernelType(rawDefType);
        const rawBodyType = nodeTypes.get(expr.expr.id);
        const skolemMap =
          expr.signature && rawBodyType
            ? buildSkolemToVarMap(kType, hmTypeToKernelType(rawBodyType))
            : new Map<string, KernelType>();
        const classDictParams = buildClassDictParams(evidence?.bindings.get(expr.id), skolemMap);
        const tvarSet = new Set<string>(findUnsupportedKernelType(kType) ? [] : collectFreeKernelVars(kType));
        for (const dp of classDictParams) {
          if (!findUnsupportedKernelType(dp.paramType)) {
            collectFreeKernelVars(dp.paramType, new Set(), tvarSet);
          }
        }
        const tvars = [...tvarSet];
        const numericDicts: Extract<DictParamSpec, { kind: "numeric" }>[] =
          expr.expr._tag === "Lam" && !expr.expr.restParam && tvars.length > 0
            ? detectNumericDictVars(expr.expr, tvars, skolemMap, definedNames).map((nd) => ({
                kind: "numeric" as const,
                tvar: nd.tvar,
                ops: nd.ops,
                paramName: `__num_${nd.tvar}`,
                paramType: buildNumericDictType(KVar(nd.tvar), nd.ops),
              }))
            : [];
        const dictParams: DictParamSpec[] = [...numericDicts, ...classDictParams];
        if (tvars.length > 0 || dictParams.length > 0) {
          const dictWrappedOnly =
            dictParams.length > 0 && !(expr.expr._tag === "Lam" && !expr.expr.restParam && kType._tag === "KFun");
          polyDecls.set(expr.name, {
            ownerNodeId: expr.id,
            tvars,
            body: kType,
            ...(dictParams.length > 0 ? { dictParams } : {}),
            ...(dictWrappedOnly ? { dictWrappedOnly } : {}),
          });
        }
      }
    }
  }

  /** Ensure a monomorphic external for `__float : (Int) -> Float` is declared when coercing Int -> Float. */
  const ensureFloatCoercionExternal = (): void => {
    if (!("__float" in externals)) {
      externals["__float"] = KFun([KInt], KFloat);
    }
  };

  /**
   * Ensure a polymorphic non-numeric builtin from `KERNEL_BUILTINS` is
   * registered as `KForall` in `externals`, and compute explicit `typeArgs`
   * matching `concreteFnType`. Returns `undefined` if `concreteFnType` is not
   * a valid instance (so forged types still fail closed).
   */
  const tryPolyBuiltinCall = (
    name: string,
    concreteFnType: KernelType,
  ): { readonly typeArgs: readonly KernelType[]; readonly instType: KernelType } | undefined => {
    const sig = KERNEL_BUILTINS.get(name);
    if (!sig || sig.rule.kind !== "scheme" || sig.rule.tvars.length === 0 || sig.rule.numericVars) {
      return undefined;
    }
    const typeArgs = extractTypeArgs(sig.rule.type, sig.rule.tvars, concreteFnType);
    if (!typeArgs) return undefined;
    if (!(name in externals)) {
      externals[name] = KForall(sig.rule.tvars, sig.rule.type);
    }
    const sub = new Map<string, KernelType>();
    for (let i = 0; i < sig.rule.tvars.length; i++) {
      sub.set(sig.rule.tvars[i]!, typeArgs[i]!);
    }
    return {
      typeArgs,
      instType: substituteKernelType(sig.rule.type, sub),
    };
  };

  /** Register a monomorphic builtin external (used for numeric ops, variadics, and forged-type fallback). */
  const registerExternalIfAllowed = (name: string, type: KernelType): void => {
    if (!(name in externals) && KERNEL_BUILTINS.has(name)) {
      externals[name] = type;
    }
  };

  /** Build a concrete `$Numeric` dictionary `Record` for `concreteType` (Int, Float, or active numeric KVar). */
  const buildNumericDictTerm = (
    concreteType: KernelType,
    ops: readonly string[],
    scope: ElabScope,
    span?: KernelSpan,
  ): KernelTerm | undefined => {
    const fields: { label: string; value: KernelTerm }[] = [];
    if (concreteType._tag === "KVar") {
      const outer = scope.numDicts.get(concreteType.name);
      if (!outer) return undefined;
      for (const op of ops) {
        if (!outer.ops.has(op)) return undefined;
        const label = op === "fromInt" ? "fromInt" : NUMERIC_OPS[op]!.label;
        fields.push({
          label,
          value: { _tag: "Field", record: { _tag: "Var", name: outer.paramName, span }, label, span },
        });
      }
      fields.sort((a, b) => a.label.localeCompare(b.label));
      return { _tag: "Record", fields, span };
    }
    if (concreteType._tag !== "KInt" && concreteType._tag !== "KFloat") {
      return undefined;
    }
    for (const op of ops) {
      if (op === "fromInt") {
        if (concreteType._tag === "KInt") {
          fields.push({
            label: "fromInt",
            value: {
              _tag: "Lam",
              params: [{ name: "__n", type: KInt }],
              body: { _tag: "Var", name: "__n", span },
              span,
            },
          });
        } else {
          ensureFloatCoercionExternal();
          fields.push({ label: "fromInt", value: { _tag: "Var", name: "__float", span } });
        }
        continue;
      }
      const spec = NUMERIC_OPS[op]!;
      const opType = KFun(
        Array.from({ length: spec.arity }, () => concreteType),
        spec.ret(concreteType),
      );
      registerExternalIfAllowed(op, opType);
      fields.push({ label: spec.label, value: { _tag: "Var", name: op, span } });
    }
    fields.sort((a, b) => a.label.localeCompare(b.label));
    return { _tag: "Record", fields, span };
  };

  /**
   * Elaborate an untrusted HM `ConstraintEvidence` tree into an ordinary
   * `KernelTerm` evaluating to the corresponding class dictionary record
   * (`Var`, `Field` superclass projections, and `App` to context dictionaries).
   */
  const buildEvidenceTerm = (
    ev: ConstraintEvidence,
    scope: ElabScope,
    span?: KernelSpan,
    methodHint?: { readonly methodName: string; readonly concreteType?: KernelType | undefined },
  ): KernelTerm | undefined => {
    if (ev.kind === "param") {
      const paramName = scope.classDictParams.get(`${ev.ownerNodeId}:${ev.paramIndex}`);
      if (!paramName) return undefined;
      let term: KernelTerm = { _tag: "Var", name: paramName, span };
      for (const superName of ev.superclassPath ?? []) {
        term = { _tag: "Field", record: term, label: `$super_${superName}`, span };
      }
      return term;
    }

    const instMeta = instanceDecls.get(ev.instanceId);
    if (!instMeta) {
      return {
        _tag: "Unsupported",
        construct: "ExternalInstance",
        reason: `Instance '${ev.instanceId}' for class '${ev.className}' is declared outside this module.`,
        span,
      };
    }

    const headTypeArgs = ev.instanceTypeArgs.map((t) => toKernelType(t, scope.skolemMap));
    const extraTypeArgs: KernelType[] = [];
    if (instMeta.extraTvars.length > 0 && methodHint?.concreteType) {
      const template = instMeta.methodTypes.get(methodHint.methodName);
      if (template) {
        const matched = extractTypeArgs(template, instMeta.extraTvars, methodHint.concreteType);
        if (matched) extraTypeArgs.push(...matched);
      }
    }
    const allTypeArgs = [...headTypeArgs, ...extraTypeArgs];
    const dictRef: KernelTerm = {
      _tag: "Var",
      name: instMeta.dictName,
      ...(allTypeArgs.length > 0 ? { typeArgs: allTypeArgs } : {}),
      span,
    };

    if (instMeta.contextDictParams.length > 0) {
      if (ev.contextEvidence.length !== instMeta.contextDictParams.length) return undefined;
      const ctxTerms: KernelTerm[] = [];
      for (const ctxEv of ev.contextEvidence) {
        const term = buildEvidenceTerm(ctxEv, scope, span);
        if (!term) return undefined;
        ctxTerms.push(term);
      }
      return {
        _tag: "App",
        fn: dictRef,
        args: ctxTerms,
        span,
      };
    }

    return dictRef;
  };

  /**
   * Build the ordered list of dictionary arguments (`$Numeric` + typeclass)
   * required when instantiating a constrained polymorphic binding at `varExpr`.
   */
  const buildCallDictArgs = (
    poly: PolyBindingInfo,
    varExpr: CoreExpr & { _tag: "Var" },
    typeArgSub: ReadonlyMap<string, KernelType>,
    scope: ElabScope,
  ): readonly KernelTerm[] | undefined => {
    const specs = poly.dictParams;
    if (!specs || specs.length === 0) return [];

    // Recursive self-call inside a constrained Def reuses its own dict params
    // when called at its own rigid type variables.
    const siteEvidence = evidence?.sites.get(varExpr.id);
    if (
      (!siteEvidence || siteEvidence.length === 0) &&
      scope.currentDef &&
      scope.currentDef.name === varExpr.name &&
      scope.currentDef.dictParamNames.length === specs.length
    ) {
      return scope.currentDef.dictParamNames.map((pName) => ({
        _tag: "Var" as const,
        name: pName,
        span: varExpr.span,
      }));
    }

    const dictTerms: KernelTerm[] = [];
    for (const spec of specs) {
      if (spec.kind === "numeric") {
        const target = typeArgSub.get(spec.tvar);
        const dictTerm = target
          ? buildNumericDictTerm(target, spec.ops, scope, varExpr.span)
          : undefined;
        if (!dictTerm) return undefined;
        dictTerms.push(dictTerm);
      } else {
        const ev = siteEvidence?.[spec.paramIndex];
        if (!ev) return undefined;
        const dictTerm = buildEvidenceTerm(ev, scope, varExpr.span);
        if (!dictTerm) return undefined;
        dictTerms.push(dictTerm);
      }
    }
    return dictTerms;
  };

  /**
   * Shared helper for elaborating a constrained `Def` or `Let` binding body
   * with unified dictionary parameters (`$Numeric` + typeclass).
   */
  const elaborateConstrainedBody = (
    bodyExpr: CoreExpr,
    declType: KernelType,
    rawDeclHm: Type | undefined,
    dictParams: readonly DictParamSpec[],
    baseScope: ElabScope,
    defContext?: ActiveDefContext,
  ): { readonly body: KernelTerm; readonly finalType: KernelType } => {
    if (dictParams.length === 0) {
      return {
        body: elaborateExpr(bodyExpr, baseScope, declType, rawDeclHm),
        finalType: declType,
      };
    }

    const kernelDictParams: KernelParam[] = [];
    const nextLocals = new Map(baseScope.locals);
    const nextNumDicts = new Map(baseScope.numDicts);
    const nextClassDicts = new Map(baseScope.classDictParams);
    for (const spec of dictParams) {
      kernelDictParams.push({ name: spec.paramName, type: spec.paramType });
      nextLocals.set(spec.paramName, spec.paramType);
      if (spec.kind === "numeric") {
        nextNumDicts.set(spec.tvar, { paramName: spec.paramName, ops: new Set(spec.ops) });
      } else {
        nextClassDicts.set(`${spec.ownerNodeId}:${spec.paramIndex}`, spec.paramName);
      }
    }

    const innerScope: ElabScope = {
      ...baseScope,
      locals: nextLocals,
      numDicts: nextNumDicts,
      classDictParams: nextClassDicts,
      ...(defContext ? { currentDef: defContext } : {}),
    };
    const innerBody = elaborateExpr(bodyExpr, innerScope, declType, rawDeclHm);
    if (bodyExpr._tag === "Lam" && !bodyExpr.restParam && innerBody._tag === "Lam" && declType._tag === "KFun") {
      return {
        body: {
          ...innerBody,
          params: [...kernelDictParams, ...innerBody.params],
        },
        finalType: KFun([...kernelDictParams.map((p) => p.type), ...declType.params], declType.ret),
      };
    }
    return {
      body: {
        _tag: "Lam",
        params: kernelDictParams,
        body: innerBody,
        span: bodyExpr.span,
      },
      finalType: KFun(
        kernelDictParams.map((p) => p.type),
        declType,
      ),
    };
  };

  /** Insert explicit, kernel-checked coercions where HM permits implicit widening or injection. */
  const coerceTerm = (
    term: KernelTerm,
    actualType: KernelType,
    expectedType: KernelType | undefined,
    span?: KernelSpan,
  ): KernelTerm => {
    if (!expectedType || findUnsupportedKernelType(expectedType)) return term;
    if (findUnsupportedKernelType(actualType)) return term;
    if (kernelTypesEqual(actualType, expectedType)) return term;

    // Int -> Float explicit widening via kernel builtin `__float`.
    if (actualType._tag === "KInt" && expectedType._tag === "KFloat") {
      ensureFloatCoercionExternal();
      return {
        _tag: "App",
        fn: { _tag: "Var", name: "__float", span },
        args: [term],
        span,
      };
    }

    // Pure value -> Effect<A, E, R> via kernel `Pure`.
    if (actualType._tag !== "KEffect" && expectedType._tag === "KEffect") {
      const inner = coerceTerm(term, actualType, expectedType.success, span);
      return { _tag: "Pure", value: inner, span };
    }

    // Literal / member -> KUnion via kernel `InjectUnion`.
    if (expectedType._tag === "KUnion" && actualType._tag !== "KUnion") {
      return { _tag: "InjectUnion", value: term, unionType: expectedType, span };
    }

    return term;
  };

  /**
   * Desugar an irrefutable `PData` pattern (`Map`, `Vector`, variable, wildcard)
   * into explicit `Let` + `Field` / `nth` / `rest` projections checked by the kernel.
   */
  const desugarDataPattern = (
    syntax: SExpr,
    sourceVar: string,
    sourceType: KernelType,
    span: KernelSpan,
  ): {
    readonly bindings: readonly { readonly name: string; readonly type: KernelType; readonly value: KernelTerm }[];
    readonly ok: boolean;
  } => {
    const bindings: { name: string; type: KernelType; value: KernelTerm }[] = [];

    const visit = (pat: SExpr, srcVar: string, srcType: KernelType): boolean => {
      if (pat._tag === "Sym") {
        if (pat.name === "_") return true;
        if (/^[a-z_$]/.test(pat.name) && pat.name !== "nil") {
          bindings.push({
            name: pat.name,
            type: srcType,
            value: { _tag: "Var", name: srcVar, span },
          });
          return true;
        }
        return false;
      }

      if (pat._tag === "Map") {
        if (srcType._tag !== "KRecord") return false;
        const fieldMap = new Map(srcType.fields.map((f) => [f.label, f.type]));
        for (const [k, v] of pat.pairs) {
          if (k._tag === "Sym" && k.name === ":as") {
            if (!visit(v, srcVar, srcType)) return false;
            continue;
          }
          if (k._tag === "Sym" && k.name === ":keys" && v._tag === "Vector") {
            for (const item of v.items) {
              if (item._tag !== "Sym") return false;
              const ft = fieldMap.get(item.name);
              if (!ft) return false;
              bindings.push({
                name: item.name,
                type: ft,
                value: {
                  _tag: "Field",
                  record: { _tag: "Var", name: srcVar, span },
                  label: item.name,
                  span,
                },
              });
            }
            continue;
          }
          const rawLabel = k._tag === "Sym" ? k.name : k._tag === "Str" ? k.value : undefined;
          if (!rawLabel) return false;
          const label = rawLabel.startsWith(":") ? rawLabel.slice(1) : rawLabel;
          const ft = fieldMap.get(label);
          if (!ft) return false;
          const fieldExpr: KernelTerm = {
            _tag: "Field",
            record: { _tag: "Var", name: srcVar, span },
            label,
            span,
          };
          if (v._tag === "Sym" && v.name === "_") continue;
          if (v._tag === "Sym" && /^[a-z_$]/.test(v.name) && v.name !== "nil") {
            bindings.push({ name: v.name, type: ft, value: fieldExpr });
          } else {
            const tmp = freshTemp("pat");
            bindings.push({ name: tmp, type: ft, value: fieldExpr });
            if (!visit(v, tmp, ft)) return false;
          }
        }
        return true;
      }

      if (pat._tag === "Vector") {
        if (srcType._tag !== "KList") return false;
        const elemType = srcType.elem;
        for (let i = 0; i < pat.items.length; i++) {
          const item = pat.items[i]!;
          if (item._tag === "Sym" && item.name === "&") {
            const restPat = pat.items[i + 1];
            if (!restPat || i + 2 !== pat.items.length) return false;
            const restCall = tryPolyBuiltinCall("rest", KFun([srcType], srcType));
            if (!restCall) return false;
            let restTerm: KernelTerm = { _tag: "Var", name: srcVar, span };
            for (let j = 0; j < i; j++) {
              restTerm = {
                _tag: "App",
                fn: { _tag: "Var", name: "rest", typeArgs: restCall.typeArgs, span },
                args: [restTerm],
                span,
              };
            }
            const tmp = freshTemp("pat");
            bindings.push({ name: tmp, type: srcType, value: restTerm });
            return visit(restPat, tmp, srcType);
          }
          const nthCall = tryPolyBuiltinCall("nth", KFun([srcType, KInt], elemType));
          if (!nthCall) return false;
          const nthTerm: KernelTerm = {
            _tag: "App",
            fn: { _tag: "Var", name: "nth", typeArgs: nthCall.typeArgs, span },
            args: [
              { _tag: "Var", name: srcVar, span },
              { _tag: "Int", value: i, span },
            ],
            span,
          };
          if (item._tag === "Sym" && item.name === "_") continue;
          if (item._tag === "Sym" && /^[a-z_$]/.test(item.name) && item.name !== "nil") {
            bindings.push({ name: item.name, type: elemType, value: nthTerm });
          } else {
            const tmp = freshTemp("pat");
            bindings.push({ name: tmp, type: elemType, value: nthTerm });
            if (!visit(item, tmp, elemType)) return false;
          }
        }
        return true;
      }

      return false;
    };

    const ok = visit(syntax, sourceVar, sourceType);
    return { bindings, ok };
  };

  /** Wrap `body` in a sequence of explicit `Let` bindings. */
  const wrapLets = (
    bindings: readonly { readonly name: string; readonly type: KernelType; readonly value: KernelTerm }[],
    body: KernelTerm,
    span: KernelSpan,
  ): KernelTerm => {
    let acc = body;
    for (let i = bindings.length - 1; i >= 0; i--) {
      const b = bindings[i]!;
      acc = {
        _tag: "Let",
        name: b.name,
        type: b.type,
        value: b.value,
        body: acc,
        span,
      };
    }
    return acc;
  };

  /** Look up a constructor declaration, preferring the scrutinee's qualified ADT name. */
  const resolveCtor = (name: string, scrutType: KernelType): KernelCtorDecl | undefined => {
    const scrutTypeName =
      scrutType._tag === "KCon"
        ? scrutType.name
        : scrutType._tag === "KApp"
          ? scrutType.con
          : undefined;
    const bare = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
    if (scrutTypeName) {
      const qual = ctorSet.get(`${scrutTypeName}.${bare}`);
      if (qual) return qual;
    }
    return ctorSet.get(name) ?? ctorSet.get(bare);
  };

  const elaborateExpr = (
    expr: CoreExpr,
    scope: ElabScope,
    expectedType?: KernelType,
    expectedHmType?: Type,
  ): KernelTerm => {
    const rawTerm = elaborateExprInner(expr, scope, expectedType, expectedHmType);
    if (!expectedType) return rawTerm;
    const actualType = synthApproxType(expr, rawTerm, scope);
    return actualType ? coerceTerm(rawTerm, actualType, expectedType, expr.span) : rawTerm;
  };

  /** Determine the actual kernel type produced by `rawTerm` for coercion checks. */
  const synthApproxType = (
    expr: CoreExpr,
    term: KernelTerm,
    scope: ElabScope,
  ): KernelType | undefined => {
    switch (term._tag) {
      case "Int":
        return KInt;
      case "Float":
        return KFloat;
      case "String":
        return KString;
      case "Keyword":
        return KLiteral("keyword", term.value);
      case "Bool":
        return KBool;
      case "Unit":
        return KUnit;
      case "Pure": {
        const inner = nodeTypes.get(expr.id);
        if (inner) {
          const kt = toKernelType(inner, scope.skolemMap);
          if (kt._tag === "KEffect") return kt;
          return KEffect(kt, [], []);
        }
        return undefined;
      }
      case "InjectUnion":
        return term.unionType;
      case "Unsupported":
        return undefined;
      default: {
        const t = nodeTypes.get(expr.id);
        return t ? toKernelType(t, scope.skolemMap) : undefined;
      }
    }
  };

  const elaborateExprInner = (
    expr: CoreExpr,
    scope: ElabScope,
    expectedType?: KernelType,
    expectedHmType?: Type,
  ): KernelTerm => {
    const isLocal = (name: string): boolean => scope.locals.has(name);

    switch (expr._tag) {
      case "Lit": {
        switch (expr.lit._tag) {
          case "LInt":
            return { _tag: "Int", value: expr.lit.value, span: expr.span };
          case "LFloat":
            return { _tag: "Float", value: expr.lit.value, span: expr.span };
          case "LString":
            return { _tag: "String", value: expr.lit.value, span: expr.span };
          case "LKeyword":
            return { _tag: "Keyword", value: expr.lit.value, span: expr.span };
          case "LBool":
            return { _tag: "Bool", value: expr.lit.value, span: expr.span };
          case "LNil":
            return { _tag: "Unit", span: expr.span };
          case "LSymbol":
          case "LQuoted":
            return {
              _tag: "Unsupported",
              construct: expr.lit._tag,
              reason: `Literal kind '${expr.lit._tag}' is not supported in the kernel core IR.`,
              span: expr.span,
            };
        }
      }

      case "Var": {
        const name = expr.name;
        const rawNodeType = nodeTypes.get(expr.id);
        const concrete = rawNodeType ? toKernelType(rawNodeType, scope.skolemMap) : expectedType;

        // Typeclass method reference (works for both direct calls and first-class uses).
        if (!isLocal(name) && !definedNames.has(name) && classMethodOwner.has(name)) {
          const siteEv = evidence?.sites.get(expr.id)?.[0];
          if (siteEv) {
            const dictTerm = buildEvidenceTerm(siteEv, scope, expr.span, {
              methodName: name,
              concreteType: concrete,
            });
            if (dictTerm) {
              if (dictTerm._tag === "Unsupported") return dictTerm;
              return {
                _tag: "Field",
                record: dictTerm,
                label: name,
                span: expr.span,
              };
            }
          }
        }

        // Nullary ADT constructors (e.g., `None`, `Point`) used as bare variables.
        if (!isLocal(name) && !definedNames.has(name) && ctorSet.has(name)) {
          const ctor = ctorSet.get(name)!;
          if (ctor.fields.length === 0) {
            const typeArgs =
              ctor.tvars && ctor.tvars.length > 0 && concrete !== undefined
                ? extractTypeArgs(ctor.returnType, ctor.tvars, concrete)
                : undefined;
            return {
              _tag: "Construct",
              ctor: name,
              ...(typeArgs ? { typeArgs } : {}),
              args: [],
              span: expr.span,
            };
          }
        }

        // Polymorphic builtins used as first-class values.
        if (
          !isLocal(name) &&
          !definedNames.has(name) &&
          !ctorSet.has(name) &&
          !serviceOps.has(name) &&
          KERNEL_BUILTINS.has(name) &&
          concrete !== undefined
        ) {
          const polyCall = tryPolyBuiltinCall(name, concrete);
          if (polyCall) {
            return {
              _tag: "Var",
              name,
              typeArgs: polyCall.typeArgs,
              span: expr.span,
            };
          }
          registerExternalIfAllowed(name, concrete);
        }

        const poly =
          scope.localPoly.get(name) ?? (!isLocal(name) ? polyDecls.get(name) : undefined);
        const typeArgs =
          poly && concrete !== undefined
            ? extractTypeArgs(poly.body, poly.tvars, concrete)
            : undefined;

        // First-class use of a constrained binding: supply its dictionary arguments.
        if (poly?.dictParams && poly.dictParams.length > 0 && (poly.tvars.length === 0 || typeArgs)) {
          const sub = new Map<string, KernelType>();
          if (typeArgs) {
            for (let i = 0; i < poly.tvars.length; i++) sub.set(poly.tvars[i]!, typeArgs[i]!);
          }
          const dictTerms = buildCallDictArgs(poly, expr, sub, scope);
          if (dictTerms) {
            const calleeRef: KernelTerm = {
              _tag: "Var",
              name,
              ...(typeArgs ? { typeArgs } : {}),
              span: expr.span,
            };
            if (poly.dictWrappedOnly) {
              return { _tag: "App", fn: calleeRef, args: dictTerms, span: expr.span };
            }
            const instBody = substituteKernelType(poly.body, sub);
            if (instBody._tag === "KFun") {
              const etaParams: KernelParam[] = instBody.params.map((pt, i) => ({
                name: freshTemp(`eta${i}`),
                type: pt,
              }));
              return {
                _tag: "Lam",
                params: etaParams,
                body: {
                  _tag: "App",
                  fn: calleeRef,
                  args: [
                    ...dictTerms,
                    ...etaParams.map((p) => ({ _tag: "Var" as const, name: p.name, span: expr.span })),
                  ],
                  span: expr.span,
                },
                span: expr.span,
              };
            }
          }
        }

        return {
          _tag: "Var",
          name,
          ...(typeArgs ? { typeArgs } : {}),
          span: expr.span,
        };
      }

      case "Lam": {
        const rawLamType = nodeTypes.get(expr.id);
        const rawKernelLam = rawLamType ? toKernelType(rawLamType, scope.skolemMap) : undefined;
        const lamType = rawKernelLam ?? expectedType ?? getNodeType(expr.id, scope.skolemMap);
        const rawParamTypes = lamType._tag === "KFun" ? lamType.params : [];
        const expParamTypes =
          expectedType?._tag === "KFun" &&
          expectedType.params.length === expr.params.length + (expr.restParam ? 1 : 0)
            ? expectedType.params
            : [];
        const expRetType =
          expectedType?._tag === "KFun" &&
          expectedType.params.length === expr.params.length + (expr.restParam ? 1 : 0)
            ? expectedType.ret
            : undefined;
        const isUnknownCon = (t: KernelType | undefined): boolean =>
          t !== undefined && t._tag === "KCon" && t.name === "Unknown";
        const retType =
          lamType._tag === "KFun" && !isUnknownCon(lamType.ret) ? lamType.ret : expRetType;

        const nextLocals = new Map(scope.locals);
        const nextLocalPoly = new Map(scope.localPoly);
        const nextVariadic = new Map(scope.variadicLocals);
        const params: KernelParam[] = expr.params.map((p, idx) => {
          const rawPt = rawParamTypes[idx];
          const expPt = expParamTypes[idx];
          const pt =
            expPt && !findUnsupportedKernelType(expPt) && (rawPt === undefined || isUnknownCon(rawPt))
              ? expPt
              : rawPt ?? getNodeType(p.id, scope.skolemMap);
          nextLocals.set(p.name, pt);
          nextLocalPoly.delete(p.name);
          nextVariadic.delete(p.name);
          return { name: p.name, type: pt };
        });

        if (expr.restParam !== undefined) {
          const restIdx = expr.params.length;
          const rawRest = rawParamTypes[restIdx];
          const expRest = expParamTypes[restIdx];
          const restType =
            expRest && !findUnsupportedKernelType(expRest) && (rawRest === undefined || isUnknownCon(rawRest))
              ? expRest
              : rawRest ?? getNodeType(expr.restParam.id, scope.skolemMap);
          nextLocals.set(expr.restParam.name, restType);
          nextLocalPoly.delete(expr.restParam.name);
          nextVariadic.delete(expr.restParam.name);
          params.push({ name: expr.restParam.name, type: restType });
        }

        const bodyScope: ElabScope = {
          ...scope,
          locals: nextLocals,
          localPoly: nextLocalPoly,
          variadicLocals: nextVariadic,
        };
        return {
          _tag: "Lam",
          params,
          body: elaborateExpr(expr.body, bodyScope, retType),
          span: expr.span,
        };
      }

      case "App": {
        // 1. Immediately applied non-variadic lambda beta-reduced by HM (`inferApp`)
        //    without recording `nodeTypes` on `expr.fn.id` or `param.id`.
        if (
          expr.fn._tag === "Lam" &&
          expr.fn.restParam === undefined &&
          expr.fn.params.length === expr.args.length &&
          !nodeTypes.has(expr.fn.id)
        ) {
          const argTypes = expr.args.map((a) => getExprType(a, scope.skolemMap));
          const appResultType = getNodeType(expr.id, scope.skolemMap);
          const nextLocals = new Map(scope.locals);
          const nextLocalPoly = new Map(scope.localPoly);
          const nextVariadic = new Map(scope.variadicLocals);
          const params: KernelParam[] = expr.fn.params.map((p, i) => {
            const pt = argTypes[i]!;
            nextLocals.set(p.name, pt);
            nextLocalPoly.delete(p.name);
            nextVariadic.delete(p.name);
            return { name: p.name, type: pt };
          });
          const bodyScope: ElabScope = {
            ...scope,
            locals: nextLocals,
            localPoly: nextLocalPoly,
            variadicLocals: nextVariadic,
          };
          return {
            _tag: "App",
            fn: {
              _tag: "Lam",
              params,
              body: elaborateExpr(expr.fn.body, bodyScope, appResultType),
              span: expr.fn.span,
            },
            args: expr.args.map((a, i) => elaborateExpr(a, scope, argTypes[i])),
            span: expr.span,
          };
        }

        // 2. Variadic lambda call: pack trailing arguments into an explicit `List`.
        const rawFnType = nodeTypes.get(expr.fn.id);
        const variadicMeta =
          expr.fn._tag === "Lam" && expr.fn.restParam !== undefined
            ? extractVariadicMeta(rawFnType, scope.skolemMap)
            : expr.fn._tag === "Var" &&
                (scope.variadicLocals.has(expr.fn.name) ||
                  (!isLocal(expr.fn.name) && variadicDefs.has(expr.fn.name)))
              ? extractVariadicMeta(rawFnType, scope.skolemMap)
              : undefined;
        if (variadicMeta && expr.args.length >= variadicMeta.fixedCount) {
          const fnTerm = elaborateExpr(expr.fn, scope);
          const fnKType = rawFnType ? toKernelType(rawFnType, scope.skolemMap) : undefined;
          const fixedParamTypes = fnKType?._tag === "KFun" ? fnKType.params : [];
          const fixedArgs = expr.args
            .slice(0, variadicMeta.fixedCount)
            .map((a, i) => elaborateExpr(a, scope, fixedParamTypes[i]));
          const restArgs = expr.args
            .slice(variadicMeta.fixedCount)
            .map((a) => elaborateExpr(a, scope, variadicMeta.restElemType));
          return {
            _tag: "App",
            fn: fnTerm,
            args: [
              ...fixedArgs,
              {
                _tag: "List",
                elemType: variadicMeta.restElemType,
                elements: restArgs,
                span: expr.span,
              },
            ],
            span: expr.span,
          };
        }

        // 3. Recognize ADT/GADT constructor applications (including builtin Option/Result).
        if (expr.fn._tag === "Var" && !isLocal(expr.fn.name) && ctorSet.has(expr.fn.name)) {
          const ctor = ctorSet.get(expr.fn.name)!;
          const appType = getNodeType(expr.id, scope.skolemMap);
          const resolvedAppType = findUnsupportedKernelType(appType) && expectedType ? expectedType : appType;
          const typeArgs =
            ctor.tvars && ctor.tvars.length > 0
              ? extractTypeArgs(ctor.returnType, ctor.tvars, resolvedAppType)
              : undefined;
          const ctorSub = new Map<string, KernelType>();
          if (ctor.tvars && typeArgs) {
            for (let i = 0; i < ctor.tvars.length; i++) ctorSub.set(ctor.tvars[i]!, typeArgs[i]!);
          }
          const expectedArgTypes = ctor.fields.map((f) => substituteKernelType(f, ctorSub));
          return {
            _tag: "Construct",
            ctor: expr.fn.name,
            ...(typeArgs ? { typeArgs } : {}),
            args: expr.args.map((a, i) => elaborateExpr(a, scope, expectedArgTypes[i])),
            span: expr.span,
          };
        }

        // 4. Recognize service operation calls: (Service.op args...)
        if (expr.fn._tag === "Var" && !isLocal(expr.fn.name) && serviceOps.has(expr.fn.name)) {
          const info = serviceOps.get(expr.fn.name)!;
          const svc = serviceDeclMap.get(info.service);
          const op = svc?.ops.find((o) => o.name === info.op);
          return {
            _tag: "Perform",
            service: info.service,
            op: info.op,
            args: expr.args.map((a, i) => elaborateExpr(a, scope, op?.params[i])),
            span: expr.span,
          };
        }

        // 5. Elaborate vector literals directly into kernel `List` terms when typed as `List<T>`.
        if (
          expr.fn._tag === "Var" &&
          expr.fn.name === "__vector" &&
          !isLocal("__vector") &&
          !definedNames.has("__vector")
        ) {
          const rawVecType = nodeTypes.get(expr.id);
          const appType = rawVecType ? toKernelType(rawVecType, scope.skolemMap) : expectedType;
          const listType =
            expectedType?._tag === "KList"
              ? expectedType
              : appType?._tag === "KList"
                ? appType
                : undefined;
          if (listType && !findUnsupportedKernelType(listType.elem)) {
            const elemHmType =
              expectedHmType?._tag === "TApp" &&
              expectedHmType.con._tag === "TCon" &&
              expectedHmType.con.name === "List"
                ? expectedHmType.args[0]
                : undefined;
            return {
              _tag: "List",
              elemType: listType.elem,
              elements: expr.args.map((a) => elaborateExpr(a, scope, listType.elem, elemHmType)),
              span: expr.span,
            };
          }
        }

        // 6. Elaborate `(succeed x)` directly into the kernel's `Pure` introduction form.
        if (
          expr.fn._tag === "Var" &&
          expr.fn.name === "succeed" &&
          !isLocal("succeed") &&
          !definedNames.has("succeed") &&
          expr.args.length === 1
        ) {
          const innerExp = expectedType?._tag === "KEffect" ? expectedType.success : undefined;
          return {
            _tag: "Pure",
            value: elaborateExpr(expr.args[0]!, scope, innerExp),
            span: expr.span,
          };
        }

        // 7. Closed-record `merge` elaborated directly to Let + Record + Field.
        if (
          expr.fn._tag === "Var" &&
          expr.fn.name === "merge" &&
          !isLocal("merge") &&
          !definedNames.has("merge")
        ) {
          const argKTypes = expr.args.map((a) => getExprType(a, scope.skolemMap));
          if (argKTypes.every((t) => t._tag === "KRecord")) {
            if (expr.args.length === 0) {
              return { _tag: "Record", fields: [], span: expr.span };
            }
            const letBindings: { name: string; type: KernelType; value: KernelTerm }[] = [];
            const fieldSource = new Map<string, string>();
            for (let i = 0; i < expr.args.length; i++) {
              const recType = argKTypes[i]! as Extract<KernelType, { _tag: "KRecord" }>;
              const tmp = freshTemp("merge");
              letBindings.push({
                name: tmp,
                type: recType,
                value: elaborateExpr(expr.args[i]!, scope, recType),
              });
              for (const f of recType.fields) {
                fieldSource.set(f.label, tmp);
              }
            }
            const recordTerm: KernelTerm = {
              _tag: "Record",
              fields: [...fieldSource.entries()]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([label, src]) => ({
                  label,
                  value: {
                    _tag: "Field",
                    record: { _tag: "Var", name: src, span: expr.span },
                    label,
                    span: expr.span,
                  },
                })),
              span: expr.span,
            };
            return wrapLets(letBindings, recordTerm, expr.span);
          }
        }

        // 8. Closed-record `select-keys` elaborated directly to Let + Record + Field.
        if (
          expr.fn._tag === "Var" &&
          expr.fn.name === "select-keys" &&
          !isLocal("select-keys") &&
          !definedNames.has("select-keys") &&
          expr.args.length === 2
        ) {
          const recType = getExprType(expr.args[0]!, scope.skolemMap);
          const keysArg = expr.args[1]!;
          if (
            recType._tag === "KRecord" &&
            keysArg._tag === "App" &&
            keysArg.fn._tag === "Var" &&
            keysArg.fn.name === "__vector"
          ) {
            const labels: string[] = [];
            let allLiteral = true;
            for (const keyExpr of keysArg.args) {
              if (keyExpr._tag === "Lit" && keyExpr.lit._tag === "LKeyword") {
                labels.push(keyExpr.lit.value.startsWith(":") ? keyExpr.lit.value.slice(1) : keyExpr.lit.value);
              } else if (keyExpr._tag === "Lit" && keyExpr.lit._tag === "LString") {
                labels.push(keyExpr.lit.value);
              } else {
                allLiteral = false;
                break;
              }
            }
            if (allLiteral) {
              const uniqueLabels = [...new Set(labels)].sort();
              const tmp = freshTemp("select");
              const recordTerm: KernelTerm = {
                _tag: "Record",
                fields: uniqueLabels.map((label) => ({
                  label,
                  value: {
                    _tag: "Field",
                    record: { _tag: "Var", name: tmp, span: expr.span },
                    label,
                    span: expr.span,
                  },
                })),
                span: expr.span,
              };
              return wrapLets(
                [{ name: tmp, type: recType, value: elaborateExpr(expr.args[0]!, scope, recType) }],
                recordTerm,
                expr.span,
              );
            }
          }
        }

        // 9. Numeric builtin inside a `$Numeric`-constrained function: dispatch via dictionary record.
        if (
          expr.fn._tag === "Var" &&
          !isLocal(expr.fn.name) &&
          !definedNames.has(expr.fn.name) &&
          expr.fn.name in NUMERIC_OPS &&
          scope.numDicts.size > 0
        ) {
          const op = expr.fn.name;
          const argTypes = expr.args.map((a) => getExprType(a, scope.skolemMap));
          const resType = getExprType(expr, scope.skolemMap);
          const dictVarName =
            argTypes.find((t): t is Extract<KernelType, { _tag: "KVar" }> =>
              t._tag === "KVar" && scope.numDicts.has(t.name),
            )?.name ??
            (resType._tag === "KVar" && scope.numDicts.has(resType.name) ? resType.name : undefined);
          if (dictVarName) {
            const active = scope.numDicts.get(dictVarName)!;
            if (active.ops.has(op)) {
              const spec = NUMERIC_OPS[op]!;
              const args = expr.args.map((a, i) => {
                const at = argTypes[i]!;
                const elabArg = elaborateExpr(a, scope);
                if (at._tag === "KInt" && active.ops.has("fromInt")) {
                  return {
                    _tag: "App" as const,
                    fn: {
                      _tag: "Field" as const,
                      record: { _tag: "Var" as const, name: active.paramName, span: a.span },
                      label: "fromInt",
                      span: a.span,
                    },
                    args: [elabArg],
                    span: a.span,
                  };
                }
                return elabArg;
              });
              return {
                _tag: "App",
                fn: {
                  _tag: "Field",
                  record: { _tag: "Var", name: active.paramName, span: expr.fn.span },
                  label: spec.label,
                  span: expr.fn.span,
                },
                args,
                span: expr.span,
              };
            }
          }
        }

        // 10. Calls to constrained polymorphic `Def` / `Let` bindings (`$Numeric` + typeclass):
        //     pass explicit dictionary arguments through one unified mechanism.
        if (expr.fn._tag === "Var") {
          const name = expr.fn.name;
          const poly =
            scope.localPoly.get(name) ?? (!isLocal(name) ? polyDecls.get(name) : undefined);
          if (poly?.dictParams && poly.dictParams.length > 0) {
            const concrete = rawFnType
              ? toKernelType(rawFnType, scope.skolemMap)
              : KFun(
                  expr.args.map((a) => getExprType(a, scope.skolemMap, scope.locals)),
                  getExprType(expr, scope.skolemMap, scope.locals),
                );
            const typeArgs =
              poly.tvars.length > 0
                ? extractTypeArgs(poly.body, poly.tvars, concrete)
                : [];
            if (typeArgs !== undefined) {
              const sub = new Map<string, KernelType>();
              for (let i = 0; i < poly.tvars.length; i++) sub.set(poly.tvars[i]!, typeArgs[i]!);
              const dictTerms = buildCallDictArgs(poly, expr.fn, sub, scope);
              if (dictTerms) {
                const instBody = substituteKernelType(poly.body, sub);
                const paramExp = instBody._tag === "KFun" ? instBody.params : [];
                const calleeRef: KernelTerm = {
                  _tag: "Var",
                  name,
                  ...(typeArgs.length > 0 ? { typeArgs } : {}),
                  span: expr.fn.span,
                };
                if (poly.dictWrappedOnly) {
                  return {
                    _tag: "App",
                    fn: { _tag: "App", fn: calleeRef, args: dictTerms, span: expr.fn.span },
                    args: expr.args.map((a, i) => elaborateExpr(a, scope, paramExp[i])),
                    span: expr.span,
                  };
                }
                return {
                  _tag: "App",
                  fn: calleeRef,
                  args: [
                    ...dictTerms,
                    ...expr.args.map((a, i) => elaborateExpr(a, scope, paramExp[i])),
                  ],
                  span: expr.span,
                };
              }
            }
          }
        }

        // 11. Polymorphic & variadic builtin calls (`=`, `!=`, `reverse`, `conj`, `str`, `format`, ...).
        if (
          expr.fn._tag === "Var" &&
          !isLocal(expr.fn.name) &&
          !definedNames.has(expr.fn.name) &&
          !ctorSet.has(expr.fn.name) &&
          !serviceOps.has(expr.fn.name) &&
          KERNEL_BUILTINS.has(expr.fn.name)
        ) {
          const sig = KERNEL_BUILTINS.get(expr.fn.name)!;
          if (sig.rule.kind === "scheme" && sig.rule.tvars.length > 0 && !sig.rule.numericVars) {
            const argTypes = expr.args.map((a) => getExprType(a, scope.skolemMap, scope.locals));
            // For equality `=` / `!=`, if one arg is Int and the other is Float, join to Float;
            // if both args are distinct keyword types, join to Keyword.
            const isKeywordType = (t: KernelType | undefined): boolean =>
              t !== undefined &&
              (t._tag === "KKeyword" || (t._tag === "KLiteral" && t.kind === "keyword"));
            if (
              (expr.fn.name === "=" || expr.fn.name === "!=") &&
              argTypes.length === 2 &&
              ((argTypes[0]?._tag === "KInt" && argTypes[1]?._tag === "KFloat") ||
                (argTypes[0]?._tag === "KFloat" && argTypes[1]?._tag === "KInt"))
            ) {
              argTypes[0] = KFloat;
              argTypes[1] = KFloat;
            } else if (
              (expr.fn.name === "=" || expr.fn.name === "!=") &&
              argTypes.length === 2 &&
              isKeywordType(argTypes[0]) &&
              isKeywordType(argTypes[1]) &&
              !kernelTypesEqual(argTypes[0]!, argTypes[1]!)
            ) {
              argTypes[0] = KKeyword;
              argTypes[1] = KKeyword;
            }
            const callFnType =
              rawFnType && rawFnType._tag !== "TVariadic"
                ? toKernelType(rawFnType, scope.skolemMap)
                : KFun(argTypes, getExprType(expr, scope.skolemMap, scope.locals));
            const polyCall = tryPolyBuiltinCall(expr.fn.name, callFnType);
            if (polyCall) {
              const expectedParams = polyCall.instType._tag === "KFun" ? polyCall.instType.params : [];
              return {
                _tag: "App",
                fn: { _tag: "Var", name: expr.fn.name, typeArgs: polyCall.typeArgs, span: expr.fn.span },
                args: expr.args.map((a, i) => elaborateExpr(a, scope, expectedParams[i])),
                span: expr.span,
              };
            }
          }

          // Multi-arity `str`: lower via polymorphic 1-arg `str : forall a0. (a0) -> String`
          // and `join : (List<String>, String) -> String` so any mix of arities and argument
          // types within one module checks against a single valid kernel builtin signature.
          if (expr.fn.name === "str") {
            const argTypes = expr.args.map((a) => getExprType(a, scope.skolemMap, scope.locals));
            if (!argTypes.some(findUnsupportedKernelType)) {
              if (expr.args.length === 0) {
                return { _tag: "String", value: "", span: expr.span };
              }
              const strUnarySig = KForall(["a0"], KFun([KVar("a0")], KString));
              if (!("str" in externals)) {
                externals["str"] = strUnarySig;
              }
              const curStr = externals["str"];
              if (curStr?._tag === "KForall" && curStr.tvars.length === 1) {
                const toStr = (a: CoreExpr, at: KernelType): KernelTerm =>
                  at._tag === "KString"
                    ? elaborateExpr(a, scope, KString)
                    : {
                        _tag: "App",
                        fn: { _tag: "Var", name: "str", typeArgs: [at], span: expr.fn.span },
                        args: [elaborateExpr(a, scope, at)],
                        span: a.span,
                      };
                if (expr.args.length === 1) {
                  return {
                    _tag: "App",
                    fn: { _tag: "Var", name: "str", typeArgs: [argTypes[0]!], span: expr.fn.span },
                    args: [elaborateExpr(expr.args[0]!, scope, argTypes[0]!)],
                    span: expr.span,
                  };
                }
                registerExternalIfAllowed("join", KFun([KList(KString), KString], KString));
                return {
                  _tag: "App",
                  fn: { _tag: "Var", name: "join", span: expr.fn.span },
                  args: [
                    {
                      _tag: "List",
                      elemType: KString,
                      elements: expr.args.map((a, i) => toStr(a, argTypes[i]!)),
                      span: expr.span,
                    },
                    { _tag: "String", value: "", span: expr.span },
                  ],
                  span: expr.span,
                };
              }
            }
          }

          // Monomorphic / numeric / variadic builtin call-site specialization.
          if (!nodeTypes.has(expr.fn.id) || nodeTypes.get(expr.fn.id)?._tag === "TVariadic") {
            const argTypes = expr.args.map((a) => getExprType(a, scope.skolemMap, scope.locals));
            registerExternalIfAllowed(
              expr.fn.name,
              KFun(argTypes, getExprType(expr, scope.skolemMap, scope.locals)),
            );
          }
        }

        // 12. General function application: propagate expected parameter types (including HM Optional fields).
        const fnKType = rawFnType ? toKernelType(rawFnType, scope.skolemMap) : undefined;
        const paramKTypes = fnKType?._tag === "KFun" ? fnKType.params : [];
        const paramHmTypes = peelHmFunParams(rawFnType, expr.args.length);
        return {
          _tag: "App",
          fn: elaborateExpr(expr.fn, scope),
          args: expr.args.map((a, i) => elaborateExpr(a, scope, paramKTypes[i], paramHmTypes[i])),
          span: expr.span,
        };
      }

      case "Let": {
        const build = (idx: number, curScope: ElabScope): KernelTerm => {
          if (idx >= expr.bindings.length) {
            return elaborateExpr(expr.body, curScope, expectedType, expectedHmType);
          }
          const b = expr.bindings[idx]!;
          const rawBindType = nodeTypes.get(b.expr.id);
          const bType = rawBindType
            ? toKernelType(rawBindType, curScope.skolemMap)
            : getNodeType(b.expr.id, curScope.skolemMap);

          // Determine free type variables eligible for let-generalization (not free in outer scope).
          const outerFree = new Set<string>();
          for (const lt of curScope.locals.values()) collectFreeKernelVars(lt, new Set(), outerFree);
          const classDictParams = buildClassDictParams(evidence?.bindings.get(b.id), curScope.skolemMap);
          const candidateSet = new Set<string>(
            findUnsupportedKernelType(bType) ? [] : [...collectFreeKernelVars(bType)].filter((v) => !outerFree.has(v)),
          );
          for (const dp of classDictParams) {
            if (!findUnsupportedKernelType(dp.paramType)) {
              for (const v of collectFreeKernelVars(dp.paramType)) {
                if (!outerFree.has(v)) candidateSet.add(v);
              }
            }
          }
          const candidateVars = [...candidateSet];

          const shadowed = new Set([...curScope.locals.keys(), ...definedNames]);
          const numericDicts: Extract<DictParamSpec, { kind: "numeric" }>[] =
            b.expr._tag === "Lam" && !b.expr.restParam && candidateVars.length > 0
              ? detectNumericDictVars(b.expr, candidateVars, curScope.skolemMap, shadowed).map((nd) => ({
                  kind: "numeric" as const,
                  tvar: nd.tvar,
                  ops: nd.ops,
                  paramName: `__num_${nd.tvar}`,
                  paramType: buildNumericDictType(KVar(nd.tvar), nd.ops),
                }))
              : [];
          const dictParams: DictParamSpec[] = [...numericDicts, ...classDictParams];
          const dictWrappedOnly =
            dictParams.length > 0 && !(b.expr._tag === "Lam" && !b.expr.restParam && bType._tag === "KFun");

          const { body: valTerm, finalType } = elaborateConstrainedBody(
            b.expr,
            bType,
            rawBindType,
            dictParams,
            curScope,
          );

          const nextLocals = new Map(curScope.locals);
          nextLocals.set(b.name, candidateVars.length > 0 ? KForall(candidateVars, finalType) : finalType);
          const nextLocalPoly = new Map(curScope.localPoly);
          if (candidateVars.length > 0 || dictParams.length > 0) {
            nextLocalPoly.set(b.name, {
              ownerNodeId: b.id,
              tvars: candidateVars,
              body: bType,
              ...(dictParams.length > 0 ? { dictParams } : {}),
              ...(dictWrappedOnly ? { dictWrappedOnly } : {}),
            });
          } else {
            nextLocalPoly.delete(b.name);
          }
          const nextVariadic = new Map(curScope.variadicLocals);
          if (b.expr._tag === "Lam" && b.expr.restParam !== undefined) {
            nextVariadic.set(b.name, b.expr.params.length);
          } else {
            nextVariadic.delete(b.name);
          }
          const nextScope: ElabScope = {
            ...curScope,
            locals: nextLocals,
            localPoly: nextLocalPoly,
            variadicLocals: nextVariadic,
          };

          return {
            _tag: "Let",
            name: b.name,
            ...(candidateVars.length > 0 ? { tvars: candidateVars } : {}),
            type: finalType,
            value: valTerm,
            body: build(idx + 1, nextScope),
            span: b.span,
          };
        };
        return build(0, scope);
      }

      case "If": {
        const rawIfType = nodeTypes.get(expr.id);
        const ifType = rawIfType ? toKernelType(rawIfType, scope.skolemMap) : expectedType;
        const branchExpected =
          expectedType?._tag === "KEffect"
            ? expectedType
            : ifType?._tag === "KEffect"
              ? ifType
              : expectedType ?? ifType;
        return {
          _tag: "If",
          cond: elaborateExpr(expr.cond, scope, KBool),
          then: elaborateExpr(expr.then, scope, branchExpected, expectedHmType),
          else_: elaborateExpr(expr.else_, scope, branchExpected, expectedHmType),
          span: expr.span,
        };
      }

      case "Record": {
        const expRecordK =
          expectedType?._tag === "KRecord"
            ? expectedType
            : (() => {
                const nt = nodeTypes.get(expr.id);
                if (!nt) return undefined;
                const kt = toKernelType(nt, scope.skolemMap);
                return kt._tag === "KRecord" ? kt : undefined;
              })();
        const expKMap = new Map((expRecordK?.fields ?? []).map((f) => [f.label, f.type]));
        const expHmFields =
          expectedHmType?._tag === "TRow"
            ? new Map(
                [...flattenRow(expectedHmType.row).fields.entries()].map(([k, v]) => [
                  k.startsWith(":") ? k.slice(1) : k,
                  v,
                ]),
              )
            : new Map<string, Type>();

        const presentLabels = new Set<string>();
        const fields: { label: string; value: KernelTerm }[] = [];

        for (const f of expr.fields) {
          const label = f.label.startsWith(":") ? f.label.slice(1) : f.label;
          presentLabels.add(label);
          const expHmField = expHmFields.get(label);
          const expKField = expKMap.get(label);

          if (
            expHmField?._tag === "TApp" &&
            expHmField.con._tag === "TCon" &&
            expHmField.con.name === "Optional" &&
            expHmField.args.length === 1
          ) {
            const innerHm = expHmField.args[0]!;
            const innerK = toKernelType(innerHm, scope.skolemMap);
            const optK = KApp("Option", [innerK]);
            const actualValK = getExprType(f.value, scope.skolemMap);
            if (actualValK._tag === "KApp" && actualValK.con === "Option") {
              fields.push({
                label,
                value: elaborateExpr(f.value, scope, optK),
              });
            } else {
              fields.push({
                label,
                value: {
                  _tag: "Construct",
                  ctor: "Some",
                  typeArgs: [innerK],
                  args: [elaborateExpr(f.value, scope, innerK, innerHm)],
                  span: f.value.span,
                },
              });
            }
          } else {
            fields.push({
              label,
              value: elaborateExpr(f.value, scope, expKField, expHmField),
            });
          }
        }

        // Fill omitted `Optional<T>` record fields with explicit `None[T]`.
        for (const [label, expHmField] of expHmFields) {
          if (
            !presentLabels.has(label) &&
            expHmField._tag === "TApp" &&
            expHmField.con._tag === "TCon" &&
            expHmField.con.name === "Optional" &&
            expHmField.args.length === 1
          ) {
            const innerK = toKernelType(expHmField.args[0]!, scope.skolemMap);
            fields.push({
              label,
              value: {
                _tag: "Construct",
                ctor: "None",
                typeArgs: [innerK],
                args: [],
                span: expr.span,
              },
            });
          }
        }

        return {
          _tag: "Record",
          fields,
          span: expr.span,
        };
      }

      case "Get":
        if (expr.key !== undefined) {
          return {
            _tag: "Unsupported",
            construct: "Get(dynamic-key)",
            reason: "Dynamic map lookup is not supported in the kernel core IR.",
            span: expr.span,
          };
        }
        return {
          _tag: "Field",
          record: elaborateExpr(expr.record, scope),
          label: expr.label.startsWith(":") ? expr.label.slice(1) : expr.label,
          span: expr.span,
        };

      case "Match": {
        const resultType = getNodeType(expr.id, scope.skolemMap);
        const scrutType = getExprType(expr.scrutinee, scope.skolemMap);

        // Single-arm irrefutable `PData` destructure (e.g., `let` map/vector destructuring)
        // lowers directly to explicit `Let` + `Field` / `nth` / `rest`.
        const firstArm = expr.arms.length === 1 ? expr.arms[0] : undefined;
        if (firstArm && firstArm.pattern._tag === "PData") {
          const syn = firstArm.pattern.syntax;
          if (
            syn._tag === "Map" ||
            syn._tag === "Vector" ||
            (syn._tag === "Sym" && (/^[a-z_$]/.test(syn.name) && syn.name !== "nil"))
          ) {
            const scrutTmp = freshTemp("scrut");
            const desugared = desugarDataPattern(syn, scrutTmp, scrutType, expr.span);
            if (desugared.ok) {
              const armLocals = new Map(scope.locals);
              const armLocalPoly = new Map(scope.localPoly);
              const armVariadic = new Map(scope.variadicLocals);
              armLocals.set(scrutTmp, scrutType);
              for (const b of desugared.bindings) {
                armLocals.set(b.name, b.type);
                armLocalPoly.delete(b.name);
                armVariadic.delete(b.name);
              }
              const armScope: ElabScope = {
                ...scope,
                locals: armLocals,
                localPoly: armLocalPoly,
                variadicLocals: armVariadic,
              };
              const bodyTerm = elaborateExpr(firstArm.body, armScope, resultType);
              return wrapLets(
                [
                  {
                    name: scrutTmp,
                    type: scrutType,
                    value: elaborateExpr(expr.scrutinee, scope, scrutType),
                  },
                  ...desugared.bindings,
                ],
                bodyTerm,
                expr.span,
              );
            }
          }
        }

        return {
          _tag: "Match",
          scrutinee: elaborateExpr(expr.scrutinee, scope),
          resultType,
          arms: expr.arms.map((arm) => {
            if (arm.pattern._tag === "PCon") {
              const ctor = resolveCtor(arm.pattern.name, scrutType);
              const armLocals = new Map(scope.locals);
              const armLocalPoly = new Map(scope.localPoly);
              const armVariadic = new Map(scope.variadicLocals);
              const fieldTypes = computeCtorFieldTypes(ctor, scrutType);
              for (let i = 0; i < arm.pattern.vars.length; i++) {
                const v = arm.pattern.vars[i]!;
                armLocals.set(v, fieldTypes[i] ?? KUnit);
                armLocalPoly.delete(v);
                armVariadic.delete(v);
              }
              const armScope: ElabScope = {
                ...scope,
                locals: armLocals,
                localPoly: armLocalPoly,
                variadicLocals: armVariadic,
              };
              return {
                pattern: {
                  _tag: "PCon" as const,
                  ctor: arm.pattern.name,
                  binders: arm.pattern.vars.map((name) => ({ name })),
                },
                body: elaborateExpr(arm.body, armScope, resultType),
              };
            }

            if (arm.pattern._tag === "PWild") {
              return {
                pattern: { _tag: "PWild" as const },
                body: elaborateExpr(arm.body, scope, resultType),
              };
            }

            // Nested constructor `PData` pattern, e.g. `(Circle {:radius radius})`.
            if (arm.pattern._tag === "PData") {
              const syn = arm.pattern.syntax;
              const ctorName =
                syn._tag === "List" && syn.items[0]?._tag === "Sym" && /^[A-Z]/.test(syn.items[0].name)
                  ? syn.items[0].name
                  : syn._tag === "Sym" && /^[A-Z]/.test(syn.name)
                    ? syn.name
                    : undefined;
              const ctor = ctorName ? resolveCtor(ctorName, scrutType) : undefined;
              if (ctorName && ctor) {
                const argPats = syn._tag === "List" ? syn.items.slice(1) : [];
                const fieldTypes = computeCtorFieldTypes(ctor, scrutType);
                if (argPats.length === ctor.fields.length && fieldTypes.length === ctor.fields.length) {
                  const binders: { name: string }[] = [];
                  const extraBindings: { name: string; type: KernelType; value: KernelTerm }[] = [];
                  let ok = true;
                  for (let i = 0; i < argPats.length; i++) {
                    const pat = argPats[i]!;
                    const ft = fieldTypes[i]!;
                    if (pat._tag === "Sym" && pat.name === "_") {
                      binders.push({ name: freshTemp("wild") });
                    } else if (pat._tag === "Sym" && /^[a-z_$]/.test(pat.name) && pat.name !== "nil") {
                      binders.push({ name: pat.name });
                    } else {
                      const tmp = freshTemp("pat");
                      binders.push({ name: tmp });
                      const sub = desugarDataPattern(pat, tmp, ft, expr.span);
                      if (!sub.ok) {
                        ok = false;
                        break;
                      }
                      extraBindings.push(...sub.bindings);
                    }
                  }
                  if (ok) {
                    const armLocals = new Map(scope.locals);
                    const armLocalPoly = new Map(scope.localPoly);
                    const armVariadic = new Map(scope.variadicLocals);
                    for (let i = 0; i < binders.length; i++) {
                      const bn = binders[i]!.name;
                      armLocals.set(bn, fieldTypes[i]!);
                      armLocalPoly.delete(bn);
                      armVariadic.delete(bn);
                    }
                    for (const b of extraBindings) {
                      armLocals.set(b.name, b.type);
                      armLocalPoly.delete(b.name);
                      armVariadic.delete(b.name);
                    }
                    const armScope: ElabScope = {
                      ...scope,
                      locals: armLocals,
                      localPoly: armLocalPoly,
                      variadicLocals: armVariadic,
                    };
                    const bodyTerm = elaborateExpr(arm.body, armScope, resultType);
                    return {
                      pattern: {
                        _tag: "PCon" as const,
                        ctor: ctorName,
                        binders,
                      },
                      body: wrapLets(extraBindings, bodyTerm, expr.span),
                    };
                  }
                }
              }
            }

            return {
              pattern: {
                _tag: "PUnsupported" as const,
                construct: arm.pattern._tag,
                reason: `Match pattern '${arm.pattern._tag}' is not supported in the kernel core IR.`,
                ...(arm.pattern._tag === "PVariant" && arm.pattern.span
                  ? { span: arm.pattern.span }
                  : { span: expr.span }),
              },
              body: elaborateExpr(arm.body, scope, resultType),
            };
          }),
          span: expr.span,
        };
      }

      case "EffectDo": {
        let stepScope = scope;
        const steps = expr.bindings.map((b) => {
          const effType = getNodeType(b.expr.id, stepScope.skolemMap);
          const boundType = effType._tag === "KEffect" ? effType.success : effType;
          const effect = elaborateExpr(b.expr, stepScope);
          const nextLocals = new Map(stepScope.locals);
          nextLocals.set(b.name, boundType);
          const nextLocalPoly = new Map(stepScope.localPoly);
          nextLocalPoly.delete(b.name);
          const nextVariadic = new Map(stepScope.variadicLocals);
          nextVariadic.delete(b.name);
          stepScope = {
            ...stepScope,
            locals: nextLocals,
            localPoly: nextLocalPoly,
            variadicLocals: nextVariadic,
          };
          return {
            kind: "bind" as const,
            name: b.name,
            type: boundType,
            effect,
            span: b.span,
          };
        });
        const rawBody = elaborateExpr(expr.body, stepScope);
        const bodyNodeType = getNodeType(expr.body.id, stepScope.skolemMap);
        const body: KernelTerm =
          bodyNodeType._tag === "KEffect"
            ? rawBody
            : { _tag: "Pure", value: rawBody, span: expr.body.span };
        return {
          _tag: "Do",
          steps,
          body,
          span: expr.span,
        };
      }

      case "EffectFail": {
        const failType = getNodeType(expr.id, scope.skolemMap);
        const expectedSuccess = expectedType?._tag === "KEffect" ? expectedType.success : undefined;
        const successType =
          failType._tag === "KEffect"
            ? failType.success._tag === "KVar" && expectedSuccess && expectedSuccess._tag !== "KVar"
              ? expectedSuccess
              : failType.success
            : expectedSuccess ??
              KUnsupported(
                "EffectFail",
                "Fail expression did not have an operational Effect type.",
              );
        const expectedPayload = errors[expr.errorName];
        return {
          _tag: "Fail",
          errorName: expr.errorName,
          payload: elaborateExpr(expr.payload, scope, expectedPayload),
          successType,
          span: expr.span,
        };
      }

      case "EffectCatch": {
        if (expr.arms.length > 1 || expr.errorName === "_") {
          return {
            _tag: "Unsupported",
            construct: "EffectCatch",
            reason: "Multi-arm or wildcard catch forms are not yet supported in the kernel core IR.",
            span: expr.span,
          };
        }
        const arm = expr.arms[0];
        const binderName = arm?.binding.name ?? expr.binding.name;
        const binderType = errors[expr.errorName] ?? getNodeType(expr.binding.id, scope.skolemMap);
        const handlerLocals = new Map(scope.locals);
        handlerLocals.set(binderName, binderType);
        const handlerLocalPoly = new Map(scope.localPoly);
        handlerLocalPoly.delete(binderName);
        const handlerVariadic = new Map(scope.variadicLocals);
        handlerVariadic.delete(binderName);
        const handlerScope: ElabScope = {
          ...scope,
          locals: handlerLocals,
          localPoly: handlerLocalPoly,
          variadicLocals: handlerVariadic,
        };
        const handlerTerm = elaborateExpr(expr.handler, handlerScope);
        const handlerType = getNodeType(expr.handler.id, scope.skolemMap);
        const handlerEff: KernelTerm =
          handlerType._tag === "KEffect"
            ? handlerTerm
            : { _tag: "Pure", value: handlerTerm, span: expr.handler.span };
        return {
          _tag: "Catch",
          body: elaborateExpr(expr.body, scope),
          errorName: expr.errorName,
          binder: binderName,
          binderType,
          handler: handlerEff,
          span: expr.span,
        };
      }

      case "Ascribe": {
        const rawAscribeType = nodeTypes.get(expr.id);
        const ascribeKType = rawAscribeType
          ? toKernelType(rawAscribeType, scope.skolemMap)
          : expectedType;
        return elaborateExpr(expr.expr, scope, ascribeKType, rawAscribeType ?? expectedHmType);
      }

      case "DSLForm": {
        const rawFormType = nodeTypes.get(expr.id);
        const formKType = rawFormType ? toKernelType(rawFormType, scope.skolemMap) : undefined;
        if (
          isDeclarativeSlotFormNode(expr) &&
          formKType?._tag === "KCon" &&
          formKType.name === "Declaration" &&
          expr.children.length > 0 &&
          expr.children.every((c) => c.expectedType !== undefined)
        ) {
          return {
            _tag: "Declare",
            form: expr.name,
            slots: expr.children.map((c) => {
              const slotType = toKernelType(c.expectedType!, scope.skolemMap);
              return {
                name: c.slotName,
                type: slotType,
                value: elaborateExpr(c.expr, scope, slotType, c.expectedType),
                span: c.expr.span,
              };
            }),
            span: expr.span,
          };
        }
        return {
          _tag: "Unsupported",
          construct: "DSLForm",
          reason: `DSL form '${expr.name}' has unchecked hooks or no verified kernel proof term.`,
          span: expr.span,
        };
      }

      default:
        return {
          _tag: "Unsupported",
          construct: expr._tag,
          reason: `Expression '${expr._tag}' is not supported in the kernel core IR.`,
          span: expr.span,
        };
    }
  };

  /** Instantiate a constructor's field types against `scrutType`. */
  const computeCtorFieldTypes = (
    ctor: KernelCtorDecl | undefined,
    scrutType: KernelType,
  ): readonly KernelType[] => {
    if (!ctor) return [];
    const existentials = new Set(ctor.existentials ?? []);
    const nonExistentials = new Set((ctor.tvars ?? []).filter((v) => !existentials.has(v)));
    const matched = matchGadtReturn(scrutType, ctor.returnType, nonExistentials, new Map());
    if (!matched) return ctor.fields;
    return ctor.fields.map((f) => substituteKernelType(f, matched.ctorSubst));
  };

  // Pass 2: elaborate value definitions, layers, and top-level expressions.
  let topExprIdx = 0;
  for (const expr of program) {
    if (expr._tag === "Def") {
      const rawDeclHm = nodeTypes.get(expr.id) ?? nodeTypes.get(expr.expr.id);
      const declType = rawDeclHm
        ? hmTypeToKernelType(rawDeclHm)
        : getNodeType(expr.expr.id);
      const rawBodyHm = nodeTypes.get(expr.expr.id);
      const skolemMap =
        expr.signature && rawBodyHm
          ? buildSkolemToVarMap(declType, hmTypeToKernelType(rawBodyHm))
          : new Map<string, KernelType>();
      const poly = polyDecls.get(expr.name);
      const dictParams = poly?.dictParams ?? [];
      const tvars =
        poly !== undefined
          ? [...poly.tvars]
          : findUnsupportedKernelType(declType)
            ? []
            : [...collectFreeKernelVars(declType)];

      const { body, finalType: finalDeclType } = elaborateConstrainedBody(
        expr.expr,
        declType,
        rawDeclHm,
        dictParams,
        emptyElabScope(skolemMap),
        dictParams.length > 0
          ? { name: expr.name, tvars, dictParamNames: dictParams.map((p) => p.paramName) }
          : undefined,
      );

      const valueDecl: KernelValueDecl = {
        _tag: "KValueDecl",
        name: expr.name,
        ...(tvars.length > 0 ? { tvars } : {}),
        type: finalDeclType,
        body,
        span: expr.span,
      };
      pushDecl(valueDecl, expr);
    } else if (expr._tag === "Instance") {
      const cls = classDecls.get(expr.className);
      const instMeta = instanceByExpr.get(expr.id);
      if (!cls || !instMeta) {
        pushDecl(
          {
            _tag: "KUnsupportedDecl",
            construct: "Instance",
            name: expr.className,
            reason: `Type class '${expr.className}' is not declared in this module.`,
            span: expr.span,
          },
          expr,
        );
        continue;
      }

      const superEvs = evidence?.instanceSupers.get(expr.id);
      if (cls.supers.length > 0 && (!superEvs || superEvs.length !== cls.supers.length)) {
        pushDecl(
          {
            _tag: "KUnsupportedDecl",
            construct: "Instance(missing-superclass)",
            name: expr.className,
            reason: `Superclass dictionary evidence is unavailable for instance '${expr.className}'.`,
            span: expr.span,
          },
          expr,
        );
        continue;
      }

      const instLocals = new Map<string, KernelType>();
      const instClassDicts = new Map<string, string>();
      const ctxKernelParams: KernelParam[] = [];
      for (const spec of instMeta.contextDictParams) {
        ctxKernelParams.push({ name: spec.paramName, type: spec.paramType });
        instLocals.set(spec.paramName, spec.paramType);
        instClassDicts.set(`${spec.ownerNodeId}:${spec.paramIndex}`, spec.paramName);
      }
      const instScope: ElabScope = {
        ...emptyElabScope(),
        locals: instLocals,
        classDictParams: instClassDicts,
      };

      const recordFields: { label: string; value: KernelTerm }[] = [
        { label: `$class_${expr.className}`, value: { _tag: "Unit", span: expr.span } },
      ];
      let superFailed = false;
      for (let i = 0; i < cls.supers.length; i++) {
        const sup = cls.supers[i]!;
        const supTerm = buildEvidenceTerm(superEvs![i]!, instScope, expr.span);
        if (!supTerm) {
          superFailed = true;
          break;
        }
        recordFields.push({ label: `$super_${sup.className}`, value: supTerm });
      }
      if (superFailed) {
        pushDecl(
          {
            _tag: "KUnsupportedDecl",
            construct: "Instance(superclass-evidence)",
            name: expr.className,
            reason: `Could not elaborate superclass dictionary for instance '${expr.className}'.`,
            span: expr.span,
          },
          expr,
        );
        continue;
      }

      for (const impl of expr.methods) {
        const expectedMethodType = instMeta.methodTypes.get(impl.name);
        if (!expectedMethodType) continue;
        recordFields.push({
          label: impl.name,
          value: elaborateExpr(impl.expr, instScope, expectedMethodType),
        });
      }
      recordFields.sort((a, b) => a.label.localeCompare(b.label));

      const dictRecord: KernelTerm = { _tag: "Record", fields: recordFields, span: expr.span };
      const body: KernelTerm =
        ctxKernelParams.length > 0
          ? { _tag: "Lam", params: ctxKernelParams, body: dictRecord, span: expr.span }
          : dictRecord;
      const allTvars = [...instMeta.tvars, ...instMeta.extraTvars];
      pushDecl(
        {
          _tag: "KValueDecl",
          name: instMeta.dictName,
          ...(allTvars.length > 0 ? { tvars: allTvars } : {}),
          type: instMeta.declType,
          body,
          span: expr.span,
        },
        expr,
      );
    } else if (expr._tag === "DefLayer") {
      const svcDecl = expr.body.kind === "provide" ? serviceDeclMap.get(expr.body.service) : undefined;
      const opByName = svcDecl ? new Map(svcDecl.ops.map((o) => [o.name, o])) : undefined;
      const canElaborateLayer =
        expr.body.kind === "provide" &&
        svcDecl !== undefined &&
        opByName !== undefined &&
        expr.body.methods.every((m) => opByName.has(m.name));

      if (!canElaborateLayer || expr.body.kind !== "provide") {
        pushDecl(
          {
            _tag: "KUnsupportedDecl",
            construct: "DefLayer",
            name: expr.name,
            reason: "Layer composition or helper methods are not yet checked by the kernel.",
            span: expr.span,
          },
          expr,
        );
        continue;
      }

      const rawLayerType = nodeTypes.get(expr.id);
      const layerParts = rawLayerType ? extractLayer(rawLayerType) : undefined;
      const layerErrors = layerParts ? [...layerParts.errors.keys()].sort() : [];
      const layerReqs = layerParts ? [...layerParts.requirements.keys()].sort() : [];

      let layerScope = emptyElabScope();
      const setupSteps: KernelDoStep[] = [];
      for (const step of expr.body.setup) {
        const rawStepType = getNodeType(step.binding.expr.id);
        if (step.kind === "let") {
          const valTerm = elaborateExpr(step.binding.expr, layerScope, rawStepType);
          setupSteps.push({
            kind: "let",
            name: step.binding.name,
            type: rawStepType,
            value: valTerm,
            span: step.binding.span,
          });
          const nextLocals = new Map(layerScope.locals);
          nextLocals.set(step.binding.name, rawStepType);
          layerScope = { ...layerScope, locals: nextLocals };
        } else {
          const boundType = rawStepType._tag === "KEffect" ? rawStepType.success : rawStepType;
          const effTerm = elaborateExpr(
            step.binding.expr,
            layerScope,
            KEffect(boundType, layerErrors, layerReqs),
          );
          setupSteps.push({
            kind: "bind",
            name: step.binding.name,
            type: boundType,
            effect: effTerm,
            span: step.binding.span,
          });
          const nextLocals = new Map(layerScope.locals);
          nextLocals.set(step.binding.name, boundType);
          layerScope = { ...layerScope, locals: nextLocals };
        }
      }

      const methods: KernelLayerMethod[] = expr.body.methods.map((m) => {
        const op = opByName!.get(m.name)!;
        const mParams: KernelParam[] = (m.params ?? []).map((p, i) => ({
          name: p.name,
          type: op.params[i] ?? getNodeType(p.id),
        }));
        const methodLocals = new Map(layerScope.locals);
        for (const p of mParams) methodLocals.set(p.name, p.type);
        const methodScope: ElabScope = { ...layerScope, locals: methodLocals };
        const expectedRet =
          op.result._tag === "KEffect"
            ? KEffect(op.result.success, op.result.errors, [...op.result.requirements, ...layerReqs])
            : KEffect(op.result, [], layerReqs);
        return {
          name: m.name,
          params: mParams,
          body: elaborateExpr(m.body, methodScope, expectedRet),
          span: m.span,
        };
      });

      const layerDecl: KernelLayerDecl = {
        _tag: "KLayerDecl",
        name: expr.name,
        service: expr.body.service,
        ...(setupSteps.length > 0 ? { setup: setupSteps } : {}),
        methods,
        ...(layerErrors.length > 0 ? { errors: layerErrors } : {}),
        ...(layerReqs.length > 0 ? { requirements: layerReqs } : {}),
        span: expr.span,
      };
      pushDecl(layerDecl, expr);
    } else if (
      expr._tag !== "TypeDef" &&
      expr._tag !== "DefService" &&
      expr._tag !== "DefClass"
    ) {
      const rawExprHm = nodeTypes.get(expr.id);
      const exprType = rawExprHm ? hmTypeToKernelType(rawExprHm) : getNodeType(expr.id);
      const tvars = findUnsupportedKernelType(exprType) ? [] : [...collectFreeKernelVars(exprType)];
      const valueDecl: KernelValueDecl = {
        _tag: "KValueDecl",
        name: `__expr_${topExprIdx++}`,
        ...(tvars.length > 0 ? { tvars } : {}),
        type: exprType,
        body: elaborateExpr(expr, emptyElabScope(), exprType, rawExprHm),
        span: expr.span,
      };
      pushDecl(valueDecl, expr);
    }
  }

  return {
    name: options?.moduleName ?? "elaborated",
    profile: options?.profile ?? KERNEL_PROFILE,
    ...(Object.keys(errors).length > 0 ? { errors } : {}),
    ...(Object.keys(externals).length > 0 ? { externals } : {}),
    decls,
  };
}
