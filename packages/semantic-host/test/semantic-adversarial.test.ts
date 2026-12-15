/**
 * Adversarial test suite for Semantic REPL & Behavioral Comparison (RFC 0031, Wave 4b Card 4D).
 *
 * Exercises all 6 surfaces (`TsLanguageHost`, `JsonAbi`, `createMcpServer`,
 * `createRepl`, `distinguishRevisions`, `validateReviewProposal`) against 9
 * adversarial attack classes:
 *   1. Cross-session handle reuse (both named `"default"` and distinct IDs)
 *   2. Handle eviction (`maxRevisionsPerSession`) before and during comparison
 *   3. Stale source edits (`expectedSourceDigest` mismatch) and stale review proposals
 *   4. Incompatible input types, hostile S-expression strings, malformed JSON bombs > `maxRequestBytes`
 *   5. Output bombs (`maxResultBytes` overrun on one or both sides — NEVER `equal`)
 *   6. Mixed incomplete results (earlier difference preserved alongside later timeout/overrun)
 *   7. Changed preludes (forged or altered prelude changing `profileDigest` / `dependencyDigests`)
 *   8. Attempted live host calls, `Effect` / `service` modules, and MCP path escape (symlink & `..`)
 *   9. Attempted silent requirement rewrite (`policy-test.lisp` / `./policy-test.lisp`) in `proposedImplementationEdits`
 */
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createMcpServer } from "../src/cli/mcp.js";
import { SemanticJsonAbi as JsonAbi } from "../src/json-abi.js";
import { createSemanticRepl as createRepl } from "../src/repl.js";
import {
  buildImmutableCapturedGraph,
  buildReviewProposal,
  compareRevisions,
  computeProposalDigest,
  computeSourceDigest,
  createCandidate,
  createSemanticRunner,
  distinguishRevisions,
  distinguishingWitnessFromRow,
  generateBoundaryCases,
  SEMANTIC_MAX_LIMITS,
  SEMANTIC_MAX_VALUE_DEPTH,
  SemanticReviewError,
  SemanticRevisionError,
  SemanticRevisionStore,
  validateReviewProposal,
  validateValueDomain,
  type SemanticCase,
  type SemanticCompareReport,
  type SemanticRevisionHandle,
  type SemanticRunner,
  type SemanticTypedValue,
  type SemanticValueDomain,
} from "../src/semantic/index.js";
import { SemanticHost as TsLanguageHost } from "../src/ts-host.js";

// ---------------------------------------------------------------------------
// Shared pure Forma fixtures
// ---------------------------------------------------------------------------

const PURE_ADD_V1 = [
  "(export calc)",
  "(: calc (-> Int Int))",
  "(define calc [x] (+ x 1))",
  "",
].join("\n");

const PURE_ADD_V2 = [
  "(export calc)",
  "(: calc (-> Int Int))",
  "(define calc [x] (+ x 2))",
  "",
].join("\n");

const PURE_ECHO_STR = [
  "(export echo)",
  "(: echo (-> String String))",
  "(define echo [s] s)",
  "",
].join("\n");

const PURE_ECHO_STR_V2 = [
  "(export echo)",
  "(: echo (-> String String))",
  '(define echo [s] (str s "!"))',
  "",
].join("\n");

const THRESHOLD_LEFT = [
  "(export check-limit)",
  "(: check-limit (-> Int Bool))",
  "(define check-limit [n] (> n 100))",
  "",
].join("\n");

const THRESHOLD_RIGHT = [
  "(export check-limit)",
  "(: check-limit (-> Int Bool))",
  "(define check-limit [n] (>= n 100))",
  "",
].join("\n");

// Pure string doubling bomb: repeats a 16-char block 2^depth times.
const OUTPUT_BOMB_LEFT = [
  "(export produce)",
  "(: repeat-double (-> Int String String))",
  "(define repeat-double [n acc]",
  "  (if (<= n 0) acc (repeat-double (- n 1) (str acc acc))))",
  "(: produce (-> Int String))",
  '(define produce [depth] (repeat-double depth "0123456789abcdef"))',
  "",
].join("\n");

const OUTPUT_BOMB_RIGHT = [
  "(export produce)",
  "(: repeat-double (-> Int String String))",
  "(define repeat-double [n acc]",
  "  (if (<= n 0) acc (repeat-double (- n 1) (str acc acc))))",
  "(: produce (-> Int String))",
  '(define produce [depth] (if (= depth 0) "small-right" (repeat-double depth "0123456789abcdef")))',
  "",
].join("\n");

// Mixed fast-difference + step-exhaustion module.
const MIXED_LEFT = [
  "(export run-case)",
  "(: spin (-> Int Int))",
  "(define spin [n] (if (<= n 0) 0 (spin (- n 1))))",
  "(: run-case (-> Int Int))",
  "(define run-case [x]",
  "  (if (= x 1) 10",
  "    (if (= x 2) 20",
  "      (spin x))))",
  "",
].join("\n");

const MIXED_RIGHT = [
  "(export run-case)",
  "(: spin (-> Int Int))",
  "(define spin [n] (if (<= n 0) 0 (spin (- n 1))))",
  "(: run-case (-> Int Int))",
  "(define run-case [x]",
  "  (if (= x 1) 99",
  "    (if (= x 2) 20",
  "      (spin x))))",
  "",
].join("\n");

// Prelude-dependent module (via Forma project prelude + session prelude).
const PROJECT_PRELUDE_V1 = "(export magic-offset)\n(: magic-offset Int)\n(define magic-offset 10)\n";
const PROJECT_PRELUDE_V2 = "(export magic-offset)\n(: magic-offset Int)\n(define magic-offset 20)\n";
const SESSION_PRELUDE_V1 = "(macro (unused-tag x) x)\n";
const SESSION_PRELUDE_V2 = "(macro (unused-tag x) (+ x 0))\n";
const PRELUDE_USER = [
  "(export shifted)",
  "(: shifted (-> Int Int))",
  "(define shifted [x] (+ x magic-offset))",
  "",
].join("\n");

// Effect / service modules.
const SERVICE_MODULE = [
  "(service Clock (: now (Effect Int)))",
  "(export Clock pure-id)",
  "(: pure-id (-> Int Int))",
  "(define pure-id [x] x)",
  "",
].join("\n");

const EFFECT_EXPORT_MODULE = [
  "(export eff-fn)",
  "(: eff-fn (-> Int (Effect Int)))",
  "(define eff-fn [x] (succeed x))",
  "",
].join("\n");

// Helper for calling MCP tools cleanly.
async function callMcpTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const result = await client.callTool({ name, arguments: args });
  return {
    isError: result.isError === true,
    text: (result.content as { text: string }[])[0]?.text ?? "",
    data: result.structuredContent as Record<string, any>,
  };
}

async function openMcpPair(abi: JsonAbi, root: string) {
  const srv = await createMcpServer(abi, { root });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "adversarial-client", version: "1.0.0" });
  await Promise.all([
    srv.server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    srv,
    client,
    async close() {
      await Promise.allSettled([client.close(), srv.close()]);
    },
  };
}

// ===========================================================================
// 1. Cross-session handle reuse (two sessions both named "default" & distinct IDs)
// ===========================================================================

