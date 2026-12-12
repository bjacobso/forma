/** Shared, versioned contract for the TypeScript host and JSON process boundary. */
import { Schema } from "effect";
import * as Engine from "@forma-language/core/engine";
import type { LanguageHost, TypeSchemeExpr, ValueProjection, OutlineItem, SemanticCompareReport, SemanticReviewProposal, SemanticTypedValue, SemanticValueDomain } from "./types.js";
import type { JournalRequest, JournalValue } from "./journal.js";
import type { TsLanguageHost } from "./ts-host.js";
import {
  SEMANTIC_ERROR_CODES,
  SEMANTIC_MAX_LIMITS,
  SEMANTIC_REPORT_VERSION,
  validateCompareRequest,
  validateSemanticLimits,
  validateTypedValue,
} from "./semantic/contract.js";
import { MAX_SHRINK_STEPS } from "./semantic/distinguish.js";
import { COMPARISON_OPERATORS } from "./semantic/generate.js";
import {
  SEMANTIC_REVIEW_ERROR_CODES,
  SEMANTIC_REVIEW_PROPOSAL_VERSION,
} from "./semantic/review.js";
import {
  decodeSemanticRevisionHandle,
  decodeSemanticValueDomain,
  semanticValidationDiagnostics,
  utf8ByteLength,
} from "./abi-projections.js";

export const HOST_ABI_VERSION = "0.2.0";
// SemVer 2.0: numeric prerelease identifiers cannot have leading zeroes.
export const semverVersion = Schema.String.check(Schema.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u));
const id = Schema.String.check(Schema.isMinLength(1));
const optionalString = Schema.optionalKey(Schema.String);
const offsetSpan = Schema.Struct({ start: Schema.Int, end: Schema.Int }).annotate({ identifier: "OffsetSpan" });
const identity = Schema.Struct({
  version: Schema.Literal(1), idPrefix: Schema.String, nextId: Schema.Int,
  nodes: Schema.Array(Schema.Struct({
    id, kind: Schema.Literals(["List", "Vector", "Map", "Set", "Symbol", "String", "Number", "Boolean", "ReaderMacro", "Error", "Comment"]),
    span: offsetSpan, parent: Schema.Union([Schema.String, Schema.Null]), index: Schema.Int,
  })),
  errors: Schema.Array(Schema.Struct({ message: Schema.String, span: offsetSpan })),
}).annotate({ identifier: "SyntaxIdentity" });
export const TypeScheme: Schema.Codec<TypeSchemeExpr> = Schema.suspend(() => Schema.Union([
  Schema.Struct({ kind: Schema.Literal("type"), name: id }),
  Schema.Struct({ kind: Schema.Literal("any") }),
  Schema.Struct({ kind: Schema.Literal("function"), params: Schema.Array(TypeScheme), result: TypeScheme }),
  Schema.Struct({ kind: Schema.Literal("variadic-function"), params: Schema.Array(TypeScheme), rest: TypeScheme, result: TypeScheme }),
  Schema.Struct({ kind: Schema.Literal("list"), item: TypeScheme }),
  Schema.Struct({ kind: Schema.Literal("map"), key: TypeScheme, value: TypeScheme }),
])).annotate({ identifier: "TypeScheme" });
const policy = Schema.Struct({
  defaultBuiltinScheme: Schema.optionalKey(Schema.Literals(["kernel", "none"])),
  unboundSymbols: Schema.optionalKey(Schema.Array(Schema.Struct({
    match: Schema.Struct({ kind: Schema.Literals(["exact", "prefix"]), value: Schema.String }),
    type: TypeScheme, reason: optionalString,
  }))),
}).annotate({ identifier: "TypePolicy" });
const builtin = Schema.Struct({ name: id, typeScheme: Schema.optionalKey(TypeScheme),
  arity: Schema.optionalKey(Schema.Union([Schema.Int, Schema.Struct({min: Schema.Int, max: Schema.optionalKey(Schema.Int)})])),
  handler: Schema.optionalKey(Schema.Struct({ kind: Schema.Literal("host-effect"), effect: id })),
  purity: Schema.optionalKey(Schema.Literals(["pure", "read", "write", "service"])),
}).annotate({ identifier: "HostBuiltin" });
const hostBuiltins = (input: readonly (typeof builtin.Type)[] | undefined) => input?.map(b => ({...b, arity:b.arity ?? {min:0}, handler:b.handler ?? {kind:"host-effect" as const, effect:b.name}}));
export const JsonValueProjection: Schema.Codec<ValueProjection> = Schema.suspend(() => Schema.Union([
  Schema.Struct({ kind: Schema.Literal("nil"), valueRef: optionalString }),
  Schema.Struct({ kind: Schema.Literal("bool"), valueRef: optionalString, value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("int"), valueRef: optionalString, value: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("float"), valueRef: optionalString, value: Schema.Union([Schema.Number, Schema.Literals(["NaN", "Infinity", "-Infinity", "-0"])]) }),
  Schema.Struct({ kind: Schema.Literals(["string", "symbol", "keyword"]), valueRef: optionalString, value: Schema.String }),
  Schema.Struct({ kind: Schema.Literals(["list", "vector"]), valueRef: optionalString, items: Schema.Array(value) }),
  Schema.Struct({ kind: Schema.Literal("map"), valueRef: optionalString, entries: Schema.Array(Schema.Struct({ key: value, value })) }),
  Schema.Struct({ kind: Schema.Literal("opaque"), valueRef: optionalString, tag: Schema.String, display: optionalString }),
  Schema.Struct({ kind: Schema.Literal("function"), valueRef: id, display: optionalString }),
])).annotate({ identifier: "ValueProjection" });
const value = JsonValueProjection;
const configuration = { hostBuiltins: Schema.optionalKey(Schema.Array(builtin)), typePolicy: Schema.optionalKey(policy) };
const variables = Schema.optionalKey(Schema.Array(Schema.Struct({ name: id, value })));
const projects = Schema.optionalKey(Schema.Array(Schema.Struct({ id, base: id, prelude: optionalString, modules: Schema.optionalKey(Schema.Array(id)) })));
const packages = Schema.optionalKey(Schema.Struct({
  packages: Schema.Array(Schema.Struct({
    name: id, version: optionalString, exports: Schema.Record(Schema.String, Schema.String),
    dependencies: Schema.optionalKey(Schema.Array(id)), prelude: optionalString,
  })),
  dependencies: Schema.optionalKey(Schema.Array(id)),
}));
const source = { source: Schema.String, sourceId: optionalString };
const sessionSource = { source: optionalString, sourceId: optionalString, sessionId: optionalString };
const session = { sessionId: id };
const document = Schema.Struct({ ...source, sourceId: id, kind: Schema.optionalKey(Schema.Literals(["source", "prelude", "generated"])) });
const stepLimit = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)));
const resultProjection = Schema.optionalKey(Schema.Array(Schema.Literals(["printed", "plain-json", "triple-value", "truthy", "summary"])));
const observe = Schema.optionalKey(Schema.Struct({
  identity: Schema.optionalKey(identity),
  maxRecords: Schema.optionalKey(Schema.Int), maxItems: Schema.optionalKey(Schema.Int),
  maxDepth: Schema.optionalKey(Schema.Int), maxStringLength: Schema.optionalKey(Schema.Int),
}));
const evaluation = { ...session, variables, stepLimit, observe, resultProjection, evaluationId: optionalString,
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  maxExpansionSteps: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  maxResultBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  retainValues: Schema.optionalKey(Schema.Literals(["none", "functions", "all"])) };
const artifact = { ...session, sourceId: optionalString, sourceIds: Schema.optionalKey(Schema.Array(id)), backend: optionalString };
const span = Schema.Struct({ sourceId: Schema.String, startOffset: Schema.Number, endOffset: Schema.Number,
  startLine: Schema.optional(Schema.Number), startColumn: Schema.optional(Schema.Number), endLine: Schema.optional(Schema.Number), endColumn: Schema.optional(Schema.Number) }).annotate({ identifier: "Span" });
const diagnosticEdit = Schema.Struct({ span, newText: Schema.String });
const repairPlan = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  confidence: Schema.Literals(["safe", "likely", "speculative"]),
  sourceDigest: Schema.optional(Schema.String),
  edits: Schema.Array(diagnosticEdit),
  obligations: Schema.optional(Schema.Array(Schema.String)),
}).annotate({ identifier: "RepairPlan" });
export const JsonDiagnostic = Schema.Struct({
  code: Schema.String, severity: Schema.Literals(["error", "warning", "info"]), message: Schema.String,
  phase: Schema.optional(Schema.String), span: Schema.optional(span), details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  related: Schema.optional(Schema.Array(Schema.Struct({span,message:Schema.String}))),
  help: Schema.optional(Schema.String),
  fix: Schema.optional(Schema.Array(diagnosticEdit)),
  repairs: Schema.optional(Schema.Array(repairPlan)),
}).annotate({ identifier: "Diagnostic" });
/** Payloads are operation-specific host projections or engine debug trees. */
export const JsonResponse = Schema.Struct({
  ok: Schema.Boolean, value: Schema.optionalKey(Schema.Unknown), type: optionalString,
  typedCore: Schema.optionalKey(Schema.Unknown), diagnostics: Schema.Array(JsonDiagnostic),
});
export type JsonResponse = typeof JsonResponse.Type;
const envelope = (value: unknown, diagnostics: readonly Engine.Diagnostic[] = []): JsonResponse => ({ ok: !diagnostics.some(d => d.severity === "error"), value, diagnostics });

const optionalIdentity = Schema.optionalKey(identity);
const base = Schema.Struct({ source: Schema.String, identity });
const outlineItem: Schema.Codec<OutlineItem> = Schema.suspend(() => Schema.Struct({
  id: Schema.String, text: Schema.String, children: Schema.Array(outlineItem),
})).annotate({ identifier: "OutlineItem" });
const symbolInput = { ...source, identity: optionalIdentity, sessionId: optionalString,
  documents: Schema.optionalKey(Schema.Array(Schema.Struct({ ...document.fields, identity: optionalIdentity }))) };
const position = { offset: Schema.optionalKey(Schema.Int), nodeId: optionalString };

