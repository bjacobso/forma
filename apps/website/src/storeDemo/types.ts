import type {
  BranchPolicy,
  BranchRef,
  ConflictReport,
  EvidenceCacheStats,
  InterfaceImpact,
  OperationClass,
  PolicyViolation,
  ProjectedModuleSource,
  QualifiedName,
  SnapshotDiff,
  SnapshotHash,
  TransactionCommitMetrics,
  TransactionResult,
} from "@forma-language/core/store-policies";
import type {
  DefHash,
  DefinitionDetails,
  DefinitionRecord,
  StoreDefinitionKind,
} from "@forma-language/core/store-queries";

export type {
  BranchPolicy,
  BranchRef,
  ConflictReport,
  DefHash,
  DefinitionDetails,
  DefinitionRecord,
  EvidenceCacheStats,
  InterfaceImpact,
  OperationClass,
  PolicyViolation,
  ProjectedModuleSource,
  QualifiedName,
  SnapshotDiff,
  SnapshotHash,
  StoreDefinitionKind,
  TransactionCommitMetrics,
  TransactionResult,
};

export type AgentId = "agent-a" | "agent-b";

export type DemoScenarioId =
  | "same-interface-cache-hit"
  | "capability-budget-reject"
  | "requirement-edit-reject"
  | "concurrent-cas-disjoint"
  | "concurrent-cas-conflict";

export interface DemoScenarioMeta {
  readonly id: DemoScenarioId;
  readonly label: string;
  readonly shortLabel: string;
  readonly agent: AgentId;
  readonly summary: string;
  readonly expectedOutcome: "commit" | "policy-violation" | "cas-conflict";
}

export type QueryFilter =
  | { readonly kind: "all" }
  | { readonly kind: "capability"; readonly query: string }
  | { readonly kind: "error"; readonly query: string }
  | { readonly kind: "dependents"; readonly target: string };

export interface StoreDefinitionSummary {
  readonly qualifiedName: QualifiedName;
  readonly name: string;
  readonly moduleId: string;
  readonly hash: DefHash;
  readonly shortHash: string;
  readonly kind: StoreDefinitionKind;
  readonly signature?: string | undefined;
  readonly requirements: readonly string[];
  readonly errors: readonly string[];
  readonly authoredSource?: string | undefined;
  readonly dependentCount: number;
  readonly dependencyCount: number;
  readonly cachedEvidenceKinds: readonly string[];
}

export interface SnapshotTimelineEntry {
  readonly hash: SnapshotHash;
  readonly shortHash: string;
  readonly parent: SnapshotHash | null;
  readonly message: string;
  readonly createdAt: string;
  readonly definitionCount: number;
  readonly agent?: AgentId | undefined;
}

export type StoreDemoEventKind =
  | DemoScenarioId
  | "approve-requirement-edit"
  | "retry-conflict"
  | "custom-edit";

export interface StoreDemoEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly agent: AgentId;
  readonly title: string;
  readonly scenarioId?: StoreDemoEventKind | undefined;
  readonly operationClass: OperationClass;
  readonly baseSnapshot: SnapshotHash;
  readonly result: TransactionResult;
  readonly cacheHitsDelta: number;
  readonly cacheMissesDelta: number;
  readonly retypecheckedDefs: readonly QualifiedName[];
  readonly cachedDefs: readonly QualifiedName[];
}

export interface PendingConflict {
  readonly agent: AgentId;
  readonly title: string;
  readonly qualifiedName: QualifiedName;
  readonly source: string;
  readonly operationClass: OperationClass;
  readonly report: ConflictReport;
}

export interface PendingRequirementEdit {
  readonly agent: AgentId;
  readonly title: string;
  readonly qualifiedName: QualifiedName;
  readonly source?: string | undefined;
  readonly operation: "update" | "remove";
  readonly violations: readonly PolicyViolation[];
}

export interface CustomEditInput {
  readonly qualifiedName: QualifiedName;
  readonly source: string;
  readonly operationClass: OperationClass;
  readonly approvedRequirementEdit?: boolean | undefined;
  readonly author?: AgentId | undefined;
  readonly message?: string | undefined;
}

export interface StoreDemoState {
  readonly branch: string;
  readonly branches: readonly BranchRef[];
  readonly headSnapshot: SnapshotHash;
  readonly shortHeadSnapshot: string;
  readonly previousSnapshot: SnapshotHash | null;
  readonly policy: BranchPolicy;
  readonly timeline: readonly SnapshotTimelineEntry[];
  readonly definitions: readonly StoreDefinitionSummary[];
  readonly filteredDefinitions: readonly StoreDefinitionSummary[];
  readonly queryFilter: QueryFilter;
  readonly availableCapabilities: readonly string[];
  readonly availableErrors: readonly string[];
  readonly selectedQualifiedName: QualifiedName | null;
  readonly selectedDefinition: DefinitionDetails | null;
  readonly selectedDependents: readonly DefinitionRecord[];
  readonly selectedDependencies: readonly DefinitionRecord[];
  readonly cacheStats: EvidenceCacheStats;
  readonly events: readonly StoreDemoEvent[];
  readonly latestEvent: StoreDemoEvent | null;
  readonly pendingConflict: PendingConflict | null;
  readonly pendingRequirementEdit: PendingRequirementEdit | null;
  readonly effectTypeScript: string;
  readonly effectTypeScriptDiagnostics: readonly string[];
  readonly projectedSources: readonly ProjectedModuleSource[];
  readonly snapshotDiff: SnapshotDiff | null;
  readonly scenarios: readonly DemoScenarioMeta[];
}

export interface StoreDemoController {
  getState(): StoreDemoState;
  subscribe(listener: (state: StoreDemoState) => void): () => void;
  selectDefinition(qualifiedName: QualifiedName | null): void;
  setQueryFilter(filter: QueryFilter): void;
  runScenario(id: DemoScenarioId): StoreDemoEvent;
  approveRequirementEdit(): StoreDemoEvent | null;
  retryPendingConflict(): StoreDemoEvent | null;
  submitCustomEdit(input: CustomEditInput): StoreDemoEvent;
  reset(): StoreDemoState;
}
