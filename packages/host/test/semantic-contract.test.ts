import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolchainDigest } from "@forma-language/core/store-policies";
import {
  SEMANTIC_COMPARISON_DIGEST_PREFIX,
  SEMANTIC_DEFAULT_LIMITS,
  SEMANTIC_GRAPH_DIGEST_PREFIX,
  SEMANTIC_MAX_HOST_CALLS,
  SEMANTIC_MAX_LIMITS,
  SEMANTIC_MAX_VALUE_DEPTH,
  SEMANTIC_PROFILE_DIGEST_PREFIX,
  SEMANTIC_REPORT_VERSION,
  SEMANTIC_RUNNER_VERSION,
  computeComparisonDigest,
  computeGraphDigest,
  computeProfileDigest,
  typedValueToCanonicalJson,
  validateCompareRequest,
  validateSemanticLimits,
  validateTypedValue,
  type CapturedModule,
  type CapturedPrelude,
  type SemanticCase,
  type SemanticLimits,
  type SemanticRevisionHandle,
  type SemanticTypedValue,
} from "../src/semantic/contract.js";

const SAMPLE_TOOLCHAIN = "toolchain:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as ToolchainDigest;

const LEFT_HANDLE: SemanticRevisionHandle = {
  id: "rev:1",
  graphDigest: "graph:v1:1111111111111111111111111111111111111111111111111111111111111111",
  profileDigest: "profile:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};

const RIGHT_HANDLE: SemanticRevisionHandle = {
  id: "rev:2",
  graphDigest: "graph:v1:2222222222222222222222222222222222222222222222222222222222222222",
  profileDigest: "profile:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};

function makeCases(count: number): SemanticCase[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `case-${i}`,
    args: [{ kind: "int" as const, value: i }],
  }));
}