// Structural results are described explicitly; engine debug trees remain open JSON.
const diagnostics = Schema.Array(JsonDiagnostic);
export const JsonJournalValue: Schema.Codec<JournalValue> = Schema.suspend(() => Schema.Union([
  Schema.Struct({ kind: Schema.Literal("nil") }),
  Schema.Struct({ kind: Schema.Literal("bool"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("int"), value: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("float"), value: Schema.Union([Schema.Number, Schema.Literals(["NaN", "Infinity", "-Infinity", "-0"])]) }),
  Schema.Struct({ kind: Schema.Literals(["string", "symbol", "keyword"]), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literals(["list", "vector"]), items: Schema.Array(JsonJournalValue) }),
  Schema.Struct({ kind: Schema.Literal("map"), entries: Schema.Array(Schema.Struct({ key: JsonJournalValue, value: JsonJournalValue })) }),
  Schema.Struct({ kind: Schema.Literal("function"), ordinal: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("redacted") }),
])).annotate({ identifier: "JournalValue" });
const journalDigest = Schema.Struct({ id: Schema.String, sha256: Schema.String });
const journalHeader = Schema.Struct({
  format: Schema.Literal("forma-journal/v1"),
  engine: Schema.String,
  program: Schema.Struct({
    sources: Schema.Array(journalDigest),
    preludes: Schema.Array(journalDigest),
    entry: Schema.String,
    revision: Schema.optionalKey(Schema.Int),
  }),
  builtins: Schema.Array(Schema.Struct({ name: id, effect: id })),
}).annotate({ identifier: "JournalHeader" });
const journalEntry = Schema.Struct({
  seq: Schema.Int,
  evaluation: Schema.Array(Schema.Int),
  effect: Schema.String,
  name: Schema.String,
  args: Schema.Array(JsonJournalValue),
  outcome: Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), value: JsonJournalValue }),
    Schema.Struct({ ok: Schema.Literal(false), diagnostics }),
  ]),
}).annotate({ identifier: "JournalEntry" });
const journal = Schema.optionalKey(Schema.Union([
  Schema.Struct({ mode: Schema.Literal("record") }),
  Schema.Struct({
    mode: Schema.Literal("replay"),
    journal: Schema.Struct({ header: journalHeader, entries: Schema.Array(journalEntry) }).annotate({ identifier: "HostCallJournal" }),
    onExhausted: Schema.optionalKey(Schema.Literals(["fail", "pause"])),
    allowProgramMismatch: Schema.optionalKey(Schema.Boolean),
    record: Schema.optionalKey(Schema.Boolean),
  }),
]));
const journalArg = (input: unknown): JournalRequest | undefined => input as JournalRequest | undefined;
const nodeDescription = Schema.Struct({
  id, kind: Schema.Literals(["List", "Vector", "Map", "Set", "Symbol", "String", "Number", "Boolean", "ReaderMacro", "Error", "Comment"]), text: Schema.String,
  parent: Schema.Union([Schema.String, Schema.Null]), head: optionalString,
  path: Schema.Array(Schema.String), topLevel: Schema.Struct({ id, text: Schema.String }),
}).annotate({ identifier: "NodeDescription" });
const definition = Schema.Struct({
  key: Schema.String, name: Schema.String,
  kind: Schema.Literals(["value", "function", "macro", "type", "constructor", "method", "declaration", "parameter", "local"]),
  scope: Schema.Literals(["global", "local"]), nodeId: id, span, form: Schema.String,
  formNodeId: optionalString, scopeNodeId: optionalString,
}).annotate({ identifier: "Definition" });
const reference = Schema.Struct({
  name: Schema.String, nodeId: id, span,
  resolution: Schema.Literals(["definition", "builtin", "form", "unresolved"]), definition: optionalString,
}).annotate({ identifier: "Reference" });
const editPlace = Schema.Union([
  Schema.Struct({ before: id }), Schema.Struct({ after: id }),
  Schema.Struct({ parent: Schema.Union([Schema.String, Schema.Null]), index: Schema.optionalKey(Schema.Int) }),
]);
const insertion = Schema.Struct({ at: editPlace, text: Schema.String, cursor: Schema.Int }).annotate({ identifier: "Insertion" });
const outlineErrors = Schema.Array(Schema.Struct({ id: Schema.String, message: Schema.String }));
const typeProjection = Schema.Struct({ kind: Schema.String, display: Schema.String });
const evaluationResult = Schema.Struct({
  value, printed: optionalString, type: Schema.optionalKey(typeProjection),
  projected: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)), steps: Schema.optionalKey(Schema.Number), diagnostics,
  observations: Schema.optionalKey(Schema.Struct({
    records: Schema.Array(Schema.Struct({ nodeId: id, span, count: Schema.Int,
      value: Schema.optionalKey(value), failure: Schema.optionalKey(JsonDiagnostic) })),
    truncated: Schema.Boolean,
    limits: Schema.Struct({ maxRecords: Schema.Int, maxItems: Schema.Int, maxDepth: Schema.Int, maxStringLength: Schema.Int }),
  })),
});
const editResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), sourceId: Schema.String, source: Schema.String, identity,
    changes: Schema.Struct({ added: Schema.Array(id), removed: Schema.Array(id), moved: Schema.Array(id), edited: Schema.Array(id) }),
    forms: Schema.Array(Schema.Struct({ id, before: optionalString, after: optionalString })),
  }),
  Schema.Struct({ ok: Schema.Literal(false), sourceId: Schema.String,
    errors: Schema.Array(Schema.Struct({ op: Schema.Int, code: Schema.String, message: Schema.String })),
  }),
]);
const formSlotsResult = Schema.Struct({
  sourceId: Schema.String,
  form: Schema.optionalKey(Schema.Struct({ name: Schema.String, nodeId: id, span, phase: Schema.Literals(["meta", "domain"]), doc: optionalString })),
  identifiers: Schema.Array(Schema.Struct({ name: Schema.String, kind: Schema.Literals(["Symbol", "String", "Value"]), declaration: Schema.Boolean,
    doc: optionalString, nodeId: optionalString, span: Schema.optionalKey(span), insertion: Schema.optionalKey(insertion) })),
  slots: Schema.Array(Schema.Struct({
    name: Schema.String, mode: Schema.Literals(["value", "expr", "form"]), required: Schema.Boolean, many: Schema.Boolean,
    type: optionalString, doc: optionalString, aliases: Schema.Array(Schema.String), childForm: optionalString,
    childForms: Schema.optionalKey(Schema.Array(Schema.String)),
    occurrences: Schema.Array(Schema.Struct({ nodeId: id, span, values: Schema.Array(Schema.Struct({ nodeId: id, span })) })),
    empty: Schema.Boolean, missing: Schema.Boolean, available: Schema.Boolean, placeholder: Schema.String, insertion,
  })),
  activeSlot: optionalString, unknownSlots: Schema.Array(Schema.Struct({ name: Schema.String, nodeId: id })),
});
const response = (payload: Schema.Codec<unknown>) => Schema.Struct({ ...JsonResponse.fields, value: Schema.optionalKey(payload) });

interface OperationContext { readonly host: TsLanguageHost; readonly sessions: Set<string> }
const operation = <N extends string, F extends Schema.Struct.Fields>(
  name: N, fields: F,
  project: (context: OperationContext, request: Schema.Struct.Type<F>) => Promise<JsonResponse>,
  payload: Schema.Codec<unknown> = Schema.Unknown,
) => ({
  name,
  request: Schema.Struct({ op: Schema.Literal(name), abiVersion: Schema.optionalKey(semverVersion), ...fields }),
  response: response(payload),
  sessionScope: "sessionId" in fields ? (fields.sessionId === id ? "required" : "optional") : "none",
  // Called only after decoding the discriminated request union at the boundary.
  project: (context: OperationContext, request: unknown) => project(context, request as Schema.Struct.Type<F>),
});
const describedDefinition = Schema.Struct({ name: id, sourceId: Schema.String, signature: Schema.String, doc: optionalString });
const descriptionResult = Schema.Struct({
  forms: Schema.Array(Schema.Struct({
    name: id, sourceId: Schema.String, doc: optionalString,
    identifiers: Schema.Array(Schema.Struct({ name: id, kind: Schema.Literals(["Symbol", "String", "Value"]), declaration: Schema.optionalKey(Schema.Boolean), doc: optionalString })),
    slots: Schema.Array(Schema.Struct({ name: id, mode: Schema.Literals(["value", "expr", "form"]), required: Schema.Boolean, many: Schema.Boolean,
      type: optionalString, typeFrom: optionalString, aliases: Schema.optionalKey(Schema.Array(Schema.String)), childShape: Schema.optionalKey(Schema.Unknown), doc: optionalString })),
    result: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("constant"), type: Schema.String }),
      Schema.Struct({ kind: Schema.Literals(["slot-type", "declaration-result", "declaration-ref-result"]), slot: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("hook"), fn: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("none") }),
    ]), ir: optionalString, examples: Schema.Array(Schema.String),
  })),
  functions: Schema.Array(describedDefinition), types: Schema.Array(describedDefinition), diagnostics,
});

