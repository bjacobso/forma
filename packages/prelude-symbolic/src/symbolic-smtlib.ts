/**
 * Canonical SMT-LIB2 emitter and Z3 S-expr model parser.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import {
  SYMBOLIC_ABSENT,
  type SmtCheckSatStatus,
  type SymbolicEnumDecl,
  type SymbolicModel,
  type SymbolicObligation,
  type SymbolicScalarSort,
  type SymbolicSort,
  type SymbolicTerm,
  type SymbolicValue,
} from "./symbolic-types.js";

// ---------------------------------------------------------------------------
// SMT-LIB2 Emission
// ---------------------------------------------------------------------------

function emitSort(
  sort: SymbolicScalarSort,
  enumByName: ReadonlyMap<string, SymbolicEnumDecl>,
): string {
  switch (sort.kind) {
    case "Bool":
      return "Bool";
    case "Int":
      return "Int";
    case "Enum":
    case "StringLiteralUnion": {
      const decl = enumByName.get(sort.name);
      if (!decl) {
        throw new Error(`Unregistered symbolic enum '${sort.name}' during SMT-LIB2 emission.`);
      }
      return decl.smtName;
    }
  }
}

interface EmitCounter {
  n: number;
}

function emitTerm(
  term: SymbolicTerm,
  enumByName: ReadonlyMap<string, SymbolicEnumDecl>,
  counter: EmitCounter,
): string {
  switch (term.kind) {
    case "BoolLit":
      return term.value ? "true" : "false";
    case "IntLit":
      return term.value < 0 ? `(- ${Math.abs(term.value)})` : String(term.value);
    case "EnumLit": {
      const decl = enumByName.get(term.enumName);
      if (!decl) {
        throw new Error(`Unregistered symbolic enum '${term.enumName}' in EnumLit.`);
      }
      const ctor = decl.smtConstructors[term.variant];
      if (!ctor) {
        throw new Error(`Unknown variant '${term.variant}' in enum '${term.enumName}'.`);
      }
      return ctor;
    }
    case "StringLit": {
      const decl = enumByName.get(term.unionName);
      if (!decl) {
        throw new Error(`Unregistered StringLiteralUnion '${term.unionName}' in StringLit.`);
      }
      const ctor = decl.smtConstructors[term.value];
      if (!ctor) {
        throw new Error(`Unknown literal '${term.value}' in StringLiteralUnion '${term.unionName}'.`);
      }
      return ctor;
    }
    case "Var":
      return term.name;
    case "Not":
      return `(not ${emitTerm(term.arg, enumByName, counter)})`;
    case "And":
      return `(and ${term.args.map((a) => emitTerm(a, enumByName, counter)).join(" ")})`;
    case "Or":
      return `(or ${term.args.map((a) => emitTerm(a, enumByName, counter)).join(" ")})`;
    case "Implies":
      return `(=> ${emitTerm(term.premise, enumByName, counter)} ${emitTerm(term.conclusion, enumByName, counter)})`;
    case "Eq":
      return `(= ${emitTerm(term.left, enumByName, counter)} ${emitTerm(term.right, enumByName, counter)})`;
    case "Neq":
      return `(distinct ${emitTerm(term.left, enumByName, counter)} ${emitTerm(term.right, enumByName, counter)})`;
    case "Add":
      return `(+ ${term.args.map((a) => emitTerm(a, enumByName, counter)).join(" ")})`;
    case "Sub":
      return `(- ${emitTerm(term.left, enumByName, counter)} ${emitTerm(term.right, enumByName, counter)})`;
    case "Mul":
      return `(* ${term.args.map((a) => emitTerm(a, enumByName, counter)).join(" ")})`;
    case "Neg":
      return `(- ${emitTerm(term.arg, enumByName, counter)})`;
    case "Lt":
      return `(< ${emitTerm(term.left, enumByName, counter)} ${emitTerm(term.right, enumByName, counter)})`;
    case "Lte":
      return `(<= ${emitTerm(term.left, enumByName, counter)} ${emitTerm(term.right, enumByName, counter)})`;
    case "Gt":
      return `(> ${emitTerm(term.left, enumByName, counter)} ${emitTerm(term.right, enumByName, counter)})`;
    case "Gte":
      return `(>= ${emitTerm(term.left, enumByName, counter)} ${emitTerm(term.right, enumByName, counter)})`;
    case "Abs": {
      const tmp = `_abs_${++counter.n}`;
      const inner = emitTerm(term.arg, enumByName, counter);
      return `(let ((${tmp} ${inner})) (ite (< ${tmp} 0) (- ${tmp}) ${tmp}))`;
    }
    case "Min":
    case "Max": {
      const op = term.kind === "Min" ? "<" : ">";
      let acc = emitTerm(term.args[0]!, enumByName, counter);
      for (let i = 1; i < term.args.length; i++) {
        const next = emitTerm(term.args[i]!, enumByName, counter);
        const a = `_mm_a_${++counter.n}`;
        const b = `_mm_b_${++counter.n}`;
        acc = `(let ((${a} ${acc}) (${b} ${next})) (ite (${op} ${a} ${b}) ${a} ${b}))`;
      }
      return acc;
    }
    case "If":
      return `(ite ${emitTerm(term.cond, enumByName, counter)} ${emitTerm(term.thenBranch, enumByName, counter)} ${emitTerm(term.elseBranch, enumByName, counter)})`;
    case "Let": {
      // Nest sequentially to match Forma's sequential `let` semantics.
      let body = emitTerm(term.body, enumByName, counter);
      for (let i = term.bindings.length - 1; i >= 0; i--) {
        const b = term.bindings[i]!;
        const val = emitTerm(b.value, enumByName, counter);
        body = `(let ((${b.name} ${val})) ${body})`;
      }
      return body;
    }
    case "RecordLit":
    case "FieldGet":
    case "RecordAssoc":
      throw new Error(`Unlowered record term '${term.kind}' reached SMT-LIB2 emitter.`);
  }
}

/**
 * Emit canonical SMT-LIB2 for a single elaborated `SymbolicObligation`.
 *
 * - `prove`: asserts `(not (=> when holds))` (or `(not holds)`), so `unsat` = valid, `sat` = counterexample.
 * - `solve`: asserts `where`, so `sat` = witness, `unsat` = unsatisfiable.
 */
