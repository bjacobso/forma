import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Env } from "../src/Env.js";
import {
  KDictionary,
  KFloat,
  KKeyword,
  KSymbol,
  isKDictionary,
  isKFloat,
  isKKeyword,
  isKSymbol,
  type KFn,
} from "../src/evaluator/types.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateProgram } from "../src/descriptor/elaborate.js";
import {
  PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
  PRELUDE_BUNDLE_FORMAT,
  bootstrapOntologyPreludes,
  compressPreludeSnapshot,
  createMemoryPreludeSnapshotCache,
  decodePreludeSnapshot,
  decompressPreludeSnapshot,
  encodePreludeSnapshot,
  isPreludeBundle,
  normalizePreludeDiagnostics,
  setPreludeSnapshotCache,
  type PortablePreludeSnapshot,
  type PreludeBundle,
  type PreludeDiagnosticEntry,
} from "../src/Preludes.js";
import { preludeSnapshotCache } from "../src/preludes/snapshot-cache.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const atomPrototype = Object.getPrototypeOf(KSymbol(""));

function jsonRoundTrip<T>(value: T): T {
  const encoded = encodePreludeSnapshot(value);
  const serialized = JSON.stringify(encoded);
  const parsed = JSON.parse(serialized) as PortablePreludeSnapshot;
  return decodePreludeSnapshot<T>(parsed);
}