const storeDefinitionKind = Schema.Literals([
  "define",
  "type",
  "error",
  "service",
  "layer",
  "class",
  "instance",
  "form",
  "macro",
  "test",
  "declaration",
]);
const storeDefinitionDetails = Schema.Struct({
  hash: id,
  kind: storeDefinitionKind,
  name: Schema.String,
  qualifiedName: Schema.String,
  moduleId: Schema.String,
  signature: optionalString,
  canonicalSignature: optionalString,
  requirements: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
  authoredSource: optionalString,
  docstring: optionalString,
  span: Schema.optionalKey(Schema.Struct({ start: Schema.Int, end: Schema.Int, sourceId: optionalString })),
  languageProfile: Schema.String,
  dependencies: Schema.Array(Schema.String),
  formDependencies: Schema.Array(Schema.String),
  opaqueRefs: Schema.Array(Schema.Struct({
    kind: Schema.Literals(["builtin", "external-package", "native-provider"]),
    name: Schema.String,
    signature: Schema.String,
    runtimeDigest: Schema.String,
  })),
  scc: Schema.optionalKey(Schema.Struct({ sccHash: Schema.String, memberIndex: Schema.Int, memberCount: Schema.Int })),
  evidence: Schema.optionalKey(Schema.Struct({
    defHash: Schema.String,
    kinds: Schema.Array(Schema.Literals(["typecheck", "artifact", "test", "verification"])),
    records: Schema.Array(Schema.Unknown),
  })),
  ambiguousMatches: Schema.optionalKey(Schema.Array(Schema.String)),
}).annotate({ identifier: "DefinitionDetails" });
const getDefinitionResult = Schema.Struct({
  definition: Schema.optionalKey(storeDefinitionDetails),
  diagnostics,
});
const graphDefinitionsResult = Schema.Struct({
  target: optionalString,
  definitions: Schema.Array(storeDefinitionDetails),
  diagnostics,
});
const queryByCapabilityResult = Schema.Struct({
  capability: Schema.String,
  definitions: Schema.Array(storeDefinitionDetails),
  diagnostics,
});
const queryByErrorResult = Schema.Struct({
  error: Schema.String,
  definitions: Schema.Array(storeDefinitionDetails),
  diagnostics,
});

const branchPolicySchema = Schema.Struct({
  protected: Schema.optionalKey(Schema.Boolean),
  dependencyBoundaries: Schema.optionalKey(Schema.Array(Schema.Struct({
    from: Schema.String,
    allow: Schema.optionalKey(Schema.Array(Schema.String)),
    deny: Schema.optionalKey(Schema.Array(Schema.String)),
  }))),
  capabilityBudgets: Schema.optionalKey(Schema.Array(Schema.Struct({
    namespace: Schema.String,
    maxRequirements: Schema.Array(Schema.String),
  }))),
  requirementEdit: Schema.optionalKey(Schema.Struct({
    requireExplicitClass: Schema.optionalKey(Schema.Boolean),
    requireApproval: Schema.optionalKey(Schema.Boolean),
  })),
  evidenceGates: Schema.optionalKey(Schema.Struct({
    requiredKinds: Schema.Array(Schema.Literals(["typecheck", "artifact", "test", "verification"])),
    rejectInconclusiveVerification: Schema.optionalKey(Schema.Boolean),
    requireDeterministicTests: Schema.optionalKey(Schema.Boolean),
  })),
  evolution: Schema.optionalKey(Schema.Struct({
    publishedNamespaces: Schema.Array(Schema.String),
    mode: Schema.Literals(["add-only", "backward-compatible"]),
  })),
}).annotate({ identifier: "BranchPolicy" });

const transactionOpSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("add"),
    qualifiedName: id,
    source: optionalString,
  }),
  Schema.Struct({
    kind: Schema.Literal("update"),
    qualifiedName: id,
    source: optionalString,
  }),
  Schema.Struct({
    kind: Schema.Literal("rename"),
    from: id,
    to: id,
    displayName: optionalString,
  }),
  Schema.Struct({
    kind: Schema.Literal("remove"),
    qualifiedName: id,
  }),
  Schema.Struct({
    kind: Schema.Literal("move"),
    from: id,
    toModuleId: id,
    newName: optionalString,
  }),
]).annotate({ identifier: "TransactionOp" });

const branchRefViewSchema = Schema.Struct({
  name: Schema.String,
  head: Schema.String,
  updatedAt: Schema.String,
}).annotate({ identifier: "BranchRefView" });

const snapshotViewSchema = Schema.Struct({
  hash: Schema.String,
  parent: Schema.Union([Schema.String, Schema.Null]),
  bindings: Schema.Record(Schema.String, Schema.String),
  policies: Schema.String,
  policyConfig: branchPolicySchema,
  languageProfile: Schema.String,
  createdAt: Schema.String,
  message: optionalString,
}).annotate({ identifier: "SnapshotView" });

const affectedDependentSchema = Schema.Struct({
  qualifiedName: Schema.String,
  hash: Schema.String,
});

const interfaceImpactSchema = Schema.Struct({
  qualifiedName: Schema.String,
  oldHash: Schema.String,
  newHash: Schema.String,
  kind: Schema.Literals(["same-interface", "interface-changed"]),
  oldSignature: optionalString,
  newSignature: optionalString,
  oldRequirements: Schema.Array(Schema.String),
  newRequirements: Schema.Array(Schema.String),
  oldErrors: Schema.Array(Schema.String),
  newErrors: Schema.Array(Schema.String),
  affectedDependents: Schema.Array(affectedDependentSchema),
  reboundDependents: Schema.Array(affectedDependentSchema),
  unupdatedDependents: Schema.Array(affectedDependentSchema),
}).annotate({ identifier: "InterfaceImpact" });

const snapshotDiffSchema = Schema.Struct({
  fromSnapshot: Schema.String,
  toSnapshot: Schema.String,
  added: Schema.Array(Schema.Struct({
    qualifiedName: Schema.String,
    hash: Schema.String,
    kind: storeDefinitionKind,
    signature: optionalString,
  })),
  removed: Schema.Array(Schema.Struct({
    qualifiedName: Schema.String,
    hash: Schema.String,
    kind: storeDefinitionKind,
    signature: optionalString,
  })),
  updated: Schema.Array(Schema.Struct({
    qualifiedName: Schema.String,
    oldHash: Schema.String,
    newHash: Schema.String,
    kind: storeDefinitionKind,
    interfaceChanged: Schema.Boolean,
    oldSignature: optionalString,
    newSignature: optionalString,
    oldRequirements: Schema.Array(Schema.String),
    newRequirements: Schema.Array(Schema.String),
    oldErrors: Schema.Array(Schema.String),
    newErrors: Schema.Array(Schema.String),
  })),
  renamed: Schema.Array(Schema.Struct({
    from: Schema.String,
    to: Schema.String,
    hash: Schema.String,
  })),
}).annotate({ identifier: "SnapshotDiff" });

const conflictReportSchema = Schema.Struct({
  branch: Schema.String,
  baseSnapshot: Schema.String,
  headSnapshot: Schema.String,
  conflicts: Schema.Array(Schema.Struct({
    reason: Schema.Literals(["name-collision", "dependency-changed", "removed-dependency"]),
    qualifiedName: Schema.String,
    baseHash: optionalString,
    headHash: optionalString,
    proposedHash: optionalString,
    message: Schema.String,
  })),
}).annotate({ identifier: "ConflictReport" });

const policyViolationSchema = Schema.Struct({
  rule: Schema.Literals(["dependency-boundary", "capability-budget", "requirement-edit", "evidence-gate", "evolution"]),
  qualifiedName: optionalString,
  message: Schema.String,
  details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
}).annotate({ identifier: "PolicyViolation" });

const listBranchesResult = Schema.Struct({
  branches: Schema.Array(branchRefViewSchema),
  diagnostics,
});

const getSnapshotResult = Schema.Struct({
  snapshot: Schema.optionalKey(snapshotViewSchema),
  definitions: Schema.Array(storeDefinitionDetails),
  diagnostics,
});

const diffSnapshotsResult = Schema.Struct({
  diff: Schema.optionalKey(snapshotDiffSchema),
  diagnostics,
});

const submitTransactionResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    branch: Schema.String,
    snapshot: snapshotViewSchema,
    previousHead: Schema.String,
    impacts: Schema.Array(interfaceImpactSchema),
    diff: snapshotDiffSchema,
    metrics: Schema.Struct({
      typecheckedCount: Schema.Int,
      reboundCount: Schema.Int,
      rebased: Schema.Boolean,
    }),
    diagnostics,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    reason: Schema.Literals([
      "unknown-branch",
      "unknown-snapshot",
      "parse-or-typecheck-error",
      "interface-change",
      "cas-conflict",
      "policy-violation",
      "invalid-operation",
    ]),
    message: Schema.String,
    diagnostics,
    impacts: Schema.optionalKey(Schema.Array(interfaceImpactSchema)),
    conflict: Schema.optionalKey(conflictReportSchema),
    policyViolations: Schema.optionalKey(Schema.Array(policyViolationSchema)),
  }),
]);

const stateResponse = (result: Awaited<ReturnType<TsLanguageHost["evaluateInSession"]>> | Awaited<ReturnType<TsLanguageHost["checkedRun"]>>) => ({
  ...envelope(
    result,
    result.status === "failed" || result.status === "rejected"
      ? result.diagnostics
      : result.status === "completed"
        ? result.result.diagnostics
        : [],
  ),
  ...(result.status === "completed"
    ? ("type" in result && typeof result.type === "string"
        ? { type: result.type }
        : result.result.type
          ? { type: result.result.type.display }
          : {})
    : {}),
});

