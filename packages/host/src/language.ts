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
import { extractLiterateForma, isMarkdownPath } from "@forma-language/core/source";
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
}

export interface LanguageSourceOptions {
  readonly sourceId?: string;
}

export interface LanguageBatchSource {
  readonly path: string;
  readonly source: string;
  readonly format?: "lisp" | "markdown" | "auto" | undefined;
}

export interface LanguageRunOptions extends LanguageSourceOptions {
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

export interface LanguageCheckResult {
  readonly ok: boolean;
  readonly type?: TypeProjection;
  readonly manifest: CapabilityManifest;
  readonly diagnostics: readonly Diagnostic[];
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
  check(source: string, options?: LanguageSourceOptions): Promise<LanguageCheckResult>;
  checkMany(sources: readonly LanguageBatchSource[]): Promise<LanguageBatchCheckResult>;
  run(source: string, options?: LanguageRunOptions): Promise<LanguageRunResult>;
  describe(): LanguageDescription;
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
  if (bundle !== undefined && !isPreludeBundle(bundle)) {
    throw new TypeError("Invalid preludeBundle: expected a forma-prelude-bundle:v1 payload.");
  }
  const bundlePreludes = bundle?.preludes ?? [];
  const extraPreludes = options.preludes ?? [];
  const preludes = [...bundlePreludes, ...extraPreludes];
  const modules = [...(bundle?.modules ?? []), ...(options.modules ?? [])];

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
  const { sessionId } = await host.openSession();
  const capabilities = new Map(Object.entries(options.capabilities ?? {}));
  let description: LanguageDescription;
  let modulePrelude: string | undefined;
  let moduleBarrelSource: string | undefined;
  const moduleIds = new Set(modules.map(module => normalizeModuleId(module.id)));
  let defaultSourceId = "main.lisp";
  while (moduleIds.has(defaultSourceId)) defaultSourceId = `_${defaultSourceId}`;
  const programIds = new Set<string>();
  const prepare = async (sourceId: string) => {
    if (moduleIds.has(normalizeModuleId(sourceId)) || sourceId === modulePrelude) {
      throw new TypeError("Program sourceId collides with a vocabulary module ID.");
    }
    if (modulePrelude && !programIds.has(normalizeModuleId(sourceId))) {
      programIds.add(normalizeModuleId(sourceId));
      await host.configureSession({ sessionId, projects: [{ id: "language", base: "main.lisp", prelude: `./${modulePrelude}`, modules: [...programIds] }] });
    }
  };
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("Forma language is closed."); };
  const emptyManifest: CapabilityManifest = { sources: [], preludes: [], capabilities: [] };
  const failure = (code: string, message: string, manifest: CapabilityManifest = emptyManifest): LanguageRunResult => ({
    ok: false, manifest, diagnostics: [{ code, severity: "error", message, phase: "evaluate" }],
  });
  try {
    await withBundleSnapshotCache(async () => {
      for (const [name, capability] of capabilities) {
        if (!capability.typeScheme && capability.untyped !== true) {
          throw new TypeError(`Capability "${name}" requires a typeScheme (or explicit untyped: true).`);
        }
      }
      await host.configureSession({ sessionId, hostBuiltins: [...capabilities].map(([name, capability]) => ({
        name, arity: capability.arity, typeScheme: capability.typeScheme ?? {
          kind: typeof capability.arity === "number" ? "function" : "variadic-function",
          params: Array.from({ length: typeof capability.arity === "number" ? capability.arity : capability.arity.min }, () => ({ kind: "any" as const })),
          rest: { kind: "any" }, result: { kind: "any" },
        },
        ...(capability.purity ? { purity: capability.purity } : {}),
        handler: { kind: "host-effect", effect: name },
      })) });
      let preludesToLoad: readonly { readonly id: string; readonly source: string }[] = preludes;
      if (
        bundlePreludes.length > 0 &&
        bundleMemoryCache !== undefined &&
        bundle?.snapshotKey !== undefined &&
        resolvedSessionSnapshot !== undefined
      ) {
        const hydrated = await host.hydratePreludeSession({
          sessionId,
          preludes: bundlePreludes,
          snapshotKey: bundle.snapshotKey,
          sessionSnapshot: resolvedSessionSnapshot,
        });
        if (hydrated.hydrated) {
          preludesToLoad = extraPreludes;
        }
      }
      for (const prelude of preludesToLoad) {
        const loaded = await host.loadSource({ sessionId, sourceId: prelude.id, source: prelude.source, kind: "prelude" });
        if (loaded.diagnostics.some(d => d.severity === "error")) throw new LanguageInitializationError(loaded.diagnostics);
      }
      if (modules.some(module => module.id.startsWith("/") || module.id.includes("\\") || normalizeModuleId(module.id).startsWith("../"))) {
        throw new TypeError("Module IDs must be bundle-relative paths.");
      }
      if (modules.length) {
        const loaded = await host.loadSourceBundle({ sessionId, sources: modules.map(module => ({ sourceId: module.id, source: module.source })) });
        if (loaded.diagnostics.some(d => d.severity === "error")) throw new LanguageInitializationError(loaded.diagnostics);
        modulePrelude = "__language_prelude__.lisp";
        while (modules.some(module => normalizeModuleId(module.id) === modulePrelude)) modulePrelude = `_${modulePrelude}`;
        const reexports: string[] = [];
        const exported = new Map<string, string>();
        for (const module of modules) {
          const checked = await host.moduleGraph({ sessionId, sourceId: module.id });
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
        const barrel = await host.loadSource({ sessionId, sourceId: modulePrelude, source: moduleBarrelSource });
        if (barrel.diagnostics.some(d => d.severity === "error")) throw new LanguageInitializationError(barrel.diagnostics);
      }
      description = await host.describe({ sessionId, ...(modulePrelude ? { sourceId: modulePrelude } : {}) });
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

  const check: Language["check"] = async (source, request = {}) => {
    assertOpen();
    await prepare(request.sourceId ?? defaultSourceId);
    const checked = await host.typecheck({ sessionId, source, sourceId: request.sourceId ?? defaultSourceId });
    return { ok: !checked.diagnostics.some(d => d.severity === "error"),
      ...(checked.type ? { type: checked.type } : {}),
      manifest: checked.manifest ?? emptyManifest,
      diagnostics: checked.diagnostics };
  };
  const emit: Language["emit"] = async (source, request = {}) => {
    assertOpen();
    await prepare(request.sourceId ?? defaultSourceId);
    const emitRequest: EmitRequest = { sessionId, source, sourceId: request.sourceId ?? defaultSourceId, ...request };
    return withBundleSnapshotCache(() => host.emit!(emitRequest));
  };
  return {
    check,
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
          return { ok: true, files: [], declarations: [], diagnostics: [] };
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
          emitArtifact({
            session: batchSession,
            sourceIds: uniqueSourceIds,
            ...(request.backend !== undefined ? { backend: request.backend } : {}),
          }),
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
        return { ok, files, declarations, diagnostics };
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
      return { ok, files, declarations, diagnostics };
    },
    async run(source, request = {}) {
      const timeoutMs = request.limits?.timeoutMs;
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) {
        throw new RangeError("timeoutMs must be between 0 and 2147483647 milliseconds.");
      }
      const checked = await check(source, request);
      if (!checked.ok) return checked;
      const deadline = timeoutMs === undefined ? Infinity : Date.now() + Math.max(0, timeoutMs);
      const timedOut = () => Date.now() >= deadline;
      const timeout = () => failure("evaluation/aborted", "Evaluation exceeded timeoutMs.", checked.manifest);
      const onHostCall = request.onHostCall ?? options.onHostCall;
      if (timedOut()) return timeout();
      let state = await host.evaluateInSession({ sessionId, source, sourceId: request.sourceId ?? defaultSourceId,
        stepLimit: request.limits?.steps,
        ...(timeoutMs !== undefined ? { timeoutMs: Math.max(0, deadline - Date.now()) } : {}),
        ...(request.journal ? { journal: request.journal } : {}),
        ...(request.onJournalEntry ? { onJournalEntry: request.onJournalEntry } : {}) });
      while (state.status === "host-call") {
        const call = state.call;
        const abort = async () => {
          await host.abortEvaluation({ sessionId, evaluationId: call.evaluationId, reason: "Evaluation exceeded timeoutMs." });
          return timeout();
        };
        if (timedOut()) return abort();
        const capability = capabilities.get(call.name);
        const args = call.args.map(plainJsonFromValue);
        const handled = Promise.resolve().then(async (): Promise<CapabilityResult> => {
          if (!capability) return { ok: false, diagnostics: failure("host-effect/failed", "No capability granted for this host call.", checked.manifest).diagnostics };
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
            return { ok: false, diagnostics: result.diagnostics.some(d => d.severity === "error")
              ? result.diagnostics : failure("host-effect/failed", "Capability failed without an error diagnostic.", checked.manifest).diagnostics };
          } catch {
            return { ok: false, diagnostics: failure("host-effect/failed", "Capability handler threw or rejected.", checked.manifest).diagnostics };
          }
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = Symbol("timeout");
        const answer = await Promise.race([handled, new Promise<typeof expired>(resolve => {
          if (deadline !== Infinity) timer = setTimeout(() => resolve(expired), Math.min(2_147_483_647, Math.max(0, deadline - Date.now())));
        })]);
        if (timer !== undefined) clearTimeout(timer);
        if (answer === expired || timedOut()) return abort();
        let result;
        try {
          result = answer.ok ? { ok: true as const, value: jsonProjection(answer.value) } : answer;
        } catch {
          result = { ok: false as const, diagnostics: failure("host-effect/failed", "Capability returned an invalid JSON value.", checked.manifest).diagnostics };
        }
        state = await host.resumeHostCall({ sessionId, evaluationId: call.evaluationId, callId: call.callId, result });
      }
      if (timedOut()) return timeout();
      if (state.status === "failed") return { ok: false, manifest: checked.manifest, diagnostics: [...checked.diagnostics, ...state.diagnostics], ...(state.journal ? { journal: state.journal } : {}) };
      return { ok: true, value: plainJsonFromValue(state.result.value),
        ...(state.result.printed !== undefined ? { printed: state.result.printed } : {}),
        ...(checked.type ? { type: checked.type } : {}), manifest: checked.manifest, diagnostics: [...checked.diagnostics, ...state.result.diagnostics],
        ...(state.journal ? { journal: state.journal } : {}) };
    },
    async close() {
      if (!closed) { closed = true; await host.closeSession({ sessionId }); }
    },
  };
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
