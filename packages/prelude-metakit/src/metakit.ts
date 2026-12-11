/**
 * Prelude-defined MetaKit state-machine invariants, guarded transitions, and
 * machines targeting `@doeixd/metakit` (Effect 4).
 *
 * Provides:
 * - Declarative Forma prelude compilation (`compileMetaKitProgram`)
 * - `@doeixd/metakit` Effect 4 TypeScript emission (`Schema.Struct` + `Expr.refine`,
 *   `Transition.make` / `Transition.set`, `Machine.make`, `Sql.toCheck`, `Prove.machine`)
 * - Live 3-valued partial evaluation (`evaluateTransitionCan`) via `partial-eval.ts`
 * - Live bounded invariant checking (`checkMachineInvariants`) with concrete counterexamples
 *
 * Strictly browser-safe: zero `node:*` imports.
 */
import type { PackageableDeclaration } from "@forma-language/core/artifact";
import {
  bootstrapFromSources,
  elaborateProgram,
  sourceLocator,
  type BootstrapOptions,
  type BootstrappedPrelude,
} from "@forma-language/core/descriptor";
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { preludeSource as corePreludeSource } from "@forma-language/core/preludes";
import {
  Bool,
  List,
  SMap,
  Sym,
  Vector,
  parse,
  toSExprMany,
  type Loc,
  type SExpr,
} from "@forma-language/core/reader";
import {
  bindKnown,
  bindUnknown,
  ConcreteEvalError,
  emptyPartialEnv,
  evalConcrete,
  judge,
  PARTIAL_EVAL_SUPPORTED_OPS,
  residualize,
  type PartialEnv,
  type UnknownReason,
  type Verdict,
  type WorkflowValue,
} from "./partial-eval.js";
import { preludeSource as defaultMetaKitPreludeSource } from "./prelude-source.js";

// =============================================================================
// Local AST & Identifier Helpers
// =============================================================================

const name = (e: SExpr | undefined): string | undefined =>
  e?._tag === "Sym" ? e.name : undefined;

const head = (e: SExpr | undefined): string | undefined =>
  e?._tag === "List" ? name(e.items[0]) : undefined;

const reservedTypeNames = new Set<string>([
  "Cause",
  "Config",
  "Context",
  "Duration",
  "Effect",
  "Fiber",
  "Layer",
  "Option",
  "Record",
  "Ref",
  "Result",
  "Schedule",
  "Schema",
  "Scope",
  "Stream",
  "Array",
  "Boolean",
  "Date",
  "Error",
  "JSON",
  "Map",
  "Math",
  "Number",
  "Object",
  "Promise",
  "Set",
  "String",
  "Symbol",
  "console",
  "globalThis",
]);

function typeName(raw: string): string {
  const normalized = raw
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join("");
  const candidate = /^[A-Za-z]/.test(normalized) ? normalized : `Generated${normalized}`;
  return reservedTypeNames.has(candidate) ? `${candidate}_` : candidate;
}

function propertyName(raw: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(raw) ? raw : JSON.stringify(raw);
}

// =============================================================================
// Prelude Bootstrap
// =============================================================================

export function bootstrapMetaKitPreludes(
  preludeText?: string,
  options: BootstrapOptions = {},
): BootstrappedPrelude {
  return bootstrapFromSources(
    corePreludeSource("compiler.lisp"),
    preludeText ?? defaultMetaKitPreludeSource,
    options,
  );
}

// =============================================================================
// Public IR & Result Types
// =============================================================================

export type MetaKitTypeExpr =
  | { readonly _tag: "Primitive"; readonly name: "Int" | "Float" | "String" | "Bool" }
  | { readonly _tag: "Literals"; readonly values: readonly (string | number | boolean)[] }
  | { readonly _tag: "Option"; readonly item: MetaKitTypeExpr }
  | { readonly _tag: "List"; readonly item: MetaKitTypeExpr }
  | { readonly _tag: "Ref"; readonly name: string };

export interface MetaKitFieldIR {
  readonly name: string;
  readonly type: MetaKitTypeExpr;
  readonly loc: Loc;
}

export interface MetaKitTypeAliasIR {
  readonly name: string;
  readonly type: MetaKitTypeExpr;
  readonly loc: Loc;
}

export interface MetaKitInvariantIR {
  readonly entity: string;
  readonly expr: SExpr;
  readonly source: string;
  readonly loc: Loc;
}

export interface MetaKitEntityIR {
  readonly name: string;
  readonly fields: readonly MetaKitFieldIR[];
  readonly invariants: readonly MetaKitInvariantIR[];
  readonly loc: Loc;
}

export interface MetaKitFieldWriteIR {
  readonly field: string;
  readonly expr: SExpr;
  readonly source: string;
  readonly loc: Loc;
}

export interface MetaKitTransitionIR {
  readonly name: string;
  readonly stateEntity: string;
  readonly inputFields: readonly MetaKitFieldIR[];
  readonly whenExpr: SExpr;
  readonly whenSource: string;
  readonly writes: readonly MetaKitFieldWriteIR[];
  readonly loc: Loc;
}

export interface MetaKitMachineIR {
  readonly name: string;
  readonly stateEntity: string;
  readonly transitionNames: readonly string[];
  readonly loc: Loc;
}

export interface MetaKitProgramIR {
  readonly sourceId: string;
  readonly aliases: readonly MetaKitTypeAliasIR[];
  readonly entities: readonly MetaKitEntityIR[];
  readonly invariants: readonly MetaKitInvariantIR[];
  readonly transitions: readonly MetaKitTransitionIR[];
  readonly machines: readonly MetaKitMachineIR[];
}

export interface MetaKitCompileResult {
  readonly ok: boolean;
  readonly declarations: readonly PackageableDeclaration[];
  readonly diagnostics: readonly Diagnostic[];
  readonly program?: MetaKitProgramIR | undefined;
  readonly code?: string | undefined;
}

export interface MetaKitPartialEnvInput {
  readonly state?: Readonly<Record<string, WorkflowValue | undefined>> | undefined;
  readonly input?: Readonly<Record<string, WorkflowValue | undefined>> | undefined;
}

export interface MetaKitCanResult {
  readonly transition: string;
  readonly verdict: "True" | "False" | "Unknown";
  readonly rawVerdict: Verdict;
  readonly residual: SExpr;
  readonly residualSource: string;
  readonly reasons: readonly UnknownReason[];
  readonly missingBindings: readonly string[];
}

export type MetaKitDomainMap = Readonly<Record<string, readonly WorkflowValue[]>>;

export interface MetaKitCheckOptions {
  readonly machineName?: string | undefined;
  readonly maxChecks?: number | undefined;
}

export interface MetaKitCounterexample {
  readonly machine: string;
  readonly transition: string;
  readonly before: Readonly<Record<string, WorkflowValue>>;
  readonly input: Readonly<Record<string, WorkflowValue>>;
  readonly after: Readonly<Record<string, WorkflowValue>>;
  readonly violated: string;
  readonly violatedInvariant: string;
  readonly violatedExpr: SExpr;
}

