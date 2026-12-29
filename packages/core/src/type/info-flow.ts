/**
 * Lattice Information-Flow / PII Taint Type Checker (`lattice` & `Classified`).
 */
import type { List, SExpr, SMap, SSet, Sym, Vector } from "../reader/types.js";
import type { Span } from "./core-expr.js";

export type InfoFlowDiagnosticCode =
  | "flow/cyclic-lattice"
  | "flow/level-violation"
  | "flow/unknown-level"
  | "flow/invalid-lattice";

export interface InfoFlowDiagnostic {
  readonly code: InfoFlowDiagnosticCode;
  readonly message: string;
  readonly severity: "error";
  readonly span: Span;
  readonly latticeName?: string | undefined;
  readonly actualLevel?: string | undefined;
  readonly expectedLevel?: string | undefined;
  readonly sinkName?: string | undefined;
  readonly implicitFlow?: boolean | undefined;
  readonly cycle?: readonly string[] | undefined;
}

export interface LatticeEdge { readonly from: string; readonly to: string; readonly span: Span }

export interface SecurityLattice {
  readonly name: string;
  readonly levels: ReadonlySet<string>;
  readonly edges: readonly LatticeEdge[];
  readonly span: Span;
  flowsTo(from: string, to: string): boolean;
  join(a: string, b: string): string | undefined;
}

export interface InfoFlowCheckOptions { readonly lattices?: readonly SecurityLattice[] | undefined }
export interface InfoFlowCheckResult {
  readonly ok: boolean;
  readonly lattices: ReadonlyMap<string, SecurityLattice>;
  readonly diagnostics: readonly InfoFlowDiagnostic[];
}
export interface BuildLatticeResult { readonly lattice?: SecurityLattice | undefined; readonly diagnostic?: InfoFlowDiagnostic | undefined }

const isSym = (e?: SExpr): e is Sym => e?._tag === "Sym";
const isList = (e?: SExpr): e is List => e?._tag === "List";
const isVec = (e?: SExpr): e is Vector => e?._tag === "Vector";
const spanOf = (e: SExpr): Span => ({ ...(e.loc.sourceId ? { sourceId: e.loc.sourceId } : {}), start: e.loc.start, end: e.loc.end });
const headSym = (e?: SExpr): string | undefined => (isList(e) && isSym(e.items[0]) ? e.items[0].name : undefined);
const normKey = (k: string) => (k.startsWith(":") ? k : `:${k}`);
const mapKeyName = (e?: SExpr) => (isSym(e) ? normKey(e.name) : e?._tag === "Str" ? normKey(e.value) : undefined);
const shortCon = (n: string) => n.slice(n.lastIndexOf(".") + 1);
const unalias = (n: string) => (n === "__map-get" ? "get" : n);

export function buildLattice(name: string, levels: Iterable<string>, edges: readonly LatticeEdge[], span: Span): BuildLatticeResult {
  const levelSet = new Set<string>(levels), adj = new Map<string, Set<string>>();
  const ensure = (n: string) => { levelSet.add(n); return adj.get(n) ?? (adj.set(n, new Set()), adj.get(n)!); };
  for (const lv of levelSet) ensure(lv);
  for (const e of edges) { ensure(e.to); ensure(e.from).add(e.to); }

  const state = new Map<string, 0 | 1 | 2>(), stack: string[] = [];
  const findCycle = (n: string): readonly string[] | undefined => {
    state.set(n, 1); stack.push(n);
    for (const next of adj.get(n) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 1) return [...stack.slice(stack.indexOf(next)), next];
      if (!s) { const c = findCycle(next); if (c) return c; }
    }
    stack.pop(); state.set(n, 2);
    return undefined;
  };
  for (const lv of levelSet) if (!state.get(lv)) {
    const cycle = findCycle(lv);
    if (cycle) return { diagnostic: { code: "flow/cyclic-lattice", severity: "error", span, latticeName: name, cycle, message: `Cyclic security lattice '${name}': ${cycle.join(" < ")}.` } };
  }

  const reach = new Map<string, Set<string>>();
  for (const start of levelSet) {
    const v = new Set([start]), q = [start];
    for (let i = 0; i < q.length; i++) for (const next of adj.get(q[i]!) ?? []) if (!v.has(next)) { v.add(next); q.push(next); }
    reach.set(start, v);
  }
  const flowsTo = (a: string, b: string) => reach.get(a)?.has(b) ?? false;
  const join = (a: string, b: string): string | undefined => {
    if (!levelSet.has(a) || !levelSet.has(b)) return undefined;
    if (flowsTo(a, b)) return b;
    if (flowsTo(b, a)) return a;
    const ubs = [...levelSet].filter((c) => flowsTo(a, c) && flowsTo(b, c));
    const lubs = ubs.filter((u) => ubs.every((v) => flowsTo(u, v)));
    return lubs.length === 1 ? lubs[0] : undefined;
  };
  return { lattice: { name, levels: levelSet, edges, span, flowsTo, join } };
}

export function parseLatticeDecl(expr: SExpr): BuildLatticeResult {
  const span = spanOf(expr);
  const inv = (s: Span, message: string, latticeName?: string): InfoFlowDiagnostic => ({ code: "flow/invalid-lattice", severity: "error", span: s, ...(latticeName ? { latticeName } : {}), message });
  if (!isList(expr) || headSym(expr) !== "lattice" || expr.items.length < 3 || !isSym(expr.items[1]) || expr.items[1].name.startsWith(":")) return { diagnostic: inv(span, "Invalid lattice declaration.") };
  const ln = expr.items[1].name, levels = new Set<string>(), edges: LatticeEdge[] = [], isRel = (s: string) => s === "<" || s === "<=";
  const bad = (s: Span, d = "Invalid lattice clause") => inv(s, `${d} in '${ln}'.`, ln);

  const parseClause = (cl: SExpr): InfoFlowDiagnostic | undefined => {
    if ((!isVec(cl) && !isList(cl)) || !cl.items.length) return bad(spanOf(cl));
    const items = cl.items;
    if (items.every((it) => isVec(it) || isList(it))) { for (const sub of items) { const e = parseClause(sub); if (e) return e; } return undefined; }
    if (isSym(items[0]) && isRel(items[0].name)) {
      if (items.length < 3) return bad(spanOf(cl));
      let prev: string | undefined;
      for (const it of items.slice(1)) { if (!isSym(it) || isRel(it.name)) return bad(spanOf(it)); levels.add(it.name); if (prev) edges.push({ from: prev, to: it.name, span: spanOf(it) }); prev = it.name; }
      return undefined;
    }
    let prev: string | undefined, rhs = false;
    for (const it of items) {
      if (isVec(it) || isList(it)) { if (rhs) return bad(spanOf(it)); const e = parseClause(it); if (e) return e; prev = undefined; }
      else if (!isSym(it)) return bad(spanOf(it));
      else if (it.name === ",") { if (rhs) return bad(spanOf(it)); prev = undefined; }
      else if (isRel(it.name)) { if (!prev || rhs) return bad(spanOf(it)); rhs = true; }
      else { levels.add(it.name); if (rhs) { edges.push({ from: prev!, to: it.name, span: spanOf(it) }); rhs = false; } prev = it.name; }
    }
    return rhs ? bad(spanOf(cl)) : undefined;
  };
  for (const c of expr.items.slice(2)) { const e = parseClause(c); if (e) return { diagnostic: e }; }
  return levels.size ? buildLattice(ln, levels, edges, span) : { diagnostic: bad(span) };
}

