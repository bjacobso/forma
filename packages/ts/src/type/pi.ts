/**
 * Finite-domain / Lightweight Pi Types: dependent function types where the
 * return type (or Effect success type) depends on a named parameter's finite
 * literal value via type-level `(match param pat1 Type1 ...)`.
 */
import type { Type, Row } from "./types.js";
import {
  TApp,
  TCon,
  TFun,
  TMatch,
  TVariadic,
  TRow,
  TVariant,
  RExtend,
  showType,
} from "./types.js";
import { literalBaseName } from "./data-relation.js";
import type { CoreExpr } from "./core-expr.js";

/** Normalize a literal type name (`:pay`, `"pay"`, `true`, `42`) for cross-syntax matching. */
export function canonicalPiLiteral(raw: string): string {
  if (raw.startsWith(":")) return `str:${raw.slice(1)}`;
  if (raw.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return `str:${parsed}`;
    } catch {
      // fall through
    }
  }
  return raw;
}

/** Whether a type-level match arm pattern matches a concrete literal type name. */
export function piLiteralMatches(pattern: string, literalName: string): boolean {
  if (pattern === "_") return true;
  if (pattern === literalName) return true;
  return canonicalPiLiteral(pattern) === canonicalPiLiteral(literalName);
}

/** Extract the finite literal domain of a type, if it is a literal, literal Union, or Bool. */
export function finiteDomainOfType(t: Type): readonly string[] | undefined {
  if (t._tag === "TCon") {
    if (t.name === "Bool") return ["true", "false"];
    if (literalBaseName(t.name)) return [t.name];
    return undefined;
  }
  if (t._tag === "TApp" && t.con._tag === "TCon" && t.con.name === "Union" && t.args.length > 0) {
    const out: string[] = [];
    for (const member of t.args) {
      const sub = finiteDomainOfType(member);
      if (!sub) return undefined;
      out.push(...sub);
    }
    return out;
  }
  return undefined;
}

/** Whether `t` contains an unbound `TMatch` referencing `paramName`. */
export function hasTMatchOn(t: Type, paramName: string): boolean {
  if (t.nullaryResult && hasTMatchOn(t.nullaryResult, paramName)) return true;
  switch (t._tag) {
    case "TVar":
    case "TCon":
      return false;
    case "TMatch":
      return t.paramName === paramName || t.arms.some((arm) => hasTMatchOn(arm.type, paramName));
    case "TFun":
      if (hasTMatchOn(t.arg, paramName)) return true;
      if (t.rest && hasTMatchOn(t.rest, paramName)) return true;
      if (t.paramName === paramName) return false; // shadowed
      return hasTMatchOn(t.res, paramName);
    case "TVariadic":
      return hasTMatchOn(t.rest, paramName) || hasTMatchOn(t.res, paramName);
    case "TApp":
      return hasTMatchOn(t.con, paramName) || t.args.some((a) => hasTMatchOn(a, paramName));
    case "TRow":
    case "TVariant":
      return hasTMatchInRow(t.row, paramName);
  }
}

function hasTMatchInRow(r: Row, paramName: string): boolean {
  let cur: Row = r;
  while (cur._tag === "RExtend") {
    if (hasTMatchOn(cur.type, paramName)) return true;
    cur = cur.tail;
  }
  return false;
}

/** Alpha-rename a dependent parameter name inside `TMatch` nodes. */
export function renamePiParam(t: Type, fromName: string, toName: string): Type {
  if (fromName === toName) return t;
  return reducePiType(t, fromName, { kind: "piVar", name: toName });
}

export type PiReductionArg =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "union"; readonly values: readonly string[] }
  | { readonly kind: "piVar"; readonly name: string }
  | { readonly kind: "fallback" };

function unionUniqueTypes(types: readonly Type[]): Type {
  const seen = new Set<string>();
  const unique: Type[] = [];
  const push = (t: Type): void => {
    if (t._tag === "TApp" && t.con._tag === "TCon" && t.con.name === "Union") {
      for (const m of t.args) push(m);
      return;
    }
    const key = showType(t);
    if (seen.has(key)) return;
    seen.add(key);
    unique.push(t);
  };
  for (const t of types) push(t);
  if (unique.length === 0) return TCon("Never");
  if (unique.length === 1) return unique[0]!;
  return TApp(TCon("Union"), unique);
}

