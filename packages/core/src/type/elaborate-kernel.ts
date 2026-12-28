/**
 * RFC 0022 Stage 1: Elaboration bridge from Forma HM `CoreExpr[]` + `NodeTypeMap`
 * to a self-contained, fail-closed `KernelModule`.
 *
 * Lives under `packages/core/src/type/` so the trusted kernel checker under
 * `packages/core/src/kernel/` depends on zero inference-engine internals.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { CoreExpr, TypeExpr } from "./core-expr.js";
import type { NodeTypeMap } from "./context.js";
import { extractOperationalEffect, hasSetVariable, isSetVariableName } from "./effect-sets.js";
import { isSkolemName, skolemDisplayName } from "./gadt.js";
import { applyType, type Subst } from "./substitution.js";
import type { Type } from "./types.js";
import { flattenRow } from "./types.js";
import { KERNEL_BUILTINS } from "../kernel/builtins.js";
import {
  collectFreeKernelVars,
  findUnsupportedKernelType,
  matchGadtReturn,
} from "../kernel/core-check.js";
import {
  KERNEL_PROFILE,
  KApp,
  KBool,
  KCon,
  KEffect,
  KFloat,
  KFun,
  KInt,
  KList,
  KRecord,
  KSkolem,
  KString,
  KUnit,
  KUnsupported,
  KVar,
  KVariant,
  type KernelCtorDecl,
  type KernelDecl,
  type KernelModule,
  type KernelServiceDecl,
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
   * Optional final HM substitution (for example `checkLoweredProgram().subst`).
   * When supplied, every `nodeTypes` entry is zonked with `applyType(subst, t)`
   * before elaboration so metavariables solved after a sub-expression was
   * recorded do not reach the kernel as unresolved rigid `KVar`s.
   */
  readonly subst?: Subst | undefined;
  readonly type?: Type | undefined;
  readonly types?: readonly Type[] | undefined;
}

export interface ElaborateOptions {
  readonly moduleName?: string | undefined;
  readonly profile?: string | undefined;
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
        case "Bool":
          return KBool;
        case "Unit":
        case "Nil":
          return KUnit;
        default:
          return KCon(t.name);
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
        if (cur.rest !== undefined) {
          return KUnsupported(
            "TFun(rest)",
            "Variadic rest-parameter function types are not supported in the kernel IR.",
          );
        }
        if (cur.effect !== undefined && cur.effect._tag === "EExtend") {
          return KUnsupported(
            "TFun(effect-row)",
            "Latent algebraic effect rows on function types are not supported in the kernel IR.",
          );
        }
        params.push(hmTypeToKernelType(cur.arg));
        cur = cur.res;
        count++;
        if (t.arity === undefined && cur._tag === "TFun" && cur.arity !== undefined) break;
      }
      return KFun(params, hmTypeToKernelType(cur));
    }
    case "TVariadic":
      return KUnsupported(
        "TVariadic",
        "Variadic function types are not represented directly in the kernel IR.",
      );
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
        case "Bool":
          return KBool;
        case "Unit":
        case "Nil":
          return KUnit;
        default:
          return /^[a-z]/.test(te.name) ? KVar(te.name) : KCon(te.name);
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
 * - Never silently skips `DefLayer`, `DefClass`, `Instance`, or `form`
 *   declarations; emits `KUnsupportedDecl` so they are rejected until modeled.
 */
