/**
 * Shared semantic boundary over mechanics IR backed by the single HM checker
 * (`type/effect-check.ts`) plus solver-neutral IR metadata annotation for
 * Effect TypeScript / Schema codegen.
 *
 * The IR objects and check tables belong to one result: cloning/reprojecting
 * them invalidates the WeakMap keys. No source or check result is cached here.
 *
 * This module has zero dependency on `mechanics/check.ts` or `mechanics/builtins.ts`.
 */
import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import type { Diagnostic, Span } from "../diagnostic/diagnostic.js";
import type { CheckedEffectProgram as HmCheckedEffectProgram } from "../type/effect-check.js";
import {
  builtinArithmeticOperators,
  builtinEmissions,
  builtinErrors,
  constantDependencies,
  keywordName,
  parsePattern,
  recordKey,
  type BuiltinEmission,
  type CallableSignature,
  type CheckedEffectDiagnostic,
  type CheckedEffectInfo,
  type CheckedEffectSourceSpan,
  type CheckedOperationSignature,
  type EffectType,
  type LayerInfo,
  type MatchShape,
  type ResolvedCall,
  type ServiceMethodSignature,
} from "./checked-contract.js";
import { isEffectFormName } from "./artifact.js";
import { inlineBrands, recursiveSchemaNames, schemaReferences } from "./effect-schema.js";
import {
  applySubstitution,
  arrayItems,
  containsLiterals,
  effectOf,
  emptySet,
  isAssignable,
  isRecord,
  join,
  prim,
  requirementService,
  resolve,
  setOf,
  showType,
  stringItems,
  tBool,
  tInt,
  tNever,
  tNumber,
  tString,
  tUnit,
  tUnknown,
  typeFromJson,
  unionSets,
  widenDeep,
  widenLiteral,
  type MField,
  type MType,
  type Provenance,
  type Substitution,
  type TypeEnvironment,
} from "./types.js";

export interface MechanicsTypedSpan {
  readonly span: Span;
  readonly display: string;
  readonly exprTag: string;
}

export interface CheckedMechanicsDeclarations {
  readonly ok: boolean;
  readonly declarations: readonly PackageableDeclaration[];
  readonly diagnostics: readonly Diagnostic[];
  readonly check: CheckedEffectInfo;
  readonly typedSpans: readonly MechanicsTypedSpan[];
  readonly bindingTypes: ReadonlyMap<string, string>;
}

type JsonRecord = Readonly<Record<string, JsonValue>>;
type ValueScope = ReadonlyMap<string, MType>;

interface LayerContext {
  readonly name: string;
  readonly contextCalls: Set<object>;
  readonly contextServices: Set<string>;
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Annotates projected mechanics declarations with the `CheckedEffectInfo`
 * metadata tables consumed by Effect TypeScript codegen and checks the
 * IR-projection-only rules (`mechanics/constant-cycle`, `mechanics/recursive-schema`).
 */
export function annotateEffectDeclarations(
  declarations: readonly PackageableDeclaration[],
): {
  readonly info: CheckedEffectInfo;
  readonly diagnostics: readonly CheckedEffectDiagnostic[];
  readonly typedSpans: readonly MechanicsTypedSpan[];
  readonly bindingTypes: ReadonlyMap<string, string>;
} {
  const annotator = new IrAnnotator(declarations);
  const { info, diagnostics } = annotator.run();
  const { typedSpans, bindingTypes } = collectTypedSpansAndBindings(declarations, info);
  return { info, diagnostics, typedSpans, bindingTypes };
}

/**
 * Checks mechanics declarations and builds the `CheckedEffectInfo` metadata
 * tables for Effect TypeScript codegen.
 *
 * When `hm` is supplied (from `checkEffectForms`), its diagnostics are merged
 * with the IR-projection diagnostics from `annotateEffectDeclarations`. When
 * `hm` is omitted (e.g. detached IR metadata/annotation callers), only
 * `annotateEffectDeclarations` runs.
 */
export function checkMechanicsProgram(
  declarations: readonly PackageableDeclaration[],
  hm?: HmCheckedEffectProgram,
  defaultSourceId?: string,
): CheckedMechanicsDeclarations {
  const fallbackSourceId = defaultSourceId ?? declarations[0]?.sourceId ?? "program.lisp";
  const annotated = annotateEffectDeclarations(declarations);

  const diagnostics: Diagnostic[] = [];
  if (hm) {
    for (const d of hm.diagnostics) {
      const spanSourceId =
        d.span && "sourceId" in d.span && typeof (d.span as { readonly sourceId?: unknown }).sourceId === "string"
          ? (d.span as { readonly sourceId: string }).sourceId
          : fallbackSourceId;
      const span = d.span
        ? {
            sourceId: spanSourceId,
            startOffset: d.span.start,
            endOffset: d.span.end,
          }
        : undefined;
      diagnostics.push({
        code: d.code ?? "typecheck/error",
        message: d.message,
        severity: d.severity,
        phase: "typecheck",
        ...(d.details ? { details: d.details } : {}),
        ...(span ? { span } : {}),
        ...(d.help ? { help: d.help } : {}),
        ...(d.related ? { related: d.related } : {}),
        ...(d.fix ? { fix: d.fix } : {}),
        ...(d.repairs ? { repairs: d.repairs } : {}),
      });
    }
  }
  for (const d of annotated.diagnostics) {
    diagnostics.push({
      ...d,
      phase: "typecheck",
    });
  }

  const ok = !diagnostics.some((d) => d.severity === "error");
  return {
    ok,
    declarations,
    diagnostics,
    check: annotated.info,
    typedSpans: annotated.typedSpans,
    bindingTypes: annotated.bindingTypes,
  };
}

function collectTypedSpansAndBindings(
  declarations: readonly PackageableDeclaration[],
  info: CheckedEffectInfo,
): { readonly typedSpans: readonly MechanicsTypedSpan[]; readonly bindingTypes: ReadonlyMap<string, string> } {
  const typedSpans: MechanicsTypedSpan[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isRecord(value)) return;
    const type = info.effectTypes.get(value) ?? info.valueTypes.get(value);
    const span = value["span"];
    if (
      type &&
      type.kind !== "unknown" &&
      isRecord(span) &&
      typeof span["sourceId"] === "string" &&
      typeof span["startOffset"] === "number" &&
      typeof span["endOffset"] === "number"
    ) {
      typedSpans.push({
        span: { sourceId: span["sourceId"], startOffset: span["startOffset"], endOffset: span["endOffset"] },
        display: showType(type),
        exprTag: `Mechanics.${String(value["kind"] ?? "Expression")}`,
      });
    }
    for (const [key, child] of Object.entries(value)) if (key !== "span") visit(child);
  };
  declarations.forEach((d) => visit(d.payload));

  const bindingTypes = new Map<string, string>();
  for (const [name, signature] of [...info.operations, ...info.functions]) {
    bindingTypes.set(
      name,
      signature.params.length || info.functions.has(name)
        ? `(-> ${[...signature.params.map((p) => showType(p.type)), showType(signature.result)].join(" ")})`
        : showType(signature.result),
    );
  }
  for (const [name, type] of info.constants) bindingTypes.set(name, showType(type));
  for (const [name, layer] of info.layers) bindingTypes.set(name, showType({ kind: "layer", layer: layer.type }));
  for (const declaration of declarations) {
    const display = declaration.summary.name && bindingTypes.get(declaration.summary.name);
    if (display && declaration.span) {
      typedSpans.push({ span: declaration.span, display, exprTag: "Mechanics.Declaration" });
    }
  }
  return { typedSpans, bindingTypes };
}

// ---------------------------------------------------------------------------
// IR metadata annotator (populates CheckedEffectInfo for Effect TS codegen)
// ---------------------------------------------------------------------------

class IrAnnotator {
  private readonly diagnostics: CheckedEffectDiagnostic[] = [];
  private readonly schemas = new Map<string, MType>();
  private readonly errorNames = new Set<string>(builtinErrors.keys());
  private readonly classes = new Map<string, readonly MField[]>();
  private readonly env: TypeEnvironment = { schemas: this.schemas, errors: this.errorNames, classes: this.classes };
  private readonly functionEnv: TypeEnvironment = { ...this.env, variables: new Map() };
  private readonly errorFields = new Map<string, readonly MField[]>();
  private readonly services = new Map<string, Map<string, ServiceMethodSignature>>();
  private readonly operations = new Map<string, CheckedOperationSignature>();
  private readonly functions = new Map<string, CallableSignature>();
  private readonly constants = new Map<string, MType>();
  private readonly layerPayloads = new Map<string, { readonly payload: JsonRecord; readonly span: JsonValue | undefined }>();
  private readonly layers = new Map<string, LayerInfo>();
  private readonly layersInProgress = new Set<string>();
  private readonly info: CheckedEffectInfo;
  private layerContext: LayerContext | undefined;
  private readonly partiallyHandledServices = new Set<string>();

  constructor(private readonly declarations: readonly PackageableDeclaration[]) {
    this.info = {
      env: this.env,
      errorFields: this.errorFields,
      services: this.services,
      operations: this.operations,
      functions: this.functions,
      constants: this.constants,
      layers: this.layers,
      valueTypes: new WeakMap(),
      effectTypes: new WeakMap(),
      calls: new WeakMap(),
      matches: new WeakMap(),
      recordTargets: new WeakMap(),
      literalTargets: new WeakMap(),
      contextCalls: new WeakSet(),
    };
  }

  run(): { readonly info: CheckedEffectInfo; readonly diagnostics: readonly CheckedEffectDiagnostic[] } {
    this.collect();
    this.checkIrProjectionRules();
    for (const declaration of this.declarations) {
      const payload = declaration.payload;
      if (!isRecord(payload)) continue;
      switch (payload["kind"]) {
        case "EffectDef":
          this.annotateOperation(payload);
          break;
        case "FunctionDef":
          this.annotateFunction(payload);
          break;
        case "ValueDef": {
          const type = this.constants.get(String(payload["name"]));
          if (type) this.value(payload["value"], new Map(), type);
          break;
        }
        case "LayerDef":
          this.layerInfo(String(payload["name"]));
          break;
        default:
          break;
      }
    }
    return { info: this.info, diagnostics: this.diagnostics };
  }

  private collect(): void {
    for (const name of builtinErrors.keys()) this.errorFields.set(name, []);

    for (const declaration of this.declarations) {
      const payload = declaration.payload;
      if (!isRecord(payload) || typeof payload["name"] !== "string") continue;
      const name = payload["name"];
      switch (payload["kind"]) {
        case "SchemaDef":
          this.schemas.set(name, tUnknown);
          break;
        case "ErrorDef":
          this.errorNames.add(name);
          break;
        case "ClassDef":
          this.classes.set(name, []);
          break;
        default:
          break;
      }
    }

    for (const declaration of this.declarations) {
      const payload = declaration.payload;
      if (!isRecord(payload) || typeof payload["name"] !== "string") continue;
      const name = payload["name"];
      switch (payload["kind"]) {
        case "SchemaDef": {
          const schema = payload["schema"];
          this.schemas.set(name, typeFromJson(schema, this.env));
          if (schema !== undefined) {
            for (const brand of inlineBrands([schema])) {
              if (!this.schemas.has(brand.name)) {
                this.schemas.set(brand.name, typeFromJson(brand.schema, this.env));
              }
            }
          }
          break;
        }
        case "ErrorDef":
          this.errorFields.set(name, this.structFields(payload["schema"]));
          break;
        case "ClassDef":
          this.classes.set(name, this.structFields(payload["schema"]));
          break;
        case "ServiceDef":
          this.collectService(name, payload);
          break;
        case "EffectDef":
          this.collectOperation(name, payload);
          break;
        case "FunctionDef":
          this.collectFunction(name, payload);
          break;
        case "ValueDef":
          this.functionEnv.variables!.clear();
          this.constants.set(name, typeFromJson(payload["type"], this.functionEnv));
          break;
        case "LayerDef":
          this.layerPayloads.set(name, { payload, span: declarationSpan(declaration) });
          break;
        default:
          break;
      }
    }
  }

