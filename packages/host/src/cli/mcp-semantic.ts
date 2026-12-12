/**
 * MCP semantic REPL & behavioral comparison tools (RFC 0031, Wave 3 Card 3A & Wave 4a).
 *
 * Exposes the 7 host semantic operations (`semantic_pin`, `semantic_inspect`,
 * `semantic_try`, `semantic_compare`, `semantic_discard`,
 * `semantic_distinguish`, `semantic_propose`) over MCP while:
 * - binding each MCP server/client connection to its own isolated
 *   `TsLanguageHost` session(s) and releasing them on close/disconnect,
 * - enforcing strict MCP root confinement (`resolve` + `realpathSync`) on
 *   entry paths, transitive relative imports, manifests, and prelude paths,
 * - normalizing logical module IDs so host absolute paths never leak into
 *   `graphDigest` or diagnostics,
 * - keeping `semantic_propose` strictly export-only with zero disk or branch
 *   writes, and
 * - bounding structured output sizes with explicit `truncated` markers.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { ModuleError, resolveModuleGraph } from "@forma-language/core/modules";
import { nodeModuleResolver, type NodePackages } from "@forma-language/core/node";
import type { JsonAbi } from "../json-abi.js";
import {
  SEMANTIC_DEFAULT_LIMITS,
  SEMANTIC_MAX_LIMITS,
  validateSemanticLimits,
  type SemanticCompareReport,
  type SemanticRevisionHandle,
} from "../semantic/contract.js";
import type {
  EditScript,
  SemanticCompareOpRequest,
  SemanticDistinguishOpRequest,
  SemanticDistinguishReport,
  SemanticInspectRequest,
  SemanticModuleEdit,
  SemanticPinRequest,
  SemanticProposeErrorCode,
  SemanticProposeOpRequest,
  SemanticReviewProposal,
  SemanticReviewValidationResult,
  SemanticTryRequest,
  SourceDocument,
  SyntaxIdentity,
} from "../types.js";

export const SEMANTIC_MCP_TOOL_NAMES = [
  "semantic_pin",
  "semantic_inspect",
  "semantic_try",
  "semantic_compare",
  "semantic_discard",
  "semantic_distinguish",
  "semantic_propose",
] as const;

export type SemanticMcpToolName = (typeof SEMANTIC_MCP_TOOL_NAMES)[number];

const SEMANTIC_TOOL_NAME_SET: ReadonlySet<string> = new Set(SEMANTIC_MCP_TOOL_NAMES);

const DEFAULT_SESSION_KEY = "__default__";
const DEFAULT_INSPECT_MAX_BYTES = 32_768;
const MAX_INSPECT_MAX_BYTES = 131_072;
const DEFAULT_COMPARE_MAX_OUTPUT_BYTES = 65_536;
const MAX_COMPARE_MAX_OUTPUT_BYTES = 262_144;
const MAX_DIAGNOSTICS = 64;
const MAX_TEXT_SUMMARY_CHARS = 2_048;

export class SemanticPathEscapeError extends Error {
  readonly code = "semantic/path-escape" as const;

  constructor(message = "Path leaves the MCP server working directory.") {
    super(message);
    this.name = "SemanticPathEscapeError";
  }
}

class SemanticPinLimitExceededError extends Error {
  readonly code = "semantic/limit-exceeded" as const;

  constructor(message: string) {
    super(message);
    this.name = "SemanticPinLimitExceededError";
  }
}

function readConfinedFileBounded(
  canonicalPath: string,
  maxBytes: number,
  logicalLabel: string,
): string {
  const size = statSync(canonicalPath).size;
  if (size > maxBytes) {
    throw new SemanticPinLimitExceededError(
      `File "${logicalLabel}" size (${size} bytes) exceeds maxModuleBytes (${maxBytes}).`,
    );
  }
  return readFileSync(canonicalPath, "utf8");
}

export interface SemanticMcpHandlerOptions {
  readonly abi: JsonAbi;
  readonly root: string;
  readonly packagesFor: (canonicalPath: string) => NodePackages | undefined;
  readonly confined: (candidatePath: string) => string;
}

export interface SemanticMcpCallResult {
  readonly result: Record<string, unknown>;
  readonly text: string;
}

export interface SemanticMcpHandler {
  isSemanticTool(name: string): name is SemanticMcpToolName;
  call(name: SemanticMcpToolName, args: Record<string, any>): Promise<SemanticMcpCallResult>;
  close(): Promise<void>;
  sessionIds(): readonly string[];
}

// ---------------------------------------------------------------------------
// JSON Schemas
// ---------------------------------------------------------------------------

const nonEmptyString = { type: "string", minLength: 1 };
const positiveInt = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const nonNegativeInt = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const safeInt = {
  type: "integer",
  minimum: Number.MIN_SAFE_INTEGER,
  maximum: Number.MAX_SAFE_INTEGER,
};

const observationSchema = {
  type: "object",
  properties: {
    moduleId: nonEmptyString,
    exportName: nonEmptyString,
  },
  required: ["moduleId", "exportName"],
  additionalProperties: false,
};

const semanticValueDomainDefs = {
  SemanticValueDomain: {
    oneOf: [
      {
        type: "object",
        properties: {
          kind: { const: "int" },
          min: safeInt,
          max: safeInt,
          seeds: { type: "array", items: safeInt },
          useExtractedBoundaries: { type: "boolean" },
        },
        required: ["kind"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "finite" },
          values: { type: "array", minItems: 1, items: { $ref: "#/$defs/SemanticTypedValue" } },
        },
        required: ["kind", "values"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "const" },
          value: { $ref: "#/$defs/SemanticTypedValue" },
        },
        required: ["kind", "value"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "record" },
          fields: {
            type: "array",
            items: {
              type: "object",
              properties: {
                key: nonEmptyString,
                domain: { $ref: "#/$defs/SemanticValueDomain" },
              },
              required: ["key", "domain"],
              additionalProperties: false,
            },
          },
        },
        required: ["kind", "fields"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["list", "vector"] },
          elements: { type: "array", items: { $ref: "#/$defs/SemanticValueDomain" } },
        },
        required: ["kind", "elements"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "option" },
          inner: { $ref: "#/$defs/SemanticValueDomain" },
          includeNone: { type: "boolean" },
        },
        required: ["kind", "inner"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "variant" },
          tag: nonEmptyString,
          payload: { $ref: "#/$defs/SemanticValueDomain" },
        },
        required: ["kind", "tag"],
        additionalProperties: false,
      },
    ],
  },
};

const affectedRequirementSchema = {
  type: "object",
  properties: {
    requirementId: nonEmptyString,
    moduleId: nonEmptyString,
    name: nonEmptyString,
    status: { type: "string", enum: ["failed", "affected", "unresolved"] },
    reason: nonEmptyString,
    caseId: nonEmptyString,
    expectedSummary: { type: "string" },
    actualSummary: { type: "string" },
  },
  required: ["requirementId", "moduleId", "name", "status", "reason"],
  additionalProperties: false,
};

const proposedRequirementEditSchema = {
  type: "object",
  properties: {
    moduleId: nonEmptyString,
    requirementId: nonEmptyString,
    baseSourceDigest: nonEmptyString,
    proposedSource: { type: "string" },
    rationale: nonEmptyString,
  },
  required: ["moduleId", "proposedSource", "rationale"],
  additionalProperties: false,
};

const capabilityChangeSchema = {
  type: "object",
  properties: {
    moduleId: nonEmptyString,
    capability: nonEmptyString,
    change: { type: "string", enum: ["added", "removed", "unchanged"] },
    detail: { type: "string" },
  },
  required: ["moduleId", "capability", "change"],
  additionalProperties: false,
};

const ownerAnswerSchema = {
  type: "object",
  properties: {
    answer: nonEmptyString,
    chosenCandidateLabel: nonEmptyString,
    decidedBy: nonEmptyString,
    scripted: { type: "boolean" },
    rationale: { type: "string" },
  },
  required: ["answer"],
  additionalProperties: false,
};

const revisionHandleSchema = {
  type: "object",
  properties: {
    id: nonEmptyString,
    graphDigest: nonEmptyString,
    profileDigest: nonEmptyString,
  },
  required: ["id", "graphDigest", "profileDigest"],
  additionalProperties: false,
};

const semanticLimitsSchema = {
  type: "object",
  properties: {
    maxCases: positiveInt,
    steps: positiveInt,
    timeoutMs: positiveInt,
    maxExpansionSteps: positiveInt,
    maxResultBytes: positiveInt,
    maxWitnesses: positiveInt,
    maxRevisionsPerSession: positiveInt,
    maxModulesPerGraph: positiveInt,
    maxModuleBytes: positiveInt,
  },
  additionalProperties: false,
};

const sourceDocumentSchema = {
  type: "object",
  properties: {
    sourceId: nonEmptyString,
    source: { type: "string" },
  },
  required: ["sourceId", "source"],
  additionalProperties: false,
};

const semanticTypedValueSchema = {
  type: "object",
  properties: {
    kind: nonEmptyString,
  },
  required: ["kind"],
  additionalProperties: true,
};

const semanticCaseSchema = {
  type: "object",
  properties: {
    id: nonEmptyString,
    args: {
      type: "array",
      items: semanticTypedValueSchema,
    },
  },
  required: ["id", "args"],
  additionalProperties: false,
};

function toolInput(
  properties: Record<string, object>,
  required: string[] = [],
  extra: Record<string, unknown> = {},
): Tool["inputSchema"] {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
    ...extra,
  };
}

export function semanticMcpTools(scriptDocument: {
  readonly schema: Record<string, unknown>;
  readonly definitions: Record<string, unknown>;
}): Tool[] {
  const editItemSchema = {
    oneOf: [
      {
        type: "object",
        properties: {
          kind: { const: "replace-source" },
          moduleId: nonEmptyString,
          source: { type: "string" },
          expectedSourceDigest: nonEmptyString,
        },
        required: ["kind", "moduleId", "source"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          kind: { const: "edit-script" },
          moduleId: nonEmptyString,
          script: scriptDocument.schema,
          identity: { type: "object" },
          expectedSourceDigest: nonEmptyString,
        },
        required: ["kind", "moduleId", "script"],
        additionalProperties: false,
      },
    ],
  };

  return [
    {
      name: "semantic_pin",
      description:
        "Pin an immutable module graph (from in-memory modules or a root-confined file path and its transitive relative imports) into this connection's isolated semantic session, returning a session-local revision handle.",
      inputSchema: toolInput(
        {
          session: nonEmptyString,
          path: nonEmptyString,
          entryModuleId: nonEmptyString,
          modules: { type: "array", minItems: 1, items: sourceDocumentSchema },
          preludes: { type: "array", items: sourceDocumentSchema },
          preludePaths: { type: "array", items: nonEmptyString },
          label: { type: "string" },
          limits: semanticLimitsSchema,
        },
        [],
        {
          oneOf: [
            {
              required: ["path"],
              not: { anyOf: [{ required: ["modules"] }, { required: ["entryModuleId"] }] },
            },
            {
              required: ["entryModuleId", "modules"],
              not: { required: ["path"] },
            },
          ],
        },
      ),
    },
    {
      name: "semantic_inspect",
      description:
        "Inspect definitions in a pinned semantic revision (qualified names, type signatures, direct dependents, author spans, and available evidence) with bounded output.",
      inputSchema: toolInput(
        {
          session: nonEmptyString,
          revision: revisionHandleSchema,
          target: nonEmptyString,
          moduleId: nonEmptyString,
          maxBytes: positiveInt,
        },
        ["revision"],
      ),
    },
    {
      name: "semantic_try",
      description:
        "Derive a new immutable candidate revision in memory from a pinned base revision using atomic source replacements or edit scripts, without mutating disk files or branches.",
      inputSchema: toolInput(
        {
          session: nonEmptyString,
          base: revisionHandleSchema,
          edits: { type: "array", minItems: 1, items: editItemSchema },
          label: { type: "string" },
          limits: semanticLimitsSchema,
        },
        ["base", "edits"],
        { $defs: scriptDocument.definitions },
      ),
    },
    {
      name: "semantic_compare",
      description:
        "Compare two pinned revisions on a pure exported observation over typed input cases with zero host capabilities, returning lossless behavioral differences and deterministic digests.",
      inputSchema: toolInput(
        {
          session: nonEmptyString,
          left: revisionHandleSchema,
          right: revisionHandleSchema,
          observation: observationSchema,
          cases: {
            type: "array",
            items: semanticCaseSchema,
          },
          limits: semanticLimitsSchema,
          scope: { type: "string", enum: ["supplied", "generated"] },
          maxOutputBytes: positiveInt,
        },
        ["left", "right", "observation", "cases"],
      ),
    },
    {
      name: "semantic_discard",
      description:
        "Explicitly release a session-local pinned semantic revision handle from this connection's isolated session.",
      inputSchema: toolInput(
        {
          session: nonEmptyString,
          revision: revisionHandleSchema,
        },
        ["revision"],
      ),
    },
    {
      name: "semantic_distinguish",
      description:
        "Search for a bounded distinguishing witness between two pinned revisions using AST boundary extraction and replay-verified shrinking over typed argument domains, with zero host capabilities.",
      inputSchema: toolInput(
        {
          session: nonEmptyString,
          left: revisionHandleSchema,
          right: revisionHandleSchema,
          observation: observationSchema,
          argDomains: {
            type: "array",
            minItems: 1,
            items: { $ref: "#/$defs/SemanticValueDomain" },
          },
          seedCases: {
            type: "array",
            items: semanticCaseSchema,
          },
          limits: semanticLimitsSchema,
          maxGeneratedCases: positiveInt,
          shrink: { type: "boolean" },
          maxShrinkSteps: nonNegativeInt,
          maxOutputBytes: positiveInt,
        },
        ["left", "right", "observation", "argDomains"],
        {
          $defs: {
            SemanticTypedValue: semanticTypedValueSchema,
            ...semanticValueDomainDefs,
          },
        },
      ),
    },
    {
      name: "semantic_propose",
      description:
        "Export or revalidate a strictly read-only (exportOnly: true, zero disk or branch writes) semantic review proposal tying base/candidate revisions, comparison evidence, and digests together.",
      inputSchema: toolInput(
        {
          session: nonEmptyString,
          base: revisionHandleSchema,
          candidate: revisionHandleSchema,
          observation: observationSchema,
          comparison: { type: "object", additionalProperties: true },
          cases: {
            type: "array",
            items: semanticCaseSchema,
          },
          distinguishingCaseId: nonEmptyString,
          affectedRequirements: { type: "array", items: affectedRequirementSchema },
          proposedRequirementEdits: { type: "array", items: proposedRequirementEditSchema },
          requirementModuleIds: { type: "array", items: nonEmptyString },
          capabilityChanges: { type: "array", items: capabilityChangeSchema },
          ownerQuestion: { type: "string" },
          ownerAnswer: ownerAnswerSchema,
          validateProposal: { type: "object", additionalProperties: true },
          maxOutputBytes: positiveInt,
        },
        ["base", "candidate"],
        {
          oneOf: [
            {
              required: ["validateProposal"],
            },
            {
              required: ["observation", "comparison", "cases"],
              not: { required: ["validateProposal"] },
            },
          ],
        },
      ),
    },
  ];
}

// ---------------------------------------------------------------------------
// Confinement & normalization helpers
// ---------------------------------------------------------------------------

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function confineSemanticPath(root: string, rawPath: string): string {
  const absolute = resolve(root, rawPath);
  if (!isInsideRoot(root, absolute)) {
    throw new SemanticPathEscapeError();
  }
  const canonical = realpathSync(absolute);
  if (!isInsideRoot(root, canonical)) {
    throw new SemanticPathEscapeError();
  }
  return canonical;
}

function toLogicalModuleId(canonicalPath: string, root: string): string {
  if (canonicalPath.startsWith("pkg:") || canonicalPath.startsWith("forma:")) {
    return canonicalPath;
  }
  const rel = relative(root, canonicalPath);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new SemanticPathEscapeError();
  }
  return rel.split(sep).join("/");
}

function assertSafeLogicalModuleId(id: string): string {
  if (id.startsWith("pkg:") || id.startsWith("forma:")) return id;
  if (isAbsolute(id) || /^[a-zA-Z]:[\\/]/u.test(id) || id.startsWith("\\\\")) {
    throw new SemanticPathEscapeError("Logical module IDs must not be absolute host paths.");
  }
  const segments = id.replaceAll("\\", "/").split("/");
  let depth = 0;
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) {
        throw new SemanticPathEscapeError("Logical module ID must not traverse above root.");
      }
    } else {
      depth += 1;
    }
  }
  return id;
}

function sanitizePathText(text: string, root: string): string {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return text.split(prefix).join("").split(root).join(".");
}

function sanitizeDiagnostic(diagnostic: Diagnostic, root: string): Diagnostic {
  const sanitizedMessage = sanitizePathText(diagnostic.message, root);
  if (!diagnostic.span?.sourceId) {
    return sanitizedMessage === diagnostic.message
      ? diagnostic
      : { ...diagnostic, message: sanitizedMessage };
  }
  const rawSourceId = diagnostic.span.sourceId;
  let sourceId = rawSourceId;
  if (isAbsolute(rawSourceId) && isInsideRoot(root, rawSourceId)) {
    sourceId = relative(root, rawSourceId).split(sep).join("/");
  } else if (rawSourceId.includes(root)) {
    sourceId = sanitizePathText(rawSourceId, root);
  }
  return {
    ...diagnostic,
    message: sanitizedMessage,
    span: {
      ...diagnostic.span,
      sourceId,
    },
  };
}

function boundDiagnostics(diagnostics: readonly Diagnostic[], root: string): readonly Diagnostic[] {
  const limited = diagnostics.slice(0, MAX_DIAGNOSTICS);
  return limited.map((d) => sanitizeDiagnostic(d, root));
}

function boundText(text: string): string {
  if (text.length <= MAX_TEXT_SUMMARY_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_SUMMARY_CHARS - 14)}… (truncated)`;
}

function semanticFailure(
  toolName: SemanticMcpToolName,
  code: SemanticProposeErrorCode | "abi/unsupported-op",
  message: string,
  diagnostics: readonly Diagnostic[] = [],
  root?: string,
  extra?: Record<string, unknown>,
): SemanticMcpCallResult {
  const cleanMessage = root ? sanitizePathText(message, root) : message;
  const boundedDiags = root ? boundDiagnostics(diagnostics, root) : diagnostics.slice(0, MAX_DIAGNOSTICS);
  const finalDiagnostics =
    boundedDiags.length > 0
      ? boundedDiags
      : [{ code, severity: "error" as const, message: cleanMessage }];
  return {
    result: {
      ok: false,
      code,
      message: cleanMessage,
      ...(extra ?? {}),
      diagnostics: finalDiagnostics,
    },
    text: boundText(`${toolName}: failed (${code}): ${cleanMessage}`),
  };
}

function isPathEscapeError(error: unknown): boolean {
  if (error instanceof SemanticPathEscapeError) return true;
  return error instanceof Error && error.message === "Path leaves the MCP server working directory.";
}

function truncateCompareReport(
  report: SemanticCompareReport,
  maxOutputBytes: number,
): SemanticCompareReport {
  if (Buffer.byteLength(JSON.stringify(report), "utf8") <= maxOutputBytes) {
    return report;
  }
  const witnesses = [...report.witnesses];
  let current: SemanticCompareReport = { ...report, witnesses, truncated: true };
  while (witnesses.length > 0 && Buffer.byteLength(JSON.stringify(current), "utf8") > maxOutputBytes) {
    witnesses.pop();
    current = { ...report, witnesses: [...witnesses], truncated: true };
  }
  return current;
}

function truncateDistinguishReport(
  report: SemanticDistinguishReport,
  maxOutputBytes: number,
): { readonly report: SemanticDistinguishReport; readonly truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(report), "utf8") <= maxOutputBytes) {
    return { report, truncated: report.report.truncated };
  }
  const generatedCases = [...report.generatedCases];
  const witnesses = [...report.report.witnesses];
  const extractedBoundaries = [...report.extractedBoundaries];
  const parseErrors = [...report.parseErrors];

  let innerTruncated = report.report.truncated;
  const build = (): SemanticDistinguishReport => ({
    ...report,
    generatedCases: [...generatedCases],
    extractedBoundaries: [...extractedBoundaries],
    parseErrors: [...parseErrors],
    report: {
      ...report.report,
      witnesses: [...witnesses],
      truncated: innerTruncated,
    },
  });

  let current = build();
  while (generatedCases.length > 0 && Buffer.byteLength(JSON.stringify(current), "utf8") > maxOutputBytes) {
    generatedCases.pop();
    current = build();
  }
  while (witnesses.length > 0 && Buffer.byteLength(JSON.stringify(current), "utf8") > maxOutputBytes) {
    witnesses.pop();
    innerTruncated = true;
    current = build();
  }
  while (extractedBoundaries.length > 0 && Buffer.byteLength(JSON.stringify(current), "utf8") > maxOutputBytes) {
    extractedBoundaries.pop();
    current = build();
  }
  while (parseErrors.length > 0 && Buffer.byteLength(JSON.stringify(current), "utf8") > maxOutputBytes) {
    parseErrors.pop();
    current = build();
  }
  return { report: current, truncated: true };
}

interface ProposeOmittedSummary {
  readonly base: SemanticRevisionHandle;
  readonly candidate: SemanticRevisionHandle;
  readonly observation: SemanticReviewProposal["observation"];
  readonly comparisonDigest: string;
  readonly comparisonSummary: SemanticReviewProposal["comparisonSummary"];
  readonly implementationEditCount: number;
  readonly requirementEditCount: number;
  readonly affectedRequirementCount: number;
  readonly dependencyDigestCount: number;
}

function truncateProposeOutput(
  proposal: SemanticReviewProposal | undefined,
  validation: SemanticReviewValidationResult,
  maxOutputBytes: number,
): {
  readonly proposal?: SemanticReviewProposal | undefined;
  readonly proposalOmitted?: true | undefined;
  readonly proposalDigest?: string | undefined;
  readonly exportOnly?: true | undefined;
  readonly summary?: ProposeOmittedSummary | undefined;
  readonly validation: SemanticReviewValidationResult;
  readonly truncated: boolean;
} {
  const payload = proposal !== undefined ? { proposal, validation } : { validation };
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") <= maxOutputBytes) {
    return { ...(proposal !== undefined ? { proposal } : {}), validation, truncated: false };
  }

  let currentValidation = validation;
  if (proposal === undefined) {
    if (!validation.ok) {
      const issues = [...validation.issues];
      currentValidation = { ...validation, issues };
      while (issues.length > 0 && Buffer.byteLength(JSON.stringify({ validation: currentValidation }), "utf8") > maxOutputBytes) {
        issues.pop();
        currentValidation = { ...validation, issues: [...issues] };
      }
    }
    return { validation: currentValidation, truncated: true };
  }

  // Never mutate proposal content (e.g. proposedSource or dependencyDigests)
  // while leaving validation.ok: true intact. Omit the oversized proposal
  // payload cleanly and preserve its digest, exportOnly marker, validation,
  // and a bounded metadata summary.
  const summary: ProposeOmittedSummary = {
    base: proposal.base,
    candidate: proposal.candidate,
    observation: proposal.observation,
    comparisonDigest: proposal.comparisonDigest,
    comparisonSummary: proposal.comparisonSummary,
    implementationEditCount: proposal.proposedImplementationEdits.length,
    requirementEditCount: proposal.proposedRequirementEdits.length,
    affectedRequirementCount: proposal.affectedRequirements.length,
    dependencyDigestCount: proposal.dependencyDigests.length,
  };

  return {
    proposalOmitted: true,
    proposalDigest: proposal.proposalDigest,
    exportOnly: proposal.exportOnly,
    summary,
    validation: currentValidation,
    truncated: true,
  };
}

// ---------------------------------------------------------------------------
// Handler factory
// ---------------------------------------------------------------------------

export function createSemanticMcpHandler(options: SemanticMcpHandlerOptions): SemanticMcpHandler {
  const { abi, root, packagesFor } = options;
  const sessions = new Map<string, string>();
  let closed = false;

  async function getOrOpenSession(logicalName?: string): Promise<string> {
    if (closed) {
      throw new Error("MCP semantic session has been closed.");
    }
    const key = logicalName ?? DEFAULT_SESSION_KEY;
    const existing = sessions.get(key);
    if (existing !== undefined) return existing;
    const opened = await abi.host.openSession();
    sessions.set(key, opened.sessionId);
    return opened.sessionId;
  }

  function resolveExistingSession(
    toolName: SemanticMcpToolName,
    logicalName?: string,
  ): { readonly ok: true; readonly sessionId: string } | { readonly ok: false; readonly failure: SemanticMcpCallResult } {
    if (closed) {
      return {
        ok: false,
        failure: semanticFailure(toolName, "semantic/invalid-request", "MCP semantic session is closed."),
      };
    }
    const key = logicalName ?? DEFAULT_SESSION_KEY;
    const sessionId = sessions.get(key);
    if (sessionId === undefined) {
      if (logicalName !== undefined) {
        return {
          ok: false,
          failure: semanticFailure(
            toolName,
            "semantic/invalid-request",
            `Unknown semantic session "${logicalName}". Pin a revision in this session first.`,
          ),
        };
      }
      return {
        ok: false,
        failure: semanticFailure(
          toolName,
          "semantic/unknown-revision",
          "Unknown revision handle in this MCP session.",
        ),
      };
    }
    return { ok: true, sessionId };
  }

  async function handlePin(args: Record<string, any>): Promise<SemanticMcpCallResult> {
    if (!abi.host.semanticPin) {
      return semanticFailure("semantic_pin", "abi/unsupported-op", "Host does not support semanticPin.");
    }

    try {
      let effectiveMaxModuleBytes = SEMANTIC_DEFAULT_LIMITS.maxModuleBytes;
      let effectiveMaxModulesPerGraph = SEMANTIC_DEFAULT_LIMITS.maxModulesPerGraph;
      if (args.limits !== undefined) {
        const limitsRes = validateSemanticLimits(args.limits, "limits");
        if (!limitsRes.ok) {
          const first = limitsRes.issues[0]!;
          return semanticFailure("semantic_pin", first.code, `${first.path}: ${first.message}`);
        }
        effectiveMaxModuleBytes = Math.min(
          limitsRes.value.maxModuleBytes,
          SEMANTIC_MAX_LIMITS.maxModuleBytes,
        );
        effectiveMaxModulesPerGraph = Math.min(
          limitsRes.value.maxModulesPerGraph,
          SEMANTIC_MAX_LIMITS.maxModulesPerGraph,
        );
      }

      let entryModuleId: string;
      let modules: SourceDocument[];
      let discoveredPackages: NodePackages | undefined;

      if (typeof args.path === "string") {
        let canonicalEntry: string;
        try {
          canonicalEntry = confineSemanticPath(root, args.path);
        } catch (error) {
          if (isPathEscapeError(error)) {
            return semanticFailure("semantic_pin", "semantic/path-escape", "Path leaves the MCP server working directory.");
          }
          const errno = (error as NodeJS.ErrnoException)?.code;
          if (errno === "ENOENT" || errno === "ENOTDIR") {
            return semanticFailure("semantic_pin", "semantic/invalid-request", `File not found: ${args.path}`);
          }
          throw error;
        }

        try {
          discoveredPackages = packagesFor(canonicalEntry);
        } catch (error) {
          if (isPathEscapeError(error)) {
            return semanticFailure("semantic_pin", "semantic/path-escape", "Package manifest or dependency leaves the MCP server working directory.");
          }
          throw error;
        }

        const entrySource = readConfinedFileBounded(
          canonicalEntry,
          effectiveMaxModuleBytes,
          toLogicalModuleId(canonicalEntry, root),
        );
        const loadedPaths = new Set<string>([canonicalEntry]);

        const packageResolver = nodeModuleResolver(discoveredPackages);
        const graph = resolveModuleGraph(
          { id: canonicalEntry, source: entrySource },
          (specifier, importer) => {
            if (importer.startsWith("pkg:")) {
              const pkgResolved = packageResolver(specifier, importer);
              if (pkgResolved !== undefined && !loadedPaths.has(pkgResolved.id)) {
                if (loadedPaths.size >= effectiveMaxModulesPerGraph) {
                  throw new SemanticPinLimitExceededError(
                    `Module graph exceeds maxModulesPerGraph (${effectiveMaxModulesPerGraph}).`,
                  );
                }
                loadedPaths.add(pkgResolved.id);
              }
              return pkgResolved;
            }
            if (isAbsolute(specifier) || /^[a-zA-Z]:[\\/]/u.test(specifier)) {
              throw new SemanticPathEscapeError();
            }
            if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
            try {
              const depPath = confineSemanticPath(root, resolve(dirname(importer), specifier));
              if (!loadedPaths.has(depPath)) {
                if (loadedPaths.size >= effectiveMaxModulesPerGraph) {
                  throw new SemanticPinLimitExceededError(
                    `Module graph exceeds maxModulesPerGraph (${effectiveMaxModulesPerGraph}).`,
                  );
                }
                loadedPaths.add(depPath);
              }
              const depSource = readConfinedFileBounded(
                depPath,
                effectiveMaxModuleBytes,
                toLogicalModuleId(depPath, root),
              );
              return { id: depPath, source: depSource };
            } catch (error) {
              if (isPathEscapeError(error)) throw new SemanticPathEscapeError();
              if (error instanceof SemanticPinLimitExceededError) throw error;
              if (["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code))) {
                return undefined;
              }
              throw error;
            }
          },
          discoveredPackages ? { packages: discoveredPackages.table } : {},
        );

        entryModuleId = toLogicalModuleId(graph.entry, root);
        modules = graph.modules.map((mod) => ({
          kind: "source" as const,
          sourceId: toLogicalModuleId(mod.id, root),
          source: mod.source,
        }));
      } else {
        entryModuleId = assertSafeLogicalModuleId(args.entryModuleId);
        modules = (args.modules as readonly { sourceId: string; source: string }[]).map((m) => ({
          kind: "source" as const,
          sourceId: assertSafeLogicalModuleId(m.sourceId),
          source: m.source,
        }));
      }

      const preludePathCount = Array.isArray(args.preludePaths) ? args.preludePaths.length : 0;
      const inlinePreludeCount = Array.isArray(args.preludes) ? args.preludes.length : 0;
      if (preludePathCount + inlinePreludeCount > effectiveMaxModulesPerGraph) {
        return semanticFailure(
          "semantic_pin",
          "semantic/limit-exceeded",
          `Prelude count (${preludePathCount + inlinePreludeCount}) exceeds maxModulesPerGraph (${effectiveMaxModulesPerGraph}).`,
        );
      }

      const preludes: SourceDocument[] = [];
      if (Array.isArray(args.preludePaths)) {
        for (const rawPreludePath of args.preludePaths as readonly string[]) {
          let canonicalPrelude: string;
          try {
            canonicalPrelude = confineSemanticPath(root, rawPreludePath);
          } catch (error) {
            if (isPathEscapeError(error)) {
              return semanticFailure("semantic_pin", "semantic/path-escape", "Prelude path leaves the MCP server working directory.");
            }
            const errno = (error as NodeJS.ErrnoException)?.code;
            if (errno === "ENOENT" || errno === "ENOTDIR") {
              return semanticFailure("semantic_pin", "semantic/invalid-request", `Prelude file not found: ${rawPreludePath}`);
            }
            throw error;
          }
          const logicalPreludeId = toLogicalModuleId(canonicalPrelude, root);
          const preludeSource = readConfinedFileBounded(
            canonicalPrelude,
            effectiveMaxModuleBytes,
            logicalPreludeId,
          );
          preludes.push({
            kind: "prelude",
            sourceId: logicalPreludeId,
            source: preludeSource,
          });
        }
      }
      if (Array.isArray(args.preludes)) {
        for (const p of args.preludes as readonly { sourceId: string; source: string }[]) {
          preludes.push({
            kind: "prelude",
            sourceId: assertSafeLogicalModuleId(p.sourceId),
            source: p.source,
          });
        }
      }

      const sessionId = await getOrOpenSession(args.session);
      const pinPackages =
        discoveredPackages &&
        (discoveredPackages.table.packages.length > 0 ||
          (discoveredPackages.table.dependencies?.length ?? 0) > 0)
          ? discoveredPackages.table
          : undefined;

      const pinRequest: SemanticPinRequest = {
        sessionId,
        entryModuleId,
        modules,
        ...(preludes.length > 0 ? { preludes } : {}),
        ...(pinPackages !== undefined ? { packages: pinPackages } : {}),
        ...(args.label !== undefined ? { label: args.label } : {}),
        ...(args.limits !== undefined ? { limits: args.limits } : {}),
      };

      const res = await abi.host.semanticPin(pinRequest);
      if (!res.ok) {
        return semanticFailure("semantic_pin", res.code, res.message, res.diagnostics, root);
      }

      const diagnostics = boundDiagnostics(res.diagnostics, root);
      return {
        result: {
          ok: true,
          revision: res.revision,
          entryModuleId: res.entryModuleId,
          moduleIds: res.moduleIds,
          preludeIds: res.preludeIds,
          diagnostics,
        },
        text: boundText(
          `semantic_pin: ok (rev=${res.revision.id}, entry=${res.entryModuleId}, modules=${res.moduleIds.length}).`,
        ),
      };
    } catch (error) {
      if (isPathEscapeError(error)) {
        return semanticFailure(
          "semantic_pin",
          "semantic/path-escape",
          error instanceof Error ? error.message : "Path leaves the MCP server working directory.",
        );
      }
      if (error instanceof SemanticPinLimitExceededError) {
        return semanticFailure("semantic_pin", error.code, error.message);
      }
      if (error instanceof ModuleError) {
        return semanticFailure(
          "semantic_pin",
          "semantic/invalid-request",
          error.message,
          error.diagnostics,
          root,
        );
      }
      return semanticFailure("semantic_pin", "semantic/internal-error", String(error), [], root);
    }
  }

  async function handleInspect(args: Record<string, any>): Promise<SemanticMcpCallResult> {
    if (!abi.host.semanticInspect) {
      return semanticFailure("semantic_inspect", "abi/unsupported-op", "Host does not support semanticInspect.");
    }
    const resolved = resolveExistingSession("semantic_inspect", args.session);
    if (!resolved.ok) return resolved.failure;

    const maxBytes = Math.min(args.maxBytes ?? DEFAULT_INSPECT_MAX_BYTES, MAX_INSPECT_MAX_BYTES);
    const request: SemanticInspectRequest = {
      sessionId: resolved.sessionId,
      revision: args.revision as SemanticRevisionHandle,
      ...(args.target !== undefined ? { target: args.target } : {}),
      ...(args.moduleId !== undefined ? { moduleId: args.moduleId } : {}),
      maxBytes,
    };

    const res = await abi.host.semanticInspect(request);
    if (!res.ok) {
      return semanticFailure("semantic_inspect", res.code, res.message, res.diagnostics, root);
    }

    const diagnostics = boundDiagnostics(res.diagnostics, root);
    return {
      result: {
        ok: true,
        revision: res.revision,
        definitions: res.definitions,
        ...(res.ambiguous !== undefined ? { ambiguous: res.ambiguous } : {}),
        truncated: res.truncated,
        diagnostics,
      },
      text: boundText(
        `semantic_inspect: ok (${res.definitions.length} definition(s)${res.truncated ? ", truncated" : ""}).`,
      ),
    };
  }

  async function handleTry(args: Record<string, any>): Promise<SemanticMcpCallResult> {
    if (!abi.host.semanticTry) {
      return semanticFailure("semantic_try", "abi/unsupported-op", "Host does not support semanticTry.");
    }
    const resolved = resolveExistingSession("semantic_try", args.session);
    if (!resolved.ok) return resolved.failure;

    let edits: SemanticModuleEdit[];
    try {
      edits = (args.edits as readonly Record<string, any>[]).map((edit) => {
        const moduleId = assertSafeLogicalModuleId(edit.moduleId);
        if (edit.kind === "replace-source") {
          return {
            kind: "replace-source" as const,
            moduleId,
            source: edit.source as string,
            ...(edit.expectedSourceDigest !== undefined
              ? { expectedSourceDigest: edit.expectedSourceDigest as string }
              : {}),
          };
        }
        return {
          kind: "edit-script" as const,
          moduleId,
          script: edit.script as EditScript,
          ...(edit.identity !== undefined ? { identity: edit.identity as SyntaxIdentity } : {}),
          ...(edit.expectedSourceDigest !== undefined
            ? { expectedSourceDigest: edit.expectedSourceDigest as string }
            : {}),
        };
      });
    } catch (error) {
      if (isPathEscapeError(error)) {
        return semanticFailure(
          "semantic_try",
          "semantic/path-escape",
          error instanceof Error ? error.message : "Invalid module path.",
        );
      }
      throw error;
    }

    const request: SemanticTryRequest = {
      sessionId: resolved.sessionId,
      base: args.base as SemanticRevisionHandle,
      edits,
      ...(args.label !== undefined ? { label: args.label } : {}),
      ...(args.limits !== undefined ? { limits: args.limits } : {}),
    };

    const res = await abi.host.semanticTry(request);
    if (!res.ok) {
      return semanticFailure("semantic_try", res.code, res.message, res.diagnostics, root);
    }

    const diagnostics = boundDiagnostics(res.diagnostics, root);
    return {
      result: {
        ok: true,
        revision: res.revision,
        base: res.base,
        modifiedModuleIds: res.modifiedModuleIds,
        diagnostics,
      },
      text: boundText(
        `semantic_try: ok (rev=${res.revision.id}, modified=${res.modifiedModuleIds.join(", ")}).`,
      ),
    };
  }

  async function handleCompare(args: Record<string, any>): Promise<SemanticMcpCallResult> {
    if (!abi.host.semanticCompare) {
      return semanticFailure("semantic_compare", "abi/unsupported-op", "Host does not support semanticCompare.");
    }
    const resolved = resolveExistingSession("semantic_compare", args.session);
    if (!resolved.ok) return resolved.failure;

    try {
      assertSafeLogicalModuleId(args.observation.moduleId);
    } catch (error) {
      if (isPathEscapeError(error)) {
        return semanticFailure(
          "semantic_compare",
          "semantic/path-escape",
          error instanceof Error ? error.message : "Invalid observation moduleId.",
        );
      }
      throw error;
    }

    const request: SemanticCompareOpRequest = {
      sessionId: resolved.sessionId,
      left: args.left as SemanticRevisionHandle,
      right: args.right as SemanticRevisionHandle,
      observation: args.observation,
      cases: args.cases,
      ...(args.limits !== undefined ? { limits: args.limits } : {}),
      ...(args.scope !== undefined ? { scope: args.scope } : {}),
    };

    const res = await abi.host.semanticCompare(request);
    if (!res.ok) {
      return semanticFailure("semantic_compare", res.code, res.message, res.diagnostics, root);
    }

    const maxOutputBytes = Math.min(
      args.maxOutputBytes ?? DEFAULT_COMPARE_MAX_OUTPUT_BYTES,
      MAX_COMPARE_MAX_OUTPUT_BYTES,
    );
    const report = truncateCompareReport(res.report, maxOutputBytes);
    const diagnostics = boundDiagnostics(res.diagnostics, root);

    return {
      result: {
        ok: true,
        report,
        diagnostics,
      },
      text: boundText(
        `semantic_compare: ${report.status} (total=${report.total}, equal=${report.equal}, changed=${report.changed}, unavailable=${report.unavailable}${report.truncated ? ", truncated" : ""}).`,
      ),
    };
  }

  async function handleDiscard(args: Record<string, any>): Promise<SemanticMcpCallResult> {
    if (!abi.host.semanticDiscard) {
      return semanticFailure("semantic_discard", "abi/unsupported-op", "Host does not support semanticDiscard.");
    }
    const resolved = resolveExistingSession("semantic_discard", args.session);
    if (!resolved.ok) return resolved.failure;

    const res = await abi.host.semanticDiscard({
      sessionId: resolved.sessionId,
      revision: args.revision as SemanticRevisionHandle,
    });
    if (!res.ok) {
      return semanticFailure("semantic_discard", res.code, res.message, res.diagnostics, root);
    }

    const diagnostics = boundDiagnostics(res.diagnostics, root);
    return {
      result: {
        ok: true,
        revisionId: res.revisionId,
        discarded: res.discarded,
        diagnostics,
      },
      text: boundText(`semantic_discard: ok (rev=${res.revisionId}, discarded=${res.discarded}).`),
    };
  }

  async function handleDistinguish(args: Record<string, any>): Promise<SemanticMcpCallResult> {
    if (!abi.host.semanticDistinguish) {
      return semanticFailure(
        "semantic_distinguish",
        "abi/unsupported-op",
        "Host does not support semanticDistinguish.",
      );
    }
    const resolved = resolveExistingSession("semantic_distinguish", args.session);
    if (!resolved.ok) return resolved.failure;

    try {
      assertSafeLogicalModuleId(args.observation.moduleId);
    } catch (error) {
      if (isPathEscapeError(error)) {
        return semanticFailure(
          "semantic_distinguish",
          "semantic/path-escape",
          error instanceof Error ? error.message : "Invalid observation moduleId.",
        );
      }
      throw error;
    }

    const request: SemanticDistinguishOpRequest = {
      sessionId: resolved.sessionId,
      left: args.left as SemanticRevisionHandle,
      right: args.right as SemanticRevisionHandle,
      observation: args.observation,
      argDomains: args.argDomains,
      ...(args.seedCases !== undefined ? { seedCases: args.seedCases } : {}),
      ...(args.limits !== undefined ? { limits: args.limits } : {}),
      ...(args.maxGeneratedCases !== undefined ? { maxGeneratedCases: args.maxGeneratedCases } : {}),
      ...(args.shrink !== undefined ? { shrink: args.shrink } : {}),
      ...(args.maxShrinkSteps !== undefined ? { maxShrinkSteps: args.maxShrinkSteps } : {}),
    };

    const res = await abi.host.semanticDistinguish(request);
    if (!res.ok) {
      return semanticFailure("semantic_distinguish", res.code, res.message, res.diagnostics, root);
    }

    const maxOutputBytes = Math.min(
      args.maxOutputBytes ?? DEFAULT_COMPARE_MAX_OUTPUT_BYTES,
      MAX_COMPARE_MAX_OUTPUT_BYTES,
    );
    const { report, truncated } = truncateDistinguishReport(res.report, maxOutputBytes);
    const diagnostics = boundDiagnostics(res.diagnostics, root);
    const witnessSummary = report.smallestObservedWitness
      ? `witness=${report.smallestObservedWitness.caseId}`
      : "witness=none";

    return {
      result: {
        ok: true,
        report,
        truncated,
        diagnostics,
      },
      text: boundText(
        `semantic_distinguish: ${report.status} (${witnessSummary}, generated=${report.generatedCases.length}, changed=${report.report.changed}${report.budgetExhausted ? ", budgetExhausted" : ""}${truncated ? ", truncated" : ""}).`,
      ),
    };
  }

  async function handlePropose(args: Record<string, any>): Promise<SemanticMcpCallResult> {
    if (!abi.host.semanticPropose) {
      return semanticFailure(
        "semantic_propose",
        "abi/unsupported-op",
        "Host does not support semanticPropose.",
      );
    }
    const resolved = resolveExistingSession("semantic_propose", args.session);
    if (!resolved.ok) return resolved.failure;

    try {
      if (args.observation?.moduleId !== undefined) {
        assertSafeLogicalModuleId(args.observation.moduleId);
      }
      if (Array.isArray(args.requirementModuleIds)) {
        for (const id of args.requirementModuleIds as readonly string[]) {
          assertSafeLogicalModuleId(id);
        }
      }
      if (Array.isArray(args.proposedRequirementEdits)) {
        for (const edit of args.proposedRequirementEdits as readonly { moduleId: string }[]) {
          assertSafeLogicalModuleId(edit.moduleId);
        }
      }
      if (Array.isArray(args.affectedRequirements)) {
        for (const req of args.affectedRequirements as readonly { moduleId: string }[]) {
          assertSafeLogicalModuleId(req.moduleId);
        }
      }
      if (Array.isArray(args.capabilityChanges)) {
        for (const ch of args.capabilityChanges as readonly { moduleId: string }[]) {
          assertSafeLogicalModuleId(ch.moduleId);
        }
      }
    } catch (error) {
      if (isPathEscapeError(error)) {
        return semanticFailure(
          "semantic_propose",
          "semantic/path-escape",
          error instanceof Error ? error.message : "Invalid moduleId.",
        );
      }
      throw error;
    }

    const request: SemanticProposeOpRequest = {
      sessionId: resolved.sessionId,
      base: args.base as SemanticRevisionHandle,
      candidate: args.candidate as SemanticRevisionHandle,
      ...(args.observation !== undefined ? { observation: args.observation } : {}),
      ...(args.comparison !== undefined ? { comparison: args.comparison } : {}),
      ...(args.cases !== undefined ? { cases: args.cases } : {}),
      ...(args.distinguishingCaseId !== undefined ? { distinguishingCaseId: args.distinguishingCaseId } : {}),
      ...(args.affectedRequirements !== undefined ? { affectedRequirements: args.affectedRequirements } : {}),
      ...(args.proposedRequirementEdits !== undefined ? { proposedRequirementEdits: args.proposedRequirementEdits } : {}),
      ...(args.requirementModuleIds !== undefined ? { requirementModuleIds: args.requirementModuleIds } : {}),
      ...(args.capabilityChanges !== undefined ? { capabilityChanges: args.capabilityChanges } : {}),
      ...(args.ownerQuestion !== undefined ? { ownerQuestion: args.ownerQuestion } : {}),
      ...(args.ownerAnswer !== undefined ? { ownerAnswer: args.ownerAnswer } : {}),
      ...(args.validateProposal !== undefined ? { validateProposal: args.validateProposal } : {}),
    };

    const res = await abi.host.semanticPropose(request);
    if (!res.ok) {
      return semanticFailure(
        "semantic_propose",
        res.code,
        res.message,
        res.diagnostics,
        root,
        res.validation !== undefined ? { validation: res.validation } : undefined,
      );
    }

    const maxOutputBytes = Math.min(
      args.maxOutputBytes ?? DEFAULT_COMPARE_MAX_OUTPUT_BYTES,
      MAX_COMPARE_MAX_OUTPUT_BYTES,
    );
    const bounded = truncateProposeOutput(res.proposal, res.validation, maxOutputBytes);
    const diagnostics = boundDiagnostics(res.diagnostics, root);
    const modeLabel = bounded.proposal !== undefined
      ? `exportOnly=${bounded.proposal.exportOnly}, proposalDigest=${bounded.proposal.proposalDigest}`
      : bounded.proposalOmitted
        ? `exportOnly=${bounded.exportOnly}, proposalDigest=${bounded.proposalDigest}, proposalOmitted=true`
        : "validated=true";

    return {
      result: {
        ok: true,
        ...(bounded.proposal !== undefined ? { proposal: bounded.proposal } : {}),
        ...(bounded.proposalOmitted ? {
          proposalOmitted: true,
          proposalDigest: bounded.proposalDigest,
          exportOnly: bounded.exportOnly,
          summary: bounded.summary,
        } : {}),
        validation: bounded.validation,
        truncated: bounded.truncated,
        diagnostics,
      },
      text: boundText(
        `semantic_propose: ok (${modeLabel}${bounded.truncated ? ", truncated" : ""}).`,
      ),
    };
  }

  return {
    isSemanticTool(name: string): name is SemanticMcpToolName {
      return SEMANTIC_TOOL_NAME_SET.has(name);
    },
    async call(name: SemanticMcpToolName, args: Record<string, any>): Promise<SemanticMcpCallResult> {
      switch (name) {
        case "semantic_pin":
          return handlePin(args);
        case "semantic_inspect":
          return handleInspect(args);
        case "semantic_try":
          return handleTry(args);
        case "semantic_compare":
          return handleCompare(args);
        case "semantic_discard":
          return handleDiscard(args);
        case "semantic_distinguish":
          return handleDistinguish(args);
        case "semantic_propose":
          return handlePropose(args);
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const ids = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(ids.map((sessionId) => abi.host.closeSession({ sessionId })));
    },
    sessionIds(): readonly string[] {
      return [...sessions.values()];
    },
  };
}
