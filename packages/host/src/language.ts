import type { DeclarationSyntax, FormDescriptor } from "@forma-language/core/descriptor";
import { checkIR, type IRCheckRequest, type IRCheckResult } from "@forma-language/core/check-ir";
import { emit as emitArtifact, type PackagedDeclaration } from "@forma-language/core/artifact";
import { LanguageSession } from "@forma-language/core/session";
import { normalizeModuleId } from "@forma-language/core/modules";
import {
  createMemoryPreludeSnapshotCache,
  decompressPreludeSnapshot,
  isPreludeBundle,
  normalizePreludeDiagnostics,
  preludeSnapshotCache,
  setPreludeSnapshotCache,
  type PortablePreludeSnapshot,
  type PreludeBundle,
  type PreludeDiagnosticEntry,
  type PreludeSnapshotCache,
} from "@forma-language/core/preludes";
import { extractLiterateForma, hashSourceText, isMarkdownPath, type FileResolver, type FileSource } from "@forma-language/core/source";
import { parse, toSExprMany } from "@forma-language/core/reader";
import type { LanguageDescription } from "./description.js";
export type { LanguageDescription } from "./description.js";
export type { PreludeBundle, PreludeDiagnosticEntry } from "@forma-language/core/preludes";
import { TsLanguageHost } from "./ts-host.js";
import { plainJsonFromValue } from "./value-projections.js";
import type {
  CapabilityManifest, Diagnostic, EmitRequest, HostBuiltinDescriptor, HostCall, LanguageHost,
  Span, TypeProjection, TypeSchemeExpr, ValueProjection,
} from "./types.js";
import type { HostCallJournal, JournalRequest, OnJournalEntryCallback } from "./journal.js";

export type LanguageJson = null | boolean | number | string | readonly LanguageJson[] | { readonly [key: string]: LanguageJson };

export type CapabilityResult =
  | { readonly ok: true; readonly value: LanguageJson }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export type LanguageCapability =
  | {
      readonly arity: HostBuiltinDescriptor["arity"];
      /** Checked Forma type scheme for this capability. Required unless `untyped: true` is set. */
      readonly typeScheme: TypeSchemeExpr;
      readonly untyped?: false | undefined;
      readonly purity?: HostBuiltinDescriptor["purity"] | undefined;
      readonly handler: (...args: readonly unknown[]) => CapabilityResult | Promise<CapabilityResult>;
    }
  | {
      readonly arity: HostBuiltinDescriptor["arity"];
      readonly typeScheme?: undefined;
      /** Explicit opt-in to an untyped (`Unknown`) capability signature. */
      readonly untyped: true;
      readonly purity?: HostBuiltinDescriptor["purity"] | undefined;
      readonly handler: (...args: readonly unknown[]) => CapabilityResult | Promise<CapabilityResult>;
    };

export interface HostCallDecisionContext {
  readonly call: HostCall;
  readonly args: readonly unknown[];
  readonly span?: Span | undefined;
}

export type HostCallDecision =
  | { readonly action: "allow" }
  | { readonly action: "deny"; readonly reason?: string | undefined };

export type OnHostCallHook = (
  context: HostCallDecisionContext,
) => HostCallDecision | Promise<HostCallDecision>;

export interface LanguageOptions {
  /** Portable prelude bundle (preludes, optional modules, and optional snapshot). */
  readonly preludeBundle?: PreludeBundle | undefined;
  readonly preludes?: readonly { readonly id: string; readonly source: string }[];
  /** In-memory file modules. Only their exports become automatic imports. IDs are bundle-relative paths. */
  readonly modules?: readonly { readonly id: string; readonly source: string }[];
  readonly capabilities?: Readonly<Record<string, LanguageCapability>>;
  /** Optional policy hook invoked before each capability call executes. */
  readonly onHostCall?: OnHostCallHook | undefined;
  /**
   * Answers `File` holes with each file's id, digest, size, and detected media
   * type (RFC 0035). Without one, `File` paths are accepted unchecked.
   */
  readonly fileResolver?: FileResolver | undefined;
  /**
   * Steps each form hook and compile-time evaluation may take while checking
   * and emitting. Raise it for large declarations; defaults to `100_000`.
   */
  readonly elaborationStepLimit?: number | undefined;
}

export interface LanguageSourceOptions {
  readonly sourceId?: string;
}

export interface LanguageCheckOptions extends LanguageSourceOptions {
  /** Per-call capabilities extending/overriding `LanguageOptions.capabilities`. */
  readonly capabilities?: Readonly<Record<string, LanguageCapability>> | undefined;
}

export interface LanguageBatchSource {
  readonly path: string;
  readonly source: string;
  readonly format?: "lisp" | "markdown" | "auto" | undefined;
}

export interface LanguageRunOptions extends LanguageCheckOptions {
  readonly limits?: {
    readonly steps?: number;
    /** Cooperative wall-clock deadline; aborts suspended host calls, not synchronous JS. */
    readonly timeoutMs?: number;
  };
  /** Per-run policy hook overriding `LanguageOptions.onHostCall`. */
  readonly onHostCall?: OnHostCallHook | undefined;
  /** Record or deterministically replay host calls. */
  readonly journal?: JournalRequest | undefined;
  readonly onJournalEntry?: OnJournalEntryCallback | undefined;
}

export const REPL_SNAPSHOT_FORMAT = "forma-repl-snapshot:v1" as const;

export interface LanguageReplCell {
  readonly sourceId: string;
  readonly source: string;
}

export interface LanguageReplSnapshot {
  readonly format: typeof REPL_SNAPSHOT_FORMAT;
  readonly preludeDigest: string;
  readonly cells: readonly LanguageReplCell[];
}

export interface LanguageReplOptions {
  /** Default capabilities for this REPL session, extending/overriding `LanguageOptions.capabilities`. */
  readonly capabilities?: Readonly<Record<string, LanguageCapability>> | undefined;
  /** Default policy hook for this REPL session, overriding `LanguageOptions.onHostCall`. */
  readonly onHostCall?: OnHostCallHook | undefined;
  /** Default execution limits for `eval()` calls in this REPL session. */
  readonly limits?: LanguageRunOptions["limits"] | undefined;
}

