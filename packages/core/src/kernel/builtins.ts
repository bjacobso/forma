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

const a = KVar("a");
const b = KVar("b");
const e = KVar("e");
const tUnknown = KCon("Unknown");
const tKeyword = KKeyword;
const tSymbol = KCon("Symbol");
const tNever = KCon("Never");

function monoEntry(name: string, type: KernelType, display: string): KernelBuiltinSignature {
  return {
    name,
    source: "builtin-scheme",
    display,
    rule: { kind: "scheme", tvars: [], type },
  };
}

function polyEntry(
  name: string,
  tvars: readonly string[],
  type: KernelType,
  display: string,
  source: "builtin-scheme" | "core-intrinsic" = "builtin-scheme",
): KernelBuiltinSignature {
  return {
    name,
    source,
    display,
    rule: { kind: "scheme", tvars, type },
  };
}

function numericEntry(
  name: string,
  arity: number,
  ret: KernelType,
  display: string,
  source: "builtin-scheme" | "core-intrinsic" = "builtin-scheme",
): KernelBuiltinSignature {
  return {
    name,
    source,
    display,
    rule: {
      kind: "scheme",
      tvars: ["a"],
      numericVars: ["a"],
      type: KFun(Array.from({ length: arity }, () => a), ret),
    },
  };
}

