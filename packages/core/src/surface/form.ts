import { replaceSyntax, surfaceError, SurfaceInputError } from "./errors.js";
import { descriptorConstant } from "./metadata.js";
import { formatSExpr, formatSExprMany } from "../Formatter.js";
import {buildDescriptorTreeLayoutAliases,rewriteDescriptorTreeLayoutAliases} from "../descriptor/descriptor-tree-aliases.js";
import { createMetaBuiltins, type HostedMetaBuiltinsFactory } from "../descriptor/meta-builtins.js";
import { datum, syntaxForDatum } from "./datum.js";
import { typeCheckDescriptorTree } from "../descriptor/descriptor-tree-check.js";
import { coerceProgram } from "./coerce.js";
import { reachableHelpers } from "./helpers.js";
import { typeSyntaxErrors, retiredNumericTypeErrors, unknownTypeReferences, primitiveTypeNames, typeHoleMetadata, refinementMetadata, refinementTargetErrors } from "./type-syntax.js";
import { InferenceError, KernelTypeError, type KernelError } from "../diagnostic/errors.js";
import { KKeyword, KSymbol, mapKey, mapKeyValue, isKKeyword, isKSymbol } from "../evaluator/types.js";
import { Effect, Layer, Ref } from "effect";
import type { Loc, SExpr } from "../reader/types.js";
import { parse } from "../reader/parser.js";
import { toSExprMany } from "../reader/to-sexpr.js";
import { authorNames, failureLocation, type DiagnosticTextEdit } from "../diagnostic/diagnostic.js";
import { closestName } from "../diagnostic/closest-name.js";
import type { FormDescriptor, FormReject, IdentifierSpec, SlotSpec, DescriptorExtensionValue } from "../descriptor/FormDescriptor.js";
import { ElaborationError, type ElaborationHook, type HookInput, type SemanticEnvironment } from "../descriptor/ElaborationHook.js";
import { SimpleNormalizedSlots, type SlotValue } from "../descriptor/NormalizedSlots.js";
import { Env } from "../Env.js";
import { defaultBuiltins } from "../builtins/index.js";
import { evaluateExpandedExprs, expandExprs } from "../evaluator/eval.js";
import { elaborationStepLimit } from "../evaluator/elaboration-limit.js";
import type { KValue, BuiltinFn } from "../evaluator/types.js";
import { flattenRow, showType, type Type } from "../type/types.js";
import { InferContext, makeOwnedInferContext } from "../type/context.js";
import { typeExprToType } from "../type/infer-core.js";
import { parseTypeExpr } from "../type/type-parser.js";
import { kValueToSExpr } from "../evaluator/quasiquote.js";
import { assignType } from "../type/assign.js";
import type { Diagnostic, HookRepair } from "../descriptor/ElaborationHook.js";
import { head, name, sym, list } from "./effect.js";
import { contractErrors, typeDescriptor, normalizeContractValue } from "./contract.js";
import { resolveTypeAlias } from "./type-alias.js";
import { FILE_REF_TYPE, isFileHole, resolveFileHole } from "./file-hole.js";
import type { FormDescriptorRegistry } from "../descriptor/FormDescriptorRegistry.js";
import { SimpleSemanticEnvironment } from "../descriptor/SemanticEnvironment.js";
import { toJsonValue } from "../descriptor/elaborate.js";
import { namespaceOf, stripTypeMetadata } from "./domain.js";

export interface UnifiedForm {
  readonly pattern: readonly SExpr[];
  readonly holes: ReadonlyMap<string, SExpr>;
  readonly options: ReadonlyMap<string, SExpr>;
  readonly body: SExpr;
  readonly ir?: SExpr;
  readonly helpers: readonly SExpr[];
  readonly types: ReadonlyMap<string,SExpr>;
}

/** Documentation and constant metadata do not belong to the executable closure. */
export function formHookExpressions(spec: Pick<UnifiedForm, "body" | "options">): readonly SExpr[] {
  return [spec.body, ...[...spec.options].filter(([key]) => key !== ":examples" && key !== ":rejects" && key !== ":extensions").map(([, value]) => value)];
}

function formExamples(value: SExpr | undefined, formName: string): readonly string[] | undefined {
  if (!value) return undefined;
  const invalid = (at: SExpr): never => {
    throw surfaceError(`form ${formName}: :examples expects a vector of nonempty program vectors or source strings`, at, "elaborate/form-definition");
  };
  if (value._tag !== "Vector") return invalid(value);
  return value.items.map(example => {
    if (example._tag === "Str" && example.value.trim()) return example.value.trim();
    if (example._tag === "Vector" && example.items.length) return formatSExprMany(example.items).trimEnd();
    return invalid(example);
  });
}

function rejectSourceText(rawSource: SExpr): string | undefined {
  if (rawSource._tag === "Str" && rawSource.value.trim()) return rawSource.value.trim();
  if (rawSource._tag === "Vector" && rawSource.items.length) return formatSExprMany(rawSource.items).trimEnd();
  if (rawSource._tag === "List" && rawSource.items.length) return formatSExpr(rawSource).trimEnd();
  return undefined;
}

function formRejects(value: SExpr | undefined, formName: string): readonly FormReject[] | undefined {
  if (!value) return undefined;
  const invalid = (at: SExpr, detail = ":rejects expects a vector of [source expected-code ...] entries"): never => {
    throw surfaceError(`form ${formName}: ${detail}`, at, "elaborate/form-definition");
  };
  if (value._tag !== "Vector") return invalid(value);
  return value.items.map(entry => {
    if (entry._tag !== "Vector" || entry.items.length < 2) return invalid(entry);
    const [rawSource, rawCode, ...rest] = entry.items as [SExpr, SExpr, ...SExpr[]];
    const source = rejectSourceText(rawSource);
    if (!source) return invalid(rawSource);
    let expectedCode: string;
    if (rawCode._tag === "Str" && rawCode.value.trim()) expectedCode = rawCode.value.trim().replace(/^:/, "");
    else if (rawCode._tag === "Sym" && rawCode.name.startsWith(":") && rawCode.name.length > 1) expectedCode = rawCode.name.slice(1);
    else return invalid(rawCode);
    if (rest.length % 2 !== 0) return invalid(entry, ":rejects options must be keyword/value pairs");
    let repair: string | undefined;
    let becomes: string | undefined;
    for (let i = 0; i < rest.length; i += 2) {
      const keyExpr = rest[i]!;
      const valExpr = rest[i + 1]!;
      const key = keyExpr._tag === "Sym" && keyExpr.name.startsWith(":") ? keyExpr.name : undefined;
      if (!key) return invalid(keyExpr, ":rejects option key must be a keyword (:repair or :becomes)");
      if (key === ":repair") {
        if (valExpr._tag !== "Str" || !valExpr.value.trim()) {
          return invalid(valExpr, ":rejects :repair expects a nonempty string title or id");
        }
        repair = valExpr.value;
      } else if (key === ":becomes") {
        const parsedBecomes = rejectSourceText(valExpr);
        if (!parsedBecomes) {
          return invalid(valExpr, ":rejects :becomes must be a nonempty string, S-expression form, or vector of forms");
        }
        becomes = parsedBecomes;
      } else {
        return invalid(keyExpr, `:rejects has unknown option '${key}' (supported: :repair, :becomes)`);
      }
    }
    if (becomes !== undefined && repair === undefined) {
      return invalid(entry, ":rejects :becomes requires :repair");
    }
    return {
      source,
      expectedCode,
      ...(repair !== undefined ? { repair } : {}),
      ...(becomes !== undefined ? { becomes } : {}),
    };
  });
}

const typeSyntax = (value: KValue, template: SExpr): SExpr => {
  const toTypeSyntax = (v: KValue): SExpr => v instanceof Map ? {_tag:"Map",loc:template.loc,pairs:[...v].map(([k,t])=>[kValueToSExpr(mapKeyValue(k)),toTypeSyntax(t)] as const)} : Array.isArray(v) ? { _tag: "List",items:v.map(toTypeSyntax),loc:template.loc } : {...kValueToSExpr(v),loc:template.loc};
  const normalize = (e: SExpr): SExpr => e._tag === "Map" ? {...e,pairs:e.pairs.map(([k,t])=>[k,normalize(t)] as const)} : e._tag === "Vector" ? {...e,_tag:"List",items:e.items.map(normalize)} : e._tag === "List" ? {...e,items:e.items.map((t,i)=>head(e)==="Effect" && i>=2 && (t._tag==="List" || t._tag==="Vector") ? {...t,_tag:"Vector"} : normalize(t))} : e;
  return normalize(toTypeSyntax(value));
};
const resolveType = (value: KValue, template: SExpr, types: ReadonlyMap<string,SExpr> = new Map(), environment?: SemanticEnvironment): Effect.Effect<Type, Error> => {
  const syntax=typeSyntax(value,template);
  return Effect.gen(function* () {
    const context = yield* makeOwnedInferContext();
    // Use the engine's recursive alias resolver, including generic and recursive
    // aliases. Tagged declarations keep their nominal name; brands retain their
    // owner as the first argument, just as ordinary type declaration lowering does.
    for (const [owner,definition] of types) {
      const kind = environment?.getFact("type-kind", owner);
      if (kind === "class" || kind === "error") continue;
      let body = stripTypeMetadata(definition);
      if (head(body) === "Tagged") continue;
      if (head(body) === "__type-function" && body._tag === "List" && body.items[1]?._tag === "Vector") {
        const parameters = body.items[1].items.map(param => name(param)!);
        yield* Ref.update(context.typeAliasParams, params => new Map(params).set(owner, parameters));
        body = body.items[2]!;
      } else if (head(body) === "Brand" && body._tag === "List") {
        body = list(body, [body.items[0]!, sym(body,owner), ...body.items.slice(1)]);
      }
      const alias = parseTypeExpr(body);
      yield* Ref.update(context.typeAliases, aliases => new Map(aliases).set(owner,alias));
    }
    return yield* typeExprToType(parseTypeExpr(syntax), new Map(), new Map()).pipe(Effect.provide(Layer.succeed(InferContext, context)));
  });
};