  private structFields(schema: JsonValue | undefined): readonly MField[] {
    const resolved = typeFromJson(schema, this.env);
    return resolved.kind === "struct" ? resolved.fields : [];
  }

  private collectService(name: string, payload: JsonRecord): void {
    const methods = new Map<string, ServiceMethodSignature>();
    for (const item of arrayItems(payload["methods"])) {
      if (!isRecord(item) || typeof item["name"] !== "string") continue;
      const effect = typeFromJson(item["effect"], this.env);
      methods.set(item["name"], {
        ...(item["value"] === true ? { value: true } : {}),
        name: item["name"],
        params: this.paramsFromJson(item["params"], this.env),
        effect: effect.kind === "effect" ? effectOf(effect.success, effect.errors, emptySet) : effectOf(tUnknown),
      });
    }
    this.services.set(name, methods);
  }

  private collectOperation(name: string, payload: JsonRecord): void {
    this.functionEnv.variables!.clear();
    const effect = typeFromJson(payload["effect"], this.functionEnv);
    this.operations.set(name, {
      params: this.paramsFromJson(payload["params"], this.functionEnv),
      result: effect.kind === "effect" ? effect : effectOf(tUnknown),
    });
  }

  private collectFunction(name: string, payload: JsonRecord): void {
    this.functionEnv.variables!.clear();
    this.functions.set(name, {
      params: this.paramsFromJson(payload["params"], this.functionEnv),
      result: typeFromJson(payload["returns"], this.functionEnv),
    });
  }

  private paramsFromJson(json: JsonValue | undefined, env: TypeEnvironment): readonly { readonly name: string; readonly type: MType; readonly dependentName?: string }[] {
    return arrayItems(json).flatMap((param) => {
      if (!isRecord(param) || typeof param["name"] !== "string") return [];
      const dependentName = typeof param["dependentName"] === "string" ? param["dependentName"] : undefined;
      return [{ name: param["name"], type: typeFromJson(param["type"], env), ...(dependentName ? { dependentName } : {}) }];
    });
  }

  // -------------------------------------------------------------------------
  // IR-projection-only validation (constant load-order cycles & recursive schemas)
  // -------------------------------------------------------------------------

  private checkIrProjectionRules(): void {
    this.checkConstantCycles();
    this.checkRecursiveSchemas();
    this.checkSchemaRefinements();
  }

  private checkSchemaRefinements(): void {
    const visit = (schema: JsonValue | undefined, fallbackSpan: JsonValue | undefined): void => {
      if (!isRecord(schema)) return;
      const span = schema["span"] ?? fallbackSpan;
      if (schema["kind"] === "Annotated" && isRecord(schema["metadata"])) {
        const inner = schema["schema"];
        const resolved = typeFromJson(inner, this.env);
        const unwrapped = resolve(resolved, this.env);
        const meta = schema["metadata"];
        if (meta["pattern"] !== undefined) {
          if (!(unwrapped.kind === "prim" && unwrapped.name === "String")) {
            this.error(span, "mechanics/refinement", ":pattern applies to String.");
          } else if (typeof meta["pattern"] !== "string") {
            this.error(span, "mechanics/refinement", ":pattern metadata expects String.");
          } else {
            try { new RegExp(meta["pattern"], "u"); } catch {
              this.error(span, "mechanics/refinement", `:pattern metadata is not a valid regular expression (RegExp "u" flag).`);
            }
          }
        }
        if (
          (meta["min-length"] !== undefined || meta["max-length"] !== undefined) &&
          !(unwrapped.kind === "prim" && unwrapped.name === "String") &&
          unwrapped.kind !== "array"
        ) {
          const key = meta["min-length"] !== undefined ? ":min-length" : ":max-length";
          this.error(span, "mechanics/refinement", `${key} applies to String and List.`);
        }
        if (
          (meta["min"] !== undefined || meta["max"] !== undefined || meta["gt"] !== undefined || meta["lt"] !== undefined) &&
          !(unwrapped.kind === "prim" && (unwrapped.name === "Int" || unwrapped.name === "Float"))
        ) {
          const key = meta["min"] !== undefined ? ":min" : meta["max"] !== undefined ? ":max" : meta["gt"] !== undefined ? ":gt" : ":lt";
          this.error(span, "mechanics/refinement", `${key} applies to Int and Float.`);
        }
        if (meta["finite"] !== undefined && !(unwrapped.kind === "prim" && unwrapped.name === "Float")) {
          this.error(span, "mechanics/refinement", ":finite applies to Float.");
        }
        if (meta["unique"] !== undefined && unwrapped.kind !== "array") {
          this.error(span, "mechanics/refinement", ":unique applies to List.");
        }
        visit(inner, span);
        return;
      }
      for (const [k, v] of Object.entries(schema)) {
        if (k === "span") continue;
        if (Array.isArray(v)) v.forEach((item) => visit(item, span));
        else visit(v, span);
      }
    };
    for (const d of this.declarations) {
      const payload = d.payload;
      if (!isRecord(payload)) continue;
      if (payload["schema"] !== undefined) visit(payload["schema"], declarationSpan(d));
    }
  }

  private checkConstantCycles(): void {
    const deps = constantDependencies(this.declarations);
    const spans = new Map<string, JsonValue | undefined>();
    for (const d of this.declarations) {
      if (isRecord(d.payload) && d.payload["kind"] === "ValueDef" && typeof d.payload["name"] === "string") {
        spans.set(d.payload["name"], declarationSpan(d));
      }
    }
    const reported = new Set<string>();
    for (const start of deps.keys()) {
      const path: string[] = [];
      const visiting = new Set<string>();
      const dfs = (current: string): boolean => {
        if (visiting.has(current)) {
          const index = path.indexOf(current);
          const cycle = [...path.slice(index), current];
          const key = [...new Set(cycle)].sort().join(",");
          if (!reported.has(key)) {
            reported.add(key);
            this.error(
              spans.get(current),
              "mechanics/constant-cycle",
              `Constant ${current} needs itself while the module loads (${cycle.join(" -> ")}).`,
            );
          }
          return true;
        }
        visiting.add(current);
        path.push(current);
        for (const next of deps.get(current) ?? []) {
          if (dfs(next)) return true;
        }
        path.pop();
        visiting.delete(current);
        return false;
      };
      dfs(start);
    }
  }

  private checkRecursiveSchemas(): void {
    const schemaDecls: { readonly name: string; readonly kind: string; readonly schema: JsonValue; readonly span: JsonValue | undefined }[] = [];
    for (const d of this.declarations) {
      const payload = d.payload;
      if (!isRecord(payload) || typeof payload["name"] !== "string" || payload["schema"] === undefined) continue;
      const kind = String(payload["kind"]);
      if (kind === "SchemaDef" || kind === "ClassDef" || kind === "ErrorDef") {
        schemaDecls.push({ name: payload["name"], kind, schema: payload["schema"], span: declarationSpan(d) });
      }
    }
    const recursive = recursiveSchemaNames(schemaDecls.map((s) => ({ name: s.name, schema: s.schema })));
    if (recursive.size === 0) return;

    const byName = new Map(schemaDecls.map((s) => [s.name, s]));
    const hasBrand = (schema: JsonValue | undefined): boolean => {
      if (!isRecord(schema)) return false;
      if (schema["kind"] === "Brand") return true;
      for (const value of Object.values(schema)) {
        if (Array.isArray(value) ? value.some(hasBrand) : hasBrand(value)) return true;
      }
      return false;
    };

    for (const decl of schemaDecls) {
      if (!recursive.has(decl.name)) continue;
      if (decl.kind === "ClassDef" || decl.kind === "ErrorDef") {
        const label = decl.kind === "ClassDef" ? "Class" : "Error";
        this.error(
          decl.span,
          "mechanics/recursive-schema",
          `${label} ${decl.name} is recursive; recursive classes and errors are not supported yet.`,
        );
        continue;
      }
      // Walk reachable declarations from this recursive schema to check for Brand or Class.
      const visited = new Set<string>([decl.name]);
      const queue = [...schemaReferences(decl.schema)];
      if (hasBrand(decl.schema)) {
        this.error(
          decl.span,
          "mechanics/recursive-schema",
          `Recursive schema ${decl.name} reaches a brand in ${decl.name}; recursion through brands and classes is not supported yet.`,
        );
        continue;
      }
      while (queue.length > 0) {
        const ref = queue.shift()!;
        if (visited.has(ref)) continue;
        visited.add(ref);
        const target = byName.get(ref);
        if (!target) continue;
        if (target.kind === "ClassDef") {
          this.error(
            decl.span,
            "mechanics/recursive-schema",
            `Recursive schema ${decl.name} reaches the class ${target.name}; recursion through brands and classes is not supported yet.`,
          );
          break;
        }
        if (hasBrand(target.schema)) {
          this.error(
            decl.span,
            "mechanics/recursive-schema",
            `Recursive schema ${decl.name} reaches a brand in ${target.name}; recursion through brands and classes is not supported yet.`,
          );
          break;
        }
        for (const next of schemaReferences(target.schema)) {
          if (!visited.has(next)) queue.push(next);
        }
      }
    }
  }

