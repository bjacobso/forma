import type { SExpr } from "../reader/types.js";
import { head, name } from "./effect.js";
import { splitTypeMetadata } from "./domain.js";

const legacy = new Map(Object.entries({Str:"String",Nil:"Unit",Boolean:"Bool",Array:"List",Vector:"List",Uint8Array:"Bytes",string:"String",integer:"Int",number:"Float",boolean:"Bool"}));
export const schemaMetadata = new Set([":doc", ":description", ":pattern", ":title", ":identifier", ":min-length", ":max-length", ":min", ":max", ":gt", ":lt", ":finite", ":unique"]);
const fieldMetadata = new Set([":indexed", ":doc", ":description", ":title", ":default"]);
/** Value refinements that constrain String, Int, Float, and List values. */
export const refinementMetadata = new Set([":pattern", ":min-length", ":max-length", ":min", ":max", ":gt", ":lt", ":finite", ":unique"]);
/** A form's Type hole accepts field metadata and value refinements. */
export const typeHoleMetadata = new Set([...fieldMetadata, ...refinementMetadata]);

/**
 * Refinements written on a type that cannot carry them, such as (String :min 1).
 * `lookup` returns an alias's definition; a base it cannot resolve is not checked.
 * The rules and messages match the mechanics schema check.
 */
export function refinementTargetErrors(expression: SExpr, lookup: (name: string) => SExpr | undefined): readonly { message: string; expression: SExpr }[] {
  const base = (type: SExpr, seen: ReadonlySet<string>): SExpr | undefined => {
    type = splitTypeMetadata(type).type;
    if (head(type) === "Brand" && type._tag === "List" && type.items[1]) return base(type.items[1], seen);
    const n = type._tag === "Sym" ? type.name : undefined;
    if (!n || primitiveTypeNames.includes(n)) return type;
    const definition = seen.has(n) ? undefined : lookup(n);
    return definition && head(definition) !== "__type-function" ? base(definition, new Set([...seen, n])) : undefined;
  };
  const errors: { message: string; expression: SExpr }[] = [];
  const visit = (node: SExpr): void => {
    let split: ReturnType<typeof splitTypeMetadata>;
    try { split = splitTypeMetadata(node); } catch { return; }
    const keys = split.metadata.map(([key]) => [name(key)!, key] as const).filter(([key]) => refinementMetadata.has(key));
    const refined = keys.length ? base(split.type, new Set()) : undefined;
    if (refined) {
      const n = refined._tag === "Sym" ? refined.name : undefined;
      const text = n === "String", number = n === "Int" || n === "Float", array = head(refined) === "List";
      for (const [key, at] of keys) {
        const message = key === ":pattern" && !text ? ":pattern applies to String."
          : (key === ":min-length" || key === ":max-length") && !(text || array) ? `${key} applies to String and List.`
          : key === ":finite" && n !== "Float" ? ":finite applies to Float."
          : key === ":unique" && !array ? ":unique applies to List."
          : (key === ":min" || key === ":max" || key === ":gt" || key === ":lt") && !number ? `${key} applies to Int and Float.`
          : undefined;
        if (message) errors.push({ message, expression: at });
      }
    }
    const type = split.type;
    const children = type._tag === "Map" ? type.pairs.map(([, value]) => value) : type._tag === "List" ? type.items.slice(1) : [];
    children.forEach(visit);
  };
  visit(expression);
  return errors;
}

/** Retire numeric aliases in contexts whose other legacy names are still accepted. */
export function retiredNumericTypeErrors(expression: SExpr): readonly string[] {
  return typeSyntaxErrors(expression).filter(message => /^(Number|Num) is no longer supported\./.test(message));
}

