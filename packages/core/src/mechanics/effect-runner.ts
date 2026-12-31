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
import {
  Clock,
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
  Schema,
  Stream,
} from "effect";
import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import { formaEquals, isFormaTruthy, sharedBuiltins } from "../builtins/shared.js";
import { authorNames } from "../diagnostic/diagnostic.js";
import {
  isElseCondition,
  keywordName,
  parsePattern,
  recordKey,
  type CheckedEffectInfo,
  type MatchShape,
} from "./checked-contract.js";
import {
  inlineBrands,
  isFiniteMapKey,
  isMechanicsSchemaKind,
  isMechanicsSchemaPrimitive,
  recursiveSchemaNames,
} from "./effect-schema.js";
import {
  createEffectJournalHeader,
  decodeTypedJournalValue,
  EffectJournalRuntime,
  encodeTypedJournalValue,
  parseEffectJournalJsonl,
  serializeEffectJournalJsonl,
  truncateEffectJournal,
  type EffectJournalOutcome,
  type EffectJournalRequest,
  type EffectServiceJournal,
  type ParkedWait,
  type StepIdentity,
} from "./effect-journal.js";
import { elaborateEffectProgram, type EffectProgramElaboration } from "./elaborate.js";
import type { EffectTestEntry, StepOverrideDescriptor } from "./effect-test-support.js";
import { isIntMType } from "./hm-projection.js";
import { arrayItems, isRecord, requirementService, stringItems } from "./types.js";

const DEFAULT_ENTRY = "__repl";
const DEFAULT_STEP_LIMIT = 100_000;
const DEFAULT_TIMEOUT_MS = 5_000;

export type EffectServiceMockMethod = (...args: readonly unknown[]) => unknown;
export type EffectServiceMock = Readonly<Record<string, unknown>>;

export type StepOutcomeOverride =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

export interface RunEffectProgramOptions {
  /** Entry definition name to execute; defaults to `"__repl"`. */
  readonly entry?: string;
  /** Optional named `(test "name" ...)` declaration to execute instead of `entry`. */
  readonly test?: string;
  /** Source identifier used for elaboration diagnostics; defaults to `"<program>"`. */
  readonly sourceId?: string;
  /** Maximum interpreter steps before returning `{ exit: "timeout", ... }`; defaults to `100_000`. */
  readonly stepLimit?: number;
  /** Wall-clock timeout in milliseconds; defaults to `5_000`. */
  readonly timeoutMs?: number;
  /** Optional externally-supplied service mocks keyed by service name. */
  readonly services?: Readonly<Record<string, EffectServiceMock>>;
  /** Optional service-call journal recording or replay configuration. */
  readonly journal?: EffectJournalRequest;
  /** Optional externally-supplied step outcomes keyed by `"name"` or `"name#occurrence"`. */
  readonly stepOutcomes?: Readonly<Record<string, StepOutcomeOverride>>;
  /**
   * Virtual clock mode for `sleep`, `timeout`, `retry` schedules, and `clock-now`.
   * - `true`: automatic (uses `"manual"` `TestClock` when the test calls `clock-advance`/`clock-set`, `"auto"` otherwise).
   * - `"auto"`: auto-advancing discrete-event virtual clock (completes long sleeps/timeouts/schedules immediately in virtual time).
   * - `"manual"`: manual Effect `TestClock` controlled by `clock-advance` / `clock-set`.
   * - `false` / `undefined`: live wall clock (defaults to `true` when `options.test` is set).
   */
  readonly virtualClock?: boolean | "auto" | "manual";
}

export interface EffectTestSummary {
  readonly name: string;
  readonly span?: { readonly sourceId: string; readonly startOffset: number; readonly endOffset: number };
}

/** List all tests discovered in an elaborated Effect program. */
export function listEffectTests(
  input: Pick<EffectProgramElaboration, "tests"> | readonly PackageableDeclaration[],
): readonly EffectTestSummary[] {
  if (!Array.isArray(input) && "tests" in input) {
    return (input.tests ?? []).map((t: EffectTestEntry) => ({ name: t.name, span: t.span }));
  }
  return [];
}

/**
 * Exit JSON object compatible with `EffectRunner` in `@forma-language/host/repl`
 * and `runGenerated` in `packages/host/src/cli/mcp-repl.ts`.
 */
export type EffectRunExit =
  | {
      readonly exit: "success";
      readonly value: unknown;
      readonly logs: readonly string[];
      readonly journal?: EffectServiceJournal;
    }
  | {
      readonly exit: "parked";
      readonly step?: StepIdentity;
      readonly wait: ParkedWait;
      readonly journal: EffectServiceJournal;
      readonly logs: readonly string[];
    }
  | {
      readonly exit: "failure";
      readonly errors: readonly unknown[];
      readonly defects: readonly string[];
      readonly interrupted: boolean;
      readonly logs: readonly string[];
      readonly journal?: EffectServiceJournal;
    }
  | {
      readonly exit: "timeout";
      readonly defects: readonly string[];
      readonly logs: readonly string[];
      readonly journal?: EffectServiceJournal;
    }
  | {
      readonly exit: "crash";
      readonly defects: readonly string[];
      readonly logs: readonly string[];
      readonly journal?: EffectServiceJournal;
    };

type JsonRecord = { readonly [key: string]: JsonValue };
type AnyEffect = Effect.Effect<unknown, unknown, never>;
type AnyLayer = Layer.Layer<never, unknown, never>;
type DynamicServiceTag = Context.Service<unknown, Record<string, unknown>>;

const CurrentStepTag = Context.Service<unknown, StepIdentity>("@forma/CurrentStep");
const StepCounterTag = Context.Service<unknown, Map<string, number>>("@forma/StepCounter");

class ParkedSignal {
  readonly step: StepIdentity | undefined;
  readonly wait: ParkedWait;
  readonly journal: EffectServiceJournal | undefined;
  constructor(step: StepIdentity | undefined, wait: ParkedWait, journal: EffectServiceJournal | undefined) {
    this.step = step;
    this.wait = wait;
    this.journal = journal;
  }
}

