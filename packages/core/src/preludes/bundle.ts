/**
 * Portable Forma prelude bundle contract and in-memory snapshot cache.
 *
 * Zero `node:*` imports: safe for browsers, Cloudflare Edge Workers, and Node.
 *
 * @module preludes/bundle
 */

import type { Scope } from "../analysis/scope.js";
import { bootstrapFromSources, type BootstrappedPrelude } from "../descriptor/bootstrap.js";
import { parseSource } from "../engine/operations.js";
import type { Env } from "../Env.js";
import type { MechanicsAnalysisSource } from "../mechanics/analysis.js";
import type { SExpr } from "../reader/types.js";
import { sha256 } from "../source/sha256.js";
import { hashSourceText } from "../source/source.js";
import type { InferenceSnapshot } from "../type/inference-snapshot.js";
import type { TypeEnv } from "../type/substitution.js";
import { descriptorFormProvider } from "../type/unified-form-provider.js";
import {
  PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
  decodePreludeSnapshot,
  encodePreludeSnapshot,
  type PortablePreludeSnapshot,
} from "./portable-snapshot.js";
import {
  preludeSnapshotCache,
  setPreludeSnapshotCache,
  type PreludeSnapshotCache,
} from "./snapshot-cache.js";

export const PRELUDE_BUNDLE_FORMAT = "forma-prelude-bundle:v1" as const;
export const PORTABLE_PRELUDE_SESSION_FORMAT = "forma-prelude-session:v1" as const;
export const PORTABLE_PRELUDE_COMBINED_FORMAT = "forma-prelude-combined:v1" as const;
export const PRELUDE_SNAPSHOT_KEY_PREFIX = "snapshot:v1:" as const;

/**
 * Hash a prelude snapshot cache key into a compact, deterministic SHA-256 key
 * (`snapshot:v1:<sha256>`). Idempotent if the key is already hashed.
 */
export function hashPreludeSnapshotKey(key: string): string {
  if (key.startsWith(PRELUDE_SNAPSHOT_KEY_PREFIX)) return key;
  return `${PRELUDE_SNAPSHOT_KEY_PREFIX}${sha256(key)}`;
}

export interface PreludeBundleSource {
  readonly id: string;
  readonly source: string;
}

export interface PreludeDiagnosticEntry {
  readonly code: string;
  readonly summary: string;
  readonly explanation?: string | undefined;
  readonly stability?: string | undefined;
  readonly [key: string]: unknown;
}

export interface PortablePreludeSessionState {
  readonly format: typeof PORTABLE_PRELUDE_SESSION_FORMAT;
  readonly preludes: readonly { readonly id: string; readonly hash: string }[];
  readonly parsedPreludes?: readonly (readonly [string, readonly SExpr[]])[];
  readonly typeEnv: TypeEnv;
  readonly macroEnv: Env | undefined;
  readonly inferenceState: InferenceSnapshot | undefined;
  readonly mechanicsSources: readonly MechanicsAnalysisSource[] | undefined;
}

export interface PortablePreludeCombinedState {
  readonly format: typeof PORTABLE_PRELUDE_COMBINED_FORMAT;
  readonly descriptor: BootstrappedPrelude;
  readonly session?: PortablePreludeSessionState;
}

export interface HydratedPreludeSession {
  readonly parsedPreludes: readonly (readonly [string, readonly SExpr[]])[];
  readonly scope: Scope;
}

export interface HydratedPreludeCombined {
  readonly descriptor: BootstrappedPrelude;
  readonly session?: HydratedPreludeSession;
}

