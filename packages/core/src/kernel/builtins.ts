/**
 * RFC 0022 Stage 1: Kernel-owned fixed builtin signature table.
 *
 * The trusted kernel never trusts arbitrary `externals` declared by an
 * elaborator. Every external in a `KernelModule` must name an entry in
 * `KERNEL_BUILTINS` and supply a `KernelType` that is a valid instance of
 * its fixed signature.
 *
 * This module deliberately imports ZERO inference-engine internals (`../type/*`);
 * a dedicated test verifies that `KERNEL_BUILTINS` stays in sync with
 * `builtinScheme` and `Builtins.builtinContracts`.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import { builtinSpecs, type BuiltinType, type Signature } from "../builtins/spec.js";
import {
  KApp,
  KBool,
  KCon,
  KEffect,
  KFloat,
  KForall,
  KFun,
  KInt,
  KKeyword,
  KList,
  KRecord,
  KSkolem,
  KString,
  KUnion,
  KVar,
  KVariant,
  type KernelType,
  type KernelTypeDecl,
} from "./types.js";

// ---------------------------------------------------------------------------
// Builtin Signature Model
// ---------------------------------------------------------------------------

export type KernelBuiltinRule =
  | {
      /** Fixed-arity (or constant) monomorphic or polymorphic signature. */
      readonly kind: "scheme";
      readonly tvars: readonly string[];
      /** Subset of `tvars` constrained to `$Numeric` (`KInt` or `KFloat`). */
      readonly numericVars?: readonly string[] | undefined;
      readonly type: KernelType;
    }
  | {
      /** Variadic function taking `minArity`+ args of any supported type -> fixed `ret`. */
      readonly kind: "variadic-any";
      readonly minArity: number;
      readonly ret: KernelType;
    }
  | {
      /** Variadic function taking `minArity`+ args of `param` -> fixed `ret`. */
      readonly kind: "variadic-fixed";
      readonly minArity: number;
      readonly param: KernelType;
      readonly ret: KernelType;
    }
  | {
      /** Homogeneous variadic list constructor: `(a, ..., a) -> List<a>`. */
      readonly kind: "variadic-list";
    };

export interface KernelBuiltinSignature {
  readonly name: string;
  readonly source: "builtin-scheme" | "core-intrinsic";
  readonly display: string;
  readonly rule: KernelBuiltinRule;
}

// ---------------------------------------------------------------------------
// Fixed Builtin Table (Zero `../type/*` imports)
// ---------------------------------------------------------------------------

// Compile only the closed, trusted signatures, never inferred types, call-site
// overloads or evaluator arities. Fail closed on any unrecognised type.
function kernelType(type: BuiltinType): KernelType {
  if (typeof type === "object") {
    if ("params" in type) return KFun(type.params.map(kernelType), kernelType(type.result));
    const args = type.args.map(kernelType);
    if (type.con === "List" && args.length === 1) return KList(args[0]!);
    if (type.con === "Effect" && args.length === 1) return KEffect(args[0]!, [], []);
    if (type.con === "Option" || type.con === "Result") return KApp(type.con, args);
  } else {
    switch (type) {
      case "Int": return KInt;
      case "Float": return KFloat;
      case "String": return KString;
      case "Bool": return KBool;
      case "Keyword": return KKeyword;
      case "a": case "b": case "e": return KVar(type);
      case "Unknown": case "Never": case "Symbol": return KCon(type);
    }
  }
  throw new Error(`Unsupported trusted builtin type: ${JSON.stringify(type)}`);
}

function displayType(type: BuiltinType): string {
  if (typeof type === "string") return type;
  if ("params" in type) return `(${type.params.map(displayType).join(", ")}) -> ${displayType(type.result)}`;
  const args = type.args.map(displayType);
  if (type.con === "Effect") args.push("[]", "[]");
  return `${type.con}<${args.join(", ")}>`;
}

