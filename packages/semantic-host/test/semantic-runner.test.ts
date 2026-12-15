import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sha256 } from "@forma-language/core/prelude-sdk";
import type { ToolchainDigest } from "@forma-language/core/store-policies";
import { SemanticHost as TsLanguageHost } from "../src/ts-host.js";
import type { ValueProjection } from "@forma-language/host/types";
import {
  SEMANTIC_DEFAULT_LIMITS,
  SEMANTIC_MAX_HOST_CALLS,
  SEMANTIC_MAX_VALUE_DEPTH,
  SEMANTIC_RUNNER_VERSION,
  computeGraphDigest,
  computeProfileDigest,
  type CapturedGraph,
  type CapturedModule,
  type SemanticCase,
  type SemanticLimits,
  type SemanticRevisionHandle,
  type SemanticTypedValue,
} from "@forma-language/semantic";
import {
  outcomeFromValueProjection,
  projectValueToTypedValue,
  serializeTypedValueToSource,
} from "../src/semantic/inputs.js";
import { createSemanticRunner } from "../src/semantic/index.js";
import {
  EXPENSE_EXPECTED_ROWS,
  createExpenseCases,
  loadExpenseGraph,
  type ExpenseRevisionId,
} from "./semantic-fixtures/expense-oracle.js";

const TEST_TOOLCHAIN =
  "toolchain:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as ToolchainDigest;

function buildCapturedGraph(
  entryModuleId: string,
  sources: readonly { readonly moduleId: string; readonly source: string }[],
  preludes: readonly { readonly id: string; readonly source: string }[] = [],
): CapturedGraph {
  const modules: CapturedModule[] = sources.map((s) => ({
    moduleId: s.moduleId,
    source: s.source,
    sourceDigest: `sha256:${sha256(s.source)}`,
    imports: [],
  }));
  const capturedPreludes = preludes.map((p) => ({
    id: p.id,
    source: p.source,
    digest: `sha256:${sha256(p.source)}`,
  }));
  const graphDigest = computeGraphDigest({
    entryModuleId,
    modules,
    preludes: capturedPreludes,
  });
  const profileDigest = computeProfileDigest({
    languageProfile: "forma-core/1",
    engineVersion: "0.3.0",
    toolchainDigest: TEST_TOOLCHAIN,
  });
  return {
    entryModuleId,
    modules,
    preludes: capturedPreludes,
    languageProfile: "forma-core/1",
    engineVersion: "0.3.0",
    toolchainDigest: TEST_TOOLCHAIN,
    graphDigest,
    profileDigest,
  };
}

function makeHandle(id: string, graph: CapturedGraph): SemanticRevisionHandle {
  return {
    id,
    graphDigest: graph.graphDigest,
    profileDigest: graph.profileDigest,
  };
}

function buildExpenseCapturedGraph(revision: ExpenseRevisionId): {
  readonly graph: CapturedGraph;
  readonly handle: SemanticRevisionHandle;
} {
  const docs = loadExpenseGraph(revision);
  const graph = buildCapturedGraph(
    "observe.lisp",
    docs.map((d) => ({ moduleId: d.sourceId, source: d.source })),
  );
  return { graph, handle: makeHandle(`expense:${revision}`, graph) };
}

