/**
 * Session-local bounded revision store for immutable `CapturedGraph` snapshots
 * (RFC 0031, Wave 2 Card 2A).
 *
 * Key properties:
 * - Strictly keyed by explicit non-empty `sessionId` — never falls back to a
 *   shared or default store across sessions.
 * - Instance-scoped opaque handle IDs so independent store instances (even if
 *   both have a session named `"default"`) never collide on handle IDs.
 * - Server-side digest computation (`sourceDigest`, prelude `digest`,
 *   `graphDigest`, `profileDigest`) — caller-supplied digests are ignored.
 * - Enforces `maxModulesPerGraph`, `maxModuleBytes`, and bounded LRU eviction
 *   at `maxRevisionsPerSession` before allocation.
 * - Fails closed with `semantic/unknown-revision` on unknown, discarded,
 *   evicted, or foreign-session handles, and `semantic/stale-revision` on
 *   handle digest mismatch.
 *
 * Browser-safe: contains ZERO `node:*` imports.
 */
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { engineVersion as DEFAULT_ENGINE_VERSION } from "@forma-language/core/engine";
import { normalizeModuleId, type PackageTable } from "@forma-language/core/modules";
import { sha256 } from "@forma-language/core/prelude-sdk";
import {
  DEFAULT_TOOLCHAIN_LANGUAGE_PROFILE,
  defaultTypecheckToolchain,
  type ToolchainDigest,
} from "@forma-language/core/store-policies";
import type { TypePolicy } from "@forma-language/host/types";
import {
  SEMANTIC_DEFAULT_LIMITS,
  computeGraphDigest,
  computeProfileDigest,
  validateSemanticLimits,
  type CapturedGraph,
  type CapturedImportEdge,
  type CapturedModule,
  type CapturedPrelude,
  type CapturedProject,
  type SemanticErrorCode,
  type SemanticLimits,
  type SemanticRevisionHandle,
  type SemanticValidationIssue,
} from "@forma-language/semantic";
import type { CapturedGraphResolver } from "./runner.js";

// ---------------------------------------------------------------------------
// Public types & errors
// ---------------------------------------------------------------------------

export class SemanticRevisionError extends Error {
  readonly code: SemanticErrorCode;
  readonly issues: readonly SemanticValidationIssue[];
  readonly diagnostics: readonly Diagnostic[];

  constructor(options: {
    readonly code: SemanticErrorCode;
    readonly message: string;
    readonly issues?: readonly SemanticValidationIssue[] | undefined;
    readonly diagnostics?: readonly Diagnostic[] | undefined;
  }) {
    super(options.message);
    this.name = "SemanticRevisionError";
    this.code = options.code;
    this.issues = options.issues ?? [];
    this.diagnostics = options.diagnostics ?? [];
  }
}

export interface PinModuleInput {
  readonly moduleId: string;
  readonly source: string;
  readonly imports?: readonly CapturedImportEdge[] | undefined;
  /** Ignored on input; always recomputed server-side from `source`. */
  readonly sourceDigest?: string | undefined;
}

export interface PinPreludeInput {
  readonly id: string;
  readonly source: string;
  /** Ignored on input; always recomputed server-side from `source`. */
  readonly digest?: string | undefined;
}

export interface PinGraphInput {
  readonly entryModuleId: string;
  readonly modules: readonly PinModuleInput[];
  readonly preludes?: readonly PinPreludeInput[] | undefined;
  readonly packages?: PackageTable | undefined;
  readonly projects?: readonly CapturedProject[] | undefined;
  readonly typePolicy?: TypePolicy | undefined;
  readonly languageProfile?: string | undefined;
  readonly engineVersion?: string | undefined;
  readonly toolchainDigest?: ToolchainDigest | undefined;
  readonly label?: string | undefined;
  readonly parentRevisionId?: string | undefined;
  /** Ignored on input; always recomputed server-side. */
  readonly graphDigest?: string | undefined;
  /** Ignored on input; always recomputed server-side. */
  readonly profileDigest?: string | undefined;
}

export interface PinnedRevisionRecord {
  readonly handle: SemanticRevisionHandle;
  readonly graph: CapturedGraph;
  readonly sessionId: string;
  readonly createdAtSequence: number;
  readonly label?: string | undefined;
  readonly parentRevisionId?: string | undefined;
}

