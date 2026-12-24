import { generateEffectProgram } from "@forma-language/core/mechanics";
import { parse as read, toSExprMany } from "@forma-language/core/reader";
import {
  EvidenceCache,
  InMemoryEvidenceBackend,
  TransactionalStore,
  cachedArtifact,
  cachedTypecheck,
  defaultArtifactToolchain,
  defaultTypecheckToolchain,
  evaluateBranchPolicies,
  exportSnapshotToSources,
  type BranchPolicy,
  type ProjectedModuleSource,
  type QualifiedName,
  type Snapshot,
  type SnapshotDiff,
  type SnapshotHash,
  type TransactionOp,
  type TransactionResult,
} from "@forma-language/core/store-policies";
import {
  findDependencies,
  findDependents,
  getDefinition,
  queryByCapability,
  queryByError,
  type DefinitionIndex,
  type DefinitionRecord,
} from "@forma-language/core/store-queries";
import type {
  AgentId,
  CustomEditInput,
  DemoScenarioId,
  DemoScenarioMeta,
  PendingConflict,
  PendingRequirementEdit,
  QueryFilter,
  SnapshotTimelineEntry,
  StoreDefinitionSummary,
  StoreDemoController,
  StoreDemoEvent,
  StoreDemoEventKind,
  StoreDemoState,
} from "./types.ts";

export const DEMO_BRANCH = "main";

export const DEMO_POLICY: BranchPolicy = {
  protected: true,
  capabilityBudgets: [
    {
      namespace: "domain",
      maxRequirements: [],
    },
  ],
  requirementEdit: {
    requireExplicitClass: true,
    requireApproval: true,
  },
};

export const DEMO_SCENARIOS: readonly DemoScenarioMeta[] = [
  {
    id: "same-interface-cache-hit",
    label: "Same-Interface Cache Hit",
    shortLabel: "Cache Hit",
    agent: "agent-a",
    summary:
      "Agent A optimizes checkout::checkout without changing its Effect signature: dependents rebind with 0 re-typechecks, EvidenceCache hits on unchanged defs, and Effect TS updates live.",
    expectedOutcome: "commit",
  },
  {
    id: "capability-budget-reject",
    label: "Capability Budget Violation",
    shortLabel: "Budget Reject",
    agent: "agent-b",
    summary:
      "Agent B tries to introduce a CartRepo.load capability into the pure domain namespace (maxRequirements: []). Blocked by branch policy; head stays untouched.",
    expectedOutcome: "policy-violation",
  },
  {
    id: "requirement-edit-reject",
    label: "Unauthorized Requirement Edit",
    shortLabel: "Req-Edit Gate",
    agent: "agent-b",
    summary:
      "Agent B attempts to weaken a test declaration under impl-edit. Blocked by requirement-edit separation until explicitly approved.",
    expectedOutcome: "policy-violation",
  },
  {
    id: "concurrent-cas-disjoint",
    label: "Concurrent CAS: Disjoint Rebase",
    shortLabel: "CAS Rebase",
    agent: "agent-b",
    summary:
      "Agent A and Agent B start from the same base snapshot. Agent A commits first; Agent B's disjoint edit auto-rebases cleanly onto the new head.",
    expectedOutcome: "commit",
  },
  {
    id: "concurrent-cas-conflict",
    label: "Concurrent CAS: Overlap Conflict",
    shortLabel: "CAS Conflict",
    agent: "agent-b",
    summary:
      "Agent A and Agent B both edit domain::apply-discount from the same base snapshot. Agent B receives a ConflictReport naming the exact changed DefHash and can retry on the new head.",
    expectedOutcome: "cas-conflict",
  },
];

const APPLY_DISCOUNT_SOURCE = `(signature apply-discount (-> Int Int Int))
(define apply-discount [subtotal discount-cents]
  (- subtotal discount-cents))`;

const CALCULATE_TAX_SOURCE = `(signature calculate-tax (-> Int Int))
(define calculate-tax [amount]
  (* amount 8))`;

