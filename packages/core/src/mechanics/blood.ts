/** Source backend that generates Blood from checked programs. */
import type { JsonValue } from "../artifact/artifact.js";
import {
  isElseCondition, keywordName, parsePattern, recordKey,
  type CheckedEffectProgram, type CheckedEffectSourceSpan, type EffectType,
} from "./checked-contract.js";
import { arrayItems, isRecord, requirementService, type MField, type MType } from "./types.js";

type Node = Readonly<Record<string, JsonValue>>;
type StructType = MType & { readonly kind: "struct" };

// Blood interpolates both $name and ${expr}. Never interpolate Forma text.
export function bloodString(value: string): string {
  if (!value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(value)) {
    throw new Error("Blood: unsupported control character or malformed Unicode.");
  }
  return JSON.stringify(value).replaceAll("$", () => "$$");
}

/** A checked construct outside the subset a target can generate. */
export interface TargetDiagnostic {
  readonly code: "target/unsupported";
  readonly severity: "error";
  readonly target: "blood";
  readonly message: string;
  /** The innermost authored expression, or its declaration when the cause is a type. */
  readonly span?: (CheckedEffectSourceSpan & { readonly startLine?: number | undefined; readonly startColumn?: number | undefined }) | undefined;
}

export interface BloodModuleResult {
  /** Present only when every declaration is inside the supported subset. */
  readonly code?: string;
  readonly diagnostics: readonly TargetDiagnostic[];
}

export class TargetError extends Error {
  constructor(readonly diagnostics: readonly TargetDiagnostic[]) {
    super(diagnostics.map(d => {
      const at = d.span ? `${d.span.sourceId}:${d.span.startLine ?? 1}:${d.span.startColumn ?? 1}: ` : "";
      return `${at}${d.message}`;
    }).join("\n"));
    this.name = "TargetError";
  }
}

class Unsupported extends Error {}

const keywords = new Set(("fn let if else match for in while loop break continue return pub priv struct enum type const namespace " +
  "service layer provide needs fails fail try catch defer errdefer mut move view is test assert impl trait linear bundle extern dyn " +
  "from where requires ensures self Self true false default scope fork all race").split(" "));
const marks: Readonly<Record<string, string>> = { "-": "_", "?": "_p", "!": "_x", ".": "_", "/": "_", "*": "_s", ">": "_to_", "<": "_lt_", "=": "_eq" };

// Runtime helpers, emitted only when used. Each pins a Forma semantic that
// Blood's own operators do not provide.
const runtime: Readonly<Record<string, string>> = {
  forma_int: `priv fn forma_int(n: i64) -> i64 {
    assert n >= -9007199254740991i64 && n <= 9007199254740991i64
    n
}`,
  // Forma's Int division is exact; an inexact quotient is outside Int.
  forma_div: `priv fn forma_div(a: i64, b: i64) -> i64 {
    assert b != 0i64 && a % b == 0i64
    a / b
}`,
  forma_quot: `priv fn forma_quot(a: i64, b: i64) -> i64 {
    assert b != 0i64
    a / b
}`,
  // The result takes the sign of the dividend, as in the other targets.
  forma_mod: `priv fn forma_mod(a: i64, b: i64) -> i64 {
    assert b != 0i64
    a % b
}`,
  forma_to_int: `priv fn forma_to_int(x: f64) -> i64 {
    assert x >= -9007199254740991.0f64 && x <= 9007199254740991.0f64
    x.to_i64()
}`,
  // Case mapping is defined for ASCII only. Other text traps instead of diverging.
  forma_ascii: `priv fn forma_ascii(s: str) -> str {
    for i in 0u64..s.len() { assert s.byte(i) < 128u8 }
    s.clone()
}`,
  // A defect: the failure is not a value the program can observe.
  forma_die: `priv fn forma_die<T>() -> T {
    assert false
    forma_die()
}`,
  forma_join: `priv fn forma_join(xs: Vec<str>, sep: str) -> str {
    let out: str = ""
    for i in 0u64..xs.len() {
        if i > 0u64 { out.push(sep) }
        out.push(xs[i])
    }
    out
}`,
};

/** Throws `TargetError` listing every declaration outside the Blood subset. */
export function generateCheckedBloodModule(program: CheckedEffectProgram, entry?: string): string {
  const result = checkBloodModule(program, entry);
  if (result.code === undefined) throw new TargetError(result.diagnostics);
  return result.code;
}

