/**
 * Runtime-neutral (zero `eval`, zero `new Function`, zero `node:*`) in-process
 * Effect program evaluator/runner for Forma Mechanics IR.
 *
 * Interprets elaborated Effect programs directly into live Effect v4 runtime
 * primitives (`Effect`, `Layer`, `Ref`, `Option`, `Result`, `Fiber`, `Stream`,
 * `Duration`, `Schedule`) so programs whose service requirements are satisfied
 * by in-memory/mock `layer` definitions (or externally-supplied mocks) can run
 * in browsers, Cloudflare Workers, and Node without dynamic code generation.
 *
 * @module
 */
import { sha256 } from "../source/sha256.js";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Result,
  Ref,
  Schedule,
  Stream,
} from "effect";
import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import {
  isElseCondition,
  instantPattern,
  keywordName,
  parsePattern,
  recordKey,
  isJsonNull, unwrapOptionalField,
  type CheckedEffectInfo,
  type MatchShape,
} from "./checked-contract.js";
import { elaborateEffectProgram, type EffectProgramElaboration } from "./elaborate.js";
import { arrayItems, isRecord, requirementService, stringItems } from "./types.js";

const DEFAULT_ENTRY = "__repl";
const DEFAULT_STEP_LIMIT = 100_000;
const DEFAULT_TIMEOUT_MS = 5_000;

export type EffectServiceMockMethod = (...args: readonly unknown[]) => unknown;
export type EffectServiceMock = Readonly<Record<string, unknown>>;

export interface RunEffectProgramOptions {
  /** Entry definition name to execute; defaults to `"__repl"`. */
  readonly entry?: string;
  /** Source identifier used for elaboration diagnostics; defaults to `"<program>"`. */
  readonly sourceId?: string;
  /** Maximum interpreter steps before returning `{ exit: "timeout", ... }`; defaults to `100_000`. */
  readonly stepLimit?: number;
  /** Wall-clock timeout in milliseconds; defaults to `5_000`. */
  readonly timeoutMs?: number;
  /** Optional externally-supplied service mocks keyed by service name. */
  readonly services?: Readonly<Record<string, EffectServiceMock>>;
}

/**
 * Exit JSON object compatible with `EffectRunner` in `@forma-language/host/repl`
 * and `runGenerated` in `packages/host/src/cli/mcp-repl.ts`.
 */
export type EffectRunExit =
  | { readonly exit: "success"; readonly value: unknown; readonly logs: readonly string[] }
  | {
      readonly exit: "failure";
      readonly errors: readonly unknown[];
      readonly defects: readonly string[];
      readonly interrupted: boolean;
      readonly logs: readonly string[];
    }
  | { readonly exit: "timeout"; readonly defects: readonly string[]; readonly logs: readonly string[] }
  | { readonly exit: "crash"; readonly defects: readonly string[]; readonly logs: readonly string[] };

const encodeCanonicalData = (input: unknown): Option.Option<string> => {
  const encode = (v: unknown, depth: number): string => {
    if (depth > 512) throw new RangeError();
    if (v === null || typeof v === "boolean" || typeof v === "string" ||
        (typeof v === "number" && Number.isFinite(v))) return JSON.stringify(v);
    if (typeof v !== "object") throw new TypeError();
    const keys = Object.keys(v);
    const child = (key: string): string => {
      const field = Object.getOwnPropertyDescriptor(v, key);
      if (!field || !field.enumerable || !("value" in field)) throw new TypeError();
      return encode(field.value, depth + 1);
    };
    if (Array.isArray(v)) {
      if (keys.length !== v.length) throw new TypeError();
      return "[" + keys.map((_, i) => child(String(i))).join(",") + "]";
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== null && proto !== Object.prototype) throw new TypeError();
    return "{" + keys.sort().map(k => JSON.stringify(k) + ":" + child(k)).join(",") + "}";
  };
  try { return Option.some(encode(input, 0)); }
  catch { return Option.none<string>(); }
};

type JsonRecord = { readonly [key: string]: JsonValue };
type AnyEffect = Effect.Effect<unknown, unknown, never>;
type AnyLayer = Layer.Layer<never, unknown, never>;
type DynamicServiceTag = Context.Service<unknown, Record<string, unknown>>;

class StepLimitExceeded extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`Exceeded step limit (${limit}).`);
    this.name = "StepLimitExceeded";
    this.limit = limit;
  }
}

class RunnerCrash extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerCrash";
  }
}

/**
 * Elaborate and run a Forma Effect program in-process without `eval`,
 * `new Function`, or `node:*` imports.
 */
export async function runEffectProgram(
  source: string,
  options: RunEffectProgramOptions = {},
): Promise<EffectRunExit> {
  const elaboration = elaborateEffectProgram(source, {
    sourceId: options.sourceId ?? "<program>",
  });
  return runElaboratedEffectProgram(elaboration, options);
}

/**
 * Run an already-elaborated Forma Effect program in-process without `eval`,
 * `new Function`, or `node:*` imports.
 */
export async function runElaboratedEffectProgram(
  elaboration: Pick<EffectProgramElaboration, "ok" | "declarations" | "diagnostics" | "check">,
  options: RunEffectProgramOptions = {},
): Promise<EffectRunExit> {
  const entry = options.entry ?? DEFAULT_ENTRY;
  const stepLimit = options.stepLimit ?? DEFAULT_STEP_LIMIT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const logs: string[] = [];

  if (!elaboration.ok || !elaboration.check) {
    const errors = elaboration.diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => (d.code ? `[${d.code}] ${d.message}` : d.message));
    return {
      exit: "crash",
      defects: errors.length > 0 ? errors : ["Effect program failed elaboration."],
      logs,
    };
  }

  const check = elaboration.check;
  const externalServices = options.services ?? {};

  // Check static requirements on the entry definition before running so unprovided
  // services always produce a clean, actionable structured error.
  const entryOperation = check.operations.get(entry);
  const entryConstant = check.constants.get(entry);
  const staticRequirements = new Set<string>();
  if (entryOperation?.result.kind === "effect" || entryOperation?.result.kind === "stream") {
    for (const req of entryOperation.result.requirements.keys()) {
      staticRequirements.add(requirementService(req));
    }
  } else if (entryConstant?.kind === "effect" || entryConstant?.kind === "stream") {
    for (const req of entryConstant.requirements.keys()) {
      staticRequirements.add(requirementService(req));
    }
  }
  const missingStatic = [...staticRequirements].filter((svc) => !(svc in externalServices));
  if (missingStatic.length > 0) {
    const layerNames = [...check.layers.keys()];
    const hint =
      layerNames.length > 0
        ? ` Provide them with a layer (available layers: ${layerNames.join(", ")}), e.g. (provide <expr> ${layerNames[0]}).`
        : " Define a layer with (layer Name :provides Service ...) and apply it with (provide <expr> Name).";
    return {
      exit: "crash",
      defects: [`Unprovided service requirement(s): ${missingStatic.join(", ")}.${hint}`],
      logs,
    };
  }

  const interpreter = new EffectInterpreter(
    elaboration.declarations,
    check,
    externalServices,
    logs,
    stepLimit,
  );

  let entryEffect: AnyEffect;
  try {
    entryEffect = interpreter.buildEntry(entry);
  } catch (error) {
    if (error instanceof StepLimitExceeded) {
      return { exit: "timeout", defects: [error.message], logs };
    }
    return {
      exit: "crash",
      defects: [error instanceof Error ? error.message : String(error)],
      logs,
    };
  }

  return executeWithTimeout(entryEffect, timeoutMs, logs);
}

