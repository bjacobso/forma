import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { SemanticJsonAbi as JsonAbi } from "../src/json-abi.js";
import { createSemanticRepl as createRepl } from "../src/repl.js";
import type { SemanticCompareReport, SemanticRevisionHandle } from "@forma-language/semantic";
import type {
  SemanticCompareOpResult,
  SemanticDistinguishOpResult,
  SemanticInspectResult,
  SemanticProposeOpResult,
} from "../src/types.js";
import {
  EXPENSE_CATEGORIES,
  buildExpenseCandidateASource,
  buildExpenseCandidateBSource,
  createExpenseCases,
  createExpenseCasesWithout,
  loadExpenseBasePolicySource,
  loadExpenseWrapperSource,
} from "./semantic-fixtures/expense-oracle.js";

function expenseModulesJson() {
  return JSON.stringify({
    entryModuleId: "observe.lisp",
    modules: [
      { sourceId: "policy.lisp", source: loadExpenseBasePolicySource() },
      { sourceId: "observe.lisp", source: loadExpenseWrapperSource() },
    ],
  });
}

function expenseCasesJson() {
  return JSON.stringify(
    createExpenseCases().map((c) => ({ id: c.id, args: c.args })),
  );
}

describe("REPL semantic commands (:pin, :inspect, :try, :compare, :distinguish, :propose, :discard)", () => {
  test(":help and :doc discoverability for all 7 semantic commands", async () => {
    const repl = createRepl(new JsonAbi());
    const help = await repl.call({ input: ":help" });
    expect(help.result.ok).toBe(true);
    for (const cmd of [
      ":pin",
      ":inspect",
      ":try",
      ":compare",
      ":distinguish",
      ":propose",
      ":discard",
      "--json",
    ]) {
      expect(help.text).toContain(cmd);
    }

    for (const cmd of [
      ":pin",
      ":inspect",
      ":try",
      ":compare",
      ":distinguish",
      ":propose",
      ":discard",
    ]) {
      const doc = await repl.call({ input: `:doc ${cmd}` });
      expect(doc.result.ok, `:doc ${cmd}`).toBe(true);
      expect(doc.text).toContain(cmd);
      expect(doc.text).toContain("--json");
    }
  });

  test("full expense-rules workflow: :pin -> :inspect -> :try (A & B multiline) -> :compare (3 / 2 / 1 / 0) -> :discard", async () => {
    const run = vi.fn(async () => ({ exit: "success", value: "SHOULD_NOT_RUN", logs: [] }));
    const runProgram = vi.fn(async () => ({ exit: "success", value: "SHOULD_NOT_RUN", logs: [] }));
    const abi = new JsonAbi();
    const repl = createRepl(abi, { run, runProgram });

    // 1. Pin base expense graph with explicit alias `base`.
    const pinned = await repl.call({
      input: `:pin --as base ${expenseModulesJson()}`,
    });
    expect(pinned.result.ok).toBe(true);
    expect(pinned.result.kind).toBe("semantic-pin");
    expect(pinned.result.alias).toBe("base");
    expect(pinned.result.moduleIds).toEqual(["observe.lisp", "policy.lisp"]);
    expect(pinned.text).toContain("Pinned base");

    // 2. Inspect `required-approvals` on `base` (including --json parity).
    const inspected = await repl.call({ input: ":inspect --json base required-approvals" });
    expect(inspected.result.ok).toBe(true);
    expect(inspected.result.kind).toBe("semantic-inspect");
    const inspectPayload = JSON.parse(inspected.text) as SemanticInspectResult;
    expect(inspectPayload.ok).toBe(true);
    if (inspectPayload.ok) {
      expect(inspectPayload.definitions.some((d) => d.name === "required-approvals")).toBe(true);
      const reqDef = inspectPayload.definitions.find((d) => d.name === "required-approvals")!;
      expect(reqDef.moduleId).toBe("policy.lisp");
      expect(reqDef.directDependents.some((dep) => dep.includes("approvable?"))).toBe(true);
      expect(reqDef.span?.sourceId).toBe("policy.lisp");
    }
    expect(inspected.result.payload).toEqual(inspectPayload);

    // 3. Create Candidate A (> 10000) and Candidate B (>= 10000) using multiline :try input.
    const candASource = buildExpenseCandidateASource();
    const candBSource = buildExpenseCandidateBSource();

    const tryA = await repl.call({
      input: `:try --as cand-a base policy.lisp\n${candASource}`,
    });
    expect(tryA.result.ok).toBe(true);
    expect(tryA.result.kind).toBe("semantic-try");
    expect(tryA.result.alias).toBe("cand-a");
    expect(tryA.result.modifiedModuleIds).toEqual(["policy.lisp"]);
    expect(tryA.text).toContain("Created candidate cand-a from base");

    const tryB = await repl.call({
      input: `:try --as cand-b base policy.lisp\n${candBSource}`,
    });
    expect(tryB.result.ok).toBe(true);
    expect(tryB.result.kind).toBe("semantic-try");
    expect(tryB.result.alias).toBe("cand-b");
    expect(tryB.result.modifiedModuleIds).toEqual(["policy.lisp"]);

    // 4. Compare all 4 pairs over the 32-case corpus with exact 3 / 2 / 1 / 0 counts.
    const casesJson = expenseCasesJson();

    const cmpBaseA = await repl.call({
      input: `:compare --json base cand-a observe.lisp#observe-alice-sample ${casesJson}`,
    });
    expect(cmpBaseA.result.ok).toBe(true);
    const payloadBaseA = JSON.parse(cmpBaseA.text) as SemanticCompareOpResult;
    expect(payloadBaseA.ok).toBe(true);
    if (payloadBaseA.ok) {
      expect(payloadBaseA.report.status).toBe("complete");
      expect(payloadBaseA.report.total).toBe(32);
      expect(payloadBaseA.report.changed).toBe(3);
      expect(payloadBaseA.report.equal).toBe(29);
      expect(payloadBaseA.report.unavailable).toBe(0);
      expect(payloadBaseA.report.witnesses.map((w) => w.caseId)).toEqual([
        "meals:7501",
        "meals:9999",
        "meals:10000",
      ]);
    }
    expect(cmpBaseA.result.report).toEqual(payloadBaseA.ok ? payloadBaseA.report : undefined);

    const cmpBaseB = await repl.call({
      input: `:compare base cand-b observe.lisp#observe-alice-sample ${casesJson}`,
    });
    expect(cmpBaseB.result.ok).toBe(true);
    const reportBaseB = cmpBaseB.result.report as SemanticCompareReport;
    expect(reportBaseB.status).toBe("complete");
    expect(reportBaseB.total).toBe(32);
    expect(reportBaseB.changed).toBe(2);
    expect(reportBaseB.equal).toBe(30);
    expect(reportBaseB.unavailable).toBe(0);
    expect(reportBaseB.witnesses.map((w) => w.caseId)).toEqual(["meals:7501", "meals:9999"]);
    expect(cmpBaseB.text).toContain("Compare base -> cand-b on observe.lisp#observe-alice-sample");
    expect(cmpBaseB.text).toContain("changed: 2");

    const cmpAB = await repl.call({
      input: `:compare --json cand-a cand-b observe.lisp#observe-alice-sample ${casesJson}`,
    });
    expect(cmpAB.result.ok).toBe(true);
    const payloadAB = JSON.parse(cmpAB.text) as SemanticCompareOpResult;
    expect(payloadAB.ok).toBe(true);
    if (payloadAB.ok) {
      expect(payloadAB.report.status).toBe("complete");
      expect(payloadAB.report.total).toBe(32);
      expect(payloadAB.report.changed).toBe(1);
      expect(payloadAB.report.equal).toBe(31);
      expect(payloadAB.report.unavailable).toBe(0);
      expect(payloadAB.report.witnesses.map((w) => w.caseId)).toEqual(["meals:10000"]);
    }

    const cmpBaseBase = await repl.call({
      input: `:compare --json base base observe.lisp#observe-alice-sample ${casesJson}`,
    });
    expect(cmpBaseBase.result.ok).toBe(true);
    const payloadBaseBase = JSON.parse(cmpBaseBase.text) as SemanticCompareOpResult;
    expect(payloadBaseBase.ok).toBe(true);
    if (payloadBaseBase.ok) {
      expect(payloadBaseBase.report.status).toBe("complete");
      expect(payloadBaseBase.report.total).toBe(32);
      expect(payloadBaseBase.report.changed).toBe(0);
      expect(payloadBaseBase.report.equal).toBe(32);
      expect(payloadBaseBase.report.unavailable).toBe(0);
    }

    // Never invokes any Effect runner during semantic comparison.
    expect(run).toHaveBeenCalledTimes(0);
    expect(runProgram).toHaveBeenCalledTimes(0);

    // 5. Discard `cand-a` and verify it can no longer be used while `base` & `cand-b` remain valid.
    const discarded = await repl.call({ input: ":discard cand-a" });
    expect(discarded.result.ok).toBe(true);
    expect(discarded.result.discarded).toBe(true);
    expect(discarded.text).toContain("Discarded cand-a");

    const inspectDiscarded = await repl.call({ input: ":inspect cand-a" });
    expect(inspectDiscarded.result.ok).toBe(false);
    expect(inspectDiscarded.result.code).toBe("semantic/unknown-revision");

    const inspectBaseStillOk = await repl.call({ input: ":inspect base approvable?" });
    expect(inspectBaseStillOk.result.ok).toBe(true);
  }, 60_000);

  test("auto-assigned aliases (r1, r2), inline multiline :pin/:try, and continued normal evaluation", async () => {
    const repl = createRepl(new JsonAbi(), {
      runUnavailable: "Hosted server cannot run Effect :run.",
    });

    // Normal pure evaluation works first.
    const eval1 = await repl.call({ input: "(define greeting \"hello\")" });
    expect(eval1.result.ok).toBe(true);

    // Inline multiline :pin assigns r1 automatically.
    const pinned = await repl.call({
      input: `:pin math.lisp
(export bump)
(: bump (-> Int Int))
(define bump [x] (+ x 1))`,
    });
    expect(pinned.result.ok).toBe(true);
    expect(pinned.result.alias).toBe("r1");

    // Multiline :try assigns r2 automatically.
    const tried = await repl.call({
      input: `:try r1 math.lisp
(export bump)
(: bump (-> Int Int))
(define bump [x] (+ x 2))`,
    });
    expect(tried.result.ok).toBe(true);
    expect(tried.result.alias).toBe("r2");

    // Compare r1 and r2 with --json (pure JSON, no hosted banner prepended).
    const compared = await repl.call({
      input: `:compare --json r1 r2 math.lisp#bump [{"id":"c1","args":[{"kind":"int","value":5}]}]`,
    });
    expect(compared.result.ok).toBe(true);
    const parsed = JSON.parse(compared.text) as SemanticCompareOpResult;
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.report.changed).toBe(1);
      expect(parsed.report.witnesses[0]?.left).toEqual({
        kind: "value",
        value: { kind: "int", value: 6 },
      });
      expect(parsed.report.witnesses[0]?.right).toEqual({
        kind: "value",
        value: { kind: "int", value: 7 },
      });
    }

    // Normal REPL evaluation continues unaffected and retains earlier bindings.
    const eval2 = await repl.call({ input: "(str greeting \" world\")" });
    expect(eval2.result.ok).toBe(true);
    expect(eval2.result.printed).toBe('"hello world"');
  });

  test("failed :try edits (syntax, type, stale digest) leave base and normal REPL evaluation intact", async () => {
    const repl = createRepl(new JsonAbi());
    await repl.call({ input: "(define live-val 99)" });

    const pinned = await repl.call({
      input: `:pin --as base calc.lisp
(export inc)
(: inc (-> Int Int))
(define inc [x] (+ x 1))`,
    });
    expect(pinned.result.ok).toBe(true);

    // 1. Syntax error in :try
    const badSyntax = await repl.call({
      input: `:try --as bad-syn base calc.lisp
(export inc)
(define inc [x] (+ x 1`,
    });
    expect(badSyntax.result.ok).toBe(false);
    expect(badSyntax.result.diagnostics.length).toBeGreaterThan(0);

    // 2. Type error in :try
    const badType = await repl.call({
      input: `:try --as bad-type base calc.lisp
(export inc)
(: inc (-> Int Int))
(define inc [x] "not-an-int")`,
    });
    expect(badType.result.ok).toBe(false);
    expect(badType.result.diagnostics.length).toBeGreaterThan(0);

    // 3. Stale digest in :try
    const stale = await repl.call({
      input: `:try --as bad-stale --expect-digest sha256:0000 base calc.lisp
(export inc)
(: inc (-> Int Int))
(define inc [x] (+ x 2))`,
    });
    expect(stale.result.ok).toBe(false);
    expect(stale.result.code).toBe("semantic/stale-revision");

    // Failed aliases were NOT registered; reusing `bad-type` as an alias for a valid edit succeeds.
    const validAfterFailures = await repl.call({
      input: `:try --as bad-type base calc.lisp
(export inc)
(: inc (-> Int Int))
(define inc [x] (+ x 10))`,
    });
    expect(validAfterFailures.result.ok).toBe(true);
    expect(validAfterFailures.result.alias).toBe("bad-type");

    // Base is untouched and still compares accurately against the new candidate.
    const cmp = await repl.call({
      input: `:compare base bad-type calc.lisp#inc [{"id":"x1","args":[{"kind":"int","value":1}]}]`,
    });
    expect(cmp.result.ok).toBe(true);
    const report = cmp.result.report as SemanticCompareReport;
    expect(report.changed).toBe(1);
    expect(report.witnesses[0]?.left).toEqual({ kind: "value", value: { kind: "int", value: 2 } });
    expect(report.witnesses[0]?.right).toEqual({ kind: "value", value: { kind: "int", value: 11 } });

    // Live REPL evaluation is completely intact.
    const liveEval = await repl.call({ input: "(+ live-val 1)" });
    expect(liveEval.result.ok).toBe(true);
    expect(liveEval.result.printed).toBe("100");
  });

  test("two simultaneous REPL sessions (both 'default') are strictly isolated", async () => {
    const replA = createRepl(new JsonAbi());
    const replB = createRepl(new JsonAbi());

    const pinA = await replA.call({
      input: `:pin --as base mod.lisp
(export f)
(: f (-> Int Int))
(define f [x] (+ x 1))`,
    });
    expect(pinA.result.ok).toBe(true);
    const handleA = pinA.result.revision as SemanticRevisionHandle;

    // Session B ("default" on replB) cannot see `base` alias from replA.
    const inspectAliasInB = await replB.call({ input: ":inspect base" });
    expect(inspectAliasInB.result.ok).toBe(false);
    expect(inspectAliasInB.result.code).toBe("semantic/unknown-revision");

    // Session B also cannot hijack replA's raw SemanticRevisionHandle via JSON!
    const inspectRawInB = await replB.call({
      input: `:inspect ${JSON.stringify({ revision: handleA })}`,
    });
    expect(inspectRawInB.result.ok).toBe(false);
    expect(inspectRawInB.result.code).toBe("semantic/unknown-revision");

    // Session B can independently pin its own `base` alias without collision.
    const pinB = await replB.call({
      input: `:pin --as base mod.lisp
(export f)
(: f (-> Int Int))
(define f [x] (* x 10))`,
    });
    expect(pinB.result.ok).toBe(true);
    const handleB = pinB.result.revision as SemanticRevisionHandle;
    expect(handleB.graphDigest).not.toBe(handleA.graphDigest);

    // Resetting replA does not affect replB.
    await replA.call({ input: ":reset" });
    const inspectBAfterResetA = await replB.call({ input: ":inspect base f" });
    expect(inspectBAfterResetA.result.ok).toBe(true);
  });

  test(":reset invalidates prior aliases and raw server handles, and normal evaluation continues", async () => {
    const repl = createRepl(new JsonAbi());
    await repl.call({ input: "(define before-reset 7)" });

    const pin = await repl.call({
      input: `:pin --as base mod.lisp
(export f)
(: f (-> Int Int))
(define f [x] (+ x 1))`,
    });
    expect(pin.result.ok).toBe(true);
    const savedHandle = pin.result.revision as SemanticRevisionHandle;

    const reset = await repl.call({ input: ":reset" });
    expect(reset.result.ok).toBe(true);

    // Alias is gone.
    const inspectAlias = await repl.call({ input: ":inspect base" });
    expect(inspectAlias.result.ok).toBe(false);
    expect(inspectAlias.result.code).toBe("semantic/unknown-revision");

    // Saved raw server handle is also invalidated on the host.
    const inspectRaw = await repl.call({
      input: `:inspect ${JSON.stringify({ revision: savedHandle })}`,
    });
    expect(inspectRaw.result.ok).toBe(false);
    expect(inspectRaw.result.code).toBe("semantic/unknown-revision");

    // Prior pure binding is cleared, and normal evaluation continues cleanly.
    const oldBinding = await repl.call({ input: "before-reset" });
    expect(oldBinding.result.ok).toBe(false);

    const freshEval = await repl.call({ input: "(+ 20 22)" });
    expect(freshEval.result.ok).toBe(true);
    expect(freshEval.result.printed).toBe("42");
  });

  test(":distinguish --json discovers withheld meals:10000 without 10000 in seedCases", async () => {
    const run = vi.fn(async () => ({ exit: "success", value: "SHOULD_NOT_RUN", logs: [] }));
    const runProgram = vi.fn(async () => ({ exit: "success", value: "SHOULD_NOT_RUN", logs: [] }));
    const repl = createRepl(new JsonAbi(), { run, runProgram });

    const pinned = await repl.call({ input: `:pin --as base ${expenseModulesJson()}` });
    expect(pinned.result.ok).toBe(true);

    const tryA = await repl.call({
      input: `:try --as cand-a base policy.lisp\n${buildExpenseCandidateASource()}`,
    });
    expect(tryA.result.ok).toBe(true);

    const tryB = await repl.call({
      input: `:try --as cand-b base policy.lisp\n${buildExpenseCandidateBSource()}`,
    });
    expect(tryB.result.ok).toBe(true);

    const withheldCases = createExpenseCasesWithout(10000).map((c) => ({
      id: c.id,
      args: c.args,
    }));
    expect(withheldCases.some((c) => c.id === "meals:10000")).toBe(false);

    // Fixed-corpus :compare without 10000 sees 0 changes.
    const cmpWithheld = await repl.call({
      input: `:compare --json cand-a cand-b observe.lisp#observe-alice-sample ${JSON.stringify(withheldCases)}`,
    });
    expect(cmpWithheld.result.ok).toBe(true);
    const cmpPayload = JSON.parse(cmpWithheld.text) as SemanticCompareOpResult;
    expect(cmpPayload.ok).toBe(true);
    if (cmpPayload.ok) {
      expect(cmpPayload.report.changed).toBe(0);
    }

    // :distinguish --json extracts 10000 from AST boundaries and discovers meals:10000.
    const distinguishSpec = {
      left: "cand-a",
      right: "cand-b",
      observation: "observe.lisp#observe-alice-sample",
      argDomains: [
        { kind: "int", min: 0 },
        {
          kind: "finite",
          values: EXPENSE_CATEGORIES.map((category) => ({
            kind: "string",
            value: category,
          })),
        },
      ],
      seedCases: withheldCases,
    };

    const distJson = await repl.call({
      input: `:distinguish --json ${JSON.stringify(distinguishSpec)}`,
    });
    expect(distJson.result.ok).toBe(true);
    expect(distJson.result.kind).toBe("semantic-distinguish");
    // Unpaginated raw JSON output
    expect(distJson.result.page).toBeUndefined();
    const distPayload = JSON.parse(distJson.text) as SemanticDistinguishOpResult;
    expect(distPayload.ok).toBe(true);
    if (distPayload.ok) {
      expect(distPayload.report.status).toBe("complete");
      expect(distPayload.report.smallestObservedWitness).not.toBeNull();
      expect(distPayload.report.smallestObservedWitness?.args).toEqual([
        { kind: "int", value: 10000 },
        { kind: "string", value: "meals" },
      ]);
      expect(distPayload.report.smallestObservedWitness?.left).not.toEqual(
        distPayload.report.smallestObservedWitness?.right,
      );
    }
    expect(distJson.result.payload).toEqual(distPayload);

    // Concise human-readable output (without --json)
    const distHuman = await repl.call({
      input: `:distinguish ${JSON.stringify(distinguishSpec)}`,
    });
    expect(distHuman.result.ok).toBe(true);
    expect(distHuman.text).toContain("Distinguish cand-a -> cand-b on observe.lisp#observe-alice-sample");
    expect(distHuman.text).toContain("Smallest observed witness");
    expect(distHuman.text).toContain("10000");
    expect(distHuman.text).toContain('"meals"');
    expect(distHuman.text).toContain("Disclaimer:");

    expect(run).toHaveBeenCalledTimes(0);
    expect(runProgram).toHaveBeenCalledTimes(0);
  }, 60_000);

  test(":propose --json exports read-only proposal (zero writes) and rejects stale proposals & silent requirement rewrites", async () => {
    const run = vi.fn(async () => ({ exit: "success", value: "SHOULD_NOT_RUN", logs: [] }));
    const runProgram = vi.fn(async () => ({ exit: "success", value: "SHOULD_NOT_RUN", logs: [] }));
    const repl = createRepl(new JsonAbi(), { run, runProgram });

    // Establish a live binding to verify zero writes / zero mutation of session state.
    const liveDef = await repl.call({ input: "(define live-sentinel 42)" });
    expect(liveDef.result.ok).toBe(true);

    const pinned = await repl.call({ input: `:pin --as base ${expenseModulesJson()}` });
    expect(pinned.result.ok).toBe(true);
    const baseHandle = pinned.result.revision as SemanticRevisionHandle;

    const tryA = await repl.call({
      input: `:try --as cand-a base policy.lisp\n${buildExpenseCandidateASource()}`,
    });
    expect(tryA.result.ok).toBe(true);
    const candAHandle = tryA.result.revision as SemanticRevisionHandle;

    const cases = createExpenseCases().map((c) => ({ id: c.id, args: c.args }));
    const cmpRes = await repl.call({
      input: `:compare --json base cand-a observe.lisp#observe-alice-sample ${JSON.stringify(cases)}`,
    });
    expect(cmpRes.result.ok).toBe(true);
    const cmpPayload = JSON.parse(cmpRes.text) as SemanticCompareOpResult;
    expect(cmpPayload.ok).toBe(true);
    if (!cmpPayload.ok) throw new Error("Expected compare to succeed");

    // 1. Build mode: export-only proposal with zero writes
    const proposeRes = await repl.call({
      input: `:propose --json ${JSON.stringify({
        base: "base",
        candidate: "cand-a",
        observation: "observe.lisp#observe-alice-sample",
        comparison: cmpPayload.report,
        cases,
        distinguishingCaseId: "meals:10000",
        ownerQuestion: "Should a $100.00 (10000 cent) meal require 1 approval or 2?",
      })}`,
    });
    expect(proposeRes.result.ok).toBe(true);
    expect(proposeRes.result.kind).toBe("semantic-propose");
    expect(proposeRes.result.page).toBeUndefined();

    const proposePayload = JSON.parse(proposeRes.text) as SemanticProposeOpResult;
    expect(proposePayload.ok).toBe(true);
    if (!proposePayload.ok || !proposePayload.proposal) {
      throw new Error("Expected propose build mode to return proposal");
    }
    const exportedProposal = proposePayload.proposal;
    expect(exportedProposal.exportOnly).toBe(true);
    expect(exportedProposal.transactionHandoff.mode).toBe("export-only");
    expect(exportedProposal.transactionHandoff.mutatesStore).toBe(false);
    expect(exportedProposal.proposedImplementationEdits.map((e) => e.moduleId)).toEqual(["policy.lisp"]);
    expect(exportedProposal.distinguishingWitness?.caseId).toBe("meals:10000");
    expect(proposePayload.validation.ok).toBe(true);

    // Human rendering in build mode
    const proposeHuman = await repl.call({
      input: `:propose ${JSON.stringify({
        base: "base",
        candidate: "cand-a",
        observation: "observe.lisp#observe-alice-sample",
        comparison: cmpPayload.report,
        cases,
      })}`,
    });
    expect(proposeHuman.result.ok).toBe(true);
    expect(proposeHuman.text).toContain("Review proposal (export-only, zero writes):");
    expect(proposeHuman.text).toContain("base: base -> candidate: cand-a");

    // 2. Validate mode against live matching base & candidate succeeds
    const validateOk = await repl.call({
      input: `:propose --json ${JSON.stringify({
        base: "base",
        candidate: "cand-a",
        validateProposal: exportedProposal,
      })}`,
    });
    expect(validateOk.result.ok).toBe(true);
    const validateOkPayload = JSON.parse(validateOk.text) as SemanticProposeOpResult;
    expect(validateOkPayload.ok).toBe(true);
    if (validateOkPayload.ok) {
      expect(validateOkPayload.proposal).toBeUndefined();
      expect(validateOkPayload.validation.ok).toBe(true);
    }

    // 3. Reject stale proposal against an altered base
    const alteredBase = await repl.call({
      input: `:try --as base-altered base policy.lisp\n${buildExpenseCandidateBSource()}`,
    });
    expect(alteredBase.result.ok).toBe(true);

    const staleAgainstAlteredBase = await repl.call({
      input: `:propose --json ${JSON.stringify({
        base: "base-altered",
        candidate: "cand-a",
        validateProposal: exportedProposal,
      })}`,
    });
    expect(staleAgainstAlteredBase.result.ok).toBe(false);
    const stalePayload = JSON.parse(staleAgainstAlteredBase.text) as SemanticProposeOpResult;
    expect(stalePayload.ok).toBe(false);
    if (!stalePayload.ok) {
      expect(stalePayload.code).toBe("semantic/stale-proposal");
      expect(stalePayload.validation?.ok).toBe(false);
    }

    // 4. Reject silent requirement rewrites (marking edited module as a requirement module)
    const silentReqRewrite = await repl.call({
      input: `:propose --json ${JSON.stringify({
        base: "base",
        candidate: "cand-a",
        observation: "observe.lisp#observe-alice-sample",
        comparison: cmpPayload.report,
        cases,
        requirementModuleIds: ["policy.lisp"],
      })}`,
    });
    expect(silentReqRewrite.result.ok).toBe(false);
    const rewritePayload = JSON.parse(silentReqRewrite.text) as SemanticProposeOpResult;
    expect(rewritePayload.ok).toBe(false);
    if (!rewritePayload.ok) {
      expect(rewritePayload.code).toBe("semantic/requirement-rewrite-rejected");
    }

    // Verify live session and base revision were never mutated (zero writes)
    const liveCheck = await repl.call({ input: "live-sentinel" });
    expect(liveCheck.result.ok).toBe(true);
    expect(liveCheck.result.printed).toBe("42");

    // 5. Reject stale proposal after :reset (both alias and raw handles are invalidated)
    const resetRes = await repl.call({ input: ":reset" });
    expect(resetRes.result.ok).toBe(true);

    const staleAfterResetAlias = await repl.call({
      input: `:propose --json ${JSON.stringify({
        base: "base",
        candidate: "cand-a",
        validateProposal: exportedProposal,
      })}`,
    });
    expect(staleAfterResetAlias.result.ok).toBe(false);
    expect(staleAfterResetAlias.result.code).toBe("semantic/unknown-revision");

    const staleAfterResetRaw = await repl.call({
      input: `:propose --json ${JSON.stringify({
        base: baseHandle,
        candidate: candAHandle,
        validateProposal: exportedProposal,
      })}`,
    });
    expect(staleAfterResetRaw.result.ok).toBe(false);
    expect(staleAfterResetRaw.result.code).toBe("semantic/unknown-revision");

    expect(run).toHaveBeenCalledTimes(0);
    expect(runProgram).toHaveBeenCalledTimes(0);
  }, 60_000);

  test("repl.ts and semantic/repl-commands.ts have zero node:* imports (browser-safe)", () => {
    const replSource = readFileSync(resolve(import.meta.dirname, "../src/repl.ts"), "utf8");
    const commandsSource = readFileSync(
      resolve(import.meta.dirname, "../src/semantic/repl-commands.ts"),
      "utf8",
    );
    expect(replSource).not.toMatch(/from\s+["']node:/u);
    expect(commandsSource).not.toMatch(/from\s+["']node:/u);
  });
});
