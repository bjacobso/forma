import { surfaceError } from "./errors.js";
import { isNumeric, kEquals, numericDatum } from "../evaluator/types.js";
import { resolveTypeAlias, optionalType } from "./type-alias.js";
import { isKKeyword, isKSymbol, mapKey, mapKeyValue } from "../evaluator/types.js";
import type { SExpr } from "../reader/types.js";
import type { FormDescriptor, DescriptorExtensionValue } from "../descriptor/FormDescriptor.js";
import type { KValue } from "../evaluator/types.js";
import { head, name } from "./effect.js";
import { splitTypeMetadata } from "./domain.js";
import { InferenceError } from "../diagnostic/errors.js";

const optional = (t: SExpr) => head(t) === "Optional" && t._tag === "List";
const isIntersect = (t: SExpr): boolean =>
  t._tag === "List" && (head(t) === "&" || head(t) === "Intersect");
const field = (e: SExpr) => (name(e) ?? (e._tag === "Str" ? e.value : "")).replace(/^:/, "");

function collectIntersectedRecordFields(
  members: readonly SExpr[],
  types: ReadonlyMap<string, SExpr>,
  seen: ReadonlySet<string> = new Set(),
): Map<string, { key: SExpr; types: SExpr[] }> | undefined {
  const fields = new Map<string, { key: SExpr; types: SExpr[] }>();
  const collect = (member: SExpr, visited: ReadonlySet<string>): boolean => {
    let resolved = splitTypeMetadata(resolveTypeAlias(splitTypeMetadata(member).type, types)).type;
    const n = name(resolved);
    if (n && types.has(n) && !visited.has(n)) {
      return collect(types.get(n)!, new Set([...visited, n]));
    }
    if (resolved._tag === "List" && isIntersect(resolved)) {
      return resolved.items.slice(1).every(sub => collect(sub, visited));
    }
    if (resolved._tag !== "Map") return false;
    for (const [k, v] of resolved.pairs) {
      if (name(k) === "&") continue;
      const ck = contractKey(k);
      const existing = fields.get(ck);
      if (existing) existing.types.push(v);
      else fields.set(ck, { key: k, types: [v] });
    }
    return true;
  };
  return members.every(m => collect(m, seen)) ? fields : undefined;
}