describe("portable prelude snapshot codec", () => {
  test("round-trips cyclic Env, Forma prototypes, collections, Uint8Array, and special values through JSON", () => {
    const baseEnv = Env.from({
      explicitNull: null,
      count: 42,
      pi: new KFloat(3.5),
      integralFloat: new KFloat(2),
      negZeroFloat: new KFloat(-0),
      nanFloat: new KFloat(Number.NaN),
      sym: KSymbol("alpha"),
      kw: KKeyword("beta"),
    });

    const { env: recursiveEnv, set } = baseEnv.bindMutable("self", null);
    const recursiveFn: KFn = {
      _tag: "KFn",
      name: "self",
      params: ["x"],
      body: { _tag: "Sym", name: "x", loc: { start: 0, end: 1, line: 1, col: 1 } },
      closure: recursiveEnv,
    };
    set(recursiveFn);

    const dict = new KDictionary();
    dict.set("k1", new KFloat(1.25));
    dict.set("k2", KSymbol("sym-in-dict"));

    const cyclicMap = new Map<unknown, unknown>();
    const mapKeyObj = { label: "key" };
    cyclicMap.set("self", cyclicMap);
    cyclicMap.set(mapKeyObj, recursiveEnv);

    const cyclicSet = new Set<unknown>();
    cyclicSet.add(cyclicSet);
    cyclicSet.add(mapKeyObj);
    cyclicSet.add(undefined);

    const cyclicArray: unknown[] = [1, undefined, null];
    cyclicArray.push(cyclicArray);

    const allBytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) allBytes[i] = i;

    const protoSafeObj: Record<string, unknown> = {};
    Object.defineProperty(protoSafeObj, "__proto__", {
      value: "own-proto-value",
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const graph = {
      env: recursiveEnv,
      sharedEnv: recursiveEnv,
      dict,
      cyclicMap,
      mapKeyObj,
      cyclicSet,
      cyclicArray,
      bytesEmpty: new Uint8Array(0),
      bytes1: new Uint8Array([0xab]),
      bytes2: new Uint8Array([0xab, 0xcd]),
      bytesAll: allBytes,
      undef: undefined,
      nil: null,
      nan: Number.NaN,
      posInf: Number.POSITIVE_INFINITY,
      negInf: Number.NEGATIVE_INFINITY,
      negZero: -0,
      posZero: 0,
      protoSafeObj,
    };

    const decoded = jsonRoundTrip(graph);

    // Shared reference identity & cyclic Env
    expect(decoded.env).toBeInstanceOf(Env);
    expect(decoded.sharedEnv).toBe(decoded.env);
    expect(decoded.env.lookup("explicitNull")).toBeNull();
    expect(decoded.env.has("explicitNull")).toBe(true);
    expect(decoded.env.lookup("count")).toBe(42);

    const decodedFn = decoded.env.lookup("self") as KFn;
    expect(decodedFn._tag).toBe("KFn");
    expect(decodedFn.closure).toBe(decoded.env);

    // KFloat prototype + special float payloads
    const decodedPi = decoded.env.lookup("pi");
    expect(isKFloat(decodedPi)).toBe(true);
    expect(decodedPi).toBeInstanceOf(KFloat);
    expect(String(decodedPi)).toBe("3.5");
    expect(String(decoded.env.lookup("integralFloat"))).toBe("2.0");
    expect(Object.is((decoded.env.lookup("negZeroFloat") as KFloat).value, -0)).toBe(true);
    expect(Number.isNaN((decoded.env.lookup("nanFloat") as KFloat).value)).toBe(true);

    // KSymbol & KKeyword (Atom prototype + frozen)
    const decodedSym = decoded.env.lookup("sym");
    const decodedKw = decoded.env.lookup("kw");
    expect(isKSymbol(decodedSym as never)).toBe(true);
    expect(Object.getPrototypeOf(decodedSym)).toBe(atomPrototype);
    expect(String(decodedSym)).toBe("alpha");
    expect(Object.isFrozen(decodedSym)).toBe(true);

    expect(isKKeyword(decodedKw as never)).toBe(true);
    expect(Object.getPrototypeOf(decodedKw)).toBe(atomPrototype);
    expect(String(decodedKw)).toBe(":beta");
    expect(Object.isFrozen(decodedKw)).toBe(true);

    // KDictionary prototype & entries
    expect(decoded.dict).toBeInstanceOf(KDictionary);
    expect(decoded.dict).toBeInstanceOf(Map);
    expect(isKDictionary(decoded.dict)).toBe(true);
    expect(decoded.dict.size).toBe(2);
    expect(decoded.dict.get("k1")).toBeInstanceOf(KFloat);
    expect((decoded.dict.get("k1") as KFloat).value).toBe(1.25);
    expect(Object.getPrototypeOf(decoded.dict.get("k2"))).toBe(atomPrototype);

    // Cyclic Map & object key identity
    expect(decoded.cyclicMap).toBeInstanceOf(Map);
    expect(decoded.cyclicMap.get("self")).toBe(decoded.cyclicMap);
    expect(decoded.cyclicMap.get(decoded.mapKeyObj)).toBe(decoded.env);

    // Cyclic Set
    expect(decoded.cyclicSet).toBeInstanceOf(Set);
    expect(decoded.cyclicSet.has(decoded.cyclicSet)).toBe(true);
    expect(decoded.cyclicSet.has(decoded.mapKeyObj)).toBe(true);
    expect(decoded.cyclicSet.has(undefined)).toBe(true);

    // Cyclic Array
    expect(decoded.cyclicArray[0]).toBe(1);
    expect(decoded.cyclicArray[1]).toBeUndefined();
    expect(decoded.cyclicArray[2]).toBeNull();
    expect(decoded.cyclicArray[3]).toBe(decoded.cyclicArray);

    // Uint8Array round-trip
    expect(decoded.bytesEmpty).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.bytesEmpty)).toEqual([]);
    expect(Array.from(decoded.bytes1)).toEqual([0xab]);
    expect(Array.from(decoded.bytes2)).toEqual([0xab, 0xcd]);
    expect(Array.from(decoded.bytesAll)).toEqual(Array.from(allBytes));

    // Special primitives
    expect(decoded.undef).toBeUndefined();
    expect("undef" in decoded).toBe(true);
    expect(decoded.nil).toBeNull();
    expect(Number.isNaN(decoded.nan)).toBe(true);
    expect(decoded.posInf).toBe(Number.POSITIVE_INFINITY);
    expect(decoded.negInf).toBe(Number.NEGATIVE_INFINITY);
    expect(Object.is(decoded.negZero, -0)).toBe(true);
    expect(Object.is(decoded.posZero, 0)).toBe(true);

    // Own __proto__ property does not corrupt prototype
    expect(Object.getPrototypeOf(decoded.protoSafeObj)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(decoded.protoSafeObj, "__proto__")?.value).toBe(
      "own-proto-value",
    );
  });

  test("round-trips top-level primitives and special numbers", () => {
    expect(jsonRoundTrip(undefined)).toBeUndefined();
    expect(jsonRoundTrip(null)).toBeNull();
    expect(jsonRoundTrip(true)).toBe(true);
    expect(jsonRoundTrip("hello")).toBe("hello");
    expect(Number.isNaN(jsonRoundTrip(Number.NaN))).toBe(true);
    expect(jsonRoundTrip(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(jsonRoundTrip(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
    expect(Object.is(jsonRoundTrip(-0), -0)).toBe(true);
  });

  test("rejects non-serializable runtime values on encode", () => {
    expect(() => encodePreludeSnapshot(() => 1)).toThrow(/function/i);
    expect(() => encodePreludeSnapshot(Symbol("s"))).toThrow(/symbol/i);
    expect(() => encodePreludeSnapshot(1n)).toThrow(/bigint/i);
  });

  test("rejects unknown format versions and corrupt graphs on decode", () => {
    const valid = encodePreludeSnapshot({ a: 1 });
    expect(valid.format).toBe(PORTABLE_PRELUDE_SNAPSHOT_FORMAT);

    expect(() => decodePreludeSnapshot(null as unknown as PortablePreludeSnapshot)).toThrow(
      /corrupt/i,
    );
    expect(() =>
      decodePreludeSnapshot({
        ...valid,
        format: "forma-prelude-snapshot:v999" as typeof PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
      }),
    ).toThrow(/unsupported.*format/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        nodes: [],
      } as unknown as PortablePreludeSnapshot),
    ).toThrow(/missing root/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: null,
        nodes: "not-an-array",
      } as unknown as PortablePreludeSnapshot),
    ).toThrow(/nodes must be an array/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: { $ref: 5 },
        nodes: [],
      }),
    ).toThrow(/out-of-range/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: { $ref: -1 },
        nodes: [{ kind: "array", items: [] }],
      }),
    ).toThrow(/out-of-range/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: { $special: "bogus" } as unknown as PortablePreludeSnapshot["root"],
        nodes: [],
      }),
    ).toThrow(/unknown special/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: { $ref: 0 },
        nodes: [{ kind: "bogus" } as unknown as PortablePreludeSnapshot["nodes"][number]],
      }),
    ).toThrow(/unknown node kind/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: { $ref: 0 },
        nodes: [
          {
            kind: "object",
            cls: "UnknownClass" as unknown as "Env",
            entries: [],
          },
        ],
      }),
    ).toThrow(/unknown object class/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: { $ref: 0 },
        nodes: [
          {
            kind: "map",
            cls: "UnknownMap" as unknown as "KDictionary",
            entries: [],
          },
        ],
      }),
    ).toThrow(/unknown map class/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: { $ref: 0 },
        nodes: [{ kind: "uint8array", base64: "abc" }],
      }),
    ).toThrow(/invalid base64 length/i);
    expect(() =>
      decodePreludeSnapshot({
        format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
        root: { $ref: 0 },
        nodes: [{ kind: "uint8array", base64: "ab!@" }],
      }),
    ).toThrow(/invalid base64 character/i);
  });

  test("round-trips a real prelude compilation snapshot via JSON and hydrates identically", () => {
    const previousCache = preludeSnapshotCache;
    try {
      const producerCache = createMemoryPreludeSnapshotCache();
      setPreludeSnapshotCache(producerCache);

      const preludeSource = `
        (type ProbeIR {:kind "Probe" :name Symbol :label String})
        (define label [n] (if (not (= n 0)) (str "value-" n) "zero"))
        (form (probe name number expression)
          :types {:name (Declares Probe) :number Int :expression (Expr Int)}
          :scope {:expression (fn [holes] {:local (quote Int)})}
          :check (fn [{:keys [number]}]
            (if (> number 1)
              [{:severity :warning :code "probe/large" :message "large number" :slot :number}]
              []))
          :type (fn [holes] (quote Int))
          :ir ProbeIR {:kind "Probe" :name name :label (label number)})
      `;
      const program = "(probe one 1 (+ local 1)) (probe two 2 local)";

      const coldPrelude = bootstrapFromSources("", preludeSource);
      const coldResult = elaborateProgram(program, { prelude: coldPrelude, sourceId: "probe.lisp" });
      expect(coldResult.ok).toBe(true);
      expect(producerCache.entries.size).toBeGreaterThan(0);

      // Serialize every cached portable snapshot through JSON.stringify / JSON.parse
      const serializedEntries = [...producerCache.entries.entries()].map(
        ([key, snapshot]) =>
          [key, JSON.parse(JSON.stringify(snapshot)) as PortablePreludeSnapshot] as const,
      );

      // Hydrate into a fresh memory cache and verify identical bootstrap + elaboration
      const consumerCache = createMemoryPreludeSnapshotCache(serializedEntries);
      setPreludeSnapshotCache(consumerCache);

      const warmPrelude = bootstrapFromSources("", preludeSource);
      const warmResult = elaborateProgram(program, { prelude: warmPrelude, sourceId: "probe.lisp" });
      expect(warmResult).toEqual(coldResult);

      // Also verify full bundled ontology prelude stack snapshot round-trips cleanly
      const ontologyCold = bootstrapOntologyPreludes();
      const ontologyEntries = [...consumerCache.entries.entries()].map(
        ([key, snapshot]) =>
          [key, JSON.parse(JSON.stringify(snapshot)) as PortablePreludeSnapshot] as const,
      );
      const ontologyHydratedCache = createMemoryPreludeSnapshotCache(ontologyEntries);
      setPreludeSnapshotCache(ontologyHydratedCache);
      const ontologyWarm = bootstrapOntologyPreludes();
      expect(ontologyWarm.stats).toEqual(ontologyCold.stats);
      expect(ontologyWarm.descriptions.list().map((d) => d.name)).toEqual(
        ontologyCold.descriptions.list().map((d) => d.name),
      );
    } finally {
      setPreludeSnapshotCache(previousCache);
    }
  });

  test("compressPreludeSnapshot and decompressPreludeSnapshot round-trip with significant size reduction", async () => {
    const previousCache = preludeSnapshotCache;
    try {
      const producerCache = createMemoryPreludeSnapshotCache();
      setPreludeSnapshotCache(producerCache);

      bootstrapOntologyPreludes();
      const entry = [...producerCache.entries.entries()].find(([key]) =>
        key.startsWith('["descriptors",'),
      );
      expect(entry).toBeDefined();
      const [, snapshot] = entry!;

      const uncompressedJson = JSON.stringify(snapshot);
      const compressed = await compressPreludeSnapshot(snapshot);
      expect(typeof compressed).toBe("string");
      // Base64-encoded gzip should achieve substantial compression (> 3x) on real snapshots
      expect(compressed.length).toBeLessThan(uncompressedJson.length / 3);

      const decompressed = await decompressPreludeSnapshot(compressed);
      expect(decompressed).toEqual(snapshot);

      // Rejects corrupt compressed data
      await expect(decompressPreludeSnapshot("not-valid-base64!")).rejects.toThrow(/base64/i);
      await expect(decompressPreludeSnapshot("AAAA")).rejects.toThrow();
    } finally {
      setPreludeSnapshotCache(previousCache);
    }
  });
});