class JournalControlError {
  readonly payload: Record<string, unknown>;
  constructor(payload: Record<string, unknown>) {
    this.payload = payload;
  }
}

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
  elaboration: Pick<EffectProgramElaboration, "ok" | "declarations" | "check" | "tests" | "stepOverrides"> & {
    readonly diagnostics: readonly { readonly severity: string; readonly code?: string; readonly message: string }[];
  },
  options: RunEffectProgramOptions = {},
): Promise<EffectRunExit> {
  const matchedTest =
    options.test !== undefined
      ? elaboration.tests?.find((t) => t.name === options.test)
      : undefined;
  const resolvedTestEntry = matchedTest?.entryName;
  const entry = resolvedTestEntry ?? options.entry ?? DEFAULT_ENTRY;
  const resolvedClockMode: "live" | "auto" | "manual" =
    options.virtualClock === "manual"
      ? "manual"
      : options.virtualClock === "auto"
        ? "auto"
        : options.virtualClock === true || (options.virtualClock === undefined && options.test !== undefined)
          ? matchedTest?.usesManualClock
            ? "manual"
            : "auto"
          : "live";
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

  if (options.test !== undefined && !resolvedTestEntry) {
    return {
      exit: "crash",
      defects: [`Unknown Effect test '${options.test}'.`],
      logs,
    };
  }

  const check = elaboration.check;
  const externalServices = options.services ?? {};

  // Check static requirements on the entry definition before running so unprovided
  // services always produce a clean, actionable structured error.
  if (options.test === undefined) {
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
  }

  const rootJournal =
    options.journal?.mode === "record"
      ? new EffectJournalRuntime({
          recordHeader: createEffectJournalHeader(entry, options.sourceId ?? "<program>"),
        })
      : options.journal?.mode === "replay"
        ? new EffectJournalRuntime({
            ...(options.journal.record
              ? { recordHeader: createEffectJournalHeader(entry, options.sourceId ?? "<program>") }
              : {}),
            replay: {
              entries: options.journal.journal.entries,
              onExhausted: options.journal.onExhausted ?? "fail",
            },
          })
        : undefined;

  const virtualClockController =
    resolvedClockMode === "manual"
      ? makeVirtualClock("manual")
      : resolvedClockMode === "auto"
        ? makeVirtualClock("auto")
        : undefined;

  const interpreter = new EffectInterpreter(
    elaboration.declarations,
    check,
    externalServices,
    logs,
    stepLimit,
    entry,
    options.sourceId ?? "<program>",
    elaboration.stepOverrides ?? [],
    options.stepOutcomes ?? {},
    rootJournal,
    virtualClockController,
  );

  let entryEffect: AnyEffect;
  try {
    entryEffect = interpreter.buildEntry(entry);
    if (virtualClockController) {
      entryEffect = Effect.provideService(entryEffect, Clock.Clock, virtualClockController.clock) as unknown as AnyEffect;
    }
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

  return executeWithTimeout(entryEffect, timeoutMs, logs, rootJournal, entry, options.sourceId ?? "<program>");
}

async function executeWithTimeout(
  effect: AnyEffect,
  timeoutMs: number,
  logs: readonly string[],
  rootJournal: EffectJournalRuntime | undefined,
  entryName: string,
  sourceId: string,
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
    const snap = rootJournal?.snapshot();
    if (winner === "timeout" || timedOut) {
      await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
      return {
        exit: "timeout",
        defects: [`Timed out after ${timeoutMs}ms.`],
        logs,
        ...(snap ? { journal: snap } : {}),
      };
    }
    return exitToJson(winner, logs, snap, entryName, sourceId);
  } catch (error) {
    const snap = rootJournal?.snapshot();
    if (error instanceof StepLimitExceeded) {
      return { exit: "timeout", defects: [error.message], logs, ...(snap ? { journal: snap } : {}) };
    }
    return {
      exit: "crash",
      defects: [error instanceof Error ? error.message : String(error)],
      logs,
      ...(snap ? { journal: snap } : {}),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function exitToJson(
  exit: Exit.Exit<unknown, unknown>,
  logs: readonly string[],
  journal: EffectServiceJournal | undefined,
  entryName: string,
  sourceId: string,
): EffectRunExit {
  if (Exit.isSuccess(exit)) {
    return { exit: "success", value: toJsonValue(exit.value), logs, ...(journal ? { journal } : {}) };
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
      if (defect instanceof ParkedSignal) {
        return {
          exit: "parked",
          ...(defect.step ? { step: defect.step } : {}),
          wait: defect.wait,
          journal:
            defect.journal ??
            journal ?? {
              header: createEffectJournalHeader(entryName, sourceId),
              entries: [],
            },
          logs,
        };
      }
      if (defect instanceof JournalControlError) {
        errors.push(toJsonValue(defect.payload));
        continue;
      }
      if (defect instanceof StepLimitExceeded) {
        return { exit: "timeout", defects: [defect.message], logs, ...(journal ? { journal } : {}) };
      }
      if (defect instanceof RunnerCrash) {
        return { exit: "crash", defects: [defect.message], logs, ...(journal ? { journal } : {}) };
      }
      if (defect instanceof Error && defect.message.startsWith("Service not found:")) {
        return { exit: "crash", defects: [defect.message], logs, ...(journal ? { journal } : {}) };
      }
      defects.push(defect instanceof Error ? defect.message : String(defect));
    } else if (reason._tag === "Interrupt") {
      interrupted = true;
    }
  }

  return { exit: "failure", errors, defects, interrupted, logs, ...(journal ? { journal } : {}) };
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
  private readonly schemaDefs = new Map<string, { readonly kind: "SchemaDef" | "ClassDef" | "ErrorDef"; readonly schema: JsonValue }>();
  private readonly builtSchemas = new Map<string, Schema.Top>();
  private readonly buildingSchemas = new Set<string>();
  private schemaGraphReady = false;
  private rawSchemaMap = new Map<string, JsonValue>();
  private recursiveSchemas: ReadonlySet<string> = new Set();
  private readonly serviceTags = new Map<string, DynamicServiceTag>();
  private readonly serviceValueMethods = new Map<string, ReadonlySet<string>>();
  private readonly externalServices: Readonly<Record<string, EffectServiceMock>>;

  private readonly evaluatedValues = new Map<string, unknown>();
  private readonly evaluatingValues = new Set<string>();
  private readonly builtLayers = new Map<string, AnyLayer>();

  private readonly entryName: string;
  private readonly sourceId: string;
  private readonly stepOverridesMeta: readonly StepOverrideDescriptor[];
  private readonly stepOutcomes: Readonly<Record<string, StepOutcomeOverride>>;
  private readonly virtualClock: VirtualClockController | undefined;
  private readonly rootStepCounters = new Map<string, number>();
  private readonly journalStack: EffectJournalRuntime[] = [];
  private readonly activeJournalsById = new Map<number, EffectJournalRuntime>();
  private readonly completedJournalsById = new Map<number, EffectServiceJournal>();
  private readonly overrideStack: {
    readonly steps: ReadonlyMap<string, { readonly node: JsonValue; readonly env: ReadonlyMap<string, unknown> }>;
    readonly sleep?: { readonly param: string; readonly node: JsonValue; readonly env: ReadonlyMap<string, unknown> };
  }[] = [];
  private runtimeIdSeq = 0;

  constructor(
    declarations: readonly PackageableDeclaration[],
    info: CheckedEffectInfo,
    externalServices: Readonly<Record<string, EffectServiceMock>>,
    logs: string[],
    stepLimit: number,
    entryName: string,
    sourceId: string,
    stepOverridesMeta: readonly StepOverrideDescriptor[],
    stepOutcomes: Readonly<Record<string, StepOutcomeOverride>>,
    rootJournal: EffectJournalRuntime | undefined,
    virtualClock: VirtualClockController | undefined,
  ) {
    this.info = info;
    this.externalServices = externalServices;
    this.logs = logs;
    this.stepLimit = stepLimit;
    this.entryName = entryName;
    this.sourceId = sourceId;
    this.stepOverridesMeta = stepOverridesMeta;
    this.stepOutcomes = stepOutcomes;
    this.virtualClock = virtualClock;
    if (rootJournal) this.journalStack.push(rootJournal);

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
        case "SchemaDef":
        case "ClassDef":
        case "ErrorDef":
          this.schemaDefs.set(name, { kind: payload["kind"], schema: payload["schema"] ?? null });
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
    const wrapRoot = (eff: AnyEffect): AnyEffect => {
      const withStepCounter = Effect.provideService(eff, StepCounterTag, this.rootStepCounters) as unknown as AnyEffect;
      return ext ? (Effect.provide(withStepCounter, ext) as unknown as AnyEffect) : withStepCounter;
    };

    const effDef = this.effectDefs.get(entryName);
    if (effDef) {
      const params = arrayItems(effDef["params"]);
      if (params.length > 0) {
        throw new RunnerCrash(
          `Entry '${entryName}' expects ${params.length} argument(s); call it in a zero-argument expression.`,
        );
      }
      return wrapRoot(this.evalEffect(effDef["body"], new Map()));
    }

    const valDef = this.valueDefs.get(entryName);
    if (valDef) {
      return wrapRoot(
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
    if (name === "journal-truncate") {
      const raw = String(args[0] ?? "");
      const count = Number(args[1] ?? 0);
      const parsed = parseEffectJournalJsonl(raw);
      return serializeEffectJournalJsonl(truncateEffectJournal(parsed, count));
    }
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

  private activeReplayer(): EffectJournalRuntime | undefined {
    for (let i = this.journalStack.length - 1; i >= 0; i--) {
      if (this.journalStack[i]!.isReplaying) return this.journalStack[i]!;
    }
    return undefined;
  }

  private activeRecorders(): readonly EffectJournalRuntime[] {
    return this.journalStack.filter((j) => j.isRecording);
  }

  private resolveInternalErrorName(authorTag: string): string {
    if (this.info.errorFields.has(authorTag)) return authorTag;
    for (const key of this.info.errorFields.keys()) {
      if (authorNames(key) === authorTag) return key;
    }
    return authorTag;
  }

  private encodeDeclaredErrorOutcome(err: unknown): EffectJournalOutcome {
    const rec = err !== null && typeof err === "object" ? (err as Record<string, unknown>) : {};
    const rawTag = typeof rec["_tag"] === "string" ? rec["_tag"] : err instanceof Error ? err.name : "Error";
    const internalTag = this.resolveInternalErrorName(authorNames(rawTag));
    const fields = this.info.errorFields.get(internalTag);
    const value = fields
      ? encodeTypedJournalValue(
          rec,
          { kind: "struct", fields },
          this.info.env,
          this.info.errorFields,
        )
      : encodeTypedJournalValue(rec, undefined, this.info.env, this.info.errorFields);
    return {
      ok: false,
      error: {
        tag: authorNames(rawTag),
        value,
      },
    };
  }

  private decodeDeclaredErrorOutcome(tag: string, value: import("./effect-journal.js").EffectJournalValue): Record<string, unknown> {
    const internalTag = this.resolveInternalErrorName(tag);
    const fields = this.info.errorFields.get(internalTag);
    const decoded = fields
      ? decodeTypedJournalValue(value, { kind: "struct", fields }, this.info.env, this.info.errorFields)
      : decodeTypedJournalValue(value, undefined, this.info.env, this.info.errorFields);
    if (decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)) {
      return { _tag: internalTag, ...(decoded as Record<string, unknown>) };
    }
    return { _tag: internalTag, value: decoded };
  }

  private evalServiceCall(
    serviceName: string,
    methodName: string,
    args: readonly unknown[],
    isValue: boolean,
    span: JsonValue | undefined,
  ): AnyEffect {
    const authorService = authorNames(serviceName);
    const sig = this.info.services.get(serviceName)?.get(methodName);
    const tag = this.getServiceTag(serviceName);

    return Effect.flatMap(Effect.context<never>(), (ctx) => {
      const stepOpt = Context.getOption(ctx, CurrentStepTag);
      const currentStep = Option.isSome(stepOpt) ? stepOpt.value : undefined;

      const replayer = this.activeReplayer();
      const recorders = this.activeRecorders();
      const needsJournal = replayer !== undefined || recorders.length > 0;
      const encodedArgs = needsJournal
        ? args.map((arg, i) =>
            encodeTypedJournalValue(arg, sig?.params[i]?.type, this.info.env, this.info.errorFields),
          )
        : [];

      if (replayer) {
        const match = replayer.matchReplay(authorService, methodName, currentStep, encodedArgs, span);
        if (match.action === "fail") {
          return Effect.die(new JournalControlError(match.error));
        }
        if (match.action === "replay") {
          // Propagate replayed entry into any enclosing recording runtimes (e.g. run-parkable).
          for (const rec of recorders) {
            if (rec !== replayer) {
              rec.recordCall(authorService, methodName, currentStep, encodedArgs, match.entry.outcome);
            }
          }
          const outcome = match.entry.outcome;
          if (outcome.ok) {
            const decoded = decodeTypedJournalValue(
              outcome.value,
              sig?.effect.success,
              this.info.env,
              this.info.errorFields,
            );
            return Effect.succeed(decoded);
          }
          return Effect.fail(this.decodeDeclaredErrorOutcome(outcome.error.tag, outcome.error.value));
        }
      }

      const liveCall = Effect.flatMap(tag, (service) => {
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

      if (recorders.length === 0) return liveCall;

      return Effect.tapError(
        Effect.tap(liveCall, (resultValue) =>
          Effect.sync(() => {
            const encodedVal = encodeTypedJournalValue(
              resultValue,
              sig?.effect.success,
              this.info.env,
              this.info.errorFields,
            );
            const outcome: EffectJournalOutcome = { ok: true, value: encodedVal };
            for (const rec of recorders) {
              rec.recordCall(authorService, methodName, currentStep, encodedArgs, outcome);
            }
          }),
        ),
        (err) =>
          Effect.sync(() => {
            if (err instanceof ParkedSignal || err instanceof JournalControlError) return;
            const outcome = this.encodeDeclaredErrorOutcome(err);
            for (const rec of recorders) {
              rec.recordCall(authorService, methodName, currentStep, encodedArgs, outcome);
            }
          }),
      ) as unknown as AnyEffect;
    }) as unknown as AnyEffect;
  }

  private parkWithWait(wait: ParkedWait): AnyEffect {
    return Effect.flatMap(Effect.context<never>(), (ctx) => {
      const stepOpt = Context.getOption(ctx, CurrentStepTag);
      const step = Option.isSome(stepOpt) ? stepOpt.value : undefined;
      const recorders = this.activeRecorders();
      const topRecorder = recorders.at(-1);
      return Effect.die(new ParkedSignal(step, wait, topRecorder?.snapshot()));
    }) as unknown as AnyEffect;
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
          if (opName === "__test_is") {
            return isFormaTruthy(args[0])
              ? Effect.void
              : Effect.fail(makeTestAssertion("expected true, actual false", node["span"], { actual: false, expected: true }));
          }
          if (opName === "__test_eq") {
            return formaEquals(args[0], args[1])
              ? Effect.void
              : Effect.fail(
                  makeTestAssertion(
                    `expected ${formatAssertionValue(args[1])}, actual ${formatAssertionValue(args[0])}`,
                    node["span"],
                    { actual: toJsonValue(args[0]), expected: toJsonValue(args[1]) },
                  ),
                );
          }
          if (opName === "__test_neq") {
            return !formaEquals(args[0], args[1])
              ? Effect.void
              : Effect.fail(
                  makeTestAssertion(
                    `expected value not equal to ${formatAssertionValue(args[1])}`,
                    node["span"],
                    { actual: toJsonValue(args[0]), unexpected: toJsonValue(args[1]) },
                  ),
                );
          }
          if (opName === "__test_subset") {
            return isSubsetMatch(args[0], args[1])
              ? Effect.void
              : Effect.fail(
                  makeTestAssertion(
                    `expected subset ${formatAssertionValue(args[1])}, actual ${formatAssertionValue(args[0])}`,
                    node["span"],
                    { actual: toJsonValue(args[0]), expected: toJsonValue(args[1]) },
                  ),
                );
          }
          if (opName === "__test_expected_fail") {
            const tag = String(args[0] ?? "Error");
            return Effect.fail(
              makeTestAssertion(
                `expected failure ${tag}, got success ${formatAssertionValue(args[1])}`,
                node["span"],
                { expectedError: tag, actualValue: toJsonValue(args[1]) },
              ),
            );
          }
          if (opName === "__test_journal_begin") {
            return Effect.sync(() => {
              const id = ++this.runtimeIdSeq;
              const rt = new EffectJournalRuntime({
                recordHeader: createEffectJournalHeader(this.entryName, this.sourceId),
              });
              this.activeJournalsById.set(id, rt);
              this.journalStack.push(rt);
              return id;
            });
          }
          if (opName === "__test_journal_pop") {
            return Effect.sync(() => {
              const id = Number(args[0]);
              const rt = this.activeJournalsById.get(id);
              if (rt) {
                this.activeJournalsById.delete(id);
                const idx = this.journalStack.lastIndexOf(rt);
                if (idx >= 0) this.journalStack.splice(idx, 1);
                const snap = rt.snapshot();
                if (snap) this.completedJournalsById.set(id, snap);
              }
              return undefined;
            });
          }
          if (opName === "__test_journal_finish") {
            return Effect.sync(() => {
              const id = Number(args[0]);
              const snap =
                this.completedJournalsById.get(id) ?? {
                  header: createEffectJournalHeader(this.entryName, this.sourceId),
                  entries: [],
                };
              this.completedJournalsById.delete(id);
              return serializeEffectJournalJsonl(snap);
            });
          }
          if (opName === "__test_replay_begin") {
            return Effect.sync(() => {
              const id = ++this.runtimeIdSeq;
              const parsed = parseEffectJournalJsonl(String(args[0] ?? ""));
              const onExhausted = String(args[1]) === "live" ? "live" : "fail";
              const rt = new EffectJournalRuntime({
                replay: { entries: parsed.entries, onExhausted },
              });
              this.activeJournalsById.set(id, rt);
              this.journalStack.push(rt);
              return id;
            });
          }
          if (opName === "__test_replay_pop") {
            return Effect.sync(() => {
              const id = Number(args[0]);
              const rt = this.activeJournalsById.get(id);
              if (rt) {
                this.activeJournalsById.delete(id);
                const idx = this.journalStack.lastIndexOf(rt);
                if (idx >= 0) this.journalStack.splice(idx, 1);
              }
              return undefined;
            });
          }
          if (opName === "__test_park_duration") {
            const d = toDurationInput(args[0]);
            const ms = Duration.isDuration(d) ? Math.trunc(Duration.toMillis(d)) : Math.trunc(Number(args[0] ?? 0));
            return this.parkWithWait({ kind: "duration", ms });
          }
          if (opName === "__test_park_until") {
            return this.parkWithWait({ kind: "until", timestamp: Math.trunc(Number(args[0] ?? 0)) });
          }
          if (opName === "__test_park_event") {
            return this.parkWithWait({ kind: "event", event: String(args[0] ?? "") });
          }
          if (opName === "__test_clock_advance") {
            if (!this.virtualClock) {
              return Effect.die(new RunnerCrash("clock-advance requires virtualClock mode."));
            }
            const dur = toDurationInput(args[0]);
            return this.virtualClock.advance(dur);
          }
          if (opName === "__test_clock_set") {
            if (!this.virtualClock) {
              return Effect.die(new RunnerCrash("clock-set requires virtualClock mode."));
            }
            const ts = Math.trunc(Number(args[0] ?? 0));
            return this.virtualClock.setTime(ts);
          }
          return this.callOperation(opName, args);
        }
        case "Step": {
          const stepName = String(node["name"]);
          return Effect.flatMap(Effect.context<never>(), (ctx) => {
            const counterOpt = Context.getOption(ctx, StepCounterTag);
            const counters = Option.isSome(counterOpt) ? counterOpt.value : this.rootStepCounters;
            const occurrence = counters.get(stepName) ?? 0;
            counters.set(stepName, occurrence + 1);
            const stepId: StepIdentity = { name: stepName, occurrence };

            const exactKey = `${stepName}#${occurrence}`;
            for (let i = this.overrideStack.length - 1; i >= 0; i--) {
              const frame = this.overrideStack[i]!;
              const ov = frame.steps.get(exactKey) ?? frame.steps.get(stepName);
              if (ov) {
                return Effect.provideService(this.evalEffect(ov.node, ov.env), CurrentStepTag, stepId);
              }
            }

            const extOv = this.stepOutcomes[exactKey] ?? this.stepOutcomes[stepName];
            if (extOv) {
              return extOv.ok ? Effect.succeed(extOv.value) : Effect.fail(extOv.error);
            }

            return Effect.provideService(this.evalEffect(node["body"], env), CurrentStepTag, stepId);
          }) as unknown as AnyEffect;
        }
        case "ServiceCall": {
          const serviceName = String(node["service"]);
          const methodName = String(node["method"]);
          const args = arrayItems(node["args"]).map((arg) => this.evalValue(arg, env));
          const isValue = node["value"] === true || (this.serviceValueMethods.get(serviceName)?.has(methodName) ?? false);
          return this.evalServiceCall(serviceName, methodName, args, isValue, node["span"]);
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
          return isFormaTruthy(cond)
            ? this.evalEffect(node["then"], env)
            : this.evalEffect(node["else"], env);
        }
        case "When":
          return isFormaTruthy(this.evalValue(node["condition"], env))
            ? this.evalEffect(node["body"], env)
            : Effect.void;
        case "Unless":
          return !isFormaTruthy(this.evalValue(node["condition"], env))
            ? this.evalEffect(node["body"], env)
            : Effect.void;
        case "Cond": {
          for (const clause of arrayItems(node["clauses"])) {
            if (!isRecord(clause)) continue;
            if (isElseCondition(clause["condition"]) || isFormaTruthy(this.evalValue(clause["condition"], env))) {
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

    const firstVal = bindings[0]?.["value"];
    if (isRecord(firstVal) && firstVal["kind"] === "OperationCall") {
      const firstOp = String(firstVal["operation"]);

      // `journal-record` and `journal-replay` start fresh step-occurrence counters for the run.
      if (firstOp === "__test_journal_begin" || firstOp === "__test_replay_begin") {
        const innerGen = this.evalDoOrLetBody(bindings, body, forms, env);
        return Effect.provideService(innerGen, StepCounterTag, new Map<string, number>()) as unknown as AnyEffect;
      }

      // `run-parkable`: records journal up to park and catches ParkedSignal into a structured ParkOutcome.
      if (firstOp === "__test_park_begin") {
        const ensuringNode = bindings[1]?.["value"];
        const innerNode =
          isRecord(ensuringNode) && ensuringNode["kind"] === "Combinator"
            ? arrayItems(ensuringNode["args"])[0]
            : ensuringNode;
        return Effect.suspend(() => {
          const rt = new EffectJournalRuntime({
            recordHeader: createEffectJournalHeader(this.entryName, this.sourceId),
          });
          this.journalStack.push(rt);
          const pop = Effect.sync(() => {
            const idx = this.journalStack.lastIndexOf(rt);
            if (idx >= 0) this.journalStack.splice(idx, 1);
          });
          const runInner = Effect.provideService(
            Effect.ensuring(this.evalEffect(innerNode, env), pop),
            StepCounterTag,
            new Map<string, number>(),
          );
          return Effect.flatMap(Effect.exit(runInner), (exit) => {
            if (Exit.isSuccess(exit)) {
              const snap = rt.snapshot() ?? {
                header: createEffectJournalHeader(this.entryName, this.sourceId),
                entries: [],
              };
              return Effect.succeed({
                status: "completed",
                value: Option.some(exit.value),
                step: "",
                occurrence: -1,
                wait: { kind: "none", ms: 0, timestamp: 0, event: "" },
                journal: serializeEffectJournalJsonl(snap),
              });
            }
            for (const reason of exit.cause.reasons) {
              if (reason._tag === "Die" && reason.defect instanceof ParkedSignal) {
                const parked = reason.defect;
                const snap =
                  parked.journal ??
                  rt.snapshot() ?? {
                    header: createEffectJournalHeader(this.entryName, this.sourceId),
                    entries: [],
                  };
                return Effect.succeed({
                  status: "parked",
                  value: Option.none(),
                  step: parked.step?.name ?? "",
                  occurrence: parked.step?.occurrence ?? -1,
                  wait: formatParkWaitRecord(parked.wait),
                  journal: serializeEffectJournalJsonl(snap),
                });
              }
            }
            return Effect.failCause(exit.cause);
          });
        }) as unknown as AnyEffect;
      }

      // `handle` with `(step ...)` or `(sleep ...)` override clauses.
      if (firstOp === "__test_override_begin") {
        const arg0 = arrayItems(firstVal["args"])[0];
        const scopeId =
          isRecord(arg0) && arg0["kind"] === "Literal" && typeof arg0["value"] === "string" ? arg0["value"] : "";
        const ensuringNode = bindings[1]?.["value"];
        const ifNode =
          isRecord(ensuringNode) && ensuringNode["kind"] === "Combinator"
            ? arrayItems(ensuringNode["args"])[0]
            : undefined;
        const mainNode = isRecord(ifNode) && ifNode["kind"] === "If" ? ifNode["then"] : undefined;
        const deadDo = isRecord(ifNode) && ifNode["kind"] === "If" ? ifNode["else"] : undefined;
        const deadBindings =
          isRecord(deadDo) && deadDo["kind"] === "Do"
            ? arrayItems(deadDo["bindings"]).filter(isRecord)
            : [];

        const stepMap = new Map<string, { readonly node: JsonValue; readonly env: ReadonlyMap<string, unknown> }>();
        let sleepOverride:
          | { readonly param: string; readonly node: JsonValue; readonly env: ReadonlyMap<string, unknown> }
          | undefined;

        for (const desc of this.stepOverridesMeta) {
          if (desc.scopeId !== scopeId) continue;
          const rawNode = deadBindings[desc.index]?.["value"];
          if (rawNode === undefined) continue;
          if (desc.kind === "step" && desc.stepName) {
            const key = desc.occurrence !== undefined ? `${desc.stepName}#${desc.occurrence}` : desc.stepName;
            stepMap.set(key, { node: rawNode, env });
          } else if (desc.kind === "sleep") {
            const param = desc.sleepParam ?? "_";
            const unwrapped =
              param !== "_" &&
              isRecord(rawNode) &&
              (rawNode["kind"] === "Let" || rawNode["kind"] === "Do") &&
              rawNode["body"] !== undefined
                ? rawNode["body"]
                : rawNode;
            sleepOverride = { param, node: unwrapped, env };
          }
        }

        return Effect.flatMap(Effect.context<never>(), (ctx) => {
          const frame = { steps: stepMap, ...(sleepOverride ? { sleep: sleepOverride } : {}) };
          this.overrideStack.push(frame);
          const pop = Effect.sync(() => {
            const idx = this.overrideStack.lastIndexOf(frame);
            if (idx >= 0) this.overrideStack.splice(idx, 1);
          });
          const eff = Effect.ensuring(this.evalEffect(mainNode, env), pop);
          const inStep = Option.isSome(Context.getOption(ctx, CurrentStepTag));
          if (!inStep && this.journalStack.length === 0) {
            return Effect.provideService(eff, StepCounterTag, new Map<string, number>());
          }
          return eff;
        }) as unknown as AnyEffect;
      }
    }

    return this.evalDoOrLetBody(bindings, body, forms, env);
  }

  private evalDoOrLetBody(
    bindings: readonly JsonRecord[],
    body: JsonValue | undefined,
    forms: readonly JsonValue[],
    env: ReadonlyMap<string, unknown>,
  ): AnyEffect {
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
      case "sleep": {
        const durVal = this.evalValue(args[0], env);
        const dur = toDurationInput(durVal);
        const durationObj = Duration.isDuration(dur) ? dur : Duration.millis(Number(durVal ?? 0));
        for (let i = this.overrideStack.length - 1; i >= 0; i--) {
          const sleepOv = this.overrideStack[i]!.sleep;
          if (sleepOv) {
            const callEnv = new Map(sleepOv.env);
            if (sleepOv.param !== "_") {
              callEnv.set(sleepOv.param, durationObj);
            }
            return this.evalEffect(sleepOv.node, callEnv);
          }
        }
        const ms = Math.max(0, Math.trunc(Duration.toMillis(durationObj)));
        return Effect.flatMap(Effect.context<never>(), (ctx) => {
          const stepOpt = Context.getOption(ctx, CurrentStepTag);
          const currentStep = Option.isSome(stepOpt) ? stepOpt.value : undefined;
          const replayer = this.activeReplayer();
          const recorders = this.activeRecorders();
          const encodedArgs: readonly import("./effect-journal.js").EffectJournalValue[] = [{ kind: "int", value: ms }];
          if (replayer) {
            const match = replayer.matchReplay("Clock", "sleep", currentStep, encodedArgs, node["span"]);
            if (match.action === "fail") {
              return Effect.die(new JournalControlError(match.error));
            }
            if (match.action === "replay") {
              for (const rec of recorders) {
                if (rec !== replayer) {
                  rec.recordCall("Clock", "sleep", currentStep, encodedArgs, match.entry.outcome);
                }
              }
              return Effect.void;
            }
          }
          const liveSleep = Effect.sleep(durationObj) as unknown as AnyEffect;
          if (recorders.length === 0) return liveSleep;
          return Effect.tap(liveSleep, () =>
            Effect.sync(() => {
              const outcome: EffectJournalOutcome = { ok: true, value: { kind: "nil" } };
              for (const rec of recorders) {
                rec.recordCall("Clock", "sleep", currentStep, encodedArgs, outcome);
              }
            }),
          ) as unknown as AnyEffect;
        }) as unknown as AnyEffect;
      }
      case "clock-now": {
        return Effect.flatMap(Effect.context<never>(), (ctx) => {
          const stepOpt = Context.getOption(ctx, CurrentStepTag);
          const currentStep = Option.isSome(stepOpt) ? stepOpt.value : undefined;
          const replayer = this.activeReplayer();
          const recorders = this.activeRecorders();
          if (replayer) {
            const match = replayer.matchReplay("Clock", "now", currentStep, [], node["span"]);
            if (match.action === "fail") {
              return Effect.die(new JournalControlError(match.error));
            }
            if (match.action === "replay") {
              for (const rec of recorders) {
                if (rec !== replayer) {
                  rec.recordCall("Clock", "now", currentStep, [], match.entry.outcome);
                }
              }
              const val = match.entry.outcome.ok && match.entry.outcome.value.kind === "int"
                ? match.entry.outcome.value.value
                : 0;
              return Effect.succeed(val);
            }
          }
          return Effect.flatMap(Clock.currentTimeMillis, (rawMs) => {
            const ms = Math.trunc(rawMs);
            if (recorders.length > 0) {
              const outcome: EffectJournalOutcome = { ok: true, value: { kind: "int", value: ms } };
              for (const rec of recorders) {
                rec.recordCall("Clock", "now", currentStep, [], outcome);
              }
            }
            return Effect.succeed(ms);
          });
        }) as unknown as AnyEffect;
      }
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
        const schemaNode =
          args[0] === undefined || args[0] === null
            ? undefined
            : isRecord(args[0]) && args[0]["kind"] === "TypeArg"
              ? args[0]["type"]
              : args[0];
        const runtimeSchema = this.resolveDecodeSchema(schemaNode);
        const raw = this.evalValue(args[1], env);
        return Schema.decodeUnknownEffect(runtimeSchema as Schema.Codec<unknown, unknown>)(raw) as unknown as AnyEffect;
      }
      default:
        return Effect.die(new RunnerCrash(`Unsupported Effect combinator '${name}'.`));
    }
  }

  private ensureSchemaGraph(): void {
    if (this.schemaGraphReady) return;
    this.schemaGraphReady = true;
    const allSchemas: JsonValue[] = [];
    for (const entry of this.schemaDefs.values()) allSchemas.push(entry.schema);
    for (const brand of inlineBrands(allSchemas)) {
      if (!this.schemaDefs.has(brand.name)) {
        this.schemaDefs.set(brand.name, { kind: "SchemaDef", schema: brand.schema });
      }
    }
    const schemaOnly: { readonly name: string; readonly schema: JsonValue }[] = [];
    for (const [name, entry] of this.schemaDefs) {
      this.rawSchemaMap.set(name, entry.schema);
      if (entry.kind === "SchemaDef") schemaOnly.push({ name, schema: entry.schema });
    }
    this.recursiveSchemas = recursiveSchemaNames(schemaOnly);
  }

  private resolveDecodeSchema(node: JsonValue | undefined): Schema.Top {
    this.ensureSchemaGraph();
    return this.buildRuntimeSchema(node, false);
  }

  private resolveNamedSchema(name: string): Schema.Top {
    const cached = this.builtSchemas.get(name);
    if (cached) return cached;
    const entry = this.schemaDefs.get(name);
    if (!entry) {
      throw new RunnerCrash(`Unknown schema '${name}' in decode.`);
    }
    this.buildingSchemas.add(name);
    let built: Schema.Top;
    try {
      if (entry.kind === "SchemaDef") {
        built = this.buildRuntimeSchema(entry.schema, true);
      } else {
        const rawFields = isRecord(entry.schema) ? arrayItems(entry.schema["fields"]).filter(isRecord) : [];
        const fields: Record<string, Schema.Top> = {};
        if (entry.kind === "ErrorDef") fields["_tag"] = Schema.Literal(authorNames(name));
        for (const field of rawFields) {
          if (typeof field["name"] === "string") {
            fields[field["name"]] = this.buildRuntimeSchema(field["schema"], false);
          }
        }
        built = Schema.Struct(fields as Schema.Struct.Fields);
      }
    } finally {
      this.buildingSchemas.delete(name);
    }
    this.builtSchemas.set(name, built);
    return built;
  }

  private buildRuntimeSchema(node: JsonValue | undefined, top: boolean): Schema.Top {
    if (node === undefined || node === null) {
      // Missing schema node means untyped/unconstrained, so accepting any value matches effect-schema.ts.
      return Schema.Unknown;
    }
    if (!isRecord(node)) {
      throw new RunnerCrash(
        `Invalid schema node (${Array.isArray(node) ? "array" : typeof node}) in decode.`,
      );
    }
    const kind = node["kind"];
    if (!isMechanicsSchemaKind(kind)) {
      throw new RunnerCrash(`Unsupported schema kind '${String(kind)}' in decode.`);
    }
    switch (kind) {
      case "Primitive": {
        const primName = node["name"];
        if (!isMechanicsSchemaPrimitive(primName)) {
          throw new RunnerCrash(`Unsupported primitive schema '${String(primName)}' in decode.`);
        }
        switch (primName) {
          case "String": return Schema.String;
          case "Int": return Schema.Int;
          case "Float": return Schema.Number;
          case "Bool": return Schema.Boolean;
          case "Unit": return Schema.Void;
          case "Null": return Schema.Null;
          case "Json": return Schema.Json;
          case "Bytes": return Schema.Uint8Array;
          case "DateTime": return Schema.Date;
          case "Unknown":
            // Declared Unknown primitive legitimately accepts any value, matching effect-schema.ts.
            return Schema.Unknown;
          default: {
            const _exhaustive: never = primName;
            return _exhaustive;
          }
        }
      }
      case "Struct": {
        const fields: Record<string, Schema.Top> = {};
        for (const field of arrayItems(node["fields"])) {
          if (isRecord(field) && typeof field["name"] === "string") {
            fields[field["name"]] = this.buildRuntimeSchema(field["schema"], false);
          }
        }
        return Schema.Struct(fields as Schema.Struct.Fields);
      }
      case "Array":
        return Schema.Array(this.buildRuntimeSchema(node["item"], false));
      case "Option":
        return Schema.Option(this.buildRuntimeSchema(node["item"], false));
      case "Optional":
        return Schema.optionalKey(this.buildRuntimeSchema(node["item"], false));
      case "Map": {
        const keyNode = node["key"];
        const keySchema = keyNode ? this.buildRuntimeSchema(keyNode, false) : Schema.String;
        const valSchema = this.buildRuntimeSchema(node["value"], false);
        const finite = keyNode !== undefined && isFiniteMapKey(keyNode, this.rawSchemaMap);
        return Schema.Record(
          keySchema as Schema.Record.Key,
          (finite ? Schema.optionalKey(valSchema) : valSchema) as Schema.Top,
        );
      }
      case "Ref": {
        const refName = node["name"];
        if (typeof refName !== "string") {
          throw new RunnerCrash(`Malformed Ref schema node with non-string name '${String(refName)}' in decode.`);
        }
        if (/^[a-z]/.test(refName) && !refName.includes("__forma_")) {
          // Lowercase Ref names an erased generic type parameter (e.g. 'a' in a parameterized schema);
          // accepting any value matches Schema.Unknown emitted by effect-schema.ts.
          return Schema.Unknown;
        }
        if (this.buildingSchemas.has(refName) || (this.recursiveSchemas.has(refName) && this.buildingSchemas.size > 0)) {
          return Schema.suspend(() => this.resolveNamedSchema(refName));
        }
        return this.resolveNamedSchema(refName);
      }
      case "Var":
        // Erased schema type variable has no runtime type argument, matching Schema.Unknown in effect-schema.ts.
        return Schema.Unknown;
      case "Brand": {
        const brandName = node["name"];
        if (!top && typeof brandName === "string" && this.schemaDefs.has(brandName)) {
          return this.resolveNamedSchema(brandName);
        }
        const applyBrand = Schema.brand as unknown as (id: string) => (s: Schema.Top) => Schema.Top;
        return applyBrand(String(brandName ?? "Brand"))(this.buildRuntimeSchema(node["schema"], false));
      }
      case "Literal": {
        const values = arrayItems(node["values"]).filter(
          (v): v is string | number | boolean =>
            typeof v === "string" || typeof v === "number" || typeof v === "boolean",
        );
        if (values.length === 0) return Schema.Never;
        return values.length === 1 ? Schema.Literal(values[0]!) : Schema.Literals(values);
      }
      case "Tuple":
        return Schema.Tuple(
          arrayItems(node["items"]).map((item) => this.buildRuntimeSchema(item, false)) as Schema.Tuple.Elements,
        );
      case "Union":
        return Schema.Union(
          arrayItems(node["variants"]).map((variant) => this.buildRuntimeSchema(variant, false)),
        );
      case "Intersect": {
        const fields: Record<string, Schema.Top> = {};
        const collect = (member: JsonValue | undefined): void => {
          if (!isRecord(member)) {
            throw new RunnerCrash("Invalid non-record member in Intersect schema in decode.");
          }
          if (member["kind"] === "Intersect") {
            for (const sub of arrayItems(member["members"])) collect(sub);
            return;
          }
          if (member["kind"] === "Struct") {
            for (const field of arrayItems(member["fields"])) {
              if (isRecord(field) && typeof field["name"] === "string") {
                fields[field["name"]] = this.buildRuntimeSchema(field["schema"], false);
              }
            }
            return;
          }
          if (member["kind"] === "Annotated" && isRecord(member["schema"])) {
            collect(member["schema"]);
            return;
          }
          const built = this.buildRuntimeSchema(member, false) as { readonly fields?: Record<string, Schema.Top> };
          if (!built || typeof built.fields !== "object" || built.fields === null) {
            throw new RunnerCrash(
              `Intersect member of kind '${String(member["kind"])}' has no struct fields in decode.`,
            );
          }
          Object.assign(fields, built.fields);
        };
        for (const member of arrayItems(node["members"])) collect(member);
        return Schema.Struct(fields as Schema.Struct.Fields);
      }
      case "TaggedUnion": {
        const discriminator = typeof node["discriminator"] === "string" ? node["discriminator"] : "tag";
        const variants: Schema.Top[] = [];
        for (const variant of arrayItems(node["variants"])) {
          if (!isRecord(variant) || typeof variant["tag"] !== "string") continue;
          const fields: Record<string, Schema.Top> = { [discriminator]: Schema.Literal(variant["tag"]) };
          const body = variant["schema"];
          if (isRecord(body) && body["kind"] === "Struct") {
            for (const field of arrayItems(body["fields"])) {
              if (isRecord(field) && typeof field["name"] === "string" && field["name"] !== discriminator) {
                fields[field["name"]] = this.buildRuntimeSchema(field["schema"], false);
              }
            }
          } else {
            const built = this.buildRuntimeSchema(body, false) as { readonly fields?: Record<string, Schema.Top> };
            if (!built || typeof built.fields !== "object" || built.fields === null) {
              throw new RunnerCrash(
                `TaggedUnion variant '${variant["tag"]}' schema has no struct fields in decode.`,
              );
            }
            Object.assign(fields, built.fields);
            fields[discriminator] = Schema.Literal(variant["tag"]);
          }
          variants.push(Schema.Struct(fields as Schema.Struct.Fields));
        }
        if (variants.length === 0) return Schema.Never;
        return variants.length === 1 ? variants[0]! : Schema.Union(variants);
      }
      case "Annotated": {
        const metadata = isRecord(node["metadata"]) ? node["metadata"] : {};
        const inner = node["schema"];
        const base: Schema.Top =
          isRecord(inner) && inner["kind"] === "Array" && Number(metadata["min-length"] ?? 0) >= 1
            ? Schema.NonEmptyArray(this.buildRuntimeSchema(inner["item"], false))
            : this.buildRuntimeSchema(inner, top);
        return applyRuntimeSchemaMetadata(base, metadata);
      }
      default: {
        const _exhaustive: never = kind;
        return _exhaustive;
      }
    }
  }

  private evalValue(node: JsonValue | undefined, env: ReadonlyMap<string, unknown>): unknown {
    this.tick();
    if (!isRecord(node)) return node;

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
        return this.evalVarNode(node, env);
      case "Vector":
        return arrayItems(node["items"]).map((item) => this.evalValue(item, env));
      case "Record": {
        const out: Record<string, unknown> = {};
        for (const entry of arrayItems(node["entries"])) {
          if (!isRecord(entry)) continue;
          const k = recordKey(entry["key"]);
          const keyStr = k !== undefined ? k : String(this.evalValue(entry["key"], env));
          out[keyStr] = this.evalValue(entry["value"], env);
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

  private evalVarNode(node: JsonRecord, env: ReadonlyMap<string, unknown>): unknown {
    const call = this.info.calls.get(node);
    if (call?.kind === "builtin") {
      const intResult = isIntMType(call.overload.result);
      return (...args: readonly unknown[]) => this.evalBuiltin(call.name, args, intResult);
    }
    if (call?.kind === "arithmetic") {
      const fnType = this.info.valueTypes.get(node);
      const intResult = call.operator !== "/" && fnType?.kind === "function" && isIntMType(fnType.result);
      return (...args: readonly unknown[]) => this.evalArithmetic(call.operator, args, intResult);
    }
    if (call?.kind === "tagged-constructor") {
      if (call.nullary) return { _tag: call.name };
      return (payload: unknown) =>
        payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? { _tag: call.name, ...(payload as Record<string, unknown>) }
          : { _tag: call.name, value: payload };
    }
    return this.evalVar(String(node["name"]), env);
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
        return this.evalBuiltin(call.name, args.map((arg) => this.evalValue(arg, env)), isIntMType(call.overload.result));
      case "arithmetic": {
        const intResult = call.operator !== "/" && isIntMType(this.info.valueTypes.get(node));
        return this.evalArithmetic(call.operator, args.map((arg) => this.evalValue(arg, env)), intResult);
      }
      case "equality": {
        const left = this.evalValue(args[0], env);
        const right = this.evalValue(args[1], env);
        return sharedBuiltins.get(call.operator)!([left, right], false);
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
        return this.evalServiceCall(call.service, call.method, evaluatedArgs, false, node["span"]);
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
        return isFormaTruthy(this.evalValue(args[0], env))
          ? this.evalValue(args[1], env)
          : this.evalValue(args[2], env);
      case "cond": {
        for (let i = 0; i + 1 < args.length; i += 2) {
          if (isElseCondition(args[i]) || isFormaTruthy(this.evalValue(args[i], env))) {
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
          if (!isFormaTruthy(last)) return last;
        }
        return last;
      }
      case "or": {
        let last: unknown = undefined;
        for (const item of args) {
          last = this.evalValue(item, env);
          if (isFormaTruthy(last)) return last;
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

  private evalArithmetic(operator: string, args: readonly unknown[], intResult: boolean): number {
    const shared = sharedBuiltins.get(operator);
    if (!shared) throw new RunnerCrash(`Unsupported arithmetic operator '${operator}'.`);
    return shared(args, intResult) as number;
  }

  private evalBuiltin(name: string, args: readonly unknown[], intResult: boolean): unknown {
    const shared = sharedBuiltins.get(name);
    if (shared) return shared(args, intResult);
    switch (name) {
      // Higher-order list operations (synchronous JS callbacks; pure evaluator uses Effect-returning apply)
      case "map":
        return (args[1] as readonly unknown[]).map(args[0] as (x: unknown) => unknown);
      case "filter":
        return (args[1] as readonly unknown[]).filter((x) => isFormaTruthy((args[0] as (v: unknown) => unknown)(x)));
      case "reduce":
        return (args[2] as readonly unknown[]).reduce(
          (acc, item) => (args[0] as (a: unknown, b: unknown) => unknown)(acc, item),
          args[1],
        );
      case "find":
        return Option.fromUndefinedOr(
          (args[1] as readonly unknown[]).find((x) => isFormaTruthy((args[0] as (v: unknown) => unknown)(x))),
        );
      case "any?":
        return (args[1] as readonly unknown[]).some((x) => isFormaTruthy((args[0] as (v: unknown) => unknown)(x)));
      case "every?":
        return (args[1] as readonly unknown[]).every((x) => isFormaTruthy((args[0] as (v: unknown) => unknown)(x)));
      // Effect Option representation (Option.Option vs pure evaluator's tagged Map / raw nil)
      case "first":
        return Option.fromUndefinedOr((args[0] as readonly unknown[])[0]);
      case "get-or-else":
        return Option.getOrElse(args[0] as Option.Option<unknown>, () => args[1]);
      case "is-some":
        return Option.isSome(args[0] as Option.Option<unknown>);
      case "is-none":
        return Option.isNone(args[0] as Option.Option<unknown>);
      // Plain JS object Map/Record representation (pure evaluator uses ReadonlyMap with mapKey encoding)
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
      // Effect library Duration and Schedule constructors
      case "millis":
        return Duration.millis(args[0] as number);
      case "seconds":
        return Duration.seconds(args[0] as number);
      case "minutes":
        return Duration.minutes(args[0] as number);
      case "hours":
        return Duration.hours(args[0] as number);
      case "days":
        return Duration.days(args[0] as number);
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
      // JS-representation stringification
      case "to-string":
        return String(args[0]);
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
          isFormaTruthy((args[1] as (v: unknown) => unknown)(x)),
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

function applyRuntimeSchemaMetadata(
  base: Schema.Top,
  metadata: Readonly<Record<string, JsonValue>>,
): Schema.Top {
  let checked: Schema.Top = base;
  const annotations: Record<string, string> = {};
  const addCheck = (filter: unknown): void => {
    checked = (checked as unknown as { readonly check: (f: unknown) => Schema.Top }).check(filter);
  };
  for (const [key, value] of Object.entries(metadata)) {
    if (key === "doc" || key === "description") annotations["description"] = String(value);
    if (key === "title") annotations["title"] = String(value);
    if (key === "identifier") annotations["identifier"] = String(value);
    if (key === "pattern") addCheck(Schema.isPattern(new RegExp(String(value), "u")));
    if (key === "finite" && value === true) addCheck(Schema.isFinite());
    if (key === "unique" && value === true) addCheck(Schema.isUnique());
    if (key === "min-length") addCheck(Schema.isMinLength(Number(value)));
    if (key === "max-length") addCheck(Schema.isMaxLength(Number(value)));
    if (key === "min") addCheck(Schema.isGreaterThanOrEqualTo(Number(value)));
    if (key === "max") addCheck(Schema.isLessThanOrEqualTo(Number(value)));
    if (key === "gt") addCheck(Schema.isGreaterThan(Number(value)));
    if (key === "lt") addCheck(Schema.isLessThan(Number(value)));
  }
  return Object.keys(annotations).length === 0 ? checked : checked.annotate(annotations);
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
  return formaEquals(subject, expected) ? { ok: true, binding: parsed.binding, value: subject } : { ok: false };
}

function errorMatchesTag(err: unknown, tag: string): boolean {
  if (err !== null && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (rec["_tag"] === tag) return true;
    if (err instanceof Error && err.name === tag) return true;
  }
  return false;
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

function formatLogArg(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(toJsonValue(value));
  } catch {
    return String(value);
  }
}

interface VirtualClockController {
  readonly clock: Clock.Clock;
  readonly advance: (duration: Duration.Input) => AnyEffect;
  readonly setTime: (timestampMs: number) => AnyEffect;
}

const settleVirtualFibers: AnyEffect = Effect.promise(
  () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
) as unknown as AnyEffect;

/**
 * Runtime-neutral discrete-event virtual `Clock.Clock` for Effect tests
 * (zero `node:*` imports; safe in browsers, Workers, and Node).
 *
 * - `"auto"` mode: advances virtual time automatically to the earliest pending
 *   timer once runnable fibers settle, so `sleep`, `timeout`, `retry`
 *   schedules, and `race` complete in virtual time with zero real-time waiting.
 * - `"manual"` mode: holds pending timers until `advance` (`clock-advance`) or
 *   `setTime` (`clock-set`) steps time chronologically, waking due timers in
 *   order and settling fibers between each wake.
 */
function makeVirtualClock(mode: "auto" | "manual"): VirtualClockController {
  let nowMs = 0;
  let seq = 0;
  let pumpScheduled = false;
  const pending: { readonly wakeAt: number; readonly seq: number; readonly resolve: () => void; cancelled: boolean }[] = [];

  const pruneCancelled = (): void => {
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i]!.cancelled) pending.splice(i, 1);
    }
  };

  const pump = (): void => {
    pumpScheduled = false;
    pruneCancelled();
    if (pending.length === 0) return;
    pending.sort((a, b) => a.wakeAt - b.wakeAt || a.seq - b.seq);
    const nextWake = pending[0]!.wakeAt;
    if (nextWake > nowMs) nowMs = nextWake;
    const due: typeof pending = [];
    while (pending.length > 0 && pending[0]!.wakeAt <= nowMs) {
      const item = pending.shift()!;
      if (!item.cancelled) due.push(item);
    }
    for (const item of due) item.resolve();
    if (pending.length > 0 && !pumpScheduled) {
      pumpScheduled = true;
      setTimeout(pump, 0);
    }
  };

  const schedulePump = (): void => {
    if (mode !== "auto") return;
    if (!pumpScheduled) {
      pumpScheduled = true;
      setTimeout(pump, 0);
    }
  };

  const stepUntil = (targetMs: number): AnyEffect =>
    Effect.gen(function* () {
      yield* settleVirtualFibers;
      if (targetMs < nowMs) {
        nowMs = targetMs;
        yield* settleVirtualFibers;
        return;
      }
      for (let guard = 0; guard < 10_000; guard++) {
        pruneCancelled();
        pending.sort((a, b) => a.wakeAt - b.wakeAt || a.seq - b.seq);
        if (pending.length === 0 || pending[0]!.wakeAt > targetMs) break;
        const nextWake = pending[0]!.wakeAt;
        if (nextWake > nowMs) nowMs = nextWake;
        const due: typeof pending = [];
        while (pending.length > 0 && pending[0]!.wakeAt <= nowMs) {
          const item = pending.shift()!;
          if (!item.cancelled) due.push(item);
        }
        for (const item of due) item.resolve();
        yield* settleVirtualFibers;
      }
      if (targetMs > nowMs) nowMs = targetMs;
      yield* settleVirtualFibers;
    }) as unknown as AnyEffect;

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => nowMs,
    currentTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
    monotonicTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
    currentTimeMillis: Effect.sync(() => nowMs),
    currentTimeNanos: Effect.sync(() => BigInt(nowMs) * 1_000_000n),
    monotonicTimeNanos: Effect.sync(() => BigInt(nowMs) * 1_000_000n),
    sleep: (duration: Duration.Duration) => {
      const ms = Math.max(0, Math.trunc(Duration.toMillis(duration)));
      if (ms === 0) return Effect.yieldNow;
      return Effect.callback<void>((resume) => {
        const entry = {
          wakeAt: nowMs + ms,
          seq: seq++,
          resolve: () => resume(Effect.void),
          cancelled: false,
        };
        pending.push(entry);
        schedulePump();
        return Effect.sync(() => {
          entry.cancelled = true;
        });
      });
    },
  };

  return {
    clock,
    advance: (duration: Duration.Input) => {
      const d = Duration.isDuration(duration) ? duration : Duration.fromInputUnsafe(duration);
      const deltaMs = Math.max(0, Math.trunc(Duration.toMillis(d)));
      return stepUntil(nowMs + deltaMs);
    },
    setTime: (timestampMs: number) => stepUntil(Math.trunc(timestampMs)),
  };
}

function formatParkWaitRecord(wait: ParkedWait): {
  readonly kind: string;
  readonly ms: number;
  readonly timestamp: number;
  readonly event: string;
} {
  if (wait.kind === "duration") {
    return { kind: "duration", ms: wait.ms, timestamp: 0, event: "" };
  }
  if (wait.kind === "until") {
    return { kind: "until", ms: 0, timestamp: wait.timestamp, event: "" };
  }
  return { kind: "event", ms: 0, timestamp: 0, event: wait.event };
}

function makeTestAssertion(
  message: string,
  span: JsonValue | undefined,
  details?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    _tag: "TestAssertion",
    message,
    ...(isRecord(span) ? { span } : {}),
    ...(details ? { details } : {}),
  };
}

function formatAssertionValue(value: unknown): string {
  if (value === undefined || value === null) return "nil";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(toJsonValue(value));
  } catch {
    return String(value);
  }
}

function isSubsetMatch(actual: unknown, expected: unknown): boolean {
  if (formaEquals(actual, expected)) return true;
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return false;
    return expected.every((item, i) => isSubsetMatch(actual[i], item));
  }
  if (
    actual !== null &&
    expected !== null &&
    typeof actual === "object" &&
    typeof expected === "object" &&
    !Array.isArray(actual) &&
    !Array.isArray(expected)
  ) {
    const a = actual as Record<string, unknown>;
    const e = expected as Record<string, unknown>;
    return Object.entries(e).every(([k, v]) => Object.hasOwn(a, k) && isSubsetMatch(a[k], v));
  }
  return false;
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