/** Find the authored field (or unknown tail) that could overwrite a tag. */
export function taggedPayloadProblem(expression: SExpr): { expression: SExpr; message: string } | undefined {
  if (head(expression) === "Tagged" && expression._tag === "List") {
    const args = expression.items.slice(1);
    const custom = name(args[0]) === ":tag";
    const discriminator = `:${(custom ? name(args[1]) ?? "_tag" : "_tag").replace(/^:/, "")}`;
    for (const arm of custom ? args.slice(2) : args) {
      if (arm._tag !== "List") continue;
      const returnsIdx = arm.items.findIndex((item, i) => i > 0 && name(item) === ":returns");
      const payloads = returnsIdx !== -1 ? arm.items.slice(1, returnsIdx) : arm.items.slice(1);
      const payload = payloads.length === 1 ? payloads[0] : undefined;
      if (payload?._tag !== "Map") continue;
      for (const [key] of payload.pairs) {
        if (name(key) === discriminator) return { expression: key, message: `Tagged record payload must be disjoint from discriminator ${discriminator}` };
        if (name(key) === "&") return { expression: key, message: "Tagged record payload requires a closed record; open-row disjointness is not supported" };
      }
    }
  }
  const children = expression._tag === "Map" ? expression.pairs.map(([,value]) => value)
    : expression._tag === "List" || expression._tag === "Vector" ? expression.items : [];
  for (const child of children) {
    const problem = taggedPayloadProblem(child);
    if (problem) return problem;
  }
}

function validPattern(pattern: string): boolean {
  try { new RegExp(pattern, "u"); return true; } catch { return false; }
}

function canonicalMatchPattern(expr: SExpr): string | undefined {
  if (expr._tag === "Sym") {
    if (expr.name === "_") return "_";
    if (expr.name.startsWith(":")) return expr.name.slice(1);
    return undefined;
  }
  if (expr._tag === "Str") return expr.value;
  if (expr._tag === "Bool") return String(expr.value);
  if (expr._tag === "Num") return String(expr.value);
  return undefined;
}

function finiteDomainLiterals(expr: SExpr): readonly { readonly display: string; readonly key: string }[] | undefined {
  let type: SExpr;
  try { type = splitTypeMetadata(expr).type; } catch { return undefined; }
  if (type._tag === "Sym" && type.name === "Bool") {
    return [{ display: "true", key: "true" }, { display: "false", key: "false" }];
  }
  const single = canonicalMatchPattern(type);
  if (single && single !== "_") {
    const display = type._tag === "Sym" ? type.name : type._tag === "Str" ? JSON.stringify(type.value) : String((type as { value: unknown }).value);
    return [{ display, key: single }];
  }
  if (type._tag === "List" && head(type) === "Union" && type.items.length > 1) {
    const out: { readonly display: string; readonly key: string }[] = [];
    for (const item of type.items.slice(1)) {
      const k = canonicalMatchPattern(item);
      if (!k || k === "_") return undefined;
      const display = item._tag === "Sym" ? item.name : item._tag === "Str" ? JSON.stringify(item.value) : String((item as { value: unknown }).value);
      out.push({ display, key: k });
    }
    return out;
  }
  return undefined;
}