describe("PreludeBundle contract", () => {
  test("validates PreludeBundle payloads with isPreludeBundle", () => {
    const snapshot = encodePreludeSnapshot({ ok: true, count: new KFloat(1.5) });
    const bundle: PreludeBundle = {
      format: PRELUDE_BUNDLE_FORMAT,
      name: "@forma-language/ontology",
      version: "0.3.0",
      digest: "sha256:deadbeef",
      preludes: [{ id: "ontology.lisp", source: "(form (entity name))" }],
      modules: [{ id: "helpers.lisp", source: "(define id [x] x)" }],
      diagnostics: { warningCount: 0 },
      snapshot,
      snapshotKey: "descriptors:ontology",
    };

    const roundTripped: unknown = JSON.parse(JSON.stringify(bundle));
    expect(isPreludeBundle(roundTripped)).toBe(true);
    if (isPreludeBundle(roundTripped) && roundTripped.snapshot) {
      const hydrated = decodePreludeSnapshot<{ ok: boolean; count: KFloat }>(roundTripped.snapshot);
      expect(hydrated.ok).toBe(true);
      expect(hydrated.count).toBeInstanceOf(KFloat);
      expect(hydrated.count.value).toBe(1.5);
    }

    // Minimal valid bundle (optional fields omitted)
    expect(
      isPreludeBundle({
        format: PRELUDE_BUNDLE_FORMAT,
        name: "minimal",
        digest: "abc",
        preludes: [],
      }),
    ).toBe(true);

    // Array-form diagnostics (e.g. diagnostics.json array) and gzip snapshot fields are valid
    const arrayDiagnostics: readonly PreludeDiagnosticEntry[] = [
      {
        code: "domain/missing-doc",
        summary: "Missing doc string",
        explanation: "Add a :doc string for public forms.",
        stability: "unstable",
      },
    ];
    expect(isPreludeBundle({ ...bundle, diagnostics: arrayDiagnostics })).toBe(true);
    expect(isPreludeBundle({ ...bundle, diagnostics: [] })).toBe(true);
    expect(isPreludeBundle({ ...bundle, snapshotGzip: "H4sIAAAAAAAA/w==", sessionSnapshotGzip: "H4sIAAAAAAAA/w==" })).toBe(true);
    expect(isPreludeBundle({ ...bundle, combinedSnapshotGzip: "H4sIAAAAAAAA/w==" })).toBe(true);
    expect(
      isPreludeBundle({
        ...bundle,
        combinedSnapshot: { format: "forma-prelude-snapshot:v1", root: null, nodes: [] },
      }),
    ).toBe(true);
    expect(normalizePreludeDiagnostics(arrayDiagnostics)).toEqual(arrayDiagnostics);
    expect(
      normalizePreludeDiagnostics({
        "domain/missing-doc": arrayDiagnostics[0],
      }),
    ).toEqual(arrayDiagnostics);

    // Invalid bundles
    expect(isPreludeBundle(null)).toBe(false);
    expect(isPreludeBundle([])).toBe(false);
    expect(isPreludeBundle({ ...bundle, format: "forma-prelude-bundle:v2" })).toBe(false);
    expect(isPreludeBundle({ ...bundle, name: 123 })).toBe(false);
    expect(isPreludeBundle({ ...bundle, version: 123 })).toBe(false);
    expect(isPreludeBundle({ ...bundle, digest: undefined })).toBe(false);
    expect(isPreludeBundle({ ...bundle, preludes: [{ id: "x" }] })).toBe(false);
    expect(isPreludeBundle({ ...bundle, modules: "bad" })).toBe(false);
    expect(isPreludeBundle({ ...bundle, diagnostics: ["not-an-entry"] })).toBe(false);
    expect(isPreludeBundle({ ...bundle, diagnostics: [{ code: "only-code" }] })).toBe(false);
    expect(isPreludeBundle({ ...bundle, snapshotGzip: 123 })).toBe(false);
    expect(isPreludeBundle({ ...bundle, sessionSnapshotGzip: 123 })).toBe(false);
    expect(isPreludeBundle({ ...bundle, combinedSnapshotGzip: 123 })).toBe(false);
    expect(
      isPreludeBundle({ ...bundle, combinedSnapshot: { format: "wrong", root: null, nodes: [] } }),
    ).toBe(false);
    expect(
      isPreludeBundle({ ...bundle, snapshot: { format: "wrong", root: null, nodes: [] } }),
    ).toBe(false);
    expect(isPreludeBundle({ ...bundle, snapshotKey: 42 })).toBe(false);
  });

  test("memory prelude snapshot cache isolates values via portable snapshot encoding", () => {
    const cache = createMemoryPreludeSnapshotCache();
    const original = { list: [1, 2], dict: new KDictionary([["a", new KFloat(3)]]) };
    cache.set("k", original);
    expect(cache.has("k")).toBe(true);

    const first = cache.get<typeof original>("k");
    expect(first).toBeDefined();
    expect(first).not.toBe(original);
    expect(first?.dict).toBeInstanceOf(KDictionary);

    // Mutating returned object does not mutate cached snapshot
    first?.list.push(999);
    const second = cache.get<typeof original>("k");
    expect(second?.list).toEqual([1, 2]);

    expect(cache.delete("k")).toBe(true);
    expect(cache.get("k")).toBeUndefined();
    cache.set("k2", 123);
    cache.clear();
    expect(cache.entries.size).toBe(0);
  });

  test("portable-snapshot.ts and bundle.ts have zero node:* imports", () => {
    const files = [
      resolve(testDir, "../src/preludes/portable-snapshot.ts"),
      resolve(testDir, "../src/preludes/bundle.ts"),
      resolve(testDir, "../src/preludes/snapshot-cache.ts"),
    ];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source).not.toMatch(/from\s+["']node:/);
      expect(source).not.toMatch(/import\s*\(\s*["']node:/);
      expect(source).not.toMatch(/require\s*\(\s*["']node:/);
    }
  });
});