export interface MetaKitTransitionCheckSummary {
  readonly transition: string;
  readonly checkedPairs: number;
  readonly firedPairs: number;
  readonly status: "holds-in-model" | "counterexample" | "vacuous";
  readonly counterexample?: MetaKitCounterexample | undefined;
}

export interface MetaKitInvariantCheckResult {
  readonly machine: string;
  readonly entity: string;
  readonly verdict: "holds-in-model" | "counterexample" | "inconclusive";
  readonly validStatesChecked: number;
  readonly totalTransitionsChecked: number;
  readonly totalFiredTransitions: number;
  readonly perTransition: readonly MetaKitTransitionCheckSummary[];
  readonly counterexample?: MetaKitCounterexample | undefined;
  readonly reason?: string | undefined;
}

// =============================================================================
// Formatting & Syntax Helpers
// =============================================================================

const SYNTHETIC_LOC: Loc = Object.freeze({
  start: 0,
  end: 0,
  line: 1,
  col: 1,
});

function stripColon(key: string): string {
  return key.startsWith(":") ? key.slice(1) : key;
}

/** Deterministic, readable Lisp formatting for residual and invariant SExprs. */
export function formatMetaKitSExpr(expr: SExpr): string {
  switch (expr._tag) {
    case "Bool":
      return expr.value ? "true" : "false";
    case "Num":
      return String(expr.value);
    case "Str":
      return JSON.stringify(expr.value);
    case "Sym":
      return expr.name;
    case "List":
      return `(${expr.items.map(formatMetaKitSExpr).join(" ")})`;
    case "Vector":
      return `[${expr.items.map(formatMetaKitSExpr).join(" ")}]`;
    case "Set":
      return `#{${expr.items.map(formatMetaKitSExpr).join(" ")}}`;
    case "Map":
      return `{${expr.pairs.map(([k, v]) => `${formatMetaKitSExpr(k)} ${formatMetaKitSExpr(v)}`).join(" ")}}`;
    case "Error":
      return `<error:${expr.message}>`;
  }
}

function isKeywordSym(expr: SExpr | undefined): expr is Extract<SExpr, { _tag: "Sym" }> {
  return expr?._tag === "Sym" && expr.name.startsWith(":");
}

function isPlainSym(expr: SExpr | undefined): expr is Extract<SExpr, { _tag: "Sym" }> {
  return expr?._tag === "Sym" && !expr.name.startsWith(":");
}

/**
 * In an invariant expression, normalize bare entity field names (e.g. `balance`)
 * to `state.balance` so both `(>= state.balance 0)` and `(>= balance 0)` work
 * consistently in partial evaluation, bounded checking, and codegen.
 */
function normalizeInvariantExpr(expr: SExpr, fieldNames: ReadonlySet<string>): SExpr {
  switch (expr._tag) {
    case "Sym": {
      if (fieldNames.has(expr.name)) {
        return Sym(`state.${expr.name}`, expr.loc);
      }
      return expr;
    }
    case "List": {
      if (expr.items.length === 0) return expr;
      const [first, ...rest] = expr.items;
      if (first?._tag === "Sym" && first.name === "let" && rest[0]?._tag === "Vector") {
        const shadowed = new Set(fieldNames);
        const bindings: SExpr[] = [];
        const vec = rest[0];
        for (let i = 0; i < vec.items.length; i += 2) {
          const bName = vec.items[i]!;
          const bVal = vec.items[i + 1];
          bindings.push(bName);
          if (bVal) bindings.push(normalizeInvariantExpr(bVal, shadowed));
          if (bName._tag === "Sym") shadowed.delete(bName.name);
        }
        return List(
          [first, Vector(bindings, vec.loc), ...rest.slice(1).map((item) => normalizeInvariantExpr(item, shadowed))],
          expr.loc,
        );
      }
      return List([first!, ...rest.map((item) => normalizeInvariantExpr(item, fieldNames))], expr.loc);
    }
    case "Vector":
      return Vector(expr.items.map((item) => normalizeInvariantExpr(item, fieldNames)), expr.loc);
    case "Map":
      return SMap(
        expr.pairs.map(([k, v]) => [k, normalizeInvariantExpr(v, fieldNames)] as const),
        expr.loc,
      );
    default:
      return expr;
  }
}

// =============================================================================
// Type & Expression Validation
// =============================================================================

type ReportFn = (expr: SExpr, code: string, message: string) => void;

function parseTypeExpr(
  expr: SExpr,
  knownAliases: ReadonlySet<string>,
  report: ReportFn,
): MetaKitTypeExpr | undefined {
  if (expr._tag === "Sym") {
    switch (expr.name) {
      case "Int":
        return { _tag: "Primitive", name: "Int" };
      case "Float":
      case "Number":
        return { _tag: "Primitive", name: "Float" };
      case "String":
        return { _tag: "Primitive", name: "String" };
      case "Bool":
      case "Boolean":
        return { _tag: "Primitive", name: "Bool" };
      default:
        if (knownAliases.has(expr.name)) {
          return { _tag: "Ref", name: expr.name };
        }
        report(expr, "unknown-type", `Unknown MetaKit type "${expr.name}". Expected Int, Float, String, Bool, (Union ...), or a declared type.`);
        return undefined;
    }
  }
  if (expr._tag === "List" && expr.items.length >= 2 && expr.items[0]?._tag === "Sym") {
    const tag = expr.items[0].name;
    if (tag === "Union") {
      const values: (string | number | boolean)[] = [];
      for (const item of expr.items.slice(1)) {
        if (item._tag === "Str") {
          values.push(item.value);
        } else if (item._tag === "Sym" && item.name.startsWith(":")) {
          values.push(item.name);
        } else if (item._tag === "Num" && Number.isSafeInteger(item.value)) {
          values.push(item.value);
        } else if (item._tag === "Bool") {
          values.push(item.value);
        } else {
          report(item, "union-literal", "MetaKit (Union ...) variants must be string, keyword, integer, or boolean literals.");
          return undefined;
        }
      }
      return { _tag: "Literals", values };
    }
    if (tag === "Option" && expr.items.length === 2) {
      const inner = parseTypeExpr(expr.items[1]!, knownAliases, report);
      return inner ? { _tag: "Option", item: inner } : undefined;
    }
    if (tag === "List" && expr.items.length === 2) {
      const inner = parseTypeExpr(expr.items[1]!, knownAliases, report);
      return inner ? { _tag: "List", item: inner } : undefined;
    }
  }
  report(expr, "invalid-type", `Invalid MetaKit type expression "${formatMetaKitSExpr(expr)}".`);
  return undefined;
}

