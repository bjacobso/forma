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
import { builtinSpecs } from "../builtins/spec.js";
import {
  builtinArithmeticOperators, builtinEmissions, builtinErrors, constantDependencies, keywordName, parsePattern, recordKey,
  emissionView, type ProjectedBuiltin, type CallableSignature, type CheckedEffectDiagnostic, type CheckedEffectInfo, type CheckedEffectSourceSpan,
  type CheckedOperationSignature, type EffectType, type LayerInfo, type MatchShape, type ResolvedCall, type ServiceMethodSignature,
} from "./checked-contract.js";
import { inlineBrands, recursiveSchemaNames, schemaReferences } from "./effect-schema.js";
import {
  hasMTypeVar as hasTypeVar,
  hmLayerSummaryToLayerType,
  isIntMType as isIntType,
  lookupSpanMType,
  preserveNamedAliases,
  preserveNumericPolymorphism,
  projectErrorUnion,
  projectFailEffect,
  projectNumericReduceResult,
  projectPureEffect,
  unwrapLiftedEffectValue,
} from "./hm-projection.js";
import {
  arrayItems, containsLiterals, effectOf, emptySet, isRecord, prim, requirementService, resolve, setOf, showType, stringItems,
  tBool, tInt, tNever, tNumber, tString, tUnit, tUnknown, typeFromJson, unionSets, widenLiteral,
  type MField, type MType, type Provenance, type TypeEnvironment,
} from "./types.js";

export interface MechanicsTypedSpan { readonly span: Span; readonly display: string; readonly exprTag: string }

/** Reason codes for every remaining fallback path in `IrProjector`. */
export const PROJECTION_FALLBACK_REASONS = [
  "detached-or-error-ir",
  "synthesized-span-collision",
  "partial-handle-reqs",
] as const;

export type ProjectionFallbackReason = (typeof PROJECTION_FALLBACK_REASONS)[number];

export interface ProjectionFallbackEvent {
  readonly reason: ProjectionFallbackReason;
  readonly mode: "checked-ok" | "checked-err" | "detached";
  readonly nodeKind: string;
}

let fallbackObserver: ((event: ProjectionFallbackEvent) => void) | undefined;

