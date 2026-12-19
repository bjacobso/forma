/**
 * Type substitution for type variables, row variables, and effect variables.
 *
 * Substitutions are stored as three separate maps — one for type vars,
 * one for row vars, one for effect vars — so occurs checks can be precise.
 */
import { HashMap, Option } from "effect";
import type { Type, Row, Scheme, ERow } from "./types.js";
import {
  TFun,
  TMatch,
  TVariadic,
  TApp,
  TRow,
  TVariant,
  RExtend,
  EExtend,
  ftvType,
  ftvRow,
  fevERow,
  freeVarsScheme,
} from "./types.js";

// ---------------------------------------------------------------------------
// Substitution
// ---------------------------------------------------------------------------

export interface Subst {
  readonly tvars: ReadonlyMap<string, Type>;
  readonly rvars: ReadonlyMap<string, Row>;
  readonly evars: ReadonlyMap<string, ERow>;
}

export const emptySubst: Subst = {
  tvars: new Map(),
  rvars: new Map(),
  evars: new Map(),
};

// Effect programs can accumulate thousands of bindings. Copying the whole
// map on every unification is quadratic. Keep previous versions available for
// speculative checks and materialize insertion order only for map iteration.
class Bindings<V> implements ReadonlyMap<string, V> {
  constructor(private readonly table = HashMap.empty<string, { index: number; value: V }>()) {}

  get size() { return HashMap.size(this.table); }
  has(key: string) { return HashMap.has(this.table, key); }
  get(key: string) { return Option.getOrUndefined(HashMap.get(this.table, key))?.value; }

  bind(key: string, value: V) {
    const index = Option.getOrUndefined(HashMap.get(this.table, key))?.index ?? this.size;
    return new Bindings(HashMap.set(this.table, key, { index, value }));
  }

  private ordered() {
    const entries = new Array<[string, V]>(this.size);
    for (const [key, { index, value }] of this.table) entries[index] = [key, value];
    return new Map(entries);
  }

  entries() { return this.ordered().entries(); }
  keys() { return this.ordered().keys(); }
  values() { return this.ordered().values(); }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn: (value: V, key: string, map: ReadonlyMap<string, V>) => void, thisArg?: unknown) {
    for (const [key, value] of this) fn.call(thisArg, value, key, this);
  }
}

/** Internal to checking. Published inference snapshots retain ordinary Maps. */
export const effectSubst: Subst = {
  tvars: new Bindings<Type>(),
  rvars: new Bindings<Row>(),
  evars: new Bindings<ERow>(),
};

export function bindVariable<V>(map: ReadonlyMap<string, V>, key: string, value: V): ReadonlyMap<string, V> {
  return map instanceof Bindings ? map.bind(key, value) : new Map(map).set(key, value);
}

// ---------------------------------------------------------------------------
// Apply substitution
// ---------------------------------------------------------------------------

export function applyType(s: Subst, t: Type): Type {
  if (t.nullaryResult) {
    const { nullaryResult, ...base } = t;
    return { ...applyType(s, base), nullaryResult: applyType(s, nullaryResult) };
  }
  switch (t._tag) {
    case "TVar": {
      const hit = s.tvars.get(t.id);
      return hit ? applyType(s, hit) : t;
    }
    case "TCon":
      return t;
    case "TFun": {
      const effect = t.effect ? applyERow(s, t.effect) : undefined;
      const rest = t.rest ? applyType(s, t.rest) : undefined;
      return { ...t, ...TFun(applyType(s, t.arg), applyType(s, t.res), effect, rest, t.paramName) };
    }
    case "TVariadic": {
      const effect = t.effect ? applyERow(s, t.effect) : undefined;
      return TVariadic(applyType(s, t.rest), applyType(s, t.res), effect);
    }
    case "TApp":
      return { ...t, ...TApp(
        applyType(s, t.con),
        t.args.map((a) => applyType(s, a)),
      ) };
    case "TRow":
      return { ...t, ...TRow(applyRow(s, t.row)) };
    case "TVariant":
      return { ...t, ...TVariant(applyRow(s, t.row)) };
    case "TMatch":
      return TMatch(
        t.paramName,
        t.arms.map((arm) => ({ pattern: arm.pattern, type: applyType(s, arm.type) })),
      );
  }
}

export function applyERow(s: Subst, e: ERow): ERow {
  switch (e._tag) {
    case "EEmpty":
      return e;
    case "EVar": {
      const hit = s.evars.get(e.id);
      return hit ? applyERow(s, hit) : e;
    }
    case "EExtend":
      return EExtend(e.label, applyERow(s, e.tail));
  }
}

export function applyRow(s: Subst, r: Row): Row {
  switch (r._tag) {
    case "REmpty":
      return r;
    case "RVar": {
      const hit = s.rvars.get(r.id);
      return hit ? applyRow(s, hit) : r;
    }
    case "RExtend":
      return RExtend(r.label, applyType(s, r.type), applyRow(s, r.tail));
  }
}

function restrict<K, V>(map: ReadonlyMap<K, V>, bound: readonly K[]): ReadonlyMap<K, V> {
  // Most schemes bind fresh variables absent from the current substitution.
  // Applying a substitution only reads these maps, so sharing is safe.
  if (!bound.some(key => map.has(key))) return map;
  const result = new Map(map);
  for (const key of bound) result.delete(key);
  return result;
}

