/**
 * GADT & Existential support: rigid skolem representation, scoped local
 * equality refinement, and non-mutating GADT unification for match arms
 * and uninhabited-arm exhaustiveness pruning.
 */
import type { Type, Row, Scheme, TCon } from "./types.js";
import {
  TCon as mkTCon,
  TFun,
  TMatch,
  TVariadic,
  TApp,
  TRow,
  TVariant,
  RExtend,
  flattenRow,
  buildRow,
} from "./types.js";
import type { Subst, TypeEnv } from "./substitution.js";
import { applyType, applyRow, occursInType, occursInRow } from "./substitution.js";

// ---------------------------------------------------------------------------
// Rigid Skolems
// ---------------------------------------------------------------------------

export const SKOLEM_PREFIX = "\0skolem:";

/** Create a unique rigid skolem type constant. */
export function makeSkolem(id: number, displayName: string): TCon {
  return mkTCon(`${SKOLEM_PREFIX}${id}:${displayName}`);
}

export function isSkolemName(name: string): boolean {
  return name.startsWith(SKOLEM_PREFIX);
}

export function isSkolem(t: Type): boolean {
  return t._tag === "TCon" && t.name.startsWith(SKOLEM_PREFIX);
}

/** Extract the human-readable display name from a skolem TCon name. */
export function skolemDisplayName(name: string): string {
  if (!name.startsWith(SKOLEM_PREFIX)) return name;
  const rest = name.slice(SKOLEM_PREFIX.length);
  const colon = rest.indexOf(":");
  return colon === -1 ? rest : rest.slice(colon + 1);
}

/** Collect all skolem names occurring anywhere inside a Type. */
export function skolemsInType(t: Type, out: Set<string> = new Set()): Set<string> {
  if (t.nullaryResult) skolemsInType(t.nullaryResult, out);
  switch (t._tag) {
    case "TVar":
      return out;
    case "TCon":
      if (t.name.startsWith(SKOLEM_PREFIX)) out.add(t.name);
      return out;
    case "TFun":
      skolemsInType(t.arg, out);
      skolemsInType(t.res, out);
      if (t.rest) skolemsInType(t.rest, out);
      return out;
    case "TVariadic":
      skolemsInType(t.rest, out);
      skolemsInType(t.res, out);
      return out;
    case "TApp":
      skolemsInType(t.con, out);
      for (const arg of t.args) skolemsInType(arg, out);
      return out;
    case "TRow":
    case "TVariant":
      skolemsInRow(t.row, out);
      return out;
    case "TMatch":
      for (const arm of t.arms) skolemsInType(arm.type, out);
      return out;
  }
}

function skolemsInRow(r: Row, out: Set<string>): void {
  let cur: Row = r;
  while (cur._tag === "RExtend") {
    skolemsInType(cur.type, out);
    cur = cur.tail;
  }
}