interface LevelRef { readonly lat: string; readonly lv: string }
interface TaintLevel { readonly lvs: readonly LevelRef[]; readonly imp: boolean }
interface FnFlowSig { readonly name?: string | undefined; readonly params: readonly FlowType[]; readonly ret: FlowType; readonly cls: boolean; readonly retCls: boolean }
interface ClosureFlow { readonly name?: string | undefined; readonly params: readonly SExpr[]; readonly body: readonly SExpr[]; readonly env: ReadonlyMap<string, FlowType>; readonly top?: boolean | undefined }
interface ErrorEntry { readonly payload: FlowType; readonly pc: TaintLevel }
type ErrorChannel = ReadonlyMap<string, ErrorEntry>;
interface FlowType {
  readonly taint: TaintLevel;
  readonly fields?: ReadonlyMap<string, FlowType> | undefined;
  readonly elem?: FlowType | undefined;
  readonly fnSig?: FnFlowSig | undefined;
  readonly closure?: ClosureFlow | undefined;
  readonly typeName?: string | undefined;
  readonly payload?: readonly FlowType[] | undefined;
  readonly variants?: ReadonlyMap<string, FlowType> | undefined;
  readonly errors?: ErrorChannel | undefined;
  readonly refIds?: readonly number[] | undefined;
  readonly isUnit?: boolean | undefined;
}
interface ParsedDef { readonly name: string; readonly params?: readonly SExpr[] | undefined; readonly body: readonly SExpr[]; readonly valueExpr?: SExpr | undefined; readonly span: Span }

const BOTTOM: TaintLevel = { lvs: [], imp: false };
const UNTAINTED: FlowType = { taint: BOTTOM };
const UNTAINTED_UNIT: FlowType = { taint: BOTTOM, isUnit: true };
const pcTaint = (pc: TaintLevel): TaintLevel => (pc.lvs.length ? { lvs: pc.lvs, imp: true } : BOTTOM);
const scalar = (t: TaintLevel): FlowType => (t.lvs.length ? { taint: t } : UNTAINTED);
const noErr = (f: FlowType): FlowType => (f.errors ? { ...f, errors: undefined } : f);
const showTaint = (t: TaintLevel) => (t.lvs.length ? t.lvs.map((l) => l.lv).join(" ⊔ ") : "Unclassified");
const isEffBind = (e: SExpr) => isList(e) && e.items.length === 2 && headSym(e) === "<-";
const unwrapBind = (e: SExpr) => (isEffBind(e) && isList(e) ? e.items[1]! : e);

const SKIP_DECLS = new Set("lattice type record error __error class __class __record-type service __service __sum-type __type-alias".split(" "));
const PASS_OPS = new Set("scoped retry repeat timeout provide ensuring or-die".split(" "));
const HOF_OPS = new Set("map for-each filter any? every? find".split(" "));

function mergeMap<T>(a: ReadonlyMap<string, T> | undefined, b: ReadonlyMap<string, T> | undefined, fn: (x?: T, y?: T) => T): Map<string, T> | undefined {
  if (!a && !b) return undefined;
  const m = new Map<string, T>();
  for (const k of new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])])) m.set(k, fn(a?.get(k), b?.get(k)));
  return m;
}

const isIrrefPat = (p: SExpr): boolean =>
  isSym(p) ? !p.name.startsWith(":") && !/^[A-Z]/.test(p.name)
    : isVec(p) ? p.items.every((it) => (isSym(it) && it.name === "&") || isIrrefPat(it))
      : p._tag === "Map" ? p.pairs.every(([k, v]) => (isSym(k) && ((k.name === ":keys" && isVec(v)) || (k.name === ":as" && isSym(v)))) || isIrrefPat(v))
        : false;

function parseDef(expr: List): ParsedDef | undefined {
  const h = headSym(expr), items = expr.items;
  if (items.length < 3) return undefined;
  if (h === "__operation" && items.length >= 4 && isSym(items[1]) && isVec(items[2])) return { name: items[1].name, params: items[2].items, body: items.slice(3), span: spanOf(expr) };
  if (h !== "define") return undefined;
  const t = items[1]!, v = items[2]!;
  if (isList(t) && isSym(t.items[0])) return { name: t.items[0].name, params: t.items.slice(1), body: items.slice(2), span: spanOf(expr) };
  if (!isSym(t)) return undefined;
  if (items.length >= 4 && isVec(v)) return { name: t.name, params: v.items, body: items.slice(3), span: spanOf(expr) };
  if (isList(v) && headSym(v) === "fn" && v.items.length >= 3 && isVec(v.items[1])) return { name: t.name, params: v.items[1].items, body: v.items.slice(2), span: spanOf(expr) };
  return { name: t.name, body: [v], valueExpr: v, span: spanOf(expr) };
}