/** On a failed hole assignment, blame the innermost authored literal that fails. */
const holeMismatch = (expression: SExpr, expected: Type, environment: SemanticEnvironment): Effect.Effect<SExpr | undefined> => Effect.gen(function* () {
  const children: [SExpr, Type][] = [];
  if (expression._tag === "Map" && expected._tag === "TRow") {
    const fields = flattenRow(expected.row).fields;
    for (const [key,value] of expression.pairs) {
      const label = mapKey(datum(key));
      const type = label === undefined ? undefined : fields.get(label);
      if (type) children.push([value,type]);
    }
  } else if (expected._tag === "TApp" && expected.con._tag === "TCon" && expected.args[0]) {
    if (expected.con.name === "List" && expression._tag === "Vector") {
      children.push(...expression.items.map(item => [item,expected.args[0]!] as [SExpr,Type]));
    } else if (expected.con.name === "Option" && ["Some","Option.Some"].includes(head(expression) ?? "") && expression._tag === "List" && expression.items[1]) {
      children.push([expression.items[1],expected.args[0]]);
    }
  }
  for (const [child,type] of children) {
    const mismatch = yield* holeMismatch(child,type,environment);
    if (mismatch) return mismatch;
  }
  const inferred = environment.inferExpression(expression);
  if (inferred._tag === "failure") return expression;
  const context = yield* makeOwnedInferContext();
  const checked = yield* assignType(inferred.type,expected,{kind:"expression",nodeId:"form-hole",span:expression.loc}).pipe(Effect.provide(Layer.succeed(InferContext,context)),Effect.result);
  return checked._tag === "Failure" ? expression : undefined;
});
const typeName = (e: SExpr | undefined): Type | undefined => name(e) ? {_tag:"TCon",name:name(e)!} : undefined;
const fieldName = (e: SExpr): string | undefined => name(e)?.replace(/^:/, "");
const unwrapOptional = (t: SExpr): SExpr => head(t) === "Optional" && t._tag === "List" ? t.items[1]! : t;
const arg = (t: SExpr): SExpr | undefined => t._tag === "List" ? t.items[1] : undefined;

/** Resolve a check's first parameter without evaluating its body. */
function checkParameter(check: SExpr, helpers: readonly SExpr[], seen = new Set<string>()): SExpr | undefined {
  if (check._tag === "Sym") {
    if (seen.has(check.name)) return undefined;
    seen.add(check.name);
    const definition = helpers.find(e => head(e) === "define" && e._tag === "List" && name(e.items[1]) === check.name);
    if (definition?._tag !== "List") return undefined;
    if (definition.items[2]?._tag === "Vector" && definition.items.length > 3) return definition.items[2].items[0];
    return definition.items[2] ? checkParameter(definition.items[2], helpers, seen) : undefined;
  }
  if (["fn", "lambda"].includes(head(check) ?? "") && check._tag === "List" && check.items[1]?._tag === "Vector") return check.items[1].items[0];
  return undefined;
}

function missingCheckHoles(check: SExpr, spec: UnifiedForm): readonly string[] {
  const parameter = checkParameter(check, spec.helpers);
  if (parameter?._tag !== "Map") return [];
  return [...new Set(parameter.pairs.flatMap(([key, value]) => {
    if (name(key) === ":as") return [];
    if (name(key) === ":keys" && value._tag === "Vector") return value.items.flatMap(key => name(key) ?? []);
    return name(key)?.startsWith(":") ? [name(key)!.slice(1)] : [];
  }))].filter(key => !spec.holes.has(key));
}

// RFC 0035: `FileRef` is the built-in record a `File` hole projects; an author type of that name wins.
// Parsed on first use: this module and file-hole.ts load in a cycle.
let builtins: ReadonlyMap<string, SExpr> | undefined;
export function intrinsicContracts() {
  return builtins ??= new Map([["FileRef", toSExprMany(parse(FILE_REF_TYPE).redTree)[0]!]]);
}
const withFileRef = (types: ReadonlyMap<string, SExpr>): ReadonlyMap<string, SExpr> =>
  types.has("FileRef") ? types : new Map([...intrinsicContracts(), ...types]);

export function parseUnifiedForm(e: SExpr, types: ReadonlyMap<string, SExpr> = new Map(), helpers: readonly SExpr[] = []): FormDescriptor | undefined {
  try { return parseUnifiedFormInner(e, withFileRef(types), helpers); }
  catch (error) {
    if (error instanceof Error) Object.assign(error, {
      ...(!("loc" in error) ? { loc: e.loc } : {}),
      details: { code: "elaborate/form-definition" },
    });
    throw error;
  }
}

function parseUnifiedFormInner(e: SExpr, types: ReadonlyMap<string, SExpr>, helpers: readonly SExpr[]): FormDescriptor | undefined {
  if (head(e) !== "form" || e._tag !== "List") return undefined;
  const pattern = e.items[1];
  if (pattern?._tag !== "List" || !name(pattern.items[0])) throw surfaceError("form expects (head pattern ...) followed by :types, :ir and a body", e, "elaborate/form-definition");
  const formName = name(pattern.items[0])!;
  let i = 2;
  const doc = e.items[i]?._tag === "Str" ? (e.items[i++] as Extract<SExpr, { _tag: "Str" }>).value : undefined;
  const options = new Map<string, SExpr>();
  while (i < e.items.length - 1) {
    const key = name(e.items[i]);
    if (!key?.startsWith(":")) throw surfaceError(`form ${formName}: expected a :key value option`, e.items[i]!, "elaborate/form-definition");
    if (![":types", ":ir", ":type", ":infer-fn", ":scope", ":check", ":examples", ":rejects", ":emit", ":print", ":graph", ":extensions"].includes(key)) throw surfaceError(`form ${formName}: unknown option ${key}`, e.items[i]!, "elaborate/form-definition");
    if (options.has(key)) throw surfaceError(`form ${formName}: duplicate option ${key}`, e.items[i]!, "elaborate/form-definition");
    const value = e.items[++i]!; // The option loop leaves at least one following expression.
    options.set(key, value);
    i++;
  }
  const examples = formExamples(options.get(":examples"), formName);
  const rejects = formRejects(options.get(":rejects"), formName);
  const holeTypes = options.get(":types");
  const irName = name(options.get(":ir"));
  const body = e.items[i];
  if (holeTypes?._tag !== "Map" || !irName || !body) throw surfaceError(`form ${formName} requires :types {:hole Type ...}, :ir IRType and one body`, e, "elaborate/form-definition");
  if (!types.has(irName)) throw surfaceError(`form ${formName}: unknown IR type ${irName}`, e, "elaborate/form-definition");
  const holes = new Map<string, SExpr>();
  for (const [k, t] of holeTypes.pairs) {
    const n = fieldName(k);
    if (!n || !name(k)?.startsWith(":")) throw surfaceError("form :types keys must be keywords", k, "elaborate/form-definition");
    if (holes.has(n)) throw surfaceError(`Duplicate hole type ${n}`, k, "elaborate/form-definition");
    const errors = [...retiredNumericTypeErrors(t),
      ...typeSyntaxErrors(t, typeHoleMetadata, new Map(), true).filter(message => message.startsWith("Optional "))];
    if (errors.length) throw surfaceError(errors.join("; "), t, "elaborate/form-definition");
    const u = unwrapOptional(t);
    if (head(u) === "Expr" && u._tag === "List" && u.items.length !== 2) {
      throw surfaceError("Expr takes 1 type argument; supply variable bindings via :scope.", u, "elaborate/form-definition");
    }
    holes.set(n, t);
  }
  const identifiers: IdentifierSpec[] = [];
  const slots: SlotSpec[] = [];
  const variables = new Set<string>();
  let declares: string | undefined;
  const addHole = (n: string, at: SExpr, positional: boolean, many = false) => {
    if (variables.has(n)) throw surfaceError(`form ${formName}: duplicate pattern variable ${n}`, at, "elaborate/form-definition");
    variables.add(n);
    const t = holes.get(n);
    if (!t) throw Object.assign(surfaceError(`form ${formName}: missing type for :${n}`, at, "elaborate/form-definition"), {
      loc: at.loc,
      help: `Add :${n} and its type to the form's :types map.`,
    });
    const u = unwrapOptional(t);
    const h = head(u);
    if (many && !positional && h !== "List") {
      throw surfaceError(`form ${formName}: repeated option :${n} must have a (List ...) type`, at, "elaborate/form-definition");
    }
    if (positional && (h === "Declares" || h === "Refers" || name(u) === "Symbol")) {
      identifiers.push({ name: n, kind: h === "Declares" && u._tag === "List" && name(u.items[2]) === "String" ? "String" : "Symbol", ...(h === "Declares" ? { declaration: true } : {}) });
      if (h === "Declares") declares = name(arg(u));
    } else slots.push({ name: n, mode: h === "Expr" ? "expr" : many ? "form" : "value", required: head(t) !== "Optional" && !(positional && many), ...(many ? { many: true } : {}), ...(h === "Expr" && name(arg(u)) ? { type: name(arg(u))! } : {}) });
  };
  const patterns = pattern.items.slice(1);
  for (const {at, kind, repeated} of patternEntries(patterns)) {
    addHole(name(at)!, at, kind !== "option", repeated);
  }
  for (const n of holes.keys()) if (!variables.has(n)) throw surfaceError(`form ${formName}: type for unknown hole ${n}`, e, "elaborate/form-definition");
  const resultType = options.get(":type");
  const inferHook = options.get(":infer-fn");
  if (inferHook && (inferHook._tag !== "Sym" || inferHook.name.startsWith(":"))) throw surfaceError(`form ${formName}: :infer-fn expects a function name`, inferHook, "elaborate/form-definition");
  if (inferHook && resultType) throw surfaceError(`form ${formName}: choose :type or :infer-fn, not both`, inferHook, "elaborate/form-definition");
  const extensionSyntax = options.get(":extensions");
  if (extensionSyntax && extensionSyntax._tag !== "Map") {
    throw surfaceError(`form ${formName}: :extensions expects a literal map`, extensionSyntax, "elaborate/form-definition");
  }
  const extensions = {
    ...typeDescriptor(irName, types.get(irName)!, types).extensions,
    ...(extensionSyntax ? descriptorConstant(extensionSyntax) as Record<string, DescriptorExtensionValue> : {}),
  };
  return {
    name: formName, phase: "domain", ...(doc ? { doc } : {}), ...(examples ? { examples } : {}), ...(rejects ? { rejects } : {}), identifiers, slots,
    bindings: declares ? { kind: "static", rules: identifiers.filter(i => i.declaration).map(i => ({ kind: "declaration" as const, identifier: i.name, type: name(arg(unwrapOptional(holes.get(i.name)!)))! })) } : { kind: "none" },
    validation: { kind: "hook", fn: `form/${formName}/validate` },
    elaboration: { kind: "hook", fn: `form/${formName}/construct` },
    resultType: head(resultType) === "fn" ? {kind:"hook",fn:`form/${formName}/result-type`} : { kind: "constant", type: name(resultType) ?? declares ?? "Unit" },
    ...(inferHook ? {inferHook:name(inferHook)!} : {}),
    produces: irName, ...(extensions ? {extensions} : {}),
    completionShape: `(${formName} ${patterns.map(p => name(p) ?? "options").join(" ")})`,
    surface: { pattern: patterns, holes, options, body, helpers:reachableHelpers(formHookExpressions({body, options}),helpers,new Set(holes.keys())), types, ...(types.has(irName) ? { ir: types.get(irName)! } : {}) },
  };
}