function parseFieldMap(
  mapExpr: SExpr,
  knownAliases: ReadonlySet<string>,
  report: ReportFn,
  context: string,
): MetaKitFieldIR[] | undefined {
  if (mapExpr._tag !== "Map") {
    report(mapExpr, "expected-map", `${context} must be a field map {:field Type ...}.`);
    return undefined;
  }
  const fields: MetaKitFieldIR[] = [];
  const seen = new Set<string>();
  for (const [kExpr, vExpr] of mapExpr.pairs) {
    if (!isKeywordSym(kExpr)) {
      report(kExpr, "field-key", `${context} keys must be keywords such as :balance.`);
      continue;
    }
    const fieldName = stripColon(kExpr.name);
    if (seen.has(fieldName)) {
      report(kExpr, "duplicate-field", `Duplicate field "${fieldName}" in ${context}.`);
      continue;
    }
    seen.add(fieldName);
    const parsedType = parseTypeExpr(vExpr, knownAliases, report);
    if (parsedType) {
      fields.push({ name: fieldName, type: parsedType, loc: kExpr.loc });
    }
  }
  return fields;
}

function validateMetaKitExpr(
  expr: SExpr,
  scope: {
    readonly stateFields: ReadonlySet<string>;
    readonly inputFields?: ReadonlySet<string> | undefined;
    readonly locals: ReadonlySet<string>;
    readonly context: string;
  },
  report: ReportFn,
): void {
  switch (expr._tag) {
    case "Bool":
    case "Str":
      return;
    case "Num":
      if (!Number.isSafeInteger(expr.value) || expr.numericKind === "float") {
        report(expr, "non-integer", `Non-integer numeric literal ${expr.value} is not supported in ${scope.context}.`);
      }
      return;
    case "Sym": {
      const symName = expr.name;
      if (
        symName === "nil" ||
        symName === "true" ||
        symName === "false" ||
        symName === "None" ||
        symName === "Option.None" ||
        symName.startsWith(":") ||
        scope.locals.has(symName)
      ) {
        return;
      }
      if (symName === "state") return;
      if (symName === "input" && scope.inputFields !== undefined) return;
      if (symName.startsWith("state.")) {
        const field = symName.slice("state.".length);
        if (!scope.stateFields.has(field)) {
          report(expr, "unknown-field", `Unknown state field "${field}" in ${scope.context}.`);
        }
        return;
      }
      if (symName.startsWith("input.")) {
        if (scope.inputFields === undefined) {
          report(expr, "input-out-of-scope", `Cannot reference "${symName}" inside ${scope.context}.`);
          return;
        }
        const field = symName.slice("input.".length);
        if (!scope.inputFields.has(field)) {
          report(expr, "unknown-input-field", `Unknown input field "${field}" in ${scope.context}.`);
        }
        return;
      }
      report(expr, "unbound-symbol", `Unbound symbol "${symName}" in ${scope.context}.`);
      return;
    }
    case "Vector":
      for (const item of expr.items) validateMetaKitExpr(item, scope, report);
      return;
    case "Map":
      for (const [k, v] of expr.pairs) {
        validateMetaKitExpr(k, scope, report);
        validateMetaKitExpr(v, scope, report);
      }
      return;
    case "Set":
    case "Error":
      report(expr, "unsupported-syntax", `Unsupported syntax node "${expr._tag}" in ${scope.context}.`);
      return;
    case "List": {
      if (expr.items.length === 0) {
        report(expr, "empty-call", `Empty call () is not valid in ${scope.context}.`);
        return;
      }
      const opNode = expr.items[0]!;
      if (opNode._tag !== "Sym") {
        report(opNode, "dynamic-call", `Dynamic call targets are not supported in ${scope.context}.`);
        return;
      }
      const op = opNode.name;
      if (!PARTIAL_EVAL_SUPPORTED_OPS.has(op)) {
        report(opNode, "unsupported-op", `Unsupported operation "${op}" in ${scope.context}.`);
        return;
      }
      if (op === "let") {
        const bindings = expr.items[1];
        if (!bindings || bindings._tag !== "Vector" || bindings.items.length % 2 !== 0) {
          report(expr, "invalid-let", `let requires an even-length binding vector in ${scope.context}.`);
          return;
        }
        const nextLocals = new Set(scope.locals);
        for (let i = 0; i < bindings.items.length; i += 2) {
          const bName = bindings.items[i]!;
          const bVal = bindings.items[i + 1]!;
          validateMetaKitExpr(bVal, { ...scope, locals: nextLocals }, report);
          if (bName._tag !== "Sym") {
            report(bName, "invalid-let", "let binding names must be symbols.");
          } else {
            nextLocals.add(bName.name);
          }
        }
        for (const bodyItem of expr.items.slice(2)) {
          validateMetaKitExpr(bodyItem, { ...scope, locals: nextLocals }, report);
        }
        return;
      }
      for (const arg of expr.items.slice(1)) {
        validateMetaKitExpr(arg, scope, report);
      }
    }
  }
}

// =============================================================================
// Compilation Pipeline
// =============================================================================

