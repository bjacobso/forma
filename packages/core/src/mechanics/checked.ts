/**
 * Shared semantic boundary over mechanics IR backed by the single HM checker
 * (`type/effect-check.ts`) plus solver-free IR metadata projection for
 * Effect TypeScript / Schema codegen.
 *
 * The IR objects and check tables belong to one result: cloning/reprojecting
 * them invalidates the WeakMap keys. No source or check result is cached here.
 *
 * Browser-safe: zero `node:*` imports.
 */
import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import type { Diagnostic, Span } from "../diagnostic/diagnostic.js";
import type { CheckedEffectProgram as HmCheckedEffectProgram } from "../type/effect-check.js";
import { isEffectFormName } from "./artifact.js";
import {
  builtinArithmeticOperators, builtinEmissions, builtinErrors, constantDependencies, isNilLiteral, keywordName, parsePattern, recordKey,
  type BuiltinEmission, type CallableSignature, type CheckedEffectDiagnostic, type CheckedEffectInfo, type CheckedEffectSourceSpan,
  type CheckedOperationSignature, type EffectType, type LayerInfo, type MatchShape, type ResolvedCall, type ServiceMethodSignature,
} from "./checked-contract.js";
import { inlineBrands, recursiveSchemaNames, schemaReferences } from "./effect-schema.js";
import { hmLayerSummaryToLayerType, lookupSpanMType, preserveNamedAliases } from "./hm-projection.js";
import {
  arrayItems, containsLiterals, effectOf, emptySet, isRecord, prim, requirementService, resolve, setOf, showType, stringItems,
  tBool, tInt, tNever, tNumber, tString, tUnit, tUnknown, typeFromJson, unionSets, widenLiteral,
  type MField, type MType, type Provenance, type TypeEnvironment,
} from "./types.js";

export interface MechanicsTypedSpan { readonly span: Span; readonly display: string; readonly exprTag: string }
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
interface LayerContext { readonly contextCalls: Set<object>; readonly contextServices: Set<string> }

/** Collects declaration headers (`env`, `services`, `operations`, `functions`, `constants`) without walking bodies. */
export function collectEffectHeaders(declarations: readonly PackageableDeclaration[]): CheckedEffectInfo {
  const projector = new IrProjector(declarations);
  projector.collect();
  return projector.info;
}

/** Project just the IR. Structural diagnostics cannot establish source well-typedness. */
export function projectDetachedMechanics(
  declarations: readonly PackageableDeclaration[],
  defaultSourceId?: string,
) {
  return projectDeclarations(declarations, undefined, defaultSourceId);
}

/** Source-backed callers must supply the result of checking the corresponding forms. */
export function projectCheckedMechanics(
  declarations: readonly PackageableDeclaration[],
  hm: HmCheckedEffectProgram,
  defaultSourceId?: string,
): CheckedMechanicsDeclarations {
  const projected = projectDeclarations(declarations, hm, defaultSourceId);
  return { ...projected, ok: hm.ok && !projected.diagnostics.some(d => d.severity === "error") };
}

/** Compatibility entry point. Without HM, ok covers only structural IR validation. */
export function checkMechanicsProgram(
  declarations: readonly PackageableDeclaration[],
  hm?: HmCheckedEffectProgram,
  defaultSourceId?: string,
): CheckedMechanicsDeclarations {
  if (hm) return projectCheckedMechanics(declarations, hm, defaultSourceId);
  const projected = projectDetachedMechanics(declarations, defaultSourceId);
  return { ...projected, ok: !projected.diagnostics.some(d => d.severity === "error") };
}

