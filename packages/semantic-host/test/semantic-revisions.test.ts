import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SemanticHost as TsLanguageHost } from "../src/ts-host.js";
import { compareRevisions } from "@forma-language/semantic";
import {
  SEMANTIC_GRAPH_DIGEST_PREFIX,
  SEMANTIC_PROFILE_DIGEST_PREFIX,
  type SemanticCase,
  type SemanticObservation,
} from "@forma-language/semantic";
import { createCandidate } from "../src/semantic/index.js";
import {
  SemanticRevisionError,
  SemanticRevisionStore,
  computeSourceDigest,
  type PinGraphInput,
} from "../src/semantic/revisions.js";
import { createSemanticRunner } from "../src/semantic/index.js";
import {
  createExpenseCases,
  loadExpenseGraph,
} from "./semantic-fixtures/expense-oracle.js";
import {
  SHIPPING_EXPECTED_CHANGED_CASE_IDS,
  createShippingCases,
  loadShippingGraph,
} from "./semantic-fixtures/shipping-oracle.js";

const EXPENSE_OBSERVATION: SemanticObservation = {
  moduleId: "observe.lisp",
  exportName: "observe-alice-sample",
};

const SHIPPING_OBSERVATION: SemanticObservation = {
  moduleId: "quote.lisp",
  exportName: "quote-shipping",
};

function expensePinInput(revision: "base" | "candidate-a" | "candidate-b"): PinGraphInput {
  const mods = loadExpenseGraph(revision);
  return {
    entryModuleId: "observe.lisp",
    modules: mods.map((m) => ({
      moduleId: m.sourceId,
      source: m.source,
      imports:
        m.sourceId === "observe.lisp"
          ? [{ specifier: "./policy.lisp", resolvedModuleId: "policy.lisp" }]
          : [],
    })),
  };
}

function shippingPinInput(revision: "base" | "raised-threshold"): PinGraphInput {
  const mods = loadShippingGraph(revision);
  return {
    entryModuleId: "quote.lisp",
    modules: mods.map((m) => ({
      moduleId: m.sourceId,
      source: m.source,
      imports:
        m.sourceId === "quote.lisp"
          ? [{ specifier: "./rules.lisp", resolvedModuleId: "rules.lisp" }]
          : [],
    })),
  };
}

function simplePinInput(body = "(+ x 1)"): PinGraphInput {
  return {
    entryModuleId: "main.lisp",
    modules: [
      {
        moduleId: "main.lisp",
        source: `(export f)\n(: f (-> Int Int))\n(define f [x] ${body})\n`,
      },
    ],
  };
}

function toCases(
  cases: readonly { readonly id: string; readonly args: SemanticCase["args"] }[],
): readonly SemanticCase[] {
  return cases.map((c) => ({ id: c.id, args: c.args }));
}