export function protocolType(t: SExpr, types: ReadonlyMap<string, SExpr> = new Map()): DescriptorExtensionValue {
  t = splitTypeMetadata(t).type;
  if (t._tag === "List" && types.has(head(t) ?? "")) t = resolveTypeAlias(t, types);
  const descend = (t: SExpr) => protocolType(t, types);
  if (t._tag === "Map") return {object: Object.fromEntries(t.pairs.map(([key, value]) => [field(key), {...(descend(value) as Record<string, DescriptorExtensionValue>), required: !optionalType(value, types)}]))};
  if (optional(t) && t._tag === "List") return descend(t.items[1]!);
  if (t._tag === "Str" || t._tag === "Num" || t._tag === "Bool") return { literal: [t.value] };
  if (name(t)?.startsWith(":")) return {literal:[name(t)!.slice(1)]};
  const n = name(t);
  if (n) return ["String","Symbol","Keyword"].includes(n) ? {type:"string"} : n === "Int" ? {type:"integer"} : n === "Float" ? {type:"number"} : n === "Bool" ? {type:"boolean"} : n === "Unit" ? {type:"null"} : ["Type","Syntax","RuntimeExpr","Any","Json"].includes(n) ? {type:"unknown"} : {ref:n};
  if (t._tag === "List") {
    if (head(t) === "List") {
      if (t.items.length !== 2) throw Object.assign(new InferenceError({
        message: "List expects one type argument",
        origin: {nodeId:`type:${t.loc.start}`,kind:"type-expression",span:{start:t.loc.start,end:t.loc.end,...(t.loc.sourceId ? {sourceId:t.loc.sourceId} : {})}},
        details: {code:"surface/invalid-form"},
      }), {loc:t.loc});
      return {array:descend(t.items[1]!)};
    }
    if (head(t) === "Map" || head(t) === "Record") return {record:descend(t.items.at(-1)!)};
    if (head(t) === "Nullable") return {union:[descend(t.items[1]!),{type:"null"}]};
    if (head(t) === "Option") return {union:[
      {object:{_tag:{literal:["None"],required:true}}},
      {object:{_tag:{literal:["Some"],required:true},value:{...(descend(t.items[1]!) as Record<string,DescriptorExtensionValue>),required:true}}},
    ]};
    if (head(t) === "Union") return {union:t.items.slice(1).map(descend)};
    if (isIntersect(t)) {
      const mergedFields = collectIntersectedRecordFields(t.items.slice(1), types);
      if (mergedFields) {
        return {
          object: Object.fromEntries([...mergedFields.values()].map(({ key, types: fieldTypes }) => [
            field(key),
            {
              ...(descend(fieldTypes.at(-1)!) as Record<string, DescriptorExtensionValue>),
              required: fieldTypes.some(ft => !optionalType(ft, types)),
            },
          ])),
        };
      }
      return { intersection: t.items.slice(1).map(descend) };
    }
    if (head(t) === "Brand") return descend(t.items.at(-1)!);
  }
  return {type:"unknown"};
}
export function typeDescriptor(n: string, t: SExpr, types: ReadonlyMap<string, SExpr> = new Map()): FormDescriptor {
  const base: FormDescriptor = {name:n,phase:"meta",identifiers:[],slots:[],bindings:{kind:"none"},validation:{kind:"none"},elaboration:{kind:"none"},resultType:{kind:"none"},produces:n};
  if (t._tag === "Map") return {...base,extensions:{"protocol/object":{name:n,fields:Object.fromEntries(t.pairs.map(([k,v])=>[field(k),{...(protocolType(v, types) as Record<string,DescriptorExtensionValue>),required:!optionalType(v,types)}]))}}};
  if (isIntersect(t)) {
    const pt = protocolType(t, types);
    if (typeof pt === "object" && pt !== null && !Array.isArray(pt) && "object" in pt) {
      return {...base, extensions:{"protocol/object":{name:n, fields:pt["object"]!}}};
    }
  }
  if (head(t) === "Union" && t._tag === "List") {
    const members = t.items.slice(1);
    const literals = members.map(member => member._tag === "Str" || member._tag === "Num" || member._tag === "Bool" ? member.value : name(member)?.startsWith(":") ? name(member)!.slice(1) : undefined);
    if (literals.every(value => value !== undefined)) return {...base, extensions:{"protocol/enum":{name:n,values:literals as (string | number | boolean)[]}}};
    const entries = members.map((member, i) => {
      const reference = name(member);
      const record = reference ? types.get(reference) : member;
      const tag = record?._tag === "Map" ? record.pairs.find(([key]) => name(key) === ":kind" || name(key) === ":_tag")?.[1] : undefined;
      const key = tag?._tag === "Str" ? tag.value : name(tag)?.replace(/^:/, "") ?? reference ?? String(i);
      return [key, protocolType(member, types)] as const;
    });
    return {...base,extensions:{"protocol/union":{name:n,members:Object.fromEntries(entries)}}};
  }
  return {...base,extensions:{"protocol/type":{name:n,type:protocolType(t, types)}}};
}

