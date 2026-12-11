/**
 * Pure-JS, JSON-serializable portable prelude snapshot codec.
 *
 * Encodes and decodes arbitrary cyclic object graphs—including Forma runtime
 * prototypes (`Env`, `KFloat`, `KDictionary`, `KSymbol` / `KKeyword`), `Map`,
 * `Set`, `Uint8Array`, `undefined`, and IEEE-754 special numbers—without any
 * `node:*` dependencies so snapshots can be bundled and hydrated in browsers,
 * Cloudflare Edge Workers, and Node alike.
 *
 * @module preludes/portable-snapshot
 */

import { Env } from "../Env.js";
import { KDictionary, KFloat, KSymbol } from "../evaluator/types.js";

export const PORTABLE_PRELUDE_SNAPSHOT_FORMAT = "forma-prelude-snapshot:v1" as const;

export type PortableSnapshotClassTag = "Env" | "KFloat" | "KDictionary" | "KSymbol";

export type PortableSnapshotSpecial = "undefined" | "NaN" | "Infinity" | "-Infinity" | "-0";

export interface PortableSnapshotRef {
  readonly $ref: number;
}

export interface PortableSnapshotSpecialValue {
  readonly $special: PortableSnapshotSpecial;
}

export type PortableSnapshotValue =
  | null
  | boolean
  | string
  | number
  | PortableSnapshotRef
  | PortableSnapshotSpecialValue;

export type PortableSnapshotNode =
  | {
      readonly kind: "array";
      readonly items: readonly PortableSnapshotValue[];
    }
  | {
      readonly kind: "object";
      readonly cls?: PortableSnapshotClassTag;
      readonly entries: readonly (readonly [string, PortableSnapshotValue])[];
    }
  | {
      readonly kind: "map";
      readonly cls?: "KDictionary";
      readonly entries: readonly (readonly [PortableSnapshotValue, PortableSnapshotValue])[];
    }
  | {
      readonly kind: "set";
      readonly items: readonly PortableSnapshotValue[];
    }
  | {
      readonly kind: "uint8array";
      readonly base64: string;
    };

export interface PortablePreludeSnapshot {
  readonly format: typeof PORTABLE_PRELUDE_SNAPSHOT_FORMAT;
  readonly root: PortableSnapshotValue;
  readonly nodes: readonly PortableSnapshotNode[];
}

const atomPrototype: object = Object.getPrototypeOf(KSymbol(""));

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i++) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i;
}

function encodeBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const chunks: string[] = [];
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    chunks.push(
      BASE64_ALPHABET[(triple >> 18) & 0x3f]!,
      BASE64_ALPHABET[(triple >> 12) & 0x3f]!,
      hasB1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f]! : "=",
      hasB2 ? BASE64_ALPHABET[triple & 0x3f]! : "=",
    );
  }
  return chunks.join("");
}

function decodeBase64(input: string): Uint8Array {
  const len = input.length;
  if (len === 0) return new Uint8Array(0);
  if (len % 4 !== 0) {
    throw new Error(`Corrupt portable prelude snapshot: invalid base64 length ${len}`);
  }
  const padding = input.endsWith("==") ? 2 : input.endsWith("=") ? 1 : 0;
  const outputLen = (len / 4) * 3 - padding;
  const out = new Uint8Array(outputLen);
  let outIndex = 0;
  for (let i = 0; i < len; i += 4) {
    const isLast = i + 4 === len;
    const c0 = decodeBase64Char(input, i);
    const c1 = decodeBase64Char(input, i + 1);
    const ch2 = input.charCodeAt(i + 2);
    const ch3 = input.charCodeAt(i + 3);
    const isPad2 = isLast && padding === 2 && ch2 === 61;
    const isPad3 = isLast && padding >= 1 && ch3 === 61;
    if (!isLast && (ch2 === 61 || ch3 === 61)) {
      throw new Error("Corrupt portable prelude snapshot: unexpected base64 padding");
    }
    const c2 = isPad2 ? 0 : decodeBase64Char(input, i + 2);
    const c3 = isPad3 ? 0 : decodeBase64Char(input, i + 3);
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outIndex++] = (triple >> 16) & 0xff;
    if (!isPad2 && outIndex < outputLen) {
      out[outIndex++] = (triple >> 8) & 0xff;
    }
    if (!isPad3 && outIndex < outputLen) {
      out[outIndex++] = triple & 0xff;
    }
  }
  return out;
}