/** Observe fallback hits during IR projection (used by ratchet tests). */
export function observeProjectionFallbacks<T>(
  observer: (event: ProjectionFallbackEvent) => void,
  run: () => T,
): T {
  const prev = fallbackObserver;
  fallbackObserver = observer;
  try {
    return run();
  } finally {
    fallbackObserver = prev;
  }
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

function invariant(node: JsonValue | undefined, detail?: string): Error {
  const rec = isRecord(node) ? node : undefined;
  const head = rec && isRecord(arrayItems(rec["items"])[0]) ? (arrayItems(rec["items"])[0] as JsonRecord) : undefined;
  const kind = rec ? String(rec["kind"] ?? "Record") : typeof node;
  const tag = detail ?? String(rec?.["name"] ?? rec?.["operation"] ?? head?.["name"] ?? "");
  const span = rec ? toSpan(rec["span"]) : undefined;
  return new Error(`Projection invariant (${kind}${tag ? `:${tag}` : ""} at ${span ? `${span.sourceId}:${span.startOffset}-${span.endOffset}` : "no-span"})`);
}

function req<T>(v: T | undefined, node: JsonValue | undefined): T {
  if (v === undefined) throw invariant(node);
  return v;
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

  private fallbackType<T>(reason: ProjectionFallbackReason, node: JsonValue | undefined, compute: () => T): T {
    if (reason === "detached-or-error-ir" && this.hm?.ok) throw invariant(node, reason);
    if (fallbackObserver) {
      fallbackObserver({
        reason,
        mode: !this.hm ? "detached" : this.hm.ok ? "checked-ok" : "checked-err",
        nodeKind: isRecord(node) ? String(node["kind"] ?? "Record") : typeof node,
      });
    }
    return compute();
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
            if (eff.kind !== "effect") throw invariant(item);
            methods.set(item["name"], {
              ...(item["value"] === true ? { value: true } : {}),
              name: item["name"],
              params: this.paramsFromJson(item["params"], this.env),
              effect: effectOf(eff.success, eff.errors, emptySet),
            });
          }
          this.services.set(name, methods);
          break;
        }
        case "EffectDef": {
          this.functionEnv.variables!.clear();
          const eff = typeFromJson(payload["effect"], this.functionEnv);
          if (eff.kind !== "effect") throw invariant(payload);
          this.operations.set(name, { params: this.paramsFromJson(payload["params"], this.functionEnv), result: eff });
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

  private effAlias(hmEff: EffectType, hint: MType): EffectType {
    return effectOf(preserveNamedAliases(hmEff.success, hint, this.env), hmEff.errors, hmEff.requirements);
  }

  private reqEff(hmEff: EffectType | undefined, node: JsonValue | undefined, hint: MType): EffectType {
    return this.effAlias(req(hmEff, node), hint);
  }

  private alias(hm: MType, hint: MType): MType {
    return preserveNamedAliases(hm, hint, this.env);
  }

  private cbExpected(cbNode: JsonValue | undefined, paramTypes: readonly MType[], onMissing: () => MType): MType {
    const hmCb = isRecord(cbNode) ? this.hmType(cbNode) : undefined;
    if (hmCb?.kind === "function" && hmCb.params.length === paramTypes.length) {
      return preserveNamedAliases(hmCb, { kind: "function", params: paramTypes, result: hmCb.result }, this.env);
    }
    return { kind: "function", params: paramTypes, result: onMissing() };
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
      const type = hmLayer ? hmLayerSummaryToLayerType(hmLayer, this.defaultSourceId) : this.fallbackType("detached-or-error-ir", payload, () => this.layerExpr(impl["layer"]));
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
      stringItems(method["params"]).forEach((p, i) => {
        methodScope.set(p, req(sig?.params[i]?.type, method));
      });
      addNonScopeReqs(this.effect(method["body"], methodScope, sig?.effect.success).requirements);
    }
    this.layerContext = undefined;
    for (const call of context.contextCalls) this.info.contextCalls.add(call);

    const type = hmLayer
      ? hmLayerSummaryToLayerType(hmLayer, this.defaultSourceId)
      : this.fallbackType("detached-or-error-ir", payload, () => ({ provides: serviceName ? [serviceName] : [], errors, requirements: normalizeServiceReqs(requirements) }));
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

  private mergePartialReqs(eff: EffectType, childReqs: Provenance): EffectType {
    if (this.partiallyHandledServices.size === 0 || childReqs.size === 0) return eff;
    const extra = new Map<string, JsonValue | undefined>();
    for (const [req, span] of childReqs) {
      if (this.partiallyHandledServices.has(requirementService(req)) && !eff.requirements.has(req)) extra.set(req, span);
    }
    return extra.size === 0 ? eff : effectOf(eff.success, eff.errors, unionSets(eff.requirements, extra));
  }

  private effect(node: JsonValue | undefined, scope: ValueScope, expectedSuccess?: MType): EffectType {
    if (!isRecord(node)) throw invariant(node);
    const result = this.effectInner(node, scope, expectedSuccess);
    this.info.effectTypes.set(node, result);
    return result;
  }

  private effectInner(node: JsonRecord, scope: ValueScope, expectedSuccess?: MType): EffectType {
    const hmRaw = this.hmType(node);
    const hmEff = hmRaw?.kind === "effect" ? hmRaw : undefined;
    switch (node["kind"]) {
      case "Succeed": {
        const s = this.value(node["value"], scope, expectedSuccess);
        return hmEff ? this.effAlias(hmEff, s) : this.fallbackType("synthesized-span-collision", node, () => effectOf(s));
      }
      case "Pure":
      case "Value": {
        const val = node["value"];
        const type = this.value(val, scope, expectedSuccess);
        if (type.kind === "effect" && isRecord(val)) this.recordContextCall(val, type.requirements);
        return projectPureEffect(type, hmEff, this.env);
      }
      case "Bind": return this.effect(node["value"], scope, expectedSuccess);
      case "Step": return this.effect(node["body"], scope, expectedSuccess);
      case "Fail": {
        const errNode = node["error"];
        const failEff = (fallbackErrors: Provenance): EffectType =>
          hmEff ? projectFailEffect(hmEff) : this.fallbackType("synthesized-span-collision", node, () => effectOf(tNever, fallbackErrors));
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
        const sig = req(this.services.get(service)?.get(method), node);
        if (sig.value === true && node["value"] !== true) {
          this.error(node["span"], "mechanics/service-member-use", `${service}.${method} is an Effect value, not a function; write ${service}.${method} instead of (${service}.${method}).`);
        }
        arrayItems(node["args"]).forEach((arg, i) => this.value(arg, scope, sig.params[i]?.type));
        return hmEff
          ? this.effAlias(hmEff, sig.effect.success)
          : this.fallbackType("detached-or-error-ir", node, () => effectOf(sig.effect.success, sig.effect.errors, setOf([`${service}.${method}`], node["span"])));
      }
      case "OperationCall": {
        const opName = String(node["operation"] ?? "");
        const sig = req(this.operations.get(opName), node);
        const args = arrayItems(node["args"]);
        const res = this.callArgs(sig.params.map((p) => p.type), sig.result, args, scope, hmEff);
        const concreteSig = !hasTypeVar(sig.result) && !(sig.result.success.kind === "named" && sig.result.success.name === "__Infer");
        const eff = concreteSig
          ? sig.result
          : this.reqEff(hmEff, node, res.kind === "effect" ? res.success : res);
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
          const allReqs = unionSets(requirements, body.requirements);
          return hmEff
            ? this.mergePartialReqs(this.effAlias(hmEff, body.success), allReqs)
            : this.fallbackType("synthesized-span-collision", node, () => effectOf(body.success, unionSets(errors, body.errors), allReqs));
        }
        const forms = arrayItems(node["forms"]);
        let last: EffectType = effectOf(tUnit);
        forms.forEach((form, i) => {
          last = this.effect(form, inner, i === forms.length - 1 ? expectedSuccess : undefined);
          errors = unionSets(errors, last.errors); requirements = unionSets(requirements, last.requirements);
        });
        return hmEff
          ? this.mergePartialReqs(this.effAlias(hmEff, last.success), requirements)
          : this.fallbackType("detached-or-error-ir", node, () => effectOf(last.success, errors, requirements));
      }
      case "If": {
        this.value(node["condition"], scope, tBool);
        const t = this.effect(node["then"], scope, expectedSuccess), e = this.effect(node["else"], scope, expectedSuccess);
        const success = combineBranches(t.success, e.success);
        const allReqs = unionSets(t.requirements, e.requirements);
        if (hmEff) return this.mergePartialReqs(this.effAlias(hmEff, success), allReqs);
        if (hmRaw && t.errors.size === 0 && e.errors.size === 0 && t.requirements.size === 0 && e.requirements.size === 0) {
          return this.effAlias(projectPureEffect(hmRaw, undefined, this.env), success);
        }
        return this.fallbackType("synthesized-span-collision", node, () => effectOf(success, unionSets(t.errors, e.errors), allReqs));
      }
      case "When":
      case "Unless": {
        this.value(node["condition"], scope, tBool);
        this.effect(node["body"], scope);
        return req(hmEff, node);
      }
      case "Cond": {
        let success: MType = tNever, errors: Provenance = emptySet, requirements: Provenance = emptySet;
        for (const c of arrayItems(node["clauses"]).filter(isRecord)) {
          if (!isElseCondition(c["condition"])) this.value(c["condition"], scope, tBool);
          const eff = this.effect(c["body"], scope, expectedSuccess);
          success = combineBranches(success, eff.success); errors = unionSets(errors, eff.errors); requirements = unionSets(requirements, eff.requirements);
        }
        return hmEff ? this.effAlias(hmEff, success) : this.fallbackType("detached-or-error-ir", node, () => effectOf(success, errors, requirements));
      }
      case "Match": {
        const subject = this.value(node["value"], scope);
        const shape = this.matchShape(subject);
        this.info.matches.set(node, shape);
        let success: MType = tNever, errors: Provenance = emptySet, requirements: Provenance = emptySet;
        for (const arm of arrayItems(node["arms"]).filter(isRecord)) {
          const eff = this.effect(arm["body"], this.matchArmScope(scope, subject, shape, parsePattern(arm["pattern"], shape.kind)), expectedSuccess);
          success = combineBranches(success, eff.success); errors = unionSets(errors, eff.errors); requirements = unionSets(requirements, eff.requirements);
        }
        return hmEff ? this.effAlias(hmEff, success) : this.fallbackType("detached-or-error-ir", node, () => effectOf(success, errors, requirements));
      }
      case "Catch":
      case "CatchTags":
      case "CatchAll": return this.effectCatch(node, scope, expectedSuccess, hmEff);
      case "Handle": return this.effectHandle(node, scope, expectedSuccess, hmEff);
      case "Combinator": return this.combinator(node, scope, expectedSuccess, hmEff);
      default: return hmEff ?? this.fallbackType("detached-or-error-ir", node, () => effectOf(tUnknown));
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
        remaining.clear();
        if (binding && binding !== "_") handlerScope.set(binding, projectErrorUnion(body.errors));
      }
      const handled = this.effect(h["handler"], handlerScope, expectedSuccess);
      success = combineBranches(success, handled.success); errors = unionSets(errors, handled.errors); requirements = unionSets(requirements, handled.requirements);
    }
    return hmEff ? this.effAlias(hmEff, success) : this.fallbackType("detached-or-error-ir", node, () => effectOf(success, unionSets(remaining, errors), requirements));
  }

  private effectHandle(node: JsonRecord, scope: ValueScope, expectedSuccess: MType | undefined, hmEff: EffectType | undefined): EffectType {
    const saved = this.layerContext;
    this.layerContext = undefined;
    const body = this.effect(node["body"], scope, expectedSuccess);
    this.layerContext = saved;

    const handledMethods = new Set<string>(), handledWholeServices = new Set<string>();
    let handlerReqs: Provenance = emptySet;
    for (const svcEntry of arrayItems(node["services"]).filter(isRecord)) {
      const svcName = String(svcEntry["service"] ?? ""), declared = this.services.get(svcName);
      for (const m of arrayItems(svcEntry["methods"]).filter(isRecord)) {
        const mName = String(m["method"] ?? "");
        handledMethods.add(`${svcName}.${mName}`);
        const sig = declared?.get(mName);
        const mScope = new Map(scope);
        stringItems(m["params"]).forEach((p, i) => mScope.set(p, req(sig?.params[i]?.type, m)));
        handlerReqs = unionSets(handlerReqs, this.effect(m["body"], mScope, sig?.effect.success).requirements);
      }
      if (declared && [...declared.keys()].every((m) => handledMethods.has(`${svcName}.${m}`))) handledWholeServices.add(svcName);
      else if (svcName) this.partiallyHandledServices.add(svcName);
    }

    const remainingReqs = new Map([...body.requirements].filter(([r]) => !handledMethods.has(r) && !handledWholeServices.has(requirementService(r))));
    let success = body.success;
    for (const errEntry of arrayItems(node["errors"]).filter(isRecord)) {
      const errName = typeof errEntry["errorType"] === "string" ? errEntry["errorType"] : undefined;
      const binding = typeof errEntry["binding"] === "string" ? errEntry["binding"] : undefined;
      const hScope = new Map(scope);
      if (errName && errName !== "_") { if (binding && binding !== "_") hScope.set(binding, { kind: "error", name: errName }); }
      else if (binding && binding !== "_") throw invariant(errEntry);
      const handled = this.effect(errEntry["handler"], hScope, expectedSuccess);
      success = combineBranches(success, handled.success);
      handlerReqs = unionSets(handlerReqs, handled.requirements);
    }

    const eff = req(hmEff, node);
    const result = this.partiallyHandledServices.size === 0
      ? this.effAlias(eff, success)
      : this.fallbackType("partial-handle-reqs", node, () => effectOf(preserveNamedAliases(eff.success, success, this.env), eff.errors, unionSets(remainingReqs, handlerReqs)));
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
      const t = this.value(cb, scope, expectedRes ? { kind: "function", params: [paramType], result: effectOf(expectedRes) } : undefined);
      return t.kind === "function" && t.result.kind === "effect" ? t.result : this.fallbackType("detached-or-error-ir", cb, () => effectOf(tUnknown));
    };

    switch (name) {
      case "scoped":
        return this.reqEff(hmEff, node, this.effect(args[0], scope, expectedSuccess).success);
      case "acquire-release": {
        const acq = this.effect(args[0], scope, expectedSuccess), rel = effectCb(args[1], acq.success, tUnit);
        return hmEff
          ? this.effAlias(hmEff, acq.success)
          : this.fallbackType("detached-or-error-ir", node, () => effectOf(acq.success, acq.errors, unionSets(acq.requirements, rel.requirements, setOf(["Scope"], node["span"]))));
      }
      case "ensuring": {
        const body = this.effect(args[0], scope, expectedSuccess);
        this.effect(args[1], scope, tUnit);
        return this.reqEff(hmEff, node, body.success);
      }
      case "add-finalizer":
        this.effect(args[0], scope, tUnit);
        return req(hmEff, node);
      case "all": {
        const target = args[0];
        if (option("concurrency") !== undefined) this.value(option("concurrency"), scope);
        if (isRecord(target) && (target["kind"] === "EffectRecord" || target["kind"] === "Record")) {
          const fields: MField[] = [];
          for (const e of arrayItems(target["entries"]).filter(isRecord)) {
            const key = typeof e["key"] === "string" ? e["key"] : recordKey(e["key"]);
            const eff = this.effect(e["value"], scope);
            if (key !== undefined) fields.push({ name: key, type: eff.success, optional: false });
          }
          return this.reqEff(hmEff, node, { kind: "struct", fields });
        }
        if (isRecord(target) && (target["kind"] === "EffectVector" || target["kind"] === "Vector")) {
          const expTuple = expectedSuccess ? resolve(expectedSuccess, this.env) : undefined;
          const items = arrayItems(target["items"]).map((item, i) =>
            this.effect(item, scope, expTuple?.kind === "tuple" ? expTuple.items[i] : undefined).success,
          );
          return this.reqEff(hmEff, node, { kind: "tuple", items });
        }
        throw invariant(node);
      }
      case "for-each": {
        if (option("concurrency") !== undefined) this.value(option("concurrency"), scope);
        const list = resolve(this.value(args[0], scope), this.env);
        const exp = expectedSuccess ? resolve(expectedSuccess, this.env) : undefined;
        const cb = effectCb(args[1], list.kind === "array" ? list.item : this.fallbackType("detached-or-error-ir", node, () => tUnknown), exp?.kind === "array" ? exp.item : undefined);
        return hmEff
          ? this.effAlias(hmEff, { kind: "array", item: cb.success })
          : this.fallbackType("detached-or-error-ir", node, () => effectOf({ kind: "array", item: cb.success }, cb.errors, cb.requirements));
      }
      case "race": {
        const l = this.effect(args[0], scope, expectedSuccess), r = this.effect(args[1], scope, expectedSuccess);
        return this.reqEff(hmEff, node, combineBranches(l.success, r.success));
      }
      case "fork": {
        const i = this.effect(args[0], scope);
        return this.reqEff(hmEff, node, { kind: "fiber", success: i.success, errors: emptySet });
      }
      case "join": {
        const f = resolve(this.value(args[0], scope), this.env);
        const local = f.kind === "fiber" ? effectOf(f.success, f.errors) : this.fallbackType("detached-or-error-ir", node, () => effectOf(tUnknown));
        return hmEff ? this.effAlias(hmEff, local.success) : this.fallbackType("detached-or-error-ir", node, () => local);
      }
      case "interrupt":
      case "sleep":
      case "clock-now":
      case "log":
        args.forEach((a) => this.value(a, scope));
        return req(hmEff, node);
      case "timeout": {
        const i = this.effect(args[0], scope, expectedSuccess); this.value(args[1], scope);
        return this.reqEff(hmEff, node, i.success);
      }
      case "retry":
      case "repeat": {
        const i = this.effect(args[0], scope, expectedSuccess);
        optionEntries.forEach((e) => this.value(e["value"], scope));
        return hmEff ? this.effAlias(hmEff, i.success) : this.fallbackType("detached-or-error-ir", node, () => i);
      }
      case "map-error": {
        const i = this.effect(args[0], scope, expectedSuccess);
        this.value(args[1], scope, this.cbExpected(args[1], [projectErrorUnion(i.errors)], () => { throw invariant(args[1]); }));
        return this.reqEff(hmEff, node, i.success);
      }
      case "or-else-succeed": {
        const i = this.effect(args[0], scope, expectedSuccess);
        const fb = this.value(args[1], scope, expectedSuccess ?? i.success);
        return this.reqEff(hmEff, node, expectedSuccess ?? combineBranches(i.success, fb));
      }
      case "or-die":
        return this.reqEff(hmEff, node, this.effect(args[0], scope, expectedSuccess).success);
      case "option":
        return this.reqEff(hmEff, node, { kind: "option", item: this.effect(args[0], scope).success });
      case "result":
        return this.reqEff(hmEff, node, { kind: "result", success: this.effect(args[0], scope).success, failure: tNever });
      case "provide": {
        const saved = this.layerContext; this.layerContext = undefined;
        const inner = this.effect(args[0], scope, expectedSuccess);
        this.layerContext = saved;
        const lv = this.value(args[1], scope), layer = lv.kind === "layer" ? lv.layer : undefined;
        const result = hmEff
          ? this.effAlias(hmEff, inner.success)
          : this.fallbackType("detached-or-error-ir", node, () => {
              const provided = new Set(layer?.provides ?? []);
              const remaining = new Map([...inner.requirements].filter(([r]) => !provided.has(requirementService(r))));
              return effectOf(inner.success, unionSets(inner.errors, layer?.errors ?? emptySet), unionSets(remaining, layer?.requirements ?? emptySet));
            });
        this.recordContextCall(node, result.requirements);
        return result;
      }
      case "ref-make": {
        const exp = expectedSuccess ? resolve(expectedSuccess, this.env) : undefined;
        const expectedItem = exp?.kind === "ref" ? exp.item : undefined;
        const init = this.value(args[0], scope, expectedItem);
        const item = expectedItem ?? (init.kind !== "unknown" ? widenLiteral(init) : undefined);
        return item ? effectOf({ kind: "ref", item }) : req(hmEff, node);
      }
      case "ref-get": {
        const r = resolve(this.value(args[0], scope), this.env);
        if (r.kind !== "ref") throw invariant(node);
        return hmEff ? this.effAlias(hmEff, r.item) : this.fallbackType("synthesized-span-collision", node, () => effectOf(r.item));
      }
      case "ref-set": {
        const r = resolve(this.value(args[0], scope), this.env);
        this.value(args[1], scope, r.kind === "ref" ? r.item : undefined);
        return hmEff ?? this.fallbackType("synthesized-span-collision", node, () => effectOf(tUnit));
      }
      case "ref-update": {
        const r = resolve(this.value(args[0], scope), this.env);
        if (r.kind !== "ref") throw invariant(node);
        this.value(args[1], scope, { kind: "function", params: [r.item], result: r.item });
        return hmEff ?? this.fallbackType("detached-or-error-ir", node, () => effectOf(tUnit));
      }
      case "config": {
        if (!isRecord(args[0])) throw invariant(node);
        const t = typeFromJson(args[0]["type"], this.env);
        this.value(args[1], scope, tString);
        const def = option("default"); if (def !== undefined) this.value(def, scope, t);
        return this.reqEff(hmEff, node, t);
      }
      case "decode": {
        if (!isRecord(args[0])) throw invariant(node);
        const t = typeFromJson(args[0]["type"], this.env);
        this.value(args[1], scope);
        return this.reqEff(hmEff, node, t);
      }
      default: throw invariant(node);
    }
  }

  // -------------------------------------------------------------------------
  // Values & Applications
  // -------------------------------------------------------------------------

  private value(node: JsonValue | undefined, scope: ValueScope, expected?: MType): MType {
    if (!isRecord(node)) throw invariant(node);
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
        if (isRecord(node["source"]) && node["source"]["kind"] === "Nil") return tUnit;
        return req(this.hmType(node), node);
      }
      case "Var": return this.resolveVar(node, String(node["name"] ?? ""), scope, expected);
      case "Record": return this.recordLiteral(node, scope, expected);
      case "Vector": return this.vectorLiteral(node, scope, expected);
      case "List": return this.application(node, scope, expected);
      default: return req(this.hmType(node), node);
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
      return resolved?.kind === "option" ? resolved : (this.hmType(node) ?? this.fallbackType("detached-or-error-ir", node, () => ({ kind: "option", item: tNever })));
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
      const fnType = preserveNumericPolymorphism(this.hmType(node), expected);
      if (fnType?.kind !== "function") throw invariant(node);
      return fnType;
    }
    const overloads = builtinEmissions.get(name);
    if (overloads) {
      const targetFn = preserveNumericPolymorphism(this.hmType(node), expected) ?? (expected?.kind === "function" ? expected : undefined);
      const arityMatches = targetFn?.kind === "function" ? overloads.filter((o) => o.params.length === targetFn.params.length) : overloads;
      const candidates = arityMatches.length > 0 ? arityMatches : overloads;
      const base = targetFn?.kind === "function" && isIntType(targetFn.result)
        ? (candidates.find((o) => isIntType(o.result)) ?? candidates[0]!)
        : (candidates.find((o) => !isIntType(o.result)) ?? candidates[0]!);
      if (targetFn?.kind !== "function" || targetFn.params.length !== base.params.length) throw invariant(node);
      const resolved = emissionView({ ...base, params: targetFn.params, result: targetFn.result });
      this.info.calls.set(node, { kind: "builtin", name, overload: resolved });
      return { kind: "function", params: resolved.params, result: resolved.result };
    }
    return req(this.hmType(node), node);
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
      const fieldExpected = expectedField?.optional && isSomeOrNoneNode(valNode) ? ({ kind: "option", item: expectedField.type } as MType) : expectedField?.type;
      const valType = this.value(valNode, scope, fieldExpected);
      if (key !== undefined) fields.push({ name: key, type: valType, optional: false });
    }
    if (expected?.kind === "named") return expected;
    if (resolvedExpected?.kind === "map") return resolvedExpected;
    return this.hmType(node) ?? this.fallbackType("detached-or-error-ir", node, () => ({ kind: "struct", fields }));
  }

  private vectorLiteral(node: JsonRecord, scope: ValueScope, expected?: MType): MType {
    const items = arrayItems(node["items"]), resolved = expected ? resolve(expected, this.env) : undefined;
    if (expected && containsLiterals(expected, this.env)) this.info.literalTargets.set(node, expected);
    if (resolved?.kind === "tuple") return { kind: "tuple", items: items.map((item, i) => this.value(item, scope, resolved.items[i])) };
    const expectedItem = resolved?.kind === "array" ? resolved.item : undefined;
    let itemType: MType = tNever;
    for (const item of items) itemType = combineBranches(itemType, this.value(item, scope, expectedItem));
    const fallback: MType = { kind: "array", item: expectedItem ?? (itemType.kind === "never" ? tNever : widenLiteral(itemType)) };
    return expectedItem ? fallback : (this.hmType(node) ?? this.fallbackType("detached-or-error-ir", node, () => fallback));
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
      return req(hmRes, node);
    }
    const resolveAs = (call: ResolvedCall) => { this.info.calls.set(node, call); };

    const equality = builtinSpecs.get(name)?.equality;
    if (equality) {
      resolveAs({ kind: "equality", operator: equality.op });
      this.value(args[0], scope);
      this.value(args[1], scope);
      return tBool;
    }
    switch (name) {
      case "fn": {
        resolveAs({ kind: "special", name });
        const paramNodes = isRecord(args[0]) ? arrayItems(args[0]["items"]) : [];
        const fnScope = new Map(scope);
        const expectedFn = expected ? resolve(expected, this.env) : undefined;
        const fnHint = hmRes?.kind === "function"
          ? (expectedFn?.kind === "function" ? preserveNamedAliases(hmRes, expectedFn, this.env) : hmRes)
          : this.fallbackType("detached-or-error-ir", node, () => expectedFn);
        const expectedParams = fnHint?.kind === "function" ? fnHint.params : [];
        const paramTypes = paramNodes.map((p, i) => {
          const pType = req(expectedParams[i], p);
          fnScope.set(isRecord(p) ? String(p["name"]) : "_", pType);
          return pType;
        });
        return { kind: "function", params: paramTypes, result: this.value(args[1], fnScope, fnHint?.kind === "function" ? fnHint.result : undefined) };
      }
      case "if": {
        resolveAs({ kind: "special", name });
        this.value(args[0], scope, tBool);
        const t = this.value(args[1], scope, expected), e = this.value(args[2], scope, expected);
        const local = combineBranches(t, e);
        return hmRes ? this.alias(hmRes, local) : this.fallbackType("detached-or-error-ir", node, () => local);
      }
      case "cond": {
        resolveAs({ kind: "special", name });
        let result: MType = tNever;
        for (let i = 0; i + 1 < args.length; i += 2) {
          if (!isElseCondition(args[i])) this.value(args[i], scope, tBool);
          result = combineBranches(result, this.value(args[i + 1], scope, expected));
        }
        return hmRes ? this.alias(hmRes, result) : this.fallbackType("detached-or-error-ir", node, () => result);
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
      case ":": {
        resolveAs({ kind: "special", name });
        const target = req(typeFromValueSyntax(args[1], this.env) ?? hmRes ?? expected, node);
        this.value(args[0], scope, target);
        if (isRecord(args[1])) this.info.valueTypes.set(args[1], target);
        return target;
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
          result = combineBranches(result, this.value(args[i + 1], this.matchArmScope(scope, subject, shape, parsePattern(args[i], shape.kind)), expected));
        }
        return hmRes ? this.alias(hmRes, result) : this.fallbackType("detached-or-error-ir", node, () => result);
      }
      case "get": {
        const resolved = resolve(this.value(args[0], scope), this.env);
        if (resolved.kind === "map") { resolveAs({ kind: "get", access: "map" }); this.value(args[1], scope, resolved.key ?? tString); return { kind: "option", item: resolved.value }; }
        const key = recordKey(args[1]);
        const fields = resolved.kind === "struct" ? resolved.fields : resolved.kind === "class" ? (this.classes.get(resolved.name) ?? []) : resolved.kind === "error" ? (this.errorFields.get(resolved.name) ?? []) : [];
        const field = fields.find((f) => f.name === key);
        if (field?.optional) { resolveAs({ kind: "get", access: "optional-field" }); return { kind: "option", item: field.type }; }
        resolveAs({ kind: "get", access: "field" });
        return field?.type ?? hmRes ?? this.fallbackType("detached-or-error-ir", node, () => tUnknown);
      }
      case "assoc": {
        const target = this.value(args[0], scope), resolved = resolve(target, this.env);
        if (resolved.kind === "map") { resolveAs({ kind: "assoc", access: "map" }); this.value(args[1], scope, resolved.key ?? tString); this.value(args[2], scope, resolved.value); return target; }
        const key = recordKey(args[1]);
        if (resolved.kind === "class") { resolveAs({ kind: "assoc", access: "class" }); this.value(args[2], scope, (this.classes.get(resolved.name) ?? []).find((f) => f.name === key)?.type); return target; }
        resolveAs({ kind: "assoc", access: "field" });
        this.value(args[2], scope, resolved.kind === "struct" ? resolved.fields.find((f) => f.name === key)?.type : undefined);
        return target;
      }
    }

    if (name.startsWith("stream-")) { resolveAs({ kind: "stream", name }); return this.streamApplication(node, name, args, scope, expected, hmRes); }
    const local = scope.get(name);
    if (local) {
      resolveAs({ kind: "local", name });
      const hmHead = isRecord(headNode) ? this.hmType(headNode) : undefined;
      const fn = hmHead?.kind === "function" ? hmHead : local.kind === "function" ? local : undefined;
      if (!fn) throw invariant(node);
      args.forEach((a, i) => this.value(a, scope, fn.params[i]));
      return hmRes ? this.alias(hmRes, fn.result) : this.fallbackType("detached-or-error-ir", node, () => fn.result);
    }
    if (this.errorNames.has(name)) { resolveAs({ kind: "error", name }); if (args[0]) this.value(args[0], scope, { kind: "struct", fields: this.errorFields.get(name) ?? [] }); return { kind: "error", name }; }
    if (this.classes.has(name)) { resolveAs({ kind: "class", name }); if (args[0]) this.value(args[0], scope, { kind: "struct", fields: this.classes.get(name) ?? [] }); return { kind: "class", name }; }
    const tagged = this.findTaggedConstructor(name);
    if (tagged) { resolveAs({ kind: "tagged-constructor", owner: tagged.owner, name: tagged.name, nullary: tagged.nullary }); if (args[0]) this.value(args[0], scope, tagged.payload); return { kind: "named", name: tagged.owner }; }
    const schema = this.schemas.get(name);
    if (schema) { resolveAs({ kind: schema.kind === "brand" ? "brand" : "construct", name }); if (args[0]) this.value(args[0], scope, schema.kind === "brand" ? schema.base : { kind: "named", name }); return { kind: "named", name }; }
    const fn = this.functions.get(name);
    if (fn) { resolveAs({ kind: "function", name }); return this.callArgs(fn.params.map((p) => p.type), fn.result, args, scope, hmRes ?? this.fallbackType("synthesized-span-collision", node, () => expected)); }
    const constVal = this.constants.get(name);
    if (constVal) {
      const rc = resolve(constVal, this.env);
      if (rc.kind === "function") {
        resolveAs({ kind: "function", name });
        return this.callArgs(rc.params, rc.result, args, scope, req(hmRes, node));
      }
    }
    const op = this.operations.get(name);
    if (op) {
      resolveAs({ kind: "operation", name });
      const res = this.callArgs(op.params.map((p) => p.type), op.result, args, scope, req(hmRes, node));
      if (res.kind === "effect") this.recordContextCall(node, res.requirements);
      return res;
    }
    const dot = name.indexOf(".");
    if (dot > 0) {
      const svc = name.slice(0, dot), method = name.slice(dot + 1), sig = this.services.get(svc)?.get(method);
      if (sig) {
        resolveAs({ kind: "service", service: svc, method });
        args.forEach((a, i) => this.value(a, scope, sig.params[i]?.type));
        return hmRes
          ? this.alias(hmRes, effectOf(sig.effect.success))
          : this.fallbackType("detached-or-error-ir", node, () => effectOf(sig.effect.success, sig.effect.errors, setOf([name], node["span"])));
      }
    }
    if (name === "reduce" && args.length === 3 && isRecord(args[0]) && args[0]["kind"] === "Var" && builtinArithmeticOperators.has(String(args[0]["name"]))) {
      const seed = widenLiteral(this.value(args[1], scope, tNumber)), list = resolve(this.value(args[2], scope), this.env);
      if (list.kind !== "array") throw invariant(node);
      const item = widenLiteral(list.item);
      const result = projectNumericReduceResult(String(args[0]["name"]), req(hmRes, node), seed, item);
      this.value(args[0], scope, { kind: "function", params: [result, item], result });
      resolveAs({ kind: "builtin", name, overload: emissionView(builtinEmissions.get(name)![0]!) });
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
      const valueHmRes = unwrapLiftedEffectValue(hmRes);
      return valueHmRes ?? this.fallbackType("detached-or-error-ir", node, () => (name !== "/" && numericVar && allInt ? numericVar : name === "/" ? tNumber : allInt ? tInt : tNumber));
    }
    const overloads = builtinEmissions.get(name);
    if (overloads) return this.projectBuiltinCall(node, name, overloads, args, scope, expected, hmRes);
    if (isEffectFormName(name) && !expected) {
      this.error(node["span"], "mechanics/effect-in-value", `${name} builds an effect, so it belongs in an effect body (an operation, a layer method, or an effect (fn ...) argument). In a value, call an operation instead.`);
    }
    args.forEach((arg) => this.value(arg, scope));
    return hmRes ?? this.fallbackType("detached-or-error-ir", node, () => tUnknown);
  }

  private streamApplication(node: JsonRecord, name: string, args: readonly JsonValue[], scope: ValueScope, expected: MType | undefined, hmRes: MType | undefined): MType {
    if (name === "stream-of") {
      const l = resolve(this.value(args[0], scope), this.env);
      if (l.kind !== "array") throw invariant(node);
      const local: MType = { kind: "stream", item: l.item, errors: emptySet, requirements: emptySet };
      return hmRes ? this.alias(hmRes, local) : this.fallbackType("detached-or-error-ir", node, () => local);
    }
    if (name === "stream-range") {
      this.value(args[0], scope, tInt); this.value(args[1], scope, tInt);
      return req(hmRes, node);
    }
    const st = resolve(this.value(args[0], scope), this.env);
    if (st.kind !== "stream") throw invariant(node);
    const item = st.item;
    switch (name) {
      case "stream-map": {
        const cb = this.value(args[1], scope, this.cbExpected(args[1], [item], () => { throw invariant(args[1]); }));
        if (cb.kind !== "function") throw invariant(node);
        return this.alias(req(hmRes, node), { kind: "stream", item: cb.result, errors: emptySet, requirements: emptySet });
      }
      case "stream-filter":
        this.value(args[1], scope, { kind: "function", params: [item], result: tBool });
        return this.alias(req(hmRes, node), st);
      case "stream-take":
        this.value(args[1], scope, tInt);
        return this.alias(req(hmRes, node), st);
      case "stream-map-effect": {
        const cb = this.value(args[1], scope, this.cbExpected(args[1], [item], () => this.fallbackType("detached-or-error-ir", node, () => effectOf(tUnknown))));
        if (args[2] !== undefined) this.value(args[2], scope, tInt);
        if (!(cb.kind === "function" && cb.result.kind === "effect")) throw invariant(node);
        const eff = cb.result;
        return hmRes
          ? this.alias(hmRes, { kind: "stream", item: eff.success, errors: emptySet, requirements: emptySet })
          : this.fallbackType("detached-or-error-ir", node, () => ({ kind: "stream", item: eff.success, errors: unionSets(st.errors, eff.errors), requirements: unionSets(st.requirements, eff.requirements) }));
      }
      case "stream-run-collect":
        return this.alias(req(hmRes, node), effectOf({ kind: "array", item }));
      case "stream-run-fold": {
        const expAcc = expected?.kind === "effect" ? expected.success : hmRes?.kind === "effect" ? hmRes.success : undefined;
        const init = this.value(args[1], scope, expAcc);
        const acc = expAcc ?? widenLiteral(init);
        const cb = this.value(args[2], scope, { kind: "function", params: [acc, item], result: acc });
        return this.alias(req(hmRes, node), effectOf(expAcc ?? (cb.kind === "function" ? cb.result : acc)));
      }
      case "stream-run-for-each":
        this.value(args[1], scope, { kind: "function", params: [item], result: effectOf(tUnit) });
        return req(hmRes, node);
      default: throw invariant(node);
    }
  }

  private callArgs(params: readonly MType[], result: MType, args: readonly JsonValue[], scope: ValueScope, hmOrExpected?: MType): MType {
    const deferred: number[] = [];
    args.forEach((arg, i) => { if (isFnNode(arg)) deferred.push(i); else this.value(arg, scope, params[i]); });
    for (const i of deferred) {
      const hmArg = req(isRecord(args[i]) ? this.hmType(args[i] as JsonRecord) : undefined, args[i]);
      this.value(args[i], scope, preserveNamedAliases(hmArg, params[i], this.env));
    }
    return hmOrExpected && hmOrExpected.kind !== "unknown" && !hasTypeVar(hmOrExpected)
      ? preserveNamedAliases(hmOrExpected, result, this.env)
      : result;
  }

  private projectBuiltinCall(
    node: JsonRecord, name: string, overloads: readonly ProjectedBuiltin[], args: readonly JsonValue[],
    scope: ValueScope, expected: MType | undefined, hmRes: MType | undefined,
  ): MType {
    const argTypes: (MType | undefined)[] = args.map((arg) => (isContextualArg(arg) ? undefined : this.value(arg, scope)));
    const a0 = argTypes[0] ? resolve(argTypes[0], this.env) : undefined;
    const a1 = argTypes[1] ? resolve(argTypes[1], this.env) : undefined;
    const a2 = argTypes[2] ? resolve(argTypes[2], this.env) : undefined;
    let chosen = overloads.find((o) => o.params.length === args.length) ?? overloads[0]!;
    const pureHmRes = unwrapLiftedEffectValue(hmRes);
    if (name === "abs" || name === "sum") {
      const intRes = pureHmRes
        ? isIntType(pureHmRes)
        : this.fallbackType("detached-or-error-ir", node, () => (name === "abs" ? a0 !== undefined && isIntType(a0) : a0?.kind === "array" && isIntType(a0.item)));
      chosen = overloads.find((o) => isIntType(o.result) === intRes) ?? chosen;
    }
    const localExpectedForArg = (i: number): MType | undefined => {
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
      const hmArg = isRecord(args[i]) ? this.hmType(args[i] as JsonRecord) : undefined;
      return hmArg ? preserveNamedAliases(hmArg, local, this.env) : this.fallbackType("detached-or-error-ir", args[i], () => local);
    };
    const contextual = chosen.contextualArgs ?? [];
    for (let i = 0; i < args.length; i++) if (isContextualArg(args[i]) || contextual.includes(i)) argTypes[i] = this.value(args[i], scope, expectedForArg(i));

    const fallbackResult = (): MType => {
      if (chosen.result.kind !== "var" && !hasTypeVar(chosen.result)) return chosen.result;
      if (name === "map") return { kind: "array", item: argTypes[0]?.kind === "function" ? argTypes[0].result : tUnknown };
      if (name === "filter" || name === "reverse" || name === "concat" || name === "conj") return (name === "filter" ? argTypes[1] : argTypes[0]) ?? expected ?? tUnknown;
      if (name === "find" || name === "first") { const l = resolve((name === "find" ? argTypes[1] : argTypes[0]) ?? tUnknown, this.env); return { kind: "option", item: l.kind === "array" ? l.item : tUnknown }; }
      if (name === "reduce") return expected ?? (argTypes[1] ? widenLiteral(argTypes[1]) : tUnknown);
      if (name === "get-or-else") { const o = argTypes[0] ? resolve(argTypes[0], this.env) : undefined; return o?.kind === "option" ? o.item : (argTypes[1] ?? expected ?? tUnknown); }
      if (name === "vals") { const m = argTypes[0] ? resolve(argTypes[0], this.env) : undefined; return { kind: "array", item: m?.kind === "map" ? m.value : tUnknown }; }
      if (name === "dissoc") return argTypes[0] ?? tUnknown;
      return expected ?? chosen.result;
    };
    const fallback = fallbackResult();
    const resultType = pureHmRes ? this.alias(pureHmRes, fallback) : this.fallbackType("detached-or-error-ir", node, () => fallback);
    this.info.calls.set(node, { kind: "builtin", name, overload: emissionView({ ...chosen, result: resultType }) });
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

  private matchArmScope(scope: ValueScope, subject: MType, shape: MatchShape, pattern: ReturnType<typeof parsePattern>): ValueScope {
    if (!pattern?.binding || pattern.binding === "_") return scope;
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