/** The only operation registry: schemas, dispatch/projection, and session scope. */
export const HOST_OPERATIONS = [
  operation("version", {}, async ({host}) => {
    const result = await host.version();
    const semanticCaps = semanticCapabilitiesFor(host);
    if (semanticCaps.length === 0) return envelope(result);
    const existing = new Set(result.capabilities);
    const capabilities = [...result.capabilities, ...semanticCaps.filter(c => !existing.has(c))];
    return envelope({ ...result, capabilities });
  }),
  operation("openSession", { defaultStepLimit: stepLimit, astKeywordContract: Schema.optionalKey(Schema.Literal("keyword")) }, async ({host, sessions}, request) => {
    const result = await host.openSession(request); sessions.add(result.sessionId); return envelope(result);
  }),
  operation("configureSession", { ...session, ...configuration, variables, projects, packages }, async ({host}, request) =>
    envelope(await host.configureSession({...request, hostBuiltins: hostBuiltins(request.hostBuiltins)}))),
  operation("loadSource", { ...session, ...document.fields, timings: Schema.optionalKey(Schema.Boolean) }, async ({host}, request) => {
    const result = await host.loadSource(request); return envelope(result, result.diagnostics);
  }),
  operation("loadSourceBundle", { ...session, sources: Schema.Array(document), timings: Schema.optionalKey(Schema.Boolean) }, async ({host}, request) => {
    const result = await host.loadSourceBundle(request); return envelope(result, result.diagnostics);
  }),
  operation("closeSession", session, async ({host, sessions}, request) => {
    const result = await host.closeSession(request); sessions.delete(request.sessionId); return envelope(result);
  }),
  operation("resetSession", session, async ({host}, request) => envelope(await host.resetSession(request))),
  operation("describe", { ...session, sourceId: optionalString }, async ({host}, request) => {
    const result = await host.describe(request); return envelope(result, result.diagnostics);
  }, descriptionResult),
  operation("sessionInfo", session, async ({host}, request) => envelope(await host.sessionInfo(request))),
  ...(["parse", "parseAst", "parseSummary", "incrementalSummary"] as const).map(name => operation(name, source, async ({host}, request) => {
    if (name === "incrementalSummary") { const {diagnostics, ...summary} = Engine.incrementalSummary(request); return envelope(summary, diagnostics); }
    const result = await host.parse(request);
    return envelope(name === "parseSummary" ? { formCount: result.ast.length } : result.ast, result.diagnostics);
  })),
  operation("expand", sessionSource, async ({host}, request) => {
    const result = await host.expand(request); return envelope(result.ast, result.diagnostics);
  }),
  ...(["typecheck", "typecheckCore", "typecheckCoreTyped", "lowerCore"] as const).map(name => operation(name,
    { ...sessionSource, ...configuration, result: Schema.optionalKey(Schema.Literals(["summary", "per-expression"])) }, async ({host}, request) => {
      const input = {...request, hostBuiltins: hostBuiltins(request.hostBuiltins)};
      if (name === "typecheck") {
        const result = await host.typecheck(input);
        return { ...envelope(result, result.diagnostics), ...(result.display ? { type: result.display } : {}) };
      }
      const result = await host.debugCore(input, name);
      return { ...envelope(result.core, result.diagnostics), ...(result.display ? {type: result.display} : {}), ...(result.typedCore ? {typedCore: result.typedCore} : {}) };
    })),
  operation("evaluate", { ...source, variables, stepLimit, observe, resultProjection, typePolicy: Schema.optionalKey(policy) }, async ({host}, request) => {
    const result = await host.evaluate(request); return envelope(result.value, result.diagnostics);
  }),
  operation("observe", { ...source, variables, stepLimit, observe, resultProjection, typePolicy: Schema.optionalKey(policy) }, async ({host}, request) => {
    const result = await host.observe(request); return envelope(result, result.diagnostics);
  }, evaluationResult),
  operation("evaluateInSession", { ...sessionSource, ...evaluation, journal }, async ({host}, request) => stateResponse(await host.evaluateInSession({ ...request, journal: journalArg(request.journal) }))),
  operation("checkedRun", {
    ...session, ...source,
    evaluationId: optionalString,
    grants: Schema.Array(Schema.Struct({
      name: id,
      mode: Schema.optionalKey(Schema.Literals(["ask", "allow"])),
      maxCalls: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    })),
    expectedType: optionalString,
    limits: Schema.optionalKey(Schema.Struct({
      steps: stepLimit,
      hostCalls: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      maxExpansionSteps: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      maxResultBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    })),
    variables,
    retainValues: Schema.optionalKey(Schema.Literals(["none", "functions", "all"])),
    resultProjection,
    journal,
  }, async ({host}, request) => stateResponse(await host.checkedRun({ ...request, journal: journalArg(request.journal) }))),
  operation("replSubmit", { ...source, ...evaluation, journal }, async ({host}, request) => stateResponse(await host.replSubmit({ ...request, journal: journalArg(request.journal) }))),
  operation("emit", { ...artifact, source: optionalString }, async ({host}, request) => {
    const result = await host.emit(request); return envelope(result, result.diagnostics);
  }),
  operation("emitMany", artifact, async ({host}, request) => {
    const result = await host.emitMany(request); return envelope(result, result.results.flatMap(r => r.diagnostics));
  }),
  operation("artifactSummary", artifact, async ({host}, request) => {
    const result = await host.artifactSummary(request); return envelope(result, result.diagnostics);
  }),
  operation("emitBackends", {}, async ({host}) => envelope(await host.emitBackends())),
  operation("callValue", { ...session, valueRef: id, args: Schema.Array(value), stepLimit, evaluationId: optionalString,
    retainValues: Schema.optionalKey(Schema.Literals(["none", "functions", "all"])),
    resultProjection: Schema.optionalKey(Schema.Array(Schema.Literals(["printed", "plain-json", "triple-value", "truthy", "summary"]))),
    journal },
    async ({host}, request) => stateResponse(await host.callValue({ ...request, journal: journalArg(request.journal) }))),
  operation("resumeHostCall", { ...session, evaluationId: id, callId: id, result: Schema.Union([
    Schema.Struct({ok: Schema.Literal(true), value, hostEffects: Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))}),
    Schema.Struct({ok: Schema.Literal(false), diagnostics: Schema.Array(Schema.Struct({code:id, severity:Schema.Literal("error"), message:Schema.String}))}),
  ]) }, async ({host}, request) => stateResponse(await host.resumeHostCall(request))),
  operation("abortEvaluation", {...session, evaluationId:id, reason: optionalString}, async ({host}, request) => envelope(await host.abortEvaluation(request))),
  operation("projectValue", {sessionId:optionalString, valueRef:optionalString, value:Schema.optionalKey(value), projections:Schema.Array(Schema.Literals(["printed", "plain-json", "triple-value", "truthy", "summary"]))}, async ({host}, request) => {
    const result = await host.projectValue(request); return envelope(result, result.diagnostics);
  }),
  operation("releaseValue", {...session, valueRefs:Schema.Array(id)}, async ({host}, request) => envelope(await host.releaseValue(request))),
  ...(["moduleGraph", "linkEffectModules"] as const).map(name => operation(name, { ...session, sourceId: id, source: optionalString, projects }, async ({host}, request) => {
    const result = await host[name](request); return envelope(result, result.diagnostics);
  })),
  operation("identifySyntax", { ...source, previous: Schema.optionalKey(base), idPrefix: optionalString,
    changes: Schema.optionalKey(Schema.Array(Schema.Struct({ start: Schema.Int, end: Schema.Int, text: Schema.String }))),
    anchors: Schema.optionalKey(Schema.Array(Schema.Struct({ id, span: offsetSpan }))) }, async ({host}, request) => {
    const result = await host.identifySyntax(request); return envelope(result, result.diagnostics);
  }, Schema.Struct({ sourceId: Schema.String, identity, diagnostics })),
  operation("symbolIndex", symbolInput, async ({host}, request) => {
    const result = await host.symbolIndex(request); return envelope(result, result.diagnostics);
  }, Schema.Struct({ sourceId: Schema.String, definitions: Schema.Array(definition), references: Schema.Array(reference), diagnostics })),
  operation("findReferences", { ...symbolInput, ...position }, async ({host}, request) => {
    const result = await host.findReferences(request); return envelope(result, result.diagnostics);
  }, Schema.Struct({ sourceId: Schema.String, definition: Schema.optionalKey(definition), references: Schema.Array(reference), diagnostics })),
  operation("applyEditScript", { ...source, identity: optionalIdentity, script: Schema.Unknown, sessionId: optionalString }, async ({host}, request) => {
    const result = await host.applyEditScript(request);
    return envelope(result, result.ok ? [] : result.errors.map(error => ({ code: error.code, severity: "error" as const, message: error.message })));
  }, editResult),
  operation("describeNodes", { source: Schema.String, identity, ids: Schema.Array(id) }, async ({host}, request) => envelope(await host.describeNodes(request)), Schema.Struct({ nodes: Schema.Array(nodeDescription) })),
  operation("editScriptSchema", {}, async ({host}) => envelope(await host.editScriptSchema())),
  operation("sourceToOutline", { ...source, identity: optionalIdentity }, async ({host}, request) => envelope(await host.sourceToOutline(request)), Schema.Struct({ sourceId: Schema.String, items: Schema.Array(outlineItem), identity, errors: outlineErrors })),
  operation("outlineToSource", { sourceId: optionalString, items: Schema.Array(outlineItem), base: Schema.optionalKey(base),
    brokenRows: Schema.optionalKey(Schema.Literals(["verbatim", "comment"])), idPrefix: optionalString }, async ({host}, request) => envelope(await host.outlineToSource(request)), Schema.Struct({ sourceId: Schema.String, source: Schema.String, identity, rows: Schema.Array(Schema.Struct({ id: Schema.String, span: offsetSpan })), errors: outlineErrors })),
  operation("formSlots", { ...source, identity: optionalIdentity, ...position, sessionId: optionalString,
    descriptorSources: Schema.optionalKey(Schema.Array(document)) }, async ({host}, request) => envelope(await host.formSlots(request)), formSlotsResult),
  operation("analyzeEditor", { ...source, ...configuration, sessionId: optionalString }, async ({host}, request) => {
    const result = await host.analyzeEditor({...request, hostBuiltins: hostBuiltins(request.hostBuiltins)});
    return envelope(result, result.diagnostics);
  }),
  operation("getDefinition", { ...sessionSource, target: id }, async ({host}, request) => {
    const result = await host.getDefinition(request);
    return envelope(result, result.diagnostics);
  }, getDefinitionResult),
  operation("findDependents", {
    ...sessionSource,
    target: id,
    transitive: Schema.optionalKey(Schema.Boolean),
    includeSelf: Schema.optionalKey(Schema.Boolean),
    maxDepth: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }, async ({host}, request) => {
    const result = await host.findDependents(request);
    return envelope(result, result.diagnostics);
  }, graphDefinitionsResult),
  operation("findDependencies", {
    ...sessionSource,
    target: id,
    transitive: Schema.optionalKey(Schema.Boolean),
    includeFormDependencies: Schema.optionalKey(Schema.Boolean),
    includeSelf: Schema.optionalKey(Schema.Boolean),
    maxDepth: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }, async ({host}, request) => {
    const result = await host.findDependencies(request);
    return envelope(result, result.diagnostics);
  }, graphDefinitionsResult),
  operation("queryByCapability", { ...sessionSource, capability: id }, async ({host}, request) => {
    const result = await host.queryByCapability(request);
    return envelope(result, result.diagnostics);
  }, queryByCapabilityResult),
  operation("queryByError", { ...sessionSource, error: id }, async ({host}, request) => {
    const result = await host.queryByError(request);
    return envelope(result, result.diagnostics);
  }, queryByErrorResult),
  operation("listBranches", { sessionId: optionalString }, async ({host}, request) => {
    const result = await host.listBranches(request);
    return envelope(result, result.diagnostics);
  }, listBranchesResult),
  operation("getSnapshot", {
    sessionId: optionalString,
    branch: optionalString,
    snapshotHash: optionalString,
  }, async ({host}, request) => {
    const result = await host.getSnapshot(request);
    return envelope(result, result.diagnostics);
  }, getSnapshotResult),
  operation("diffSnapshots", {
    sessionId: optionalString,
    from: id,
    to: id,
  }, async ({host}, request) => {
    const result = await host.diffSnapshots(request);
    return envelope(result, result.diagnostics);
  }, diffSnapshotsResult),
  operation("submitTransaction", {
    sessionId: optionalString,
    branch: id,
    baseSnapshot: id,
    operationClass: Schema.Literals(["impl-edit", "requirement-edit"]),
    operations: Schema.Array(transactionOpSchema),
    message: optionalString,
    author: optionalString,
    onInterfaceChange: Schema.optionalKey(Schema.Literals(["reject", "staging-branch", "add-only"])),
    stagingBranchName: optionalString,
    coexistenceSuffix: optionalString,
    approvedRequirementEdit: Schema.optionalKey(Schema.Boolean),
    waiveEvolution: Schema.optionalKey(Schema.Boolean),
    nextPolicy: Schema.optionalKey(branchPolicySchema),
  }, async ({host}, request) => {
    const result = await host.submitTransaction(request);
    return envelope(result, result.diagnostics);
  }, submitTransactionResult),
] as const;
export const HOST_CAPABILITIES = HOST_OPERATIONS.map(operation => operation.name);
export const JsonRequest = Schema.Union(HOST_OPERATIONS.map(operation => operation.request));
export type JsonRequest = typeof JsonRequest.Type;

