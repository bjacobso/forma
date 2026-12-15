import type { Diagnostic, Span } from "@forma-language/core/diagnostic";
import { makeDiag } from "./symbolic-diagnostics.js";
import type {
  MissingSemantics, SymbolicPresenceSort, SymbolicRecordSort,
  SymbolicScalarSort, SymbolicSort, SymbolicTerm,
} from "./symbolic-types.js";

interface PresenceContext {
  readonly ctx: { readonly diagnostics: Diagnostic[] };
  readonly missingSemantics?: MissingSemantics | undefined;
}

export type SymVal =
  | {
      readonly kind: "scalar";
      readonly term: SymbolicTerm;
      readonly sort: SymbolicScalarSort;
    }
  | {
      readonly kind: "presence";
      readonly stateTerm: SymbolicTerm;
      readonly stateEnumName: string;
      readonly valueTerm: SymbolicTerm;
      readonly sort: SymbolicPresenceSort;
      readonly span: Span;
    }
  | {
      readonly kind: "kleene";
      readonly known: SymbolicTerm;
      readonly value: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "record";
      readonly fields: Readonly<Record<string, SymVal>>;
      readonly sort: SymbolicRecordSort;
      readonly span: Span;
    };

export function presenceStateEq(
  val: SymVal & { readonly kind: "presence" },
  variant: "present" | "null" | "absent",
  span: Span,
): SymbolicTerm {
  return {
    kind: "Eq",
    left: val.stateTerm,
    right: {
      kind: "EnumLit",
      enumName: val.stateEnumName,
      variant,
      representation: "tagged",
      span,
    },
    span,
  };
}

function requireMissingSemantics(
  state: PresenceContext,
  span: Span,
  context: string,
): MissingSemantics | undefined {
  if (state.missingSemantics) return state.missingSemantics;
  state.ctx.diagnostics.push(
    makeDiag(
      "symbolic/missing-semantics-required",
      `Missing explicit :missing-semantics choice (:mismatch or :three-valued) for nullable/optional fact in ${context}.`,
      span,
    ),
  );
  return undefined;
}

export function toKleene(
  val: SymVal,
  state: PresenceContext,
  context: string,
): { readonly known: SymbolicTerm; readonly value: SymbolicTerm; readonly span: Span } | undefined {
  const span = symValSpan(val);
  if (val.kind === "kleene") {
    return { known: val.known, value: val.value, span };
  }
  if (val.kind === "scalar" && val.sort.kind === "Bool") {
    return { known: { kind: "BoolLit", value: true, span }, value: val.term, span };
  }
  if (val.kind === "presence" && val.sort.inner.kind === "Bool") {
    const sem = requireMissingSemantics(state, span, context);
    if (!sem) return undefined;
    const isPresent = presenceStateEq(val, "present", span);
    if (sem === "mismatch") {
      return {
        known: { kind: "BoolLit", value: true, span },
        value: { kind: "And", args: [isPresent, val.valueTerm], span },
        span,
      };
    }
    return { known: isPresent, value: val.valueTerm, span };
  }
  state.ctx.diagnostics.push(
    makeDiag("symbolic/unsupported-type", `Expected Bool in ${context}.`, span),
  );
  return undefined;
}

export function requireBoolTerm(
  val: SymVal | undefined,
  context: string,
  state: PresenceContext,
): SymbolicTerm | undefined {
  if (!val) return undefined;
  const span = symValSpan(val);
  if (val.kind === "scalar" && val.sort.kind === "Bool") {
    return val.term;
  }
  if (val.kind === "kleene") {
    // At obligation boundary or control-flow condition: holds iff definitely true.
    return { kind: "And", args: [val.known, val.value], span };
  }
  if (val.kind === "presence" && val.sort.inner.kind === "Bool") {
    const sem = requireMissingSemantics(state, span, context);
    if (!sem) return undefined;
    const isPresent = presenceStateEq(val, "present", span);
    return { kind: "And", args: [isPresent, val.valueTerm], span };
  }
  state.ctx.diagnostics.push(
    makeDiag("symbolic/unsupported-type", `Expected Bool in ${context}.`, span),
  );
  return undefined;
}

export function kleeneNot(
  a: { readonly known: SymbolicTerm; readonly value: SymbolicTerm },
  span: Span,
): SymVal {
  return {
    kind: "kleene",
    known: a.known,
    value: { kind: "Not", arg: a.value, span },
    span,
  };
}

export function kleeneAnd2(
  a: { readonly known: SymbolicTerm; readonly value: SymbolicTerm },
  b: { readonly known: SymbolicTerm; readonly value: SymbolicTerm },
  span: Span,
): { readonly known: SymbolicTerm; readonly value: SymbolicTerm; readonly span: Span } {
  const aFalse: SymbolicTerm = { kind: "And", args: [a.known, { kind: "Not", arg: a.value, span }], span };
  const bFalse: SymbolicTerm = { kind: "And", args: [b.known, { kind: "Not", arg: b.value, span }], span };
  const bothTrue: SymbolicTerm = { kind: "And", args: [a.known, a.value, b.known, b.value], span };
  return {
    known: { kind: "Or", args: [aFalse, bFalse, bothTrue], span },
    value: bothTrue,
    span,
  };
}