/** Validate a form's actual output against the declared IR type, including references. */
export function contractErrors(value: KValue, t: SExpr, types: ReadonlyMap<string,SExpr>, path = "payload", seen = new Set<string>(), wire?: { remaining: number }): readonly string[] {
  // Detached JSON has string keys and atoms, never evaluator tags. Keep all
  // recursion (including union attempts) on the same bounded contract walk.
  if (wire && --wire.remaining < 0) throw new RangeError("IR contract work limit exceeded");
  const {type, metadata} = splitTypeMetadata(t);
  if (metadata.length) {
    const errors = contractErrors(value, type, types, path, seen, wire);
    return errors.length ? errors : refinementErrors(value, metadata, path);
  }
  t=resolveTypeAlias(t,types);
  // An alias such as (type Slug (String :pattern "...")) resolves to a refined type.
  if (splitTypeMetadata(t).metadata.length) return contractErrors(value, t, types, path, seen, wire);
  if (t._tag === "List" && head(t) === "Nullable") {
    return value === null ? [] : contractErrors(value,t.items[1]!,types,path,seen,wire);
  }
  if (t._tag === "List" && head(t) === "Option") {
    const tag = wire ? "_tag" : ":_tag", key = wire ? "value" : ":value";
    if (value instanceof Map) {
      if (value.get(tag) === "None" && value.size === 1) return [];
      if (value.get(tag) === "Some" && value.size === 2 && value.has(key)) {
        return contractErrors(value.get(key)!,t.items[1]!,types,path+".value",seen,wire);
      }
    }
    return [path + " must be None or Some(value)"];
  }
  if (optional(t) && t._tag === "List") {
    if (wire || head(bareType(t.items[1]!, types)) === "Option") return contractErrors(value,t.items[1]!,types,path,seen,wire);
    if (value === null || value === undefined || value instanceof Map && value.get(":_tag") === "None") return [];
    const inner = value instanceof Map && value.get(":_tag") === "Some" ? value.get(":value") : value;
    return contractErrors(inner!, t.items[1]!, types, path, seen, wire);
  }
  const n = name(t);
  if (n && types.has(n) && !seen.has(`${n}:${path}`)) return contractErrors(value,types.get(n)!,types,path,new Set([...seen,`${n}:${path}`]),wire);
  if (t._tag === "Map") {
    if (!(value instanceof Map)) return [`${path} must be a record`];
    const errors: string[] = [];
    for (const [k,v] of t.pairs) {
      const key = field(k), actual = value.get(wire ? key : contractKey(k));
      if (actual === undefined && !optionalType(v,types)) errors.push(`${path}.${key} is required`);
      else if (actual !== undefined) errors.push(...contractErrors(actual,v,types,`${path}.${key}`,seen,wire));
    }
    const allowed = new Set(t.pairs.map(([k]) => wire ? field(k) : contractKey(k)));
    if (wire && allowed.size !== t.pairs.length) errors.push(`${path} has ambiguous wire field names`);
    for (const key of value.keys()) if (!allowed.has(key)) errors.push(`${path}.${wire ? key : String(mapKeyValue(key))} is not a declared field`);
    return errors;
  }
  if (t._tag === "List") {
    const h = head(t);
    if (h === "List") return Array.isArray(value) ? value.flatMap((v,i)=>contractErrors(v,t.items[1]!,types,`${path}[${i}]`,seen,wire)) : [`${path} must be a list`];
    if (h === "Union") return t.items.slice(1).some(a=>contractErrors(value,a,types,path,seen,wire).length===0) ? [] : [`${path} does not match any Union member`];
    if (isIntersect(t)) {
      const merged = collectIntersectedRecordFields(t.items.slice(1), types);
      if (merged) {
        if (!(value instanceof Map)) return [`${path} must be a record`];
        const errors: string[] = [];
        for (const [ckey, { key, types: fieldTypes }] of merged) {
          const fieldName = field(key), actual = value.get(wire ? fieldName : ckey);
          const allOptional = fieldTypes.every(ft => optionalType(ft, types));
          if (actual === undefined && !allOptional) errors.push(`${path}.${fieldName} is required`);
          else if (actual !== undefined) {
            for (const ft of fieldTypes) errors.push(...contractErrors(actual, ft, types, `${path}.${fieldName}`, seen, wire));
          }
        }
        const allowed = wire ? new Set([...merged.values()].map(f => field(f.key))) : merged;
        if (allowed.size !== merged.size) errors.push(`${path} has ambiguous wire field names`);
        for (const key of value.keys()) if (!allowed.has(key)) errors.push(`${path}.${wire ? key : String(mapKeyValue(key))} is not a declared field`);
        return errors;
      }
      return t.items.slice(1).flatMap(member => contractErrors(value, member, types, path, seen, wire));
    }
    if (h === "Id") return typeof value === "string" ? [] : [`${path} must be an entity ID string`];
    if (h === "Brand") return contractErrors(value,t.items.at(-1)!,types,path,seen,wire);
    if (h === "Map" || h === "Record") return value instanceof Map ? [...value].flatMap(([k,v])=>[
      ...(h === "Map" && t.items.length === 3 ? contractErrors(wire ? k : mapKeyValue(k),t.items[1]!,types,`${path}.key`,seen,wire) : []),
      ...contractErrors(v,t.items.at(-1)!,types,`${path}.${k}`,seen,wire)]) : [`${path} must be a map`];
  }
  if (t._tag === "Str" || t._tag === "Num" || t._tag === "Bool") return kEquals(value, t._tag === "Num" ? numericDatum(t) : t.value) ? [] : [`${path} must equal ${JSON.stringify(t.value)}`];
  if (wire) {
    if (n?.startsWith(":")) return value === n.slice(1) ? [] : [`${path} must equal ${n.slice(1)}`];
    if (n === "Symbol" || n === "Keyword") return typeof value === "string" ? [] : [`${path} must be a ${n} string`];
    if (n === "RuntimeExpr" || n === "Syntax" || n === "Type") return [`${path} requires source checking for ${n}`];
  }
  if (n?.startsWith(":")) return isKKeyword(value) && value.name === n ? [] : [`${path} must equal ${n}`];
  const valid = n === "String" ? typeof value === "string" : n === "Symbol" ? isKSymbol(value) : n === "Keyword" ? isKKeyword(value) : n === "Int" ? typeof value === "number" && Number.isSafeInteger(value) : n === "Float" ? isNumeric(value) : n === "Bool" ? typeof value === "boolean" : n === "Unit" ? value === null : ["Any", "Type", "Syntax", "RuntimeExpr", "Json"].includes(n ?? "");
  return valid ? [] : [`${path} must be ${n}`];
}