function compileSignature(sig: Signature): Pick<KernelBuiltinSignature, "display" | "rule"> {
  const { params, result, rest, numeric } = sig;
  if (rest) {
    const ret = kernelType(result);
    if (rest.kernel === "homogeneous-list" && !params.length &&
        ret._tag === "KList" && ret.elem._tag === "KVar" && ret.elem.name === rest.type) {
      return { display: "forall a. (a, ..., a) -> List<a>", rule: { kind: "variadic-list" } };
    }
    if (rest.kernel === "any" && !params.length) {
      return { display: `(...any) -> ${displayType(result)}`, rule: { kind: "variadic-any", minArity: 0, ret } };
    }
    if (rest.kernel === "fixed" && params.length === 1 && params[0] === rest.type) {
      return {
        display: `(Unknown, ...Unknown) -> ${displayType(result)}`,
        rule: { kind: "variadic-fixed", minArity: 1, param: kernelType(rest.type), ret },
      };
    }
    throw new Error("Unsupported variadic kernel signature");
  }
  const tvars = Object.keys(sig.variables ?? {});
  const constraint = numeric ? ` [$Numeric ${numeric}]` : "";
  const prefix = tvars.length ? `forall ${tvars.join(" ")}${constraint}. ` : "";
  const type = sig.constant ? result : sig;
  return {
    display: prefix + displayType(type),
    rule: { kind: "scheme", tvars, ...(numeric && { numericVars: [numeric] }), type: kernelType(type) },
  };
}

const entries = new Map<string, KernelBuiltinSignature>();
for (const [name, spec] of builtinSpecs) {
  if (spec.kernel === "outside-core") continue;
  if (!spec.signature) throw new Error(`Missing trusted builtin signature for ${name}`);
  entries.set(name, { name, source: spec.kernel, ...compileSignature(spec.signature) });
}
export const KERNEL_BUILTINS: ReadonlyMap<string, KernelBuiltinSignature> = entries;

// Only canonical constructors belong in the ADTs; qualified names are aliases.
function builtinAdt(name: string, constructors: readonly string[]): KernelTypeDecl {
  const ctors = constructors.map((ctor) => {
    const sig = builtinSpecs.get(ctor)!.signature!;
    return { name: ctor, tvars: Object.keys(sig.variables!), fields: sig.params.map(kernelType), returnType: kernelType(sig.result) };
  });
  return { _tag: "KTypeDecl", name, typeParams: ctors[0]!.tvars, constructors: ctors };
}

export const KERNEL_BUILTIN_TYPE_DECLS: readonly KernelTypeDecl[] = [
  builtinAdt("Option", ["Some", "None"]),
  builtinAdt("Result", ["Ok", "Err"]),
];

export function getKernelBuiltin(name: string): KernelBuiltinSignature | undefined {
  return KERNEL_BUILTINS.get(name);
}

// ---------------------------------------------------------------------------
// Instance Verification (Zero HM Unification, Fail-Closed)
// ---------------------------------------------------------------------------

function normalizeList(t: KernelType): KernelType {
  if (t._tag === "KApp" && t.con === "List" && t.args.length === 1) {
    return KList(t.args[0]!);
  }
  return t;
}

function isNumericKernelType(t: KernelType): boolean {
  return t._tag === "KInt" || t._tag === "KFloat";
}

function sameStringSet(xs: readonly string[], ys: readonly string[]): boolean {
  const sx = new Set(xs);
  const sy = new Set(ys);
  if (sx.size !== sy.size) return false;
  for (const x of sx) if (!sy.has(x)) return false;
  return true;
}

function containsUnsupported(t: KernelType): boolean {
  switch (t._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KKeyword":
    case "KBool":
    case "KUnit":
    case "KVar":
    case "KSkolem":
    case "KCon":
    case "KLiteral":
      return false;
    case "KUnsupported":
      return true;
    case "KList":
      return containsUnsupported(t.elem);
    case "KApp":
      return t.args.some(containsUnsupported);
    case "KRecord":
      return t.fields.some((f) => containsUnsupported(f.type));
    case "KVariant":
      return t.cases.some((c) => containsUnsupported(c.payload));
    case "KFun":
      return t.params.some(containsUnsupported) || containsUnsupported(t.ret);
    case "KForall":
      return containsUnsupported(t.body);
    case "KEffect":
      return containsUnsupported(t.success);
    case "KUnion":
      return t.members.some(containsUnsupported);
  }
}

