/**
 * Portable Forma prelude bundle contract and in-memory snapshot cache.
 *
 * Zero `node:*` imports: safe for browsers, Cloudflare Edge Workers, and Node.
 *
 * @module preludes/bundle
 */

import {
  PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
  decodePreludeSnapshot,
  encodePreludeSnapshot,
  type PortablePreludeSnapshot,
} from "./portable-snapshot.js";
import type { PreludeSnapshotCache } from "./snapshot-cache.js";

export const PRELUDE_BUNDLE_FORMAT = "forma-prelude-bundle:v1" as const;

export interface PreludeBundleSource {
  readonly id: string;
  readonly source: string;
}

export interface PreludeBundle {
  readonly format: typeof PRELUDE_BUNDLE_FORMAT;
  readonly name: string;
  readonly version?: string;
  readonly digest: string;
  readonly preludes: readonly PreludeBundleSource[];
  readonly modules?: readonly PreludeBundleSource[];
  readonly diagnostics?: Readonly<Record<string, unknown>>;
  readonly snapshot?: PortablePreludeSnapshot;
  readonly snapshotKey?: string;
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

function isPortablePreludeSnapshotLike(value: unknown): value is PortablePreludeSnapshot {
  return (
    isPlainRecord(value) &&
    value["format"] === PORTABLE_PRELUDE_SNAPSHOT_FORMAT &&
    "root" in value &&
    Array.isArray(value["nodes"])
  );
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
  if (value["diagnostics"] !== undefined && !isPlainRecord(value["diagnostics"])) {
    return false;
  }
  if (value["snapshot"] !== undefined && !isPortablePreludeSnapshotLike(value["snapshot"])) {
    return false;
  }
  if (value["snapshotKey"] !== undefined && typeof value["snapshotKey"] !== "string") {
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
  return {
    entries,
    get<T>(key: string): T | undefined {
      const snapshot = entries.get(key);
      if (snapshot === undefined) return undefined;
      return decodePreludeSnapshot<T>(snapshot);
    },
    set(key: string, value: unknown): void {
      entries.set(key, encodePreludeSnapshot(value));
    },
    has(key: string): boolean {
      return entries.has(key);
    },
    delete(key: string): boolean {
      return entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
  };
}