export interface LanguageResumeReplOptions extends LanguageReplOptions {
  /**
   * When `true`, allow resuming a snapshot even if its `preludeDigest` differs
   * from the current `Language` instance. Defaults to `false`.
   */
  readonly allowPreludeMismatch?: boolean | undefined;
}

export type LanguageReplEvalOptions = LanguageRunOptions;

export interface LanguageRepl {
  eval(source: string, options?: LanguageReplEvalOptions): Promise<LanguageRunResult>;
  check(source: string, options?: LanguageSourceOptions): Promise<LanguageCheckResult>;
  declarations(): Promise<readonly LanguageBatchEmitDeclaration[]>;
  cells(): readonly LanguageReplCell[];
  reset(): Promise<void>;
  snapshot(): LanguageReplSnapshot;
  close(): Promise<void>;
}

export interface LanguageCheckResult {
  readonly ok: boolean;
  readonly type?: TypeProjection;
  readonly manifest: CapabilityManifest;
  readonly diagnostics: readonly Diagnostic[];
  /** Files the program resolved through `File` holes, when a file resolver is set (RFC 0035). */
  readonly assets?: readonly FileSource[];
}

export interface LanguageRunResult extends LanguageCheckResult {
  /** The existing plain-json projection (keywords keep their colon). */
  readonly value?: unknown;
  readonly printed?: string;
  readonly journal?: HostCallJournal | undefined;
}

export interface LanguageBatchCheckFileResult extends LanguageCheckResult {
  readonly path: string;
  readonly format: "lisp" | "markdown";
}

export interface LanguageBatchCheckResult {
  readonly ok: boolean;
  readonly files: readonly LanguageBatchCheckFileResult[];
  readonly diagnostics: readonly Diagnostic[];
}

export type LanguageEmitResult = Awaited<ReturnType<NonNullable<LanguageHost["emit"]>>>;

export type LanguageBatchEmitDeclaration = PackagedDeclaration & {
  readonly path: string;
  /** Present on declarations produced by the form elaborator. */
  readonly syntax?: DeclarationSyntax;
  readonly formName?: string;
};