export function compileMetaKitProgram(
  source: string,
  options: { readonly sourceId?: string } = {},
): MetaKitCompileResult {
  const sourceId = options.sourceId ?? "metakit.lisp";
  const sourceSpan = sourceLocator(source, sourceId);
  const locate = (loc: SExpr["loc"]) => {
    const prefix = source.slice(0, loc.start);
    return sourceSpan({
      ...loc,
      line: prefix.split("\n").length,
      col: loc.start - prefix.lastIndexOf("\n"),
    });
  };
  const diagnostics: Diagnostic[] = [];
  let declarations: readonly PackageableDeclaration[] = [];

  const report: ReportFn = (expr, code, message) => {
    diagnostics.push({
      code: `metakit/${code}`,
      message,
      severity: "error",
      phase: code === "parse" ? "parse" : "typecheck",
      span: locate(expr.loc),
    });
  };

  const makeResult = (program?: MetaKitProgramIR, code?: string): MetaKitCompileResult => {
    const ok = !diagnostics.some((d) => d.severity === "error");
    return {
      ok,
      declarations,
      diagnostics,
      ...(ok && program ? { program } : {}),
      ...(ok && code !== undefined ? { code } : {}),
    };
  };

  try {
    const parsed = parse(source);
    if (parsed.errors.length > 0) {
      for (const err of parsed.errors) {
        report(
          Sym("", err.loc ?? { start: 0, end: source.length, line: 1, col: 1 }),
          "parse",
          err.message,
        );
      }
      return makeResult();
    }

    const authored = toSExprMany(parsed.redTree, sourceId);
    const prelude = bootstrapMetaKitPreludes();
    const domainForms = authored.filter((e) => prelude.descriptions.get(head(e) ?? "")?.surface);

    // Mask non-domain forms (like `type`) so the descriptor elaborator checks
    // only MetaKit surface forms while preserving exact authored source spans.
    let domainSource = source;
    for (const expr of [...authored].reverse()) {
      if (!domainForms.includes(expr)) {
        domainSource =
          domainSource.slice(0, expr.loc.start) +
          source.slice(expr.loc.start, expr.loc.end).replace(/[^\r\n]/g, " ") +
          domainSource.slice(expr.loc.end);
      }
    }

    const projected = elaborateProgram(domainSource, { prelude, sourceId });
    diagnostics.push(...projected.diagnostics);
    declarations = projected.declarations;
    if (!projected.ok) return makeResult();

    // Pass 1: collect `(type ...)` declarations (aliases first, then struct entities).
    const aliases: MetaKitTypeAliasIR[] = [];
    const aliasNames = new Set<string>();
    const entitySpecs: { readonly name: string; readonly mapExpr: SExpr; readonly loc: Loc }[] = [];
    const seenTypeNames = new Set<string>();

    for (const expr of authored) {
      const formHead = head(expr);
      if (formHead === "type") {
        if (expr._tag !== "List" || expr.items.length !== 3 || !isPlainSym(expr.items[1])) {
          report(expr, "invalid-type-decl", "Write a type declaration as (type Name {:field Type ...}) or (type Name (Union ...)).");
          continue;
        }
        const tName = expr.items[1].name;
        const body = expr.items[2]!;
        if (seenTypeNames.has(tName)) {
          report(expr.items[1], "duplicate-type", `Type "${tName}" is declared more than once.`);
          continue;
        }
        seenTypeNames.add(tName);
        if (body._tag === "Map") {
          entitySpecs.push({ name: tName, mapExpr: body, loc: expr.loc });
        } else {
          const parsedAlias = parseTypeExpr(body, aliasNames, report);
          if (parsedAlias) {
            aliasNames.add(tName);
            aliases.push({ name: tName, type: parsedAlias, loc: expr.loc });
          }
        }
      } else if (
        formHead !== "invariant" &&
        formHead !== "transition" &&
        formHead !== "machine"
      ) {
        report(
          expr,
          "top-level-form",
          `Unexpected top-level form "${formHead ?? expr._tag}". MetaKit programs accept type, invariant, transition, and machine declarations.`,
        );
      }
    }

    const entityMap = new Map<string, {
      readonly name: string;
      readonly fields: readonly MetaKitFieldIR[];
      readonly fieldSet: ReadonlySet<string>;
      readonly invariants: MetaKitInvariantIR[];
      readonly loc: Loc;
    }>();

    for (const spec of entitySpecs) {
      const fields = parseFieldMap(spec.mapExpr, aliasNames, report, `entity ${spec.name}`);
      if (fields) {
        entityMap.set(spec.name, {
          name: spec.name,
          fields,
          fieldSet: new Set(fields.map((f) => f.name)),
          invariants: [],
          loc: spec.loc,
        });
      }
    }

    // Pass 2: parse `(invariant EntityName expr)`.
    const invariants: MetaKitInvariantIR[] = [];
    for (const expr of authored) {
      if (head(expr) !== "invariant" || expr._tag !== "List") continue;
      const [, entityNode, invExpr] = expr.items;
      if (!isPlainSym(entityNode) || !invExpr) {
        report(expr, "invalid-invariant", "Write an invariant as (invariant EntityName expr).");
        continue;
      }
      const entity = entityMap.get(entityNode.name);
      if (!entity) {
        report(entityNode, "unknown-entity", `Invariant references unknown struct entity "${entityNode.name}".`);
        continue;
      }
      const normalized = normalizeInvariantExpr(invExpr, entity.fieldSet);
      validateMetaKitExpr(
        normalized,
        {
          stateFields: entity.fieldSet,
          locals: new Set(),
          context: `invariant on ${entity.name}`,
        },
        report,
      );
      const ir: MetaKitInvariantIR = {
        entity: entity.name,
        expr: normalized,
        source: formatMetaKitSExpr(normalized),
        loc: expr.loc,
      };
      entity.invariants.push(ir);
      invariants.push(ir);
    }

    // Pass 3: parse `(transition Name {:state Entity :input {...} :when expr :apply [...]})`.
    const transitions: MetaKitTransitionIR[] = [];
    const transitionMap = new Map<string, MetaKitTransitionIR>();

    for (const expr of authored) {
      if (head(expr) !== "transition" || expr._tag !== "List") continue;
      const [, nameNode, specNode] = expr.items;
      if (!isPlainSym(nameNode) || specNode?._tag !== "Map") {
        report(expr, "invalid-transition", "Write a transition as (transition Name {:state Entity :input {...} :when expr :apply [...]}).");
        continue;
      }
      const tName = nameNode.name;
      if (transitionMap.has(tName)) {
        report(nameNode, "duplicate-transition", `Transition "${tName}" is declared more than once.`);
        continue;
      }

      const specEntries = new Map<string, SExpr>();
      for (const [k, v] of specNode.pairs) {
        if (!isKeywordSym(k)) {
          report(k, "transition-key", `Transition "${tName}" spec keys must be keywords (:state, :input, :when, :apply).`);
          continue;
        }
        const key = stripColon(k.name);
        if (!["state", "input", "when", "apply"].includes(key)) {
          report(k, "unknown-transition-key", `Unknown key ":${key}" in transition "${tName}". Expected :state, :input, :when, or :apply.`);
          continue;
        }
        specEntries.set(key, v);
      }

      const stateNode = specEntries.get("state");
      if (!isPlainSym(stateNode)) {
        report(stateNode ?? specNode, "missing-state", `Transition "${tName}" requires :state EntityName.`);
        continue;
      }
      const entity = entityMap.get(stateNode.name);
      if (!entity) {
        report(stateNode, "unknown-entity", `Transition "${tName}" references unknown state entity "${stateNode.name}".`);
        continue;
      }

      const inputNode = specEntries.get("input");
      let inputFields: MetaKitFieldIR[] = [];
      if (inputNode !== undefined) {
        const parsed = parseFieldMap(inputNode, aliasNames, report, `transition ${tName} :input`);
        if (parsed) inputFields = parsed;
      }
      const inputFieldSet = new Set(inputFields.map((f) => f.name));

      const whenExpr = specEntries.get("when") ?? Bool(true, specNode.loc);
      validateMetaKitExpr(
        whenExpr,
        {
          stateFields: entity.fieldSet,
          inputFields: inputFieldSet,
          locals: new Set(),
          context: `transition ${tName} :when`,
        },
        report,
      );

      const applyNode = specEntries.get("apply");
      const writes: MetaKitFieldWriteIR[] = [];
      if (!applyNode || applyNode._tag !== "Vector") {
        report(applyNode ?? specNode, "missing-apply", `Transition "${tName}" requires :apply [(set :field expr) ...].`);
      } else {
        const writtenFields = new Set<string>();
        for (const item of applyNode.items) {
          if (
            item._tag !== "List" ||
            item.items.length !== 3 ||
            name(item.items[0]) !== "set" ||
            !isKeywordSym(item.items[1])
          ) {
            report(item, "invalid-write", `Each :apply entry in "${tName}" must be (set :field expr).`);
            continue;
          }
          const fieldName = stripColon(item.items[1].name);
          const valueExpr = item.items[2]!;
          if (!entity.fieldSet.has(fieldName)) {
            report(item.items[1], "unknown-field", `Transition "${tName}" writes unknown field "${fieldName}" on ${entity.name}.`);
            continue;
          }
          if (writtenFields.has(fieldName)) {
            report(item.items[1], "duplicate-write", `Transition "${tName}" writes field "${fieldName}" more than once.`);
            continue;
          }
          writtenFields.add(fieldName);
          validateMetaKitExpr(
            valueExpr,
            {
              stateFields: entity.fieldSet,
              inputFields: inputFieldSet,
              locals: new Set(),
              context: `transition ${tName} (set :${fieldName} ...)`,
            },
            report,
          );
          writes.push({
            field: fieldName,
            expr: valueExpr,
            source: formatMetaKitSExpr(valueExpr),
            loc: item.loc,
          });
        }
      }

      const tIr: MetaKitTransitionIR = {
        name: tName,
        stateEntity: entity.name,
        inputFields,
        whenExpr,
        whenSource: formatMetaKitSExpr(whenExpr),
        writes,
        loc: expr.loc,
      };
      transitions.push(tIr);
      transitionMap.set(tName, tIr);
    }

    // Pass 4: parse `(machine Name {:state Entity :transitions [T1 T2 ...]})`.
    const machines: MetaKitMachineIR[] = [];
    const seenMachines = new Set<string>();

    for (const expr of authored) {
      if (head(expr) !== "machine" || expr._tag !== "List") continue;
      const [, nameNode, specNode] = expr.items;
      if (!isPlainSym(nameNode) || specNode?._tag !== "Map") {
        report(expr, "invalid-machine", "Write a machine as (machine Name {:state Entity :transitions [T1 T2 ...]}).");
        continue;
      }
      const mName = nameNode.name;
      if (seenMachines.has(mName)) {
        report(nameNode, "duplicate-machine", `Machine "${mName}" is declared more than once.`);
        continue;
      }
      seenMachines.add(mName);

      const specEntries = new Map<string, SExpr>();
      for (const [k, v] of specNode.pairs) {
        if (!isKeywordSym(k)) {
          report(k, "machine-key", `Machine "${mName}" spec keys must be keywords (:state, :transitions).`);
          continue;
        }
        const key = stripColon(k.name);
        if (!["state", "transitions"].includes(key)) {
          report(k, "unknown-machine-key", `Unknown key ":${key}" in machine "${mName}". Expected :state or :transitions.`);
          continue;
        }
        specEntries.set(key, v);
      }

      const stateNode = specEntries.get("state");
      if (!isPlainSym(stateNode)) {
        report(stateNode ?? specNode, "missing-state", `Machine "${mName}" requires :state EntityName.`);
        continue;
      }
      const entity = entityMap.get(stateNode.name);
      if (!entity) {
        report(stateNode, "unknown-entity", `Machine "${mName}" references unknown state entity "${stateNode.name}".`);
        continue;
      }

      const transNode = specEntries.get("transitions");
      const transitionNames: string[] = [];
      if (!transNode || transNode._tag !== "Vector") {
        report(transNode ?? specNode, "missing-transitions", `Machine "${mName}" requires :transitions [TransitionName ...].`);
      } else {
        for (const item of transNode.items) {
          if (!isPlainSym(item)) {
            report(item, "invalid-transition-ref", `Machine "${mName}" :transitions entries must be transition symbols.`);
            continue;
          }
          const t = transitionMap.get(item.name);
          if (!t) {
            report(item, "unknown-transition", `Machine "${mName}" references unknown transition "${item.name}".`);
            continue;
          }
          if (t.stateEntity !== entity.name) {
            report(
              item,
              "state-mismatch",
              `Transition "${t.name}" targets state "${t.stateEntity}", which does not match machine "${mName}" state "${entity.name}".`,
            );
            continue;
          }
          transitionNames.push(t.name);
        }
      }

      machines.push({
        name: mName,
        stateEntity: entity.name,
        transitionNames,
        loc: expr.loc,
      });
    }

    if (diagnostics.some((d) => d.severity === "error")) {
      return makeResult();
    }

    const entities: MetaKitEntityIR[] = [...entityMap.values()].map((e) => ({
      name: e.name,
      fields: e.fields,
      invariants: e.invariants,
      loc: e.loc,
    }));

    const program: MetaKitProgramIR = {
      sourceId,
      aliases,
      entities,
      invariants,
      transitions,
      machines,
    };

    const code = emitMetaKitTypeScript(program);
    return makeResult(program, code);
  } catch (error) {
    const loc =
      error instanceof Error && "loc" in error
        ? (error.loc as SExpr["loc"])
        : { start: 0, end: source.length, line: 1, col: 1 };
    report(Sym("", loc), "syntax", error instanceof Error ? error.message : String(error));
    return makeResult();
  }
}