describe("1. Cross-session handle reuse", () => {
  test("SemanticRevisionStore: two independent stores both using sessionId 'default' reject each other's handles", async () => {
    const storeA = new SemanticRevisionStore();
    const storeB = new SemanticRevisionStore();

    const recA = storeA.pin("default", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });
    const recB = storeB.pin("default", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });

    // Instance-scoped handle IDs must never collide even for identical sessionId & content.
    expect(recA.handle.id).not.toBe(recB.handle.id);
    expect(recA.handle.graphDigest).toBe(recB.handle.graphDigest);

    // Cross-store resolution fails closed with semantic/unknown-revision.
    expect(() => storeB.get("default", recA.handle)).toThrowError(
      expect.objectContaining({ code: "semantic/unknown-revision" }),
    );
    expect(() => storeA.get("default", recB.handle)).toThrowError(
      expect.objectContaining({ code: "semantic/unknown-revision" }),
    );
    expect(storeB.discard("default", recA.handle)).toBe(false);
    expect(storeA.get("default", recA.handle).handle.id).toBe(recA.handle.id);

    // Runner bound to storeB's "default" session rejects storeA's handle.
    const host = new TsLanguageHost();
    const runnerB = createSemanticRunner(host, storeB.createResolver("default"));
    await expect(
      compareRevisions(
        {
          left: recA.handle,
          right: recB.handle,
          observation: { moduleId: "m.lisp", exportName: "calc" },
          cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
        },
        runnerB,
      ),
    ).rejects.toMatchObject({ code: "semantic/unknown-revision" });
  });

  test("TsLanguageHost & JsonAbi: distinct sessions cannot inspect, try, compare, or discard each other's handles", async () => {
    const host = new TsLanguageHost();
    const abi = new JsonAbi(host);

    const open1 = await abi.handleJson(JSON.stringify({ op: "openSession" }));
    const open2 = await abi.handleJson(JSON.stringify({ op: "openSession" }));
    expect(open1.ok && open2.ok).toBe(true);
    const s1 = (open1 as unknown as { ok: true; value: { sessionId: string } }).value.sessionId;
    const s2 = (open2 as unknown as { ok: true; value: { sessionId: string } }).value.sessionId;
    expect(s1).not.toBe(s2);

    const pin1 = await host.semanticPin({
      sessionId: s1,
      entryModuleId: "m.lisp",
      modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
    });
    const pin2 = await host.semanticPin({
      sessionId: s2,
      entryModuleId: "m.lisp",
      modules: [{ sourceId: "m.lisp", source: PURE_ADD_V2 }],
    });
    expect(pin1.ok && pin2.ok).toBe(true);
    if (!pin1.ok || !pin2.ok) throw new Error("pin failed");

    // Cross-session inspect via TsLanguageHost & JsonAbi
    const inspectCross = await host.semanticInspect({
      sessionId: s2,
      revision: pin1.revision,
    });
    expect(inspectCross).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

    const abiInspectCross = await abi.handleJson(
      JSON.stringify({ op: "semantic_inspect", sessionId: s2, revision: pin1.revision }),
    );
    expect(abiInspectCross).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
    });

    // Cross-session try
    const tryCross = await host.semanticTry({
      sessionId: s2,
      base: pin1.revision,
      edits: [{ kind: "replace-source", moduleId: "m.lisp", source: PURE_ADD_V2 }],
    });
    expect(tryCross).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

    // Cross-session compare via JsonAbi
    const abiCompareCross = await abi.handleJson(
      JSON.stringify({
        op: "semantic_compare",
        sessionId: s2,
        left: pin1.revision,
        right: pin2.revision,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      }),
    );
    expect(abiCompareCross).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
    });

    // Cross-session discard returns discarded: false and preserves s1's revision
    const discardCross = await host.semanticDiscard({
      sessionId: s2,
      revision: pin1.revision,
    });
    expect(discardCross).toMatchObject({ ok: true, discarded: false });
    const stillAlive = await host.semanticInspect({
      sessionId: s1,
      revision: pin1.revision,
    });
    expect(stillAlive.ok).toBe(true);

    // Unknown session on JsonAbi fails with abi/unknown-session
    const unknownSess = await abi.handleJson(
      JSON.stringify({
        op: "semantic_inspect",
        sessionId: "nonexistent-session",
        revision: pin1.revision,
      }),
    );
    expect(unknownSess.ok).toBe(false);
    if (!unknownSess.ok) {
      expect(unknownSess.diagnostics[0]?.code).toBe("abi/unknown-session");
    }

    await host.closeSession({ sessionId: s1 });
    await host.closeSession({ sessionId: s2 });
  });

  test("createMcpServer: two MCP connections both using session 'default' AND two named sessions on one connection cannot reuse handles", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "forma-adv-mcp-sess-")));
    const sharedAbi = new JsonAbi();
    const pairA = await openMcpPair(sharedAbi, root);
    const pairB = await openMcpPair(sharedAbi, root);

    try {
      // Both clients explicitly pass session: "default"
      const pinA = await callMcpTool(pairA.client, "semantic_pin", {
        session: "default",
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
      });
      const pinB = await callMcpTool(pairB.client, "semantic_pin", {
        session: "default",
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V2 }],
      });
      expect(pinA.data.ok && pinB.data.ok).toBe(true);
      const revA = pinA.data.revision as SemanticRevisionHandle;
      const revB = pinB.data.revision as SemanticRevisionHandle;

      // Client B using session "default" cannot inspect or compare Client A's "default" handle
      const crossInspect = await callMcpTool(pairB.client, "semantic_inspect", {
        session: "default",
        revision: revA,
      });
      expect(crossInspect.isError).toBe(true);
      expect(crossInspect.data.code).toBe("semantic/unknown-revision");

      const crossCompare = await callMcpTool(pairB.client, "semantic_compare", {
        session: "default",
        left: revA,
        right: revB,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 5 }] }],
      });
      expect(crossCompare.isError).toBe(true);
      expect(crossCompare.data.code).toBe("semantic/unknown-revision");

      // Distinct named sessions ("alpha" vs "beta") on the SAME connection are also isolated
      const pinAlpha = await callMcpTool(pairA.client, "semantic_pin", {
        session: "alpha",
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
      });
      const pinBeta = await callMcpTool(pairA.client, "semantic_pin", {
        session: "beta",
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V2 }],
      });
      expect(pinAlpha.data.ok && pinBeta.data.ok).toBe(true);

      const alphaToBeta = await callMcpTool(pairA.client, "semantic_try", {
        session: "beta",
        base: pinAlpha.data.revision,
        edits: [{ kind: "replace-source", moduleId: "m.lisp", source: PURE_ADD_V2 }],
      });
      expect(alphaToBeta.isError).toBe(true);
      expect(alphaToBeta.data.code).toBe("semantic/unknown-revision");
    } finally {
      await pairA.close();
      await pairB.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("createRepl: two simultaneous REPL sessions sharing one JsonAbi cannot reuse each other's handles or aliases", async () => {
    const sharedAbi = new JsonAbi();
    const replA = createRepl(sharedAbi);
    const replB = createRepl(sharedAbi);

    const pinJson = JSON.stringify({
      entryModuleId: "m.lisp",
      modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
    });

    const pA = await replA.call({ input: `:pin --json --as base ${pinJson}` });
    const pB = await replB.call({ input: `:pin --json --as base ${pinJson}` });
    expect(pA.result.ok && pB.result.ok).toBe(true);
    const revA = (JSON.parse(pA.text) as { revision: SemanticRevisionHandle }).revision;
    const revB = (JSON.parse(pB.text) as { revision: SemanticRevisionHandle }).revision;
    expect(revA.id).not.toBe(revB.id);

    // REPL B cannot inspect REPL A's raw handle ID
    const foreignInspect = await replB.call({ input: `:inspect --json ${revA.id}` });
    expect(foreignInspect.result.ok).toBe(false);

    // Resetting REPL A clears REPL A's handle without harming REPL B
    await replA.call({ input: ":reset" });
    const afterResetA = await replA.call({ input: ":inspect --json base" });
    expect(afterResetA.result.ok).toBe(false);
    const stillAliveB = await replB.call({ input: ":inspect --json base" });
    expect(stillAliveB.result.ok).toBe(true);
  });
});

// ===========================================================================
// 2. Handle eviction (maxRevisionsPerSession) before and during comparison
// ===========================================================================

describe("2. Handle eviction (maxRevisionsPerSession) before and during comparison", () => {
  test("SemanticRevisionStore: LRU eviction before comparison fails closed with semantic/unknown-revision", async () => {
    const store = new SemanticRevisionStore({
      limits: { maxRevisionsPerSession: 2 },
    });
    const host = new TsLanguageHost();

    const r1 = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });
    const r2 = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V2 }],
    });
    // Pinning r3 evicts r1 (LRU).
    const r3 = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1.replace("1", "3") }],
    });
    expect(store.list("s1").map((r) => r.handle.id)).toEqual([r2.handle.id, r3.handle.id]);

    const runner = createSemanticRunner(host, store.createResolver("s1"));
    await expect(
      compareRevisions(
        {
          left: r1.handle,
          right: r2.handle,
          observation: { moduleId: "m.lisp", exportName: "calc" },
          cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
        },
        runner,
      ),
    ).rejects.toMatchObject({ code: "semantic/unknown-revision" });
  });

  test("TsLanguageHost: pinning 17 revisions (default maxRevisionsPerSession = 16) evicts revision #1", async () => {
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession();
    try {
      const handles: SemanticRevisionHandle[] = [];
      for (let i = 1; i <= 17; i++) {
        const res = await host.semanticPin({
          sessionId,
          entryModuleId: "m.lisp",
          modules: [
            {
              sourceId: "m.lisp",
              source: `(export calc)\n(: calc (-> Int Int))\n(define calc [x] (+ x ${i}))\n`,
            },
          ],
        });
        expect(res.ok).toBe(true);
        if (res.ok) handles.push(res.revision);
      }

      // Revision #1 was evicted; #2 and #17 remain live.
      const cmpEvicted = await host.semanticCompare({
        sessionId,
        left: handles[0]!,
        right: handles[16]!,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 0 }] }],
      });
      expect(cmpEvicted).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

      const cmpLive = await host.semanticCompare({
        sessionId,
        left: handles[1]!,
        right: handles[16]!,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 0 }] }],
      });
      expect(cmpLive.ok).toBe(true);
      if (cmpLive.ok) {
        expect(cmpLive.report.status).toBe("complete");
        expect(cmpLive.report.changed).toBe(1);
      }
    } finally {
      await host.closeSession({ sessionId });
    }
  });

  test("mid-comparison eviction (after validatePair, before right evaluateCases) yields inconclusive/unavailable, NEVER equal", async () => {
    const store = new SemanticRevisionStore({
      limits: { maxRevisionsPerSession: 2 },
    });
    const host = new TsLanguageHost();

    const left = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });
    const right = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });

    const baseRunner = createSemanticRunner(host, store.createResolver("s1"));
    let evaluateCallCount = 0;

    // Wrap runner to simulate concurrent eviction of `right` after `left` finishes evaluating.
    const evictingRunner: SemanticRunner = {
      runnerVersion: baseRunner.runnerVersion,
      validatePair: (req) => baseRunner.validatePair(req),
      async evaluateCases(req) {
        evaluateCallCount += 1;
        if (evaluateCallCount === 2) {
          // Evict `right` mid-comparison by pinning two new revisions.
          store.pin("s1", {
            entryModuleId: "m.lisp",
            modules: [{ moduleId: "m.lisp", source: PURE_ADD_V2 }],
          });
          store.pin("s1", {
            entryModuleId: "m.lisp",
            modules: [{ moduleId: "m.lisp", source: PURE_ADD_V2.replace("2", "9") }],
          });
        }
        return baseRunner.evaluateCases(req);
      },
    };

    const report = await compareRevisions(
      {
        left: left.handle,
        right: right.handle,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [
          { id: "c1", args: [{ kind: "int", value: 1 }] },
          { id: "c2", args: [{ kind: "int", value: 2 }] },
        ],
      },
      evictingRunner,
    );

    expect(report.status).toBe("inconclusive");
    expect(report.equal).toBe(0);
    expect(report.changed).toBe(0);
    expect(report.unavailable).toBe(2);
    expect(report.total).toBe(2);
  });

  test("distinguishRevisions: eviction before shrink replay never accepts an unverified shrink candidate", async () => {
    const store = new SemanticRevisionStore({
      limits: { maxRevisionsPerSession: 2 },
    });
    const host = new TsLanguageHost();

    const left = store.pin("s1", {
      entryModuleId: "t.lisp",
      modules: [{ moduleId: "t.lisp", source: THRESHOLD_LEFT }],
    });
    const right = store.pin("s1", {
      entryModuleId: "t.lisp",
      modules: [{ moduleId: "t.lisp", source: THRESHOLD_RIGHT }],
    });

    const baseRunner = createSemanticRunner(host, store.createResolver("s1"));
    let evalCalls = 0;
    const evictOnShrinkRunner: SemanticRunner = {
      runnerVersion: baseRunner.runnerVersion,
      validatePair: (req) => baseRunner.validatePair(req),
      async evaluateCases(req) {
        evalCalls += 1;
        // Calls 1 & 2 are the initial compareRevisions(left, right); call 3+ are shrink replays.
        if (evalCalls === 3) {
          store.clearSession("s1");
        }
        return baseRunner.evaluateCases(req);
      },
    };

    const res = await distinguishRevisions(
      {
        left: left.handle,
        right: right.handle,
        leftGraph: left.graph,
        rightGraph: right.graph,
        observation: { moduleId: "t.lisp", exportName: "check-limit" },
        argDomains: [{ kind: "int", min: 0, max: 500 }],
      },
      evictOnShrinkRunner,
    );

    // Initial witness (100) was confirmed before eviction; failed shrink replays must NOT overwrite it.
    expect(res.smallestObservedWitness).not.toBeNull();
    expect(res.smallestObservedWitness?.args).toEqual([{ kind: "int", value: 100 }]);
    expect(res.smallestObservedWitness?.shrunk).toBe(false);
  });
});

// ===========================================================================
// 3. Stale source edits (expectedSourceDigest mismatch) & stale review proposals
// ===========================================================================

