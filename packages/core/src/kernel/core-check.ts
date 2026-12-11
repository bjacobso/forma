/**
 * RFC 0022 Stage 1: Independent Trusted Core Checker.
 *
 * A small, auditable, strictly zero-inference bidirectional checker over
 * `KernelModule` / `KernelTerm` / `KernelType`:
 *
 * - Zero HM unification, zero metavariables, zero mutable global substitution.
 * - Verifies pure core terms, closed operational `Effect<A, E, R>` sets,
 *   GADT constructor return types, scoped local match-arm type equations,
 *   and existential skolem escape.
 * - Produces deterministic `KernelCheckResult` + RFC 0029 `EvidenceTrustAccount`.
 * - Provides `elaborateToKernelModule(program, inferResult)` to lower Forma's
 *   `CoreExpr[]` + `InferResult` into an independently checkable `KernelModule`.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { CoreExpr, TypeExpr } from "../type/core-expr.js";
import type { NodeTypeMap } from "../type/context.js";
import { extractOperationalEffect } from "../type/effect-sets.js";
import { isSkolemName, skolemDisplayName } from "../type/gadt.js";
import type { Type } from "../type/types.js";
import { flattenRow } from "../type/types.js";
import type { EvidenceTrustAccount } from "../store/types.js";
import {
  KERNEL_PROFILE,
  KERNEL_VERSION,
  KApp,
  KBool,
  KCon,
  KEffect,
  KFloat,
  KForall,
  KFun,
  KInt,
  KList,
  KRecord,
  KSkolem,
  KString,
  KUnit,
  KVar,
  type KernelCheckResult,
  type KernelCheckedDecl,
  type KernelCtorDecl,
  type KernelDecl,
  type KernelDiagnostic,
  type KernelDiagnosticCode,
  type KernelModule,
  type KernelServiceDecl,
  type KernelSpan,
  type KernelTerm,
  type KernelType,
  type KernelTypeDecl,
  type KernelValueDecl,
} from "./types.js";

// ---------------------------------------------------------------------------
// Trust Account (RFC 0029)
// ---------------------------------------------------------------------------

/**
 * Produce an RFC 0029 `EvidenceTrustAccount` for the independent trusted kernel,
 * ready for `EvidenceCache` and `TransactionalStore`.
 */
export function kernelTrustAccount(
  profile: string = KERNEL_PROFILE,
): EvidenceTrustAccount {
  return {
    producer: "forma-core-kernel",
    version: KERNEL_VERSION,
    profile,
    deterministic: true,
    assumptions: [
      "Closed operational Effect<A, E, R> sets are checked without inference.",
      "External and builtin signatures are trusted as declared in module externals.",
      "GADT local type equations are derived solely from constructor return types.",
    ],
  };
}

// ---------------------------------------------------------------------------
// Kernel Environment
// ---------------------------------------------------------------------------

export interface KernelServiceOpEntry {
  readonly service: string;
  readonly op: string;
  readonly params: readonly KernelType[];
  readonly result: KernelType;
}

export interface KernelEnv {
  readonly vars: ReadonlyMap<string, KernelType>;
  readonly ctors: ReadonlyMap<string, KernelCtorDecl>;
  readonly services: ReadonlyMap<string, KernelServiceOpEntry>;
  readonly errors: ReadonlyMap<string, KernelType>;
  /** Local GADT type equations active inside the current match arm (rigid var/skolem -> refined type). */
  readonly eqs: ReadonlyMap<string, KernelType>;
  /** Skolem IDs currently in scope (used to prevent escape). */
  readonly activeSkolems: ReadonlySet<string>;
  readonly declName?: string | undefined;
}

export function emptyKernelEnv(): KernelEnv {
  return {
    vars: new Map(),
    ctors: new Map(),
    services: new Map(),
    errors: new Map(),
    eqs: new Map(),
    activeSkolems: new Set(),
  };
}

function extendVars(env: KernelEnv, entries: readonly [string, KernelType][]): KernelEnv {
  const vars = new Map(env.vars);
  for (const [k, v] of entries) vars.set(k, v);
  return { ...env, vars };
}

// ---------------------------------------------------------------------------
// Type Formatting & Utilities (Pure, Zero Unification)
// ---------------------------------------------------------------------------

export function formatKernelType(t: KernelType): string {
  switch (t._tag) {
    case "KInt":
      return "Int";
    case "KFloat":
      return "Float";
    case "KString":
      return "String";
    case "KBool":
      return "Bool";
    case "KUnit":
      return "Unit";
    case "KVar":
      return t.name;
    case "KSkolem":
      return t.displayName ? `#${t.displayName}` : `#${t.id}`;
    case "KCon":
      return t.name;
    case "KApp":
      return `${t.con}<${t.args.map(formatKernelType).join(", ")}>`;
    case "KList":
      return `List<${formatKernelType(t.elem)}>`;
    case "KRecord":
      return `{${t.fields.map((f) => `${f.label}: ${formatKernelType(f.type)}`).join(", ")}}`;
    case "KFun":
      return `(${t.params.map(formatKernelType).join(", ")}) -> ${formatKernelType(t.ret)}`;
    case "KForall":
      return `forall ${t.tvars.join(" ")}. ${formatKernelType(t.body)}`;
    case "KEffect":
      return `Effect<${formatKernelType(t.success)}, [${t.errors.join(", ")}], [${t.requirements.join(", ")}]>`;
  }
}

/** Substitute rigid `KVar`s according to an explicit mapping. */
export function substituteKernelType(
  t: KernelType,
  subst: ReadonlyMap<string, KernelType>,
): KernelType {
  if (subst.size === 0) return t;
  switch (t._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KBool":
    case "KUnit":
    case "KSkolem":
    case "KCon":
      return t;
    case "KVar":
      return subst.get(t.name) ?? t;
    case "KApp":
      return KApp(t.con, t.args.map((a) => substituteKernelType(a, subst)));
    case "KList":
      return KList(substituteKernelType(t.elem, subst));
    case "KRecord":
      return KRecord(
        t.fields.map((f) => ({ label: f.label, type: substituteKernelType(f.type, subst) })),
      );
    case "KFun":
      return KFun(
        t.params.map((p) => substituteKernelType(p, subst)),
        substituteKernelType(t.ret, subst),
      );
    case "KForall": {
      const filtered = new Map(subst);
      for (const v of t.tvars) filtered.delete(v);
      return KForall(t.tvars, substituteKernelType(t.body, filtered));
    }
    case "KEffect":
      return KEffect(substituteKernelType(t.success, subst), t.errors, t.requirements);
  }
}

