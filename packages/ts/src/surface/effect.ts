import { lowerMembers, moduleBindings, patternBindings } from "./members.js";
/** The unified authoring surface lowers to the portable mechanics IR grammar.
 * Child nodes retain their author locations; quoted data is never rewritten.
 */
import { normalizeCoreProgram } from "./core.js";
import { expandEffectDeclarations } from "../mechanics/effect-library.js";
import type { SExpr } from "../reader/types.js";
import { surfaceError } from "./errors.js";

export const head = (e: SExpr | undefined): string | undefined => e?._tag === "List" ? name(e.items[0]) : undefined;
export const name = (e: SExpr | undefined): string | undefined => e?._tag === "Sym" ? e.name : undefined;
export const sym = (e: SExpr, n: string): SExpr => ({ _tag: "Sym", name: n, loc: e.loc });
export const list = (e: SExpr, items: readonly SExpr[]): SExpr => ({ _tag: "List", items, loc: e.loc });
export const vector = (e: SExpr, items: readonly SExpr[]): SExpr => ({ _tag: "Vector", items, loc: e.loc });
const call = (e: SExpr, n: string, ...args: SExpr[]): SExpr => list(e, [sym(e, n), ...args]);
const literal = (e: SExpr): boolean => e._tag === "Str" || e._tag === "Num" || e._tag === "Bool" || name(e)?.startsWith(":") === true;
const effectResult = (e: SExpr | undefined): SExpr | undefined => head(e) === "Effect" ? e : e?._tag === "List" && head(e) === "->" && head(e.items.at(-1)) === "Effect" ? e.items.at(-1) : undefined;

/** Whether this declaration represents an effect value rather than a thunk. */
export const serviceValues = new WeakSet<SExpr>();