describe("Card 2A: Session-local revision store & candidate lifecycle", () => {
  describe("browser safety", () => {
    it("has zero node:* imports in revisions.ts and candidates.ts", () => {
      for (const rel of ["../src/semantic/revisions.ts", "../src/semantic/candidates.ts"]) {
        const filePath = resolve(import.meta.dirname, rel);
        const source = readFileSync(filePath, "utf8");
        expect(source, `${rel} must not import node:*`).not.toMatch(/from\s+["']node:/);
        expect(source, `${rel} must not dynamically import node:*`).not.toMatch(/import\s*\(\s*["']node:/);
        expect(source, `${rel} must not require node:*`).not.toMatch(/require\s*\(\s*["']node:/);
      }
    });
  });

  describe("SemanticRevisionStore pinning, digests, bounds, and eviction", () => {
    it("computes graphDigest, profileDigest, and sourceDigest server-side, ignoring caller-supplied digests", () => {
      const store = new SemanticRevisionStore();
      const input = simplePinInput("(+ x 1)");

      const forged: PinGraphInput = {
        ...input,
        graphDigest: "graph:v1:forged00000000000000000000000000000000000000000000000000000000",
        profileDigest: "profile:v1:forged0000000000000000000000000000000000000000000000000000",
        modules: input.modules.map((m) => ({
          ...m,
          sourceDigest: "sha256:forged",
        })),
      };

      const revClean = store.pin("s1", input);
      const revForged = store.pin("s1", forged);

      expect(revForged.handle.graphDigest).toBe(revClean.handle.graphDigest);
      expect(revForged.handle.profileDigest).toBe(revClean.handle.profileDigest);
      expect(revForged.handle.graphDigest.startsWith(SEMANTIC_GRAPH_DIGEST_PREFIX)).toBe(true);
      expect(revForged.handle.profileDigest.startsWith(SEMANTIC_PROFILE_DIGEST_PREFIX)).toBe(true);
      expect(revForged.graph.modules[0]?.sourceDigest).toBe(
        computeSourceDigest(input.modules[0]!.source),
      );
      expect(revForged.graph.modules[0]?.sourceDigest).not.toBe("sha256:forged");
    });

    it("rejects empty/whitespace sessionId without falling back to any default session", () => {
      const store = new SemanticRevisionStore();
      for (const badSessionId of ["", "   "]) {
        expect(() => store.pin(badSessionId, simplePinInput())).toThrow(SemanticRevisionError);
        try {
          store.pin(badSessionId, simplePinInput());
        } catch (err) {
          expect(err).toBeInstanceOf(SemanticRevisionError);
          expect((err as SemanticRevisionError).code).toBe("semantic/invalid-request");
        }
      }
    });

    it("enforces maxModulesPerGraph and maxModuleBytes at exact N and N+1 boundaries", () => {
      const store = new SemanticRevisionStore({
        limits: {
          maxModulesPerGraph: 2,
          maxModuleBytes: 64,
        },
      });

      // Exact N modules (2) and exact N bytes (64) succeed.
      const exact64 = "a".repeat(64);
      const okRev = store.pin("s1", {
        entryModuleId: "a.lisp",
        modules: [
          { moduleId: "a.lisp", source: exact64 },
          { moduleId: "b.lisp", source: "(+ 1 2)" },
        ],
      });
      expect(okRev.graph.modules).toHaveLength(2);

      // N+1 modules (3) fails with semantic/limit-exceeded.
      try {
        store.pin("s1", {
          entryModuleId: "a.lisp",
          modules: [
            { moduleId: "a.lisp", source: "1" },
            { moduleId: "b.lisp", source: "2" },
            { moduleId: "c.lisp", source: "3" },
          ],
        });
        expect.unreachable("Expected semantic/limit-exceeded");
      } catch (err) {
        expect(err).toBeInstanceOf(SemanticRevisionError);
        expect((err as SemanticRevisionError).code).toBe("semantic/limit-exceeded");
      }

      // N+1 bytes (65) fails with semantic/limit-exceeded.
      try {
        store.pin("s1", {
          entryModuleId: "a.lisp",
          modules: [{ moduleId: "a.lisp", source: "a".repeat(65) }],
        });
        expect.unreachable("Expected semantic/limit-exceeded");
      } catch (err) {
        expect(err).toBeInstanceOf(SemanticRevisionError);
        expect((err as SemanticRevisionError).code).toBe("semantic/limit-exceeded");
      }
    });

    it("evicts least-recently-used revisions when exceeding maxRevisionsPerSession", () => {
      const store = new SemanticRevisionStore({
        limits: { maxRevisionsPerSession: 3 },
      });

      const r1 = store.pin("s1", simplePinInput("(+ x 1)"));
      const r2 = store.pin("s1", simplePinInput("(+ x 2)"));
      const r3 = store.pin("s1", simplePinInput("(+ x 3)"));
      expect(store.list("s1")).toHaveLength(3);

      // Touch r1 so r2 becomes the least-recently-used entry.
      expect(store.get("s1", r1.handle.id).handle.id).toBe(r1.handle.id);

      // Pinning r4 evicts r2, preserving r1, r3, r4.
      const r4 = store.pin("s1", simplePinInput("(+ x 4)"));
      expect(store.list("s1")).toHaveLength(3);
      expect(store.get("s1", r1.handle).handle.id).toBe(r1.handle.id);
      expect(store.get("s1", r3.handle).handle.id).toBe(r3.handle.id);
      expect(store.get("s1", r4.handle).handle.id).toBe(r4.handle.id);

      // Evicted r2 fails closed with semantic/unknown-revision.
      try {
        store.get("s1", r2.handle);
        expect.unreachable("Expected evicted revision to fail closed");
      } catch (err) {
        expect(err).toBeInstanceOf(SemanticRevisionError);
        expect((err as SemanticRevisionError).code).toBe("semantic/unknown-revision");
      }
    });

    it("fails closed on clearSession (reset) and discard without reusing old handle IDs", () => {
      const store = new SemanticRevisionStore();
      const r1 = store.pin("s1", simplePinInput("(+ x 1)"));
      const r2 = store.pin("s1", simplePinInput("(+ x 2)"));
      const other = store.pin("s2", simplePinInput("(+ x 99)"));

      // Discard r1 only.
      expect(store.discard("s1", r1.handle.id)).toBe(true);
      expect(store.discard("s1", r1.handle.id)).toBe(false);
      // Discarding a foreign session's handle does nothing.
      expect(store.discard("s1", other.handle.id)).toBe(false);
      expect(store.get("s2", other.handle.id).handle.id).toBe(other.handle.id);

      // clearSession clears s1 without affecting s2.
      expect(store.clearSession("s1")).toBe(1);
      expect(store.list("s1")).toHaveLength(0);
      expect(store.get("s2", other.handle.id).handle.id).toBe(other.handle.id);

      // Pre-reset handle r2 fails closed even after pinning a new revision in s1.
      const rAfterReset = store.pin("s1", simplePinInput("(+ x 2)"));
      expect(rAfterReset.handle.id).not.toBe(r2.handle.id);
      try {
        store.get("s1", r2.handle);
        expect.unreachable("Expected cleared revision to fail closed");
      } catch (err) {
        expect(err).toBeInstanceOf(SemanticRevisionError);
        expect((err as SemanticRevisionError).code).toBe("semantic/unknown-revision");
      }
    });

    it("rejects handle digest spoofing with semantic/stale-revision", () => {
      const store = new SemanticRevisionStore();
      const rev = store.pin("s1", simplePinInput("(+ x 1)"));

      try {
        store.get("s1", {
          id: rev.handle.id,
          graphDigest: "graph:v1:tampered",
          profileDigest: rev.handle.profileDigest,
        });
        expect.unreachable("Expected stale-revision on digest mismatch");
      } catch (err) {
        expect(err).toBeInstanceOf(SemanticRevisionError);
        expect((err as SemanticRevisionError).code).toBe("semantic/stale-revision");
      }
    });
  });

  describe("Session isolation (including independent sessions both named \"default\")", () => {
    it("rejects cross-session handle access across two independent stores both using sessionId \"default\"", async () => {
      const storeA = new SemanticRevisionStore();
      const storeB = new SemanticRevisionStore();

      const revA = storeA.pin("default", simplePinInput("(+ x 1)"));
      const revB = storeB.pin("default", simplePinInput("(+ x 2)"));

      // Handle IDs from independent stores must never collide even with the same session name.
      expect(revA.handle.id).not.toBe(revB.handle.id);

      // Cross-store get fails closed with semantic/unknown-revision.
      try {
        storeB.get("default", revA.handle);
        expect.unreachable("Expected foreign-store handle to fail closed");
      } catch (err) {
        expect(err).toBeInstanceOf(SemanticRevisionError);
        expect((err as SemanticRevisionError).code).toBe("semantic/unknown-revision");
      }

      try {
        storeA.get("default", revB.handle.id);
        expect.unreachable("Expected foreign-store handle id to fail closed");
      } catch (err) {
        expect(err).toBeInstanceOf(SemanticRevisionError);
        expect((err as SemanticRevisionError).code).toBe("semantic/unknown-revision");
      }

      // Cross-store createCandidate fails closed with semantic/unknown-revision.
      const candRes = await createCandidate(storeB, "default", {
        baseRevisionId: revA.handle,
        edits: [
          {
            moduleId: "main.lisp",
            source: `(export f)\n(: f (-> Int Int))\n(define f [x] (+ x 10))\n`,
          },
        ],
      });
      expect(candRes.ok).toBe(false);
      if (!candRes.ok) {
        expect(candRes.code).toBe("semantic/unknown-revision");
      }
    });

    it("rejects cross-session handle access between two sessions in the same store", async () => {
      const store = new SemanticRevisionStore();
      const rev1 = store.pin("session-1", simplePinInput("(+ x 1)"));
      store.pin("session-2", simplePinInput("(+ x 2)"));

      try {
        store.get("session-2", rev1.handle);
        expect.unreachable("Expected cross-session get to fail closed");
      } catch (err) {
        expect(err).toBeInstanceOf(SemanticRevisionError);
        expect((err as SemanticRevisionError).code).toBe("semantic/unknown-revision");
      }

      const resolver2 = store.createResolver("session-2");
      expect(resolver2(rev1.handle)).toBeUndefined();

      const candRes = await createCandidate(store, "session-2", {
        baseRevisionId: rev1.handle.id,
        edits: [
          {
            moduleId: "main.lisp",
            source: `(export f)\n(: f (-> Int Int))\n(define f [x] (+ x 3))\n`,
          },
        ],
      });
      expect(candRes.ok).toBe(false);
      if (!candRes.ok) {
        expect(candRes.code).toBe("semantic/unknown-revision");
      }
    });
  });

  describe("createCandidate (try): stale digests, transitive edits, concurrent forks, invalid drafts, cancellation", () => {
    it("rejects stale expectedSourceDigest with semantic/stale-revision and keeps multi-file edits atomic", async () => {
      const host = new TsLanguageHost();
      const store = new SemanticRevisionStore();
      const base = store.pin("s1", shippingPinInput("base"));
      const rulesBase = base.graph.modules.find((m) => m.moduleId === "rules.lisp")!;
      const quoteBase = base.graph.modules.find((m) => m.moduleId === "quote.lisp")!;

      // Stale digest on a single-file edit is rejected.
      const staleSingle = await createCandidate(
        store,
        "s1",
        {
          baseRevisionId: base.handle.id,
          edits: [
            {
              moduleId: "rules.lisp",
              source: rulesBase.source.replace("5000", "7500"),
              expectedSourceDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
            },
          ],
        },
        { host },
      );
      expect(staleSingle.ok).toBe(false);
      if (!staleSingle.ok) {
        expect(staleSingle.code).toBe("semantic/stale-revision");
      }
      expect(store.list("s1")).toHaveLength(1);

      // Atomic multi-file batch: valid digest on file 1 + stale digest on file 2 -> ENTIRE batch rejected.
      const staleMulti = await createCandidate(
        store,
        "s1",
        {
          baseRevisionId: base.handle.id,
          edits: [
            {
              moduleId: "rules.lisp",
              source: rulesBase.source.replace("5000", "7500"),
              expectedSourceDigest: rulesBase.sourceDigest,
            },
            {
              moduleId: "quote.lisp",
              source: quoteBase.source,
              expectedSourceDigest: "sha256:stale-quote-digest",
            },
          ],
        },
        { host },
      );
      expect(staleMulti.ok).toBe(false);
      if (!staleMulti.ok) {
        expect(staleMulti.code).toBe("semantic/stale-revision");
      }
      expect(store.list("s1")).toHaveLength(1);
    });

    it("supports transitive helper edits (shipping rules.lisp) without touching entry quote.lisp", async () => {
      const host = new TsLanguageHost();
      const store = new SemanticRevisionStore();
      const base = store.pin("ship-session", shippingPinInput("base"));
      const rulesBase = base.graph.modules.find((m) => m.moduleId === "rules.lisp")!;
      const quoteBase = base.graph.modules.find((m) => m.moduleId === "quote.lisp")!;
      const candidateRulesSource = shippingPinInput("raised-threshold").modules.find(
        (m) => m.moduleId === "rules.lisp",
      )!.source;

      const cand = await createCandidate(
        store,
        "ship-session",
        {
          baseRevisionId: base.handle,
          label: "shipping-7500",
          edits: [
            {
              moduleId: "rules.lisp",
              source: candidateRulesSource,
              expectedSourceDigest: rulesBase.sourceDigest,
            },
          ],
          observation: SHIPPING_OBSERVATION,
        },
        { host },
      );

      expect(cand.ok).toBe(true);
      if (!cand.ok) return;

      expect(cand.baseRevisionId).toBe(base.handle.id);
      expect(cand.editedModuleIds).toEqual(["rules.lisp"]);
      expect(cand.handle.graphDigest).not.toBe(base.handle.graphDigest);
      // Untouched entry module keeps identical source and digest.
      const quoteCand = cand.graph.modules.find((m) => m.moduleId === "quote.lisp")!;
      expect(quoteCand.source).toBe(quoteBase.source);
      expect(quoteCand.sourceDigest).toBe(quoteBase.sourceDigest);
      // Base revision remains untouched.
      expect(store.get("ship-session", base.handle).graph.modules.find((m) => m.moduleId === "rules.lisp")?.source).toBe(
        rulesBase.source,
      );

      // End-to-end comparison via session-bound resolver produces the exact 2/10 oracle witnesses.
      const runner = createSemanticRunner(host, store.createResolver("ship-session"));
      const report = await compareRevisions(
        {
          left: base.handle,
          right: cand.handle,
          observation: SHIPPING_OBSERVATION,
          cases: toCases(createShippingCases()),
        },
        runner,
      );
      expect(report.status).toBe("complete");
      expect(report.total).toBe(10);
      expect(report.changed).toBe(2);
      expect(report.witnesses.map((w) => w.caseId)).toEqual(SHIPPING_EXPECTED_CHANGED_CASE_IDS);
    });

    it("supports two concurrent forks (Candidate A and Candidate B) off the same expense-rules base", async () => {
      const host = new TsLanguageHost();
      const store = new SemanticRevisionStore();
      const base = store.pin("expense-session", expensePinInput("base"));
      const policyBase = base.graph.modules.find((m) => m.moduleId === "policy.lisp")!;

      const policyA = expensePinInput("candidate-a").modules.find((m) => m.moduleId === "policy.lisp")!.source;
      const policyB = expensePinInput("candidate-b").modules.find((m) => m.moduleId === "policy.lisp")!.source;

      const [resA, resB] = await Promise.all([
        createCandidate(
          store,
          "expense-session",
          {
            baseRevisionId: base.handle,
            label: "candidate-a",
            edits: [
              {
                moduleId: "policy.lisp",
                source: policyA,
                expectedSourceDigest: policyBase.sourceDigest,
              },
            ],
            observation: EXPENSE_OBSERVATION,
          },
          { host },
        ),
        createCandidate(
          store,
          "expense-session",
          {
            baseRevisionId: base.handle,
            label: "candidate-b",
            edits: [
              {
                moduleId: "policy.lisp",
                source: policyB,
                expectedSourceDigest: policyBase.sourceDigest,
              },
            ],
            observation: EXPENSE_OBSERVATION,
          },
          { host },
        ),
      ]);

      expect(resA.ok).toBe(true);
      expect(resB.ok).toBe(true);
      if (!resA.ok || !resB.ok) return;

      // Base, A, and B all coexist independently with distinct handles & graphDigests.
      expect(store.list("expense-session")).toHaveLength(3);
      expect(new Set([base.handle.id, resA.handle.id, resB.handle.id]).size).toBe(3);
      expect(
        new Set([base.handle.graphDigest, resA.handle.graphDigest, resB.handle.graphDigest]).size,
      ).toBe(3);
      expect(
        store.get("expense-session", base.handle).graph.modules.find((m) => m.moduleId === "policy.lisp")?.source,
      ).toBe(policyBase.source);

      // Compare Base -> A (3), Base -> B (2), A -> B (1 on meals:10000).
      const cases = toCases(createExpenseCases());
      const runner = createSemanticRunner(host, store.createResolver("expense-session"));

      const [baseToA, baseToB, aToB] = await Promise.all([
        compareRevisions(
          { left: base.handle, right: resA.handle, observation: EXPENSE_OBSERVATION, cases },
          runner,
        ),
        compareRevisions(
          { left: base.handle, right: resB.handle, observation: EXPENSE_OBSERVATION, cases },
          runner,
        ),
        compareRevisions(
          { left: resA.handle, right: resB.handle, observation: EXPENSE_OBSERVATION, cases },
          runner,
        ),
      ]);

      expect(baseToA.changed).toBe(3);
      expect(baseToB.changed).toBe(2);
      expect(aToB.changed).toBe(1);
      expect(aToB.witnesses.map((w) => w.caseId)).toEqual(["meals:10000"]);
    });

    it("returns diagnostics for invalid drafts, disallows execution, and leaves base and subsequent valid edits intact", async () => {
      const host = new TsLanguageHost();
      const store = new SemanticRevisionStore({
        limits: { maxRevisionsPerSession: 2 },
      });
      const base = store.pin("s1", simplePinInput("(+ x 1)"));
      const sibling = store.pin("s1", simplePinInput("(+ x 2)"));
      const baseSource = base.graph.modules[0]!.source;

      // 1. Syntax error draft: rejected with diagnostics, NOT pinned, does NOT evict sibling.
      const syntaxBad = await createCandidate(
        store,
        "s1",
        {
          baseRevisionId: base.handle,
          edits: [{ moduleId: "main.lisp", source: "(export f)\n(define f [x] (+ x 1" }],
        },
        { host },
      );
      expect(syntaxBad.ok).toBe(false);
      if (!syntaxBad.ok) {
        expect(syntaxBad.diagnostics.length).toBeGreaterThan(0);
      }
      expect(store.list("s1")).toHaveLength(2);
      expect(store.get("s1", base.handle).graph.modules[0]?.source).toBe(baseSource);
      expect(store.get("s1", sibling.handle).handle.id).toBe(sibling.handle.id);

      // 2. Type error draft: rejected with semantic/incompatible-types + diagnostics, NOT pinned.
      const typeBad = await createCandidate(
        store,
        "s1",
        {
          baseRevisionId: base.handle,
          edits: [
            {
              moduleId: "main.lisp",
              source: `(export f)\n(: f (-> Int Int))\n(define f [x] "not-an-int")\n`,
            },
          ],
        },
        { host },
      );
      expect(typeBad.ok).toBe(false);
      if (!typeBad.ok) {
        expect(typeBad.code).toBe("semantic/incompatible-types");
        expect(typeBad.diagnostics.length).toBeGreaterThan(0);
      }
      expect(store.list("s1")).toHaveLength(2);

      // 3. Subsequent valid candidate off the same base succeeds cleanly.
      const validNext = await createCandidate(
        store,
        "s1",
        {
          baseRevisionId: base.handle,
          edits: [
            {
              moduleId: "main.lisp",
              source: `(export f)\n(: f (-> Int Int))\n(define f [x] (+ x 10))\n`,
              expectedSourceDigest: base.graph.modules[0]!.sourceDigest,
            },
          ],
        },
        { host },
      );
      expect(validNext.ok, validNext.ok ? "" : `${validNext.code}: ${validNext.message}`).toBe(true);
      if (!validNext.ok) return;

      const runner = createSemanticRunner(host, store.createResolver("s1"));
      const report = await compareRevisions(
        {
          left: base.handle,
          right: validNext.handle,
          observation: { moduleId: "main.lisp", exportName: "f" },
          cases: [{ id: "c1", args: [{ kind: "int", value: 5 }] }],
        },
        runner,
      );
      expect(report.status).toBe("complete");
      expect(report.changed).toBe(1);
    });

    it("honors AbortSignal cancellation without pinning a candidate", async () => {
      const host = new TsLanguageHost();
      const store = new SemanticRevisionStore();
      const base = store.pin("s1", simplePinInput("(+ x 1)"));

      const controller = new AbortController();
      controller.abort();

      const res = await createCandidate(
        store,
        "s1",
        {
          baseRevisionId: base.handle,
          edits: [
            {
              moduleId: "main.lisp",
              source: `(export f)\n(: f (-> Int Int))\n(define f [x] (+ x 5))\n`,
            },
          ],
          signal: controller.signal,
        },
        { host },
      );
      expect(res.ok).toBe(false);
      expect(store.list("s1")).toHaveLength(1);
    });
  });
});