export function applyScheme(s: Subst, scheme: Scheme): Scheme {
  const info = schemeInfo(scheme);
  if (!info.normalizes &&
      !intersects(info.dependencies.tvars, s.tvars) &&
      !intersects(info.dependencies.rvars, s.rvars) &&
      !intersects(info.dependencies.evars, s.evars)) return scheme;
  const restricted: Subst = {
    tvars: restrict(s.tvars, scheme.tvars),
    rvars: restrict(s.rvars, scheme.rvars),
    evars: restrict(s.evars, scheme.evars),
  };
  return {
    ...(scheme.annotation ? {annotation:scheme.annotation} : {}),
    ...(scheme.declaration ? {declaration:scheme.declaration} : {}),
    ...(scheme.poisoned ? {poisoned:true as const} : {}),
    ...(scheme.piParam ? {piParam:true as const} : {}),
    tvars: scheme.tvars,
    rvars: scheme.rvars,
    evars: scheme.evars,
    type: applyType(restricted, scheme.type),
    constraints: scheme.constraints,
  };
}

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

export type TypeEnv = ReadonlyMap<string, Scheme>;

type FreeVars = ReturnType<typeof freeVarsScheme>;
interface SchemeInfo {
  readonly free: FreeVars;
  readonly dependencies: FreeVars;
  readonly normalizes: boolean;
}

// Schemes and their types are readonly. Weak keys keep this cache scoped to the
// lifetime of the schemes, without retaining previous analyses or substitutions.
const schemeInfos = new WeakMap<Scheme, SchemeInfo>();

function intersects<V>(vars: ReadonlySet<string>, domain: ReadonlyMap<string, V>): boolean {
  for (const v of vars) if (domain.has(v)) return true;
  return false;
}

function schemeInfo(scheme: Scheme): SchemeInfo {
  const cached = schemeInfos.get(scheme);
  if (cached) return cached;
  const dependencies: FreeVars = { tvars: new Set(), rvars: new Set(), evars: new Set() };
  let normalizes = false;
  const effect = (e: ERow): void => { fevERow(e, dependencies.evars); };
  const row = (r: Row): void => {
    if (r._tag === "RVar") dependencies.rvars.add(r.id);
    else if (r._tag === "RExtend") { type(r.type); row(r.tail); }
  };
  const type = (t: Type): void => {
    if (t.nullaryResult) type(t.nullaryResult);
    switch (t._tag) {
      case "TVar": dependencies.tvars.add(t.id); break;
      case "TCon": break;
      case "TFun":
        type(t.arg); type(t.res);
        if (t.rest) type(t.rest);
        if (t.effect) effect(t.effect);
        break;
      case "TVariadic":
        // applyType reconstructs variadics without these optional decorations.
        normalizes ||= t.arity !== undefined || t.numericOperator !== undefined;
        type(t.rest); type(t.res);
        if (t.effect) effect(t.effect);
        break;
      case "TApp": type(t.con); t.args.forEach(type); break;
      case "TRow":
      case "TVariant": row(t.row); break;
      case "TMatch": t.arms.forEach(arm => type(arm.type)); break;
    }
  };
  type(scheme.type);
  for (const v of scheme.tvars) dependencies.tvars.delete(v);
  for (const v of scheme.rvars) dependencies.rvars.delete(v);
  for (const v of scheme.evars) dependencies.evars.delete(v);
  // Generalization intentionally retains its existing free-variable semantics;
  // substitution also visits nullary results and effects inside record fields.
  const info = { free: freeVarsScheme(scheme), dependencies, normalizes };
  schemeInfos.set(scheme, info);
  return info;
}

export function applyEnv(s: Subst, env: TypeEnv): Map<string, Scheme> {
  const result = new Map<string, Scheme>();
  for (const [k, v] of env) {
    result.set(k, applyScheme(s, v));
  }
  return result;
}

export function freeVarsEnv(env: TypeEnv): {
  tvars: Set<string>;
  rvars: Set<string>;
  evars: Set<string>;
} {
  const tvars = new Set<string>();
  const rvars = new Set<string>();
  const evars = new Set<string>();
  for (const scheme of env.values()) {
    // Free vars = all vars in type minus bound vars
    const { tvars: schemeFtv, rvars: schemeRv, evars: schemeEv } = schemeInfo(scheme).free;
    for (const v of schemeFtv) tvars.add(v);
    for (const v of schemeRv) rvars.add(v);
    for (const v of schemeEv) evars.add(v);
  }
  return { tvars, rvars, evars };
}

// ---------------------------------------------------------------------------
// Occurs checks
// ---------------------------------------------------------------------------

export function occursInType(tvar: string, t: Type): boolean {
  return ftvType(t).has(tvar);
}

export function occursInRow(rvar: string, r: Row): boolean {
  const rv = new Set<string>();
  ftvRow(r, new Set(), rv);
  return rv.has(rvar);
}

export function occursInERow(evar: string, e: ERow): boolean {
  return fevERow(e).has(evar);
}