export function normalizeEffectTypes(e: SExpr, schema = false, brandName?: SExpr, optionalField = false): SExpr {
  if (e._tag === "Map") {
    return call(e, "Struct", ...e.pairs.map(([k, t]) => call(t, "field", k, normalizeEffectTypes(t, true, undefined, true))));
  }
  if (literal(e)) return call(e, "Literal", name(e)?.startsWith(":") ? { _tag: "Str", value: name(e)!.slice(1), loc: e.loc } : e);
  if (e._tag !== "List") return e;
  const h = head(e);
  if (h === "Literal" || h === "Enum") return e;
  let args = e.items.slice(1);
  if (h === "Brand" && args.length === 1 && brandName) args = [brandName, ...args];
  if (h === "Tagged") {
    let tag = sym(e, "_tag");
    if (name(args[0]) === ":tag" && args[1]) {
      tag = args[1];
      args = args.slice(2);
    }
    return call(e, "TaggedUnion", tag, ...args.map(arm => {
      const ctor = arm._tag === "List" ? arm.items[0]! : arm;
      const returnsIdx = arm._tag === "List" ? arm.items.findIndex((item, i) => i > 0 && name(item) === ":returns") : -1;
      const payloads = arm._tag === "List"
        ? (returnsIdx !== -1 ? arm.items.slice(1, returnsIdx) : arm.items.slice(1))
        : [];
      const returnType = returnsIdx !== -1 && arm._tag === "List" ? arm.items[returnsIdx + 1] : undefined;
      const body = payloads.length === 0
        ? call(arm, "Struct")
        : payloads.length === 1
          ? (payloads[0]!._tag === "Map"
            ? normalizeEffectTypes(payloads[0]!, true)
            : call(payloads[0]!, "Struct", call(payloads[0]!, "field", sym(payloads[0]!, "value"), normalizeEffectTypes(payloads[0]!, true))))
          : call(arm, "Struct", ...payloads.map((p, i) => call(p, "field", sym(p, `_${i}`), normalizeEffectTypes(p, true))));
      return returnType
        ? vector(arm, [ctor, body, sym(arm, ":returns"), normalizeEffectTypes(returnType, true)])
        : vector(arm, [ctor, body]);
    }));
  }
  if (h === "Union" && args.every(literal)) return call(e, "Literal", ...args.map(a => name(a)?.startsWith(":") ? { _tag: "Str" as const, value: name(a)!.slice(1), loc: a.loc } : a));
  if (h === "Map" && args.length === 2 && !name(args[1])?.startsWith(":")) {
    // Preserve the key schema in the portable projection (validated there).
    return call(e, "Map", normalizeEffectTypes(args[1]!, schema), sym(args[0]!, ":key"), normalizeEffectTypes(args[0]!, true));
  }
  if (h === "Effect" || h === "Stream" || h === "Fiber" || h === "Layer") {
    return call(e, h, ...args.map((a, i) => i === 0 && h !== "Layer" ? normalizeEffectTypes(a) : a));
  }
  if (h === "->") return call(e, h, ...args.map(a => normalizeEffectTypes(a)));
  if (h === "Struct" || h === ":fields") return call(e, h, ...args.map(f => {
    if (f._tag === "List" && head(f) === "field") return list(f, [...f.items.slice(0, 2), ...f.items.slice(2).map(t => normalizeEffectTypes(t, true, undefined, true))]);
    if (f._tag === "Vector") return vector(f, [f.items[0]!, ...f.items.slice(1).map(t => normalizeEffectTypes(t, true, undefined, true))]);
    return f;
  }));
  const normalizedHead = h === "List" ? "Array" : schema && optionalField && h === "Option" ? "Optional" : h;
  if (!normalizedHead) return e;
  // Metadata values are data, not types; keyword literal type arguments (e.g. (Order :paid)) are types.
  const effectMetaKeys = new Set([":indexed", ":doc", ":description", ":default", ":pattern", ":min", ":max", ":gt", ":lt", ":min-length", ":max-length", ":finite", ":unique", ":format", ":title", ":identifier", ":key"]);
  const metadataAt = args.findIndex((a, i) => {
    const k = name(a);
    if (!k?.startsWith(":") || k === ":") return false;
    if (effectMetaKeys.has(k)) return true;
    const next = args[i + 1];
    return next !== undefined && !name(next)?.startsWith(":");
  });
  const types = metadataAt < 0 ? args : args.slice(0, metadataAt);
  const metadata = metadataAt < 0 ? [] : args.slice(metadataAt);
  const normalized = types.map((a, i) => h === "Brand" && i === 0 ? a : normalizeEffectTypes(a, schema));
  return call(e, normalizedHead, ...normalized, ...metadata);
}

function body(e: SExpr, protectedNames: ReadonlySet<string> = new Set()): SExpr {
  if (e._tag === "Sym") {
    const n = e.name;
    const aliases: Record<string, string> = { "__map-get": "get", Some: "some", None: "none", Ok: "success", Err: "failure", "Option.Some": "some", "Option.None": "none", "Result.Ok": "success", "Result.Err": "failure" };
    if (aliases[n] && !protectedNames.has(n)) return sym(e, aliases[n]!);
    return e;
  }
  if (e._tag === "Map") return { ...e, pairs: e.pairs.map(([k, v]) => [k, body(v,protectedNames)] as const) };
  if (e._tag === "Vector") return { ...e, items: e.items.map(v=>body(v,protectedNames)) };
  if (e._tag !== "List" || head(e) === "quote" || head(e) === "quasiquote") return e;
  if (head(e) === ":" && e.items.length === 3) return call(e, ":", body(e.items[1]!,protectedNames), normalizeEffectTypes(e.items[2]!));
  if (head(e) === "match") return list(e,e.items.map((a,i)=>i>=2 && i%2===0 ? a : body(a,protectedNames)));
  return { ...e, items: e.items.map(v=>body(v,protectedNames)) };
}