function replaceVars(t: KernelType, subst: ReadonlyMap<string, KernelType>): KernelType {
  if (subst.size === 0) return t;
  switch (t._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KKeyword":
    case "KBool":
    case "KUnit":
    case "KSkolem":
    case "KCon":
    case "KLiteral":
    case "KUnsupported":
      return t;
    case "KVar":
      return subst.get(t.name) ?? t;
    case "KList":
      return KList(replaceVars(t.elem, subst));
    case "KApp":
      return KApp(t.con, t.args.map((arg) => replaceVars(arg, subst)));
    case "KRecord":
      return KRecord(t.fields.map((f) => ({ label: f.label, type: replaceVars(f.type, subst) })));
    case "KVariant":
      return KVariant(
        t.cases.map((c) => ({ tag: c.tag, payload: replaceVars(c.payload, subst) })),
        t.tail,
      );
    case "KFun":
      return KFun(
        t.params.map((p) => replaceVars(p, subst)),
        replaceVars(t.ret, subst),
      );
    case "KForall": {
      const next = new Map(subst);
      for (const v of t.tvars) next.delete(v);
      return KForall(t.tvars, replaceVars(t.body, next));
    }
    case "KEffect":
      return KEffect(replaceVars(t.success, subst), t.errors, t.requirements);
    case "KUnion":
      return KUnion(t.members.map((m) => replaceVars(m, subst)));
  }
}

/** Exact structural equality for instance matching (no wildcard Unknown, no KUnsupported equality). */
function strictKernelEqual(left: KernelType, right: KernelType): boolean {
  const a = normalizeList(left);
  const b = normalizeList(right);
  if (a._tag !== b._tag) return false;
  switch (a._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KKeyword":
    case "KBool":
    case "KUnit":
      return true;
    case "KUnsupported":
      return false;
    case "KVar":
      return a.name === (b as Extract<KernelType, { _tag: "KVar" }>).name;
    case "KSkolem":
      return a.id === (b as Extract<KernelType, { _tag: "KSkolem" }>).id;
    case "KCon":
      return a.name === (b as Extract<KernelType, { _tag: "KCon" }>).name;
    case "KList":
      return strictKernelEqual(a.elem, (b as Extract<KernelType, { _tag: "KList" }>).elem);
    case "KApp": {
      const ba = b as Extract<KernelType, { _tag: "KApp" }>;
      return (
        a.con === ba.con &&
        a.args.length === ba.args.length &&
        a.args.every((arg, i) => strictKernelEqual(arg, ba.args[i]!))
      );
    }
    case "KRecord": {
      const br = b as Extract<KernelType, { _tag: "KRecord" }>;
      if (a.fields.length !== br.fields.length) return false;
      const bMap = new Map(br.fields.map((f) => [f.label, f.type]));
      if (bMap.size !== br.fields.length) return false;
      const seen = new Set<string>();
      for (const f of a.fields) {
        if (seen.has(f.label)) return false;
        seen.add(f.label);
        const bt = bMap.get(f.label);
        if (!bt || !strictKernelEqual(f.type, bt)) return false;
      }
      return true;
    }
    case "KVariant": {
      const bv = b as Extract<KernelType, { _tag: "KVariant" }>;
      if ((a.tail ?? undefined) !== (bv.tail ?? undefined)) return false;
      if (a.cases.length !== bv.cases.length) return false;
      const bMap = new Map(bv.cases.map((c) => [c.tag, c.payload]));
      if (bMap.size !== bv.cases.length) return false;
      const seen = new Set<string>();
      for (const c of a.cases) {
        if (seen.has(c.tag)) return false;
        seen.add(c.tag);
        const bt = bMap.get(c.tag);
        if (!bt || !strictKernelEqual(c.payload, bt)) return false;
      }
      return true;
    }
    case "KFun": {
      const bf = b as Extract<KernelType, { _tag: "KFun" }>;
      return (
        a.params.length === bf.params.length &&
        a.params.every((p, i) => strictKernelEqual(p, bf.params[i]!)) &&
        strictKernelEqual(a.ret, bf.ret)
      );
    }
    case "KForall": {
      const bf = b as Extract<KernelType, { _tag: "KForall" }>;
      if (a.tvars.length !== bf.tvars.length) return false;
      const rename = new Map<string, KernelType>();
      for (let i = 0; i < a.tvars.length; i++) {
        rename.set(bf.tvars[i]!, KVar(a.tvars[i]!));
      }
      return strictKernelEqual(a.body, replaceVars(bf.body, rename));
    }
    case "KEffect": {
      const be = b as Extract<KernelType, { _tag: "KEffect" }>;
      return (
        strictKernelEqual(a.success, be.success) &&
        sameStringSet(a.errors, be.errors) &&
        sameStringSet(a.requirements, be.requirements)
      );
    }
    case "KLiteral": {
      const bl = b as Extract<KernelType, { _tag: "KLiteral" }>;
      return a.kind === bl.kind && a.value === bl.value;
    }
    case "KUnion": {
      const bu = b as Extract<KernelType, { _tag: "KUnion" }>;
      if (a.members.length !== bu.members.length) return false;
      const used = new Array<boolean>(bu.members.length).fill(false);
      for (const ma of a.members) {
        const idx = bu.members.findIndex((mb, i) => !used[i] && strictKernelEqual(ma, mb));
        if (idx < 0) return false;
        used[idx] = true;
      }
      return true;
    }
  }
}