async function executeWithTimeout(
  effect: AnyEffect,
  timeoutMs: number,
  logs: readonly string[],
): Promise<EffectRunExit> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const fiber = Effect.runFork(effect);
  const exitPromise = Effect.runPromise(Fiber.await(fiber));
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve("timeout");
    }, timeoutMs);
  });

  try {
    const winner = await Promise.race([exitPromise, timeoutPromise]);
    if (winner === "timeout" || timedOut) {
      await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
      return {
        exit: "timeout",
        defects: [`Timed out after ${timeoutMs}ms.`],
        logs,
      };
    }
    return exitToJson(winner, logs);
  } catch (error) {
    if (error instanceof StepLimitExceeded) {
      return { exit: "timeout", defects: [error.message], logs };
    }
    return {
      exit: "crash",
      defects: [error instanceof Error ? error.message : String(error)],
      logs,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function exitToJson(exit: Exit.Exit<unknown, unknown>, logs: readonly string[]): EffectRunExit {
  if (Exit.isSuccess(exit)) {
    return { exit: "success", value: toJsonValue(exit.value), logs };
  }

  const reasons = exit.cause.reasons;
  const errors: unknown[] = [];
  const defects: string[] = [];
  let interrupted = false;

  for (const reason of reasons) {
    if (reason._tag === "Fail") {
      errors.push(toJsonValue(reason.error));
    } else if (reason._tag === "Die") {
      const defect = reason.defect;
      if (defect instanceof StepLimitExceeded) {
        return { exit: "timeout", defects: [defect.message], logs };
      }
      if (defect instanceof RunnerCrash) {
        return { exit: "crash", defects: [defect.message], logs };
      }
      if (defect instanceof Error && defect.message.startsWith("Service not found:")) {
        return { exit: "crash", defects: [defect.message], logs };
      }
      defects.push(defect instanceof Error ? defect.message : String(defect));
    } else if (reason._tag === "Interrupt") {
      interrupted = true;
    }
  }

  return { exit: "failure", errors, defects, interrupted, logs };
}

class EffectInterpreter {
  private readonly info: CheckedEffectInfo;
  private readonly logs: string[];
  private readonly stepLimit: number;
  private steps = 0;

  private readonly effectDefs = new Map<string, JsonRecord>();
  private readonly functionDefs = new Map<string, JsonRecord>();
  private readonly valueDefs = new Map<string, JsonRecord>();
  private readonly layerDefs = new Map<string, JsonRecord>();
  private readonly serviceTags = new Map<string, DynamicServiceTag>();
  private readonly serviceValueMethods = new Map<string, ReadonlySet<string>>();
  private readonly externalServices: Readonly<Record<string, EffectServiceMock>>;

  private readonly evaluatedValues = new Map<string, unknown>();
  private readonly evaluatingValues = new Set<string>();
  private readonly builtLayers = new Map<string, AnyLayer>();

  constructor(
    declarations: readonly PackageableDeclaration[],
    info: CheckedEffectInfo,
    externalServices: Readonly<Record<string, EffectServiceMock>>,
    logs: string[],
    stepLimit: number,
  ) {
    this.info = info;
    this.externalServices = externalServices;
    this.logs = logs;
    this.stepLimit = stepLimit;

    for (const declaration of declarations) {
      if (!isRecord(declaration.payload)) continue;
      const payload = declaration.payload;
      const name = typeof payload["name"] === "string" ? payload["name"] : undefined;
      if (!name) continue;
      switch (payload["kind"]) {
        case "EffectDef":
          this.effectDefs.set(name, payload);
          break;
        case "FunctionDef":
          this.functionDefs.set(name, payload);
          break;
        case "ValueDef":
          this.valueDefs.set(name, payload);
          break;
        case "LayerDef":
          this.layerDefs.set(name, payload);
          break;
        case "ServiceDef": {
          this.serviceTags.set(name, Context.Service<unknown, Record<string, unknown>>(name));
          const valueMethods = new Set<string>();
          for (const [methodName, sig] of info.services.get(name) ?? []) {
            if (sig.value) valueMethods.add(methodName);
          }
          this.serviceValueMethods.set(name, valueMethods);
          break;
        }
        default:
          break;
      }
    }
  }

  private tick(): void {
    this.steps += 1;
    if (this.steps > this.stepLimit) {
      throw new StepLimitExceeded(this.stepLimit);
    }
  }

  private getServiceTag(name: string): DynamicServiceTag {
    let tag = this.serviceTags.get(name);
    if (!tag) {
      tag = Context.Service<unknown, Record<string, unknown>>(name);
      this.serviceTags.set(name, tag);
    }
    return tag;
  }

  private externalLayer(): AnyLayer | undefined {
    const entries = Object.entries(this.externalServices);
    if (entries.length === 0) return undefined;
    const layers = entries.map(([serviceName, impl]) => {
      const tag = this.getServiceTag(serviceName);
      const valueMethods = this.serviceValueMethods.get(serviceName) ?? new Set<string>();
      const wrapped: Record<string, unknown> = {};
      for (const [methodName, member] of Object.entries(impl)) {
        if (Effect.isEffect(member)) {
          wrapped[methodName] = member;
        } else if (typeof member === "function") {
          const fn = member as EffectServiceMockMethod;
          if (valueMethods.has(methodName)) {
            wrapped[methodName] = Effect.suspend(() => toEffectResult(fn()));
          } else {
            wrapped[methodName] = (...args: readonly unknown[]) =>
              Effect.suspend(() => toEffectResult(fn(...args)));
          }
        } else {
          wrapped[methodName] = Effect.succeed(member);
        }
      }
      return Layer.succeed(tag, wrapped) as unknown as AnyLayer;
    });
    return layers.length === 1
      ? layers[0]!
      : (Layer.mergeAll(...(layers as [AnyLayer, ...AnyLayer[]])) as unknown as AnyLayer);
  }

  buildEntry(entryName: string): AnyEffect {
    const ext = this.externalLayer();
    const wrapExternal = (eff: AnyEffect): AnyEffect =>
      ext ? (Effect.provide(eff, ext) as unknown as AnyEffect) : eff;

    const effDef = this.effectDefs.get(entryName);
    if (effDef) {
      const params = arrayItems(effDef["params"]);
      if (params.length > 0) {
        throw new RunnerCrash(
          `Entry '${entryName}' expects ${params.length} argument(s); call it in a zero-argument expression.`,
        );
      }
      return wrapExternal(this.evalEffect(effDef["body"], new Map()));
    }

    const valDef = this.valueDefs.get(entryName);
    if (valDef) {
      return wrapExternal(
        Effect.suspend(() => {
          const val = this.evalValue(valDef["value"], new Map());
          if (Effect.isEffect(val)) return val as unknown as AnyEffect;
          return Effect.succeed(val);
        }),
      );
    }

    if (this.functionDefs.has(entryName)) {
      throw new RunnerCrash(
        `Entry '${entryName}' is a function; invoke it with arguments rather than running its name directly.`,
      );
    }

    throw new RunnerCrash(`Unknown entry definition '${entryName}'.`);
  }

  private buildLayer(name: string): AnyLayer {
    const cached = this.builtLayers.get(name);
    if (cached) return cached;
    const def = this.layerDefs.get(name);
    if (!def) {
      throw new RunnerCrash(`Unknown layer '${name}'.`);
    }
    const impl = def["implementation"];
    if (!isRecord(impl)) {
      throw new RunnerCrash(`Layer '${name}' has no implementation.`);
    }
    let layer: AnyLayer;
    if (impl["kind"] === "Compose") {
      layer = this.evalLayerExpr(impl["layer"]);
    } else if (impl["kind"] === "Service") {
      layer = this.buildServiceLayer(impl);
    } else {
      throw new RunnerCrash(`Unsupported layer implementation '${String(impl["kind"])}' in '${name}'.`);
    }
    this.builtLayers.set(name, layer);
    return layer;
  }

  private evalLayerArg(expr: JsonValue | undefined, env: ReadonlyMap<string, unknown>): AnyLayer {
    if (isRecord(expr)) {
      const kind = expr["kind"];
      if (
        kind === "LayerRef" ||
        kind === "LayerMerge" ||
        kind === "LayerProvide" ||
        kind === "LayerProvideMerge"
      ) {
        return this.evalLayerExpr(expr);
      }
      if (kind === "List") {
        const items = arrayItems(expr["items"]);
        const head = isRecord(items[0]) && items[0]["kind"] === "Var" ? String(items[0]["name"]) : undefined;
        if (head === "layer-merge") {
          const layers = items.slice(1).map((item) => this.evalLayerArg(item, env));
          if (layers.length === 0) return Layer.empty as unknown as AnyLayer;
          if (layers.length === 1) return layers[0]!;
          return Layer.mergeAll(...(layers as [AnyLayer, ...AnyLayer[]])) as unknown as AnyLayer;
        }
        if (head === "layer-provide" || head === "layer-provide-merge") {
          const target = this.evalLayerArg(items[1], env);
          const deps = items.slice(2).map((item) => this.evalLayerArg(item, env));
          const depLayer: AnyLayer =
            deps.length === 0
              ? (Layer.empty as unknown as AnyLayer)
              : deps.length === 1
                ? deps[0]!
                : (Layer.mergeAll(...(deps as [AnyLayer, ...AnyLayer[]])) as unknown as AnyLayer);
          return (
            head === "layer-provide"
              ? Layer.provide(target, depLayer)
              : Layer.provideMerge(target, depLayer)
          ) as unknown as AnyLayer;
        }
      }
    }
    const val = this.evalValue(expr, env);
    if (!Layer.isLayer(val)) {
      throw new RunnerCrash("provide expects a Layer as its second argument.");
    }
    return val as unknown as AnyLayer;
  }

  private evalLayerExpr(expr: JsonValue | undefined): AnyLayer {
    if (!isRecord(expr)) {
      throw new RunnerCrash("Invalid layer expression.");
    }
    switch (expr["kind"]) {
      case "LayerRef":
        return this.buildLayer(String(expr["name"]));
      case "LayerMerge": {
        const layers = arrayItems(expr["layers"]).map((item) => this.evalLayerExpr(item));
        if (layers.length === 0) return Layer.empty as unknown as AnyLayer;
        if (layers.length === 1) return layers[0]!;
        return Layer.mergeAll(...(layers as [AnyLayer, ...AnyLayer[]])) as unknown as AnyLayer;
      }
      case "LayerProvide":
      case "LayerProvideMerge": {
        const target = this.evalLayerExpr(expr["layer"]);
        const deps = arrayItems(expr["dependencies"]).map((item) => this.evalLayerExpr(item));
        const depLayer: AnyLayer =
          deps.length === 0
            ? (Layer.empty as unknown as AnyLayer)
            : deps.length === 1
              ? deps[0]!
              : (Layer.mergeAll(...(deps as [AnyLayer, ...AnyLayer[]])) as unknown as AnyLayer);
        return (
          expr["kind"] === "LayerProvide"
            ? Layer.provide(target, depLayer)
            : Layer.provideMerge(target, depLayer)
        ) as unknown as AnyLayer;
      }
      default:
        throw new RunnerCrash(`Unsupported layer expression '${String(expr["kind"])}'.`);
    }
  }

  private buildServiceLayer(implementation: JsonRecord): AnyLayer {
    const serviceName = String(implementation["service"]);
    const tag = this.getServiceTag(serviceName);
    const setup = arrayItems(implementation["setup"]).filter(isRecord);
    const methods = arrayItems(implementation["methods"]).filter(isRecord);
    const valueMethods = this.serviceValueMethods.get(serviceName) ?? new Set<string>();

    return Layer.effect(
      tag,
      Effect.gen(
        function* (this: EffectInterpreter) {
          const capturedCtx = yield* Effect.context<never>();
          const env = new Map<string, unknown>();

          for (const binding of setup) {
            const bindingName = typeof binding["name"] === "string" ? binding["name"] : "_";
            const boundValue =
              binding["pure"] === true && isRecord(binding["value"]) && binding["value"]["kind"] === "Pure"
                ? this.evalValue(binding["value"]["value"], env)
                : yield* this.evalEffect(binding["value"], env);
            if (bindingName !== "_") env.set(bindingName, boundValue);
          }

          const impl: Record<string, unknown> = {};
          for (const method of methods) {
            const methodName = String(method["name"]);
            const paramNames = stringItems(method["params"]);
            const body = method["body"];
            const isValue = valueMethods.has(methodName);

            const runMethod = (callEnv: Map<string, unknown>): AnyEffect =>
              Effect.flatMap(Effect.context<never>(), (callCtx) =>
                Effect.provide(
                  this.evalEffect(body, callEnv),
                  Context.merge(callCtx, capturedCtx),
                ),
              ) as unknown as AnyEffect;

            if (isValue) {
              impl[methodName] = Effect.suspend(() => runMethod(new Map(env)));
            } else {
              impl[methodName] = (...args: readonly unknown[]) =>
                Effect.suspend(() => {
                  const callEnv = new Map(env);
                  for (let i = 0; i < paramNames.length; i++) {
                    const p = paramNames[i]!;
                    if (p !== "_") callEnv.set(p, args[i]);
                  }
                  return runMethod(callEnv);
                });
            }
          }

          return impl;
        }.bind(this),
      ),
    ) as unknown as AnyLayer;
  }

  private callOperation(name: string, args: readonly unknown[]): AnyEffect {
    const op = this.effectDefs.get(name);
    if (!op) {
      throw new RunnerCrash(`Unknown Effect operation '${name}'.`);
    }
    return Effect.suspend(() => {
      this.tick();
      const env = new Map<string, unknown>();
      const params = arrayItems(op["params"]);
      for (let i = 0; i < params.length; i++) {
        const param = params[i];
        const paramName = isRecord(param) && typeof param["name"] === "string" ? param["name"] : undefined;
        if (paramName && paramName !== "_") env.set(paramName, args[i]);
      }
      return this.evalEffect(op["body"], env);
    });
  }

  private callFunction(name: string, args: readonly unknown[]): unknown {
    const fn = this.functionDefs.get(name);
    if (!fn) {
      throw new RunnerCrash(`Unknown function '${name}'.`);
    }
    this.tick();
    const env = new Map<string, unknown>();
    const params = arrayItems(fn["params"]);
    for (let i = 0; i < params.length; i++) {
      const param = params[i];
      const paramName = isRecord(param) && typeof param["name"] === "string" ? param["name"] : undefined;
      if (paramName && paramName !== "_") env.set(paramName, args[i]);
    }
    return this.evalValue(fn["body"], env);
  }

  private evalTopLevelValue(name: string): unknown {
    if (this.evaluatedValues.has(name)) return this.evaluatedValues.get(name);
    const def = this.valueDefs.get(name);
    if (!def) {
      throw new RunnerCrash(`Unknown value '${name}'.`);
    }
    if (this.evaluatingValues.has(name)) {
      throw new RunnerCrash(`Cyclic constant definition '${name}'.`);
    }
    this.evaluatingValues.add(name);
    try {
      const value = this.evalValue(def["value"], new Map());
      this.evaluatedValues.set(name, value);
      return value;
    } finally {
      this.evaluatingValues.delete(name);
    }
  }

  private evalEffect(node: JsonValue | undefined, env: ReadonlyMap<string, unknown>): AnyEffect {
    return Effect.suspend(() => {
      this.tick();
      if (!isRecord(node)) {
        return Effect.succeed(node);
      }

      switch (node["kind"]) {
        case "Succeed":
          return Effect.succeed(this.evalValue(node["value"], env));
        case "Pure": {
          const val = this.evalValue(node["value"], env);
          return Effect.isEffect(val) ? (val as unknown as AnyEffect) : Effect.succeed(val);
        }
        case "Fail":
          return Effect.fail(this.evalValue(node["error"], env));
        case "OperationCall": {
          const opName = String(node["operation"]);
          const args = arrayItems(node["args"]).map((arg) => this.evalValue(arg, env));
          return this.callOperation(opName, args);
        }
        case "ServiceCall": {
          const serviceName = String(node["service"]);
          const methodName = String(node["method"]);
          const args = arrayItems(node["args"]).map((arg) => this.evalValue(arg, env));
          const isValue = node["value"] === true || (this.serviceValueMethods.get(serviceName)?.has(methodName) ?? false);
          const tag = this.getServiceTag(serviceName);
          return Effect.flatMap(tag, (service) => {
            const member = service[methodName];
            if (member === undefined) {
              return Effect.die(new RunnerCrash(`Service '${serviceName}' does not implement method '${methodName}'.`));
            }
            if (isValue) {
              return Effect.isEffect(member)
                ? (member as unknown as AnyEffect)
                : typeof member === "function"
                  ? toEffectResult((member as EffectServiceMockMethod)())
                  : Effect.succeed(member);
            }
            if (typeof member !== "function") {
              return Effect.die(new RunnerCrash(`Service member '${serviceName}.${methodName}' is not callable.`));
            }
            return toEffectResult((member as EffectServiceMockMethod)(...args));
          }) as unknown as AnyEffect;
        }
        case "Bind": {
          const boundName = typeof node["name"] === "string" ? node["name"] : "_";
          const first = this.evalEffect(node["value"], env);
          if (!isRecord(node["body"])) return first;
          return Effect.flatMap(first, (val) => {
            const nextEnv = new Map(env);
            if (boundName !== "_") nextEnv.set(boundName, val);
            return this.evalEffect(node["body"], nextEnv);
          });
        }
        case "Do":
        case "Let":
          return this.evalDoOrLet(node, env);
        case "If": {
          const cond = this.evalValue(node["condition"], env);
          return isTruthy(cond)
            ? this.evalEffect(node["then"], env)
            : this.evalEffect(node["else"], env);
        }
        case "When":
          return isTruthy(this.evalValue(node["condition"], env))
            ? this.evalEffect(node["body"], env)
            : Effect.void;
        case "Unless":
          return !isTruthy(this.evalValue(node["condition"], env))
            ? this.evalEffect(node["body"], env)
            : Effect.void;
        case "Cond": {
          for (const clause of arrayItems(node["clauses"])) {
            if (!isRecord(clause)) continue;
            if (isElseCondition(clause["condition"]) || isTruthy(this.evalValue(clause["condition"], env))) {
              return this.evalEffect(clause["body"], env);
            }
          }
          return Effect.void;
        }
        case "Match":
          return this.evalEffectMatch(node, env);
        case "Catch": {
          const errorType = String(node["errorType"]);
          const binding = String(node["binding"]);
          const handler = node["handler"];
          return Effect.catchIf(
            this.evalEffect(node["body"], env),
            (err): err is unknown => errorMatchesTag(err, errorType),
            (err) => {
              const nextEnv = new Map(env);
              if (binding !== "_") nextEnv.set(binding, err);
              return this.evalEffect(handler, nextEnv);
            },
          );
        }
        case "CatchAll": {
          const binding = String(node["binding"]);
          const handler = node["handler"];
          return Effect.catch(this.evalEffect(node["body"], env), (err) => {
            const nextEnv = new Map(env);
            if (binding !== "_") nextEnv.set(binding, err);
            return this.evalEffect(handler, nextEnv);
          });
        }
        case "CatchTags": {
          const handlers = arrayItems(node["handlers"]).filter(isRecord);
          return Effect.catch(this.evalEffect(node["body"], env), (err) => {
            for (const h of handlers) {
              const errorType = String(h["errorType"]);
              if (errorType === "_" || errorMatchesTag(err, errorType)) {
                const binding = String(h["binding"]);
                const nextEnv = new Map(env);
                if (binding !== "_") nextEnv.set(binding, err);
                return this.evalEffect(h["handler"], nextEnv);
              }
            }
            return Effect.fail(err);
          });
        }
        case "Handle": {
          let eff: AnyEffect = this.evalEffect(node["body"], env);
          for (const svcEntry of arrayItems(node["services"]).filter(isRecord)) {
            const serviceName = String(svcEntry["service"] ?? "");
            const tag = this.getServiceTag(serviceName);
            const valueMethods = this.serviceValueMethods.get(serviceName) ?? new Set<string>();
            const impl: Record<string, unknown> = {};
            for (const methodEntry of arrayItems(svcEntry["methods"]).filter(isRecord)) {
              const methodName = String(methodEntry["method"] ?? "");
              const paramNames = stringItems(methodEntry["params"]);
              const methodBody = methodEntry["body"];
              if (valueMethods.has(methodName)) {
                impl[methodName] = Effect.suspend(() => this.evalEffect(methodBody, env));
              } else {
                impl[methodName] = (...args: readonly unknown[]) =>
                  Effect.suspend(() => {
                    const callEnv = new Map(env);
                    for (let i = 0; i < paramNames.length; i++) {
                      const p = paramNames[i]!;
                      if (p !== "_") callEnv.set(p, args[i]);
                    }
                    return this.evalEffect(methodBody, callEnv);
                  });
              }
            }
            const prevEff = eff;
            eff = Effect.flatMap(Effect.context<never>(), (outerCtx) => {
              const existing = Context.getOption(outerCtx, tag);
              const merged = Option.isSome(existing) ? { ...existing.value, ...impl } : impl;
              return Effect.provideService(prevEff, tag, merged);
            }) as unknown as AnyEffect;
          }
          const errorHandlers = arrayItems(node["errors"]).filter(isRecord);
          if (errorHandlers.length > 0) {
            const prevEff = eff;
            eff = Effect.catch(prevEff, (err) => {
              for (const h of errorHandlers) {
                const errorType = String(h["errorType"]);
                if (errorType === "_" || errorMatchesTag(err, errorType)) {
                  const binding = String(h["binding"]);
                  const nextEnv = new Map(env);
                  if (binding !== "_") nextEnv.set(binding, err);
                  return this.evalEffect(h["handler"], nextEnv);
                }
              }
              return Effect.fail(err);
            }) as unknown as AnyEffect;
          }
          return eff;
        }
        case "Combinator":
          return this.evalCombinator(node, env);
        default:
          return Effect.die(
            new RunnerCrash(`Unsupported mechanics effect node: '${String(node["kind"])}'.`),
          );
      }
    });
  }

  private evalDoOrLet(node: JsonRecord, env: ReadonlyMap<string, unknown>): AnyEffect {
    const bindings = arrayItems(node["bindings"]).filter(isRecord);
    const body = node["body"];
    const forms = arrayItems(node["forms"]);

    return Effect.gen(
      function* (this: EffectInterpreter) {
        const scoped = new Map(env);
        for (const binding of bindings) {
          const name = typeof binding["name"] === "string" ? binding["name"] : "_";
          const val =
            binding["pure"] === true && isRecord(binding["value"]) && binding["value"]["kind"] === "Pure"
              ? this.evalValue(binding["value"]["value"], scoped)
              : yield* this.evalEffect(binding["value"], scoped);
          if (name !== "_") scoped.set(name, val);
        }
        if (isRecord(body)) {
          return yield* this.evalEffect(body, scoped);
        }
        let last: unknown = undefined;
        for (const form of forms) {
          last = yield* this.evalEffect(form, scoped);
        }
        return last;
      }.bind(this),
    ) as unknown as AnyEffect;
  }

  private evalEffectMatch(node: JsonRecord, env: ReadonlyMap<string, unknown>): AnyEffect {
    const subject = this.evalValue(node["value"], env);
    const shape = this.info.matches.get(node);
    const arms = arrayItems(node["arms"]).filter(isRecord);
    for (const arm of arms) {
      const matched = matchPattern(arm["pattern"], subject, shape);
      if (matched.ok) {
        const scoped = new Map(env);
        if (matched.binding && matched.binding !== "_") {
          scoped.set(matched.binding, matched.value);
        }
        return this.evalEffect(arm["body"], scoped);
      }
    }
    return Effect.die(new RunnerCrash("Non-exhaustive match at runtime."));
  }

  private evalCombinator(node: JsonRecord, env: ReadonlyMap<string, unknown>): AnyEffect {
    const name = String(node["name"]);
    const args = arrayItems(node["args"]);
    const option = (key: string): JsonValue | undefined => {
      for (const entry of arrayItems(node["options"])) {
        if (isRecord(entry) && entry["key"] === key) return entry["value"];
      }
      return undefined;
    };
    const concurrencyOption = (): { concurrency: number | "unbounded" } | undefined => {
      const setting = option("concurrency");
      if (setting === undefined) return undefined;
      const kw = keywordName(setting);
      if (kw === "unbounded") return { concurrency: "unbounded" };
      const val = this.evalValue(setting, env);
      return typeof val === "number" ? { concurrency: val } : undefined;
    };
    const evalCallback = (callbackNode: JsonValue | undefined): ((...cbArgs: readonly unknown[]) => AnyEffect) => {
      if (isRecord(callbackNode) && callbackNode["kind"] === "Lambda") {
        const params = stringItems(callbackNode["params"]);
        const body = callbackNode["body"];
        return (...cbArgs: readonly unknown[]) => {
          const scoped = new Map(env);
          for (let i = 0; i < params.length; i++) {
            const p = params[i]!;
            if (p !== "_") scoped.set(p, cbArgs[i]);
          }
          return this.evalEffect(body, scoped);
        };
      }
      const fn = this.evalValue(callbackNode, env);
      if (typeof fn === "function") {
        return (...cbArgs: readonly unknown[]) =>
          toEffectResult((fn as (...a: readonly unknown[]) => unknown)(...cbArgs));
      }
      throw new RunnerCrash(`Combinator '${name}' expected a callback.`);
    };

    switch (name) {
      case "provide": {
        const target = this.evalEffect(args[0], env);
        const layerVal = this.evalLayerArg(args[1], env);
        return Effect.provide(target, layerVal) as unknown as AnyEffect;
      }
      case "log": {
        const parts = args.map((arg) => this.evalValue(arg, env));
        return Effect.sync(() => {
          this.logs.push(parts.map(formatLogArg).join(" "));
          return undefined;
        });
      }
      case "ref-make":
        return Ref.make(this.evalValue(args[0], env)) as unknown as AnyEffect;
      case "ref-get":
        return Ref.get(this.evalValue(args[0], env) as Ref.Ref<unknown>) as unknown as AnyEffect;
      case "ref-set":
        return Ref.set(
          this.evalValue(args[0], env) as Ref.Ref<unknown>,
          this.evalValue(args[1], env),
        ) as unknown as AnyEffect;
      case "ref-update": {
        const ref = this.evalValue(args[0], env) as Ref.Ref<unknown>;
        const updater = this.evalValue(args[1], env) as (current: unknown) => unknown;
        return Ref.update(ref, updater) as unknown as AnyEffect;
      }
      case "all": {
        const collection = args[0];
        const conc = concurrencyOption();
        if (isRecord(collection) && collection["kind"] === "EffectRecord") {
          const record: Record<string, AnyEffect> = {};
          for (const entry of arrayItems(collection["entries"])) {
            if (!isRecord(entry)) continue;
            record[String(entry["key"])] = this.evalEffect(entry["value"], env);
          }
          return (conc ? Effect.all(record, conc) : Effect.all(record)) as unknown as AnyEffect;
        }
        const items = isRecord(collection) ? arrayItems(collection["items"]) : [];
        const effects = items.map((item) => this.evalEffect(item, env));
        return (conc ? Effect.all(effects, conc) : Effect.all(effects)) as unknown as AnyEffect;
      }
      case "for-each": {
        const items = this.evalValue(args[0], env) as readonly unknown[];
        const cb = evalCallback(args[1]);
        const conc = concurrencyOption();
        return (
          conc ? Effect.forEach(items, (item) => cb(item), conc) : Effect.forEach(items, (item) => cb(item))
        ) as unknown as AnyEffect;
      }
      case "race":
        return Effect.race(this.evalEffect(args[0], env), this.evalEffect(args[1], env)) as unknown as AnyEffect;
      case "fork":
        return Effect.forkChild(this.evalEffect(args[0], env)) as unknown as AnyEffect;
      case "join":
        return Fiber.join(this.evalValue(args[0], env) as Fiber.Fiber<unknown, unknown>) as unknown as AnyEffect;
      case "interrupt":
        return Fiber.interrupt(this.evalValue(args[0], env) as Fiber.Fiber<unknown, unknown>) as unknown as AnyEffect;
      case "sleep":
        return Effect.sleep(toDurationInput(this.evalValue(args[0], env))) as unknown as AnyEffect;
      case "timeout":
        return Effect.timeout(
          this.evalEffect(args[0], env),
          toDurationInput(this.evalValue(args[1], env)),
        ) as unknown as AnyEffect;
      case "retry":
      case "repeat": {
        const target = this.evalEffect(args[0], env);
        const timesNode = option("times");
        const scheduleNode = option("schedule");
        const policy: Record<string, unknown> = {};
        if (timesNode !== undefined) policy["times"] = this.evalValue(timesNode, env);
        if (scheduleNode !== undefined) policy["schedule"] = this.evalValue(scheduleNode, env);
        return (
          name === "retry"
            ? Effect.retry(target, policy as never)
            : Effect.repeat(target, policy as never)
        ) as unknown as AnyEffect;
      }
      case "map-error": {
        const mapper = this.evalValue(args[1], env) as (err: unknown) => unknown;
        return Effect.mapError(this.evalEffect(args[0], env), mapper) as unknown as AnyEffect;
      }
      case "or-else-succeed":
        return Effect.orElseSucceed(
          this.evalEffect(args[0], env),
          () => this.evalValue(args[1], env),
        ) as unknown as AnyEffect;
      case "or-die":
        return Effect.orDie(this.evalEffect(args[0], env)) as unknown as AnyEffect;
      case "option":
        return Effect.option(this.evalEffect(args[0], env)) as unknown as AnyEffect;
      case "result":
        return Effect.result(this.evalEffect(args[0], env)) as unknown as AnyEffect;
      case "scoped":
        return Effect.scoped(this.evalEffect(args[0], env) as never) as unknown as AnyEffect;
      case "acquire-release": {
        const acquire = this.evalEffect(args[0], env);
        const release = evalCallback(args[1]);
        return Effect.acquireRelease(acquire, (resource) =>
          Effect.orDie(release(resource)),
        ) as unknown as AnyEffect;
      }
      case "ensuring":
        return Effect.ensuring(
          this.evalEffect(args[0], env),
          Effect.orDie(this.evalEffect(args[1], env)),
        ) as unknown as AnyEffect;
      case "add-finalizer":
        return Effect.addFinalizer(() =>
          Effect.orDie(this.evalEffect(args[0], env)),
        ) as unknown as AnyEffect;
      case "config": {
        const key = String(this.evalValue(args[1], env));
        const fallback = option("default");
        if (fallback !== undefined) {
          return Effect.succeed(this.evalValue(fallback, env));
        }
        return Effect.fail({ _tag: "ConfigError", message: `Missing config key: ${key}` });
      }
      case "decode": {
        const raw = this.evalValue(args[1], env);
        return Effect.succeed(raw);
      }
      default:
        return Effect.die(new RunnerCrash(`Unsupported Effect combinator '${name}'.`));
    }
  }

  private evalValue(node: JsonValue | undefined, env: ReadonlyMap<string, unknown>): unknown {
    this.tick();
    if (!isRecord(node)) return node;
    if (isJsonNull(this.info, node)) return null;

    switch (node["kind"]) {
      case "Literal":
        return node["value"];
      case "Expr": {
        const kw = keywordName(node);
        if (kw !== undefined) return kw;
        const source = node["source"];
        if (isRecord(source)) {
          if (source["kind"] === "Number" || source["kind"] === "String" || source["kind"] === "Bool") {
            return source["value"];
          }
          if (source["kind"] === "Symbol" && typeof source["name"] === "string") {
            const sym = source["name"];
            return sym.startsWith(":") ? sym.slice(1) : sym;
          }
        }
        return source;
      }
      case "Var":
        return this.evalVar(String(node["name"]), env);
      case "Vector":
        return arrayItems(node["items"]).map((item) => this.evalValue(item, env));
      case "Record": {
        const out: Record<string, unknown> = {};
        for (const entry of arrayItems(node["entries"])) {
          if (!isRecord(entry)) continue;
          const k = recordKey(entry["key"]);
          const keyStr = k !== undefined ? k : String(this.evalValue(entry["key"], env));
          const value = this.evalValue(entry["value"], env);
          if (unwrapOptionalField(this.info, node, keyStr, entry["value"]) && Option.isOption(value)) {
            if (Option.isSome(value)) out[keyStr] = value.value;
          } else out[keyStr] = value;
        }
        return out;
      }
      case "Error": {
        const errorType = String(node["errorType"]);
        const payload = this.evalValue(node["payload"], env);
        return isRecord(payload as JsonValue)
          ? { _tag: errorType, ...(payload as Record<string, unknown>) }
          : { _tag: errorType, value: payload };
      }
      case "List":
        return this.evalApplication(node, env);
      default:
        throw new RunnerCrash(`Unsupported mechanics value node: '${String(node["kind"])}'.`);
    }
  }

  private evalVar(name: string, env: ReadonlyMap<string, unknown>): unknown {
    if (name === "nil") return undefined;
    if (name === "true") return true;
    if (name === "false") return false;
    if (name === "None" || name === "none") return Option.none();
    if (name.startsWith(":")) return name.slice(1);
    if (env.has(name)) return env.get(name);
    if (this.valueDefs.has(name)) return this.evalTopLevelValue(name);
    if (this.layerDefs.has(name)) return this.buildLayer(name);
    if (this.functionDefs.has(name)) {
      return (...args: readonly unknown[]) => this.callFunction(name, args);
    }
    if (this.effectDefs.has(name)) {
      const def = this.effectDefs.get(name)!;
      const params = arrayItems(def["params"]);
      return params.length === 0
        ? this.callOperation(name, [])
        : (...args: readonly unknown[]) => this.callOperation(name, args);
    }
    throw new RunnerCrash(`Unbound variable '${name}'.`);
  }

  private evalApplication(node: JsonRecord, env: ReadonlyMap<string, unknown>): unknown {
    const call = this.info.calls.get(node);
    const items = arrayItems(node["items"]);
    const args = items.slice(1);

    if (!call) {
      throw new RunnerCrash(`Unchecked application: ${JSON.stringify(items[0])}`);
    }

    switch (call.kind) {
      case "builtin":
        return this.evalBuiltin(call.name, args.map((arg) => this.evalValue(arg, env)));
      case "arithmetic":
        return this.evalArithmetic(call.operator, args.map((arg) => this.evalValue(arg, env)));
      case "equality": {
        const left = this.evalValue(args[0], env);
        const right = this.evalValue(args[1], env);
        const eq = deepEquals(left, right);
        return call.operator === "=" ? eq : !eq;
      }
      case "special":
        return this.evalSpecial(call.name, node, args, env);
      case "get": {
        const target = this.evalValue(args[0], env);
        if (call.access === "map") {
          const key = String(this.evalValue(args[1], env));
          if (target !== null && typeof target === "object" && Object.hasOwn(target, key)) {
            return Option.some((target as Record<string, unknown>)[key]);
          }
          return Option.none();
        }
        const field = recordKey(args[1]) ?? String(this.evalValue(args[1], env));
        const val =
          target !== null && typeof target === "object"
            ? (target as Record<string, unknown>)[field]
            : undefined;
        return call.access === "optional-field" ? Option.fromUndefinedOr(val) : val;
      }
      case "assoc": {
        const target = this.evalValue(args[0], env);
        const key =
          call.access === "map"
            ? String(this.evalValue(args[1], env))
            : (recordKey(args[1]) ?? String(this.evalValue(args[1], env)));
        const val = this.evalValue(args[2], env);
        if (unwrapOptionalField(this.info, node, key, args[2]) && Option.isOption(val)) {
          const copy = { ...(target as Record<string, unknown>) };
          if (Option.isSome(val)) copy[key] = val.value;
          else delete copy[key];
          return copy;
        }
        return { ...(target as Record<string, unknown>), [key]: val };
      }
      case "error": {
        const payload = this.evalValue(args[0], env);
        return payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? { _tag: call.name, ...(payload as Record<string, unknown>) }
          : { _tag: call.name, value: payload };
      }
      case "class": {
        const payload = this.evalValue(args[0], env);
        return payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? { ...(payload as Record<string, unknown>) }
          : payload;
      }
      case "brand":
      case "construct":
        return this.evalValue(args[0], env);
      case "tagged-constructor": {
        const payload = args.length > 0 ? this.evalValue(args[0], env) : {};
        return payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? { _tag: call.name, ...(payload as Record<string, unknown>) }
          : { _tag: call.name, value: payload };
      }
      case "stream":
        return this.evalStream(call.name, args.map((arg) => this.evalValue(arg, env)));
      case "function":
        return this.callFunction(call.name, args.map((arg) => this.evalValue(arg, env)));
      case "operation":
        return this.callOperation(call.name, args.map((arg) => this.evalValue(arg, env)));
      case "service": {
        const evaluatedArgs = args.map((arg) => this.evalValue(arg, env));
        const tag = this.getServiceTag(call.service);
        return Effect.flatMap(tag, (service) => {
          const member = service[call.method];
          if (typeof member !== "function") {
            return Effect.die(new RunnerCrash(`Service member '${call.service}.${call.method}' is not callable.`));
          }
          return toEffectResult((member as EffectServiceMockMethod)(...evaluatedArgs));
        });
      }
      case "local": {
        const callee = this.evalVar(call.name, env);
        if (typeof callee !== "function") {
          throw new RunnerCrash(`Local value '${call.name}' is not callable.`);
        }
        return (callee as (...a: readonly unknown[]) => unknown)(
          ...args.map((arg) => this.evalValue(arg, env)),
        );
      }
    }
  }

  private evalSpecial(
    name: string,
    node: JsonRecord,
    args: readonly JsonValue[],
    env: ReadonlyMap<string, unknown>,
  ): unknown {
    switch (name) {
      case "fn": {
        const params = isRecord(args[0]) ? arrayItems(args[0]["items"]) : [];
        const paramNames = params.map((p) => (isRecord(p) && typeof p["name"] === "string" ? p["name"] : "_"));
        const body = args[1];
        return (...callArgs: readonly unknown[]) => {
          const scoped = new Map(env);
          for (let i = 0; i < paramNames.length; i++) {
            const p = paramNames[i]!;
            if (p !== "_") scoped.set(p, callArgs[i]);
          }
          return this.evalValue(body, scoped);
        };
      }
      case "if":
        return isTruthy(this.evalValue(args[0], env))
          ? this.evalValue(args[1], env)
          : this.evalValue(args[2], env);
      case "cond": {
        for (let i = 0; i + 1 < args.length; i += 2) {
          if (isElseCondition(args[i]) || isTruthy(this.evalValue(args[i], env))) {
            return this.evalValue(args[i + 1], env);
          }
        }
        return undefined;
      }
      case "let": {
        const bindings = isRecord(args[0]) ? arrayItems(args[0]["items"]) : [];
        const scoped = new Map(env);
        for (let i = 0; i + 1 < bindings.length; i += 2) {
          const bindingNode = bindings[i];
          const bName = isRecord(bindingNode) && typeof bindingNode["name"] === "string" ? bindingNode["name"] : "_";
          const bVal = this.evalValue(bindings[i + 1], scoped);
          if (bName !== "_") scoped.set(bName, bVal);
        }
        return this.evalValue(args[1], scoped);
      }
      case "and": {
        let last: unknown = true;
        for (const item of args) {
          last = this.evalValue(item, env);
          if (!isTruthy(last)) return last;
        }
        return last;
      }
      case "or": {
        let last: unknown = false;
        for (const item of args) {
          last = this.evalValue(item, env);
          if (isTruthy(last)) return last;
        }
        return last;
      }
      case "str":
        return args
          .map((item) => {
            const v = this.evalValue(item, env);
            return v === undefined || v === null ? "" : String(v);
          })
          .join("");
      case "__dictionary":
      case "__float":
      case ":":
        return this.evalValue(args[0], env);
      case "some":
        return Option.some(this.evalValue(args[0], env));
      case "match": {
        const subject = this.evalValue(args[0], env);
        const shape = this.info.matches.get(node);
        for (let i = 1; i + 1 < args.length; i += 2) {
          const matched = matchPattern(args[i], subject, shape);
          if (matched.ok) {
            const scoped = new Map(env);
            if (matched.binding && matched.binding !== "_") {
              scoped.set(matched.binding, matched.value);
            }
            return this.evalValue(args[i + 1], scoped);
          }
        }
        throw new RunnerCrash("Non-exhaustive value match at runtime.");
      }
      default:
        throw new RunnerCrash(`Unsupported special form '${name}'.`);
    }
  }

  private evalArithmetic(operator: string, args: readonly unknown[]): number {
    const nums = args as readonly number[];
    switch (operator) {
      case "+":
        return nums.reduce((a, b) => a + b, 0);
      case "-":
        if (nums.length === 0) return 0;
        if (nums.length === 1) return -nums[0]!;
        return nums.slice(1).reduce((a, b) => a - b, nums[0]!);
      case "*":
        return nums.reduce((a, b) => a * b, 1);
      case "/":
        if (nums.length === 0) return 1;
        return nums.slice(1).reduce((a, b) => a / b, nums[0]!);
      case "max":
        return Math.max(...nums);
      case "min":
        return Math.min(...nums);
      default:
        throw new RunnerCrash(`Unsupported arithmetic operator '${operator}'.`);
    }
  }

  private evalBuiltin(name: string, args: readonly unknown[]): unknown {
    switch (name) {
      case "mod": {
        const a = args[0] as number;
        const b = args[1] as number;
        if (b === 0) throw new RunnerCrash("Division by zero in mod.");
        return a % b;
      }
      case "/":
        return (args[0] as number) / (args[1] as number);
      case "quot":
        return Math.trunc((args[0] as number) / (args[1] as number));
      case "<":
        return (args[0] as number) < (args[1] as number);
      case "<=":
        return (args[0] as number) <= (args[1] as number);
      case ">":
        return (args[0] as number) > (args[1] as number);
      case ">=":
        return (args[0] as number) >= (args[1] as number);
      case "not":
        return !isTruthy(args[0]);
      case "count":
        return (args[0] as string | readonly unknown[]).length;
      case "empty?":
        return (args[0] as readonly unknown[]).length === 0;
      case "map-indexed":
        return (args[1] as readonly unknown[]).map((x, i) => (args[0] as (v: unknown, index: number) => unknown)(x, i));
      case "filter-indexed":
        return (args[1] as readonly unknown[]).filter((x, i) => isTruthy((args[0] as (v: unknown, index: number) => unknown)(x, i)));
      case "map":
        return (args[1] as readonly unknown[]).map(args[0] as (x: unknown) => unknown);
      case "filter":
        return (args[1] as readonly unknown[]).filter((x) => isTruthy((args[0] as (v: unknown) => unknown)(x)));
      case "rest":
        return (args[0] as readonly unknown[]).slice(1);
      case "distinct": {
        const seen = new Set<unknown>();
        return (args[0] as readonly unknown[]).filter(item => {
          if (seen.has(item)) return false;
          seen.add(item);
          return true;
        });
      }
      case "reverse":
        return [...(args[0] as readonly unknown[])].reverse();
      case "sqrt":
        return Math.sqrt(args[0] as number);
      case "reduce":
        return (args[2] as readonly unknown[]).reduce(
          (acc, item) => (args[0] as (a: unknown, b: unknown) => unknown)(acc, item),
          args[1],
        );
      case "find":
        return Option.fromUndefinedOr(
          (args[1] as readonly unknown[]).find((x) => isTruthy((args[0] as (v: unknown) => unknown)(x))),
        );
      case "any?":
        return (args[1] as readonly unknown[]).some((x) => isTruthy((args[0] as (v: unknown) => unknown)(x)));
      case "every?":
        return (args[1] as readonly unknown[]).every((x) => isTruthy((args[0] as (v: unknown) => unknown)(x)));
      case "concat":
        return [...(args[0] as readonly unknown[]), ...(args[1] as readonly unknown[])];
      case "conj":
        return [...(args[0] as readonly unknown[]), args[1]];
      case "nth":
        return Option.fromUndefinedOr((args[0] as readonly unknown[])[args[1] as number]);
      case "first":
        return Option.fromUndefinedOr((args[0] as readonly unknown[])[0]);
      case "keys":
        return Object.keys(args[0] as Record<string, unknown>);
      case "vals":
        return Object.values(args[0] as Record<string, unknown>);
      case "dissoc": {
        const copy = { ...(args[0] as Record<string, unknown>) };
        delete copy[String(args[1])];
        return copy;
      }
      case "has-key?":
        return Object.hasOwn(args[0] as Record<string, unknown>, String(args[1]));
      case "upcase":
        return String(args[0]).toUpperCase();
      case "downcase":
        return String(args[0]).toLowerCase();
      case "trim":
        return String(args[0]).trim();
      case "starts-with?":
        return String(args[0]).startsWith(String(args[1]));
      case "ends-with?":
        return String(args[0]).endsWith(String(args[1]));
      case "includes?":
        return Array.isArray(args[0])
          ? args[0].some((x) => deepEquals(x, args[1]))
          : String(args[0]).includes(String(args[1]));
      case "split":
        return String(args[0]).split(String(args[1]));
      case "join":
        return (args[0] as readonly string[]).join(String(args[1]));
      case "get-or-else":
        return Option.getOrElse(args[0] as Option.Option<unknown>, () => args[1]);
      case "is-some":
        return Option.isSome(args[0] as Option.Option<unknown>);
      case "is-none":
        return Option.isNone(args[0] as Option.Option<unknown>);
      case "millis":
        return Duration.millis(args[0] as number);
      case "seconds":
        return Duration.seconds(args[0] as number);
      case "minutes":
        return Duration.minutes(args[0] as number);
      case "spaced":
        return Schedule.spaced(toDurationInput(args[0]));
      case "exponential":
        return Schedule.exponential(toDurationInput(args[0]));
      case "fixed":
        return Schedule.fixed(toDurationInput(args[0]));
      case "recurs":
        return Schedule.recurs(args[0] as number);
      case "jittered":
        return Schedule.jittered(args[0] as Schedule.Schedule<unknown, unknown, unknown>);
      case "iterate-while": {
        const [limit, initial, test, step] = args as [number, unknown, (s: unknown) => boolean, (s: unknown) => unknown];
        let state = initial;
        for (let i = 0; Number.isSafeInteger(limit) && i < limit && test(state); i++) state = step(state);
        return state;
      }
      case "sha256-hex": return sha256(String(args[0]));
      case "locale-language":
      case "locale-region": {
        try {
          const locale = new Intl.Locale(String(args[0]));
          return Option.fromUndefinedOr(name === "locale-language" ? locale.language : locale.region);
        } catch { return Option.none(); }
      }
      case "canonical-json": return encodeCanonicalData(args[0]);
      case "json-quote": return JSON.stringify(args[0]);
      case "replace-first": return String(args[0]).replace(String(args[1]), String(args[2]));
      case "regex-scan": {
        const flags = String(args[1]);
        try {
          const pattern = new RegExp(String(args[0]), flags.includes("g") ? flags : flags + "g");
          return Option.some(String(args[2]).match(pattern) ?? []);
        } catch { return Option.none(); }
      }
      case "regex-test": {
        try { return Option.some(new RegExp(String(args[0]), String(args[1])).test(String(args[2]))); }
        catch { return Option.none(); }
      }
      case "slice-text": return String(args[0]).slice(Number(args[1]), Number(args[2]));
      case "fold-json": {
        const [source, nil, text, num, flag, list, obj] = args as [string, unknown,
          (v: string) => unknown, (v: number) => unknown, (v: boolean) => unknown,
          (v: readonly unknown[]) => unknown, (v: Record<string, unknown>) => unknown];
        let tree: unknown;
        try { tree = JSON.parse(source); } catch { return Option.none(); }
        let valid = true;
        const visit = (v: unknown, depth: number): unknown => {
          if (depth > 512) { valid = false; return nil; }
          if (v === null) return nil;
          if (typeof v === "string") return text(v);
          if (typeof v === "boolean") return flag(v);
          if (typeof v === "number") {
            if (!Number.isFinite(v)) { valid = false; return nil; }
            return num(v);
          }
          if (Array.isArray(v)) return list(v.map(x => visit(x, depth + 1)));
          return obj(Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, visit(x, depth + 1)])));
        };
        const result = visit(tree, 0);
        return valid ? Option.some(result) : Option.none();
      }
      case "encode-uri-component": {
        try { return Option.some(encodeURIComponent(args[0] as string)); }
        catch { return Option.none(); }
      }
      case "parse-instant": {
        const text = args[0] as string;
        const ms = instantPattern.test(text) ? Date.parse(text) : NaN;
        return Number.isFinite(ms) ? Option.some(ms) : Option.none();
      }
      case "iso-instant": {
        const ms = args[0] as number;
        return Math.abs(ms) <= 8640000000000000 ? Option.some(new Date(ms).toISOString()) : Option.none();
      }
      case "finite-power": {
        const result = Math.pow(Number(args[0]), Number(args[1]));
        return Number.isFinite(result) ? Option.some(result) : Option.none();
      }
      case "finite-log10": {
        const [n] = args as [number];
        return Number.isFinite(n) && n > 0 ? Option.some(Math.log10(n)) : Option.none();
      }
      case "fixed-decimal": {
        const [n, digits] = args as [number, number];
        return Number.isFinite(n) && Number.isInteger(digits) && digits >= 0 && digits <= 100
          ? Option.some(n.toFixed(digits)) : Option.none();
      }
      case "compare-text": {
        const [a, b] = args as [string, string];
        return a < b ? -1 : a > b ? 1 : 0;
      }
      case "sort-with":
        return [...(args[1] as readonly unknown[])].sort(args[0] as (a: unknown, b: unknown) => number);
      case "parse-number": {
        const text = String(args[0]);
        const value = Number(text);
        return text.trim() !== "" && Number.isFinite(value) ? Option.some(value) : Option.none();
      }
      case "to-string":
        return String(args[0]);
      case "abs":
        return Math.abs(args[0] as number);
      case "round":
        return Math.floor((args[0] as number) + 0.5);
      case "ceil":
        return Math.ceil(args[0] as number);
      case "floor":
        return Math.floor(args[0] as number);
      case "sum":
        return (args[0] as readonly number[]).reduce((a, b) => a + b, 0);
      default:
        throw new RunnerCrash(`Unsupported builtin '${name}'.`);
    }
  }

  private evalStream(name: string, args: readonly unknown[]): unknown {
    switch (name) {
      case "stream-of":
        return Stream.fromIterable(args[0] as Iterable<unknown>);
      case "stream-range":
        return Stream.range(args[0] as number, args[1] as number);
      case "stream-map":
        return Stream.map(args[0] as Stream.Stream<unknown>, args[1] as (x: unknown) => unknown);
      case "stream-filter":
        return Stream.filter(args[0] as Stream.Stream<unknown>, (x) =>
          isTruthy((args[1] as (v: unknown) => unknown)(x)),
        );
      case "stream-take":
        return Stream.take(args[0] as Stream.Stream<unknown>, args[1] as number);
      case "stream-map-effect": {
        const fn = args[1] as (x: unknown) => unknown;
        const conc = args[2];
        return conc !== undefined
          ? Stream.mapEffect(
              args[0] as Stream.Stream<unknown>,
              (x) => toEffectResult(fn(x)),
              { concurrency: conc as number | "unbounded" },
            )
          : Stream.mapEffect(args[0] as Stream.Stream<unknown>, (x) => toEffectResult(fn(x)));
      }
      case "stream-run-collect":
        return Stream.runCollect(args[0] as Stream.Stream<unknown>);
      case "stream-run-fold":
        return Stream.runFold(
          args[0] as Stream.Stream<unknown>,
          () => args[1],
          args[2] as (acc: unknown, item: unknown) => unknown,
        );
      case "stream-run-for-each": {
        const fn = args[1] as (x: unknown) => unknown;
        return Stream.runForEach(args[0] as Stream.Stream<unknown>, (x) => toEffectResult(fn(x)));
      }
      default:
        throw new RunnerCrash(`Unsupported stream function '${name}'.`);
    }
  }
}

