/**
 * MCP semantic REPL & behavioral comparison tools (RFC 0031, Wave 3 Card 3A).
 *
 * Exposes the 5 G2 host semantic operations (`semantic_pin`, `semantic_inspect`,
 * `semantic_try`, `semantic_compare`, `semantic_discard`) over MCP while:
 * - binding each MCP server/client connection to its own isolated
 *   `TsLanguageHost` session(s) and releasing them on close/disconnect,
 * - enforcing strict MCP root confinement (`resolve` + `realpathSync`) on
 *   entry paths, transitive relative imports, manifests, and prelude paths,
 * - normalizing logical module IDs so host absolute paths never leak into
 *   `graphDigest` or diagnostics, and
 * - bounding structured output sizes with explicit `truncated` markers.
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { ModuleError, resolveModuleGraph } from "@forma-language/core/modules";
import { nodeModuleResolver, type NodePackages } from "@forma-language/core/node";
import type { JsonAbi } from "../json-abi.js";
import type {
  SemanticCompareReport,
  SemanticErrorCode,
  SemanticRevisionHandle,
} from "../semantic/contract.js";
import type {
  EditScript,
  SemanticCompareOpRequest,
  SemanticInspectRequest,
  SemanticModuleEdit,
  SemanticPinRequest,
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
          observation: {
            type: "object",
            properties: {
              moduleId: nonEmptyString,
              exportName: nonEmptyString,
            },
            required: ["moduleId", "exportName"],
            additionalProperties: false,
          },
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
  code: SemanticErrorCode | "abi/unsupported-op",
  message: string,
  diagnostics: readonly Diagnostic[] = [],
  root?: string,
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

        const packageResolver = nodeModuleResolver(discoveredPackages);
        const graph = resolveModuleGraph(
          { id: canonicalEntry, source: readFileSync(canonicalEntry, "utf8") },
          (specifier, importer) => {
            if (importer.startsWith("pkg:")) return packageResolver(specifier, importer);
            if (isAbsolute(specifier) || /^[a-zA-Z]:[\\/]/u.test(specifier)) {
              throw new SemanticPathEscapeError();
            }
            if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
            try {
              const depPath = confineSemanticPath(root, resolve(dirname(importer), specifier));
              return { id: depPath, source: readFileSync(depPath, "utf8") };
            } catch (error) {
              if (isPathEscapeError(error)) throw new SemanticPathEscapeError();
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
          preludes.push({
            kind: "prelude",
            sourceId: toLogicalModuleId(canonicalPrelude, root),
            source: readFileSync(canonicalPrelude, "utf8"),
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
      if (
        discoveredPackages &&
        (discoveredPackages.table.packages.length > 0 ||
          (discoveredPackages.table.dependencies?.length ?? 0) > 0)
      ) {
        await abi.host.configureSession({ sessionId, packages: discoveredPackages.table });
      }

      const pinRequest: SemanticPinRequest = {
        sessionId,
        entryModuleId,
        modules,
        ...(preludes.length > 0 ? { preludes } : {}),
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
