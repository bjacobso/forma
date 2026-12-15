import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sha256 } from "@forma-language/core/prelude-sdk";
import type { ToolchainDigest } from "@forma-language/core/store-policies";
import type { EvidenceSummary } from "@forma-language/core/store-queries";
import { SemanticHost as TsLanguageHost } from "../src/ts-host.js";
import {
  computeGraphDigest,
  computeProfileDigest,
  type CapturedGraph,
  type CapturedModule,
  type SemanticRevisionHandle,
} from "@forma-language/semantic";
import {
  SemanticInspectError,
  inspectCapturedGraph,
} from "../src/semantic/index.js";
import {
  loadExpenseBasePolicySource,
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

describe("inspectCapturedGraph (Card 2C)", () => {
  it("inspects expense policy.lisp + observe.lisp with callers, spans, types, and unavailable evidence", async () => {
    const { graph, handle } = buildExpenseCapturedGraph("base");

    const report = await inspectCapturedGraph(graph, handle);

    expect(report.version).toBe(1);
    expect(report.revision).toEqual(handle);
    expect(report.entryModuleId).toBe("observe.lisp");
    expect(report.moduleIds).toEqual(["observe.lisp", "policy.lisp"]);
    expect(report.truncated).toBe(false);
    expect(report.ambiguousMatches).toBeUndefined();
    expect(report.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const reqApprovals = report.definitions.find(
      (d) => d.qualifiedName === "policy.lisp#required-approvals",
    );
    expect(reqApprovals).toBeDefined();
    expect(reqApprovals!.moduleId).toBe("policy.lisp");
    expect(reqApprovals!.name).toBe("required-approvals");
    expect(reqApprovals!.kind).toBe("define");
    expect(reqApprovals!.exported).toBe(true);
    expect(reqApprovals!.typeSignature).toBeDefined();
    expect(reqApprovals!.typeSignature).toContain("->");
    expect(reqApprovals!.directDependents).toContain("policy.lisp#approvable?");
    expect(reqApprovals!.directDependents).toContain("observe.lisp#observe-expense");
    expect(reqApprovals!.capabilities).toEqual([]);
    expect(reqApprovals!.errors).toEqual([]);
    expect(reqApprovals!.span).toMatchObject({
      sourceId: "policy.lisp",
      startLine: 9,
      startColumn: 1,
    });
    expect(reqApprovals!.span!.endLine).toBeGreaterThanOrEqual(14);
    expect(reqApprovals!.evidence.status).toBe("unavailable");
    if (reqApprovals!.evidence.status === "unavailable") {
      expect(reqApprovals!.evidence.reason.length).toBeGreaterThan(0);
    }

    const approvable = report.definitions.find(
      (d) => d.qualifiedName === "policy.lisp#approvable?",
    );
    expect(approvable).toBeDefined();
    expect(approvable!.exported).toBe(true);
    expect(approvable!.typeSignature).toBeDefined();
    expect(approvable!.typeSignature).toContain("Bool");
    expect(approvable!.directDependencies).toContain("policy.lisp#required-approvals");
    expect(approvable!.directDependents).toContain("observe.lisp#observe-expense");
    expect(approvable!.span).toMatchObject({
      sourceId: "policy.lisp",
      startLine: 19,
      startColumn: 1,
    });
  });

  it("distinguishes available cached evidence from missing (unavailable) evidence", async () => {
    const { graph, handle } = buildExpenseCapturedGraph("base");
    const initial = await inspectCapturedGraph(graph, handle, {
      symbol: "policy.lisp#required-approvals",
    });
    expect(initial.definitions).toHaveLength(1);
    const targetHash = initial.definitions[0]!.defHash;

    const evidenceMap = new Map<string, EvidenceSummary>([
      [
        targetHash,
        {
          defHash: targetHash,
          kinds: ["typecheck"],
          records: [
            {
              formatVersion: "forma-evidence/v1",
              key: {
                defHash: targetHash,
                kind: "typecheck",
                toolchainDigest: TEST_TOOLCHAIN,
                inputDigest: "input:v1:00",
              },
              trust: {
                producer: "forma-typechecker",
                version: "0.3.0",
                profile: "forma-core/1",
                deterministic: true,
              },
              payload: {
                ok: true,
                requirements: [],
                errors: [],
                diagnostics: [],
              },
            },
          ],
        },
      ],
    ]);

    const report = await inspectCapturedGraph(graph, handle, {
      evidence: evidenceMap,
    });
    const req = report.definitions.find(
      (d) => d.qualifiedName === "policy.lisp#required-approvals",
    );
    const app = report.definitions.find(
      (d) => d.qualifiedName === "policy.lisp#approvable?",
    );
    expect(req?.evidence).toEqual({
      status: "available",
      kinds: ["typecheck"],
      count: 1,
    });
    expect(app?.evidence.status).toBe("unavailable");
  });

  it("resolves callers and dependencies across renamed namespace imports", async () => {
    const policySource = loadExpenseBasePolicySource();
    const callerSource = [
      '(import "./policy.lisp" :as p)',
      "(: meal-expense (-> Int p/Expense))",
      "(define meal-expense [amount]",
      '  {:employee "alice" :amount amount :category "meals" :date 20768 :vendor None :asset-tag None})',
      "(: meal-needs-manager? (-> Int Bool))",
      "(define meal-needs-manager? [amount]",
      '  (p/approvable? (meal-expense amount) "bob" "manager"))',
      "(define internal-helper [x] (+ x 1))",
      "(export meal-needs-manager?)",
    ].join("\n");

    const graph = buildCapturedGraph("caller.lisp", [
      { moduleId: "policy.lisp", source: policySource },
      { moduleId: "caller.lisp", source: callerSource },
    ]);
    const handle = makeHandle("rev:renamed-import", graph);

    const report = await inspectCapturedGraph(graph, handle);
    expect(report.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const approvable = report.definitions.find(
      (d) => d.qualifiedName === "policy.lisp#approvable?",
    );
    const caller = report.definitions.find(
      (d) => d.qualifiedName === "caller.lisp#meal-needs-manager?",
    );
    const helper = report.definitions.find(
      (d) => d.qualifiedName === "caller.lisp#internal-helper",
    );

    expect(approvable?.directDependents).toContain("caller.lisp#meal-needs-manager?");
    expect(caller?.directDependencies).toContain("policy.lisp#approvable?");
    expect(caller?.exported).toBe(true);
    expect(helper?.exported).toBe(false);

    const exportedOnly = await inspectCapturedGraph(graph, handle, {
      moduleId: "caller.lisp",
      exportedOnly: true,
    });
    expect(exportedOnly.definitions.map((d) => d.qualifiedName)).toEqual([
      "caller.lisp#meal-needs-manager?",
    ]);
  });

  it("reports ambiguousMatches for duplicate symbol names across modules and supports qualified lookup", async () => {
    const alphaSource = [
      "(: threshold (-> Int))",
      "(define threshold [] 7500)",
      "(export threshold)",
    ].join("\n");
    const betaSource = [
      "(: threshold (-> Int))",
      "(define threshold [] 10000)",
      "(export threshold)",
    ].join("\n");
    const entrySource = [
      '(import "./alpha.lisp" :as a)',
      '(import "./beta.lisp" :as b)',
      "(: delta (-> Int))",
      "(define delta [] (- (b/threshold) (a/threshold)))",
      "(export delta)",
    ].join("\n");

    const graph = buildCapturedGraph("entry.lisp", [
      { moduleId: "alpha.lisp", source: alphaSource },
      { moduleId: "beta.lisp", source: betaSource },
      { moduleId: "entry.lisp", source: entrySource },
    ]);
    const handle = makeHandle("rev:ambiguous", graph);

    const ambiguous = await inspectCapturedGraph(graph, handle, {
      symbol: "threshold",
    });
    expect(ambiguous.ambiguousMatches).toEqual([
      "alpha.lisp#threshold",
      "beta.lisp#threshold",
    ]);
    expect(ambiguous.definitions.map((d) => d.qualifiedName)).toEqual([
      "alpha.lisp#threshold",
      "beta.lisp#threshold",
    ]);

    const qualifiedA = await inspectCapturedGraph(graph, handle, {
      symbol: "alpha.lisp#threshold",
    });
    expect(qualifiedA.ambiguousMatches).toBeUndefined();
    expect(qualifiedA.definitions.map((d) => d.qualifiedName)).toEqual([
      "alpha.lisp#threshold",
    ]);
    expect(qualifiedA.definitions[0]!.directDependents).toContain("entry.lisp#delta");

    const qualifiedB = await inspectCapturedGraph(graph, handle, {
      symbol: "threshold",
      moduleId: "beta.lisp",
    });
    expect(qualifiedB.ambiguousMatches).toBeUndefined();
    expect(qualifiedB.definitions.map((d) => d.qualifiedName)).toEqual([
      "beta.lisp#threshold",
    ]);
    expect(qualifiedB.definitions[0]!.directDependents).toContain("entry.lisp#delta");
  });

  it("preserves both modules when duplicate definitions have identical canonical bodies", async () => {
    const identicalSource = [
      "(: limit (-> Int))",
      "(define limit [] 5000)",
      "(export limit)",
    ].join("\n");

    const graph = buildCapturedGraph("mod-a.lisp", [
      { moduleId: "mod-a.lisp", source: identicalSource },
      { moduleId: "mod-b.lisp", source: identicalSource },
    ]);
    const handle = makeHandle("rev:identical-dup", graph);

    const ambiguous = await inspectCapturedGraph(graph, handle, {
      symbol: "limit",
    });
    expect(ambiguous.ambiguousMatches).toEqual([
      "mod-a.lisp#limit",
      "mod-b.lisp#limit",
    ]);
    expect(ambiguous.definitions).toHaveLength(2);
    expect(ambiguous.definitions[0]!.span?.sourceId).toBe("mod-a.lisp");
    expect(ambiguous.definitions[1]!.span?.sourceId).toBe("mod-b.lisp");
  });

  it("enforces maxDefinitions and small maxBytes budgets with truncated: true", async () => {
    const { graph, handle } = buildExpenseCapturedGraph("base");

    const byCount = await inspectCapturedGraph(graph, handle, {
      maxDefinitions: 2,
    });
    expect(byCount.definitions).toHaveLength(2);
    expect(byCount.totalDefinitions).toBeGreaterThan(2);
    expect(byCount.truncated).toBe(true);

    const maxBytes = 1200;
    const byBytes = await inspectCapturedGraph(graph, handle, {
      maxBytes,
    });
    const serializedBytes = Buffer.byteLength(JSON.stringify(byBytes), "utf8");
    expect(serializedBytes).toBeLessThanOrEqual(maxBytes);
    expect(byBytes.truncated).toBe(true);
    expect(byBytes.definitions.length).toBeLessThan(byBytes.totalDefinitions);
  });

  it("closes its ephemeral host session in finally and rejects mismatched handles", async () => {
    const { graph, handle } = buildExpenseCapturedGraph("base");
    const host = new TsLanguageHost();
    const openSpy = vi.spyOn(host, "openSession");
    const closeSpy = vi.spyOn(host, "closeSession");

    await inspectCapturedGraph(graph, handle, { host });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const staleHandle: SemanticRevisionHandle = {
      ...handle,
      graphDigest: "graph:v1:0000000000000000000000000000000000000000000000000000000000000000",
    };
    await expect(
      inspectCapturedGraph(graph, staleHandle, { host }),
    ).rejects.toMatchObject({
      name: "SemanticInspectError",
      code: "semantic/stale-revision",
    });
    // Rejected before opening a session
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    await expect(
      inspectCapturedGraph(graph, handle, { maxBytes: 0 }),
    ).rejects.toBeInstanceOf(SemanticInspectError);
  });

  it("keeps inspect.ts 100% browser-safe with zero node:* imports", () => {
    const inspectPath = resolve(import.meta.dirname, "../src/semantic/inspect.ts");
    const source = readFileSync(inspectPath, "utf8");
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/import\s+["']node:/);
    expect(source).not.toMatch(/require\s*\(\s*["']node:/);
  });
});