// =============================================================================
// @doeixd/metakit Effect 4 TypeScript Emission
// =============================================================================

function emitSchemaType(t: MetaKitTypeExpr): string {
  switch (t._tag) {
    case "Primitive":
      switch (t.name) {
        case "Int":
          return "Schema.Int";
        case "Float":
          return "Schema.Number";
        case "String":
          return "Schema.String";
        case "Bool":
          return "Schema.Boolean";
      }
    case "Literals":
      if (t.values.length === 0) return "Schema.Never";
      if (t.values.length === 1) return `Schema.Literal(${JSON.stringify(t.values[0])})`;
      return `Schema.Literals([${t.values.map((v) => JSON.stringify(v)).join(", ")}])`;
    case "Option":
      return `Schema.Option(${emitSchemaType(t.item)})`;
    case "List":
      return `Schema.Array(${emitSchemaType(t.item)})`;
    case "Ref":
      return typeName(t.name);
  }
}

function emitMetaKitExpr(expr: SExpr, mode: "entity" | "transition"): string {
  switch (expr._tag) {
    case "Bool":
      return `Expr.lit(${expr.value ? "true" : "false"})`;
    case "Num":
      return `Expr.lit(${expr.value})`;
    case "Str":
      return `Expr.lit(${JSON.stringify(expr.value)})`;
    case "Sym": {
      const s = expr.name;
      if (s === "nil") return "Expr.lit(null)";
      if (s === "true") return "Expr.lit(true)";
      if (s === "false") return "Expr.lit(false)";
      if (s.startsWith(":")) return `Expr.lit(${JSON.stringify(s)})`;
      if (s.startsWith("state.")) {
        const field = s.slice("state.".length);
        return mode === "entity"
          ? `Expr.field(${JSON.stringify(field)})`
          : `Expr.state(${JSON.stringify(field)})`;
      }
      if (s.startsWith("input.")) {
        const field = s.slice("input.".length);
        return `Expr.input(${JSON.stringify(field)})`;
      }
      return `Expr.var(${JSON.stringify(s)})`;
    }
    case "Vector":
      return `Expr.lit([${expr.items.map((item) => emitMetaKitExpr(item, mode)).join(", ")}])`;
    case "List": {
      const opNode = expr.items[0];
      if (!opNode || opNode._tag !== "Sym") {
        return `Expr.lit(null)`;
      }
      const op = opNode.name;
      const args = expr.items.slice(1).map((a) => emitMetaKitExpr(a, mode));
      switch (op) {
        case "and":
          return `Expr.and(${args.join(", ")})`;
        case "or":
          return `Expr.or(${args.join(", ")})`;
        case "not":
          return `Expr.not(${args[0] ?? "Expr.lit(false)"})`;
        case "implies":
          return `Expr.implies(${args[0]}, ${args[1]})`;
        case "if":
          return `Expr.if(${args[0]}, ${args[1]}, ${args[2] ?? "Expr.lit(null)"})`;
        case "=":
          if (args.length <= 2) return `Expr.eq(${args[0]}, ${args[1]})`;
          return `Expr.and(${args.slice(1).map((rhs) => `Expr.eq(${args[0]}, ${rhs})`).join(", ")})`;
        case "!=":
        case "not=":
          return `Expr.neq(${args[0]}, ${args[1]})`;
        case "<":
          return `Expr.lt(${args[0]}, ${args[1]})`;
        case "<=":
          return `Expr.lte(${args[0]}, ${args[1]})`;
        case ">":
          return `Expr.gt(${args[0]}, ${args[1]})`;
        case ">=":
          return `Expr.gte(${args[0]}, ${args[1]})`;
        case "+":
          return `Expr.add(${args.join(", ")})`;
        case "-":
          return args.length === 1 ? `Expr.neg(${args[0]})` : `Expr.sub(${args.join(", ")})`;
        case "nil?":
          return `Expr.isNull(${args[0]})`;
        case "some?":
          return `Expr.not(Expr.isNull(${args[0]}))`;
        case "contains?":
        case "includes?":
          return `Expr.includes(${args[0]}, ${args[1]})`;
        default:
          return `Expr.call(${JSON.stringify(op)}, [${args.join(", ")}])`;
      }
    }
    default:
      return "Expr.lit(null)";
  }
}