describe("G0 frozen semantic contract", () => {
  describe("browser safety", () => {
    it("has zero node:* imports in packages/host/src/semantic/contract.ts", () => {
      const contractPath = resolve(import.meta.dirname, "../src/semantic/contract.ts");
      const source = readFileSync(contractPath, "utf8");
      expect(source).not.toMatch(/from\s+["']node:/);
      expect(source).not.toMatch(/import\s*\(\s*["']node:/);
      expect(source).not.toMatch(/require\s*\(\s*["']node:/);
    });

    it("freezes expected version, default, and max constants", () => {
      expect(SEMANTIC_REPORT_VERSION).toBe(1);
      expect(SEMANTIC_MAX_HOST_CALLS).toBe(0);
      expect(SEMANTIC_DEFAULT_LIMITS).toEqual({
        maxCases: 64,
        steps: 50_000,
        timeoutMs: 2_000,
        maxExpansionSteps: 10_000,
        maxResultBytes: 65_536,
        maxWitnesses: 16,
        maxRevisionsPerSession: 16,
        maxModulesPerGraph: 32,
        maxModuleBytes: 256_000,
      });
      expect(SEMANTIC_MAX_LIMITS).toEqual({
        maxCases: 512,
        steps: 250_000,
        timeoutMs: 10_000,
        maxExpansionSteps: 50_000,
        maxResultBytes: 1_048_576,
        maxWitnesses: 128,
        maxRevisionsPerSession: 64,
        maxModulesPerGraph: 128,
        maxModuleBytes: 1_048_576,
      });
    });
  });

  describe("validateSemanticLimits", () => {
    it("applies defaults when omitted and accepts exact max limits (N)", () => {
      const def = validateSemanticLimits();
      expect(def).toEqual({ ok: true, value: SEMANTIC_DEFAULT_LIMITS });

      const atMax = validateSemanticLimits({ ...SEMANTIC_MAX_LIMITS });
      expect(atMax).toEqual({ ok: true, value: SEMANTIC_MAX_LIMITS });
    });

    it("rejects N+1 for every limit key with semantic/limit-exceeded", () => {
      const keys = Object.keys(SEMANTIC_MAX_LIMITS) as (keyof SemanticLimits)[];
      for (const key of keys) {
        const res = validateSemanticLimits({ [key]: SEMANTIC_MAX_LIMITS[key] + 1 });
        expect(res.ok, `${key} at N+1 should fail`).toBe(false);
        if (!res.ok) {
          expect(res.issues[0]?.code).toBe("semantic/limit-exceeded");
          expect(res.issues[0]?.path).toBe(`limits.${key}`);
        }
      }
    });

    it("rejects zero, negative, float, non-finite, and unknown limit fields", () => {
      for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const res = validateSemanticLimits({ steps: bad });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.issues[0]?.code).toBe("semantic/invalid-limits");
      }

      const unknown = validateSemanticLimits({ hostCalls: 1 } as unknown);
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.issues[0]?.code).toBe("semantic/invalid-limits");
    });
  });

  describe("validateTypedValue", () => {
    it("accepts all supported pure value kinds and normalizes record/map entry order and -0", () => {
      const values: SemanticTypedValue[] = [
        { kind: "nil" },
        { kind: "bool", value: true },
        { kind: "int", value: Number.MAX_SAFE_INTEGER },
        { kind: "int", value: Number.MIN_SAFE_INTEGER },
        { kind: "float", value: 3.14 },
        { kind: "string", value: "meals" },
        { kind: "keyword", value: ":amount" },
        { kind: "symbol", value: "alice" },
        { kind: "list", items: [{ kind: "int", value: 1 }, { kind: "int", value: 2 }] },
        { kind: "vector", items: [{ kind: "string", value: "manager" }] },
        { kind: "none" },
        { kind: "some", value: { kind: "string", value: "Acme" } },
        { kind: "variant", tag: "Ok", payload: { kind: "int", value: 42 } },
        { kind: "variant", tag: "Empty" },
      ];
      for (const v of values) {
        const res = validateTypedValue(v);
        expect(res).toEqual({ ok: true, value: v });
      }

      const negZeroInt = validateTypedValue({ kind: "int", value: -0 });
      expect(negZeroInt.ok).toBe(true);
      if (negZeroInt.ok && negZeroInt.value.kind === "int") {
        expect(Object.is(negZeroInt.value.value, 0)).toBe(true);
      }

      const recordRes = validateTypedValue({
        kind: "record",
        entries: [
          { key: ":z", value: { kind: "int", value: 1 } },
          { key: ":a", value: { kind: "int", value: 2 } },
        ],
      });
      expect(recordRes).toEqual({
        ok: true,
        value: {
          kind: "record",
          entries: [
            { key: ":a", value: { kind: "int", value: 2 } },
            { key: ":z", value: { kind: "int", value: 1 } },
          ],
        },
      });

      const mapRes = validateTypedValue({
        kind: "map",
        entries: [
          { key: { kind: "keyword", value: ":b" }, value: { kind: "bool", value: false } },
          { key: { kind: "keyword", value: ":a" }, value: { kind: "bool", value: true } },
        ],
      });
      expect(mapRes.ok).toBe(true);
      if (mapRes.ok && mapRes.value.kind === "map") {
        expect(mapRes.value.entries.map((e) => e.key)).toEqual([
          { kind: "keyword", value: ":a" },
          { kind: "keyword", value: ":b" },
        ]);
      }
    });

    it("rejects non-finite floats, unsafe integers, and duplicate record/map keys", () => {
      for (const badFloat of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const res = validateTypedValue({ kind: "float", value: badFloat });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.issues[0]?.code).toBe("semantic/invalid-value");
      }

      for (const badInt of [1.5, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, Number.NaN]) {
        const res = validateTypedValue({ kind: "int", value: badInt });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.issues[0]?.code).toBe("semantic/invalid-value");
      }

      const dupRecord = validateTypedValue({
        kind: "record",
        entries: [
          { key: ":a", value: { kind: "int", value: 1 } },
          { key: ":a", value: { kind: "int", value: 2 } },
        ],
      });
      expect(dupRecord.ok).toBe(false);
      if (!dupRecord.ok) expect(dupRecord.issues[0]?.code).toBe("semantic/invalid-value");

      const dupMap = validateTypedValue({
        kind: "map",
        entries: [
          { key: { kind: "int", value: 1 }, value: { kind: "string", value: "x" } },
          { key: { kind: "int", value: 1 }, value: { kind: "string", value: "y" } },
        ],
      });
      expect(dupMap.ok).toBe(false);
      if (!dupMap.ok) expect(dupMap.issues[0]?.code).toBe("semantic/invalid-value");
    });

    it("rejects functions, opaque values, resources, and excessive nesting depth", () => {
      for (const kind of ["function", "opaque", "resource"]) {
        const res = validateTypedValue({ kind });
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.issues[0]?.code).toBe("semantic/unsupported-value");
      }

      // Build depth = SEMANTIC_MAX_VALUE_DEPTH + 2
      let deep: SemanticTypedValue = { kind: "nil" };
      for (let i = 0; i <= SEMANTIC_MAX_VALUE_DEPTH + 1; i++) {
        deep = { kind: "some", value: deep };
      }
      const deepRes = validateTypedValue(deep);
      expect(deepRes.ok).toBe(false);
      if (!deepRes.ok) expect(deepRes.issues[0]?.code).toBe("semantic/limit-exceeded");
    });
  });

  describe("validateCompareRequest", () => {
    it("accepts a valid request and fills in default limits and scope", () => {
      const res = validateCompareRequest({
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases: [
          {
            id: "meals:10000",
            args: [
              { kind: "int", value: 10000 },
              { kind: "string", value: "meals" },
            ],
          },
        ],
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.scope).toBe("supplied");
        expect(res.value.limits).toEqual(SEMANTIC_DEFAULT_LIMITS);
      }
    });

    it("rejects empty corpus and duplicate case IDs", () => {
      const empty = validateCompareRequest({
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases: [],
      });
      expect(empty.ok).toBe(false);
      if (!empty.ok) expect(empty.issues.map((i) => i.code)).toContain("semantic/empty-corpus");

      const dup = validateCompareRequest({
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases: [
          { id: "meals:10000", args: [{ kind: "int", value: 10000 }] },
          { id: "meals:10000", args: [{ kind: "int", value: 10001 }] },
        ],
      });
      expect(dup.ok).toBe(false);
      if (!dup.ok) expect(dup.issues.map((i) => i.code)).toContain("semantic/duplicate-case-id");
    });

    it("enforces maxCases at exact boundary N and rejects N+1", () => {
      const atN = validateCompareRequest({
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases: makeCases(4),
        limits: { maxCases: 4 },
      });
      expect(atN.ok).toBe(true);

      const atNPlus1 = validateCompareRequest({
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases: makeCases(5),
        limits: { maxCases: 4 },
      });
      expect(atNPlus1.ok).toBe(false);
      if (!atNPlus1.ok) expect(atNPlus1.issues.map((i) => i.code)).toContain("semantic/limit-exceeded");
    });

    it("rejects unsupported values embedded inside case arguments", () => {
      const bad = validateCompareRequest({
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases: [{ id: "bad", args: [{ kind: "function", valueRef: "v1" }] }],
      });
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.issues.map((i) => i.code)).toContain("semantic/unsupported-value");
    });
  });

  describe("deterministic digests", () => {
    it("computes computeGraphDigest independent of module and import insertion order, while preserving prelude order", () => {
      const modA: CapturedModule = {
        moduleId: "observe.lisp",
        source: "(import \"./policy.lisp\" [required-approvals])",
        sourceDigest: "sha256:aaa",
        imports: [
          { specifier: "./z.lisp", resolvedModuleId: "z.lisp" },
          { specifier: "./policy.lisp", resolvedModuleId: "policy.lisp" },
        ],
      };
      const modAReorderedImports: CapturedModule = {
        ...modA,
        imports: [
          { specifier: "./policy.lisp", resolvedModuleId: "policy.lisp" },
          { specifier: "./z.lisp", resolvedModuleId: "z.lisp" },
        ],
      };
      const modB: CapturedModule = {
        moduleId: "policy.lisp",
        source: "(define x 1)",
        sourceDigest: "sha256:bbb",
        imports: [],
      };
      const p1: CapturedPrelude = { id: "p1", source: "(define a 1)", digest: "prelude:v1:111" };
      const p2: CapturedPrelude = { id: "p2", source: "(define b 2)", digest: "prelude:v1:222" };

      const d1 = computeGraphDigest({
        entryModuleId: "observe.lisp",
        modules: [modA, modB],
        preludes: [p1, p2],
      });
      const d2 = computeGraphDigest({
        entryModuleId: "observe.lisp",
        modules: [modB, modAReorderedImports],
        preludes: [p1, p2],
      });
      const dSwappedPreludes = computeGraphDigest({
        entryModuleId: "observe.lisp",
        modules: [modA, modB],
        preludes: [p2, p1],
      });

      expect(d1.startsWith(SEMANTIC_GRAPH_DIGEST_PREFIX)).toBe(true);
      expect(d1).toBe(d2);
      expect(d1).not.toBe(dSwappedPreludes);
    });

    it("computes computeProfileDigest deterministically", () => {
      const p1 = computeProfileDigest({
        languageProfile: "forma-core-v1",
        engineVersion: "0.3.0",
        toolchainDigest: SAMPLE_TOOLCHAIN,
        typePolicy: { defaultBuiltinScheme: "kernel", unboundSymbols: [] },
      });
      const p2 = computeProfileDigest({
        languageProfile: "forma-core-v1",
        engineVersion: "0.3.0",
        toolchainDigest: SAMPLE_TOOLCHAIN,
        typePolicy: { unboundSymbols: [], defaultBuiltinScheme: "kernel" },
      });
      const pDifferent = computeProfileDigest({
        languageProfile: "forma-core-v1",
        engineVersion: "0.3.1",
        toolchainDigest: SAMPLE_TOOLCHAIN,
      });

      expect(p1.startsWith(SEMANTIC_PROFILE_DIGEST_PREFIX)).toBe(true);
      expect(p1).toBe(p2);
      expect(p1).not.toBe(pDifferent);
    });

    it("computes computeComparisonDigest independent of opaque handle IDs and record key order, but sensitive to side order and value kinds", () => {
      const baseInput = {
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases: [
          {
            id: "c1",
            args: [
              {
                kind: "record" as const,
                entries: [
                  { key: ":b", value: { kind: "int" as const, value: 1 } },
                  { key: ":a", value: { kind: "string" as const, value: "meals" } },
                ],
              },
            ],
          },
        ],
        scope: "supplied" as const,
        runnerVersion: SEMANTIC_RUNNER_VERSION,
        effectiveLimits: SEMANTIC_DEFAULT_LIMITS,
      };

      const d1 = computeComparisonDigest(baseInput);
      const dDifferentHandlesAndKeyOrder = computeComparisonDigest({
        ...baseInput,
        left: { ...LEFT_HANDLE, id: "rev:999" },
        right: { ...RIGHT_HANDLE, id: "rev:888" },
        cases: [
          {
            id: "c1",
            args: [
              {
                kind: "record",
                entries: [
                  { key: ":a", value: { kind: "string", value: "meals" } },
                  { key: ":b", value: { kind: "int", value: 1 } },
                ],
              },
            ],
          },
        ],
      });
      const dSwapped = computeComparisonDigest({
        ...baseInput,
        left: RIGHT_HANDLE,
        right: LEFT_HANDLE,
      });
      const dFloatInsteadOfInt = computeComparisonDigest({
        ...baseInput,
        cases: [
          {
            id: "c1",
            args: [
              {
                kind: "record",
                entries: [
                  { key: ":a", value: { kind: "string", value: "meals" } },
                  { key: ":b", value: { kind: "float", value: 1 } },
                ],
              },
            ],
          },
        ],
      });

      expect(d1.startsWith(SEMANTIC_COMPARISON_DIGEST_PREFIX)).toBe(true);
      expect(d1).toBe(dDifferentHandlesAndKeyOrder);
      expect(d1).not.toBe(dSwapped);
      expect(d1).not.toBe(dFloatInsteadOfInt);

      // Verify typedValueToCanonicalJson preserves Int vs Float and List vs Vector
      expect(typedValueToCanonicalJson({ kind: "int", value: 1 })).not.toEqual(
        typedValueToCanonicalJson({ kind: "float", value: 1 }),
      );
      expect(typedValueToCanonicalJson({ kind: "list", items: [] })).not.toEqual(
        typedValueToCanonicalJson({ kind: "vector", items: [] }),
      );
    });
  });
});
