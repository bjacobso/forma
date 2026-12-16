import { ok } from "node:assert/strict";
import type { BootstrappedPrelude } from "../descriptor/bootstrap.js";
import {
  formatOptionPropertyName, isHoleInOptionsMap, orderedBuilderHoles, resolveEnumVariants,
} from "../descriptor/form-builders.js";
import { formatSExprMany } from "../Formatter.js";
import { camelIdentifier } from "../mechanics/naming.js";
import { parse, toSExprMany } from "../reader/parser.js";
import { Bool, Num, Str, type SExpr } from "../reader/types.js";
import { head, name, sym } from "../surface/effect.js";
import { matchFormSyntax } from "../surface/form.js";
import { resolveTypeAlias } from "../surface/type-alias.js";
import type { BuilderParityCase } from "./builder-parity.js";

export interface BuilderExampleOptions {
  readonly formName: string;
  /** The generated IR builder object, including its variant methods. */
  readonly builder: object;
  readonly optionKeyStyle?: "preserve" | "camelCase";
  /** Override generated values for a hole with domain-valid Forma literals. */
  readonly samples?: Readonly<Record<string, readonly string[]>>;
}

export interface GeneratedBuilderCase extends BuilderParityCase {
  readonly exampleIndex: number;
  readonly variation: string;
}

function read(source: string) {
  const parsed = parse(source);
  ok(!parsed.errors.length, `Cannot parse example or sample: ${source}`);
  return toSExprMany(parsed.redTree);
}

// This is deliberately a literal reader. Never evaluate a source helper
// or derive the SDK input from the elaborated payload under test.
function literal(expr: SExpr): unknown {
  switch (expr._tag) {
    case "Str": case "Bool": case "Num": return expr.value;
    case "Sym": return expr.name === "nil" ? null : expr.name.replace(/^:/, "");
    case "Vector": return expr.items.map(literal);
    case "Map": {
      const entries = expr.pairs.map(([k, v]) => {
        const key = literal(k);
        ok(typeof key === "string", "Expected a text record key");
        return [key, literal(v)] as const;
      });
      ok(new Set(entries.map(([k]) => k)).size === entries.length, "Ambiguous SDK record keys");
      return Object.fromEntries(entries);
    }
    default: throw new Error("Nonliteral input requires an explicit assertBuilderParity case");
  }
}

function candidates(t: SExpr): readonly SExpr[] {
  if (t._tag === "List" && head(t) === "Union") {
    return t.items.slice(1).filter(x => x._tag === "Str" || name(x)?.startsWith(":"));
  }
  switch (name(t)) {
    case "Bool": return [Bool(false, t.loc), Bool(true, t.loc)];
    case "String": return [Str("", t.loc)];
    case "Int": return [Num(0, t.loc)];
    default: return [];
  }
}

/** One change at a time, preserving setup declarations and every original example. */
export function generateBuilderParityCases(
  prelude: BootstrappedPrelude,
  { formName, builder, optionKeyStyle, samples = {} }: BuilderExampleOptions,
): GeneratedBuilderCase[] {
  const descriptor = prelude.descriptions.get(formName);
  ok(descriptor?.surface && descriptor.examples?.length, `Missing surface examples for ${formName}`);
  const spec = descriptor.surface;
  ok(!spec.pattern.some(p => name(p) === "..."), "Repeated children require explicit assertBuilderParity cases");
  const option = (k: string) => isHoleInOptionsMap(spec.pattern, k);
  const variant = resolveEnumVariants(descriptor, false).enumHole?.[0];
  const holes = orderedBuilderHoles(spec, variant);
  const cases: GeneratedBuilderCase[] = [];
  for (const k of Object.keys(samples)) ok(spec.holes.has(k), `Unknown sample hole ${formName}.${k}`);

  for (const [exampleIndex, source] of descriptor.examples.entries()) {
    const program = read(source);
    const targets = program.filter(expr => head(expr) === formName);
    const target = targets[0];
    ok(targets.length === 1 && target?._tag === "List", `Expected one top-level ${formName} in example ${exampleIndex}`);
    const declarationIndex = program.indexOf(target);
    const bindings = matchFormSyntax(spec, target);
    const seen = new Set<string>();
    function add(call: SExpr, variation: string) {
      const key = formatSExprMany([call]);
      if (seen.has(key)) return;
      seen.add(key);
      const values = matchFormSyntax(spec, call);
      const tag = variant && values.get(variant);
      ok(!variant || tag, `Missing variant ${variant} for ${formName}`);
      const method = tag ? camelIdentifier(String(literal(tag))) : "make";
      ok(Object.hasOwn(builder, method), `Missing ${formName} builder method ${method}`);
      const make = Reflect.get(builder, method);
      ok(typeof make === "function", `Expected callable ${formName}.${method}`);
      const args: unknown[] = [];
      const options: [string, unknown][] = [];
      for (const [k, t] of holes) {
        const v = values.get(k);
        if (v) {
          const type = resolveTypeAlias(head(t) === "Option" && t._tag === "List" ? t.items[1]! : t, spec.types);
          ok(!["Expr", "Syntax", "RuntimeExpr"].includes(head(type) ?? name(type) ?? ""),
            `${formName}.${k} requires an explicit assertBuilderParity case`);
        }
        if (!option(k)) args.push(v && literal(v));
        else if (v) options.push([formatOptionPropertyName(k, optionKeyStyle), literal(v)]);
      }
      if (options.length) args.push(Object.fromEntries(options));
      cases.push({
        source: call === target ? source : formatSExprMany(program.map(e => e === target ? call : e)),
        formName, declarationIndex, exampleIndex, variation,
        build: () => Reflect.apply(make, builder, args),
      });
    }
    add(target, "original");
    for (const [k, t] of spec.holes) {
      const current = bindings.get(k);
      const optional = t._tag === "List" && head(t) === "Option";
      const inner = resolveTypeAlias(optional ? t.items[1]! : t, spec.types);
      const at = current ? target.items.indexOf(current) : -1;
      if (optional && option(k) && current) {
        add({ ...target, items: target.items.filter((_, i) => i !== at && i !== at - 1) }, `${k}: absent`);
      }
      const values = Object.hasOwn(samples, k) ? samples[k]!.map(sample => {
        const parsed = read(sample);
        ok(parsed.length === 1, `Expected one literal for ${k}`);
        return parsed[0]!;
      }) : optional || head(inner) === "Union" ? candidates(inner) : [];
      for (const value of values) {
        const items = [...target.items];
        if (current) items[at] = value;
        else {
          ok(option(k) && spec.pattern.at(-1)?._tag === "Map", `Cannot insert ${k} in ${formName}`);
          items.push(sym(target, ":" + k), value);
        }
        add({ ...target, items }, `${k}: ${formatSExprMany([value]).trim()}`);
      }
    }
  }
  return cases;
}