  private error(span: JsonValue | undefined, code: string, message: string): void {
    const located = toSpan(span);
    this.diagnostics.push({
      code,
      message,
      severity: "error",
      ...(located ? { span: located } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // Operations, functions, layers
  // -------------------------------------------------------------------------

  private annotateOperation(payload: JsonRecord): void {
    const name = String(payload["name"]);
    const signature = this.operations.get(name);
    if (!signature) return;
    const scope = new Map(signature.params.map((p) => [p.name, p.type]));
    const expectedSuccess =
      signature.result.success.kind === "named" && signature.result.success.name === "__Infer"
        ? undefined
        : signature.result.success;
    this.partiallyHandledServices.clear();
    const eff = this.effect(payload["body"], scope, expectedSuccess);
    if (this.partiallyHandledServices.size > 0) {
      const declaredReqs = signature.result.requirements;
      const hasReqVar = [...declaredReqs.keys()].some((k) => /^[a-z]/.test(k));
      if (!hasReqVar) {
        for (const [req, span] of eff.requirements) {
          const svc = requirementService(req);
          if (!this.partiallyHandledServices.has(svc)) continue;
          if (!declaredReqs.has(req) && !declaredReqs.has(svc)) {
            this.error(
              span ?? payload["span"],
              "mechanics/unhandled-effect",
              `Operation ${name} requires ${req}, which is not handled or declared in its signature.`,
            );
          }
        }
      }
    }
  }

  private annotateFunction(payload: JsonRecord): void {
    const name = String(payload["name"]);
    const signature = this.functions.get(name);
    if (!signature) return;
    const scope = new Map(signature.params.map((p) => [p.name, p.type]));
    this.value(payload["body"], scope, signature.result);
  }

  private layerInfo(name: string): LayerInfo | undefined {
    const existing = this.layers.get(name);
    if (existing) return existing;
    const entry = this.layerPayloads.get(name);
    if (!entry || this.layersInProgress.has(name)) return undefined;
    this.layersInProgress.add(name);
    const info = this.computeLayer(name, entry.payload);
    this.layersInProgress.delete(name);
    if (info) this.layers.set(name, info);
    return info;
  }

  private computeLayer(name: string, payload: JsonRecord): LayerInfo | undefined {
    const impl = payload["implementation"];
    if (!isRecord(impl)) return undefined;
    if (impl["kind"] === "Compose") {
      const composed = this.layerExpr(impl["layer"]);
      return composed ? { type: composed, contextServices: [] } : undefined;
    }
    if (impl["kind"] !== "Service") return undefined;

    const serviceName = String(impl["service"] ?? "");
    const serviceMethods = this.services.get(serviceName);
    const scope = new Map<string, MType>();
    let errors: Provenance = emptySet;
    let requirements: Provenance = emptySet;

    // Setup bindings ({ name, value } where value is an effect node, e.g. Pure or ServiceCall)
    // Layer.effect provides its own Scope to setup, so Scope is discharged from setup requirements.
    for (const binding of arrayItems(impl["setup"]).filter(isRecord)) {
      const eff = this.effect(binding["value"], scope);
      errors = unionSets(errors, eff.errors);
      for (const [req, span] of eff.requirements) {
        const svc = requirementService(req);
        if (svc !== "Scope") requirements = unionSets(requirements, setOf([svc], span));
      }
      if (typeof binding["name"] === "string" && binding["name"] !== "_") {
        scope.set(binding["name"], eff.success);
      }
    }

    const context: LayerContext = { name, contextCalls: new Set(), contextServices: new Set() };
    this.layerContext = context;

    for (const method of arrayItems(impl["methods"])) {
      if (!isRecord(method) || typeof method["name"] !== "string") continue;
      const sig = serviceMethods?.get(method["name"]);
      const methodScope = new Map(scope);
      const paramNames = stringItems(method["params"]);
      paramNames.forEach((paramName, i) => {
        methodScope.set(paramName, sig?.params[i]?.type ?? tUnknown);
      });
      const bodyEff = this.effect(method["body"], methodScope, sig?.effect.success);
      for (const req of bodyEff.requirements.keys()) {
        const svc = requirementService(req);
        if (svc !== "Scope") {
          requirements = unionSets(requirements, setOf([svc], bodyEff.requirements.get(req)));
        }
      }
    }

    this.layerContext = undefined;
    for (const call of context.contextCalls) this.info.contextCalls.add(call);

    // Normalize requirements to service-level names
    const normalizedReqs = new Map<string, JsonValue | undefined>();
    for (const [req, span] of requirements) {
      const svc = requirementService(req);
      if (svc !== "Scope" && !normalizedReqs.has(svc)) normalizedReqs.set(svc, span);
    }

    return {
      type: {
        provides: serviceName ? [serviceName] : [],
        errors,
        requirements: normalizedReqs,
      },
      contextServices: [...context.contextServices].sort(),
    };
  }

  private layerExpr(expr: JsonValue | undefined): LayerInfo["type"] | undefined {
    if (!isRecord(expr)) return undefined;
    switch (expr["kind"]) {
      case "LayerRef":
        return this.layerInfo(String(expr["name"]))?.type;
      case "LayerMerge":
      case "Merge": {
        const parts = arrayItems(expr["layers"]).map((l) => this.layerExpr(l)).filter((l): l is LayerInfo["type"] => l !== undefined);
        const provides = [...new Set(parts.flatMap((p) => p.provides))];
        const errors = unionSets(...parts.map((p) => p.errors));
        const requirements = unionSets(...parts.map((p) => p.requirements));
        return { provides, errors, requirements };
      }
      case "LayerProvide":
      case "LayerProvideMerge":
      case "Provide":
      case "ProvideMerge": {
        const target = this.layerExpr(expr["layer"] ?? expr["target"]);
        const deps = expr["dependencies"] !== undefined
          ? arrayItems(expr["dependencies"]).map((d) => this.layerExpr(d)).filter((l): l is LayerInfo["type"] => l !== undefined)
          : (() => {
              const s = this.layerExpr(expr["source"]);
              return s ? [s] : [];
            })();
        if (!target) return deps[0];
        const source: LayerInfo["type"] = {
          provides: [...new Set(deps.flatMap((d) => d.provides))],
          errors: unionSets(...deps.map((d) => d.errors)),
          requirements: unionSets(...deps.map((d) => d.requirements)),
        };
        const provided = new Set(source.provides);
        const remaining = new Map<string, JsonValue | undefined>();
        for (const [req, span] of target.requirements) {
          if (!provided.has(requirementService(req))) remaining.set(req, span);
        }
        const isMerge = expr["kind"] === "LayerProvideMerge" || expr["kind"] === "ProvideMerge";
        const provides = isMerge
          ? [...new Set([...target.provides, ...source.provides])]
          : target.provides;
        return {
          provides,
          errors: unionSets(target.errors, source.errors),
          requirements: unionSets(remaining, source.requirements),
        };
      }
      default:
        return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Effects
  // -------------------------------------------------------------------------

  private effect(node: JsonValue | undefined, scope: ValueScope, expectedSuccess?: MType): EffectType {
    if (!isRecord(node)) return effectOf(tUnknown);
    const result = this.effectInner(node, scope, expectedSuccess);
    this.info.effectTypes.set(node, result);
    return result;
  }

  private effectInner(node: JsonRecord, scope: ValueScope, expectedSuccess?: MType): EffectType {
    switch (node["kind"]) {
      case "Succeed": {
        const success = this.value(node["value"], scope, expectedSuccess);
        return effectOf(success);
      }
      case "Pure":
      case "Value": {
        const val = node["value"];
        const type = this.value(val, scope, expectedSuccess);
        if (type.kind === "effect") {
          if (this.layerContext && type.requirements.size > 0 && isRecord(val)) {
            this.layerContext.contextCalls.add(val);
            for (const req of type.requirements.keys()) {
              const svc = requirementService(req);
              if (svc !== "Scope") this.layerContext.contextServices.add(svc);
            }
          }
          return type;
        }
        return effectOf(type);
      }
      case "Bind":
        return this.effect(node["value"], scope, expectedSuccess);
      case "Fail": {
        const errNode = node["error"];
        if (typeof errNode === "string") {
          return effectOf(tNever, setOf([errNode], node["span"]));
        }
        if (isRecord(errNode) && errNode["kind"] === "Error") {
          const errName = String(errNode["errorType"] ?? "");
          const fields = this.errorFields.get(errName) ?? [];
          if (errNode["payload"] !== undefined) {
            this.value(errNode["payload"], scope, { kind: "struct", fields });
          }
          return effectOf(tNever, errName ? setOf([errName], node["span"]) : emptySet);
        }
        const err = this.value(errNode, scope);
        const errors = err.kind === "error" ? setOf([err.name], node["span"]) : emptySet;
        return effectOf(tNever, errors);
      }
      case "ServiceCall": {
        const service = String(node["service"] ?? "");
        const method = String(node["method"] ?? "");
        const sig = this.services.get(service)?.get(method);
        if (sig?.value === true && node["value"] !== true) {
          this.error(
            node["span"],
            "mechanics/service-member-use",
            `${service}.${method} is an Effect value, not a function; write ${service}.${method} instead of (${service}.${method}).`,
          );
        }
        const args = arrayItems(node["args"]);
        args.forEach((arg, i) => this.value(arg, scope, sig?.params[i]?.type));
        const capability = `${service}.${method}`;
        return effectOf(
          sig?.effect.success ?? tUnknown,
          sig?.effect.errors ?? emptySet,
          setOf([capability], node["span"]),
        );
      }
      case "OperationCall": {
        const opName = String(node["operation"] ?? "");
        const sig = this.operations.get(opName);
        const args = arrayItems(node["args"]);
        if (!sig) {
          args.forEach((arg) => this.value(arg, scope));
          return effectOf(tUnknown);
        }
        const res = this.callSignature(
          sig.params.map((p) => p.type),
          sig.result,
          args,
          scope,
          expectedSuccess ? effectOf(expectedSuccess) : undefined,
        );
        const eff = res.kind === "effect" ? res : effectOf(res);
        if (this.layerContext && eff.requirements.size > 0) {
          this.layerContext.contextCalls.add(node);
          for (const req of eff.requirements.keys()) {
            const svc = requirementService(req);
            if (svc !== "Scope") this.layerContext.contextServices.add(svc);
          }
        }
        return eff;
      }
      case "Do":
      case "Let": {
        const inner = new Map(scope);
        let errors: Provenance = emptySet;
        let requirements: Provenance = emptySet;
        for (const binding of arrayItems(node["bindings"]).filter(isRecord)) {
          const eff = this.effect(binding["value"], inner);
          errors = unionSets(errors, eff.errors);
          requirements = unionSets(requirements, eff.requirements);
          if (typeof binding["name"] === "string" && binding["name"] !== "_") {
            inner.set(binding["name"], eff.success);
          }
        }
        if (node["body"] !== undefined) {
          const body = this.effect(node["body"], inner, expectedSuccess);
          return effectOf(body.success, unionSets(errors, body.errors), unionSets(requirements, body.requirements));
        }
        const forms = arrayItems(node["forms"]);
        let last: EffectType = effectOf(tUnit);
        forms.forEach((form, i) => {
          last = this.effect(form, inner, i === forms.length - 1 ? expectedSuccess : undefined);
          errors = unionSets(errors, last.errors);
          requirements = unionSets(requirements, last.requirements);
        });
        return effectOf(last.success, errors, requirements);
      }
      case "If": {
        this.value(node["condition"], scope, tBool);
        const thenEff = this.effect(node["then"], scope, expectedSuccess);
        const elseEff = this.effect(node["else"], scope, expectedSuccess);
        return effectOf(
          join(thenEff.success, elseEff.success, this.env),
          unionSets(thenEff.errors, elseEff.errors),
          unionSets(thenEff.requirements, elseEff.requirements),
        );
      }
      case "When":
      case "Unless": {
        this.value(node["condition"], scope, tBool);
        const body = this.effect(node["body"], scope);
        return effectOf(tUnit, body.errors, body.requirements);
      }
      case "Cond": {
        const clauses = arrayItems(node["clauses"]).filter(isRecord);
        let success: MType = tNever;
        let errors: Provenance = emptySet;
        let requirements: Provenance = emptySet;
        for (const clause of clauses) {
          if (!isElseCondition(clause["condition"])) this.value(clause["condition"], scope, tBool);
          const eff = this.effect(clause["body"], scope, expectedSuccess);
          success = success.kind === "never" ? eff.success : join(success, eff.success, this.env);
          errors = unionSets(errors, eff.errors);
          requirements = unionSets(requirements, eff.requirements);
        }
        return effectOf(success, errors, requirements);
      }
      case "Match":
        return this.effectMatch(node, scope, expectedSuccess);
      case "Catch": {
        const body = this.effect(node["body"], scope, expectedSuccess);
        const remaining = new Map(body.errors);
        const errType = typeof node["errorType"] === "string" ? node["errorType"] : undefined;
        const binding = typeof node["binding"] === "string" ? node["binding"] : undefined;
        if (errType) remaining.delete(errType);
        const handlerScope = new Map(scope);
        if (binding && binding !== "_") {
          handlerScope.set(binding, errType ? { kind: "error", name: errType } : tUnknown);
        }
        const handled = this.effect(node["handler"], handlerScope, expectedSuccess);
        return effectOf(
          join(body.success, handled.success, this.env),
          unionSets(remaining, handled.errors),
          unionSets(body.requirements, handled.requirements),
        );
      }
      case "CatchTags": {
        const body = this.effect(node["body"], scope, expectedSuccess);
        const remaining = new Map(body.errors);
        let success = body.success;
        let errors: Provenance = emptySet;
        let requirements = body.requirements;
        for (const handler of arrayItems(node["handlers"]).filter(isRecord)) {
          const errName = typeof handler["errorType"] === "string" ? handler["errorType"] : undefined;
          const binding = typeof handler["binding"] === "string" ? handler["binding"] : undefined;
          const handlerScope = new Map(scope);
          if (errName && errName !== "_") {
            remaining.delete(errName);
            if (binding && binding !== "_") handlerScope.set(binding, { kind: "error", name: errName });
          } else {
            remaining.clear();
            if (binding && binding !== "_") handlerScope.set(binding, tUnknown);
          }
          const handled = this.effect(handler["handler"], handlerScope, expectedSuccess);
          success = join(success, handled.success, this.env);
          errors = unionSets(errors, handled.errors);
          requirements = unionSets(requirements, handled.requirements);
        }
        return effectOf(success, unionSets(remaining, errors), requirements);
      }
      case "CatchAll": {
        const body = this.effect(node["body"], scope, expectedSuccess);
        const binding = typeof node["binding"] === "string" ? node["binding"] : undefined;
        const handlerScope = new Map(scope);
        if (binding && binding !== "_") {
          const errUnion: MType =
            body.errors.size === 1
              ? { kind: "error", name: [...body.errors.keys()][0]! }
              : body.errors.size > 1
                ? { kind: "union", members: [...body.errors.keys()].map((n) => ({ kind: "error" as const, name: n })) }
                : tUnknown;
          handlerScope.set(binding, errUnion);
        }
        const handled = this.effect(node["handler"], handlerScope, expectedSuccess);
        return effectOf(
          join(body.success, handled.success, this.env),
          handled.errors,
          unionSets(body.requirements, handled.requirements),
        );
      }
      case "Handle": {
        const savedContext = this.layerContext;
        this.layerContext = undefined;
        const body = this.effect(node["body"], scope, expectedSuccess);
        this.layerContext = savedContext;

        const handledMethods = new Set<string>();
        const handledWholeServices = new Set<string>();
        let handlerErrors: Provenance = emptySet;
        let handlerReqs: Provenance = emptySet;

        for (const svcEntry of arrayItems(node["services"]).filter(isRecord)) {
          const svcName = String(svcEntry["service"] ?? "");
          const declaredMethods = this.services.get(svcName);
          const methods = arrayItems(svcEntry["methods"]).filter(isRecord);
          for (const methodEntry of methods) {
            const methodName = String(methodEntry["method"] ?? "");
            handledMethods.add(`${svcName}.${methodName}`);
            const sig = declaredMethods?.get(methodName);
            const methodScope = new Map(scope);
            const paramNames = stringItems(methodEntry["params"]);
            paramNames.forEach((p, i) => {
              methodScope.set(p, sig?.params[i]?.type ?? tUnknown);
            });
            const mEff = this.effect(methodEntry["body"], methodScope, sig?.effect.success);
            handlerErrors = unionSets(handlerErrors, mEff.errors);
            handlerReqs = unionSets(handlerReqs, mEff.requirements);
          }
          if (declaredMethods && [...declaredMethods.keys()].every((m) => handledMethods.has(`${svcName}.${m}`))) {
            handledWholeServices.add(svcName);
          } else if (svcName) {
            this.partiallyHandledServices.add(svcName);
          }
        }

        const remainingReqs = new Map<string, JsonValue | undefined>();
        for (const [req, span] of body.requirements) {
          if (!handledMethods.has(req) && !handledWholeServices.has(requirementService(req))) {
            remainingReqs.set(req, span);
          }
        }

        const remainingErrors = new Map(unionSets(body.errors, handlerErrors));
        let success = body.success;
        let errorHandlerErrors: Provenance = emptySet;
        for (const errEntry of arrayItems(node["errors"]).filter(isRecord)) {
          const errName = typeof errEntry["errorType"] === "string" ? errEntry["errorType"] : undefined;
          const binding = typeof errEntry["binding"] === "string" ? errEntry["binding"] : undefined;
          const handlerScope = new Map(scope);
          if (errName && errName !== "_") {
            remainingErrors.delete(errName);
            if (binding && binding !== "_") handlerScope.set(binding, { kind: "error", name: errName });
          } else {
            remainingErrors.clear();
            if (binding && binding !== "_") handlerScope.set(binding, tUnknown);
          }
          const handled = this.effect(errEntry["handler"], handlerScope, expectedSuccess);
          success = join(success, handled.success, this.env);
          errorHandlerErrors = unionSets(errorHandlerErrors, handled.errors);
          handlerReqs = unionSets(handlerReqs, handled.requirements);
        }

        const combinedReqs = unionSets(remainingReqs, handlerReqs);
        if (this.layerContext && combinedReqs.size > 0) {
          this.layerContext.contextCalls.add(node);
          for (const req of combinedReqs.keys()) {
            const svc = requirementService(req);
            if (svc !== "Scope") this.layerContext.contextServices.add(svc);
          }
        }
        return effectOf(success, unionSets(remainingErrors, errorHandlerErrors), combinedReqs);
      }
      case "Combinator":
        return this.combinator(node, scope, expectedSuccess);
      default:
        return effectOf(tUnknown);
    }
  }

  private effectMatch(node: JsonRecord, scope: ValueScope, expectedSuccess?: MType): EffectType {
    const subjectType = this.value(node["value"], scope);
    const shape = this.matchShape(subjectType);
    this.info.matches.set(node, shape);
    let success: MType = tNever;
    let errors: Provenance = emptySet;
    let requirements: Provenance = emptySet;
    for (const arm of arrayItems(node["arms"]).filter(isRecord)) {
      const pattern = parsePattern(arm["pattern"], shape.kind);
      const armScope = this.matchArmScope(scope, subjectType, shape, pattern);
      const eff = this.effect(arm["body"], armScope, expectedSuccess);
      success = success.kind === "never" ? eff.success : join(success, eff.success, this.env);
      errors = unionSets(errors, eff.errors);
      requirements = unionSets(requirements, eff.requirements);
    }
    return effectOf(success, errors, requirements);
  }

  private combinator(node: JsonRecord, scope: ValueScope, expectedSuccess?: MType): EffectType {
    const name = String(node["name"] ?? "");
    const args = arrayItems(node["args"]);
    const optionEntries = arrayItems(node["options"]).filter(isRecord);
    const option = (key: string): JsonValue | undefined => {
      for (const entry of optionEntries) if (entry["key"] === key) return entry["value"];
      return undefined;
    };
    const effectCallback = (cb: JsonValue | undefined, paramType: MType, expectedRes?: MType): EffectType => {
      if (isRecord(cb) && cb["kind"] === "Lambda") {
        const inner = new Map(scope);
        const paramName = stringItems(cb["params"])[0];
        if (paramName && paramName !== "_") inner.set(paramName, paramType);
        return this.effect(cb["body"], inner, expectedRes);
      }
      const cbType = this.value(cb, scope, { kind: "function", params: [paramType], result: effectOf(expectedRes ?? tUnknown) });
      return cbType.kind === "function" && cbType.result.kind === "effect" ? cbType.result : effectOf(tUnknown);
    };
    switch (name) {
      case "scoped": {
        const inner = this.effect(args[0], scope, expectedSuccess);
        const reqs = new Map(inner.requirements);
        reqs.delete("Scope");
        return effectOf(inner.success, inner.errors, reqs);
      }
      case "acquire-release": {
        const acq = this.effect(args[0], scope, expectedSuccess);
        const rel = effectCallback(args[1], acq.success, tUnit);
        return effectOf(
          acq.success,
          acq.errors,
          unionSets(acq.requirements, rel.requirements, setOf(["Scope"], node["span"])),
        );
      }
      case "ensuring": {
        const body = this.effect(args[0], scope, expectedSuccess);
        const fin = this.effect(args[1], scope, tUnit);
        return effectOf(body.success, body.errors, unionSets(body.requirements, fin.requirements));
      }
      case "add-finalizer": {
        const fin = this.effect(args[0], scope, tUnit);
        return effectOf(tUnit, emptySet, unionSets(fin.requirements, setOf(["Scope"], node["span"])));
      }
      case "all": {
        const target = args[0];
        const conc = option("concurrency");
        if (conc !== undefined) this.value(conc, scope);
        if (isRecord(target) && (target["kind"] === "EffectRecord" || target["kind"] === "Record")) {
          const fields: MField[] = [];
          let errors: Provenance = emptySet;
          let requirements: Provenance = emptySet;
          for (const entry of arrayItems(target["entries"]).filter(isRecord)) {
            const key = typeof entry["key"] === "string" ? entry["key"] : recordKey(entry["key"]);
            const eff = this.effect(entry["value"], scope);
            errors = unionSets(errors, eff.errors);
            requirements = unionSets(requirements, eff.requirements);
            if (key !== undefined) fields.push({ name: key, type: eff.success, optional: false });
          }
          return effectOf({ kind: "struct", fields }, errors, requirements);
        }
        if (isRecord(target) && (target["kind"] === "EffectVector" || target["kind"] === "Vector")) {
          const expectedTuple = expectedSuccess ? resolve(expectedSuccess, this.env) : undefined;
          const items: MType[] = [];
          let errors: Provenance = emptySet;
          let requirements: Provenance = emptySet;
          arrayItems(target["items"]).forEach((item, index) => {
            const expectedItem = expectedTuple?.kind === "tuple" ? expectedTuple.items[index] : undefined;
            const eff = this.effect(item, scope, expectedItem);
            errors = unionSets(errors, eff.errors);
            requirements = unionSets(requirements, eff.requirements);
            items.push(eff.success);
          });
          return effectOf({ kind: "tuple", items }, errors, requirements);
        }
        return effectOf(tUnknown);
      }
      case "for-each": {
        const conc = option("concurrency");
        if (conc !== undefined) this.value(conc, scope);
        const listType = resolve(this.value(args[0], scope), this.env);
        const itemType = listType.kind === "array" ? listType.item : tUnknown;
        const expectedItem = expectedSuccess && resolve(expectedSuccess, this.env).kind === "array"
          ? (resolve(expectedSuccess, this.env) as MType & { kind: "array" }).item
          : undefined;
        const cbResult = effectCallback(args[1], itemType, expectedItem);
        return effectOf({ kind: "array", item: cbResult.success }, cbResult.errors, cbResult.requirements);
      }
      case "race": {
        const left = this.effect(args[0], scope, expectedSuccess);
        const right = this.effect(args[1], scope, expectedSuccess);
        return effectOf(
          join(left.success, right.success, this.env),
          unionSets(left.errors, right.errors),
          unionSets(left.requirements, right.requirements),
        );
      }
      case "fork": {
        const inner = this.effect(args[0], scope);
        return effectOf({ kind: "fiber", success: inner.success, errors: inner.errors }, emptySet, inner.requirements);
      }
      case "join": {
        const fiber = resolve(this.value(args[0], scope), this.env);
        return fiber.kind === "fiber" ? effectOf(fiber.success, fiber.errors) : effectOf(tUnknown);
      }
      case "interrupt": {
        this.value(args[0], scope);
        return effectOf(tUnit);
      }
      case "sleep": {
        this.value(args[0], scope);
        return effectOf(tUnit);
      }
      case "timeout": {
        const inner = this.effect(args[0], scope, expectedSuccess);
        this.value(args[1], scope);
        return effectOf(inner.success, unionSets(inner.errors, setOf(["TimeoutError"], node["span"])), inner.requirements);
      }
      case "retry":
      case "repeat": {
        const inner = this.effect(args[0], scope, expectedSuccess);
        for (const entry of optionEntries) this.value(entry["value"], scope);
        return inner;
      }
      case "map-error": {
        const inner = this.effect(args[0], scope, expectedSuccess);
        const errUnion: MType = inner.errors.size === 1
          ? { kind: "error", name: [...inner.errors.keys()][0]! }
          : inner.errors.size > 1
            ? { kind: "union", members: [...inner.errors.keys()].map((n) => ({ kind: "error" as const, name: n })) }
            : tUnknown;
        const cb = this.value(args[1], scope, { kind: "function", params: [errUnion], result: tUnknown });
        const outErrors = cb.kind === "function" && cb.result.kind === "error" ? setOf([cb.result.name], node["span"]) : emptySet;
        return effectOf(inner.success, outErrors, inner.requirements);
      }
      case "or-else-succeed": {
        const inner = this.effect(args[0], scope, expectedSuccess);
        const fallback = this.value(args[1], scope, expectedSuccess ?? inner.success);
        return effectOf(expectedSuccess ?? join(inner.success, fallback, this.env), emptySet, inner.requirements);
      }
      case "or-die": {
        const inner = this.effect(args[0], scope, expectedSuccess);
        return effectOf(inner.success, emptySet, inner.requirements);
      }
      case "option": {
        const inner = this.effect(args[0], scope);
        return effectOf({ kind: "option", item: inner.success }, emptySet, inner.requirements);
      }
      case "result": {
        const inner = this.effect(args[0], scope);
        const failType: MType = inner.errors.size === 0
          ? tNever
          : inner.errors.size === 1
            ? { kind: "error", name: [...inner.errors.keys()][0]! }
            : { kind: "union", members: [...inner.errors.keys()].map((n) => ({ kind: "error" as const, name: n })) };
        return effectOf({ kind: "result", success: inner.success, failure: failType }, emptySet, inner.requirements);
      }
      case "provide": {
        const savedContext = this.layerContext;
        this.layerContext = undefined;
        const inner = this.effect(args[0], scope, expectedSuccess);
        this.layerContext = savedContext;
        const layerVal = this.value(args[1], scope);
        const layer = layerVal.kind === "layer" ? layerVal.layer : undefined;
        const provided = new Set(layer?.provides ?? []);
        const remaining = new Map<string, JsonValue | undefined>();
        for (const [req, span] of inner.requirements) {
          if (!provided.has(requirementService(req))) remaining.set(req, span);
        }
        const combinedReqs = unionSets(remaining, layer?.requirements ?? emptySet);
        if (this.layerContext && combinedReqs.size > 0) {
          this.layerContext.contextCalls.add(node);
          for (const req of combinedReqs.keys()) {
            const svc = requirementService(req);
            if (svc !== "Scope") this.layerContext.contextServices.add(svc);
          }
        }
        return effectOf(inner.success, unionSets(inner.errors, layer?.errors ?? emptySet), combinedReqs);
      }
      case "log": {
        for (const arg of args) this.value(arg, scope);
        return effectOf(tUnit);
      }
      case "ref-make": {
        const expectedItem = expectedSuccess && resolve(expectedSuccess, this.env).kind === "ref"
          ? (resolve(expectedSuccess, this.env) as MType & { kind: "ref" }).item
          : undefined;
        const init = this.value(args[0], scope, expectedItem);
        return effectOf({ kind: "ref", item: expectedItem ?? widenDeep(init) });
      }
      case "ref-get": {
        const refType = resolve(this.value(args[0], scope), this.env);
        return effectOf(refType.kind === "ref" ? refType.item : tUnknown);
      }
      case "ref-set": {
        const refType = resolve(this.value(args[0], scope), this.env);
        this.value(args[1], scope, refType.kind === "ref" ? refType.item : undefined);
        return effectOf(tUnit);
      }
      case "ref-update": {
        const refType = resolve(this.value(args[0], scope), this.env);
        const item = refType.kind === "ref" ? refType.item : tUnknown;
        this.value(args[1], scope, { kind: "function", params: [item], result: item });
        return effectOf(tUnit);
      }
      case "config": {
        const typeNode = isRecord(args[0]) ? typeFromJson(args[0]["type"], this.env) : tString;
        this.value(args[1], scope, tString);
        const def = option("default");
        if (def !== undefined) this.value(def, scope, typeNode);
        return effectOf(typeNode, def !== undefined ? emptySet : setOf(["ConfigError"], node["span"]));
      }
      case "decode": {
        const typeNode = isRecord(args[0]) ? typeFromJson(args[0]["type"], this.env) : tUnknown;
        this.value(args[1], scope);
        return effectOf(typeNode, setOf(["SchemaError"], node["span"]));
      }
      default:
        return effectOf(tUnknown);
    }
  }

  // -------------------------------------------------------------------------
  // Values
  // -------------------------------------------------------------------------

  private value(node: JsonValue | undefined, scope: ValueScope, expected?: MType): MType {
    if (!isRecord(node)) return tUnknown;
    const type = this.valueInner(node, scope, expected);
    this.info.valueTypes.set(node, type);
    return type;
  }

  private valueInner(node: JsonRecord, scope: ValueScope, expected?: MType): MType {
    switch (node["kind"]) {
      case "Literal": {
        const val = node["value"];
        if (val === null) return tUnit;
        const litType: MType = {
          kind: "literal",
          value: val as string | number | boolean,
          ...(typeof val === "number" ? { numericKind: Number.isInteger(val) ? "int" : "float" } : {}),
        };
        if (expected && containsLiterals(expected, this.env)) this.info.literalTargets.set(node, expected);
        return expected && containsLiterals(expected, this.env) ? litType : widenLiteral(litType);
      }
      case "Expr": {
        const kw = keywordName(node);
        if (kw !== undefined) {
          if (expected && containsLiterals(expected, this.env)) this.info.literalTargets.set(node, expected);
          return { kind: "literal", value: kw };
        }
        const source = node["source"];
        if (isRecord(source) && source["kind"] === "Nil") return tUnit;
        return tUnknown;
      }
      case "Var":
        return this.resolveVar(node, String(node["name"] ?? ""), scope, expected);
      case "Record":
        return this.recordLiteral(node, scope, expected);
      case "Vector":
        return this.vectorLiteral(node, scope, expected);
      case "List":
        return this.application(node, scope, expected);
      default:
        return tUnknown;
    }
  }

  private resolveVar(node: JsonRecord, name: string, scope: ValueScope, expected?: MType): MType {
    const local = scope.get(name);
    if (local) return local;
    if (name === "nil") return tUnit;
    if (name === "true" || name === "false") {
      if (expected && containsLiterals(expected, this.env)) this.info.literalTargets.set(node, expected);
      return expected && containsLiterals(expected, this.env) ? { kind: "literal", value: name === "true" } : tBool;
    }
    if (name === "none") {
      const resolved = expected ? resolve(expected, this.env) : undefined;
      return resolved?.kind === "option" ? resolved : { kind: "option", item: tNever };
    }
    const tagged = this.findTaggedConstructor(name);
    if (tagged) {
      this.info.calls.set(node, {
        kind: "tagged-constructor",
        owner: tagged.owner,
        name: tagged.name,
        nullary: tagged.nullary,
      });
      return tagged.nullary
        ? { kind: "named", name: tagged.owner }
        : { kind: "function", params: [tagged.payload], result: { kind: "named", name: tagged.owner } };
    }
    const constant = this.constants.get(name);
    if (constant) return constant;
    const layer = this.layerInfo(name);
    if (layer) return { kind: "layer", layer: layer.type };
    const fn = this.functions.get(name);
    if (fn) return { kind: "function", params: fn.params.map((p) => p.type), result: fn.result };
    const op = this.operations.get(name);
    if (op) {
      if (op.params.length === 0) return op.result;
      return { kind: "function", params: op.params.map((p) => p.type), result: op.result };
    }
    const dot = name.indexOf(".");
    if (dot > 0) {
      const svc = name.slice(0, dot);
      const method = name.slice(dot + 1);
      const sig = this.services.get(svc)?.get(method);
      if (sig) {
        this.info.calls.set(node, { kind: "service", service: svc, method });
        return sig.value
          ? effectOf(sig.effect.success, sig.effect.errors, setOf([name], node["span"]))
          : { kind: "function", params: sig.params.map((p) => p.type), result: effectOf(sig.effect.success, sig.effect.errors, setOf([name], node["span"])) };
      }
    }
    // Builtin or arithmetic operator used as a first-class value (e.g. passed to map/reduce)
    const arithOp = builtinArithmeticOperators.get(name);
    if (arithOp) {
      this.info.calls.set(node, { kind: "arithmetic", operator: arithOp });
      return expected?.kind === "function" ? expected : { kind: "function", params: [tNumber, tNumber], result: tNumber };
    }
    const overloads = builtinEmissions.get(name);
    if (overloads) {
      const resolved = this.resolveBuiltinValue(overloads, expected);
      this.info.calls.set(node, { kind: "builtin", name, overload: resolved });
      return { kind: "function", params: resolved.params, result: resolved.result };
    }
    return tUnknown;
  }

  private resolveBuiltinValue(overloads: readonly BuiltinEmission[], expected?: MType): BuiltinEmission {
    if (expected?.kind === "function") {
      for (const overload of overloads) {
        if (overload.params.length !== expected.params.length) continue;
        const subst: Substitution = new Map();
        let ok = true;
        for (let i = 0; i < overload.params.length; i++) {
          if (!unifyPattern(overload.params[i]!, expected.params[i]!, subst, this.env)) {
            ok = false;
            break;
          }
        }
        if (ok) {
          unifyPattern(overload.result, expected.result, subst, this.env);
          return {
            ...overload,
            params: overload.params.map((p) => applySubstitution(p, subst)),
            result: applySubstitution(overload.result, subst),
          };
        }
      }
    }
    return overloads[0]!;
  }

  private recordLiteral(node: JsonRecord, scope: ValueScope, expected?: MType): MType {
    const entries = arrayItems(node["entries"]).filter(isRecord);
    const resolvedExpected = expected ? resolve(expected, this.env) : undefined;
    const targetStruct = this.selectRecordTarget(entries, resolvedExpected);
    if (targetStruct) this.info.recordTargets.set(node, targetStruct);
    if (expected && containsLiterals(expected, this.env)) this.info.literalTargets.set(node, expected);

    const fields: MField[] = [];
    for (const entry of entries) {
      const key = recordKey(entry["key"]);
      const expectedField =
        targetStruct?.kind === "struct"
          ? targetStruct.fields.find((f) => f.name === key)
          : resolvedExpected?.kind === "map"
            ? { name: key ?? "", type: resolvedExpected.value, optional: false }
            : undefined;
      const valNode = entry["value"];
      const fieldExpected =
        expectedField?.optional && isSomeOrNoneNode(valNode)
          ? ({ kind: "option", item: expectedField.type } as MType)
          : expectedField?.type;
      const valType = this.value(valNode, scope, fieldExpected);
      if (key !== undefined) fields.push({ name: key, type: valType, optional: false });
    }
    if (expected?.kind === "named") return expected;
    if (resolvedExpected?.kind === "map") return resolvedExpected;
    return { kind: "struct", fields };
  }

  private selectRecordTarget(entries: readonly JsonRecord[], resolvedExpected: MType | undefined): MType | undefined {
    if (!resolvedExpected) return undefined;
    if (resolvedExpected.kind === "struct") return resolvedExpected;
    if (resolvedExpected.kind === "union") {
      // Pick matching variant in a tagged union if discriminator literal matches
      for (const member of resolvedExpected.members) {
        const m = resolve(member, this.env);
        if (m.kind !== "struct") continue;
        let matches = true;
        for (const f of m.fields) {
          if (f.type.kind !== "literal") continue;
          const entry = entries.find((e) => recordKey(e["key"]) === f.name);
          const ev = entry?.["value"];
          const lit = isRecord(ev) && ev["kind"] === "Literal" ? ev["value"] : keywordName(ev);
          if (lit !== f.type.value) {
            matches = false;
            break;
          }
        }
        if (matches) return m;
      }
    }
    return undefined;
  }

  private vectorLiteral(node: JsonRecord, scope: ValueScope, expected?: MType): MType {
    const items = arrayItems(node["items"]);
    const resolved = expected ? resolve(expected, this.env) : undefined;
    if (expected && containsLiterals(expected, this.env)) this.info.literalTargets.set(node, expected);
    if (resolved?.kind === "tuple") {
      const elemTypes = items.map((item, i) => this.value(item, scope, resolved.items[i]));
      return { kind: "tuple", items: elemTypes };
    }
    const expectedItem = resolved?.kind === "array" ? resolved.item : undefined;
    let itemType: MType = tNever;
    for (const item of items) {
      const t = this.value(item, scope, expectedItem);
      itemType = itemType.kind === "never" ? t : join(itemType, t, this.env);
    }
    return { kind: "array", item: expectedItem ?? (itemType.kind === "never" ? tNever : widenDeep(itemType)) };
  }

  private application(node: JsonRecord, scope: ValueScope, expected?: MType): MType {
    const items = arrayItems(node["items"]);
    const headNode = items[0];
    const args = items.slice(1);
    const name =
      isRecord(headNode) && headNode["kind"] === "Var"
        ? String(headNode["name"])
        : isRecord(headNode) &&
            headNode["kind"] === "Expr" &&
            isRecord(headNode["source"]) &&
            headNode["source"]["kind"] === "Symbol" &&
            typeof headNode["source"]["name"] === "string"
          ? headNode["source"]["name"]
          : undefined;

    if (!name) {
      const fnType = this.value(headNode, scope);
      const paramTypes = fnType.kind === "function" ? fnType.params : [];
      args.forEach((arg, i) => this.value(arg, scope, paramTypes[i]));
      return fnType.kind === "function" ? fnType.result : tUnknown;
    }

    const resolveAs = (call: ResolvedCall): void => {
      this.info.calls.set(node, call);
    };

    // Special forms
    switch (name) {
      case "fn": {
        resolveAs({ kind: "special", name });
        const paramNodes = isRecord(args[0]) ? arrayItems(args[0]["items"]) : [];
        const fnScope = new Map(scope);
        const expectedFn = expected ? resolve(expected, this.env) : undefined;
        const expectedParams = expectedFn?.kind === "function" ? expectedFn.params : [];
        const paramTypes = paramNodes.map((p, i) => {
          const pName = isRecord(p) ? String(p["name"]) : "_";
          const pType = expectedParams[i] ?? tUnknown;
          fnScope.set(pName, pType);
          return pType;
        });
        const expectedRes = expectedFn?.kind === "function" ? expectedFn.result : undefined;
        const bodyType = this.value(args[1], fnScope, expectedRes);
        return { kind: "function", params: paramTypes, result: bodyType };
      }
      case "if": {
        resolveAs({ kind: "special", name });
        this.value(args[0], scope, tBool);
        const t = this.value(args[1], scope, expected);
        const e = this.value(args[2], scope, expected);
        return join(t, e, this.env);
      }
      case "cond": {
        resolveAs({ kind: "special", name });
        let result: MType = tNever;
        for (let i = 0; i + 1 < args.length; i += 2) {
          if (!isElseCondition(args[i])) this.value(args[i], scope, tBool);
          const branch = this.value(args[i + 1], scope, expected);
          result = result.kind === "never" ? branch : join(result, branch, this.env);
        }
        return result;
      }
      case "let": {
        resolveAs({ kind: "special", name });
        const pairs = isRecord(args[0]) ? arrayItems(args[0]["items"]) : [];
        const inner = new Map(scope);
        for (let i = 0; i + 1 < pairs.length; i += 2) {
          const binder = pairs[i];
          const val = this.value(pairs[i + 1], inner);
          if (isRecord(binder) && binder["kind"] === "Var" && typeof binder["name"] === "string") {
            inner.set(binder["name"], val);
          }
        }
        return this.value(args[1], inner, expected);
      }
      case "and":
      case "or": {
        resolveAs({ kind: "special", name });
        for (const arg of args) this.value(arg, scope, tBool);
        return tBool;
      }
      case "str": {
        resolveAs({ kind: "special", name });
        for (const arg of args) this.value(arg, scope);
        return tString;
      }
      case ":": {
        resolveAs({ kind: "special", name });
        const target = typeFromValueSyntax(args[1], this.env) ?? expected;
        this.value(args[0], scope, target);
        if (target && isRecord(args[1])) this.info.valueTypes.set(args[1], target);
        return target ?? tUnknown;
      }
      case "some": {
        resolveAs({ kind: "special", name });
        const resolved = expected ? resolve(expected, this.env) : undefined;
        const inner = this.value(args[0], scope, resolved?.kind === "option" ? resolved.item : undefined);
        return { kind: "option", item: inner };
      }
      case "match": {
        resolveAs({ kind: "special", name });
        const subjectType = this.value(args[0], scope);
        const shape = this.matchShape(subjectType);
        this.info.matches.set(node, shape);
        let result: MType = tNever;
        for (let i = 1; i + 1 < args.length; i += 2) {
          const pattern = parsePattern(args[i], shape.kind);
          const armScope = this.matchArmScope(scope, subjectType, shape, pattern);
          const armType = this.value(args[i + 1], armScope, expected);
          result = result.kind === "never" ? armType : join(result, armType, this.env);
        }
        return result;
      }
      case "=":
      case "!=": {
        resolveAs({ kind: "equality", operator: name });
        this.value(args[0], scope);
        this.value(args[1], scope);
        return tBool;
      }
      case "get": {
        const target = this.value(args[0], scope);
        const resolved = resolve(target, this.env);
        if (resolved.kind === "map") {
          resolveAs({ kind: "get", access: "map" });
          this.value(args[1], scope, resolved.key ?? tString);
          return { kind: "option", item: resolved.value };
        }
        const key = recordKey(args[1]);
        const fields =
          resolved.kind === "struct"
            ? resolved.fields
            : resolved.kind === "class"
              ? (this.classes.get(resolved.name) ?? [])
              : resolved.kind === "error"
                ? (this.errorFields.get(resolved.name) ?? [])
                : [];
        const field = fields.find((f) => f.name === key);
        if (field?.optional) {
          resolveAs({ kind: "get", access: "optional-field" });
          return { kind: "option", item: field.type };
        }
        resolveAs({ kind: "get", access: "field" });
        return field?.type ?? tUnknown;
      }
      case "assoc": {
        const target = this.value(args[0], scope);
        const resolved = resolve(target, this.env);
        if (resolved.kind === "map") {
          resolveAs({ kind: "assoc", access: "map" });
          this.value(args[1], scope, resolved.key ?? tString);
          this.value(args[2], scope, resolved.value);
          return target;
        }
        if (resolved.kind === "class") {
          resolveAs({ kind: "assoc", access: "class" });
          const key = recordKey(args[1]);
          const field = (this.classes.get(resolved.name) ?? []).find((f) => f.name === key);
          this.value(args[2], scope, field?.type);
          return target;
        }
        resolveAs({ kind: "assoc", access: "field" });
        const key = recordKey(args[1]);
        const field = resolved.kind === "struct" ? resolved.fields.find((f) => f.name === key) : undefined;
        this.value(args[2], scope, field?.type);
        return target;
      }
      default:
        break;
    }

    // Stream operations
    if (name.startsWith("stream-")) {
      resolveAs({ kind: "stream", name });
      return this.streamApplication(name, args, scope, expected);
    }

    // Local callable
    const local = scope.get(name);
    if (local) {
      resolveAs({ kind: "local", name });
      const paramTypes = local.kind === "function" ? local.params : [];
      args.forEach((arg, i) => this.value(arg, scope, paramTypes[i]));
      return local.kind === "function" ? local.result : tUnknown;
    }

    // Error constructor
    if (this.errorNames.has(name)) {
      resolveAs({ kind: "error", name });
      const fields = this.errorFields.get(name) ?? [];
      if (args[0]) this.value(args[0], scope, { kind: "struct", fields });
      return { kind: "error", name };
    }

    // Class constructor
    if (this.classes.has(name)) {
      resolveAs({ kind: "class", name });
      const fields = this.classes.get(name) ?? [];
      if (args[0]) this.value(args[0], scope, { kind: "struct", fields });
      return { kind: "class", name };
    }

    // Tagged union constructor
    const tagged = this.findTaggedConstructor(name);
    if (tagged) {
      resolveAs({ kind: "tagged-constructor", owner: tagged.owner, name: tagged.name, nullary: tagged.nullary });
      if (args[0]) this.value(args[0], scope, tagged.payload);
      return { kind: "named", name: tagged.owner };
    }

    // Schema / Brand constructor
    const schema = this.schemas.get(name);
    if (schema) {
      if (schema.kind === "brand") {
        resolveAs({ kind: "brand", name });
        if (args[0]) this.value(args[0], scope, schema.base);
        return { kind: "named", name };
      }
      resolveAs({ kind: "construct", name });
      if (args[0]) this.value(args[0], scope, { kind: "named", name });
      return { kind: "named", name };
    }

    // Pure function
    const fn = this.functions.get(name);
    if (fn) {
      resolveAs({ kind: "function", name });
      return this.callSignature(fn.params.map((p) => p.type), fn.result, args, scope, expected);
    }

    // Constant holding a function value
    const constVal = this.constants.get(name);
    if (constVal) {
      const resolvedConst = resolve(constVal, this.env);
      if (resolvedConst.kind === "function") {
        resolveAs({ kind: "function", name });
        return this.callSignature(resolvedConst.params, resolvedConst.result, args, scope, expected);
      }
    }

    // Operation
    const op = this.operations.get(name);
    if (op) {
      resolveAs({ kind: "operation", name });
      const res = this.callSignature(op.params.map((p) => p.type), op.result, args, scope, expected);
      if (this.layerContext && res.kind === "effect" && res.requirements.size > 0) {
        this.layerContext.contextCalls.add(node);
        for (const req of res.requirements.keys()) {
          const svc = requirementService(req);
          if (svc !== "Scope") this.layerContext.contextServices.add(svc);
        }
      }
      return res;
    }

    // Service method in value position
    const dot = name.indexOf(".");
    if (dot > 0) {
      const svc = name.slice(0, dot);
      const method = name.slice(dot + 1);
      const sig = this.services.get(svc)?.get(method);
      if (sig) {
        resolveAs({ kind: "service", service: svc, method });
        args.forEach((arg, i) => this.value(arg, scope, sig.params[i]?.type));
        return effectOf(sig.effect.success, sig.effect.errors, setOf([name], node["span"]));
      }
    }

    // reduce with arithmetic operator
    const reducer = args[0];
    if (
      name === "reduce" &&
      args.length === 3 &&
      isRecord(reducer) &&
      reducer["kind"] === "Var" &&
      builtinArithmeticOperators.has(String(reducer["name"]))
    ) {
      const seed = widenDeep(this.value(args[1], scope, tNumber));
      const list = resolve(this.value(args[2], scope), this.env);
      if (list.kind === "array") {
        const item = widenDeep(list.item);
        const result = reducer["name"] === "/" || (seed.kind === "prim" && seed.name === "Float") ? tNumber : item;
        this.value(reducer, scope, { kind: "function", params: [result, item], result });
        this.info.calls.set(node, { kind: "builtin", name, overload: builtinEmissions.get(name)![0]! });
        return result;
      }
    }

    // Arithmetic operators
    const arithOp = builtinArithmeticOperators.get(name);
    if (arithOp) {
      resolveAs({ kind: "arithmetic", operator: arithOp });
      let allInt = true;
      let numericVar: MType | undefined;
      let floatOperand = false;
      for (const arg of args) {
        const type = this.value(arg, scope, tNumber);
        if (type.kind === "var" && !type.numeric) {
          this.error(isRecord(arg) ? arg["span"] : node["span"], "typecheck/type-mismatch", "Expected Int or Float, found a generic type variable.");
        }
        if (type.kind === "var" && type.numeric) numericVar = type;
        else if (!isAssignable(type, tInt, this.env)) floatOperand = true;
        if (!isAssignable(type, tInt, this.env)) allInt = false;
      }
      if (name !== "/" && numericVar && !floatOperand) return numericVar;
      return name === "/" ? tNumber : allInt ? tInt : tNumber;
    }

    // Builtins
    const overloads = builtinEmissions.get(name);
    if (overloads) {
      return this.resolveBuiltinCall(node, name, overloads, args, scope, expected);
    }

    if (isEffectFormName(name) && !expected) {
      this.error(
        node["span"],
        "mechanics/effect-in-value",
        `${name} builds an effect, so it belongs in an effect body (an operation, a layer method, or an effect (fn ...) argument). In a value, call an operation instead.`,
      );
    }

    for (const arg of args) this.value(arg, scope);
    return tUnknown;
  }

  private streamApplication(name: string, args: readonly JsonValue[], scope: ValueScope, expected?: MType): MType {
    switch (name) {
      case "stream-of": {
        const list = resolve(this.value(args[0], scope), this.env);
        return { kind: "stream", item: list.kind === "array" ? list.item : tUnknown, errors: emptySet, requirements: emptySet };
      }
      case "stream-range": {
        this.value(args[0], scope, tInt);
        this.value(args[1], scope, tInt);
        return { kind: "stream", item: tInt, errors: emptySet, requirements: emptySet };
      }
      case "stream-map": {
        const st = resolve(this.value(args[0], scope), this.env);
        const item = st.kind === "stream" ? st.item : tUnknown;
        const cb = this.value(args[1], scope, { kind: "function", params: [item], result: tUnknown });
        const outItem = cb.kind === "function" ? cb.result : tUnknown;
        return { kind: "stream", item: outItem, errors: st.kind === "stream" ? st.errors : emptySet, requirements: st.kind === "stream" ? st.requirements : emptySet };
      }
      case "stream-filter": {
        const st = resolve(this.value(args[0], scope), this.env);
        const item = st.kind === "stream" ? st.item : tUnknown;
        this.value(args[1], scope, { kind: "function", params: [item], result: tBool });
        return st;
      }
      case "stream-take": {
        const st = resolve(this.value(args[0], scope), this.env);
        this.value(args[1], scope, tInt);
        return st;
      }
      case "stream-map-effect": {
        const st = resolve(this.value(args[0], scope), this.env);
        const item = st.kind === "stream" ? st.item : tUnknown;
        const cb = this.value(args[1], scope, { kind: "function", params: [item], result: effectOf(tUnknown) });
        if (args[2] !== undefined) this.value(args[2], scope, tInt);
        const eff = cb.kind === "function" && cb.result.kind === "effect" ? cb.result : effectOf(tUnknown);
        return {
          kind: "stream",
          item: eff.success,
          errors: unionSets(st.kind === "stream" ? st.errors : emptySet, eff.errors),
          requirements: unionSets(st.kind === "stream" ? st.requirements : emptySet, eff.requirements),
        };
      }
      case "stream-run-collect": {
        const st = resolve(this.value(args[0], scope), this.env);
        return effectOf(
          { kind: "array", item: st.kind === "stream" ? st.item : tUnknown },
          st.kind === "stream" ? st.errors : emptySet,
          st.kind === "stream" ? st.requirements : emptySet,
        );
      }
      case "stream-run-fold": {
        const st = resolve(this.value(args[0], scope), this.env);
        const item = st.kind === "stream" ? st.item : tUnknown;
        const expectedAcc = expected?.kind === "effect" ? expected.success : undefined;
        const init = this.value(args[1], scope, expectedAcc);
        const acc = expectedAcc ?? widenDeep(init);
        const cb = this.value(args[2], scope, { kind: "function", params: [acc, item], result: acc });
        const resultAcc = expectedAcc ?? (cb.kind === "function" ? cb.result : acc);
        return effectOf(
          resultAcc,
          st.kind === "stream" ? st.errors : emptySet,
          st.kind === "stream" ? st.requirements : emptySet,
        );
      }
      case "stream-run-for-each": {
        const st = resolve(this.value(args[0], scope), this.env);
        const item = st.kind === "stream" ? st.item : tUnknown;
        const cb = this.value(args[1], scope, { kind: "function", params: [item], result: effectOf(tUnit) });
        const eff = cb.kind === "function" && cb.result.kind === "effect" ? cb.result : effectOf(tUnit);
        return effectOf(
          tUnit,
          unionSets(st.kind === "stream" ? st.errors : emptySet, eff.errors),
          unionSets(st.kind === "stream" ? st.requirements : emptySet, eff.requirements),
        );
      }
      default:
        return tUnknown;
    }
  }

  private callSignature(
    params: readonly MType[],
    result: MType,
    args: readonly JsonValue[],
    scope: ValueScope,
    expected?: MType,
  ): MType {
    const subst: Substitution = new Map();
    if (expected) unifyPattern(result, expected, subst, this.env);
    // Check non-lambda arguments first so lambda params get contextual types
    const deferred: number[] = [];
    args.forEach((arg, i) => {
      if (isFnNode(arg)) {
        deferred.push(i);
        return;
      }
      const param = params[i] ? applySubstitution(params[i]!, subst) : undefined;
      const argType = this.value(arg, scope, param);
      if (params[i]) unifyPattern(params[i]!, argType, subst, this.env);
    });
    for (const i of deferred) {
      const param = params[i] ? applySubstitution(params[i]!, subst) : undefined;
      const argType = this.value(args[i], scope, param);
      if (params[i]) unifyPattern(params[i]!, argType, subst, this.env);
    }
    return applySubstitution(result, subst);
  }

  private resolveBuiltinCall(
    node: JsonRecord,
    name: string,
    overloads: readonly BuiltinEmission[],
    args: readonly JsonValue[],
    scope: ValueScope,
    expected?: MType,
  ): MType {
    const isContextual = (arg: JsonValue | undefined): boolean => {
      if (!isRecord(arg)) return false;
      if (arg["kind"] === "Record" || arg["kind"] === "Vector") return true;
      return isFnNode(arg);
    };
    const argTypes: (MType | undefined)[] = args.map((arg) => (isContextual(arg) ? undefined : this.value(arg, scope)));
    let chosen = overloads[0]!;
    let bestSubst: Substitution = new Map();

    for (const overload of overloads) {
      if (overload.params.length !== args.length) continue;
      const subst: Substitution = new Map();
      let ok = true;
      for (let i = 0; i < args.length; i++) {
        const at = argTypes[i];
        if (at !== undefined && !unifyPattern(overload.params[i]!, at, subst, this.env)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        chosen = overload;
        bestSubst = subst;
        break;
      }
    }

    if (expected) unifyPattern(chosen.result, expected, bestSubst, this.env);

    const contextual = chosen.contextualArgs ?? [];
    for (let i = 0; i < args.length; i++) {
      if (isContextual(args[i]) || contextual.includes(i)) {
        const expectedArg = applySubstitution(chosen.params[i]!, bestSubst);
        const actual = this.value(args[i], scope, expectedArg);
        unifyPattern(chosen.params[i]!, actual, bestSubst, this.env);
      }
    }

    const instantiated: BuiltinEmission = {
      ...chosen,
      params: chosen.params.map((p) => applySubstitution(p, bestSubst)),
      result: applySubstitution(chosen.result, bestSubst),
    };
    this.info.calls.set(node, { kind: "builtin", name, overload: instantiated });
    return expected && instantiated.result.kind === "var" ? expected : instantiated.result;
  }

  private findTaggedConstructor(
    name: string,
  ): { readonly owner: string; readonly name: string; readonly nullary: boolean; readonly payload: MType } | undefined {
    const dot = name.indexOf(".");
    if (dot <= 0) return undefined;
    const owner = name.slice(0, dot);
    const variant = name.slice(dot + 1);
    const schema = this.schemas.get(owner);
    if (!schema) return undefined;
    const resolved = resolve(schema, this.env);
    if (resolved.kind !== "union") return undefined;
    const disc = taggedDiscriminator(resolved.members, this.env);
    if (!disc) return undefined;
    for (const member of resolved.members) {
      const m = resolve(member, this.env);
      if (m.kind !== "struct") continue;
      const tagField = m.fields.find((f) => f.name === disc);
      if (tagField?.type.kind === "literal" && String(tagField.type.value) === variant) {
        const payloadFields = m.fields.filter((f) => f.name !== disc);
        return {
          owner,
          name: variant,
          nullary: payloadFields.length === 0,
          payload: { kind: "struct", fields: payloadFields },
        };
      }
    }
    return undefined;
  }

  private matchShape(subject: MType): MatchShape {
    const resolved = resolve(subject, this.env);
    if (resolved.kind === "option") return { kind: "option" };
    if (resolved.kind === "result") return { kind: "result" };
    if (resolved.kind === "error") return { kind: "tagged", discriminator: "_tag" };
    if (resolved.kind === "struct") {
      const disc = taggedDiscriminator([resolved], this.env);
      if (disc) return { kind: "tagged", discriminator: disc };
    }
    if (resolved.kind === "union") {
      if (resolved.members.length > 0 && resolved.members.every((m) => resolve(m, this.env).kind === "error")) {
        return { kind: "tagged", discriminator: "_tag" };
      }
      const disc = taggedDiscriminator(resolved.members, this.env);
      if (disc) return { kind: "tagged", discriminator: disc };
    }
    return { kind: "literal" };
  }

  private matchArmScope(
    scope: ValueScope,
    subject: MType,
    shape: MatchShape,
    pattern: ReturnType<typeof parsePattern>,
  ): ValueScope {
    if (!pattern?.binding || pattern.binding === "_") return scope;
    const resolved = resolve(subject, this.env);
    const inner = new Map(scope);
    if (shape.kind === "option" && resolved.kind === "option" && pattern.tag === "some") {
      inner.set(pattern.binding, resolved.item);
    } else if (shape.kind === "result" && resolved.kind === "result") {
      inner.set(pattern.binding, pattern.tag === "success" ? resolved.success : resolved.failure);
    } else if (shape.kind === "tagged" && resolved.kind === "union") {
      const matched = resolved.members.find((m) => {
        const r = resolve(m, this.env);
        return (
          r.kind === "struct" &&
          r.fields.some((f) => f.name === shape.discriminator && f.type.kind === "literal" && String(f.type.value) === pattern.tag)
        );
      });
      inner.set(pattern.binding, matched ?? subject);
    } else {
      inner.set(pattern.binding, subject);
    }
    return inner;
  }
}

// ---------------------------------------------------------------------------
// Helpers for IrAnnotator
// ---------------------------------------------------------------------------

function taggedDiscriminator(members: readonly MType[], env: TypeEnvironment): string | undefined {
  const structs = members.map((m) => resolve(m, env));
  if (structs.length === 0 || !structs.every((s) => s.kind === "struct")) return undefined;
  const first = structs[0] as MType & { kind: "struct" };
  for (const field of first.fields) {
    if (field.type.kind !== "literal" || typeof field.type.value !== "string") continue;
    const values = new Set<string>();
    let valid = true;
    for (const s of structs as (MType & { kind: "struct" })[]) {
      const f = s.fields.find((candidate) => candidate.name === field.name);
      if (!f || f.optional || f.type.kind !== "literal" || typeof f.type.value !== "string" || values.has(f.type.value)) {
        valid = false;
        break;
      }
      values.add(f.type.value);
    }
    if (valid) return field.name;
  }
  return undefined;
}

function unifyPattern(pattern: MType, actual: MType, subst: Substitution, env: TypeEnvironment): boolean {
  const p = applySubstitution(pattern, subst);
  const a = resolve(actual, env);
  if (a.kind === "var" && a.numeric) {
    if (p.kind === "var") {
      if (a.id === p.id) return true;
      subst.set(p.id, a);
      return true;
    }
    return p.kind === "prim" && p.name === "Float";
  }
  if (p.kind === "var") {
    if (actual.kind === "var" && actual.id === p.id) return true;
    if (p.numeric && a.kind === "prim" && a.name !== "Int" && a.name !== "Float") return false;
    subst.set(p.id, widenDeep(actual));
    return true;
  }
  if (p.kind === "array" && a.kind === "array") return unifyPattern(p.item, a.item, subst, env);
  if (p.kind === "option" && a.kind === "option") return unifyPattern(p.item, a.item, subst, env);
  if (p.kind === "map" && a.kind === "map") return unifyPattern(p.value, a.value, subst, env);
  if (p.kind === "function" && a.kind === "function" && p.params.length === a.params.length) {
    return (
      p.params.every((param, i) => unifyPattern(param, a.params[i]!, subst, env)) &&
      unifyPattern(p.result, a.result, subst, env)
    );
  }
  if (p.kind === "effect" && a.kind === "effect") return unifyPattern(p.success, a.success, subst, env);
  return isAssignable(actual, p, env);
}

function isFnNode(node: JsonValue | undefined): boolean {
  if (!isRecord(node) || node["kind"] !== "List") return false;
  const head = arrayItems(node["items"])[0];
  return isRecord(head) && head["kind"] === "Var" && head["name"] === "fn";
}

function isSomeOrNoneNode(node: JsonValue | undefined): boolean {
  if (!isRecord(node)) return false;
  if (node["kind"] === "Var" && node["name"] === "none") return true;
  if (node["kind"] === "List") {
    const head = arrayItems(node["items"])[0];
    return isRecord(head) && head["kind"] === "Var" && head["name"] === "some";
  }
  return false;
}

function typeFromValueSyntax(node: JsonValue | undefined, env: TypeEnvironment): MType | undefined {
  if (!isRecord(node)) return undefined;
  if (node["kind"] === "Type") return typeFromJson(node["type"], env);
  if (node["kind"] === "Var" && typeof node["name"] === "string") {
    const name = node["name"];
    if (["String", "Int", "Float", "Bool", "Unit", "Null", "Json", "Bytes", "DateTime", "Duration", "Schedule"].includes(name)) {
      return prim(name as "String");
    }
    if (env.errors.has(name)) return { kind: "error", name };
    if (env.classes.has(name)) return { kind: "class", name };
    if (env.schemas.has(name)) return { kind: "named", name };
    return { kind: "named", name };
  }
  if (node["kind"] === "List") {
    const items = arrayItems(node["items"]);
    const head = items[0];
    const name = isRecord(head) && head["kind"] === "Var" ? String(head["name"]) : undefined;
    if (!name) return undefined;
    const args = items.slice(1);
    if ((name === "Array" || name === "List") && args.length === 1) {
      const item = typeFromValueSyntax(args[0], env);
      return item ? { kind: "array", item } : undefined;
    }
    if (name === "Option" && args.length === 1) {
      const item = typeFromValueSyntax(args[0], env);
      return item ? { kind: "option", item } : undefined;
    }
    if (name === "Literal" && args.length === 1 && isRecord(args[0])) {
      if (args[0]["kind"] === "Str" && typeof args[0]["value"] === "string") return { kind: "literal", value: args[0]["value"] };
      if (args[0]["kind"] === "Num" && typeof args[0]["value"] === "number") return { kind: "literal", value: args[0]["value"] };
      if (args[0]["kind"] === "Bool" && typeof args[0]["value"] === "boolean") return { kind: "literal", value: args[0]["value"] };
    }
    if (env.schemas.has(name) && args.length > 0) {
      const resolvedArgs = args.map((a) => typeFromValueSyntax(a, env)).filter((a): a is MType => a !== undefined);
      if (resolvedArgs.length === args.length) return { kind: "named", name, args: resolvedArgs };
    }
    if (name === "Map" && args.length >= 1) {
      if (args.length === 1) {
        const value = typeFromValueSyntax(args[0], env);
        return value ? { kind: "map", value } : undefined;
      }
      if (keywordName(args[1]) === "key" && args.length === 3) {
        const value = typeFromValueSyntax(args[0], env);
        const key = typeFromValueSyntax(args[2], env);
        return value ? { kind: "map", value, ...(key ? { key } : {}) } : undefined;
      }
      const key = typeFromValueSyntax(args[0], env);
      const value = typeFromValueSyntax(args[1], env);
      return key && value ? { kind: "map", key, value } : undefined;
    }
    if (name === "Tuple") {
      const elems = args.map((a) => typeFromValueSyntax(a, env)).filter((t): t is MType => t !== undefined);
      return elems.length === args.length ? { kind: "tuple", items: elems } : undefined;
    }
    if (name === "Result" && args.length === 2) {
      const s = typeFromValueSyntax(args[0], env);
      const f = typeFromValueSyntax(args[1], env);
      return s && f ? { kind: "result", success: s, failure: f } : undefined;
    }
    if (name === "Union") {
      const members = args.map((a) => typeFromValueSyntax(a, env)).filter((t): t is MType => t !== undefined);
      return members.length === args.length ? { kind: "union", members } : undefined;
    }
    if (name === "Intersect" || name === "&") {
      const members = args.map((a) => typeFromValueSyntax(a, env)).filter((t): t is MType => t !== undefined);
      return members.length === args.length ? { kind: "intersect", members } : undefined;
    }
  }
  if (node["kind"] === "Record") {
    const fields: MField[] = [];
    for (const entry of arrayItems(node["entries"]).filter(isRecord)) {
      const key = recordKey(entry["key"]);
      const val = entry["value"];
      if (key === undefined) continue;
      const optional =
        isRecord(val) &&
        val["kind"] === "List" &&
        isRecord(arrayItems(val["items"])[0]) &&
        (arrayItems(val["items"])[0] as JsonRecord)["kind"] === "Var" &&
        (arrayItems(val["items"])[0] as JsonRecord)["name"] === "Optional";
      const fieldType = optional
        ? typeFromValueSyntax(arrayItems((val as JsonRecord)["items"])[1], env)
        : typeFromValueSyntax(val, env);
      if (fieldType) fields.push({ name: key, type: fieldType, optional });
    }
    return { kind: "struct", fields };
  }
  return undefined;
}

function isElseCondition(node: JsonValue | undefined): boolean {
  return keywordName(node) === "else" || (isRecord(node) && node["kind"] === "Var" && node["name"] === "else");
}

function declarationSpan(declaration: PackageableDeclaration): JsonValue | undefined {
  if (declaration.span) return declaration.span as unknown as JsonValue;
  return isRecord(declaration.payload) ? declaration.payload["span"] : undefined;
}

function toSpan(value: JsonValue | undefined): CheckedEffectSourceSpan | undefined {
  if (!isRecord(value)) return undefined;
  const sourceId = value["sourceId"];
  const startOffset = value["startOffset"];
  const endOffset = value["endOffset"];
  if (typeof sourceId === "string" && typeof startOffset === "number" && typeof endOffset === "number") {
    return { sourceId, startOffset, endOffset };
  }
  return undefined;
}