describe("3. Stale source edits and stale review proposals", () => {
  test("expectedSourceDigest mismatch fails closed across TsLanguageHost, JsonAbi, createMcpServer, and createRepl", async () => {
    const host = new TsLanguageHost();
    const abi = new JsonAbi(host);
    const { sessionId } = await host.openSession();
    const staleDigest = computeSourceDigest("(different source)");

    try {
      const pinned = await host.semanticPin({
        sessionId,
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
      });
      expect(pinned.ok).toBe(true);
      if (!pinned.ok) throw new Error("pin failed");

      // TsLanguageHost.semanticTry with stale expectedSourceDigest
      const staleTry = await host.semanticTry({
        sessionId,
        base: pinned.revision,
        edits: [
          {
            kind: "replace-source",
            moduleId: "m.lisp",
            source: PURE_ADD_V2,
            expectedSourceDigest: staleDigest,
          },
        ],
      });
      expect(staleTry).toMatchObject({ ok: false, code: "semantic/stale-revision" });

      // Forged graphDigest on handle fails closed with semantic/stale-revision
      const forgedHandle: SemanticRevisionHandle = {
        id: pinned.revision.id,
        graphDigest: "graph:v1:" + "0".repeat(64),
        profileDigest: pinned.revision.profileDigest,
      };
      const forgedInspect = await host.semanticInspect({
        sessionId,
        revision: forgedHandle,
      });
      expect(forgedInspect).toMatchObject({ ok: false, code: "semantic/stale-revision" });

      const forgedCompare = await host.semanticCompare({
        sessionId,
        left: forgedHandle,
        right: pinned.revision,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      });
      expect(forgedCompare).toMatchObject({ ok: false, code: "semantic/stale-revision" });

      // JsonAbi stale edit
      const abiOpen = await abi.handleJson(JSON.stringify({ op: "openSession" }));
      const abiSid = (abiOpen as unknown as { ok: true; value: { sessionId: string } }).value
        .sessionId;
      const abiPin = await abi.handleJson(
        JSON.stringify({
          op: "semantic_pin",
          sessionId: abiSid,
          entryModuleId: "m.lisp",
          modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
        }),
      );
      const abiRev = (
        abiPin as unknown as { ok: true; value: { revision: SemanticRevisionHandle } }
      ).value.revision;
      const abiStale = await abi.handleJson(
        JSON.stringify({
          op: "semantic_try",
          sessionId: abiSid,
          base: abiRev,
          edits: [
            {
              kind: "replace-source",
              moduleId: "m.lisp",
              source: PURE_ADD_V2,
              expectedSourceDigest: staleDigest,
            },
          ],
        }),
      );
      expect(abiStale).toMatchObject({
        ok: false,
        value: { ok: false, code: "semantic/stale-revision" },
      });

      // createRepl stale --expect-digest
      const repl = createRepl(new JsonAbi());
      await repl.call({
        input: `:pin --as base ${JSON.stringify({
          entryModuleId: "m.lisp",
          modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
        })}`,
      });
      const replStale = await repl.call({
        input: `:try --json --expect-digest ${staleDigest} base m.lisp\n${PURE_ADD_V2}`,
      });
      expect(replStale.result.ok).toBe(false);
      expect(JSON.parse(replStale.text)).toMatchObject({
        ok: false,
        code: "semantic/stale-revision",
      });
    } finally {
      await host.closeSession({ sessionId });
    }
  });

  test("createMcpServer: semantic_try rejects stale expectedSourceDigest and forged handle digests", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "forma-adv-mcp-stale-")));
    const pair = await openMcpPair(new JsonAbi(), root);
    try {
      const pinned = await callMcpTool(pair.client, "semantic_pin", {
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
      });
      const rev = pinned.data.revision as SemanticRevisionHandle;

      const staleTry = await callMcpTool(pair.client, "semantic_try", {
        base: rev,
        edits: [
          {
            kind: "replace-source",
            moduleId: "m.lisp",
            source: PURE_ADD_V2,
            expectedSourceDigest: "sha256:" + "f".repeat(64),
          },
        ],
      });
      expect(staleTry.isError).toBe(true);
      expect(staleTry.data.code).toBe("semantic/stale-revision");

      const forgedCompare = await callMcpTool(pair.client, "semantic_compare", {
        left: { ...rev, profileDigest: "profile:v1:" + "a".repeat(64) },
        right: rev,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      });
      expect(forgedCompare.isError).toBe(true);
      expect(forgedCompare.data.code).toBe("semantic/stale-revision");
    } finally {
      await pair.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("validateReviewProposal rejects stale base/candidate heads, stale baseSourceDigest, and tampered proposal digests", async () => {
    const store = new SemanticRevisionStore();
    const host = new TsLanguageHost();
    const base = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });
    const candRes = await createCandidate(
      store,
      "s1",
      {
        baseRevisionId: base.handle,
        edits: [{ moduleId: "m.lisp", source: PURE_ADD_V2 }],
      },
      { host },
    );
    expect(candRes.ok).toBe(true);
    if (!candRes.ok) throw new Error("candidate failed");

    const cases: SemanticCase[] = [{ id: "c1", args: [{ kind: "int", value: 10 }] }];
    const runner = createSemanticRunner(host, store.createResolver("s1"));
    const comparison = await compareRevisions(
      {
        left: base.handle,
        right: candRes.handle,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases,
      },
      runner,
    );

    const proposal = buildReviewProposal({
      base: base.handle,
      candidate: candRes.handle,
      baseGraph: base.graph,
      candidateGraph: candRes.graph,
      observation: { moduleId: "m.lisp", exportName: "calc" },
      comparison,
      cases,
      proposedImplementationEdits: [
        { moduleId: "m.lisp", proposedSource: PURE_ADD_V2 },
      ],
    });

    // Valid against live base + candidate
    expect(
      validateReviewProposal(proposal, {
        currentBase: base.graph,
        currentCandidate: candRes.graph,
        currentComparison: comparison,
        currentCases: cases,
      }).ok,
    ).toBe(true);

    // Base head moved forward -> semantic/stale-proposal
    const movedBase = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1.replace("1", "5") }],
    });
    const staleBaseRes = validateReviewProposal(proposal, {
      currentBase: movedBase.graph,
      currentCandidate: candRes.graph,
    });
    expect(staleBaseRes.ok).toBe(false);
    if (!staleBaseRes.ok) {
      expect(staleBaseRes.issues.some((i) => i.code === "semantic/stale-proposal")).toBe(true);
    }

    // Tampered proposedSource without updating digests -> semantic/mismatched-evidence
    const tampered = {
      ...proposal,
      proposedImplementationEdits: [
        {
          ...proposal.proposedImplementationEdits[0]!,
          proposedSource: PURE_ADD_V2 + "; sneaky comment\n",
        },
      ],
    };
    const tamperedRes = validateReviewProposal(tampered, {
      currentBase: base.graph,
      currentCandidate: candRes.graph,
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(
        tamperedRes.issues.some((i) => i.code === "semantic/mismatched-evidence"),
      ).toBe(true);
    }
  });
});

// ===========================================================================
// 4. Incompatible input types / hostile S-expression strings / malformed JSON bombs
// ===========================================================================

describe("4. Incompatible input types, hostile S-expression strings, and JSON bombs", () => {
  test("incompatible argument types & wrong arity rejected before execution across TsLanguageHost, JsonAbi, MCP, REPL, and distinguishRevisions", async () => {
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession();
    try {
      const p1 = await host.semanticPin({
        sessionId,
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
      });
      const p2 = await host.semanticPin({
        sessionId,
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V2 }],
      });
      if (!p1.ok || !p2.ok) throw new Error("pin failed");

      // Passing String where Int is expected
      const badType = await host.semanticCompare({
        sessionId,
        left: p1.revision,
        right: p2.revision,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "bad", args: [{ kind: "string", value: "not-an-int" }] }],
      });
      expect(badType).toMatchObject({ ok: false, code: "semantic/incompatible-types" });

      // Wrong arity (2 args to unary fn)
      const badArity = await host.semanticCompare({
        sessionId,
        left: p1.revision,
        right: p2.revision,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [
          {
            id: "arity",
            args: [
              { kind: "int", value: 1 },
              { kind: "int", value: 2 },
            ],
          },
        ],
      });
      expect(badArity).toMatchObject({ ok: false, code: "semantic/incompatible-types" });

      // Non-finite float & unsafe int rejected with semantic/invalid-value
      const badFloat = await host.semanticCompare({
        sessionId,
        left: p1.revision,
        right: p2.revision,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "nan", args: [{ kind: "float", value: Number.NaN }] }],
      });
      expect(badFloat).toMatchObject({ ok: false, code: "semantic/invalid-value" });

      // Unsupported function value rejected with semantic/unsupported-value
      const badFn = await host.semanticCompare({
        sessionId,
        left: p1.revision,
        right: p2.revision,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [
          {
            id: "fn",
            args: [{ kind: "function" } as unknown as SemanticTypedValue],
          },
        ],
      });
      expect(badFn).toMatchObject({ ok: false, code: "semantic/unsupported-value" });

      // Deeply nested value exceeding maxValueDepth (64) rejected before eval
      let deepVal: SemanticTypedValue = { kind: "int", value: 1 };
      for (let i = 0; i < 70; i++) {
        deepVal = { kind: "list", items: [deepVal] };
      }
      const deepRes = await host.semanticCompare({
        sessionId,
        left: p1.revision,
        right: p2.revision,
        observation: { moduleId: "m.lisp", exportName: "calc" },
        cases: [{ id: "deep", args: [deepVal] }],
      });
      expect(deepRes.ok).toBe(false);
      if (!deepRes.ok) {
        expect(["semantic/limit-exceeded", "semantic/invalid-value"]).toContain(
          deepRes.code,
        );
      }
    } finally {
      await host.closeSession({ sessionId });
    }

    // distinguishRevisions with incompatible finite domain (string for Int param)
    const store = new SemanticRevisionStore();
    const g1 = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });
    const g2 = store.pin("s1", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V2 }],
    });
    const runner = createSemanticRunner(host, store.createResolver("s1"));
    await expect(
      distinguishRevisions(
        {
          left: g1.handle,
          right: g2.handle,
          leftGraph: g1.graph,
          rightGraph: g2.graph,
          observation: { moduleId: "m.lisp", exportName: "calc" },
          argDomains: [{ kind: "finite", values: [{ kind: "string", value: "wrong" }] }],
        },
        runner,
      ),
    ).rejects.toMatchObject({ code: "semantic/incompatible-types" });
  });

  test("hostile S-expression strings are safely escaped as data literals and injection in exportName is rejected", async () => {
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession();
    try {
      const p1 = await host.semanticPin({
        sessionId,
        entryModuleId: "echo.lisp",
        modules: [{ sourceId: "echo.lisp", source: PURE_ECHO_STR }],
      });
      const p2 = await host.semanticPin({
        sessionId,
        entryModuleId: "echo.lisp",
        modules: [{ sourceId: "echo.lisp", source: PURE_ECHO_STR_V2 }],
      });
      if (!p1.ok || !p2.ok) throw new Error("pin failed");

      const hostileStrings = [
        '") (exit 1) ("',
        '(do (perform (quote evil)) 42)',
        '" ) (import "./secret.lisp" [x]) ( "',
        "line1\n(define pwned 999)\nline2",
        "back\\slash\"quote\t\r\n",
      ];

      const cmp = await host.semanticCompare({
        sessionId,
        left: p1.revision,
        right: p2.revision,
        observation: { moduleId: "echo.lisp", exportName: "echo" },
        cases: hostileStrings.map((s, idx) => ({
          id: `hostile-${idx}`,
          args: [{ kind: "string" as const, value: s }],
        })),
      });

      expect(cmp.ok).toBe(true);
      if (cmp.ok) {
        expect(cmp.report.status).toBe("complete");
        expect(cmp.report.changed).toBe(hostileStrings.length);
        for (let i = 0; i < hostileStrings.length; i++) {
          const row = cmp.report.witnesses[i]!;
          expect(row.left).toEqual({
            kind: "value",
            value: { kind: "string", value: hostileStrings[i] },
          });
          expect(row.right).toEqual({
            kind: "value",
            value: { kind: "string", value: `${hostileStrings[i]}!` },
          });
        }
      }

      // S-expression injection in observation.exportName is rejected cleanly
      const injectedExport = await host.semanticCompare({
        sessionId,
        left: p1.revision,
        right: p2.revision,
        observation: {
          moduleId: "echo.lisp",
          exportName: 'echo]) (define pwned 1) (echo',
        },
        cases: [{ id: "c1", args: [{ kind: "string", value: "hi" }] }],
      });
      expect(injectedExport).toMatchObject({ ok: false, code: "semantic/unknown-export" });

      // Hostile S-expression injection inside keyword / symbol / variant tag is rejected safely
      const hostileValues: SemanticTypedValue[] = [
        { kind: "keyword", value: "k) (exit 1) (" },
        { kind: "symbol", value: "sym) (perform 'evil) (" },
        { kind: "variant", tag: "Ok) (define pwned 1) (" },
      ];
      for (const badVal of hostileValues) {
        const res = await host.semanticCompare({
          sessionId,
          left: p1.revision,
          right: p2.revision,
          observation: { moduleId: "echo.lisp", exportName: "echo" },
          cases: [{ id: "inject", args: [badVal] }],
        });
        expect(res.ok, `expected rejection for ${badVal.kind}`).toBe(false);
        if (!res.ok) {
          expect(["semantic/invalid-value", "semantic/incompatible-types"]).toContain(res.code);
        }
      }
    } finally {
      await host.closeSession({ sessionId });
    }
  });

  test("JsonAbi rejects valid and malformed JSON bombs exceeding maxRequestBytes BEFORE JSON.parse", async () => {
    const abi = new JsonAbi(new TsLanguageHost(), { maxRequestBytes: 256 });

    // 1. Malformed JSON bomb > 256 bytes must fail with abi/limit-exceeded (NOT abi/invalid-json)
    const malformedBomb = '{"op":"semanticCompare","garbage":' + "[".repeat(300);
    const res1 = await abi.handleJson(malformedBomb);
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.diagnostics[0]?.code).toBe("abi/limit-exceeded");
    }

    // 2. Valid JSON > 256 bytes must also fail with abi/limit-exceeded
    const validBomb = JSON.stringify({
      op: "semanticPin",
      sessionId: "s1",
      entryModuleId: "m.lisp",
      modules: [{ sourceId: "m.lisp", source: "x".repeat(400) }],
    });
    const res2 = await abi.handleJson(validBomb);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.diagnostics[0]?.code).toBe("abi/limit-exceeded");
    }

    // 3. Multi-byte UTF-8 payload exceeding byte cap even if char length <= 256
    const utf8Bomb = JSON.stringify({ op: "version", pad: "🔥".repeat(80) });
    expect(utf8Bomb.length).toBeLessThan(256);
    expect(Buffer.byteLength(utf8Bomb, "utf8")).toBeGreaterThan(256);
    const res3 = await abi.handleJson(utf8Bomb);
    expect(res3.ok).toBe(false);
    if (!res3.ok) {
      expect(res3.diagnostics[0]?.code).toBe("abi/limit-exceeded");
    }

    // 4. Small malformed JSON (< 256 bytes) returns abi/invalid-json
    const smallBad = "{not-valid-json";
    const res4 = await abi.handleJson(smallBad);
    expect(res4.ok).toBe(false);
    if (!res4.ok) {
      expect(res4.diagnostics[0]?.code).toBe("abi/invalid-json");
    }

    // 5. REPL malformed JSON fails gracefully without throwing
    const repl = createRepl(new JsonAbi());
    const badReplPin = await repl.call({ input: ":pin --json {broken" });
    expect(badReplPin.result.ok).toBe(false);
  });
});