export interface SemanticRevisionStoreOptions {
  readonly limits?: Partial<SemanticLimits> | undefined;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();
let nextStoreInstanceCounter = 0;

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function generateStoreToken(): string {
  nextStoreInstanceCounter += 1;
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return `${nextStoreInstanceCounter}-${cryptoObj.randomUUID().slice(0, 8)}`;
  }
  const randomPart = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  return `${nextStoreInstanceCounter}-${randomPart}`;
}

function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    const cloned = value.map((item) => deepFreezeClone(item));
    return Object.freeze(cloned) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      out[key] = deepFreezeClone(entry);
    }
  }
  return Object.freeze(out) as T;
}

function requireSessionId(sessionId: unknown): string {
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    throw new SemanticRevisionError({
      code: "semantic/invalid-request",
      message: "Expected non-empty sessionId (no default session fallback is permitted)",
      issues: [
        {
          code: "semantic/invalid-request",
          path: "sessionId",
          message: "Expected non-empty sessionId",
        },
      ],
    });
  }
  return sessionId;
}

function extractRevisionRef(
  revisionIdOrHandle: string | SemanticRevisionHandle,
): {
  readonly id: string;
  readonly expectedGraphDigest?: string | undefined;
  readonly expectedProfileDigest?: string | undefined;
} {
  if (typeof revisionIdOrHandle === "string") {
    if (revisionIdOrHandle.trim().length === 0) {
      throw new SemanticRevisionError({
        code: "semantic/unknown-revision",
        message: "Revision id must be a non-empty string",
      });
    }
    return { id: revisionIdOrHandle };
  }
  if (
    !revisionIdOrHandle ||
    typeof revisionIdOrHandle !== "object" ||
    typeof revisionIdOrHandle.id !== "string" ||
    revisionIdOrHandle.id.trim().length === 0
  ) {
    throw new SemanticRevisionError({
      code: "semantic/unknown-revision",
      message: "Invalid revision handle",
    });
  }
  return {
    id: revisionIdOrHandle.id,
    expectedGraphDigest: revisionIdOrHandle.graphDigest,
    expectedProfileDigest: revisionIdOrHandle.profileDigest,
  };
}

/**
 * Compute the canonical `sha256:<hex>` source digest for a module or prelude.
 */
export function computeSourceDigest(source: string): string {
  return `sha256:${sha256(source)}`;
}

/**
 * Validate bounds and construct an immutable, server-digested `CapturedGraph`
 * from a `PinGraphInput`. Caller-supplied `sourceDigest`, `digest`,
 * `graphDigest`, and `profileDigest` fields are always ignored and recomputed.
 */
