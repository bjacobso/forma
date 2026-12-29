/**
 * Linear & Affine Capability Types (`:linear` / `:affine`) + Typestate Checker.
 */
import type { SExpr, Sym } from "../reader/types.js";
import { builtinScheme } from "./builtin-schemes.js";
import type { CoreExpr, Span, TypeExpr } from "./core-expr.js";
import { extractOperationalEffect } from "./effect-sets.js";
import { collectionOperations } from "./infer-collections.js";
import type { Subst, TypeEnv } from "./substitution.js";
import { applyType } from "./substitution.js";
import type { Type } from "./types.js";

export type LinearityQualifier = "linear" | "affine";
export type LinearityDiagnosticCode =
  | "linear/already-consumed"
  | "linear/unconsumed"
  | "linear/branch-mismatch"
  | "linear/closure-capture"
  | "linear/unknown-coercion";

export interface LinearityDiagnostic {
  readonly code: LinearityDiagnosticCode;
  readonly message: string;
  readonly span: Span;
  readonly severity: "error";
  readonly source: "linear";
  readonly help?: string | undefined;
  readonly details?: {
    readonly variable: string;
    readonly typeName?: string | undefined;
    readonly qualifier: LinearityQualifier;
    readonly firstUseSpan?: Span | undefined;
    readonly declarationSpan?: Span | undefined;
  } | undefined;
}

export interface CheckLinearityOptions {
  readonly rawExprs?: readonly SExpr[] | undefined;
  readonly qualifiers?: ReadonlyMap<string, LinearityQualifier> | undefined;
  readonly nodeTypes?: ReadonlyMap<string, Type> | undefined;
  readonly subst?: Subst | undefined;
}

const isSym = (e?: SExpr): e is Sym => e?._tag === "Sym";

export function extractLinearTypeQualifiers(rawExprs: readonly SExpr[]): Map<string, LinearityQualifier> {
  const out = new Map<string, LinearityQualifier>();
  for (const e of rawExprs) {
    if (e._tag !== "List" || e.items.length !== 4) continue;
    const [h, qual, target] = e.items;
    if (!isSym(h) || h.name !== "type" || !isSym(qual) || !target) continue;
    const q: LinearityQualifier | undefined = qual.name === ":linear" ? "linear" : qual.name === ":affine" ? "affine" : undefined;
    const n = q ? (isSym(target) ? target.name : target._tag === "List" && isSym(target.items[0]) ? target.items[0].name : undefined) : undefined;
    if (n && q) out.set(n, q);
  }
  return out;
}

interface ResourceInfo { readonly qualifier: LinearityQualifier; readonly typeName: string }
interface ResourceBinding extends ResourceInfo {
  readonly id: number;
  readonly name: string;
  readonly span: Span;
  readonly depth: number;
  readonly fields?: ReadonlyMap<string, ResourceBinding> | undefined;
}
interface CtorMeta { readonly typeName: string; readonly params: readonly string[]; readonly fields: readonly TypeExpr[] }
type State = Map<number, Span | null>;
type FailMap = Map<string, State[]>;
type LamExpr = CoreExpr & { readonly _tag: "Lam" };

const NON_VALUE = new Set("Effect Stream Fiber Layer ErrorSet RequirementSet".split(" "));
const LINEAR_SAFE = new Set("__vector Some Option.Some None Option.None Ok Result.Ok Err Result.Err reverse concat conj map reduce for-each".split(" "));

const normLbl = (s: string) => (s.startsWith(":") ? s : `:${s}`);
const comb = (a?: ResourceInfo, b?: ResourceInfo): ResourceInfo | undefined =>
  !a ? b : !b ? a : a.qualifier === "linear" ? a : b.qualifier === "linear" ? b : a;
const sSpan = (e: SExpr): Span => ({ ...(e.loc.sourceId ? { sourceId: e.loc.sourceId } : {}), start: e.loc.start, end: e.loc.end });
const sSig = (s: State) => [...s].map(([k, v]) => `${k}:${v ? 1 : 0}`).join(",");
const copyState = (d: State, s: State) => { d.clear(); for (const [k, v] of s) d.set(k, v); };
const addFail = (m: FailMap, e: string, st: State) => {
  const l = m.get(e) ?? (m.set(e, []), m.get(e)!), k = sSig(st);
  if (!l.some((x) => sSig(x) === k)) l.push(new Map(st));
};
const mergeFails = (d: FailMap, s: FailMap) => { for (const [e, ss] of s) for (const x of ss) addFail(d, e, x); };
const dedupStates = (ss: readonly State[], fb: State) => {
  const seen = new Set<string>(), out = ss.filter((s) => { const k = sSig(s); return seen.has(k) ? false : (seen.add(k), true); });
  return out.length ? out : [new Map(fb)];
};
const polyVar = (t: Type): string | undefined =>
  t._tag === "TVar" ? t.id : t._tag === "TCon" && t.name.startsWith("\0skolem:") ? t.name : undefined;