/** Parse the pattern once for both normalization and hook execution. */
export function matchFormSyntax(spec: UnifiedForm, expr: SExpr): ReadonlyMap<string, SExpr> {
  try { return matchFormSyntaxInner(spec, expr); }
  catch (error) {
    if (error instanceof SurfaceInputError) throw error;
    if (error instanceof Error && !("loc" in error)) Object.assign(error, {
      loc: expr.loc, details: { code: "elaborate/malformed-form" },
    });
    throw error;
  }
}

function* patternEntries(patterns: readonly SExpr[]) {
  for (let j = 0; j < patterns.length; j++) {
    const p = patterns[j]!;
    if (p._tag === "Map") {
      if (p.pairs.length !== 1 || name(p.pairs[0]![0]) !== ":keys" || p.pairs[0]![1]._tag !== "Vector") throw surfaceError("Form options pattern must be {:keys [names ...]}", p, "elaborate/form-definition");
      const keys = p.pairs[0]![1].items;
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k]!;
        if (!name(key) || name(key) === "...") throw surfaceError("Form option names must be symbols", key, "elaborate/form-definition");
        const many = name(keys[k + 1]) === "...";
        yield { at: key, kind: "option" as const, repeated: many };
        if (many) k++;
      }
    } else if (name(p) && name(p) !== "...") {
      const many = name(patterns[j + 1]) === "...";
      yield { at: p, kind: many ? "repeated" as const : "positional" as const, repeated: many };
      if (many) {
        if (j !== patterns.length - 2) throw surfaceError("A repeated form hole must be final", p, "elaborate/form-definition");
        j++;
      }
    } else throw surfaceError("Form patterns contain symbols, {:keys [...]} and a final repeated hole", p, "elaborate/form-definition");
  }
}

/** Typed holes in authored order, independent of the order of the :types map. */
export function formPatternSlots(spec: Pick<UnifiedForm, "pattern" | "holes">) {
  return Array.from(patternEntries(spec.pattern), ({at, kind, repeated}) => {
    const hole = name(at)!;
    const type = spec.holes.get(hole)!;
    return { hole, kind, repeated, type, optional: head(type) === "Optional" };
  });
}

/** The canonical authoring shape brackets optional parts. */
export function formShape(formName: string, spec: Pick<UnifiedForm, "pattern" | "holes">): string {
  const parts = formPatternSlots(spec).map(({hole, kind, repeated, optional}) => {
    if (kind === "repeated") return hole + "...";
    const text = kind === "option" ? ":" + hole + " " + (repeated ? hole + "..." : hole) : hole;
    return optional ? "[" + text + "]" : text;
  });
  return "(" + [formName, ...parts].join(" ") + ")";
}

function matchFormSyntaxInner(spec: UnifiedForm, expr: SExpr): ReadonlyMap<string, SExpr> {
  if (expr._tag !== "List") throw new SurfaceInputError("Expected a form application", "expression._tag");
  try { return matchFormItems(spec, expr); }
  catch (error) {
    if (!(error instanceof InferenceError) || error.help) throw error;
    // Every shape error echoes the form's canonical shape, and repairs an
    // options map written where the form takes keyword options.
    const formName = name(expr.items[0]) ?? "form", shape = formShape(formName, spec);
    const accepted = acceptedOptions(spec);
    const optionMap = (e: SExpr) => e._tag === "Map" && e.pairs.length > 0 && e.pairs.every(([k]) => accepted.has(fieldName(k) ?? ""));
    const maps = expr.items.slice(1).filter(optionMap);
    let fix: DiagnosticTextEdit[] | undefined;
    if (maps.length) {
      const repeated = repeatedOptions(spec);
      const items = [...expr.items.filter(e => !maps.includes(e)), ...maps.flatMap(m => m._tag === "Map" ? m.pairs.flatMap(([k, v]) => {
        const optionName = fieldName(k)!;
        return [sym(k, `:${optionName}`), ...(repeated.has(optionName) && v._tag === "Vector" ? v.items : [v])];
      }) : [])];
      const repaired = { _tag: "List" as const, items, loc: expr.loc };
      try { matchFormItems(spec, repaired); fix = [replaceSyntax(expr, formatSExpr(repaired))]; } catch { /* no single clear repair */ }
    }
    const help = `${formName} has the shape ${shape}${maps.length ? `; write options as keywords, such as :${fieldName(maps[0]!._tag === "Map" ? maps[0]!.pairs[0]![0] : maps[0]!)} …, not as a map` : ""}`;
    throw surfaceError(error.message, expr, (error.details["code"] as string | undefined) ?? "elaborate/malformed-form", {
      help, ...(fix ? { fix } : {}), details: { ...error.details, form: formName, expected: shape },
    });
  }
}

function acceptedOptions(spec: UnifiedForm): Set<string> {
  return new Set(formPatternSlots(spec).filter(s => s.kind === "option").map(s => s.hole));
}

function repeatedOptions(spec: UnifiedForm): Set<string> {
  return new Set(formPatternSlots(spec).filter(s => s.kind === "option" && s.repeated).map(s => s.hole));
}

function matchFormItems(spec: UnifiedForm, expr: SExpr & { _tag: "List" }): ReadonlyMap<string, SExpr> {
  const result = new Map<string, SExpr>();
  const accepted = acceptedOptions(spec);
  const repeated = repeatedOptions(spec);
  let at = 1;
  for (let i = 0; i < spec.pattern.length; i++) {
    const p = spec.pattern[i]!;
    if (p._tag === "Map") {
      while (at < expr.items.length && name(expr.items[at])?.startsWith(":")) {
        const key = fieldName(expr.items[at++]!)!;
        if (!accepted.has(key)) throw surfaceError(`Unknown option :${key}`, expr, "elaborate/malformed-form");
        if (result.has(key)) throw surfaceError(`Duplicate option :${key}`, expr, "elaborate/malformed-form");
        if (repeated.has(key)) {
          const section: SExpr[] = [];
          while (at < expr.items.length && !name(expr.items[at])?.startsWith(":")) {
            section.push(expr.items[at++]!);
          }
          if (section.length === 0) throw surfaceError(`Option :${key} needs a value`, expr, "elaborate/malformed-form");
          const first = section[0]!, last = section[section.length - 1]!;
          result.set(key, { _tag: "Vector", items: section, loc: { ...first.loc, end: last.loc.end } });
        } else {
          const value = expr.items[at++];
          if (!value) throw surfaceError(`Option :${key} needs a value`, expr, "elaborate/malformed-form");
          result.set(key, value);
        }
      }
      for (const n of accepted) if (!result.has(n) && head(spec.holes.get(n)) !== "Optional") throw surfaceError(`Missing required option :${n}`, expr, "elaborate/malformed-form");
    } else {
      const n = name(p)!;
      if (name(spec.pattern[i + 1]) === "...") {
        result.set(n, { _tag: "Vector", items: expr.items.slice(at), loc: expr.loc });
        at = expr.items.length;
        i++;
      } else {
        const optional = head(spec.holes.get(n)) === "Optional";
        // An optional String hole (a docstring) only consumes a string literal.
        const skipsString = optional && name(arg(spec.holes.get(n)!)) === "String" && expr.items[at]?._tag !== "Str";
        const value = optional && (skipsString || accepted.has(fieldName(expr.items[at]!) ?? "")) ? undefined : expr.items[at++];
        if (value) result.set(n, value);
        else if (head(spec.holes.get(n)) !== "Optional") throw surfaceError(`Missing positional argument ${n}`, expr, "elaborate/malformed-form");
      }
    }
  }
  if (at < expr.items.length) throw surfaceError("Too many positional arguments", expr, "elaborate/malformed-form");
  return result;
}