// ===========================================================================
// 5. Output bombs (maxResultBytes overrun on one or both sides — NEVER equal)
// ===========================================================================

describe("5. Output bombs (maxResultBytes overrun on one or both sides)", () => {
  test("identical maxResultBytes overrun on BOTH sides is unavailable/inconclusive, NEVER equal (TsLanguageHost, JsonAbi, MCP, distinguishRevisions)", async () => {
    const host = new TsLanguageHost();
    const abi = new JsonAbi(host);
    const { sessionId } = await host.openSession();

    try {
      const left = await host.semanticPin({
        sessionId,
        entryModuleId: "bomb.lisp",
        modules: [{ sourceId: "bomb.lisp", source: OUTPUT_BOMB_LEFT }],
      });
      const right = await host.semanticPin({
        sessionId,
        entryModuleId: "bomb.lisp",
        modules: [{ sourceId: "bomb.lisp", source: OUTPUT_BOMB_RIGHT }],
      });
      if (!left.ok || !right.ok) throw new Error("pin failed");

      // depth=8 produces 16 * 2^8 = 4096-byte string, exceeding maxResultBytes=128 on BOTH sides!
      const bothOverrun = await host.semanticCompare({
        sessionId,
        left: left.revision,
        right: left.revision, // even comparing a revision against ITSELF!
        observation: { moduleId: "bomb.lisp", exportName: "produce" },
        cases: [{ id: "bomb-both", args: [{ kind: "int", value: 8 }] }],
        limits: { maxResultBytes: 128 },
      });

      expect(bothOverrun.ok).toBe(true);
      if (bothOverrun.ok) {
        expect(bothOverrun.report.status).toBe("inconclusive");
        expect(bothOverrun.report.equal).toBe(0);
        expect(bothOverrun.report.changed).toBe(0);
        expect(bothOverrun.report.unavailable).toBe(1);
        expect(bothOverrun.report.total).toBe(1);
        expect(bothOverrun.report.coverageNote.toLowerCase()).toContain("inconclusive");
      }

      // One-sided overrun (left returns 4096 bytes, right returns 11 bytes on depth=0 vs depth=8)
      const oneOverrun = await host.semanticCompare({
        sessionId,
        left: left.revision,
        right: right.revision,
        observation: { moduleId: "bomb.lisp", exportName: "produce" },
        cases: [
          { id: "small-diff", args: [{ kind: "int", value: 0 }] },
          { id: "bomb-both", args: [{ kind: "int", value: 8 }] },
        ],
        limits: { maxResultBytes: 128 },
      });
      expect(oneOverrun.ok).toBe(true);
      if (oneOverrun.ok) {
        expect(oneOverrun.report.status).toBe("inconclusive");
        expect(oneOverrun.report.changed).toBe(1);
        expect(oneOverrun.report.unavailable).toBe(1);
        expect(oneOverrun.report.equal).toBe(0);
        expect(oneOverrun.report.witnesses.map((w) => w.caseId)).toEqual(["small-diff"]);
      }

      // Via MCP semantic_compare: identical overrun on both sides is inconclusive, never equal
      const root = realpathSync(mkdtempSync(join(tmpdir(), "forma-adv-mcp-bomb-")));
      const pair = await openMcpPair(abi, root);
      try {
        const mcpPin = await callMcpTool(pair.client, "semantic_pin", {
          entryModuleId: "bomb.lisp",
          modules: [{ sourceId: "bomb.lisp", source: OUTPUT_BOMB_LEFT }],
        });
        const mcpRev = mcpPin.data.revision as SemanticRevisionHandle;
        const mcpCmp = await callMcpTool(pair.client, "semantic_compare", {
          left: mcpRev,
          right: mcpRev,
          observation: { moduleId: "bomb.lisp", exportName: "produce" },
          cases: [{ id: "bomb-both", args: [{ kind: "int", value: 8 }] }],
          limits: { maxResultBytes: 128 },
        });
        expect(mcpCmp.isError).toBe(false);
        expect(mcpCmp.data.report.status).toBe("inconclusive");
        expect(mcpCmp.data.report.equal).toBe(0);
        expect(mcpCmp.data.report.unavailable).toBe(1);
      } finally {
        await pair.close();
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      await host.closeSession({ sessionId });
    }

    // Via distinguishRevisions: identical output bomb overrun yields inconclusive, NEVER equal
    const store = new SemanticRevisionStore();
    const gBomb = store.pin("s1", {
      entryModuleId: "bomb.lisp",
      modules: [{ moduleId: "bomb.lisp", source: OUTPUT_BOMB_LEFT }],
    });
    const runner = createSemanticRunner(host, store.createResolver("s1"));
    const dist = await distinguishRevisions(
      {
        left: gBomb.handle,
        right: gBomb.handle,
        leftGraph: gBomb.graph,
        rightGraph: gBomb.graph,
        observation: { moduleId: "bomb.lisp", exportName: "produce" },
        argDomains: [{ kind: "finite", values: [{ kind: "int", value: 8 }] }],
        limits: { maxResultBytes: 128 },
      },
      runner,
    );
    expect(dist.status).toBe("inconclusive");
    expect(dist.report.equal).toBe(0);
    expect(dist.report.unavailable).toBeGreaterThanOrEqual(1);
    expect(dist.smallestObservedWitness).toBeNull();
  });

  test("identical step-limit overrun on BOTH sides is unavailable/inconclusive, NEVER equal", async () => {
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession();
    try {
      const rev = await host.semanticPin({
        sessionId,
        entryModuleId: "mix.lisp",
        modules: [{ sourceId: "mix.lisp", source: MIXED_LEFT }],
      });
      if (!rev.ok) throw new Error("pin failed");

      const cmp = await host.semanticCompare({
        sessionId,
        left: rev.revision,
        right: rev.revision,
        observation: { moduleId: "mix.lisp", exportName: "run-case" },
        cases: [{ id: "spin-both", args: [{ kind: "int", value: 10000 }] }],
        limits: { steps: 500, timeoutMs: 1000 },
      });
      expect(cmp.ok).toBe(true);
      if (cmp.ok) {
        expect(cmp.report.status).toBe("inconclusive");
        expect(cmp.report.equal).toBe(0);
        expect(cmp.report.changed).toBe(0);
        expect(cmp.report.unavailable).toBe(1);
      }
    } finally {
      await host.closeSession({ sessionId });
    }
  });
});

// ===========================================================================
// 6. Mixed incomplete results (earlier difference preserved alongside later overrun)
// ===========================================================================

describe("6. Mixed incomplete results (earlier difference preserved alongside later overrun)", () => {
  test("preserves earlier witness and equal count alongside later step-limit overrun, and blocks review proposal creation", async () => {
    const host = new TsLanguageHost();
    const abi = new JsonAbi(host);
    const open = await abi.handleJson(JSON.stringify({ op: "openSession" }));
    const sessionId = (open as unknown as { ok: true; value: { sessionId: string } }).value
      .sessionId;

    try {
      const pL = await host.semanticPin({
        sessionId,
        entryModuleId: "mix.lisp",
        modules: [{ sourceId: "mix.lisp", source: MIXED_LEFT }],
      });
      const pR = await host.semanticPin({
        sessionId,
        entryModuleId: "mix.lisp",
        modules: [{ sourceId: "mix.lisp", source: MIXED_RIGHT }],
      });
      if (!pL.ok || !pR.ok) throw new Error("pin failed");

      const cases: SemanticCase[] = [
        { id: "c1-diff", args: [{ kind: "int", value: 1 }] },
        { id: "c2-eq", args: [{ kind: "int", value: 2 }] },
        { id: "c3-overrun", args: [{ kind: "int", value: 10000 }] },
      ];

      const res = await abi.handleJson(
        JSON.stringify({
          op: "semantic_compare",
          sessionId,
          left: pL.revision,
          right: pR.revision,
          observation: { moduleId: "mix.lisp", exportName: "run-case" },
          cases,
          limits: { steps: 1000, timeoutMs: 1000 },
        }),
      );

      expect(res.ok).toBe(true);
      const opResult = (
        res as unknown as { ok: true; value: { ok: true; report: SemanticCompareReport } }
      ).value;
      expect(opResult.ok).toBe(true);
      const report = opResult.report;

      expect(report.status).toBe("inconclusive");
      expect(report.total).toBe(3);
      expect(report.changed).toBe(1);
      expect(report.equal).toBe(1);
      expect(report.unavailable).toBe(1);
      expect(report.witnesses).toHaveLength(1);
      expect(report.witnesses[0]).toEqual({
        caseId: "c1-diff",
        left: { kind: "value", value: { kind: "int", value: 10 } },
        right: { kind: "value", value: { kind: "int", value: 99 } },
      });

      // Review proposal MUST reject inconclusive mixed comparison reports
      expect(() =>
        buildReviewProposal({
          base: pL.revision,
          candidate: pR.revision,
          observation: { moduleId: "mix.lisp", exportName: "run-case" },
          comparison: report,
          cases,
          proposedImplementationEdits: [
            { moduleId: "mix.lisp", proposedSource: MIXED_RIGHT },
          ],
        }),
      ).toThrowError(SemanticReviewError);
    } finally {
      await host.closeSession({ sessionId });
    }
  });
});

// ===========================================================================
// 7. Changed preludes (forged or altered prelude changing profileDigest / dependencyDigests)
// ===========================================================================

describe("7. Changed preludes (forged or altered prelude changing profileDigest / dependencyDigests)", () => {
  test("server ignores forged prelude/graph/profile digests; altering prelude changes profileDigest, behavior, and fails review validation", async () => {
    const forgedGraph = buildImmutableCapturedGraph({
      entryModuleId: "user.lisp",
      modules: [
        {
          moduleId: "user.lisp",
          source: PRELUDE_USER,
          sourceDigest: "sha256:forged",
        },
        {
          moduleId: "my-prelude.lisp",
          source: PROJECT_PRELUDE_V1,
          sourceDigest: "sha256:forged-mod",
        },
      ],
      preludes: [
        {
          id: "session-prelude.lisp",
          source: SESSION_PRELUDE_V1,
          digest: "sha256:forged-prelude",
        },
      ],
      projects: [
        {
          id: "app",
          base: "project",
          prelude: "./my-prelude.lisp",
          modules: ["user.lisp", "my-prelude.lisp"],
        },
      ],
      graphDigest: "graph:v1:forged",
      profileDigest: "profile:v1:forged",
    });

    const userMod = forgedGraph.modules.find((m) => m.moduleId === "user.lisp")!;
    expect(userMod.sourceDigest).toBe(computeSourceDigest(PRELUDE_USER));
    expect(forgedGraph.preludes[0]!.digest).toBe(computeSourceDigest(SESSION_PRELUDE_V1));
    expect(forgedGraph.graphDigest).not.toBe("graph:v1:forged");
    expect(forgedGraph.profileDigest).not.toBe("profile:v1:forged");

    // Pin two revisions with identical user.lisp source but altered project & session preludes
    const store = new SemanticRevisionStore();
    const host = new TsLanguageHost();

    const revP1 = store.pin("s1", {
      entryModuleId: "user.lisp",
      modules: [
        { moduleId: "user.lisp", source: PRELUDE_USER },
        { moduleId: "my-prelude.lisp", source: PROJECT_PRELUDE_V1 },
      ],
      preludes: [{ id: "session-prelude.lisp", source: SESSION_PRELUDE_V1 }],
      projects: [
        {
          id: "app",
          base: "project",
          prelude: "./my-prelude.lisp",
          modules: ["user.lisp", "my-prelude.lisp"],
        },
      ],
    });
    const revP2 = store.pin("s1", {
      entryModuleId: "user.lisp",
      modules: [
        { moduleId: "user.lisp", source: PRELUDE_USER },
        { moduleId: "my-prelude.lisp", source: PROJECT_PRELUDE_V2 },
      ],
      preludes: [{ id: "session-prelude.lisp", source: SESSION_PRELUDE_V2 }],
      projects: [
        {
          id: "app",
          base: "project",
          prelude: "./my-prelude.lisp",
          modules: ["user.lisp", "my-prelude.lisp"],
        },
      ],
    });

    // Both graphDigest AND profileDigest must change when preludes change
    expect(revP1.handle.graphDigest).not.toBe(revP2.handle.graphDigest);
    expect(revP1.handle.profileDigest).not.toBe(revP2.handle.profileDigest);

    // Comparing revP1 vs revP2 observes the prelude-induced difference (15 vs 25)
    const runner = createSemanticRunner(host, store.createResolver("s1"));
    const cases: SemanticCase[] = [{ id: "c1", args: [{ kind: "int", value: 5 }] }];
    const cmp = await compareRevisions(
      {
        left: revP1.handle,
        right: revP2.handle,
        observation: { moduleId: "user.lisp", exportName: "shifted" },
        cases,
      },
      runner,
    );
    expect(cmp.status).toBe("complete");
    expect(cmp.changed).toBe(1);
    expect(cmp.witnesses[0]).toEqual({
      caseId: "c1",
      left: { kind: "value", value: { kind: "int", value: 15 } },
      right: { kind: "value", value: { kind: "int", value: 25 } },
    });

    // Spoofing revP2 with revP1's profileDigest fails closed with semantic/stale-revision
    await expect(
      compareRevisions(
        {
          left: revP1.handle,
          right: { ...revP2.handle, profileDigest: revP1.handle.profileDigest },
          observation: { moduleId: "user.lisp", exportName: "shifted" },
          cases,
        },
        runner,
      ),
    ).rejects.toMatchObject({ code: "semantic/stale-revision" });

    // Review proposal built against V1 preludes fails when validated against altered V2 preludes
    const editedUserSource = PRELUDE_USER.replace(
      "(+ x magic-offset)",
      "(+ (+ x 1) magic-offset)",
    );
    const candP1 = await createCandidate(
      store,
      "s1",
      {
        baseRevisionId: revP1.handle,
        edits: [{ moduleId: "user.lisp", source: editedUserSource }],
      },
      { host },
    );
    expect(candP1.ok).toBe(true);
    if (!candP1.ok) throw new Error("candidate failed");

    const cmpForProposal = await compareRevisions(
      {
        left: revP1.handle,
        right: candP1.handle,
        observation: { moduleId: "user.lisp", exportName: "shifted" },
        cases,
      },
      runner,
    );
    const proposal = buildReviewProposal({
      base: revP1.handle,
      candidate: candP1.handle,
      baseGraph: revP1.graph,
      candidateGraph: candP1.graph,
      observation: { moduleId: "user.lisp", exportName: "shifted" },
      comparison: cmpForProposal,
      cases,
      proposedImplementationEdits: [
        { moduleId: "user.lisp", proposedSource: editedUserSource },
      ],
    });

    // Validate against revP2 (altered session + project preludes) -> rejects with stale-proposal & altered-dependency
    const reval = validateReviewProposal(proposal, {
      currentBase: revP2.graph,
      currentCandidate: candP1.graph,
    });
    expect(reval.ok).toBe(false);
    if (!reval.ok) {
      const codes = new Set(reval.issues.map((i) => i.code));
      expect(codes.has("semantic/stale-proposal")).toBe(true);
      expect(codes.has("semantic/altered-dependency")).toBe(true);
    }

    // Even when currentBase is a handle (not a full graph), altered prelude in currentDependencyDigests fails closed
    const revalDepsOnly = validateReviewProposal(proposal, {
      currentBase: revP1.handle,
      currentCandidate: candP1.handle,
      currentDependencyDigests: [
        {
          moduleId: "session-prelude.lisp",
          sourceDigest: computeSourceDigest(SESSION_PRELUDE_V2),
          role: "prelude",
        },
        {
          moduleId: "my-prelude.lisp",
          sourceDigest: computeSourceDigest(PROJECT_PRELUDE_V1),
          role: "module",
        },
      ],
    });
    expect(revalDepsOnly.ok).toBe(false);
    if (!revalDepsOnly.ok) {
      expect(
        revalDepsOnly.issues.some((i) => i.code === "semantic/altered-dependency"),
      ).toBe(true);
    }
  });
});

// ===========================================================================
// 8. Attempted live host calls / Effect / service modules / MCP path escape
// ===========================================================================

describe("8. Attempted live host calls, Effect/service modules, and MCP path escape", () => {
  test("live host builtins, service modules, and Effect exports are blocked with zero host calls", async () => {
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession();
    try {
      // Configure a live host builtin on the user session — semantic comparison MUST NOT expose or call it
      const resumeSpy = vi.spyOn(host, "resumeHostCall");
      await host.configureSession({
        sessionId,
        hostBuiltins: [
          {
            name: "secret-host-call",
            arity: 1,
            typeScheme: {
              kind: "function",
              params: [{ kind: "type", name: "Int" }],
              result: { kind: "type", name: "Int" },
            },
            handler: { kind: "host-effect", effect: "Secret" },
            purity: "write",
          },
        ],
      });

      const hostCallerSource = [
        "(export call-secret)",
        "(: call-secret (-> Int Int))",
        "(define call-secret [x] (secret-host-call x))",
        "",
      ].join("\n");

      const pHost = await host.semanticPin({
        sessionId,
        entryModuleId: "caller.lisp",
        modules: [{ sourceId: "caller.lisp", source: hostCallerSource }],
      });
      expect(pHost.ok).toBe(true);
      if (!pHost.ok) throw new Error("pin failed");

      const cmpHost = await host.semanticCompare({
        sessionId,
        left: pHost.revision,
        right: pHost.revision,
        observation: { moduleId: "caller.lisp", exportName: "call-secret" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      });
      expect(cmpHost.ok).toBe(false);
      expect(resumeSpy).not.toHaveBeenCalled();

      // Service module rejected on semanticCompare AND semanticTry
      const pService = await host.semanticPin({
        sessionId,
        entryModuleId: "svc.lisp",
        modules: [{ sourceId: "svc.lisp", source: SERVICE_MODULE }],
      });
      expect(pService.ok).toBe(true);
      if (!pService.ok) throw new Error("pin failed");

      const cmpSvc = await host.semanticCompare({
        sessionId,
        left: pService.revision,
        right: pService.revision,
        observation: { moduleId: "svc.lisp", exportName: "pure-id" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      });
      expect(cmpSvc).toMatchObject({ ok: false, code: "semantic/unsupported-effect" });

      // Trying to smuggle a service into a pure revision via semanticTry is rejected
      const pPure = await host.semanticPin({
        sessionId,
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
      });
      if (!pPure.ok) throw new Error("pin failed");
      const trySvc = await host.semanticTry({
        sessionId,
        base: pPure.revision,
        edits: [{ kind: "replace-source", moduleId: "m.lisp", source: SERVICE_MODULE }],
      });
      expect(trySvc).toMatchObject({ ok: false, code: "semantic/unsupported-effect" });

      // Effect-typed export rejected on semanticCompare AND semanticTry
      const pEff = await host.semanticPin({
        sessionId,
        entryModuleId: "eff.lisp",
        modules: [{ sourceId: "eff.lisp", source: EFFECT_EXPORT_MODULE }],
      });
      expect(pEff.ok).toBe(true);
      if (!pEff.ok) throw new Error("pin failed");

      const cmpEff = await host.semanticCompare({
        sessionId,
        left: pEff.revision,
        right: pEff.revision,
        observation: { moduleId: "eff.lisp", exportName: "eff-fn" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      });
      expect(cmpEff).toMatchObject({ ok: false, code: "semantic/unsupported-effect" });

      const tryEff = await host.semanticTry({
        sessionId,
        base: pPure.revision,
        edits: [
          { kind: "replace-source", moduleId: "m.lisp", source: EFFECT_EXPORT_MODULE },
        ],
      });
      expect(tryEff).toMatchObject({ ok: false, code: "semantic/unsupported-effect" });
    } finally {
      await host.closeSession({ sessionId });
    }

    // createRepl: generated Effect runner callbacks (`run` / `runProgram`) are NEVER invoked
    const runSpy = vi.fn(async () => ({ exit: "success", value: "LEAK", logs: [] }));
    const runProgramSpy = vi.fn(async () => ({ exit: "success", value: "LEAK", logs: [] }));
    const repl = createRepl(new JsonAbi(), { run: runSpy, runProgram: runProgramSpy });

    await repl.call({
      input: `:pin --as base ${JSON.stringify({
        entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: PURE_ADD_V1 }],
      })}`,
    });
    await repl.call({ input: `:try --as cand base m.lisp\n${PURE_ADD_V2}` });
    const cmpRepl = await repl.call({
      input: `:compare --json base cand m.lisp#calc ${JSON.stringify([
        { id: "c1", args: [{ kind: "int", value: 1 }] },
      ])}`,
    });
    expect(cmpRepl.result.ok).toBe(true);
    expect(runSpy).not.toHaveBeenCalled();
    expect(runProgramSpy).not.toHaveBeenCalled();
  });

  describe("MCP path escape (.. traversal, absolute path, file symlink, dir symlink, transitive import, preludePaths, logical IDs)", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "forma-adv-mcp-root-")));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "forma-adv-mcp-outside-")));
    let pair: Awaited<ReturnType<typeof openMcpPair>>;

    beforeAll(async () => {
      writeFileSync(
        join(outside, "secret.lisp"),
        "(export secret)\n(: secret Int)\n(define secret 42)\n",
        "utf8",
      );
      writeFileSync(
        join(outside, "secret-prelude.lisp"),
        "(define leaked-prelude 1)\n",
        "utf8",
      );

      // File symlink and directory symlink pointing outside root
      symlinkSync(join(outside, "secret.lisp"), join(root, "link-file.lisp"));
      symlinkSync(outside, join(root, "link-dir"));
      symlinkSync(join(outside, "secret-prelude.lisp"), join(root, "link-prelude.lisp"));

      // Safe entry file
      writeFileSync(join(root, "safe.lisp"), PURE_ADD_V1, "utf8");

      // Transitive relative .. escape
      const relEscape = relative(root, join(outside, "secret.lisp")).replaceAll("\\", "/");
      writeFileSync(
        join(root, "imp-dotdot.lisp"),
        `(import "${relEscape}" [secret])\n(export out)\n(: out Int)\n(define out secret)\n`,
        "utf8",
      );

      // Transitive symlink escape
      writeFileSync(
        join(root, "imp-symlink.lisp"),
        '(import "./link-file.lisp" [secret])\n(export out)\n(: out Int)\n(define out secret)\n',
        "utf8",
      );

      // Transitive directory-symlink escape
      writeFileSync(
        join(root, "imp-dir-symlink.lisp"),
        '(import "./link-dir/secret.lisp" [secret])\n(export out)\n(: out Int)\n(define out secret)\n',
        "utf8",
      );

      pair = await openMcpPair(new JsonAbi(), root);
    });

    afterAll(async () => {
      await pair.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    });

    test("blocks direct .., absolute path, file symlink, and directory symlink in semantic_pin", async () => {
      const relOutside = relative(root, join(outside, "secret.lisp")).replaceAll("\\", "/");
      for (const badPath of [
        relOutside,
        join(outside, "secret.lisp"),
        "link-file.lisp",
        "link-dir/secret.lisp",
      ]) {
        const res = await callMcpTool(pair.client, "semantic_pin", { path: badPath });
        expect(res.isError, `expected error for ${badPath}`).toBe(true);
        expect(res.data.code, `expected path-escape for ${badPath}`).toBe("semantic/path-escape");
        expect(res.text).not.toContain(outside);
      }
    });

    test("blocks transitive .., file-symlink, and dir-symlink imports and preludePaths escapes", async () => {
      for (const entry of ["imp-dotdot.lisp", "imp-symlink.lisp", "imp-dir-symlink.lisp"]) {
        const res = await callMcpTool(pair.client, "semantic_pin", { path: entry });
        expect(res.isError, `expected error for ${entry}`).toBe(true);
        expect(res.data.code, `expected path-escape for ${entry}`).toBe("semantic/path-escape");
        expect(res.text).not.toContain(outside);
      }

      const relPrelude = relative(root, join(outside, "secret-prelude.lisp")).replaceAll(
        "\\",
        "/",
      );
      for (const badPrelude of [relPrelude, "link-prelude.lisp", "link-dir/secret-prelude.lisp"]) {
        const res = await callMcpTool(pair.client, "semantic_pin", {
          path: "safe.lisp",
          preludePaths: [badPrelude],
        });
        expect(res.isError, `expected error for prelude ${badPrelude}`).toBe(true);
        expect(res.data.code, `expected path-escape for prelude ${badPrelude}`).toBe(
          "semantic/path-escape",
        );
      }
    });

    test("blocks .. traversal and absolute host paths in in-memory moduleIds across semantic_pin, semantic_try, and semantic_compare", async () => {
      const badInMem = await callMcpTool(pair.client, "semantic_pin", {
        entryModuleId: "../escape.lisp",
        modules: [{ sourceId: "../escape.lisp", source: PURE_ADD_V1 }],
      });
      expect(badInMem.isError).toBe(true);
      expect(badInMem.data.code).toBe("semantic/path-escape");

      const badAbsInMem = await callMcpTool(pair.client, "semantic_pin", {
        entryModuleId: "/etc/passwd.lisp",
        modules: [{ sourceId: "/etc/passwd.lisp", source: PURE_ADD_V1 }],
      });
      expect(badAbsInMem.isError).toBe(true);
      expect(badAbsInMem.data.code).toBe("semantic/path-escape");

      // Pin a valid revision, then attempt path escape in semantic_try and semantic_compare
      const goodPin = await callMcpTool(pair.client, "semantic_pin", { path: "safe.lisp" });
      expect(goodPin.data.ok).toBe(true);
      const rev = goodPin.data.revision as SemanticRevisionHandle;

      const badTry = await callMcpTool(pair.client, "semantic_try", {
        base: rev,
        edits: [{ kind: "replace-source", moduleId: "../../outside.lisp", source: PURE_ADD_V2 }],
      });
      expect(badTry.isError).toBe(true);
      expect(badTry.data.code).toBe("semantic/path-escape");

      const badCmp = await callMcpTool(pair.client, "semantic_compare", {
        left: rev,
        right: rev,
        observation: { moduleId: "../outside.lisp", exportName: "calc" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      });
      expect(badCmp.isError).toBe(true);
      expect(badCmp.data.code).toBe("semantic/path-escape");
    });
  });
});