function projectDeclarations(
  declarations: readonly PackageableDeclaration[],
  hm: HmCheckedEffectProgram | undefined,
  defaultSourceId?: string,
): Omit<CheckedMechanicsDeclarations, "ok"> {
  const fallbackSourceId = defaultSourceId ?? declarations[0]?.sourceId ?? "program.lisp";
  const { info, diagnostics: irDiagnostics } = new IrProjector(declarations, hm, fallbackSourceId).run();
  const diagnostics: Diagnostic[] = [];
  if (hm) {
    for (const d of hm.diagnostics) {
      const spanSourceId =
        d.span && "sourceId" in d.span && typeof (d.span as { readonly sourceId?: unknown }).sourceId === "string"
          ? (d.span as { readonly sourceId: string }).sourceId
          : fallbackSourceId;
      const span = d.span ? { sourceId: spanSourceId, startOffset: d.span.start, endOffset: d.span.end } : undefined;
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
  for (const d of irDiagnostics) diagnostics.push({ ...d, phase: "typecheck" });
  return {
    declarations,
    diagnostics,
    check: info,
    ...collectTypedSpansAndBindings(declarations, info),
  };
}

function collectTypedSpansAndBindings(declarations: readonly PackageableDeclaration[], info: CheckedEffectInfo) {
  const typedSpans: MechanicsTypedSpan[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!isRecord(value)) return;
    const type = info.effectTypes.get(value) ?? info.valueTypes.get(value);
    const span = toSpan(value["span"]);
    if (type && type.kind !== "unknown" && span) {
      typedSpans.push({ span, display: showType(type), exprTag: `Mechanics.${String(value["kind"] ?? "Expression")}` });
    }
    for (const [key, child] of Object.entries(value)) if (key !== "span") visit(child);
  };
  declarations.forEach((d) => visit(d.payload));

  const bindingTypes = new Map<string, string>();
  for (const [name, sig] of [...info.operations, ...info.functions]) {
    bindingTypes.set(
      name,
      sig.params.length || info.functions.has(name)
        ? `(-> ${[...sig.params.map((p) => showType(p.type)), showType(sig.result)].join(" ")})`
        : showType(sig.result),
    );
  }
  for (const [name, type] of info.constants) bindingTypes.set(name, showType(type));
  for (const [name, layer] of info.layers) bindingTypes.set(name, showType({ kind: "layer", layer: layer.type }));
  for (const d of declarations) {
    const display = d.summary.name && bindingTypes.get(d.summary.name);
    if (display && d.span) typedSpans.push({ span: d.span, display, exprTag: "Mechanics.Declaration" });
  }
  return { typedSpans, bindingTypes };
}

// ---------------------------------------------------------------------------
// HM-backed IR Projector
// ---------------------------------------------------------------------------

class IrProjector {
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
  private readonly layerPayloads = new Map<string, JsonRecord>();
  private readonly layers = new Map<string, LayerInfo>();
  private readonly layersInProgress = new Set<string>();
  private readonly partiallyHandledServices = new Set<string>();
  private layerContext: LayerContext | undefined;
  readonly info: CheckedEffectInfo;

  constructor(
    private readonly declarations: readonly PackageableDeclaration[],
    private readonly hm?: HmCheckedEffectProgram,
    private readonly defaultSourceId = "program.lisp",
  ) {
    this.info = {
      env: this.env, errorFields: this.errorFields, services: this.services,
      operations: this.operations, functions: this.functions, constants: this.constants, layers: this.layers,
      valueTypes: new WeakMap(), effectTypes: new WeakMap(), calls: new WeakMap(), matches: new WeakMap(),
      recordTargets: new WeakMap(), literalTargets: new WeakMap(), contextCalls: new WeakSet(),
    };
  }

  run(): { readonly info: CheckedEffectInfo; readonly diagnostics: readonly CheckedEffectDiagnostic[] } {
    this.collect();
    this.checkConstantCycles();
    this.checkRecursiveSchemas();
    this.checkSchemaRefinements();
    for (const { payload } of this.declarations) {
      if (!isRecord(payload)) continue;
      const name = String(payload["name"]);
      if (payload["kind"] === "EffectDef") this.projectOperation(payload);
      else if (payload["kind"] === "FunctionDef") {
        const sig = this.functions.get(name);
        if (sig) this.value(payload["body"], new Map(sig.params.map((p) => [p.name, p.type])), sig.result);
      } else if (payload["kind"] === "ValueDef") {
        const type = this.constants.get(name);
        if (type) this.value(payload["value"], new Map(), type);
      } else if (payload["kind"] === "LayerDef") {
        this.layerInfo(name);
      }
    }
    return { info: this.info, diagnostics: this.diagnostics };
  }

  collect(): void {
    for (const name of builtinErrors.keys()) this.errorFields.set(name, []);
    for (const { payload } of this.declarations) {
      if (!isRecord(payload) || typeof payload["name"] !== "string") continue;
      if (payload["kind"] === "SchemaDef") this.schemas.set(payload["name"], tUnknown);
      else if (payload["kind"] === "ErrorDef") this.errorNames.add(payload["name"]);
      else if (payload["kind"] === "ClassDef") this.classes.set(payload["name"], []);
    }
    for (const { payload } of this.declarations) {
      if (!isRecord(payload) || typeof payload["name"] !== "string") continue;
      const name = payload["name"];
      switch (payload["kind"]) {
        case "SchemaDef": {
          const schema = payload["schema"];
          this.schemas.set(name, typeFromJson(schema, this.env));
          if (schema !== undefined) {
            for (const brand of inlineBrands([schema])) {
              if (!this.schemas.has(brand.name)) this.schemas.set(brand.name, typeFromJson(brand.schema, this.env));
            }
          }
          break;
        }
        case "ErrorDef": this.errorFields.set(name, this.structFields(payload["schema"])); break;
        case "ClassDef": this.classes.set(name, this.structFields(payload["schema"])); break;
        case "ServiceDef": {
          const methods = new Map<string, ServiceMethodSignature>();
          for (const item of arrayItems(payload["methods"])) {
            if (!isRecord(item) || typeof item["name"] !== "string") continue;
            const eff = typeFromJson(item["effect"], this.env);
            methods.set(item["name"], {
              ...(item["value"] === true ? { value: true } : {}),
              name: item["name"],
              params: this.paramsFromJson(item["params"], this.env),
              effect: eff.kind === "effect" ? effectOf(eff.success, eff.errors, emptySet) : effectOf(tUnknown),
            });
          }
          this.services.set(name, methods);
          break;
        }
        case "EffectDef": {
          this.functionEnv.variables!.clear();
          const eff = typeFromJson(payload["effect"], this.functionEnv);
          this.operations.set(name, { params: this.paramsFromJson(payload["params"], this.functionEnv), result: eff.kind === "effect" ? eff : effectOf(tUnknown) });
          break;
        }
        case "FunctionDef":
          this.functionEnv.variables!.clear();
          this.functions.set(name, { params: this.paramsFromJson(payload["params"], this.functionEnv), result: typeFromJson(payload["returns"], this.functionEnv) });
          break;
        case "ValueDef":
          this.functionEnv.variables!.clear();
          this.constants.set(name, typeFromJson(payload["type"], this.functionEnv));
          break;
        case "LayerDef": this.layerPayloads.set(name, payload); break;
      }
    }
  }

  private structFields(schema: JsonValue | undefined): readonly MField[] {
    const resolved = typeFromJson(schema, this.env);
    return resolved.kind === "struct" ? resolved.fields : [];
  }

  private paramsFromJson(json: JsonValue | undefined, env: TypeEnvironment) {
    return arrayItems(json).flatMap((p) => {
      if (!isRecord(p) || typeof p["name"] !== "string") return [];
      const dep = typeof p["dependentName"] === "string" ? p["dependentName"] : undefined;
      return [{ name: p["name"], type: typeFromJson(p["type"], env), ...(dep ? { dependentName: dep } : {}) }];
    });
  }

  // -------------------------------------------------------------------------
  // IR-only validators (`constant-cycle`, `recursive-schema`, `refinement`)
  // -------------------------------------------------------------------------

  private checkSchemaRefinements(): void {
    const visit = (schema: JsonValue | undefined, fallbackSpan: JsonValue | undefined): void => {
      if (!isRecord(schema)) return;
      const span = schema["span"] ?? fallbackSpan;
      if (schema["kind"] === "Annotated" && isRecord(schema["metadata"])) {
        const inner = schema["schema"];
        const unwrapped = resolve(typeFromJson(inner, this.env), this.env);
        const meta = schema["metadata"];
        const isStr = unwrapped.kind === "prim" && unwrapped.name === "String";
        const isNum = unwrapped.kind === "prim" && (unwrapped.name === "Int" || unwrapped.name === "Float");
        if (meta["pattern"] !== undefined) {
          if (!isStr) this.error(span, "mechanics/refinement", ":pattern applies to String.");
          else if (typeof meta["pattern"] !== "string") this.error(span, "mechanics/refinement", ":pattern metadata expects String.");
          else { try { new RegExp(meta["pattern"], "u"); } catch { this.error(span, "mechanics/refinement", `:pattern metadata is not a valid regular expression (RegExp "u" flag).`); } }
        }
        if ((meta["min-length"] !== undefined || meta["max-length"] !== undefined) && !isStr && unwrapped.kind !== "array") {
          this.error(span, "mechanics/refinement", `${meta["min-length"] !== undefined ? ":min-length" : ":max-length"} applies to String and List.`);
        }
        if ((meta["min"] !== undefined || meta["max"] !== undefined || meta["gt"] !== undefined || meta["lt"] !== undefined) && !isNum) {
          const key = meta["min"] !== undefined ? ":min" : meta["max"] !== undefined ? ":max" : meta["gt"] !== undefined ? ":gt" : ":lt";
          this.error(span, "mechanics/refinement", `${key} applies to Int and Float.`);
        }
        if (meta["finite"] !== undefined && !(unwrapped.kind === "prim" && unwrapped.name === "Float")) this.error(span, "mechanics/refinement", ":finite applies to Float.");
        if (meta["unique"] !== undefined && unwrapped.kind !== "array") this.error(span, "mechanics/refinement", ":unique applies to List.");
        visit(inner, span);
        return;
      }
      for (const [k, v] of Object.entries(schema)) {
        if (k === "span") continue;
        if (Array.isArray(v)) v.forEach((item) => visit(item, span));
        else visit(v, span);
      }
    };
    for (const d of this.declarations) if (isRecord(d.payload) && d.payload["schema"] !== undefined) visit(d.payload["schema"], declarationSpan(d));
  }

  private checkConstantCycles(): void {
    const deps = constantDependencies(this.declarations);
    const spans = new Map<string, JsonValue | undefined>();
    for (const d of this.declarations) {
      if (isRecord(d.payload) && d.payload["kind"] === "ValueDef" && typeof d.payload["name"] === "string") spans.set(d.payload["name"], declarationSpan(d));
    }
    const reported = new Set<string>();
    for (const start of deps.keys()) {
      const path: string[] = [];
      const visiting = new Set<string>();
      const dfs = (cur: string): boolean => {
        if (visiting.has(cur)) {
          const cycle = [...path.slice(path.indexOf(cur)), cur];
          const key = [...new Set(cycle)].sort().join(",");
          if (!reported.has(key)) {
            reported.add(key);
            this.error(spans.get(cur), "mechanics/constant-cycle", `Constant ${cur} needs itself while the module loads (${cycle.join(" -> ")}).`);
          }
          return true;
        }
        visiting.add(cur); path.push(cur);
        for (const next of deps.get(cur) ?? []) if (dfs(next)) return true;
        path.pop(); visiting.delete(cur);
        return false;
      };
      dfs(start);
    }
  }

  private checkRecursiveSchemas(): void {
    const schemaDecls = this.declarations.flatMap((d) => {
      const p = d.payload;
      if (!isRecord(p) || typeof p["name"] !== "string" || p["schema"] === undefined) return [];
      const kind = String(p["kind"]);
      return kind === "SchemaDef" || kind === "ClassDef" || kind === "ErrorDef"
        ? [{ name: p["name"], kind, schema: p["schema"], span: declarationSpan(d) }]
        : [];
    });
    const recursive = recursiveSchemaNames(schemaDecls);
    if (recursive.size === 0) return;
    const byName = new Map(schemaDecls.map((s) => [s.name, s]));
    const hasBrand = (s: JsonValue | undefined): boolean =>
      isRecord(s) && (s["kind"] === "Brand" || Object.values(s).some((v) => (Array.isArray(v) ? v.some(hasBrand) : hasBrand(v))));

    for (const decl of schemaDecls) {
      if (!recursive.has(decl.name)) continue;
      if (decl.kind === "ClassDef" || decl.kind === "ErrorDef") {
        this.error(decl.span, "mechanics/recursive-schema", `${decl.kind === "ClassDef" ? "Class" : "Error"} ${decl.name} is recursive; recursive classes and errors are not supported yet.`);
        continue;
      }
      if (hasBrand(decl.schema)) {
        this.error(decl.span, "mechanics/recursive-schema", `Recursive schema ${decl.name} reaches a brand in ${decl.name}; recursion through brands and classes is not supported yet.`);
        continue;
      }
      const visited = new Set([decl.name]);
      const queue = [...schemaReferences(decl.schema)];
      while (queue.length > 0) {
        const ref = queue.shift()!;
        if (visited.has(ref)) continue;
        visited.add(ref);
        const target = byName.get(ref);
        if (!target) continue;
        if (target.kind === "ClassDef") {
          this.error(decl.span, "mechanics/recursive-schema", `Recursive schema ${decl.name} reaches the class ${target.name}; recursion through brands and classes is not supported yet.`);
          break;
        }
        if (hasBrand(target.schema)) {
          this.error(decl.span, "mechanics/recursive-schema", `Recursive schema ${decl.name} reaches a brand in ${target.name}; recursion through brands and classes is not supported yet.`);
          break;
        }
        for (const next of schemaReferences(target.schema)) if (!visited.has(next)) queue.push(next);
      }
    }
  }

  private error(span: JsonValue | undefined, code: string, message: string): void {
    const located = toSpan(span);
    this.diagnostics.push({ code, message, severity: "error", ...(located ? { span: located } : {}) });
  }

  // -------------------------------------------------------------------------
  // HM lookup, operations, and layers
  // -------------------------------------------------------------------------

  private hmType(node: JsonRecord): MType | undefined {
    if (!this.hm) return undefined;
    const t = lookupSpanMType(this.hm, toSpan(node["span"]), this.env);
    return t && t.kind !== "unknown" ? t : undefined;
  }

  private hmEffect(node: JsonRecord): EffectType | undefined {
    const t = this.hmType(node);
    return t?.kind === "effect" ? t : undefined;
  }

  private mergeHmEffect(hmEff: EffectType | undefined, local: EffectType): EffectType {
    return hmEff ? (preserveNamedAliases(hmEff, local, this.env) as EffectType) : local;
  }

  private mergeHmValue(hmVal: MType | undefined, local: MType): MType {
    return hmVal ? preserveNamedAliases(hmVal, local, this.env) : local;
  }

  private recordContextCall(node: object, reqs: Provenance): void {
    if (!this.layerContext || reqs.size === 0) return;
    this.layerContext.contextCalls.add(node);
    for (const req of reqs.keys()) {
      const svc = requirementService(req);
      if (svc !== "Scope") this.layerContext.contextServices.add(svc);
    }
  }

  private projectOperation(payload: JsonRecord): void {
    const name = String(payload["name"]);
    const sig = this.operations.get(name);
    if (!sig) return;
    const expectedSuccess = sig.result.success.kind === "named" && sig.result.success.name === "__Infer" ? undefined : sig.result.success;
    this.partiallyHandledServices.clear();
    const eff = this.effect(payload["body"], new Map(sig.params.map((p) => [p.name, p.type])), expectedSuccess);
    if (this.partiallyHandledServices.size > 0 && ![...sig.result.requirements.keys()].some((k) => /^[a-z]/.test(k))) {
      for (const [req, span] of eff.requirements) {
        const svc = requirementService(req);
        if (this.partiallyHandledServices.has(svc) && !sig.result.requirements.has(req) && !sig.result.requirements.has(svc)) {
          this.error(span ?? payload["span"], "mechanics/unhandled-effect", `Operation ${name} requires ${req}, which is not handled or declared in its signature.`);
        }
      }
    }
  }

  private layerInfo(name: string): LayerInfo | undefined {
    const existing = this.layers.get(name);
    if (existing) return existing;
    const payload = this.layerPayloads.get(name);
    if (!payload || this.layersInProgress.has(name)) return undefined;
    this.layersInProgress.add(name);
    const info = this.computeLayer(name, payload);
    this.layersInProgress.delete(name);
    if (info) this.layers.set(name, info);
    return info;
  }

  private computeLayer(name: string, payload: JsonRecord): LayerInfo | undefined {
    const impl = payload["implementation"];
    if (!isRecord(impl)) return undefined;
    const hmLayer = this.hm?.bindings.get(name)?.layer;
    if (impl["kind"] === "Compose") {
      const type = hmLayer ? hmLayerSummaryToLayerType(hmLayer, this.defaultSourceId) : this.layerExpr(impl["layer"]);
      return type ? { type, contextServices: [] } : undefined;
    }
    if (impl["kind"] !== "Service") return undefined;

    const serviceName = String(impl["service"] ?? "");
    const serviceMethods = this.services.get(serviceName);
    const scope = new Map<string, MType>();
    let errors: Provenance = emptySet;
    let requirements: Provenance = emptySet;
    const addNonScopeReqs = (reqs: Provenance) => {
      for (const [req, span] of reqs) {
        const svc = requirementService(req);
        if (svc !== "Scope") requirements = unionSets(requirements, setOf([svc], span));
      }
    };
    for (const binding of arrayItems(impl["setup"]).filter(isRecord)) {
      const eff = this.effect(binding["value"], scope);
      errors = unionSets(errors, eff.errors);
      addNonScopeReqs(eff.requirements);
      if (typeof binding["name"] === "string" && binding["name"] !== "_") scope.set(binding["name"], eff.success);
    }

    const context: LayerContext = { contextCalls: new Set(), contextServices: new Set() };
    this.layerContext = context;
    for (const method of arrayItems(impl["methods"])) {
      if (!isRecord(method) || typeof method["name"] !== "string") continue;
      const sig = serviceMethods?.get(method["name"]);
      const methodScope = new Map(scope);
      stringItems(method["params"]).forEach((p, i) => methodScope.set(p, sig?.params[i]?.type ?? tUnknown));
      addNonScopeReqs(this.effect(method["body"], methodScope, sig?.effect.success).requirements);
    }
    this.layerContext = undefined;
    for (const call of context.contextCalls) this.info.contextCalls.add(call);

    const type = hmLayer
      ? hmLayerSummaryToLayerType(hmLayer, this.defaultSourceId)
      : { provides: serviceName ? [serviceName] : [], errors, requirements: normalizeServiceReqs(requirements) };
    return { type, contextServices: [...context.contextServices].sort() };
  }

  private layerExpr(expr: JsonValue | undefined): LayerInfo["type"] | undefined {
    if (!isRecord(expr)) return undefined;
    const kind = expr["kind"];
    if (kind === "LayerRef") return this.layerInfo(String(expr["name"]))?.type;
    if (kind === "LayerMerge" || kind === "Merge") {
      const parts = arrayItems(expr["layers"]).map((l) => this.layerExpr(l)).filter((l): l is LayerInfo["type"] => l !== undefined);
      return { provides: [...new Set(parts.flatMap((p) => p.provides))], errors: unionSets(...parts.map((p) => p.errors)), requirements: unionSets(...parts.map((p) => p.requirements)) };
    }
    if (kind === "LayerProvide" || kind === "LayerProvideMerge" || kind === "Provide" || kind === "ProvideMerge") {
      const target = this.layerExpr(expr["layer"] ?? expr["target"]);
      const deps = (expr["dependencies"] !== undefined ? arrayItems(expr["dependencies"]) : [expr["source"]])
        .map((d) => this.layerExpr(d)).filter((l): l is LayerInfo["type"] => l !== undefined);
      if (!target) return deps[0];
      const provided = new Set(deps.flatMap((d) => d.provides));
      const remaining = new Map([...target.requirements].filter(([req]) => !provided.has(requirementService(req))));
      return {
        provides: kind === "LayerProvideMerge" || kind === "ProvideMerge" ? [...new Set([...target.provides, ...provided])] : target.provides,
        errors: unionSets(target.errors, ...deps.map((d) => d.errors)),
        requirements: unionSets(remaining, ...deps.map((d) => d.requirements)),
      };
    }
    return undefined;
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
    const hmEff = this.hmEffect(node);
    switch (node["kind"]) {
      case "Succeed": { const s = this.value(node["value"], scope, expectedSuccess); return this.mergeHmEffect(hmEff, effectOf(s)); }
      case "Pure":
      case "Value": {
        const val = node["value"];
        const type = this.value(val, scope, expectedSuccess);
        if (type.kind === "effect") { if (isRecord(val)) this.recordContextCall(val, type.requirements); return type; }
        return this.mergeHmEffect(hmEff, effectOf(type));
      }
      case "Bind": return this.effect(node["value"], scope, expectedSuccess);
      case "Fail": {
        const errNode = node["error"];
        const failEff = (fallbackErrors: Provenance): EffectType =>
          hmEff ? effectOf(tNever, hmEff.errors, hmEff.requirements) : effectOf(tNever, fallbackErrors);
        if (typeof errNode === "string") return failEff(setOf([errNode], node["span"]));
        if (isRecord(errNode) && errNode["kind"] === "Error") {
          const errName = String(errNode["errorType"] ?? "");
          if (errNode["payload"] !== undefined) this.value(errNode["payload"], scope, { kind: "struct", fields: this.errorFields.get(errName) ?? [] });
          return failEff(errName ? setOf([errName], node["span"]) : emptySet);
        }
        const err = this.value(errNode, scope);
        return failEff(err.kind === "error" ? setOf([err.name], node["span"]) : emptySet);
      }
      case "ServiceCall": {
        const service = String(node["service"] ?? ""), method = String(node["method"] ?? "");
        const sig = this.services.get(service)?.get(method);
        if (sig?.value === true && node["value"] !== true) {
          this.error(node["span"], "mechanics/service-member-use", `${service}.${method} is an Effect value, not a function; write ${service}.${method} instead of (${service}.${method}).`);
        }
        arrayItems(node["args"]).forEach((arg, i) => this.value(arg, scope, sig?.params[i]?.type));
        return this.mergeHmEffect(hmEff, effectOf(sig?.effect.success ?? tUnknown, sig?.effect.errors ?? emptySet, setOf([`${service}.${method}`], node["span"])));
      }
      case "OperationCall": {
        const sig = this.operations.get(String(node["operation"] ?? ""));
        const args = arrayItems(node["args"]);
        const res = sig ? this.callArgs(sig.params.map((p) => p.type), sig.result, args, scope, hmEff) : (args.forEach((a) => this.value(a, scope)), effectOf(tUnknown));
        const concreteSig = sig && !hasTypeVar(sig.result) && !(sig.result.success.kind === "named" && sig.result.success.name === "__Infer");
        const eff = concreteSig ? sig.result : this.mergeHmEffect(hmEff, res.kind === "effect" ? res : effectOf(res));
        this.recordContextCall(node, eff.requirements);
        return eff;
      }
      case "Do":
      case "Let": {
        const inner = new Map(scope);
        let errors: Provenance = emptySet, requirements: Provenance = emptySet;
        for (const b of arrayItems(node["bindings"]).filter(isRecord)) {
          const eff = this.effect(b["value"], inner);
          errors = unionSets(errors, eff.errors); requirements = unionSets(requirements, eff.requirements);
          if (typeof b["name"] === "string" && b["name"] !== "_") inner.set(b["name"], eff.success);
        }
        if (node["body"] !== undefined) {
          const body = this.effect(node["body"], inner, expectedSuccess);
          return this.mergeHmEffect(hmEff, effectOf(body.success, unionSets(errors, body.errors), unionSets(requirements, body.requirements)));
        }
        const forms = arrayItems(node["forms"]);
        let last: EffectType = effectOf(tUnit);
        forms.forEach((form, i) => {
          last = this.effect(form, inner, i === forms.length - 1 ? expectedSuccess : undefined);
          errors = unionSets(errors, last.errors); requirements = unionSets(requirements, last.requirements);
        });
        return this.mergeHmEffect(hmEff, effectOf(last.success, errors, requirements));
      }
      case "If": {
        this.value(node["condition"], scope, tBool);
        const t = this.effect(node["then"], scope, expectedSuccess), e = this.effect(node["else"], scope, expectedSuccess);
        return this.mergeHmEffect(hmEff, effectOf(combineBranches(t.success, e.success), unionSets(t.errors, e.errors), unionSets(t.requirements, e.requirements)));
      }
      case "When":
      case "Unless": {
        this.value(node["condition"], scope, tBool);
        const body = this.effect(node["body"], scope);
        return hmEff ?? effectOf(tUnit, body.errors, body.requirements);
      }
      case "Cond": {
        let success: MType = tNever, errors: Provenance = emptySet, requirements: Provenance = emptySet;
        for (const c of arrayItems(node["clauses"]).filter(isRecord)) {
          if (!isElseCondition(c["condition"])) this.value(c["condition"], scope, tBool);
          const eff = this.effect(c["body"], scope, expectedSuccess);
          success = combineBranches(success, eff.success); errors = unionSets(errors, eff.errors); requirements = unionSets(requirements, eff.requirements);
        }
        return this.mergeHmEffect(hmEff, effectOf(success, errors, requirements));
      }
      case "Match": {
        const subject = this.value(node["value"], scope);
        const shape = this.matchShape(subject);
        this.info.matches.set(node, shape);
        let success: MType = tNever, errors: Provenance = emptySet, requirements: Provenance = emptySet;
        for (const arm of arrayItems(node["arms"]).filter(isRecord)) {
          const eff = this.effect(arm["body"], this.matchArmScope(scope, subject, shape, arm["pattern"]), expectedSuccess);
          success = combineBranches(success, eff.success); errors = unionSets(errors, eff.errors); requirements = unionSets(requirements, eff.requirements);
        }
        return this.mergeHmEffect(hmEff, effectOf(success, errors, requirements));
      }
      case "Catch":
      case "CatchTags":
      case "CatchAll": return this.effectCatch(node, scope, expectedSuccess, hmEff);
      case "Handle": return this.effectHandle(node, scope, expectedSuccess, hmEff);
      case "Combinator": return this.combinator(node, scope, expectedSuccess, hmEff);
      default: return hmEff ?? effectOf(tUnknown);
    }
  }

  private effectCatch(node: JsonRecord, scope: ValueScope, expectedSuccess: MType | undefined, hmEff: EffectType | undefined): EffectType {
    const body = this.effect(node["body"], scope, expectedSuccess);
    const remaining = new Map(body.errors);
    let success = body.success, errors: Provenance = emptySet, requirements = body.requirements;
    const handlers: readonly JsonRecord[] = node["kind"] === "CatchTags" ? arrayItems(node["handlers"]).filter(isRecord) : [node];
    for (const h of handlers) {
      const errName = node["kind"] === "CatchAll" ? undefined : typeof h["errorType"] === "string" ? h["errorType"] : undefined;
      const binding = typeof h["binding"] === "string" ? h["binding"] : undefined;
      const handlerScope = new Map(scope);
      if (errName && errName !== "_") {
        remaining.delete(errName);
        if (binding && binding !== "_") handlerScope.set(binding, { kind: "error", name: errName });
      } else {
        const errUnion = errorsUnionType(body.errors);
        remaining.clear();
        if (binding && binding !== "_") handlerScope.set(binding, errUnion);
      }
      const handled = this.effect(h["handler"], handlerScope, expectedSuccess);
      success = combineBranches(success, handled.success); errors = unionSets(errors, handled.errors); requirements = unionSets(requirements, handled.requirements);
    }
    return this.mergeHmEffect(hmEff, effectOf(success, unionSets(remaining, errors), requirements));
  }

  private effectHandle(node: JsonRecord, scope: ValueScope, expectedSuccess: MType | undefined, hmEff: EffectType | undefined): EffectType {
    const saved = this.layerContext;
    this.layerContext = undefined;
    const body = this.effect(node["body"], scope, expectedSuccess);
    this.layerContext = saved;

    const handledMethods = new Set<string>(), handledWholeServices = new Set<string>();
    let handlerErrors: Provenance = emptySet, handlerReqs: Provenance = emptySet;
    for (const svcEntry of arrayItems(node["services"]).filter(isRecord)) {
      const svcName = String(svcEntry["service"] ?? ""), declared = this.services.get(svcName);
      for (const m of arrayItems(svcEntry["methods"]).filter(isRecord)) {
        const mName = String(m["method"] ?? "");
        handledMethods.add(`${svcName}.${mName}`);
        const sig = declared?.get(mName);
        const mScope = new Map(scope);
        stringItems(m["params"]).forEach((p, i) => mScope.set(p, sig?.params[i]?.type ?? tUnknown));
        const mEff = this.effect(m["body"], mScope, sig?.effect.success);
        handlerErrors = unionSets(handlerErrors, mEff.errors); handlerReqs = unionSets(handlerReqs, mEff.requirements);
      }
      if (declared && [...declared.keys()].every((m) => handledMethods.has(`${svcName}.${m}`))) handledWholeServices.add(svcName);
      else if (svcName) this.partiallyHandledServices.add(svcName);
    }

    const remainingReqs = new Map([...body.requirements].filter(([r]) => !handledMethods.has(r) && !handledWholeServices.has(requirementService(r))));
    const remainingErrors = new Map(unionSets(body.errors, handlerErrors));
    let success = body.success, errHandlerErrors: Provenance = emptySet;
    for (const errEntry of arrayItems(node["errors"]).filter(isRecord)) {
      const errName = typeof errEntry["errorType"] === "string" ? errEntry["errorType"] : undefined;
      const binding = typeof errEntry["binding"] === "string" ? errEntry["binding"] : undefined;
      const hScope = new Map(scope);
      if (errName && errName !== "_") { remainingErrors.delete(errName); if (binding && binding !== "_") hScope.set(binding, { kind: "error", name: errName }); }
      else { remainingErrors.clear(); if (binding && binding !== "_") hScope.set(binding, tUnknown); }
      const handled = this.effect(errEntry["handler"], hScope, expectedSuccess);
      success = combineBranches(success, handled.success); errHandlerErrors = unionSets(errHandlerErrors, handled.errors); handlerReqs = unionSets(handlerReqs, handled.requirements);
    }

    const combinedReqs = unionSets(remainingReqs, handlerReqs);
    const localEff = effectOf(success, unionSets(remainingErrors, errHandlerErrors), combinedReqs);
    const result = hmEff && this.partiallyHandledServices.size === 0
      ? this.mergeHmEffect(hmEff, localEff)
      : effectOf(
          hmEff ? preserveNamedAliases(hmEff.success, success, this.env) : success,
          hmEff?.errors ?? unionSets(remainingErrors, errHandlerErrors),
          combinedReqs,
        );
    this.recordContextCall(node, result.requirements);
    return result;
  }

  private combinator(node: JsonRecord, scope: ValueScope, expectedSuccess: MType | undefined, hmEff: EffectType | undefined): EffectType {
    const name = String(node["name"] ?? ""), args = arrayItems(node["args"]);
    const optionEntries = arrayItems(node["options"]).filter(isRecord);
    const option = (key: string) => optionEntries.find((e) => e["key"] === key)?.["value"];
    const effectCb = (cb: JsonValue | undefined, paramType: MType, expectedRes?: MType): EffectType => {
      if (isRecord(cb) && cb["kind"] === "Lambda") {
        const inner = new Map(scope);
        const p = stringItems(cb["params"])[0];
        if (p && p !== "_") inner.set(p, paramType);
        return this.effect(cb["body"], inner, expectedRes);
      }
      const t = this.value(cb, scope, { kind: "function", params: [paramType], result: effectOf(expectedRes ?? tUnknown) });
      return t.kind === "function" && t.result.kind === "effect" ? t.result : effectOf(tUnknown);
    };

    switch (name) {
      case "scoped": {
        const inner = this.effect(args[0], scope, expectedSuccess);
        const reqs = new Map(inner.requirements); reqs.delete("Scope");
        return this.mergeHmEffect(hmEff, effectOf(inner.success, inner.errors, reqs));
      }
      case "acquire-release": {
        const acq = this.effect(args[0], scope, expectedSuccess), rel = effectCb(args[1], acq.success, tUnit);
        return this.mergeHmEffect(hmEff, effectOf(acq.success, acq.errors, unionSets(acq.requirements, rel.requirements, setOf(["Scope"], node["span"]))));
      }
      case "ensuring": {
        const body = this.effect(args[0], scope, expectedSuccess), fin = this.effect(args[1], scope, tUnit);
        return this.mergeHmEffect(hmEff, effectOf(body.success, body.errors, unionSets(body.requirements, fin.requirements)));
      }
      case "add-finalizer": {
        const fin = this.effect(args[0], scope, tUnit);
        return hmEff ?? effectOf(tUnit, emptySet, unionSets(fin.requirements, setOf(["Scope"], node["span"])));
      }
      case "all": {
        const target = args[0];
        if (option("concurrency") !== undefined) this.value(option("concurrency"), scope);
        let errors: Provenance = emptySet, requirements: Provenance = emptySet;
        if (isRecord(target) && (target["kind"] === "EffectRecord" || target["kind"] === "Record")) {
          const fields: MField[] = [];
          for (const e of arrayItems(target["entries"]).filter(isRecord)) {
            const key = typeof e["key"] === "string" ? e["key"] : recordKey(e["key"]);
            const eff = this.effect(e["value"], scope);
            errors = unionSets(errors, eff.errors); requirements = unionSets(requirements, eff.requirements);
            if (key !== undefined) fields.push({ name: key, type: eff.success, optional: false });
          }
          return this.mergeHmEffect(hmEff, effectOf({ kind: "struct", fields }, errors, requirements));
        }
        if (isRecord(target) && (target["kind"] === "EffectVector" || target["kind"] === "Vector")) {
          const expTuple = expectedSuccess ? resolve(expectedSuccess, this.env) : undefined;
          const items = arrayItems(target["items"]).map((item, i) => {
            const eff = this.effect(item, scope, expTuple?.kind === "tuple" ? expTuple.items[i] : undefined);
            errors = unionSets(errors, eff.errors); requirements = unionSets(requirements, eff.requirements);
            return eff.success;
          });
          return this.mergeHmEffect(hmEff, effectOf({ kind: "tuple", items }, errors, requirements));
        }
        return hmEff ?? effectOf(tUnknown);
      }
      case "for-each": {
        if (option("concurrency") !== undefined) this.value(option("concurrency"), scope);
        const list = resolve(this.value(args[0], scope), this.env);
        const exp = expectedSuccess ? resolve(expectedSuccess, this.env) : undefined;
        const cb = effectCb(args[1], list.kind === "array" ? list.item : tUnknown, exp?.kind === "array" ? exp.item : undefined);
        return this.mergeHmEffect(hmEff, effectOf({ kind: "array", item: cb.success }, cb.errors, cb.requirements));
      }
      case "race": {
        const l = this.effect(args[0], scope, expectedSuccess), r = this.effect(args[1], scope, expectedSuccess);
        return this.mergeHmEffect(hmEff, effectOf(combineBranches(l.success, r.success), unionSets(l.errors, r.errors), unionSets(l.requirements, r.requirements)));
      }
      case "fork": { const i = this.effect(args[0], scope); return this.mergeHmEffect(hmEff, effectOf({ kind: "fiber", success: i.success, errors: i.errors }, emptySet, i.requirements)); }
      case "join": { const f = resolve(this.value(args[0], scope), this.env); return this.mergeHmEffect(hmEff, f.kind === "fiber" ? effectOf(f.success, f.errors) : effectOf(tUnknown)); }
      case "interrupt":
      case "sleep":
      case "log": args.forEach((a) => this.value(a, scope)); return hmEff ?? effectOf(tUnit);
      case "timeout": {
        const i = this.effect(args[0], scope, expectedSuccess); this.value(args[1], scope);
        return this.mergeHmEffect(hmEff, effectOf(i.success, unionSets(i.errors, setOf(["TimeoutError"], node["span"])), i.requirements));
      }
      case "retry":
      case "repeat": {
        const i = this.effect(args[0], scope, expectedSuccess);
        optionEntries.forEach((e) => this.value(e["value"], scope));
        return this.mergeHmEffect(hmEff, i);
      }
      case "map-error": {
        const i = this.effect(args[0], scope, expectedSuccess);
        const cb = this.value(args[1], scope, { kind: "function", params: [errorsUnionType(i.errors)], result: tUnknown });
        return this.mergeHmEffect(hmEff, effectOf(i.success, cb.kind === "function" && cb.result.kind === "error" ? setOf([cb.result.name], node["span"]) : emptySet, i.requirements));
      }
      case "or-else-succeed": {
        const i = this.effect(args[0], scope, expectedSuccess);
        const fb = this.value(args[1], scope, expectedSuccess ?? i.success);
        return this.mergeHmEffect(hmEff, effectOf(expectedSuccess ?? combineBranches(i.success, fb), emptySet, i.requirements));
      }
      case "or-die": { const i = this.effect(args[0], scope, expectedSuccess); return this.mergeHmEffect(hmEff, effectOf(i.success, emptySet, i.requirements)); }
      case "option": { const i = this.effect(args[0], scope); return this.mergeHmEffect(hmEff, effectOf({ kind: "option", item: i.success }, emptySet, i.requirements)); }
      case "result": { const i = this.effect(args[0], scope); return this.mergeHmEffect(hmEff, effectOf({ kind: "result", success: i.success, failure: i.errors.size === 0 ? tNever : errorsUnionType(i.errors) }, emptySet, i.requirements)); }
      case "provide": {
        const saved = this.layerContext; this.layerContext = undefined;
        const inner = this.effect(args[0], scope, expectedSuccess);
        this.layerContext = saved;
        const lv = this.value(args[1], scope), layer = lv.kind === "layer" ? lv.layer : undefined;
        const provided = new Set(layer?.provides ?? []);
        const remaining = new Map([...inner.requirements].filter(([r]) => !provided.has(requirementService(r))));
        const result = this.mergeHmEffect(hmEff, effectOf(inner.success, unionSets(inner.errors, layer?.errors ?? emptySet), unionSets(remaining, layer?.requirements ?? emptySet)));
        this.recordContextCall(node, result.requirements);
        return result;
      }
      case "ref-make": {
        const exp = expectedSuccess ? resolve(expectedSuccess, this.env) : undefined;
        const expectedItem = exp?.kind === "ref" ? exp.item : undefined;
        const init = this.value(args[0], scope, expectedItem);
        const item = expectedItem ?? (init.kind !== "unknown" ? widenLiteral(init) : undefined);
        return item ? effectOf({ kind: "ref", item }) : (hmEff ?? effectOf({ kind: "ref", item: tUnknown }));
      }
      case "ref-get": { const r = resolve(this.value(args[0], scope), this.env); return this.mergeHmEffect(hmEff, effectOf(r.kind === "ref" ? r.item : tUnknown)); }
      case "ref-set": { const r = resolve(this.value(args[0], scope), this.env); this.value(args[1], scope, r.kind === "ref" ? r.item : undefined); return hmEff ?? effectOf(tUnit); }
      case "ref-update": { const r = resolve(this.value(args[0], scope), this.env); const it = r.kind === "ref" ? r.item : tUnknown; this.value(args[1], scope, { kind: "function", params: [it], result: it }); return hmEff ?? effectOf(tUnit); }
      case "config": {
        const t = isRecord(args[0]) ? typeFromJson(args[0]["type"], this.env) : tString;
        this.value(args[1], scope, tString);
        const def = option("default"); if (def !== undefined) this.value(def, scope, t);
        return effectOf(t, hmEff?.errors ?? (def !== undefined ? emptySet : setOf(["ConfigError"], node["span"])));
      }
      case "decode": {
        const t = isRecord(args[0]) ? typeFromJson(args[0]["type"], this.env) : tUnknown;
        this.value(args[1], scope);
        return effectOf(t, hmEff?.errors ?? setOf(["SchemaError"], node["span"]));
      }
      default: return hmEff ?? effectOf(tUnknown);
    }
  }

  // -------------------------------------------------------------------------
  // Values & Applications
  // -------------------------------------------------------------------------

  private value(node: JsonValue | undefined, scope: ValueScope, expected?: MType): MType {
    if (!isRecord(node)) return tUnknown;
    // Unit uses undefined in Effect. Preserve an explicit JSON null when
    // checking nil against a nullable field, including the payload of Some.
    if (expected && isNilLiteral(node)) {
      const target = resolve(expected, this.env);
      const members = target.kind === "union" ? target.members : [target];
      if (members.some(m => m.kind === "prim" && (m.name === "Null" || m.name === "Json"))) {
        const type = prim("Null");
        this.info.valueTypes.set(node, type);
        return type;
      }
    }
    const type = this.valueInner(node, scope, expected);
    this.info.valueTypes.set(node, type);
    return type;
  }

  private valueInner(node: JsonRecord, scope: ValueScope, expected?: MType): MType {
    switch (node["kind"]) {
      case "Literal": {
        const val = node["value"];
        if (val === null) return tUnit;
        const lit: MType = { kind: "literal", value: val as string | number | boolean, ...(typeof val === "number" ? { numericKind: Number.isInteger(val) ? "int" : "float" } : {}) };
        if (expected && containsLiterals(expected, this.env)) { this.info.literalTargets.set(node, expected); return lit; }
        return widenLiteral(lit);
      }
      case "Expr": {
        const kw = keywordName(node);
        if (kw !== undefined) { if (expected && containsLiterals(expected, this.env)) this.info.literalTargets.set(node, expected); return { kind: "literal", value: kw }; }
        return isRecord(node["source"]) && node["source"]["kind"] === "Nil" ? tUnit : (this.hmType(node) ?? tUnknown);
      }
      case "Var": return this.resolveVar(node, String(node["name"] ?? ""), scope, expected);
      case "Record": return this.recordLiteral(node, scope, expected);
      case "Vector": return this.vectorLiteral(node, scope, expected);
      case "List": return this.application(node, scope, expected);
      default: return this.hmType(node) ?? tUnknown;
    }
  }

  private resolveVar(node: JsonRecord, name: string, scope: ValueScope, expected?: MType): MType {
    const local = scope.get(name);
    if (local) return local;
    if (name === "nil") return tUnit;
    if (name === "true" || name === "false") {
      if (expected && containsLiterals(expected, this.env)) { this.info.literalTargets.set(node, expected); return { kind: "literal", value: name === "true" }; }
      return tBool;
    }
    if (name === "none") {
      const resolved = expected ? resolve(expected, this.env) : undefined;
      return resolved?.kind === "option" ? resolved : (this.hmType(node) ?? { kind: "option", item: tNever });
    }
    const tagged = this.findTaggedConstructor(name);
    if (tagged) {
      this.info.calls.set(node, { kind: "tagged-constructor", owner: tagged.owner, name: tagged.name, nullary: tagged.nullary });
      return tagged.nullary ? { kind: "named", name: tagged.owner } : { kind: "function", params: [tagged.payload], result: { kind: "named", name: tagged.owner } };
    }
    const constant = this.constants.get(name); if (constant) return constant;
    const layer = this.layerInfo(name); if (layer) return { kind: "layer", layer: layer.type };
    const fn = this.functions.get(name); if (fn) return { kind: "function", params: fn.params.map((p) => p.type), result: fn.result };
    const op = this.operations.get(name); if (op) return op.params.length === 0 ? op.result : { kind: "function", params: op.params.map((p) => p.type), result: op.result };

    const dot = name.indexOf(".");
    if (dot > 0) {
      const svc = name.slice(0, dot), method = name.slice(dot + 1), sig = this.services.get(svc)?.get(method);
      if (sig) {
        this.info.calls.set(node, { kind: "service", service: svc, method });
        const eff = effectOf(sig.effect.success, sig.effect.errors, setOf([name], node["span"]));
        return sig.value ? eff : { kind: "function", params: sig.params.map((p) => p.type), result: eff };
      }
    }
    const arithOp = builtinArithmeticOperators.get(name);
    if (arithOp) {
      this.info.calls.set(node, { kind: "arithmetic", operator: arithOp });
      const fnType = this.hmType(node) ?? expected;
      return fnType?.kind === "function" ? fnType : { kind: "function", params: [tNumber, tNumber], result: tNumber };
    }
    const overloads = builtinEmissions.get(name);
    if (overloads) {
      const targetFn = expected?.kind === "function" ? expected : this.hmType(node);
      const arityMatches = targetFn?.kind === "function" ? overloads.filter((o) => o.params.length === targetFn.params.length) : overloads;
      const candidates = arityMatches.length > 0 ? arityMatches : overloads;
      let base = targetFn?.kind === "function" && isIntType(targetFn.result)
        ? (candidates.find((o) => isIntType(o.result)) ?? candidates[0]!)
        : (candidates.find((o) => !isIntType(o.result)) ?? candidates[0]!);
      if (name === "includes?" && targetFn?.kind === "function" && resolve(targetFn.params[0] ?? tUnknown, this.env).kind === "array") {
        base = candidates.find(o => o.params[0]?.kind === "array") ?? base;
      }
      const resolved: BuiltinEmission = targetFn?.kind === "function" && targetFn.params.length === base.params.length
        ? { ...base, params: targetFn.params, result: targetFn.result }
        : base;
      this.info.calls.set(node, { kind: "builtin", name, overload: resolved });
      return { kind: "function", params: resolved.params, result: resolved.result };
    }
    return this.hmType(node) ?? tUnknown;
  }

  // An optional field accepts both bare payloads and Option-producing
  // expressions. A match or conditional can wrap its record inside Some
  // several levels down, so propagate the payload context through its arms.
  private fieldContext(field: MField | undefined, value: JsonValue | undefined): MType | undefined {
    if (!field?.optional) return field?.type;
    const actual = isRecord(value) && value["kind"] === "List" ? this.hmType(value) : undefined;
    if (isSomeOrNoneNode(value) || (actual && resolve(actual, this.env).kind === "option" &&
        resolve(field.type, this.env).kind !== "option")) {
      return { kind: "option", item: field.type };
    }
    return field.type;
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
      const expectedField = targetStruct?.kind === "struct"
        ? targetStruct.fields.find((f) => f.name === key)
        : resolvedExpected?.kind === "map" ? { name: key ?? "", type: resolvedExpected.value, optional: false } : undefined;
      const valNode = entry["value"];
      const fieldExpected = this.fieldContext(expectedField, valNode);
      const valType = this.value(valNode, scope, fieldExpected);
      if (key !== undefined) fields.push({ name: key, type: valType, optional: false });
    }
    if (expected?.kind === "named") return expected;
    if (resolvedExpected?.kind === "map") return resolvedExpected;
    return this.hmType(node) ?? { kind: "struct", fields };
  }

  private vectorLiteral(node: JsonRecord, scope: ValueScope, expected?: MType): MType {
    const items = arrayItems(node["items"]), resolved = expected ? resolve(expected, this.env) : undefined;
    if (expected && containsLiterals(expected, this.env)) this.info.literalTargets.set(node, expected);
    if (resolved?.kind === "tuple") return { kind: "tuple", items: items.map((item, i) => this.value(item, scope, resolved.items[i])) };
    const expectedItem = resolved?.kind === "array" ? resolved.item : undefined;
    let itemType: MType = tNever;
    for (const item of items) itemType = combineBranches(itemType, this.value(item, scope, expectedItem));
    const fallback: MType = { kind: "array", item: expectedItem ?? (itemType.kind === "never" ? tNever : widenLiteral(itemType)) };
    return expectedItem ? fallback : (this.hmType(node) ?? fallback);
  }

  private application(node: JsonRecord, scope: ValueScope, expected?: MType): MType {
    const items = arrayItems(node["items"]), headNode = items[0], args = items.slice(1);
    const name = isRecord(headNode) && headNode["kind"] === "Var"
      ? String(headNode["name"])
      : isRecord(headNode) && headNode["kind"] === "Expr" && isRecord(headNode["source"]) && headNode["source"]["kind"] === "Symbol" && typeof headNode["source"]["name"] === "string"
        ? headNode["source"]["name"] : undefined;
    const hmRes = this.hmType(node);
    if (!name) {
      const fnType = this.value(headNode, scope);
      args.forEach((arg, i) => this.value(arg, scope, fnType.kind === "function" ? fnType.params[i] : undefined));
      return hmRes ?? (fnType.kind === "function" ? fnType.result : tUnknown);
    }
    const resolveAs = (call: ResolvedCall) => { this.info.calls.set(node, call); };

    switch (name) {
      case "fn": {
        resolveAs({ kind: "special", name });
        const paramNodes = isRecord(args[0]) ? arrayItems(args[0]["items"]) : [];
        const fnScope = new Map(scope);
        const expectedFn = expected ? resolve(expected, this.env) : undefined;
        const fnHint = hmRes?.kind === "function"
          ? (expectedFn?.kind === "function" ? preserveNamedAliases(hmRes, expectedFn, this.env) : hmRes)
          : expectedFn;
        const expectedParams = fnHint?.kind === "function" ? fnHint.params : [];
        const paramTypes = paramNodes.map((p, i) => {
          const pType = expectedParams[i] ?? tUnknown;
          fnScope.set(isRecord(p) ? String(p["name"]) : "_", pType);
          return pType;
        });
        return { kind: "function", params: paramTypes, result: this.value(args[1], fnScope, fnHint?.kind === "function" ? fnHint.result : undefined) };
      }
      case "if": {
        resolveAs({ kind: "special", name });
        this.value(args[0], scope, tBool);
        const t = this.value(args[1], scope, expected), e = this.value(args[2], scope, expected);
        return this.mergeHmValue(hmRes, combineBranches(t, e));
      }
      case "cond": {
        resolveAs({ kind: "special", name });
        let result: MType = tNever;
        for (let i = 0; i + 1 < args.length; i += 2) {
          if (!isElseCondition(args[i])) this.value(args[i], scope, tBool);
          result = combineBranches(result, this.value(args[i + 1], scope, expected));
        }
        return this.mergeHmValue(hmRes, result);
      }
      case "let": {
        resolveAs({ kind: "special", name });
        const pairs = isRecord(args[0]) ? arrayItems(args[0]["items"]) : [], inner = new Map(scope);
        for (let i = 0; i + 1 < pairs.length; i += 2) {
          const val = this.value(pairs[i + 1], inner), b = pairs[i];
          if (isRecord(b) && b["kind"] === "Var" && typeof b["name"] === "string") inner.set(b["name"], val);
        }
        return this.value(args[1], inner, expected);
      }
      case "and":
      case "or": resolveAs({ kind: "special", name }); args.forEach((a) => this.value(a, scope, tBool)); return tBool;
      case "str": resolveAs({ kind: "special", name }); args.forEach((a) => this.value(a, scope)); return tString;
      case "__dictionary": {
        resolveAs({ kind: "special", name });
        const value = this.value(args[0], scope, hmRes ?? expected);
        return hmRes ?? expected ?? value;
      }
      case "__float":
        // Kernel expansion inserts this coercion in mixed numeric branches.
        // HM checks its operand. Both numeric types use JS numbers at runtime.
        resolveAs({ kind: "special", name });
        this.value(args[0], scope);
        return tNumber;
      case ":": {
        resolveAs({ kind: "special", name });
        const target = typeFromValueSyntax(args[1], this.env) ?? hmRes ?? expected;
        this.value(args[0], scope, target);
        if (target && isRecord(args[1])) this.info.valueTypes.set(args[1], target);
        return target ?? tUnknown;
      }
      case "some": {
        resolveAs({ kind: "special", name });
        const resolved = expected ? resolve(expected, this.env) : undefined;
        return { kind: "option", item: this.value(args[0], scope, resolved?.kind === "option" ? resolved.item : undefined) };
      }
      case "match": {
        resolveAs({ kind: "special", name });
        const subject = this.value(args[0], scope), shape = this.matchShape(subject);
        this.info.matches.set(node, shape);
        let result: MType = tNever;
        for (let i = 1; i + 1 < args.length; i += 2) {
          result = combineBranches(result, this.value(args[i + 1], this.matchArmScope(scope, subject, shape, args[i]), expected));
        }
        return this.mergeHmValue(hmRes, result);
      }
      case "=":
      case "!=": resolveAs({ kind: "equality", operator: name }); this.value(args[0], scope); this.value(args[1], scope); return tBool;
      case "get": {
        const resolved = resolve(this.value(args[0], scope), this.env);
        if (resolved.kind === "map") { resolveAs({ kind: "get", access: "map" }); this.value(args[1], scope, resolved.key ?? tString); return { kind: "option", item: resolved.value }; }
        const key = recordKey(args[1]);
        const fields = resolved.kind === "struct" ? resolved.fields : resolved.kind === "class" ? (this.classes.get(resolved.name) ?? []) : resolved.kind === "error" ? (this.errorFields.get(resolved.name) ?? []) : [];
        const field = fields.find((f) => f.name === key);
        if (field?.optional) { resolveAs({ kind: "get", access: "optional-field" }); return { kind: "option", item: field.type }; }
        resolveAs({ kind: "get", access: "field" });
        return field?.type ?? hmRes ?? tUnknown;
      }
      case "assoc": {
        // A shadowing function keeps its own arity. Surface lowering leaves
        // those calls intact, so resolve them through the ordinary call path.
        if (scope.has(name) || this.functions.has(name) || this.constants.has(name) || this.operations.has(name)) break;
        const target = this.value(args[0], scope), resolved = resolve(target, this.env);
        if (resolved.kind === "map") { resolveAs({ kind: "assoc", access: "map" }); this.value(args[1], scope, resolved.key ?? tString); this.value(args[2], scope, resolved.value); return target; }
        const key = recordKey(args[1]);
        const fields = resolved.kind === "class" ? this.classes.get(resolved.name) ?? [] :
          resolved.kind === "struct" ? resolved.fields : [];
        const field = fields.find((f) => f.name === key);
        resolveAs({ kind: "assoc", access: resolved.kind === "class" ? "class" : "field" });
        if (field?.optional) this.info.recordTargets.set(node, { kind: "struct", fields });
        this.value(args[2], scope, this.fieldContext(field, args[2]));
        return target;
      }
    }

    if (name.startsWith("stream-")) { resolveAs({ kind: "stream", name }); return this.streamApplication(name, args, scope, expected, hmRes); }
    const local = scope.get(name);
    if (local) { resolveAs({ kind: "local", name }); args.forEach((a, i) => this.value(a, scope, local.kind === "function" ? local.params[i] : undefined)); return this.mergeHmValue(hmRes, local.kind === "function" ? local.result : tUnknown); }
    if (this.errorNames.has(name)) { resolveAs({ kind: "error", name }); if (args[0]) this.value(args[0], scope, { kind: "struct", fields: this.errorFields.get(name) ?? [] }); return { kind: "error", name }; }
    if (this.classes.has(name)) { resolveAs({ kind: "class", name }); if (args[0]) this.value(args[0], scope, { kind: "struct", fields: this.classes.get(name) ?? [] }); return { kind: "class", name }; }
    const tagged = this.findTaggedConstructor(name);
    if (tagged) { resolveAs({ kind: "tagged-constructor", owner: tagged.owner, name: tagged.name, nullary: tagged.nullary }); if (args[0]) this.value(args[0], scope, tagged.payload); return { kind: "named", name: tagged.owner }; }
    const schema = this.schemas.get(name);
    if (schema) { resolveAs({ kind: schema.kind === "brand" ? "brand" : "construct", name }); if (args[0]) this.value(args[0], scope, schema.kind === "brand" ? schema.base : { kind: "named", name }); return { kind: "named", name }; }
    const fn = this.functions.get(name);
    if (fn) { resolveAs({ kind: "function", name }); return this.callArgs(fn.params.map((p) => p.type), fn.result, args, scope, hmRes ?? expected); }
    const constVal = this.constants.get(name);
    if (constVal) { const rc = resolve(constVal, this.env); if (rc.kind === "function") { resolveAs({ kind: "function", name }); return this.callArgs(rc.params, rc.result, args, scope, hmRes ?? expected); } }
    const op = this.operations.get(name);
    if (op) {
      resolveAs({ kind: "operation", name });
      const res = this.callArgs(op.params.map((p) => p.type), op.result, args, scope, hmRes ?? expected);
      if (res.kind === "effect") this.recordContextCall(node, res.requirements);
      return res;
    }
    const dot = name.indexOf(".");
    if (dot > 0) {
      const svc = name.slice(0, dot), method = name.slice(dot + 1), sig = this.services.get(svc)?.get(method);
      if (sig) { resolveAs({ kind: "service", service: svc, method }); args.forEach((a, i) => this.value(a, scope, sig.params[i]?.type)); return this.mergeHmValue(hmRes, effectOf(sig.effect.success, sig.effect.errors, setOf([name], node["span"]))); }
    }
    if (name === "reduce" && args.length === 3 && isRecord(args[0]) && args[0]["kind"] === "Var" && builtinArithmeticOperators.has(String(args[0]["name"]))) {
      const seed = widenLiteral(this.value(args[1], scope, tNumber)), list = resolve(this.value(args[2], scope), this.env);
      const item = list.kind === "array" ? widenLiteral(list.item) : tNumber;
      const result = hmRes && !hasTypeVar(hmRes) ? hmRes : (args[0]["name"] === "/" || (seed.kind === "prim" && seed.name === "Float") ? tNumber : item);
      this.value(args[0], scope, { kind: "function", params: [result, item], result });
      resolveAs({ kind: "builtin", name, overload: builtinEmissions.get(name)![0]! });
      return result;
    }
    const arithOp = builtinArithmeticOperators.get(name);
    if (arithOp) {
      resolveAs({ kind: "arithmetic", operator: arithOp });
      let allInt = true, numericVar: MType | undefined;
      for (const arg of args) {
        const type = this.value(arg, scope, tNumber);
        if (type.kind === "var" && type.numeric) numericVar = type;
        else if (!isIntType(type)) allInt = false;
      }
      return hmRes ?? (name !== "/" && numericVar && allInt ? numericVar : name === "/" ? tNumber : allInt ? tInt : tNumber);
    }
    const overloads = builtinEmissions.get(name);
    if (overloads) return this.projectBuiltinCall(node, name, overloads, args, scope, expected, hmRes);
    if (name === "__unusedServiceMethod") {
      this.error(node["span"], "mechanics/unsupported", "Internal service placeholders cannot be called directly.");
    }
    if (name === "contains?") {
      this.error(node["span"], "mechanics/unsupported", "contains? has no Effect translation. Use includes? for a string or list, or has-key? for a map.");
    }
    if (isEffectFormName(name) && !expected) {
      this.error(node["span"], "mechanics/effect-in-value", `${name} builds an effect, so it belongs in an effect body (an operation, a layer method, or an effect (fn ...) argument). In a value, call an operation instead.`);
    }
    args.forEach((arg) => this.value(arg, scope));
    return hmRes ?? tUnknown;
  }

  private streamApplication(name: string, args: readonly JsonValue[], scope: ValueScope, expected: MType | undefined, hmRes: MType | undefined): MType {
    if (name === "stream-of") { const l = resolve(this.value(args[0], scope), this.env); return this.mergeHmValue(hmRes, { kind: "stream", item: l.kind === "array" ? l.item : tUnknown, errors: emptySet, requirements: emptySet }); }
    if (name === "stream-range") { this.value(args[0], scope, tInt); this.value(args[1], scope, tInt); return hmRes ?? { kind: "stream", item: tInt, errors: emptySet, requirements: emptySet }; }
    const st = resolve(this.value(args[0], scope), this.env);
    const item = st.kind === "stream" ? st.item : tUnknown, errs = st.kind === "stream" ? st.errors : emptySet, reqs = st.kind === "stream" ? st.requirements : emptySet;
    switch (name) {
      case "stream-map": { const cb = this.value(args[1], scope, { kind: "function", params: [item], result: tUnknown }); return this.mergeHmValue(hmRes, { kind: "stream", item: cb.kind === "function" ? cb.result : tUnknown, errors: errs, requirements: reqs }); }
      case "stream-filter": this.value(args[1], scope, { kind: "function", params: [item], result: tBool }); return this.mergeHmValue(hmRes, st);
      case "stream-take": this.value(args[1], scope, tInt); return this.mergeHmValue(hmRes, st);
      case "stream-map-effect": {
        const cb = this.value(args[1], scope, { kind: "function", params: [item], result: effectOf(tUnknown) });
        if (args[2] !== undefined) this.value(args[2], scope, tInt);
        const eff = cb.kind === "function" && cb.result.kind === "effect" ? cb.result : effectOf(tUnknown);
        return this.mergeHmValue(hmRes, { kind: "stream", item: eff.success, errors: unionSets(errs, eff.errors), requirements: unionSets(reqs, eff.requirements) });
      }
      case "stream-run-collect": return this.mergeHmValue(hmRes, effectOf({ kind: "array", item }, errs, reqs));
      case "stream-run-fold": {
        const expAcc = expected?.kind === "effect" ? expected.success : hmRes?.kind === "effect" ? hmRes.success : undefined;
        const init = this.value(args[1], scope, expAcc);
        const acc = expAcc ?? widenLiteral(init);
        const cb = this.value(args[2], scope, { kind: "function", params: [acc, item], result: acc });
        return this.mergeHmValue(hmRes, effectOf(expAcc ?? (cb.kind === "function" ? cb.result : acc), errs, reqs));
      }
      case "stream-run-for-each": {
        const cb = this.value(args[1], scope, { kind: "function", params: [item], result: effectOf(tUnit) });
        const eff = cb.kind === "function" && cb.result.kind === "effect" ? cb.result : effectOf(tUnit);
        return hmRes ?? effectOf(tUnit, unionSets(errs, eff.errors), unionSets(reqs, eff.requirements));
      }
      default: return hmRes ?? tUnknown;
    }
  }

  private callArgs(params: readonly MType[], result: MType, args: readonly JsonValue[], scope: ValueScope, hmOrExpected?: MType): MType {
    const deferred: number[] = [];
    args.forEach((arg, i) => { if (isFnNode(arg)) deferred.push(i); else this.value(arg, scope, params[i]); });
    for (const i of deferred) {
      const hmArg = isRecord(args[i]) ? this.hmType(args[i] as JsonRecord) : undefined;
      this.value(args[i], scope, hmArg ? preserveNamedAliases(hmArg, params[i], this.env) : params[i]);
    }
    // A contextual field type can also erase a callable's Option wrapper.
    // Preserve the concrete return shape so optional-key writes unwrap once.
    if (result.kind === "option" && !hasTypeVar(result) && hmOrExpected &&
      resolve(hmOrExpected, this.env).kind !== "option") return result;
    // Optional field checking may wrap a plain call's inferred result in
    // Option. Only a callable that actually returns Option needs unwrapping.
    if (hmOrExpected?.kind === "option" && result.kind !== "unknown" && !hasTypeVar(result)
      && resolve(result, this.env).kind !== "option") return result;
    return hmOrExpected && hmOrExpected.kind !== "unknown" && !hasTypeVar(hmOrExpected)
      ? preserveNamedAliases(hmOrExpected, result, this.env)
      : result;
  }

  private projectBuiltinCall(
    node: JsonRecord, name: string, overloads: readonly BuiltinEmission[], args: readonly JsonValue[],
    scope: ValueScope, expected: MType | undefined, hmRes: MType | undefined,
  ): MType {
    const argTypes: (MType | undefined)[] = args.map((arg) => (isContextualArg(arg) ? undefined : this.value(arg, scope, name === "concat" ? expected : undefined)));
    const a0 = argTypes[0] ? resolve(argTypes[0], this.env) : undefined;
    const a1 = argTypes[1] ? resolve(argTypes[1], this.env) : undefined;
    const a2 = argTypes[2] ? resolve(argTypes[2], this.env) : undefined;
    let chosen = overloads.find((o) => o.params.length === args.length) ?? overloads[0]!;
    if (name === "abs" || name === "sum") {
      const intRes = hmRes ? isIntType(hmRes) : (name === "abs" ? a0 !== undefined && isIntType(a0) : a0?.kind === "array" && isIntType(a0.item));
      chosen = overloads.find((o) => isIntType(o.result) === intRes) ?? chosen;
    }
    const localExpectedForArg = (i: number): MType | undefined => {
      if (name === "concat" && expected) return expected;
      if (name === "get-or-else" && i === 1) return a0?.kind === "option" ? a0.item : expected;
      if ((name === "map" || name === "filter" || name === "find" || name === "any?" || name === "every?") && i === 0) {
        const expArr = expected ? resolve(expected, this.env) : undefined;
        return { kind: "function", params: [a1?.kind === "array" ? a1.item : tUnknown], result: name === "map" ? (expArr?.kind === "array" ? expArr.item : tUnknown) : tBool };
      }
      if (name === "reduce" && i === 0) {
        const acc = expected ?? (a1 ? widenLiteral(a1) : tUnknown);
        return { kind: "function", params: [acc, a2?.kind === "array" ? a2.item : tUnknown], result: acc };
      }
      if ((name === "conj" || name === "includes?") && i === 1 && a0?.kind === "array") return a0.item;
      return chosen.params[i];
    };
    const expectedForArg = (i: number): MType | undefined => {
      const local = localExpectedForArg(i);
      // The inferred literal has required Option fields. The collection's item
      // schema tells us which of these are optional keys at runtime.
      if (name === "conj" && i === 1 && a0?.kind === "array" && isRecord(args[i]) && args[i]["kind"] === "Record") {
        const target = resolve(a0.item, this.env);
        if (target.kind === "struct" && target.fields.some(field => field.optional)) return a0.item;
      }
      const hmArg = isRecord(args[i]) ? this.hmType(args[i] as JsonRecord) : undefined;
      return hmArg ? preserveNamedAliases(hmArg, local, this.env) : local;
    };
    const contextual = chosen.contextualArgs ?? [];
    for (let i = 0; i < args.length; i++) if (isContextualArg(args[i]) || contextual.includes(i)) argTypes[i] = this.value(args[i], scope, expectedForArg(i));

    if (name === "includes?" && resolve(argTypes[0] ?? tUnknown, this.env).kind === "array") {
      chosen = overloads.find(o => o.params[0]?.kind === "array") ?? chosen;
    }
    const fallbackResult = (): MType => {
      if (chosen.result.kind !== "var" && !hasTypeVar(chosen.result)) return chosen.result;
      if (name === "map") return { kind: "array", item: argTypes[0]?.kind === "function" ? argTypes[0].result : tUnknown };
      if (name === "filter" || name === "reverse" || name === "rest" || name === "distinct" || name === "concat" || name === "conj") return (name === "filter" ? argTypes[1] : argTypes[0]) ?? expected ?? tUnknown;
      if (name === "find" || name === "first" || name === "nth") { const l = resolve((name === "find" ? argTypes[1] : argTypes[0]) ?? tUnknown, this.env); return { kind: "option", item: l.kind === "array" ? l.item : tUnknown }; }
      if (name === "reduce") return expected ?? (argTypes[1] ? widenLiteral(argTypes[1]) : tUnknown);
      if (name === "get-or-else") { const o = argTypes[0] ? resolve(argTypes[0], this.env) : undefined; return o?.kind === "option" ? o.item : (argTypes[1] ?? expected ?? tUnknown); }
      if (name === "vals") { const m = argTypes[0] ? resolve(argTypes[0], this.env) : undefined; return { kind: "array", item: m?.kind === "map" ? m.value : tUnknown }; }
      if (name === "dissoc") return argTypes[0] ?? tUnknown;
      return expected ?? chosen.result;
    };
    const fallback = fallbackResult();
    // A contextual optional key may lift the inferred type. The builtin's
    // declared outer shape determines whether its emitted value needs unwrapping.
    // Polymorphic returns (e.g. reduce) can themselves be Options.
    const actual = hmRes?.kind === "option" &&
      (chosen.result.kind === "array" || chosen.result.kind === "prim") &&
      hmRes.item.kind === chosen.result.kind && fallback.kind === chosen.result.kind
      ? hmRes.item : hmRes;
    const resultType = this.mergeHmValue(actual, fallback);
    this.info.calls.set(node, { kind: "builtin", name, overload: { ...chosen, result: resultType } });
    return resultType;
  }

  // -------------------------------------------------------------------------
  // Structural lookups
  // -------------------------------------------------------------------------

  private selectRecordTarget(entries: readonly JsonRecord[], resolvedExpected: MType | undefined): MType | undefined {
    if (!resolvedExpected) return undefined;
    if (resolvedExpected.kind === "struct") return resolvedExpected;
    if (resolvedExpected.kind === "union") {
      for (const member of resolvedExpected.members) {
        const m = resolve(member, this.env);
        if (m.kind === "struct" && m.fields.every((f) => {
          if (f.type.kind !== "literal") return true;
          const ev = entries.find((e) => recordKey(e["key"]) === f.name)?.["value"];
          return (isRecord(ev) && ev["kind"] === "Literal" ? ev["value"] : keywordName(ev)) === f.type.value;
        })) return m;
      }
    }
    return undefined;
  }

  private findTaggedConstructor(name: string) {
    const dot = name.indexOf(".");
    if (dot <= 0) return undefined;
    const owner = name.slice(0, dot), variant = name.slice(dot + 1), schema = this.schemas.get(owner);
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
        return { owner, name: variant, nullary: payloadFields.length === 0, payload: { kind: "struct" as const, fields: payloadFields } };
      }
    }
    return undefined;
  }

  private matchShape(subject: MType): MatchShape {
    const r = resolve(subject, this.env);
    if (r.kind === "option") return { kind: "option" };
    if (r.kind === "result") return { kind: "result" };
    if (r.kind === "error") return { kind: "tagged", discriminator: "_tag" };
    if (r.kind === "struct") { const disc = taggedDiscriminator([r], this.env); if (disc) return { kind: "tagged", discriminator: disc }; }
    if (r.kind === "union") {
      if (r.members.length > 0 && r.members.every((m) => resolve(m, this.env).kind === "error")) return { kind: "tagged", discriminator: "_tag" };
      const disc = taggedDiscriminator(r.members, this.env);
      if (disc) return { kind: "tagged", discriminator: disc };
    }
    return { kind: "literal" };
  }

  private matchArmScope(scope: ValueScope, subject: MType, shape: MatchShape, raw: JsonValue | undefined): ValueScope {
    const pattern = parsePattern(raw, shape.kind);
    if (!pattern) {
      this.error(isRecord(raw) ? raw["span"] : undefined, "mechanics/unsupported-pattern",
        "Unsupported Effect match pattern. Bind a single name and use a second match for nested constructors.");
      return scope;
    }
    if (!pattern.binding || pattern.binding === "_") return scope;
    const r = resolve(subject, this.env), inner = new Map(scope);
    if (shape.kind === "option" && r.kind === "option" && pattern.tag === "some") inner.set(pattern.binding, r.item);
    else if (shape.kind === "result" && r.kind === "result") inner.set(pattern.binding, pattern.tag === "success" ? r.success : r.failure);
    else if (shape.kind === "tagged" && r.kind === "union") {
      const matched = r.members.find((m) => {
        const rm = resolve(m, this.env);
        return rm.kind === "struct" && rm.fields.some((f) => f.name === shape.discriminator && f.type.kind === "literal" && String(f.type.value) === pattern.tag);
      });
      inner.set(pattern.binding, matched ?? subject);
    } else inner.set(pattern.binding, subject);
    return inner;
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function normalizeServiceReqs(requirements: Provenance): Provenance {
  const out = new Map<string, JsonValue | undefined>();
  for (const [req, span] of requirements) { const svc = requirementService(req); if (svc !== "Scope" && !out.has(svc)) out.set(svc, span); }
  return out;
}

function errorsUnionType(errors: Provenance): MType {
  if (errors.size === 1) return { kind: "error", name: [...errors.keys()][0]! };
  if (errors.size > 1) return { kind: "union", members: [...errors.keys()].map((n) => ({ kind: "error" as const, name: n })) };
  return tUnknown;
}

function combineBranches(a: MType, b: MType): MType {
  if (a.kind === "never" || a.kind === "var") return b;
  if (b.kind === "never" || b.kind === "var") return a;
  if (a.kind === "unknown" || b.kind === "unknown") return tUnknown;
  if (a.kind === "named") {
    return b.kind === "named" && a.name === b.name ? a : b.kind === "named" ? tUnknown : b;
  }
  const wa = widenLiteral(a), wb = widenLiteral(b);
  if (wa.kind === "prim" && wb.kind === "prim") {
    if (wa.name === wb.name) return wa;
    if ((wa.name === "Int" && wb.name === "Float") || (wa.name === "Float" && wb.name === "Int")) return tNumber;
  }
  return a;
}

function isIntType(type: MType): boolean { const w = widenLiteral(type); return w.kind === "prim" && w.name === "Int"; }

function hasTypeVar(type: MType): boolean {
  switch (type.kind) {
    case "var": return true;
    case "array": case "option": case "ref": return hasTypeVar(type.item);
    case "map": return hasTypeVar(type.value) || (type.key ? hasTypeVar(type.key) : false);
    case "result": return hasTypeVar(type.success) || hasTypeVar(type.failure);
    case "tuple": return type.items.some(hasTypeVar);
    case "function": return type.params.some(hasTypeVar) || hasTypeVar(type.result);
    case "effect": return hasTypeVar(type.success);
    default: return false;
  }
}

function taggedDiscriminator(members: readonly MType[], env: TypeEnvironment): string | undefined {
  const structs = members.map((m) => resolve(m, env));
  if (structs.length === 0 || !structs.every((s) => s.kind === "struct")) return undefined;
  for (const field of (structs[0] as MType & { kind: "struct" }).fields) {
    if (field.type.kind !== "literal" || typeof field.type.value !== "string") continue;
    const values = new Set<string>();
    if ((structs as (MType & { kind: "struct" })[]).every((s) => {
      const f = s.fields.find((c) => c.name === field.name);
      if (!f || f.optional || f.type.kind !== "literal" || typeof f.type.value !== "string" || values.has(f.type.value)) return false;
      values.add(f.type.value);
      return true;
    })) return field.name;
  }
  return undefined;
}

const isFnNode = (node: JsonValue | undefined): boolean =>
  isRecord(node) && node["kind"] === "List" && isRecord(arrayItems(node["items"])[0]) && (arrayItems(node["items"])[0] as JsonRecord)["kind"] === "Var" && (arrayItems(node["items"])[0] as JsonRecord)["name"] === "fn";
const isContextualArg = (arg: JsonValue | undefined): boolean => isRecord(arg) && (arg["kind"] === "Record" || arg["kind"] === "Vector" || isFnNode(arg));
const isSomeOrNoneNode = (node: JsonValue | undefined): boolean =>
  isRecord(node) && ((node["kind"] === "Var" && node["name"] === "none") || (node["kind"] === "List" && isRecord(arrayItems(node["items"])[0]) && (arrayItems(node["items"])[0] as JsonRecord)["kind"] === "Var" && (arrayItems(node["items"])[0] as JsonRecord)["name"] === "some"));
const PRIMITIVE_NAMES = new Set(["String", "Int", "Float", "Bool", "Unit", "Null", "Json", "Bytes", "DateTime", "Duration", "Schedule"]);

function typeFromValueSyntax(node: JsonValue | undefined, env: TypeEnvironment): MType | undefined {
  if (!isRecord(node)) return undefined;
  if (node["kind"] === "Type") return typeFromJson(node["type"], env);
  if (node["kind"] === "Var" && typeof node["name"] === "string") {
    const name = node["name"];
    if (PRIMITIVE_NAMES.has(name)) return prim(name as "String");
    if (env.errors.has(name)) return { kind: "error", name };
    if (env.classes.has(name)) return { kind: "class", name };
    return { kind: "named", name };
  }
  if (node["kind"] === "List") {
    const items = arrayItems(node["items"]), head = items[0], name = isRecord(head) && head["kind"] === "Var" ? String(head["name"]) : undefined;
    if (!name) return undefined;
    const args = items.slice(1);
    const parseAll = () => { const p = args.map((a) => typeFromValueSyntax(a, env)).filter((t): t is MType => t !== undefined); return p.length === args.length ? p : undefined; };
    if ((name === "Array" || name === "List") && args.length === 1) { const item = typeFromValueSyntax(args[0], env); return item ? { kind: "array", item } : undefined; }
    if (name === "Option" && args.length === 1) { const item = typeFromValueSyntax(args[0], env); return item ? { kind: "option", item } : undefined; }
    if (name === "Literal" && args.length === 1 && isRecord(args[0]) && ["Str", "Num", "Bool"].includes(String(args[0]["kind"]))) return { kind: "literal", value: args[0]["value"] as string | number | boolean };
    if (name === "Map" && args.length >= 1) {
      if (args.length === 1) { const value = typeFromValueSyntax(args[0], env); return value ? { kind: "map", value } : undefined; }
      if (keywordName(args[1]) === "key" && args.length === 3) { const value = typeFromValueSyntax(args[0], env), key = typeFromValueSyntax(args[2], env); return value ? { kind: "map", value, ...(key ? { key } : {}) } : undefined; }
      const key = typeFromValueSyntax(args[0], env), value = typeFromValueSyntax(args[1], env); return key && value ? { kind: "map", key, value } : undefined;
    }
    if (name === "Tuple") { const p = parseAll(); return p ? { kind: "tuple", items: p } : undefined; }
    if (name === "Result" && args.length === 2) { const p = parseAll(); return p ? { kind: "result", success: p[0]!, failure: p[1]! } : undefined; }
    if (name === "Union") { const p = parseAll(); return p ? { kind: "union", members: p } : undefined; }
    if (name === "Intersect" || name === "&") { const p = parseAll(); return p ? { kind: "intersect", members: p } : undefined; }
    if (env.schemas.has(name) && args.length > 0) { const p = parseAll(); return p ? { kind: "named", name, args: p } : undefined; }
  }
  if (node["kind"] === "Record") {
    const fields: MField[] = [];
    for (const entry of arrayItems(node["entries"]).filter(isRecord)) {
      const key = recordKey(entry["key"]), val = entry["value"];
      if (key === undefined) continue;
      const opt = isRecord(val) && val["kind"] === "List" && isRecord(arrayItems(val["items"])[0]) && (arrayItems(val["items"])[0] as JsonRecord)["kind"] === "Var" && (arrayItems(val["items"])[0] as JsonRecord)["name"] === "Optional";
      const ft = typeFromValueSyntax(opt ? arrayItems((val as JsonRecord)["items"])[1] : val, env);
      if (ft) fields.push({ name: key, type: ft, optional: opt });
    }
    return { kind: "struct", fields };
  }
  return undefined;
}

const isElseCondition = (node: JsonValue | undefined): boolean =>
  keywordName(node) === "else" || (isRecord(node) && node["kind"] === "Var" && node["name"] === "else");
const declarationSpan = (d: PackageableDeclaration): JsonValue | undefined =>
  d.span ? (d.span as unknown as JsonValue) : isRecord(d.payload) ? d.payload["span"] : undefined;
function toSpan(value: JsonValue | undefined): CheckedEffectSourceSpan | undefined {
  if (!isRecord(value)) return undefined;
  const { sourceId, startOffset, endOffset } = value;
  return typeof sourceId === "string" && typeof startOffset === "number" && typeof endOffset === "number" ? { sourceId, startOffset, endOffset } : undefined;
}