/**
 * Follow a `:check` diagnostic's `:at` path into a form's authored syntax.
 * The first step names a hole. Later steps descend: an integer selects an
 * item, a keyword selects the value after that option, any name selects a
 * record key, and a symbol or string selects the child form named by its first
 * argument.
 * Unresolved steps stop at the deepest node reached.
 */
export function locateSyntax(values: ReadonlyMap<string, SExpr>, path: readonly KValue[]): SExpr | undefined {
  const label = (step: KValue): string | undefined => isKKeyword(step) || isKSymbol(step) ? step.name.replace(/^:/, "") : typeof step === "string" ? step : undefined;
  const [first, ...rest] = path;
  let node = first === undefined ? undefined : values.get(label(first) ?? "");
  for (const step of rest) {
    if (!node) break;
    let next: SExpr | undefined;
    const items = node._tag === "List" || node._tag === "Vector" ? node.items : undefined;
    if (typeof step === "number") next = items?.[step];
    else if (node._tag === "Map") next = node.pairs.find(([key]) => fieldName(key) === label(step))?.[1];
    else if (isKKeyword(step) && items) {
      const index = items.findIndex(item => item._tag === "Sym" && item.name === step.name);
      next = index >= 0 ? items[index + 1] : undefined;
    } else if (items) next = items.find(item => item._tag === "List" && name(item.items[1]) === label(step));
    if (!next) break;
    node = next;
  }
  return node;
}

export function normalizeUnifiedForm(descriptor: FormDescriptor, expr: SExpr) {
  const values = matchFormSyntax(descriptor.surface!, expr);
  const identifiers = new Map<string, string>();
  const slots = new Map<string, SlotValue>();
  for (const [n, v] of values) {
    if (descriptor.identifiers.some(i => i.name === n)) {
      const identifier = descriptor.identifiers.find(i => i.name === n)!;
      if (identifier.kind === "String") {
        if (v._tag !== "Str") throw surfaceError(`${n} must be a string`, v, "elaborate/malformed-form");
        identifiers.set(n, v.value);
      } else {
        if (v._tag !== "Sym" || v.name.startsWith(":")) throw surfaceError(`${n} must be a symbol`, v, "elaborate/malformed-form");
        identifiers.set(n, v.name);
      }
    } else slots.set(n, { kind: "expr", value: v });
  }
  return { formName: descriptor.name, descriptor, identifiers, slots: new SimpleNormalizedSlots(slots), loc: expr.loc, rawExpr: expr };
}

const projectionBuiltins: Record<string, BuiltinFn> = {
  List: args => Effect.succeed([KSymbol("List"), ...args]),
  Optional: args => Effect.succeed([KSymbol("Optional"), ...args]),
  Nullable: args => Effect.succeed([KSymbol("Nullable"), ...args]),
  Option: args => Effect.succeed([KSymbol("Option"), ...args]),
  Map: args => Effect.succeed([KSymbol("Map"), ...args]),

};

/** What authored syntax is, for "expected T, got …" messages: `String "u-1"`, `Float 2.5`, `symbol x`. */
function syntaxKind(e: SExpr): string {
  const text = formatSExprMany([e]).trim(), short = text.length > 40 ? `${text.slice(0, 39)}…` : text;
  switch (e._tag) {
    case "Str": return `String ${short}`;
    case "Num": return `${e.numericKind === "float" || !Number.isInteger(e.value) ? "Float" : "Int"} ${short}`;
    case "Bool": return `Bool ${short}`;
    case "Sym": return `${e.name.startsWith(":") ? "keyword" : "symbol"} ${short}`;
    case "Vector": return `vector ${short}`;
    case "Map": return `map ${short}`;
    default: return short;
  }
}

// Read constructors only in a declared value position. Syntax and Expr holes keep their AST.
function literalDatum(e: SExpr, type: SExpr, types: ReadonlyMap<string,SExpr>): KValue {
  const t = resolveTypeAlias(type,types);
  if (t._tag === "List" && t.items[1]) {
    if (head(t) === "Nullable") return name(e) === "nil" ? null : literalDatum(e,t.items[1],types);
    if (head(t) === "Option") {
      if (name(e) === "None" || name(e) === "Option.None") return new Map([[":_tag","None"]]);
      if (e._tag === "List" && ["Some","Option.Some"].includes(head(e) ?? "") && e.items.length === 2) {
        return new Map<string,KValue>([[":_tag","Some"],[":value",literalDatum(e.items[1]!,t.items[1],types)]]);
      }
    }
  }
  return datum(e);
}

function validLiteral(e: SExpr, type: SExpr, types: ReadonlyMap<string,SExpr> = new Map()): boolean {
  let t = stripTypeMetadata(unwrapOptional(type));
  if (name(t) && types.has(name(t)!)) {
    try { return validLiteral(e, resolveTypeAlias(t, types), types); } catch { return true; }
  }
  const h = head(t);
  if (h === "Nullable" && t._tag === "List") return name(e) === "nil" || validLiteral(e,t.items[1]!,types);
  if (h === "Option" && t._tag === "List") return name(e) === "None" || name(e) === "Option.None" ||
    e._tag === "List" && ["Some","Option.Some"].includes(head(e) ?? "") && e.items.length === 2 && validLiteral(e.items[1]!,t.items[1]!,types);
  if (h === "Declares" && t._tag === "List" && name(t.items[2]) === "String") return e._tag === "Str";
  if (h === "Declares" || h === "Refers" || name(t) === "Symbol") return e._tag === "Sym" && !e.name.startsWith(":");
  if (name(t) === "String" || h === "File" || name(t) === "File") return e._tag === "Str";
  if (name(t) === "Int") return e._tag === "Num" && e.numericKind !== "float" && Number.isSafeInteger(e.value);
  if (name(t) === "Float") return e._tag === "Num";
  if (name(t) === "Bool") return e._tag === "Bool";
  if (name(t) === "Keyword") return name(e)?.startsWith(":") === true;
  if (h === "Union" && t._tag === "List") return t.items.slice(1).some(member => validLiteral(e, member, types));
  if (t._tag === "Str" || t._tag === "Num" || t._tag === "Bool") return (e._tag === "Str" || e._tag === "Num" || e._tag === "Bool") && e._tag === t._tag && e.value === t.value;
  if (name(t)?.startsWith(":")) return name(e) === name(t);
  if (h === "Record") return e._tag === "Map" && e.pairs.every(([k]) => name(k)?.startsWith(":") === true);
  if (h === "List") return e._tag === "Vector";
  return true;
}

/**
 * A hook runs the same program (the form's type constructors, reachable
 * helpers, and its body or hook function) for every use of the form; only the
 * hole bindings differ. Expanding it once per descriptor expression keeps a
 * re-check proportional to the forms, not to the prelude's macro expansion.
 */
const expandedHookPrograms = new WeakMap<SExpr, readonly SExpr[]>();

/** The values of an enum hole type, as written, or undefined for any other type. */
function enumMembers(type: SExpr, types: ReadonlyMap<string,SExpr>): readonly string[] | undefined {
  let resolved: SExpr;
  try { resolved = stripTypeMetadata(resolveTypeAlias(stripTypeMetadata(type), types)); } catch { return undefined; }
  if (head(resolved) !== "Union" || resolved._tag !== "List") return undefined;
  const members = resolved.items.slice(1).map(member => member._tag === "Str" ? JSON.stringify(member.value) : member._tag === "Num" || member._tag === "Bool" ? String(member.value) : name(member)?.startsWith(":") ? name(member) : undefined);
  return members.every(member => member !== undefined) ? members as string[] : undefined;
}

/** The innermost authored node with exactly this span, to report a checker error where it occurred. */
function innermost(expression: SExpr, span: { readonly start: number; readonly end: number }): SExpr | undefined {
  if (expression.loc.start > span.start || expression.loc.end < span.end) return undefined;
  const children = expression._tag === "Map" ? expression.pairs.flat() : expression._tag === "List" || expression._tag === "Vector" ? expression.items : [];
  for (const child of children) {
    const found = innermost(child, span);
    if (found) return found;
  }
  return expression.loc.start === span.start && expression.loc.end === span.end ? expression : undefined;
}

// Reference leaves are checked against semantic declarations below, never by a
// value contract. Keep all surrounding containers and ordinary field contracts.
function holeValueContract(type: SExpr, types: ReadonlyMap<string,SExpr>, seen = new Set<string>()): SExpr {
  const key = name(type);
  if (key && seen.has(key)) return type;
  if (key) seen = new Set([...seen,key]);
  type = resolveTypeAlias(type,types);
  if (head(type) === "Refers") return sym(type,"Any");
  if (type._tag === "Map") return {...type,pairs:type.pairs.map(([k,v])=>[k,holeValueContract(v,types,seen)] as const)};
  if (type._tag === "List") return {...type,items:type.items.map((v,i)=>i ? holeValueContract(v,types,seen) : v)};
  return type;
}

export interface LinkedFormContext {
  readonly environment: () => Env;
  readonly forDescriptor: (descriptor: FormDescriptor) => LinkedFormContext;
  readonly evaluateHole: (expression: SExpr, type: SExpr) => KValue;
  readonly run: (expression: SExpr, environment: Env, builtins: Record<string,BuiltinFn>) => KValue;
}

