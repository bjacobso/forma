/** Source backend for the closed, first-order subset of checked programs. */
import type { JsonValue } from "../artifact/artifact.js";
import type { CheckedEffectProgram, CheckedEffectSourceSpan, EffectType } from "./checked-contract.js";
import { arrayItems, isRecord, requirementService, type MField, type MType } from "./types.js";

type Node = Readonly<Record<string, JsonValue>>;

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
  let at: TargetDiagnostic["span"];
  function unsupported(reason: string): never {
    throw new Unsupported(`Blood target: ${reason}`);
  }
  function report(error: unknown): string {
    if (!(error instanceof Unsupported)) throw error;
    diagnostics.push({ code: "target/unsupported", severity: "error", target: "blood", message: error.message, span: at });
    return "";
  }
  function node(value: JsonValue | undefined): Node {
    return isRecord(value) ? value : unsupported("expected a checked expression");
  }
  function id(value: unknown): string {
    if (value === "__repl" && entry === value) return "forma_entry";
    if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(value) || /^forma[_-]/u.test(value)) {
      return unsupported(`unsupported identifier ${String(value)}`);
    }
    const name = value.replaceAll("-", "_");
    if (names.has(name) && names.get(name) !== value) unsupported(`identifier collision: ${name}`);
    names.set(name, value);
    return name;
  }
  function type(t: MType): string {
    if (t.kind === "option") return `Option<${type(t.item)}>`;
    if (t.kind === "named" && !t.args?.length) {
      const schema = info.env.schemas.get(t.name);
      if (schema?.kind === "brand") return type(schema.base);
      if (schema?.kind === "union" && schema.members.every(m => m.kind === "literal" && typeof m.value === "string")) return "str";
      return id(t.name);
    }
    if (t.kind === "prim" && !t.refine) {
      switch (t.name) {
        case "Int": return "i64";
        case "Bool": return "bool";
        case "String": return "str";
        case "Unit": return "()";
      }
    }
    return unsupported(`unsupported type ${t.kind === "prim" ? t.name : t.kind}`);
  }
  function fields(xs: readonly MField[]): string {
    return xs.map(f => {
      if (f.optional) unsupported(`unsupported optional field ${f.name}`);
      const rename = id(f.name) === f.name ? "" : `@std.Json(rename: ${bloodString(f.name)}) `;
      return `${rename}pub ${id(f.name)}: ${type(f.type)}`;
    }).join(", ");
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
  function key(value: JsonValue | undefined): string {
    const name = node(node(value).source).name;
    return typeof name === "string" && name.startsWith(":") ? id(name.slice(1)) : unsupported("expected a keyword field");
  }
  function record(n: Node, name: string): string {
    return `${id(name)} { ${arrayItems(n.entries).map(node).map(e => `${key(e.key)}: ${expr(e.value)}`).join(", ")} }`;
  }
  const locals = new Set<string>();
  function bindings(pairs: readonly { name: string; value: JsonValue | undefined }[], body: JsonValue | undefined, scoped = false): string {
    const saved = new Set(locals);
    const statements = pairs.map(b => {
      const name = id(b.name);
      const value = node(b.value);
      if (scoped && value.kind === "Combinator" && value.name === "acquire-release") {
        const [acquire, release] = arrayItems(value.args);
        const lambda = node(release), finalizer = node(lambda.body);
        const args = arrayItems(finalizer.args);
        const param = arrayItems(lambda.params)[0];
        if (finalizer.kind !== "ServiceCall" || args.length !== 1 || node(args[0]).kind !== "Var" ||
            node(args[0]).name !== param || name === "_" || locals.has(name)) {
          return unsupported("scoped release needs a fresh binding and a direct unary service call");
        }
        const rhs = expr(acquire);
        locals.add(name);
        return `let ${name} = ${rhs}; defer ${id(finalizer.service)}.${id(finalizer.method)}(${name})`;
      }
      const rhs = expr(b.value);
      locals.add(name);
      return `let ${name} = ${rhs}`;
    });
    const result = expr(body);
    locals.clear();
    saved.forEach(v => locals.add(v));
    return `{ ${[...statements, result].join("; ")} }`;
  }
  let arithmetic = false;
  function call(name: string, args: readonly JsonValue[], result?: EffectType): string {
    return `${name}(${args.map(arg => expr(arg, false)).join(", ")})${result?.errors.size ? "?" : ""}`;
  }
  function matchOption(value: JsonValue | undefined, arms: readonly Node[]): string {
    const subject = expr(value, false);
    const cases = arms.map(arm => {
      const pattern = node(arm.pattern);
      if (pattern.name === "None" || pattern.name === "Option.None") return `.None => ${expr(arm.body)}`;
      const [tag, binder] = arrayItems(pattern.items);
      if (node(tag).name !== "Some" && node(tag).name !== "Option.Some") unsupported("expected an Option pattern");
      const name = id(node(binder).name);
      const shadow = locals.has(name);
      locals.add(name);
      const result = expr(arm.body);
      if (!shadow) locals.delete(name);
      return `.Some(${name}) => ${result}`;
    });
    return `match ${subject} { ${cases.join(", ")} }`;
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
    const t = info.valueTypes.get(n);
    // A returned value or a stored field must outlive its lender. Calls and
    // projections can read directly through a borrow. Scalars are Copy.
    const copy = owned && (t?.kind === "option" || t?.kind === "named" || (t?.kind === "prim" && t.name === "String")) ? ".clone()" : "";
    switch (n.kind) {
      case "Literal":
        if (typeof n.value === "string") return bloodString(n.value);
        if (typeof n.value === "boolean" || Number.isSafeInteger(n.value)) return String(n.value);
        return unsupported("expected a safe integer, string or boolean");
      case "Var": {
        if (n.name === "nil") return "()";
        if (n.name === "none") return ".None";
        const name = id(n.name);
        if (!locals.has(name) && info.constants.has(String(n.name))) return `${name}()`;
        const op = info.operations.get(String(n.name));
        if (!locals.has(name) && op) return call(name, [], op.result);
        return name + copy;
      }
      case "Pure": case "Succeed": return expr(n.value);
      case "If": return `if ${expr(n.condition)} { ${expr(n.then)} } else { ${expr(n.else)} }`;
      case "Let": case "Do": {
        if (!n.body || n.forms) return unsupported("expected a single binding body");
        return bindings(arrayItems(n.bindings).map(node).map(b => ({ name: String(b.name), value: b.value })), n.body);
      }
      case "Record": {
        const expected = info.valueTypes.get(n);
        if (expected?.kind !== "named") return unsupported("record needs a named type");
        return record(n, expected.name);
      }
      case "Match": return matchOption(n.value, arrayItems(n.arms).map(node));
      case "List": {
        const [head, ...args] = arrayItems(n.items);
        const op = node(head).name;
        const resolved = info.calls.get(n);
        if (resolved?.kind === "function") return call(id(resolved.name), args);
        if (resolved?.kind === "brand") return expr(args[0]);
        if (op === "some" && args.length === 1) return `.Some(${expr(args[0])})`;
        if (op === "match" && args.length === 5) {
          return matchOption(args[0], [{ pattern: args[1]!, body: args[2]! }, { pattern: args[3]!, body: args[4]! }]);
        }
        if (op === "let" && args.length === 2) {
          const items = arrayItems(node(args[0]).items);
          return bindings(items.flatMap((item, i) => i % 2 ? [] : [{ name: String(node(item).name), value: items[i + 1] }]), args[1]);
        }
        if (resolved?.kind === "get" && resolved.access === "field") return `${expr(args[0], false)}.${key(args[1])}${copy}`;
        if (resolved?.kind === "assoc" && resolved.access === "field" && args.length === 3) {
          // Update an owned copy; the borrowed argument remains available.
          return `{ let forma_copy = ${expr(args[0], false)}.clone(); forma_copy.${key(args[1])} = ${expr(args[2])}; move forma_copy }`;
        }
        if (op === "if" && args.length === 3) return `if ${expr(args[0])} { ${expr(args[1])} } else { ${expr(args[2])} }`;
        if (op === "not" && args.length === 1) return `!(${expr(args[0])})`;
        if (typeof op === "string" && args.length === 2) {
          if (["+", "-", "*"].includes(op) && resolved?.kind === "arithmetic") {
            arithmetic = true;
            return `forma_int(${expr(args[0])} ${op} ${expr(args[1])})`;
          }
          if (["=", "!=", "<", "<=", ">", ">=", "and", "or"].includes(op)) {
            const token = op === "=" ? "==" : op === "and" ? "&&" : op === "or" ? "||" : op;
            return `(${expr(args[0])} ${token} ${expr(args[1])})`;
          }
        }
        return unsupported(`unsupported call ${String(op)}`);
      }
      case "ServiceCall": {
        const method = info.services.get(String(n.service))?.get(String(n.method));
        if (!method) return unsupported("unknown service operation");
        return call(`${id(n.service)}.${id(n.method)}`, arrayItems(n.args), method.effect);
      }
      case "OperationCall": return call(id(n.operation), arrayItems(n.args), info.operations.get(String(n.operation))?.result);
      case "Combinator": {
        const args = arrayItems(n.args);
        if (n.name === "retry" && node(args[0]).kind === "ServiceCall") {
          const opts = arrayItems(n.options).map(node);
          const times = node(opts[0]?.value).value;
          if (opts.length !== 1 || opts[0]?.key !== "times" || typeof times !== "number" ||
              !Number.isInteger(times) || times < 0 || times > 16) unsupported("retry needs a literal :times from 0 to 16");
          const invoke = expr(args[0]);
          if (!invoke.endsWith("?")) return invoke;
          return `(${(invoke.slice(0, -1) + " ?? ").repeat(times)}${invoke})`;
        }
        if (n.name === "scoped") {
          const block = node(args[0]);
          if (block.kind !== "Do" || !block.body || block.forms) return unsupported("scoped needs a do! block");
          return bindings(arrayItems(block.bindings).map(node).map(b => ({ name: String(b.name), value: b.value })), block.body, true);
        }
        if (n.name !== "provide" || args.length !== 2 || node(args[1]).kind !== "Var") return unsupported(`unsupported combinator ${String(n.name)}`);
        return `provide { ${id(node(args[1]).name)} } { ${expr(args[0])} }`;
      }
      case "Fail": {
        const error = node(n.error);
        if (error.kind !== "Error") return unsupported("expected a tagged error");
        return `fail ${record(node(error.payload), String(error.errorType))}`;
      }
      case "Catch": {
        const error = id(n.errorType), name = id(n.binding);
        const fields = info.errorFields.get(String(n.errorType));
        if (!fields) return unsupported(`unknown error ${error}`);
        const pattern = `${error} { ${fields.map(f => id(f.name)).join(", ")} }`;
        const body = expr(n.body);
        const shadow = locals.has(name);
        locals.add(name);
        const handler = expr(n.handler);
        if (!shadow) locals.delete(name);
        const forward = (info.effectTypes.get(node(n.body))?.errors.size ?? 1) > 1 ? ", _ => ?" : "";
        return `try { ${body} } catch { ${pattern} => { let ${name} = ${pattern}; ${handler} }${forward} }`;
      }
      default: return unsupported(`unsupported expression ${String(n.kind)}`);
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
      case "SchemaDef": case "ErrorDef": {
        const schema = info.env.schemas.get(name);
        if (d.kind === "SchemaDef" && (schema?.kind === "brand" || schema?.kind === "union")) {
          const repr = type({ kind: "named", name });
          if (repr === id(name)) return unsupported(`unsupported union ${name}`);
          return `// ${id(name)} is checked in Forma and represented as ${repr}.`;
        }
        const fs = d.kind === "ErrorDef" ? info.errorFields.get(name) : schema?.kind === "struct" ? schema.fields : undefined;
        if (!fs) return unsupported(`expected a closed record for ${name}`);
        return `@derive(std.Json, Eq)\npub struct ${id(name)} { ${fields(fs)} }`;
      }
      case "ServiceDef": {
        const methods = [...info.services.get(name)!.values()];
        return `pub service ${id(name)} {\n${methods.map(m => `    ${signature(m.name, m.params, m.effect)}`).join("\n")}\n}`;
      }
      case "LayerDef": {
        const impl = node(d.implementation);
        if (impl.kind !== "Service" || arrayItems(impl.setup).length || info.layers.get(name)?.contextServices.length) {
          return unsupported("only stateless service layers are supported");
        }
        const methods = arrayItems(impl.methods).map(node).map(m => {
          const method = info.services.get(String(impl.service))!.get(String(m.name))!;
          const params = method.params.map((p, i) => ({ ...p, name: String(arrayItems(m.params)[i]) }));
          locals.clear();
          params.forEach(p => locals.add(id(p.name)));
          return `    ${signature(method.name, params, method.effect)} { ${expr(m.body)} }`;
        });
        return `pub layer ${id(name)}: ${id(impl.service)} {\n${methods.join("\n")}\n}`;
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
  if (arithmetic) code.unshift(`priv fn forma_int(n: i64) -> i64 {
    assert n >= -9007199254740991 && n <= 9007199254740991
    n
}`);
  if (entry && !diagnostics.length) try {
    at = undefined;
    const result = info.operations.get(entry)?.result;
    if (!result || result.requirements.size) unsupported("entry must be a closed operation");
    const errors = [...result.errors.keys()];
    const arms = errors.map(e => {
      const bind = info.errorFields.get(e)!.map(f => id(f.name)).join(", ");
      const pattern = `${id(e)} { ${bind} }`;
      return `        ${pattern} => "${id(e)}:\${std.json.encode(${pattern})}",`;
    });
    const invoke = `std.json.encode(${id(entry)}()${errors.length ? "?" : ""})`;
    code.push(`priv fn forma_observe() -> str {
    ${errors.length ? `try { ${invoke} } catch {\n${arms.join("\n")}\n    }` : invoke}
}`);
  } catch (error) {
    report(error);
  }
  return diagnostics.length ? { diagnostics } : { code: code.join("\n\n") + "\n", diagnostics };
}