/** Generates Blood source, reporting one diagnostic per unsupported declaration. */
export function checkBloodModule(program: CheckedEffectProgram, entry?: string): BloodModuleResult {
  if (!program.ok) throw new Error("Blood requires a checked program.");
  const { info } = program;
  const names = new Map<string, string>();
  const diagnostics: TargetDiagnostic[] = [];
  const helpers = new Set<string>();
  const generated: string[] = [];
  let at: TargetDiagnostic["span"];
  let fresh = 0;
  function unsupported(reason: string): never {
    throw new Unsupported(`Blood target: ${reason}`);
  }
  function report(error: unknown): string {
    if (!(error instanceof Unsupported)) throw error;
    diagnostics.push({ code: "target/unsupported", severity: "error", target: "blood", message: error.message, span: at });
    return "";
  }
  function use(name: string): string {
    helpers.add(name);
    return name;
  }
  function node(value: JsonValue | undefined): Node {
    return isRecord(value) ? value : unsupported("expected a checked expression");
  }
  function id(value: unknown): string {
    if (value === "__repl" && entry === value) return "forma_entry";
    if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_?!.\/*<>=-]*$/u.test(value) || /^forma[_-]/iu.test(value)) {
      return unsupported(`unsupported identifier ${String(value)}`);
    }
    const plain = value.replace(/->/gu, "_to_").replace(/[-?!.\/*<>=]/gu, c => marks[c]!);
    const name = keywords.has(plain) ? `r#${plain}` : plain;
    if (names.has(name) && names.get(name) !== value) unsupported(`identifier collision: ${name}`);
    names.set(name, value);
    return name;
  }

  // ---------------------------------------------------------------- types

  const structNames = new Map<string, string>();
  const namedStructs: [string, readonly MField[]][] = [];
  /** Records that are one case of a tagged union. Their discriminator is a constant and is not stored. */
  const variants = new Map<string, { readonly name: string; readonly owner: string; readonly tag: string; readonly discriminator: string; readonly fields: readonly MField[] }>();
  const declaredTypes = new Map<string, string>();
  function fieldsKey(fields: readonly MField[]): string {
    return JSON.stringify(fields.map(f => [f.name, f.optional, typeKey(f.type)]));
  }
  function typeKey(t: MType): string {
    switch (t.kind) {
      case "prim": return t.name;
      case "literal": return `=${JSON.stringify(t.value)}`;
      case "named": case "class": case "error": return `#${t.name}`;
      case "struct": return `{${fieldsKey(t.fields)}}`;
      case "array": return `[${typeKey(t.item)}]`;
      case "map": return `{:${typeKey(t.value)}}`;
      case "option": return `?${typeKey(t.item)}`;
      case "tuple": return `(${t.items.map(typeKey).join(",")})`;
      case "result": return `R(${typeKey(t.success)},${typeKey(t.failure)})`;
      case "union": return `U(${t.members.map(typeKey).join("|")})`;
      case "brand": return `B${t.name}(${typeKey(t.base)})`;
      default: return t.kind;
    }
  }
  /** Tagged unions are unions of records that share a string literal field. */
  function tagged(t: MType): { readonly discriminator: string; readonly variants: readonly { readonly tag: string; readonly struct: StructType }[] } | undefined {
    if (t.kind !== "union" || !t.members.length || !t.members.every(m => m.kind === "struct")) return undefined;
    const members = t.members as readonly StructType[];
    for (const field of members[0]!.fields) {
      const tags = members.map(m => {
        const f = m.fields.find(x => x.name === field.name);
        return f && !f.optional && f.type.kind === "literal" && typeof f.type.value === "string" ? f.type.value : undefined;
      });
      if (tags.every(tag => tag !== undefined) && new Set(tags).size === tags.length) {
        return { discriminator: field.name, variants: members.map((struct, i) => ({ tag: tags[i]!, struct })) };
      }
    }
    return undefined;
  }
  function literalBase(t: MType): MType | undefined {
    if (t.kind === "literal") {
      const name = typeof t.value === "string" ? "String" : typeof t.value === "boolean" ? "Bool" : t.numericKind === "float" || !Number.isInteger(t.value) ? "Float" : "Int";
      return { kind: "prim", name } as MType;
    }
    if (t.kind !== "union" || !t.members.length) return undefined;
    const bases = t.members.map(literalBase);
    const first = bases[0];
    return first && bases.every(b => b && typeKey(b) === typeKey(first)) ? first : undefined;
  }
  /** Follows aliases and erased wrappers to the type Blood represents. */
  function resolve(t: MType, depth = 0): MType {
    if (depth > 32) return unsupported("unsupported recursive type alias");
    if (t.kind === "brand") return resolve(t.base, depth + 1);
    if (t.kind === "literal") return literalBase(t)!;
    if (t.kind === "named" && !t.args?.length) {
      const schema = info.env.schemas.get(t.name);
      if (!schema) return t;
      if (schema.kind === "struct" || tagged(schema)) return t;
      return resolve(schema, depth + 1);
    }
    if (t.kind === "union") {
      const base = literalBase(t);
      if (base) return base;
      if (t.members.length === 1) return resolve(t.members[0]!, depth + 1);
    }
    return t;
  }
  function isCopy(t: MType | undefined): boolean {
    if (!t) return false;
    const r = resolve(t);
    return r.kind === "prim" && r.name !== "String";
  }
  function isPrim(t: MType | undefined, name: string): boolean {
    if (!t) return false;
    const r = resolve(t);
    return r.kind === "prim" && r.name === name;
  }
  function errorUnion(t: MType): string | undefined {
    if (t.kind !== "union" || t.members.length < 2 || !t.members.every(m => m.kind === "error")) return undefined;
    const members = (t.members as readonly (MType & { kind: "error" })[]).map(m => m.name).sort();
    const key = `E:${members.join("|")}`;
    let name = declaredTypes.get(key);
    if (!name) {
      name = `Forma_Error_${members.map(m => id(m)).join("_")}`;
      declaredTypes.set(key, name);
      generated.push(`pub enum ${name} {\n${members.map(m => `    ${id(m)}(${id(m)})`).join("\n")}\n}`);
    }
    return name;
  }
  function structName(fields: readonly MField[]): string {
    const key = fieldsKey(fields);
    let name = variants.get(key)?.name ?? structNames.get(key);
    if (!name) {
      // A record that omits optional fields of exactly one named record has that record's type.
      const same = (a: MType, b: MType): boolean => {
        try { return type(a) === type(b); } catch (error) { if (error instanceof Unsupported) return false; throw error; }
      };
      const wider = namedStructs.filter(([, all]) =>
        fields.every(f => all.some(g => g.name === f.name && same(g.type, f.type))) &&
        all.every(g => g.optional || fields.some(f => f.name === g.name)));
      if (wider.length === 1) {
        structNames.set(key, wider[0]![0]);
        return wider[0]![0];
      }
      name = `Forma_Record_${structNames.size + 1}`;
      structNames.set(key, name);
      generated.push(structDecl(name, fields));
    }
    return name;
  }
  function type(t: MType): string {
    const r = resolve(t);
    switch (r.kind) {
      case "prim":
        if (r.refine) break;
        switch (r.name) {
          case "Int": return "i64";
          case "Float": return "f64";
          case "Bool": return "bool";
          case "String": return "str";
          case "Unit": return "()";
        }
        break;
      case "named": if (!r.args?.length && info.env.schemas.has(r.name)) return id(r.name); break;
      case "class": case "error": return id(r.name);
      case "struct": return structName(r.fields);
      case "array": return `Vec<${type(r.item)}>`;
      case "map":
        if (r.key && !isPrim(r.key, "String")) break;
        return `Map<str, ${type(r.value)}>`;
      case "option": return `Option<${type(r.item)}>`;
      case "ref": return `std.sync.Mutex<${type(r.item)}>`;
      case "tuple": return `(${r.items.map(type).join(", ")})`;
      case "result": return `Result<${type(r.success)}, ${type(r.failure)}>`;
      case "union": {
        const name = errorUnion(r);
        if (name) return name;
        break;
      }
    }
    return unsupported(`unsupported type ${r.kind === "prim" || r.kind === "named" ? r.name : r.kind}`);
  }
  function fieldType(f: MField): string {
    return f.optional && resolve(f.type).kind !== "option" ? `Option<${type(f.type)}>` : type(f.type);
  }
  function structDecl(name: string, fields: readonly MField[]): string {
    return `pub struct ${name} { ${fields.map(f => `pub ${id(f.name)}: ${fieldType(f)}`).join(", ")} }`;
  }

  // ------------------------------------------------- canonical value JSON

  // Observations use Forma's value encoding, which differs from Blood's
  // derived JSON for options, tagged unions, tuples and omitted fields.
  const encoders = new Map<string, string>();
  function quoted(text: string): string {
    return bloodString(JSON.stringify(text));
  }
  function objectEncoder(name: string, fields: readonly MField[], constants: readonly (readonly [string, string])[]): string {
    const lines = [`    let out: str = "{"`, `    let first: bool = ${!constants.length}`];
    constants.forEach(([key, value], i) => lines.push(`    ${i ? `out.push(","); ` : ""}out.push(${quoted(key)}); out.push(":"); out.push(${quoted(value)})`));
    for (const f of fields) {
      const key = [`if !first { out.push(",") }`, `out.push(${quoted(f.name)})`, `out.push(":")`];
      const optional = f.optional && resolve(f.type).kind !== "option";
      const write = `out.push(${encoder(f.type)}(${optional ? "x" : `v.${id(f.name)}`}))`;
      const body = [...key, write, "first = false"].join("; ");
      lines.push(optional ? `    if v.${id(f.name)} is .Some(x) { ${body} }` : `    ${body}`);
    }
    lines.push(`    out.push("}")`, "    out");
    return `priv fn forma_json_${name.replace(/^r#/u, "")}(v: ${name}) -> str {\n${lines.join("\n")}\n}`;
  }
  function choiceEncoder(name: string, arms: readonly (readonly [string, string])[]): string {
    return `priv fn forma_json_${name.replace(/^r#/u, "")}(v: ${name}) -> str {\n    match v {\n${arms.map(([tag, fn]) => `        .${tag}(x) => ${fn}(x),`).join("\n")}\n    }\n}`;
  }
  /** Encoders are generated on first use, so a module carries only those its observation needs. */
  function nominal(repr: string, make: () => string): string {
    const name = `forma_json_${repr.replace(/^r#/u, "")}`;
    if (!encoders.has(name)) {
      encoders.set(name, name);
      generated.push(make());
    }
    return name;
  }
  /** The name of a function that encodes a value of this type. */
  function encoder(t: MType): string {
    const r = resolve(t);
    const repr = type(r);
    switch (r.kind) {
      case "class": return nominal(repr, () => objectEncoder(repr, info.env.classes.get(r.name)!, []));
      case "error": return nominal(repr, () => objectEncoder(repr, info.errorFields.get(r.name)!, [["_tag", r.name]]));
      case "struct": {
        const variant = variants.get(fieldsKey(r.fields));
        if (variant) return nominal(repr, () => objectEncoder(repr, variant.fields, [[variant.discriminator, variant.tag]]));
        return nominal(repr, () => objectEncoder(repr, namedStructs.find(([known]) => known === repr)?.[1] ?? r.fields, []));
      }
      case "named": {
        const schema = info.env.schemas.get(r.name)!;
        if (schema.kind === "struct") return nominal(repr, () => objectEncoder(repr, schema.fields, []));
        const union = tagged(schema)!;
        return nominal(repr, () => choiceEncoder(repr, union.variants.map(v => [id(v.tag), encoder(v.struct)] as const)));
      }
      case "union": {
        const members = (r.members as readonly (MType & { kind: "error" })[]).map(m => m.name).sort();
        return nominal(repr, () => choiceEncoder(repr, members.map(m => [id(m), encoder({ kind: "error", name: m })] as const)));
      }
    }
    const key = typeKey(r);
    const known = encoders.get(key);
    if (known) return known;
    const name = `forma_json_${++fresh}`;
    encoders.set(key, name);
    let body: string;
    switch (r.kind) {
      case "prim": body = r.name === "Unit" ? `"null"` : "std.json.encode(v)"; break;
      case "array":
        body = `let out: str = "["\n    for i in 0u64..v.len() {\n        if i > 0u64 { out.push(",") }\n        out.push(${encoder(r.item)}(v[i]))\n    }\n    out.push("]")\n    out`;
        break;
      case "map":
        body = `let out: str = "{"\n    let keys = v.keys()\n    for i in 0u64..keys.len() {\n        if i > 0u64 { out.push(",") }\n        out.push(std.json.encode(keys[i]))\n        out.push(":")\n        if v.get_view(keys[i]) is .Some(x) { out.push(${encoder(r.value)}(x)) }\n    }\n    out.push("}")\n    out`;
        break;
      case "option":
        body = `match v {\n        .Some(x) => { let out: str = ${bloodString('{"_id":"Option","_tag":"Some","value":')}; out.push(${encoder(r.item)}(x)); out.push("}"); out },\n        .None => ${bloodString('{"_id":"Option","_tag":"None"}')},\n    }`;
        break;
      case "result":
        body = `match v {\n        .Ok(x) => { let out: str = ${bloodString('{"_id":"Result","_tag":"Success","success":')}; out.push(${encoder(r.success)}(x)); out.push("}"); out },\n        .Err(x) => { let out: str = ${bloodString('{"_id":"Result","_tag":"Failure","failure":')}; out.push(${encoder(r.failure)}(x)); out.push("}"); out },\n    }`;
        break;
      case "tuple":
        body = `let out: str = "["\n${r.items.map((item, i) => `    ${i ? `out.push(","); ` : ""}out.push(${encoder(item)}(v.${i}))`).join("\n")}\n    out.push("]")\n    out`;
        break;
      default: return unsupported(`unsupported type ${r.kind}`);
    }
    generated.push(`priv fn ${name}(v: ${repr}) -> str {\n    ${body}\n}`);
    return name;
  }

  // ---------------------------------------------------------- expressions

  function valueType(n: Node): MType | undefined {
    return info.valueTypes.get(n);
  }
  function requireType(n: Node): MType {
    return valueType(n) ?? unsupported("expression has no checked type");
  }
  function signature(name: string, params: readonly { name: string; type: MType }[], result: MType): string {
    const args = params.map(p => `${id(p.name)}: ${type(p.type)}`).join(", ");
    const head = `fn ${id(name)}(${args}) -> `;
    if (result.kind !== "effect") return head + type(result);
    const needs = [...new Set([...result.requirements.keys()].map(r => id(requirementService(r))))];
    const fails = [...result.errors.keys()].map(id);
    return head + type(result.success) + (needs.length ? ` needs { ${needs.join(", ")} }` : "") +
      (fails.length ? ` fails { ${fails.join(", ")} }` : "");
  }
  const locals = new Set<string>();
  /** Services a layer's methods call, which Blood states on the layer. */
  let used: Set<string> | undefined;
  function requires(result: MType | undefined): void {
    if (used && result?.kind === "effect") for (const r of result.requirements.keys()) used.add(requirementService(r));
  }
  function scoped<T>(bound: readonly string[], body: () => T): T {
    const added = bound.filter(name => !locals.has(name));
    added.forEach(name => locals.add(name));
    try { return body(); } finally { added.forEach(name => locals.delete(name)); }
  }
  function clone(code: string, t: MType | undefined, owned: boolean): string {
    return owned && !isCopy(t) ? `${code}.clone()` : code;
  }
  function number(value: number, t: MType | undefined): string {
    if (isPrim(t, "Float")) {
      if (!Number.isFinite(value)) return unsupported("expected a finite number");
      const text = String(Math.abs(value)).replace("e+", "e");
      const literal = `${/[.e]/u.test(text) ? text : `${text}.0`}f64`;
      return value < 0 || Object.is(value, -0) ? `(-${literal})` : literal;
    }
    if (!Number.isSafeInteger(value)) return unsupported("expected a safe integer");
    return value < 0 ? `(-${-value}i64)` : `${value}i64`;
  }
  const tFloat = { kind: "prim", name: "Float" } as MType;
  /**
   * Whether an expression produces a Float. An integral Float literal such as
   * `0.0` is recorded with an Int type, so literals and the forms that carry
   * them are read from syntax.
   */
  function isFloat(value: JsonValue | undefined): boolean {
    if (!isRecord(value)) return false;
    if (value.kind === "Literal") return typeof value.value === "number" && (value.numericKind === "float" || !Number.isInteger(value.value));
    if (isPrim(valueType(value), "Float")) return true;
    if (value.kind !== "List") return false;
    const call = info.calls.get(value);
    const args = arrayItems(value.items).slice(1);
    if (call?.kind === "arithmetic") return args.some(isFloat);
    if (call?.kind !== "special") return false;
    if (call.name === "if") return isFloat(args[1]) || isFloat(args[2]);
    if (call.name === "cond") return args.some((arg, i) => i % 2 === 1 && isFloat(arg));
    if (call.name === "match") return args.some((arg, i) => i > 0 && i % 2 === 0 && isFloat(arg));
    if (call.name === "let") return isFloat(args[1]);
    return false;
  }
  /** Reads an operand where a Float is expected, widening an Int. */
  function float(value: JsonValue | undefined): string {
    const n = node(value);
    if (n.kind === "Literal" && typeof n.value === "number") return number(n.value, tFloat);
    return isFloat(value) ? expr(value) : `${expr(value)}.to_f64()`;
  }
  function fieldOf(t: MType | undefined, key: string): MField | undefined {
    if (!t) return undefined;
    const r = resolve(t);
    const fields = r.kind === "struct" ? r.fields : r.kind === "class" ? info.env.classes.get(r.name) :
      r.kind === "error" ? info.errorFields.get(r.name) :
      r.kind === "named" ? (info.env.schemas.get(r.name) as MType | undefined)?.kind === "struct" ? (info.env.schemas.get(r.name) as StructType).fields : undefined : undefined;
    return fields?.find(f => f.name === key);
  }
  function structValue(name: string, fields: readonly MField[], n: Node): string {
    const entries = new Map(arrayItems(n.entries).map(node).map(e => [recordKey(e.key) ?? unsupported("expected a keyword field"), e.value] as const));
    const parts = fields.map(f => {
      const value = entries.get(f.name);
      const optional = f.optional && resolve(f.type).kind !== "option";
      if (value === undefined) {
        if (!f.optional && resolve(f.type).kind !== "option") unsupported(`missing field ${f.name}`);
        return `${id(f.name)}: Option<${type(optional ? f.type : (resolve(f.type) as MType & { kind: "option" }).item)}>.None`;
      }
      const given = valueType(node(value));
      const wrap = optional && !(given && resolve(given).kind === "option");
      return `${id(f.name)}: ${wrap ? `Option.Some(${expr(value)})` : expr(value)}`;
    });
    return `${name} { ${parts.join(", ")} }`;
  }
  function record(n: Node, expected?: MType): string {
    const own = valueType(n), shaped = info.recordTargets.get(n);
    // A literal checked against a wider record (omitted optional fields) takes that record's type.
    const target = expected ?? (own && resolve(own).kind === "struct" && shaped?.kind === "struct" ? shaped : own ?? shaped) ?? unsupported("record needs a checked type");
    const r = resolve(target);
    if (r.kind === "map") {
      const entries = arrayItems(n.entries).map(node);
      const inserts = entries.map(e => `forma_m.insert(${expr(e.key)}, ${expr(e.value)})`);
      return `{ ${[`let forma_m: ${type(r)} = Map.new()`, ...inserts, "forma_m"].join("; ")} }`;
    }
    if (r.kind === "class") return structValue(id(r.name), info.env.classes.get(r.name) ?? unsupported(`unknown class ${r.name}`), n);
    if (r.kind === "error") return structValue(id(r.name), info.errorFields.get(r.name) ?? unsupported(`unknown error ${r.name}`), n);
    if (r.kind === "struct") {
      const name = type(r), variant = variants.get(fieldsKey(r.fields));
      if (variant) return structValue(name, variant.fields, n);
      return structValue(name, namedStructs.find(([known]) => known === name)?.[1] ?? r.fields, n);
    }
    if (r.kind === "named") {
      const schema = info.env.schemas.get(r.name)!;
      if (schema.kind === "struct") return structValue(id(r.name), schema.fields, n);
      const shape = info.recordTargets.get(n);
      const variant = shape?.kind === "struct" ? variants.get(fieldsKey(shape.fields)) : undefined;
      if (variant?.owner === r.name) return `${id(r.name)}.${id(variant.tag)}(${structValue(variant.name, variant.fields, n)})`;
    }
    return unsupported(`unsupported record of type ${r.kind}`);
  }
  function block(statements: readonly string[]): string {
    return `{ ${statements.join("; ")} }`;
  }
  function letBlock(pairs: readonly { name: string; value: JsonValue | undefined }[], body: () => string): string {
    const statements: string[] = [];
    const bound: string[] = [];
    try {
      for (const b of pairs) {
        const rhs = expr(b.value);
        if (b.name === "_") { statements.push(rhs); continue; }
        const name = id(b.name);
        statements.push(`let ${name} = ${rhs}`);
        if (!locals.has(name)) { locals.add(name); bound.push(name); }
      }
      statements.push(body());
    } finally {
      bound.forEach(name => locals.delete(name));
    }
    return block(statements);
  }
  /** A function-valued argument, applied inline. Blood closures are second-class. */
  function callable(value: JsonValue | undefined, arity: number): { readonly params: readonly string[]; readonly body: () => string } {
    const n = node(value);
    const call = info.calls.get(n);
    if (n.kind === "Lambda") {
      const given = arrayItems(n.params).map(String);
      if (given.length !== arity) unsupported("unsupported function arity");
      const bound = given.map((p, i) => p === "_" ? `forma_a${i}` : id(p));
      return { params: bound, body: () => scoped(bound, () => expr(n.body)) };
    }
    if (n.kind === "List" && call?.kind === "special" && call.name === "fn") {
      const [, params, body] = arrayItems(n.items);
      const given = arrayItems(node(params).items).map(p => String(node(p).name));
      if (given.length !== arity) unsupported("unsupported function arity");
      const bound = given.map((p, i) => p === "_" ? `forma_a${i}` : id(p));
      return { params: bound, body: () => scoped(bound, () => expr(body)) };
    }
    if (n.kind !== "Var") return unsupported("expected a function literal or a named function");
    const params = Array.from({ length: arity }, (_, i) => `forma_a${++fresh}_${i}`);
    const name = String(n.name);
    if (locals.has(id(name))) return unsupported("unsupported function-valued local");
    if (info.functions.has(name)) return { params, body: () => `${id(name)}(${params.join(", ")})` };
    const operation = info.operations.get(name);
    if (operation) return { params, body: () => { requires(operation.result); return `${id(name)}(${params.join(", ")})${operation.result.errors.size ? "?" : ""}`; } };
    if (call?.kind === "builtin" && arity === 1) return { params, body: () => builtin(call.name, undefined, params) };
    return unsupported(`unsupported function value ${name}`);
  }
  function loop(result: string, init: string, source: string, binder: string, step: string): string {
    return block([`let forma_r: ${result} = ${init}`, `for ${binder} in ${source} { ${step} }`, "forma_r"]);
  }
  /** `given` holds already-generated operands when a builtin is used as a function value. */
  function builtin(name: string, n: Node | undefined, given?: readonly string[]): string {
    const args = n ? arrayItems(n.items).slice(1) : [];
    const arg = (i: number, owned = false): string => given ? given[i]! : expr(args[i], owned);
    const argType = (i: number): MType | undefined => given ? undefined : valueType(node(args[i]));
    const result = n ? valueType(n) : undefined;
    const item = (i: number): MType => {
      const t = argType(i);
      const r = t && resolve(t);
      return r?.kind === "array" ? r.item : unsupported(`${name} needs a checked list`);
    };
    switch (name) {
      case "not": return `!(${arg(0)})`;
      case "quot": return `${use("forma_int")}(${use("forma_quot")}(${arg(0)}, ${arg(1)}))`;
      case "mod": return `${use("forma_mod")}(${arg(0)}, ${arg(1)})`;
      case "/": return n ? `(${float(args[0])} / ${float(args[1])})` : unsupported("unsupported function value /");
      case "<": case "<=": case ">": case ">=": {
        if (!n) return unsupported(`unsupported function value ${name}`);
        const mixed = isFloat(args[0]) || isFloat(args[1]);
        return `(${mixed ? float(args[0]) : arg(0)} ${name} ${mixed ? float(args[1]) : arg(1)})`;
      }
      case "sqrt": return n ? `std.f64.sqrt(${float(args[0])})` : `std.f64.sqrt(${arg(0)})`;
      case "floor": case "ceil": return `${use("forma_to_int")}(std.f64.${name}(${n ? float(args[0]) : arg(0)}))`;
      case "round": return `${use("forma_to_int")}(std.f64.floor(${n ? float(args[0]) : arg(0)} + 0.5f64))`;
      case "abs": return (n ? isFloat(args[0]) : false) ? `std.f64.abs(${arg(0)})` : `${use("forma_int")}(std.i64.abs(${arg(0)}))`;
      case "count": return `${arg(0)}.len().to_i64()`;
      case "empty?": return `${arg(0)}.is_empty()`;
      case "upcase": return `std.text.ascii_upper_str(${use("forma_ascii")}(${arg(0)}))`;
      case "downcase": return `std.text.ascii_lower_str(${use("forma_ascii")}(${arg(0)}))`;
      case "trim": return `std.text.trim(${arg(0)})`;
      case "starts-with?": return `std.text.starts_with(${arg(0)}, ${arg(1)})`;
      case "ends-with?": return `std.text.ends_with(${arg(0)}, ${arg(1)})`;
      case "split": return `std.text.split(${arg(0)}, ${arg(1)})`;
      case "join": return `${use("forma_join")}(${arg(0)}, ${arg(1)})`;
      case "includes?":
        if (isPrim(argType(0), "String")) return `std.text.contains(${arg(0)}, ${arg(1)})`;
        return `${arg(0)}.contains(${arg(1)})`;
      case "to-string": {
        const t = argType(0);
        if (isPrim(t, "String")) return arg(0, true);
        if (isPrim(t, "Int") || isPrim(t, "Bool")) return `"\${${arg(0)}}"`;
        return unsupported("to-string needs a String, Int or Bool");
      }
      case "is-some": return `${arg(0)}.is_some()`;
      case "is-none": return `${arg(0)}.is_none()`;
      case "get-or-else": return `match ${arg(0)} { .Some(forma_x) => forma_x.clone(), .None => ${arg(1, true)} }`;
      case "first": {
        // The checker types `first` as the element while Effect TypeScript returns an
        // Option. Until those agree there is no single behaviour to generate.
        const r = result && resolve(result);
        return r?.kind === "option" ? `${arg(0)}.get_cloned(0u64)` : unsupported("first has no agreed result type");
      }
      case "keys": return `${arg(0)}.keys()`;
      case "vals": return `${arg(0)}.values()`;
      case "has-key?": return `${arg(0)}.contains(${arg(1)})`;
      case "dissoc": return block([`let forma_copy = ${arg(0)}.clone()`, `forma_copy.shift_remove(${arg(1)})`, "forma_copy"]);
      case "reverse": return block([`let forma_copy = ${arg(0)}.clone()`, "forma_copy.reverse()", "forma_copy"]);
      case "concat": return block([`let forma_copy = ${arg(0)}.clone()`, `forma_copy.append_cloned(${arg(1)})`, "forma_copy"]);
      case "conj": return block([`let forma_copy = ${arg(0)}.clone()`, `forma_copy.push(${arg(1, true)})`, "forma_copy"]);
      case "sum": {
        const float = isPrim(result, "Float") || isPrim(item(0), "Float");
        return loop(float ? "f64" : "i64", float ? "0.0f64" : "0i64", arg(0), "forma_x", float ? "forma_r = forma_r + forma_x" : `forma_r = ${use("forma_int")}(forma_r + forma_x)`);
      }
      case "map": {
        const f = callable(args[0], 1);
        return loop(type(result ?? unsupported("map needs a checked type")), "[]", arg(1), f.params[0]!, `forma_r.push(${f.body()})`);
      }
      case "filter": {
        const f = callable(args[0], 1), x = f.params[0]!;
        return loop(type(requireType(n!)), "[]", arg(1), x, `if ${f.body()} { forma_r.push(${clone(x, item(1), true)}) }`);
      }
      case "any?": case "every?": {
        const f = callable(args[0], 1), every = name === "every?";
        return loop("bool", String(every), arg(1), f.params[0]!, `if ${every ? "!" : ""}(${f.body()}) { forma_r = ${!every} }`);
      }
      case "find": {
        const f = callable(args[0], 1), x = f.params[0]!, t = type(item(1));
        return loop(`Option<${t}>`, `Option<${t}>.None`, arg(1), x, `if forma_r.is_none() && ${f.body()} { forma_r = Option.Some(${clone(x, item(1), true)}) }`);
      }
      case "reduce": {
        const f = callable(args[0], 2), [acc, x] = f.params as [string, string];
        return block([`let ${acc}: ${type(requireType(n!))} = ${arg(1, true)}`, `for ${x} in ${arg(2)} { ${acc} = ${scoped([acc], f.body)} }`, acc]);
      }
    }
    return unsupported(`unsupported call ${name}`);
  }
  function arithmetic(operator: string, n: Node): string {
    const args = arrayItems(n.items).slice(1);
    const result = requireType(n);
    if (isFloat(n)) {
      if (operator === "max" || operator === "min") return args.map(float).reduce((a, b) => `std.f64.${operator}(${a}, ${b})`);
      if (operator === "-" && args.length === 1) return `(-${float(args[0])})`;
      if (!args.length) return operator === "*" ? "1.0f64" : "0.0f64";
      return args.map(float).reduce((a, b) => `(${a} ${operator} ${b})`);
    }
    if (!isPrim(result, "Int")) return unsupported(`unsupported arithmetic on ${resolve(result).kind}`);
    const check = use("forma_int");
    const values = args.map(a => expr(a));
    if (operator === "max" || operator === "min") return values.reduce((a, b) => `std.num.${operator}(${a}, ${b})`);
    if (operator === "-" && values.length === 1) return `${check}(0i64 - ${values[0]})`;
    if (!values.length) return operator === "*" ? "1i64" : "0i64";
    if (operator === "/") return values.reduce((a, b) => `${use("forma_div")}(${a}, ${b})`);
    return values.reduce((a, b) => `${check}(${a} ${operator} ${b})`);
  }
  function text(parts: readonly JsonValue[], separator?: string): string {
    const pushes = parts.flatMap((part, index) => index && separator ? [`forma_s.push(${bloodString(separator)})`, piece(part)] : [piece(part)]);
    return block([`let forma_s: str = ""`, ...pushes, "forma_s"]);
    function piece(part: JsonValue): string {
      const n = node(part);
      const keyword = keywordName(n);
      if (keyword !== undefined) return `forma_s.push(${bloodString(keyword)})`;
      const t = valueType(n);
      if (isPrim(t, "String")) return `forma_s.push(${expr(part, false)})`;
      if (isPrim(t, "Int") || isPrim(t, "Bool")) return `forma_s.push("\${${expr(part)}}")`;
      return unsupported("str needs String, Int or Bool parts");
    }
  }
  interface Arm { readonly pattern: JsonValue | undefined; readonly body: JsonValue | undefined }
  function match(n: Node, subject: JsonValue | undefined, arms: readonly Arm[], owned: boolean): string {
    const shape = info.matches.get(n) ?? unsupported("match was not checked");
    const subjectType = valueType(node(subject));
    const cases: string[] = [];
    const binder = (name: string | undefined) => name && name !== "_" ? id(name) : "_";
    if (shape.kind === "literal") {
      const branches = arms.map((arm, index) => {
        const pattern = parsePattern(arm.pattern, shape.kind) ?? unsupported("unsupported match pattern");
        const body = `{ ${expr(arm.body, owned)} }`;
        if (pattern.tag === "_" || index === arms.length - 1) return body;
        const value = pattern.value;
        const test = typeof value === "boolean" ? (value ? "forma_m" : "!forma_m") :
          typeof value === "number" ? `forma_m == ${number(value, subjectType)}` : `forma_m == ${bloodString(String(value ?? pattern.tag))}`;
        return `if ${test} ${body}`;
      });
      const end = branches.findIndex(b => b.startsWith("{"));
      return block([`let forma_m = ${expr(subject)}`, branches.slice(0, end + 1).join(" else ")]);
    }
    const tags: Record<string, string> = { some: "Some", none: "None", success: "Ok", failure: "Err" };
    const union = shape.kind === "tagged" && subjectType ? resolve(subjectType) : undefined;
    const errors = union?.kind === "union" && errorUnion(union);
    for (const arm of arms) {
      const pattern = parsePattern(arm.pattern, shape.kind) ?? unsupported("unsupported match pattern");
      const name = binder(pattern.binding);
      const body = scoped(name === "_" ? [] : [name], () => expr(arm.body, owned));
      if (pattern.tag === "_") { cases.push(`_ => ${body}`); break; }
      if (shape.kind === "option" || shape.kind === "result") {
        const tag = tags[pattern.tag] ?? unsupported(`unsupported pattern ${pattern.tag}`);
        cases.push(tag === "None" ? `.None => ${body}` : `.${tag}(${name}) => ${body}`);
      } else {
        if (!errors && !(union?.kind === "named" && tagged(info.env.schemas.get(union.name)!))) return unsupported("unsupported tagged match");
        cases.push(`.${id(pattern.tag)}(${name}) => ${body}`);
      }
    }
    return `match ${expr(subject, false)} { ${cases.join(", ")} }`;
  }
  function conditional(clauses: readonly { condition: JsonValue | undefined; body: JsonValue | undefined }[], result: MType | undefined, owned: boolean): string {
    const parts: string[] = [];
    let closed = false;
    for (const clause of clauses) {
      if (isElseCondition(clause.condition)) { parts.push(`{ ${expr(clause.body, owned)} }`); closed = true; break; }
      parts.push(`if ${expr(clause.condition)} { ${expr(clause.body, owned)} }`);
    }
    if (!closed) {
      if (!isPrim(result, "Unit")) return unsupported("cond needs an :else clause");
      parts.push("{ () }");
    }
    return parts.join(" else ");
  }
  function tagOf(subject: JsonValue | undefined): string {
    const t = valueType(node(subject));
    const r = t && resolve(t);
    if (r?.kind === "error") return bloodString(r.name);
    const errors = r?.kind === "union" ? errorUnion(r) : undefined;
    if (r?.kind === "union" && errors) {
      const arms = (r.members as readonly (MType & { kind: "error" })[]).map(m => `.${id(m.name)}(_) => ${bloodString(m.name)}`);
      return `match ${expr(subject, false)} { ${arms.join(", ")} }`;
    }
    return unsupported("unsupported tag access");
  }
  function application(n: Node, owned: boolean): string {
    const [head, ...args] = arrayItems(n.items);
    const call = info.calls.get(n) ?? unsupported(`unsupported call ${String(node(head).name)}`);
    const t = valueType(n);
    const list = (xs: readonly JsonValue[]) => xs.map(a => expr(a, false)).join(", ");
    switch (call.kind) {
      case "builtin": return builtin(call.name, n);
      case "arithmetic": return arithmetic(call.operator, n);
      case "equality": {
        const mixed = isFloat(args[0]) || isFloat(args[1]);
        return `(${mixed ? float(args[0]) : expr(args[0], false)} ${call.operator === "=" ? "==" : "!="} ${mixed ? float(args[1]) : expr(args[1], false)})`;
      }
      case "special":
        switch (call.name) {
          case "if": return `if ${expr(args[0])} { ${expr(args[1], owned)} } else { ${expr(args[2], owned)} }`;
          case "cond": {
            const clauses = args.flatMap((condition, i) => i % 2 ? [] : [{ condition, body: args[i + 1] }]);
            return conditional(clauses, t, owned);
          }
          case "let": {
            const items = arrayItems(node(args[0]).items);
            return letBlock(items.flatMap((item, i) => i % 2 ? [] : [{ name: String(node(item).name), value: items[i + 1] }]), () => expr(args[1], owned));
          }
          case "and": case "or": return `(${args.map(a => expr(a)).join(call.name === "and" ? " && " : " || ")})`;
          case "str": return text(args);
          case ":": return expr(args[0], owned);
          case "some": return `Option.Some(${expr(args[0])})`;
          case "match": {
            const arms = args.slice(1).flatMap((pattern, i) => i % 2 ? [] : [{ pattern, body: args[i + 2] }]);
            return match(n, args[0], arms, owned);
          }
        }
        return unsupported(`unsupported form ${call.name}`);
      case "get": {
        const key = recordKey(args[1]);
        if (call.access === "map") return `${expr(args[0], false)}.lookup(${expr(args[1], false)})`;
        if (key === undefined) return unsupported("expected a keyword field");
        const subject = valueType(node(args[0]));
        const r = subject && resolve(subject);
        if (key === "_tag" && (r?.kind === "error" || r?.kind === "union")) return tagOf(args[0]);
        const field = fieldOf(subject, key);
        if (!field) {
          const union = r?.kind === "named" ? tagged(info.env.schemas.get(r.name)!) : undefined;
          if (union?.discriminator === key && r?.kind === "named") {
            return `match ${expr(args[0], false)} { ${union.variants.map(v => `.${id(v.tag)}(_) => ${bloodString(v.tag)}`).join(", ")} }`;
          }
          return unsupported(`unsupported field ${key}`);
        }
        if (r?.kind === "struct" && variants.get(fieldsKey(r.fields))?.discriminator === key) return bloodString(variants.get(fieldsKey(r.fields))!.tag);
        return clone(`${expr(args[0], false)}.${id(key)}`, call.access === "optional-field" ? { kind: "option", item: field.type } : field.type, owned);
      }
      case "assoc": {
        if (call.access === "map") return block([`let forma_copy = ${expr(args[0], false)}.clone()`, `forma_copy.insert(${expr(args[1])}, ${expr(args[2])})`, "forma_copy"]);
        const key = recordKey(args[1]) ?? unsupported("expected a keyword field");
        const field = fieldOf(valueType(node(args[0])), key) ?? unsupported(`unsupported field ${key}`);
        // Effect TypeScript stores an Option in the field, which a later read wraps again.
        if (field.optional && resolve(field.type).kind !== "option") return unsupported(`assoc on optional field ${key}`);
        // Update an owned copy; the borrowed argument remains available.
        return block([`let forma_copy = ${expr(args[0], false)}.clone()`, `forma_copy.${id(key)} = ${expr(args[2])}`, "forma_copy"]);
      }
      case "error": return record(node(args[0]), { kind: "error", name: call.name });
      case "class": return record(node(args[0]), { kind: "class", name: call.name });
      case "brand": case "construct": return expr(args[0], owned);
      case "tagged-constructor": {
        const union = tagged(info.env.schemas.get(call.owner)!) ?? unsupported(`unsupported union ${call.owner}`);
        const variant = union.variants.find(v => v.tag === call.name) ?? unsupported(`unknown variant ${call.name}`);
        const name = id(`${call.owner}_${variant.tag}`);
        const payload = call.nullary ? `${name} {}` : structValue(name, variant.struct.fields.filter(f => f.name !== union.discriminator), node(args[0]));
        return `${id(call.owner)}.${id(variant.tag)}(${payload})`;
      }
      case "function": return `${id(call.name)}(${list(args)})`;
      case "operation": requires(info.operations.get(call.name)?.result); return `${id(call.name)}(${list(args)})${info.operations.get(call.name)?.result.errors.size ? "?" : ""}`;
      case "service": {
        used?.add(call.service);
        const method = info.services.get(call.service)?.get(call.method) ?? unsupported("unknown service operation");
        return `${id(call.service)}.${id(call.method)}(${list(args)})${method.effect.errors.size ? "?" : ""}`;
      }
      default: return unsupported(`unsupported call ${String(node(head).name ?? call.kind)}`);
    }
  }
  // Field binders are renamed so they cannot shadow the author's names.
  function errorPattern(name: string, bind = true): string {
    const fields = info.errorFields.get(name) ?? unsupported(`unknown error ${name}`);
    if (!bind) return fields.length ? `${id(name)} { .. }` : `${id(name)} {}`;
    return `${id(name)} { ${fields.map(f => `${id(f.name)}: forma_f_${id(f.name).replace(/^r#/u, "")}`).join(", ")} }`;
  }
  function failed(n: Node | undefined): readonly string[] {
    return n ? [...(info.effectTypes.get(n)?.errors.keys() ?? [])] : [];
  }
  function handle(body: JsonValue | undefined, handlers: readonly { errorType: string; binding: string; handler: JsonValue | undefined }[], owned: boolean): string {
    const raised = failed(node(body));
    const arms = handlers.map(h => {
      const name = h.binding === "_" ? undefined : id(h.binding);
      const pattern = errorPattern(h.errorType, !!name);
      const handler = scoped(name ? [name] : [], () => expr(h.handler, owned));
      return `${pattern} => { ${name ? `let ${name} = ${pattern}; ` : ""}${handler} }`;
    });
    const forward = raised.some(e => !handlers.some(h => h.errorType === e)) ? ", _ => ?" : "";
    return `try { ${expr(body, owned)} } catch { ${arms.join(", ")}${forward} }`;
  }
  function calls(name: string, args: readonly JsonValue[], result?: EffectType): string {
    requires(result);
    return `${name}(${args.map(arg => expr(arg, false)).join(", ")})${result?.errors.size ? "?" : ""}`;
  }
  function combinator(n: Node, owned: boolean): string {
    const args = arrayItems(n.args);
    const raised = failed(node(args[0]));
    const all = (arm: (error: string, pattern: string) => string, bind = false) => raised.map(e => arm(e, errorPattern(e, bind))).join(", ");
    const cell = () => {
      const target = node(args[0]);
      return target.kind === "Var" && locals.has(id(target.name)) ? id(target.name) : unsupported("expected a Ref binding");
    };
    switch (n.name) {
      case "ref-get": return `${cell()}.with { forma_v => forma_v.clone() }`;
      case "ref-set": return block([`let forma_n = ${expr(args[1])}`, `${cell()}.with { forma_v => forma_v = forma_n.clone() }`, "()"]);
      case "ref-update": {
        const f = callable(args[1], 1), v = f.params[0]!;
        return block([`${cell()}.with { ${v} => ${v} = ${f.body()} }`, "()"]);
      }
      case "for-each": {
        // Elements run in order. A concurrency option permits this schedule.
        const f = callable(args[1], 1);
        const t = info.effectTypes.get(n)?.success ?? unsupported("for-each was not checked");
        return loop(type(t), "[]", expr(args[0], false), f.params[0]!, `forma_r.push(${f.body()})`);
      }
      case "all": {
        const group = node(args[0]);
        if (group.kind === "EffectRecord") {
          const t = info.effectTypes.get(n)?.success;
          const r = t && resolve(t);
          if (r?.kind !== "struct") break;
          return `${type(r)} { ${arrayItems(group.entries).map(node).map(e => `${id(e.key)}: ${expr(e.value)}`).join(", ")} }`;
        }
        if (group.kind !== "EffectVector") break;
        return `(${arrayItems(group.items).map(item => expr(item)).join(", ")})`;
      }
      case "log": return block([`dbg(${text(args, " ")})`, "()"]);
      case "ensuring": return block([finalizer(args[1]), expr(args[0], owned)]);
      case "or-die":
        if (!raised.length) return expr(args[0], owned);
        return `try { ${expr(args[0], owned)} } catch { ${all((_, p) => `${p} => ${use("forma_die")}()`)} }`;
      case "retry": {
        if (node(args[0]).kind !== "ServiceCall") break;
        const opts = arrayItems(n.options).map(node);
        const times = node(opts[0]?.value).value;
        if (opts.length !== 1 || opts[0]?.key !== "times" || typeof times !== "number" ||
            !Number.isInteger(times) || times < 0 || times > 16) unsupported("retry needs a literal :times from 0 to 16");
        const invoke = expr(args[0]);
        if (!invoke.endsWith("?")) return invoke;
        return `(${(invoke.slice(0, -1) + " ?? ").repeat(times as number)}${invoke})`;
      }
      case "scoped": {
        const body = node(args[0]);
        if (body.kind !== "Do") return block([expr(args[0], owned)]);
        return doBlock(body, owned, true);
      }
      case "provide":
        if (args.length !== 2 || node(args[1]).kind !== "Var") break;
        return `provide { ${id(node(args[1]).name)} } { ${expr(args[0], owned)} }`;
      case "or-else-succeed":
        if (!raised.length) return expr(args[0], owned);
        return `try { ${expr(args[0], owned)} } catch { ${all((_, p) => `${p} => ${expr(args[1], true)}`)} }`;
      case "option":
        if (!raised.length) return `Option.Some(${expr(args[0])})`;
        return `try { Option.Some(${expr(args[0])}) } catch { ${all((_, p) => `${p} => Option<${type(requireEffect(args[0]).success)}>.None`)} }`;
      case "result": {
        const t = info.effectTypes.get(n)?.success ?? unsupported("result was not checked");
        const r = resolve(t);
        if (r.kind !== "result") break;
        const repr = type(r), failure = resolve(r.failure);
        const errors = failure.kind === "union" ? errorUnion(failure) : undefined;
        if (!raised.length) return `${repr}.Ok(${expr(args[0])})`;
        return `try { ${repr}.Ok(${expr(args[0])}) } catch { ${all((e, p) => `${p} => ${repr}.Err(${errors ? `${errors}.${id(e)}(${p})` : p})`, true)} }`;
      }
      case "map-error": {
        const f = node(args[1]);
        if (!(f.kind === "List" && info.calls.get(f)?.kind === "special")) break;
        const [, params, body] = arrayItems(f.items);
        const param = String(node(arrayItems(node(params).items)[0]).name);
        const name = param === "_" ? undefined : id(param);
        const union = raised.length > 1 ? errorUnion({ kind: "union", members: raised.map(e => ({ kind: "error", name: e }) as MType) }) : undefined;
        if (!raised.length) return expr(args[0], owned);
        return `try { ${expr(args[0], owned)} } catch { ${all((e, p) => {
          const bind = name ? `let ${name} = ${union ? `${union}.${id(e)}(${p})` : p}; ` : "";
          return `${p} => { ${bind}fail ${scoped(name ? [name] : [], () => expr(body))} }`;
        }, !!name)} }`;
      }
    }
    return unsupported(`unsupported combinator ${String(n.name)}`);
  }
  function finalizer(value: JsonValue | undefined): string {
    const kind = node(value).kind;
    return kind === "ServiceCall" || kind === "OperationCall" ? `defer ${expr(value)}` : `defer { ${expr(value)}; () }`;
  }
  function requireEffect(value: JsonValue | undefined): EffectType {
    return info.effectTypes.get(node(value)) ?? unsupported("effect was not checked");
  }
  function doBlock(n: Node, owned: boolean, scope = false): string {
    const statements: string[] = [];
    const bound: string[] = [];
    try {
      for (const b of arrayItems(n.bindings).map(node)) {
        const value = node(b.value);
        const raw = String(b.name ?? "_");
        if (scope && value.kind === "Combinator" && value.name === "add-finalizer") { statements.push(finalizer(arrayItems(value.args)[0])); continue; }
        if (raw === "_") { statements.push(expr(b.value)); continue; }
        const name = id(raw);
        if (scope && value.kind === "Combinator" && value.name === "acquire-release") {
          const [acquire, release] = arrayItems(value.args);
          const lambda = node(release), finalizer = node(lambda.body);
          const args = arrayItems(finalizer.args);
          const param = arrayItems(lambda.params)[0];
          if (finalizer.kind !== "ServiceCall" || args.length !== 1 || node(args[0]).kind !== "Var" ||
              node(args[0]).name !== param || locals.has(name)) {
            return unsupported("scoped release needs a fresh binding and a direct unary service call");
          }
          statements.push(`let ${name} = ${expr(acquire)}`, `defer ${id(finalizer.service)}.${id(finalizer.method)}(${name})`);
        } else {
          statements.push(`let ${name} = ${expr(b.value)}`);
        }
        if (!locals.has(name)) { locals.add(name); bound.push(name); }
      }
      if (n.body !== undefined) statements.push(expr(n.body, owned));
      else {
        const forms = arrayItems(n.forms);
        forms.forEach((form, i) => statements.push(expr(form, i === forms.length - 1 ? owned : true)));
        if (!forms.length) statements.push("()");
      }
    } finally {
      bound.forEach(name => locals.delete(name));
    }
    return block(statements);
  }
  function expr(value: JsonValue | undefined, owned = true): string {
    const outer = at;
    const span = node(value).span;
    if (isRecord(span) && typeof span.sourceId === "string" && typeof span.startOffset === "number" && typeof span.endOffset === "number") {
      at = { sourceId: span.sourceId, startOffset: span.startOffset, endOffset: span.endOffset };
    }
    // A failure leaves `at` on the innermost expression for the report.
    const code = emitExpr(value, owned);
    at = outer;
    return code;
  }
  function emitExpr(value: JsonValue | undefined, owned: boolean): string {
    const n = node(value);
    const t = valueType(n);
    switch (n.kind) {
      case "Literal":
        if (n.value === null) return "()";
        if (typeof n.value === "string") return bloodString(n.value);
        if (typeof n.value === "boolean") return String(n.value);
        if (typeof n.value === "number") return number(n.value, isFloat(n) ? tFloat : t);
        return unsupported("unsupported literal");
      case "Expr": {
        const keyword = keywordName(n);
        if (keyword !== undefined) return bloodString(keyword);
        if (node(n.source).kind === "Nil") return "()";
        return unsupported("unsupported expression");
      }
      case "Var": {
        if (n.name === "nil") return "()";
        if (n.name === "true" || n.name === "false") return String(n.name);
        const call = info.calls.get(n);
        if (n.name === "none" || n.name === "None" && !call && t && resolve(t).kind === "option") {
          const r = t && resolve(t);
          return r?.kind === "option" ? `Option<${type(r.item)}>.None` : ".None";
        }
        if (call?.kind === "tagged-constructor") return `${id(call.owner)}.${id(call.name)}(${id(`${call.owner}_${call.name}`)} {})`;
        const name = id(n.name);
        if (locals.has(name)) return clone(name, t, owned);
        if (info.constants.has(String(n.name))) return `${name}()`;
        const op = info.operations.get(String(n.name));
        if (op) return calls(name, [], op.result);
        return unsupported(`unsupported value ${String(n.name)}`);
      }
      case "Record": return record(n);
      case "Vector": {
        const r = t && resolve(t);
        const items = arrayItems(n.items).map(item => expr(item));
        if (r?.kind === "tuple") return `(${items.join(", ")})`;
        if (r?.kind !== "array") return unsupported("vector needs a checked list or tuple type");
        return items.length ? `[${items.join(", ")}]` : `Vec.new<${type(r.item)}>()`;
      }
      case "List": return application(n, owned);
      case "Pure": case "Succeed": case "Bind": return expr(n.value, owned);
      case "If": return `if ${expr(n.condition)} { ${expr(n.then, owned)} } else { ${expr(n.else, owned)} }`;
      case "When": case "Unless": return `if ${n.kind === "Unless" ? `!(${expr(n.condition)})` : expr(n.condition)} { ${expr(n.body)}; () }`;
      case "Cond": return conditional(arrayItems(n.clauses).map(node).map(c => ({ condition: c.condition, body: c.body })), info.effectTypes.get(n)?.success, owned);
      case "Match": return match(n, n.value, arrayItems(n.arms).map(node).map(a => ({ pattern: a.pattern, body: a.body })), owned);
      case "Let": case "Do": return doBlock(n, owned);
      case "ServiceCall": {
        const method = info.services.get(String(n.service))?.get(String(n.method)) ?? unsupported("unknown service operation");
        used?.add(String(n.service));
        return calls(`${id(n.service)}.${id(n.method)}`, arrayItems(n.args), method.effect);
      }
      case "OperationCall": return calls(id(n.operation), arrayItems(n.args), info.operations.get(String(n.operation))?.result);
      case "Combinator": return combinator(n, owned);
      case "Fail": {
        const error = node(n.error);
        if (error.kind === "Error") return `fail ${record(node(error.payload), { kind: "error", name: String(error.errorType) })}`;
        return `fail ${expr(n.error)}`;
      }
      case "Catch": return handle(n.body, [{ errorType: String(n.errorType), binding: String(n.binding), handler: n.handler }], owned);
      case "CatchTags":
        return handle(n.body, arrayItems(n.handlers).map(node).map(h => ({ errorType: String(h.errorType), binding: String(h.binding), handler: h.handler })), owned);
      case "CatchAll": {
        const raised = failed(node(n.body));
        if (!raised.length) return expr(n.body, owned);
        const name = n.binding === "_" || n.binding === undefined ? undefined : id(n.binding);
        const union = raised.length > 1 ? errorUnion({ kind: "union", members: raised.map(e => ({ kind: "error", name: e }) as MType) }) : undefined;
        const arms = raised.map(e => {
          const pattern = errorPattern(e, !!name);
          const bind = name ? `let ${name} = ${union ? `${union}.${id(e)}(${pattern})` : pattern}; ` : "";
          return `${pattern} => { ${bind}${scoped(name ? [name] : [], () => expr(n.handler, owned))} }`;
        });
        return `try { ${expr(n.body, owned)} } catch { ${arms.join(", ")} }`;
      }
      default: return unsupported(`unsupported expression ${String(n.kind)}`);
    }
  }

  // --------------------------------------------------------- declarations

  // Named records are registered first so structural record types reuse them.
  for (const [name, schema] of info.env.schemas) {
    if (schema.kind === "struct" && !structNames.has(fieldsKey(schema.fields))) {
      try {
        structNames.set(fieldsKey(schema.fields), id(name));
        namedStructs.push([id(name), schema.fields]);
      } catch (error) { if (!(error instanceof Unsupported)) throw error; }
    }
    const union = tagged(schema);
    if (union) for (const v of union.variants) {
      try {
        variants.set(fieldsKey(v.struct.fields), { name: id(`${name}_${v.tag}`), owner: name, tag: v.tag, discriminator: union.discriminator,
          fields: v.struct.fields.filter(f => f.name !== union.discriminator) });
      } catch (error) { if (!(error instanceof Unsupported)) throw error; }
    }
  }
  const code = program.declarations.map(decl => {
    at = decl.span ? { ...decl.span, sourceId: decl.sourceId } : undefined;
    locals.clear();
    try {
      return declaration(node(decl.payload));
    } catch (error) {
      return report(error);
    }
  });
  function declaration(d: Node): string {
    const name = String(d.name);
    switch (d.kind) {
      case "SchemaDef": {
        const schema = info.env.schemas.get(name) ?? unsupported(`unknown type ${name}`);
        if (schema.kind === "struct") return structDecl(id(name), schema.fields);
        const union = tagged(schema);
        if (!union) return `// ${id(name)} is checked in Forma and represented as ${type({ kind: "named", name })}.`;
        return [
          ...union.variants.map(v => structDecl(id(`${name}_${v.tag}`), v.struct.fields.filter(f => f.name !== union.discriminator))),
          `pub enum ${id(name)} {\n${union.variants.map(v => `    ${id(v.tag)}(${id(`${name}_${v.tag}`)})`).join("\n")}\n}`,
        ].join("\n\n");
      }
      case "ClassDef": return structDecl(id(name), info.env.classes.get(name) ?? unsupported(`unknown class ${name}`));
      case "ErrorDef": return structDecl(id(name), info.errorFields.get(name) ?? unsupported(`unknown error ${name}`));
      case "ServiceDef": {
        const methods = [...info.services.get(name)!.values()];
        return `pub service ${id(name)} {\n${methods.map(m => `    ${signature(m.name, m.params, m.effect)}`).join("\n")}\n}`;
      }
      case "LayerDef": {
        const impl = node(d.implementation);
        if (impl.kind === "Compose") {
          const members: string[] = [];
          const collect = (value: JsonValue | undefined): void => {
            const l = node(value);
            if (l.kind === "LayerRef") members.push(id(l.name));
            else if (l.kind === "LayerMerge") arrayItems(l.layers).forEach(collect);
            else if (l.kind === "LayerProvide" || l.kind === "LayerProvideMerge") { collect(l.layer); arrayItems(l.dependencies).forEach(collect); }
            else unsupported(`unsupported layer ${String(l.kind)}`);
          };
          collect(impl.layer);
          return `pub bundle ${id(name)} = { ${[...new Set(members)].join(", ")} }`;
        }
        if (impl.kind !== "Service") return unsupported("unsupported layer implementation");
        const state: string[] = [];
        const setup = arrayItems(impl.setup).map(node).map(step => {
          const value = node(step.value), binding = id(step.name);
          // A layer step is one direct call, so each initializer gets its own function.
          const init = `forma_init_${++fresh}`;
          let repr: string, body: string;
          if (value.kind === "Combinator" && value.name === "ref-make") {
            const initial = arrayItems(value.args)[0];
            repr = `std.sync.Mutex<${type(requireType(node(initial)))}>`;
            body = `std.sync.Mutex.new(${expr(initial)})`;
          } else if (value.kind === "Pure" || value.kind === "Succeed") {
            repr = type(requireType(node(value.value)));
            body = expr(value);
          } else return unsupported("layer setup needs ref-make or a pure value");
          generated.push(`priv fn ${init}() -> ${repr} {\n    ${body}\n}`);
          const line = `    let ${binding}: ${repr} = ${init}()`;
          locals.add(binding);
          state.push(binding);
          return line;
        });
        used = new Set(info.layers.get(name)?.contextServices ?? []);
        const methods = arrayItems(impl.methods).map(node).map(m => {
          const method = info.services.get(String(impl.service))!.get(String(m.name))!;
          const params = method.params.map((p, i) => ({ ...p, name: String(arrayItems(m.params)[i]) }));
          locals.clear();
          state.forEach(binding => locals.add(binding));
          params.forEach(p => locals.add(id(p.name)));
          // A layer's dependencies are stated on the layer, not on each method.
          const effect = { ...method.effect, requirements: new Map() } as EffectType;
          return `    ${signature(method.name, params, effect)} { ${expr(m.body)} }`;
        });
        const needs = [...used].filter(service => service !== impl.service).map(service => id(service));
        used = undefined;
        return `pub layer ${id(name)}: ${id(impl.service)}${needs.length ? ` needs { ${needs.join(", ")} }` : ""} {\n${[...setup, ...methods].join("\n")}\n}`;
      }
      case "ValueDef": return `pub fn ${id(name)}() -> ${type(info.constants.get(name)!)} { ${expr(d.value)} }`;
      case "FunctionDef": case "EffectDef": {
        const op = info.operations.get(name) ?? info.functions.get(name);
        if (!op) return unsupported(`missing signature for ${name}`);
        op.params.forEach(p => locals.add(id(p.name)));
        return `pub ${signature(name, op.params, op.result)} {\n    ${expr(d.body)}\n}`;
      }
      default: return unsupported(`unsupported declaration ${String(d.kind)}`);
    }
  }
  if (entry && !diagnostics.length) try {
    at = undefined;
    const result = info.operations.get(entry)?.result;
    if (!result || result.requirements.size) unsupported("entry must be a closed operation");
    const errors = [...result.errors.keys()];
    const arms = errors.map(e => {
      const pattern = errorPattern(e);
      return `        ${pattern} => ${encoder({ kind: "error", name: e })}(${pattern}),`;
    });
    const invoke = `${encoder(result.success)}(${id(entry)}()${errors.length ? "?" : ""})`;
    // A leading "!" marks a typed failure; a JSON value never starts with it.
    code.push(`priv fn forma_observe() -> str {
    ${errors.length ? `try { ${invoke} } catch {\n${arms.map(a => a.replace("=> ", `=> { let out: str = "!"; out.push(`).replace(/,$/u, "); out },")).join("\n")}\n    }` : invoke}
}`);
  } catch (error) {
    report(error);
  }
  if (diagnostics.length) return { diagnostics };
  const support = [...helpers].sort().map(name => runtime[name]!);
  return { code: [...support, ...code.filter(Boolean), ...generated].join("\n\n") + "\n", diagnostics };
}