const SHIPPING_FEE_SOURCE = `(signature shipping-fee (-> Int Int))
(define shipping-fee [cents]
  (if (>= cents 5000) 0 795))`;

const COMPUTE_TOTAL_SOURCE = `(signature compute-total (-> Int Int Int))
(define compute-total [subtotal discount-cents]
  (+ (apply-discount subtotal discount-cents) (calculate-tax (apply-discount subtotal discount-cents))))`;

const DISCOUNT_TEST_SOURCE = `(test "discount-preserves-non-negative"
  (>= (apply-discount 1000 100) 0))`;

const INITIAL_CHECKOUT_TYPES_SOURCE = `(type CartId (Brand String))

(type CustomerId (Brand String))

(type CheckoutLine {:sku String
 :quantity Int
 :price-cents Int})

(type CheckoutRequest {:cart-id CartId
 :customer-id CustomerId
 :coupon (Optional String)
 :lines (List CheckoutLine)})

(type Cart {:cart-id CartId
 :lines (List CheckoutLine)})

(type PricedCart {:cart Cart
 :total-cents Int})

(type CheckoutResult {:order-id String
 :total-cents Int})

(error CheckoutRejected {:reason String})`;

const CART_REPO_SERVICE_SOURCE = `(service CartRepo
  (signature load (-> CheckoutRequest (Effect Cart [CheckoutRejected] []))))`;

const PRICING_SERVICE_SOURCE = `(service Pricing
  (signature price (-> Cart CheckoutRequest (Effect PricedCart [CheckoutRejected] []))))`;

const ORDERS_SERVICE_SOURCE = `(service Orders
  (signature create (-> PricedCart (Effect CheckoutResult [CheckoutRejected] []))))`;

const CHECKOUT_SIGNATURE =
  "(signature checkout (-> CheckoutRequest (Effect CheckoutResult [CheckoutRejected] [CartRepo.load Pricing.price Orders.create])))";

const SUBMIT_CHECKOUT_SIGNATURE =
  "(signature submit-checkout (-> CheckoutRequest (Effect CheckoutResult [CheckoutRejected] [CartRepo.load Pricing.price Orders.create])))";

const CHECKOUT_INITIAL_SOURCE = `${CHECKOUT_SIGNATURE}
(define checkout [request]
  (do!
    [cart (<- (CartRepo.load request))
     priced (<- (Pricing.price cart request))
     order (<- (Orders.create priced))]
    (succeed order)))`;

const SUBMIT_CHECKOUT_INITIAL_SOURCE = `${SUBMIT_CHECKOUT_SIGNATURE}
(define submit-checkout [request]
  (checkout request))`;

const CHECKOUT_VARIANT_A = `${CHECKOUT_SIGNATURE}
(define checkout [request]
  (let [req request]
    (do!
      [cart (<- (CartRepo.load req))
       priced (<- (Pricing.price cart req))
       order (<- (Orders.create priced))]
      (succeed order))))`;

const CHECKOUT_VARIANT_B = CHECKOUT_INITIAL_SOURCE;

const FORBIDDEN_DOMAIN_SOURCE = `(signature fetch-live-discount (-> CheckoutRequest (Effect Cart [CheckoutRejected] [CartRepo.load])))
(define fetch-live-discount [request]
  (CartRepo.load request))`;

const WEAKENED_TEST_SOURCE = `(test "discount-preserves-non-negative"
  true)`;

export function shortHash(hash: string): string {
  const parts = hash.split(":");
  if (parts.length >= 3) {
    const prefix = parts.slice(0, 2).join(":");
    const digest = parts.slice(2).join(":");
    return `${prefix}:${digest.slice(0, 8)}`;
  }
  return hash.slice(0, 12);
}

function uniqueSorted(values: Iterable<string>): readonly string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/**
 * The projection orders definitions by where each was authored, which can put a
 * type between two functions that name it. The checker resolves a signature
 * against the types declared so far, so those two functions would disagree on
 * the type. Declaring types first keeps the generated module order-independent.
 */