/** The outer type with aliases resolved and refinement metadata removed. */
const bareType = (t: SExpr, types: ReadonlyMap<string,SExpr>): SExpr =>
  splitTypeMetadata(resolveTypeAlias(splitTypeMetadata(t).type, types)).type;

/** Refinement metadata constrains a value that already has its base type. */
export function refinementErrors(value: KValue, metadata: readonly (readonly [SExpr,SExpr])[], path: string): readonly string[] {
  if (value instanceof Map && value.get(":_tag") === "Some") value = value.get(":value") ?? null;
  const size = typeof value === "string" || Array.isArray(value) ? value.length : undefined;
  const units = (limit: number) => `${typeof value === "string" ? "character" : "item"}${limit === 1 ? "" : "s"}`;
  const number = typeof value === "number" ? value : isNumeric(value) ? value.value : undefined;
  const errors: string[] = [];
  for (const [key, setting] of metadata) {
    const limit = setting._tag === "Num" ? setting.value : undefined;
    switch (name(key)) {
      case ":pattern":
        if (setting._tag === "Str" && typeof value === "string" && !new RegExp(setting.value, "u").test(value)) errors.push(`${path} must match the pattern ${setting.value}`);
        break;
      case ":min-length":
        if (limit !== undefined && size !== undefined && size < limit) errors.push(`${path} must have at least ${limit} ${units(limit)}`);
        break;
      case ":max-length":
        if (limit !== undefined && size !== undefined && size > limit) errors.push(`${path} must have at most ${limit} ${units(limit)}`);
        break;
      case ":finite":
        if (number !== undefined && !Number.isFinite(number)) errors.push(`${path} must be finite`);
        break;
      case ":min":
        if (limit !== undefined && number !== undefined && number < limit) errors.push(`${path} must be at least ${limit}`);
        break;
      case ":max":
        if (limit !== undefined && number !== undefined && number > limit) errors.push(`${path} must be at most ${limit}`);
        break;
      case ":gt":
        if (limit !== undefined && number !== undefined && !(number > limit)) errors.push(`${path} must be greater than ${limit}`);
        break;
      case ":lt":
        if (limit !== undefined && number !== undefined && !(number < limit)) errors.push(`${path} must be less than ${limit}`);
        break;
      case ":unique":
        if (setting._tag === "Bool" && setting.value && Array.isArray(value)) {
          for (let i = 0; i < value.length; i++) {
            if (value.slice(0, i).some(prev => kEquals(prev, value[i]!))) {
              errors.push(`${path} items must be unique`);
              break;
            }
          }
        }
        break;
    }
  }
  return errors;
}

function omittable(type: SExpr, types: ReadonlyMap<string,SExpr>) {
  const t = bareType(type,types);
  return t._tag === "List" && optional(t) && head(bareType(t.items[1]!,types)) !== "Option";
}

/** Optional fields are omitted from IR objects when the form leaves them absent. */
export function normalizeContractValue(value: KValue, t: SExpr, types: ReadonlyMap<string,SExpr>, seen = new Set<string>()): KValue {
  t=bareType(t,types);
  if (t._tag === "List" && head(t) === "Nullable") return value === null ? null : normalizeContractValue(value,t.items[1]!,types,seen);
  if (t._tag === "List" && head(t) === "Option" && value instanceof Map && value.has(":value")) {
    return new Map(value).set(":value",normalizeContractValue(value.get(":value")!,t.items[1]!,types,seen));
  }
  if (optional(t) && t._tag === "List") {
    if (head(bareType(t.items[1]!,types)) === "Option") return normalizeContractValue(value,t.items[1]!,types,seen);
    if (value === null || value instanceof Map && value.get(":_tag") === "None") return null;
    // Keep explicit presence until the outermost projection, even across child forms.
    if (value instanceof Map && value.get(":_tag") === "Some" && value.get(":value") === null) return value;
    const inner = value instanceof Map && value.get(":_tag") === "Some" ? value.get(":value") : value;
    return normalizeContractValue(inner!, t.items[1]!, types, seen);
  }
  if (t._tag === "Map" && value instanceof Map) {
    const result = new Map(value);
    for (const [k,type] of t.pairs) {
      const key = contractKey(k);
      const item = value.get(key);
      if (item !== undefined) {
        const normalized = normalizeContractValue(item, type, types, seen);
        if (omittable(type,types) && (item === null || item instanceof Map && item.get(":_tag") === "None")) result.delete(key);
        else result.set(key, normalized);
      }
    }
    return result;
  }
  if (head(t) === "Union" && t._tag === "List") {
    const member = t.items.slice(1).find(member => contractErrors(value, member, types).length === 0);
    if (member) return normalizeContractValue(value, member, types, seen);
  }
  if (t._tag === "List" && isIntersect(t)) {
    const merged = value instanceof Map ? collectIntersectedRecordFields(t.items.slice(1), types) : undefined;
    if (merged && value instanceof Map) {
      const result = new Map(value);
      for (const [key, { types: fieldTypes }] of merged) {
        const item = value.get(key);
        if (item !== undefined) {
          const allOptional = fieldTypes.every(ft => omittable(ft, types));
          if (allOptional && (item === null || item instanceof Map && item.get(":_tag") === "None")) {
            result.delete(key);
          } else {
            let normalized = item;
            for (const ft of fieldTypes) normalized = normalizeContractValue(normalized, ft, types, seen);
            result.set(key, normalized);
          }
        }
      }
      return result;
    }
    return t.items.slice(1).reduce((acc, member) => normalizeContractValue(acc, member, types, seen), value);
  }
  if (head(t) === "List" && t._tag === "List" && Array.isArray(value)) return value.map(v=>normalizeContractValue(v,t.items[1]!,types,seen));
  return value;
}