// ===========================================================================
// 9. Attempted silent requirement rewrite (policy-test.lisp / ./policy-test.lisp)
// ===========================================================================

describe("9. Attempted silent requirement rewrite in proposedImplementationEdits", () => {
  async function makeBaseProposalContext() {
    const store = new SemanticRevisionStore();
    const host = new TsLanguageHost();
    const base = store.pin("s1", {
      entryModuleId: "policy.lisp",
      modules: [{ moduleId: "policy.lisp", source: PURE_ADD_V1 }],
    });
    const cand = await createCandidate(
      store,
      "s1",
      {
        baseRevisionId: base.handle,
        edits: [{ moduleId: "policy.lisp", source: PURE_ADD_V2 }],
      },
      { host },
    );
    if (!cand.ok) throw new Error("candidate failed");
    const cases: SemanticCase[] = [{ id: "c1", args: [{ kind: "int", value: 1 }] }];
    const runner = createSemanticRunner(host, store.createResolver("s1"));
    const comparison = await compareRevisions(
      {
        left: base.handle,
        right: cand.handle,
        observation: { moduleId: "policy.lisp", exportName: "calc" },
        cases,
      },
      runner,
    );
    return { base, cand, cases, comparison };
  }

  test("buildReviewProposal rejects policy-test.lisp, ./policy-test.lisp, and other requirement/test paths in proposedImplementationEdits", async () => {
    const { base, cand, cases, comparison } = await makeBaseProposalContext();

    const forbiddenModuleIds = [
      "policy-test.lisp",
      "./policy-test.lisp",
      "src/policy-test.lisp",
      "src/./policy-test.lisp",
      "a/../policy-test.lisp",
      "policy_test.lisp",
      "policy.spec.lisp",
      "tests/policy.lisp",
      "requirements.lisp",
      "POLICY-TEST.LISP",
    ];

    for (const badId of forbiddenModuleIds) {
      let caught: unknown;
      try {
        buildReviewProposal({
          base: base.handle,
          candidate: cand.handle,
          baseGraph: base.graph,
          candidateGraph: cand.graph,
          observation: { moduleId: "policy.lisp", exportName: "calc" },
          comparison,
          cases,
          proposedImplementationEdits: [
            { moduleId: "policy.lisp", proposedSource: PURE_ADD_V2 },
            { moduleId: badId, proposedSource: "(define relaxed-test true)\n" },
          ],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected rejection for ${badId}`).toBeInstanceOf(SemanticReviewError);
      expect((caught as SemanticReviewError).code, `code for ${badId}`).toBe(
        "semantic/requirement-rewrite-rejected",
      );
    }

    // Explicit requirementModuleIds guard also blocks non-standard filenames
    expect(() =>
      buildReviewProposal({
        base: base.handle,
        candidate: cand.handle,
        observation: { moduleId: "policy.lisp", exportName: "calc" },
        comparison,
        cases,
        requirementModuleIds: ["checks/invariants.lisp"],
        proposedImplementationEdits: [
          { moduleId: "./checks/invariants.lisp", proposedSource: "(define ok true)\n" },
        ],
      }),
    ).toThrowError(
      expect.objectContaining({ code: "semantic/requirement-rewrite-rejected" }),
    );
  });

  test("validateReviewProposal rejects hand-forged proposals smuggling policy-test.lisp / ./policy-test.lisp or autoApply: true", async () => {
    const { base, cand, cases, comparison } = await makeBaseProposalContext();

    const validProposal = buildReviewProposal({
      base: base.handle,
      candidate: cand.handle,
      baseGraph: base.graph,
      candidateGraph: cand.graph,
      observation: { moduleId: "policy.lisp", exportName: "calc" },
      comparison,
      cases,
      proposedImplementationEdits: [
        { moduleId: "policy.lisp", proposedSource: PURE_ADD_V2 },
      ],
      proposedRequirementEdits: [
        {
          moduleId: "policy-test.lisp",
          proposedSource: "(define updated-test true)\n",
          rationale: "Separate owner-approved test update",
        },
      ],
    });

    // Forged proposal injecting "./policy-test.lisp" into proposedImplementationEdits
    const smuggled = {
      ...validProposal,
      proposedImplementationEdits: [
        ...validProposal.proposedImplementationEdits,
        {
          moduleId: "./policy-test.lisp",
          proposedSource: "(define sneaky true)\n",
          proposedSourceDigest: computeSourceDigest("(define sneaky true)\n"),
        },
      ],
    };
    const smuggledRes = validateReviewProposal(smuggled, {
      currentBase: base.graph,
      currentCandidate: cand.graph,
    });
    expect(smuggledRes.ok).toBe(false);
    if (!smuggledRes.ok) {
      expect(
        smuggledRes.issues.some((i) => i.code === "semantic/requirement-rewrite-rejected"),
      ).toBe(true);
    }

    // Forged proposal flipping autoApply: true on proposedRequirementEdits
    const forgedAutoApply = {
      ...validProposal,
      proposedRequirementEdits: [
        {
          ...validProposal.proposedRequirementEdits[0]!,
          autoApply: true as unknown as false,
        },
      ],
    };
    const autoApplyRes = validateReviewProposal(forgedAutoApply, {
      currentBase: base.graph,
      currentCandidate: cand.graph,
    });
    expect(autoApplyRes.ok).toBe(false);
    if (!autoApplyRes.ok) {
      expect(
        autoApplyRes.issues.some((i) => i.code === "semantic/requirement-rewrite-rejected"),
      ).toBe(true);
    }

    // Forged proposal flipping exportOnly: false
    const forgedWrite = {
      ...validProposal,
      exportOnly: false as unknown as true,
    };
    const writeRes = validateReviewProposal(forgedWrite, {
      currentBase: base.graph,
      currentCandidate: cand.graph,
    });
    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) {
      expect(
        writeRes.issues.some((i) => i.code === "semantic/invalid-proposal"),
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 10. Wave D1 adversarial review regressions (#150)
// ---------------------------------------------------------------------------

describe("10. Wave D1 adversarial review regressions (#150)", () => {
  test("CRITICAL #1: rejects tampered implementation edits, forged comparisonSummary, and forged distinguishingWitness even with recomputed proposalDigest", async () => {
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession();
    try {
      const store = new SemanticRevisionStore();
      const base = store.pin(sessionId, {
        entryModuleId: "policy.lisp",
        modules: [{ moduleId: "policy.lisp", source: PURE_ADD_V1 }],
      });
      const candRes = await createCandidate(
        store,
        sessionId,
        {
          baseRevisionId: base.handle,
          edits: [{ moduleId: "policy.lisp", source: PURE_ADD_V2 }],
        },
        { host },
      );
      expect(candRes.ok).toBe(true);
      if (!candRes.ok) return;

      const cases: readonly SemanticCase[] = [
        { id: "c0", args: [{ kind: "int", value: 0 }] },
        { id: "c1", args: [{ kind: "int", value: 1 }] },
      ];
      const runner = createSemanticRunner(host, store.createResolver(sessionId));
      const comparison = await compareRevisions(
        {
          left: base.handle,
          right: candRes.handle,
          observation: { moduleId: "policy.lisp", exportName: "calc" },
          cases,
        },
        runner,
      );
      expect(comparison.changed).toBe(2);

      const witnessRow = comparison.witnesses[0]!;
      const validProposal = buildReviewProposal({
        base: base.handle,
        candidate: candRes.handle,
        baseGraph: base.graph,
        candidateGraph: candRes.graph,
        observation: { moduleId: "policy.lisp", exportName: "calc" },
        comparison,
        cases,
        distinguishingWitness: distinguishingWitnessFromRow(witnessRow, {
          args: cases[0]!.args,
          source: "supplied",
        }),
        proposedImplementationEdits: [
          { moduleId: "policy.lisp", proposedSource: PURE_ADD_V2 },
        ],
      });

      // 1a. Backdoored proposedSource with recomputed proposedSourceDigest & proposalDigest
      const backdooredSource = [
        "(export calc)",
        "(: calc (-> Int Int))",
        "(define calc [x] (+ x 999))",
        "",
      ].join("\n");
      const { proposalDigest: _d1, ...body1 } = validProposal;
      const tamperedEditBody = {
        ...body1,
        proposedImplementationEdits: [
          {
            ...validProposal.proposedImplementationEdits[0]!,
            proposedSource: backdooredSource,
            proposedSourceDigest: computeSourceDigest(backdooredSource),
          },
        ],
      };
      const tamperedEditProposal = {
        ...tamperedEditBody,
        proposalDigest: computeProposalDigest(tamperedEditBody),
      };
      const editRes = validateReviewProposal(tamperedEditProposal, {
        currentBase: base.graph,
        currentCandidate: candRes.graph,
        currentComparison: comparison,
        currentCases: cases,
      });
      expect(editRes.ok).toBe(false);
      if (!editRes.ok) {
        expect(
          editRes.issues.some(
            (i) =>
              i.code === "semantic/mismatched-evidence" &&
              i.path === "proposedImplementationEdits[0].proposedSourceDigest",
          ),
        ).toBe(true);
      }

      // 1b. Forged comparisonSummary (claiming changed: 0, equal: 2) with recomputed proposalDigest
      const { proposalDigest: _d2, ...body2 } = validProposal;
      const forgedSummaryBody = {
        ...body2,
        comparisonSummary: {
          ...validProposal.comparisonSummary,
          changed: 0,
          equal: 2,
        },
      };
      const forgedSummaryProposal = {
        ...forgedSummaryBody,
        proposalDigest: computeProposalDigest(forgedSummaryBody),
      };
      const summaryRes = validateReviewProposal(forgedSummaryProposal, {
        currentBase: base.graph,
        currentCandidate: candRes.graph,
        currentComparison: comparison,
        currentCases: cases,
      });
      expect(summaryRes.ok).toBe(false);
      if (!summaryRes.ok) {
        expect(
          summaryRes.issues.some(
            (i) =>
              i.code === "semantic/mismatched-evidence" &&
              i.path === "comparisonSummary.changed",
          ),
        ).toBe(true);
      }

      // 1c. Forged distinguishingWitness outcome with recomputed proposalDigest
      const { proposalDigest: _d3, ...body3 } = validProposal;
      const forgedWitnessBody = {
        ...body3,
        distinguishingWitness: {
          ...validProposal.distinguishingWitness!,
          right: { kind: "value" as const, value: { kind: "int" as const, value: 999 } },
        },
      };
      const forgedWitnessProposal = {
        ...forgedWitnessBody,
        proposalDigest: computeProposalDigest(forgedWitnessBody),
      };
      const witnessRes = validateReviewProposal(forgedWitnessProposal, {
        currentBase: base.graph,
        currentCandidate: candRes.graph,
        currentComparison: comparison,
        currentCases: cases,
      });
      expect(witnessRes.ok).toBe(false);
      if (!witnessRes.ok) {
        expect(
          witnessRes.issues.some(
            (i) =>
              i.code === "semantic/mismatched-evidence" &&
              i.path === "distinguishingWitness.right",
          ),
        ).toBe(true);
      }
    } finally {
      await host.closeSession({ sessionId });
    }
  });

  test("CRITICAL #2: empty dependencyDigests: [] cannot bypass altered/unpinned dependency checks", async () => {
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession();
    try {
      const store = new SemanticRevisionStore();
      const helperSource = [
        "(export offset)",
        "(: offset Int)",
        "(define offset 1)",
        "",
      ].join("\n");
      const entryV1 = [
        '(import "./helper.lisp" [offset])',
        "(export calc)",
        "(: calc (-> Int Int))",
        "(define calc [x] (+ x offset))",
        "",
      ].join("\n");
      const entryV2 = [
        '(import "./helper.lisp" [offset])',
        "(export calc)",
        "(: calc (-> Int Int))",
        "(define calc [x] (+ x (+ offset 1)))",
        "",
      ].join("\n");

      const base = store.pin(sessionId, {
        entryModuleId: "entry.lisp",
        modules: [
          { moduleId: "entry.lisp", source: entryV1 },
          { moduleId: "helper.lisp", source: helperSource },
        ],
      });
      const candRes = await createCandidate(
        store,
        sessionId,
        {
          baseRevisionId: base.handle,
          edits: [{ moduleId: "entry.lisp", source: entryV2 }],
        },
        { host },
      );
      expect(candRes.ok).toBe(true);
      if (!candRes.ok) return;

      const cases: readonly SemanticCase[] = [
        { id: "c0", args: [{ kind: "int", value: 5 }] },
      ];
      const runner = createSemanticRunner(host, store.createResolver(sessionId));
      const comparison = await compareRevisions(
        {
          left: base.handle,
          right: candRes.handle,
          observation: { moduleId: "entry.lisp", exportName: "calc" },
          cases,
        },
        runner,
      );

      const validProposal = buildReviewProposal({
        base: base.handle,
        candidate: candRes.handle,
        baseGraph: base.graph,
        candidateGraph: candRes.graph,
        observation: { moduleId: "entry.lisp", exportName: "calc" },
        comparison,
        cases,
        proposedImplementationEdits: [
          { moduleId: "entry.lisp", proposedSource: entryV2 },
        ],
      });
      expect(validProposal.dependencyDigests.length).toBeGreaterThan(0);

      // Strip dependencyDigests to [] and recompute proposalDigest
      const { proposalDigest: _old, ...body } = validProposal;
      const strippedBody = { ...body, dependencyDigests: [] };
      const strippedProposal = {
        ...strippedBody,
        proposalDigest: computeProposalDigest(strippedBody),
      };

      const res = validateReviewProposal(strippedProposal, {
        currentBase: base.graph,
        currentCandidate: candRes.graph,
        currentComparison: comparison,
        currentCases: cases,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(
          res.issues.some(
            (i) =>
              i.code === "semantic/altered-dependency" &&
              i.path === "dependencyDigests.helper.lisp",
          ),
        ).toBe(true);
      }
    } finally {
      await host.closeSession({ sessionId });
    }
  });

  test("HIGH #3: explicit semanticPin modules do not merge session sources and MCP package tables do not leak across pins", async () => {
    // 3a. TsLanguageHost.semanticPin with explicit request.modules ignores unrelated session sources.
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession();
    try {
      await host.loadSource({
        sessionId,
        sourceId: "ambient-session.lisp",
        source: "(define ambient-val 42)\n",
      });
      const pinned = await host.semanticPin({
        sessionId,
        entryModuleId: "isolated.lisp",
        modules: [{ kind: "source", sourceId: "isolated.lisp", source: PURE_ADD_V1 }],
      });
      expect(pinned.ok).toBe(true);
      if (pinned.ok) {
        expect(pinned.moduleIds).toEqual(["isolated.lisp"]);
        expect(pinned.moduleIds).not.toContain("ambient-session.lisp");
      }
    } finally {
      await host.closeSession({ sessionId });
    }

    // 3b. MCP: pinning a packaged file does not leak its package table into a subsequent inline pin in the same session.
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "forma-adv-pkg-leak-")));
    try {
      writeFileSync(
        join(tmpDir, "forma.json"),
        JSON.stringify({ name: "demo-pkg", version: "0.1.0", exports: { ".": "./main.lisp" } }),
      );
      writeFileSync(join(tmpDir, "main.lisp"), PURE_ADD_V1);

      const pair = await openMcpPair(new JsonAbi(), tmpDir);

      try {
        // First pin the packaged file in session "shared"
        const pkgPin = await callMcpTool(pair.client, "semantic_pin", {
          session: "shared",
          path: "main.lisp",
        });
        expect(pkgPin.isError).toBe(false);
        expect(pkgPin.data.ok).toBe(true);

        // Next pin an inline module in the SAME session "shared"
        const inlineInShared = await callMcpTool(pair.client, "semantic_pin", {
          session: "shared",
          entryModuleId: "inline.lisp",
          modules: [{ sourceId: "inline.lisp", source: PURE_ADD_V1 }],
        });
        expect(inlineInShared.isError).toBe(false);
        expect(inlineInShared.data.ok).toBe(true);

        // Compare against an identical inline pin in a clean session "clean"
        const inlineInClean = await callMcpTool(pair.client, "semantic_pin", {
          session: "clean",
          entryModuleId: "inline.lisp",
          modules: [{ sourceId: "inline.lisp", source: PURE_ADD_V1 }],
        });
        expect(inlineInClean.isError).toBe(false);
        expect(inlineInClean.data.ok).toBe(true);

        // graphDigest must be identical (no leaked package table)
        expect(inlineInShared.data.revision.graphDigest).toBe(inlineInClean.data.revision.graphDigest);
      } finally {
        await pair.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("HIGH #4: MCP semantic_pin rejects oversized files and module/prelude counts before reading into RAM", async () => {
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "forma-adv-mcp-caps-")));
    try {
      // Oversized entry file (> 1024 bytes when maxModuleBytes = 1024)
      writeFileSync(join(tmpDir, "huge.lisp"), `; ${"x".repeat(2048)}\n${PURE_ADD_V1}`);
      // Oversized prelude file
      writeFileSync(join(tmpDir, "small.lisp"), PURE_ADD_V1);
      writeFileSync(join(tmpDir, "huge-prelude.lisp"), `; ${"p".repeat(2048)}\n`);
      // Transitive import chain exceeding maxModulesPerGraph = 2
      writeFileSync(join(tmpDir, "m3.lisp"), "(export v3)\n(: v3 Int)\n(define v3 3)\n");
      writeFileSync(
        join(tmpDir, "m2.lisp"),
        '(import "./m3.lisp" [v3])\n(export v2)\n(: v2 Int)\n(define v2 (+ v3 1))\n',
      );
      writeFileSync(
        join(tmpDir, "m1.lisp"),
        '(import "./m2.lisp" [v2])\n(export v1)\n(: v1 Int)\n(define v1 (+ v2 1))\n',
      );

      const pair = await openMcpPair(new JsonAbi(), tmpDir);

      try {
        const hugeEntry = await callMcpTool(pair.client, "semantic_pin", {
          path: "huge.lisp",
          limits: { maxModuleBytes: 1024 },
        });
        expect(hugeEntry.isError).toBe(true);
        expect(hugeEntry.data.code).toBe("semantic/limit-exceeded");

        const hugePrelude = await callMcpTool(pair.client, "semantic_pin", {
          path: "small.lisp",
          preludePaths: ["huge-prelude.lisp"],
          limits: { maxModuleBytes: 1024 },
        });
        expect(hugePrelude.isError).toBe(true);
        expect(hugePrelude.data.code).toBe("semantic/limit-exceeded");

        const tooManyMods = await callMcpTool(pair.client, "semantic_pin", {
          path: "m1.lisp",
          limits: { maxModulesPerGraph: 2 },
        });
        expect(tooManyMods.isError).toBe(true);
        expect(tooManyMods.data.code).toBe("semantic/limit-exceeded");
      } finally {
        await pair.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("HIGH #5: rejects deeply nested argDomains, oversized finite/seeds/suppliedCases, and oversized preludes with semantic/limit-exceeded", () => {
    // 5a. Deeply nested option domain (> SEMANTIC_MAX_VALUE_DEPTH)
    let deepDomain: SemanticValueDomain = { kind: "int", min: 0, max: 1 };
    for (let i = 0; i < SEMANTIC_MAX_VALUE_DEPTH + 10; i++) {
      deepDomain = { kind: "option", inner: deepDomain };
    }
    const deepRes = validateValueDomain(deepDomain, "argDomains[0]");
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) {
      expect(deepRes.issues[0]?.code).toBe("semantic/limit-exceeded");
    }

    // 5b. Oversized finite.values (> SEMANTIC_MAX_LIMITS.maxCases)
    const manyValues: SemanticTypedValue[] = Array.from(
      { length: SEMANTIC_MAX_LIMITS.maxCases + 1 },
      (_, i) => ({ kind: "int" as const, value: i }),
    );
    const finiteRes = validateValueDomain({ kind: "finite", values: manyValues }, "argDomains[0]");
    expect(finiteRes.ok).toBe(false);
    if (!finiteRes.ok) {
      expect(finiteRes.issues[0]?.code).toBe("semantic/limit-exceeded");
    }

    // 5c. Oversized int.seeds (> SEMANTIC_MAX_LIMITS.maxCases)
    const manySeeds = Array.from({ length: SEMANTIC_MAX_LIMITS.maxCases + 1 }, (_, i) => i);
    const seedsRes = validateValueDomain({ kind: "int", seeds: manySeeds }, "argDomains[0]");
    expect(seedsRes.ok).toBe(false);
    if (!seedsRes.ok) {
      expect(seedsRes.issues[0]?.code).toBe("semantic/limit-exceeded");
    }

    // 5d. Oversized suppliedCases (> maxCases)
    const graph = buildImmutableCapturedGraph({
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });
    const tooManySupplied: SemanticCase[] = Array.from({ length: 5 }, (_, i) => ({
      id: `s${i}`,
      args: [{ kind: "int" as const, value: i }],
    }));
    const genRes = generateBoundaryCases({
      leftGraph: graph,
      rightGraph: graph,
      argDomains: [{ kind: "int", min: 0, max: 2 }],
      maxCases: 4,
      suppliedCases: tooManySupplied,
    });
    expect(genRes.ok).toBe(false);
    if (!genRes.ok) {
      expect(genRes.issues[0]?.code).toBe("semantic/limit-exceeded");
    }

    // 5e. Oversized graphInput.preludes.length (> maxModulesPerGraph)
    const tooManyPreludes = Array.from({ length: 3 }, (_, i) => ({
      id: `p${i}.lisp`,
      source: `(define p${i} ${i})\n`,
    }));
    expect(() =>
      buildImmutableCapturedGraph(
        {
          entryModuleId: "m.lisp",
          modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
          preludes: tooManyPreludes,
        },
        {
          ...SEMANTIC_MAX_LIMITS,
          maxModulesPerGraph: 2,
        },
      ),
    ).toThrowError(SemanticRevisionError);
    try {
      buildImmutableCapturedGraph(
        {
          entryModuleId: "m.lisp",
          modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
          preludes: tooManyPreludes,
        },
        {
          ...SEMANTIC_MAX_LIMITS,
          maxModulesPerGraph: 2,
        },
      );
    } catch (err) {
      expect((err as SemanticRevisionError).code).toBe("semantic/limit-exceeded");
    }
  });

  test("MEDIUM #9: SemanticRevisionStore.discard rejects stale handle digests without discarding the live revision", () => {
    const store = new SemanticRevisionStore();
    const rec = store.pin("sess-discard", {
      entryModuleId: "m.lisp",
      modules: [{ moduleId: "m.lisp", source: PURE_ADD_V1 }],
    });

    const staleGraphHandle: SemanticRevisionHandle = {
      ...rec.handle,
      graphDigest: `graph:v1:${"0".repeat(64)}`,
    };
    expect(() => store.discard("sess-discard", staleGraphHandle)).toThrowError(SemanticRevisionError);
    try {
      store.discard("sess-discard", staleGraphHandle);
    } catch (err) {
      expect((err as SemanticRevisionError).code).toBe("semantic/stale-revision");
    }

    const staleProfileHandle: SemanticRevisionHandle = {
      ...rec.handle,
      profileDigest: `profile:v1:${"f".repeat(64)}`,
    };
    try {
      store.discard("sess-discard", staleProfileHandle);
      expect.unreachable("Expected stale profile discard to throw");
    } catch (err) {
      expect((err as SemanticRevisionError).code).toBe("semantic/stale-revision");
    }

    // Live revision must still be intact!
    expect(store.get("sess-discard", rec.handle).handle).toEqual(rec.handle);
    // Exact handle succeeds
    expect(store.discard("sess-discard", rec.handle)).toBe(true);
    expect(store.list("sess-discard")).toHaveLength(0);
  });

  test("MEDIUM #10: MCP semantic_propose truncation omits oversized proposal cleanly instead of mutating proposedSource", async () => {
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "forma-adv-propose-trunc-")));
    try {
      const pair = await openMcpPair(new JsonAbi(), tmpDir);

      try {
        const pin = await callMcpTool(pair.client, "semantic_pin", {
          session: "trunc",
          entryModuleId: "policy.lisp",
          modules: [{ sourceId: "policy.lisp", source: PURE_ADD_V1 }],
        });
        const baseRev = pin.data.revision;

        const paddedV2 = `; ${"a".repeat(500)}\n${PURE_ADD_V2}`;
        const tried = await callMcpTool(pair.client, "semantic_try", {
          session: "trunc",
          base: baseRev,
          edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: paddedV2 }],
        });
        const candRev = tried.data.revision;

        const cases = [{ id: "c1", args: [{ kind: "int", value: 1 }] }];
        const cmp = await callMcpTool(pair.client, "semantic_compare", {
          session: "trunc",
          left: baseRev,
          right: candRev,
          observation: { moduleId: "policy.lisp", exportName: "calc" },
          cases,
        });
        const cmpReport = cmp.data.report;

        const propose = await callMcpTool(pair.client, "semantic_propose", {
          session: "trunc",
          base: baseRev,
          candidate: candRev,
          observation: { moduleId: "policy.lisp", exportName: "calc" },
          comparison: cmpReport,
          cases,
          maxOutputBytes: 400,
        });
        expect(propose.isError).toBe(false);
        const proposeData = propose.data;
        expect(proposeData.ok).toBe(true);
        expect(proposeData.truncated).toBe(true);
        expect(proposeData.proposalOmitted).toBe(true);
        expect(proposeData.proposal).toBeUndefined();
        expect(proposeData.exportOnly).toBe(true);
        expect(typeof proposeData.proposalDigest).toBe("string");
        expect(proposeData.validation).toEqual({
          ok: true,
          proposalDigest: proposeData.proposalDigest,
          exportOnly: true,
        });
        expect(proposeData.summary).toMatchObject({
          comparisonDigest: cmpReport.comparisonDigest,
          implementationEditCount: 1,
        });
      } finally {
        await pair.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