export function elaborateToKernelModule(
  program: readonly CoreExpr[],
  inferResult: ElaborateInferInput,
  options?: ElaborateOptions,
): KernelModule {
  const subst = inferResult.subst;
  const nodeTypes: NodeTypeMap =
    subst && (subst.tvars.size > 0 || subst.rvars.size > 0 || subst.evars.size > 0)
      ? new Map([...inferResult.nodeTypes].map(([id, t]) => [id, applyType(subst, t)]))
      : inferResult.nodeTypes;

  const decls: KernelDecl[] = [];
  const errors: Record<string, KernelType> = {};
  const externals: Record<string, KernelType> = {};

  const ctorSet = new Map<string, KernelCtorDecl>();
  const serviceOps = new Map<string, { service: string; op: string }>();
  const definedNames = new Set<string>();
  const polyDecls = new Map<string, { tvars: readonly string[]; body: KernelType }>();

  // Pass 1: collect type declarations, error declarations, service declarations,
  // and flag any declaration forms outside the kernel core fragment.
  for (const expr of program) {
    if (expr._tag === "TypeDef") {
      const td = expr;
      if (td.source === "error") {
        errors[td.name] = td.typeExpr ? typeExprToKernelType(td.typeExpr, new Set()) : KUnit;
        continue;
      }
      if (td.source === "form") {
        decls.push({
          _tag: "KUnsupportedDecl",
          construct: "FormDecl",
          name: td.name,
          reason: "Form descriptors and hooks are outside the verified kernel core IR.",
          span: td.span,
        });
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
        decls.push(typeDecl);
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
      decls.push(svcDecl);
    } else if (expr._tag === "DefLayer") {
      decls.push({
        _tag: "KUnsupportedDecl",
        construct: "DefLayer",
        name: expr.name,
        reason: "Layer definitions are not yet checked by the kernel.",
        span: expr.span,
      });
    } else if (expr._tag === "DefClass") {
      decls.push({
        _tag: "KUnsupportedDecl",
        construct: "DefClass",
        name: expr.name,
        reason: "Typeclass declarations are not yet checked by the kernel.",
        span: expr.span,
      });
    } else if (expr._tag === "Instance") {
      decls.push({
        _tag: "KUnsupportedDecl",
        construct: "Instance",
        name: expr.className,
        reason: "Typeclass instance bodies are not yet checked by the kernel.",
        span: expr.span,
      });
    } else if (expr._tag === "Def") {
      definedNames.add(expr.name);
      const rawDefType = nodeTypes.get(expr.id) ?? nodeTypes.get(expr.expr.id);
      if (rawDefType) {
        const kType = hmTypeToKernelType(rawDefType);
        if (!findUnsupportedKernelType(kType)) {
          const tvars = [...collectFreeKernelVars(kType)];
          if (tvars.length > 0) {
            polyDecls.set(expr.name, { tvars, body: kType });
          }
        }
      }
    }
  }

  const getNodeType = (id: string): KernelType => {
    const t = nodeTypes.get(id);
    return t
      ? hmTypeToKernelType(t)
      : KUnsupported("missing-node-type", `No inferred type recorded for node '${id}'.`);
  };

  /**
   * Look up a `CoreExpr`'s type from `nodeTypes`, falling back only for the
   * five primitive kernel literals (`checkExpr` validates literals against an
   * expected type without always recording them in `nodeTypes`).
   */
  const getExprType = (expr: CoreExpr): KernelType => {
    const t = nodeTypes.get(expr.id);
    if (t) return hmTypeToKernelType(t);
    if (expr._tag === "Lit") {
      switch (expr.lit._tag) {
        case "LInt":
          return KInt;
        case "LFloat":
          return KFloat;
        case "LString":
          return KString;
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

  const elaborateExpr = (expr: CoreExpr, localScope: ReadonlySet<string>): KernelTerm => {
    switch (expr._tag) {
      case "Lit": {
        switch (expr.lit._tag) {
          case "LInt":
            return { _tag: "Int", value: expr.lit.value, span: expr.span };
          case "LFloat":
            return { _tag: "Float", value: expr.lit.value, span: expr.span };
          case "LString":
            return { _tag: "String", value: expr.lit.value, span: expr.span };
          case "LBool":
            return { _tag: "Bool", value: expr.lit.value, span: expr.span };
          case "LNil":
            return { _tag: "Unit", span: expr.span };
          case "LKeyword":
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
        const concrete = rawNodeType ? hmTypeToKernelType(rawNodeType) : undefined;
        // Only known builtins may appear in `externals`; `checkKernelModule`
        // independently validates every entry against `KERNEL_BUILTINS`.
        // Unknown free names are never synthesized as externals and fail closed
        // as `kernel/unbound-var` in `checkKernelModule`.
        if (
          !localScope.has(name) &&
          !definedNames.has(name) &&
          !ctorSet.has(name) &&
          !serviceOps.has(name) &&
          !(name in externals) &&
          KERNEL_BUILTINS.has(name) &&
          concrete !== undefined
        ) {
          externals[name] = concrete;
        }
        const poly = polyDecls.get(name);
        const typeArgs =
          poly && concrete !== undefined
            ? extractTypeArgs(poly.body, poly.tvars, concrete)
            : undefined;
        return {
          _tag: "Var",
          name,
          ...(typeArgs ? { typeArgs } : {}),
          span: expr.span,
        };
      }

      case "Lam": {
        if (expr.restParam !== undefined) {
          return {
            _tag: "Unsupported",
            construct: "Lam(restParam)",
            reason: "Variadic lambda rest parameters are not supported in the kernel core IR.",
            span: expr.span,
          };
        }
        const lamType = getNodeType(expr.id);
        const paramTypes = lamType._tag === "KFun" ? lamType.params : [];
        const nextScope = new Set(localScope);
        const params = expr.params.map((p, idx) => {
          nextScope.add(p.name);
          const pt = paramTypes[idx] ?? getNodeType(p.id);
          return { name: p.name, type: pt };
        });
        return {
          _tag: "Lam",
          params,
          body: elaborateExpr(expr.body, nextScope),
          span: expr.span,
        };
      }

      case "App": {
        // Recognize ADT/GADT constructor applications.
        if (expr.fn._tag === "Var" && ctorSet.has(expr.fn.name)) {
          const ctor = ctorSet.get(expr.fn.name)!;
          const appType = getNodeType(expr.id);
          const typeArgs =
            ctor.tvars && ctor.tvars.length > 0
              ? extractTypeArgs(ctor.returnType, ctor.tvars, appType)
              : undefined;
          return {
            _tag: "Construct",
            ctor: expr.fn.name,
            ...(typeArgs ? { typeArgs } : {}),
            args: expr.args.map((a) => elaborateExpr(a, localScope)),
            span: expr.span,
          };
        }
        // Recognize service operation calls: (Service.op args...)
        if (expr.fn._tag === "Var" && serviceOps.has(expr.fn.name)) {
          const info = serviceOps.get(expr.fn.name)!;
          return {
            _tag: "Perform",
            service: info.service,
            op: info.op,
            args: expr.args.map((a) => elaborateExpr(a, localScope)),
            span: expr.span,
          };
        }
        // Elaborate vector literals directly into kernel `List` terms when typed as `List<T>`.
        if (
          expr.fn._tag === "Var" &&
          expr.fn.name === "__vector" &&
          !localScope.has("__vector") &&
          !definedNames.has("__vector")
        ) {
          const appType = getNodeType(expr.id);
          if (appType._tag === "KList" && !findUnsupportedKernelType(appType.elem)) {
            return {
              _tag: "List",
              elemType: appType.elem,
              elements: expr.args.map((a) => elaborateExpr(a, localScope)),
              span: expr.span,
            };
          }
        }
        // Elaborate `(succeed x)` directly into the kernel's `Pure` introduction form.
        if (
          expr.fn._tag === "Var" &&
          expr.fn.name === "succeed" &&
          !localScope.has("succeed") &&
          !definedNames.has("succeed") &&
          expr.args.length === 1
        ) {
          return {
            _tag: "Pure",
            value: elaborateExpr(expr.args[0]!, localScope),
            span: expr.span,
          };
        }
        // Record call-site specialization ONLY for known kernel builtins where
        // HM did not record a monomorphic function type on `expr.fn.id` (e.g.
        // numeric `+`, `=`, variadic `str`/`format`). `checkKernelModule`
        // independently rejects any forged signature via `KERNEL_BUILTINS`.
        if (
          expr.fn._tag === "Var" &&
          !localScope.has(expr.fn.name) &&
          !definedNames.has(expr.fn.name) &&
          !ctorSet.has(expr.fn.name) &&
          !serviceOps.has(expr.fn.name) &&
          !(expr.fn.name in externals) &&
          KERNEL_BUILTINS.has(expr.fn.name) &&
          (!nodeTypes.has(expr.fn.id) || nodeTypes.get(expr.fn.id)?._tag === "TVariadic")
        ) {
          externals[expr.fn.name] = KFun(
            expr.args.map((a) => getExprType(a)),
            getExprType(expr),
          );
        }
        return {
          _tag: "App",
          fn: elaborateExpr(expr.fn, localScope),
          args: expr.args.map((a) => elaborateExpr(a, localScope)),
          span: expr.span,
        };
      }

      case "Let": {
        const build = (idx: number, scope: ReadonlySet<string>): KernelTerm => {
          if (idx >= expr.bindings.length) return elaborateExpr(expr.body, scope);
          const b = expr.bindings[idx]!;
          const bType = getNodeType(b.expr.id);
          const valTerm = elaborateExpr(b.expr, scope);
          const nextScope = new Set(scope);
          nextScope.add(b.name);
          return {
            _tag: "Let",
            name: b.name,
            type: bType,
            value: valTerm,
            body: build(idx + 1, nextScope),
            span: b.span,
          };
        };
        return build(0, localScope);
      }

      case "If":
        return {
          _tag: "If",
          cond: elaborateExpr(expr.cond, localScope),
          then: elaborateExpr(expr.then, localScope),
          else_: elaborateExpr(expr.else_, localScope),
          span: expr.span,
        };

      case "Record":
        return {
          _tag: "Record",
          fields: expr.fields.map((f) => ({
            label: f.label.startsWith(":") ? f.label.slice(1) : f.label,
            value: elaborateExpr(f.value, localScope),
          })),
          span: expr.span,
        };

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
          record: elaborateExpr(expr.record, localScope),
          label: expr.label.startsWith(":") ? expr.label.slice(1) : expr.label,
          span: expr.span,
        };

      case "Match": {
        const resultType = getNodeType(expr.id);
        return {
          _tag: "Match",
          scrutinee: elaborateExpr(expr.scrutinee, localScope),
          resultType,
          arms: expr.arms.map((arm) => {
            if (arm.pattern._tag === "PCon") {
              const armScope = new Set(localScope);
              for (const v of arm.pattern.vars) armScope.add(v);
              return {
                pattern: {
                  _tag: "PCon" as const,
                  ctor: arm.pattern.name,
                  binders: arm.pattern.vars.map((name) => ({ name })),
                },
                body: elaborateExpr(arm.body, armScope),
              };
            }
            if (arm.pattern._tag === "PWild") {
              return {
                pattern: { _tag: "PWild" as const },
                body: elaborateExpr(arm.body, localScope),
              };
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
              body: elaborateExpr(arm.body, localScope),
            };
          }),
          span: expr.span,
        };
      }

      case "EffectDo": {
        const scope = new Set(localScope);
        const steps = expr.bindings.map((b) => {
          const effType = getNodeType(b.expr.id);
          const boundType = effType._tag === "KEffect" ? effType.success : effType;
          const effect = elaborateExpr(b.expr, scope);
          scope.add(b.name);
          return {
            kind: "bind" as const,
            name: b.name,
            type: boundType,
            effect,
            span: b.span,
          };
        });
        const rawBody = elaborateExpr(expr.body, scope);
        const bodyNodeType = getNodeType(expr.body.id);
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
        const failType = getNodeType(expr.id);
        const successType =
          failType._tag === "KEffect"
            ? failType.success
            : KUnsupported(
                "EffectFail",
                "Fail expression did not have an operational Effect type.",
              );
        return {
          _tag: "Fail",
          errorName: expr.errorName,
          payload: elaborateExpr(expr.payload, localScope),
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
        const binderType = errors[expr.errorName] ?? getNodeType(expr.binding.id);
        const handlerScope = new Set(localScope);
        handlerScope.add(binderName);
        return {
          _tag: "Catch",
          body: elaborateExpr(expr.body, localScope),
          errorName: expr.errorName,
          binder: binderName,
          binderType,
          handler: elaborateExpr(expr.handler, handlerScope),
          span: expr.span,
        };
      }

      case "Ascribe":
        return elaborateExpr(expr.expr, localScope);

      default:
        return {
          _tag: "Unsupported",
          construct: expr._tag,
          reason: `Expression '${expr._tag}' is not supported in the kernel core IR.`,
          span: expr.span,
        };
    }
  };

  // Pass 2: elaborate value definitions and top-level expressions.
  let topExprIdx = 0;
  for (const expr of program) {
    if (expr._tag === "Def") {
      const declType = nodeTypes.has(expr.id)
        ? hmTypeToKernelType(nodeTypes.get(expr.id)!)
        : getNodeType(expr.expr.id);
      const tvars = findUnsupportedKernelType(declType) ? [] : [...collectFreeKernelVars(declType)];
      const body = elaborateExpr(expr.expr, new Set());
      const valueDecl: KernelValueDecl = {
        _tag: "KValueDecl",
        name: expr.name,
        ...(tvars.length > 0 ? { tvars } : {}),
        type: declType,
        body,
        span: expr.span,
      };
      decls.push(valueDecl);
    } else if (
      expr._tag !== "TypeDef" &&
      expr._tag !== "DefService" &&
      expr._tag !== "DefLayer" &&
      expr._tag !== "DefClass" &&
      expr._tag !== "Instance"
    ) {
      const exprType = getNodeType(expr.id);
      const tvars = findUnsupportedKernelType(exprType) ? [] : [...collectFreeKernelVars(exprType)];
      const valueDecl: KernelValueDecl = {
        _tag: "KValueDecl",
        name: `__expr_${topExprIdx++}`,
        ...(tvars.length > 0 ? { tvars } : {}),
        type: exprType,
        body: elaborateExpr(expr, new Set()),
        span: expr.span,
      };
      decls.push(valueDecl);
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