interface Constructor {
  readonly owner: string;
  readonly tag: SExpr;
  readonly payload?: SExpr;
  readonly payloads?: readonly SExpr[];
  readonly returnType?: SExpr;
  readonly linked?: boolean;
}
function hasTypeVar(e: SExpr): boolean {
  if (e._tag === "Sym") return /^[a-z]/.test(e.name) && !e.name.startsWith(":");
  if (e._tag === "List" || e._tag === "Vector") return e.items.some(hasTypeVar);
  if (e._tag === "Map") return e.pairs.some(([, v]) => hasTypeVar(v));
  return false;
}
function lowerConstructors(e: SExpr, constructors: ReadonlyMap<string, Constructor>): SExpr {
  if (head(e) === "quote" || head(e) === "quasiquote") return e;
  if (head(e) === ":" && e._tag === "List") return list(e, [e.items[0]!, lowerConstructors(e.items[1]!, constructors), e.items[2]!]);
  const constructor = constructors.get(e._tag === "Sym" ? e.name : head(e) ?? "");
  const arity = constructor ? (constructor.payloads?.length ?? (constructor.payload ? 1 : 0)) : 0;
  if (constructor && (e._tag === "Sym" && arity === 0 || e._tag === "List")) {
    const args = e._tag === "List" ? e.items.slice(1) : [];
    const arg = args[0];
    const tagName = name(constructor.tag) ?? "_tag";
    const tag: SExpr = { _tag: "Str", value: (e._tag === "Sym" ? e.name : head(e)!).split(".").at(-1)!, loc: e.loc };
    const fields: (readonly [SExpr, SExpr])[] = arity > 1
      ? args.map((a, i) => [sym(a, `:_${i}`), lowerConstructors(a, constructors)] as const)
      : arg?._tag === "Map"
        ? arg.pairs.map(([k, v]) => [k, lowerConstructors(v, constructors)] as const)
        : arg
          ? [[sym(arg, ":value"), lowerConstructors(arg, constructors)] as const]
          : [];
    if (constructor.linked) return call(e, e._tag === "Sym" ? e.name : head(e)!, ...(arity > 0 ? [{ _tag: "Map" as const, pairs: fields, loc: e.loc }] : []));
    const record: SExpr = { _tag: "Map", pairs: [[sym(e, `:${tagName.replace(/^:/, "")}`), tag], ...fields], loc: e.loc };
    if (constructor.returnType) {
      return hasTypeVar(constructor.returnType)
        ? record
        : call(e, ":", record, normalizeEffectTypes(constructor.returnType, true));
    }
    return call(e, ":", record, sym(e, constructor.owner));
  }
  if (e._tag === "List" && head(e) === "match") {
    const items: SExpr[] = [e.items[0]!, lowerConstructors(e.items[1]!, constructors)];
    for (let i=2;i<e.items.length;i+=2) {
      const p = e.items[i]!;
      let result = lowerConstructors(e.items[i+1]!,constructors);
      const ctor = constructors.get(p._tag === "Sym" ? p.name : head(p) ?? "");
      const ctorArity = ctor ? (ctor.payloads?.length ?? (ctor.payload ? 1 : 0)) : 0;
      if (ctor && p._tag === "List" && p.items[1]?._tag === "Map") {
        const temp = sym(p,`__pattern_${p.loc.start}`);
        const bindings = p.items[1].pairs.flatMap(([k,v]) => [v,call(v,"get",temp,k)]);
        result = call(result,"let",vector(p,bindings),result);
        items.push(list(p,[sym(p, name(p.items[0])!.split(".").at(-1)!),temp]),result);
      } else if (ctor && ctorArity > 1 && p._tag === "List" && p.items.length > 2) {
        const temp = sym(p, `__pattern_${p.loc.start}`);
        const bindings = p.items.slice(1).flatMap((v, idx) => [v, call(v, "get", temp, sym(v, `:_${idx}`))]);
        result = call(result, "let", vector(p, bindings), result);
        items.push(list(p, [sym(p, name(p.items[0])!.split(".").at(-1)!), temp]), result);
      } else if (ctor && ctor.payload?._tag !== "Map" && p._tag === "List" && p.items[1]) {
        const temp = sym(p, `__pattern_${p.loc.start}`);
        result = call(result, "let", vector(p, [p.items[1], call(p, "get", temp, sym(p, ":value"))]), result);
        items.push(list(p, [sym(p, name(p.items[0])!.split(".").at(-1)!), temp]), result);
      } else if (ctor && p._tag === "Sym") items.push(sym(p, p.name.split(".").at(-1)!),result);
      else if (p._tag === "Sym" && /^[a-z_]/.test(p.name) && p.name !== "_" && !["none","some","success","failure"].includes(p.name)) items.push(call(p,"_",p),result);
      else items.push(ctor && p._tag === "List" ? list(p, [sym(p, name(p.items[0])!.split(".").at(-1)!), ...p.items.slice(1)]) : p,result);
    }
    return list(e,items);
  }
  if (e._tag === "List") return list(e,e.items.map(a=>lowerConstructors(a,constructors)));
  if (e._tag === "Vector") return vector(e,e.items.map(a=>lowerConstructors(a,constructors)));
  if (e._tag === "Map") return {...e,pairs:e.pairs.map(([k,v])=>[k,lowerConstructors(v,constructors)] as const)};
  return e;
}