// ---------------------------------------------------------------------------
// Optional semantic REPL & behavioral comparison ABI capability (RFC 0031)
// ---------------------------------------------------------------------------

export const SEMANTIC_CAPABILITY = "semantic" as const;

const nonEmptyTrimmedId = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/\S/u));
const graphDigestSchema = Schema.String.check(Schema.isPattern(/^graph:v1:[0-9a-f]{64}$/u));
const profileDigestSchema = Schema.String.check(Schema.isPattern(/^profile:v1:[0-9a-f]{64}$/u));
const comparisonDigestSchema = Schema.String.check(Schema.isPattern(/^cmp:v1:[0-9a-f]{64}$/u));

export const JsonSemanticErrorCode = Schema.Literals([...SEMANTIC_ERROR_CODES]).annotate({ identifier: "SemanticErrorCode" });

export const JsonSemanticTypedValue: Schema.Codec<SemanticTypedValue> = Schema.suspend(() => Schema.Union([
  Schema.Struct({ kind: Schema.Literal("nil") }),
  Schema.Struct({ kind: Schema.Literal("bool"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("int"), value: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("float"), value: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal("string"), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("keyword"), value: id }),
  Schema.Struct({ kind: Schema.Literal("symbol"), value: id }),
  Schema.Struct({ kind: Schema.Literal("list"), items: Schema.Array(JsonSemanticTypedValue) }),
  Schema.Struct({ kind: Schema.Literal("vector"), items: Schema.Array(JsonSemanticTypedValue) }),
  Schema.Struct({ kind: Schema.Literal("record"), entries: Schema.Array(Schema.Struct({ key: id, value: JsonSemanticTypedValue })) }),
  Schema.Struct({ kind: Schema.Literal("map"), entries: Schema.Array(Schema.Struct({ key: JsonSemanticTypedValue, value: JsonSemanticTypedValue })) }),
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({ kind: Schema.Literal("some"), value: JsonSemanticTypedValue }),
  Schema.Struct({ kind: Schema.Literal("variant"), tag: id, payload: Schema.optionalKey(JsonSemanticTypedValue) }),
])).annotate({ identifier: "SemanticTypedValue" });

export const JsonSemanticRevisionHandle = Schema.Struct({
  id: nonEmptyTrimmedId,
  graphDigest: graphDigestSchema,
  profileDigest: profileDigestSchema,
}).annotate({ identifier: "SemanticRevisionHandle" });

export const JsonSemanticObservation = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  exportName: nonEmptyTrimmedId,
}).annotate({ identifier: "SemanticObservation" });

export const JsonSemanticCase = Schema.Struct({
  id: nonEmptyTrimmedId,
  args: Schema.Array(JsonSemanticTypedValue),
}).annotate({ identifier: "SemanticCase" });

const boundedLimit = (max: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(max));

export const JsonSemanticLimits = Schema.Struct({
  maxCases: boundedLimit(SEMANTIC_MAX_LIMITS.maxCases),
  steps: boundedLimit(SEMANTIC_MAX_LIMITS.steps),
  timeoutMs: boundedLimit(SEMANTIC_MAX_LIMITS.timeoutMs),
  maxExpansionSteps: boundedLimit(SEMANTIC_MAX_LIMITS.maxExpansionSteps),
  maxResultBytes: boundedLimit(SEMANTIC_MAX_LIMITS.maxResultBytes),
  maxWitnesses: boundedLimit(SEMANTIC_MAX_LIMITS.maxWitnesses),
  maxRevisionsPerSession: boundedLimit(SEMANTIC_MAX_LIMITS.maxRevisionsPerSession),
  maxModulesPerGraph: boundedLimit(SEMANTIC_MAX_LIMITS.maxModulesPerGraph),
  maxModuleBytes: boundedLimit(SEMANTIC_MAX_LIMITS.maxModuleBytes),
}).annotate({ identifier: "SemanticLimits" });

// Request limits accept any integer per known key so `validateSemanticLimits`
// can report precise `semantic/invalid-limits` vs `semantic/limit-exceeded` diagnostics.
export const JsonPartialSemanticLimits = Schema.Struct({
  maxCases: Schema.optionalKey(Schema.Int),
  steps: Schema.optionalKey(Schema.Int),
  timeoutMs: Schema.optionalKey(Schema.Int),
  maxExpansionSteps: Schema.optionalKey(Schema.Int),
  maxResultBytes: Schema.optionalKey(Schema.Int),
  maxWitnesses: Schema.optionalKey(Schema.Int),
  maxRevisionsPerSession: Schema.optionalKey(Schema.Int),
  maxModulesPerGraph: Schema.optionalKey(Schema.Int),
  maxModuleBytes: Schema.optionalKey(Schema.Int),
}).annotate({ identifier: "PartialSemanticLimits" });

const JsonSemanticGenerationOptions = Schema.Struct({
  strategy: nonEmptyTrimmedId,
  seed: Schema.optionalKey(Schema.Int),
  maxGeneratedCases: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  shrink: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "SemanticGenerationOptions" });

const JsonSemanticOutcome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("value"), value: JsonSemanticTypedValue }),
  Schema.Struct({ kind: Schema.Literal("domain-error"), error: JsonSemanticTypedValue }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.String,
    code: Schema.optionalKey(JsonSemanticErrorCode),
    diagnostics,
  }),
]).annotate({ identifier: "SemanticOutcome" });

const JsonSemanticRow = Schema.Struct({
  caseId: nonEmptyTrimmedId,
  left: JsonSemanticOutcome,
  right: JsonSemanticOutcome,
}).annotate({ identifier: "SemanticRow" });

export const JsonSemanticCompareReport = Schema.Struct({
  version: Schema.Literal(SEMANTIC_REPORT_VERSION),
  comparisonDigest: comparisonDigestSchema,
  left: JsonSemanticRevisionHandle,
  right: JsonSemanticRevisionHandle,
  observation: JsonSemanticObservation,
  scope: Schema.Literals(["supplied", "generated"]),
  status: Schema.Literals(["complete", "inconclusive"]),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  equal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unavailable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  witnesses: Schema.Array(JsonSemanticRow),
  truncated: Schema.Boolean,
  effectiveLimits: JsonSemanticLimits,
  runnerVersion: Schema.String,
  coverageNote: Schema.String,
  generationOptions: Schema.optionalKey(JsonSemanticGenerationOptions),
}).annotate({ identifier: "SemanticCompareReport" });

const semanticEditOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("replace"), target: id, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("insert"), at: editPlace, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("delete"), target: id }),
  Schema.Struct({ op: Schema.Literal("wrap"), targets: Schema.Array(id), head: id }),
  Schema.Struct({ op: Schema.Literal("splice"), target: id }),
  Schema.Struct({ op: Schema.Literal("unwrap"), target: id }),
  Schema.Struct({ op: Schema.Literal("raise"), target: id }),
  Schema.Struct({ op: Schema.Literal("move"), target: id, to: editPlace }),
  Schema.Struct({ op: Schema.Literal("rename"), target: id, to: id }),
  Schema.Struct({ op: Schema.Literal("extract"), target: id, name: id }),
]).annotate({ identifier: "SemanticEditOp" });

const semanticEditScriptSchema = Schema.Struct({
  version: Schema.Literal(1),
  description: optionalString,
  ops: Schema.Array(semanticEditOpSchema),
}).annotate({ identifier: "SemanticEditScript" });

const semanticModuleEditSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("replace-source"),
    moduleId: nonEmptyTrimmedId,
    expectedSourceDigest: Schema.optionalKey(nonEmptyTrimmedId),
    source: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("edit-script"),
    moduleId: nonEmptyTrimmedId,
    expectedSourceDigest: Schema.optionalKey(nonEmptyTrimmedId),
    identity: optionalIdentity,
    script: semanticEditScriptSchema,
  }),
]).annotate({ identifier: "SemanticModuleEdit" });

const semanticErrorResult = Schema.Struct({
  ok: Schema.Literal(false),
  code: JsonSemanticErrorCode,
  message: Schema.String,
  diagnostics,
});

const semanticPinResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revision: JsonSemanticRevisionHandle,
    entryModuleId: nonEmptyTrimmedId,
    moduleIds: Schema.Array(Schema.String),
    preludeIds: Schema.Array(Schema.String),
    diagnostics,
  }),
  semanticErrorResult,
]);