export function kleeneOr2(
  a: { readonly known: SymbolicTerm; readonly value: SymbolicTerm },
  b: { readonly known: SymbolicTerm; readonly value: SymbolicTerm },
  span: Span,
): { readonly known: SymbolicTerm; readonly value: SymbolicTerm; readonly span: Span } {
  const aTrue: SymbolicTerm = { kind: "And", args: [a.known, a.value], span };
  const bTrue: SymbolicTerm = { kind: "And", args: [b.known, b.value], span };
  const bothFalse: SymbolicTerm = {
    kind: "And",
    args: [a.known, { kind: "Not", arg: a.value, span }, b.known, { kind: "Not", arg: b.value, span }],
    span,
  };
  return {
    known: { kind: "Or", args: [aTrue, bTrue, bothFalse], span },
    value: { kind: "Or", args: [aTrue, bTrue], span },
    span,
  };
}

export function symValSort(val: SymVal): SymbolicSort {
  if (val.kind === "kleene") return { kind: "Bool" };
  return val.sort;
}

export function buildPresenceComparison(
  left: SymVal,
  right: SymVal,
  op: "=" | "!=" | "not=" | "<" | "<=" | ">" | ">=",
  span: Span,
  state: PresenceContext,
): SymVal | undefined {
  const sem = requireMissingSemantics(state, span, op);
  if (!sem) return undefined;

  const unwrap = (v: SymVal): {
    readonly present?: SymbolicTerm;
    readonly term: SymbolicTerm;
    readonly sort: SymbolicScalarSort;
  } | undefined => {
    if (v.kind === "scalar") return { term: v.term, sort: v.sort };
    if (v.kind === "presence") {
      return {
        present: presenceStateEq(v, "present", span),
        term: v.valueTerm,
        sort: v.sort.inner,
      };
    }
    state.ctx.diagnostics.push(
      makeDiag("symbolic/unsupported-type", `Unsupported operand in ${op} comparison with nullable/optional fact.`, span),
    );
    return undefined;
  };

  const l = unwrap(left);
  const r = unwrap(right);
  if (!l || !r) return undefined;

  if (op === "<" || op === "<=" || op === ">" || op === ">=") {
    if (l.sort.kind !== "Int" || r.sort.kind !== "Int") {
      state.ctx.diagnostics.push(
        makeDiag("symbolic/unsupported-type", `Expected Int in ${op}, got ${l.sort.kind} and ${r.sort.kind}.`, span),
      );
      return undefined;
    }
  } else {
    if (!sameScalarSort(l.sort, r.sort, span, state.ctx)) return undefined;
  }

  const presentConds: SymbolicTerm[] = [];
  if (l.present) presentConds.push(l.present);
  if (r.present) presentConds.push(r.present);
  const bothPresent: SymbolicTerm =
    presentConds.length === 1
      ? presentConds[0]!
      : { kind: "And", args: presentConds, span };

  const kindMap = { "<": "Lt", "<=": "Lte", ">": "Gt", ">=": "Gte" } as const;
  const innerCmp: SymbolicTerm =
    op === "=" || op === "!=" || op === "not="
      ? { kind: "Eq", left: l.term, right: r.term, span }
      : { kind: kindMap[op], left: l.term, right: r.term, span };

  if (sem === "mismatch") {
    const matched: SymbolicTerm = { kind: "And", args: [bothPresent, innerCmp], span };
    return {
      kind: "scalar",
      term: op === "!=" || op === "not=" ? { kind: "Not", arg: matched, span } : matched,
      sort: { kind: "Bool" },
    };
  }

  // :three-valued (Kleene)
  const valTerm: SymbolicTerm =
    op === "!=" || op === "not=" ? { kind: "Not", arg: innerCmp, span } : innerCmp;
  return {
    kind: "kleene",
    known: bothPresent,
    value: valTerm,
    span,
  };
}

export function symValSpan(val: SymVal): Span {
  return val.kind === "scalar" ? val.term.span : val.span;
}

export function sameScalarSort(left: SymbolicScalarSort, right: SymbolicScalarSort, span: Span, ctx: PresenceContext["ctx"]): boolean {
  if (
    left.kind === right.kind &&
    (left.kind !== "Enum" || (right.kind === "Enum" && left.name === right.name)) &&
    (left.kind !== "StringLiteralUnion" ||
      (right.kind === "StringLiteralUnion" && left.name === right.name))
  ) {
    return true;
  }
  ctx.diagnostics.push(makeDiag("symbolic/unsupported-type", "Expected matching symbolic sorts.", span));
  return false;
}
