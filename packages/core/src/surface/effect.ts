import { head, name, sym, list, vector } from "@forma-language/surface-syntax";
export { head, name, sym, list, vector };
import { lowerMembers, lowerUpdate, moduleBindings, patternBindings } from "./members.js";
/** The unified authoring surface lowers to the portable mechanics IR grammar.
 * Child nodes retain their author locations; quoted data is never rewritten.
 */
import { normalizeCoreProgram } from "./core.js";
import { expandEffectDeclarations } from "../mechanics/effect-library.js";
import type { SExpr } from "../reader/types.js";
import { surfaceError } from "./errors.js";

const call = (e: SExpr, n: string, ...args: SExpr[]): SExpr => list(e, [sym(e, n), ...args]);
const literal = (e: SExpr): boolean => e._tag === "Str" || e._tag === "Num" || e._tag === "Bool" || name(e)?.startsWith(":") === true;
const effectResult = (e: SExpr | undefined): SExpr | undefined => head(e) === "Effect" ? e : e?._tag === "List" && head(e) === "->" && head(e.items.at(-1)) === "Effect" ? e.items.at(-1) : undefined;

/** Whether this declaration represents an effect value rather than a thunk. */
export const serviceValues = new WeakSet<SExpr>();

export function normalizeEffectTypes(e: SExpr, schema = false, brandName?: SExpr): SExpr {
  if (e._tag === "Map") {
    return call(e, "Struct", ...e.pairs.map(([k, t]) => call(t, "field", k, normalizeEffectTypes(t, true))));
  }
  if (literal(e)) return call(e, "Literal", name(e)?.startsWith(":") ? { _tag: "Str", value: name(e)!.slice(1), loc: e.loc } : e);
  if (e._tag !== "List") return e;
  const h = head(e);
  if (h === "Literal" || h === "Enum") return e;
  if (h === "Nullable" && e.items.length === 2) {
    return call(e, "Union", normalizeEffectTypes(e.items[1]!, schema), sym(e, "Null"));
  }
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
  if (h === "->") {
    return call(
      e,
      h,
      ...args.map((a, i) => {
        if (i < args.length - 1 && a._tag === "Vector" && a.items.length === 2 && a.items[0]?._tag === "Sym") {
          return vector(a, [a.items[0]!, normalizeEffectTypes(a.items[1]!)]);
        }
        return normalizeEffectTypes(a);
      }),
    );
  }
  if (h === "match") {
    return call(
      e,
      h,
      ...args.map((a, i) => (i >= 2 && i % 2 === 0 ? normalizeEffectTypes(a, schema) : a)),
    );
  }
  if (h === "Struct" || h === ":fields") return call(e, h, ...args.map(f => {
    if (f._tag === "List" && head(f) === "field") return list(f, [...f.items.slice(0, 2), ...f.items.slice(2).map(t => normalizeEffectTypes(t, true))]);
    if (f._tag === "Vector") return vector(f, [f.items[0]!, ...f.items.slice(1).map(t => normalizeEffectTypes(t, true))]);
    return f;
  }));
  const normalizedHead = h === "List" ? "Array" : (h === "&" || h === "Intersect") ? "Intersect" : h;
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
// Only irrefutable field bindings can lower to let. Treating a literal or a
// nested test as a binding silently accepts every value of the enclosing tag.
function recordBindings(pattern: Extract<SExpr, { _tag: "Map" }>, target: SExpr): SExpr[] {
  const seen = new Set<string>();
  const bind = (v: SExpr, key?: SExpr): SExpr[] => {
    if (v._tag !== "Sym" || !/^[a-z_$]/.test(v.name) || ["nil", "true", "false"].includes(v.name)) {
      throw surfaceError("Bind a field name or _ and match nested values separately.", v, "mechanics/unsupported-pattern");
    }
    if (v.name !== "_" && seen.has(v.name)) {
      throw surfaceError(`Duplicate pattern binding ${v.name}`, v, "mechanics/unsupported-pattern");
    }
    seen.add(v.name);
    return [v, key ? call(v, "get", target, key) : target];
  };
  return pattern.pairs.flatMap(([key, value]) => {
    if (name(key) === ":keys" && value._tag === "Vector") {
      return value.items.flatMap(v => bind(v, sym(v, `:${name(v)}`)));
    }
    return bind(value, name(key) === ":as" ? undefined : key);
  });
}

function lowerConstructors(e: SExpr, constructors: ReadonlyMap<string, Constructor>): SExpr {
  if (head(e) === "quote" || head(e) === "quasiquote") return e;
  // Core normalization turns a destructuring let or parameter into a
  // single-arm match. A multi-arm match must retain its fallthrough.
  if (e._tag === "List" && head(e) === "match" && e.items.length === 4 && e.items[2]?._tag === "Map") {
    const pattern = e.items[2];
    const temp = sym(pattern, `__pattern_${pattern.loc.start}`);
    const bindings = [temp, lowerConstructors(e.items[1]!, constructors), ...recordBindings(pattern, temp)];
    return call(e, "let", vector(pattern, bindings), lowerConstructors(e.items[3]!, constructors));
  }
  if (head(e) === ":" && e._tag === "List") return list(e, [e.items[0]!, lowerConstructors(e.items[1]!, constructors), e.items[2]!]);
  const constructor = constructors.get(e._tag === "Sym" ? e.name : head(e) ?? "");
  const arity = constructor ? (constructor.payloads?.length ?? (constructor.payload ? 1 : 0)) : 0;
  if (constructor && (e._tag === "Sym" && arity === 0 || e._tag === "List")) {
    const args = e._tag === "List" ? e.items.slice(1) : [];
    const arg = args[0];
    const tagName = name(constructor.tag) ?? "_tag";
    const tag: SExpr = { _tag: "Str", value: (e._tag === "Sym" ? e.name : head(e)!).split(".").at(-1)!, loc: e.loc };
    // A record expression has the same flattened payload as a literal. Evaluate
    // it once and project only declared fields so a matched source tag cannot
    // overwrite the destination discriminator or leak unrelated fields.
    if (e._tag === "List" && constructor.payload?._tag === "Map" && arg && args.length === 1 && arg._tag !== "Map") {
      const temp = sym(e, `__payload_${e.loc.start}`);
      const payload: SExpr = {
        _tag: "Map", loc: arg.loc,
        pairs: constructor.payload.pairs.map(([key]) => [key, call(arg, "get", temp, key)] as const),
      };
      return call(e, "let", vector(e, [temp, lowerConstructors(arg, constructors)]),
        lowerConstructors(list(e, [e.items[0]!, payload]), constructors));
    }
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
    // An outer Option test and an inner constructor can share a final
    // wildcard. Keep the subject in the outer match and evaluate it once.
    // More arms require an ordered fallthrough decision tree.
    const first = e.items[2];
    if (e.items.length === 6 && name(e.items[4]) === "_" &&
        first?._tag === "List" && first.items.length === 2 && !constructors.has(head(first) ?? "") &&
        ["Some", "Option.Some"].includes(head(first) ?? "") && first.items[1]?._tag === "List" &&
        constructors.has(head(first.items[1]) ?? "")) {
      const temp = sym(first, `__nested_${first.loc.start}`);
      const inner = call(first, "match", temp, first.items[1], e.items[3]!, e.items[4]!, e.items[5]!);
      return lowerConstructors(call(e, "match", e.items[1]!, list(first, [first.items[0]!, temp]), inner,
        e.items[4]!, e.items[5]!), constructors);
    }
    const items: SExpr[] = [e.items[0]!, lowerConstructors(e.items[1]!, constructors)];
    for (let i=2;i<e.items.length;i+=2) {
      const p = e.items[i]!;
      let result = lowerConstructors(e.items[i+1]!,constructors);
      const ctor = constructors.get(p._tag === "Sym" ? p.name : head(p) ?? "");
      const ctorArity = ctor ? (ctor.payloads?.length ?? (ctor.payload ? 1 : 0)) : 0;
      if (ctor && p._tag === "List" && p.items[1]?._tag === "Map") {
        const temp = sym(p,`__pattern_${p.loc.start}`);
        const bindings = recordBindings(p.items[1], temp);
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
  const directEnv = collectDirectEffectEnv(exprs);
  const modBindings = moduleBindings(exprs);
  const normalizeBody = (e: SExpr, scope: ReadonlySet<string> = modBindings) => body(lowerConstructors(lowerMembersWithHandle(e, scope), constructors), protectedNames);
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
          const localScope = new Set([...patternBindings(params), ...setupBindings, ...helperNames]);
          const scope = new Set([...modBindings, ...localScope]);
          const normalized = wrapped.map(v => normalizeBody(v, scope));
          const lifted = liftDirectEffectBody(normalized, directEnv, localScope, { forHm: false });
          return list(m, [m.items[0]!, params, ...lifted]);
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
          const actualParams = fn ? fn.items[1]! : params;
          const localScope = new Set(patternBindings(actualParams));
          const scope = new Set([...modBindings, ...localScope]);
          const rawForms = fn ? fn.items.slice(2) : params === args[0] ? args.slice(1) : args;
          const normalized = rawForms.map(a => normalizeBody(a, scope));
          const lifted = liftDirectEffectBody(normalized, directEnv, localScope, { forHm: false });
          return call(e, "__operation", n, actualParams, ...lifted);
        }
        return args[0]._tag === "Vector" && args.length > 1 ? call(e, "define", n, call(e, "fn", args[0], ...args.slice(1).map(a => normalizeBody(a, new Set([...modBindings, ...patternBindings(args[0])]))))) : call(e, "define", n, ...args.map(a => normalizeBody(a)));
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

// ---------------------------------------------------------------------------
// Direct-style algebraic effects & unified `handle` lowering (Leap 1 & Leap 3)
// ---------------------------------------------------------------------------

interface DirectServiceMethod {
  readonly service: string;
  readonly method: string;
  readonly isValue: boolean;
  readonly paramCount: number;
}

interface DirectEffectEnv {
  readonly serviceMethods: ReadonlyMap<string, DirectServiceMethod>;
  readonly services: ReadonlyMap<string, readonly DirectServiceMethod[]>;
  readonly operations: ReadonlyMap<string, { readonly isValue: boolean }>;
}

const DIRECT_EFFECT_HEADS: ReadonlySet<string> = new Set([
  "succeed",
  "pure",
  "fail",
  "catch",
  "handle",
  "do!",
  "<-",
  "when",
  "unless",
  "scoped",
  "acquire-release",
  "ensuring",
  "add-finalizer",
  "all",
  "for-each",
  "race",
  "fork",
  "interrupt",
  "sleep",
  "timeout",
  "retry",
  "repeat",
  "map-error",
  "or-else-succeed",
  "or-die",
  "option",
  "result",
  "provide",
  "log",
  "ref-make",
  "ref-get",
  "ref-set",
  "ref-update",
  "config",
  "decode",
  "stream-run-collect",
  "stream-run-fold",
  "stream-run-for-each",
]);

type DirectCombinatorArg = "effect" | "value" | "lambda" | "effects" | "type";

const DIRECT_COMBINATOR_SPECS: ReadonlyMap<string, { readonly args: readonly DirectCombinatorArg[]; readonly rest?: DirectCombinatorArg }> = new Map([
  ["scoped", { args: ["effect"] }],
  ["acquire-release", { args: ["effect", "lambda"] }],
  ["ensuring", { args: ["effect", "effect"] }],
  ["add-finalizer", { args: ["effect"] }],
  ["all", { args: ["effects"] }],
  ["for-each", { args: ["value", "lambda"] }],
  ["race", { args: ["effect", "effect"] }],
  ["fork", { args: ["effect"] }],
  ["join", { args: ["value"] }],
  ["interrupt", { args: ["value"] }],
  ["sleep", { args: ["value"] }],
  ["timeout", { args: ["effect", "value"] }],
  ["retry", { args: ["effect"] }],
  ["repeat", { args: ["effect"] }],
  ["map-error", { args: ["effect", "value"] }],
  ["or-else-succeed", { args: ["effect", "value"] }],
  ["or-die", { args: ["effect"] }],
  ["option", { args: ["effect"] }],
  ["result", { args: ["effect"] }],
  ["provide", { args: ["effect", "value"] }],
  ["log", { args: [], rest: "value" }],
  ["ref-make", { args: ["value"] }],
  ["ref-get", { args: ["value"] }],
  ["ref-set", { args: ["value", "value"] }],
  ["ref-update", { args: ["value", "value"] }],
  ["config", { args: ["type", "value"] }],
  ["decode", { args: ["type", "value"] }],
  ["stream-run-collect", { args: ["value"] }],
  ["stream-run-fold", { args: ["value", "value", "value"] }],
  ["stream-run-for-each", { args: ["value", "lambda"] }],
]);

function collectDirectEffectEnv(exprs: readonly SExpr[]): DirectEffectEnv {
  const serviceMethods = new Map<string, DirectServiceMethod>();
  const services = new Map<string, DirectServiceMethod[]>();
  const operations = new Map<string, { readonly isValue: boolean }>();

  for (const e of exprs) {
    if (e._tag !== "List") continue;
    const h = head(e);
    if (h === "__service" && name(e.items[1])) {
      const svc = name(e.items[1])!;
      const methodsBlock = e.items.find(a => a._tag === "List" && head(a) === ":methods");
      const listForSvc: DirectServiceMethod[] = [];
      if (methodsBlock?._tag === "List") {
        for (const m of methodsBlock.items.slice(1)) {
          if (m._tag !== "List") continue;
          const mName = name(m.items[0]);
          if (!mName) continue;
          const isValue = m.items.length === 2 || serviceValues.has(m);
          const paramCount = isValue
            ? 0
            : m.items[1]?._tag === "Vector"
              ? Math.floor(m.items[1].items.length / 2)
              : 0;
          const entry: DirectServiceMethod = { service: svc, method: mName, isValue, paramCount };
          serviceMethods.set(`${svc}.${mName}`, entry);
          listForSvc.push(entry);
        }
      }
      services.set(svc, listForSvc);
    } else if (h === "service" && name(e.items[1])) {
      const svc = name(e.items[1])!;
      const listForSvc: DirectServiceMethod[] = [];
      for (const member of e.items.slice(2)) {
        if (member._tag !== "List" || head(member) !== ":" || member.items.length !== 3) continue;
        const mName = name(member.items[1]);
        const sig = member.items[2];
        if (!mName || !sig) continue;
        const isArrow = sig._tag === "List" && head(sig) === "->";
        const isValue = !isArrow;
        const paramCount = isArrow ? Math.max(0, sig.items.length - 2) : 0;
        const entry: DirectServiceMethod = { service: svc, method: mName, isValue, paramCount };
        serviceMethods.set(`${svc}.${mName}`, entry);
        listForSvc.push(entry);
      }
      services.set(svc, listForSvc);
    } else if (h === ":" && e.items.length === 3 && name(e.items[1])) {
      const opName = name(e.items[1])!;
      const sig = e.items[2];
      if (effectResult(sig)) {
        operations.set(opName, { isValue: head(sig) === "Effect" });
      }
    }
  }

  return { serviceMethods, services, operations };
}

/** `lowerMembers` extended to recognize `handle` clause parameter bindings. */
function lowerMembersWithHandle(e: SExpr, bound: ReadonlySet<string>): SExpr {
  if (e._tag === "Map") {
    const pairs = e.pairs.map(([k, v]) => [k, lowerMembersWithHandle(v, bound)] as const);
    return pairs.every(([, v], i) => v === e.pairs[i]![1]) ? e : { ...e, pairs };
  }
  if (e._tag === "Vector") {
    const items = e.items.map(v => lowerMembersWithHandle(v, bound));
    return items.every((v, i) => v === e.items[i]) ? e : { ...e, items };
  }
  if (e._tag === "List" && head(e) === ":" && e.items.length === 3) {
    return list(e, [e.items[0]!, lowerMembersWithHandle(e.items[1]!, bound), e.items[2]!]);
  }
  if (e._tag !== "List" || ["quote", "quasiquote", "type", "__sum-type", "__schema", ":"].includes(head(e) ?? "")) {
    return lowerMembers(e, bound);
  }
  if (head(e) === "handle" && e.items.length >= 2) {
    const loweredBody = lowerMembersWithHandle(e.items[1]!, bound);
    const loweredClauses = e.items.slice(2).map(clause => {
      if (clause._tag !== "List" || clause.items.length < 2) return lowerMembersWithHandle(clause, bound);
      const ch = head(clause);
      if (ch === "fail" && clause.items.length >= 4) {
        const clauseScope = new Set([...bound, ...patternBindings(clause.items[2])]);
        return list(clause, [
          clause.items[0]!,
          clause.items[1]!,
          clause.items[2]!,
          ...clause.items.slice(3).map(v => lowerMembersWithHandle(v, clauseScope)),
        ]);
      }
      if (clause.items[1]?._tag === "Vector") {
        const clauseScope = new Set([...bound, ...patternBindings(clause.items[1])]);
        return list(clause, [
          clause.items[0]!,
          clause.items[1]!,
          ...clause.items.slice(2).map(v => lowerMembersWithHandle(v, clauseScope)),
        ]);
      }
      return list(clause, [
        clause.items[0]!,
        ...clause.items.slice(1).map(v => lowerMembersWithHandle(v, bound)),
      ]);
    });
    return list(e, [e.items[0]!, loweredBody, ...loweredClauses]);
  }
  if ((head(e) === "fn" || head(e) === "lambda") && e.items[1]?._tag === "Vector") {
    const scope = new Set([...bound, ...patternBindings(e.items[1])]);
    return list(e, [...e.items.slice(0, 2), ...e.items.slice(2).map(v => lowerMembersWithHandle(v, scope))]);
  }
  if (["let", "do!"].includes(head(e) ?? "") && e.items[1]?._tag === "Vector") {
    const scope = new Set(bound);
    const bindings: SExpr[] = [];
    for (let i = 0; i < e.items[1].items.length; i += 2) {
      const p = e.items[1].items[i]!;
      const value = e.items[1].items[i + 1];
      if (!value) { bindings.push(p); break; }
      if (name(p) === ":let" && value._tag === "Vector") {
        const pure: SExpr[] = [];
        for (let j = 0; j < value.items.length; j += 2) {
          const binder = value.items[j]!;
          const rhs = value.items[j + 1];
          if (!rhs) { pure.push(binder); break; }
          pure.push(binder, lowerMembersWithHandle(rhs, scope));
          patternBindings(binder).forEach(n => scope.add(n));
        }
        bindings.push(p, vector(value, pure));
      } else {
        bindings.push(p, lowerMembersWithHandle(value, scope));
        patternBindings(p).forEach(n => scope.add(n));
      }
    }
    return list(e, [e.items[0]!, vector(e.items[1], bindings), ...e.items.slice(2).map(v => lowerMembersWithHandle(v, scope))]);
  }
  if (head(e) === "match" || head(e) === "catch") {
    return list(e, e.items.map((v, i) => i < 2 ? lowerMembersWithHandle(v, bound) : i % 2 === 0 ? v : lowerMembersWithHandle(v, new Set([...bound, ...patternBindings(e.items[i - 1])]))));
  }
  const items = e.items.map(v => lowerMembersWithHandle(v, bound));
  return lowerUpdate(e, items, bound) ?? (items.every((v, i) => v === e.items[i]) ? e : list(e, items));
}

/** Unwrap tail-resumptive `(resume expr)` -> `expr` inside a `handle` clause body. */
function unwrapResume(e: SExpr): SExpr {
  if (e._tag === "Vector") return vector(e, e.items.map(unwrapResume));
  if (e._tag === "Map") return { ...e, pairs: e.pairs.map(([k, v]) => [k, unwrapResume(v)] as const) };
  if (e._tag !== "List" || e.items.length === 0) return e;
  const h = head(e);
  if (h === "quote" || h === "quasiquote") return e;
  if (h === "resume") {
    if (e.items.length !== 2) {
      throw surfaceError("resume expects exactly one value.", e, "artifact/effect-body");
    }
    return unwrapResume(e.items[1]!);
  }
  if (h === "handle") {
    // Only unwrap `resume` in the handled expression if any, leave inner handle's own clauses to unwrap their own.
    return list(e, [e.items[0]!, unwrapResume(e.items[1]!), ...e.items.slice(2)]);
  }
  return list(e, e.items.map(unwrapResume));
}

function isDirectEffectHead(h: string, argCount: number, env: DirectEffectEnv, scope: ReadonlySet<string>): boolean {
  if (scope.has(h)) return false;
  if (env.serviceMethods.has(h)) return true;
  if (env.operations.has(h)) return true;
  if (h === "join") return argCount === 1;
  return DIRECT_EFFECT_HEADS.has(h);
}

/** True when `e` itself evaluates to an Effect (rather than a pure value with nested effects). */
function isDirectEffectExpr(e: SExpr, env: DirectEffectEnv, scope: ReadonlySet<string>): boolean {
  if (e._tag === "Sym") {
    if (scope.has(e.name)) return false;
    return env.serviceMethods.get(e.name)?.isValue === true || env.operations.get(e.name)?.isValue === true;
  }
  if (e._tag !== "List" || e.items.length === 0) return false;
  const h = head(e);
  if (!h || h === "quote" || h === "quasiquote" || h === "fn" || h === "lambda") return false;
  if (isDirectEffectHead(h, e.items.length - 1, env, scope)) return true;
  if (h === "let" && e.items[1]?._tag === "Vector" && e.items.length >= 3) {
    const inner = new Set(scope);
    for (let i = 0; i + 1 < e.items[1].items.length; i += 2) {
      if (containsEffect(e.items[1].items[i + 1]!, env, inner)) return true;
      patternBindings(e.items[1].items[i]).forEach(n => inner.add(n));
    }
    return e.items.slice(2).some(f => containsEffect(f, env, inner));
  }
  if (h === "do") return e.items.slice(1).some(f => containsEffect(f, env, scope));
  if (h === "if" && e.items.length === 4) return e.items.slice(1).some(f => containsEffect(f, env, scope));
  if (h === "cond" && e.items.length >= 3 && (e.items.length - 1) % 2 === 0) return e.items.slice(1).some(f => containsEffect(f, env, scope));
  if (h === "match" && e.items.length >= 4 && (e.items.length - 2) % 2 === 0) {
    if (containsEffect(e.items[1]!, env, scope)) return true;
    for (let i = 2; i + 1 < e.items.length; i += 2) {
      const armScope = new Set([...scope, ...patternBindings(e.items[i])]);
      if (containsEffect(e.items[i + 1]!, env, armScope)) return true;
    }
    return false;
  }
  return false;
}

/** True when `e` is effectful or contains any nested effectful subexpression. */
function containsEffect(e: SExpr, env: DirectEffectEnv, scope: ReadonlySet<string>): boolean {
  if (isDirectEffectExpr(e, env, scope)) return true;
  if (e._tag === "Vector") return e.items.some(item => containsEffect(item, env, scope));
  if (e._tag === "Map") return e.pairs.some(([, v]) => containsEffect(v, env, scope));
  if (e._tag !== "List" || e.items.length === 0) return false;
  const h = head(e);
  if (h === "quote" || h === "quasiquote" || h === "fn" || h === "lambda") return false;
  if (h === ":" && e.items.length === 3) return containsEffect(e.items[1]!, env, scope);
  return e.items.slice(1).some(item => containsEffect(item, env, scope));
}

function containsHandle(e: SExpr): boolean {
  if (e._tag === "Vector") return e.items.some(containsHandle);
  if (e._tag === "Map") return e.pairs.some(([, v]) => containsHandle(v));
  if (e._tag !== "List" || e.items.length === 0) return false;
  const h = head(e);
  if (h === "quote" || h === "quasiquote") return false;
  if (h === "handle") return true;
  return e.items.some(containsHandle);
}

interface LiftOptions {
  readonly forHm: boolean;
}

function wrapLifted(anchor: SExpr, lifted: readonly (readonly [SExpr, SExpr])[], bodyExpr: SExpr): SExpr {
  if (lifted.length === 0) return bodyExpr;
  return call(anchor, "do!", vector(anchor, lifted.flatMap(([k, v]) => [k, v])), bodyExpr);
}

function liftValue(
  expr: SExpr,
  env: DirectEffectEnv,
  scope: ReadonlySet<string>,
  lifted: (readonly [SExpr, SExpr])[],
  counter: { n: number },
  options: LiftOptions,
): SExpr {
  if (!containsEffect(expr, env, scope)) return expr;
  if (isDirectEffectExpr(expr, env, scope)) {
    const eff = liftToEffect(expr, env, scope, counter, options);
    const tmp = sym(expr, `__eff_${++counter.n}`);
    lifted.push([tmp, eff]);
    return tmp;
  }
  if (expr._tag === "Vector") {
    return vector(expr, expr.items.map(item => liftValue(item, env, scope, lifted, counter, options)));
  }
  if (expr._tag === "Map") {
    return { ...expr, pairs: expr.pairs.map(([k, v]) => [k, liftValue(v, env, scope, lifted, counter, options)] as const) };
  }
  if (expr._tag === "List" && expr.items.length > 0) {
    const h = head(expr);
    if (h === ":" && expr.items.length === 3) {
      return list(expr, [expr.items[0]!, liftValue(expr.items[1]!, env, scope, lifted, counter, options), expr.items[2]!]);
    }
    // Preserve short-circuiting for `and` / `or` when non-first operands are effectful.
    if ((h === "and" || h === "or") && expr.items.length >= 3 && expr.items.slice(2).some(a => containsEffect(a, env, scope))) {
      const desugared = desugarShortCircuit(expr, h);
      const eff = liftToEffect(desugared, env, scope, counter, options);
      const tmp = sym(expr, `__eff_${++counter.n}`);
      lifted.push([tmp, eff]);
      return tmp;
    }
    const items = expr.items.map((item, i) =>
      i === 0 && item._tag === "Sym" ? item : liftValue(item, env, scope, lifted, counter, options),
    );
    return list(expr, items);
  }
  return expr;
}

function desugarShortCircuit(expr: Extract<SExpr, { _tag: "List" }>, op: "and" | "or"): SExpr {
  const args = expr.items.slice(1);
  let acc = args[args.length - 1]!;
  for (let i = args.length - 2; i >= 0; i--) {
    const a = args[i]!;
    acc = op === "and"
      ? call(a, "if", a, acc, { _tag: "Bool", value: false, loc: a.loc })
      : call(a, "if", a, { _tag: "Bool", value: true, loc: a.loc }, acc);
  }
  return acc;
}

function liftToEffect(
  expr: SExpr,
  env: DirectEffectEnv,
  scope: ReadonlySet<string>,
  counter: { n: number },
  options: LiftOptions,
): SExpr {
  if (expr._tag === "Sym") {
    return expr;
  }
  if (expr._tag === "List" && expr.items.length > 0) {
    const h = head(expr);
    if (h === "quote" || h === "quasiquote") return expr;

    if (h === "let" && expr.items[1]?._tag === "Vector" && expr.items.length >= 3) {
      const bindingsVec = expr.items[1];
      const innerScope = new Set(scope);
      const outBindings: SExpr[] = [];
      let hasEffectBinding = false;
      for (let i = 0; i + 1 < bindingsVec.items.length; i += 2) {
        const binder = bindingsVec.items[i]!;
        const rhs = bindingsVec.items[i + 1]!;
        if (isDirectEffectExpr(rhs, env, innerScope)) {
          hasEffectBinding = true;
          outBindings.push(binder, liftToEffect(rhs, env, innerScope, counter, options));
        } else if (containsEffect(rhs, env, innerScope)) {
          hasEffectBinding = true;
          const localLifted: (readonly [SExpr, SExpr])[] = [];
          const pureRhs = liftValue(rhs, env, innerScope, localLifted, counter, options);
          for (const [t, e] of localLifted) outBindings.push(t, e);
          outBindings.push(sym(binder, ":let"), vector(binder, [binder, pureRhs]));
        } else {
          outBindings.push(sym(binder, ":let"), vector(binder, [binder, rhs]));
        }
        patternBindings(binder).forEach(n => innerScope.add(n));
      }
      const bodyForms = expr.items.slice(2);
      const hasMultiBody = bodyForms.length > 1;
      for (let i = 0; i < bodyForms.length - 1; i++) {
        const step = bodyForms[i]!;
        outBindings.push(sym(step, "_"), liftToEffect(step, env, innerScope, counter, options));
      }
      const last = bodyForms[bodyForms.length - 1]!;
      const liftedLast = liftToEffect(last, env, innerScope, counter, options);
      // Preserve plain pure `(let [x pure] pure-body)` when nothing in the let is effectful and not multi-form.
      if (!hasEffectBinding && !hasMultiBody && !isDirectEffectExpr(last, env, innerScope) && !containsEffect(last, env, innerScope)) {
        return expr;
      }
      if (outBindings.length === 0) return liftedLast;
      return call(expr, "do!", vector(expr, outBindings), liftedLast);
    }

    if (h === "do!") {
      if (expr.items[1]?._tag !== "Vector" || expr.items.length < 3) return expr;
      const bindingsVec = expr.items[1];
      const innerScope = new Set(scope);
      const outBindings: SExpr[] = [];
      for (let i = 0; i + 1 < bindingsVec.items.length; i += 2) {
        const k = bindingsVec.items[i]!;
        const v = bindingsVec.items[i + 1]!;
        if (name(k) === ":let" && v._tag === "Vector") {
          const purePairs: SExpr[] = [];
          for (let j = 0; j + 1 < v.items.length; j += 2) {
            const pk = v.items[j]!;
            const pv = v.items[j + 1]!;
            const localLifted: (readonly [SExpr, SExpr])[] = [];
            const pureVal = liftValue(pv, env, innerScope, localLifted, counter, options);
            if (localLifted.length > 0) {
              if (purePairs.length > 0) {
                outBindings.push(sym(k, ":let"), vector(v, purePairs.splice(0)));
              }
              for (const [t, e] of localLifted) outBindings.push(t, e);
            }
            purePairs.push(pk, pureVal);
            patternBindings(pk).forEach(n => innerScope.add(n));
          }
          if (purePairs.length > 0) outBindings.push(sym(k, ":let"), vector(v, purePairs));
        } else {
          const unwrapped = v._tag === "List" && head(v) === "<-" && v.items[1] ? v.items[1] : v;
          outBindings.push(k, liftToEffect(unwrapped, env, innerScope, counter, options));
          patternBindings(k).forEach(n => innerScope.add(n));
        }
      }
      const bodyForms = expr.items.slice(2);
      for (let i = 0; i < bodyForms.length - 1; i++) {
        const step = bodyForms[i]!;
        outBindings.push(sym(step, "_"), liftToEffect(step, env, innerScope, counter, options));
      }
      const liftedLast = liftToEffect(bodyForms[bodyForms.length - 1]!, env, innerScope, counter, options);
      return call(expr, "do!", vector(bindingsVec, outBindings), liftedLast);
    }

    if (h === "do") {
      const forms = expr.items.slice(1);
      if (forms.length === 0) return call(expr, "succeed", sym(expr, "nil"));
      if (forms.length === 1) return liftToEffect(forms[0]!, env, scope, counter, options);
      const outBindings: SExpr[] = [];
      for (let i = 0; i < forms.length - 1; i++) {
        const step = forms[i]!;
        const liftedStep = liftToEffect(step, env, scope, counter, options);
        const stepEff = options.forHm && !isDirectEffectExpr(liftedStep, env, scope)
          ? call(step, "succeed", liftedStep)
          : liftedStep;
        outBindings.push(sym(step, "_"), stepEff);
      }
      const liftedLast = liftToEffect(forms[forms.length - 1]!, env, scope, counter, options);
      return call(expr, "do!", vector(expr, outBindings), liftedLast);
    }

    if (h === "if") {
      if (expr.items.length !== 4) return expr;
      const liftedCond: (readonly [SExpr, SExpr])[] = [];
      const cond = liftValue(expr.items[1]!, env, scope, liftedCond, counter, options);
      const thenBranch = liftToEffect(expr.items[2]!, env, scope, counter, options);
      const elseBranch = liftToEffect(expr.items[3]!, env, scope, counter, options);
      return wrapLifted(expr, liftedCond, call(expr, "if", cond, thenBranch, elseBranch));
    }

    if (h === "when" || h === "unless") {
      if (expr.items.length < 3) return expr;
      const liftedCond: (readonly [SExpr, SExpr])[] = [];
      const cond = liftValue(expr.items[1]!, env, scope, liftedCond, counter, options);
      const bodyForms = liftDirectEffectBody(expr.items.slice(2), env, scope, options, counter);
      return wrapLifted(expr, liftedCond, call(expr, h, cond, ...bodyForms));
    }

    if (h === "cond") {
      if (expr.items.length < 3 || (expr.items.length - 1) % 2 !== 0) return expr;
      const clauses = expr.items.slice(1);
      const hasEffectfulTest = clauses.some((c, i) => i % 2 === 0 && containsEffect(c, env, scope));
      if (hasEffectfulTest) {
        // Desugar to nested `if` to preserve lazy test evaluation order.
        let acc: SExpr = call(expr, "succeed", sym(expr, "nil"));
        for (let i = clauses.length - 2; i >= 0; i -= 2) {
          const test = clauses[i]!;
          const branch = clauses[i + 1]!;
          if (name(test) === ":else" || (test._tag === "Bool" && test.value === true)) {
            acc = branch;
          } else {
            acc = call(test, "if", test, branch, acc);
          }
        }
        return liftToEffect(acc, env, scope, counter, options);
      }
      const outClauses: SExpr[] = [];
      for (let i = 0; i + 1 < clauses.length; i += 2) {
        outClauses.push(clauses[i]!, liftToEffect(clauses[i + 1]!, env, scope, counter, options));
      }
      return call(expr, "cond", ...outClauses);
    }

    if (h === "match") {
      if (expr.items.length < 4 || (expr.items.length - 2) % 2 !== 0) return expr;
      const liftedScrut: (readonly [SExpr, SExpr])[] = [];
      const scrut = liftValue(expr.items[1]!, env, scope, liftedScrut, counter, options);
      const arms: SExpr[] = [];
      for (let i = 2; i + 1 < expr.items.length; i += 2) {
        const pat = expr.items[i]!;
        const armBody = expr.items[i + 1]!;
        const armScope = new Set([...scope, ...patternBindings(pat)]);
        arms.push(pat, liftToEffect(armBody, env, armScope, counter, options));
      }
      return wrapLifted(expr, liftedScrut, call(expr, "match", scrut, ...arms));
    }

    if (h === "handle") {
      return liftHandleExpr(expr, env, scope, counter, options);
    }

    if (h === "catch" && expr.items.length >= 4) {
      const liftedBody = liftToEffect(expr.items[1]!, env, scope, counter, options);
      const clauses: SExpr[] = [];
      for (let i = 2; i + 1 < expr.items.length; i += 2) {
        const pat = expr.items[i]!;
        const handlerBody = expr.items[i + 1]!;
        const hScope = new Set([...scope, ...patternBindings(pat)]);
        clauses.push(pat, liftToEffect(handlerBody, env, hScope, counter, options));
      }
      return call(expr, "catch", liftedBody, ...clauses);
    }

    if (h === "fail" && expr.items.length === 2) {
      const errExpr = expr.items[1]!;
      const lifted: (readonly [SExpr, SExpr])[] = [];
      let pureErr: SExpr;
      if (errExpr._tag === "List" && errExpr.items.length === 2 && name(errExpr.items[0])) {
        pureErr = list(errExpr, [errExpr.items[0]!, liftValue(errExpr.items[1]!, env, scope, lifted, counter, options)]);
      } else {
        pureErr = liftValue(errExpr, env, scope, lifted, counter, options);
      }
      return wrapLifted(expr, lifted, call(expr, "fail", pureErr));
    }

    if ((h === "succeed" || h === "pure") && expr.items.length === 2) {
      const lifted: (readonly [SExpr, SExpr])[] = [];
      const pureVal = liftValue(expr.items[1]!, env, scope, lifted, counter, options);
      return wrapLifted(expr, lifted, call(expr, h, pureVal));
    }

    if (h === "<-" && expr.items.length === 2) {
      return call(expr, "<-", liftToEffect(expr.items[1]!, env, scope, counter, options));
    }

    if (h && !scope.has(h) && (env.serviceMethods.has(h) || env.operations.has(h))) {
      const lifted: (readonly [SExpr, SExpr])[] = [];
      const args = expr.items.slice(1).map(a => liftValue(a, env, scope, lifted, counter, options));
      return wrapLifted(expr, lifted, list(expr, [expr.items[0]!, ...args]));
    }

    const combSpec = h && !scope.has(h) && (h !== "join" || expr.items.length === 2)
      ? DIRECT_COMBINATOR_SPECS.get(h)
      : undefined;
    if (h && combSpec) {
      const lifted: (readonly [SExpr, SExpr])[] = [];
      const rawArgs = expr.items.slice(1);
      const outArgs: SExpr[] = [];
      let inOptions = false;
      for (let i = 0; i < rawArgs.length; i++) {
        const arg = rawArgs[i]!;
        if (i >= combSpec.args.length && name(arg)?.startsWith(":")) inOptions = true;
        if (inOptions) {
          if (name(arg)?.startsWith(":")) {
            outArgs.push(arg);
          } else {
            outArgs.push(liftValue(arg, env, scope, lifted, counter, options));
          }
          continue;
        }
        const kind = combSpec.args[i] ?? combSpec.rest ?? "value";
        switch (kind) {
          case "effect":
            outArgs.push(liftToEffect(arg, env, scope, counter, options));
            break;
          case "value":
            outArgs.push(liftValue(arg, env, scope, lifted, counter, options));
            break;
          case "type":
            outArgs.push(arg);
            break;
          case "lambda":
            if (arg._tag === "List" && head(arg) === "fn" && arg.items[1]?._tag === "Vector" && arg.items.length >= 3) {
              const fnScope = new Set([...scope, ...patternBindings(arg.items[1])]);
              const fnBody = liftDirectEffectBody(arg.items.slice(2), env, fnScope, options, counter);
              outArgs.push(list(arg, [arg.items[0]!, arg.items[1]!, ...fnBody]));
            } else {
              outArgs.push(liftValue(arg, env, scope, lifted, counter, options));
            }
            break;
          case "effects":
            if (arg._tag === "Vector") {
              outArgs.push(vector(arg, arg.items.map(it => liftToEffect(it, env, scope, counter, options))));
            } else if (arg._tag === "Map") {
              outArgs.push({ ...arg, pairs: arg.pairs.map(([k, v]) => [k, liftToEffect(v, env, scope, counter, options)] as const) });
            } else {
              outArgs.push(arg);
            }
            break;
        }
      }
      return wrapLifted(expr, lifted, list(expr, [expr.items[0]!, ...outArgs]));
    }
  }

  // Pure expression or pure expression containing nested effectful subexpressions
  const lifted: (readonly [SExpr, SExpr])[] = [];
  const pureExpr = liftValue(expr, env, scope, lifted, counter, options);
  if (lifted.length === 0) return pureExpr;
  return wrapLifted(expr, lifted, options.forHm ? pureExpr : call(expr, "succeed", pureExpr));
}

function liftHandleExpr(
  expr: Extract<SExpr, { _tag: "List" }>,
  env: DirectEffectEnv,
  scope: ReadonlySet<string>,
  counter: { n: number },
  options: LiftOptions,
): SExpr {
  if (expr.items.length < 3) {
    throw surfaceError("handle expects a body expression and at least one handler clause.", expr, "artifact/effect-body");
  }
  const liftedBody = liftToEffect(expr.items[1]!, env, scope, counter, options);

  if (!options.forHm) {
    // Keep `(handle body clauses...)` intact for Mechanics IR (`artifact.ts`), with each clause body lifted & `resume` unwrapped.
    const loweredClauses = expr.items.slice(2).map(clause => {
      if (clause._tag !== "List" || clause.items.length < 2) {
        throw surfaceError("handle clause must be (Service.method [args...] body) or (fail ErrorType [e] recovery).", clause, "artifact/effect-body");
      }
      const ch = head(clause);
      if (ch === "fail") {
        if (clause.items.length < 4) {
          throw surfaceError("handle fail clause must be (fail ErrorType [e] recovery).", clause, "artifact/effect-body");
        }
        const errName = name(clause.items[1]);
        const bindExpr = clause.items[2]!;
        if (!errName) {
          throw surfaceError("handle fail clause requires an error type name.", clause.items[1]!, "artifact/effect-body");
        }
        const clauseScope = new Set([...scope, ...patternBindings(bindExpr)]);
        const unwrapped = clause.items.slice(3).map(unwrapResume);
        const liftedRecovery = liftDirectEffectBody(unwrapped, env, clauseScope, options, counter);
        return list(clause, [clause.items[0]!, clause.items[1]!, bindExpr, ...liftedRecovery]);
      }
      if (!ch || !ch.includes(".")) {
        throw surfaceError("handle clause must be (Service.method [args...] body) or (fail ErrorType [e] recovery).", clause, "artifact/effect-body");
      }
      const hasParamsVec = clause.items[1]?._tag === "Vector";
      const paramsVec = hasParamsVec ? clause.items[1]! : vector(clause, []);
      const rawBody = hasParamsVec ? clause.items.slice(2) : clause.items.slice(1);
      if (rawBody.length === 0) {
        throw surfaceError(`handle clause for ${ch} requires a body expression.`, clause, "artifact/effect-body");
      }
      const clauseScope = new Set([...scope, ...patternBindings(paramsVec)]);
      const unwrapped = rawBody.map(unwrapResume);
      const liftedClauseBody = liftDirectEffectBody(unwrapped, env, clauseScope, options, counter);
      return list(clause, [clause.items[0]!, paramsVec, ...liftedClauseBody]);
    });
    return list(expr, [expr.items[0]!, liftedBody, ...loweredClauses]);
  }

  // For HM typechecking (`forHm: true`): desugar `handle` into `provide` + inline `__layer` + `catch`.
  const serviceGroups = new Map<string, {
    readonly anchor: SExpr;
    readonly methods: Map<string, { readonly params: readonly SExpr[]; readonly body: SExpr; readonly anchor: SExpr }>;
  }>();
  const errorClauses: { readonly errorType: SExpr; readonly binding: SExpr; readonly handler: SExpr }[] = [];

  for (const clause of expr.items.slice(2)) {
    if (clause._tag !== "List" || clause.items.length < 2) {
      throw surfaceError("handle clause must be (Service.method [args...] body) or (fail ErrorType [e] recovery).", clause, "artifact/effect-body");
    }
    const ch = head(clause);
    if (ch === "fail") {
      if (clause.items.length < 4) {
        throw surfaceError("handle fail clause must be (fail ErrorType [e] recovery).", clause, "artifact/effect-body");
      }
      const errSym = clause.items[1]!;
      const bindExpr = clause.items[2]!;
      let bindSym: SExpr;
      if (bindExpr._tag === "Vector") {
        if (bindExpr.items.length === 0) bindSym = sym(bindExpr, "_");
        else if (bindExpr.items.length === 1 && bindExpr.items[0]!._tag === "Sym") bindSym = bindExpr.items[0]!;
        else throw surfaceError("handle fail clause binding must be [e] or [].", bindExpr, "artifact/effect-body");
      } else if (bindExpr._tag === "Sym") {
        bindSym = bindExpr;
      } else {
        throw surfaceError("handle fail clause binding must be [e] or [].", bindExpr, "artifact/effect-body");
      }
      const clauseScope = new Set([...scope, ...patternBindings(bindSym)]);
      const unwrapped = clause.items.slice(3).map(unwrapResume);
      const liftedRecovery = liftDirectEffectBody(unwrapped, env, clauseScope, options, counter);
      const recoveryExpr = ensureEffectForHm(liftedRecovery, clause, env, clauseScope);
      errorClauses.push({ errorType: errSym, binding: bindSym, handler: recoveryExpr });
      continue;
    }

    if (!ch || !ch.includes(".")) {
      throw surfaceError("handle clause must be (Service.method [args...] body) or (fail ErrorType [e] recovery).", clause, "artifact/effect-body");
    }
    const dot = ch.indexOf(".");
    const svcName = ch.slice(0, dot);
    const methodName = ch.slice(dot + 1);
    const hasParamsVec = clause.items[1]?._tag === "Vector";
    const params = hasParamsVec ? (clause.items[1] as Extract<SExpr, { _tag: "Vector" }>).items : [];
    const rawBody = hasParamsVec ? clause.items.slice(2) : clause.items.slice(1);
    if (rawBody.length === 0) {
      throw surfaceError(`handle clause for ${ch} requires a body expression.`, clause, "artifact/effect-body");
    }
    const clauseScope = new Set([...scope, ...params.flatMap(patternBindings)]);
    const unwrapped = rawBody.map(unwrapResume);
    const liftedClauseBody = liftDirectEffectBody(unwrapped, env, clauseScope, options, counter);
    const methodBody = ensureEffectForHm(liftedClauseBody, clause, env, clauseScope);

    let group = serviceGroups.get(svcName);
    if (!group) {
      group = { anchor: clause, methods: new Map() };
      serviceGroups.set(svcName, group);
    }
    group.methods.set(methodName, { params, body: methodBody, anchor: clause });
  }

  let current = ensureEffectForHm([liftedBody], expr.items[1]!, env, scope);

  for (const [svcName, group] of serviceGroups) {
    const methodForms: SExpr[] = [];
    for (const [mName, entry] of group.methods) {
      const declared = env.serviceMethods.get(`${svcName}.${mName}`);
      if (declared?.isValue) {
        methodForms.push(list(entry.anchor, [sym(entry.anchor, mName), entry.body]));
      } else {
        methodForms.push(list(entry.anchor, [sym(entry.anchor, mName), vector(entry.anchor, entry.params), entry.body]));
      }
    }
    // Stub any unimplemented methods of `svcName` with a polymorphic HM-only placeholder.
    // `checked.ts` enforces that no unhandled method of a partially-mocked service is required.
    for (const declared of env.services.get(svcName) ?? []) {
      if (group.methods.has(declared.method)) continue;
      const a = group.anchor;
      const stub = call(a, "succeed", call(a, "__unusedServiceMethod"));
      if (declared.isValue) {
        methodForms.push(list(a, [sym(a, declared.method), stub]));
      } else {
        const stubParams = Array.from({ length: declared.paramCount }, (_, idx) => sym(a, `__p${idx}`));
        methodForms.push(list(a, [sym(a, declared.method), vector(a, stubParams), stub]));
      }
    }
    const layerName = sym(group.anchor, `__handle_${svcName}_${++counter.n}`);
    const inlineLayer = call(
      group.anchor,
      "__layer",
      layerName,
      call(group.anchor, ":provides", sym(group.anchor, svcName)),
      call(group.anchor, ":methods", ...methodForms),
    );
    current = call(expr, "provide", current, inlineLayer);
  }

  if (errorClauses.length > 0) {
    const catchArgs: SExpr[] = [];
    for (const ec of errorClauses) {
      catchArgs.push(list(ec.errorType, [ec.errorType, ec.binding]), ec.handler);
    }
    current = call(expr, "catch", current, ...catchArgs);
  }

  return current;
}

function isPreservedEffectFormForHm(e: SExpr): boolean {
  if (e._tag === "Sym" && e.name.startsWith("?")) return true;
  if (e._tag === "List" && head(e) === "if" && e.items.length !== 4) return true;
  return false;
}

function ensureEffectForHm(
  forms: readonly SExpr[],
  anchor: SExpr,
  env: DirectEffectEnv,
  scope: ReadonlySet<string>,
): SExpr {
  const single = forms.length === 1
    ? forms[0]!
    : call(anchor, "do!", vector(anchor, forms.slice(0, -1).flatMap(f => [sym(f, "_"), f])), forms[forms.length - 1] ?? call(anchor, "succeed", sym(anchor, "nil")));
  if (isDirectEffectExpr(single, env, scope) || isPreservedEffectFormForHm(single)) return single;
  return call(anchor, "do!", vector(anchor, []), single);
}

function liftDirectEffectBody(
  bodyForms: readonly SExpr[],
  env: DirectEffectEnv,
  scope: ReadonlySet<string>,
  options: LiftOptions,
  counter: { n: number } = { n: 0 },
): readonly SExpr[] {
  if (bodyForms.length === 0) return bodyForms;
  if (bodyForms.length === 1) {
    return [liftToEffect(bodyForms[0]!, env, scope, counter, options)];
  }
  const outBindings: SExpr[] = [];
  for (let i = 0; i < bodyForms.length - 1; i++) {
    const step = bodyForms[i]!;
    const liftedStep = liftToEffect(step, env, scope, counter, options);
    const stepEff = options.forHm && !isDirectEffectExpr(liftedStep, env, scope)
      ? call(step, "succeed", liftedStep)
      : liftedStep;
    outBindings.push(sym(step, "_"), stepEff);
  }
  const liftedLast = liftToEffect(bodyForms[bodyForms.length - 1]!, env, scope, counter, options);
  return [call(bodyForms[0]!, "do!", vector(bodyForms[0]!, outBindings), liftedLast)];
}

/**
 * Desugars direct-style Effect bodies and unified `handle` forms into explicit
 * `do!` / `provide`+`__layer` / `catch` SExprs for the HM checker (`checkEffectForms`),
 * preserving author locations and leaving traditional `do!`/`succeed`/`catch`
 * programs untouched.
 */
export function desugarDirectEffectsForHm(authored: readonly SExpr[]): readonly SExpr[] {
  let expanded: readonly SExpr[];
  try {
    expanded = expandEffectDeclarations(authored);
  } catch {
    return authored;
  }
  const env = collectDirectEffectEnv(expanded);
  const signatures = new Map<string, SExpr>();
  for (const e of expanded) {
    if (e._tag === "List" && head(e) === ":" && e.items.length === 3 && name(e.items[1])) {
      signatures.set(name(e.items[1])!, e.items[2]!);
    }
  }

  let changed = false;
  const counter = { n: 0 };

  const desugarBody = (forms: readonly SExpr[], localScope: ReadonlySet<string>, anchor: SExpr): readonly SExpr[] => {
    if (forms.length === 1 && isPreservedEffectFormForHm(forms[0]!)) return forms;
    const needsLift =
      forms.length > 1 ||
      forms.some(f => containsHandle(f)) ||
      forms.some(f => {
        if (f._tag === "List" && (head(f) === "let" || head(f) === "do")) return containsEffect(f, env, localScope);
        if (!isDirectEffectExpr(f, env, localScope)) return true;
        return containsNestedDirectStyle(f, env, localScope);
      });
    if (!needsLift) return forms;
    changed = true;
    const lifted = liftDirectEffectBody(forms, env, localScope, { forHm: true }, counter);
    return [ensureEffectForHm(lifted, anchor, env, localScope)];
  };

  const result = expanded.map(e => {
    if (e._tag !== "List") return e;
    const h = head(e);
    if (h === "define" && e.items.length >= 3) {
      const target = e.items[1]!;
      const opName = target._tag === "Sym" ? target.name : target._tag === "List" ? name(target.items[0]) : undefined;
      if (!opName || !effectResult(signatures.get(opName))) return e;

      if (target._tag === "List") {
        const localScope = new Set(target.items.slice(1).flatMap(patternBindings));
        const bodyForms = desugarBody(e.items.slice(2), localScope, e);
        return list(e, [e.items[0]!, target, ...bodyForms]);
      }
      const firstArg = e.items[2]!;
      if (firstArg._tag === "Vector" && e.items.length >= 4) {
        const localScope = new Set(patternBindings(firstArg));
        const bodyForms = desugarBody(e.items.slice(3), localScope, e);
        return list(e, [e.items[0]!, target, firstArg, ...bodyForms]);
      }
      if (firstArg._tag === "List" && head(firstArg) === "fn" && firstArg.items[1]?._tag === "Vector" && firstArg.items.length >= 3) {
        const localScope = new Set(patternBindings(firstArg.items[1]));
        const bodyForms = desugarBody(firstArg.items.slice(2), localScope, firstArg);
        return list(e, [e.items[0]!, target, list(firstArg, [firstArg.items[0]!, firstArg.items[1]!, ...bodyForms])]);
      }
      const bodyForms = desugarBody(e.items.slice(2), new Set(), e);
      return list(e, [e.items[0]!, target, ...bodyForms]);
    }
    if (h === "__layer" && e.items.length >= 3) {
      const sections = e.items.slice(2);
      const hasMethods = sections.some(s => s._tag === "List" && head(s) === ":methods");
      if (!hasMethods) return e;
      const providesSection = sections.find(s => s._tag === "List" && head(s) === ":provides");
      const providesSvc = providesSection?._tag === "List" ? name(providesSection.items[1]) : undefined;
      const declaredSvcMethods = providesSvc
        ? new Set((env.services.get(providesSvc) ?? []).map(m => m.method))
        : undefined;
      const setupBindings = sections.flatMap(s =>
        s._tag === "List" && head(s) === ":setup" && s.items[1]?._tag === "Vector"
          ? s.items[1].items.filter((_, i) => i % 2 === 0).flatMap(patternBindings)
          : [],
      );
      const newSections = sections.map(section => {
        if (section._tag !== "List" || head(section) !== ":methods") return section;
        const methods = section.items.slice(1).map(m => {
          if (m._tag !== "List" || m.items.length < 2) return m;
          const mName = name(m.items[0]);
          // Skip local pure helper definitions inside a layer; only desugar declared service methods.
          if (declaredSvcMethods && mName && !declaredSvcMethods.has(mName)) return m;
          const hasParams = m.items[1]?._tag === "Vector";
          const params = hasParams ? m.items[1]! : undefined;
          const rawForms = hasParams ? m.items.slice(2) : m.items.slice(1);
          const localScope = new Set([...setupBindings, ...(params ? patternBindings(params) : [])]);
          const bodyForms = desugarBody(rawForms, localScope, m);
          return hasParams
            ? list(m, [m.items[0]!, params!, ...bodyForms])
            : list(m, [m.items[0]!, ...bodyForms]);
        });
        return list(section, [section.items[0]!, ...methods]);
      });
      return list(e, [e.items[0]!, e.items[1]!, ...newSections]);
    }
    return e;
  });

  return changed ? result : authored;
}

/** True when an effect expression contains nested direct-style calls in value position, `let` with effects, or `handle`. */
function containsNestedDirectStyle(e: SExpr, env: DirectEffectEnv, scope: ReadonlySet<string>): boolean {
  if (e._tag !== "List" || e.items.length === 0) return false;
  const h = head(e);
  if (!h || h === "quote" || h === "quasiquote" || h === "fn" || h === "lambda") return false;
  if (h === "handle") return true;
  if (h === "let" && e.items[1]?._tag === "Vector") {
    const inner = new Set(scope);
    for (let i = 0; i + 1 < e.items[1].items.length; i += 2) {
      if (containsEffect(e.items[1].items[i + 1]!, env, inner)) return true;
      patternBindings(e.items[1].items[i]).forEach(n => inner.add(n));
    }
    if (e.items.length > 3) return true;
    return e.items.slice(2).some(f => containsNestedDirectStyle(f, env, inner));
  }
  if (h === "do" && e.items.length > 2) return true;
  if (h === "do!" && e.items[1]?._tag === "Vector") {
    const inner = new Set(scope);
    for (let i = 0; i + 1 < e.items[1].items.length; i += 2) {
      const k = e.items[1].items[i]!;
      const v = e.items[1].items[i + 1]!;
      if (name(k) === ":let" && v._tag === "Vector") {
        for (let j = 0; j + 1 < v.items.length; j += 2) {
          if (containsEffect(v.items[j + 1]!, env, inner)) return true;
          patternBindings(v.items[j]).forEach(n => inner.add(n));
        }
      } else {
        const unwrapped = v._tag === "List" && head(v) === "<-" && v.items[1] ? v.items[1] : v;
        if (containsNestedDirectStyle(unwrapped, env, inner)) return true;
        patternBindings(k).forEach(n => inner.add(n));
      }
    }
    return e.items.slice(2).some(f => containsNestedDirectStyle(f, env, inner));
  }
  if (h === "if" && e.items.length === 4) {
    return containsEffect(e.items[1]!, env, scope)
      || containsNestedDirectStyle(e.items[2]!, env, scope)
      || containsNestedDirectStyle(e.items[3]!, env, scope);
  }
  if ((h === "when" || h === "unless") && e.items.length >= 3) {
    return containsEffect(e.items[1]!, env, scope)
      || e.items.slice(2).some(f => containsNestedDirectStyle(f, env, scope));
  }
  if (h === "cond") {
    return e.items.slice(1).some((item, i) =>
      i % 2 === 0 ? containsEffect(item, env, scope) : containsNestedDirectStyle(item, env, scope),
    );
  }
  if (h === "match" && e.items.length >= 4) {
    if (containsEffect(e.items[1]!, env, scope)) return true;
    for (let i = 2; i + 1 < e.items.length; i += 2) {
      const armScope = new Set([...scope, ...patternBindings(e.items[i])]);
      if (containsNestedDirectStyle(e.items[i + 1]!, env, armScope)) return true;
    }
    return false;
  }
  if (h === "catch" && e.items.length >= 4) {
    if (containsNestedDirectStyle(e.items[1]!, env, scope)) return true;
    for (let i = 2; i + 1 < e.items.length; i += 2) {
      const hScope = new Set([...scope, ...patternBindings(e.items[i])]);
      if (containsNestedDirectStyle(e.items[i + 1]!, env, hScope)) return true;
    }
    return false;
  }
  if (h === "succeed" || h === "pure") {
    return e.items.slice(1).some(a => containsEffect(a, env, scope));
  }
  if (h === "fail" && e.items.length === 2) {
    const err = e.items[1]!;
    if (err._tag === "List" && err.items.length === 2 && name(err.items[0])) {
      return containsEffect(err.items[1]!, env, scope);
    }
    return containsEffect(err, env, scope);
  }
  if (!scope.has(h) && (env.serviceMethods.has(h) || env.operations.has(h))) {
    return e.items.slice(1).some(a => containsEffect(a, env, scope));
  }
  const combSpec = !scope.has(h) && (h !== "join" || e.items.length === 2) ? DIRECT_COMBINATOR_SPECS.get(h) : undefined;
  if (combSpec) {
    const rawArgs = e.items.slice(1);
    for (let i = 0; i < rawArgs.length; i++) {
      const arg = rawArgs[i]!;
      if (i >= combSpec.args.length && name(arg)?.startsWith(":")) break;
      const kind = combSpec.args[i] ?? combSpec.rest ?? "value";
      if (kind === "value" && containsEffect(arg, env, scope)) return true;
      if (kind === "effect" && (!isDirectEffectExpr(arg, env, scope) || containsNestedDirectStyle(arg, env, scope))) return true;
      if (kind === "lambda" && arg._tag === "List" && head(arg) === "fn" && arg.items[1]?._tag === "Vector") {
        const fnScope = new Set([...scope, ...patternBindings(arg.items[1])]);
        if (arg.items.slice(2).some(f => !isDirectEffectExpr(f, env, fnScope) || containsNestedDirectStyle(f, env, fnScope))) return true;
      }
      if (kind === "effects") {
        if (arg._tag === "Vector" && arg.items.some(it => containsNestedDirectStyle(it, env, scope))) return true;
        if (arg._tag === "Map" && arg.pairs.some(([, v]) => containsNestedDirectStyle(v, env, scope))) return true;
      }
    }
    return false;
  }
  return false;
}