const semanticInspectDefinitionSchema = Schema.Struct({
  name: Schema.String,
  qualifiedName: Schema.String,
  moduleId: Schema.String,
  kind: Schema.String,
  signature: optionalString,
  directDependents: Schema.Array(Schema.String),
  span: Schema.optionalKey(span),
  evidence: Schema.Struct({
    status: Schema.Literals(["available", "unavailable", "none"]),
    kinds: Schema.optionalKey(Schema.Array(Schema.String)),
    summary: optionalString,
  }),
}).annotate({ identifier: "SemanticInspectDefinition" });

const semanticInspectResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revision: JsonSemanticRevisionHandle,
    definitions: Schema.Array(semanticInspectDefinitionSchema),
    ambiguous: Schema.optionalKey(Schema.Array(Schema.String)),
    truncated: Schema.Boolean,
    diagnostics,
  }),
  semanticErrorResult,
]);

const semanticTryResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revision: JsonSemanticRevisionHandle,
    base: JsonSemanticRevisionHandle,
    modifiedModuleIds: Schema.Array(Schema.String),
    diagnostics,
  }),
  semanticErrorResult,
]);

const semanticCompareResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    report: JsonSemanticCompareReport,
    diagnostics,
  }),
  semanticErrorResult,
]);

const semanticDiscardResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revisionId: nonEmptyTrimmedId,
    discarded: Schema.Boolean,
    diagnostics,
  }),
  semanticErrorResult,
]);

export const JsonSemanticValueDomain: Schema.Codec<SemanticValueDomain> = Schema.suspend(() => Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("int"),
    min: Schema.optionalKey(Schema.Int),
    max: Schema.optionalKey(Schema.Int),
    seeds: Schema.optionalKey(Schema.Array(Schema.Int)),
    useExtractedBoundaries: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("finite"),
    values: Schema.Array(JsonSemanticTypedValue),
  }),
  Schema.Struct({
    kind: Schema.Literal("const"),
    value: JsonSemanticTypedValue,
  }),
  Schema.Struct({
    kind: Schema.Literal("record"),
    fields: Schema.Array(Schema.Struct({
      key: id,
      domain: JsonSemanticValueDomain,
    })),
  }),
  Schema.Struct({
    kind: Schema.Literals(["list", "vector"]),
    elements: Schema.Array(JsonSemanticValueDomain),
  }),
  Schema.Struct({
    kind: Schema.Literal("option"),
    inner: JsonSemanticValueDomain,
    includeNone: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("variant"),
    tag: id,
    payload: Schema.optionalKey(JsonSemanticValueDomain),
  }),
])).annotate({ identifier: "SemanticValueDomain" });

const JsonComparisonOperator = Schema.Literals([...COMPARISON_OPERATORS]);

const JsonObservedWitness = Schema.Struct({
  caseId: nonEmptyTrimmedId,
  originalCaseId: nonEmptyTrimmedId,
  args: Schema.Array(JsonSemanticTypedValue),
  left: JsonSemanticOutcome,
  right: JsonSemanticOutcome,
  shrunk: Schema.Boolean,
  shrinkSteps: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).annotate({ identifier: "ObservedWitness" });

const JsonExtractedBoundary = Schema.Struct({
  value: Schema.Int,
  leftOperators: Schema.Array(JsonComparisonOperator),
  rightOperators: Schema.Array(JsonComparisonOperator),
  moduleIds: Schema.Array(Schema.String),
  source: Schema.Literals(["left", "right", "both"]),
  differsBetweenRevisions: Schema.Boolean,
  viaBindings: Schema.Array(Schema.String),
}).annotate({ identifier: "ExtractedBoundary" });

const JsonModuleParseNote = Schema.Struct({
  side: Schema.Literals(["left", "right"]),
  moduleId: Schema.String,
  message: Schema.String,
}).annotate({ identifier: "ModuleParseNote" });

export const JsonSemanticDistinguishReport = Schema.Struct({
  version: Schema.Literal(SEMANTIC_REPORT_VERSION),
  scope: Schema.Literal("generated"),
  status: Schema.Literals(["complete", "inconclusive"]),
  report: JsonSemanticCompareReport,
  smallestObservedWitness: Schema.Union([JsonObservedWitness, Schema.Null]),
  extractedBoundaries: Schema.Array(JsonExtractedBoundary),
  generatedCases: Schema.Array(JsonSemanticCase),
  totalCandidateSpace: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  budgetExhausted: Schema.Boolean,
  nonIntegerComparisons: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  parseErrors: Schema.Array(JsonModuleParseNote),
  disclaimer: Schema.String,
}).annotate({ identifier: "SemanticDistinguishReport" });

const semanticDistinguishResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    report: JsonSemanticDistinguishReport,
    diagnostics,
  }),
  semanticErrorResult,
]);

export const JsonSemanticReviewErrorCode = Schema.Literals([...SEMANTIC_REVIEW_ERROR_CODES]).annotate({ identifier: "SemanticReviewErrorCode" });
export const JsonSemanticProposeErrorCode = Schema.Literals([...SEMANTIC_ERROR_CODES, ...SEMANTIC_REVIEW_ERROR_CODES]).annotate({ identifier: "SemanticProposeErrorCode" });

const JsonSemanticReviewValidationIssue = Schema.Struct({
  code: JsonSemanticReviewErrorCode,
  path: Schema.String,
  message: Schema.String,
}).annotate({ identifier: "SemanticReviewValidationIssue" });

export const JsonSemanticReviewValidationResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    proposalDigest: nonEmptyTrimmedId,
    exportOnly: Schema.Literal(true),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    issues: Schema.Array(JsonSemanticReviewValidationIssue),
  }),
]).annotate({ identifier: "SemanticReviewValidationResult" });

const JsonCapturedImportEdge = Schema.Struct({
  specifier: Schema.String,
  resolvedModuleId: Schema.String,
}).annotate({ identifier: "CapturedImportEdge" });

const JsonSemanticDependencyDigest = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  sourceDigest: nonEmptyTrimmedId,
  role: Schema.Literals(["module", "prelude"]),
}).annotate({ identifier: "SemanticDependencyDigest" });

const JsonSemanticDistinguishingWitness = Schema.Struct({
  caseId: nonEmptyTrimmedId,
  args: Schema.optionalKey(Schema.Array(JsonSemanticTypedValue)),
  left: JsonSemanticOutcome,
  right: JsonSemanticOutcome,
  source: Schema.optionalKey(Schema.Literals(["supplied", "generated"])),
  note: optionalString,
}).annotate({ identifier: "SemanticDistinguishingWitness" });

const JsonSemanticAffectedRequirement = Schema.Struct({
  requirementId: nonEmptyTrimmedId,
  moduleId: nonEmptyTrimmedId,
  name: nonEmptyTrimmedId,
  status: Schema.Literals(["failed", "affected", "unresolved"]),
  reason: Schema.String,
  caseId: optionalString,
  expectedSummary: optionalString,
  actualSummary: optionalString,
}).annotate({ identifier: "SemanticAffectedRequirement" });

const JsonSemanticCapabilityChange = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  capability: nonEmptyTrimmedId,
  change: Schema.Literals(["added", "removed", "unchanged"]),
  detail: optionalString,
}).annotate({ identifier: "SemanticCapabilityChange" });

const JsonSemanticProposedEdit = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  baseSourceDigest: optionalString,
  proposedSourceDigest: nonEmptyTrimmedId,
  proposedSource: Schema.String,
  summary: optionalString,
  imports: Schema.optionalKey(Schema.Array(JsonCapturedImportEdge)),
}).annotate({ identifier: "SemanticProposedEdit" });

const JsonProposedRequirementEditInput = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  requirementId: optionalString,
  baseSourceDigest: optionalString,
  proposedSource: Schema.String,
  rationale: Schema.String,
}).annotate({ identifier: "ProposedRequirementEditInput" });

const JsonSemanticProposedRequirementEdit = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  requirementId: optionalString,
  baseSourceDigest: optionalString,
  proposedSourceDigest: nonEmptyTrimmedId,
  proposedSource: Schema.String,
  rationale: Schema.String,
  autoApply: Schema.Literal(false),
}).annotate({ identifier: "SemanticProposedRequirementEdit" });

const JsonSemanticOwnerAnswer = Schema.Struct({
  answer: Schema.String,
  chosenCandidateLabel: optionalString,
  decidedBy: optionalString,
  scripted: Schema.optionalKey(Schema.Boolean),
  rationale: optionalString,
}).annotate({ identifier: "SemanticOwnerAnswer" });

const JsonSemanticComparisonEvidenceSummary = Schema.Struct({
  scope: Schema.Literals(["supplied", "generated"]),
  status: Schema.Literals(["complete", "inconclusive"]),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  equal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unavailable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  truncated: Schema.Boolean,
  coverageNote: Schema.String,
}).annotate({ identifier: "SemanticComparisonEvidenceSummary" });

const JsonSemanticTransactionHandoffNote = Schema.Struct({
  mode: Schema.Literal("export-only"),
  requiresRevalidation: Schema.Literal(true),
  mutatesStore: Schema.Literal(false),
  gapSummary: Schema.String,
}).annotate({ identifier: "SemanticTransactionHandoffNote" });

export const JsonSemanticReviewProposal = Schema.Struct({
  version: Schema.Literal(SEMANTIC_REVIEW_PROPOSAL_VERSION),
  proposalDigest: nonEmptyTrimmedId,
  base: JsonSemanticRevisionHandle,
  candidate: JsonSemanticRevisionHandle,
  observation: JsonSemanticObservation,
  corpusDigest: nonEmptyTrimmedId,
  comparisonDigest: nonEmptyTrimmedId,
  comparisonSummary: JsonSemanticComparisonEvidenceSummary,
  runnerVersion: Schema.String,
  policyFingerprint: nonEmptyTrimmedId,
  dependencyDigests: Schema.Array(JsonSemanticDependencyDigest),
  distinguishingWitness: Schema.optionalKey(JsonSemanticDistinguishingWitness),
  affectedRequirements: Schema.Array(JsonSemanticAffectedRequirement),
  capabilityChanges: Schema.Array(JsonSemanticCapabilityChange),
  proposedImplementationEdits: Schema.Array(JsonSemanticProposedEdit),
  proposedRequirementEdits: Schema.Array(JsonSemanticProposedRequirementEdit),
  ownerQuestion: optionalString,
  ownerAnswer: Schema.optionalKey(JsonSemanticOwnerAnswer),
  exportOnly: Schema.Literal(true),
  transactionHandoff: JsonSemanticTransactionHandoffNote,
}).annotate({ identifier: "SemanticReviewProposal" });

