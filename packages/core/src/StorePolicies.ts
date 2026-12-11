export * from "./store/tx-types.js";

export {
  capabilityAllowed,
  evaluateBranchPolicies,
  hashBranchPolicy,
  hashBranchPolicy as hashPolicyConfig,
  isRequirementDefinition,
  matchesNamespace,
  namespaceOfQualifiedName,
  type PolicySnapshotView,
} from "./store/policies.js";

export {
  InMemorySnapshotBackend,
  TransactionalStore,
  buildIndexFromSnapshot,
  computeSnapshotHash,
  deserializeSnapshot,
  diffSnapshots,
  isSameInterface,
  makeQualifiedName,
  serializeSnapshot,
  splitQualifiedName,
  type CreateBranchOptions,
  type DefinitionLookup,
  type TransactionalStoreOptions,
} from "./store/transactions.js";

export {
  classifyOperationClass,
  exportSnapshotToSources,
  importSourcesAsTransaction,
  type ExportSnapshotOptions,
  type ImportSourcesOptions,
  type ProjectedModuleSource,
  type ProjectionSnapshot,
} from "./store/projection.js";

export {
  exportSnapshotToMarkdown,
  importMarkdownAsTransaction,
  moduleIdToMarkdownPath,
  type ExportMarkdownOptions,
  type ImportMarkdownOptions,
  type MarkdownDocumentInput,
  type ProjectedMarkdownModule,
} from "./store/markdown-projection.js";

export {
  EVIDENCE_FORMAT_VERSION,
  EVIDENCE_KEY_VERSION,
  EvidenceCache,
  EvidenceCacheRejectionError,
  InMemoryEvidenceBackend,
  cachedArtifact,
  cachedTypecheck,
  checkEvidenceCacheability,
  compareEvidenceRecords,
  hashEvidenceKey,
  serializeEvidenceKey,
  type ArtifactEvidencePayload,
  type CachedArtifactOptions,
  type CachedTypecheckOptions,
  type EvidenceCacheRejectionReason,
  type EvidenceCacheStats,
  type EvidenceCacheabilityResult,
  type EvidenceKey,
  type EvidencePayload,
  type EvidenceRecord,
  type EvidenceStoreBackend,
  type EvidenceTrustAccount,
  type GetOrComputeOptions,
  type GetOrComputeResult,
  type TestEvidencePayload,
  type TrustAccount,
  type TypecheckEvidencePayload,
  type VerificationEvidencePayload,
} from "./store/evidence-cache.js";

export {
  DEFAULT_TOOLCHAIN_LANGUAGE_PROFILE,
  INPUT_DIGEST_VERSION,
  PRELUDE_DIGEST_VERSION,
  TOOLCHAIN_DIGEST_VERSION,
  computeInputDigest,
  computePreludeDigest,
  computeToolchainDigest,
  defaultArtifactToolchain,
  defaultTypecheckToolchain,
  type InputDigest,
  type PreludeDigestEntry,
  type ToolchainDigest,
  type ToolchainSpec,
} from "./store/toolchain-digest.js";