function matchPattern(
  patternNode: JsonValue | undefined,
  subject: unknown,
  shape: MatchShape | undefined,
): { readonly ok: boolean; readonly binding?: string | undefined; readonly value?: unknown } {
  const parsed = parsePattern(patternNode, shape?.kind);
  if (!parsed) return { ok: false };
  if (parsed.tag === "_") return { ok: true, binding: parsed.binding, value: subject };

  if (shape?.kind === "option" || Option.isOption(subject)) {
    const opt = subject as Option.Option<unknown>;
    if ((parsed.tag === "some" || parsed.tag === "Some") && Option.isSome(opt)) {
      return { ok: true, binding: parsed.binding, value: opt.value };
    }
    if ((parsed.tag === "none" || parsed.tag === "None") && Option.isNone(opt)) {
      return { ok: true };
    }
    return { ok: false };
  }

  if (shape?.kind === "result" || Result.isResult(subject)) {
    const res = subject as Result.Result<unknown, unknown>;
    if ((parsed.tag === "success" || parsed.tag === "Ok") && Result.isSuccess(res)) {
      return { ok: true, binding: parsed.binding, value: res.success };
    }
    if ((parsed.tag === "failure" || parsed.tag === "Err") && Result.isFailure(res)) {
      return { ok: true, binding: parsed.binding, value: res.failure };
    }
    return { ok: false };
  }

  if (shape?.kind === "tagged") {
    const tagField = shape.discriminator;
    if (
      subject !== null &&
      typeof subject === "object" &&
      (subject as Record<string, unknown>)[tagField] === parsed.tag
    ) {
      return { ok: true, binding: parsed.binding, value: subject };
    }
    return { ok: false };
  }

  const expected = parsed.value !== undefined ? parsed.value : parsed.tag;
  return deepEquals(subject, expected) ? { ok: true, binding: parsed.binding, value: subject } : { ok: false };
}