/**
 * Substitute a dependent parameter in `t` with a concrete literal, finite union,
 * enclosing Pi parameter, or fallback union of all arms.
 */
export function reducePiType(t: Type, paramName: string, arg: PiReductionArg): Type {
  if (t.nullaryResult) {
    const { nullaryResult, ...base } = t;
    return {
      ...reducePiType(base, paramName, arg),
      nullaryResult: reducePiType(nullaryResult, paramName, arg),
    };
  }
  switch (t._tag) {
    case "TVar":
    case "TCon":
      return t;
    case "TMatch": {
      const reducedArms = t.arms.map((arm) => ({
        pattern: arm.pattern,
        type: reducePiType(arm.type, paramName, arg),
      }));
      if (t.paramName !== paramName) {
        return TMatch(t.paramName, reducedArms);
      }
      if (arg.kind === "piVar") {
        return TMatch(arg.name, reducedArms);
      }
      if (arg.kind === "literal") {
        const hit = reducedArms.find((arm) => piLiteralMatches(arm.pattern, arg.value));
        if (hit) return hit.type;
        return TCon("Never");
      }
      if (arg.kind === "union") {
        const matched: Type[] = [];
        for (const val of arg.values) {
          const hit = reducedArms.find((arm) => piLiteralMatches(arm.pattern, val));
          if (hit) matched.push(hit.type);
        }
        return matched.length > 0 ? unionUniqueTypes(matched) : unionUniqueTypes(reducedArms.map((a) => a.type));
      }
      return unionUniqueTypes(reducedArms.map((a) => a.type));
    }
    case "TFun": {
      const nextArg = reducePiType(t.arg, paramName, arg);
      const nextRest = t.rest ? reducePiType(t.rest, paramName, arg) : undefined;
      const nextRes = t.paramName === paramName ? t.res : reducePiType(t.res, paramName, arg);
      return { ...t, ...TFun(nextArg, nextRes, t.effect, nextRest, t.paramName) };
    }
    case "TVariadic":
      return TVariadic(reducePiType(t.rest, paramName, arg), reducePiType(t.res, paramName, arg), t.effect);
    case "TApp":
      return {
        ...t,
        ...TApp(
          reducePiType(t.con, paramName, arg),
          t.args.map((a) => reducePiType(a, paramName, arg)),
        ),
      };
    case "TRow":
      return { ...t, ...TRow(reducePiRow(t.row, paramName, arg)) };
    case "TVariant":
      return { ...t, ...TVariant(reducePiRow(t.row, paramName, arg)) };
  }
}

function reducePiRow(r: Row, paramName: string, arg: PiReductionArg): Row {
  switch (r._tag) {
    case "REmpty":
    case "RVar":
      return r;
    case "RExtend":
      return RExtend(r.label, reducePiType(r.type, paramName, arg), reducePiRow(r.tail, paramName, arg));
  }
}

/** Extract a literal name from a CoreExpr if it is a compile-time literal. */
export function coreExprLiteralName(expr: CoreExpr): string | undefined {
  if (expr._tag !== "Lit") return undefined;
  switch (expr.lit._tag) {
    case "LKeyword":
      return expr.lit.value;
    case "LString":
      return JSON.stringify(expr.lit.value);
    case "LBool":
      return String(expr.lit.value);
    case "LInt":
    case "LFloat":
      return String(expr.lit.value);
    default:
      return undefined;
  }
}

/** Determine the Pi reduction argument for a call-site argument expression and its type. */
export function piArgForCall(
  argExpr: CoreExpr,
  argType: Type,
  isActivePiVar: (name: string) => boolean,
): PiReductionArg {
  const lit = coreExprLiteralName(argExpr);
  if (lit !== undefined) {
    return { kind: "literal", value: lit };
  }
  if (argType._tag === "TCon" && literalBaseName(argType.name)) {
    return { kind: "literal", value: argType.name };
  }
  if (argExpr._tag === "Var" && isActivePiVar(argExpr.name)) {
    return { kind: "piVar", name: argExpr.name };
  }
  const domain = finiteDomainOfType(argType);
  if (domain && domain.length > 0) {
    return domain.length === 1
      ? { kind: "literal", value: domain[0]! }
      : { kind: "union", values: domain };
  }
  return { kind: "fallback" };
}