export function emitSmtLib2(obligation: SymbolicObligation): string {
  const lines: string[] = [];
  const enumByName = new Map<string, SymbolicEnumDecl>();
  for (const decl of obligation.enums) {
    enumByName.set(decl.name, decl);
  }

  lines.push(`; Forma symbolic ${obligation.kind}: ${obligation.name}`);

  // 1. Finite enum datatype declarations (sorted deterministically).
  for (const decl of obligation.enums) {
    const ctors = decl.variants
      .map((v) => `(${decl.smtConstructors[v]!})`)
      .join(" ");
    lines.push(`(declare-datatypes ((${decl.smtName} 0)) ((${ctors})))`);
  }

  // 2. Scalar / flattened constant declarations (sorted deterministically).
  const sortedVars = [...obligation.flattenedVars].sort((a, b) =>
    a.smtName.localeCompare(b.smtName),
  );
  for (const fv of sortedVars) {
    lines.push(`(declare-const ${fv.smtName} ${emitSort(fv.sort, enumByName)})`);
  }

  // 3. Assertion.
  const counter: EmitCounter = { n: 0 };
  if (obligation.kind === "prove") {
    const holdsSmt = emitTerm(obligation.holds!, enumByName, counter);
    if (obligation.when) {
      const whenSmt = emitTerm(obligation.when, enumByName, counter);
      lines.push(`(assert (not (=> ${whenSmt} ${holdsSmt})))`);
    } else {
      lines.push(`(assert (not ${holdsSmt}))`);
    }
  } else {
    const whereSmt = emitTerm(obligation.where!, enumByName, counter);
    lines.push(`(assert ${whereSmt})`);
  }

  lines.push("(check-sat)");
  lines.push("(get-model)");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// SMT-LIB2 S-Expression Parser (for Z3 model output)
// ---------------------------------------------------------------------------

export type SmtSExpr = string | readonly SmtSExpr[];

export function parseSmtSExprs(input: string): SmtSExpr[] {
  const tokens: string[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === ";") {
      while (i < len && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === "|") {
      // Quoted SMT-LIB2 symbol
      let j = i + 1;
      while (j < len && input[j] !== "|") j++;
      tokens.push(input.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (input[j] === '"' && input[j + 1] === '"') {
          j += 2;
        } else if (input[j] === '"') {
          break;
        } else {
          j++;
        }
      }
      tokens.push(input.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    let j = i;
    while (
      j < len &&
      input[j] !== " " &&
      input[j] !== "\t" &&
      input[j] !== "\r" &&
      input[j] !== "\n" &&
      input[j] !== "(" &&
      input[j] !== ")" &&
      input[j] !== ";"
    ) {
      j++;
    }
    tokens.push(input.slice(i, j));
    i = j;
  }

  let pos = 0;
  const readOne = (): SmtSExpr => {
    const tok = tokens[pos++]!;
    if (tok === "(") {
      const items: SmtSExpr[] = [];
      while (pos < tokens.length && tokens[pos] !== ")") {
        items.push(readOne());
      }
      if (tokens[pos] === ")") pos++;
      return items;
    }
    return tok;
  };

  const results: SmtSExpr[] = [];
  while (pos < tokens.length) {
    if (tokens[pos] === ")") {
      pos++;
      continue;
    }
    results.push(readOne());
  }
  return results;
}

// ---------------------------------------------------------------------------
// Model Parsing & Record Reconstruction
// ---------------------------------------------------------------------------

export interface ParsedSmtModel {
  readonly status: SmtCheckSatStatus;
  readonly scalarValues: Readonly<Record<string, SymbolicValue>>;
  readonly model?: SymbolicModel | undefined;
  readonly reason?: string | undefined;
}

function parseSmtValue(
  expr: SmtSExpr,
  sort: SymbolicScalarSort,
  enumByName: ReadonlyMap<string, SymbolicEnumDecl>,
): SymbolicValue | undefined {
  if (sort.kind === "Bool") {
    if (expr === "true") return true;
    if (expr === "false") return false;
    return undefined;
  }

  if (sort.kind === "Int") {
    if (typeof expr === "string" && /^-?\d+$/.test(expr)) {
      return Number.parseInt(expr, 10);
    }
    if (
      Array.isArray(expr) &&
      expr.length === 2 &&
      expr[0] === "-" &&
      typeof expr[1] === "string" &&
      /^\d+$/.test(expr[1])
    ) {
      const n = Number.parseInt(expr[1], 10);
      return n === 0 ? 0 : -n;
    }
    return undefined;
  }

  if (sort.kind === "Enum" || sort.kind === "StringLiteralUnion") {
    const decl = enumByName.get(sort.name);
    if (!decl) return undefined;
    const sym =
      typeof expr === "string"
        ? expr
        : Array.isArray(expr) && expr.length === 1 && typeof expr[0] === "string"
          ? expr[0]
          : undefined;
    if (!sym) return undefined;
    if (sym in decl.constructorToVariant) {
      return decl.constructorToVariant[sym]!;
    }
    if (decl.variants.includes(sym)) {
      return sym;
    }
    return undefined;
  }

  return undefined;
}

function defaultScalarValue(sort: SymbolicScalarSort): SymbolicValue {
  switch (sort.kind) {
    case "Bool":
      return false;
    case "Int":
      return 0;
    case "Enum":
      return sort.variants[0]!;
    case "StringLiteralUnion":
      return sort.literals[0]!;
  }
}

function reconstructValue(
  sort: SymbolicSort,
  rootVar: string,
  fieldPath: readonly string[],
  flattenedLookup: ReadonlyMap<string, string>,
  scalarValues: Readonly<Record<string, SymbolicValue>>,
): SymbolicValue {
  if (sort.kind === "Record") {
    const record: Record<string, SymbolicValue> = {};
    for (const fieldName of Object.keys(sort.fields)) {
      record[fieldName] = reconstructValue(
        sort.fields[fieldName]!,
        rootVar,
        [...fieldPath, fieldName],
        flattenedLookup,
        scalarValues,
      );
    }
    return record;
  }

  if (sort.kind === "Presence") {
    const stateKey = [rootVar, ...fieldPath, "$state"].join("\0");
    const stateSmt = flattenedLookup.get(stateKey);
    const stateVal =
      stateSmt !== undefined && stateSmt in scalarValues
        ? scalarValues[stateSmt]
        : "present";
    if (stateVal === "null") return null;
    if (stateVal === "absent") return SYMBOLIC_ABSENT;
    const valKey = [rootVar, ...fieldPath, "$val"].join("\0");
    const valSmt = flattenedLookup.get(valKey);
    if (valSmt !== undefined && valSmt in scalarValues) {
      return scalarValues[valSmt]!;
    }
    return defaultScalarValue(sort.inner);
  }

  const key = [rootVar, ...fieldPath].join("\0");
  const smtName = flattenedLookup.get(key);
  if (smtName !== undefined && smtName in scalarValues) {
    return scalarValues[smtName]!;
  }
  return defaultScalarValue(sort);
}

/**
 * Parse Z3 / SMT-LIB2 `(check-sat)` + `(get-model)` output back into authored
 * Forma values (reconstructing closed records from flattened scalar variables).
 */
export function parseSmtModel(
  rawOutput: string,
  obligation: SymbolicObligation,
): ParsedSmtModel {
  const exprs = parseSmtSExprs(rawOutput);
  let status: SmtCheckSatStatus = "unknown";
  let modelExpr: SmtSExpr | undefined;

  for (const expr of exprs) {
    if (typeof expr === "string") {
      if (expr === "sat" || expr === "unsat" || expr === "unknown") {
        status = expr;
      }
      continue;
    }
    if (Array.isArray(expr) && expr.length > 0) {
      // Ignore `(error ...)` emitted by Z3 if `(get-model)` ran after `unsat`.
      if (expr[0] === "error") continue;
      // Model block: `(model (define-fun ...) ...)` or `((define-fun ...) ...)`
      if (
        expr[0] === "model" ||
        (Array.isArray(expr[0]) && expr[0][0] === "define-fun")
      ) {
        modelExpr = expr;
      }
    }
  }

  if (status !== "sat") {
    return {
      status,
      scalarValues: {},
      ...(status === "unknown" ? { reason: "Solver returned unknown." } : {}),
    };
  }

  const enumByName = new Map<string, SymbolicEnumDecl>();
  for (const decl of obligation.enums) {
    enumByName.set(decl.name, decl);
  }
  const flattenedBySmtName = new Map(
    obligation.flattenedVars.map((fv) => [fv.smtName, fv]),
  );

  const scalarValues: Record<string, SymbolicValue> = {};

  if (modelExpr && Array.isArray(modelExpr)) {
    const entries =
      modelExpr[0] === "model" ? modelExpr.slice(1) : modelExpr;
    for (const entry of entries) {
      if (
        !Array.isArray(entry) ||
        entry.length < 5 ||
        entry[0] !== "define-fun" ||
        typeof entry[1] !== "string"
      ) {
        continue;
      }
      const smtName = entry[1];
      const fv = flattenedBySmtName.get(smtName);
      if (!fv) continue;
      const parsed = parseSmtValue(entry[4]!, fv.sort, enumByName);
      if (parsed !== undefined) {
        scalarValues[smtName] = parsed;
      }
    }
  }

  // Fill defaults for any unconstrained flattened vars omitted by the solver.
  for (const fv of obligation.flattenedVars) {
    if (!(fv.smtName in scalarValues)) {
      scalarValues[fv.smtName] = defaultScalarValue(fv.sort);
    }
  }

  const flattenedLookup = new Map<string, string>();
  for (const fv of obligation.flattenedVars) {
    flattenedLookup.set([fv.rootVar, ...fv.fieldPath].join("\0"), fv.smtName);
  }

  const model: Record<string, SymbolicValue> = {};
  for (const v of obligation.vars) {
    model[v.name] = reconstructValue(
      v.sort,
      v.name,
      [],
      flattenedLookup,
      scalarValues,
    );
  }

  return {
    status: "sat",
    scalarValues,
    model,
  };
}