function matchSchemePattern(
  pattern: KernelType,
  target: KernelType,
  patternVars: ReadonlySet<string>,
  bindings: Map<string, KernelType>,
): boolean {
  const p = normalizeList(pattern);
  const t = normalizeList(target);

  if (p._tag === "KVar" && patternVars.has(p.name)) {
    const existing = bindings.get(p.name);
    if (existing) return strictKernelEqual(existing, t);
    bindings.set(p.name, t);
    return true;
  }

  if (p._tag !== t._tag) return false;

  switch (p._tag) {
    case "KInt":
    case "KFloat":
    case "KString":
    case "KKeyword":
    case "KBool":
    case "KUnit":
      return true;
    case "KUnsupported":
      return false;
    case "KVar":
      return p.name === (t as Extract<KernelType, { _tag: "KVar" }>).name;
    case "KSkolem":
      return p.id === (t as Extract<KernelType, { _tag: "KSkolem" }>).id;
    case "KCon":
      return p.name === (t as Extract<KernelType, { _tag: "KCon" }>).name;
    case "KList":
      return matchSchemePattern(p.elem, (t as Extract<KernelType, { _tag: "KList" }>).elem, patternVars, bindings);
    case "KApp": {
      const ta = t as Extract<KernelType, { _tag: "KApp" }>;
      return (
        p.con === ta.con &&
        p.args.length === ta.args.length &&
        p.args.every((arg, i) => matchSchemePattern(arg, ta.args[i]!, patternVars, bindings))
      );
    }
    case "KRecord": {
      const tr = t as Extract<KernelType, { _tag: "KRecord" }>;
      if (p.fields.length !== tr.fields.length) return false;
      const tMap = new Map(tr.fields.map((f) => [f.label, f.type]));
      if (tMap.size !== tr.fields.length) return false;
      const seen = new Set<string>();
      for (const f of p.fields) {
        if (seen.has(f.label)) return false;
        seen.add(f.label);
        const tt = tMap.get(f.label);
        if (!tt || !matchSchemePattern(f.type, tt, patternVars, bindings)) return false;
      }
      return true;
    }
    case "KVariant": {
      const tv = t as Extract<KernelType, { _tag: "KVariant" }>;
      if ((p.tail ?? undefined) !== (tv.tail ?? undefined)) return false;
      if (p.cases.length !== tv.cases.length) return false;
      const tMap = new Map(tv.cases.map((c) => [c.tag, c.payload]));
      if (tMap.size !== tv.cases.length) return false;
      const seen = new Set<string>();
      for (const c of p.cases) {
        if (seen.has(c.tag)) return false;
        seen.add(c.tag);
        const tt = tMap.get(c.tag);
        if (!tt || !matchSchemePattern(c.payload, tt, patternVars, bindings)) return false;
      }
      return true;
    }
    case "KFun": {
      const tf = t as Extract<KernelType, { _tag: "KFun" }>;
      return (
        p.params.length === tf.params.length &&
        p.params.every((arg, i) => matchSchemePattern(arg, tf.params[i]!, patternVars, bindings)) &&
        matchSchemePattern(p.ret, tf.ret, patternVars, bindings)
      );
    }
    case "KForall": {
      const tf = t as Extract<KernelType, { _tag: "KForall" }>;
      if (p.tvars.length !== tf.tvars.length) return false;
      const nextPatternVars = new Set(patternVars);
      for (const v of p.tvars) nextPatternVars.delete(v);
      const rename = new Map<string, KernelType>();
      for (let i = 0; i < p.tvars.length; i++) {
        rename.set(tf.tvars[i]!, KVar(p.tvars[i]!));
      }
      return matchSchemePattern(p.body, replaceVars(tf.body, rename), nextPatternVars, bindings);
    }
    case "KEffect": {
      const te = t as Extract<KernelType, { _tag: "KEffect" }>;
      return (
        matchSchemePattern(p.success, te.success, patternVars, bindings) &&
        sameStringSet(p.errors, te.errors) &&
        sameStringSet(p.requirements, te.requirements)
      );
    }
    case "KLiteral": {
      const tl = t as Extract<KernelType, { _tag: "KLiteral" }>;
      return p.kind === tl.kind && p.value === tl.value;
    }
    case "KUnion": {
      const tu = t as Extract<KernelType, { _tag: "KUnion" }>;
      if (p.members.length !== tu.members.length) return false;
      return p.members.every((pm, i) => matchSchemePattern(pm, tu.members[i]!, patternVars, bindings));
    }
  }
}