/** Format a runtime failure inside a form hook with clear unbound-variable wording and source line:col. */
function formatHookFailure(error: unknown): string {
  if (error instanceof ElaborationError) return error.message;
  const raw = error instanceof Error ? error.message : String(error);
  let msg = authorNames(raw);
  if (msg.startsWith("Unbound symbol: ")) {
    msg = `Unbound variable: ${msg.slice("Unbound symbol: ".length)}`;
  }
  const failure = error as {
    readonly loc?: { readonly sourceId?: string; readonly line: number; readonly col: number };
    readonly stackTrace?: readonly { readonly loc?: { readonly sourceId?: string; readonly line: number; readonly col: number } }[];
  };
  const loc = failure.stackTrace?.[0]?.loc ?? failure.loc;
  if (loc && loc.line > 0 && !msg.includes(`:${loc.line}:${loc.col}`)) {
    msg += ` at ${loc.sourceId ? `${loc.sourceId}:` : ""}${loc.line}:${loc.col}`;
  }
  return `${msg}${failureLocation(error)}`;
}

export function unifiedFormHooks(descriptor: FormDescriptor, registry?: FormDescriptorRegistry, hostedBuiltins?: HostedMetaBuiltinsFactory, hostedDsls: import("../descriptor/meta-builtins.js").MetaBuiltinsContext["hostedDsls"] = new Map(), linked?: LinkedFormContext): readonly ElaborationHook[] {
  const spec = descriptor.surface;
  if (!spec) return [];
  const execute = (input: HookInput, kind: "construct" | "validate" | "result-type") => Effect.gen(function* () {
    const values = matchFormSyntax(spec, input.rawExpr);
    // Bind holes in a fresh frame: `bind` copies the innermost frame, and a
    // linked module's innermost frame is a mutable slot (such as an imported
    // helper) that may be filled only after the hook starts.
    let env = (linked?.environment() ?? Env.empty()).extend({});
    const converted = new Map<string,KValue>();
    const childDiagnostics: Diagnostic[] = [];
    const validatedChildHoles = new Set<string>();
    const fileDiagnostics = new Map<string, readonly Diagnostic[]>();
    for (const [n,t] of spec.holes) {
      const e = values.get(n);
      const u = unwrapOptional(t);
      if (e && isFileHole(u) && e._tag === "Str") {
        // RFC 0035: paths resolve from the file that wrote them, like imports.
        const resolved = resolveFileHole(e, u, e.loc.sourceId, n);
        fileDiagnostics.set(n, resolved.diagnostics);
        const value = datum(resolved.ref);
        converted.set(`:${n}`,value); env = env.bind(n,value);
        continue;
      }
      const childSyntax = linked && (registry?.getChildForms(descriptor.name,n).length ?? 0) > 0 &&
        (head(u) === "List" ? e?._tag === "Vector" : e?._tag === "List");
      let value: KValue = e ? linked && !childSyntax ? linked.evaluateHole(e, u) : literalDatum(e,u,spec.types) : null;
      if (e && head(u) === "Record" && e._tag === "Map") value = e.pairs.map(([k,v])=>[datum(k),datum(v)]);

      converted.set(`:${n}`,value); env = env.bind(n,value);
    }
    env = env.bind("__holes",converted);
    // A document's own type definition, falling back to the prelude's.
    const authoredType = (typeName: string): SExpr | undefined => {
      const authored = input.semanticEnv.getFact("type-definition", typeName);
      return (authored instanceof Map ? authored.get("syntax") as SExpr | undefined : undefined) ?? spec.types.get(typeName);
    };
    const fieldsOf = (owner: KValue, strip = false): Map<string,KValue> => {
      const fields=input.semanticEnv.getFact("declaration-field-syntax",String(owner));
      return fields instanceof Map ? new Map([...fields].map(([k,t])=>[k,datum(strip ? stripTypeMetadata(t as SExpr) : t as SExpr)])) : new Map();
    };
    const builtins: Record<string,BuiltinFn> = { ...defaultBuiltins, ...createMetaBuiltins(input.semanticEnv, {hostedDsls, hostedBuiltins: hostedBuiltins?.(input.semanticEnv, {hostedDsls}) ?? {}}), ...projectionBuiltins,
      "meta/entries": args => args[0] instanceof Map
        ? Effect.succeed([...args[0]].map(([key, value]) => [mapKeyValue(key), value]))
        : Effect.fail(new KernelTypeError({message:"meta/entries expects a record",expected:"record",got:typeof args[0]})),
      "declaration-fields": args => Effect.succeed(fieldsOf(args[0]!)),
      // (type-definition 'Name :refinements) keeps value refinements such as :min.
      "type-definition": args => {
        const typeName = String(isKSymbol(args[0]!) || isKKeyword(args[0]!) ? args[0]!.name : args[0]);
        const option = args[1] === undefined || args[1] === null ? undefined : String(isKKeyword(args[1]) ? args[1].name : args[1]);
        if (option !== undefined && option.replace(/^:/, "") !== "refinements")
          return Effect.fail(new KernelTypeError({message:`type-definition accepts only the :refinements option, got ${option}`,expected:":refinements",got:option}));
        const syntax = authoredType(typeName);
        return Effect.succeed(syntax ? datum(stripTypeMetadata(syntax, option ? refinementMetadata : undefined)) : null);
      },
      "declarations-of": args => {
        const formName = String(isKSymbol(args[0]!) || isKKeyword(args[0]!) ? args[0]!.name : args[0]).replace(/^:/, "");
        return Effect.succeed([...input.semanticEnv.getDeclaredNames()].filter(([,declared]) => declared.formName === formName).map(([declaredName]) => KSymbol(declaredName)));
      },
      "attribute-type": args => {
        const attribute=String(args[0]).replace(/^:/, "");
        for (const owner of input.semanticEnv.getDeclaredNames().keys()) {
          const fields=input.semanticEnv.getFact("declaration-field-syntax",owner);
          const holes=input.semanticEnv.getFact("declaration-hole-values",owner);
          if (owner===attribute && holes instanceof Map && holes.has("value-type")) return Effect.succeed(datum(stripTypeMetadata(holes.get("value-type") as SExpr)));
          if (holes instanceof Map) for (const endpoint of ["source","target"]) {
            const entity=holes.get(endpoint) as SExpr | undefined;
            if (entity?._tag==="Sym" && `${namespaceOf(owner)}/${namespaceOf(entity.name)}`===attribute) return Effect.succeed([KSymbol("Id"),KSymbol(entity.name)]);
          }
          if (fields instanceof Map) for (const [key,syntax] of fields) {
            const id=key.includes("/") ? key : `${namespaceOf(owner)}/${key}`;
            if (id===attribute) return Effect.succeed(datum(stripTypeMetadata(syntax as SExpr)));
          }
        }
        return Effect.fail(new KernelTypeError({message:`Unknown attribute ${attribute}`,expected:"declared attribute",got:attribute}));
      },
      "declaration-hole": args => {
        const holes=input.semanticEnv.getFact("declaration-hole-values",String(args[0]));
        const syntax=holes instanceof Map ? holes.get(String(args[1]).replace(/^:/,"")) as SExpr | undefined : undefined;
        return Effect.succeed(syntax ? datum(syntax) : null);
      },
      "type/kind": args => {
        const n=String(args[0]);
        const kind=input.semanticEnv.getFact("type-kind",n) ?? (spec.types.has(n) ? "type" : null);
        return Effect.succeed(kind ? KKeyword(`:${kind}`) : null);
      },
      "schema/validate-record": args => {
        const syntax = (value: KValue): SExpr => {
          const result = kValueToSExpr(value);
          const type = (e: SExpr): SExpr => e._tag === "Vector" ? {...e,_tag:"List",items:e.items.map(type)} : e._tag === "Map" ? {...e,pairs:e.pairs.map(([k,v])=>[k,type(v)] as const)} : e;
          return type(result);
        };
        const schema = syntax(args[0]!);
        const referenceErrors = (value: KValue, type: SExpr): string[] => {
          if (head(type) === "Id" && type._tag === "List" && typeof value === "string") {
            const record = input.semanticEnv.getFact("declaration-hole-values", value);
            const owner = record instanceof Map ? record.get("entity") as SExpr | undefined : undefined;
            return owner && name(owner) === name(type.items[1]) ? [] : [`Unknown ${name(type.items[1])} ID ${value}`];
          }
          if (type._tag === "Map" && value instanceof Map) return type.pairs.flatMap(([key,type]) => {
            const field = value.get(mapKey(datum(key))!);
            return field === undefined ? [] : referenceErrors(field, type);
          });
          if (head(type) === "List" && type._tag === "List" && Array.isArray(value)) return value.flatMap(value => referenceErrors(value, type.items[1]!));
          if (head(type) === "Optional" && type._tag === "List" && value !== null) return referenceErrors(value, type.items[1]!);
          return [];
        };
        const errors = [...contractErrors(args[1]!, schema, spec.types, "fields"), ...referenceErrors(args[1]!, schema)];
        return Effect.succeed(errors.map(message => new Map<string,KValue>([[":severity",KKeyword(":error")],[":slot",KKeyword(":fields")],[":message",message]])));
      },
      "row-of": args => {
        const fields=fieldsOf(args[0]!,true); const selected=args[1];
        const keys=Array.isArray(selected) && selected.length ? selected.map(String) : [...fields.keys()];
        for (const key of keys) if (!fields.has(key)) return Effect.fail(new KernelTypeError({message:`Unknown field ${key} on ${String(args[0])}`,expected:"declared field",got:key}));
        return Effect.succeed(new Map(keys.map(k=>[`:${k}`,fields.get(k)!])));
      },
    };
    const constructors = [...spec.types].filter(([,type]) => head(type) === "Tagged" || head(type) === "Brand").map(([typeName,type]) => list(type,[sym(type,"type"),sym(type,typeName),type]));
    // `key` is the descriptor expression the program runs; its expansion is shared by every use.
    const run = (expression: SExpr, key: SExpr = expression) => linked
      ? Effect.try({try: () => linked.run(expression,env,builtins),catch: error => new ElaborationError({message: formatHookFailure(error),hookName:descriptor.name,phase:kind})})
      : Effect.gen(function* () {
        let expanded = expandedHookPrograms.get(key);
        if (!expanded) {
          expanded = yield* expandExprs([...constructors,...spec.helpers,expression],{env,builtins,stepLimit:elaborationStepLimit()});
          expandedHookPrograms.set(key, expanded);
        }
        return (yield* evaluateExpandedExprs(expanded,{env,builtins,stepLimit:elaborationStepLimit()})).value;
      });
    const invoke = (fn: SExpr): Effect.Effect<KValue, KernelError | ElaborationError> => run(list(fn,[fn,sym(fn,"__holes")]),fn);
    for (const [n,t] of spec.holes) {
      const e = values.get(n), u = unwrapOptional(t);
      const repeatedChildren = head(u) === "List";
      const childName = repeatedChildren ? name(arg(u)) : name(u)?.match(/^[a-z]/) ? name(u) : undefined;
      const childForm = childName ? registry?.get(childName) : undefined;
      const family = childName && !childForm?.surface ? spec.types.get(childName) : undefined;
      const allowedChildren = registry?.getChildForms(descriptor.name,n) ?? [];
      if (e && childName && (repeatedChildren ? e._tag === "Vector" : e._tag === "List") && registry && (childForm?.surface || family)) {
        let semanticEnv = input.semanticEnv;
        const scopes = spec.options.get(":scope");
        const scopeFn = scopes?._tag === "Map" ? scopes.pairs.find(([key])=>fieldName(key)===n)?.[1] : undefined;
        if (scopeFn && semanticEnv instanceof SimpleSemanticEnvironment) {
          const scope = yield* invoke(scopeFn);
          const scoped = semanticEnv.childScope();
          if (!(scope instanceof Map)) return yield* Effect.fail(new ElaborationError({message:":scope must return a record of bindings",hookName:descriptor.name,phase:"validate"}));
          for (const [key,type] of scope) scoped.bind(String(mapKeyValue(key)).replace(/^:/,""),yield* resolveType(type,e,spec.types,semanticEnv));
          semanticEnv = scoped;
        }
        const children = repeatedChildren && e._tag === "Vector" ? e.items : [e];
        const childValues = yield* Effect.forEach(children, original => {
          const childHead = head(original) ?? "";
          const direct = registry.get(childHead);
          const childDescriptor = family && (!direct || !allowedChildren.includes(direct))
            ? linked
              ? allowedChildren.find(candidate => authorNames(candidate.name) === `${authorNames(childName)}/${authorNames(childHead)}` || authorNames(candidate.name) === authorNames(childHead))
              : registry.get(`${childName}/${childHead}`)
            : direct;
          const child = childDescriptor && original._tag === "List" ? {...original, items: [sym(original.items[0]!, childDescriptor.name), ...original.items.slice(1)]} : original;
          if (!childDescriptor?.surface || !allowedChildren.includes(childDescriptor)) return Effect.fail(new ElaborationError({message:`Expected child form ${authorNames(childName)}`,hookName:descriptor.name,phase:"construct"}));
          const normalized = normalizeUnifiedForm(childDescriptor,child);
          const hooks = unifiedFormHooks(childDescriptor,registry,hostedBuiltins,hostedDsls,linked?.forDescriptor(childDescriptor));
          const childInput = {...input,semanticEnv,formName:childDescriptor.name,descriptor:childDescriptor,rawExpr:child,loc:child.loc,identifiers:normalized.identifiers,normalizedSlots:normalized.slots};
          return Effect.gen(function* () {
            const checked = yield* hooks.find(h=>h.kind==="validate")!.execute(childInput);
            if (checked.kind === "validate") {
              childDiagnostics.push(...checked.diagnostics.map(d => ({...d, loc: d.loc ?? child.loc})));
              if (checked.diagnostics.some(d=>d.severity==="error")) return null;
            }
            const out = yield* hooks.find(h=>h.kind==="construct")!.execute(childInput).pipe(Effect.result);
            if (out._tag === "Failure") {
              childDiagnostics.push({severity:"error",message:out.failure.message,loc:child.loc});
              return null;
            }
            return out.success.kind === "construct" ? out.success.ir as KValue : null;
          });
        });
        // A child's errors stay at the child; the parent cannot be checked without its value.
        const childErrors = childDiagnostics.filter(d => d.severity === "error");
        if (childErrors.length) {
          if (kind === "validate") return {kind: "validate" as const, diagnostics: childDiagnostics};
          return yield* Effect.fail(new ElaborationError({message:childErrors.map(d=>d.message).join("; "),hookName:descriptor.name,phase:kind}));
        }
        const projected = repeatedChildren ? childValues : childValues[0]!;
        converted.set(`:${n}`,projected);
        env = env.bind(n,projected);
        validatedChildHoles.add(n);
      }
    }
    if (kind === "result-type") return {kind: "result-type" as const, type: yield* resolveType(yield* invoke(spec.options.get(":type")!), input.rawExpr, spec.types, input.semanticEnv)};
    if (kind === "validate") {
      const diagnostics: Diagnostic[] = [...childDiagnostics];
      for (const [n, e] of values) {
        const t = spec.holes.get(n)!;
        const u = unwrapOptional(t);
        const syntaxHole = ["Declares","Refers","Expr"].includes(head(u) ?? "") || ["Symbol","Type","Syntax","RuntimeExpr"].includes(name(u) ?? "") || isFileHole(u);
        const childHole = name(u) !== undefined && /^[a-z]/.test(name(u)!) && !spec.types.has(name(u)!);
        const literal = !syntaxHole && !childHole && (e._tag === "Str" || e._tag === "Num" || e._tag === "Bool");
        const problems = validatedChildHoles.has(n) ? []
          : linked && !syntaxHole ? contractErrors(converted.get(`:${n}`)!,holeValueContract(t,spec.types),spec.types,n)
          : !validLiteral(e,t,spec.types) ? [enumMembers(u,spec.types) ? `${n} must be one of ${enumMembers(u,spec.types)!.join(", ")}` : `${n} does not match its declared hole type: expected ${formatSExprMany([t]).trim()}, got ${syntaxKind(e)}`]
          : literal ? contractErrors(datum(e),t,spec.types,n) : [];
        const holeDetails = { form: descriptor.name, hole: n, expected: formatSExprMany([t]).trim(), actual: formatSExprMany([e]).trim(), ...(name(e) ? { name: name(e)! } : {}), ...(enumMembers(u,spec.types) ? { candidates: enumMembers(u,spec.types)! } : {}) };
        for (const message of problems) diagnostics.push({severity:"error",message,loc:e.loc,details:holeDetails,help:`Use a value matching the declared type of ${n}.`});
        diagnostics.push(...fileDiagnostics.get(n) ?? []);
        if (n === "layout" && registry) {
          const keys = (hole: string) => new Set(values.get(hole)?._tag === "Map" ? (values.get(hole) as Extract<SExpr,{_tag:"Map"}>).pairs.flatMap(([key])=>fieldName(key) ?? []) : []);
          const state=values.get("state");
          const stateVars = new Map(state?._tag === "Map" ? state.pairs.map(([key,value])=>{
            const kind=value._tag === "Map" ? value.pairs.find(([key])=>fieldName(key)==="kind")?.[1] : undefined;
            return [fieldName(key)!,kind?._tag === "Str" ? kind.value : "any"] as const;
          }) : []);
          const aliases=buildDescriptorTreeLayoutAliases(registry.list(),{extensionKey:"view/layout-alias",defaultTo:"custom"});
          const defs=values.get("defs");
          const layouts=[e,...(defs?._tag === "Map" ? defs.pairs.map(([,layout])=>layout) : [])];
          for (const layout of layouts) {
            const checked=typeCheckDescriptorTree({layout:rewriteDescriptorTreeLayoutAliases(layout,aliases),descriptors:registry.list(),extensionKey:"view/component",stateVars,queryNames:keys("queries"),inputParams:keys("input"),defNames:keys("defs")});
            for (const problem of checked.diagnostics) diagnostics.push({severity:problem.severity,message:problem.message,loc:layout.loc});
          }
        }
        const typeHoles = name(u) === "Type" ? [e] : head(u) === "Record" && name(arg(u)) === "Type" && e._tag === "Map" ? e.pairs.map(([,v]) => v) : head(u) === "List" && name(arg(u)) === "Type" && e._tag === "Vector" ? e.items : [];
        for (const syntax of typeHoles) {
          for (const message of typeSyntaxErrors(syntax, typeHoleMetadata, new Map(), head(u) === "Record")) diagnostics.push({severity: "error", message, loc: syntax.loc, details: {...holeDetails, expected: "Type", actual: formatSExprMany([syntax]).trim()} });
          for (const problem of refinementTargetErrors(syntax, authoredType)) diagnostics.push({severity: "error", message: problem.message, loc: problem.expression.loc, details: {...holeDetails, expected: "Type", actual: formatSExprMany([syntax]).trim()}, help: "Refine String with :pattern or lengths, List with lengths, Int and Float with :min and :max, and Float with :finite."});
          const candidates = [...new Set([...primitiveTypeNames, ...spec.types.keys(), ...input.semanticEnv.getDeclaredNames().keys()])];
          for (const unknown of unknownTypeReferences(syntax, n => spec.types.has(n) || input.semanticEnv.getDeclaredNames().has(n) || input.semanticEnv.getFact("type-kind", n) !== undefined)) diagnostics.push({severity:"error",message:`Unknown type ${unknown.name}`,loc:unknown.loc,details:{...holeDetails,name:unknown.name,expected:"Type",actual:unknown.name,candidates},help:"Declare or import the type, or use a type already in scope."});
        }
        const checkReferences = (value: SExpr, type: SExpr): void => {
          type = unwrapOptional(linked ? resolveTypeAlias(type,spec.types) : type);
          if (linked && type._tag === "Map" && value._tag === "Map") {
            for (const [key,fieldType] of type.pairs) {
              const field = value.pairs.find(([k])=>fieldName(k) === fieldName(key))?.[1];
              if (field) checkReferences(field,fieldType);
            }
          } else if (linked && head(type) === "Refers" && value._tag !== "Sym") {
            diagnostics.push({code:"elaborate/hole-type",severity:"error",message:"A reference must be a declared name",loc:value.loc});
          } else if (head(type) === "List" && type._tag === "List" && value._tag === "Vector") {
            for (const item of value.items) checkReferences(item, type.items[1]!);
          } else if (head(type) === "Refers" && (value._tag === "Sym" || value._tag === "Str")) {
            // String keys, as in `(Declares X String)`, resolve like symbols.
            const key = value._tag === "Sym" ? value.name : value.value, shown = value._tag === "Sym" ? key : JSON.stringify(key);
            const declared = input.semanticEnv.getDeclaredNames().get(key);
            const declaring = declared ? registry?.get(declared.formName) : undefined;
            const classification = [...(declaring?.surface?.holes.values() ?? [])].find(t => head(t) === "Declares");
            const actual = classification ? typeName(arg(classification)) : value._tag === "Sym" ? input.semanticEnv.getBindingType(key) ?? declared?.type : declared?.type;
            if (!declared && !actual) {
              // Suggest only names declared as the referenced kind.
              const wanted = name(arg(type));
              const kinds = [...input.semanticEnv.getDeclaredNames()].filter(([, d]) => !wanted || [...(registry?.get(d.formName)?.surface?.holes.values() ?? [])].some(t => head(t) === "Declares" && name(arg(t)) === wanted)).map(([k]) => k);
              const suggestion = closestName(key, kinds);
              const replacement = suggestion && (value._tag === "Sym" ? suggestion : JSON.stringify(suggestion));
              diagnostics.push({code:linked ? "elaborate/unknown-reference" : "elaborate/hole-type",severity:"error", message:`Unknown reference ${shown}${replacement ? ` (did you mean ${replacement}?)` : ""}`, loc:value.loc,
                details:{...holeDetails,name:key,expected:formatSExprMany([type]).trim(),actual:shown,candidates:kinds.length ? kinds : [...input.semanticEnv.getDeclaredNames().keys()]},
                help:`Refer to a declared ${wanted ?? "name"}${kinds.length ? `: ${kinds.slice(0, 5).join(", ")}` : "; none is declared yet"}.`,
                ...(replacement ? {fix:[{loc:value.loc,newText:replacement}]} : {})});
            }
            else if (actual && name(arg(type)) && (actual._tag !== "TCon" || actual.name !== name(arg(type)))) diagnostics.push({code:linked ? "elaborate/reference-type" : "elaborate/hole-type",severity:"error", message:`${shown} is ${showType(actual)}, expected ${name(arg(type))}`, loc:value.loc,details:{...holeDetails,name:key,expected:name(arg(type))!,actual:showType(actual)}});
          }
        };
        checkReferences(e, u);
        if (head(u) === "Expr") {
          let checkedExpression=e;
          let semanticEnv = input.semanticEnv;
          const scope = spec.options.get(":scope");
          const scopeFn = scope?._tag === "Map" ? scope.pairs.find(([k])=>fieldName(k)===n)?.[1] : undefined;
          if (scopeFn && semanticEnv instanceof SimpleSemanticEnvironment) {
            const bindings = yield* invoke(scopeFn);
            const child = semanticEnv.childScope();
            if (bindings instanceof Map) {
              const annotations=new Map([...bindings].map(([key,value])=>[String(mapKeyValue(key)).replace(/^:/,""),typeSyntax(value,e)]));
              checkedExpression=coerceProgram([e],annotations)[0]!;
              for (const [key,value] of bindings) child.bind(String(mapKeyValue(key)).replace(/^:/,""),yield* resolveType(value, e, spec.types,semanticEnv));
            }
            semanticEnv = child;
          }
          const inferred = semanticEnv.inferExpression(checkedExpression);
          if (inferred._tag === "failure") diagnostics.push({ severity: "error", message: inferred.message, loc: (inferred.span && innermost(e, inferred.span)?.loc) ?? e.loc, details: holeDetails });
          else {
            const expectedSyntax = arg(u)!;
            const expected = yield* resolveType(converted.get(`:${name(expectedSyntax)}`) ?? datum(expectedSyntax), e, spec.types,semanticEnv);
            const context = yield* makeOwnedInferContext();
            const checked = yield* assignType(inferred.type,expected,{kind:"expression",nodeId:"form-hole",span:{start:e.loc.start,end:e.loc.end}}).pipe(Effect.provide(Layer.succeed(InferContext,context)),Effect.result);
            if (checked._tag === "Failure") diagnostics.push({severity:"error",message:`${n} expects ${showType(expected)}, found ${showType(inferred.type)}`,loc:(yield* holeMismatch(e,expected,semanticEnv))?.loc ?? e.loc,details:{...holeDetails,expected:showType(expected),actual:showType(inferred.type)}});
          }
        }
      }
      const check = spec.options.get(":check");
      if (check && !diagnostics.some(d => d.severity === "error")) {
        const context = `:check ${authorNames(name(check) ?? "<anonymous>")} of form ${authorNames(descriptor.name)}`;
        const missing = missingCheckHoles(check, spec);
        if (missing.length) return yield* Effect.fail(new ElaborationError({
          message: `${context}: no ${missing.length === 1 ? "hole" : "holes"} named ${missing.join(", ")}`,
          hookName: descriptor.name, phase: "validate",
        }));
        const extra = yield* invoke(check).pipe(Effect.mapError(error => new ElaborationError({
          message: `${context}: ${formatHookFailure(error)}`, hookName: descriptor.name, phase: "validate",
        })));
        const resolveAt = (target: KValue | undefined): Loc | undefined => {
          if (target === undefined || target === null) return undefined;
          // Preserve Syntax datum identity before interpreting a constructed list as a path.
          const syntax = syntaxForDatum(target);
          if (syntax) return syntax.loc;
          if (Array.isArray(target)) return locateSyntax(values, target)?.loc;
          if (isKKeyword(target) || isKSymbol(target) || typeof target === "string") return locateSyntax(values, [target])?.loc;
          if (typeof target === "object" && "loc" in target && target.loc && typeof (target as { loc?: unknown }).loc === "object") {
            const candidate = (target as { loc: { start?: unknown; end?: unknown } }).loc;
            if (typeof candidate.start === "number" && typeof candidate.end === "number") return candidate as Loc;
          }
          return undefined;
        };
        // Authored hook results are contract failures, not defects in the Effect runtime.
        yield* Effect.try({
          try: () => {
            const mapField = (map: ReadonlyMap<string, KValue>, key: string): KValue | undefined =>
              map.get(`:${key}`) ?? map.get(key);
            const slug = (text: string): string =>
              text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "repair";
            const resolveSlotLoc = (rawSlot: KValue | undefined, rawIndex: KValue | undefined): Loc | undefined => {
              const slotName = rawSlot === undefined || rawSlot === null
                ? ""
                : String(isKKeyword(rawSlot) || isKSymbol(rawSlot) ? rawSlot.name : rawSlot).replace(/^:/, "");
              if (!slotName) return undefined;
              if (typeof rawIndex === "number" && Number.isInteger(rawIndex)) {
                return locateSyntax(values, [slotName, rawIndex])?.loc ?? values.get(slotName)?.loc;
              }
              return values.get(slotName)?.loc;
            };
            const resolveTarget = (target: KValue | undefined): Loc | undefined => {
              if (target instanceof Map) {
                const targetAt = mapField(target, "at");
                if (targetAt !== undefined) return resolveAt(targetAt);
                const targetSlot = mapField(target, "slot");
                if (targetSlot !== undefined) return resolveSlotLoc(targetSlot, mapField(target, "index"));
              }
              return resolveAt(target);
            };
            const validateNewText = (value: KValue | undefined): string => {
              if (typeof value !== "string") {
                throw new ElaborationError({message:"Diagnostic repair requires a :new-text string",hookName:descriptor.name,phase:"validate"});
              }
              const parsed = parse(value);
              if (parsed.errors.length > 0) {
                throw new ElaborationError({message:`Diagnostic repair :new-text is not valid Forma syntax: ${parsed.errors[0]!.message}`,hookName:descriptor.name,phase:"validate"});
              }
              return value;
            };
            const decodeRepairEdit = (editMap: KValue, fallbackLoc: Loc): { readonly loc: Loc; readonly newText: string } => {
              if (!(editMap instanceof Map)) {
                throw new ElaborationError({message:"Diagnostic repair :edit must be a record",hookName:descriptor.name,phase:"validate"});
              }
              const newText = validateNewText(mapField(editMap, "new-text") ?? mapField(editMap, "replace"));
              const insertBefore = mapField(editMap, "insert-before");
              const insertAfter = mapField(editMap, "insert-after");
              const editAt = mapField(editMap, "at");
              const editSlot = mapField(editMap, "slot");
              const editIndex = mapField(editMap, "index");
              let editLoc: Loc | undefined;
              if (insertBefore !== undefined) {
                const targetLoc = resolveTarget(insertBefore);
                if (!targetLoc) throw new ElaborationError({message:"Diagnostic repair :insert-before target could not be resolved",hookName:descriptor.name,phase:"validate"});
                editLoc = { ...targetLoc, end: targetLoc.start };
              } else if (insertAfter !== undefined) {
                const targetLoc = resolveTarget(insertAfter);
                if (!targetLoc) throw new ElaborationError({message:"Diagnostic repair :insert-after target could not be resolved",hookName:descriptor.name,phase:"validate"});
                editLoc = { ...targetLoc, start: targetLoc.end };
              } else if (editAt !== undefined) {
                editLoc = resolveTarget(editAt);
                if (!editLoc) throw new ElaborationError({message:"Diagnostic repair :at target could not be resolved",hookName:descriptor.name,phase:"validate"});
              } else if (editSlot !== undefined) {
                editLoc = resolveSlotLoc(editSlot, editIndex);
                if (!editLoc) throw new ElaborationError({message:"Diagnostic repair :slot target could not be resolved",hookName:descriptor.name,phase:"validate"});
              } else {
                editLoc = fallbackLoc;
              }
              return { loc: editLoc, newText };
            };
            const problems = typeof extra === "string" || extra instanceof Map ? [extra] : extra;
            if (!Array.isArray(problems)) throw new ElaborationError({message: ":check must return a list of diagnostics",hookName:descriptor.name,phase:"validate"});
            for (const problem of problems) {
              if (typeof problem === "string") {
                diagnostics.push({fromCheck: true, severity: "error", message: problem, loc: input.loc});
                continue;
              }
              if (!(problem instanceof Map)) throw new ElaborationError({message:"Each :check diagnostic must be a record",hookName:descriptor.name,phase:"validate"});
              const severity = String(problem.get(":severity") ?? problem.get("severity") ?? "error").replace(/^:/, "");
              if (!["error","warning","info"].includes(severity)) throw new ElaborationError({message:"Invalid diagnostic severity",hookName:descriptor.name,phase:"validate"});
              const rawSlot = problem.get(":slot") ?? problem.get("slot");
              const rawIndex = problem.get(":index") ?? problem.get("index");
              const rawCode = problem.get(":code") ?? problem.get("code");
              const code = rawCode !== undefined && isKKeyword(rawCode) ? rawCode.name.replace(/^:/, "") : rawCode;
              if (code !== undefined && typeof code !== "string") throw new ElaborationError({message:"Diagnostic code must be a string",hookName:descriptor.name,phase:"validate"});
              const at = problem.get(":at") ?? problem.get("at");
              const resolvedAt = resolveAt(at);
              const explicitLoc = resolvedAt ?? resolveSlotLoc(rawSlot, rawIndex);
              const loc = explicitLoc ?? input.loc;
              const details = problem.get(":details") ?? problem.get("details");
              const help = problem.get(":help") ?? problem.get("help");
              const rawFix = problem.get(":fix") ?? problem.get("fix");
              const rawRepair = problem.get(":repair") ?? problem.get("repair");
              const rawRepairs = problem.get(":repairs") ?? problem.get("repairs");
              if (details !== undefined && !(details instanceof Map)) throw new ElaborationError({message:"Diagnostic details must be a record",hookName:descriptor.name,phase:"validate"});
              if (help !== undefined && typeof help !== "string") throw new ElaborationError({message:"Diagnostic help must be a string",hookName:descriptor.name,phase:"validate"});
              if (rawFix !== undefined && !Array.isArray(rawFix) && !(rawFix instanceof Map)) throw new ElaborationError({message:"Diagnostic fix must be a list of edits",hookName:descriptor.name,phase:"validate"});
              if (rawRepair !== undefined && !(rawRepair instanceof Map)) throw new ElaborationError({message:"Diagnostic :repair must be a record",hookName:descriptor.name,phase:"validate"});
              if (rawRepairs !== undefined && !Array.isArray(rawRepairs)) throw new ElaborationError({message:"Diagnostic :repairs must be a vector of repair records",hookName:descriptor.name,phase:"validate"});
              const editList = rawFix === undefined ? undefined : Array.isArray(rawFix) ? rawFix : [rawFix];
              const fix = editList ? editList.map(edit => {
                if (!(edit instanceof Map)) throw new ElaborationError({message:"Diagnostic edits require authored :at syntax and a :new-text string",hookName:descriptor.name,phase:"validate"});
                const editAt = edit.get(":at") ?? edit.get("at");
                const replace = edit.get(":replace") ?? edit.get("replace");
                const newText = replace ?? edit.get(":new-text") ?? edit.get("new-text");
                const rawConfidence = edit.get(":confidence") ?? edit.get("confidence");
                const confidence = rawConfidence !== undefined && isKKeyword(rawConfidence) ? rawConfidence.name.replace(/^:/, "") : rawConfidence;
                if (confidence !== undefined && confidence !== "safe" && confidence !== "likely" && confidence !== "speculative") {
                  throw new ElaborationError({message:'Diagnostic edit :confidence must be "safe", "likely", or "speculative"',hookName:descriptor.name,phase:"validate"});
                }
                const editLoc = editAt !== undefined ? resolveAt(editAt) : (replace !== undefined ? loc : explicitLoc);
                if (!editLoc || typeof newText !== "string") throw new ElaborationError({message:"Diagnostic edits require authored :at syntax and a :new-text string",hookName:descriptor.name,phase:"validate"});
                return {loc: editLoc, newText};
              }) : undefined;
              const rawRepairList = [
                ...(rawRepair instanceof Map ? [rawRepair] : []),
                ...(Array.isArray(rawRepairs) ? rawRepairs : []),
              ];
              const repairs: HookRepair[] | undefined = rawRepairList.length > 0
                ? rawRepairList.map(repairEntry => {
                    if (!(repairEntry instanceof Map)) {
                      throw new ElaborationError({message:"Each diagnostic repair must be a record",hookName:descriptor.name,phase:"validate"});
                    }
                    const rawTitle = mapField(repairEntry, "title");
                    if (typeof rawTitle !== "string" || rawTitle.trim().length === 0) {
                      throw new ElaborationError({message:"Diagnostic repair requires a nonempty :title string",hookName:descriptor.name,phase:"validate"});
                    }
                    const rawConfidence = mapField(repairEntry, "confidence");
                    const confidence = rawConfidence !== undefined && isKKeyword(rawConfidence)
                      ? rawConfidence.name.replace(/^:/, "")
                      : typeof rawConfidence === "string"
                        ? rawConfidence.replace(/^:/, "")
                        : undefined;
                    if (confidence !== "safe" && confidence !== "likely" && confidence !== "speculative") {
                      throw new ElaborationError({message:'Diagnostic repair :confidence must be "safe", "likely", or "speculative"',hookName:descriptor.name,phase:"validate"});
                    }
                    const rawId = mapField(repairEntry, "id");
                    if (rawId !== undefined && typeof rawId !== "string" && !isKKeyword(rawId)) {
                      throw new ElaborationError({message:"Diagnostic repair :id must be a string",hookName:descriptor.name,phase:"validate"});
                    }
                    const id = rawId !== undefined
                      ? (isKKeyword(rawId) ? rawId.name.replace(/^:/, "") : rawId)
                      : `${code ?? "elaborate/check-failed"}:${slug(rawTitle)}`;
                    const rawEdit = mapField(repairEntry, "edit");
                    const rawEdits = mapField(repairEntry, "edits");
                    let edits: readonly { readonly loc: Loc; readonly newText: string }[];
                    if (rawEdit !== undefined || rawEdits !== undefined) {
                      if (rawEdits !== undefined && !Array.isArray(rawEdits)) {
                        throw new ElaborationError({message:"Diagnostic repair :edits must be a vector of edit records",hookName:descriptor.name,phase:"validate"});
                      }
                      const rawEditList = [
                        ...(rawEdit !== undefined ? [rawEdit] : []),
                        ...(Array.isArray(rawEdits) ? rawEdits : []),
                      ];
                      if (rawEditList.length === 0) {
                        throw new ElaborationError({message:"Diagnostic repair :edits must not be empty",hookName:descriptor.name,phase:"validate"});
                      }
                      edits = rawEditList.map(entry => decodeRepairEdit(entry, loc));
                    } else {
                      const newText = validateNewText(mapField(repairEntry, "new-text") ?? mapField(repairEntry, "replace"));
                      edits = [{ loc, newText }];
                    }
                    return { id, title: rawTitle, confidence, edits };
                  })
                : undefined;
              const effectiveFix = fix ?? repairs?.[0]?.edits;
              diagnostics.push({...(code !== undefined ? {code} : {}),fromCheck: true,severity:severity as Diagnostic["severity"],message:String(problem.get(":message") ?? problem.get("message") ?? "Form validation failed"),loc,...(details ? {details:toJsonValue(details) as Record<string,unknown>} : {}),...(typeof help === "string" ? {help} : {}),...(effectiveFix ? {fix: effectiveFix} : {}),...(repairs ? {repairs} : {})});
            }
          },
          catch: error => new ElaborationError({message:error instanceof Error ? error.message : String(error),hookName:descriptor.name,phase:"validate"}),
        });
      }
      return { kind: "validate" as const, diagnostics };
    }
    const result = {value: yield* run(spec.body)};
    const ir = result.value;
    if (spec.ir) {
      const errors = contractErrors(ir,spec.ir,spec.types);
      if (errors.length) return yield* Effect.fail(new ElaborationError({message:errors.join("; "),hookName:descriptor.name,phase:"construct"}));
    }
    return { kind: "construct" as const, ir: spec.ir ? normalizeContractValue(ir,spec.ir,spec.types) : ir };
  }).pipe(Effect.mapError(error => new ElaborationError({ message: formatHookFailure(error), hookName: `form/${descriptor.name}/${kind}`, phase: kind })));
  const kinds = ["construct", "validate", ...(head(spec.options.get(":type")) === "fn" ? ["result-type"] : [])] as ("construct" | "validate" | "result-type")[];
  return kinds.map(kind => ({ name: `form/${descriptor.name}/${kind}`, kind, inputType: "NormalizedForm", outputType: kind === "validate" ? "Diagnostics" : kind === "result-type" ? "Type" : descriptor.produces!, pure: true, phase: "compile" as const, execute: input => execute(input, kind) }));
}