export function buildImmutableCapturedGraph(
  graphInput: PinGraphInput,
  limits: SemanticLimits = SEMANTIC_DEFAULT_LIMITS,
): CapturedGraph {
  if (!graphInput || typeof graphInput !== "object") {
    throw new SemanticRevisionError({
      code: "semantic/invalid-request",
      message: "Expected graphInput object",
      issues: [
        {
          code: "semantic/invalid-request",
          path: "graphInput",
          message: "Expected graphInput object",
        },
      ],
    });
  }

  if (
    typeof graphInput.entryModuleId !== "string" ||
    graphInput.entryModuleId.trim().length === 0
  ) {
    throw new SemanticRevisionError({
      code: "semantic/invalid-request",
      message: "Expected non-empty entryModuleId",
      issues: [
        {
          code: "semantic/invalid-request",
          path: "graphInput.entryModuleId",
          message: "Expected non-empty entryModuleId",
        },
      ],
    });
  }

  if (!Array.isArray(graphInput.modules) || graphInput.modules.length === 0) {
    throw new SemanticRevisionError({
      code: "semantic/invalid-request",
      message: "Graph must contain at least one module",
      issues: [
        {
          code: "semantic/invalid-request",
          path: "graphInput.modules",
          message: "Graph must contain at least one module",
        },
      ],
    });
  }

  // Enforce module count cap BEFORE allocating captured module structures.
  if (graphInput.modules.length > limits.maxModulesPerGraph) {
    throw new SemanticRevisionError({
      code: "semantic/limit-exceeded",
      message: `Module count (${graphInput.modules.length}) exceeds maxModulesPerGraph (${limits.maxModulesPerGraph})`,
      issues: [
        {
          code: "semantic/limit-exceeded",
          path: "graphInput.modules",
          message: `Module count (${graphInput.modules.length}) exceeds maxModulesPerGraph (${limits.maxModulesPerGraph})`,
        },
      ],
    });
  }

  const normalizedEntryId = normalizeModuleId(graphInput.entryModuleId);
  const seenModuleIds = new Set<string>();
  const capturedModules: CapturedModule[] = [];

  for (let i = 0; i < graphInput.modules.length; i++) {
    const raw = graphInput.modules[i];
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.moduleId !== "string" ||
      raw.moduleId.trim().length === 0 ||
      typeof raw.source !== "string"
    ) {
      throw new SemanticRevisionError({
        code: "semantic/invalid-request",
        message: `Invalid module entry at index ${i}`,
        issues: [
          {
            code: "semantic/invalid-request",
            path: `graphInput.modules[${i}]`,
            message: "Expected module with non-empty string moduleId and string source",
          },
        ],
      });
    }

    const normalizedId = normalizeModuleId(raw.moduleId);
    if (seenModuleIds.has(normalizedId)) {
      throw new SemanticRevisionError({
        code: "semantic/invalid-request",
        message: `Duplicate moduleId "${normalizedId}" in graph`,
        issues: [
          {
            code: "semantic/invalid-request",
            path: `graphInput.modules[${i}].moduleId`,
            message: `Duplicate moduleId "${normalizedId}"`,
          },
        ],
      });
    }
    seenModuleIds.add(normalizedId);

    // Enforce per-module byte cap BEFORE hashing/storing.
    const byteLen = utf8ByteLength(raw.source);
    if (byteLen > limits.maxModuleBytes) {
      throw new SemanticRevisionError({
        code: "semantic/limit-exceeded",
        message: `Module "${normalizedId}" size (${byteLen} bytes) exceeds maxModuleBytes (${limits.maxModuleBytes})`,
        issues: [
          {
            code: "semantic/limit-exceeded",
            path: `graphInput.modules[${i}].source`,
            message: `Module "${normalizedId}" size (${byteLen} bytes) exceeds maxModuleBytes (${limits.maxModuleBytes})`,
          },
        ],
      });
    }

    const rawImports = raw.imports ?? [];
    if (!Array.isArray(rawImports)) {
      throw new SemanticRevisionError({
        code: "semantic/invalid-request",
        message: `Expected imports array for module "${normalizedId}"`,
        issues: [
          {
            code: "semantic/invalid-request",
            path: `graphInput.modules[${i}].imports`,
            message: "Expected imports array",
          },
        ],
      });
    }

    const capturedImports: CapturedImportEdge[] = rawImports
      .map((edge, edgeIdx) => {
        if (
          !edge ||
          typeof edge !== "object" ||
          typeof edge.specifier !== "string" ||
          edge.specifier.length === 0 ||
          typeof edge.resolvedModuleId !== "string" ||
          edge.resolvedModuleId.trim().length === 0
        ) {
          throw new SemanticRevisionError({
            code: "semantic/invalid-request",
            message: `Invalid import edge at module "${normalizedId}" index ${edgeIdx}`,
            issues: [
              {
                code: "semantic/invalid-request",
                path: `graphInput.modules[${i}].imports[${edgeIdx}]`,
                message: "Expected import edge with non-empty specifier and resolvedModuleId",
              },
            ],
          });
        }
        return Object.freeze({
          specifier: edge.specifier,
          resolvedModuleId: normalizeModuleId(edge.resolvedModuleId),
        });
      })
      .sort(
        (a, b) =>
          compareStrings(a.specifier, b.specifier) ||
          compareStrings(a.resolvedModuleId, b.resolvedModuleId),
      );

    capturedModules.push(
      Object.freeze({
        moduleId: normalizedId,
        source: raw.source,
        sourceDigest: computeSourceDigest(raw.source),
        imports: Object.freeze(capturedImports),
      }),
    );
  }

  if (!seenModuleIds.has(normalizedEntryId)) {
    throw new SemanticRevisionError({
      code: "semantic/invalid-request",
      message: `Entry module "${normalizedEntryId}" is not present in graph modules`,
      issues: [
        {
          code: "semantic/invalid-request",
          path: "graphInput.entryModuleId",
          message: `Entry module "${normalizedEntryId}" is not present in graph modules`,
        },
      ],
    });
  }

  // Sort modules deterministically by normalized moduleId.
  capturedModules.sort((a, b) => compareStrings(a.moduleId, b.moduleId));

  // Preserve exact prelude load order (prelude evaluation order is semantic).
  const rawPreludes = graphInput.preludes ?? [];
  if (!Array.isArray(rawPreludes)) {
    throw new SemanticRevisionError({
      code: "semantic/invalid-request",
      message: "Expected preludes to be an array",
      issues: [
        {
          code: "semantic/invalid-request",
          path: "graphInput.preludes",
          message: "Expected preludes array",
        },
      ],
    });
  }

  // Enforce prelude count cap BEFORE allocating/hashing prelude structures.
  if (rawPreludes.length > limits.maxModulesPerGraph) {
    throw new SemanticRevisionError({
      code: "semantic/limit-exceeded",
      message: `Prelude count (${rawPreludes.length}) exceeds maxModulesPerGraph (${limits.maxModulesPerGraph})`,
      issues: [
        {
          code: "semantic/limit-exceeded",
          path: "graphInput.preludes",
          message: `Prelude count (${rawPreludes.length}) exceeds maxModulesPerGraph (${limits.maxModulesPerGraph})`,
        },
      ],
    });
  }

  const capturedPreludes: CapturedPrelude[] = [];
  for (let i = 0; i < rawPreludes.length; i++) {
    const p = rawPreludes[i];
    if (
      !p ||
      typeof p !== "object" ||
      typeof p.id !== "string" ||
      p.id.trim().length === 0 ||
      typeof p.source !== "string"
    ) {
      throw new SemanticRevisionError({
        code: "semantic/invalid-request",
        message: `Invalid prelude entry at index ${i}`,
        issues: [
          {
            code: "semantic/invalid-request",
            path: `graphInput.preludes[${i}]`,
            message: "Expected prelude with non-empty string id and string source",
          },
        ],
      });
    }
    const byteLen = utf8ByteLength(p.source);
    if (byteLen > limits.maxModuleBytes) {
      throw new SemanticRevisionError({
        code: "semantic/limit-exceeded",
        message: `Prelude "${p.id}" size (${byteLen} bytes) exceeds maxModuleBytes (${limits.maxModuleBytes})`,
        issues: [
          {
            code: "semantic/limit-exceeded",
            path: `graphInput.preludes[${i}].source`,
            message: `Prelude "${p.id}" size (${byteLen} bytes) exceeds maxModuleBytes (${limits.maxModuleBytes})`,
          },
        ],
      });
    }
    capturedPreludes.push(
      Object.freeze({
        id: p.id,
        source: p.source,
        digest: computeSourceDigest(p.source),
      }),
    );
  }

  const packages =
    graphInput.packages !== undefined
      ? deepFreezeClone(graphInput.packages)
      : undefined;
  const projects =
    graphInput.projects !== undefined
      ? Object.freeze(
          graphInput.projects.map((proj) =>
            Object.freeze({
              id: proj.id,
              base: proj.base,
              ...(proj.prelude !== undefined ? { prelude: proj.prelude } : {}),
              ...(proj.modules !== undefined
                ? { modules: Object.freeze([...proj.modules]) }
                : {}),
            }),
          ),
        )
      : undefined;
  const typePolicy =
    graphInput.typePolicy !== undefined
      ? deepFreezeClone(graphInput.typePolicy)
      : undefined;

  const languageProfile =
    typeof graphInput.languageProfile === "string" &&
    graphInput.languageProfile.trim().length > 0
      ? graphInput.languageProfile
      : DEFAULT_TOOLCHAIN_LANGUAGE_PROFILE;
  const engineVersion =
    typeof graphInput.engineVersion === "string" &&
    graphInput.engineVersion.trim().length > 0
      ? graphInput.engineVersion
      : DEFAULT_ENGINE_VERSION;
  const toolchainDigest =
    graphInput.toolchainDigest ??
    defaultTypecheckToolchain({
      languageProfile,
      checkerVersion: engineVersion,
      preludes: capturedPreludes.map((p) => ({ id: p.id, digest: p.digest })),
    });

  // Always compute graphDigest and profileDigest server-side.
  const graphDigest = computeGraphDigest({
    entryModuleId: normalizedEntryId,
    modules: capturedModules,
    preludes: capturedPreludes,
    ...(packages !== undefined ? { packages } : {}),
    ...(projects !== undefined ? { projects } : {}),
  });
  const profileDigest = computeProfileDigest({
    languageProfile,
    engineVersion,
    toolchainDigest,
    ...(typePolicy !== undefined ? { typePolicy } : {}),
  });

  return Object.freeze({
    entryModuleId: normalizedEntryId,
    modules: Object.freeze(capturedModules),
    preludes: Object.freeze(capturedPreludes),
    ...(packages !== undefined ? { packages } : {}),
    ...(projects !== undefined ? { projects } : {}),
    ...(typePolicy !== undefined ? { typePolicy } : {}),
    languageProfile,
    engineVersion,
    toolchainDigest,
    graphDigest,
    profileDigest,
  });
}