/** Collect all skolem names occurring anywhere in a TypeEnv. */
export function skolemsInEnv(env: TypeEnv, out: Set<string> = new Set()): Set<string> {
  for (const scheme of env.values()) {
    skolemsInType(scheme.type, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Scoped Local Equality Refinement
// ---------------------------------------------------------------------------

/**
 * Local type equalities learned inside a single GADT match arm.
 * Never written to the global substitution `ctx.subst`, so equalities cannot
 * leak into sibling arms or outside the `match`.
 */
export interface LocalRefinement {
  readonly skolemEqs: ReadonlyMap<string, Type>;
  readonly tvarEqs: ReadonlyMap<string, Type>;
  readonly rvarEqs: ReadonlyMap<string, Row>;
}

export const emptyLocalRefinement: LocalRefinement = {
  skolemEqs: new Map(),
  tvarEqs: new Map(),
  rvarEqs: new Map(),
};

export function isLocalRefinementEmpty(ref: LocalRefinement): boolean {
  return ref.skolemEqs.size === 0 && ref.tvarEqs.size === 0 && ref.rvarEqs.size === 0;
}

export function applyLocalRefinement(ref: LocalRefinement, t: Type): Type {
  if (isLocalRefinementEmpty(ref)) return t;
  return applyLocalType(ref, t, new Set());
}

function applyLocalType(ref: LocalRefinement, t: Type, seen: Set<string>): Type {
  if (t.nullaryResult) {
    const { nullaryResult, ...base } = t;
    return {
      ...applyLocalType(ref, base, seen),
      nullaryResult: applyLocalType(ref, nullaryResult, seen),
    };
  }
  switch (t._tag) {
    case "TVar": {
      const hit = ref.tvarEqs.get(t.id);
      if (!hit || seen.has(`t:${t.id}`)) return t;
      const next = new Set(seen);
      next.add(`t:${t.id}`);
      return applyLocalType(ref, hit, next);
    }
    case "TCon": {
      const hit = ref.skolemEqs.get(t.name);
      if (!hit || seen.has(`s:${t.name}`)) return t;
      const next = new Set(seen);
      next.add(`s:${t.name}`);
      return applyLocalType(ref, hit, next);
    }
    case "TFun": {
      const rest = t.rest ? applyLocalType(ref, t.rest, seen) : undefined;
      return {
        ...t,
        ...TFun(applyLocalType(ref, t.arg, seen), applyLocalType(ref, t.res, seen), t.effect, rest, t.paramName),
      };
    }
    case "TVariadic":
      return TVariadic(applyLocalType(ref, t.rest, seen), applyLocalType(ref, t.res, seen), t.effect);
    case "TApp":
      return {
        ...t,
        ...TApp(
          applyLocalType(ref, t.con, seen),
          t.args.map((a) => applyLocalType(ref, a, seen)),
        ),
      };
    case "TRow":
      return { ...t, ...TRow(applyLocalRow(ref, t.row, seen)) };
    case "TVariant":
      return { ...t, ...TVariant(applyLocalRow(ref, t.row, seen)) };
    case "TMatch":
      return TMatch(
        t.paramName,
        t.arms.map((arm) => ({ pattern: arm.pattern, type: applyLocalType(ref, arm.type, seen) })),
      );
  }
}

function applyLocalRow(ref: LocalRefinement, r: Row, seen: Set<string>): Row {
  switch (r._tag) {
    case "REmpty":
      return r;
    case "RVar": {
      const hit = ref.rvarEqs.get(r.id);
      if (!hit || seen.has(`r:${r.id}`)) return r;
      const next = new Set(seen);
      next.add(`r:${r.id}`);
      return applyLocalRow(ref, hit, next);
    }
    case "RExtend":
      return RExtend(r.label, applyLocalType(ref, r.type, seen), applyLocalRow(ref, r.tail, seen));
  }
}

function restrictMap<V>(map: ReadonlyMap<string, V>, bound: readonly string[]): ReadonlyMap<string, V> {
  if (!bound.some((k) => map.has(k))) return map;
  const next = new Map(map);
  for (const k of bound) next.delete(k);
  return next;
}

export function applyLocalRefinementScheme(ref: LocalRefinement, scheme: Scheme): Scheme {
  if (isLocalRefinementEmpty(ref)) return scheme;
  const restricted: LocalRefinement = {
    skolemEqs: ref.skolemEqs,
    tvarEqs: restrictMap(ref.tvarEqs, scheme.tvars),
    rvarEqs: restrictMap(ref.rvarEqs, scheme.rvars),
  };
  return {
    ...(scheme.annotation ? { annotation: scheme.annotation } : {}),
    ...(scheme.declaration ? { declaration: scheme.declaration } : {}),
    ...(scheme.poisoned ? { poisoned: true as const } : {}),
    tvars: scheme.tvars,
    rvars: scheme.rvars,
    evars: scheme.evars,
    type: applyLocalRefinement(restricted, scheme.type),
    constraints: scheme.constraints,
  };
}

export function applyLocalRefinementEnv(ref: LocalRefinement, env: TypeEnv): Map<string, Scheme> {
  if (isLocalRefinementEmpty(ref)) return new Map(env);
  const out = new Map<string, Scheme>();
  for (const [k, v] of env) {
    out.set(k, applyLocalRefinementScheme(ref, v));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Non-mutating GADT Unification
// ---------------------------------------------------------------------------

/**
 * Unify a scrutinee type against a GADT constructor's instantiated return type
 * without mutating the global substitution.
 *
 * Skolems in the scrutinee (or return type) are allowed to be equated to
 * types in `skolemEqs`, and type/row variables are recorded in `tvarEqs`/`rvarEqs`.
 * Returns `undefined` when the two types are incompatible (e.g., `Order Draft`
 * vs `Order Paid` — used both for pattern errors and uninhabited-arm pruning).
 */
export function unifyGadt(
  scrut: Type,
  conRet: Type,
  globalSubst: Subst,
): LocalRefinement | undefined {
  const skolemEqs = new Map<string, Type>();
  const tvarEqs = new Map<string, Type>();
  const rvarEqs = new Map<string, Row>();
  const ref: LocalRefinement = { skolemEqs, tvarEqs, rvarEqs };

  const resolve = (t: Type): Type => applyLocalRefinement(ref, applyType(globalSubst, t));
  const resolveRow = (r: Row): Row => applyLocalRow(ref, applyRow(globalSubst, r), new Set());

  const unifyTypes = (t1: Type, t2: Type): boolean => {
    const a = resolve(t1);
    const b = resolve(t2);

    if (a._tag === "TVar") {
      if (b._tag === "TVar" && a.id === b.id) return true;
      if (occursInType(a.id, b)) return false;
      tvarEqs.set(a.id, b);
      return true;
    }
    if (b._tag === "TVar") {
      if (occursInType(b.id, a)) return false;
      tvarEqs.set(b.id, a);
      return true;
    }

    if (a._tag === "TCon" && b._tag === "TCon" && isSkolemName(a.name) && a.name === b.name) return true;
    if (a._tag === "TCon" && isSkolemName(a.name)) {
      if (skolemsInType(b).has(a.name)) return false;
      skolemEqs.set(a.name, b);
      return true;
    }
    if (b._tag === "TCon" && isSkolemName(b.name)) {
      if (skolemsInType(a).has(b.name)) return false;
      skolemEqs.set(b.name, a);
      return true;
    }

    if (a._tag === "TCon" && a.name === "Unknown") return true;
    if (b._tag === "TCon" && b.name === "Unknown") return true;

    if (a._tag === "TCon" && b._tag === "TCon") {
      return a.name === b.name;
    }

    if (a._tag === "TApp" && b._tag === "TApp") {
      if (a.args.length !== b.args.length) return false;
      if (!unifyTypes(a.con, b.con)) return false;
      for (let i = 0; i < a.args.length; i++) {
        if (!unifyTypes(a.args[i]!, b.args[i]!)) return false;
      }
      return true;
    }

    if (a._tag === "TFun" && b._tag === "TFun") {
      if (!unifyTypes(a.arg, b.arg)) return false;
      if (!unifyTypes(a.res, b.res)) return false;
      if (a.rest && b.rest && !unifyTypes(a.rest, b.rest)) return false;
      return true;
    }

    if (a._tag === "TRow" && b._tag === "TRow") {
      return unifyRowPair(a.row, b.row);
    }

    return false;
  };

  const unifyRowPair = (r1: Row, r2: Row): boolean => {
    const a = resolveRow(r1);
    const b = resolveRow(r2);

    if (a._tag === "RVar") {
      if (b._tag === "RVar" && a.id === b.id) return true;
      if (occursInRow(a.id, b)) return false;
      rvarEqs.set(a.id, b);
      return true;
    }
    if (b._tag === "RVar") {
      if (occursInRow(b.id, a)) return false;
      rvarEqs.set(b.id, a);
      return true;
    }
    if (a._tag === "REmpty" && b._tag === "REmpty") return true;

    const A = flattenRow(a);
    const B = flattenRow(b);

    for (const [k, tA] of A.fields) {
      const tB = B.fields.get(k);
      if (tB && !unifyTypes(tA, tB)) return false;
    }

    const onlyA = new Map<string, Type>();
    for (const [k, tA] of A.fields) {
      if (!B.fields.has(k)) onlyA.set(k, tA);
    }
    const onlyB = new Map<string, Type>();
    for (const [k, tB] of B.fields) {
      if (!A.fields.has(k)) onlyB.set(k, tB);
    }

    const aTail = resolveRow(A.tail);
    const bTail = resolveRow(B.tail);

    if (onlyB.size > 0 && aTail._tag === "REmpty") return false;
    if (onlyA.size > 0 && bTail._tag === "REmpty") return false;

    if (onlyA.size === 0 && onlyB.size === 0) return unifyRowPair(aTail, bTail);
    if (onlyB.size === 0) return unifyRowPair(bTail, buildRow(onlyA, aTail));
    if (onlyA.size === 0) return unifyRowPair(aTail, buildRow(onlyB, bTail));
    return false;
  };

  return unifyTypes(scrut, conRet) ? ref : undefined;
}