/** Normalize a type by applying local GADT equality refinements. */
function normalizeType(
  t: KernelType,
  eqs: ReadonlyMap<string, KernelType>,
  seen: ReadonlySet<string> = new Set(),
): KernelType {
  if (eqs.size === 0) return t;
  switch (t._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KBool":
    case "KUnit":
    case "KCon":
      return t;
    case "KVar": {
      const hit = eqs.get(`var:${t.name}`);
      if (!hit || seen.has(`var:${t.name}`)) return t;
      const next = new Set(seen);
      next.add(`var:${t.name}`);
      return normalizeType(hit, eqs, next);
    }
    case "KSkolem": {
      const hit = eqs.get(`skolem:${t.id}`);
      if (!hit || seen.has(`skolem:${t.id}`)) return t;
      const next = new Set(seen);
      next.add(`skolem:${t.id}`);
      return normalizeType(hit, eqs, next);
    }
    case "KApp":
      return KApp(t.con, t.args.map((a) => normalizeType(a, eqs, seen)));
    case "KList":
      return KList(normalizeType(t.elem, eqs, seen));
    case "KRecord":
      return KRecord(
        t.fields.map((f) => ({ label: f.label, type: normalizeType(f.type, eqs, seen) })),
      );
    case "KFun":
      return KFun(
        t.params.map((p) => normalizeType(p, eqs, seen)),
        normalizeType(t.ret, eqs, seen),
      );
    case "KForall": {
      const filtered = new Map(eqs);
      for (const v of t.tvars) filtered.delete(`var:${v}`);
      return KForall(t.tvars, normalizeType(t.body, filtered, seen));
    }
    case "KEffect":
      return KEffect(normalizeType(t.success, eqs, seen), t.errors, t.requirements);
  }
}

/** Collect all rigid `KSkolem` IDs occurring anywhere in a type. */
function collectSkolems(t: KernelType, out: Set<string> = new Set()): Set<string> {
  switch (t._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KBool":
    case "KUnit":
    case "KVar":
    case "KCon":
      return out;
    case "KSkolem":
      out.add(t.id);
      return out;
    case "KApp":
      for (const a of t.args) collectSkolems(a, out);
      return out;
    case "KList":
      return collectSkolems(t.elem, out);
    case "KRecord":
      for (const f of t.fields) collectSkolems(f.type, out);
      return out;
    case "KFun":
      for (const p of t.params) collectSkolems(p, out);
      return collectSkolems(t.ret, out);
    case "KForall":
      return collectSkolems(t.body, out);
    case "KEffect":
      return collectSkolems(t.success, out);
  }
}

/** Collect all free `KVar` names occurring in a type. */
function collectFreeVars(
  t: KernelType,
  bound: ReadonlySet<string> = new Set(),
  out: Set<string> = new Set(),
): Set<string> {
  switch (t._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KBool":
    case "KUnit":
    case "KSkolem":
    case "KCon":
      return out;
    case "KVar":
      if (!bound.has(t.name)) out.add(t.name);
      return out;
    case "KApp":
      for (const a of t.args) collectFreeVars(a, bound, out);
      return out;
    case "KList":
      return collectFreeVars(t.elem, bound, out);
    case "KRecord":
      for (const f of t.fields) collectFreeVars(f.type, bound, out);
      return out;
    case "KFun":
      for (const p of t.params) collectFreeVars(p, bound, out);
      return collectFreeVars(t.ret, bound, out);
    case "KForall": {
      const next = new Set(bound);
      for (const v of t.tvars) next.add(v);
      return collectFreeVars(t.body, next, out);
    }
    case "KEffect":
      return collectFreeVars(t.success, bound, out);
  }
}

/** Whether `declared` covers capability `req` (`Service` covers `Service.op`). */
export function coversRequirement(declared: readonly string[], req: string): boolean {
  if (declared.includes(req)) return true;
  const dot = req.indexOf(".");
  if (dot > 0 && declared.includes(req.slice(0, dot))) return true;
  return false;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const item of sa) if (!sb.has(item)) return false;
  return true;
}