const entries: readonly KernelBuiltinSignature[] = [
  // Builtin ADT constructors
  polyEntry("Some", ["a"], KFun([a], KApp("Option", [a])), "forall a. (a) -> Option<a>"),
  polyEntry("Option.Some", ["a"], KFun([a], KApp("Option", [a])), "forall a. (a) -> Option<a>"),
  polyEntry("None", ["a"], KApp("Option", [a]), "forall a. Option<a>"),
  polyEntry("Option.None", ["a"], KApp("Option", [a]), "forall a. Option<a>"),
  polyEntry("Ok", ["a", "e"], KFun([a], KApp("Result", [a, e])), "forall a e. (a) -> Result<a, e>"),
  polyEntry("Result.Ok", ["a", "e"], KFun([a], KApp("Result", [a, e])), "forall a e. (a) -> Result<a, e>"),
  polyEntry("Err", ["a", "e"], KFun([e], KApp("Result", [a, e])), "forall a e. (e) -> Result<a, e>"),
  polyEntry("Result.Err", ["a", "e"], KFun([e], KApp("Result", [a, e])), "forall a e. (e) -> Result<a, e>"),

  // Numeric operators ($Numeric a => a in {Int, Float})
  numericEntry("+", 2, a, "forall a [$Numeric a]. (a, a) -> a"),
  numericEntry("-", 2, a, "forall a [$Numeric a]. (a, a) -> a"),
  numericEntry("*", 2, a, "forall a [$Numeric a]. (a, a) -> a"),
  numericEntry("/", 2, KFloat, "forall a [$Numeric a]. (a, a) -> Float"),
  numericEntry("min", 2, a, "forall a [$Numeric a]. (a, a) -> a"),
  numericEntry("max", 2, a, "forall a [$Numeric a]. (a, a) -> a"),
  monoEntry("mod", KFun([KInt, KInt], KInt), "(Int, Int) -> Int"),
  monoEntry("quot", KFun([KInt, KInt], KInt), "(Int, Int) -> Int"),
  numericEntry("pow", 2, KFloat, "forall a [$Numeric a]. (a, a) -> Float"),
  numericEntry("abs", 1, a, "forall a [$Numeric a]. (a) -> a"),
  numericEntry("sqrt", 1, KFloat, "forall a [$Numeric a]. (a) -> Float"),
  numericEntry("floor", 1, KInt, "forall a [$Numeric a]. (a) -> Int"),
  numericEntry("ceil", 1, KInt, "forall a [$Numeric a]. (a) -> Int"),
  numericEntry("round", 1, KInt, "forall a [$Numeric a]. (a) -> Int"),
  {
    name: "sum",
    source: "builtin-scheme",
    display: "forall a [$Numeric a]. (List<a>) -> a",
    rule: {
      kind: "scheme",
      tvars: ["a"],
      numericVars: ["a"],
      type: KFun([KList(a)], a),
    },
  },
  numericEntry("<", 2, KBool, "forall a [$Numeric a]. (a, a) -> Bool"),
  numericEntry("<=", 2, KBool, "forall a [$Numeric a]. (a, a) -> Bool"),
  numericEntry(">", 2, KBool, "forall a [$Numeric a]. (a, a) -> Bool"),
  numericEntry(">=", 2, KBool, "forall a [$Numeric a]. (a, a) -> Bool"),

  // Equality & subset matching
  polyEntry("=", ["a"], KFun([a, a], KBool), "forall a. (a, a) -> Bool"),
  polyEntry("!=", ["a"], KFun([a, a], KBool), "forall a. (a, a) -> Bool"),
  polyEntry("subset-match?", ["a", "b"], KFun([a, b], KBool), "forall a b. (a, b) -> Bool"),

  // Variadic string formatting (return is strictly String)
  {
    name: "format",
    source: "builtin-scheme",
    display: "(...any) -> String",
    rule: { kind: "variadic-any", minArity: 0, ret: KString },
  },
  {
    name: "str",
    source: "builtin-scheme",
    display: "(...any) -> String",
    rule: { kind: "variadic-any", minArity: 0, ret: KString },
  },

  // String operations
  monoEntry("upcase", KFun([KString], KString), "(String) -> String"),
  monoEntry("upper", KFun([KString], KString), "(String) -> String"),
  monoEntry("downcase", KFun([KString], KString), "(String) -> String"),
  monoEntry("lower", KFun([KString], KString), "(String) -> String"),
  monoEntry("uppercase", KFun([KString], KString), "(String) -> String"),
  monoEntry("lowercase", KFun([KString], KString), "(String) -> String"),
  monoEntry("trim", KFun([KString], KString), "(String) -> String"),
  monoEntry("length", KFun([KString], KInt), "(String) -> Int"),
  monoEntry("starts-with?", KFun([KString, KString], KBool), "(String, String) -> Bool"),
  monoEntry("starts-with", KFun([KString, KString], KBool), "(String, String) -> Bool"),
  monoEntry("ends-with?", KFun([KString, KString], KBool), "(String, String) -> Bool"),
  monoEntry("ends-with", KFun([KString, KString], KBool), "(String, String) -> Bool"),
  monoEntry("contains", KFun([KString, KString], KBool), "(String, String) -> Bool"),
  monoEntry("substring", KFun([KString, KInt, KInt], KString), "(String, Int, Int) -> String"),
  monoEntry("subs", KFun([KString, KInt, KInt], KString), "(String, Int, Int) -> String"),
  monoEntry("index-of", KFun([KString, KString], KInt), "(String, String) -> Int"),
  monoEntry("replace", KFun([KString, KString, KString], KString), "(String, String, String) -> String"),
  monoEntry("split", KFun([KString, KString], KList(KString)), "(String, String) -> List<String>"),
  monoEntry("join", KFun([KList(KString), KString], KString), "(List<String>, String) -> String"),

  // Predicates & reflection queries
  polyEntry("keyword?", ["a"], KFun([a], KBool), "forall a. (a) -> Bool"),
  polyEntry("symbol?", ["a"], KFun([a], KBool), "forall a. (a) -> Bool"),
  polyEntry("is-nil", ["a"], KFun([a], KBool), "forall a. (a) -> Bool"),
  polyEntry("is-string", ["a"], KFun([a], KBool), "forall a. (a) -> Bool"),
  polyEntry("is-number", ["a"], KFun([a], KBool), "forall a. (a) -> Bool"),
  polyEntry("is-boolean", ["a"], KFun([a], KBool), "forall a. (a) -> Bool"),
  polyEntry("is-list", ["a"], KFun([a], KBool), "forall a. (a) -> Bool"),
  polyEntry("is-map", ["a"], KFun([a], KBool), "forall a. (a) -> Bool"),
  polyEntry("type", ["a"], KFun([a], KString), "forall a. (a) -> String"),
  polyEntry("id", ["a"], KFun([a], KString), "forall a. (a) -> String"),

  // List operations
  polyEntry("first", ["a"], KFun([KList(a)], a), "forall a. (List<a>) -> a"),
  polyEntry("rest", ["a"], KFun([KList(a)], KList(a)), "forall a. (List<a>) -> List<a>"),
  polyEntry("count", ["a"], KFun([KList(a)], KInt), "forall a. (List<a>) -> Int"),
  polyEntry("reverse", ["a"], KFun([KList(a)], KList(a)), "forall a. (List<a>) -> List<a>"),
  polyEntry("concat", ["a"], KFun([KList(a), KList(a)], KList(a)), "forall a. (List<a>, List<a>) -> List<a>"),
  polyEntry("conj", ["a"], KFun([KList(a), a], KList(a)), "forall a. (List<a>, a) -> List<a>"),
  polyEntry(
    "reduce",
    ["a", "b"],
    KFun([KFun([b, a], b), b, KList(a)], b),
    "forall a b. ((b, a) -> b, b, List<a>) -> b",
  ),
  polyEntry("nth", ["a"], KFun([KList(a), KInt], a), "forall a. (List<a>, Int) -> a"),
  polyEntry(
    "map",
    ["a", "b"],
    KFun([KFun([a], b), KList(a)], KList(b)),
    "forall a b. ((a) -> b, List<a>) -> List<b>",
  ),
  polyEntry(
    "filter",
    ["a"],
    KFun([KFun([a], KBool), KList(a)], KList(a)),
    "forall a. ((a) -> Bool, List<a>) -> List<a>",
  ),

  // Normalized boolean negation
  monoEntry("__not", KFun([KBool], KBool), "(Bool) -> Bool"),

  // Meta / hook / symbol builtins (Unknown is matched strictly, never as a wildcard)
  monoEntry("meta", KFun([tUnknown, tUnknown, tUnknown], tUnknown), "(Unknown, Unknown, Unknown) -> Unknown"),
  monoEntry("attribute-type", KFun([tUnknown], tUnknown), "(Unknown) -> Unknown"),
  monoEntry("meta/get", KFun([tUnknown, tUnknown], tUnknown), "(Unknown, Unknown) -> Unknown"),
  monoEntry("declaration-hole", KFun([tUnknown, tUnknown], tUnknown), "(Unknown, Unknown) -> Unknown"),
  monoEntry("type/kind", KFun([tUnknown], tUnknown), "(Unknown) -> Unknown"),
  monoEntry("type/base", KFun([tUnknown], tUnknown), "(Unknown) -> Unknown"),
  monoEntry("keyword/name", KFun([tUnknown], KString), "(Unknown) -> String"),
  {
    name: "keyword",
    source: "builtin-scheme",
    display: "(Unknown, ...Unknown) -> Keyword",
    rule: { kind: "variadic-fixed", minArity: 1, param: tUnknown, ret: tKeyword },
  },
  monoEntry("sym", KFun([KString], tSymbol), "(String) -> Symbol"),

  // Unconditional runtime failure (Never is nominal in the kernel, not a wildcard)
  monoEntry("fail", KFun([KString], tNever), "(String) -> Never"),

  // Core HM special-case intrinsics (`infer-core.ts`)
  {
    name: "__vector",
    source: "core-intrinsic",
    display: "forall a. (a, ..., a) -> List<a>",
    rule: { kind: "variadic-list" },
  },
  polyEntry(
    "succeed",
    ["a"],
    KFun([a], KEffect(a, [], [])),
    "forall a. (a) -> Effect<a, [], []>",
    "core-intrinsic",
  ),
  numericEntry("__float", 1, KFloat, "forall a [$Numeric a]. (a) -> Float", "core-intrinsic"),
];

/** Fixed builtin ADT declarations (`Option`, `Result`) owned by the trusted kernel. */
export const KERNEL_BUILTIN_TYPE_DECLS: readonly KernelTypeDecl[] = [
  {
    _tag: "KTypeDecl",
    name: "Option",
    typeParams: ["a"],
    constructors: [
      { name: "Some", tvars: ["a"], fields: [a], returnType: KApp("Option", [a]) },
      { name: "None", tvars: ["a"], fields: [], returnType: KApp("Option", [a]) },
    ],
  },
  {
    _tag: "KTypeDecl",
    name: "Result",
    typeParams: ["a", "e"],
    constructors: [
      { name: "Ok", tvars: ["a", "e"], fields: [a], returnType: KApp("Result", [a, e]) },
      { name: "Err", tvars: ["a", "e"], fields: [e], returnType: KApp("Result", [a, e]) },
    ],
  },
];

/** Fixed builtin signature table owned by the trusted kernel. */
export const KERNEL_BUILTINS: ReadonlyMap<string, KernelBuiltinSignature> = new Map(
  entries.map((entry) => [entry.name, entry]),
);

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