export interface PreludeBundle {
  readonly format: typeof PRELUDE_BUNDLE_FORMAT;
  readonly name: string;
  readonly version?: string;
  readonly digest: string;
  readonly preludes: readonly PreludeBundleSource[];
  readonly modules?: readonly PreludeBundleSource[];
  readonly diagnostics?: readonly PreludeDiagnosticEntry[] | Readonly<Record<string, unknown>>;
  readonly snapshot?: PortablePreludeSnapshot;
  readonly snapshotGzip?: string;
  readonly snapshotKey?: string;
  readonly sessionSnapshot?: PortablePreludeSnapshot;
  readonly sessionSnapshotGzip?: string;
  readonly combinedSnapshot?: PortablePreludeSnapshot;
  readonly combinedSnapshotGzip?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPreludeBundleSource(value: unknown): value is PreludeBundleSource {
  return (
    isPlainRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["source"] === "string"
  );
}

export function isPreludeDiagnosticEntry(value: unknown): value is PreludeDiagnosticEntry {
  if (!isPlainRecord(value)) return false;
  if (typeof value["code"] !== "string" || typeof value["summary"] !== "string") return false;
  if (value["explanation"] !== undefined && typeof value["explanation"] !== "string") return false;
  if (value["stability"] !== undefined && typeof value["stability"] !== "string") return false;
  return true;
}

function isPortablePreludeSnapshotLike(value: unknown): value is PortablePreludeSnapshot {
  return (
    isPlainRecord(value) &&
    value["format"] === PORTABLE_PRELUDE_SNAPSHOT_FORMAT &&
    "root" in value &&
    Array.isArray(value["nodes"])
  );
}

/**
 * Normalize a `PreludeBundle.diagnostics` payload (either an array of
 * `PreludeDiagnosticEntry` objects or a record keyed by diagnostic code) into
 * a flat `readonly PreludeDiagnosticEntry[]`.
 */
export function normalizePreludeDiagnostics(
  diagnostics: PreludeBundle["diagnostics"],
): readonly PreludeDiagnosticEntry[] | undefined {
  if (diagnostics === undefined) return undefined;
  if (Array.isArray(diagnostics)) {
    const entries = diagnostics.filter(isPreludeDiagnosticEntry);
    return entries.length > 0 ? entries : [];
  }
  if (isPlainRecord(diagnostics)) {
    const rawEntries = diagnostics["entries"];
    if (Array.isArray(rawEntries) && rawEntries.every(isPreludeDiagnosticEntry)) {
      return rawEntries;
    }
    const entries: PreludeDiagnosticEntry[] = [];
    for (const [key, value] of Object.entries(diagnostics)) {
      if (!isPlainRecord(value)) continue;
      if (typeof value["summary"] !== "string") continue;
      const code = typeof value["code"] === "string" ? value["code"] : key;
      entries.push({ ...value, code, summary: value["summary"] });
    }
    return entries.length > 0 ? entries : undefined;
  }
  return undefined;
}

function validateDecodedPreludeSessionState(
  preludes: readonly PreludeBundleSource[],
  decoded: unknown,
  descriptorPrelude: BootstrappedPrelude,
): HydratedPreludeSession | undefined {
  if (!isPlainRecord(decoded)) return undefined;
  if (decoded["format"] !== PORTABLE_PRELUDE_SESSION_FORMAT) return undefined;
  if (!Array.isArray(decoded.preludes) || decoded.preludes.length !== preludes.length) {
    return undefined;
  }
  for (let i = 0; i < preludes.length; i++) {
    const expected = preludes[i]!;
    const actual = decoded.preludes[i];
    if (
      !isPlainRecord(actual) ||
      actual["id"] !== expected.id ||
      actual["hash"] !== hashSourceText(expected.source)
    ) {
      return undefined;
    }
  }
  let resolvedParsedPreludes: readonly (readonly [string, readonly SExpr[]])[];
  if (decoded.parsedPreludes !== undefined) {
    if (
      !Array.isArray(decoded.parsedPreludes) ||
      decoded.parsedPreludes.length !== preludes.length
    ) {
      return undefined;
    }
    resolvedParsedPreludes = decoded.parsedPreludes as readonly (readonly [
      string,
      readonly SExpr[],
    ])[];
  } else {
    const reparsed: (readonly [string, readonly SExpr[]])[] = [];
    for (const entry of preludes) {
      const parsed = parseSource({ sourceId: entry.id, source: entry.source });
      if (parsed.diagnostics.some((d) => d.severity === "error")) return undefined;
      reparsed.push([entry.id, parsed.exprs]);
    }
    resolvedParsedPreludes = reparsed;
  }
  if (!(decoded.typeEnv instanceof Map)) return undefined;
  return {
    parsedPreludes: resolvedParsedPreludes,
    scope: {
      ...(decoded.mechanicsSources !== undefined
        ? { mechanicsSources: decoded.mechanicsSources as readonly MechanicsAnalysisSource[] }
        : {}),
      ...(decoded.inferenceState !== undefined
        ? { inferenceState: decoded.inferenceState as InferenceSnapshot }
        : {}),
      typeEnv: decoded.typeEnv as TypeEnv,
      macroEnv: decoded.macroEnv as Env | undefined,
      prelude: descriptorPrelude,
      formProvider: descriptorFormProvider(descriptorPrelude),
    },
  };
}

/**
 * Decode and validate a `PortablePreludeSessionState` snapshot against the
 * bundle's prelude sources and a hydrated `BootstrappedPrelude`.
 *
 * Returns `undefined` on any format mismatch, source hash mismatch, or corrupt
 * payload so callers can fall back gracefully to compiling preludes.
 */
export function hydratePreludeSessionState(
  preludes: readonly PreludeBundleSource[],
  sessionSnapshot: PortablePreludeSnapshot,
  descriptorPrelude: BootstrappedPrelude,
): HydratedPreludeSession | undefined {
  try {
    const decoded = decodePreludeSnapshot<PortablePreludeSessionState>(sessionSnapshot);
    return validateDecodedPreludeSessionState(preludes, decoded, descriptorPrelude);
  } catch {
    return undefined;
  }
}

/**
 * Decode and validate a unified `PortablePreludeCombinedState` snapshot in a
 * single graph decode pass, returning both the hydrated `BootstrappedPrelude`
 * and (when present and matching) the `HydratedPreludeSession`.
 */
export function hydratePreludeCombinedSnapshot(
  preludes: readonly PreludeBundleSource[],
  combinedSnapshot: PortablePreludeSnapshot,
): HydratedPreludeCombined | undefined {
  try {
    const decoded = decodePreludeSnapshot<PortablePreludeCombinedState>(combinedSnapshot);
    if (!isPlainRecord(decoded)) return undefined;
    if (decoded["format"] !== PORTABLE_PRELUDE_COMBINED_FORMAT) return undefined;
    if (!isPlainRecord(decoded["descriptor"])) return undefined;
    const rawDescriptor = decoded["descriptor"];
    const expectedKey = JSON.stringify([
      "descriptors",
      ["", "", ...preludes.map((entry) => entry.source)],
    ]);
    const previousCache = preludeSnapshotCache;
    let descriptor: BootstrappedPrelude;
    try {
      setPreludeSnapshotCache({
        get<V>(key: string): V | undefined {
          if (key === expectedKey) return rawDescriptor as V;
          return previousCache?.get<V>(key);
        },
        set() {
          // Read-only hydration pass.
        },
      });
      descriptor = bootstrapFromSources("", "", ...preludes.map((entry) => entry.source));
    } finally {
      setPreludeSnapshotCache(previousCache);
    }
    const session =
      decoded["session"] !== undefined
        ? validateDecodedPreludeSessionState(preludes, decoded["session"], descriptor)
        : undefined;
    return {
      descriptor,
      ...(session !== undefined ? { session } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Runtime type guard for `PreludeBundle` payloads.
 */
export function isPreludeBundle(value: unknown): value is PreludeBundle {
  if (!isPlainRecord(value)) return false;
  if (value["format"] !== PRELUDE_BUNDLE_FORMAT) return false;
  if (typeof value["name"] !== "string") return false;
  if (value["version"] !== undefined && typeof value["version"] !== "string") return false;
  if (typeof value["digest"] !== "string") return false;
  if (!Array.isArray(value["preludes"]) || !value["preludes"].every(isPreludeBundleSource)) {
    return false;
  }
  if (
    value["modules"] !== undefined &&
    (!Array.isArray(value["modules"]) || !value["modules"].every(isPreludeBundleSource))
  ) {
    return false;
  }
  if (
    value["diagnostics"] !== undefined &&
    !isPlainRecord(value["diagnostics"]) &&
    !(Array.isArray(value["diagnostics"]) && value["diagnostics"].every(isPreludeDiagnosticEntry))
  ) {
    return false;
  }
  if (value["snapshot"] !== undefined && !isPortablePreludeSnapshotLike(value["snapshot"])) {
    return false;
  }
  if (value["snapshotGzip"] !== undefined && typeof value["snapshotGzip"] !== "string") {
    return false;
  }
  if (value["snapshotKey"] !== undefined && typeof value["snapshotKey"] !== "string") {
    return false;
  }
  if (
    value["sessionSnapshot"] !== undefined &&
    !isPortablePreludeSnapshotLike(value["sessionSnapshot"])
  ) {
    return false;
  }
  if (
    value["sessionSnapshotGzip"] !== undefined &&
    typeof value["sessionSnapshotGzip"] !== "string"
  ) {
    return false;
  }
  if (
    value["combinedSnapshot"] !== undefined &&
    !isPortablePreludeSnapshotLike(value["combinedSnapshot"])
  ) {
    return false;
  }
  if (
    value["combinedSnapshotGzip"] !== undefined &&
    typeof value["combinedSnapshotGzip"] !== "string"
  ) {
    return false;
  }
  return true;
}

export interface MemoryPreludeSnapshotCache extends PreludeSnapshotCache {
  readonly entries: ReadonlyMap<string, PortablePreludeSnapshot>;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
}

/**
 * Create an in-memory `PreludeSnapshotCache` backed by a `Map` of
 * `PortablePreludeSnapshot` entries.
 *
 * Values written via `set` are encoded into portable snapshots and decoded
 * fresh on `get`, ensuring snapshot isolation and browser/edge portability.
 */
export function createMemoryPreludeSnapshotCache(
  initial?: Iterable<readonly [string, PortablePreludeSnapshot]>,
): MemoryPreludeSnapshotCache {
  const entries = new Map<string, PortablePreludeSnapshot>(initial);
  const hashedIndex = new Map<string, string>();
  for (const key of entries.keys()) {
    hashedIndex.set(hashPreludeSnapshotKey(key), key);
  }
  const resolveKey = (key: string): string | undefined => {
    if (entries.has(key)) return key;
    const hashed = hashPreludeSnapshotKey(key);
    if (entries.has(hashed)) return hashed;
    const indexed = hashedIndex.get(hashed);
    return indexed !== undefined && entries.has(indexed) ? indexed : undefined;
  };
  return {
    entries,
    get<T>(key: string): T | undefined {
      const resolved = resolveKey(key);
      if (resolved === undefined) return undefined;
      return decodePreludeSnapshot<T>(entries.get(resolved)!);
    },
    set(key: string, value: unknown): void {
      entries.set(key, encodePreludeSnapshot(value));
      hashedIndex.set(hashPreludeSnapshotKey(key), key);
    },
    has(key: string): boolean {
      return resolveKey(key) !== undefined;
    },
    delete(key: string): boolean {
      const resolved = resolveKey(key);
      if (resolved === undefined) return false;
      hashedIndex.delete(hashPreludeSnapshotKey(resolved));
      return entries.delete(resolved);
    },
    clear(): void {
      entries.clear();
      hashedIndex.clear();
    },
  };
}