const semanticProposeErrorResult = Schema.Struct({
  ok: Schema.Literal(false),
  code: JsonSemanticProposeErrorCode,
  message: Schema.String,
  validation: Schema.optionalKey(JsonSemanticReviewValidationResult),
  diagnostics,
});

const semanticProposeResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    proposal: Schema.optionalKey(JsonSemanticReviewProposal),
    validation: JsonSemanticReviewValidationResult,
    diagnostics,
  }),
  semanticProposeErrorResult,
]);

const unsupportedSemantic = (host: LanguageHost, opName: string): JsonResponse => ({
  ok: false,
  diagnostics: [
    {
      code: "abi/unsupported",
      severity: "error",
      message: `Host "${host.name}" does not support semantic operation "${opName}".`,
    },
  ],
});

const semanticEnvelope = <
  R extends {
    readonly ok: boolean;
    readonly diagnostics: readonly Engine.Diagnostic[];
    readonly code?: string;
    readonly message?: string;
  },
>(
  result: R,
): JsonResponse => {
  if (result.ok) {
    return envelope(result, result.diagnostics);
  }
  const diags = result.diagnostics.some(d => d.severity === "error")
    ? result.diagnostics
    : [
        ...result.diagnostics,
        {
          code: result.code ?? "semantic/internal-error",
          severity: "error" as const,
          message: result.message ?? "Semantic operation failed.",
        },
      ];
  return { ok: false, value: result, diagnostics: diags };
};

export const SEMANTIC_OPERATIONS = [
  operation(
    "semantic_pin",
    {
      ...session,
      entryModuleId: nonEmptyTrimmedId,
      modules: Schema.optionalKey(Schema.Array(document)),
      preludes: Schema.optionalKey(Schema.Array(document)),
      label: optionalString,
      limits: Schema.optionalKey(JsonPartialSemanticLimits),
    },
    async ({ host }, request) => {
      const limitsRes = validateSemanticLimits(request.limits, "limits");
      if (!limitsRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(limitsRes.issues) };
      }
      if (request.modules) {
        if (request.modules.length > limitsRes.value.maxModulesPerGraph) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/limit-exceeded",
                path: "modules",
                message: `Module count (${request.modules.length}) exceeds maxModulesPerGraph (${limitsRes.value.maxModulesPerGraph})`,
              },
            ]),
          };
        }
        for (let i = 0; i < request.modules.length; i++) {
          const mod = request.modules[i]!;
          const bytes = utf8ByteLength(mod.source);
          if (bytes > limitsRes.value.maxModuleBytes) {
            return {
              ok: false,
              diagnostics: semanticValidationDiagnostics([
                {
                  code: "semantic/limit-exceeded",
                  path: `modules[${i}].source`,
                  message: `Module "${mod.sourceId}" (${bytes} bytes) exceeds maxModuleBytes (${limitsRes.value.maxModuleBytes})`,
                },
              ]),
            };
          }
        }
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticPin !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_pin");
      }
      const result = await semanticHost.semanticPin({
        ...request,
        limits: limitsRes.value,
      });
      return semanticEnvelope(result);
    },
    semanticPinResult,
  ),
  operation(
    "semantic_inspect",
    {
      ...session,
      revision: JsonSemanticRevisionHandle,
      target: optionalString,
      moduleId: optionalString,
      maxBytes: Schema.optionalKey(Schema.Int),
    },
    async ({ host }, request) => {
      const revRes = decodeSemanticRevisionHandle(request.revision, "revision");
      if (!revRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(revRes.issues) };
      }
      if (request.maxBytes !== undefined) {
        if (request.maxBytes < 1) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/invalid-limits",
                path: "maxBytes",
                message: "maxBytes must be a positive safe integer",
              },
            ]),
          };
        }
        if (request.maxBytes > SEMANTIC_MAX_LIMITS.maxResultBytes) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/limit-exceeded",
                path: "maxBytes",
                message: `maxBytes (${request.maxBytes}) exceeds maximum (${SEMANTIC_MAX_LIMITS.maxResultBytes})`,
              },
            ]),
          };
        }
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticInspect !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_inspect");
      }
      const result = await semanticHost.semanticInspect({
        ...request,
        revision: revRes.value,
      });
      return semanticEnvelope(result);
    },
    semanticInspectResult,
  ),
  operation(
    "semantic_try",
    {
      ...session,
      base: JsonSemanticRevisionHandle,
      edits: Schema.Array(semanticModuleEditSchema).check(Schema.isMinLength(1)),
      label: optionalString,
      limits: Schema.optionalKey(JsonPartialSemanticLimits),
    },
    async ({ host }, request) => {
      const baseRes = decodeSemanticRevisionHandle(request.base, "base");
      if (!baseRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(baseRes.issues) };
      }
      const limitsRes = validateSemanticLimits(request.limits, "limits");
      if (!limitsRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(limitsRes.issues) };
      }
      for (let i = 0; i < request.edits.length; i++) {
        const edit = request.edits[i]!;
        if (edit.kind === "replace-source") {
          const bytes = utf8ByteLength(edit.source);
          if (bytes > limitsRes.value.maxModuleBytes) {
            return {
              ok: false,
              diagnostics: semanticValidationDiagnostics([
                {
                  code: "semantic/limit-exceeded",
                  path: `edits[${i}].source`,
                  message: `Edit source for "${edit.moduleId}" (${bytes} bytes) exceeds maxModuleBytes (${limitsRes.value.maxModuleBytes})`,
                },
              ]),
            };
          }
        }
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticTry !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_try");
      }
      const result = await semanticHost.semanticTry({
        ...request,
        base: baseRes.value,
        limits: limitsRes.value,
      });
      return semanticEnvelope(result);
    },
    semanticTryResult,
  ),
  operation(
    "semantic_compare",
    {
      ...session,
      left: JsonSemanticRevisionHandle,
      right: JsonSemanticRevisionHandle,
      observation: JsonSemanticObservation,
      cases: Schema.Array(JsonSemanticCase),
      limits: Schema.optionalKey(JsonPartialSemanticLimits),
      scope: Schema.optionalKey(Schema.Literals(["supplied", "generated"])),
      generationOptions: Schema.optionalKey(JsonSemanticGenerationOptions),
    },
    async ({ host }, request) => {
      const validated = validateCompareRequest(request);
      if (!validated.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(validated.issues) };
      }
      const leftRes = decodeSemanticRevisionHandle(validated.value.left, "left");
      const rightRes = decodeSemanticRevisionHandle(validated.value.right, "right");
      const handleIssues = [
        ...(leftRes.ok ? [] : leftRes.issues),
        ...(rightRes.ok ? [] : rightRes.issues),
      ];
      if (handleIssues.length > 0) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(handleIssues) };
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticCompare !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_compare");
      }
      const result = await semanticHost.semanticCompare({
        sessionId: request.sessionId,
        left: validated.value.left,
        right: validated.value.right,
        observation: validated.value.observation,
        cases: validated.value.cases,
        limits: validated.value.limits,
        scope: validated.value.scope,
        ...(validated.value.generationOptions !== undefined
          ? { generationOptions: validated.value.generationOptions }
          : {}),
      });
      return semanticEnvelope(result);
    },
    semanticCompareResult,
  ),
  operation(
    "semantic_discard",
    {
      ...session,
      revision: JsonSemanticRevisionHandle,
    },
    async ({ host }, request) => {
      const revRes = decodeSemanticRevisionHandle(request.revision, "revision");
      if (!revRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(revRes.issues) };
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticDiscard !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_discard");
      }
      const result = await semanticHost.semanticDiscard({
        sessionId: request.sessionId,
        revision: revRes.value,
      });
      return semanticEnvelope(result);
    },
    semanticDiscardResult,
  ),
  operation(
    "semantic_distinguish",
    {
      ...session,
      left: JsonSemanticRevisionHandle,
      right: JsonSemanticRevisionHandle,
      observation: JsonSemanticObservation,
      argDomains: Schema.Array(JsonSemanticValueDomain),
      seedCases: Schema.optionalKey(Schema.Array(JsonSemanticCase)),
      limits: Schema.optionalKey(JsonPartialSemanticLimits),
      maxGeneratedCases: Schema.optionalKey(Schema.Int),
      shrink: Schema.optionalKey(Schema.Boolean),
      maxShrinkSteps: Schema.optionalKey(Schema.Int),
    },
    async ({ host }, request) => {
      const leftRes = decodeSemanticRevisionHandle(request.left, "left");
      const rightRes = decodeSemanticRevisionHandle(request.right, "right");
      if (!leftRes.ok || !rightRes.ok) {
        const handleIssues = [
          ...(leftRes.ok ? [] : leftRes.issues),
          ...(rightRes.ok ? [] : rightRes.issues),
        ];
        return { ok: false, diagnostics: semanticValidationDiagnostics(handleIssues) };
      }
      const limitsRes = validateSemanticLimits(request.limits, "limits");
      if (!limitsRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(limitsRes.issues) };
      }
      if (request.maxGeneratedCases !== undefined) {
        if (request.maxGeneratedCases < 1) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/invalid-limits",
                path: "maxGeneratedCases",
                message: "maxGeneratedCases must be a positive safe integer",
              },
            ]),
          };
        }
        if (request.maxGeneratedCases > SEMANTIC_MAX_LIMITS.maxCases) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/limit-exceeded",
                path: "maxGeneratedCases",
                message: `maxGeneratedCases (${request.maxGeneratedCases}) exceeds maximum (${SEMANTIC_MAX_LIMITS.maxCases})`,
              },
            ]),
          };
        }
      }
      if (request.maxShrinkSteps !== undefined) {
        if (request.maxShrinkSteps < 0) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/invalid-limits",
                path: "maxShrinkSteps",
                message: "maxShrinkSteps must be a non-negative safe integer",
              },
            ]),
          };
        }
        if (request.maxShrinkSteps > MAX_SHRINK_STEPS) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/limit-exceeded",
                path: "maxShrinkSteps",
                message: `maxShrinkSteps (${request.maxShrinkSteps}) exceeds maximum (${MAX_SHRINK_STEPS})`,
              },
            ]),
          };
        }
      }
      const validatedDomains: SemanticValueDomain[] = [];
      for (let i = 0; i < request.argDomains.length; i++) {
        const domRes = decodeSemanticValueDomain(request.argDomains[i], `argDomains[${i}]`);
        if (!domRes.ok) {
          return { ok: false, diagnostics: semanticValidationDiagnostics(domRes.issues) };
        }
        validatedDomains.push(domRes.value);
      }
      if (request.seedCases !== undefined) {
        const seenSeedIds = new Set<string>();
        for (let i = 0; i < request.seedCases.length; i++) {
          const c = request.seedCases[i]!;
          if (seenSeedIds.has(c.id)) {
            return {
              ok: false,
              diagnostics: semanticValidationDiagnostics([
                {
                  code: "semantic/duplicate-case-id",
                  path: `seedCases[${i}].id`,
                  message: `Duplicate seed case id "${c.id}"`,
                },
              ]),
            };
          }
          seenSeedIds.add(c.id);
          for (let j = 0; j < c.args.length; j++) {
            const valRes = validateTypedValue(c.args[j], `seedCases[${i}].args[${j}]`);
            if (!valRes.ok) {
              return { ok: false, diagnostics: semanticValidationDiagnostics(valRes.issues) };
            }
          }
        }
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticDistinguish !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_distinguish");
      }
      const result = await semanticHost.semanticDistinguish({
        sessionId: request.sessionId,
        left: leftRes.value,
        right: rightRes.value,
        observation: request.observation,
        argDomains: validatedDomains,
        ...(request.seedCases !== undefined ? { seedCases: request.seedCases } : {}),
        limits: limitsRes.value,
        ...(request.maxGeneratedCases !== undefined ? { maxGeneratedCases: request.maxGeneratedCases } : {}),
        ...(request.shrink !== undefined ? { shrink: request.shrink } : {}),
        ...(request.maxShrinkSteps !== undefined ? { maxShrinkSteps: request.maxShrinkSteps } : {}),
      });
      return semanticEnvelope(result);
    },
    semanticDistinguishResult,
  ),
  operation(
    "semantic_propose",
    {
      ...session,
      base: JsonSemanticRevisionHandle,
      candidate: JsonSemanticRevisionHandle,
      observation: Schema.optionalKey(JsonSemanticObservation),
      comparison: Schema.optionalKey(JsonSemanticCompareReport),
      cases: Schema.optionalKey(Schema.Array(JsonSemanticCase)),
      distinguishingCaseId: optionalString,
      affectedRequirements: Schema.optionalKey(Schema.Array(JsonSemanticAffectedRequirement)),
      proposedRequirementEdits: Schema.optionalKey(Schema.Array(JsonProposedRequirementEditInput)),
      requirementModuleIds: Schema.optionalKey(Schema.Array(nonEmptyTrimmedId)),
      capabilityChanges: Schema.optionalKey(Schema.Array(JsonSemanticCapabilityChange)),
      ownerQuestion: optionalString,
      ownerAnswer: Schema.optionalKey(JsonSemanticOwnerAnswer),
      validateProposal: Schema.optionalKey(JsonSemanticReviewProposal),
    },
    async ({ host }, request) => {
      const baseRes = decodeSemanticRevisionHandle(request.base, "base");
      const candRes = decodeSemanticRevisionHandle(request.candidate, "candidate");
      if (!baseRes.ok || !candRes.ok) {
        const handleIssues = [
          ...(baseRes.ok ? [] : baseRes.issues),
          ...(candRes.ok ? [] : candRes.issues),
        ];
        return { ok: false, diagnostics: semanticValidationDiagnostics(handleIssues) };
      }
      if (request.validateProposal === undefined) {
        const missingIssues = [];
        if (request.observation === undefined) {
          missingIssues.push({
            code: "semantic/invalid-request" as const,
            path: "observation",
            message: "observation is required when building a review proposal",
          });
        }
        if (request.comparison === undefined) {
          missingIssues.push({
            code: "semantic/invalid-request" as const,
            path: "comparison",
            message: "comparison is required when building a review proposal",
          });
        }
        if (request.cases === undefined) {
          missingIssues.push({
            code: "semantic/invalid-request" as const,
            path: "cases",
            message: "cases is required when building a review proposal",
          });
        }
        if (missingIssues.length > 0) {
          return { ok: false, diagnostics: semanticValidationDiagnostics(missingIssues) };
        }
      }
      if (request.cases !== undefined) {
        const seenCaseIds = new Set<string>();
        for (let i = 0; i < request.cases.length; i++) {
          const c = request.cases[i]!;
          if (seenCaseIds.has(c.id)) {
            return {
              ok: false,
              diagnostics: semanticValidationDiagnostics([
                {
                  code: "semantic/duplicate-case-id",
                  path: `cases[${i}].id`,
                  message: `Duplicate case id "${c.id}"`,
                },
              ]),
            };
          }
          seenCaseIds.add(c.id);
          for (let j = 0; j < c.args.length; j++) {
            const valRes = validateTypedValue(c.args[j], `cases[${i}].args[${j}]`);
            if (!valRes.ok) {
              return { ok: false, diagnostics: semanticValidationDiagnostics(valRes.issues) };
            }
          }
        }
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticPropose !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_propose");
      }
      const result = await semanticHost.semanticPropose({
        sessionId: request.sessionId,
        base: baseRes.value,
        candidate: candRes.value,
        ...(request.observation !== undefined ? { observation: request.observation } : {}),
        ...(request.comparison !== undefined ? { comparison: request.comparison as SemanticCompareReport } : {}),
        ...(request.cases !== undefined ? { cases: request.cases } : {}),
        ...(request.distinguishingCaseId !== undefined ? { distinguishingCaseId: request.distinguishingCaseId } : {}),
        ...(request.affectedRequirements !== undefined ? { affectedRequirements: request.affectedRequirements } : {}),
        ...(request.proposedRequirementEdits !== undefined ? { proposedRequirementEdits: request.proposedRequirementEdits } : {}),
        ...(request.requirementModuleIds !== undefined ? { requirementModuleIds: request.requirementModuleIds } : {}),
        ...(request.capabilityChanges !== undefined ? { capabilityChanges: request.capabilityChanges } : {}),
        ...(request.ownerQuestion !== undefined ? { ownerQuestion: request.ownerQuestion } : {}),
        ...(request.ownerAnswer !== undefined ? { ownerAnswer: request.ownerAnswer } : {}),
        ...(request.validateProposal !== undefined ? { validateProposal: request.validateProposal as SemanticReviewProposal } : {}),
      });
      return semanticEnvelope(result);
    },
    semanticProposeResult,
  ),
] as const;