function typesFirst(source: string): string {
  const forms = toSExprMany(read(source).redTree).map((form) => ({
    text: source.slice(form.loc.start, form.loc.end),
    declaresType: form._tag === "List" && form.items[0]?._tag === "Sym" && ["type", "error"].includes(form.items[0].name),
  }));
  return [...forms.filter((form) => form.declaresType), ...forms.filter((form) => !form.declaresType)]
    .map((form) => form.text)
    .join("\n\n");
}

function runEffectCodegen(
  projectedSources: readonly ProjectedModuleSource[],
): { readonly code: string; readonly diagnostics: readonly string[] } {
  const checkoutMod = projectedSources.find((m) => m.id === "checkout");
  if (!checkoutMod) {
    return { code: "// No checkout module in current snapshot.", diagnostics: [] };
  }
  const result = generateEffectProgram(typesFirst(checkoutMod.source), { sourceId: "checkout" });
  const diagnostics = result.diagnostics.map((d) => d.message);
  if (!result.ok || result.code === undefined) {
    return {
      code: `// Effect TypeScript codegen diagnostics:\n${diagnostics.map((m) => `// - ${m}`).join("\n")}`,
      diagnostics,
    };
  }
  return { code: result.code, diagnostics };
}

export function createStoreDemoController(): StoreDemoController {
  let store!: TransactionalStore;
  let cache!: EvidenceCache;
  let typecheckToolchain!: string;
  let artifactToolchain!: string;
  let activeRetypechecked: QualifiedName[] = [];
  let listeners = new Set<(state: StoreDemoState) => void>();

  let previousSnapshot: SnapshotHash | null = null;
  let timeline: SnapshotTimelineEntry[] = [];
  let events: StoreDemoEvent[] = [];
  let selectedQualifiedName: QualifiedName | null = "checkout::checkout";
  let queryFilter: QueryFilter = { kind: "all" };
  let pendingConflict: PendingConflict | null = null;
  let pendingRequirementEdit: PendingRequirementEdit | null = null;
  let eventCounter = 0;
  let variantToggle = 0;
  let casDisjointCounter = 0;
  let casConflictCounter = 0;
  let cachedState!: StoreDemoState;

  function verifySnapshotEvidence(
    index: DefinitionIndex,
  ): {
    readonly hitsDelta: number;
    readonly missesDelta: number;
    readonly cachedDefs: readonly QualifiedName[];
  } {
    const before = cache.stats();
    const cachedDefs: QualifiedName[] = [];
    const defs = [...index.definitions.values()].sort((a, b) =>
      a.qualifiedName.localeCompare(b.qualifiedName),
    );

    for (const def of defs) {
      const tc = cachedTypecheck(cache, {
        defHash: def.hash,
        toolchainDigest: typecheckToolchain,
        compute: () => ({
          ok: true,
          ...(def.signature !== undefined ? { signature: def.signature } : {}),
          requirements: [...def.requirements],
          errors: [...def.errors],
          diagnostics: [],
        }),
      });
      if (tc.hit) {
        cachedDefs.push(def.qualifiedName);
      }

      if (def.moduleId === "checkout") {
        cachedArtifact(cache, {
          defHash: def.hash,
          format: "effect-ts",
          toolchainDigest: artifactToolchain,
          emit: () => def.meta.authoredSource ?? def.canonicalForm,
        });
      }
    }

    const after = cache.stats();
    return {
      hitsDelta: after.hits - before.hits,
      missesDelta: after.misses - before.misses,
      cachedDefs,
    };
  }

  function buildState(): StoreDemoState {
    const headSnap = store.getBranchSnapshot(DEMO_BRANCH)!;
    const index = store.getSnapshotIndex(headSnap.hash)!;

    const defs = [...index.definitions.values()].sort((a, b) =>
      a.qualifiedName.localeCompare(b.qualifiedName),
    );

    const summarize = (rec: DefinitionRecord): StoreDefinitionSummary => {
      const ev = cache.summary(rec.hash);
      return {
        qualifiedName: rec.qualifiedName,
        name: rec.name,
        moduleId: rec.moduleId,
        hash: rec.hash,
        shortHash: shortHash(rec.hash),
        kind: rec.kind,
        ...(rec.signature !== undefined ? { signature: rec.signature } : {}),
        requirements: [...rec.requirements],
        errors: [...rec.errors],
        ...(rec.meta.authoredSource !== undefined ? { authoredSource: rec.meta.authoredSource } : {}),
        dependentCount: findDependents(index, rec.hash, { transitive: false }).length,
        dependencyCount: findDependencies(index, rec.hash, { transitive: false }).length,
        cachedEvidenceKinds: [...ev.kinds],
      };
    };

    const definitions = defs.map(summarize);

    // Apply semantic query filter using real @forma-language/core/store-queries functions
    let filteredRecords: readonly DefinitionRecord[];
    switch (queryFilter.kind) {
      case "capability":
        filteredRecords = queryFilter.query.trim()
          ? queryByCapability(index, queryFilter.query)
          : defs;
        break;
      case "error":
        filteredRecords = queryFilter.query.trim()
          ? queryByError(index, queryFilter.query)
          : defs;
        break;
      case "dependents":
        filteredRecords = queryFilter.target.trim()
          ? findDependents(index, queryFilter.target, { transitive: true })
          : defs;
        break;
      case "all":
      default:
        filteredRecords = defs;
        break;
    }

    const filteredNames = new Set(filteredRecords.map((r) => r.qualifiedName));
    const filteredDefinitions = definitions.filter((d) => filteredNames.has(d.qualifiedName));

    const availableCapabilities = uniqueSorted(defs.flatMap((d) => d.requirements));
    const availableErrors = uniqueSorted(defs.flatMap((d) => d.errors));

    const effectiveSelected =
      selectedQualifiedName && index.bindings.has(selectedQualifiedName)
        ? selectedQualifiedName
        : (definitions[0]?.qualifiedName ?? null);

    const selectedDefinition = effectiveSelected
      ? (getDefinition(index, effectiveSelected, {
          evidence: (hash) => cache.summary(hash),
        }) ?? null)
      : null;

    const selectedDependents = effectiveSelected
      ? findDependents(index, effectiveSelected, { transitive: true })
      : [];
    const selectedDependencies = effectiveSelected
      ? findDependencies(index, effectiveSelected, { transitive: true })
      : [];

    const projectedSources = exportSnapshotToSources(headSnap, index, {
      moduleOrder: ["domain", "checkout"],
    });

    const effectOutput = runEffectCodegen(projectedSources);

    const snapshotDiff: SnapshotDiff | null =
      previousSnapshot !== null
        ? (store.diffSnapshots(previousSnapshot, headSnap.hash) ?? null)
        : null;

    return {
      branch: DEMO_BRANCH,
      branches: store.listBranches(),
      headSnapshot: headSnap.hash,
      shortHeadSnapshot: shortHash(headSnap.hash),
      previousSnapshot,
      policy: headSnap.policyConfig,
      timeline: [...timeline],
      definitions,
      filteredDefinitions,
      queryFilter,
      availableCapabilities,
      availableErrors,
      selectedQualifiedName: effectiveSelected,
      selectedDefinition,
      selectedDependents,
      selectedDependencies,
      cacheStats: cache.stats(),
      events: [...events],
      latestEvent: events[0] ?? null,
      pendingConflict,
      pendingRequirementEdit,
      effectTypeScript: effectOutput.code,
      effectTypeScriptDiagnostics: effectOutput.diagnostics,
      projectedSources,
      snapshotDiff,
      scenarios: DEMO_SCENARIOS,
    };
  }

  function emit(): StoreDemoState {
    cachedState = buildState();
    for (const listener of listeners) {
      listener(cachedState);
    }
    return cachedState;
  }

  function recordCommitTimeline(snapshot: Snapshot, message: string, agent?: AgentId): void {
    timeline = [
      {
        hash: snapshot.hash,
        shortHash: shortHash(snapshot.hash),
        parent: snapshot.parent,
        message,
        createdAt: snapshot.createdAt ?? new Date().toISOString(),
        definitionCount: snapshot.bindings.size,
        ...(agent !== undefined ? { agent } : {}),
      },
      ...timeline,
    ];
  }

  function executeProposal(params: {
    readonly agent: AgentId;
    readonly title: string;
    readonly scenarioId?: StoreDemoEventKind | undefined;
    readonly baseSnapshot: SnapshotHash;
    readonly operationClass: "impl-edit" | "requirement-edit";
    readonly operations: readonly TransactionOp[];
    readonly message: string;
    readonly approvedRequirementEdit?: boolean | undefined;
  }): StoreDemoEvent {
    activeRetypechecked = [];
    const result: TransactionResult = store.submitTransaction({
      branch: DEMO_BRANCH,
      baseSnapshot: params.baseSnapshot,
      operationClass: params.operationClass,
      operations: params.operations,
      message: params.message,
      author: params.agent,
      ...(params.approvedRequirementEdit !== undefined
        ? { approvedRequirementEdit: params.approvedRequirementEdit }
        : {}),
    });

    const retypecheckedDefs = [...activeRetypechecked];
    let cacheHitsDelta = 0;
    let cacheMissesDelta = 0;
    let cachedDefs: readonly QualifiedName[] = [];

    if (result.ok) {
      previousSnapshot = result.previousHead;
      recordCommitTimeline(result.snapshot, params.message, params.agent);
      const nextIndex = store.getSnapshotIndex(result.snapshot.hash)!;
      const evidencePass = verifySnapshotEvidence(nextIndex);
      cacheHitsDelta = evidencePass.hitsDelta;
      cacheMissesDelta = evidencePass.missesDelta;
      cachedDefs = evidencePass.cachedDefs;
    }

    eventCounter += 1;
    const event: StoreDemoEvent = {
      id: `tx-${eventCounter}`,
      timestamp: new Date().toISOString(),
      agent: params.agent,
      title: params.title,
      ...(params.scenarioId !== undefined ? { scenarioId: params.scenarioId } : {}),
      operationClass: params.operationClass,
      baseSnapshot: params.baseSnapshot,
      result,
      cacheHitsDelta,
      cacheMissesDelta,
      retypecheckedDefs,
      cachedDefs,
    };

    events = [event, ...events];
    return event;
  }

  function init(): StoreDemoState {
    cache = new EvidenceCache(new InMemoryEvidenceBackend());
    typecheckToolchain = defaultTypecheckToolchain();
    artifactToolchain = defaultArtifactToolchain("effect-ts");
    activeRetypechecked = [];

    store = new TransactionalStore({
      policyEvaluator: evaluateBranchPolicies,
      evidence: (hash) => cache.summary(hash),
      onTypecheck: (qName) => {
        activeRetypechecked.push(qName);
      },
    });

    const bootBaseSnap = store.createBranchFromSources(
      DEMO_BRANCH,
      [{ id: "checkout", source: INITIAL_CHECKOUT_TYPES_SOURCE }],
      {
        policy: DEMO_POLICY,
        message: "Seed checkout types and errors",
      },
    );

    const defsBoot = store.submitTransaction({
      branch: DEMO_BRANCH,
      baseSnapshot: bootBaseSnap.hash,
      operationClass: "requirement-edit",
      approvedRequirementEdit: true,
      operations: [
        { kind: "add", qualifiedName: "domain::apply-discount", source: APPLY_DISCOUNT_SOURCE },
        { kind: "add", qualifiedName: "domain::calculate-tax", source: CALCULATE_TAX_SOURCE },
        { kind: "add", qualifiedName: "domain::shipping-fee", source: SHIPPING_FEE_SOURCE },
        { kind: "add", qualifiedName: "domain::compute-total", source: COMPUTE_TOTAL_SOURCE },
        { kind: "add", qualifiedName: "domain::discount-preserves-non-negative", source: DISCOUNT_TEST_SOURCE },
        { kind: "add", qualifiedName: "checkout::CartRepo", source: CART_REPO_SERVICE_SOURCE },
        { kind: "add", qualifiedName: "checkout::Pricing", source: PRICING_SERVICE_SOURCE },
        { kind: "add", qualifiedName: "checkout::Orders", source: ORDERS_SERVICE_SOURCE },
        { kind: "add", qualifiedName: "checkout::checkout", source: CHECKOUT_INITIAL_SOURCE },
        { kind: "add", qualifiedName: "checkout::submit-checkout", source: SUBMIT_CHECKOUT_INITIAL_SOURCE },
      ],
      message: "Initial Checkout Effect TS store",
    });

    const initialSnap = defsBoot.ok ? defsBoot.snapshot : bootBaseSnap;
    const initialIndex = store.getSnapshotIndex(initialSnap.hash)!;
    verifySnapshotEvidence(initialIndex);

    previousSnapshot = null;
    timeline = [
      {
        hash: initialSnap.hash,
        shortHash: shortHash(initialSnap.hash),
        parent: null,
        message: "Initial Checkout Effect TS store",
        createdAt: initialSnap.createdAt ?? new Date().toISOString(),
        definitionCount: initialSnap.bindings.size,
      },
    ];
    events = [];
    selectedQualifiedName = "checkout::checkout";
    queryFilter = { kind: "all" };
    pendingConflict = null;
    pendingRequirementEdit = null;
    eventCounter = 0;
    variantToggle = 0;
    casDisjointCounter = 0;
    casConflictCounter = 0;

    return emit();
  }

  init();

  return {
    getState(): StoreDemoState {
      return cachedState;
    },

    subscribe(listener: (state: StoreDemoState) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    selectDefinition(qualifiedName: QualifiedName | null): void {
      selectedQualifiedName = qualifiedName;
      emit();
    },

    setQueryFilter(filter: QueryFilter): void {
      queryFilter = filter;
      emit();
    },

    runScenario(id: DemoScenarioId): StoreDemoEvent {
      const headSnap = store.getBranchSnapshot(DEMO_BRANCH)!;

      switch (id) {
        case "same-interface-cache-hit": {
          pendingConflict = null;
          pendingRequirementEdit = null;
          const nextSource = variantToggle % 2 === 0 ? CHECKOUT_VARIANT_A : CHECKOUT_VARIANT_B;
          variantToggle += 1;
          const event = executeProposal({
            agent: "agent-a",
            title: "Same-Interface Body Optimization (checkout::checkout)",
            scenarioId: id,
            baseSnapshot: headSnap.hash,
            operationClass: "impl-edit",
            operations: [
              {
                kind: "update",
                qualifiedName: "checkout::checkout",
                source: nextSource,
              },
            ],
            message: "Agent A: optimize checkout::checkout body (same Effect signature)",
          });
          selectedQualifiedName = "checkout::checkout";
          emit();
          return event;
        }

        case "capability-budget-reject": {
          pendingConflict = null;
          pendingRequirementEdit = null;
          const event = executeProposal({
            agent: "agent-b",
            title: "Capability Budget Violation (domain::fetch-live-discount)",
            scenarioId: id,
            baseSnapshot: headSnap.hash,
            operationClass: "impl-edit",
            operations: [
              {
                kind: "add",
                qualifiedName: "domain::fetch-live-discount",
                source: FORBIDDEN_DOMAIN_SOURCE,
              },
            ],
            message: "Agent B: attempt to call CartRepo.load inside pure domain namespace",
          });
          selectedQualifiedName = "domain::apply-discount";
          emit();
          return event;
        }

        case "requirement-edit-reject": {
          pendingConflict = null;
          const target = "domain::discount-preserves-non-negative";
          const event = executeProposal({
            agent: "agent-b",
            title: "Unauthorized Requirement Edit (test weakening)",
            scenarioId: id,
            baseSnapshot: headSnap.hash,
            operationClass: "impl-edit",
            operations: [
              {
                kind: "update",
                qualifiedName: target,
                source: WEAKENED_TEST_SOURCE,
              },
            ],
            message: "Agent B: attempt to weaken test assertion under impl-edit",
          });
          if (!event.result.ok && event.result.policyViolations) {
            pendingRequirementEdit = {
              agent: "agent-b",
              title: "Approve Requirement Edit (domain::discount-preserves-non-negative)",
              qualifiedName: target,
              source: WEAKENED_TEST_SOURCE,
              operation: "update",
              violations: event.result.policyViolations,
            };
          }
          selectedQualifiedName = target;
          emit();
          return event;
        }

        case "concurrent-cas-disjoint": {
          pendingConflict = null;
          pendingRequirementEdit = null;
          casDisjointCounter += 1;
          const sharedBase = headSnap.hash;
          const shippingCents = 795 + casDisjointCounter * 50;
          const taxRate = 8 + (casDisjointCounter % 3) + 1;

          // Agent A commits first against sharedBase
          executeProposal({
            agent: "agent-a",
            title: "Concurrent CAS Step 1: Agent A updates domain::shipping-fee",
            scenarioId: id,
            baseSnapshot: sharedBase,
            operationClass: "impl-edit",
            operations: [
              {
                kind: "update",
                qualifiedName: "domain::shipping-fee",
                source: `(signature shipping-fee (-> Int Int))\n(define shipping-fee [cents]\n  (if (>= cents 5000) 0 ${shippingCents}))`,
              },
            ],
            message: `Agent A: update shipping-fee threshold (${shippingCents}c)`,
          });

          // Agent B submits a disjoint edit against the SAME stale sharedBase -> auto-rebases!
          const eventB = executeProposal({
            agent: "agent-b",
            title: "Concurrent CAS Step 2: Agent B disjoint edit auto-rebases",
            scenarioId: id,
            baseSnapshot: sharedBase,
            operationClass: "impl-edit",
            operations: [
              {
                kind: "update",
                qualifiedName: "domain::calculate-tax",
                source: `(signature calculate-tax (-> Int Int))\n(define calculate-tax [amount]\n  (* amount ${taxRate}))`,
              },
            ],
            message: `Agent B: update calculate-tax factor to ${taxRate} (auto-rebased from stale base)`,
          });
          selectedQualifiedName = "domain::calculate-tax";
          emit();
          return eventB;
        }

        case "concurrent-cas-conflict": {
          pendingRequirementEdit = null;
          casConflictCounter += 1;
          const sharedBase = headSnap.hash;
          const agentABonus = casConflictCounter * 25;
          const agentBSource = `(signature apply-discount (-> Int Int Int))\n(define apply-discount [subtotal discount-cents]\n  (let [raw (- subtotal discount-cents)]\n    (if (< raw 0) 0 raw)))`;

          // Agent A commits first against sharedBase
          executeProposal({
            agent: "agent-a",
            title: "Concurrent CAS Step 1: Agent A updates domain::apply-discount",
            scenarioId: id,
            baseSnapshot: sharedBase,
            operationClass: "impl-edit",
            operations: [
              {
                kind: "update",
                qualifiedName: "domain::apply-discount",
                source: `(signature apply-discount (-> Int Int Int))\n(define apply-discount [subtotal discount-cents]\n  (- subtotal (+ discount-cents ${agentABonus})))`,
              },
            ],
            message: `Agent A: add ${agentABonus}c loyalty bonus in apply-discount`,
          });

          // Agent B edits the SAME definition from stale sharedBase -> real ConflictReport!
          const eventB = executeProposal({
            agent: "agent-b",
            title: "Concurrent CAS Step 2: Agent B overlaps domain::apply-discount",
            scenarioId: id,
            baseSnapshot: sharedBase,
            operationClass: "impl-edit",
            operations: [
              {
                kind: "update",
                qualifiedName: "domain::apply-discount",
                source: agentBSource,
              },
            ],
            message: "Agent B: clamp apply-discount floor at 0 (stale base)",
          });

          if (!eventB.result.ok && eventB.result.conflict) {
            pendingConflict = {
              agent: "agent-b",
              title: "Retry Agent B edit on new head (domain::apply-discount)",
              qualifiedName: "domain::apply-discount",
              source: agentBSource,
              operationClass: "impl-edit",
              report: eventB.result.conflict,
            };
          }
          selectedQualifiedName = "domain::apply-discount";
          emit();
          return eventB;
        }
      }
    },

    approveRequirementEdit(): StoreDemoEvent | null {
      if (!pendingRequirementEdit) return null;
      const pending = pendingRequirementEdit;
      const headSnap = store.getBranchSnapshot(DEMO_BRANCH)!;
      const op: TransactionOp =
        pending.operation === "remove"
          ? { kind: "remove", qualifiedName: pending.qualifiedName }
          : {
              kind: "update",
              qualifiedName: pending.qualifiedName,
              source: pending.source ?? WEAKENED_TEST_SOURCE,
            };

      const event = executeProposal({
        agent: pending.agent,
        title: `Approved Requirement Edit (${pending.qualifiedName})`,
        scenarioId: "approve-requirement-edit",
        baseSnapshot: headSnap.hash,
        operationClass: "requirement-edit",
        approvedRequirementEdit: true,
        operations: [op],
        message: `Approved requirement-edit on ${pending.qualifiedName}`,
      });
      if (event.result.ok) {
        pendingRequirementEdit = null;
      }
      emit();
      return event;
    },

    retryPendingConflict(): StoreDemoEvent | null {
      if (!pendingConflict) return null;
      const pending = pendingConflict;
      const headSnap = store.getBranchSnapshot(DEMO_BRANCH)!;
      const event = executeProposal({
        agent: pending.agent,
        title: `Retried on New Head (${pending.qualifiedName})`,
        scenarioId: "retry-conflict",
        baseSnapshot: headSnap.hash,
        operationClass: pending.operationClass,
        operations: [
          {
            kind: "update",
            qualifiedName: pending.qualifiedName,
            source: pending.source,
          },
        ],
        message: `Agent B: retry ${pending.qualifiedName} against new head ${shortHash(headSnap.hash)}`,
      });
      if (event.result.ok) {
        pendingConflict = null;
      }
      emit();
      return event;
    },

    submitCustomEdit(input: CustomEditInput): StoreDemoEvent {
      const headSnap = store.getBranchSnapshot(DEMO_BRANCH)!;
      const agent = input.author ?? "agent-a";
      const opKind: "add" | "update" = headSnap.bindings.has(input.qualifiedName) ? "update" : "add";
      const event = executeProposal({
        agent,
        title: `Custom ${opKind} (${input.qualifiedName})`,
        scenarioId: "custom-edit",
        baseSnapshot: headSnap.hash,
        operationClass: input.operationClass,
        approvedRequirementEdit: input.approvedRequirementEdit,
        operations: [
          {
            kind: opKind,
            qualifiedName: input.qualifiedName,
            source: input.source,
          },
        ],
        message: input.message ?? `Custom ${input.operationClass} on ${input.qualifiedName}`,
      });

      if (!event.result.ok && event.result.policyViolations?.some((v) => v.rule === "requirement-edit")) {
        pendingRequirementEdit = {
          agent,
          title: `Approve Requirement Edit (${input.qualifiedName})`,
          qualifiedName: input.qualifiedName,
          source: input.source,
          operation: "update",
          violations: event.result.policyViolations,
        };
      } else if (event.result.ok) {
        pendingRequirementEdit = null;
        pendingConflict = null;
      }

      selectedQualifiedName = input.qualifiedName;
      emit();
      return event;
    },

    reset(): StoreDemoState {
      return init();
    },
  };
}