describe("Wave 1A: Browser safety", () => {
  it("contains zero node:* imports in inputs.ts and runner.ts", () => {
    for (const rel of ["../src/semantic/inputs.ts", "../src/semantic/runner.ts"]) {
      const fullPath = resolve(import.meta.dirname, rel);
      const source = readFileSync(fullPath, "utf8");
      expect(source).not.toMatch(/from\s+["']node:/);
      expect(source).not.toMatch(/import\s*\(\s*["']node:/);
      expect(source).not.toMatch(/require\s*\(\s*["']node:/);
    }
  });
});

describe("Wave 1A: inputs.ts (serializer & lossless projection)", () => {
  describe("serializeTypedValueToSource", () => {
    it("serializes all valid SemanticTypedValue kinds into safe Forma S-expressions", () => {
      const cases: readonly [SemanticTypedValue, string][] = [
        [{ kind: "nil" }, "nil"],
        [{ kind: "bool", value: true }, "true"],
        [{ kind: "bool", value: false }, "false"],
        [{ kind: "int", value: 42 }, "42"],
        [{ kind: "int", value: -0 }, "0"],
        [{ kind: "float", value: 3.14 }, "3.14"],
        [{ kind: "float", value: 2 }, "2.0"],
        [{ kind: "float", value: -0 }, "0.0"],
        [{ kind: "string", value: "meals" }, '"meals"'],
        [{ kind: "keyword", value: ":amount" }, ":amount"],
        [{ kind: "symbol", value: "alice" }, "(quote alice)"],
        [
          {
            kind: "list",
            items: [
              { kind: "int", value: 1 },
              { kind: "int", value: 2 },
            ],
          },
          "[1 2]",
        ],
        [
          {
            kind: "vector",
            items: [{ kind: "string", value: "manager" }],
          },
          '["manager"]',
        ],
        [
          {
            kind: "record",
            entries: [
              { key: ":b", value: { kind: "int", value: 2 } },
              { key: ":a", value: { kind: "int", value: 1 } },
            ],
          },
          "{:a 1 :b 2}",
        ],
        [
          {
            kind: "map",
            entries: [
              {
                key: { kind: "string", value: "k" },
                value: { kind: "bool", value: true },
              },
            ],
          },
          '{"k" true}',
        ],
        [{ kind: "none" }, "None"],
        [{ kind: "some", value: { kind: "string", value: "Acme" } }, '(Some "Acme")'],
        [{ kind: "variant", tag: "Empty" }, "(variant :Empty)"],
        [
          { kind: "variant", tag: "NotFound", payload: { kind: "int", value: 404 } },
          "(variant :NotFound 404)",
        ],
        [
          { kind: "variant", tag: "Ok", payload: { kind: "int", value: 7 } },
          "(Ok 7)",
        ],
        [
          { kind: "variant", tag: "Err", payload: { kind: "string", value: "bad" } },
          '(Err "bad")',
        ],
      ];

      for (const [value, expected] of cases) {
        const res = serializeTypedValueToSource(value);
        expect(res).toEqual({ ok: true, source: expected });
      }
    });

    it("escapes hostile string payloads without allowing code injection", () => {
      const hostile = '") (define pwned 1) ("""\n\t\r\\; comment';
      const res = serializeTypedValueToSource({ kind: "string", value: hostile });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.source).toBe(
          '"\\") (define pwned 1) (\\"\\"\\"\\n\\t\\r\\\\; comment"',
        );
        expect(res.source.includes("\n")).toBe(false);
        expect(res.source.includes('"""')).toBe(false);
      }
    });

    it("rejects hostile keywords, symbols, record keys, variant tags, and unsupported values", () => {
      const unsafeValues: SemanticTypedValue[] = [
        { kind: "keyword", value: ":a) (evil" },
        { kind: "keyword", value: "::double" },
        { kind: "symbol", value: "x) (evil" },
        { kind: "symbol", value: "true" },
        { kind: "symbol", value: "123abc" },
        { kind: "symbol", value: ":looks-like-keyword" },
        {
          kind: "record",
          entries: [{ key: ":a 1} (evil", value: { kind: "int", value: 1 } }],
        },
        { kind: "variant", tag: "Ok) (evil" },
        {
          kind: "map",
          entries: [
            { key: { kind: "int", value: 1 }, value: { kind: "string", value: "x" } },
          ],
        },
      ];

      for (const bad of unsafeValues) {
        const res = serializeTypedValueToSource(bad);
        expect(res.ok, `expected rejection for ${JSON.stringify(bad)}`).toBe(false);
      }

      const fnRes = serializeTypedValueToSource({
        kind: "function",
      } as unknown as SemanticTypedValue);
      expect(fnRes.ok).toBe(false);
      if (!fnRes.ok) expect(fnRes.code).toBe("semantic/unsupported-value");
    });
  });

  describe("projectValueToTypedValue & outcomeFromValueProjection", () => {
    it("losslessly preserves int vs float, list vs vector, keyword vs string vs symbol, Option, variants, records, and maps", () => {
      expect(projectValueToTypedValue({ kind: "int", value: 1 })).toEqual({
        ok: true,
        value: { kind: "int", value: 1 },
      });
      expect(projectValueToTypedValue({ kind: "float", value: 1 })).toEqual({
        ok: true,
        value: { kind: "float", value: 1 },
      });
      expect(projectValueToTypedValue({ kind: "float", value: "-0" })).toEqual({
        ok: true,
        value: { kind: "float", value: 0 },
      });
      expect(
        projectValueToTypedValue({
          kind: "list",
          items: [{ kind: "int", value: 1 }],
        }),
      ).toEqual({
        ok: true,
        value: { kind: "list", items: [{ kind: "int", value: 1 }] },
      });
      expect(
        projectValueToTypedValue({
          kind: "vector",
          items: [{ kind: "int", value: 1 }],
        }),
      ).toEqual({
        ok: true,
        value: { kind: "vector", items: [{ kind: "int", value: 1 }] },
      });
      expect(projectValueToTypedValue({ kind: "keyword", value: ":k" })).toEqual({
        ok: true,
        value: { kind: "keyword", value: ":k" },
      });
      expect(projectValueToTypedValue({ kind: "string", value: ":k" })).toEqual({
        ok: true,
        value: { kind: "string", value: ":k" },
      });
      expect(projectValueToTypedValue({ kind: "symbol", value: "k" })).toEqual({
        ok: true,
        value: { kind: "symbol", value: "k" },
      });

      // None / Some / Variant
      expect(
        projectValueToTypedValue({
          kind: "map",
          entries: [
            {
              key: { kind: "keyword", value: ":_tag" },
              value: { kind: "string", value: "None" },
            },
          ],
        }),
      ).toEqual({ ok: true, value: { kind: "none" } });

      expect(
        projectValueToTypedValue({
          kind: "map",
          entries: [
            {
              key: { kind: "keyword", value: ":_tag" },
              value: { kind: "string", value: "Some" },
            },
            {
              key: { kind: "keyword", value: ":value" },
              value: { kind: "string", value: "Acme" },
            },
          ],
        }),
      ).toEqual({
        ok: true,
        value: { kind: "some", value: { kind: "string", value: "Acme" } },
      });

      expect(
        projectValueToTypedValue({
          kind: "map",
          entries: [
            {
              key: { kind: "keyword", value: ":_tag" },
              value: { kind: "string", value: "Timeout" },
            },
            {
              key: { kind: "keyword", value: ":value" },
              value: { kind: "int", value: 500 },
            },
          ],
        }),
      ).toEqual({
        ok: true,
        value: {
          kind: "variant",
          tag: "Timeout",
          payload: { kind: "int", value: 500 },
        },
      });

      // Record (all-keyword map, sorted by key)
      expect(
        projectValueToTypedValue({
          kind: "map",
          entries: [
            {
              key: { kind: "keyword", value: ":z" },
              value: { kind: "int", value: 1 },
            },
            {
              key: { kind: "keyword", value: ":a" },
              value: { kind: "int", value: 2 },
            },
          ],
        }),
      ).toEqual({
        ok: true,
        value: {
          kind: "record",
          entries: [
            { key: ":a", value: { kind: "int", value: 2 } },
            { key: ":z", value: { kind: "int", value: 1 } },
          ],
        },
      });

      // General map (string keys)
      expect(
        projectValueToTypedValue({
          kind: "map",
          entries: [
            {
              key: { kind: "string", value: "b" },
              value: { kind: "int", value: 1 },
            },
            {
              key: { kind: "string", value: "a" },
              value: { kind: "int", value: 2 },
            },
          ],
        }),
      ).toEqual({
        ok: true,
        value: {
          kind: "map",
          entries: [
            {
              key: { kind: "string", value: "a" },
              value: { kind: "int", value: 2 },
            },
            {
              key: { kind: "string", value: "b" },
              value: { kind: "int", value: 1 },
            },
          ],
        },
      });
    });

    it("rejects function, opaque, resource, non-finite floats, and deep nesting as unavailable", () => {
      const rejected: ValueProjection[] = [
        { kind: "function", valueRef: "ts:fn-1", display: "<fn>" },
        { kind: "opaque", tag: "macro", display: "m" },
        { kind: "resource" } as unknown as ValueProjection,
        { kind: "float", value: "NaN" },
        { kind: "float", value: "Infinity" },
        { kind: "float", value: "-Infinity" },
      ];

      for (const val of rejected) {
        const outcome = outcomeFromValueProjection(val);
        expect(outcome.kind).toBe("unavailable");
      }

      // Result Err -> domain-error
      const errProjection: ValueProjection = {
        kind: "map",
        entries: [
          {
            key: { kind: "keyword", value: ":_tag" },
            value: { kind: "string", value: "Err" },
          },
          {
            key: { kind: "keyword", value: ":value" },
            value: { kind: "string", value: "denied" },
          },
        ],
      };
      expect(
        outcomeFromValueProjection(errProjection, "(Result Int String)"),
      ).toEqual({
        kind: "domain-error",
        error: { kind: "string", value: "denied" },
      });

      // Depth exceeded
      let deep: ValueProjection = { kind: "nil" };
      for (let i = 0; i <= SEMANTIC_MAX_VALUE_DEPTH + 1; i++) {
        deep = { kind: "list", items: [deep] };
      }
      const deepRes = projectValueToTypedValue(deep);
      expect(deepRes.ok).toBe(false);
      if (!deepRes.ok) expect(deepRes.code).toBe("semantic/limit-exceeded");
    });
  });
});

describe("Wave 1A: runner.ts (checked runner & session isolation)", () => {
  it("evaluates real trials/expense-rules/src/policy.lisp + observe.lisp across all 32 cases for base, candidate-a, and candidate-b", async () => {
    const host = new TsLanguageHost();
    const runner = createSemanticRunner(host);
    expect(runner.runnerVersion).toBe(SEMANTIC_RUNNER_VERSION);

    const base = buildExpenseCapturedGraph("base");
    const candA = buildExpenseCapturedGraph("candidate-a");
    const candB = buildExpenseCapturedGraph("candidate-b");

    runner.registerGraph(base.handle, base.graph);
    runner.registerGraph(candA.handle, candA.graph);
    runner.registerGraph(candB.handle, candB.graph);

    const observation = {
      moduleId: "observe.lisp",
      exportName: "observe-alice-sample",
    };
    const expenseCases = createExpenseCases();
    const semanticCases: SemanticCase[] = expenseCases.map((c) => ({
      id: c.id,
      args: c.args,
    }));

    const validation = await runner.validatePair({
      left: base.handle,
      right: candA.handle,
      observation,
      cases: semanticCases,
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(validation).toEqual({ ok: true, diagnostics: [] });

    for (const [revId, entry] of [
      ["base", base],
      ["candidate-a", candA],
      ["candidate-b", candB],
    ] as const) {
      const evalRes = await runner.evaluateCases({
        revision: entry.handle,
        observation,
        cases: semanticCases,
        limits: SEMANTIC_DEFAULT_LIMITS,
      });
      expect(evalRes.runnerVersion).toBe(SEMANTIC_RUNNER_VERSION);
      expect(evalRes.results).toHaveLength(32);

      const expectedRows = EXPENSE_EXPECTED_ROWS[revId];
      for (const row of evalRes.results) {
        expect(row.outcome.kind, `${revId} ${row.caseId}`).toBe("value");
        if (row.outcome.kind !== "value") continue;
        const expected = expectedRows[row.caseId]!;
        expect(row.outcome.value).toEqual({
          kind: "record",
          entries: [
            {
              key: ":alice-can-approve",
              value: { kind: "bool", value: expected.aliceCanApprove },
            },
            {
              key: ":bob-can-approve",
              value: { kind: "bool", value: expected.bobCanApprove },
            },
            {
              key: ":required-approvals",
              value: {
                kind: "list",
                items: expected.requiredApprovals.map((r) => ({
                  kind: "string",
                  value: r,
                })),
              },
            },
          ],
        });
      }
    }
  });

  it("rejects bad imports with diagnostics", async () => {
    const runner = createSemanticRunner();
    const graph = buildCapturedGraph("entry.lisp", [
      {
        moduleId: "entry.lisp",
        source: `(import "./missing.lisp" [helper])\n(: f (-> Int Int))\n(define f [x] (helper x))\n(export f)`,
      },
    ]);
    const handle = makeHandle("bad-import", graph);
    runner.registerGraph(handle, graph);

    const res = await runner.validatePair({
      left: handle,
      right: handle,
      observation: { moduleId: "entry.lisp", exportName: "f" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(res.ok).toBe(false);
    expect(res.diagnostics.length).toBeGreaterThan(0);
  });

  it("rejects invalid syntax and preserves author spans", async () => {
    const runner = createSemanticRunner();
    const brokenSource = `(define broken [x]\n  (+ x 1`;
    const graph = buildCapturedGraph("broken.lisp", [
      { moduleId: "broken.lisp", source: brokenSource },
    ]);
    const handle = makeHandle("bad-syntax", graph);
    runner.registerGraph(handle, graph);

    const res = await runner.validatePair({
      left: handle,
      right: handle,
      observation: { moduleId: "broken.lisp", exportName: "broken" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("semantic/invalid-request");
    expect(res.diagnostics.length).toBeGreaterThan(0);
    expect(res.diagnostics[0]?.span?.sourceId).toBe("broken.lisp");
  });

  it("rejects type mismatch in module source and preserves author spans", async () => {
    const runner = createSemanticRunner();
    const badPolicy = `(: add-one (-> Int Int))\n(define add-one [x] "not-an-int")\n(export add-one)`;
    const graph = buildCapturedGraph("policy.lisp", [
      { moduleId: "policy.lisp", source: badPolicy },
    ]);
    const handle = makeHandle("bad-type-module", graph);
    runner.registerGraph(handle, graph);

    const res = await runner.validatePair({
      left: handle,
      right: handle,
      observation: { moduleId: "policy.lisp", exportName: "add-one" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("semantic/incompatible-types");
    expect(res.diagnostics.length).toBeGreaterThan(0);
    expect(res.diagnostics.some((d) => d.span?.sourceId === "policy.lisp")).toBe(true);
  });

  it("rejects case argument type mismatch before running any case", async () => {
    const host = new TsLanguageHost();
    const runner = createSemanticRunner(host);
    const base = buildExpenseCapturedGraph("base");
    runner.registerGraph(base.handle, base.graph);

    const res = await runner.validatePair({
      left: base.handle,
      right: base.handle,
      observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
      cases: [
        {
          id: "invalid-cat",
          args: [
            { kind: "int", value: 7501 },
            { kind: "string", value: "not-a-category" },
          ],
        },
      ],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("semantic/incompatible-types");
    expect(res.diagnostics.length).toBeGreaterThan(0);
  });

  it("rejects undeclared authority / effectful modules (service and Effect)", async () => {
    const runner = createSemanticRunner();

    // 1. Module declaring a service
    const serviceGraph = buildCapturedGraph("svc.lisp", [
      {
        moduleId: "svc.lisp",
        source: `(service Clock (: now (Effect Int)))\n(: pure-fn (-> Int Int))\n(define pure-fn [x] (+ x 1))\n(export Clock pure-fn)`,
      },
    ]);
    const serviceHandle = makeHandle("svc", serviceGraph);
    runner.registerGraph(serviceHandle, serviceGraph);

    const svcRes = await runner.validatePair({
      left: serviceHandle,
      right: serviceHandle,
      observation: { moduleId: "svc.lisp", exportName: "pure-fn" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(svcRes.ok).toBe(false);
    expect(svcRes.code).toBe("semantic/unsupported-effect");

    // 2. Module with an Effect-typed definition
    const effectGraph = buildCapturedGraph("eff.lisp", [
      {
        moduleId: "eff.lisp",
        source: `(: main (Effect Int))\n(define main (succeed 42))\n(: pure-fn (-> Int Int))\n(define pure-fn [x] (+ x 1))\n(export main pure-fn)`,
      },
    ]);
    const effectHandle = makeHandle("eff", effectGraph);
    runner.registerGraph(effectHandle, effectGraph);

    const effRes = await runner.validatePair({
      left: effectHandle,
      right: effectHandle,
      observation: { moduleId: "eff.lisp", exportName: "pure-fn" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(effRes.ok).toBe(false);
    expect(effRes.code).toBe("semantic/unsupported-effect");
  });

  it("safely passes hostile input strings without code injection", async () => {
    const runner = createSemanticRunner();
    const graph = buildCapturedGraph("echo.lisp", [
      {
        moduleId: "echo.lisp",
        source: `(: echo (-> String String))\n(define echo [s] s)\n(export echo)`,
      },
    ]);
    const handle = makeHandle("echo", graph);
    runner.registerGraph(handle, graph);

    const hostileStrings = [
      '") (define pwned 1) ("',
      '""" ; (evil)\n(define x 2)',
      'quote\\"backslash\\\\tab\tnewline\ncr\r',
    ];
    const cases: SemanticCase[] = hostileStrings.map((s, idx) => ({
      id: `hostile-${idx}`,
      args: [{ kind: "string", value: s }],
    }));

    const evalRes = await runner.evaluateCases({
      revision: handle,
      observation: { moduleId: "echo.lisp", exportName: "echo" },
      cases,
      limits: SEMANTIC_DEFAULT_LIMITS,
    });

    expect(evalRes.results).toHaveLength(hostileStrings.length);
    for (let i = 0; i < hostileStrings.length; i++) {
      expect(evalRes.results[i]?.outcome).toEqual({
        kind: "value",
        value: { kind: "string", value: hostileStrings[i]! },
      });
    }
  });

  it("enforces step limit, maxResultBytes, and explicit paired limits with zero host calls", async () => {
    const host = new TsLanguageHost();
    const checkedRunSpy = vi.spyOn(host, "checkedRun");
    const runner = createSemanticRunner(host);

    // 1. Step limit overrun via recursive countdown
    const loopGraph = buildCapturedGraph("loop.lisp", [
      {
        moduleId: "loop.lisp",
        source: `(: spin (-> Int Int))\n(define spin [n] (if (<= n 0) 0 (spin (- n 1))))\n(export spin)`,
      },
    ]);
    const loopHandle = makeHandle("loop", loopGraph);
    runner.registerGraph(loopHandle, loopGraph);

    const tightLimits: SemanticLimits = {
      ...SEMANTIC_DEFAULT_LIMITS,
      steps: 100,
      timeoutMs: 1_000,
      maxExpansionSteps: 2_000,
      maxResultBytes: 4_096,
    };

    const stepRes = await runner.evaluateCases({
      revision: loopHandle,
      observation: { moduleId: "loop.lisp", exportName: "spin" },
      cases: [
        { id: "small", args: [{ kind: "int", value: 2 }] },
        { id: "overrun", args: [{ kind: "int", value: 500 }] },
      ],
      limits: tightLimits,
    });

    expect(stepRes.results[0]?.outcome).toEqual({
      kind: "value",
      value: { kind: "int", value: 0 },
    });
    expect(stepRes.results[1]?.outcome.kind).toBe("unavailable");
    if (stepRes.results[1]?.outcome.kind === "unavailable") {
      expect(stepRes.results[1].outcome.code).toBe("semantic/limit-exceeded");
    }

    // Verify every checkedRun call received grants: [] and all explicit limits
    expect(checkedRunSpy).toHaveBeenCalled();
    for (const [req] of checkedRunSpy.mock.calls) {
      expect(req.grants).toEqual([]);
      expect(req.limits).toEqual({
        steps: tightLimits.steps,
        hostCalls: SEMANTIC_MAX_HOST_CALLS,
        timeoutMs: tightLimits.timeoutMs,
        maxExpansionSteps: tightLimits.maxExpansionSteps,
        maxResultBytes: tightLimits.maxResultBytes,
      });
    }

    // 2. maxResultBytes overrun via string doubling
    const bombGraph = buildCapturedGraph("bomb.lisp", [
      {
        moduleId: "bomb.lisp",
        source: `(: grow (-> Int String String))\n(define grow [n s] (if (<= n 0) s (grow (- n 1) (str s s))))\n(export grow)`,
      },
    ]);
    const bombHandle = makeHandle("bomb", bombGraph);
    runner.registerGraph(bombHandle, bombGraph);

    const bombRes = await runner.evaluateCases({
      revision: bombHandle,
      observation: { moduleId: "bomb.lisp", exportName: "grow" },
      cases: [
        {
          id: "oversize",
          args: [
            { kind: "int", value: 10 },
            { kind: "string", value: "abcd" },
          ],
        },
      ],
      limits: {
        ...SEMANTIC_DEFAULT_LIMITS,
        maxResultBytes: 256,
      },
    });
    expect(bombRes.results[0]?.outcome.kind).toBe("unavailable");
    if (bombRes.results[0]?.outcome.kind === "unavailable") {
      expect(bombRes.results[0].outcome.code).toBe("semantic/limit-exceeded");
    }
  });

  it("always closes ephemeral sessions on success, rejection, cancellation, and thrown errors", async () => {
    const host = new TsLanguageHost();
    const openedIds: string[] = [];
    const closedIds: string[] = [];

    const origOpen = host.openSession.bind(host);
    const origClose = host.closeSession.bind(host);

    vi.spyOn(host, "openSession").mockImplementation(async (req) => {
      const res = await origOpen(req);
      openedIds.push(res.sessionId);
      return res;
    });
    vi.spyOn(host, "closeSession").mockImplementation(async (req) => {
      closedIds.push(req.sessionId);
      return origClose(req);
    });

    const runner = createSemanticRunner(host);
    const okGraph = buildCapturedGraph("ok.lisp", [
      {
        moduleId: "ok.lisp",
        source: `(: id (-> Int Int))\n(define id [x] x)\n(export id)`,
      },
    ]);
    const okHandle = makeHandle("ok", okGraph);
    runner.registerGraph(okHandle, okGraph);

    // 1. Normal evaluation closes session
    await runner.evaluateCases({
      revision: okHandle,
      observation: { moduleId: "ok.lisp", exportName: "id" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(closedIds).toEqual(openedIds);
    expect(openedIds.length).toBeGreaterThan(0);

    // 2. Rejected validation closes session
    const badGraph = buildCapturedGraph("bad.lisp", [
      { moduleId: "bad.lisp", source: `(define bad [x` },
    ]);
    const badHandle = makeHandle("bad", badGraph);
    runner.registerGraph(badHandle, badGraph);
    await runner.validatePair({
      left: badHandle,
      right: badHandle,
      observation: { moduleId: "bad.lisp", exportName: "bad" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(closedIds).toEqual(openedIds);

    // 3. Thrown error inside checkedRun still closes session
    const checkedRunSpy = vi
      .spyOn(host, "checkedRun")
      .mockRejectedValueOnce(new Error("simulated host crash"));
    await expect(
      runner.validateGraph({
        graph: okGraph,
        observation: { moduleId: "ok.lisp", exportName: "id" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
        limits: SEMANTIC_DEFAULT_LIMITS,
      }),
    ).rejects.toThrow("simulated host crash");
    checkedRunSpy.mockRestore();
    expect(closedIds).toEqual(openedIds);

    // 4. Aborted signal cancels cleanly without leaking sessions
    const controller = new AbortController();
    controller.abort();
    const abortedRes = await runner.evaluateGraph({
      graph: okGraph,
      observation: { moduleId: "ok.lisp", exportName: "id" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
      signal: controller.signal,
    });
    expect(abortedRes.results[0]?.outcome.kind).toBe("unavailable");
    expect(closedIds).toEqual(openedIds);

    // Confirm none of the opened sessions remain alive on the host
    for (const sessionId of openedIds) {
      await expect(host.sessionInfo({ sessionId })).rejects.toThrow(
        /Unknown language session/,
      );
    }
  });

  it("fails closed on unknown revision handles and mismatched digests", async () => {
    const runner = createSemanticRunner();
    const graph = buildCapturedGraph("id.lisp", [
      {
        moduleId: "id.lisp",
        source: `(: id (-> Int Int))\n(define id [x] x)\n(export id)`,
      },
    ]);
    const validHandle = makeHandle("rev:1", graph);
    runner.registerGraph(validHandle, graph);

    const unknownHandle: SemanticRevisionHandle = {
      id: "rev:missing",
      graphDigest: graph.graphDigest,
      profileDigest: graph.profileDigest,
    };
    const unknownVal = await runner.validatePair({
      left: unknownHandle,
      right: validHandle,
      observation: { moduleId: "id.lisp", exportName: "id" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(unknownVal.ok).toBe(false);
    expect(unknownVal.code).toBe("semantic/unknown-revision");

    const staleHandle: SemanticRevisionHandle = {
      id: "rev:1",
      graphDigest: "graph:v1:0000000000000000000000000000000000000000000000000000000000000000",
      profileDigest: graph.profileDigest,
    };
    const staleVal = await runner.validatePair({
      left: staleHandle,
      right: validHandle,
      observation: { moduleId: "id.lisp", exportName: "id" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: SEMANTIC_DEFAULT_LIMITS,
    });
    expect(staleVal.ok).toBe(false);
    expect(staleVal.code).toBe("semantic/stale-revision");
  });
});