function errorMatchesTag(err: unknown, tag: string): boolean {
  if (err !== null && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (rec["_tag"] === tag) return true;
    if (err instanceof Error && err.name === tag) return true;
  }
  return false;
}

function isTruthy(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined;
}

function toEffectResult(value: unknown): AnyEffect {
  if (Effect.isEffect(value)) return value as unknown as AnyEffect;
  if (value instanceof Promise) {
    return Effect.tryPromise({
      try: () => value,
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    }) as unknown as AnyEffect;
  }
  return Effect.succeed(value);
}

function toDurationInput(value: unknown): Duration.Input {
  if (Duration.isDuration(value)) return value;
  if (typeof value === "number") return Duration.millis(value);
  return value as Duration.Input;
}

function deepEquals(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((v, i) => deepEquals(v, right[i]));
  }
  if (
    left !== null &&
    right !== null &&
    typeof left === "object" &&
    typeof right === "object" &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const lk = Object.keys(left as Record<string, unknown>);
    const rk = Object.keys(right as Record<string, unknown>);
    return (
      lk.length === rk.length &&
      lk.every(
        (k) =>
          Object.hasOwn(right, k) &&
          deepEquals((left as Record<string, unknown>)[k], (right as Record<string, unknown>)[k]),
      )
    );
  }
  return false;
}

function formatLogArg(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(toJsonValue(value));
  } catch {
    return String(value);
  }
}

function toJsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(
      JSON.stringify(value, (_key, v) =>
        typeof v === "bigint" ? v.toString() : v === undefined ? null : v,
      ) ?? "null",
    );
  } catch {
    return String(value);
  }
}
