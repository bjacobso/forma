import { describe, expect, it } from "vitest";
import { SemanticHost as TsLanguageHost } from "../../src/ts-host.js";
import {
  SEMANTIC_MAX_LIMITS,
  compareCapturedGraphs,
  type SemanticCase,
  type SemanticErrorCode,
  type SemanticValidationIssue,
} from "../../src/semantic/index.js";
import { loadExpenseGraph } from "../semantic-fixtures/expense-oracle.js";
import { buildCapturedRevision, buildFixtureRevision } from "./helpers.js";

function collectErrorCodes(error: {
  readonly code: SemanticErrorCode;
  readonly issues?: readonly SemanticValidationIssue[];
}): readonly SemanticErrorCode[] {
  return [error.code, ...(error.issues ?? []).map((issue) => issue.code)];
}

const PURE_PROBE_BASE_SOURCE = [
  "(: probe (-> Int Int))",
  "(define probe [n] (+ n 1))",
  "(export probe)",
].join("\n");

const PURE_PROBE_ALT_SOURCE = [
  "(: probe (-> Int Int))",
  "(define probe [n] (+ n 2))",
  "(export probe)",
].join("\n");

describe("Card 1C negative & adversarial semantic comparison tests", () => {
  describe("invalid candidates fail validation with NO partial execution", () => {
    it("rejects a candidate with a syntax error before evaluating any case", async () => {
      const host = new TsLanguageHost();
      const left = buildCapturedRevision({
        id: "valid-left",
        entryModuleId: "probe.lisp",
        modules: [{ moduleId: "probe.lisp", source: PURE_PROBE_BASE_SOURCE }],
      });
      const right = buildCapturedRevision({
        id: "syntax-error-right",
        entryModuleId: "probe.lisp",
        modules: [
          {
            moduleId: "probe.lisp",
            source: "(: probe (-> Int Int))\n(define probe [n] (+ n 1\n(export probe)",
          },
        ],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "probe.lisp", exportName: "probe" },
          cases: [
            { id: "c0", args: [{ kind: "int", value: 0 }] },
            { id: "c1", args: [{ kind: "int", value: 1 }] },
          ],
        },
        { host },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message.trim().length).toBeGreaterThan(0);
      expect(result.error.diagnostics?.length ?? 0).toBeGreaterThan(0);
    });

    it("rejects a candidate with a type error before evaluating any case", async () => {
      const host = new TsLanguageHost();
      const left = buildCapturedRevision({
        id: "valid-left",
        entryModuleId: "probe.lisp",
        modules: [{ moduleId: "probe.lisp", source: PURE_PROBE_BASE_SOURCE }],
      });
      const right = buildCapturedRevision({
        id: "type-error-right",
        entryModuleId: "probe.lisp",
        modules: [
          {
            moduleId: "probe.lisp",
            source: '(: probe (-> Int Int))\n(define probe [n] "not-an-int")\n(export probe)',
          },
        ],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "probe.lisp", exportName: "probe" },
          cases: [
            { id: "c0", args: [{ kind: "int", value: 0 }] },
            { id: "c1", args: [{ kind: "int", value: 1 }] },
          ],
        },
        { host },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message.trim().length).toBeGreaterThan(0);
      expect(result.error.diagnostics?.length ?? 0).toBeGreaterThan(0);
    });

    it("rejects an unknown observation export with semantic/unknown-export", async () => {
      const host = new TsLanguageHost();
      const left = buildCapturedRevision({
        id: "valid-left",
        entryModuleId: "probe.lisp",
        modules: [{ moduleId: "probe.lisp", source: PURE_PROBE_BASE_SOURCE }],
      });
      const right = buildCapturedRevision({
        id: "valid-right",
        entryModuleId: "probe.lisp",
        modules: [{ moduleId: "probe.lisp", source: PURE_PROBE_ALT_SOURCE }],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "probe.lisp", exportName: "does-not-exist" },
          cases: [{ id: "c0", args: [{ kind: "int", value: 0 }] }],
        },
        { host },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("semantic/unknown-export");
    });
  });

  describe("failure/timeout after earlier differences preserves changed count and marks inconclusive", () => {
    it("preserves earlier differences when a later case hits step/time limits on both sides", async () => {
      const host = new TsLanguageHost();
      const left = buildCapturedRevision({
        id: "partial-left",
        entryModuleId: "partial.lisp",
        modules: [
          {
            moduleId: "partial.lisp",
            source: [
              "(: spin (-> Int Int))",
              "(define spin [k] (spin (+ k 1)))",
              "(: probe (-> Int Int))",
              "(define probe [n] (if (= n 2) (spin 0) (if (= n 1) 10 0)))",
              "(export probe)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "partial-right",
        entryModuleId: "partial.lisp",
        modules: [
          {
            moduleId: "partial.lisp",
            source: [
              "(: spin (-> Int Int))",
              "(define spin [k] (spin (+ k 1)))",
              "(: probe (-> Int Int))",
              "(define probe [n] (if (= n 2) (spin 0) (if (= n 1) 20 0)))",
              "(export probe)",
            ].join("\n"),
          },
        ],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "partial.lisp", exportName: "probe" },
          cases: [
            { id: "c0-equal", args: [{ kind: "int", value: 0 }] },
            { id: "c1-changed", args: [{ kind: "int", value: 1 }] },
            { id: "c2-timeout", args: [{ kind: "int", value: 2 }] },
          ],
          limits: { steps: 500, timeoutMs: 250 },
        },
        { host },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const { report } = result;
      expect(report.status).toBe("inconclusive");
      expect(report.total).toBe(3);
      expect(report.equal).toBe(1);
      expect(report.changed).toBe(1);
      expect(report.unavailable).toBe(1);
      expect(report.equal + report.changed + report.unavailable).toBe(report.total);

      const changedWitness = report.witnesses.find((w) => w.caseId === "c1-changed");
      expect(changedWitness).toBeDefined();
      expect(changedWitness?.left).toEqual({ kind: "value", value: { kind: "int", value: 10 } });
      expect(changedWitness?.right).toEqual({ kind: "value", value: { kind: "int", value: 20 } });
    });

    it("preserves earlier differences when only the right side times out on a later case", async () => {
      const host = new TsLanguageHost();
      const left = buildCapturedRevision({
        id: "asym-left",
        entryModuleId: "asym.lisp",
        modules: [
          {
            moduleId: "asym.lisp",
            source: [
              "(: probe (-> Int Int))",
              "(define probe [n] (if (= n 2) 99 (if (= n 1) 10 0)))",
              "(export probe)",
            ].join("\n"),
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "asym-right",
        entryModuleId: "asym.lisp",
        modules: [
          {
            moduleId: "asym.lisp",
            source: [
              "(: spin (-> Int Int))",
              "(define spin [k] (spin (+ k 1)))",
              "(: probe (-> Int Int))",
              "(define probe [n] (if (= n 2) (spin 0) (if (= n 1) 20 0)))",
              "(export probe)",
            ].join("\n"),
          },
        ],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "asym.lisp", exportName: "probe" },
          cases: [
            { id: "c0-equal", args: [{ kind: "int", value: 0 }] },
            { id: "c1-changed", args: [{ kind: "int", value: 1 }] },
            { id: "c2-right-timeout", args: [{ kind: "int", value: 2 }] },
          ],
          limits: { steps: 500, timeoutMs: 250 },
        },
        { host },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.report.status).toBe("inconclusive");
      expect(result.report.total).toBe(3);
      expect(result.report.equal).toBe(1);
      expect(result.report.changed).toBe(1);
      expect(result.report.unavailable).toBe(1);
    });
  });

  describe("false-positive trap: identical failures on both sides are NEVER equal", () => {
    it("counts identical step/timeout exhaustion on both sides as unavailable + inconclusive, never equal", async () => {
      const host = new TsLanguageHost();
      const spinSource = [
        "(: spin (-> Int Int))",
        "(define spin [k] (spin (+ k 1)))",
        "(: always-spin (-> Int Int))",
        "(define always-spin [n] (spin n))",
        "(export always-spin)",
      ].join("\n");

      const left = buildCapturedRevision({
        id: "spin-left",
        entryModuleId: "spin.lisp",
        modules: [{ moduleId: "spin.lisp", source: spinSource }],
      });
      const right = buildCapturedRevision({
        id: "spin-right",
        entryModuleId: "spin.lisp",
        modules: [{ moduleId: "spin.lisp", source: spinSource }],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "spin.lisp", exportName: "always-spin" },
          cases: [
            { id: "spin-0", args: [{ kind: "int", value: 0 }] },
            { id: "spin-1", args: [{ kind: "int", value: 1 }] },
          ],
          limits: { steps: 400, timeoutMs: 250 },
        },
        { host },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.report.status).toBe("inconclusive");
      expect(result.report.total).toBe(2);
      expect(result.report.equal).toBe(0);
      expect(result.report.changed).toBe(0);
      expect(result.report.unavailable).toBe(2);
    });

    it("counts identical maxResultBytes overruns on both sides as unavailable + inconclusive, never equal", async () => {
      const host = new TsLanguageHost();
      const bombSource = [
        "(: big-str (-> Int String))",
        '(define big-str [n] (str "0123456789abcdef" "0123456789abcdef"))',
        "(export big-str)",
      ].join("\n");

      const left = buildCapturedRevision({
        id: "bomb-left",
        entryModuleId: "bomb.lisp",
        modules: [{ moduleId: "bomb.lisp", source: bombSource }],
      });
      const right = buildCapturedRevision({
        id: "bomb-right",
        entryModuleId: "bomb.lisp",
        modules: [{ moduleId: "bomb.lisp", source: bombSource }],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "bomb.lisp", exportName: "big-str" },
          cases: [{ id: "bomb-0", args: [{ kind: "int", value: 0 }] }],
          limits: { maxResultBytes: 8 },
        },
        { host },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.report.status).toBe("inconclusive");
      expect(result.report.total).toBe(1);
      expect(result.report.equal).toBe(0);
      expect(result.report.changed).toBe(0);
      expect(result.report.unavailable).toBe(1);
    });
  });

  describe("request validation rejections (duplicate IDs, empty corpus, N+1 limits)", () => {
    const left = buildCapturedRevision({
      id: "req-left",
      entryModuleId: "probe.lisp",
      modules: [{ moduleId: "probe.lisp", source: PURE_PROBE_BASE_SOURCE }],
    });
    const right = buildCapturedRevision({
      id: "req-right",
      entryModuleId: "probe.lisp",
      modules: [{ moduleId: "probe.lisp", source: PURE_PROBE_ALT_SOURCE }],
    });

    it("rejects duplicate case IDs cleanly", async () => {
      const host = new TsLanguageHost();
      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "probe.lisp", exportName: "probe" },
          cases: [
            { id: "dup", args: [{ kind: "int", value: 1 }] },
            { id: "dup", args: [{ kind: "int", value: 2 }] },
          ],
        },
        { host },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(collectErrorCodes(result.error)).toContain("semantic/duplicate-case-id");
    });

    it("rejects an empty corpus cleanly", async () => {
      const host = new TsLanguageHost();
      const result = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "probe.lisp", exportName: "probe" },
          cases: [],
        },
        { host },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(collectErrorCodes(result.error)).toContain("semantic/empty-corpus");
    });

    it("rejects over-limit cases at N+1 and over-maximum limit bounds", async () => {
      const host = new TsLanguageHost();
      const fiveCases: SemanticCase[] = Array.from({ length: 5 }, (_, i) => ({
        id: `case-${i}`,
        args: [{ kind: "int", value: i }],
      }));

      const overConfigured = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "probe.lisp", exportName: "probe" },
          cases: fiveCases,
          limits: { maxCases: 4 },
        },
        { host },
      );
      expect(overConfigured.ok).toBe(false);
      if (!overConfigured.ok) {
        expect(collectErrorCodes(overConfigured.error)).toContain("semantic/limit-exceeded");
      }

      const overMax = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "probe.lisp", exportName: "probe" },
          cases: [{ id: "case-0", args: [{ kind: "int", value: 0 }] }],
          limits: { maxCases: SEMANTIC_MAX_LIMITS.maxCases + 1 },
        },
        { host },
      );
      expect(overMax.ok).toBe(false);
      if (!overMax.ok) {
        expect(collectErrorCodes(overMax.error)).toContain("semantic/limit-exceeded");
      }
    });
  });

  describe("hostile input strings (no code injection)", () => {
    const hostilePayloads = [
      ') (define pwned 1) (',
      '"\\n\\r\\t\\\\"',
      "(+ 1 2)",
      "; line comment\n(crash)",
      'foo" ) (bar',
    ] as const;

    it("treats hostile S-expression payloads strictly as literal string data", async () => {
      const host = new TsLanguageHost();
      const left = buildCapturedRevision({
        id: "echo-left",
        entryModuleId: "echo.lisp",
        modules: [
          {
            moduleId: "echo.lisp",
            source: "(: echo (-> String String))\n(define echo [s] s)\n(export echo)",
          },
        ],
      });
      const right = buildCapturedRevision({
        id: "echo-right",
        entryModuleId: "echo.lisp",
        modules: [
          {
            moduleId: "echo.lisp",
            source: '(: echo (-> String String))\n(define echo [s] (str "ok:" s))\n(export echo)',
          },
        ],
      });

      const cases: SemanticCase[] = hostilePayloads.map((payload, idx) => ({
        id: `hostile-${idx}`,
        args: [{ kind: "string", value: payload }],
      }));

      const sameResult = await compareCapturedGraphs(
        {
          left,
          right: left,
          observation: { moduleId: "echo.lisp", exportName: "echo" },
          cases,
        },
        { host },
      );
      expect(sameResult.ok).toBe(true);
      if (sameResult.ok) {
        expect(sameResult.report.status).toBe("complete");
        expect(sameResult.report.equal).toBe(hostilePayloads.length);
        expect(sameResult.report.changed).toBe(0);
        expect(sameResult.report.unavailable).toBe(0);
      }

      const diffResult = await compareCapturedGraphs(
        {
          left,
          right,
          observation: { moduleId: "echo.lisp", exportName: "echo" },
          cases,
        },
        { host },
      );
      expect(diffResult.ok).toBe(true);
      if (diffResult.ok) {
        expect(diffResult.report.status).toBe("complete");
        expect(diffResult.report.changed).toBe(hostilePayloads.length);
        expect(diffResult.report.unavailable).toBe(0);
        for (let i = 0; i < hostilePayloads.length; i++) {
          const witness = diffResult.report.witnesses[i];
          expect(witness?.left).toEqual({
            kind: "value",
            value: { kind: "string", value: hostilePayloads[i]! },
          });
          expect(witness?.right).toEqual({
            kind: "value",
            value: { kind: "string", value: `ok:${hostilePayloads[i]!}` },
          });
        }
      }
    });

    it("rejects hostile strings that violate a union type without executing injected forms", async () => {
      const host = new TsLanguageHost();
      const base = buildFixtureRevision("expense-base", "observe.lisp", loadExpenseGraph("base"), {
        "observe.lisp": [{ specifier: "./policy.lisp", resolvedModuleId: "policy.lisp" }],
      });

      const result = await compareCapturedGraphs(
        {
          left: base,
          right: base,
          observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
          cases: [
            {
              id: "hostile-category",
              args: [
                { kind: "int", value: 10000 },
                { kind: "string", value: 'meals") (define pwned 1) ("' },
              ],
            },
          ],
        },
        { host },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message.trim().length).toBeGreaterThan(0);
    });
  });

  describe("undeclared authority & effectful modules rejected cleanly", () => {
    it("rejects a module declaring a service/Effect before any case executes", async () => {
      const host = new TsLanguageHost();
      const left = buildCapturedRevision({
        id: "pure-left",
        entryModuleId: "mod.lisp",
        modules: [{ moduleId: "mod.lisp", source: PURE_PROBE_BASE_SOURCE }],
      });
      const effectfulRight = buildCapturedRevision({
        id: "effectful-right",
        entryModuleId: "mod.lisp",
        modules: [
          {
            moduleId: "mod.lisp",
            source: [
              "(service Storage (: read (-> String (Effect String [] []))))",
              "(: probe (-> Int Int))",
              "(define probe [n] (+ n 1))",
              "(export probe)",
            ].join("\n"),
          },
        ],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right: effectfulRight,
          observation: { moduleId: "mod.lisp", exportName: "probe" },
          cases: [{ id: "c0", args: [{ kind: "int", value: 1 }] }],
        },
        { host },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("semantic/unsupported-effect");
    });

    it("rejects a module attempting to invoke an undeclared host capability", async () => {
      const host = new TsLanguageHost();
      const left = buildCapturedRevision({
        id: "pure-left",
        entryModuleId: "cap.lisp",
        modules: [{ moduleId: "cap.lisp", source: PURE_PROBE_BASE_SOURCE }],
      });
      const undeclaredRight = buildCapturedRevision({
        id: "cap-right",
        entryModuleId: "cap.lisp",
        modules: [
          {
            moduleId: "cap.lisp",
            source: [
              "(: probe (-> Int Int))",
              '(define probe [n] (let [_ (read-file "/etc/passwd")] n))',
              "(export probe)",
            ].join("\n"),
          },
        ],
      });

      const result = await compareCapturedGraphs(
        {
          left,
          right: undeclaredRight,
          observation: { moduleId: "cap.lisp", exportName: "probe" },
          cases: [{ id: "c0", args: [{ kind: "int", value: 1 }] }],
        },
        { host },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message.trim().length).toBeGreaterThan(0);
    });
  });
});