function emitStructFields(fields: readonly MetaKitFieldIR[], indent: string): string {
  if (fields.length === 0) return "{}";
  const lines = fields.map(
    (f) => `${indent}  ${propertyName(f.name)}: ${emitSchemaType(f.type)},`,
  );
  return `{\n${lines.join("\n")}\n${indent}}`;
}

/** Emit idiomatic `@doeixd/metakit` Effect 4 TypeScript for a compiled MetaKit program. */
export function emitMetaKitTypeScript(program: MetaKitProgramIR): string {
  const sections: string[] = [];

  const metakitImports = new Set<string>(["Expr"]);
  if (program.entities.some((e) => e.invariants.length > 0)) metakitImports.add("Sql");
  if (program.transitions.length > 0) metakitImports.add("Transition");
  if (program.machines.length > 0) {
    metakitImports.add("Machine");
    metakitImports.add("Prove");
  }

  sections.push(
    [
      'import { Schema } from "effect";',
      `import { ${[...metakitImports].sort().join(", ")} } from "@doeixd/metakit";`,
    ].join("\n"),
  );

  for (const alias of program.aliases) {
    const tsName = typeName(alias.name);
    sections.push(
      [
        `export const ${tsName} = ${emitSchemaType(alias.type)};`,
        `export type ${tsName} = typeof ${tsName}.Type;`,
      ].join("\n"),
    );
  }

  for (const entity of program.entities) {
    const tsName = typeName(entity.name);
    const structExpr = `Schema.Struct(${emitStructFields(entity.fields, "")})`;
    if (entity.invariants.length === 0) {
      sections.push(
        [
          `export const ${tsName} = ${structExpr};`,
          `export type ${tsName} = typeof ${tsName}.Type;`,
        ].join("\n"),
      );
    } else {
      const refines = entity.invariants.map(
        (inv) => `  Expr.refine(${emitMetaKitExpr(inv.expr, "entity")}),`,
      );
      sections.push(
        [
          `export const ${tsName} = ${structExpr}.pipe(`,
          ...refines,
          `);`,
          `export type ${tsName} = typeof ${tsName}.Type;`,
          ``,
          `export const ${tsName}CheckSql = Sql.toCheck(${tsName});`,
        ].join("\n"),
      );
    }
  }

  for (const transition of program.transitions) {
    const tsName = typeName(transition.name);
    const stateTsName = typeName(transition.stateEntity);
    const inputExpr = `Schema.Struct(${emitStructFields(transition.inputFields, "  ")})`;
    const whenCode = emitMetaKitExpr(transition.whenExpr, "transition");
    const applyLines = transition.writes.map(
      (w) => `    Transition.set(${JSON.stringify(w.field)}, ${emitMetaKitExpr(w.expr, "transition")}),`,
    );
    sections.push(
      [
        `export const ${tsName} = Transition.make({`,
        `  name: ${JSON.stringify(transition.name)},`,
        `  state: ${stateTsName},`,
        `  input: ${inputExpr},`,
        `  when: ${whenCode},`,
        `  apply: [`,
        ...applyLines,
        `  ],`,
        `});`,
      ].join("\n"),
    );
  }

  for (const machine of program.machines) {
    const tsName = typeName(machine.name);
    const stateTsName = typeName(machine.stateEntity);
    const refs = machine.transitionNames.map((t) => typeName(t)).join(", ");
    sections.push(
      [
        `export const ${tsName} = Machine.make({`,
        `  name: ${JSON.stringify(machine.name)},`,
        `  state: ${stateTsName},`,
        `  transitions: [${refs}],`,
        `});`,
        ``,
        `export const ${tsName}Proof = Prove.machine(${tsName});`,
      ].join("\n"),
    );
  }

  return `${sections.join("\n\n")}\n`;
}

// =============================================================================
// Live 3-Valued Partial Evaluation (`evaluateTransitionCan`)
// =============================================================================

function isRawPartialEnv(value: MetaKitPartialEnvInput | PartialEnv): value is PartialEnv {
  return "bindings" in value && value.bindings instanceof Map;
}

