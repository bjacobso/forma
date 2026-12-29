import { surfaceError } from "./errors.js";
import { copySourceTrace } from "../evaluator/source-trace.js";
import { typeSyntaxErrors, retiredNumericTypeErrors, schemaMetadata, taggedPayloadProblem } from "./type-syntax.js";
import { InferenceError } from "../diagnostic/errors.js";
import { resolveConstructors } from "./constructor-scope.js";
import { coerceProgram } from "./coerce.js";
import { lowerMembers, moduleBindings } from "./members.js";
import type { SExpr } from "../reader/types.js";
import { head, name, sym, list, vector } from "./effect.js";
import { stripLatticeFormsForRuntime } from "../type/info-flow.js";

const call = (e: SExpr, h: string, ...args: SExpr[]) => copySourceTrace(e, list(e, [sym(e, h), ...args]));

/**
 * Spellings from other Lisps and earlier Forma that the core surface does not
 * define. They are reported only when no macro in scope claims the name, so a
 * library can supply them (RFC 0021, stage 0).
 */
export const RETIRED_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ["def", "define"], ["defn", "define"], ["defmacro", "macro"], ["lambda", "fn"], ["let*", "let"],
]);

/** The diagnostic for a retired spelling that is still a call head after expansion. */
export function retiredSpellingError(e: SExpr): Error | undefined {
  const h = head(e);
  const replacement = h === undefined ? undefined : RETIRED_SPELLINGS.get(h);
  if (replacement === undefined) return undefined;
  const headExpr = e._tag === "List" ? e.items[0] : undefined;
  const canEdit = headExpr && (h !== "defmacro" || e._tag === "List" && e.items[1]?._tag === "List");
  const edit = canEdit
    ? { span: { sourceId: headExpr.loc.sourceId ?? "", startOffset: headExpr.loc.start, endOffset: headExpr.loc.end }, newText: replacement }
    : undefined;
  return Object.assign(new Error(`Use ${replacement} instead of ${h}`), {
    loc:e.loc,details:{code:"surface/invalid-form"},
    ...(edit ? {
      fix: [edit],
      repairs: [{
        id: `invalid-form:${h}->${replacement}`,
        title: `Replace ${h} with ${replacement}`,
        confidence: "safe" as const,
        edits: [edit],
      }],
    } : {}),
  });
}

/** Surface sugar common to expansion, inference and evaluation. */
export function normalizeCoreProgram(rawExprs: readonly SExpr[], coerce = true, contextTypes: readonly SExpr[] = []): readonly SExpr[] {
  const exprs = stripLatticeFormsForRuntime(rawExprs);
  const resolved = resolveConstructors(exprs.map(e => {
    try { return normalizeCore(lowerMembers(e,moduleBindings(exprs)), true); }
    catch (error) { if (error instanceof Error && !("loc" in error)) Object.assign(error, {loc: e.loc}); throw error; }
  }));
  if (!coerce) return resolved;
  // Imported type declarations only describe shapes; malformed ones are reported by their own module.
  const context = stripLatticeFormsForRuntime(contextTypes).flatMap(e => { try { return [normalizeCore(e, true)]; } catch { return []; } });
  return coerceProgram(resolved, new Map(), context);
}

function normalizeCore(e: SExpr, top = false): SExpr {
  try { return copySourceTrace(e, normalizeCoreInner(e, top)); }
  catch (error) {
    if (error instanceof Error && !("loc" in error)) Object.assign(error, { loc: e.loc });
    throw error;
  }
}