/** Syntax holes keep types as syntax; checking them must not evaluate authored code. */
export function typeSyntaxErrors(
  expression: SExpr,
  allowedMetadata: ReadonlySet<string> = fieldMetadata,
  dependentParams: ReadonlyMap<string, SExpr> = new Map(),
  field = false,
): readonly string[] {
  const errors: string[] = [];
  let type: SExpr;
  try {
    const split = splitTypeMetadata(expression);
    type = split.type;
    for (const [key, value] of split.metadata) {
      const n = name(key)!;
      if (!allowedMetadata.has(n)) errors.push(`Unknown type metadata ${n}`);
      else if (n === ":indexed" && value._tag !== "Bool") errors.push(":indexed metadata expects Bool");
      else if ([":doc",":description",":pattern",":title",":identifier"].includes(n) && value._tag !== "Str") errors.push(`${n} metadata expects String`);
      else if (n === ":pattern" && value._tag === "Str" && !validPattern(value.value)) errors.push(`:pattern metadata is not a valid regular expression (RegExp "u" flag)`);
      else if ([":min-length",":max-length"].includes(n) && !(value._tag === "Num" && value.numericKind !== "float" && Number.isSafeInteger(value.value) && value.value >= 0)) errors.push(`${n} metadata expects a non-negative Int`);
      else if ([":min",":max",":gt",":lt"].includes(n) && value._tag !== "Num") errors.push(`${n} metadata expects a number`);
      else if (n === ":finite" && !(value._tag === "Bool" && value.value)) errors.push(":finite metadata expects true");
      else if (n === ":unique" && !(value._tag === "Bool" && value.value)) errors.push(":unique metadata expects true");
    }
  } catch (error) { return [error instanceof Error ? error.message : String(error)]; }
  const n = name(type);
  if (n === "Number" || n === "Num") errors.push(`${n} is no longer supported. Use Int or Float.`);
  if (n && legacy.has(n)) errors.push(`Use ${legacy.get(n)} instead of ${n}`);
  if (type._tag === "Map") {
    const seen = new Set<string>();
    for (const [key, value] of type.pairs) {
      const label = name(key);
      if (label === "&") {
        if (value._tag !== "Sym" || !/^[a-z]/.test(value.name)) errors.push("An open row requires a lowercase type variable");
      } else {
        if (!label?.startsWith(":")) errors.push("Record type fields require keyword keys");
        if (seen.has(label ?? "")) errors.push(`Duplicate record field ${label}`);
        seen.add(label ?? "");
        errors.push(...typeSyntaxErrors(value, allowedMetadata, dependentParams, true));
      }
    }
  } else if (type._tag === "List") {
    const h = head(type), args = type.items.slice(1);
    if (h === "Number" || h === "Num") errors.push(`${h} is no longer supported. Use Int or Float.`);
    if (h && legacy.has(h)) errors.push(`Use ${legacy.get(h)} instead of ${h}`);
    if (!h || h.startsWith(":")) errors.push("Type application requires a type constructor");
    if (h === "Optional" && !field) errors.push("Optional is only valid on record fields and form arguments");
    if (["List", "Option", "Optional", "Nullable", "Id"].includes(h ?? "") && args.length !== 1) errors.push(`${h} expects one type argument`);
    if (["Map", "Result"].includes(h ?? "") && args.length !== 2) errors.push(`${h} expects two type arguments`);
    if (h === "Brand") errors.push("Brand is only allowed as a type declaration body");
    if (h === "Opaque" && args.length !== 0) errors.push("Opaque expects no type arguments");
    if (h === "Union" && !args.length) errors.push("Union requires at least one member");
    if ((h === "&" || h === "Intersect") && args.length < 2) errors.push(`${h} requires at least two members`);
    if (h === "->") {
      if (args.length < 1) {
        errors.push("Function types require a return type");
      } else {
        const nextDepParams = new Map(dependentParams);
        const localNames = new Set<string>();
        for (const param of args.slice(0, -1)) {
          if (param._tag === "Vector") {
            const binder = param.items[0];
            const binderType = param.items[1];
            if (
              param.items.length !== 2 ||
              binder?._tag !== "Sym" ||
              binder.name.startsWith(":") ||
              !/^[a-z]/.test(binder.name) ||
              !binderType
            ) {
              errors.push("Dependent parameter binder must be [name Type] with a lowercase parameter name");
            } else {
              if (localNames.has(binder.name)) errors.push(`Duplicate dependent parameter ${binder.name}`);
              localNames.add(binder.name);
              nextDepParams.set(binder.name, binderType);
              errors.push(...typeSyntaxErrors(binderType, allowedMetadata, dependentParams));
            }
          } else {
            errors.push(...typeSyntaxErrors(param, allowedMetadata, dependentParams));
          }
        }
        errors.push(...typeSyntaxErrors(args[args.length - 1]!, allowedMetadata, nextDepParams));
      }
    } else if (h === "match") {
      if (args.length < 3 || (args.length - 1) % 2 !== 0) {
        errors.push("Type-level match expects (match var pat1 Type1 ...)");
      } else {
        const varExpr = args[0]!;
        let paramType: SExpr | undefined;
        if (varExpr._tag !== "Sym" || varExpr.name.startsWith(":") || !/^[a-z]/.test(varExpr.name)) {
          errors.push("Type-level match scrutinee must be a lowercase dependent parameter name");
        } else if (!dependentParams.has(varExpr.name)) {
          errors.push(`Type-level match references unknown dependent parameter ${varExpr.name}`);
        } else {
          paramType = dependentParams.get(varExpr.name);
        }
        let hasWildcard = false;
        const covered = new Set<string>();
        for (let i = 1; i < args.length; i += 2) {
          const pat = args[i]!;
          const armType = args[i + 1]!;
          const key = canonicalMatchPattern(pat);
          if (key === undefined) {
            errors.push("Type-level match pattern must be a literal or _");
          } else if (key === "_") {
            hasWildcard = true;
          } else {
            covered.add(key);
          }
          errors.push(...typeSyntaxErrors(armType, allowedMetadata, dependentParams));
        }
        if (paramType && !hasWildcard) {
          const domain = finiteDomainLiterals(paramType);
          if (domain) {
            const missing = domain.filter((item) => !covered.has(item.key)).map((item) => item.display);
            if (missing.length > 0 && varExpr._tag === "Sym") {
              errors.push(`Non-exhaustive type-level match on ${varExpr.name}: missing ${missing.join(", ")}`);
            }
          }
        }
      }
    } else if (["Effect","Stream","Fiber","Layer"].includes(h ?? "")) {
      if (args.length < 1 || args.length > 3) errors.push("Effect expects a success type and optional error and requirement sets");
      if (h !== "Layer" && args[0]) errors.push(...typeSyntaxErrors(args[0], allowedMetadata, dependentParams));
      for (const set of args.slice(h === "Layer" ? 0 : 1)) if (set._tag !== "Vector" || set.items.some(e => e._tag !== "Sym" || e.name.startsWith(":"))) errors.push("Effect sets require vectors of type symbols");
    } else if (h === "Pick" || h === "Omit" || h === "Merge") {
      // The type parser retains key spans when validating arity and syntax.
      for (const arg of args.slice(0, h === "Merge" ? 2 : 1)) errors.push(...typeSyntaxErrors(arg, allowedMetadata, dependentParams));
    } else if (h === "Variant") {
      const seen = new Set<string>();
      for (let i = 0; i < args.length; i++) {
        const arm = args[i]!;
        if (arm._tag === "Sym" && (arm.name === "&" || arm.name === ":*")) {
          const tail = args[i + 1];
          if (!tail || tail._tag !== "Sym" || !/^[a-z]/.test(tail.name)) {
            errors.push("An open Variant row requires a lowercase row variable after &");
          } else if (i + 2 !== args.length) {
            errors.push("Variant row variable tail (& r) must appear at the end");
          }
          break;
        }
        const rawTag = arm._tag === "List" ? name(arm.items[0]) : name(arm);
        const tag = rawTag?.startsWith(":") ? rawTag.slice(1) : rawTag;
        if (!rawTag || !(rawTag.startsWith(":") ? rawTag.length > 1 : /^[A-Z]/.test(rawTag))) {
          errors.push("Variant cases require capitalized names or keywords");
        } else {
          if (seen.has(tag!)) errors.push(`Duplicate variant case ${tag}`);
          seen.add(tag!);
        }
        if (arm._tag === "List") {
          if (arm.items.length !== 2) errors.push("Variant cases with payload expect (CaseName PayloadType)");
          if (arm.items[1]) errors.push(...typeSyntaxErrors(arm.items[1], allowedMetadata, dependentParams));
        }
      }
    } else if (h === "Tagged") {
      const arms = name(args[0]) === ":tag" ? args.slice(2) : args;
      const discriminator = `:${(name(args[0]) === ":tag" ? name(args[1]) ?? "_tag" : "_tag").replace(/^:/, "")}`;
      for (const arm of arms) {
        const ctor = arm._tag === "List" ? name(arm.items[0]) : name(arm);
        if (!ctor || !/^[A-Z]/.test(ctor)) errors.push("Tagged constructors require capitalized names");
        if (arm._tag === "List") {
          const returnsIdx = arm.items.findIndex((item, i) => i > 0 && name(item) === ":returns");
          if (returnsIdx !== -1) {
            if (returnsIdx !== arm.items.length - 2) {
              errors.push("Tagged GADT constructors expect :returns ReturnType at the end");
            } else {
              const payloads = arm.items.slice(1, returnsIdx);
              const retType = arm.items[returnsIdx + 1]!;
              for (const payload of payloads) errors.push(...typeSyntaxErrors(payload, allowedMetadata, dependentParams));
              errors.push(...typeSyntaxErrors(retType, allowedMetadata, dependentParams));
              if (payloads.length === 1 && payloads[0]?._tag === "Map") {
                if (payloads[0].pairs.some(([key]) => name(key) === discriminator)) errors.push(`Tagged record payload must be disjoint from discriminator ${discriminator}`);
                if (payloads[0].pairs.some(([key]) => name(key) === "&")) errors.push("Tagged record payload requires a closed record; open-row disjointness is not supported");
              }
            }
          } else {
            if (arm.items.length !== 2) errors.push("Tagged constructors accept one payload type");
            const payload = arm.items[1];
            if (payload) errors.push(...typeSyntaxErrors(payload, allowedMetadata, dependentParams));
            if (payload?._tag === "Map") {
              if (payload.pairs.some(([key]) => name(key) === discriminator)) errors.push(`Tagged record payload must be disjoint from discriminator ${discriminator}`);
              if (payload.pairs.some(([key]) => name(key) === "&")) errors.push("Tagged record payload requires a closed record; open-row disjointness is not supported");
            }
          }
        }
      }
    } else for (const arg of args) errors.push(...typeSyntaxErrors(arg, allowedMetadata, dependentParams));
  } else if (!["Sym", "Str", "Num", "Bool"].includes(type._tag)) errors.push("Expected type syntax");
  return errors;
}