function decodeBase64Char(input: string, index: number): number {
  const code = input.charCodeAt(index);
  const value = code < 128 ? BASE64_LOOKUP[code]! : -1;
  if (value === -1) {
    throw new Error(`Corrupt portable prelude snapshot: invalid base64 character at index ${index}`);
  }
  return value;
}

function classifyObjectPrototype(value: object): PortableSnapshotClassTag | undefined {
  const proto = Object.getPrototypeOf(value);
  if (proto === Env.prototype) return "Env";
  if (proto === KFloat.prototype) return "KFloat";
  if (proto === atomPrototype) return "KSymbol";
  return undefined;
}

/**
 * Encode a value graph into a JSON-serializable `PortablePreludeSnapshot`.
 *
 * Preserves cyclic references, `Map`, `Set`, `Uint8Array`, `undefined`,
 * special IEEE-754 numbers (`NaN`, `Infinity`, `-Infinity`, `-0`), and
 * Forma runtime prototypes (`Env`, `KFloat`, `KDictionary`, `KSymbol`).
 */
export function encodePreludeSnapshot(value: unknown): PortablePreludeSnapshot {
  const seen = new Map<object, number>();
  const nodes: PortableSnapshotNode[] = [];

  const encodeValue = (current: unknown): PortableSnapshotValue => {
    if (current === null) return null;
    switch (typeof current) {
      case "boolean":
      case "string":
        return current;
      case "undefined":
        return { $special: "undefined" };
      case "number":
        if (Number.isNaN(current)) return { $special: "NaN" };
        if (current === Number.POSITIVE_INFINITY) return { $special: "Infinity" };
        if (current === Number.NEGATIVE_INFINITY) return { $special: "-Infinity" };
        if (Object.is(current, -0)) return { $special: "-0" };
        return current;
      case "function":
        throw new TypeError("Cannot encode function in portable prelude snapshot");
      case "symbol":
        throw new TypeError("Cannot encode symbol in portable prelude snapshot");
      case "bigint":
        throw new TypeError("Cannot encode bigint in portable prelude snapshot");
      case "object": {
        const existing = seen.get(current);
        if (existing !== undefined) return { $ref: existing };

        const id = nodes.length;
        seen.set(current, id);
        // Reserve the slot before recursing so cyclic references resolve to `id`.
        nodes.push({ kind: "array", items: [] });

        if (Array.isArray(current)) {
          const items: PortableSnapshotValue[] = [];
          for (let i = 0; i < current.length; i++) {
            items.push(encodeValue(current[i]));
          }
          nodes[id] = { kind: "array", items };
        } else if (current instanceof Uint8Array) {
          nodes[id] = { kind: "uint8array", base64: encodeBase64(current) };
        } else if (current instanceof Map) {
          const entries: [PortableSnapshotValue, PortableSnapshotValue][] = [];
          for (const [k, v] of current) {
            entries.push([encodeValue(k), encodeValue(v)]);
          }
          const isDict = Object.getPrototypeOf(current) === KDictionary.prototype;
          nodes[id] = isDict
            ? { kind: "map", cls: "KDictionary", entries }
            : { kind: "map", entries };
        } else if (current instanceof Set) {
          const items: PortableSnapshotValue[] = [];
          for (const item of current) {
            items.push(encodeValue(item));
          }
          nodes[id] = { kind: "set", items };
        } else {
          const cls = classifyObjectPrototype(current);
          const entries: [string, PortableSnapshotValue][] = [];
          for (const key of Object.keys(current)) {
            entries.push([key, encodeValue((current as Record<string, unknown>)[key])]);
          }
          nodes[id] = cls
            ? { kind: "object", cls, entries }
            : { kind: "object", entries };
        }

        return { $ref: id };
      }
      default:
        throw new TypeError(`Cannot encode value of type '${typeof current}' in portable prelude snapshot`);
    }
  };

  const root = encodeValue(value);
  return {
    format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
    root,
    nodes,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decode a `PortablePreludeSnapshot` back into live JavaScript / Forma values.
 *
 * Throws a descriptive `Error` if the snapshot format is unknown or the
 * encoded graph is corrupt.
 */
export function decodePreludeSnapshot<T = unknown>(snapshot: PortablePreludeSnapshot): T {
  if (!isPlainRecord(snapshot)) {
    throw new Error("Corrupt portable prelude snapshot: expected an object");
  }
  if (snapshot["format"] !== PORTABLE_PRELUDE_SNAPSHOT_FORMAT) {
    throw new Error(
      `Unsupported portable prelude snapshot format: expected '${PORTABLE_PRELUDE_SNAPSHOT_FORMAT}', got '${String(snapshot["format"])}'`,
    );
  }
  if (!("root" in snapshot)) {
    throw new Error("Corrupt portable prelude snapshot: missing root");
  }
  const rawNodes = snapshot["nodes"];
  if (!Array.isArray(rawNodes)) {
    throw new Error("Corrupt portable prelude snapshot: nodes must be an array");
  }

  // Pass 1: allocate shell objects so cyclic references can be wired in Pass 2.
  const instances: unknown[] = new Array(rawNodes.length);
  const atomsToFreeze: object[] = [];

  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i];
    if (!isPlainRecord(node) || typeof node["kind"] !== "string") {
      throw new Error(`Corrupt portable prelude snapshot: invalid node at index ${i}`);
    }
    switch (node["kind"]) {
      case "array":
        if (!Array.isArray(node["items"])) {
          throw new Error(`Corrupt portable prelude snapshot: array node ${i} missing items`);
        }
        instances[i] = [];
        break;
      case "object": {
        if (!Array.isArray(node["entries"])) {
          throw new Error(`Corrupt portable prelude snapshot: object node ${i} missing entries`);
        }
        const cls = node["cls"];
        if (cls === undefined) {
          instances[i] = {};
        } else if (cls === "Env") {
          instances[i] = Object.create(Env.prototype);
        } else if (cls === "KFloat") {
          instances[i] = Object.create(KFloat.prototype);
        } else if (cls === "KSymbol") {
          const atom = Object.create(atomPrototype) as object;
          instances[i] = atom;
          atomsToFreeze.push(atom);
        } else {
          throw new Error(
            `Corrupt portable prelude snapshot: unknown object class '${String(cls)}' at node ${i}`,
          );
        }
        break;
      }
      case "map": {
        if (!Array.isArray(node["entries"])) {
          throw new Error(`Corrupt portable prelude snapshot: map node ${i} missing entries`);
        }
        const cls = node["cls"];
        if (cls === undefined) {
          instances[i] = new Map();
        } else if (cls === "KDictionary") {
          instances[i] = new KDictionary();
        } else {
          throw new Error(
            `Corrupt portable prelude snapshot: unknown map class '${String(cls)}' at node ${i}`,
          );
        }
        break;
      }
      case "set":
        if (!Array.isArray(node["items"])) {
          throw new Error(`Corrupt portable prelude snapshot: set node ${i} missing items`);
        }
        instances[i] = new Set();
        break;
      case "uint8array":
        if (typeof node["base64"] !== "string") {
          throw new Error(`Corrupt portable prelude snapshot: uint8array node ${i} missing base64`);
        }
        instances[i] = decodeBase64(node["base64"]);
        break;
      default:
        throw new Error(
          `Corrupt portable prelude snapshot: unknown node kind '${String(node["kind"])}' at node ${i}`,
        );
    }
  }

  const resolve = (encoded: unknown): unknown => {
    if (encoded === null) return null;
    if (typeof encoded === "boolean" || typeof encoded === "string" || typeof encoded === "number") {
      return encoded;
    }
    if (!isPlainRecord(encoded)) {
      throw new Error("Corrupt portable prelude snapshot: invalid encoded value");
    }
    if ("$ref" in encoded) {
      const ref = encoded["$ref"];
      if (typeof ref !== "number" || !Number.isInteger(ref) || ref < 0 || ref >= instances.length) {
        throw new Error(
          `Corrupt portable prelude snapshot: out-of-range node reference '${String(ref)}'`,
        );
      }
      return instances[ref];
    }
    if ("$special" in encoded) {
      switch (encoded["$special"]) {
        case "undefined":
          return undefined;
        case "NaN":
          return Number.NaN;
        case "Infinity":
          return Number.POSITIVE_INFINITY;
        case "-Infinity":
          return Number.NEGATIVE_INFINITY;
        case "-0":
          return -0;
        default:
          throw new Error(
            `Corrupt portable prelude snapshot: unknown special value '${String(encoded["$special"])}'`,
          );
      }
    }
    throw new Error("Corrupt portable prelude snapshot: unrecognized value wrapper");
  };

  // Pass 2: populate container contents now that every reference target exists.
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i] as Record<string, unknown>;
    const target = instances[i];
    switch (node["kind"]) {
      case "array": {
        const arr = target as unknown[];
        for (const item of node["items"] as unknown[]) {
          arr.push(resolve(item));
        }
        break;
      }
      case "object": {
        const obj = target as Record<string, unknown>;
        for (const entry of node["entries"] as unknown[]) {
          if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") {
            throw new Error(
              `Corrupt portable prelude snapshot: invalid object entry at node ${i}`,
            );
          }
          Object.defineProperty(obj, entry[0], {
            value: resolve(entry[1]),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        break;
      }
      case "map": {
        const map = target as Map<unknown, unknown>;
        for (const entry of node["entries"] as unknown[]) {
          if (!Array.isArray(entry) || entry.length !== 2) {
            throw new Error(`Corrupt portable prelude snapshot: invalid map entry at node ${i}`);
          }
          map.set(resolve(entry[0]), resolve(entry[1]));
        }
        break;
      }
      case "set": {
        const set = target as Set<unknown>;
        for (const item of node["items"] as unknown[]) {
          set.add(resolve(item));
        }
        break;
      }
      case "uint8array":
        break;
    }
  }

  for (const atom of atomsToFreeze) {
    Object.freeze(atom);
  }

  return resolve(snapshot["root"]) as T;
}