function normalizeCoreInner(e: SExpr, top = false): SExpr {
  if (e._tag === "Sym") {
    return e;
  }
  if (e._tag === "Map") {
    const pairs = e.pairs.map(([k, v]) => [k, normalizeCore(v)] as const);
    return pairs.every(([k, v], i) => k === e.pairs[i]![0] && v === e.pairs[i]![1]) ? e : { ...e, pairs };
  }
  if (e._tag === "Vector") {
  const items = e.items.map(a => normalizeCore(a));
    return items.every((a,i)=>a===e.items[i]) ? e : {...e,items};
  }
  if (e._tag !== "List") return e;
  const h = head(e);
  if (h === "quote" || h === "quasiquote" || h === "__schema" || h === "__sum-type") return e;
  if (h === "fn" && e.items.length >= 3 && e.items[1]?._tag !== "Vector") {
    const at = e.items[1]!.loc;
    throw Object.assign(new InferenceError({
      message: "fn parameters must be a vector",
      origin: { nodeId: `fn-parameters:${at.start}`, kind: "fn", span: at },
      details: { code: "lower/lambda" },
      help: "Write a parameter vector followed by a body, for example (fn [x] x).",
    }), { loc: at });
  }
  if (h === ":" && e.items.length === 3) {
    const errors = typeSyntaxErrors(e.items[2]!, schemaMetadata);
    if (errors.length) throw surfaceError(errors.join("; "), e.items[2]!);
    return e;
  }
  if (top && (h === "class" || h === "error")) {
    const fields = e.items[2]?._tag === "Map" ? e.items[2] : { _tag: "Map", pairs: [], loc: e.loc } as SExpr;
    if (!name(e.items[1]) || fields._tag !== "Map") throw surfaceError(`${h} requires a name and a record type`, e);
    const options=e.items.slice(e.items[2]?._tag === "Map" ? 3 : 2);
    for (let i=0;i<options.length;i+=2) {const value=options[i+1]; if (i>0 || h!=="error" || name(options[i])!==":status" || value?._tag!=="Num" || !Number.isInteger(value.value) || value.value<400 || value.value>599) throw surfaceError("error options support :status with an HTTP error status (400–599)", e);}
    const errors = typeSyntaxErrors(fields, schemaMetadata);
    if (errors.length) throw surfaceError(errors.join("; "), e.items[2]!);
    return call(e, "__record-type", e.items[1]!, fields, sym(e, h));
  }
  const typeQualified = e.items.length === 4 && (name(e.items[1]) === ":linear" || name(e.items[1]) === ":affine");
  if (top && h === "type" && (e.items.length === 3 || typeQualified)) {
    const n = e.items[typeQualified ? 2 : 1]!;
    const t = e.items[typeQualified ? 3 : 2]!;
    const declaredName = name(n) ?? head(n);
    if (declaredName === "Number" || declaredName === "Num") throw surfaceError(`${declaredName} is no longer supported. Use Int or Float.`, n);
    const problem = taggedPayloadProblem(t);
    if (problem) throw Object.assign(new InferenceError({
      message: problem.message,
      origin: { nodeId: `tagged-payload:${problem.expression.loc.start}`, span: { start: problem.expression.loc.start, end: problem.expression.loc.end }, kind: "tagged-payload" },
      details: { code: "surface/invalid-form" },
    }), { loc: problem.expression.loc });
    const errors = head(t) === "Brand" && t._tag === "List" && t.items.length === 2
      ? typeSyntaxErrors(t.items[1]!, schemaMetadata) : typeSyntaxErrors(t, schemaMetadata);
    if (errors.length) throw surfaceError(errors.join("; "), t);
    if (head(t) === "Opaque" && t._tag === "List" && t.items.length === 1) {
      return call(e, n._tag === "List" ? "__type-alias" : "__sum-type", n, n);
    }
    if (head(t) === "Tagged" && t._tag === "List") {
      const arms = t.items.slice(name(t.items[1]) === ":tag" ? 3 : 1).map(a => a._tag === "Sym" ? list(a, [a]) : a);
      const declaration = call(e, "__sum-type", n._tag === "Sym" ? list(n, [n]) : n, ...arms, call(t,":tag", name(t.items[1]) === ":tag" ? t.items[2]! : sym(t,"_tag")));
      return declaration;
    }
    return call(e, n._tag === "List" ? "__type-alias" : "__sum-type", n, t);
  }
  if (top && h === "macro" && e.items[1]?._tag === "List") {
    const pattern = e.items[1];
    const params = [...pattern.items.slice(1)];
    if (name(params.at(-1)) === "..." && params.length >= 2) {
      params.splice(params.length - 2, 2, sym(params.at(-2)!, "&"), params.at(-2)!);
    }
    return call(e, "__macro", pattern.items[0]!, vector(pattern, params), ...e.items.slice(2));
  }
  if (top && h === "typeclass") {
    const args: SExpr[] = [];
    for (let i = 2; i < e.items.length; i++) {
      const a = e.items[i]!;
      if (name(a) === ":extends" && e.items[i + 1]) args.push(e.items[++i]!);
      else {
        if (head(a) === ":" && a._tag === "List" && a.items[2]) {
          const errors = retiredNumericTypeErrors(a.items[2]);
          if (errors.length) throw surfaceError(errors.join("; "), a.items[2]);
        }
        args.push(head(a) === ":" && a._tag === "List" ? list(a, a.items.slice(1)) : a);
      }
    }
    return call(e, "__typeclass", e.items[1]!, ...args);
  }
  if (top && h === "instance" && e.items[1]?._tag === "List") {
    for (const type of e.items[1].items.slice(1)) {
      const errors = retiredNumericTypeErrors(type);
      if (errors.length) throw surfaceError(errors.join("; "), type);
    }
  }
  if (h === "define" && e.items[1]?._tag === "Sym" && e.items[2]?._tag === "Vector" && e.items.length >= 4) {
    return call(e, "define", e.items[1], normalizeCore(call(e, "fn", e.items[2], ...e.items.slice(3))));
  }
  if (h === "fn" && e.items[1]?._tag === "Vector") {
    const params = e.items[1];
    const patterns: [SExpr,SExpr][] = [];
    const plain = params.items.map((p,i) => {
      if (p._tag === "Sym" && (/^[a-z_$]/.test(p.name) && p.name !== "nil" || p.name === "&")) return p;
      const temporary = sym(p, `__argument_${p.loc.start}_${i}`);
      patterns.push([p,temporary]); return temporary;
    });
    let body = e.items.length === 3 ? normalizeCore(e.items[2]!) : call(e,"do",...e.items.slice(2).map(v=>normalizeCore(v)));
    for (const [pattern,value] of patterns.reverse()) body = call(pattern,"match",value,pattern,body);
    if (patterns.length) return call(e,h,vector(params,plain),body);
    const items = [e.items[0]!,params,...e.items.slice(2).map(v=>normalizeCore(v))];
    return items.every((v,i)=>v===e.items[i]) ? e : {...e,items};
  }
  if (h === "let" && e.items[1]?._tag === "Vector" && e.items[1].items.some((p,i)=>i%2===0 && !(p._tag === "Sym" && /^[a-z_$]/.test(p.name) && p.name !== "nil"))) {
    const bindings = e.items[1].items;
    if (bindings.length % 2) throw surfaceError("let expects pattern/value pairs", e.items[1]);
    let body = e.items.length === 3 ? normalizeCore(e.items[2]!) : call(e,"do",...e.items.slice(2).map(v=>normalizeCore(v)));
    for (let i=bindings.length-2;i>=0;i-=2) {
      const pattern = bindings[i]!, value = normalizeCore(bindings[i+1]!);
      body = pattern._tag === "Sym" && /^[a-z_$]/.test(pattern.name) && pattern.name !== "nil" ? call(pattern,"let",vector(pattern,[pattern,value]),body) : call(pattern,"match",value,pattern,body);
    }
    return body;
  }
  if (h === "get" && e.items.length === 3 && !(e.items[2]?._tag === "Str" || name(e.items[2])?.startsWith(":"))) {
    return list(e, [sym(e.items[0]!, "__map-get"), normalizeCore(e.items[1]!), normalizeCore(e.items[2]!)]);
  }
  const items = e.items.map(a => normalizeCore(a));
  return items.every((a, i) => a === e.items[i]) ? e : { ...e, items };
}