export function checkProgramInfoFlow(exprs: readonly SExpr[], options?: InfoFlowCheckOptions): InfoFlowCheckResult {
  const L = new Map<string, SecurityLattice>(), levelIndex = new Map<string, LevelRef>();
  const typeDefs = new Map<string, SExpr>(), resolvedTypes = new Map<string, FlowType>(), errorDefs = new Map<string, FlowType>();
  const constructors = new Map<string, FnFlowSig>(), annotations = new Map<string, FlowType>();
  const refStore = new Map<number, FlowType>(), topEnv = new Map<string, FlowType>();
  const diagnostics: InfoFlowDiagnostic[] = [], diagKeys = new Set<string>(), activeCalls = new Set<string>();
  let nextRefId = 0;

  const pushDiag = (d: InfoFlowDiagnostic) => {
    const k = `${d.code}|${d.span.sourceId ?? ""}|${d.span.start}:${d.span.end}|${d.actualLevel ?? ""}|${d.expectedLevel ?? ""}|${d.sinkName ?? ""}`;
    if (!diagKeys.has(k)) { diagKeys.add(k); diagnostics.push(d); }
  };
  const regLat = (lat: SecurityLattice) => { L.set(lat.name, lat); for (const lv of lat.levels) levelIndex.set(lv, { lat: lat.name, lv }); };

  const reduceRefs = (refs: readonly LevelRef[]): readonly LevelRef[] => {
    if (refs.length <= 1) return refs;
    const byLat = new Map<string, string[]>();
    for (const r of refs) { const l = byLat.get(r.lat) ?? (byLat.set(r.lat, []), byLat.get(r.lat)!); if (!l.includes(r.lv)) l.push(r.lv); }
    const out: LevelRef[] = [];
    for (const [ln, cur] of byLat) {
      const lat = L.get(ln);
      if (lat) for (let ch = true; ch; ) {
        ch = false;
        outer: for (let i = 0; i < cur.length; i++) for (let j = i + 1; j < cur.length; j++) {
          const a = cur[i]!, b = cur[j]!, lub = lat.flowsTo(a, b) ? b : lat.flowsTo(b, a) ? a : lat.join(a, b);
          if (lub) { cur.splice(j, 1); cur[i] = lub; ch = true; break outer; }
        }
      }
      for (const lv of cur.sort()) out.push({ lat: ln, lv });
    }
    return out;
  };
  const taintDom = (sup: TaintLevel, sub: TaintLevel) =>
    sub.lvs.every((s) => sup.lvs.some((u) => u.lat === s.lat && (L.get(u.lat)?.flowsTo(s.lv, u.lv) ?? s.lv === u.lv)));
  const joinT = (a: TaintLevel, b: TaintLevel, bPc = false): TaintLevel =>
    !b.lvs.length ? a : !a.lvs.length ? (bPc ? { lvs: b.lvs, imp: true } : b) : { lvs: reduceRefs([...a.lvs, ...b.lvs]), imp: (bPc && !taintDom(a, b)) || (a.imp && b.imp) };
  const flowsToLv = (a: TaintLevel, t: LevelRef) => a.lvs.every((s) => s.lat === t.lat && (L.get(t.lat)?.flowsTo(s.lv, t.lv) ?? false));
  const withT = (f: FlowType, e: TaintLevel, isPc = false): FlowType => (!e.lvs.length ? f : { ...f, taint: joinT(f.taint, e, isPc) });
  const joinErrs = (a?: ErrorChannel, b?: ErrorChannel): ErrorChannel | undefined =>
    !a ? b : !b ? a : mergeMap(a, b, (x, y) => x && y ? { payload: mergeFlow(x.payload, y.payload), pc: joinT(x.pc, y.pc, true) } : (x ?? y)!);
  const maxErrPc = (e?: ErrorChannel): TaintLevel => (e ? [...e.values()].reduce((acc, x) => joinT(acc, x.pc, true), BOTTOM) : BOTTOM);
  const allErrPayload = (e?: ErrorChannel): FlowType => (e?.size ? [...e.values()].map((x) => withT(x.payload, x.pc, true)).reduce((a, b) => mergeFlow(a, b)) : UNTAINTED);
  const withErr = (f: FlowType, e?: ErrorChannel): FlowType => (e ? { ...f, errors: joinErrs(f.errors, e) } : f);

  const mergeFlow = (a: FlowType, b: FlowType, prefA = false): FlowType => {
    const pick = <T>(x?: T, y?: T) => (prefA ? (x ?? y) : x && !y ? x : y && !x ? y : undefined);
    return {
      taint: joinT(a.taint, b.taint),
      fields: mergeMap(a.fields, b.fields, (fa, fb) => fa && fb ? mergeFlow(fa, fb, prefA) : fa ? withT(fa, b.taint) : withT(fb!, a.taint)),
      elem: a.elem && b.elem ? mergeFlow(a.elem, b.elem, prefA) : a.elem ? withT(a.elem, b.taint) : b.elem ? withT(b.elem, a.taint) : undefined,
      payload: prefA ? (a.payload ?? b.payload) : a.payload && b.payload && a.payload.length === b.payload.length ? a.payload.map((p, i) => mergeFlow(p, b.payload![i]!)) : undefined,
      variants: prefA ? (a.variants ?? b.variants) : mergeMap(a.variants, b.variants, (x, y) => x && y ? mergeFlow(x, y) : (x ?? y)!),
      errors: prefA ? (a.errors ?? b.errors) : joinErrs(a.errors, b.errors),
      refIds: prefA ? a.refIds : a.refIds || b.refIds ? [...new Set([...(a.refIds ?? []), ...(b.refIds ?? [])])] : undefined,
      fnSig: pick(a.fnSig, b.fnSig),
      closure: prefA ? a.closure : pick(a.closure, b.closure),
      typeName: prefA ? (a.typeName ?? b.typeName) : a.typeName === b.typeName ? a.typeName : undefined,
      isUnit: a.isUnit && b.isUnit ? true : undefined,
    };
  };

  const mergeAll = (fs: readonly FlowType[]) => fs.reduce((a, b) => mergeFlow(a, b));
  const childFlows = (f: FlowType) => [...(f.fields?.values() ?? []), ...(f.elem ? [f.elem] : []), ...(f.payload ?? []), ...(f.variants?.values() ?? [])];
  const deepTaint = (f: FlowType, seen = new Set<FlowType>()): TaintLevel =>
    seen.has(f) ? BOTTOM : (seen.add(f), childFlows(f).reduce((acc, x) => joinT(acc, deepTaint(x, seen)), f.taint));
  const hasClass = (f: FlowType, seen = new Set<FlowType>()): boolean =>
    seen.has(f) ? false : (seen.add(f), Boolean(f.taint.lvs.length || f.fnSig?.cls || childFlows(f).some((x) => hasClass(x, seen))));
  const elemOf = (f: FlowType) => (f.elem ? withT(f.elem, f.taint, f.taint.imp) : f.payload?.length ? withT(mergeAll(f.payload), f.taint, f.taint.imp) : scalar(deepTaint(f)));
  const fieldOf = (r: FlowType, k: string) => { const f = r.fields?.get(normKey(k)); return f ? withT(f, r.taint, r.taint.imp) : scalar(r.taint); };
  const readRef = (rf: FlowType, pc: TaintLevel) => {
    const s = (rf.refIds ?? []).map((id) => refStore.get(id)).filter((x): x is FlowType => Boolean(x));
    return withT(withT(s.length ? mergeAll(s) : (rf.elem ?? scalar(rf.taint)), rf.taint, rf.taint.imp), pc, true);
  };

  const resolveType = (expr: SExpr, vis = new Set<string>()): FlowType => {
    if (isSym(expr)) {
      if (expr.name === "Unit" || expr.name === "Nil") return UNTAINTED_UNIT;
      const cached = resolvedTypes.get(expr.name);
      if (cached) return cached;
      const raw = typeDefs.get(expr.name);
      if (raw && !vis.has(expr.name)) {
        vis.add(expr.name);
        const named: FlowType = { ...resolveType(raw, vis), typeName: expr.name };
        resolvedTypes.set(expr.name, named); vis.delete(expr.name); return named;
      }
      return UNTAINTED;
    }
    if (expr._tag === "Map" || isVec(expr)) {
      const fields = new Map<string, FlowType>();
      if (expr._tag === "Map") for (const [k, v] of expr.pairs) { const key = mapKeyName(k); if (key && key !== ":*") fields.set(key, resolveType(v, vis)); }
      else for (const it of expr.items) if (isList(it) && it.items.length === 2 && isSym(it.items[0])) fields.set(normKey(it.items[0].name), resolveType(it.items[1]!, vis));
      return fields.size || expr._tag === "Map" ? { taint: BOTTOM, fields } : UNTAINTED;
    }
    const h = headSym(expr);
    if (!isList(expr) || !h) return UNTAINTED;
    const items = expr.items;
    const badLv = (s: Span, message: string, actualLevel?: string) => pushDiag({ code: "flow/unknown-level", severity: "error", span: s, ...(actualLevel ? { actualLevel } : {}), message });

    if (h === "Struct" || h === ":fields") {
      const fields = new Map<string, FlowType>();
      for (const f of items.slice(1)) {
        const isL = isList(f) && headSym(f) === "field" && f.items.length >= 3, isV = isVec(f) && f.items.length >= 2;
        const k = isL ? mapKeyName(f.items[1]) : isV ? mapKeyName(f.items[0]) : undefined, v = isL ? f.items[2] : isV ? f.items[1] : undefined;
        if (k && v) fields.set(k, resolveType(v, vis));
      }
      return { taint: BOTTOM, fields };
    }
    if (h === "Classified") {
      if (items.length !== 3) { badLv(spanOf(expr), "Invalid (Classified T Level)."); return UNTAINTED; }
      const base = resolveType(items[1]!, vis), lv = items[2]!;
      const ref = isSym(lv) ? levelIndex.get(lv.name) : undefined;
      if (!ref) { badLv(spanOf(lv), `Unknown security level${isSym(lv) ? ` '${lv.name}'` : ""}.`, isSym(lv) ? lv.name : undefined); return base; }
      return withT(base, { lvs: [ref], imp: false });
    }
    if (h === "Effect" && items.length >= 2) {
      const ok = resolveType(items[1]!, vis), ev = items[2];
      if (isVec(ev)) {
        const errs = new Map<string, ErrorEntry>();
        for (const it of ev.items) { const ed = isSym(it) ? errorDefs.get(it.name) : undefined; if (ed && hasClass(ed) && isSym(it)) errs.set(it.name, { payload: ed, pc: BOTTOM }); }
        if (errs.size) return { ...ok, errors: errs };
      }
      return ok;
    }
    if (h === "->" && items.length >= 2) {
      const params = items.slice(1, -1).map((p) => resolveType(p, vis)), ret = resolveType(items.at(-1)!, vis), retCls = hasClass(ret);
      return { taint: BOTTOM, fnSig: { params, ret, retCls, cls: retCls || params.some((p) => hasClass(p)) } };
    }
    if ((h === "List" || h === "Array" || h === "Ref" || h === "Option") && items.length >= 2) {
      const el = resolveType(items[1]!, vis);
      return !hasClass(el) ? UNTAINTED : h === "Option" ? { taint: BOTTOM, elem: el, payload: [el], variants: new Map([["Some", el]]) } : { taint: BOTTOM, elem: el };
    }
    if (h === "Result" && items.length === 3) {
      const ok = resolveType(items[1]!, vis), err = resolveType(items[2]!, vis);
      return hasClass(ok) || hasClass(err) ? { taint: BOTTOM, variants: new Map([["Ok", ok], ["Err", err]]) } : UNTAINTED;
    }
    const rawDef = typeDefs.get(h);
    if (rawDef && !vis.has(h)) { vis.add(h); const r = resolveType(rawDef, vis); vis.delete(h); return { ...r, typeName: h }; }
    const acc = items.slice(1).reduce((t, a) => joinT(t, deepTaint(resolveType(a, vis))), BOTTOM);
    return acc.lvs.length ? scalar(acc) : UNTAINTED;
  };

  const checkFlow = (actual: FlowType, expected: FlowType, span: Span, sink: string | undefined, pc: TaintLevel): void => {
    const eff = joinT(!expected.fields && !expected.elem && !expected.fnSig ? deepTaint(actual) : actual.taint, pc, true);
    for (const t of expected.taint.lvs) if (!flowsToLv(eff, t)) {
      const a = showTaint(eff), e = t.lv;
      pushDiag({
        code: "flow/level-violation", severity: "error", span, latticeName: t.lat, actualLevel: a, expectedLevel: e, sinkName: sink, implicitFlow: eff.imp || undefined,
        message: `Information-flow violation: cannot pass ${a}${sink ? ` to '${sink}'` : ""} expecting ${e}${eff.imp ? " (implicit flow)" : ""}; use explicit declassification.`,
      });
    }
    if (expected.fields) {
      const sh = joinT(actual.taint, pc, true), fb = actual.fields ? sh : joinT(deepTaint(actual), pc, true);
      for (const [k, ef] of expected.fields) { const af = actual.fields?.get(k); checkFlow(af ? withT(af, sh) : scalar(fb), ef, span, sink ? `${sink} (${k})` : k, BOTTOM); }
    }
    if (expected.elem) checkFlow(elemOf(actual), expected.elem, span, sink, pc);
    if (expected.fnSig && actual.fnSig) {
      for (let i = 0; i < expected.fnSig.params.length && i < actual.fnSig.params.length; i++) checkFlow(expected.fnSig.params[i]!, actual.fnSig.params[i]!, span, actual.fnSig.name ?? sink, pc);
      if (expected.fnSig.retCls) checkFlow(actual.fnSig.ret, expected.fnSig.ret, span, sink, pc);
    }
  };

  const bindPat = (pat: SExpr, val: FlowType, env: Map<string, FlowType>): void => {
    if (isSym(pat)) { if (pat.name !== "_" && !pat.name.startsWith(":")) env.set(pat.name, val); return; }
    if (pat._tag === "Map") {
      for (const [k, v] of pat.pairs) {
        if (isSym(k) && k.name === ":keys" && isVec(v)) for (const ks of v.items) { if (isSym(ks)) bindPat(ks, fieldOf(val, ks.name), env); }
        else if (isSym(k) && k.name === ":as" && isSym(v)) bindPat(v, val, env);
        else { const key = mapKeyName(k); if (key) bindPat(v, fieldOf(val, key), env); }
      }
      return;
    }
    if (isVec(pat)) {
      for (let i = 0; i < pat.items.length; i++) {
        const it = pat.items[i]!;
        if (isSym(it) && it.name === "&") {
          if (pat.items[i + 1]) { const rest = val.payload?.slice(i); bindPat(pat.items[i + 1]!, { taint: val.taint, elem: rest?.length ? mergeAll(rest) : val.elem, payload: rest }, env); }
          break;
        }
        bindPat(it, withT(val.payload?.[i] ?? val.elem ?? scalar(deepTaint(val)), val.taint, val.taint.imp), env);
      }
      return;
    }
    if (isList(pat) && isSym(pat.items[0])) {
      const cn = pat.items[0].name, vf = val.variants?.get(shortCon(cn));
      if (vf && pat.items.length === 2) { bindPat(pat.items[1]!, withT(vf, val.taint, val.taint.imp), env); return; }
      const sig = constructors.get(cn);
      for (let i = 1; i < pat.items.length; i++) bindPat(pat.items[i]!, withT(val.payload?.[i - 1] ?? sig?.params[i - 1] ?? val.elem ?? scalar(deepTaint(val)), val.taint, val.taint.imp), env);
    }
  };

  const bindParams = (params: readonly SExpr[], args: readonly FlowType[], env: Map<string, FlowType>, sigParams?: readonly FlowType[]) => {
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      if (isSym(p) && p.name === "&") {
        if (params[i + 1]) { const rf = args.slice(i); bindPat(params[i + 1]!, { taint: BOTTOM, elem: rf.length ? mergeAll(rf) : undefined, payload: rf }, env); }
        break;
      }
      const a = args[i] ?? UNTAINTED, d = sigParams?.[i];
      bindPat(p, d ? mergeFlow(a, d, true) : a, env);
    }
  };

  const lookupSym = (name: string, env: ReadonlyMap<string, FlowType>): FlowType | undefined => {
    const d = env.get(name) ?? annotations.get(name);
    if (d) return d;
    const c = constructors.get(name);
    if (c) return { taint: BOTTOM, fnSig: c };
    if (name.includes(".") && !name.startsWith(".") && !name.endsWith(".")) {
      const parts = name.split(".");
      let cur = env.get(parts[0]!) ?? annotations.get(parts[0]!);
      if (cur) { for (const p of parts.slice(1)) cur = fieldOf(cur, p); return cur; }
    }
    return undefined;
  };

  const checkSeq = (list: readonly SExpr[], env: ReadonlyMap<string, FlowType>, pc: TaintLevel): FlowType => {
    if (!list.length) return withT(UNTAINTED_UNIT, pc, true);
    let last: FlowType = UNTAINTED_UNIT, sPc = pc, errs: ErrorChannel | undefined;
    list.forEach((e, i) => {
      last = checkExpr(e, env, sPc);
      if (i < list.length - 1 && last.errors) { errs = joinErrs(errs, last.errors); sPc = joinT(sPc, maxErrPc(last.errors), true); }
    });
    return withErr(last, errs);
  };

  const invokeClosure = (cl: ClosureFlow, cTaint: TaintLevel, args: readonly FlowType[], sig: FnFlowSig | undefined, pc: TaintLevel): FlowType | undefined => {
    if (!L.size) return undefined;
    const key = cl.name ?? `anon@${cl.body[0]?.loc.start ?? 0}`;
    if (activeCalls.has(key)) return undefined;
    activeCalls.add(key);
    const cEnv = new Map(cl.top ? topEnv : cl.env);
    bindParams(cl.params, args, cEnv, sig?.params);
    const res = checkSeq(cl.body, cEnv, joinT(pc, cTaint, true));
    activeCalls.delete(key);
    return res;
  };

  const applyCall = (cf: FlowType, name: string | undefined, args: readonly FlowType[], spans: readonly Span[], pc: TaintLevel): FlowType => {
    if (name && errorDefs.has(name)) {
      const decl = errorDefs.get(name)!, p = args[0] ?? UNTAINTED;
      checkFlow(p, decl, spans[0] ?? { start: 0, end: 0 }, name, pc);
      return { ...mergeFlow(p, decl, true), typeName: name };
    }
    const sb = name ? shortCon(name) : undefined;
    if (args.length === 1 && (sb === "Some" || sb === "Ok" || sb === "Err")) return { taint: pcTaint(pc), payload: args, variants: new Map([[sb, args[0]!]]) };
    if (cf.fnSig) {
      const sig = cf.fnSig, sink = sig.name ?? name;
      for (let i = 0; i < args.length && i < sig.params.length; i++) checkFlow(args[i]!, sig.params[i]!, spans[i]!, sink, pc);
      if (name && constructors.has(name)) return { ...sig.ret, taint: joinT(sig.ret.taint, args.reduce((t, a) => joinT(t, a.taint), pcTaint(pc))), payload: args };
      if (cf.closure) {
        const br = invokeClosure(cf.closure, cf.taint, args, sig, pc);
        if (br) return sig.retCls ? withErr(mergeFlow(withT(sig.ret, pc, true), noErr(br)), br.errors) : br;
      }
      if (sig.retCls) return withT(sig.ret, pc, true);
      if (sig.ret.isUnit) return withErr(withT(UNTAINTED_UNIT, pc, true), sig.ret.errors);
      return withT(sig.ret, args.reduce((t, a) => joinT(t, deepTaint(a)), joinT(cf.taint, pc, true)));
    }
    if (cf.closure) { const r = invokeClosure(cf.closure, cf.taint, args, undefined, pc); if (r) return r; }
    return { taint: args.reduce((t, a) => joinT(t, deepTaint(a)), joinT(cf.taint, pc, true)), payload: args.length ? args : undefined };
  };

  const checkCatch = (body: FlowType, clauses: readonly { readonly tag: string; readonly binder: SExpr; readonly body: readonly SExpr[] }[], env: ReadonlyMap<string, FlowType>, pc: TaintLevel): FlowType => {
    const rem = new Map(body.errors ?? []);
    let cPc = BOTTOM, acc: FlowType = noErr(body), hErrs: ErrorChannel | undefined;
    for (const cl of clauses) {
      let payload = UNTAINTED, ePc = BOTTOM;
      if (cl.tag === "_") { payload = allErrPayload(body.errors); ePc = maxErrPc(body.errors); rem.clear(); }
      else {
        const entries = [body.errors?.get(cl.tag), body.errors?.get("*")].filter((x): x is ErrorEntry => Boolean(x));
        const dc = errorDefs.get(cl.tag), ps = [...entries.map((e) => e.payload), ...(dc && hasClass(dc) ? [dc] : [])];
        if (ps.length) payload = mergeAll(ps);
        for (const e of entries) ePc = joinT(ePc, e.pc, true);
        rem.delete(cl.tag);
      }
      cPc = joinT(cPc, ePc, true);
      const aEnv = new Map(env); bindPat(cl.binder, withT(payload, ePc, true), aEnv);
      const af = checkSeq(cl.body, aEnv, joinT(pc, ePc, true));
      hErrs = joinErrs(hErrs, af.errors); acc = mergeFlow(acc, noErr(af));
    }
    return withErr(withT(acc, cPc, true), joinErrs(rem.size ? rem : undefined, hErrs));
  };

  const bindSteps = (items: readonly SExpr[], env: Map<string, FlowType>, pc: TaintLevel, effAll: boolean) => {
    let sPc = pc, errs: ErrorChannel | undefined;
    for (let i = 0; i + 1 < items.length; i += 2) {
      const p = items[i]!, raw = items[i + 1]!;
      if (effAll && isSym(p) && p.name === ":let" && isVec(raw)) {
        for (let j = 0; j + 1 < raw.items.length; j += 2) bindPat(raw.items[j]!, checkExpr(raw.items[j + 1]!, env, sPc), env);
        continue;
      }
      const ef = effAll || isEffBind(raw), vf = checkExpr(unwrapBind(raw), env, sPc);
      if (ef) { errs = joinErrs(errs, vf.errors); sPc = joinT(sPc, maxErrPc(vf.errors), true); bindPat(p, noErr(vf), env); }
      else bindPat(p, vf, env);
    }
    return { pc: sPc, errors: errs };
  };

  const checkExpr = (expr: SExpr, env: ReadonlyMap<string, FlowType>, pc: TaintLevel): FlowType => {
    if (isSym(expr)) {
      if (expr.name.startsWith(":") || expr.name === "Unit" || expr.name === "nil") return scalar(pcTaint(pc));
      const f = lookupSym(expr.name, env);
      return f ? withT(f, pc, true) : scalar(pcTaint(pc));
    }
    if (expr._tag === "Map") {
      const fields = new Map<string, FlowType>(); let errs: ErrorChannel | undefined;
      for (const [k, v] of expr.pairs) { const vf = checkExpr(v, env, pc); errs = joinErrs(errs, vf.errors); const key = mapKeyName(k); if (key) fields.set(key, noErr(vf)); }
      return { taint: pcTaint(pc), fields, errors: errs };
    }
    if (isVec(expr) || expr._tag === "Set") {
      const elems: FlowType[] = []; let errs: ErrorChannel | undefined;
      for (const it of expr.items) { const f = checkExpr(it, env, pc); errs = joinErrs(errs, f.errors); elems.push(noErr(f)); }
      return { taint: pcTaint(pc), elem: elems.length ? mergeAll(elems) : undefined, payload: elems, errors: errs };
    }
    if (!isList(expr)) return scalar(pcTaint(pc));

    const items = expr.items, len = items.length;
    if (!len) return withT(UNTAINTED_UNIT, pc, true);
    const h = headSym(expr);
    const ev = (x: SExpr, p = pc, e = env) => checkExpr(x, e, p);
    const callE = (fnE: SExpr, args: readonly FlowType[], spans: readonly Span[], p = pc) =>
      applyCall(ev(fnE), isSym(fnE) ? fnE.name : undefined, args, spans, p);

    if ((h === "let" || h === "do!" || h === "do") && len >= 3 && isVec(items[1])) {
      const le = new Map(env), s = bindSteps(items[1].items, le, pc, h !== "let");
      return withErr(checkSeq(items.slice(2), le, s.pc), s.errors);
    }
    if (h === "do!" || h === "do") return checkSeq(items.slice(1).map(unwrapBind), env, pc);
    if ((h === "<-" || h === "succeed" || h === "pure" || h === "return") && len === 2) return ev(items[1]!);

    if (h === "fail" && len === 2) {
      const ee = items[1]!, fPc = pcTaint(pc);
      if (isList(ee) && isSym(ee.items[0])) {
        const en = ee.items[0].name, dc = errorDefs.get(en);
        if (dc || (ee.items.length <= 2 && /^[A-Z]/.test(en))) {
          const pe = ee.items[1], raw = pe ? ev(pe) : UNTAINTED;
          if (dc) checkFlow(raw, dc, spanOf(pe ?? ee), en, pc);
          return { taint: fPc, errors: new Map([[en, { payload: withT(dc ? mergeFlow(raw, dc, true) : raw, fPc, true), pc: fPc }]]) };
        }
      }
      const ef = ev(ee);
      return { taint: fPc, errors: new Map([[ef.typeName ?? "*", { payload: withT(noErr(ef), fPc, true), pc: fPc }]]) };
    }
    if (h === "catch" && len >= 4) {
      const cls: { readonly tag: string; readonly binder: SExpr; readonly body: readonly SExpr[] }[] = [];
      for (let i = 2; i + 1 < len; i += 2) {
        const p = items[i]!, b = items[i + 1]!;
        if (isList(p) && p.items.length === 2 && isSym(p.items[0])) cls.push({ tag: p.items[0].name, binder: p.items[1]!, body: [b] });
        else if (isSym(p)) cls.push({ tag: "_", binder: p, body: [b] });
      }
      return checkCatch(ev(items[1]!), cls, env, pc);
    }
    if (h === "handle" && len >= 3) {
      const bf = ev(items[1]!), cls: { readonly tag: string; readonly binder: SExpr; readonly body: readonly SExpr[] }[] = [];
      for (const c of items.slice(2)) {
        if (!isList(c) || c.items.length < 2) continue;
        if (headSym(c) === "fail" && c.items.length >= 4 && isSym(c.items[1])) {
          cls.push({ tag: c.items[1].name, binder: isVec(c.items[2]) ? (c.items[2].items[0] ?? c.items[2]) : c.items[2]!, body: c.items.slice(3) });
        } else if (isVec(c.items[1])) checkSeq(c.items.slice(2), env, pc);
      }
      return cls.length ? checkCatch(bf, cls, env, pc) : bf;
    }
    if ((h === "result" || h === "option") && len === 2) {
      const ef = ev(items[1]!), ok = noErr(ef), taint = joinT(pcTaint(pc), maxErrPc(ef.errors), true);
      return h === "result" ? { taint, variants: new Map([["Ok", ok], ["Err", allErrPayload(ef.errors)]]) } : { taint, elem: ok, payload: [ok], variants: new Map([["Some", ok]]) };
    }
    if (h === "or-else-succeed" && len === 3) {
      const ef = ev(items[1]!), ep = maxErrPc(ef.errors);
      return withT(mergeFlow(noErr(ef), ev(items[2]!, joinT(pc, ep, true))), ep, true);
    }
    if (h === "map-error" && len === 3) {
      const ef = ev(items[1]!), ep = maxErrPc(ef.errors), mp = callE(items[2]!, [allErrPayload(ef.errors)], [spanOf(items[1]!)], joinT(pc, ep, true));
      return { ...noErr(ef), errors: new Map([[mp.typeName ?? "*", { payload: withT(noErr(mp), ep, true), pc: ep }]]) };
    }
    if (h === "acquire-release" && len === 3) { const acq = ev(items[1]!); callE(items[2]!, [noErr(acq)], [spanOf(items[1]!)]); return acq; }
    if (h === "ref-make" && len === 2) {
      const init = ev(items[1]!), id = ++nextRefId;
      refStore.set(id, withT(noErr(init), pc, true));
      return { taint: pcTaint(pc), refIds: [id], errors: init.errors };
    }
    if (h === "ref-get" && len === 2) { const rf = ev(items[1]!); return withErr(readRef(rf, pc), rf.errors); }
    if ((h === "ref-set" || h === "ref-update") && len === 3) {
      const rf = ev(items[1]!), wPc = joinT(pc, rf.taint, true);
      const val = h === "ref-set" ? ev(items[2]!) : callE(items[2]!, [readRef(rf, pc)], [spanOf(items[1]!)], wPc);
      const clean = noErr(val), written = withT(clean, wPc, true);
      if (rf.elem && hasClass(rf.elem)) checkFlow(clean, rf.elem, spanOf(items[2]!), "ref-set", wPc);
      for (const id of rf.refIds ?? []) { const prev = refStore.get(id); refStore.set(id, prev ? mergeFlow(prev, written) : written); }
      return withErr(withT(UNTAINTED_UNIT, pc, true), joinErrs(rf.errors, val.errors));
    }
    if (h === "fn" && len >= 3 && isVec(items[1])) return { taint: pcTaint(pc), closure: { params: items[1].items, body: items.slice(2), env: new Map(env) } };
    if ((h === "if" && len >= 3) || ((h === "when" || h === "unless") && len >= 2)) {
      const cf = ev(items[1]!), bPc = joinT(pc, deepTaint(cf), true);
      const res = h === "if" ? mergeFlow(ev(items[2]!, bPc), len >= 4 ? ev(items[3]!, bPc) : withT(UNTAINTED_UNIT, bPc, true)) : checkSeq(items.slice(2), env, bPc);
      return withErr(withT(res, bPc, true), cf.errors);
    }
    if (h === "cond" && len >= 3) {
      let aPc = pc, acc: FlowType | undefined, errs: ErrorChannel | undefined;
      for (let i = 1; i + 1 < len; i += 2) {
        const t = items[i]!;
        if (!(isSym(t) && (t.name === ":else" || t.name === "else"))) { const tf = ev(t, aPc); errs = joinErrs(errs, tf.errors); aPc = joinT(aPc, deepTaint(tf), true); }
        const bf = ev(items[i + 1]!, aPc); acc = acc ? mergeFlow(acc, bf) : bf;
      }
      return withErr(withT(acc ?? UNTAINTED_UNIT, aPc, true), errs);
    }
    if (h === "match" && len >= 4) {
      const sf = ev(items[1]!), shallow = Boolean(sf.variants?.size) || (len === 4 && isIrrefPat(items[2]!));
      const bPc = joinT(pc, shallow ? sf.taint : deepTaint(sf), true);
      let acc: FlowType | undefined;
      for (let i = 2; i + 1 < len; i += 2) { const ae = new Map(env); bindPat(items[i]!, sf, ae); const af = ev(items[i + 1]!, bPc, ae); acc = acc ? mergeFlow(acc, af) : af; }
      return withErr(withT(acc ?? UNTAINTED_UNIT, bPc, true), sf.errors);
    }
    if ((h === "get" || h === "__map-get") && len === 3) {
      const rf = ev(items[1]!), k = mapKeyName(items[2]);
      return k ? fieldOf(rf, k) : scalar(joinT(deepTaint(rf), deepTaint(ev(items[2]!))));
    }
    if (h?.startsWith(":") && len === 2) return fieldOf(ev(items[1]!), h);
    if (h === "assoc" && len >= 4) {
      const rf = ev(items[1]!), fields = new Map(rf.fields ?? []);
      for (let i = 2; i + 1 < len; i += 2) { const k = mapKeyName(items[i]), vf = ev(items[i + 1]!); if (k) fields.set(k, vf); }
      return { ...rf, fields };
    }
    if ((h === ":" || h === "as") && len === 3) {
      const vf = ev(items[1]!), exp = resolveType(items[2]!);
      checkFlow(vf, exp, spanOf(items[1]!), undefined, pc);
      return hasClass(exp) ? withT(exp, pc, true) : vf;
    }

    if (h && !env.has(h)) {
      if (PASS_OPS.has(h) && len >= 2) {
        const f = ev(items[1]!); for (const r of items.slice(2)) ev(r);
        return h === "or-die" ? withT(noErr(f), maxErrPc(f.errors), true) : f;
      }
      if (HOF_OPS.has(h) && len >= 3) {
        const fe = h === "for-each", fnE = items[fe ? 2 : 1]!, colE = items[fe ? 1 : 2]!;
        for (const opt of items.slice(3)) ev(opt);
        const colF = ev(colE), cPc = joinT(pc, colF.taint, true), el = elemOf(colF), sp = [spanOf(colE)];
        if (h === "map" && colF.payload?.length) {
          let errs = colF.errors;
          const mapped = colF.payload.map((it) => { const o = callE(fnE, [it], sp, cPc); errs = joinErrs(errs, o.errors); return noErr(o); });
          return { taint: colF.taint, elem: mergeAll(mapped), payload: mapped, errors: errs };
        }
        const out = callE(fnE, [el], sp, cPc), errs = joinErrs(colF.errors, out.errors);
        if (h === "map" || fe) return { taint: colF.taint, elem: noErr(out), errors: errs };
        const taint = joinT(colF.taint, deepTaint(out), true);
        return h === "find" ? { taint, elem: el, variants: new Map([["Some", el]]), errors: errs } : { taint, elem: h === "filter" ? el : undefined, errors: errs };
      }
      if (h === "reduce" && len === 4) {
        const initF = ev(items[2]!), colF = ev(items[3]!), cPc = joinT(pc, colF.taint, true), el = elemOf(colF), sp = [spanOf(items[2]!), spanOf(items[3]!)];
        const a1 = mergeFlow(initF, callE(items[1]!, [initF, el], sp, cPc)), s2 = L.size ? callE(items[1]!, [a1, el], sp, cPc) : a1;
        return withErr(mergeFlow(a1, s2), joinErrs(colF.errors, s2.errors));
      }
      if ((h === "first" && len === 2) || (h === "nth" && len === 3)) {
        const cf = ev(items[1]!), ix = h === "nth" ? ev(items[2]!) : UNTAINTED;
        const idx = h === "first" ? 0 : items[2]?._tag === "Num" && Number.isInteger(items[2].value) ? items[2].value : -1;
        return withErr(withT(idx >= 0 && cf.payload?.[idx] ? cf.payload[idx]! : elemOf(cf), joinT(cf.taint, deepTaint(ix)), h === "first" && cf.taint.imp), joinErrs(cf.errors, ix.errors));
      }
      if ((h === "rest" || h === "reverse") && len === 2) {
        const cf = ev(items[1]!), p = cf.payload ? (h === "rest" ? cf.payload.slice(1) : [...cf.payload].reverse()) : undefined;
        return p ? { ...cf, elem: p.length ? mergeAll(p) : undefined, payload: p } : cf;
      }
      if ((h === "concat" || h === "conj") && len === 3) {
        const a = ev(items[1]!), b = ev(items[2]!), isC = h === "concat";
        return {
          taint: isC ? joinT(a.taint, b.taint) : a.taint,
          elem: isC ? mergeFlow(elemOf(a), elemOf(b)) : a.elem || a.payload?.length ? mergeFlow(elemOf(a), b) : b,
          payload: a.payload && (!isC || b.payload) ? [...a.payload, ...(isC ? b.payload! : [b])] : undefined,
        };
      }
    }

    const argExprs = items.slice(1);
    return callE(items[0]!, argExprs.map((a) => ev(a)), argExprs.map(spanOf));
  };

  const regAnn = (n: string, te: SExpr) => { const f = resolveType(te); annotations.set(n, f.fnSig ? { ...f, fnSig: { ...f.fnSig, name: n } } : f); };
  const checkDeclFn = (name: string, params: readonly SExpr[], body: readonly SExpr[], baseEnv: ReadonlyMap<string, FlowType>, decl: FlowType | undefined, span: Span) => {
    const fnEnv = new Map(baseEnv);
    bindParams(params, [], fnEnv, decl?.fnSig?.params);
    const bf = checkSeq(body, fnEnv, BOTTOM), exp = decl?.fnSig?.retCls ? decl.fnSig.ret : decl && !decl.fnSig && hasClass(decl) ? decl : undefined;
    if (exp) checkFlow(bf, exp, body.length ? spanOf(body.at(-1)!) : span, name, BOTTOM);
  };

  for (const lat of options?.lattices ?? []) regLat(lat);
  for (const e of exprs) if (headSym(e) === "lattice") {
    const p = parseLatticeDecl(e);
    if (p.diagnostic) pushDiag(p.diagnostic); else if (p.lattice) regLat(p.lattice);
  }
  for (const e of exprs) {
    if (!isList(e)) continue;
    const h = headSym(e), it = e.items;
    if (h === "type" || h === "record" || h === "__sum-type" || h === "__type-alias") {
      if (it.length < 3) continue;
      const q = h === "type" && it.length === 4 && isSym(it[1]) && (it[1].name === ":linear" || it[1].name === ":affine");
      const ni = it[q ? 2 : 1]!, body = it[q ? 3 : 2]!;
      const tn = isSym(ni) ? ni.name : isList(ni) && isSym(ni.items[0]) ? ni.items[0].name : undefined;
      if (!tn) continue;
      if (headSym(body) === "Tagged" && isList(body)) {
        for (let i = 1; i < body.items.length; i++) {
          const c = body.items[i]!;
          if (isSym(c) && c.name.startsWith(":")) { i++; continue; }
          if (isList(c) && isSym(c.items[0])) {
            const cn = c.items[0].name, stop = c.items.findIndex((x, idx) => idx > 0 && isSym(x) && (x.name === "->" || x.name === ":returns"));
            const params = (stop === -1 ? c.items.slice(1) : c.items.slice(1, stop)).map((f) => resolveType(f));
            const sig: FnFlowSig = { name: cn, params, ret: { taint: BOTTOM, typeName: tn, payload: params }, cls: params.some((p) => hasClass(p)), retCls: false };
            constructors.set(cn, sig); constructors.set(`${tn}.${cn}`, sig);
          }
        }
      } else typeDefs.set(tn, body);
    } else if ((h === "error" || h === "__error" || h === "class" || h === "__class" || h === "__record-type") && it.length >= 2 && isSym(it[1])) {
      const dn = it[1].name, b = it[2], isErr = h === "error" || h === "__error" || (h === "__record-type" && isSym(it[3]) && it[3].name === "error");
      const named: FlowType = { ...(b && !(isSym(b) && b.name.startsWith(":")) ? resolveType(b) : { taint: BOTTOM, fields: new Map() }), typeName: dn };
      if (isErr) errorDefs.set(dn, named);
      resolvedTypes.set(dn, named);
    }
  }
  for (const [tn, raw] of typeDefs) if (!resolvedTypes.has(tn)) resolvedTypes.set(tn, { ...resolveType(raw, new Set([tn])), typeName: tn });

  for (const e of exprs) {
    if (!isList(e)) continue;
    const h = headSym(e), it = e.items;
    if ((h === "service" || h === "__service") && it.length >= 3 && isSym(it[1])) {
      const svc = it[1].name;
      for (const s of it.slice(2)) {
        if (!isList(s) || s.items.length < 2) continue;
        if (headSym(s) === ":" && s.items.length === 3 && isSym(s.items[1])) regAnn(`${svc}.${s.items[1].name}`, s.items[2]!);
        else if (headSym(s) === ":methods") for (const m of s.items.slice(1)) {
          if (!isList(m) || !isSym(m.items[0])) continue;
          const full = `${svc}.${unalias(m.items[0].name)}`;
          if (m.items.length === 2) regAnn(full, m.items[1]!);
          else if (m.items.length === 3 && isVec(m.items[1])) {
            const pts: SExpr[] = []; for (let k = 1; k < m.items[1].items.length; k += 2) pts.push(m.items[1].items[k]!);
            regAnn(full, { _tag: "List", items: [{ _tag: "Sym", name: "->", loc: m.loc }, ...pts, m.items[2]!], loc: m.loc });
          }
        }
      }
    } else if (h === ":" && it.length === 3 && isSym(it[1])) regAnn(it[1].name, it[2]!);
  }

  for (const [k, v] of annotations) topEnv.set(k, v);
  const topDefs = new Map<SExpr, ParsedDef>();
  for (const e of exprs) {
    const d = isList(e) ? parseDef(e) : undefined;
    if (d) {
      topDefs.set(e, d);
      if (d.params) {
        const decl = annotations.get(d.name), cl: ClosureFlow = { name: d.name, params: d.params, body: d.body, env: topEnv, top: true };
        topEnv.set(d.name, decl ? { ...decl, closure: cl } : { taint: BOTTOM, closure: cl });
      }
    }
  }

  for (const e of exprs) {
    if (isList(e)) {
      const h = headSym(e);
      if ((h && SKIP_DECLS.has(h)) || (h === ":" && e.items.length === 3 && isSym(e.items[1]))) continue;
      if (h === "layer" || h === "__layer") {
        const args = e.items.slice(2);
        let svc: string | undefined, setup: Vector | undefined, hasClause = false;
        const methods: { readonly name: string; readonly params: readonly SExpr[]; readonly body: readonly SExpr[]; readonly span: Span }[] = [];
        for (let i = 0; i < args.length; i++) {
          const it = args[i]!, kw = isSym(it) && it.name.startsWith(":") ? it.name : undefined;
          const tag = kw ?? headSym(it), val = kw ? args[++i] : isList(it) ? it.items[1] : undefined;
          if (tag === ":provides" && isSym(val)) { svc = val.name; hasClause = true; }
          else if (tag === ":setup" && isVec(val)) { setup = val; hasClause = true; }
          else if (tag === ":methods" && isList(it)) {
            hasClause = true;
            for (const m of it.items.slice(1)) {
              if (!isList(m) || m.items.length < 2 || !isSym(m.items[0])) continue;
              const hp = isVec(m.items[1]) && m.items.length >= 3;
              methods.push({ name: unalias(m.items[0].name), params: hp ? (m.items[1] as Vector).items : [], body: hp ? m.items.slice(2) : m.items.slice(1), span: spanOf(m) });
            }
          } else if (tag === "define" && isList(it)) {
            hasClause = true; const d = parseDef(it);
            if (d) methods.push({ name: unalias(d.name), params: d.params ?? [], body: d.body, span: d.span });
          }
        }
        if (!hasClause) { if (args[0]) checkExpr(args[0], topEnv, BOTTOM); continue; }
        const lEnv = new Map(topEnv), sPc = setup ? bindSteps(setup.items, lEnv, BOTTOM, true).pc : BOTTOM, impls: typeof methods = [];
        for (const m of methods) {
          if (svc && annotations.has(`${svc}.${m.name}`)) impls.push(m);
          else if (m.params.length) lEnv.set(m.name, { taint: BOTTOM, closure: { name: m.name, params: m.params, body: m.body, env: lEnv } });
          else lEnv.set(m.name, checkSeq(m.body, lEnv, sPc));
        }
        for (const im of impls) checkDeclFn(`${svc}.${im.name}`, im.params, im.body, lEnv, annotations.get(`${svc}.${im.name}`), im.span);
        continue;
      }
      const d = topDefs.get(e);
      if (d) {
        const decl = annotations.get(d.name);
        if (d.params) {
          checkDeclFn(d.name, d.params, d.body, topEnv, decl, d.span);
          const cl: ClosureFlow = { name: d.name, params: d.params, body: d.body, env: topEnv, top: true };
          topEnv.set(d.name, decl?.fnSig ? { ...decl, closure: cl } : { taint: BOTTOM, closure: cl });
          continue;
        }
        const vf = checkExpr(d.valueExpr!, topEnv, BOTTOM);
        if (decl) { checkFlow(vf, decl, spanOf(d.valueExpr!), d.name, BOTTOM); topEnv.set(d.name, hasClass(decl) ? mergeFlow(vf, decl, true) : vf); }
        else topEnv.set(d.name, vf);
        continue;
      }
    }
    checkExpr(e, topEnv, BOTTOM);
  }
  return { ok: diagnostics.length === 0, lattices: L, diagnostics };
}