export const primitiveTypeNames = ["String", "Int", "Float", "Bool", "Unit", "Null", "Json", "Any", "Unknown", "Never", "Symbol", "Keyword", "Type", "Syntax", "RuntimeExpr", "File", "Bytes", "DateTime", "Duration", "List", "Option", "Optional", "Nullable", "Map", "Record", "Union", "Intersect", "&", "Tagged", "Variant", "Id", "Brand", "Opaque", "Result", "->", "Effect", "Stream", "Layer", "Fiber", "Ref", "RefCell", "Scope", "OntologyRuntime"];

/** Resolve names while retaining the exact offending syntax, not message fragments. */
export function unknownTypeReferences(expression: SExpr, isKnown: (name: string) => boolean): readonly Extract<SExpr, { _tag: "Sym" }>[] {
  const primitives = new Set(primitiveTypeNames);
  const visit = (expr: SExpr): readonly Extract<SExpr, { _tag: "Sym" }>[] => {
    const type = splitTypeMetadata(expr).type;
    if (type._tag === "List" && ["Pick", "Omit", "Merge"].includes(head(type) ?? "")) {
      return type.items.slice(1, head(type) === "Merge" ? 3 : 2).flatMap(visit);
    }
    if (type._tag === "Sym") return type.name.startsWith(":") || /^[a-z]/.test(type.name) || primitives.has(type.name) || isKnown(type.name) ? [] : [type];
    if (type._tag === "Map") return type.pairs.flatMap(([,value]) => visit(value));
    if (type._tag === "List") {
      if (head(type) === "Variant") {
        const results: Extract<SExpr, { _tag: "Sym" }>[] = [];
        for (let i = 1; i < type.items.length; i++) {
          const arm = type.items[i]!;
          if (arm._tag === "Sym" && (arm.name === "&" || arm.name === ":*")) break;
          if (arm._tag === "List" && arm.items[1]) results.push(...visit(arm.items[1]));
        }
        return results;
      }
      if (head(type) === "Tagged") return type.items.slice(name(type.items[1]) === ":tag" ? 3 : 1).flatMap(arm => {
        if (arm._tag !== "List") return [];
        const returnsIdx = arm.items.findIndex((item, i) => i > 0 && name(item) === ":returns");
        if (returnsIdx !== -1) {
          return [...arm.items.slice(1, returnsIdx), ...arm.items.slice(returnsIdx + 1)].flatMap(visit);
        }
        return arm.items[1] ? visit(arm.items[1]) : [];
      });
      if (head(type) === "match") {
        return type.items.slice(2).flatMap((item, index) => (index % 2 === 1 ? visit(item) : []));
      }
      return type.items.flatMap(visit);
    }
    if (type._tag === "Vector") return type.items.flatMap(visit);
    return [];
  };
  return visit(expression);
}