export const SEMANTIC_CAPABILITIES = SEMANTIC_OPERATIONS.map(operation => operation.name);
export const ALL_HOST_OPERATIONS = [...HOST_OPERATIONS, ...SEMANTIC_OPERATIONS] as const;
export const ALL_HOST_CAPABILITIES = ALL_HOST_OPERATIONS.map(operation => operation.name);
export const SemanticJsonRequest = Schema.Union(SEMANTIC_OPERATIONS.map(operation => operation.request));
export type SemanticJsonRequest = typeof SemanticJsonRequest.Type;
export const AllJsonRequest = Schema.Union(ALL_HOST_OPERATIONS.map(operation => operation.request));
export type AllJsonRequest = typeof AllJsonRequest.Type;

const SEMANTIC_METHOD_MAP = [
  ["semantic_pin", "semanticPin"],
  ["semantic_inspect", "semanticInspect"],
  ["semantic_try", "semanticTry"],
  ["semantic_compare", "semanticCompare"],
  ["semantic_discard", "semanticDiscard"],
  ["semantic_distinguish", "semanticDistinguish"],
  ["semantic_propose", "semanticPropose"],
] as const;

/**
 * Inspect an adapter to discover which optional semantic capabilities it implements.
 * Returns per-operation capability names plus `"semantic"` when all 7 are supported.
 */
export function semanticCapabilitiesFor(host: LanguageHost): readonly string[] {
  const supported: string[] = [];
  for (const [opName, methodName] of SEMANTIC_METHOD_MAP) {
    if (typeof host[methodName] === "function") {
      supported.push(opName);
    }
  }
  if (supported.length === SEMANTIC_METHOD_MAP.length) {
    return [SEMANTIC_CAPABILITY, ...supported];
  }
  return supported;
}

/** JSON Schema document for the optional semantic REPL & comparison capability. */
export function semanticAbiSchema() {
  return {
    abiVersion: HOST_ABI_VERSION,
    capability: SEMANTIC_CAPABILITY,
    requests: Schema.toJsonSchemaDocument(SemanticJsonRequest, { onExcessProperty: "error" }),
    responses: Object.fromEntries(SEMANTIC_OPERATIONS.map(operation => [operation.name, Schema.toJsonSchemaDocument(operation.response)])),
    operations: SEMANTIC_OPERATIONS.map(({name, sessionScope}) => ({ name, sessionScope })),
  };
}

/** JSON Schema documents use the same strict excess-property policy as the decoder.
 * Payloads retain the host's JSON projections; debug trees are intentionally open.
 */
export function hostAbiSchema() {
  return {
    abiVersion: HOST_ABI_VERSION,
    requests: Schema.toJsonSchemaDocument(JsonRequest, { onExcessProperty: "error" }),
    responses: Object.fromEntries(HOST_OPERATIONS.map(operation => [operation.name, Schema.toJsonSchemaDocument(operation.response)])),
    operations: HOST_OPERATIONS.map(({name, sessionScope}) => ({ name, sessionScope })),
  };
}
