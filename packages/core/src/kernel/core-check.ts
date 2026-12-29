/**
 * RFC 0022 Stage 1: Independent Trusted Core Checker.
 *
 * A small, auditable, strictly zero-inference, fail-closed bidirectional
 * checker over `KernelModule` / `KernelTerm` / `KernelType`:
 *
 * - Zero HM unification, zero metavariables, zero mutable global substitution,
 *   and zero imports from `../type/*`.
 * - Verifies pure core terms, structural variants with tags and row tails,
 *   closed operational `Effect<A, E, R>` sets, GADT constructor return types,
 *   scoped local match-arm type equations, existential skolem escape,
 *   uninhabited-only empty matches, and declared error payloads.
 * - Owns a fixed builtin signature table (`KERNEL_BUILTINS`): module
 *   `externals` are accepted only when they name a known builtin at a valid
 *   instance of its signature.
 * - Produces deterministic `KernelCheckResult` + RFC 0029 `EvidenceTrustAccount`.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { EvidenceTrustAccount } from "../store/types.js";
import { KERNEL_BUILTINS, KERNEL_BUILTIN_TYPE_DECLS, isBuiltinInstance } from "./builtins.js";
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
  KKeyword,
  KList,
  KRecord,
  KSkolem,
  KString,
  KUnion,
  KUnit,
  KUnsupported,
  KVar,
  KVariant,
  type KernelCheckResult,
  type KernelCheckedDecl,
  type KernelCtorDecl,
  type KernelDiagnostic,
  type KernelDiagnosticCode,
  type KernelModule,
  type KernelServiceDecl,
  type KernelSpan,
  type KernelTerm,
  type KernelType,
  type KernelTypeDecl,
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
      "Module externals are validated as instances of the kernel's fixed builtin signature table.",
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
  readonly typeDecls?: ReadonlyMap<string, KernelTypeDecl> | undefined;
  readonly services: ReadonlyMap<string, KernelServiceOpEntry>;
  readonly errors: ReadonlyMap<string, KernelType>;
  /** Local GADT type equations active inside the current match arm (rigid var/skolem -> refined type). */
  readonly eqs: ReadonlyMap<string, KernelType>;
  /** Skolem IDs currently in scope (used to prevent escape). */
  readonly activeSkolems: ReadonlySet<string>;
  /** Rigid universally quantified type variables bound by enclosing declarations or let bindings. */
  readonly boundTvars?: ReadonlySet<string> | undefined;
  readonly declName?: string | undefined;
}