/** Convert typed atoms to their wire spelling only at the artifact boundary. */
export function projectContractValue(value: KValue, t: SExpr, types: ReadonlyMap<string,SExpr>): KValue {
  t=bareType(t,types);
  const n = name(t);
  if (n === "RuntimeExpr" && value!==null) return new Map([[":kind","raw-expr"],[":expr",projectRuntimeExpression(value)]]);
  if (n === "Keyword" || n?.startsWith(":")) return isKKeyword(value) ? value.name.slice(1) : value;
  if (t._tag === "List" && head(t) === "Option" && value instanceof Map && value.has(":value")) {
    return new Map(value).set(":value",projectContractValue(value.get(":value")!,t.items[1]!,types));
  }
  if (t._tag === "List" && (optional(t) || head(t) === "Nullable")) {
    if (omittable(t,types) && value instanceof Map && value.get(":_tag") === "Some" && value.get(":value") === null) return null;
    return value === null ? null : projectContractValue(value,t.items[1]!,types);
  }
  if (t._tag === "Map" && value instanceof Map) {
    return new Map([...value].map(([key,item])=>{
      const type=t.pairs.find(([k])=>contractKey(k) === key)?.[1];
      return [key,type ? projectContractValue(item,type,types) : item];
    }));
  }
  if (t._tag === "List") {
    if (head(t) === "List" && Array.isArray(value)) return value.map(v=>projectContractValue(v,t.items[1]!,types));
    if ((head(t) === "Map" || head(t) === "Record") && value instanceof Map) return new Map([...value].map(([k,v])=>[k,projectContractValue(v,t.items.at(-1)!,types)]));
    if (head(t) === "Brand") return projectContractValue(value,t.items.at(-1)!,types);
    if (head(t) === "Union") { const member=t.items.slice(1).find(a=>contractErrors(value,a,types).length===0); if (member) return projectContractValue(value,member,types); }
    if (isIntersect(t)) {
      const merged = value instanceof Map ? collectIntersectedRecordFields(t.items.slice(1), types) : undefined;
      if (merged && value instanceof Map) {
        return new Map([...value].map(([key, item]) => {
          const fieldTypes = merged.get(key)?.types;
          return [key, fieldTypes ? fieldTypes.reduce((acc, ft) => projectContractValue(acc, ft, types), item) : item];
        }));
      }
      return t.items.slice(1).reduce((acc, member) => projectContractValue(acc, member, types), value);
    }
  }
  return value;
}

function projectRuntimeExpression(value: KValue): KValue {
  if (typeof value === "string") return new Map([["$forma.runtimeExpr","string-literal"],["value",value]]);
  if (isKSymbol(value) || isKKeyword(value)) return value.name;
  if (Array.isArray(value)) return value.map(projectRuntimeExpression);
  if (value instanceof Map) return new Map([...value].map(([k,v])=>[k,projectRuntimeExpression(v)]));
  return value;
}

function contractKey(key: SExpr): string {
  if (key._tag === "Str") return mapKey(key.value)!;
  if (key._tag === "Sym" && key.name.startsWith(":")) return key.name;
  throw surfaceError("Record type labels must be keywords or strings", key);
}