export function normalizeEffectProgram(exprs: readonly SExpr[], validate = true, linkedConstructors = false): readonly SExpr[] {
  for (const e of exprs) {
    if (e._tag === "List" && head(e) === "layer") {
      const [, n, ...args] = e.items;
      if (n && args.length === 2 && args[1]?._tag === "Map" && name(args[0]) && !name(args[0])!.startsWith(":")) {
        throw layerMapError(e, args[0]!, args[1]);
      }
    }
  }
  try {
    exprs = expandEffectDeclarations(exprs);
  } catch (error) {
    if (error instanceof Error && !("help" in error) && exprs.some(e => head(e) === "layer")) {
      const loc = "loc" in error ? error.loc as SExpr["loc"] | undefined : undefined;
      if (!loc || exprs.some(e => head(e) === "layer" && e.loc.start <= loc.start && loc.end <= e.loc.end)) {
        Object.assign(error, { help: `layer has the shape ${layerShapes}` });
      }
    }
    throw error;
  }
  if (validate) {
    const normalized = normalizeCoreProgram(exprs, false);
    exprs = exprs.map((expr, i) => head(expr) === "define" ? normalized[i]! : expr);
  }
  const signatures = new Map<string, SExpr>();
  for (const e of exprs) if (head(e) === ":" && e._tag === "List" && name(e.items[1])) signatures.set(name(e.items[1])!, e.items[2]!);
  const constructors = new Map<string, Constructor>();
  for (const e of exprs) if (head(e) === "type" && e._tag === "List" && head(e.items[2]) === "Tagged" && e.items[2]?._tag === "List") {
    const t = e.items[2];
    const custom = name(t.items[1]) === ":tag";
    const tag = custom ? t.items[2]! : sym(t,"_tag");
    for (const arm of t.items.slice(custom ? 3 : 1)) {
      const n = arm._tag === "List" ? name(arm.items[0]) : name(arm);
      const owner = name(e.items[1]) ?? head(e.items[1]);
      const returnsIdx = arm._tag === "List" ? arm.items.findIndex((item, i) => i > 0 && name(item) === ":returns") : -1;
      const payloads = arm._tag === "List"
        ? (returnsIdx !== -1 ? arm.items.slice(1, returnsIdx) : arm.items.slice(1))
        : [];
      const returnType = returnsIdx !== -1 && arm._tag === "List" ? arm.items[returnsIdx + 1] : undefined;
      if (n && owner) {
        const entry: Constructor = {
          owner,
          tag,
          linked: linkedConstructors,
          ...(payloads.length === 1 ? { payload: payloads[0]! } : {}),
          ...(payloads.length > 0 ? { payloads } : {}),
          ...(returnType ? { returnType } : {}),
        };
        constructors.set(`${owner}.${n}`, entry);
        if (returnType && !constructors.has(n)) constructors.set(n, entry);
      }
    }
  }
  const protectedNames = new Set(constructors.keys());
  for (const e of exprs) if (head(e)==="__schema" && e._tag === "List" && head(e.items[2])==="TaggedUnion" && e.items[2]?._tag === "List") for (const a of e.items[2].items.slice(2)) if (a._tag === "Vector" && name(a.items[0])) protectedNames.add(name(a.items[0])!);
  const normalizeBody = (e: SExpr) => body(lowerConstructors(lowerMembers(e,moduleBindings(exprs)),constructors),protectedNames);
  return exprs.map(e => {
    if (e._tag !== "List") return e;
    const [h, n, ...args] = e.items;
    switch (name(h)) {
      case "type": case "__schema":
        return n && args[0] ? call(e, "__schema", n, normalizeEffectTypes(args[0], true, n)) : e;
      case "__error": case "__class": {
        if (!n) return e;
        const hasRecord=args[0]?._tag === "Map" || head(args[0]) === "Struct" || head(args[0]) === ":fields";
        const record = hasRecord ? normalizeEffectTypes(args[0]!, true) : call(e, "Struct");
        const fields = record._tag === "List" && head(record) === "Struct" ? list(record, [sym(record, ":fields"), ...record.items.slice(1)]) : record;
        return call(e, name(h) === "__error" ? "__error" : "__class", n, fields,...args.slice(hasRecord ? 1 : 0));
      }
      case "__service":
        return call(e, "__service", n!, ...args.map(a => a._tag === "List" ? list(a, a.items.map((m, i) => i === 0 || m._tag !== "List" ? m : normalizeMethod(m))) : a));
      case "__layer": {
        if (!n) return e;
        if (args.length === 1) return call(e, "__layer", n, normalizeBody(args[0]!));
        const provides = args.find(a => a._tag === "List" && head(a) === ":provides");
        const serviceName = provides?._tag === "List" ? name(provides.items[1]) : undefined;
        const service = exprs.find(a => head(a) === "__service" && a._tag === "List" && name(a.items[1]) === serviceName);
        const methodsBlock = service?._tag === "List" ? service.items.find(a => head(a) === ":methods") : undefined;
        const exported = methodsBlock?._tag === "List" ? new Set(methodsBlock.items.slice(1).map(a => a._tag === "List" ? name(a.items[0]) : undefined)) : undefined;
        const setupBindings = args.flatMap(a => a._tag === "List" && head(a) === ":setup" && a.items[1]?._tag === "Vector"
          ? (a.items[1] as Extract<SExpr, { _tag: "Vector" }>).items.filter((_, i) => i % 2 === 0).flatMap(p => [...patternBindings(p)])
          : []);
        const rawMethodsBlock = args.find(a => a._tag === "List" && head(a) === ":methods");
        const entries = rawMethodsBlock?._tag === "List"
          ? rawMethodsBlock.items.slice(1).filter((m): m is Extract<SExpr, { _tag: "List" }> => m._tag === "List")
          : [];
        const helpers = entries.filter(m => exported && !exported.has(name(m.items[0])));
        const helperBindings = helpers.flatMap(m => [m.items[0]!, m.items[1]?._tag === "Vector" ? call(m, "fn", m.items[1], ...m.items.slice(2)) : m.items[1]!]);
        const helperNames = helpers.flatMap(m => name(m.items[0]) ? [name(m.items[0])!] : []);
        const methods = entries.filter(m => !helpers.includes(m)).map(m => {
          const params = m.items[1]?._tag === "Vector" ? m.items[1] : vector(m, []);
          const expressions = m.items.slice(params === m.items[1] ? 2 : 1);
          const wrapped = helperBindings.length ? [call(m, "let", vector(m, helperBindings), call(m, "do", ...expressions))] : expressions;
          const scope = new Set([...moduleBindings(exprs), ...patternBindings(params), ...setupBindings, ...helperNames]);
          return list(m, [m.items[0]!, params, ...wrapped.map(v => body(lowerConstructors(lowerMembers(v, scope), constructors), protectedNames))]);
        });
        const sections = args
          .filter(a => !(a._tag === "List" && head(a) === ":methods"))
          .map(a => a._tag === "List" && name(a.items[0])?.startsWith(":") && a.items.length === 2
            ? list(a, [a.items[0]!, normalizeBody(a.items[1]!)])
            : normalizeBody(a));
        sections.push(call(rawMethodsBlock ?? e, ":methods", ...methods));
        return call(e, "__layer", n, ...sections);
      }
      case ":":
        return n && args[0] ? call(e, ":", n, normalizeEffectTypes(args[0])) : e;
      case "define": {
        if (!n || !args[0]) return e;
        const sig = signatures.get(name(n) ?? "");
        if (effectResult(sig)) {
          const params = args[0]._tag === "Vector" && args.length > 1 ? args[0] : vector(e, []);
          const fn = head(args[0]) === "fn" && args[0]._tag === "List" ? args[0] : undefined;
          const result = call(e, "__operation", n, fn ? fn.items[1]! : params, ...((fn ? fn.items.slice(2) : params === args[0] ? args.slice(1) : args).map(a => body(lowerConstructors(lowerMembers(a,new Set([...moduleBindings(exprs),...patternBindings(fn ? fn.items[1] : params)])),constructors),protectedNames))));
          return result;
        }
        return args[0]._tag === "Vector" && args.length > 1 ? call(e, "define", n, call(e, "fn", args[0], ...args.slice(1).map(a=>body(lowerConstructors(lowerMembers(a,new Set([...moduleBindings(exprs),...patternBindings(args[0])])),constructors),protectedNames)))) : call(e, "define", n, ...args.map(normalizeBody));
      }
      default: return normalizeBody(e);
    }
  });
}