async function runByteTransform(
  bytes: Uint8Array,
  transform: {
    readonly readable: { getReader(): { read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }> } };
    readonly writable: {
      getWriter(): {
        write(chunk: Uint8Array): Promise<void>;
        close(): Promise<void>;
        abort(reason?: unknown): Promise<void>;
      };
    };
  },
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();
  const chunks: Uint8Array[] = [];

  const readAll = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  })();

  const writeAll = (async () => {
    try {
      await writer.write(bytes);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      throw error;
    }
  })();

  await Promise.all([writeAll, readAll]);

  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return combined;
}

/**
 * Gzip-compress a `PortablePreludeSnapshot` into a base64 string using
 * Web-standard `CompressionStream("gzip")` (zero `node:*` imports).
 */
export async function compressPreludeSnapshot(
  snapshot: PortablePreludeSnapshot,
): Promise<string> {
  if (typeof CompressionStream === "undefined") {
    throw new Error("CompressionStream is not available in this runtime");
  }
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  const compressed = await runByteTransform(bytes, new CompressionStream("gzip"));
  return encodeBase64(compressed);
}

/**
 * Decompress a base64-encoded gzipped `PortablePreludeSnapshot` using
 * Web-standard `DecompressionStream("gzip")` (zero `node:*` imports).
 */
export async function decompressPreludeSnapshot(
  compressed: string,
): Promise<PortablePreludeSnapshot> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream is not available in this runtime");
  }
  const compressedBytes = decodeBase64(compressed);
  const decompressedBytes = await runByteTransform(
    compressedBytes,
    new DecompressionStream("gzip"),
  );
  const json = new TextDecoder().decode(decompressedBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(
      `Corrupt compressed portable prelude snapshot: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (
    !isPlainRecord(parsed) ||
    parsed["format"] !== PORTABLE_PRELUDE_SNAPSHOT_FORMAT ||
    !("root" in parsed) ||
    !Array.isArray(parsed["nodes"])
  ) {
    throw new Error("Corrupt compressed portable prelude snapshot: invalid snapshot envelope");
  }
  return parsed as unknown as PortablePreludeSnapshot;
}