const unwrapLam = (e: CoreExpr): LamExpr | undefined =>
  e._tag === "Lam" ? e : e._tag === "Ascribe" && e.expr._tag === "Lam" ? e.expr : undefined;

export function checkProgramLinearity(exprs: readonly CoreExpr[], typeEnv: TypeEnv, options: CheckLinearityOptions = {}): readonly LinearityDiagnostic[] {
  const quals = new Map<string, LinearityQualifier>();
  if (options.rawExprs) for (const [k, v] of extractLinearTypeQualifiers(options.rawExprs)) quals.set(k, v);
  if (options.qualifiers) for (const [k, v] of options.qualifiers) quals.set(k, v);
  if (!quals.size) return [];

  const { nodeTypes, subst } = options;
  const resT = (t: Type): Type => (subst ? applyType(subst, t) : t);
  const resOpt = (t?: Type): Type | undefined => (t ? resT(t) : undefined);

  let out: LinearityDiagnostic[] = [];
  let tvarRes: ReadonlyMap<string, ResourceInfo> | undefined;
  let localLams: ReadonlyMap<string, LamExpr> = new Map();
  let nextId = 1;
  const allBindings = new Map<number, ResourceBinding>(), activePoly = new Set<string>();
  const ctorMap = new Map<string, CtorMeta>(), topLams = new Map<string, LamExpr>();

  for (const e of exprs) {
    if (e._tag === "TypeDef" && e.constructors) for (const c of e.constructors) {
      const m: CtorMeta = { typeName: e.name, params: e.typeParams ?? [], fields: c.fields };
      ctorMap.set(c.name, m); ctorMap.set(`${e.name}.${c.name}`, m);
    } else if (e._tag === "Def") { const l = unwrapLam(e.expr); if (l) topLams.set(e.name, l); }
  }
  localLams = topLams;

  const emit = (code: LinearityDiagnosticCode, span: Span, message: string, variable: string, info: ResourceInfo, firstUseSpan?: Span, declarationSpan?: Span) => {
    out.push({ code, severity: "error", source: "linear", span, message, details: { variable, typeName: info.typeName, qualifier: info.qualifier, ...(firstUseSpan ? { firstUseSpan } : {}), ...(declarationSpan ? { declarationSpan } : {}) } });
  };

  const rowFields = (raw?: Type): Map<string, Type> | undefined => {
    const t = resOpt(raw);
    if (t?._tag !== "TRow") return undefined;
    const m = new Map<string, Type>();
    for (let c = t.row; c._tag === "RExtend"; c = c.tail) m.set(normLbl(c.label), resT(c.type));
    return m.size ? m : undefined;
  };
  const appArg = (raw: Type | undefined, name: string, arity?: number): Type | undefined => {
    const t = resOpt(raw);
    return t?._tag === "TApp" && t.con._tag === "TCon" && t.con.name === name && (!arity || t.args.length === arity) && t.args[0] ? resT(t.args[0]) : undefined;
  };
  const unwrapEffT = (raw?: Type) => appArg(raw, "Effect") ?? resOpt(raw);
  const listElemT = (raw?: Type) => appArg(raw, "List", 1);
  const peelRet = (raw: Type | undefined, n: number): Type | undefined => {
    let c = resOpt(raw);
    if (!c) return undefined;
    if (!n && c.nullaryResult) return resT(c.nullaryResult);
    for (let i = 0; i < n && c; i++) { c = resT(c); c = c._tag === "TFun" ? c.res : c._tag === "TVariadic" ? (i = n, c.res) : undefined; }
    return resOpt(c);
  };
  const paramTypesOf = (raw: Type | undefined, n: number): (Type | undefined)[] => {
    const ps: (Type | undefined)[] = [];
    for (let c = resOpt(raw); ps.length < n; ) {
      if (c?._tag === "TFun") { ps.push(resT(c.arg)); c = resT(c.res); }
      else if (c?._tag === "TVariadic") ps.push(resT(c.rest));
      else ps.push(undefined);
    }
    return ps;
  };

  const resOfT = (raw?: Type): ResourceInfo | undefined => {
    const t = resOpt(raw);
    if (!t) return undefined;
    const pv = polyVar(t);
    if (pv) return tvarRes?.get(pv);
    if (t._tag === "TCon") { const q = quals.get(t.name); return q ? { qualifier: q, typeName: t.name } : undefined; }
    if (t._tag === "TApp") {
      if (t.con._tag === "TCon") {
        if (NON_VALUE.has(t.con.name)) return undefined;
        if (t.con.name === "Brand") {
          const a0 = resOpt(t.args[0]), q = a0?._tag === "TCon" ? quals.get(a0.name) : undefined;
          return q && a0?._tag === "TCon" ? { qualifier: q, typeName: a0.name } : resOfT(t.args[1]);
        }
        const cq = quals.get(t.con.name);
        if (cq) return { qualifier: cq, typeName: t.con.name };
      }
      return t.args.reduce((r, a) => comb(r, resOfT(a)), resOfT(t.con));
    }
    if (t._tag === "TRow" || t._tag === "TVariant") {
      let r: ResourceInfo | undefined;
      for (let c = t.row; c._tag === "RExtend"; c = c.tail) r = comb(r, resOfT(c.type));
      return r;
    }
    return t._tag === "TMatch" ? t.arms.reduce<ResourceInfo | undefined>((r, a) => comb(r, resOfT(a.type)), undefined) : undefined;
  };

  const resOfTe = (te: TypeExpr | undefined, pm?: ReadonlyMap<string, ResourceInfo>): ResourceInfo | undefined => {
    if (!te) return undefined;
    if (te._tag === "TESym") { const q = quals.get(te.name); return pm?.get(te.name) ?? (q ? { qualifier: q, typeName: te.name } : undefined); }
    if (te._tag === "TEApp") {
      if (te.con._tag === "TESym") { if (NON_VALUE.has(te.con.name)) return undefined; const cq = quals.get(te.con.name); if (cq) return { qualifier: cq, typeName: te.con.name }; }
      return te.args.reduce((r, a) => comb(r, resOfTe(a, pm)), resOfTe(te.con, pm));
    }
    if (te._tag === "TERow") return te.fields.reduce<ResourceInfo | undefined>((r, f) => comb(r, resOfTe(f.type, pm)), undefined);
    return te._tag === "TERowOp" ? te.operands.reduce<ResourceInfo | undefined>((r, o) => comb(r, resOfTe(o, pm)), undefined) : undefined;
  };

  const collectPoly = (pRaw: Type | undefined, iRaw: Type | undefined, m: Map<string, ResourceInfo>): void => {
    const p = resOpt(pRaw), i = resOpt(iRaw);
    if (!p || !i) return;
    const pv = polyVar(p);
    if (pv) { const r = resOfT(i); if (r) m.set(pv, comb(m.get(pv), r)!); }
    else if (p._tag === "TFun" && i._tag === "TFun") { collectPoly(p.arg, i.arg, m); collectPoly(p.res, i.res, m); }
    else if (p._tag === "TApp" && i._tag === "TApp" && p.args.length === i.args.length) { collectPoly(p.con, i.con, m); p.args.forEach((a, k) => collectPoly(a, i.args[k], m)); }
    else if (p._tag === "TRow" && i._tag === "TRow") { const f = rowFields(i); if (f) for (let c = p.row; c._tag === "RExtend"; c = c.tail) collectPoly(c.type, f.get(normLbl(c.label)), m); }
  };

  const findUnknown = (aRaw?: Type, eRaw?: Type): ResourceInfo | undefined => {
    const a = resOpt(aRaw), e = resOpt(eRaw);
    if (!a || !e) return undefined;
    if (e._tag === "TCon" && e.name === "Unknown") return resOfT(a);
    if (a._tag === "TApp" && e._tag === "TApp" && a.args.length === e.args.length && !(e.con._tag === "TCon" && (e.con.name === "ErrorSet" || e.con.name === "RequirementSet"))) {
      for (let i = 0; i < a.args.length; i++) { const f = findUnknown(a.args[i], e.args[i]); if (f) return f; }
    } else if (a._tag === "TRow" && e._tag === "TRow") {
      const af = rowFields(a), ef = rowFields(e);
      if (af && ef) for (const [k, et] of ef) { const f = findUnknown(af.get(k), et); if (f) return f; }
    } else if (a._tag === "TFun" && e._tag === "TFun") return findUnknown(e.arg, a.arg) ?? findUnknown(a.res, e.res);
    return undefined;
  };

  const resOfExpr = (e: CoreExpr, env: ReadonlyMap<string, ResourceBinding>, isEff = false): ResourceInfo | undefined => {
    const nt = nodeTypes?.get(e.id), fromNt = nt ? resOfT(isEff ? unwrapEffT(nt) : nt) : undefined;
    if (fromNt) return fromNt;
    if (e._tag === "Var") return env.get(e.name) ?? resOfT(isEff ? unwrapEffT(typeEnv.get(e.name)?.type) : typeEnv.get(e.name)?.type);
    if (e._tag === "Get" && e.record._tag === "Var" && e.label) return env.get(e.record.name)?.fields?.get(normLbl(e.label));
    return e._tag === "Record" ? e.fields.reduce<ResourceInfo | undefined>((r, f) => comb(r, resOfExpr(f.value, env)), undefined) : undefined;
  };

  const register = (name: string, rawT: Type | undefined, fb: ResourceInfo | undefined, span: Span, depth: number, env: Map<string, ResourceBinding>, state: State, own: ResourceBinding[], rec?: CoreExpr) => {
    const fRes = new Map<string, ResourceInfo>(), rf = rowFields(rawT);
    if (rf) for (const [l, ft] of rf) { const r = resOfT(ft); if (r) fRes.set(l, r); }
    if (!fRes.size && rec?._tag === "Record") for (const f of rec.fields) { const r = resOfExpr(f.value, env); if (r) fRes.set(normLbl(f.label), r); }
    if (fRes.size) {
      const fbs = new Map<string, ResourceBinding>(); let sum: ResourceInfo | undefined;
      for (const [l, info] of fRes) {
        sum = comb(sum, info);
        const b: ResourceBinding = { id: nextId++, name: `${name}.${l.replace(/^:/, "")}`, ...info, span, depth };
        allBindings.set(b.id, b); state.set(b.id, null); own.push(b); fbs.set(l, b);
      }
      env.set(name, { id: nextId++, name, ...sum!, span, depth, fields: fbs });
      return;
    }
    const info = resOfT(rawT) ?? fb;
    if (info) { const b: ResourceBinding = { id: nextId++, name, ...info, span, depth }; allBindings.set(b.id, b); env.set(name, b); state.set(b.id, null); own.push(b); }
    else env.delete(name);
  };

  const bindVal = (name: string, e: CoreExpr, isEff: boolean, span: Span, depth: number, env: Map<string, ResourceBinding>, state: State, own: ResourceBinding[]) => {
    const nt = nodeTypes?.get(e.id);
    register(name, isEff ? unwrapEffT(nt) : nt, resOfExpr(e, env, isEff), span, depth, env, state, own, isEff ? undefined : e);
  };

  const recEffErrs = (e: CoreExpr, state: State, inner: FailMap, dest: FailMap, div: boolean) => {
    mergeFails(dest, inner);
    if (div) return;
    const nt = nodeTypes?.get(e.id), eff = nt ? extractOperationalEffect(resT(nt), e.span) : undefined;
    if (eff) for (const k of eff.errors.keys()) { const err = k.startsWith("$") ? "*" : k; if (!inner.has(err) && !inner.has("*")) addFail(dest, err, state); }
  };

  const checkExit = (bindings: readonly ResourceBinding[], state: State, fails?: FailMap, div = false) => {
    const seen = new Set<number>();
    const drop = (b: ResourceBinding, suf = "") => {
      if (b.qualifier === "linear" && !seen.has(b.id)) { seen.add(b.id); emit("linear/unconsumed", b.span, `Linear '${b.name}' (${b.typeName}) unconsumed${suf}`, b.name, b, undefined, b.span); }
    };
    if (!div) for (const b of bindings) if (state.get(b.id) === null) drop(b);
    if (fails) for (const [err, ss] of fails) for (const s of ss) for (const b of bindings) { if (s.get(b.id) === null) drop(b, ` on '${err}'`); s.delete(b.id); }
    for (const b of bindings) state.delete(b.id);
  };

  const joinBranches = (states: readonly State[], before: State, span: Span, emptyDiv = true): boolean => {
    if (!states.length) return emptyDiv;
    if (states.length === 1) { copyState(before, states[0]!); return false; }
    for (const [id, prev] of [...before.entries()]) {
      if (prev !== null) continue;
      const b = allBindings.get(id);
      if (!b) continue;
      let n = 0, first: Span | null = null;
      for (const st of states) { const s = st.get(id); if (s) { n++; first ??= s; } }
      if (n === states.length) before.set(id, first);
      else if (n > 0) {
        if (b.qualifier === "linear") emit("linear/branch-mismatch", span, `Linear '${b.name}' (${b.typeName}) consumed inconsistently across branches`, b.name, b, first ?? undefined, b.span);
        before.set(id, first);
      }
    }
    return false;
  };

  const consumeOne = (b: ResourceBinding, span: Span, state: State, depth: number) => {
    if (b.depth < depth) {
      emit("linear/closure-capture", span, `Cannot capture ${b.qualifier} '${b.name}' (${b.typeName})`, b.name, b, undefined, b.span);
      if (state.get(b.id) === null) state.set(b.id, span);
    } else if (state.get(b.id)) {
      emit("linear/already-consumed", span, `${b.qualifier} '${b.name}' (${b.typeName}) already consumed`, b.name, b, state.get(b.id)!, b.span);
    } else state.set(b.id, span);
  };
  const consume = (b: ResourceBinding, span: Span, state: State, depth: number) => {
    if (b.fields) for (const fb of b.fields.values()) consumeOne(fb, span, state, depth);
    else consumeOne(b, span, state, depth);
  };
  const consumeField = (rootName: string, label: string, span: Span, env: ReadonlyMap<string, ResourceBinding>, state: State, depth: number): boolean => {
    const root = env.get(rootName);
    if (!root?.fields) return false;
    const fb = root.fields.get(normLbl(label));
    if (fb) consumeOne(fb, span, state, depth);
    return true;
  };

  const checkPoly = (fn: string, instT: Type | undefined, argTs: readonly (Type | undefined)[], resTy: Type | undefined, span: Span, env: ReadonlyMap<string, ResourceBinding>) => {
    if (env.has(fn) || ctorMap.has(fn) || LINEAR_SAFE.has(fn)) return;
    const matchP = (polyT?: Type) => {
      const m = new Map<string, ResourceInfo>();
      if (!polyT) return m;
      collectPoly(polyT, instT, m);
      paramTypesOf(polyT, argTs.length).forEach((p, i) => collectPoly(p, argTs[i], m));
      collectPoly(peelRet(polyT, argTs.length), resTy, m);
      return m;
    };
    const lam = localLams.get(fn);
    if (lam) {
      const lamT = nodeTypes?.get(lam.id) ?? typeEnv.get(fn)?.type, tvarMap = matchP(lamT);
      if (!tvarMap.size) return;
      const key = `${fn}|${[...tvarMap].map(([k, v]) => `${k}:${v.qualifier}:${v.typeName}`).sort().join(",")}`;
      if (activePoly.has(key)) return;
      activePoly.add(key);
      const prevOut = out, prevTvar = tvarRes, subOut: LinearityDiagnostic[] = [];
      out = subOut; tvarRes = tvarMap;
      checkExpr(lam, new Map(), new Map(), 0, new Map(), lamT);
      out = prevOut; tvarRes = prevTvar;
      activePoly.delete(key);
      for (const d of subOut) out.push({ ...d, span, message: `Polymorphic '${fn}': ${d.message}`, details: d.details ? { ...d.details, declarationSpan: d.details.declarationSpan ?? d.span } : undefined });
      return;
    }
    const envS = typeEnv.get(fn), bS = builtinScheme(fn), scheme = envS ?? bS;
    const isDrop = (Boolean(bS) && fn !== "filter") || collectionOperations.has(fn);
    let r: ResourceInfo | undefined;
    if (scheme?.tvars.length) for (const v of matchP(scheme.type).values()) r = comb(r, v);
    else if (isDrop || fn.startsWith("ref-") || fn === "filter") for (const a of argTs) r = comb(r, resOfT(a));
    if (!r) return;
    if (isDrop) { if (r.qualifier === "linear") emit("linear/unconsumed", span, `'${fn}' drops linear ${r.typeName}`, fn, r); }
    else emit(r.qualifier === "linear" && !fn.startsWith("ref-") && fn !== "filter" ? "linear/unconsumed" : "linear/already-consumed", span, `Polymorphic '${fn}' invalid for ${r.qualifier} ${r.typeName}`, fn, r);
  };

  const bindCtor = (con: string, subPats: readonly SExpr[], rt: Type | undefined, env: Map<string, ResourceBinding>, state: State, own: ResourceBinding[], depth: number, sp?: Span) => {
    const sh = con.slice(con.lastIndexOf(".") + 1);
    if (rt?._tag === "TApp" && subPats[0]) {
      if ((sh === "Some" && rt.args.length === 1) || (sh === "Ok" && rt.args.length === 2)) { bindPat(subPats[0], rt.args[0], undefined, env, state, own, depth, undefined, sp); return; }
      if (sh === "Err" && rt.args.length === 2) { bindPat(subPats[0], rt.args[1], undefined, env, state, own, depth, undefined, sp); return; }
    }
    const ctor = ctorMap.get(con) ?? ctorMap.get(sh);
    if (!ctor) return;
    const pm = new Map<string, ResourceInfo>();
    if (rt?._tag === "TApp" && rt.args.length === ctor.params.length) ctor.params.forEach((tp, i) => { const r = resOfT(rt.args[i]); if (r) pm.set(tp, r); });
    subPats.forEach((p, i) => bindPat(p, undefined, resOfTe(ctor.fields[i], pm.size ? pm : undefined), env, state, own, depth, undefined, sp));
  };

  const bindPat = (pat: SExpr, patT: Type | undefined, fb: ResourceInfo | undefined, env: Map<string, ResourceBinding>, state: State, own: ResourceBinding[], depth: number, vecArity?: number, spanOv?: Span) => {
    const rt = resOpt(patT), pr = resOfT(rt) ?? fb, sp = spanOv ?? sSpan(pat);
    const dropPat = (r: ResourceInfo | undefined, v = "_") => { if (r?.qualifier === "linear") emit("linear/unconsumed", sp, `Pattern drops linear ${r.typeName}`, v, r); };
    if (isSym(pat)) {
      if (pat.name === "_") dropPat(pr);
      else if (!pat.name.startsWith(":") && !/^[A-Z]/.test(pat.name)) register(pat.name, rt, fb, sp, depth, env, state, own);
      return;
    }
    if (pat._tag === "Vector") {
      const tuple = rt?._tag === "TApp" && rt.con._tag === "TCon" && rt.con.name === "Tuple" ? rt.args : undefined, elemT = listElemT(rt);
      let rest = false, fixed = 0;
      for (let i = 0; i < pat.items.length; i++) {
        const it = pat.items[i]!;
        if (isSym(it) && it.name === "&") { rest = true; if (pat.items[i + 1]) bindPat(pat.items[i + 1]!, rt, fb, env, state, own, depth); break; }
        fixed++;
        const et = tuple?.[i] ?? elemT;
        bindPat(it, et, et ? resOfT(et) : fb, env, state, own, depth);
      }
      if (!rest && vecArity !== undefined && fixed < vecArity) dropPat(resOfT(elemT) ?? fb);
      return;
    }
    if (pat._tag === "Map") {
      const fts = rowFields(rt), bound = new Set<string>();
      let asT: Sym | undefined;
      for (const [k, v] of pat.pairs) {
        if (isSym(k) && k.name === ":keys" && v._tag === "Vector") for (const ks of v.items) { if (isSym(ks)) { const l = normLbl(ks.name); bound.add(l); bindPat(ks, fts?.get(l), undefined, env, state, own, depth); } }
        else if (isSym(k) && k.name === ":as" && isSym(v)) asT = v;
        else { const rk = isSym(k) ? k.name : k._tag === "Str" ? k.value : undefined; if (rk) { const l = normLbl(rk); bound.add(l); bindPat(v, fts?.get(l), undefined, env, state, own, depth); } }
      }
      if (asT) {
        if ([...bound].some((l) => resOfT(fts?.get(l))) && pr) emit("linear/already-consumed", sSpan(asT), `':as ${asT.name}' duplicates ${pr.typeName}`, asT.name, pr);
        else bindPat(asT, rt, fb, env, state, own, depth);
      } else if (fts) for (const [l, ft] of fts) if (!bound.has(l)) dropPat(resOfT(ft), l);
      return;
    }
    if (pat._tag === "List" && isSym(pat.items[0])) bindCtor(pat.items[0].name, pat.items.slice(1), rt, env, state, own, depth);
  };

  const runEff = (target: CoreExpr, env: ReadonlyMap<string, ResourceBinding>, start: State, depth: number) => {
    const state = new Map(start), inner: FailMap = new Map(), fails: FailMap = new Map();
    const div = checkExpr(target, env, state, depth, inner);
    recEffErrs(target, state, inner, fails, div);
    return { state, fails, div };
  };

  const checkExpr = (expr: CoreExpr, env: ReadonlyMap<string, ResourceBinding>, state: State, depth: number, fails: FailMap, expT?: Type, skipPoly = false): boolean => {
    if (expT && expr._tag !== "Lam" && expr._tag !== "Def") {
      const er = resT(expT), c = findUnknown(nodeTypes?.get(expr.id), expT) ?? (er._tag === "TCon" && er.name === "Unknown" ? resOfExpr(expr, env) : undefined);
      if (c) emit("linear/unknown-coercion", expr.span, `Cannot coerce ${c.qualifier} ${c.typeName} to Unknown`, expr._tag === "Var" ? expr.name : c.typeName, c);
    }

    switch (expr._tag) {
      case "Lit": case "TypeDef": case "DefClass": case "DefService": return false;
      case "Var": {
        const b = env.get(expr.name);
        if (b) { consume(b, expr.span, state, depth); return false; }
        const dot = expr.name.indexOf(".");
        if (dot > 0 && dot < expr.name.length - 1) {
          const rn = expr.name.slice(0, dot);
          if (consumeField(rn, expr.name.slice(dot + 1), expr.span, env, state, depth)) return false;
          const root = env.get(rn); if (root) { consume(root, expr.span, state, depth); return false; }
        }
        if (!skipPoly) checkPoly(expr.name, nodeTypes?.get(expr.id), [], undefined, expr.span, env);
        return false;
      }
      case "Lam": {
        const d = depth + 1, lamEnv = new Map(env), lamT = expT ?? nodeTypes?.get(expr.id), own: ResourceBinding[] = [];
        paramTypesOf(lamT, expr.params.length).forEach((pt, i) => register(expr.params[i]!.name, pt, undefined, expr.params[i]!.span, d, lamEnv, state, own));
        if (expr.restParam) lamEnv.delete(expr.restParam.name);
        const inner: FailMap = new Map(), lamFail: FailMap = new Map();
        const div = checkExpr(expr.body, lamEnv, state, d, inner, peelRet(lamT, expr.params.length));
        recEffErrs(expr.body, state, inner, lamFail, div);
        checkExit(own, state, lamFail, div);
        return false;
      }
      case "App": {
        if (expr.fn._tag === "Var" && !env.has(expr.fn.name)) {
          const op = expr.fn.name;
          if (op === "ensuring" && expr.args.length === 2) {
            const sub = runEff(expr.args[0]!, env, state, depth);
            if (!sub.div) { checkExpr(expr.args[1]!, env, sub.state, depth, fails); copyState(state, sub.state); }
            for (const [e, ss] of sub.fails) for (const s of ss) { const fs = new Map(s); checkExpr(expr.args[1]!, env, fs, depth, fails); addFail(fails, e, fs); }
            return sub.div;
          }
          if ((op === "result" || op === "option" || op === "or-else-succeed") && expr.args.length >= 1) {
            const sub = runEff(expr.args[0]!, env, state, depth), exits: State[] = sub.div ? [] : [sub.state];
            if (op === "or-else-succeed" && expr.args.length === 2) {
              for (const st of dedupStates([...sub.fails.values()].flat(), state)) { const fb = new Map(st); if (!checkExpr(expr.args[1]!, env, fb, depth, fails)) exits.push(fb); }
            } else for (const ss of sub.fails.values()) exits.push(...ss);
            return joinBranches(exits, state, expr.span);
          }
          if (op === "__vector") { const el = listElemT(nodeTypes?.get(expr.id)); for (const a of expr.args) checkExpr(a, env, state, depth, fails, el); return false; }
        }
        const argTs = expr.args.map((a) => nodeTypes?.get(a.id));
        let cParams: (Type | undefined)[], skipArg = -1;
        if (expr.fn._tag === "Var") {
          const fn = expr.fn.name;
          checkExpr(expr.fn, env, state, depth, fails, undefined, true);
          checkPoly(fn, nodeTypes?.get(expr.fn.id), argTs, nodeTypes?.get(expr.id), expr.span, env);
          cParams = paramTypesOf(typeEnv.get(fn)?.type ?? builtinScheme(fn)?.type ?? nodeTypes?.get(expr.fn.id), expr.args.length);
          if ((fn === "map" || fn === "for-each") && expr.args.length >= 2) {
            const ci = fn === "map" ? 0 : 1, cb = expr.args[ci]!, el = listElemT(argTs[1 - ci]);
            if (cb._tag === "Var" && el) { checkPoly(cb.name, nodeTypes?.get(cb.id), [el], undefined, cb.span, env); skipArg = ci; }
          } else if (fn === "reduce" && expr.args.length >= 3 && expr.args[0]?._tag === "Var") {
            const el = listElemT(argTs[2]);
            if (argTs[1] || el) { checkPoly(expr.args[0].name, nodeTypes?.get(expr.args[0].id), [argTs[1], el], argTs[1], expr.args[0].span, env); skipArg = 0; }
          }
        } else { checkExpr(expr.fn, env, state, depth, fails); cParams = paramTypesOf(nodeTypes?.get(expr.fn.id), expr.args.length); }
        expr.args.forEach((a, i) => checkExpr(a, env, state, depth, fails, cParams[i], i === skipArg));
        return false;
      }
      case "Let":
      case "EffectDo": {
        const isEff = expr._tag === "EffectDo", localEnv = new Map(env), prevLams = localLams, nextLams = new Map(localLams), own: ResourceBinding[] = [];
        localLams = nextLams;
        let div = false;
        const step = (e: CoreExpr, exp?: Type) => {
          if (!isEff) return checkExpr(e, localEnv, state, depth, fails, exp);
          const inner: FailMap = new Map(), d = checkExpr(e, localEnv, state, depth, inner);
          recEffErrs(e, state, inner, fails, d); return d;
        };
        for (const b of expr.bindings) {
          if (step(b.expr)) { div = true; break; }
          const lam = !isEff ? unwrapLam(b.expr) : undefined;
          if (lam) nextLams.set(b.name, lam); else nextLams.delete(b.name);
          bindVal(b.name, b.expr, isEff, b.span, depth, localEnv, state, own);
        }
        if (!div) div = step(expr.body, expT);
        localLams = prevLams;
        checkExit(own, state, fails, div);
        return div;
      }
      case "If": {
        if (checkExpr(expr.cond, env, state, depth, fails)) return true;
        const t = expT ?? nodeTypes?.get(expr.id), tS = new Map(state), eS = new Map(state), exits: State[] = [];
        if (!checkExpr(expr.then, env, tS, depth, fails, t)) exits.push(tS);
        if (!checkExpr(expr.else_, env, eS, depth, fails, t)) exits.push(eS);
        return joinBranches(exits, state, expr.span);
      }
      case "Match": {
        const sInfo = resOfExpr(expr.scrutinee, env), sT = nodeTypes?.get(expr.scrutinee.id);
        const vecArity = expr.scrutinee._tag === "App" && expr.scrutinee.fn._tag === "Var" && expr.scrutinee.fn.name === "__vector" ? expr.scrutinee.args.length : undefined;
        if (checkExpr(expr.scrutinee, env, state, depth, fails)) return true;
        const mT = expT ?? nodeTypes?.get(expr.id), armStates: State[] = [];
        for (const arm of expr.arms) {
          const armS = new Map(state), armEnv = new Map(env), own: ResourceBinding[] = [], armFail: FailMap = new Map();
          if (arm.pattern._tag === "PWild") { if (sInfo?.qualifier === "linear") emit("linear/unconsumed", arm.body.span, `Pattern drops linear ${sInfo.typeName}`, "_", sInfo); }
          else if (arm.pattern._tag === "PCon") {
            const loc = { start: arm.body.span.start, end: arm.body.span.end, line: 1, col: 1 };
            bindCtor(arm.pattern.name, arm.pattern.vars.map((v) => ({ _tag: "Sym" as const, name: v, loc })), resOpt(sT), armEnv, armS, own, depth, arm.body.span);
          } else if (arm.pattern._tag === "PData") bindPat(arm.pattern.syntax, sT, sInfo, armEnv, armS, own, depth, vecArity);
          else if (arm.pattern._tag === "PVariant" && arm.pattern.payload) {
            let pT: Type | undefined;
            const rs = resOpt(sT);
            if (rs?._tag === "TVariant") for (let c = rs.row; c._tag === "RExtend"; c = c.tail) if (c.label === arm.pattern.tag || c.label === normLbl(arm.pattern.tag)) { pT = c.type; break; }
            bindPat(arm.pattern.payload, pT, undefined, armEnv, armS, own, depth);
          }
          const armD = checkExpr(arm.body, armEnv, armS, depth, armFail, mT);
          checkExit(own, armS, armFail, armD);
          mergeFails(fails, armFail);
          if (!armD) armStates.push(armS);
        }
        return joinBranches(armStates, state, expr.span, expr.arms.length > 0);
      }
      case "Record": { const ef = rowFields(expT); for (const f of expr.fields) checkExpr(f.value, env, state, depth, fails, ef?.get(normLbl(f.label))); return false; }
      case "Get": {
        if (expr.record._tag === "Var" && expr.label && !expr.key && consumeField(expr.record.name, expr.label, expr.span, env, state, depth)) return false;
        checkExpr(expr.record, env, state, depth, fails);
        if (expr.key) checkExpr(expr.key, env, state, depth, fails);
        return false;
      }
      case "Ascribe": return checkExpr(expr.expr, env, state, depth, fails, nodeTypes?.get(expr.id));
      case "EffectFail": checkExpr(expr.payload, env, state, depth, fails); addFail(fails, expr.errorName || "*", state); return true;
      case "EffectCatch": {
        const sub = runEff(expr.body, env, state, depth), exits: State[] = sub.div ? [] : [sub.state], caught = new Set<string>();
        let all = false;
        for (const arm of expr.arms) {
          const snaps: State[] = [];
          if (arm.errorName === "_") { all = true; for (const [e, s] of sub.fails) if (!caught.has(e)) snaps.push(...s); }
          else { caught.add(arm.errorName); snaps.push(...(sub.fails.get(arm.errorName) ?? []), ...(sub.fails.get("*") ?? [])); }
          for (const st of dedupStates(snaps, state)) {
            const aEnv = new Map(env); aEnv.delete(arm.binding.name);
            const aSub = runEff(arm.handler, aEnv, st, depth);
            mergeFails(fails, aSub.fails);
            if (!aSub.div) exits.push(aSub.state);
          }
        }
        if (!all) for (const [e, ss] of sub.fails) if (!caught.has(e)) for (const s of ss) addFail(fails, e, s);
        return joinBranches(exits, state, expr.span);
      }
      case "Def": checkExpr(expr.expr, env, state, depth, fails, typeEnv.get(expr.name)?.type); return false;
      case "DefLayer": {
        if (expr.body.kind === "compose") { checkExpr(expr.body.expr, env, state, depth, fails); return false; }
        const sEnv = new Map(env), own: ResourceBinding[] = [], sFail: FailMap = new Map();
        let div = false;
        for (const st of expr.body.setup) {
          const inner: FailMap = new Map(), d = checkExpr(st.binding.expr, sEnv, state, depth, inner);
          if (st.kind === "bind") recEffErrs(st.binding.expr, state, inner, sFail, d); else mergeFails(sFail, inner);
          if (d) { div = true; break; }
          bindVal(st.binding.name, st.binding.expr, st.kind === "bind", st.binding.span, depth, sEnv, state, own);
        }
        for (const m of expr.body.methods) { const mEnv = new Map(sEnv); for (const p of m.params ?? []) mEnv.delete(p.name); checkExpr(m.body, mEnv, state, depth + 1, new Map()); }
        checkExit(own, state, sFail, div);
        return false;
      }
      case "Instance": for (const m of expr.methods) checkExpr(m.expr, env, state, depth, fails); return false;
      case "DSLForm": for (const c of expr.children) checkExpr(c.expr, env, state, depth, fails); return false;
    }
  };

  const rootEnv = new Map<string, ResourceBinding>(), rootState: State = new Map(), rootOwn: ResourceBinding[] = [], rootFail: FailMap = new Map();
  for (const e of exprs) {
    checkExpr(e, rootEnv, rootState, 0, rootFail);
    if (e._tag === "Def" && !unwrapLam(e.expr)) register(e.name, typeEnv.get(e.name)?.type ?? nodeTypes?.get(e.expr.id), resOfExpr(e.expr, rootEnv), e.span, 0, rootEnv, rootState, rootOwn, e.expr);
  }
  checkExit(rootOwn, rootState, rootFail, false);
  return out;
}