export function emptyKernelEnv(): KernelEnv {
  return {
    vars: new Map(),
    ctors: new Map(),
    typeDecls: new Map(),
    services: new Map(),
    errors: new Map(),
    eqs: new Map(),
    activeSkolems: new Set(),
    boundTvars: new Set(),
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
    case "KKeyword":
      return "Keyword";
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
    case "KVariant": {
      const cases = t.cases.map((c) => `${c.tag}: ${formatKernelType(c.payload)}`).join(", ");
      const tail = t.tail !== undefined ? (cases.length > 0 ? ` | ${t.tail}` : `| ${t.tail}`) : "";
      return `Variant<${cases}${tail}>`;
    }
    case "KFun":
      return `(${t.params.map(formatKernelType).join(", ")}) -> ${formatKernelType(t.ret)}`;
    case "KForall":
      return `forall ${t.tvars.join(" ")}. ${formatKernelType(t.body)}`;
    case "KEffect":
      return `Effect<${formatKernelType(t.success)}, [${t.errors.join(", ")}], [${t.requirements.join(", ")}]>`;
    case "KLiteral":
      return t.kind === "string" ? JSON.stringify(t.value) : String(t.value);
    case "KUnion":
      return `Union<${t.members.map(formatKernelType).join(" | ")}>`;
    case "KUnsupported":
      return `<unsupported:${t.construct}>`;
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
    case "KKeyword":
    case "KBool":
    case "KUnit":
    case "KSkolem":
    case "KCon":
    case "KLiteral":
    case "KUnsupported":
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
    case "KVariant":
      return KVariant(
        t.cases.map((c) => ({ tag: c.tag, payload: substituteKernelType(c.payload, subst) })),
        t.tail,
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
    case "KUnion":
      return KUnion(t.members.map((m) => substituteKernelType(m, subst)));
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
    case "KKeyword":
    case "KBool":
    case "KUnit":
    case "KCon":
    case "KLiteral":
    case "KUnsupported":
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
    case "KVariant":
      return KVariant(
        t.cases.map((c) => ({ tag: c.tag, payload: normalizeType(c.payload, eqs, seen) })),
        t.tail,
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
    case "KUnion":
      return KUnion(t.members.map((m) => normalizeType(m, eqs, seen)));
  }
}

/** Collect all rigid `KSkolem` IDs occurring anywhere in a type. */
function collectSkolems(t: KernelType, out: Set<string> = new Set()): Set<string> {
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
    case "KVariant":
      for (const c of t.cases) collectSkolems(c.payload, out);
      return out;
    case "KFun":
      for (const p of t.params) collectSkolems(p, out);
      return collectSkolems(t.ret, out);
    case "KForall":
      return collectSkolems(t.body, out);
    case "KEffect":
      return collectSkolems(t.success, out);
    case "KUnion":
      for (const m of t.members) collectSkolems(m, out);
      return out;
  }
}

/** Collect all free `KVar` names occurring in a type. */
export function collectFreeKernelVars(
  t: KernelType,
  bound: ReadonlySet<string> = new Set(),
  out: Set<string> = new Set(),
): Set<string> {
  switch (t._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KKeyword":
    case "KBool":
    case "KUnit":
    case "KSkolem":
    case "KCon":
    case "KLiteral":
    case "KUnsupported":
      return out;
    case "KVar":
      if (!bound.has(t.name)) out.add(t.name);
      return out;
    case "KApp":
      for (const a of t.args) collectFreeKernelVars(a, bound, out);
      return out;
    case "KList":
      return collectFreeKernelVars(t.elem, bound, out);
    case "KRecord":
      for (const f of t.fields) collectFreeKernelVars(f.type, bound, out);
      return out;
    case "KVariant":
      for (const c of t.cases) collectFreeKernelVars(c.payload, bound, out);
      return out;
    case "KFun":
      for (const p of t.params) collectFreeKernelVars(p, bound, out);
      return collectFreeKernelVars(t.ret, bound, out);
    case "KForall": {
      const next = new Set(bound);
      for (const v of t.tvars) next.add(v);
      return collectFreeKernelVars(t.body, next, out);
    }
    case "KEffect":
      return collectFreeKernelVars(t.success, bound, out);
    case "KUnion":
      for (const m of t.members) collectFreeKernelVars(m, bound, out);
      return out;
  }
}

/** Return the first `KUnsupported` marker occurring anywhere in a type, if any. */
export function findUnsupportedKernelType(
  t: KernelType,
): Extract<KernelType, { _tag: "KUnsupported" }> | undefined {
  switch (t._tag) {
    case "KUnsupported":
      return t;
    case "KInt":
    case "KFloat":
    case "KString":
    case "KKeyword":
    case "KBool":
    case "KUnit":
    case "KVar":
    case "KSkolem":
    case "KCon":
    case "KLiteral":
      return undefined;
    case "KList":
      return findUnsupportedKernelType(t.elem);
    case "KApp": {
      for (const a of t.args) {
        const hit = findUnsupportedKernelType(a);
        if (hit) return hit;
      }
      return undefined;
    }
    case "KRecord": {
      for (const f of t.fields) {
        const hit = findUnsupportedKernelType(f.type);
        if (hit) return hit;
      }
      return undefined;
    }
    case "KVariant": {
      for (const c of t.cases) {
        const hit = findUnsupportedKernelType(c.payload);
        if (hit) return hit;
      }
      return undefined;
    }
    case "KFun": {
      for (const p of t.params) {
        const hit = findUnsupportedKernelType(p);
        if (hit) return hit;
      }
      return findUnsupportedKernelType(t.ret);
    }
    case "KForall":
      return findUnsupportedKernelType(t.body);
    case "KEffect":
      return findUnsupportedKernelType(t.success);
    case "KUnion": {
      for (const m of t.members) {
        const hit = findUnsupportedKernelType(m);
        if (hit) return hit;
      }
      return undefined;
    }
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

  if (na._tag === "KUnsupported" || nb._tag === "KUnsupported") {
    return false;
  }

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
    case "KKeyword":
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
      if (bMap.size !== bRec.fields.length) return false;
      const aSeen = new Set<string>();
      for (const f of na.fields) {
        if (aSeen.has(f.label)) return false;
        aSeen.add(f.label);
        const bt = bMap.get(f.label);
        if (!bt || !kernelTypesEqual(f.type, bt, eqs)) return false;
      }
      return true;
    }
    case "KVariant": {
      const bVar = nb as Extract<KernelType, { _tag: "KVariant" }>;
      if ((na.tail ?? undefined) !== (bVar.tail ?? undefined)) return false;
      if (na.cases.length !== bVar.cases.length) return false;
      const bMap = new Map(bVar.cases.map((c) => [c.tag, c.payload]));
      if (bMap.size !== bVar.cases.length) return false;
      const aSeen = new Set<string>();
      for (const c of na.cases) {
        if (aSeen.has(c.tag)) return false;
        aSeen.add(c.tag);
        const bt = bMap.get(c.tag);
        if (!bt || !kernelTypesEqual(c.payload, bt, eqs)) return false;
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
    case "KLiteral": {
      const bLit = nb as Extract<KernelType, { _tag: "KLiteral" }>;
      return na.kind === bLit.kind && na.value === bLit.value;
    }
    case "KUnion": {
      const bUnion = nb as Extract<KernelType, { _tag: "KUnion" }>;
      if (na.members.length !== bUnion.members.length) return false;
      const used = new Array<boolean>(bUnion.members.length).fill(false);
      for (const ma of na.members) {
        const idx = bUnion.members.findIndex((mb, i) => !used[i] && kernelTypesEqual(ma, mb, eqs));
        if (idx < 0) return false;
        used[idx] = true;
      }
      return true;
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

function rejectIfUnsupportedType(
  t: KernelType,
  diags: KernelDiagnostic[],
  span?: KernelSpan,
  declName?: string,
  context?: string,
): boolean {
  const hit = findUnsupportedKernelType(t);
  if (!hit) return false;
  emit(
    diags,
    "kernel/unsupported-construct",
    `Unsupported type construct '${hit.construct}'${context ? ` in ${context}` : ""}${hit.reason ? `: ${hit.reason}` : "."}`,
    { declName, span, entry: hit.construct },
  );
  return true;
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

  if (na._tag === "KUnsupported" || ne._tag === "KUnsupported") {
    const hit = na._tag === "KUnsupported" ? na : (ne as Extract<KernelType, { _tag: "KUnsupported" }>);
    if (!diags.some((d) => d.code === "kernel/unsupported-construct")) {
      emit(
        diags,
        "kernel/unsupported-construct",
        `Unsupported construct '${hit.construct}'${context ? ` in ${context}` : ""}${hit.reason ? `: ${hit.reason}` : "."}`,
        { declName, span, entry: hit.construct },
      );
    }
    return false;
  }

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
        if (
          na.params[i]!._tag !== "KUnsupported" &&
          ne.params[i]!._tag !== "KUnsupported"
        ) {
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
    }
    if (!checkAssignable(na.ret, ne.ret, eqs, diags, span, declName, context)) {
      ok = false;
    }
    return ok;
  }

  // Sound singleton-literal widening to its own primitive base type only.
  if (na._tag === "KLiteral") {
    if (
      (na.kind === "keyword" && ne._tag === "KKeyword") ||
      (na.kind === "string" && ne._tag === "KString") ||
      (na.kind === "int" && ne._tag === "KInt") ||
      (na.kind === "bool" && ne._tag === "KBool")
    ) {
      return true;
    }
  }

  if (!kernelTypesEqual(na, ne, eqs)) {
    const unsupported = findUnsupportedKernelType(na) ?? findUnsupportedKernelType(ne);
    if (unsupported) {
      if (!diags.some((d) => d.code === "kernel/unsupported-construct")) {
        emit(
          diags,
          "kernel/unsupported-construct",
          `Unsupported construct '${unsupported.construct}'${context ? ` in ${context}` : ""}${unsupported.reason ? `: ${unsupported.reason}` : "."}`,
          { declName, span, entry: unsupported.construct },
        );
      }
      return false;
    }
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
export function matchGadtReturn(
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

    if (ns._tag === "KUnsupported" || nc._tag === "KUnsupported") return false;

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
      if (collectFreeKernelVars(nc).has(ns.name)) return false;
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
      if (cMap.size !== nc.fields.length) return false;
      const seen = new Set<string>();
      for (const f of ns.fields) {
        if (seen.has(f.label)) return false;
        seen.add(f.label);
        const ct = cMap.get(f.label);
        if (!ct || !matchPair(f.type, ct)) return false;
      }
      return true;
    }

    if (ns._tag === "KVariant" && nc._tag === "KVariant") {
      if ((ns.tail ?? undefined) !== (nc.tail ?? undefined)) return false;
      if (ns.cases.length !== nc.cases.length) return false;
      const cMap = new Map(nc.cases.map((c) => [c.tag, c.payload]));
      if (cMap.size !== nc.cases.length) return false;
      const seen = new Set<string>();
      for (const c of ns.cases) {
        if (seen.has(c.tag)) return false;
        seen.add(c.tag);
        const ct = cMap.get(c.tag);
        if (!ct || !matchPair(c.payload, ct)) return false;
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

    if (ns._tag === "KEffect" && nc._tag === "KEffect") {
      return (
        sameStringSet(ns.errors, nc.errors) &&
        sameStringSet(ns.requirements, nc.requirements) &&
        matchPair(ns.success, nc.success)
      );
    }

    if (ns._tag === "KLiteral" && nc._tag === "KLiteral") {
      return ns.kind === nc.kind && ns.value === nc.value;
    }

    if (ns._tag === "KUnion" && nc._tag === "KUnion") {
      if (ns.members.length !== nc.members.length) return false;
      for (let i = 0; i < ns.members.length; i++) {
        if (!matchPair(ns.members[i]!, nc.members[i]!)) return false;
      }
      return true;
    }

    return kernelTypesEqual(ns, nc, localEqs);
  };

  if (!matchPair(scrut, ctorReturn)) return undefined;
  return { ctorSubst, localEqs };
}

/**
 * Whether `t` is provably uninhabited strictly in the kernel's own terms:
 * - A closed empty `KVariant` (`cases.length === 0 && tail === undefined`), or
 * - An empty `KUnion` (`members.length === 0`), or
 * - A nominal `KCon`/`KApp` whose `KTypeDecl` is declared in `env.typeDecls`
 *   with matching type-parameter arity and zero constructors that can match `t`
 *   under `matchGadtReturn`.
 */
function isProvablyUninhabited(t: KernelType, env: KernelEnv): boolean {
  const nt = normalizeType(t, env.eqs);
  if (nt._tag === "KVariant") {
    return nt.tail === undefined && nt.cases.length === 0;
  }
  if (nt._tag === "KUnion") {
    return nt.members.length === 0;
  }
  const typeName = nt._tag === "KCon" ? nt.name : nt._tag === "KApp" ? nt.con : undefined;
  if (!typeName) return false;
  const typeDecl = env.typeDecls?.get(typeName);
  if (!typeDecl) return false;
  const argCount = nt._tag === "KApp" ? nt.args.length : 0;
  if (typeDecl.typeParams.length !== argCount) return false;
  if (typeDecl.constructors.length === 0) return true;
  for (const ctor of typeDecl.constructors) {
    const existentialSet = new Set(ctor.existentials ?? []);
    const nonExistentialVars = new Set(
      (ctor.tvars ?? []).filter((v) => !existentialSet.has(v)),
    );
    if (matchGadtReturn(nt, ctor.returnType, nonExistentialVars, env.eqs) !== undefined) {
      return false;
    }
  }
  return true;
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
    if (typeArgs) {
      for (const ta of typeArgs) {
        rejectIfUnsupportedType(ta, diagnostics, span, env.declName, `type argument on ${label ?? "term"}`);
      }
    }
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
      case "Keyword": {
        const normExp = exp ? normalizeType(exp, curEnv.eqs) : undefined;
        if (normExp?._tag === "KLiteral" && normExp.kind === "keyword") {
          return { _tag: "KLiteral", kind: "keyword", value: node.value };
        }
        return KKeyword;
      }
      case "Bool":
        return KBool;
      case "Unit":
        return KUnit;

      case "Unsupported": {
        emit(
          diagnostics,
          "kernel/unsupported-construct",
          `Unsupported construct '${node.construct}'${node.reason ? `: ${node.reason}` : "."}`,
          { declName: curEnv.declName, span: node.span, entry: node.construct },
        );
        return KUnsupported(node.construct, node.reason);
      }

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
        const norm = normalizeType(inst, curEnv.eqs);
        rejectIfUnsupportedType(norm, diagnostics, node.span, curEnv.declName, `variable '${node.name}'`);
        return norm;
      }

      case "Lam": {
        for (const p of node.params) {
          rejectIfUnsupportedType(p.type, diagnostics, node.span, curEnv.declName, `parameter '${p.name}'`);
        }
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
        if (fnType._tag === "KUnsupported") {
          for (const arg of node.args) synth(curEnv, arg);
          return fnType;
        }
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
        rejectIfUnsupportedType(node.type, diagnostics, node.span, curEnv.declName, `let binding '${node.name}'`);
        const tvars = node.tvars ?? [];
        let valueEnv = curEnv;
        if (tvars.length > 0) {
          // Hygiene check: quantified variables must be unique and must not be
          // free in the enclosing value environment, bound by an enclosing
          // declaration/let, active in equations, or free in the expected type.
          const outerFree = new Set<string>(curEnv.boundTvars ?? []);
          for (const vt of curEnv.vars.values()) collectFreeKernelVars(vt, new Set(), outerFree);
          for (const [k, eqT] of curEnv.eqs) {
            if (k.startsWith("var:")) outerFree.add(k.slice(4));
            collectFreeKernelVars(eqT, new Set(), outerFree);
          }
          if (exp) collectFreeKernelVars(exp, new Set(), outerFree);
          const seen = new Set<string>();
          for (const tv of tvars) {
            if (seen.has(tv) || outerFree.has(tv)) {
              emit(
                diagnostics,
                "kernel/skolem-escape",
                `Polymorphic let binding '${node.name}' cannot generalize type variable '${tv}' that is already bound in scope.`,
                { declName: curEnv.declName, span: node.span, entry: tv },
              );
            }
            seen.add(tv);
          }
          const nextBound = new Set(curEnv.boundTvars ?? []);
          for (const tv of tvars) nextBound.add(tv);
          valueEnv = { ...curEnv, boundTvars: nextBound };
        }
        check(valueEnv, node.value, node.type);
        const boundType = tvars.length > 0 ? KForall(tvars, node.type) : node.type;
        const nextEnv = extendVars(curEnv, [[node.name, boundType]]);
        return synth(nextEnv, node.body, exp);
      }

      case "If": {
        check(curEnv, node.cond, KBool);
        const thenType = synth(curEnv, node.then, exp);
        const elseType = synth(curEnv, node.else_, exp);
        if (thenType._tag === "KUnsupported") return thenType;
        if (elseType._tag === "KUnsupported") return elseType;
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
        const normExp = exp ? normalizeType(exp, curEnv.eqs) : undefined;
        const expFields =
          normExp?._tag === "KRecord"
            ? new Map(normExp.fields.map((f) => [f.label, f.type]))
            : undefined;
        const fieldTypes = node.fields.map((f) => ({
          label: f.label,
          type: synth(curEnv, f.value, expFields?.get(f.label)),
        }));
        return KRecord(fieldTypes);
      }

      case "Field": {
        const recType = normalizeType(synth(curEnv, node.record), curEnv.eqs);
        if (recType._tag === "KUnsupported") return recType;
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
        rejectIfUnsupportedType(node.elemType, diagnostics, node.span, curEnv.declName, "list element type");
        for (const el of node.elements) {
          check(curEnv, el, node.elemType);
        }
        return KList(node.elemType);
      }

      case "Construct": {
        if (node.typeArgs) {
          for (const ta of node.typeArgs) {
            rejectIfUnsupportedType(ta, diagnostics, node.span, curEnv.declName, `constructor '${node.ctor}' type argument`);
          }
        }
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
        rejectIfUnsupportedType(resultType, diagnostics, node.span, curEnv.declName, "match result type");

        if (node.arms.length === 0) {
          if (!isProvablyUninhabited(scrutType, curEnv)) {
            emit(
              diagnostics,
              "kernel/empty-match",
              `Empty match is only allowed on a provably uninhabited scrutinee type, got ${formatKernelType(scrutType)}.`,
              {
                declName: curEnv.declName,
                span: node.span,
                actual: formatKernelType(scrutType),
              },
            );
          }
          return resultType;
        }

        for (const arm of node.arms) {
          if (arm.pattern._tag === "PWild") {
            check(curEnv, arm.body, resultType);
            continue;
          }

          if (arm.pattern._tag === "PUnsupported") {
            emit(
              diagnostics,
              "kernel/unsupported-construct",
              `Unsupported match pattern '${arm.pattern.construct}'${arm.pattern.reason ? `: ${arm.pattern.reason}` : "."}`,
              {
                declName: curEnv.declName,
                span: arm.pattern.span ?? arm.span ?? node.span,
                entry: arm.pattern.construct,
              },
            );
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
              rejectIfUnsupportedType(
                binder.type,
                diagnostics,
                arm.span ?? node.span,
                curEnv.declName,
                `pattern binder '${binder.name}'`,
              );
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
        rejectIfUnsupportedType(node.successType, diagnostics, node.span, curEnv.declName, `fail '${node.errorName}'`);
        const expectedPayload = curEnv.errors.get(node.errorName);
        if (expectedPayload) {
          check(curEnv, node.payload, expectedPayload);
        } else {
          emit(
            diagnostics,
            "kernel/unknown-error",
            `Undeclared error type '${node.errorName}': add it to module errors so its fail payload can be verified.`,
            { declName: curEnv.declName, span: node.span, entry: node.errorName },
          );
          synth(curEnv, node.payload);
        }
        return KEffect(node.successType, [node.errorName], []);
      }

      case "Catch": {
        rejectIfUnsupportedType(node.binderType, diagnostics, node.span, curEnv.declName, `catch binder '${node.binder}'`);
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
        if (!errPayload) {
          emit(
            diagnostics,
            "kernel/unknown-error",
            `Undeclared error type '${node.errorName}' in catch: add it to module errors so its binder type can be verified.`,
            { declName: curEnv.declName, span: node.span, entry: node.errorName },
          );
        } else if (!kernelTypesEqual(node.binderType, errPayload, curEnv.eqs)) {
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
        rejectIfUnsupportedType(node.type, diagnostics, node.span, curEnv.declName, `bind '${node.name}'`);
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
          rejectIfUnsupportedType(step.type, diagnostics, step.span ?? node.span, curEnv.declName, `do step '${step.name}'`);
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

      case "InjectUnion": {
        rejectIfUnsupportedType(node.unionType, diagnostics, node.span, curEnv.declName, "union injection");
        const target = normalizeType(node.unionType, curEnv.eqs);
        const valType = normalizeType(synth(curEnv, node.value), curEnv.eqs);
        if (target._tag !== "KUnion" || target.members.length === 0) {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Union injection requires a non-empty Union target type, got ${formatKernelType(target)}.`,
            {
              declName: curEnv.declName,
              span: node.span,
              expected: "Union<...>",
              actual: formatKernelType(target),
            },
          );
          return target;
        }
        const matchesMember = (member: KernelType): boolean => {
          const m = normalizeType(member, curEnv.eqs);
          if (m._tag === "KLiteral") {
            if (m.kind === "string" && node.value._tag === "String") return node.value.value === m.value;
            if (m.kind === "int" && node.value._tag === "Int") return node.value.value === m.value;
            if (m.kind === "bool" && node.value._tag === "Bool") return node.value.value === m.value;
            if (m.kind === "keyword" && node.value._tag === "Keyword") return node.value.value === m.value;
            return kernelTypesEqual(valType, m, curEnv.eqs);
          }
          return kernelTypesEqual(valType, m, curEnv.eqs);
        };
        if (!target.members.some(matchesMember)) {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Value of type ${formatKernelType(valType)} is not a member of ${formatKernelType(target)}.`,
            {
              declName: curEnv.declName,
              span: node.span,
              expected: formatKernelType(target),
              actual: formatKernelType(valType),
            },
          );
        }
        return target;
      }

      case "Declare": {
        for (const slot of node.slots) {
          rejectIfUnsupportedType(
            slot.type,
            diagnostics,
            slot.span ?? node.span,
            curEnv.declName,
            `declaration '${node.form}' slot '${slot.name}'`,
          );
          check(curEnv, slot.value, slot.type);
        }
        return KCon("Declaration");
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
 * `KernelType` without HM unification or inference. Module `externals` are
 * validated against `KERNEL_BUILTINS`; unknown externals, forged builtin
 * signatures, unsupported constructs, undeclared errors, and non-uninhabited
 * empty matches are rejected.
 */
export function checkKernelModule(mod: KernelModule): KernelCheckResult {
  const profile = mod.profile ?? KERNEL_PROFILE;
  const diagnostics: KernelDiagnostic[] = [];
  const vars = new Map<string, KernelType>();
  const ctors = new Map<string, KernelCtorDecl>();
  const typeDecls = new Map<string, KernelTypeDecl>();
  const builtinTypeNames = new Set<string>();
  const services = new Map<string, KernelServiceOpEntry>();
  const serviceDecls = new Map<string, KernelServiceDecl>();
  const errors = new Map<string, KernelType>();

  // Pre-register fixed builtin ADTs (`Option`, `Result`) owned by the kernel.
  for (const builtinType of KERNEL_BUILTIN_TYPE_DECLS) {
    typeDecls.set(builtinType.name, builtinType);
    builtinTypeNames.add(builtinType.name);
    for (const ctor of builtinType.constructors) {
      ctors.set(ctor.name, ctor);
      const qualifiedCtor = ctor.name.includes(".") ? ctor.name : `${builtinType.name}.${ctor.name}`;
      ctors.set(qualifiedCtor, ctor);
      const ctorType =
        ctor.fields.length === 0
          ? KForall(ctor.tvars ?? [], ctor.returnType)
          : KForall(ctor.tvars ?? [], KFun(ctor.fields, ctor.returnType));
      vars.set(ctor.name, ctorType);
      vars.set(qualifiedCtor, ctorType);
    }
  }

  if (mod.errors) {
    for (const [name, payloadType] of Object.entries(mod.errors)) {
      rejectIfUnsupportedType(payloadType, diagnostics, undefined, name, `error '${name}'`);
      errors.set(name, payloadType);
    }
  }

  // Validate every external strictly against the kernel-owned builtin table.
  if (mod.externals) {
    for (const [name, type] of Object.entries(mod.externals)) {
      const builtin = KERNEL_BUILTINS.get(name);
      if (!builtin) {
        emit(
          diagnostics,
          "kernel/unknown-external",
          `External '${name}' : ${formatKernelType(type)} is not in the kernel builtin table.`,
          { entry: name, actual: formatKernelType(type) },
        );
        continue;
      }
      if (!isBuiltinInstance(builtin, type)) {
        emit(
          diagnostics,
          "kernel/external-signature-mismatch",
          `External '${name}' : ${formatKernelType(type)} is not an instance of builtin signature ${builtin.display}.`,
          { entry: name, expected: builtin.display, actual: formatKernelType(type) },
        );
        continue;
      }
      vars.set(name, type);
    }
  }

  // Pass 1: register all type constructors, service operations, and top-level value signatures.
  for (const decl of mod.decls) {
    if (decl._tag === "KUnsupportedDecl") {
      emit(
        diagnostics,
        "kernel/unsupported-construct",
        `Unsupported declaration '${decl.construct}'${decl.name ? ` (${decl.name})` : ""}${decl.reason ? `: ${decl.reason}` : "."}`,
        {
          declName: decl.name,
          span: decl.span,
          entry: decl.construct,
        },
      );
      continue;
    }

    if (decl._tag === "KTypeDecl") {
      const existing = builtinTypeNames.has(decl.name) ? undefined : typeDecls.get(decl.name);
      builtinTypeNames.delete(decl.name);
      if (existing) {
        if (existing.typeParams.length !== decl.typeParams.length) {
          emit(
            diagnostics,
            "kernel/arity-mismatch",
            `Duplicate type declaration '${decl.name}' has mismatched type parameter arity (${existing.typeParams.length} vs ${decl.typeParams.length}).`,
            { declName: decl.name, span: decl.span },
          );
        } else {
          typeDecls.set(decl.name, {
            ...existing,
            constructors: [...existing.constructors, ...decl.constructors],
          });
        }
      } else {
        typeDecls.set(decl.name, decl);
      }

      for (const ctor of decl.constructors) {
        for (const fieldType of ctor.fields) {
          rejectIfUnsupportedType(fieldType, diagnostics, decl.span, decl.name, `constructor '${ctor.name}'`);
        }
        rejectIfUnsupportedType(ctor.returnType, diagnostics, decl.span, decl.name, `constructor '${ctor.name}' return type`);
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
      serviceDecls.set(decl.name, decl);
      for (const op of decl.ops) {
        for (const p of op.params) {
          rejectIfUnsupportedType(p, diagnostics, decl.span, `${decl.name}.${op.name}`, "service parameter");
        }
        rejectIfUnsupportedType(op.result, diagnostics, decl.span, `${decl.name}.${op.name}`, "service result");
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
      rejectIfUnsupportedType(decl.type, diagnostics, decl.span, decl.name, `declaration '${decl.name}'`);
      vars.set(decl.name, KForall(decl.tvars ?? [], decl.type));
    }
  }

  const baseEnv: KernelEnv = {
    vars,
    ctors,
    typeDecls,
    services,
    errors,
    eqs: new Map(),
    activeSkolems: new Set(),
  };

  // Pass 2: independently check every value declaration body against its declared type.
  const checkedDecls = new Map<string, KernelCheckedDecl>();

  for (const decl of mod.decls) {
    if (decl._tag === "KValueDecl") {
      const declEnv: KernelEnv = {
        ...baseEnv,
        boundTvars: new Set(decl.tvars ?? []),
        declName: decl.name,
      };
      const result = checkKernelTerm(declEnv, decl.body, decl.type);
      diagnostics.push(...result.diagnostics);
      const eff = extractEffectSummary(decl.type);
      checkedDecls.set(decl.name, {
        name: decl.name,
        type: KForall(decl.tvars ?? [], decl.type),
        errors: eff.errors,
        requirements: eff.requirements,
      });
      continue;
    }

    if (decl._tag === "KLayerDecl") {
      const svcDecl = serviceDecls.get(decl.service);
      if (!svcDecl) {
        emit(
          diagnostics,
          "kernel/unknown-service-op",
          `Layer '${decl.name}' provides unknown service '${decl.service}'.`,
          { declName: decl.name, span: decl.span, entry: decl.service },
        );
        continue;
      }

      const layerErrors = [...new Set(decl.errors ?? [])].sort();
      const layerReqs = [...new Set(decl.requirements ?? [])].sort();
      let layerEnv: KernelEnv = { ...baseEnv, declName: decl.name };

      for (const step of decl.setup ?? []) {
        rejectIfUnsupportedType(step.type, diagnostics, step.span ?? decl.span, decl.name, `layer setup '${step.name}'`);
        if (step.kind === "let") {
          const stepRes = checkKernelTerm(layerEnv, step.value, step.type);
          diagnostics.push(...stepRes.diagnostics);
          layerEnv = extendVars(layerEnv, [[step.name, step.type]]);
        } else {
          const stepRes = checkKernelTerm(
            layerEnv,
            step.effect,
            KEffect(step.type, layerErrors, layerReqs),
          );
          diagnostics.push(...stepRes.diagnostics);
          layerEnv = extendVars(layerEnv, [[step.name, step.type]]);
        }
      }

      const opByName = new Map(svcDecl.ops.map((op) => [op.name, op]));
      const methodByName = new Map<string, (typeof decl.methods)[number]>();
      for (const method of decl.methods) {
        if (!opByName.has(method.name)) {
          emit(
            diagnostics,
            "kernel/unknown-service-op",
            `Layer '${decl.name}' defines unknown method '${method.name}' for service '${decl.service}'.`,
            { declName: decl.name, span: method.span ?? decl.span, entry: `${decl.service}.${method.name}` },
          );
          continue;
        }
        if (methodByName.has(method.name)) {
          emit(
            diagnostics,
            "kernel/type-mismatch",
            `Layer '${decl.name}' defines duplicate method '${method.name}' for service '${decl.service}'.`,
            { declName: decl.name, span: method.span ?? decl.span, entry: `${decl.service}.${method.name}` },
          );
          continue;
        }
        methodByName.set(method.name, method);
      }

      for (const op of svcDecl.ops) {
        const method = methodByName.get(op.name);
        if (!method) {
          emit(
            diagnostics,
            "kernel/missing-field",
            `Layer '${decl.name}' is missing required method '${op.name}' for service '${decl.service}'.`,
            { declName: decl.name, span: decl.span, entry: `${decl.service}.${op.name}` },
          );
          continue;
        }
        const methodSpan = method.span ?? decl.span;
        if (method.params.length !== op.params.length) {
          emit(
            diagnostics,
            "kernel/arity-mismatch",
            `Layer method '${decl.name}.${op.name}' expects ${op.params.length} parameter(s), got ${method.params.length}.`,
            { declName: decl.name, span: methodSpan, entry: `${decl.service}.${op.name}` },
          );
        }
        for (const mp of method.params) {
          rejectIfUnsupportedType(mp.type, diagnostics, methodSpan, decl.name, `layer method '${op.name}' parameter '${mp.name}'`);
        }
        const paramCount = Math.min(method.params.length, op.params.length);
        for (let i = 0; i < paramCount; i++) {
          const mp = method.params[i]!;
          const ep = op.params[i]!;
          if (!kernelTypesEqual(mp.type, ep)) {
            emit(
              diagnostics,
              "kernel/type-mismatch",
              `Layer method '${decl.name}.${op.name}' parameter ${i + 1} mismatch: expected ${formatKernelType(ep)}, got ${formatKernelType(mp.type)}.`,
              {
                declName: decl.name,
                span: methodSpan,
                expected: formatKernelType(ep),
                actual: formatKernelType(mp.type),
              },
            );
          }
        }
        const methodEnv = extendVars(
          layerEnv,
          method.params.map((p) => [p.name, p.type] as [string, KernelType]),
        );
        const expectedRet =
          op.result._tag === "KEffect"
            ? KEffect(op.result.success, op.result.errors, [...op.result.requirements, ...layerReqs])
            : KEffect(op.result, [], layerReqs);
        const bodyRes = checkKernelTerm(methodEnv, method.body, expectedRet);
        diagnostics.push(...bodyRes.diagnostics);
      }

      checkedDecls.set(decl.name, {
        name: decl.name,
        type: KApp("Layer", [KCon(decl.service)]),
        errors: layerErrors,
        requirements: layerReqs,
      });
    }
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