function buildTransitionPartialEnv(
  entity: MetaKitEntityIR | undefined,
  transition: MetaKitTransitionIR,
  partial: MetaKitPartialEnvInput | PartialEnv | undefined,
): PartialEnv {
  if (!partial) return emptyPartialEnv();
  if (isRawPartialEnv(partial)) return partial;

  let env = emptyPartialEnv();

  // State bindings: bind each known field as `state.<field>`, and leave missing
  // or `undefined` fields explicitly unknown so partial states never collapse
  // missing fields to `null`.
  const stateRecord = partial.state;
  const knownStateObj: Record<string, WorkflowValue> = {};
  let allStateFieldsKnown = entity !== undefined && stateRecord !== undefined;

  if (stateRecord) {
    for (const [key, val] of Object.entries(stateRecord)) {
      if (val !== undefined) {
        env = bindKnown(env, `state.${key}`, val);
        knownStateObj[key] = val;
      } else {
        env = bindUnknown(env, `state.${key}`, `state.${key} is unknown.`);
        allStateFieldsKnown = false;
      }
    }
  }
  if (entity) {
    for (const field of entity.fields) {
      if (!stateRecord || stateRecord[field.name] === undefined) {
        env = bindUnknown(env, `state.${field.name}`, `state.${field.name} is unknown.`);
        allStateFieldsKnown = false;
      }
    }
  }
  if (allStateFieldsKnown) {
    env = bindKnown(env, "state", knownStateObj);
  }

  // Input bindings: same partial-safe discipline.
  const inputRecord = partial.input;
  const knownInputObj: Record<string, WorkflowValue> = {};
  let allInputFieldsKnown = inputRecord !== undefined;

  if (inputRecord) {
    for (const [key, val] of Object.entries(inputRecord)) {
      if (val !== undefined) {
        env = bindKnown(env, `input.${key}`, val);
        knownInputObj[key] = val;
      } else {
        env = bindUnknown(env, `input.${key}`, `input.${key} is unknown.`);
        allInputFieldsKnown = false;
      }
    }
  }
  for (const field of transition.inputFields) {
    if (!inputRecord || inputRecord[field.name] === undefined) {
      env = bindUnknown(env, `input.${field.name}`, `input.${field.name} is unknown.`);
      allInputFieldsKnown = false;
    }
  }
  if (allInputFieldsKnown) {
    env = bindKnown(env, "input", knownInputObj);
  }

  return env;
}

/**
 * Live 3-valued partial evaluation of a transition's `:when` guard using
 * `packages/core/src/verification/partial-eval.ts` (`judge` + `residualize`).
 */
export function evaluateTransitionCan(
  program: MetaKitProgramIR,
  transitionName: string,
  partialEnv?: MetaKitPartialEnvInput | PartialEnv,
): MetaKitCanResult {
  const transition = program.transitions.find((t) => t.name === transitionName);
  if (!transition) {
    throw new Error(`Unknown MetaKit transition "${transitionName}".`);
  }
  const entity = program.entities.find((e) => e.name === transition.stateEntity);
  const env = buildTransitionPartialEnv(entity, transition, partialEnv);
  const evalOpts = { sourceId: program.sourceId };

  const rawVerdict = judge(transition.whenExpr, env, evalOpts);
  const residual =
    rawVerdict._tag === "Unknown"
      ? rawVerdict.residual
      : residualize(transition.whenExpr, env, evalOpts);
  const reasons: readonly UnknownReason[] =
    rawVerdict._tag === "Unknown" ? rawVerdict.reasons : [];
  const missingBindings = [
    ...new Set(
      reasons
        .filter((r) => r.kind === "missing-binding" && r.symbol !== undefined)
        .map((r) => r.symbol!),
    ),
  ];

  return {
    transition: transition.name,
    verdict: rawVerdict._tag,
    rawVerdict,
    residual,
    residualSource: formatMetaKitSExpr(residual),
    reasons,
    missingBindings,
  };
}

// =============================================================================
// Live Bounded Invariant Check (`checkMachineInvariants`)
// =============================================================================

const DEFAULT_INT_DOMAIN: readonly WorkflowValue[] = [-1, 0, 1, 2, 5, 10];
const DEFAULT_BOOL_DOMAIN: readonly WorkflowValue[] = [false, true];
const DEFAULT_STRING_DOMAIN: readonly WorkflowValue[] = ["a", "b"];

function resolveType(
  t: MetaKitTypeExpr,
  aliasMap: ReadonlyMap<string, MetaKitTypeExpr>,
): MetaKitTypeExpr {
  let current = t;
  const seen = new Set<string>();
  while (current._tag === "Ref" && !seen.has(current.name)) {
    seen.add(current.name);
    const next = aliasMap.get(current.name);
    if (!next) break;
    current = next;
  }
  return current;
}

function defaultDomainForType(
  t: MetaKitTypeExpr,
  aliasMap: ReadonlyMap<string, MetaKitTypeExpr>,
): readonly WorkflowValue[] {
  const resolved = resolveType(t, aliasMap);
  switch (resolved._tag) {
    case "Literals":
      return resolved.values;
    case "Primitive":
      switch (resolved.name) {
        case "Bool":
          return DEFAULT_BOOL_DOMAIN;
        case "Int":
        case "Float":
          return DEFAULT_INT_DOMAIN;
        case "String":
          return DEFAULT_STRING_DOMAIN;
      }
    case "Option":
      return [null, ...defaultDomainForType(resolved.item, aliasMap)];
    case "List":
      return [[]];
    case "Ref":
      return DEFAULT_STRING_DOMAIN;
  }
}

function resolveFieldDomain(
  field: MetaKitFieldIR,
  qualifiers: readonly string[],
  domains: MetaKitDomainMap | undefined,
  aliasMap: ReadonlyMap<string, MetaKitTypeExpr>,
): readonly WorkflowValue[] {
  if (domains) {
    for (const key of qualifiers) {
      if (Object.prototype.hasOwnProperty.call(domains, key)) {
        return domains[key]!;
      }
    }
    if (Object.prototype.hasOwnProperty.call(domains, field.name)) {
      return domains[field.name]!;
    }
  }
  return defaultDomainForType(field.type, aliasMap);
}

function* cartesianRecords(
  fields: readonly { readonly name: string; readonly values: readonly WorkflowValue[] }[],
): Generator<Record<string, WorkflowValue>> {
  if (fields.length === 0) {
    yield {};
    return;
  }
  const indices = new Array<number>(fields.length).fill(0);
  for (const f of fields) {
    if (f.values.length === 0) return;
  }
  while (true) {
    const rec: Record<string, WorkflowValue> = {};
    for (let i = 0; i < fields.length; i++) {
      rec[fields[i]!.name] = fields[i]!.values[indices[i]!]!;
    }
    yield rec;
    let pos = fields.length - 1;
    while (pos >= 0) {
      indices[pos]!++;
      if (indices[pos]! < fields[pos]!.values.length) break;
      indices[pos] = 0;
      pos--;
    }
    if (pos < 0) return;
  }
}

function isTruthyValue(v: WorkflowValue): boolean {
  return v !== false && v !== null;
}

/**
 * Find the exact failing clause of an invariant on `state`.
 * If the invariant is a top-level `(and c1 c2 ...)`, returns the first failing
 * conjunct for clearer counterexample reporting.
 */