export interface LanguageBatchEmitFileResult {
  readonly path: string;
  readonly format: "lisp" | "markdown";
  readonly ok: boolean;
  readonly result: LanguageEmitResult;
  readonly declarations: readonly LanguageBatchEmitDeclaration[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface LanguageBatchEmitResult {
  readonly ok: boolean;
  readonly files: readonly LanguageBatchEmitFileResult[];
  readonly declarations: readonly LanguageBatchEmitDeclaration[];
  readonly diagnostics: readonly Diagnostic[];
  /** The asset manifest: every file reached through a `File` hole, by id (RFC 0035). */
  readonly assets: readonly FileSource[];
}

export interface LanguageEmitManyOptions {
  readonly backend?: string;
  /**
   * When `true`, elaborate all batch files together in one shared declaration
   * scope so cross-file `(Declares ...)` / `(Refers ...)` references resolve
   * across `.md` and `.lisp` files while preserving exact per-file paths and spans.
   * Defaults to `false` (independent per-file elaboration).
   */
  readonly sharedScope?: boolean;
}

export interface Language {
  /** Check detached JSON against visible output contracts and explicit IR relations. */
  checkIR(request: IRCheckRequest): IRCheckResult;
  check(source: string, options?: LanguageCheckOptions): Promise<LanguageCheckResult>;
  checkMany(sources: readonly LanguageBatchSource[]): Promise<LanguageBatchCheckResult>;
  run(source: string, options?: LanguageRunOptions): Promise<LanguageRunResult>;
  openRepl(options?: LanguageReplOptions): Promise<LanguageRepl>;
  resumeRepl(snapshot: LanguageReplSnapshot, options?: LanguageResumeReplOptions): Promise<LanguageRepl>;
  describe(): LanguageDescription;
  /** Detached, unambiguous prelude descriptors for typed authoring tools. */
  formDescriptors?(): readonly FormDescriptor[];
  emit(source: string, options?: LanguageSourceOptions & { readonly backend?: string }): Promise<LanguageEmitResult>;
  emitMany(sources: readonly LanguageBatchSource[], options?: LanguageEmitManyOptions): Promise<LanguageBatchEmitResult>;
  close(): Promise<void>;
}

/** A prelude failed validation; no language instance or session is retained. */
export class LanguageInitializationError extends Error {
  constructor(readonly diagnostics: readonly Diagnostic[]) {
    super("Could not initialize Forma preludes. Inspect diagnostics for details.");
    this.name = "LanguageInitializationError";
  }
}

/**
 * Experimental promise-based embedding facade over TsLanguageHost.
 * Checks never evaluate. Runs check first and do not retain program definitions.
 * Handlers receive plain-json projections and return { ok: true, value: JSON }
 * or { ok: false, diagnostics }. Thrown/rejected handlers become host-effect/failed
 * diagnostics. Ungranted names fail checking; unexpected calls fail with a diagnostic.
 * timeoutMs covers evaluation and handler waits, calling abortEvaluation for a
 * suspended call and, inside the VM loop, stops pure computations with limit/time.
 * close releases the session; await active operations before closing it.
 */
export async function createLanguage(options: LanguageOptions = {}): Promise<Language> {
  const bundle = options.preludeBundle;
  const { elaborationStepLimit } = options;
  if (elaborationStepLimit !== undefined && !(Number.isSafeInteger(elaborationStepLimit) && elaborationStepLimit > 0)) {
    throw new RangeError("elaborationStepLimit must be a positive integer.");
  }
  if (bundle !== undefined && !isPreludeBundle(bundle)) {
    throw new TypeError("Invalid preludeBundle: expected a forma-prelude-bundle:v1 payload.");
  }
  const bundlePreludes = bundle?.preludes ?? [];
  const extraPreludes = options.preludes ?? [];
  const preludes = [...bundlePreludes, ...extraPreludes];
  const modules = [...(bundle?.modules ?? []), ...(options.modules ?? [])];

  let resolvedCombinedSnapshot: PortablePreludeSnapshot | undefined = bundle?.combinedSnapshot;
  if (resolvedCombinedSnapshot === undefined && bundle?.combinedSnapshotGzip !== undefined) {
    try {
      resolvedCombinedSnapshot = await decompressPreludeSnapshot(bundle.combinedSnapshotGzip);
    } catch {
      // Corrupt compressed combined snapshot: fall back gracefully to compiling preludes.
      resolvedCombinedSnapshot = undefined;
    }
  }
  let resolvedSnapshot: PortablePreludeSnapshot | undefined = bundle?.snapshot;
  if (resolvedSnapshot === undefined && bundle?.snapshotGzip !== undefined) {
    try {
      resolvedSnapshot = await decompressPreludeSnapshot(bundle.snapshotGzip);
    } catch {
      // Corrupt compressed snapshot: fall back gracefully to compiling preludes.
      resolvedSnapshot = undefined;
    }
  }
  let resolvedSessionSnapshot: PortablePreludeSnapshot | undefined = bundle?.sessionSnapshot;
  if (resolvedSessionSnapshot === undefined && bundle?.sessionSnapshotGzip !== undefined) {
    try {
      resolvedSessionSnapshot = await decompressPreludeSnapshot(bundle.sessionSnapshotGzip);
    } catch {
      // Corrupt compressed session snapshot: fall back gracefully to compiling preludes.
      resolvedSessionSnapshot = undefined;
    }
  }

  const bundleMemoryCache =
    resolvedSnapshot !== undefined && bundle?.snapshotKey !== undefined
      ? createMemoryPreludeSnapshotCache([[bundle.snapshotKey, resolvedSnapshot]])
      : undefined;
  const withBundleSnapshotCache = async <T>(work: () => Promise<T>): Promise<T> => {
    if (!bundleMemoryCache) return work();
    const previousCache = preludeSnapshotCache;
    const hydratedCache: PreludeSnapshotCache = {
      get<V>(key: string): V | undefined {
        try {
          const hit = bundleMemoryCache.get<V>(key);
          if (hit !== undefined) return hit;
        } catch {
          // Corrupt snapshot: fall back gracefully to compiling preludes.
        }
        return previousCache?.get<V>(key);
      },
      set(key: string, value: unknown): void {
        try {
          bundleMemoryCache.set(key, value);
        } catch {
          // Ignore non-portable transient cache writes.
        }
      },
    };
    setPreludeSnapshotCache(hydratedCache);
    try {
      return await work();
    } finally {
      setPreludeSnapshotCache(previousCache);
    }
  };
  const host = new TsLanguageHost();
  const baseCapabilities = new Map(Object.entries(options.capabilities ?? {}));
  let description: LanguageDescription;
  const irForms = new Map<string, FormDescriptor | undefined>();
  let modulePrelude: string | undefined;
  let moduleBarrelSource: string | undefined;
  const moduleIds = new Set(modules.map(module => normalizeModuleId(module.id)));
  let defaultSourceId = "main.lisp";
  while (moduleIds.has(defaultSourceId)) defaultSourceId = `_${defaultSourceId}`;
  const preludeDigest = computePreludeDigest(preludes, modules);
  const openRepls = new Set<LanguageRepl>();
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("Forma language is closed."); };
  const emptyManifest: CapabilityManifest = { sources: [], preludes: [], capabilities: [] };
  const failure = (code: string, message: string, manifest: CapabilityManifest = emptyManifest): LanguageRunResult => ({
    ok: false, manifest, diagnostics: [{ code, severity: "error", message, phase: "evaluate" }],
  });

  const validateCapabilities = (caps: ReadonlyMap<string, LanguageCapability>): void => {
    for (const [name, capability] of caps) {
      if (!capability.typeScheme && capability.untyped !== true) {
        throw new TypeError(`Capability "${name}" requires a typeScheme (or explicit untyped: true).`);
      }
    }
  };
  const mergeCapabilities = (
    base: ReadonlyMap<string, LanguageCapability>,
    overrides?: Readonly<Record<string, LanguageCapability>>,
  ): Map<string, LanguageCapability> => {
    if (!overrides) return new Map(base);
    const merged = new Map(base);
    for (const [name, capability] of Object.entries(overrides)) {
      merged.set(name, capability);
    }
    validateCapabilities(merged);
    return merged;
  };
  const toHostBuiltins = (caps: ReadonlyMap<string, LanguageCapability>): HostBuiltinDescriptor[] =>
    [...caps].map(([name, capability]) => ({
      name,
      arity: capability.arity,
      typeScheme: capability.typeScheme ?? {
        kind: typeof capability.arity === "number" ? "function" : "variadic-function",
        params: Array.from(
          { length: typeof capability.arity === "number" ? capability.arity : capability.arity.min },
          () => ({ kind: "any" as const }),
        ),
        rest: { kind: "any" },
        result: { kind: "any" },
      },
      ...(capability.purity ? { purity: capability.purity } : {}),
      handler: { kind: "host-effect", effect: name },
    }));

  const populateSession = async (
    targetSessionId: string,
    targetCaps: ReadonlyMap<string, LanguageCapability>,
    includeModuleDiscovery: boolean,
  ): Promise<void> => {
    validateCapabilities(targetCaps);
    await host.configureSession({
      sessionId: targetSessionId,
      hostBuiltins: toHostBuiltins(targetCaps),
      ...(options.fileResolver ? { fileResolver: options.fileResolver } : {}),
      ...(elaborationStepLimit !== undefined ? { elaborationStepLimit } : {}),
    });
    let preludesToLoad: readonly { readonly id: string; readonly source: string }[] = preludes;
    if (
      bundlePreludes.length > 0 &&
      bundle?.snapshotKey !== undefined &&
      (resolvedCombinedSnapshot !== undefined ||
        (bundleMemoryCache !== undefined && resolvedSessionSnapshot !== undefined))
    ) {
      const hydrated = await host.hydratePreludeSession({
        sessionId: targetSessionId,
        preludes: bundlePreludes,
        snapshotKey: bundle.snapshotKey,
        ...(resolvedCombinedSnapshot !== undefined
          ? { combinedSnapshot: resolvedCombinedSnapshot }
          : { sessionSnapshot: resolvedSessionSnapshot! }),
      });
      if (hydrated.hydrated) {
        preludesToLoad = extraPreludes;
      }
    }
    for (const prelude of preludesToLoad) {
      const loaded = await host.loadSource({ sessionId: targetSessionId, sourceId: prelude.id, source: prelude.source, kind: "prelude" });
      if (loaded.diagnostics.some(d => d.severity === "error")) throw new LanguageInitializationError(loaded.diagnostics);
    }
    if (modules.length) {
      const loaded = await host.loadSourceBundle({
        sessionId: targetSessionId,
        sources: modules.map(module => ({ sourceId: module.id, source: module.source })),
      });
      if (loaded.diagnostics.some(d => d.severity === "error")) throw new LanguageInitializationError(loaded.diagnostics);
      if (includeModuleDiscovery) {
        modulePrelude = "__language_prelude__.lisp";
        while (modules.some(module => normalizeModuleId(module.id) === modulePrelude)) modulePrelude = `_${modulePrelude}`;
        const reexports: string[] = [];
        const exported = new Map<string, string>();
        for (const module of modules) {
          const checked = await host.moduleGraph({ sessionId: targetSessionId, sourceId: module.id });
          if (checked.diagnostics.some(d => d.severity === "error")) throw new LanguageInitializationError(checked.diagnostics);
          const names = checked.interfaces.find(entry => entry.moduleId === normalizeModuleId(module.id))!.exports.flatMap(binding => {
            const identity = JSON.stringify(binding.identity);
            if (exported.get(binding.name) === identity) return [];
            exported.set(binding.name, identity);
            return [binding.name];
          });
          if (names.length) reexports.push(`(export-from ${JSON.stringify(`./${normalizeModuleId(module.id)}`)} [${names.join(" ")}])`);
        }
        moduleBarrelSource = reexports.join("\n");
      }
      if (modulePrelude && moduleBarrelSource !== undefined) {
        const barrel = await host.loadSource({ sessionId: targetSessionId, sourceId: modulePrelude, source: moduleBarrelSource });
        if (barrel.diagnostics.some(d => d.severity === "error")) throw new LanguageInitializationError(barrel.diagnostics);
      }
    }
  };

  const openHydratedSession = async (targetCaps: ReadonlyMap<string, LanguageCapability>): Promise<string> => {
    const { sessionId: newSessionId } = await host.openSession();
    try {
      await withBundleSnapshotCache(() => populateSession(newSessionId, targetCaps, false));
      return newSessionId;
    } catch (error) {
      await host.closeSession({ sessionId: newSessionId });
      throw error;
    }
  };

  const { sessionId } = await host.openSession();
  const programIds = new Set<string>();
  const prepareOnSession = async (targetSessionId: string, trackedProgramIds: Set<string>, sourceId: string) => {
    if (moduleIds.has(normalizeModuleId(sourceId)) || sourceId === modulePrelude) {
      throw new TypeError("Program sourceId collides with a vocabulary module ID.");
    }
    if (modulePrelude && !trackedProgramIds.has(normalizeModuleId(sourceId))) {
      trackedProgramIds.add(normalizeModuleId(sourceId));
      await host.configureSession({
        sessionId: targetSessionId,
        projects: [{ id: "language", base: "main.lisp", prelude: `./${modulePrelude}`, modules: [...trackedProgramIds] }],
      });
    }
  };
  const prepare = (sourceId: string) => prepareOnSession(sessionId, programIds, sourceId);

  try {
    if (modules.some(module => module.id.startsWith("/") || module.id.includes("\\") || normalizeModuleId(module.id).startsWith("../"))) {
      throw new TypeError("Module IDs must be bundle-relative paths.");
    }
    await withBundleSnapshotCache(async () => {
      await populateSession(sessionId, baseCapabilities, true);
      description = await host.describe(
        { sessionId, ...(modulePrelude ? { sourceId: modulePrelude } : {}) },
        (name, descriptor) => {
          // Ambiguous names must not shadow another contract or break source-only users.
          irForms.set(name, irForms.has(name) ? undefined : descriptor);
        },
      );
      if (description.diagnostics.some(d => d.severity === "error")) throw new LanguageInitializationError(description.diagnostics);
      const diagnosticCatalog = normalizePreludeDiagnostics(bundle?.diagnostics);
      if (diagnosticCatalog !== undefined) {
        description = { ...description, diagnosticCatalog };
      }
    });
  } catch (error) {
    await host.closeSession({ sessionId });
    throw error;
  }

  const checkOnSession = async (
    targetSessionId: string,
    trackedProgramIds: Set<string>,
    source: string,
    sourceId: string,
  ): Promise<LanguageCheckResult> => {
    await prepareOnSession(targetSessionId, trackedProgramIds, sourceId);
    const checked = await host.typecheck({ sessionId: targetSessionId, source, sourceId });
    const assets = options.fileResolver ? (await host.sessionInfo({ sessionId: targetSessionId })).assets ?? [] : undefined;
    return {
      ok: !checked.diagnostics.some(d => d.severity === "error"),
      ...(checked.type ? { type: checked.type } : {}),
      manifest: checked.manifest ?? emptyManifest,
      diagnostics: checked.diagnostics,
      ...(assets ? { assets } : {}),
    };
  };

  const check: Language["check"] = async (source, request = {}) => {
    assertOpen();
    const sourceId = request.sourceId ?? defaultSourceId;
    if (request.capabilities === undefined) {
      return checkOnSession(sessionId, programIds, source, sourceId);
    }
    const effectiveCaps = mergeCapabilities(baseCapabilities, request.capabilities);
    if (capabilitiesHaveSameSignatures(baseCapabilities, effectiveCaps)) {
      return checkOnSession(sessionId, programIds, source, sourceId);
    }
    const ephemeralSessionId = await openHydratedSession(effectiveCaps);
    try {
      return await checkOnSession(ephemeralSessionId, new Set<string>(), source, sourceId);
    } finally {
      await host.closeSession({ sessionId: ephemeralSessionId });
    }
  };

  const driveHostCalls = async (params: {
    readonly targetSessionId: string;
    readonly initialState: Awaited<ReturnType<TsLanguageHost["evaluateInSession"]>>;
    readonly manifest: CapabilityManifest;
    readonly priorDiagnostics: readonly Diagnostic[];
    readonly fallbackType?: TypeProjection | undefined;
    readonly effectiveCaps: ReadonlyMap<string, LanguageCapability>;
    readonly onHostCall?: OnHostCallHook | undefined;
    readonly deadline: number;
  }): Promise<LanguageRunResult> => {
    const { targetSessionId, manifest, priorDiagnostics, fallbackType, effectiveCaps, onHostCall, deadline } = params;
    const timedOut = () => Date.now() >= deadline;
    const timeout = () => failure("evaluation/aborted", "Evaluation exceeded timeoutMs.", manifest);
    let state = params.initialState;
    while (state.status === "host-call") {
      const call = state.call;
      const abort = async () => {
        await host.abortEvaluation({ sessionId: targetSessionId, evaluationId: call.evaluationId, reason: "Evaluation exceeded timeoutMs." });
        return timeout();
      };
      if (timedOut()) return abort();
      const capability = effectiveCaps.get(call.name);
      const args = call.args.map(plainJsonFromValue);
      const handled = Promise.resolve().then(async (): Promise<CapabilityResult> => {
        if (!capability) {
          return { ok: false, diagnostics: failure("host-effect/failed", "No capability granted for this host call.", manifest).diagnostics };
        }
        if (onHostCall) {
          try {
            const decision = await onHostCall({ call, args, ...(call.span ? { span: call.span } : {}) });
            if (decision.action === "deny") {
              return {
                ok: false,
                diagnostics: [{
                  code: "capability/denied",
                  severity: "error",
                  message: decision.reason ?? `Capability "${call.name}" was denied.`,
                  phase: "host-effect",
                  ...(call.span ? { span: call.span } : {}),
                  details: { capability: call.name, effect: call.effect },
                }],
              };
            }
          } catch {
            return {
              ok: false,
              diagnostics: [{
                code: "capability/denied",
                severity: "error",
                message: `Host policy hook failed for capability "${call.name}".`,
                phase: "host-effect",
                ...(call.span ? { span: call.span } : {}),
                details: { capability: call.name, effect: call.effect },
              }],
            };
          }
        }
        try {
          const result = await capability.handler(...args);
          if (result.ok) return { ok: true, value: result.value };
          return {
            ok: false,
            diagnostics: result.diagnostics.some(d => d.severity === "error")
              ? result.diagnostics
              : failure("host-effect/failed", "Capability failed without an error diagnostic.", manifest).diagnostics,
          };
        } catch {
          return { ok: false, diagnostics: failure("host-effect/failed", "Capability handler threw or rejected.", manifest).diagnostics };
        }
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = Symbol("timeout");
      const answer = await Promise.race([
        handled,
        new Promise<typeof expired>(resolve => {
          if (deadline !== Infinity) timer = setTimeout(() => resolve(expired), Math.min(2_147_483_647, Math.max(0, deadline - Date.now())));
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (answer === expired || timedOut()) return abort();
      let result;
      try {
        result = answer.ok ? { ok: true as const, value: jsonProjection(answer.value) } : answer;
      } catch {
        result = { ok: false as const, diagnostics: failure("host-effect/failed", "Capability returned an invalid JSON value.", manifest).diagnostics };
      }
      state = await host.resumeHostCall({ sessionId: targetSessionId, evaluationId: call.evaluationId, callId: call.callId, result });
    }
    if (timedOut()) return timeout();
    if (state.status === "failed") {
      return {
        ok: false,
        manifest,
        diagnostics: [...priorDiagnostics, ...state.diagnostics],
        ...(state.journal ? { journal: state.journal } : {}),
      };
    }
    const resolvedType = state.result.type ?? fallbackType;
    return {
      ok: true,
      value: plainJsonFromValue(state.result.value),
      ...(state.result.printed !== undefined ? { printed: state.result.printed } : {}),
      ...(resolvedType ? { type: resolvedType } : {}),
      manifest,
      diagnostics: [...priorDiagnostics, ...state.result.diagnostics],
      ...(state.journal ? { journal: state.journal } : {}),
    };
  };

  const emit: Language["emit"] = async (source, request = {}) => {
    assertOpen();
    await prepare(request.sourceId ?? defaultSourceId);
    const emitRequest: EmitRequest = { sessionId, source, sourceId: request.sourceId ?? defaultSourceId, ...request };
    return withBundleSnapshotCache(() => host.emit!(emitRequest));
  };
  const language: Language = {
    check,
    formDescriptors() {
      assertOpen();
      return structuredClone([...irForms.values()].filter((form): form is FormDescriptor => form !== undefined));
    },
    checkIR(request) { assertOpen(); return checkIR(request, irForms); },
    async checkMany(sources) {
      assertOpen();
      const files: LanguageBatchCheckFileResult[] = [];
      for (const entry of sources) {
        const resolved = resolveBatchSource(entry);
        const checked = await check(resolved.source, { sourceId: entry.path });
        files.push({ path: entry.path, format: resolved.format, ...checked });
      }
      const diagnostics = files.flatMap(file => file.diagnostics);
      const ok = files.every(file => file.ok) && !diagnostics.some(d => d.severity === "error");
      return { ok, files, diagnostics };
    },
    describe() { assertOpen(); return description; },
    emit,
    async emitMany(sources, request = {}) {
      assertOpen();
      if (request.sharedScope) {
        if (sources.length === 0) {
          return { ok: true, files: [], declarations: [], diagnostics: [], assets: [] };
        }
        for (const entry of sources) {
          if (moduleIds.has(normalizeModuleId(entry.path)) || entry.path === modulePrelude) {
            throw new TypeError("Program sourceId collides with a vocabulary module ID.");
          }
        }
        const resolvedEntries = sources.map(entry => ({
          entry,
          ...resolveBatchSource(entry),
        }));
        const uniqueSourceIds: string[] = [];
        const seenSourceIds = new Set<string>();
        for (const { entry } of resolvedEntries) {
          if (!seenSourceIds.has(entry.path)) {
            seenSourceIds.add(entry.path);
            uniqueSourceIds.push(entry.path);
          }
        }
        const batchSession = new LanguageSession({
          id: `${sessionId}:shared-emit`,
          fileResolver: options.fileResolver,
          elaborationStepLimit,
          ...(modulePrelude
            ? {
                projects: [
                  {
                    id: "language",
                    base: "main.lisp",
                    prelude: `./${modulePrelude}`,
                    modules: uniqueSourceIds.map(id => normalizeModuleId(id)),
                  },
                ],
              }
            : {}),
        });
        for (const prelude of preludes) {
          batchSession.rememberSource({ id: prelude.id, text: prelude.source, kind: "prelude" });
        }
        for (const module of modules) {
          batchSession.rememberSource({ id: module.id, text: module.source, kind: "source" });
        }
        if (modulePrelude && moduleBarrelSource !== undefined) {
          batchSession.rememberSource({ id: modulePrelude, text: moduleBarrelSource, kind: "source" });
        }
        for (const { entry, source } of resolvedEntries) {
          batchSession.rememberSource({ id: entry.path, text: source, kind: "source" });
        }
        const sharedResult = await withBundleSnapshotCache(async () =>
          batchSession.withFiles(() => emitArtifact({
            session: batchSession,
            sourceIds: uniqueSourceIds,
            ...(request.backend !== undefined ? { backend: request.backend } : {}),
          })),
        );
        const diagnosticsByPath = new Map<string, Diagnostic[]>();
        for (const diagnostic of sharedResult.diagnostics) {
          const id = diagnostic.span?.sourceId;
          if (id !== undefined && seenSourceIds.has(id)) {
            const list = diagnosticsByPath.get(id);
            if (list) list.push(diagnostic);
            else diagnosticsByPath.set(id, [diagnostic]);
          }
        }
        const files: LanguageBatchEmitFileResult[] = resolvedEntries.map(({ entry, format }) => {
          const fileDiagnostics = diagnosticsByPath.get(entry.path) ?? [];
          if (sharedResult.ok) {
            const filePackaged = sharedResult.artifacts.flatMap(artifact =>
              artifact.content.declarations.filter(declaration => declaration.sourceId === entry.path),
            );
            const fileDeclarations: LanguageBatchEmitDeclaration[] = filePackaged.map(declaration => ({
              ...declaration,
              path: entry.path,
            }));
            const fileResult: LanguageEmitResult = {
              ok: true,
              backend: sharedResult.backend,
              artifactCount: sharedResult.artifacts.length,
              artifacts: sharedResult.artifacts.map(artifact => {
                const artifactDecls = artifact.content.declarations.filter(
                  declaration => declaration.sourceId === entry.path,
                );
                return {
                  ...artifact,
                  content: {
                    ...artifact.content,
                    declarationCount: artifactDecls.length,
                    declarations: artifactDecls,
                    declarationTypeSummaries: artifactDecls.map(d => d.summary),
                    declarationProvenance: artifactDecls.map((d, declarationIndex) => ({
                      declarationIndex,
                      sourceId: d.sourceId,
                      formIndex: d.formIndex,
                      ...(d.span ? { span: d.span } : {}),
                    })),
                    sources: artifact.content.sources.filter(s => s.sourceId === entry.path),
                    diagnostics: fileDiagnostics,
                  },
                };
              }),
              diagnostics: fileDiagnostics,
            };
            const fileOk = !fileDiagnostics.some(d => d.severity === "error");
            return {
              path: entry.path,
              format,
              ok: fileOk,
              result: fileResult,
              declarations: fileDeclarations,
              diagnostics: fileDiagnostics,
            };
          }
          const fileOk = !fileDiagnostics.some(d => d.severity === "error");
          const fileResult: LanguageEmitResult = {
            ok: false,
            diagnostics: fileDiagnostics,
          };
          return {
            path: entry.path,
            format,
            ok: fileOk,
            result: fileResult,
            declarations: [],
            diagnostics: fileDiagnostics,
          };
        });
        const declarations = files.flatMap(file => file.declarations);
        const diagnostics = sharedResult.diagnostics;
        const ok = sharedResult.ok && files.every(file => file.ok) && !diagnostics.some(d => d.severity === "error");
        return { ok, files, declarations, diagnostics, assets: batchSession.assets };
      }
      const files: LanguageBatchEmitFileResult[] = [];
      for (const entry of sources) {
        const resolved = resolveBatchSource(entry);
        const result = await emit(resolved.source, {
          sourceId: entry.path,
          ...(request.backend !== undefined ? { backend: request.backend } : {}),
        });
        const fileDeclarations: LanguageBatchEmitDeclaration[] = result.ok
          ? result.artifacts.flatMap(artifact =>
              artifact.content.declarations.map(declaration => ({
                ...declaration,
                path: entry.path,
              })),
            )
          : [];
        const fileOk = result.ok && !result.diagnostics.some(d => d.severity === "error");
        files.push({
          path: entry.path,
          format: resolved.format,
          ok: fileOk,
          result,
          declarations: fileDeclarations,
          diagnostics: result.diagnostics,
        });
      }
      const diagnostics = files.flatMap(file => file.diagnostics);
      const declarations = files.flatMap(file => file.declarations);
      const ok = files.every(file => file.ok) && !diagnostics.some(d => d.severity === "error");
      const assets = new Map<string, FileSource>(files.flatMap(file => ((file.result as { readonly assets?: readonly FileSource[] }).assets ?? []).map(asset => [asset.id, asset] as const)));
      return { ok, files, declarations, diagnostics, assets: [...assets.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) };
    },
    async run(source, request = {}) {
      assertOpen();
      const timeoutMs = request.limits?.timeoutMs;
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) {
        throw new RangeError("timeoutMs must be between 0 and 2147483647 milliseconds.");
      }
      const sourceId = request.sourceId ?? defaultSourceId;
      const effectiveCaps = mergeCapabilities(baseCapabilities, request.capabilities);
      const useSharedSession = request.capabilities === undefined || capabilitiesHaveSameSignatures(baseCapabilities, effectiveCaps);
      const targetSessionId = useSharedSession ? sessionId : await openHydratedSession(effectiveCaps);
      const trackedProgramIds = useSharedSession ? programIds : new Set<string>();
      try {
        const checked = await checkOnSession(targetSessionId, trackedProgramIds, source, sourceId);
        if (!checked.ok) return checked;
        const deadline = timeoutMs === undefined ? Infinity : Date.now() + Math.max(0, timeoutMs);
        if (Date.now() >= deadline) {
          return failure("evaluation/aborted", "Evaluation exceeded timeoutMs.", checked.manifest);
        }
        const initialState = await host.evaluateInSession({
          sessionId: targetSessionId,
          source,
          sourceId,
          stepLimit: request.limits?.steps,
          ...(timeoutMs !== undefined ? { timeoutMs: Math.max(0, deadline - Date.now()) } : {}),
          ...(request.journal ? { journal: request.journal } : {}),
          ...(request.onJournalEntry ? { onJournalEntry: request.onJournalEntry } : {}),
        });
        return await driveHostCalls({
          targetSessionId,
          initialState,
          manifest: checked.manifest,
          priorDiagnostics: checked.diagnostics,
          fallbackType: checked.type,
          effectiveCaps,
          onHostCall: request.onHostCall ?? options.onHostCall,
          deadline,
        });
      } finally {
        if (!useSharedSession) {
          await host.closeSession({ sessionId: targetSessionId });
        }
      }
    },
    openRepl: async function openRepl(replOptions: LanguageReplOptions = {}): Promise<LanguageRepl> {
      assertOpen();
      const replBaseCaps = mergeCapabilities(baseCapabilities, replOptions.capabilities);
      let replSessionId = await openHydratedSession(replBaseCaps);
      let replProgramIds = new Set<string>();
      const acceptedCells: LanguageReplCell[] = [];
      const declarationCells: LanguageReplCell[] = [];
      const preludeFormNames = new Set(description.forms.map(form => form.name));
      let cellCounter = 0;
      let replClosed = false;
      const assertReplOpen = () => {
        assertOpen();
        if (replClosed) throw new Error("Forma REPL session is closed.");
      };
      const nextCellId = (): string => {
        let candidate: string;
        do {
          cellCounter += 1;
          candidate = `repl-${cellCounter}.lisp`;
        } while (moduleIds.has(normalizeModuleId(candidate)) || candidate === modulePrelude);
        return candidate;
      };
      const repl: LanguageRepl = {
        async eval(source, evalOptions = {}) {
          assertReplOpen();
          const limits = evalOptions.limits ?? replOptions.limits;
          const timeoutMs = limits?.timeoutMs;
          if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) {
            throw new RangeError("timeoutMs must be between 0 and 2147483647 milliseconds.");
          }
          const sourceId = evalOptions.sourceId ?? nextCellId();
          if (preludeFormNames.size > 0 && isPreludeFormOnlySource(source, preludeFormNames)) {
            const candidateCells = [...declarationCells, { sourceId, source }];
            const emitted = await language.emitMany(
              candidateCells.map(cell => ({ path: cell.sourceId, source: cell.source, format: "lisp" as const })),
              { sharedScope: true },
            );
            if (!emitted.ok) {
              return { ok: false, manifest: emptyManifest, diagnostics: emitted.diagnostics };
            }
            const cellEntry = { sourceId, source };
            declarationCells.push(cellEntry);
            acceptedCells.push(cellEntry);
            const cellDeclarations = emitted.declarations.filter(d => d.path === sourceId);
            return {
              ok: true,
              value: cellDeclarations.map(d => d.payload),
              manifest: emptyManifest,
              diagnostics: emitted.diagnostics,
            };
          }
          await prepareOnSession(replSessionId, replProgramIds, sourceId);
          const effectiveCaps = mergeCapabilities(replBaseCaps, evalOptions.capabilities);
          const reconfiguredCaps =
            evalOptions.capabilities !== undefined && !capabilitiesHaveSameSignatures(replBaseCaps, effectiveCaps);
          if (reconfiguredCaps) {
            await host.configureSession({ sessionId: replSessionId, hostBuiltins: toHostBuiltins(effectiveCaps) });
          }
          try {
            const deadline = timeoutMs === undefined ? Infinity : Date.now() + Math.max(0, timeoutMs);
            if (Date.now() >= deadline) {
              return failure("evaluation/aborted", "Evaluation exceeded timeoutMs.", emptyManifest);
            }
            const initialState = await host.replSubmit({
              sessionId: replSessionId,
              source,
              sourceId,
              stepLimit: limits?.steps,
              ...(timeoutMs !== undefined ? { timeoutMs: Math.max(0, deadline - Date.now()) } : {}),
              ...(evalOptions.journal ? { journal: evalOptions.journal } : {}),
              ...(evalOptions.onJournalEntry ? { onJournalEntry: evalOptions.onJournalEntry } : {}),
            });
            const result = await driveHostCalls({
              targetSessionId: replSessionId,
              initialState,
              manifest: emptyManifest,
              priorDiagnostics: [],
              effectiveCaps,
              onHostCall: evalOptions.onHostCall ?? replOptions.onHostCall ?? options.onHostCall,
              deadline,
            });
            if (result.ok) {
              acceptedCells.push({ sourceId, source });
            }
            return result;
          } finally {
            if (reconfiguredCaps) {
              await host.configureSession({ sessionId: replSessionId, hostBuiltins: toHostBuiltins(replBaseCaps) });
            }
          }
        },
        async check(source, sourceOptions = {}) {
          assertReplOpen();
          const sourceId = sourceOptions.sourceId ?? `repl-check-${cellCounter + 1}.lisp`;
          return checkOnSession(replSessionId, replProgramIds, source, sourceId);
        },
        async declarations() {
          assertReplOpen();
          if (declarationCells.length === 0) return [];
          const emitted = await language.emitMany(
            declarationCells.map(cell => ({ path: cell.sourceId, source: cell.source, format: "lisp" as const })),
            { sharedScope: true },
          );
          return emitted.declarations;
        },
        cells() {
          assertReplOpen();
          return [...acceptedCells];
        },
        async reset() {
          assertReplOpen();
          const freshSessionId = await openHydratedSession(replBaseCaps);
          const oldSessionId = replSessionId;
          replSessionId = freshSessionId;
          replProgramIds = new Set<string>();
          acceptedCells.length = 0;
          declarationCells.length = 0;
          cellCounter = 0;
          await host.closeSession({ sessionId: oldSessionId });
        },
        snapshot() {
          assertReplOpen();
          return {
            format: REPL_SNAPSHOT_FORMAT,
            preludeDigest,
            cells: acceptedCells.map(cell => ({ sourceId: cell.sourceId, source: cell.source })),
          };
        },
        async close() {
          if (!replClosed) {
            replClosed = true;
            openRepls.delete(repl);
            await host.closeSession({ sessionId: replSessionId });
          }
        },
      };
      openRepls.add(repl);
      return repl;
    },
    async resumeRepl(snapshot: LanguageReplSnapshot, resumeOptions: LanguageResumeReplOptions = {}): Promise<LanguageRepl> {
      assertOpen();
      if (!isLanguageReplSnapshot(snapshot)) {
        throw new TypeError("Invalid REPL snapshot: expected a forma-repl-snapshot:v1 payload.");
      }
      if (resumeOptions.allowPreludeMismatch !== true && snapshot.preludeDigest !== preludeDigest) {
        throw new Error(
          `REPL snapshot preludeDigest mismatch (snapshot=${snapshot.preludeDigest}, language=${preludeDigest}). Pass { allowPreludeMismatch: true } to force replay.`,
        );
      }
      const repl = await language.openRepl(resumeOptions);
      try {
        for (const cell of snapshot.cells) {
          const result = await repl.eval(cell.source, { sourceId: cell.sourceId });
          if (!result.ok) {
            throw new LanguageInitializationError(result.diagnostics);
          }
        }
        return repl;
      } catch (error) {
        await repl.close();
        throw error;
      }
    },
    async close() {
      if (!closed) {
        closed = true;
        const toClose = [...openRepls];
        openRepls.clear();
        for (const repl of toClose) {
          await repl.close();
        }
        await host.closeSession({ sessionId });
      }
    },
  };
  return language;
}

export function isLanguageReplSnapshot(value: unknown): value is LanguageReplSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.format !== REPL_SNAPSHOT_FORMAT) return false;
  if (typeof record.preludeDigest !== "string" || record.preludeDigest.length === 0) return false;
  if (!Array.isArray(record.cells)) return false;
  return record.cells.every(
    cell =>
      typeof cell === "object" &&
      cell !== null &&
      !Array.isArray(cell) &&
      typeof (cell as Record<string, unknown>).sourceId === "string" &&
      typeof (cell as Record<string, unknown>).source === "string",
  );
}

/**
 * Gzip-compress a `LanguageReplSnapshot` into a compact base64 string using
 * Web-standard `CompressionStream("gzip")` (zero `node:*` imports).
 */
export async function compressReplSnapshot(snapshot: LanguageReplSnapshot): Promise<string> {
  if (!isLanguageReplSnapshot(snapshot)) {
    throw new TypeError("Invalid REPL snapshot: expected a forma-repl-snapshot:v1 payload.");
  }
  if (typeof CompressionStream === "undefined") {
    throw new Error("CompressionStream is not available in this runtime");
  }
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  const compressed = await runByteStreamTransform(bytes, new CompressionStream("gzip"));
  return encodeBase64Bytes(compressed);
}

/**
 * Decompress a base64-encoded gzipped `LanguageReplSnapshot` using
 * Web-standard `DecompressionStream("gzip")` (zero `node:*` imports).
 */
export async function decompressReplSnapshot(encoded: string): Promise<LanguageReplSnapshot> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream is not available in this runtime");
  }
  const compressedBytes = decodeBase64Bytes(encoded);
  const decompressedBytes = await runByteStreamTransform(compressedBytes, new DecompressionStream("gzip"));
  const json = new TextDecoder().decode(decompressedBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(
      `Corrupt compressed REPL snapshot: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!isLanguageReplSnapshot(parsed)) {
    throw new Error("Corrupt compressed REPL snapshot: invalid forma-repl-snapshot:v1 envelope");
  }
  return parsed;
}

function isPreludeFormOnlySource(source: string, preludeFormNames: ReadonlySet<string>): boolean {
  const parsed = parse(source);
  if (parsed.errors.length > 0) return false;
  const exprs = toSExprMany(parsed.redTree);
  if (exprs.length === 0) return false;
  return exprs.every(expr => expr._tag === "List" && expr.items[0]?._tag === "Sym" && preludeFormNames.has(expr.items[0].name));
}

function computePreludeDigest(
  preludes: readonly { readonly id: string; readonly source: string }[],
  modules: readonly { readonly id: string; readonly source: string }[],
): string {
  const payload = JSON.stringify({
    preludes: preludes.map(p => [p.id, p.source]),
    modules: modules.map(m => [normalizeModuleId(m.id), m.source]),
  });
  return hashSourceText(payload);
}

function capabilitySignatureKey(capability: LanguageCapability): string {
  return JSON.stringify({
    arity: capability.arity,
    typeScheme: capability.typeScheme ?? null,
    untyped: capability.untyped === true,
    purity: capability.purity ?? null,
  });
}

function capabilitiesHaveSameSignatures(
  a: ReadonlyMap<string, LanguageCapability>,
  b: ReadonlyMap<string, LanguageCapability>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [name, capA] of a) {
    const capB = b.get(name);
    if (!capB || capabilitySignatureKey(capA) !== capabilitySignatureKey(capB)) return false;
  }
  return true;
}

async function runByteStreamTransform(
  input: Uint8Array,
  transform: TransformStream<Uint8Array, Uint8Array>,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  const writePromise = writer.write(input).then(() => writer.close());
  const reader = transform.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function decodeBase64Bytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function resolveBatchSource(entry: LanguageBatchSource): { readonly source: string; readonly format: "lisp" | "markdown" } {
  const format: "lisp" | "markdown" =
    entry.format === "markdown" || ((entry.format === undefined || entry.format === "auto") && isMarkdownPath(entry.path))
      ? "markdown"
      : "lisp";
  return {
    format,
    source: format === "markdown" ? extractLiterateForma(entry.source) : entry.source,
  };
}

function jsonProjection(value: LanguageJson): ValueProjection {
  if (value === null) return { kind: "nil" };
  if (typeof value === "boolean") return { kind: "bool", value };
  if (typeof value === "string") return { kind: "string", value };
  if (typeof value === "number" && Number.isFinite(value)) return { kind: Number.isSafeInteger(value) && !Object.is(value, -0) ? "int" : "float", value };
  if (Array.isArray(value)) return { kind: "vector", items: value.map(jsonProjection) };
  if (typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return { kind: "map", entries: Object.entries(value).map(([key, item]) => ({ key: { kind: "string", value: key }, value: jsonProjection(item) })) };
  }
  throw new Error("Expected a JSON value.");
}