const TYPE_DECL_HEADS = new Set("type record class error service __service __schema __class __error __sum-type __type-alias".split(" "));

function mapChildren(e: SExpr, fn: (c: SExpr) => SExpr): SExpr {
  if (isList(e) || isVec(e) || e._tag === "Set") {
    const next = e.items.map(fn);
    return next.some((it, i) => it !== e.items[i]) ? ({ ...e, items: next } as List | Vector | SSet) : e;
  }
  if (e._tag === "Map") {
    let ch = false;
    const pairs = e.pairs.map(([k, v]) => { const nk = fn(k), nv = fn(v); if (nk !== k || nv !== v) ch = true; return [nk, nv] as const; });
    return ch ? ({ ...e, pairs } as SMap) : e;
  }
  return e;
}

export function eraseClassifiedTypeExpr(expr: SExpr): SExpr {
  return isList(expr) && expr.items.length === 3 && headSym(expr) === "Classified" ? eraseClassifiedTypeExpr(expr.items[1]!) : mapChildren(expr, eraseClassifiedTypeExpr);
}

function eraseInExpr(expr: SExpr): SExpr {
  if (isList(expr)) {
    const h = headSym(expr);
    if (h && TYPE_DECL_HEADS.has(h)) return eraseClassifiedTypeExpr(expr);
    if ((h === ":" || h === "as") && expr.items.length === 3) {
      const nv = eraseInExpr(expr.items[1]!), nt = eraseClassifiedTypeExpr(expr.items[2]!);
      return nv !== expr.items[1] || nt !== expr.items[2] ? { ...expr, items: [expr.items[0]!, nv, nt] } : expr;
    }
  }
  return mapChildren(expr, eraseInExpr);
}

export function stripLatticeFormsForRuntime(exprs: readonly SExpr[]): readonly SExpr[] {
  return exprs.filter((e) => headSym(e) !== "lattice").map(eraseInExpr);
}
