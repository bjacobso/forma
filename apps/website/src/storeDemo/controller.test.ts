import { describe, expect, it } from "vitest";
import { createStoreDemoController, DEMO_BRANCH, DEMO_SCENARIOS, shortHash } from "./controller.ts";

describe("createStoreDemoController (Effect Meta-IDE / Transactional Store)", () => {
  it("boots with real Checkout Effect TS + pure domain namespaces and live Effect TS / .lisp outputs", () => {
    const ctrl = createStoreDemoController();
    const state = ctrl.getState();

    expect(state.branch).toBe(DEMO_BRANCH);
    expect(state.scenarios).toHaveLength(DEMO_SCENARIOS.length);
    expect(state.definitions.some((d) => d.qualifiedName === "domain::apply-discount")).toBe(true);
    expect(state.definitions.some((d) => d.qualifiedName === "domain::discount-preserves-non-negative")).toBe(true);
    expect(state.definitions.some((d) => d.qualifiedName === "checkout::checkout")).toBe(true);
    expect(state.definitions.some((d) => d.qualifiedName === "checkout::submit-checkout")).toBe(true);

    // Real Effect TypeScript codegen output
    expect(state.effectTypeScript).toContain("CartRepo");
    expect(state.effectTypeScript).toContain("Pricing");
    expect(state.effectTypeScript).toContain("Orders");
    expect(state.effectTypeScript).toContain("checkout");
    expect(state.effectTypeScriptDiagnostics).toEqual([]);

    // Real .lisp projection output
    expect(state.projectedSources.map((m) => m.id)).toEqual(["domain", "checkout"]);
    expect(state.projectedSources[0]!.source).toContain("apply-discount");
    expect(state.projectedSources[1]!.source).toContain("(service CartRepo");

    // EvidenceCache populated on boot
    expect(state.cacheStats.entries).toBeGreaterThan(0);
    expect(state.cacheStats.stores).toBeGreaterThan(0);
    expect(shortHash(state.headSnapshot)).toMatch(/^snap:v1:[0-9a-f]{8}$/);
  });

  it("Scenario 1: same-interface-cache-hit rebinds dependents with 0 dependent re-typechecks, hits EvidenceCache, and updates Effect TS", () => {
    const ctrl = createStoreDemoController();
    const before = ctrl.getState();

    const event = ctrl.runScenario("same-interface-cache-hit");
    const after = ctrl.getState();

    expect(event.result.ok).toBe(true);
    if (event.result.ok) {
      expect(event.result.metrics.typecheckedCount).toBe(1);
      expect(event.result.metrics.reboundCount).toBeGreaterThanOrEqual(1);
      expect(event.result.metrics.rebased).toBe(false);
    }

    // Only checkout::checkout was re-typechecked; checkout::submit-checkout was rebound without re-typechecking
    expect(event.retypecheckedDefs).toEqual(["checkout::checkout"]);
    // EvidenceCache hits incremented on unchanged definitions
    expect(event.cacheHitsDelta).toBeGreaterThan(0);
    expect(after.cacheStats.hits).toBeGreaterThan(before.cacheStats.hits);
    expect(event.cachedDefs).toContain("domain::apply-discount");

    // Live Effect TS output updated to reflect the new body
    expect(after.effectTypeScript).not.toBe(before.effectTypeScript);
    expect(after.effectTypeScript).toContain("const req = request");

    // Snapshot diff populated from previous head to current head
    expect(after.snapshotDiff).not.toBeNull();
    expect(after.snapshotDiff!.updated.some((u) => u.qualifiedName === "checkout::checkout" && !u.interfaceChanged)).toBe(true);
  });

  it("Scenario 2: capability-budget-reject blocks forbidden capability in pure domain namespace and leaves head unchanged", () => {
    const ctrl = createStoreDemoController();
    const headBefore = ctrl.getState().headSnapshot;

    const event = ctrl.runScenario("capability-budget-reject");
    const after = ctrl.getState();

    expect(event.result.ok).toBe(false);
    if (!event.result.ok) {
      expect(event.result.reason).toBe("policy-violation");
      expect(event.result.policyViolations?.some((v) => v.rule === "capability-budget")).toBe(true);
      expect(event.result.policyViolations?.[0]?.qualifiedName).toBe("domain::fetch-live-discount");
    }
    expect(after.headSnapshot).toBe(headBefore);
  });

  it("Scenario 3: requirement-edit-reject blocks test weakening under impl-edit until explicitly approved", () => {
    const ctrl = createStoreDemoController();
    const headBefore = ctrl.getState().headSnapshot;

    const rejected = ctrl.runScenario("requirement-edit-reject");
    expect(rejected.result.ok).toBe(false);
    if (!rejected.result.ok) {
      expect(rejected.result.reason).toBe("policy-violation");
      expect(rejected.result.policyViolations?.some((v) => v.rule === "requirement-edit")).toBe(true);
    }
    expect(ctrl.getState().headSnapshot).toBe(headBefore);
    expect(ctrl.getState().pendingRequirementEdit).not.toBeNull();

    const approved = ctrl.approveRequirementEdit();
    expect(approved).not.toBeNull();
    expect(approved!.result.ok).toBe(true);
    expect(ctrl.getState().headSnapshot).not.toBe(headBefore);
    expect(ctrl.getState().pendingRequirementEdit).toBeNull();
  });

  it("Scenario 4: concurrent-cas-disjoint auto-rebases Agent B onto Agent A's new head", () => {
    const ctrl = createStoreDemoController();
    const event = ctrl.runScenario("concurrent-cas-disjoint");

    expect(event.result.ok).toBe(true);
    if (event.result.ok) {
      expect(event.result.metrics.rebased).toBe(true);
    }
    // Both Agent A and Agent B events recorded in log
    expect(ctrl.getState().events.length).toBeGreaterThanOrEqual(2);
  });

  it("Scenario 5: concurrent-cas-conflict returns real ConflictReport with DefHashes and retryPendingConflict commits cleanly", () => {
    const ctrl = createStoreDemoController();
    const conflictEvent = ctrl.runScenario("concurrent-cas-conflict");

    expect(conflictEvent.result.ok).toBe(false);
    if (!conflictEvent.result.ok) {
      expect(conflictEvent.result.reason).toBe("cas-conflict");
      expect(conflictEvent.result.conflict).toBeDefined();
      const entry = conflictEvent.result.conflict!.conflicts[0]!;
      expect(entry.qualifiedName).toBe("domain::apply-discount");
      expect(entry.baseHash).toMatch(/^def:v1:/);
      expect(entry.headHash).toMatch(/^def:v1:/);
      expect(entry.baseHash).not.toBe(entry.headHash);
    }

    expect(ctrl.getState().pendingConflict).not.toBeNull();

    const retried = ctrl.retryPendingConflict();
    expect(retried).not.toBeNull();
    expect(retried!.result.ok).toBe(true);
    expect(ctrl.getState().pendingConflict).toBeNull();
  });

  it("supports real semantic queries (capability, error, dependents) and freeform custom edits + reset", () => {
    const ctrl = createStoreDemoController();

    ctrl.setQueryFilter({ kind: "capability", query: "CartRepo.load" });
    expect(ctrl.getState().filteredDefinitions.map((d) => d.qualifiedName)).toContain("checkout::checkout");
    expect(ctrl.getState().filteredDefinitions.map((d) => d.qualifiedName)).not.toContain("domain::apply-discount");

    ctrl.setQueryFilter({ kind: "error", query: "CheckoutRejected" });
    expect(ctrl.getState().filteredDefinitions.map((d) => d.qualifiedName)).toContain("checkout::checkout");

    ctrl.setQueryFilter({ kind: "dependents", target: "domain::apply-discount" });
    expect(ctrl.getState().filteredDefinitions.map((d) => d.qualifiedName)).toContain("domain::compute-total");

    // Freeform custom edit
    const custom = ctrl.submitCustomEdit({
      qualifiedName: "domain::shipping-fee",
      source: `(define shipping-fee [cents]\n  (if (>= cents 3500) 0 495))`,
      operationClass: "impl-edit",
      author: "agent-a",
    });
    expect(custom.result.ok).toBe(true);
    expect(ctrl.getState().projectedSources[0]!.source).toContain("3500");

    // Reset restores clean initial state
    const resetState = ctrl.reset();
    expect(resetState.events).toHaveLength(0);
    expect(resetState.timeline).toHaveLength(1);
    expect(resetState.snapshotDiff).toBeNull();
  });
});