function findViolatedClause(
  inv: MetaKitInvariantIR,
  state: Readonly<Record<string, WorkflowValue>>,
  sourceId: string,
): { readonly violatedExpr: SExpr; readonly violated: string } | undefined {
  const env: Readonly<Record<string, WorkflowValue>> = { state };
  if (
    inv.expr._tag === "List" &&
    inv.expr.items[0]?._tag === "Sym" &&
    inv.expr.items[0].name === "and"
  ) {
    for (const clause of inv.expr.items.slice(1)) {
      if (!isTruthyValue(evalConcrete(clause, env, { sourceId }))) {
        return { violatedExpr: clause, violated: formatMetaKitSExpr(clause) };
      }
    }
    return undefined;
  }
  if (!isTruthyValue(evalConcrete(inv.expr, env, { sourceId }))) {
    return { violatedExpr: inv.expr, violated: inv.source };
  }
  return undefined;
}

/**
 * Bounded inductive invariant verification over finite field domains.
 *
 * For every valid pre-state `before` (satisfying all invariants of the machine's
 * state entity) and every input in the finite domain: if a transition's `:when`
 * guard holds, applies its `:apply` writes to compute `after` and verifies that
 * every entity invariant still holds on `after`.
 */
export function checkMachineInvariants(
  program: MetaKitProgramIR,
  domains?: MetaKitDomainMap,
  options: MetaKitCheckOptions = {},
): MetaKitInvariantCheckResult {
  const maxChecks = options.maxChecks ?? 100_000;
  const machine = options.machineName
    ? program.machines.find((m) => m.name === options.machineName)
    : program.machines[0];

  if (!machine) {
    return {
      machine: options.machineName ?? "<none>",
      entity: "<none>",
      verdict: "inconclusive",
      validStatesChecked: 0,
      totalTransitionsChecked: 0,
      totalFiredTransitions: 0,
      perTransition: [],
      reason: options.machineName
        ? `Machine "${options.machineName}" was not found.`
        : "Program does not declare any machine.",
    };
  }

  const entity = program.entities.find((e) => e.name === machine.stateEntity);
  if (!entity) {
    return {
      machine: machine.name,
      entity: machine.stateEntity,
      verdict: "inconclusive",
      validStatesChecked: 0,
      totalTransitionsChecked: 0,
      totalFiredTransitions: 0,
      perTransition: [],
      reason: `State entity "${machine.stateEntity}" was not found.`,
    };
  }

  const aliasMap = new Map<string, MetaKitTypeExpr>(
    program.aliases.map((a) => [a.name, a.type]),
  );

  const stateFieldDomains = entity.fields.map((field) => ({
    name: field.name,
    values: resolveFieldDomain(
      field,
      [`${entity.name}.${field.name}`, `state.${field.name}`],
      domains,
      aliasMap,
    ),
  }));

  // Collect all valid pre-states satisfying every invariant on `entity`.
  const validStates: Readonly<Record<string, WorkflowValue>>[] = [];
  let enumeratedStates = 0;
  try {
    for (const candidate of cartesianRecords(stateFieldDomains)) {
      enumeratedStates++;
      if (enumeratedStates > maxChecks) {
        return {
          machine: machine.name,
          entity: entity.name,
          verdict: "inconclusive",
          validStatesChecked: validStates.length,
          totalTransitionsChecked: 0,
          totalFiredTransitions: 0,
          perTransition: [],
          reason: `State-space budget exceeded (${maxChecks} candidate states).`,
        };
      }
      const env = { state: candidate };
      const ok = entity.invariants.every((inv) =>
        isTruthyValue(evalConcrete(inv.expr, env, { sourceId: program.sourceId })),
      );
      if (ok) {
        validStates.push(candidate);
      }
    }
  } catch (error) {
    return {
      machine: machine.name,
      entity: entity.name,
      verdict: "inconclusive",
      validStatesChecked: validStates.length,
      totalTransitionsChecked: 0,
      totalFiredTransitions: 0,
      perTransition: [],
      reason:
        error instanceof ConcreteEvalError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error),
    };
  }

  const perTransition: MetaKitTransitionCheckSummary[] = [];
  let totalTransitionsChecked = 0;
  let totalFiredTransitions = 0;
  let firstCounterexample: MetaKitCounterexample | undefined;

  for (const tName of machine.transitionNames) {
    const transition = program.transitions.find((t) => t.name === tName);
    if (!transition) continue;

    const inputFieldDomains = transition.inputFields.map((field) => ({
      name: field.name,
      values: resolveFieldDomain(
        field,
        [`${transition.name}.${field.name}`, `input.${field.name}`],
        domains,
        aliasMap,
      ),
    }));

    const inputs: Readonly<Record<string, WorkflowValue>>[] = [
      ...cartesianRecords(inputFieldDomains),
    ];

    let checkedPairs = 0;
    let firedPairs = 0;
    let transitionCounterexample: MetaKitCounterexample | undefined;

    try {
      outer: for (const before of validStates) {
        for (const input of inputs) {
          checkedPairs++;
          totalTransitionsChecked++;
          if (totalTransitionsChecked > maxChecks) {
            return {
              machine: machine.name,
              entity: entity.name,
              verdict: "inconclusive",
              validStatesChecked: validStates.length,
              totalTransitionsChecked,
              totalFiredTransitions,
              perTransition,
              reason: `Transition-check budget exceeded (${maxChecks} checks).`,
            };
          }

          const env: Readonly<Record<string, WorkflowValue>> = { state: before, input };
          const guardVal = evalConcrete(transition.whenExpr, env, {
            sourceId: program.sourceId,
          });
          if (!isTruthyValue(guardVal)) continue;

          firedPairs++;
          totalFiredTransitions++;

          const after: Record<string, WorkflowValue> = { ...before };
          for (const write of transition.writes) {
            after[write.field] = evalConcrete(write.expr, env, {
              sourceId: program.sourceId,
            });
          }

          for (const inv of entity.invariants) {
            const violation = findViolatedClause(inv, after, program.sourceId);
            if (violation) {
              transitionCounterexample = {
                machine: machine.name,
                transition: transition.name,
                before,
                input,
                after,
                violated: violation.violated,
                violatedInvariant: inv.source,
                violatedExpr: violation.violatedExpr,
              };
              if (!firstCounterexample) {
                firstCounterexample = transitionCounterexample;
              }
              break outer;
            }
          }
        }
      }
    } catch (error) {
      return {
        machine: machine.name,
        entity: entity.name,
        verdict: "inconclusive",
        validStatesChecked: validStates.length,
        totalTransitionsChecked,
        totalFiredTransitions,
        perTransition,
        reason:
          error instanceof ConcreteEvalError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error),
      };
    }

    perTransition.push({
      transition: transition.name,
      checkedPairs,
      firedPairs,
      status: transitionCounterexample
        ? "counterexample"
        : firedPairs === 0
          ? "vacuous"
          : "holds-in-model",
      ...(transitionCounterexample ? { counterexample: transitionCounterexample } : {}),
    });
  }

  return {
    machine: machine.name,
    entity: entity.name,
    verdict: firstCounterexample ? "counterexample" : "holds-in-model",
    validStatesChecked: validStates.length,
    totalTransitionsChecked,
    totalFiredTransitions,
    perTransition,
    ...(firstCounterexample ? { counterexample: firstCounterexample } : {}),
  };
}