// ---------------------------------------------------------------------------
// Session-local bounded revision store
// ---------------------------------------------------------------------------

/**
 * Bounded, strictly session-local registry of immutable `CapturedGraph`
 * revisions.
 *
 * Each `sessionId` owns an independent LRU map capped at
 * `limits.maxRevisionsPerSession`. There is NO default or fallback session;
 * cross-session, evicted, discarded, and foreign-store handles all fail closed
 * with `semantic/unknown-revision`.
 */
export class SemanticRevisionStore {
  readonly #limits: SemanticLimits;
  readonly #storeToken: string;
  readonly #sessions = new Map<string, Map<string, PinnedRevisionRecord>>();
  #sequence = 0;

  constructor(options?: SemanticRevisionStoreOptions) {
    const limitsRes = validateSemanticLimits(options?.limits);
    if (!limitsRes.ok) {
      const first = limitsRes.issues[0]!;
      throw new SemanticRevisionError({
        code: first.code,
        message: `${first.path}: ${first.message}`,
        issues: limitsRes.issues,
      });
    }
    this.#limits = limitsRes.value;
    this.#storeToken = generateStoreToken();
  }

  get limits(): SemanticLimits {
    return this.#limits;
  }

  /**
   * Pin an immutable module graph into `sessionId`'s local revision registry.
   * Recomputes all digests server-side, enforces `maxModulesPerGraph` and
   * `maxModuleBytes`, and evicts the least-recently-used revision when the
   * session reaches `maxRevisionsPerSession`.
   */
  pin(sessionId: string, graphInput: PinGraphInput): PinnedRevisionRecord {
    const sid = requireSessionId(sessionId);
    const graph = buildImmutableCapturedGraph(graphInput, this.#limits);
    return this.pinCapturedGraph(sid, graph, {
      ...(graphInput.label !== undefined ? { label: graphInput.label } : {}),
      ...(graphInput.parentRevisionId !== undefined
        ? { parentRevisionId: graphInput.parentRevisionId }
        : {}),
    });
  }

  /**
   * Pin a pre-built immutable `CapturedGraph` (used internally by `candidates.ts`
   * after validation). Still recomputes digests if needed? No — callers of this
   * helper have already validated through `buildImmutableCapturedGraph`, but we
   * still enforce session bounds and LRU eviction here.
   */
  pinCapturedGraph(
    sessionId: string,
    graph: CapturedGraph,
    meta?: {
      readonly label?: string | undefined;
      readonly parentRevisionId?: string | undefined;
    },
  ): PinnedRevisionRecord {
    const sid = requireSessionId(sessionId);
    let bucket = this.#sessions.get(sid);
    if (!bucket) {
      bucket = new Map<string, PinnedRevisionRecord>();
      this.#sessions.set(sid, bucket);
    }

    // Evict least-recently-used revisions to maintain `maxRevisionsPerSession`.
    while (bucket.size >= this.#limits.maxRevisionsPerSession) {
      const oldestKey = bucket.keys().next().value;
      if (oldestKey === undefined) break;
      bucket.delete(oldestKey);
    }

    this.#sequence += 1;
    const id = `rev:${this.#storeToken}:${this.#sequence}`;
    const handle: SemanticRevisionHandle = Object.freeze({
      id,
      graphDigest: graph.graphDigest,
      profileDigest: graph.profileDigest,
    });
    const record: PinnedRevisionRecord = Object.freeze({
      handle,
      graph,
      sessionId: sid,
      createdAtSequence: this.#sequence,
      ...(meta?.label !== undefined ? { label: meta.label } : {}),
      ...(meta?.parentRevisionId !== undefined
        ? { parentRevisionId: meta.parentRevisionId }
        : {}),
    });

    bucket.set(id, record);
    return record;
  }

  /**
   * Resolve a revision strictly within `sessionId`.
   * Fails closed with `semantic/unknown-revision` on unknown, discarded,
   * evicted, or foreign-session handles, and with `semantic/stale-revision`
   * when a `SemanticRevisionHandle`'s digests do not match the stored graph.
   */
  get(
    sessionId: string,
    revisionIdOrHandle: string | SemanticRevisionHandle,
  ): PinnedRevisionRecord {
    const sid = requireSessionId(sessionId);
    const ref = extractRevisionRef(revisionIdOrHandle);
    const bucket = this.#sessions.get(sid);
    const record = bucket?.get(ref.id);
    if (!bucket || !record) {
      throw new SemanticRevisionError({
        code: "semantic/unknown-revision",
        message: `Unknown revision "${ref.id}" in session "${sid}"`,
      });
    }

    if (
      (ref.expectedGraphDigest !== undefined &&
        record.handle.graphDigest !== ref.expectedGraphDigest) ||
      (ref.expectedProfileDigest !== undefined &&
        record.handle.profileDigest !== ref.expectedProfileDigest)
    ) {
      throw new SemanticRevisionError({
        code: "semantic/stale-revision",
        message: `Revision handle "${ref.id}" digests do not match pinned graph in session "${sid}"`,
      });
    }

    // Refresh LRU position.
    bucket.delete(ref.id);
    bucket.set(ref.id, record);
    return record;
  }

  /**
   * List all currently retained revisions in `sessionId` (ordered from
   * least-recently-used to most-recently-used).
   */
  list(sessionId: string): readonly PinnedRevisionRecord[] {
    const sid = requireSessionId(sessionId);
    const bucket = this.#sessions.get(sid);
    if (!bucket) return [];
    return Object.freeze([...bucket.values()]);
  }

  /**
   * Explicitly discard a single revision handle from `sessionId`.
   * Verifies `expectedGraphDigest` and `expectedProfileDigest` when a full
   * `SemanticRevisionHandle` is passed, failing closed with
   * `semantic/stale-revision` instead of silently discarding a mismatched revision.
   * Never affects any other session. Returns `true` if removed, `false` if absent.
   */
  discard(
    sessionId: string,
    revisionIdOrHandle: string | SemanticRevisionHandle,
  ): boolean {
    const sid = requireSessionId(sessionId);
    const ref = extractRevisionRef(revisionIdOrHandle);
    const bucket = this.#sessions.get(sid);
    if (!bucket) return false;
    const record = bucket.get(ref.id);
    if (!record) return false;
    if (
      (ref.expectedGraphDigest !== undefined &&
        record.handle.graphDigest !== ref.expectedGraphDigest) ||
      (ref.expectedProfileDigest !== undefined &&
        record.handle.profileDigest !== ref.expectedProfileDigest)
    ) {
      throw new SemanticRevisionError({
        code: "semantic/stale-revision",
        message: `Revision handle "${ref.id}" digests do not match pinned graph in session "${sid}"`,
      });
    }
    const removed = bucket.delete(ref.id);
    if (bucket.size === 0) {
      this.#sessions.delete(sid);
    }
    return removed;
  }

  /**
   * Clear all retained revisions for `sessionId` (called on `resetSession`,
   * `closeSession`, REPL `:reset`, and MCP disconnect). Returns the number of
   * evicted revisions. Does not reset the monotonic handle sequence so pre-reset
   * handles can never collide with post-reset handles.
   */
  clearSession(sessionId: string): number {
    const sid = requireSessionId(sessionId);
    const bucket = this.#sessions.get(sid);
    if (!bucket) return 0;
    const count = bucket.size;
    bucket.clear();
    this.#sessions.delete(sid);
    return count;
  }

  /**
   * Create a session-bound `CapturedGraphResolver` suitable for passing to
   * `createSemanticRunner(host, store.createResolver(sessionId))`.
   * Fails closed (`undefined`) for unknown, evicted, or foreign-session handles.
   */
  createResolver(sessionId: string): CapturedGraphResolver {
    const sid = requireSessionId(sessionId);
    return (handle: SemanticRevisionHandle): CapturedGraph | undefined => {
      const bucket = this.#sessions.get(sid);
      const record = bucket?.get(handle.id);
      if (!bucket || !record) return undefined;
      // Refresh LRU position on active resolution.
      bucket.delete(handle.id);
      bucket.set(handle.id, record);
      return record.graph;
    };
  }
}