/** Runtime implementation of declared constructors; inference uses the declaration. */
export function runtimeTypeDefinitions(expr: SExpr): readonly SExpr[] | undefined {
  if (head(expr) === "__type-alias") return [];
  if (head(expr) === "__record-type" && expr._tag === "List") {
    const n = expr.items[1]!, value = sym(expr, "__record_value");
    const error = name(expr.items[3]) === "error";
    const tag: SExpr = {_tag: "Str", value: name(n)!, loc: n.loc};
    const spec: SExpr = {_tag: "Map",loc:expr.loc,pairs:[[sym(expr, ":discriminator"),{_tag:"Str",value:"_tag",loc:expr.loc}],[sym(expr, ":record"),{_tag:"Bool",value:true,loc:expr.loc}],[sym(expr, ":class"),{_tag:"Bool",value:!error,loc:expr.loc}],[sym(expr, ":arity"),{_tag:"Num",value:1,loc:expr.loc}],[sym(expr, ":fields"),vector(expr, expr.items[2]?._tag === "Map" ? expr.items[2].pairs.filter(([,type]) => head(type)!=="Optional").map(([key]) => key) : [])]]};
    return [call(expr,"define",sym(expr,`__constructor/${name(n)}`),spec), call(expr,"define",n,call(expr,"fn",vector(expr,[value]),error ? call(expr,"assoc",value,sym(expr,":_tag"),tag) : value))];
  }
  if (head(expr) !== "__sum-type" || expr._tag !== "List") return undefined;
  if (expr.items[1]?._tag !== "List") {
    if (head(expr.items[2]) === "Brand" && expr.items[1]?._tag === "Sym") {
      const value = sym(expr, "__brand_value");
      return [call(expr, "define", expr.items[1], call(expr, "fn", vector(expr, [value]), value))];
    }
    return [];
  }
  return expr.items.slice(2).flatMap(arm => {
    if (arm._tag !== "List" || arm.items[0]?._tag !== "Sym" || head(arm)?.startsWith(":")) return [];
    const ctor = arm.items[0];
    const returnsIdx = arm.items.findIndex((item, i) => i > 0 && name(item) === ":returns");
    const fields = returnsIdx !== -1 ? arm.items.slice(1, returnsIdx) : arm.items.slice(1);
    const params = fields.map((f, i) => sym(f, `__payload${i}`));
    const tag: SExpr = { _tag: "Str", value: ctor.name, loc: ctor.loc };
    const tagClause = expr.items.find(a=>head(a)===":tag");
    const discriminator = tagClause?._tag === "List" ? name(tagClause.items[1])!.replace(/^:/,"") : "_tag";
    const record = fields.length === 1 && fields[0]?._tag === "Map";
    const pairs: (readonly [SExpr, SExpr])[] = [[sym(arm, `:${discriminator}`), tag]];
    if (params.length === 1 && !record) pairs.push([sym(arm, ":value"), params[0]!]);
    if (params.length > 1) pairs.push([sym(arm, ":values"), vector(arm, params)]);
    let value: SExpr = { _tag: "Map", pairs, loc: arm.loc };
    if (record) value = call(arm,"assoc",params[0]!,sym(arm,`:${discriminator}`),tag);

    if (params.length) value = call(arm, "fn", vector(arm, params), value);
    const spec: SExpr = {_tag:"Map",loc:arm.loc,pairs:[[sym(arm,":discriminator"),{_tag:"Str",loc:arm.loc,value:discriminator}],[sym(arm,":record"),{_tag:"Bool",loc:arm.loc,value:record}],[sym(arm,":arity"),{_tag:"Num",loc:arm.loc,value:params.length}]]};
    const typeName=expr.items[1]?._tag === "List" ? name(expr.items[1].items[0]) : name(expr.items[1]);
    const qualified=`${typeName}.${ctor.name}`;
    return [call(arm,"define",sym(arm,`__constructor/${ctor.name}`),spec),call(arm,"define",sym(arm,`__constructor/${qualified}`),spec),call(arm, "define",ctor,value),call(arm,"define",sym(arm,qualified),value)];
  });
}
