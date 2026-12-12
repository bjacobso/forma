import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  SEMANTIC_COMPARISON_DIGEST_PREFIX,
  SEMANTIC_DEFAULT_LIMITS,
  SEMANTIC_REPORT_VERSION,
  SEMANTIC_RUNNER_VERSION,
  computeComparisonDigest,
  type SemanticCase,
  type SemanticCompareRequest,
  type SemanticOutcome,
  type SemanticRevisionHandle,
  type SemanticRunner,
  type SemanticRunnerCaseResult,
  type SemanticRunnerValidationResult,
  type SemanticTypedValue,
} from "../src/semantic/contract.js";
import {
  SemanticCompareError,
  compareRevisions,
} from "../src/semantic/compare.js";
import {
  semanticOutcomesEqual,
  semanticValuesEqual,
} from "../src/semantic/equality.js";

const LEFT_HANDLE: SemanticRevisionHandle = {
  id: "rev:left",
  graphDigest: "graph:v1:1111111111111111111111111111111111111111111111111111111111111111",
  profileDigest: "profile:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};

const RIGHT_HANDLE: SemanticRevisionHandle = {
  id: "rev:right",
  graphDigest: "graph:v1:2222222222222222222222222222222222222222222222222222222222222222",
  profileDigest: "profile:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};

const OBSERVATION = {
  moduleId: "observe.lisp",
  exportName: "observe-alice-sample",
} as const;

const intVal = (value: number): SemanticTypedValue => ({ kind: "int", value });
const floatVal = (value: number): SemanticTypedValue => ({ kind: "float", value });
const strVal = (value: string): SemanticTypedValue => ({ kind: "string", value });
const boolVal = (value: boolean): SemanticTypedValue => ({ kind: "bool", value });
const kwVal = (value: string): SemanticTypedValue => ({ kind: "keyword", value });
const symVal = (value: string): SemanticTypedValue => ({ kind: "symbol", value });

const okVal = (value: SemanticTypedValue): SemanticOutcome => ({ kind: "value", value });
const errVal = (error: SemanticTypedValue): SemanticOutcome => ({ kind: "domain-error", error });
const unavail = (reason: string, code: "semantic/limit-exceeded" | "semantic/internal-error" = "semantic/limit-exceeded"): SemanticOutcome => ({
  kind: "unavailable",
  reason,
  code,
  diagnostics: [],
});

function makeCases(ids: readonly string[]): SemanticCase[] {
  return ids.map((id, idx) => ({
    id,
    args: [intVal(idx)],
  }));
}

function makeFakeRunner(options: {
  readonly validatePair?: SemanticRunner["validatePair"];
  readonly leftOutcomes: ReadonlyMap<string, SemanticOutcome>;
  readonly rightOutcomes: ReadonlyMap<string, SemanticOutcome>;
  readonly leftDigest?: string;
  readonly rightDigest?: string;
  readonly reverseResultOrder?: boolean;
  readonly runnerVersion?: string;
}): {
  runner: SemanticRunner;
  validatePairSpy: ReturnType<typeof vi.fn>;
  evaluateCasesSpy: ReturnType<typeof vi.fn>;
} {
  const runnerVersion = options.runnerVersion ?? SEMANTIC_RUNNER_VERSION;
  const leftDigest = options.leftDigest ?? LEFT_HANDLE.graphDigest;
  const rightDigest = options.rightDigest ?? RIGHT_HANDLE.graphDigest;

  const validatePairSpy = vi.fn(
    options.validatePair ??
      (async (): Promise<SemanticRunnerValidationResult> => ({
        ok: true,
        diagnostics: [],
      })),
  );

  const evaluateCasesSpy = vi.fn(async (req: Parameters<SemanticRunner["evaluateCases"]>[0]) => {
    const table =
      req.revision.graphDigest === leftDigest
        ? options.leftOutcomes
        : req.revision.graphDigest === rightDigest
          ? options.rightOutcomes
          : new Map<string, SemanticOutcome>();

    const results: SemanticRunnerCaseResult[] = [];
    for (const c of req.cases) {
      const outcome = table.get(c.id);
      if (outcome !== undefined) {
        results.push({ caseId: c.id, outcome });
      }
    }
    if (options.reverseResultOrder) {
      results.reverse();
    }
    return { results, runnerVersion };
  });

  const runner: SemanticRunner = {
    runnerVersion,
    validatePair: validatePairSpy,
    evaluateCases: evaluateCasesSpy,
  };

  return { runner, validatePairSpy, evaluateCasesSpy };
}

describe("Wave 1B: browser safety and module decoupling", () => {
  it("keeps equality.ts and compare.ts 100% browser-safe (zero node:* imports)", () => {
    for (const relPath of ["../src/semantic/equality.ts", "../src/semantic/compare.ts"]) {
      const source = readFileSync(resolve(import.meta.dirname, relPath), "utf8");
      expect(source).not.toMatch(/from\s+["']node:/);
      expect(source).not.toMatch(/import\s*\(\s*["']node:/);
      expect(source).not.toMatch(/require\s*\(\s*["']node:/);
    }
  });

  it("does not directly import runner.ts from compare.ts", () => {
    const compareSource = readFileSync(
      resolve(import.meta.dirname, "../src/semantic/compare.ts"),
      "utf8",
    );
    expect(compareSource).not.toMatch(/from\s+["']\.\/runner(?:\.js|\.ts)?["']/);
    expect(compareSource).not.toMatch(/import\s*\(\s*["']\.\/runner/);
  });
});

describe("Wave 1B: semanticValuesEqual & semanticOutcomesEqual", () => {
  it("distinguishes int vs float even for equal numeric values", () => {
    expect(semanticValuesEqual(intVal(1), floatVal(1))).toBe(false);
    expect(semanticValuesEqual(intVal(0), floatVal(0))).toBe(false);
    expect(semanticValuesEqual(intVal(42), intVal(42))).toBe(true);
    expect(semanticValuesEqual(floatVal(3.5), floatVal(3.5))).toBe(true);
    expect(semanticValuesEqual(intVal(-0), intVal(0))).toBe(true);
    expect(semanticValuesEqual(floatVal(-0), floatVal(0))).toBe(true);
    expect(semanticValuesEqual(floatVal(Number.NaN), floatVal(Number.NaN))).toBe(false);
  });

  it("distinguishes string vs keyword vs symbol", () => {
    expect(semanticValuesEqual(strVal("meals"), kwVal("meals"))).toBe(false);
    expect(semanticValuesEqual(strVal("meals"), symVal("meals"))).toBe(false);
    expect(semanticValuesEqual(kwVal("meals"), symVal("meals"))).toBe(false);
    expect(semanticValuesEqual(kwVal("meals"), kwVal("meals"))).toBe(true);
    expect(semanticValuesEqual(symVal("meals"), symVal("meals"))).toBe(true);
  });

  it("distinguishes some, none, nil, and absent payloads", () => {
    const none: SemanticTypedValue = { kind: "none" };
    const nil: SemanticTypedValue = { kind: "nil" };
    const someNil: SemanticTypedValue = { kind: "some", value: nil };
    const someNone: SemanticTypedValue = { kind: "some", value: none };
    const someOne: SemanticTypedValue = { kind: "some", value: intVal(1) };

    expect(semanticValuesEqual(none, none)).toBe(true);
    expect(semanticValuesEqual(nil, nil)).toBe(true);
    expect(semanticValuesEqual(none, nil)).toBe(false);
    expect(semanticValuesEqual(someNil, none)).toBe(false);
    expect(semanticValuesEqual(someNone, none)).toBe(false);
    expect(semanticValuesEqual(someOne, intVal(1))).toBe(false);
    expect(semanticValuesEqual(someOne, { kind: "some", value: intVal(1) })).toBe(true);
  });

  it("preserves tagged variants and distinguishes absent payload vs none/nil payload", () => {
    const vNoPayload: SemanticTypedValue = { kind: "variant", tag: "Pending" };
    const vNoPayload2: SemanticTypedValue = { kind: "variant", tag: "Pending" };
    const vNonePayload: SemanticTypedValue = { kind: "variant", tag: "Pending", payload: { kind: "none" } };
    const vNilPayload: SemanticTypedValue = { kind: "variant", tag: "Pending", payload: { kind: "nil" } };
    const vOtherTag: SemanticTypedValue = { kind: "variant", tag: "Approved" };
    const vIntPayload: SemanticTypedValue = { kind: "variant", tag: "Approved", payload: intVal(100) };
    const vFloatPayload: SemanticTypedValue = { kind: "variant", tag: "Approved", payload: floatVal(100) };

    expect(semanticValuesEqual(vNoPayload, vNoPayload2)).toBe(true);
    expect(semanticValuesEqual(vNoPayload, vNonePayload)).toBe(false);
    expect(semanticValuesEqual(vNoPayload, vNilPayload)).toBe(false);
    expect(semanticValuesEqual(vNonePayload, vNilPayload)).toBe(false);
    expect(semanticValuesEqual(vNoPayload, vOtherTag)).toBe(false);
    expect(semanticValuesEqual(vIntPayload, vFloatPayload)).toBe(false);
    expect(
      semanticValuesEqual(vIntPayload, { kind: "variant", tag: "Approved", payload: intVal(100) }),
    ).toBe(true);
  });

  it("distinguishes list vs vector and preserves element order", () => {
    const listAB: SemanticTypedValue = { kind: "list", items: [strVal("a"), strVal("b")] };
    const listBA: SemanticTypedValue = { kind: "list", items: [strVal("b"), strVal("a")] };
    const vecAB: SemanticTypedValue = { kind: "vector", items: [strVal("a"), strVal("b")] };
    const vecBA: SemanticTypedValue = { kind: "vector", items: [strVal("b"), strVal("a")] };

    expect(semanticValuesEqual(listAB, vecAB)).toBe(false);
    expect(semanticValuesEqual(listAB, listBA)).toBe(false);
    expect(semanticValuesEqual(vecAB, vecBA)).toBe(false);
    expect(
      semanticValuesEqual(listAB, { kind: "list", items: [strVal("a"), strVal("b")] }),
    ).toBe(true);
    expect(
      semanticValuesEqual(vecAB, { kind: "vector", items: [strVal("a"), strVal("b")] }),
    ).toBe(true);
  });

  it("ignores record key insertion order while detecting missing/extra/changed keys", () => {
    const rec1: SemanticTypedValue = {
      kind: "record",
      entries: [
        { key: "required-approvals", value: { kind: "vector", items: [strVal("manager")] } },
        { key: "bob-can-approve", value: boolVal(true) },
        { key: "alice-can-approve", value: boolVal(false) },
      ],
    };
    const rec2: SemanticTypedValue = {
      kind: "record",
      entries: [
        { key: "alice-can-approve", value: boolVal(false) },
        { key: "required-approvals", value: { kind: "vector", items: [strVal("manager")] } },
        { key: "bob-can-approve", value: boolVal(true) },
      ],
    };
    const recChanged: SemanticTypedValue = {
      kind: "record",
      entries: [
        { key: "alice-can-approve", value: boolVal(false) },
        { key: "required-approvals", value: { kind: "vector", items: [strVal("manager")] } },
        { key: "bob-can-approve", value: boolVal(false) },
      ],
    };
    const recMissing: SemanticTypedValue = {
      kind: "record",
      entries: [
        { key: "alice-can-approve", value: boolVal(false) },
        { key: "bob-can-approve", value: boolVal(true) },
      ],
    };

    expect(semanticValuesEqual(rec1, rec2)).toBe(true);
    expect(semanticValuesEqual(rec1, recChanged)).toBe(false);
    expect(semanticValuesEqual(rec1, recMissing)).toBe(false);
  });

  it("ignores map key insertion order and distinguishes typed keys (int vs float, nested records)", () => {
    const map1: SemanticTypedValue = {
      kind: "map",
      entries: [
        { key: intVal(1), value: strVal("int-one") },
        { key: floatVal(1), value: strVal("float-one") },
        {
          key: {
            kind: "record",
            entries: [
              { key: "b", value: intVal(2) },
              { key: "a", value: intVal(1) },
            ],
          },
          value: boolVal(true),
        },
      ],
    };
    const map2: SemanticTypedValue = {
      kind: "map",
      entries: [
        {
          key: {
            kind: "record",
            entries: [
              { key: "a", value: intVal(1) },
              { key: "b", value: intVal(2) },
            ],
          },
          value: boolVal(true),
        },
        { key: floatVal(1), value: strVal("float-one") },
        { key: intVal(1), value: strVal("int-one") },
      ],
    };
    const mapSwappedValues: SemanticTypedValue = {
      kind: "map",
      entries: [
        { key: intVal(1), value: strVal("float-one") },
        { key: floatVal(1), value: strVal("int-one") },
        {
          key: {
            kind: "record",
            entries: [
              { key: "a", value: intVal(1) },
              { key: "b", value: intVal(2) },
            ],
          },
          value: boolVal(true),
        },
      ],
    };

    expect(semanticValuesEqual(map1, map2)).toBe(true);
    expect(semanticValuesEqual(map1, mapSwappedValues)).toBe(false);
  });

  it("enforces outcome equality rules (unavailable never equals unavailable; value != domain-error)", () => {
    expect(semanticOutcomesEqual(okVal(intVal(1)), okVal(intVal(1)))).toBe(true);
    expect(semanticOutcomesEqual(okVal(intVal(1)), okVal(floatVal(1)))).toBe(false);
    expect(semanticOutcomesEqual(errVal(strVal("denied")), errVal(strVal("denied")))).toBe(true);
    expect(semanticOutcomesEqual(errVal(strVal("denied")), errVal(strVal("other")))).toBe(false);
    expect(semanticOutcomesEqual(okVal(strVal("denied")), errVal(strVal("denied")))).toBe(false);

    // Identical unavailable outcomes MUST NOT be equal.
    const timeout = unavail("Timed out after 2000ms", "semantic/limit-exceeded");
    expect(semanticOutcomesEqual(timeout, timeout)).toBe(false);
    expect(
      semanticOutcomesEqual(
        unavail("Timed out after 2000ms", "semantic/limit-exceeded"),
        unavail("Timed out after 2000ms", "semantic/limit-exceeded"),
      ),
    ).toBe(false);
    expect(semanticOutcomesEqual(timeout, okVal(intVal(1)))).toBe(false);
    expect(semanticOutcomesEqual(okVal(intVal(1)), timeout)).toBe(false);
  });
});

describe("Wave 1B: compareRevisions", () => {
  it("rejects duplicate case IDs before calling runner", async () => {
    const { runner, validatePairSpy, evaluateCasesSpy } = makeFakeRunner({
      leftOutcomes: new Map(),
      rightOutcomes: new Map(),
    });

    const request: SemanticCompareRequest = {
      left: LEFT_HANDLE,
      right: RIGHT_HANDLE,
      observation: OBSERVATION,
      cases: [
        { id: "meals:10000", args: [intVal(10000)] },
        { id: "meals:10000", args: [intVal(10001)] },
      ],
    };

    await expect(compareRevisions(request, runner)).rejects.toMatchObject({
      name: "SemanticCompareError",
      code: "semantic/duplicate-case-id",
    });
    expect(validatePairSpy).not.toHaveBeenCalled();
    expect(evaluateCasesSpy).not.toHaveBeenCalled();
  });

  it("rejects empty corpus before calling runner", async () => {
    const { runner, validatePairSpy, evaluateCasesSpy } = makeFakeRunner({
      leftOutcomes: new Map(),
      rightOutcomes: new Map(),
    });

    const request: SemanticCompareRequest = {
      left: LEFT_HANDLE,
      right: RIGHT_HANDLE,
      observation: OBSERVATION,
      cases: [],
    };

    await expect(compareRevisions(request, runner)).rejects.toMatchObject({
      name: "SemanticCompareError",
      code: "semantic/empty-corpus",
    });
    expect(validatePairSpy).not.toHaveBeenCalled();
    expect(evaluateCasesSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid revision pairs in validatePair with zero case execution", async () => {
    const { runner, validatePairSpy, evaluateCasesSpy } = makeFakeRunner({
      validatePair: async () => ({
        ok: false,
        code: "semantic/unknown-export",
        message: "Export observe-alice-sample not found on right revision",
        diagnostics: [],
      }),
      leftOutcomes: new Map(),
      rightOutcomes: new Map(),
    });

    const request: SemanticCompareRequest = {
      left: LEFT_HANDLE,
      right: RIGHT_HANDLE,
      observation: OBSERVATION,
      cases: makeCases(["c1", "c2"]),
    };

    let caught: unknown;
    try {
      await compareRevisions(request, runner);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SemanticCompareError);
    expect((caught as SemanticCompareError).code).toBe("semantic/unknown-export");
    expect(validatePairSpy).toHaveBeenCalledTimes(1);
    expect(evaluateCasesSpy).not.toHaveBeenCalled();
  });

  it("counts multi-field record changes once per case and ignores record key order", async () => {
    const cases = makeCases(["meals:7500", "meals:7501", "meals:10000"]);
    const leftOutcomes = new Map<string, SemanticOutcome>([
      [
        "meals:7500",
        okVal({
          kind: "record",
          entries: [
            { key: "required-approvals", value: { kind: "vector", items: [] } },
            { key: "bob-can-approve", value: boolVal(false) },
            { key: "alice-can-approve", value: boolVal(false) },
          ],
        }),
      ],
      [
        "meals:7501",
        okVal({
          kind: "record",
          entries: [
            { key: "required-approvals", value: { kind: "vector", items: [strVal("manager")] } },
            { key: "bob-can-approve", value: boolVal(true) },
            { key: "alice-can-approve", value: boolVal(false) },
          ],
        }),
      ],
      [
        "meals:10000",
        okVal({
          kind: "record",
          entries: [
            { key: "required-approvals", value: { kind: "vector", items: [strVal("manager")] } },
            { key: "bob-can-approve", value: boolVal(true) },
            { key: "alice-can-approve", value: boolVal(false) },
          ],
        }),
      ],
    ]);

    const rightOutcomes = new Map<string, SemanticOutcome>([
      [
        "meals:7500",
        // Same fields, reversed insertion order -> MUST count as equal.
        okVal({
          kind: "record",
          entries: [
            { key: "alice-can-approve", value: boolVal(false) },
            { key: "bob-can-approve", value: boolVal(false) },
            { key: "required-approvals", value: { kind: "vector", items: [] } },
          ],
        }),
      ],
      [
        "meals:7501",
        // Two fields changed (required-approvals + bob-can-approve) -> counts ONCE.
        okVal({
          kind: "record",
          entries: [
            { key: "required-approvals", value: { kind: "vector", items: [] } },
            { key: "bob-can-approve", value: boolVal(false) },
            { key: "alice-can-approve", value: boolVal(false) },
          ],
        }),
      ],
      [
        "meals:10000",
        // Two fields changed -> counts ONCE.
        okVal({
          kind: "record",
          entries: [
            { key: "required-approvals", value: { kind: "vector", items: [] } },
            { key: "bob-can-approve", value: boolVal(false) },
            { key: "alice-can-approve", value: boolVal(false) },
          ],
        }),
      ],
    ]);

    const { runner } = makeFakeRunner({ leftOutcomes, rightOutcomes });
    const report = await compareRevisions(
      {
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: OBSERVATION,
        cases,
      },
      runner,
    );

    expect(report.version).toBe(SEMANTIC_REPORT_VERSION);
    expect(report.status).toBe("complete");
    expect(report.total).toBe(3);
    expect(report.equal).toBe(1);
    expect(report.changed).toBe(2);
    expect(report.unavailable).toBe(0);
    expect(report.equal + report.changed + report.unavailable).toBe(report.total);
    expect(report.truncated).toBe(false);
    expect(report.witnesses.map((w) => w.caseId)).toEqual(["meals:7501", "meals:10000"]);
    expect(report.comparisonDigest.startsWith(SEMANTIC_COMPARISON_DIGEST_PREFIX)).toBe(true);
    expect(report.comparisonDigest).toBe(
      computeComparisonDigest({
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: OBSERVATION,
        cases,
        scope: "supplied",
        runnerVersion: SEMANTIC_RUNNER_VERSION,
        effectiveLimits: SEMANTIC_DEFAULT_LIMITS,
      }),
    );
  });

  it("handles swapped sides symmetrically with swapped witness outcomes and distinct ordered digest", async () => {
    const cases = makeCases(["c1", "c2", "c3"]);
    const leftOutcomes = new Map<string, SemanticOutcome>([
      ["c1", okVal(intVal(1))],
      ["c2", okVal(intVal(2))],
      ["c3", okVal(intVal(3))],
    ]);
    const rightOutcomes = new Map<string, SemanticOutcome>([
      ["c1", okVal(intVal(1))],
      ["c2", okVal(intVal(20))],
      ["c3", okVal(intVal(30))],
    ]);

    const { runner } = makeFakeRunner({ leftOutcomes, rightOutcomes });

    const forward = await compareRevisions(
      { left: LEFT_HANDLE, right: RIGHT_HANDLE, observation: OBSERVATION, cases },
      runner,
    );
    const swapped = await compareRevisions(
      { left: RIGHT_HANDLE, right: LEFT_HANDLE, observation: OBSERVATION, cases },
      runner,
    );

    expect(swapped.total).toBe(forward.total);
    expect(swapped.equal).toBe(forward.equal);
    expect(swapped.changed).toBe(forward.changed);
    expect(swapped.unavailable).toBe(forward.unavailable);
    expect(swapped.status).toBe(forward.status);
    expect(swapped.witnesses.map((w) => w.caseId)).toEqual(
      forward.witnesses.map((w) => w.caseId),
    );
    for (let i = 0; i < forward.witnesses.length; i++) {
      expect(swapped.witnesses[i]!.left).toEqual(forward.witnesses[i]!.right);
      expect(swapped.witnesses[i]!.right).toEqual(forward.witnesses[i]!.left);
    }
    expect(swapped.comparisonDigest).not.toBe(forward.comparisonDigest);
  });

  it("treats fully unavailable runs (including identical timeout/error on both sides) as unavailable, NOT equal", async () => {
    const cases = makeCases(["c1", "c2", "c3"]);
    const identicalTimeout = unavail("Step limit exceeded (50000)", "semantic/limit-exceeded");
    const identicalInternal = unavail("Unexpected VM trap", "semantic/internal-error");

    const leftOutcomes = new Map<string, SemanticOutcome>([
      ["c1", identicalTimeout],
      ["c2", identicalInternal],
      // c3 intentionally omitted to exercise unrun remainder on both sides
    ]);
    const rightOutcomes = new Map<string, SemanticOutcome>([
      ["c1", { ...identicalTimeout }],
      ["c2", { ...identicalInternal }],
    ]);

    const { runner } = makeFakeRunner({ leftOutcomes, rightOutcomes });
    const report = await compareRevisions(
      { left: LEFT_HANDLE, right: RIGHT_HANDLE, observation: OBSERVATION, cases },
      runner,
    );

    expect(report.status).toBe("inconclusive");
    expect(report.total).toBe(3);
    expect(report.equal).toBe(0);
    expect(report.changed).toBe(0);
    expect(report.unavailable).toBe(3);
    expect(report.equal + report.changed + report.unavailable).toBe(report.total);
    expect(report.witnesses).toEqual([]);
    expect(report.truncated).toBe(false);
    expect(report.coverageNote).toContain("Inconclusive");
  });

  it("handles mixed runs: unavailable wins, unrun remainder counts as unavailable, known differences preserved in case order", async () => {
    const cases = makeCases([
      "c-equal",
      "c-changed-1",
      "c-both-timeout",
      "c-left-unavail",
      "c-right-unavail",
      "c-changed-2",
      "c-unrun-right",
      "c-domain-error-same",
      "c-domain-error-diff",
    ]);

    const timeout = unavail("Timed out", "semantic/limit-exceeded");
    const leftOutcomes = new Map<string, SemanticOutcome>([
      ["c-equal", okVal(intVal(1))],
      ["c-changed-1", okVal(intVal(10))],
      ["c-both-timeout", timeout],
      ["c-left-unavail", timeout],
      ["c-right-unavail", okVal(intVal(5))],
      ["c-changed-2", okVal(strVal("old"))],
      ["c-unrun-right", okVal(intVal(99))],
      ["c-domain-error-same", errVal(strVal("err-a"))],
      ["c-domain-error-diff", errVal(strVal("err-a"))],
    ]);
    const rightOutcomes = new Map<string, SemanticOutcome>([
      ["c-equal", okVal(intVal(1))],
      ["c-changed-1", okVal(intVal(20))],
      ["c-both-timeout", { ...timeout }],
      ["c-left-unavail", okVal(intVal(5))],
      ["c-right-unavail", timeout],
      ["c-changed-2", okVal(strVal("new"))],
      // c-unrun-right omitted on right -> unrun remainder -> unavailable
      ["c-domain-error-same", errVal(strVal("err-a"))],
      ["c-domain-error-diff", errVal(strVal("err-b"))],
    ]);

    // Reverse runner output order to verify witnesses still preserve input case order.
    const { runner } = makeFakeRunner({
      leftOutcomes,
      rightOutcomes,
      reverseResultOrder: true,
    });

    const report = await compareRevisions(
      { left: LEFT_HANDLE, right: RIGHT_HANDLE, observation: OBSERVATION, cases },
      runner,
    );

    expect(report.status).toBe("inconclusive");
    expect(report.total).toBe(9);
    expect(report.equal).toBe(2); // c-equal, c-domain-error-same
    expect(report.changed).toBe(3); // c-changed-1, c-changed-2, c-domain-error-diff
    expect(report.unavailable).toBe(4); // c-both-timeout, c-left-unavail, c-right-unavail, c-unrun-right
    expect(report.equal + report.changed + report.unavailable).toBe(report.total);
    expect(report.witnesses.map((w) => w.caseId)).toEqual([
      "c-changed-1",
      "c-changed-2",
      "c-domain-error-diff",
    ]);
    expect(report.truncated).toBe(false);
  });

  it("caps witnesses at maxWitnesses with truncated: true and NEVER lowers changed count", async () => {
    const cases = makeCases(["c1", "c2", "c3", "c4", "c5", "c6"]);
    const leftOutcomes = new Map<string, SemanticOutcome>([
      ["c1", okVal(intVal(1))],
      ["c2", okVal(intVal(2))],
      ["c3", okVal(intVal(3))],
      ["c4", okVal(intVal(4))],
      ["c5", okVal(intVal(5))],
      ["c6", okVal(intVal(6))],
    ]);
    const rightOutcomes = new Map<string, SemanticOutcome>([
      ["c1", okVal(intVal(10))],
      ["c2", okVal(intVal(2))], // equal
      ["c3", okVal(intVal(30))],
      ["c4", okVal(intVal(40))],
      ["c5", okVal(intVal(50))],
      ["c6", okVal(intVal(60))],
    ]);

    const { runner } = makeFakeRunner({ leftOutcomes, rightOutcomes });

    const full = await compareRevisions(
      {
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: OBSERVATION,
        cases,
        limits: { maxWitnesses: 5 },
      },
      runner,
    );

    const capped = await compareRevisions(
      {
        left: LEFT_HANDLE,
        right: RIGHT_HANDLE,
        observation: OBSERVATION,
        cases,
        limits: { maxWitnesses: 2 },
      },
      runner,
    );

    expect(full.changed).toBe(5);
    expect(full.equal).toBe(1);
    expect(full.witnesses.map((w) => w.caseId)).toEqual(["c1", "c3", "c4", "c5", "c6"]);
    expect(full.truncated).toBe(false);

    // Lowering maxWitnesses trims witnesses and sets truncated: true,
    // but MUST NEVER lower changed.
    expect(capped.changed).toBe(5);
    expect(capped.equal).toBe(1);
    expect(capped.unavailable).toBe(0);
    expect(capped.witnesses.map((w) => w.caseId)).toEqual(["c1", "c3"]);
    expect(capped.truncated).toBe(true);
    expect(capped.effectiveLimits.maxWitnesses).toBe(2);
    expect(capped.comparisonDigest).not.toBe(full.comparisonDigest);
  });

  it("reports complete zero-change runs with explicit supplied-corpus coverageNote", async () => {
    const cases = makeCases(["c1", "c2"]);
    const outcomes = new Map<string, SemanticOutcome>([
      ["c1", okVal(intVal(1))],
      ["c2", okVal(intVal(2))],
    ]);
    const { runner } = makeFakeRunner({
      leftOutcomes: outcomes,
      rightOutcomes: outcomes,
      rightDigest: LEFT_HANDLE.graphDigest,
    });

    const report = await compareRevisions(
      {
        left: LEFT_HANDLE,
        right: { ...LEFT_HANDLE, id: "rev:same-copy" },
        observation: OBSERVATION,
        cases,
      },
      runner,
    );

    expect(report.status).toBe("complete");
    expect(report.total).toBe(2);
    expect(report.equal).toBe(2);
    expect(report.changed).toBe(0);
    expect(report.unavailable).toBe(0);
    expect(report.witnesses).toEqual([]);
    expect(report.truncated).toBe(false);
    expect(report.coverageNote).toContain("2 supplied case(s)");
    expect(report.coverageNote).toContain("not a proof of global equivalence");
  });
});