/** Exact structural equality modulo active local GADT equations. */
export function kernelTypesEqual(
  a: KernelType,
  b: KernelType,
  eqs: ReadonlyMap<string, KernelType> = new Map(),
): boolean {
  const na = normalizeType(a, eqs);
  const nb = normalizeType(b, eqs);

  // Treat KList(e) and KApp("List", [e]) as equivalent.
  if (na._tag === "KList" && nb._tag === "KApp" && nb.con === "List" && nb.args.length === 1) {
    return kernelTypesEqual(na.elem, nb.args[0]!, eqs);
  }
  if (nb._tag === "KList" && na._tag === "KApp" && na.con === "List" && na.args.length === 1) {
    return kernelTypesEqual(na.args[0]!, nb.elem, eqs);
  }

  if (na._tag !== nb._tag) return false;

  switch (na._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KBool":
    case "KUnit":
      return true;
    case "KVar":
      return na.name === (nb as Extract<KernelType, { _tag: "KVar" }>).name;
    case "KSkolem":
      return na.id === (nb as Extract<KernelType, { _tag: "KSkolem" }>).id;
    case "KCon":
      return na.name === (nb as Extract<KernelType, { _tag: "KCon" }>).name;
    case "KList":
      return kernelTypesEqual(na.elem, (nb as Extract<KernelType, { _tag: "KList" }>).elem, eqs);
    case "KApp": {
      const bApp = nb as Extract<KernelType, { _tag: "KApp" }>;
      if (na.con !== bApp.con || na.args.length !== bApp.args.length) return false;
      for (let i = 0; i < na.args.length; i++) {
        if (!kernelTypesEqual(na.args[i]!, bApp.args[i]!, eqs)) return false;
      }
      return true;
    }
    case "KRecord": {
      const bRec = nb as Extract<KernelType, { _tag: "KRecord" }>;
      if (na.fields.length !== bRec.fields.length) return false;
      const bMap = new Map(bRec.fields.map((f) => [f.label, f.type]));
      for (const f of na.fields) {
        const bt = bMap.get(f.label);
        if (!bt || !kernelTypesEqual(f.type, bt, eqs)) return false;
      }
      return true;
    }
    case "KFun": {
      const bFun = nb as Extract<KernelType, { _tag: "KFun" }>;
      if (na.params.length !== bFun.params.length) return false;
      for (let i = 0; i < na.params.length; i++) {
        if (!kernelTypesEqual(na.params[i]!, bFun.params[i]!, eqs)) return false;
      }
      return kernelTypesEqual(na.ret, bFun.ret, eqs);
    }
    case "KForall": {
      const bForall = nb as Extract<KernelType, { _tag: "KForall" }>;
      if (na.tvars.length !== bForall.tvars.length) return false;
      const rename = new Map<string, KernelType>();
      for (let i = 0; i < na.tvars.length; i++) {
        rename.set(bForall.tvars[i]!, KVar(na.tvars[i]!));
      }
      return kernelTypesEqual(na.body, substituteKernelType(bForall.body, rename), eqs);
    }
    case "KEffect": {
      const bEff = nb as Extract<KernelType, { _tag: "KEffect" }>;
      return (
        kernelTypesEqual(na.success, bEff.success, eqs) &&
        sameStringSet(na.errors, bEff.errors) &&
        sameStringSet(na.requirements, bEff.requirements)
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Diagnostics & Assignability (Including Effect Subset Verification)
// ---------------------------------------------------------------------------

function emit(
  diags: KernelDiagnostic[],
  code: KernelDiagnosticCode,
  message: string,
  extra?: Partial<Omit<KernelDiagnostic, "code" | "message">>,
): void {
  diags.push({
    code,
    message,
    ...extra,
  });
}

/**
 * Verify that `actual` is acceptable where `expected` is required:
 * - For `KEffect`, enforces closed error-set and requirement-set inclusion
 *   (`kernel/undeclared-error`, `kernel/undeclared-requirement`).
 * - For `KFun`, checks exact parameter agreement and covariant return checking
 *   (so effect subtyping works for function bodies).
 * - For all other types, enforces exact structural equality modulo `eqs`.
 */
function checkAssignable(
  actual: KernelType,
  expected: KernelType,
  eqs: ReadonlyMap<string, KernelType>,
  diags: KernelDiagnostic[],
  span?: KernelSpan,
  declName?: string,
  context?: string,
): boolean {
  const na = normalizeType(actual, eqs);
  const ne = normalizeType(expected, eqs);

  if (na._tag === "KEffect" && ne._tag === "KEffect") {
    let ok = checkAssignable(na.success, ne.success, eqs, diags, span, declName, context);
    for (const err of na.errors) {
      if (!ne.errors.includes(err)) {
        ok = false;
        emit(
          diags,
          "kernel/undeclared-error",
          `Undeclared error '${err}'${declName ? ` in '${declName}'` : ""}: declared errors are [${ne.errors.join(", ")}].`,
          {
            declName,
            span,
            entry: err,
            expected: formatKernelType(ne),
            actual: formatKernelType(na),
          },
        );
      }
    }
    for (const req of na.requirements) {
      if (!coversRequirement(ne.requirements, req)) {
        ok = false;
        emit(
          diags,
          "kernel/undeclared-requirement",
          `Undeclared capability requirement '${req}'${declName ? ` in '${declName}'` : ""}: declared requirements are [${ne.requirements.join(", ")}].`,
          {
            declName,
            span,
            entry: req,
            expected: formatKernelType(ne),
            actual: formatKernelType(na),
          },
        );
      }
    }
    return ok;
  }

  if (na._tag === "KFun" && ne._tag === "KFun") {
    if (na.params.length !== ne.params.length) {
      emit(
        diags,
        "kernel/arity-mismatch",
        `Function arity mismatch${context ? ` in ${context}` : ""}: expected ${ne.params.length} parameter(s), got ${na.params.length}.`,
        {
          declName,
          span,
          expected: formatKernelType(ne),
          actual: formatKernelType(na),
        },
      );
      return false;
    }
    let ok = true;
    for (let i = 0; i < na.params.length; i++) {
      if (!kernelTypesEqual(na.params[i]!, ne.params[i]!, eqs)) {
        ok = false;
        emit(
          diags,
          "kernel/type-mismatch",
          `Function parameter ${i + 1} type mismatch${context ? ` in ${context}` : ""}: expected ${formatKernelType(ne.params[i]!)}, got ${formatKernelType(na.params[i]!)}.`,
          {
            declName,
            span,
            expected: formatKernelType(ne.params[i]!),
            actual: formatKernelType(na.params[i]!),
          },
        );
      }
    }
    if (!checkAssignable(na.ret, ne.ret, eqs, diags, span, declName, context)) {
      ok = false;
    }
    return ok;
  }

  if (!kernelTypesEqual(na, ne, eqs)) {
    emit(
      diags,
      "kernel/type-mismatch",
      `Type mismatch${context ? ` in ${context}` : ""}: expected ${formatKernelType(ne)}, got ${formatKernelType(na)}.`,
      {
        declName,
        span,
        expected: formatKernelType(ne),
        actual: formatKernelType(na),
      },
    );
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Deterministic GADT Pattern-Return Structural Matching (Zero Global Subst)
// ---------------------------------------------------------------------------

/**
 * Match a constructor's template `returnType` against a scrutinee type `scrut`:
 * 1. Binds the constructor's non-existential `ctorVars` from concrete positions in `scrut`.
 * 2. Derives local GADT equations for rigid `KVar`/`KSkolem` in `scrut` against concrete
 *    positions in `ctorReturn`.
 *
 * Returns `undefined` if the constructor cannot structurally match `scrut`
 * (e.g. `PaidOrder : Order<Paid>` matched against `Order<Draft>`).
 */
function matchGadtReturn(
  scrut: KernelType,
  ctorReturn: KernelType,
  ctorVars: ReadonlySet<string>,
  baseEqs: ReadonlyMap<string, KernelType>,
): {
  readonly ctorSubst: ReadonlyMap<string, KernelType>;
  readonly localEqs: ReadonlyMap<string, KernelType>;
} | undefined {
  const ctorSubst = new Map<string, KernelType>();
  const localEqs = new Map<string, KernelType>(baseEqs);

  const matchPair = (s: KernelType, c: KernelType): boolean => {
    const ns = normalizeType(s, localEqs);
    const nc = substituteKernelType(c, ctorSubst);

    // Bind constructor's own quantified type variables first.
    if (nc._tag === "KVar" && ctorVars.has(nc.name)) {
      const existing = ctorSubst.get(nc.name);
      if (existing) return kernelTypesEqual(ns, existing, localEqs);
      ctorSubst.set(nc.name, ns);
      return true;
    }

    // Refine rigid variable in scrutinee against constructor's index type.
    if (ns._tag === "KVar") {
      if (nc._tag === "KVar" && ns.name === nc.name) return true;
      if (collectFreeVars(nc).has(ns.name)) return false;
      localEqs.set(`var:${ns.name}`, nc);
      return true;
    }

    // Refine rigid skolem in scrutinee against constructor's index type.
    if (ns._tag === "KSkolem") {
      if (nc._tag === "KSkolem" && ns.id === nc.id) return true;
      if (collectSkolems(nc).has(ns.id)) return false;
      localEqs.set(`skolem:${ns.id}`, nc);
      return true;
    }

    if (ns._tag === "KList" && nc._tag === "KList") {
      return matchPair(ns.elem, nc.elem);
    }

    if (ns._tag === "KApp" && nc._tag === "KApp") {
      if (ns.con !== nc.con || ns.args.length !== nc.args.length) return false;
      for (let i = 0; i < ns.args.length; i++) {
        if (!matchPair(ns.args[i]!, nc.args[i]!)) return false;
      }
      return true;
    }

    if (ns._tag === "KCon" && nc._tag === "KCon") {
      return ns.name === nc.name;
    }

    if (ns._tag === "KRecord" && nc._tag === "KRecord") {
      if (ns.fields.length !== nc.fields.length) return false;
      const cMap = new Map(nc.fields.map((f) => [f.label, f.type]));
      for (const f of ns.fields) {
        const ct = cMap.get(f.label);
        if (!ct || !matchPair(f.type, ct)) return false;
      }
      return true;
    }

    if (ns._tag === "KFun" && nc._tag === "KFun") {
      if (ns.params.length !== nc.params.length) return false;
      for (let i = 0; i < ns.params.length; i++) {
        if (!matchPair(ns.params[i]!, nc.params[i]!)) return false;
      }
      return matchPair(ns.ret, nc.ret);
    }

    return kernelTypesEqual(ns, nc, localEqs);
  };

  if (!matchPair(scrut, ctorReturn)) return undefined;
  return { ctorSubst, localEqs };
}

// ---------------------------------------------------------------------------
// Core Bidirectional Term Checker
// ---------------------------------------------------------------------------

export interface CheckTermResult {
  readonly type: KernelType;
  readonly diagnostics: readonly KernelDiagnostic[];
}

/**
 * Independently check a `KernelTerm` in `env` against an optional `expected`
 * `KernelType`. Performs zero HM unification or type inference.
 */
export function checkKernelTerm(
  env: KernelEnv,
  term: KernelTerm,
  expected?: KernelType,
): CheckTermResult {
  const diagnostics: KernelDiagnostic[] = [];
  let skolemCounter = 0;
  const freshSkolemId = (name: string): string => `kskolem:${skolemCounter++}:${name}`;

  const instantiateForall = (
    t: KernelType,
    typeArgs: readonly KernelType[] | undefined,
    span?: KernelSpan,
    label?: string,
  ): KernelType => {
    if (t._tag !== "KForall") {
      if (typeArgs && typeArgs.length > 0) {
        emit(
          diagnostics,
          "kernel/arity-mismatch",
          `Unexpected type arguments on non-polymorphic ${label ?? "term"} of type ${formatKernelType(t)}.`,
          { declName: env.declName, span },
        );
      }
      return t;
    }
    const args = typeArgs ?? [];
    if (args.length !== t.tvars.length) {
      emit(
        diagnostics,
        "kernel/arity-mismatch",
        `Polymorphic ${label ?? "term"} expects ${t.tvars.length} explicit type argument(s) (${t.tvars.join(", ")}), got ${args.length}.`,
        { declName: env.declName, span },
      );
      return t.body;
    }
    const subst = new Map<string, KernelType>();
    for (let i = 0; i < t.tvars.length; i++) {
      subst.set(t.tvars[i]!, args[i]!);
    }
    return substituteKernelType(t.body, subst);
  };

  const check = (curEnv: KernelEnv, node: KernelTerm, exp?: KernelType): KernelType => {
    const synthesized = synth(curEnv, node, exp);
    if (exp) {
      checkAssignable(synthesized, exp, curEnv.eqs, diagnostics, node.span, curEnv.declName);
    }
    return synthesized;
  };

  const synth = (curEnv: KernelEnv, node: KernelTerm, exp?: KernelType): KernelType => {
    switch (node._tag) {
      case "Int":
        return KInt;
      case "Float":
        return KFloat;
      case "String":
        return KString;
      case "Bool":
        return KBool;
      case "Unit":
        return KUnit;

      case "Var": {
        const raw = curEnv.vars.get(node.name);
        if (!raw) {
          emit(diagnostics, "kernel/unbound-var", `Unbound variable '${node.name}'.`, {
            declName: curEnv.declName,
            span: node.span,
            entry: node.name,
          });
          return exp ?? KUnit;
        }
        const inst = instantiateForall(raw, node.typeArgs, node.span, `variable '${node.name}'`);
        return normalizeType(inst, curEnv.eqs);
      }

      case "Lam": {
        const normExp = exp ? normalizeType(exp, curEnv.eqs) : undefined;
        const expectedRet =
          normExp?._tag === "KFun" && normExp.params.length === node.params.length
            ? normExp.ret
            : undefined;
        const bodyEnv = extendVars(
          curEnv,
          node.params.map((p) => [p.name, p.type] as [string, KernelType]),
        );
        const retType = synth(bodyEnv, node.body, expectedRet);
        return KFun(
          node.params.map((p) => p.type),
          retType,
        );
      }

      case "App": {
        const rawFn = synth(curEnv, node.fn);
        const fnType = normalizeType(
          instantiateForall(rawFn, node.typeArgs, node.span, "callee"),
          curEnv.eqs,
        );
        if (fnType._tag !== "KFun") {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Cannot apply non-function type ${formatKernelType(fnType)}.`,
            {
              declName: curEnv.declName,
              span: node.span,
              expected: "function",
              actual: formatKernelType(fnType),
            },
          );
          for (const arg of node.args) synth(curEnv, arg);
          return exp ?? KUnit;
        }
        if (node.args.length !== fnType.params.length) {
          emit(
            diagnostics,
            "kernel/arity-mismatch",
            `Application arity mismatch: expected ${fnType.params.length} argument(s), got ${node.args.length}.`,
            {
              declName: curEnv.declName,
              span: node.span,
            },
          );
        }
        const count = Math.min(node.args.length, fnType.params.length);
        for (let i = 0; i < count; i++) {
          check(curEnv, node.args[i]!, fnType.params[i]!);
        }
        for (let i = count; i < node.args.length; i++) {
          synth(curEnv, node.args[i]!);
        }
        return fnType.ret;
      }

      case "Let": {
        check(curEnv, node.value, node.type);
        const nextEnv = extendVars(curEnv, [[node.name, node.type]]);
        return synth(nextEnv, node.body, exp);
      }

      case "If": {
        check(curEnv, node.cond, KBool);
        const thenType = synth(curEnv, node.then, exp);
        const elseType = synth(curEnv, node.else_, exp);
        if (thenType._tag === "KEffect" && elseType._tag === "KEffect") {
          checkAssignable(
            elseType.success,
            thenType.success,
            curEnv.eqs,
            diagnostics,
            node.else_.span ?? node.span,
            curEnv.declName,
            "if branches",
          );
          return KEffect(
            thenType.success,
            [...thenType.errors, ...elseType.errors],
            [...thenType.requirements, ...elseType.requirements],
          );
        }
        if (!kernelTypesEqual(thenType, elseType, curEnv.eqs)) {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `If branch type mismatch: then branch has type ${formatKernelType(thenType)}, else branch has type ${formatKernelType(elseType)}.`,
            {
              declName: curEnv.declName,
              span: node.span,
              expected: formatKernelType(thenType),
              actual: formatKernelType(elseType),
            },
          );
        }
        return thenType;
      }

      case "Record": {
        const fieldTypes = node.fields.map((f) => ({
          label: f.label,
          type: synth(curEnv, f.value),
        }));
        return KRecord(fieldTypes);
      }

      case "Field": {
        const recType = normalizeType(synth(curEnv, node.record), curEnv.eqs);
        if (recType._tag !== "KRecord") {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Cannot access field '${node.label}' on non-record type ${formatKernelType(recType)}.`,
            {
              declName: curEnv.declName,
              span: node.span,
              expected: `{${node.label}: ...}`,
              actual: formatKernelType(recType),
            },
          );
          return exp ?? KUnit;
        }
        const field = recType.fields.find((f) => f.label === node.label);
        if (!field) {
          emit(
            diagnostics,
            "kernel/missing-field",
            `Record type ${formatKernelType(recType)} has no field '${node.label}'.`,
            {
              declName: curEnv.declName,
              span: node.span,
              entry: node.label,
              actual: formatKernelType(recType),
            },
          );
          return exp ?? KUnit;
        }
        return field.type;
      }

      case "List": {
        for (const el of node.elements) {
          check(curEnv, el, node.elemType);
        }
        return KList(node.elemType);
      }

      case "Construct": {
        const ctor = curEnv.ctors.get(node.ctor);
        if (!ctor) {
          emit(diagnostics, "kernel/unknown-ctor", `Unknown constructor '${node.ctor}'.`, {
            declName: curEnv.declName,
            span: node.span,
            entry: node.ctor,
          });
          for (const a of node.args) synth(curEnv, a);
          return exp ?? KUnit;
        }
        const tvars = ctor.tvars ?? [];
        const typeArgs = node.typeArgs ?? [];
        const subst = new Map<string, KernelType>();
        if (tvars.length > 0) {
          if (typeArgs.length !== tvars.length) {
            emit(
              diagnostics,
              "kernel/arity-mismatch",
              `Constructor '${node.ctor}' expects ${tvars.length} explicit type argument(s), got ${typeArgs.length}.`,
              { declName: curEnv.declName, span: node.span, entry: node.ctor },
            );
          } else {
            for (let i = 0; i < tvars.length; i++) {
              subst.set(tvars[i]!, typeArgs[i]!);
            }
          }
        }
        const instFields = ctor.fields.map((f) => substituteKernelType(f, subst));
        const instRet = substituteKernelType(ctor.returnType, subst);
        if (node.args.length !== instFields.length) {
          emit(
            diagnostics,
            "kernel/arity-mismatch",
            `Constructor '${node.ctor}' expects ${instFields.length} argument(s), got ${node.args.length}.`,
            { declName: curEnv.declName, span: node.span, entry: node.ctor },
          );
        }
        const count = Math.min(node.args.length, instFields.length);
        for (let i = 0; i < count; i++) {
          check(curEnv, node.args[i]!, instFields[i]!);
        }
        for (let i = count; i < node.args.length; i++) {
          synth(curEnv, node.args[i]!);
        }
        return instRet;
      }

      case "Match": {
        const scrutType = normalizeType(synth(curEnv, node.scrutinee), curEnv.eqs);
        const resultType = node.resultType;

        for (const arm of node.arms) {
          if (arm.pattern._tag === "PWild") {
            check(curEnv, arm.body, resultType);
            continue;
          }

          const pat = arm.pattern;
          const ctor = curEnv.ctors.get(pat.ctor);
          if (!ctor) {
            emit(
              diagnostics,
              "kernel/unknown-ctor",
              `Unknown constructor '${pat.ctor}' in match pattern.`,
              { declName: curEnv.declName, span: arm.span ?? node.span, entry: pat.ctor },
            );
            continue;
          }

          if (pat.binders.length !== ctor.fields.length) {
            emit(
              diagnostics,
              "kernel/arity-mismatch",
              `Pattern '${pat.ctor}' expects ${ctor.fields.length} binder(s), got ${pat.binders.length}.`,
              { declName: curEnv.declName, span: arm.span ?? node.span, entry: pat.ctor },
            );
            continue;
          }

          const existentials = ctor.existentials ?? [];
          const existentialSet = new Set(existentials);
          const nonExistentialVars = new Set(
            (ctor.tvars ?? []).filter((v) => !existentialSet.has(v)),
          );

          const matched = matchGadtReturn(scrutType, ctor.returnType, nonExistentialVars, curEnv.eqs);
          if (!matched) {
            emit(
              diagnostics,
              "kernel/type-mismatch",
              `Pattern '${pat.ctor}' with return type ${formatKernelType(ctor.returnType)} does not match scrutinee type ${formatKernelType(scrutType)}.`,
              {
                declName: curEnv.declName,
                span: arm.span ?? node.span,
                expected: formatKernelType(scrutType),
                actual: formatKernelType(ctor.returnType),
                entry: pat.ctor,
              },
            );
            continue;
          }

          // Verify any explicitly supplied local equations against derived equations.
          if (arm.equations) {
            for (const eq of arm.equations) {
              if (!kernelTypesEqual(eq.lhs, eq.rhs, matched.localEqs)) {
                emit(
                  diagnostics,
                  "kernel/invalid-equation",
                  `Invalid local type equation ${formatKernelType(eq.lhs)} = ${formatKernelType(eq.rhs)} in match arm '${pat.ctor}'.`,
                  { declName: curEnv.declName, span: arm.span ?? node.span },
                );
              }
            }
          }

          // Instantiate existential type variables as fresh rigid skolems.
          const ctorFieldSubst = new Map<string, KernelType>(matched.ctorSubst);
          const armSkolems = new Set<string>();
          for (let i = 0; i < existentials.length; i++) {
            const exVar = existentials[i]!;
            const displayName = pat.existentials?.[i] ?? exVar;
            const skId = freshSkolemId(displayName);
            armSkolems.add(skId);
            ctorFieldSubst.set(exVar, KSkolem(skId, displayName));
          }

          const binderEntries: [string, KernelType][] = [];
          for (let i = 0; i < pat.binders.length; i++) {
            const binder = pat.binders[i]!;
            const fieldType = normalizeType(
              substituteKernelType(ctor.fields[i]!, ctorFieldSubst),
              matched.localEqs,
            );
            if (binder.type) {
              const declaredBinderType = normalizeType(
                substituteKernelType(binder.type, ctorFieldSubst),
                matched.localEqs,
              );
              if (!kernelTypesEqual(fieldType, declaredBinderType, matched.localEqs)) {
                emit(
                  diagnostics,
                  "kernel/type-mismatch",
                  `Pattern binder '${binder.name}' type mismatch: expected ${formatKernelType(fieldType)}, got ${formatKernelType(declaredBinderType)}.`,
                  {
                    declName: curEnv.declName,
                    span: arm.span ?? node.span,
                    expected: formatKernelType(fieldType),
                    actual: formatKernelType(declaredBinderType),
                  },
                );
              }
            }
            binderEntries.push([binder.name, fieldType]);
          }

          const nextActiveSkolems = new Set(curEnv.activeSkolems);
          for (const s of armSkolems) nextActiveSkolems.add(s);

          const armEnv: KernelEnv = {
            ...extendVars(curEnv, binderEntries),
            eqs: matched.localEqs,
            activeSkolems: nextActiveSkolems,
          };

          const armResultType = check(armEnv, arm.body, resultType);

          // Existential skolem escape check: arm skolems may NOT appear in resultType or returned type.
          if (armSkolems.size > 0) {
            const escaped = new Set<string>();
            for (const s of collectSkolems(normalizeType(resultType, matched.localEqs))) {
              if (armSkolems.has(s)) escaped.add(s);
            }
            for (const s of collectSkolems(normalizeType(armResultType, matched.localEqs))) {
              if (armSkolems.has(s)) escaped.add(s);
            }
            for (const skId of escaped) {
              emit(
                diagnostics,
                "kernel/skolem-escape",
                `Existential skolem '${skId}' introduced by pattern '${pat.ctor}' escapes its match arm into result type ${formatKernelType(armResultType)}.`,
                {
                  declName: curEnv.declName,
                  span: arm.span ?? node.span,
                  entry: skId,
                  actual: formatKernelType(armResultType),
                },
              );
            }
          }
        }

        return resultType;
      }

      case "Pure": {
        const normExp = exp ? normalizeType(exp, curEnv.eqs) : undefined;
        const innerExp = normExp?._tag === "KEffect" ? normExp.success : undefined;
        const valType = synth(curEnv, node.value, innerExp);
        return KEffect(valType, [], []);
      }

      case "Perform": {
        const qualified = `${node.service}.${node.op}`;
        const opEntry = curEnv.services.get(qualified);
        if (!opEntry) {
          emit(
            diagnostics,
            "kernel/unknown-service-op",
            `Unknown service operation '${qualified}'.`,
            { declName: curEnv.declName, span: node.span, entry: qualified },
          );
          for (const a of node.args) synth(curEnv, a);
          return KEffect(
            KUnit,
            node.errors ?? [],
            [qualified, ...(node.requirements ?? [])],
          );
        }

        if (node.args.length !== opEntry.params.length) {
          emit(
            diagnostics,
            "kernel/arity-mismatch",
            `Service operation '${qualified}' expects ${opEntry.params.length} argument(s), got ${node.args.length}.`,
            { declName: curEnv.declName, span: node.span, entry: qualified },
          );
        }
        const count = Math.min(node.args.length, opEntry.params.length);
        for (let i = 0; i < count; i++) {
          check(curEnv, node.args[i]!, opEntry.params[i]!);
        }
        for (let i = count; i < node.args.length; i++) {
          synth(curEnv, node.args[i]!);
        }

        if (opEntry.result._tag === "KEffect") {
          return KEffect(
            opEntry.result.success,
            [...opEntry.result.errors, ...(node.errors ?? [])],
            [qualified, ...opEntry.result.requirements, ...(node.requirements ?? [])],
          );
        }
        return KEffect(
          opEntry.result,
          node.errors ?? [],
          [qualified, ...(node.requirements ?? [])],
        );
      }

      case "Fail": {
        const expectedPayload = curEnv.errors.get(node.errorName);
        if (expectedPayload) {
          check(curEnv, node.payload, expectedPayload);
        } else {
          synth(curEnv, node.payload);
        }
        return KEffect(node.successType, [node.errorName], []);
      }

      case "Catch": {
        const bodyType = normalizeType(synth(curEnv, node.body), curEnv.eqs);
        if (bodyType._tag !== "KEffect") {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Catch body must have an Effect type, got ${formatKernelType(bodyType)}.`,
            { declName: curEnv.declName, span: node.span, actual: formatKernelType(bodyType) },
          );
          return bodyType;
        }
        const errPayload = curEnv.errors.get(node.errorName);
        if (errPayload && !kernelTypesEqual(node.binderType, errPayload, curEnv.eqs)) {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Catch binder '${node.binder}' for error '${node.errorName}' expects ${formatKernelType(errPayload)}, got ${formatKernelType(node.binderType)}.`,
            {
              declName: curEnv.declName,
              span: node.span,
              expected: formatKernelType(errPayload),
              actual: formatKernelType(node.binderType),
            },
          );
        }
        const handlerEnv = extendVars(curEnv, [[node.binder, node.binderType]]);
        const handlerType = normalizeType(synth(handlerEnv, node.handler), curEnv.eqs);
        if (handlerType._tag !== "KEffect") {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Catch handler must have an Effect type, got ${formatKernelType(handlerType)}.`,
            {
              declName: curEnv.declName,
              span: node.handler.span ?? node.span,
              actual: formatKernelType(handlerType),
            },
          );
          return bodyType;
        }
        checkAssignable(
          handlerType.success,
          bodyType.success,
          curEnv.eqs,
          diagnostics,
          node.handler.span ?? node.span,
          curEnv.declName,
          "catch handler",
        );
        const remainingErrors = bodyType.errors.filter((e) => e !== node.errorName);
        return KEffect(
          bodyType.success,
          [...remainingErrors, ...handlerType.errors],
          [...bodyType.requirements, ...handlerType.requirements],
        );
      }

      case "Bind": {
        const effType = normalizeType(synth(curEnv, node.effect), curEnv.eqs);
        let effErrors: readonly string[] = [];
        let effReqs: readonly string[] = [];
        if (effType._tag !== "KEffect") {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Bind step '${node.name}' requires an Effect term, got ${formatKernelType(effType)}.`,
            { declName: curEnv.declName, span: node.span, actual: formatKernelType(effType) },
          );
        } else {
          checkAssignable(
            effType.success,
            node.type,
            curEnv.eqs,
            diagnostics,
            node.effect.span ?? node.span,
            curEnv.declName,
            `bind '${node.name}'`,
          );
          effErrors = effType.errors;
          effReqs = effType.requirements;
        }
        const nextEnv = extendVars(curEnv, [[node.name, node.type]]);
        const bodyType = normalizeType(synth(nextEnv, node.body, exp), curEnv.eqs);
        if (bodyType._tag !== "KEffect") {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Bind body must return an Effect type, got ${formatKernelType(bodyType)}.`,
            { declName: curEnv.declName, span: node.body.span ?? node.span, actual: formatKernelType(bodyType) },
          );
          return KEffect(bodyType, effErrors, effReqs);
        }
        return KEffect(
          bodyType.success,
          [...effErrors, ...bodyType.errors],
          [...effReqs, ...bodyType.requirements],
        );
      }

      case "Do": {
        const accErrors = new Set<string>();
        const accReqs = new Set<string>();
        let stepEnv = curEnv;

        for (const step of node.steps) {
          if (step.kind === "let") {
            check(stepEnv, step.value, step.type);
            stepEnv = extendVars(stepEnv, [[step.name, step.type]]);
          } else {
            const effType = normalizeType(synth(stepEnv, step.effect), stepEnv.eqs);
            if (effType._tag !== "KEffect") {
              emit(
                diagnostics,
                "kernel/type-mismatch",
                `Do bind step '${step.name}' requires an Effect term, got ${formatKernelType(effType)}.`,
                { declName: curEnv.declName, span: step.span ?? node.span, actual: formatKernelType(effType) },
              );
            } else {
              checkAssignable(
                effType.success,
                step.type,
                stepEnv.eqs,
                diagnostics,
                step.span ?? node.span,
                curEnv.declName,
                `do step '${step.name}'`,
              );
              for (const e of effType.errors) accErrors.add(e);
              for (const r of effType.requirements) accReqs.add(r);
            }
            stepEnv = extendVars(stepEnv, [[step.name, step.type]]);
          }
        }

        const bodyType = normalizeType(synth(stepEnv, node.body, exp), stepEnv.eqs);
        if (bodyType._tag !== "KEffect") {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Do body must return an Effect type, got ${formatKernelType(bodyType)}.`,
            { declName: curEnv.declName, span: node.body.span ?? node.span, actual: formatKernelType(bodyType) },
          );
          return KEffect(bodyType, [...accErrors], [...accReqs]);
        }
        for (const e of bodyType.errors) accErrors.add(e);
        for (const r of bodyType.requirements) accReqs.add(r);
        return KEffect(bodyType.success, [...accErrors], [...accReqs]);
      }
    }
  };

  const type = check(env, term, expected);
  return { type, diagnostics };
}

// ---------------------------------------------------------------------------
// Module Checker
// ---------------------------------------------------------------------------

function extractEffectSummary(t: KernelType): {
  readonly errors: readonly string[];
  readonly requirements: readonly string[];
} {
  if (t._tag === "KEffect") return { errors: t.errors, requirements: t.requirements };
  if (t._tag === "KFun") return extractEffectSummary(t.ret);
  if (t._tag === "KForall") return extractEffectSummary(t.body);
  return { errors: [], requirements: [] };
}

/**
 * Independently verify an entire `KernelModule`.
 *
 * Every top-level value declaration is checked against its explicit declared
 * `KernelType` without HM unification or inference.
 */
export function checkKernelModule(mod: KernelModule): KernelCheckResult {
  const profile = mod.profile ?? KERNEL_PROFILE;
  const vars = new Map<string, KernelType>();
  const ctors = new Map<string, KernelCtorDecl>();
  const services = new Map<string, KernelServiceOpEntry>();
  const errors = new Map<string, KernelType>();

  if (mod.errors) {
    for (const [name, payloadType] of Object.entries(mod.errors)) {
      errors.set(name, payloadType);
    }
  }
  if (mod.externals) {
    for (const [name, type] of Object.entries(mod.externals)) {
      vars.set(name, type);
    }
  }

  // Pass 1: register all type constructors, service operations, and top-level value signatures.
  for (const decl of mod.decls) {
    if (decl._tag === "KTypeDecl") {
      for (const ctor of decl.constructors) {
        ctors.set(ctor.name, ctor);
        const qualifiedCtor = ctor.name.includes(".") ? ctor.name : `${decl.name}.${ctor.name}`;
        ctors.set(qualifiedCtor, ctor);
        // Also expose constructor as a callable value for Var/App form.
        const ctorType =
          ctor.fields.length === 0
            ? KForall(ctor.tvars ?? [], ctor.returnType)
            : KForall(ctor.tvars ?? [], KFun(ctor.fields, ctor.returnType));
        vars.set(ctor.name, ctorType);
        vars.set(qualifiedCtor, ctorType);
      }
    } else if (decl._tag === "KServiceDecl") {
      for (const op of decl.ops) {
        const qualified = `${decl.name}.${op.name}`;
        const effResult =
          op.result._tag === "KEffect"
            ? KEffect(op.result.success, op.result.errors, [qualified, ...op.result.requirements])
            : KEffect(op.result, [], [qualified]);
        services.set(qualified, {
          service: decl.name,
          op: op.name,
          params: op.params,
          result: effResult,
        });
        vars.set(
          qualified,
          op.params.length === 0 ? effResult : KFun(op.params, effResult),
        );
      }
    } else if (decl._tag === "KValueDecl") {
      vars.set(decl.name, KForall(decl.tvars ?? [], decl.type));
    }
  }

  const baseEnv: KernelEnv = {
    vars,
    ctors,
    services,
    errors,
    eqs: new Map(),
    activeSkolems: new Set(),
  };

  // Pass 2: independently check every value declaration body against its declared type.
  const diagnostics: KernelDiagnostic[] = [];
  const checkedDecls = new Map<string, KernelCheckedDecl>();

  for (const decl of mod.decls) {
    if (decl._tag !== "KValueDecl") continue;
    const declEnv: KernelEnv = { ...baseEnv, declName: decl.name };
    const result = checkKernelTerm(declEnv, decl.body, decl.type);
    diagnostics.push(...result.diagnostics);
    const eff = extractEffectSummary(decl.type);
    checkedDecls.set(decl.name, {
      name: decl.name,
      type: KForall(decl.tvars ?? [], decl.type),
      errors: eff.errors,
      requirements: eff.requirements,
    });
  }

  return {
    ok: diagnostics.length === 0,
    kernelVersion: KERNEL_VERSION,
    profile,
    moduleName: mod.name,
    decls: checkedDecls,
    diagnostics,
    trust: kernelTrustAccount(profile),
  };
}

// ---------------------------------------------------------------------------
// Elaboration Bridge: Forma CoreExpr[] + InferResult -> KernelModule
// ---------------------------------------------------------------------------

export interface ElaborateInferInput {
  readonly nodeTypes: NodeTypeMap;
  readonly type?: Type | undefined;
  readonly types?: readonly Type[] | undefined;
}

export interface ElaborateOptions {
  readonly moduleName?: string | undefined;
  readonly profile?: string | undefined;
}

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
        return KEffect(
          hmTypeToKernelType(opEff.success),
          [...opEff.errors.keys()],
          [...opEff.requirements.keys()],
        );
      }
      const conName = t.con._tag === "TCon" ? t.con.name : "App";
      if (conName === "List" && t.args.length === 1) {
        return KList(hmTypeToKernelType(t.args[0]!));
      }
      return KApp(conName, t.args.map(hmTypeToKernelType));
    }
    case "TRow": {
      const { fields } = flattenRow(t.row);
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
        params.push(hmTypeToKernelType(cur.arg));
        cur = cur.res;
        count++;
        if (t.arity === undefined && cur._tag === "TFun" && cur.arity !== undefined) break;
      }
      return KFun(params, hmTypeToKernelType(cur));
    }
    case "TVariadic":
      return KFun([hmTypeToKernelType(t.rest)], hmTypeToKernelType(t.res));
    case "TVariant": {
      const { fields } = flattenRow(t.row);
      return KApp(
        "Variant",
        [...fields.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, ft]) => hmTypeToKernelType(ft)),
      );
    }
    case "TMatch":
      return KApp(
        "Match",
        t.arms.map((arm) => hmTypeToKernelType(arm.type)),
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
      const conName = te.con._tag === "TESym" ? te.con.name : "App";
      if (conName === "Effect" && te.args.length === 3) {
        const success = typeExprToKernelType(te.args[0]!, tvarNames);
        const extractSet = (arg: TypeExpr): string[] => {
          if (arg._tag === "TESym") {
            return arg.name === "Never" || arg.name === "Empty" ? [] : [arg.name];
          }
          if (arg._tag === "TEApp") {
            return arg.args
              .filter((a): a is Extract<TypeExpr, { _tag: "TESym" }> => a._tag === "TESym")
              .map((a) => a.name);
          }
          return [];
        };
        return KEffect(success, extractSet(te.args[1]!), extractSet(te.args[2]!));
      }
      if (conName === "List" && te.args.length === 1) {
        return KList(typeExprToKernelType(te.args[0]!, tvarNames));
      }
      return KApp(
        conName,
        te.args.map((a) => typeExprToKernelType(a, tvarNames)),
      );
    }
    case "TERow":
      return KRecord(
        te.fields
          .map((f) => ({
            label: f.label.startsWith(":") ? f.label.slice(1) : f.label,
            type: typeExprToKernelType(f.type, tvarNames),
          }))
          .sort((a, b) => a.label.localeCompare(b.label)),
      );
    case "TERowOp":
      return KRecord([]);
    case "TEVariant":
      return KApp(
        "Variant",
        [...te.cases]
          .sort((a, b) => a.tag.localeCompare(b.tag))
          .map((c) => (c.payload ? typeExprToKernelType(c.payload, tvarNames) : KUnit)),
      );
    case "TEMatch":
      return KApp(
        "Match",
        te.arms.map((arm) => typeExprToKernelType(arm.type, tvarNames)),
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

/**
 * Elaborate a lowered Forma `CoreExpr[]` program together with its HM
 * `InferResult` (`nodeTypes`) into a self-contained, fully annotated
 * `KernelModule` ready for independent verification via `checkKernelModule`.
 */
export function elaborateToKernelModule(
  program: readonly CoreExpr[],
  inferResult: ElaborateInferInput,
  options?: ElaborateOptions,
): KernelModule {
  const { nodeTypes } = inferResult;
  const decls: KernelDecl[] = [];
  const errors: Record<string, KernelType> = {};
  const externals: Record<string, KernelType> = {};

  const ctorSet = new Map<string, KernelCtorDecl>();
  const serviceOps = new Map<string, { service: string; op: string }>();
  const definedNames = new Set<string>();
  const polyDecls = new Map<string, { tvars: readonly string[]; body: KernelType }>();

  // Pass 1: collect type declarations, error declarations, and service declarations.
  for (const expr of program) {
    if (expr._tag === "TypeDef") {
      const td = expr;
      if (td.source === "error") {
        errors[td.name] = td.typeExpr ? typeExprToKernelType(td.typeExpr, new Set()) : KUnit;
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
          const retVars = collectFreeVars(ret);
          const fieldVars = new Set<string>();
          for (const f of fields) collectFreeVars(f, new Set(), fieldVars);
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
    } else if (expr._tag === "Def") {
      definedNames.add(expr.name);
      const rawDefType = nodeTypes.get(expr.id) ?? nodeTypes.get(expr.expr.id);
      if (rawDefType) {
        const kType = hmTypeToKernelType(rawDefType);
        const tvars = [...collectFreeVars(kType)];
        if (tvars.length > 0) {
          polyDecls.set(expr.name, { tvars, body: kType });
        }
      }
    }
  }

  const getNodeType = (id: string): KernelType => {
    const t = nodeTypes.get(id);
    return t ? hmTypeToKernelType(t) : KUnit;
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
          default:
            return { _tag: "Unit", span: expr.span };
        }
      }

      case "Var": {
        const name = expr.name;
        const concrete = getNodeType(expr.id);
        if (
          !localScope.has(name) &&
          !definedNames.has(name) &&
          !ctorSet.has(name) &&
          !serviceOps.has(name) &&
          !(name in externals)
        ) {
          externals[name] = concrete;
        }
        const poly = polyDecls.get(name);
        const typeArgs = poly ? extractTypeArgs(poly.body, poly.tvars, concrete) : undefined;
        return {
          _tag: "Var",
          name,
          ...(typeArgs ? { typeArgs } : {}),
          span: expr.span,
        };
      }

      case "Lam": {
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
        // Synthesize specialized external builtin signature when HM didn't record fn.id separately (e.g. numeric `+`).
        if (
          expr.fn._tag === "Var" &&
          !localScope.has(expr.fn.name) &&
          !definedNames.has(expr.fn.name) &&
          !ctorSet.has(expr.fn.name) &&
          !serviceOps.has(expr.fn.name) &&
          !(expr.fn.name in externals) &&
          !nodeTypes.has(expr.fn.id)
        ) {
          externals[expr.fn.name] = KFun(
            expr.args.map((a) => getNodeType(a.id)),
            getNodeType(expr.id),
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
            return {
              pattern: { _tag: "PWild" as const },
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
        const successType = failType._tag === "KEffect" ? failType.success : KUnit;
        return {
          _tag: "Fail",
          errorName: expr.errorName,
          payload: elaborateExpr(expr.payload, localScope),
          successType,
          span: expr.span,
        };
      }

      case "EffectCatch": {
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
        return { _tag: "Unit", span: expr.span };
    }
  };

  // Pass 2: elaborate value definitions and top-level expressions.
  let topExprIdx = 0;
  for (const expr of program) {
    if (expr._tag === "Def") {
      const declType = nodeTypes.get(expr.id)
        ? hmTypeToKernelType(nodeTypes.get(expr.id)!)
        : getNodeType(expr.expr.id);
      const tvars = [...collectFreeVars(declType)];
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
      const tvars = [...collectFreeVars(exprType)];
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