/**
 * Verify that `candidate` is a sound instance of `sig` (either monomorphic or
 * universally quantified via `KForall`, with all `$Numeric` variables
 * instantiated to `Int` or `Float`).
 */
export function isBuiltinInstance(
  sig: KernelBuiltinSignature,
  candidate: KernelType,
): boolean {
  if (containsUnsupported(candidate)) return false;

  // Skolemize any top-level KForall binders on `candidate` so polymorphic
  // externals are accepted only when every quantified variable behaves rigidly
  // and cannot satisfy `$Numeric`.
  let target: KernelType = candidate;
  let skolemIdx = 0;
  while (target._tag === "KForall") {
    const skSubst = new Map<string, KernelType>();
    for (const v of target.tvars) {
      skSubst.set(v, KSkolem(`\0builtin-forall:${skolemIdx++}:${v}`, v));
    }
    target = replaceVars(target.body, skSubst);
  }

  const rule = sig.rule;
  switch (rule.kind) {
    case "scheme": {
      const patternVars = new Set(rule.tvars);
      const bindings = new Map<string, KernelType>();
      if (!matchSchemePattern(rule.type, target, patternVars, bindings)) {
        return false;
      }
      if (rule.numericVars) {
        for (const nv of rule.numericVars) {
          const bound = bindings.get(nv);
          if (!bound || !isNumericKernelType(bound)) return false;
        }
      }
      return true;
    }

    case "variadic-any": {
      if (target._tag !== "KFun") return false;
      if (target.params.length < rule.minArity) return false;
      return strictKernelEqual(target.ret, rule.ret);
    }

    case "variadic-fixed": {
      if (target._tag !== "KFun") return false;
      if (target.params.length < rule.minArity) return false;
      return (
        target.params.every((p) => strictKernelEqual(p, rule.param)) &&
        strictKernelEqual(target.ret, rule.ret)
      );
    }

    case "variadic-list": {
      if (target._tag !== "KFun") return false;
      const ret = normalizeList(target.ret);
      if (ret._tag !== "KList") return false;
      return target.params.every((p) => strictKernelEqual(p, ret.elem));
    }
  }
}