/** The canonical shapes of `layer`, echoed by its shape errors. */
export const layerShapes = "(layer Name :provides Service (define method [params] body) ...) to implement a service, or (layer Name LayerExpr) to compose layers";

/**
 * `(layer Name Service {:method (fn [params] body)})` is a common guess at the
 * service-layer shape. When every method is an `fn`, the repair rewrites it in
 * place, keeping the author's parameters and bodies.
 */
function layerMapError(e: SExpr, service: SExpr, methods: Extract<SExpr, { _tag: "Map" }>): Error {
  const at = (s: SExpr, start: number, end: number, newText: string) => ({ span: { sourceId: s.loc.sourceId ?? "", startOffset: start, endOffset: end }, newText });
  const fns = methods.pairs.every(([k, v]) => name(k)?.startsWith(":") && head(v) === "fn" && v._tag === "List" && v.items[1]?._tag === "Vector");
  const fix = fns && methods.pairs.length ? [
    at(service, service.loc.start, service.loc.start, ":provides "),
    at(methods, methods.loc.start, methods.loc.start + 1, ""),
    ...methods.pairs.map(([k, v]) => at(k, k.loc.start, (v as Extract<SExpr, { _tag: "List" }>).items[1]!.loc.start, `(define ${name(k)!.slice(1)} `)),
    at(methods, methods.loc.end - 1, methods.loc.end, ""),
  ] : undefined;
  return surfaceError(`layer ${name(e._tag === "List" ? e.items[1] : undefined) ?? ""} takes :provides ${name(service)} and method definitions, not a map of methods.`, e, "artifact/layer", {
    help: `layer has the shape ${layerShapes}`, ...(fix ? { fix } : {}), details: { form: "layer", expected: "(layer Name :provides Service (define method [params] body) ...)" },
  });
}

/**
 * A `(:methods ...)` member: `(name [arg0 P0 ...] R)` is a method and
 * `(name R)` is a service value, as `forma:effect`'s `service` writes them.
 */
function normalizeMethod(m: Extract<SExpr, { _tag: "List" }>): SExpr {
  if (m.items.length === 2) {
    const result = list(m, [m.items[0]!, vector(m, []), normalizeEffectTypes(m.items[1]!)]);
    serviceValues.add(result);
    return result;
  }
  const params = m.items[1]?._tag === "Vector" ? vector(m.items[1], m.items[1].items.map((p, i) => i % 2 ? normalizeEffectTypes(p) : p)) : m.items[1]!;
  const result = list(m, [m.items[0]!, params, normalizeEffectTypes(m.items[2]!)]);
  if (serviceValues.has(m)) serviceValues.add(result);
  return result;
}
