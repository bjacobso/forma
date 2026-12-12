/**
 * Browser-safe semantic REPL commands (`:pin`, `:inspect`, `:try`, `:compare`, `:distinguish`, `:propose`, `:discard`).
 *
 * Bridges interactive REPL commands to the Host ABI semantic operations (RFC 0031)
 * with strictly session-local short aliases (`r1`, `base`, `cand-a`, ...) and
 * optional `--json` output for exact payload parity across SDK, MCP, and REPL.
 *
 * Strictly zero `node:*` imports. Never invokes the generated Effect runner.
 */
import type {
  Diagnostic,
  EditScript,
  LanguageHost,
  SemanticArgDomain,
  SemanticCompareOpResult,
  SemanticDiscardResult,
  SemanticDistinguishOpResult,
  SemanticInspectDefinition,
  SemanticInspectResult,
  SemanticModuleEdit,
  SemanticPinResult,
  SemanticProposeErrorCode,
  SemanticProposeOpResult,
  SemanticTryResult,
  SourceDocument,
} from "../types.js";
import type {
  SemanticCase,
  SemanticCompareReport,
  SemanticLimits,
  SemanticObservation,
  SemanticOutcome,
  SemanticRevisionHandle,
  SemanticTypedValue,
} from "./contract.js";
import type { SemanticDistinguishReport } from "./distinguish.js";
import type {
  ProposedRequirementEditInput,
  SemanticAffectedRequirement,
  SemanticCapabilityChange,
  SemanticOwnerAnswer,
  SemanticReviewProposal,
  SemanticReviewValidationResult,
} from "./review.js";

export type SemanticReplCommandName =
  | "pin"
  | "inspect"
  | "try"
  | "compare"
  | "distinguish"
  | "propose"
  | "discard";

export const SEMANTIC_REPL_COMMANDS: ReadonlySet<SemanticReplCommandName> = new Set([
  "pin",
  "inspect",
  "try",
  "compare",
  "distinguish",
  "propose",
  "discard",
]);

export function isSemanticReplCommand(name: string): name is SemanticReplCommandName {
  return SEMANTIC_REPL_COMMANDS.has(name as SemanticReplCommandName);
}

const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export type SemanticReplResult = Record<string, unknown> & {
  readonly ok: boolean;
  readonly kind:
    | "semantic-pin"
    | "semantic-inspect"
    | "semantic-try"
    | "semantic-compare"
    | "semantic-distinguish"
    | "semantic-propose"
    | "semantic-discard";
  readonly json?: boolean | undefined;
  readonly payload: unknown;
  readonly diagnostics: readonly Diagnostic[];
};

export interface SemanticReplSessionContext {
  readonly sessionId: string;
  readonly host: LanguageHost;
  readonly history: readonly { readonly sourceId: string; readonly source: string }[];
  readonly semantic: SemanticReplState;
}

/**
 * Per-REPL-session alias registry mapping short names (`r1`, `base`, `cand-a`)
 * to server-issued `SemanticRevisionHandle`s. Cleared on `:reset` and prelude rebuild.
 */
export class SemanticReplState {
  #nextIndex = 1;
  readonly #byAlias = new Map<string, SemanticRevisionHandle>();
  readonly #aliasById = new Map<string, string>();

  validateNewAlias(alias: string): { ok: true } | { ok: false; message: string } {
    if (!ALIAS_PATTERN.test(alias)) {
      return {
        ok: false,
        message: `Invalid revision alias "${alias}". Use 1-64 alphanumeric, ".", "_", or "-" characters starting with a letter or digit.`,
      };
    }
    if (this.#byAlias.has(alias)) {
      return {
        ok: false,
        message: `Revision alias "${alias}" is already in use in this session. Discard it with :discard ${alias} or choose another alias.`,
      };
    }
    return { ok: true };
  }

  register(handle: SemanticRevisionHandle, explicitAlias?: string): string {
    let alias = explicitAlias;
    if (alias === undefined) {
      do {
        alias = `r${this.#nextIndex++}`;
      } while (this.#byAlias.has(alias));
    }
    this.#byAlias.set(alias, handle);
    this.#aliasById.set(handle.id, alias);
    return alias;
  }

  resolve(ref: string): SemanticRevisionHandle | undefined {
    const direct = this.#byAlias.get(ref);
    if (direct) return direct;
    for (const handle of this.#byAlias.values()) {
      if (handle.id === ref) return handle;
    }
    return undefined;
  }

  aliasOf(revisionId: string): string | undefined {
    return this.#aliasById.get(revisionId);
  }

  removeByRevisionId(revisionId: string): string | undefined {
    const alias = this.#aliasById.get(revisionId);
    this.#aliasById.delete(revisionId);
    for (const [key, handle] of this.#byAlias) {
      if (handle.id === revisionId) this.#byAlias.delete(key);
    }
    return alias;
  }

  listAliases(): readonly { readonly alias: string; readonly revision: SemanticRevisionHandle }[] {
    return [...this.#byAlias.entries()].map(([alias, revision]) => ({ alias, revision }));
  }

  clear(): void {
    this.#byAlias.clear();
    this.#aliasById.clear();
    this.#nextIndex = 1;
  }
}

export function createSemanticReplState(): SemanticReplState {
  return new SemanticReplState();
}

function makeErrorDiagnostic(code: string, message: string): Diagnostic {
  return { code, severity: "error", message };
}

function failureResult(
  kind: SemanticReplResult["kind"],
  code: SemanticProposeErrorCode,
  message: string,
  json: boolean,
  diagnostics: readonly Diagnostic[] = [],
  extraPayload?: Record<string, unknown>,
): SemanticReplResult {
  const payload = { ok: false as const, code, message, ...(extraPayload ?? {}), diagnostics };
  const mergedDiagnostics =
    diagnostics.length > 0 ? diagnostics : [makeErrorDiagnostic(code, message)];
  return {
    ok: false,
    kind,
    ...(json ? { json: true } : {}),
    code,
    message,
    ...(extraPayload ?? {}),
    payload,
    diagnostics: mergedDiagnostics,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRevisionHandleObject(value: unknown): value is SemanticRevisionHandle {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.graphDigest === "string" &&
    typeof value.profileDigest === "string"
  );
}

/** Take the next whitespace-delimited token and the remainder (preserving internal newlines). */
function takeToken(text: string): { token: string; rest: string } | undefined {
  const trimmed = text.replace(/^[ \t\r\n]+/u, "");
  if (!trimmed) return undefined;
  const match = /^(\S+)([\s\S]*)$/u.exec(trimmed);
  if (!match) return undefined;
  return { token: match[1]!, rest: match[2]! };
}

/** Strip a single leading line break or horizontal spaces before multiline source text. */
function trimLeadingSeparator(text: string): string {
  if (/^[ \t]*\r?\n/u.test(text)) {
    return text.replace(/^[ \t]*\r?\n/u, "");
  }
  return text.replace(/^[ \t]+/u, "");
}

interface ParsedFlags {
  readonly json: boolean;
  readonly as?: string | undefined;
  readonly label?: string | undefined;
  readonly moduleId?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly expectDigest?: string | undefined;
  readonly maxWitnesses?: number | undefined;
  readonly steps?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly rest: string;
}

type FlagSpec = Readonly<Record<string, "bool" | "string" | "int">>;

function parseLeadingFlags(
  input: string,
  allowed: FlagSpec,
): { ok: true; flags: ParsedFlags } | { ok: false; message: string } {
  let current = input;
  let json = false;
  let as: string | undefined;
  let label: string | undefined;
  let moduleId: string | undefined;
  let maxBytes: number | undefined;
  let expectDigest: string | undefined;
  let maxWitnesses: number | undefined;
  let steps: number | undefined;
  let timeoutMs: number | undefined;

  while (true) {
    const next = takeToken(current);
    if (!next || !next.token.startsWith("--")) {
      return {
        ok: true,
        flags: {
          json,
          ...(as !== undefined ? { as } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(moduleId !== undefined ? { moduleId } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(expectDigest !== undefined ? { expectDigest } : {}),
          ...(maxWitnesses !== undefined ? { maxWitnesses } : {}),
          ...(steps !== undefined ? { steps } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          rest: current,
        },
      };
    }

    if (next.token === "--") {
      return {
        ok: true,
        flags: {
          json,
          ...(as !== undefined ? { as } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(moduleId !== undefined ? { moduleId } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(expectDigest !== undefined ? { expectDigest } : {}),
          ...(maxWitnesses !== undefined ? { maxWitnesses } : {}),
          ...(steps !== undefined ? { steps } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          rest: next.rest,
        },
      };
    }

    const kind = allowed[next.token];
    if (!kind) {
      return { ok: false, message: `Unknown option "${next.token}".` };
    }

    if (kind === "bool") {
      if (next.token === "--json") json = true;
      current = next.rest;
      continue;
    }

    const valueTok = takeToken(next.rest);
    if (!valueTok) {
      return { ok: false, message: `Option "${next.token}" requires a value.` };
    }

    if (kind === "int") {
      const parsed = Number(valueTok.token);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return {
          ok: false,
          message: `Option "${next.token}" expects a positive integer, got "${valueTok.token}".`,
        };
      }
      if (next.token === "--max-bytes") maxBytes = parsed;
      else if (next.token === "--max-witnesses") maxWitnesses = parsed;
      else if (next.token === "--steps") steps = parsed;
      else if (next.token === "--timeout-ms") timeoutMs = parsed;
    } else {
      if (next.token === "--as") as = valueTok.token;
      else if (next.token === "--label") label = valueTok.token;
      else if (next.token === "--module") moduleId = valueTok.token;
      else if (next.token === "--expect-digest") expectDigest = valueTok.token;
    }
    current = valueTok.rest;
  }
}

function resolveRefOrHandle(
  semantic: SemanticReplState,
  ref: string | SemanticRevisionHandle,
): { ok: true; handle: SemanticRevisionHandle; alias?: string | undefined } | { ok: false; message: string } {
  if (typeof ref === "string") {
    const resolved = semantic.resolve(ref);
    if (!resolved) {
      return { ok: false, message: `Unknown revision "${ref}" in this session.` };
    }
    return { ok: true, handle: resolved, alias: semantic.aliasOf(resolved.id) };
  }
  return { ok: true, handle: ref, alias: semantic.aliasOf(ref.id) };
}

function parseJsonObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
      return { ok: false, message: "Expected a JSON object." };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function normalizeSourceDocuments(
  raw: unknown,
  fieldName: string,
): { ok: true; docs: readonly SourceDocument[] } | { ok: false; message: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, message: `"${fieldName}" must be an array of { sourceId, source } objects.` };
  }
  const docs: SourceDocument[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isRecord(item)) {
      return { ok: false, message: `${fieldName}[${i}] must be an object.` };
    }
    const sourceId =
      typeof item.sourceId === "string"
        ? item.sourceId
        : typeof item.moduleId === "string"
          ? item.moduleId
          : undefined;
    if (!sourceId || typeof item.source !== "string") {
      return {
        ok: false,
        message: `${fieldName}[${i}] must have string "sourceId" (or "moduleId") and string "source".`,
      };
    }
    docs.push({ sourceId, source: item.source });
  }
  return { ok: true, docs };
}

function parseObservation(
  raw: unknown,
): { ok: true; observation: SemanticObservation } | { ok: false; message: string } {
  if (typeof raw === "string") {
    const hashIdx = raw.lastIndexOf("#");
    if (hashIdx <= 0 || hashIdx === raw.length - 1) {
      return {
        ok: false,
        message: `Expected observation as "<moduleId>#<exportName>", got "${raw}".`,
      };
    }
    return {
      ok: true,
      observation: {
        moduleId: raw.slice(0, hashIdx),
        exportName: raw.slice(hashIdx + 1),
      },
    };
  }
  if (
    isRecord(raw) &&
    typeof raw.moduleId === "string" &&
    raw.moduleId.trim().length > 0 &&
    typeof raw.exportName === "string" &&
    raw.exportName.trim().length > 0
  ) {
    return {
      ok: true,
      observation: { moduleId: raw.moduleId, exportName: raw.exportName },
    };
  }
  return {
    ok: false,
    message: 'Expected observation as "<moduleId>#<exportName>" or { "moduleId", "exportName" }.',
  };
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

async function handlePin(ctx: SemanticReplSessionContext, rest: string): Promise<SemanticReplResult> {
  const parsedFlags = parseLeadingFlags(rest, {
    "--json": "bool",
    "--as": "string",
    "--label": "string",
  });
  if (!parsedFlags.ok) {
    return failureResult("semantic-pin", "semantic/invalid-request", parsedFlags.message, false);
  }
  const { flags } = parsedFlags;
  const json = flags.json;

  if (!ctx.host.semanticPin) {
    return failureResult(
      "semantic-pin",
      "semantic/invalid-request",
      "This host does not support semantic REPL operations (:pin).",
      json,
    );
  }

  let explicitAlias = flags.as;
  let label = flags.label;
  let entryModuleId: string | undefined;
  let modules: readonly SourceDocument[] | undefined;
  let preludes: readonly SourceDocument[] | undefined;
  let limits: Partial<SemanticLimits> | undefined;

  const trimmed = flags.rest.trim();
  if (trimmed.startsWith("{")) {
    const objRes = parseJsonObject(trimmed);
    if (!objRes.ok) {
      return failureResult("semantic-pin", "semantic/invalid-request", objRes.message, json);
    }
    const obj = objRes.value;
    if (explicitAlias === undefined && typeof obj.as === "string") explicitAlias = obj.as;
    if (label === undefined && typeof obj.label === "string") label = obj.label;
    entryModuleId =
      typeof obj.entryModuleId === "string"
        ? obj.entryModuleId
        : typeof obj.entry === "string"
          ? obj.entry
          : undefined;
    if (!entryModuleId) {
      return failureResult(
        "semantic-pin",
        "semantic/invalid-request",
        'JSON :pin payload requires string "entryModuleId".',
        json,
      );
    }
    if (obj.modules !== undefined) {
      const modRes = normalizeSourceDocuments(obj.modules, "modules");
      if (!modRes.ok) {
        return failureResult("semantic-pin", "semantic/invalid-request", modRes.message, json);
      }
      modules = modRes.docs;
    }
    if (obj.preludes !== undefined) {
      const preRes = normalizeSourceDocuments(obj.preludes, "preludes");
      if (!preRes.ok) {
        return failureResult("semantic-pin", "semantic/invalid-request", preRes.message, json);
      }
      preludes = preRes.docs;
    }
    if (obj.limits !== undefined) {
      if (!isRecord(obj.limits)) {
        return failureResult("semantic-pin", "semantic/invalid-limits", '"limits" must be an object.', json);
      }
      limits = obj.limits as Partial<SemanticLimits>;
    }
  } else if (trimmed.length > 0) {
    const first = takeToken(flags.rest)!;
    entryModuleId = first.token;
    const inlineSource = trimLeadingSeparator(first.rest);
    if (inlineSource.trim().length > 0) {
      modules = [{ sourceId: entryModuleId, source: inlineSource }];
    }
  } else if (ctx.history.length > 0) {
    entryModuleId = "repl.lisp";
    modules = [{ sourceId: "repl.lisp", source: ctx.history.map((h) => h.source).join("\n") }];
  } else {
    return failureResult(
      "semantic-pin",
      "semantic/invalid-request",
      'Nothing to pin in this session. Evaluate pure Forma definitions first, or pass :pin <entryModuleId> <source> or :pin {"entryModuleId": "...", "modules": [...]}.',
      json,
    );
  }

  if (explicitAlias !== undefined) {
    const aliasCheck = ctx.semantic.validateNewAlias(explicitAlias);
    if (!aliasCheck.ok) {
      return failureResult("semantic-pin", "semantic/invalid-request", aliasCheck.message, json);
    }
  }

  const hostResult: SemanticPinResult = await ctx.host.semanticPin({
    sessionId: ctx.sessionId,
    entryModuleId,
    ...(modules !== undefined ? { modules } : {}),
    ...(preludes !== undefined ? { preludes } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(limits !== undefined ? { limits } : {}),
  });

  if (!hostResult.ok) {
    return failureResult(
      "semantic-pin",
      hostResult.code,
      hostResult.message,
      json,
      hostResult.diagnostics,
    );
  }

  const alias = ctx.semantic.register(hostResult.revision, explicitAlias);
  return {
    ok: true,
    kind: "semantic-pin",
    ...(json ? { json: true } : {}),
    alias,
    revision: hostResult.revision,
    entryModuleId: hostResult.entryModuleId,
    moduleIds: hostResult.moduleIds,
    preludeIds: hostResult.preludeIds,
    payload: hostResult,
    diagnostics: hostResult.diagnostics,
  };
}

async function handleInspect(ctx: SemanticReplSessionContext, rest: string): Promise<SemanticReplResult> {
  const parsedFlags = parseLeadingFlags(rest, {
    "--json": "bool",
    "--module": "string",
    "--max-bytes": "int",
  });
  if (!parsedFlags.ok) {
    return failureResult("semantic-inspect", "semantic/invalid-request", parsedFlags.message, false);
  }
  const { flags } = parsedFlags;
  const json = flags.json;

  if (!ctx.host.semanticInspect) {
    return failureResult(
      "semantic-inspect",
      "semantic/invalid-request",
      "This host does not support semantic REPL operations (:inspect).",
      json,
    );
  }

  let revRef: string | SemanticRevisionHandle | undefined;
  let target: string | undefined;
  let moduleId = flags.moduleId;
  let maxBytes = flags.maxBytes;

  const trimmed = flags.rest.trim();
  if (!trimmed) {
    return failureResult(
      "semantic-inspect",
      "semantic/invalid-request",
      "Usage: :inspect [--json] [--module <moduleId>] [--max-bytes <n>] <rev> [symbol]",
      json,
    );
  }

  if (trimmed.startsWith("{")) {
    const objRes = parseJsonObject(trimmed);
    if (!objRes.ok) {
      return failureResult("semantic-inspect", "semantic/invalid-request", objRes.message, json);
    }
    const obj = objRes.value;
    if (typeof obj.revision === "string" || isRevisionHandleObject(obj.revision)) {
      revRef = obj.revision;
    } else {
      return failureResult(
        "semantic-inspect",
        "semantic/invalid-request",
        'JSON :inspect payload requires "revision" (alias string or SemanticRevisionHandle).',
        json,
      );
    }
    if (typeof obj.target === "string") target = obj.target;
    else if (typeof obj.symbol === "string") target = obj.symbol;
    if (moduleId === undefined && typeof obj.moduleId === "string") moduleId = obj.moduleId;
    if (maxBytes === undefined && typeof obj.maxBytes === "number") maxBytes = obj.maxBytes;
  } else {
    const first = takeToken(flags.rest)!;
    revRef = first.token;
    const afterRev = parseLeadingFlags(first.rest, {
      "--json": "bool",
      "--module": "string",
      "--max-bytes": "int",
    });
    if (!afterRev.ok) {
      return failureResult("semantic-inspect", "semantic/invalid-request", afterRev.message, json);
    }
    if (moduleId === undefined && afterRev.flags.moduleId !== undefined) moduleId = afterRev.flags.moduleId;
    if (maxBytes === undefined && afterRev.flags.maxBytes !== undefined) maxBytes = afterRev.flags.maxBytes;
    const symTok = takeToken(afterRev.flags.rest);
    if (symTok) {
      target = symTok.token;
      if (symTok.rest.trim().length > 0) {
        return failureResult(
          "semantic-inspect",
          "semantic/invalid-request",
          `Unexpected extra arguments to :inspect: "${symTok.rest.trim()}".`,
          json,
        );
      }
    }
  }

  const resolved = resolveRefOrHandle(ctx.semantic, revRef);
  if (!resolved.ok) {
    return failureResult("semantic-inspect", "semantic/unknown-revision", resolved.message, json);
  }

  const hostResult: SemanticInspectResult = await ctx.host.semanticInspect({
    sessionId: ctx.sessionId,
    revision: resolved.handle,
    ...(target !== undefined ? { target } : {}),
    ...(moduleId !== undefined ? { moduleId } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  });

  if (!hostResult.ok) {
    return failureResult(
      "semantic-inspect",
      hostResult.code,
      hostResult.message,
      json,
      hostResult.diagnostics,
    );
  }

  return {
    ok: true,
    kind: "semantic-inspect",
    ...(json ? { json: true } : {}),
    ...(resolved.alias !== undefined ? { alias: resolved.alias } : {}),
    revision: hostResult.revision,
    definitions: hostResult.definitions,
    ...(hostResult.ambiguous !== undefined ? { ambiguous: hostResult.ambiguous } : {}),
    truncated: hostResult.truncated,
    payload: hostResult,
    diagnostics: hostResult.diagnostics,
  };
}

async function handleTry(ctx: SemanticReplSessionContext, rest: string): Promise<SemanticReplResult> {
  const parsedFlags = parseLeadingFlags(rest, {
    "--json": "bool",
    "--as": "string",
    "--label": "string",
    "--expect-digest": "string",
  });
  if (!parsedFlags.ok) {
    return failureResult("semantic-try", "semantic/invalid-request", parsedFlags.message, false);
  }
  const { flags } = parsedFlags;
  const json = flags.json;

  if (!ctx.host.semanticTry) {
    return failureResult(
      "semantic-try",
      "semantic/invalid-request",
      "This host does not support semantic REPL operations (:try).",
      json,
    );
  }

  let explicitAlias = flags.as;
  let label = flags.label;
  let baseRef: string | SemanticRevisionHandle | undefined;
  let edits: SemanticModuleEdit[] = [];
  let limits: Partial<SemanticLimits> | undefined;

  const trimmed = flags.rest.trim();
  if (!trimmed) {
    return failureResult(
      "semantic-try",
      "semantic/invalid-request",
      'Usage: :try [--json] [--as <alias>] <baseRev> <moduleId> <newSource>  OR  :try [--json] [--as <alias>] {"base": "<rev>", "edits": [...]}',
      json,
    );
  }

  if (trimmed.startsWith("{")) {
    const objRes = parseJsonObject(trimmed);
    if (!objRes.ok) {
      return failureResult("semantic-try", "semantic/invalid-request", objRes.message, json);
    }
    const obj = objRes.value;
    if (explicitAlias === undefined && typeof obj.as === "string") explicitAlias = obj.as;
    if (label === undefined && typeof obj.label === "string") label = obj.label;
    if (typeof obj.base === "string" || isRevisionHandleObject(obj.base)) {
      baseRef = obj.base;
    } else {
      return failureResult(
        "semantic-try",
        "semantic/invalid-request",
        'JSON :try payload requires "base" (alias string or SemanticRevisionHandle).',
        json,
      );
    }
    if (!Array.isArray(obj.edits) || obj.edits.length === 0) {
      return failureResult(
        "semantic-try",
        "semantic/invalid-request",
        'JSON :try payload requires a non-empty "edits" array.',
        json,
      );
    }
    for (let i = 0; i < obj.edits.length; i++) {
      const rawEdit = obj.edits[i];
      if (!isRecord(rawEdit) || typeof rawEdit.moduleId !== "string" || !rawEdit.moduleId.trim()) {
        return failureResult(
          "semantic-try",
          "semantic/invalid-request",
          `edits[${i}] must be an object with non-empty string "moduleId".`,
          json,
        );
      }
      const kind = rawEdit.kind ?? (typeof rawEdit.source === "string" ? "replace-source" : undefined);
      const expectedSourceDigest =
        typeof rawEdit.expectedSourceDigest === "string" ? rawEdit.expectedSourceDigest : undefined;
      if (kind === "replace-source") {
        if (typeof rawEdit.source !== "string") {
          return failureResult(
            "semantic-try",
            "semantic/invalid-request",
            `edits[${i}] with kind "replace-source" requires string "source".`,
            json,
          );
        }
        edits.push({
          kind: "replace-source",
          moduleId: rawEdit.moduleId,
          source: rawEdit.source,
          ...(expectedSourceDigest !== undefined ? { expectedSourceDigest } : {}),
        });
      } else if (kind === "edit-script") {
        if (!isRecord(rawEdit.script)) {
          return failureResult(
            "semantic-try",
            "semantic/invalid-request",
            `edits[${i}] with kind "edit-script" requires an edit "script" object.`,
            json,
          );
        }
        edits.push({
          kind: "edit-script",
          moduleId: rawEdit.moduleId,
          script: rawEdit.script as unknown as EditScript,
          ...(expectedSourceDigest !== undefined ? { expectedSourceDigest } : {}),
        });
      } else {
        return failureResult(
          "semantic-try",
          "semantic/invalid-request",
          `edits[${i}] has unsupported kind "${String(kind)}". Expected "replace-source" or "edit-script".`,
          json,
        );
      }
    }
    if (obj.limits !== undefined) {
      if (!isRecord(obj.limits)) {
        return failureResult("semantic-try", "semantic/invalid-limits", '"limits" must be an object.', json);
      }
      limits = obj.limits as Partial<SemanticLimits>;
    }
  } else {
    const first = takeToken(flags.rest);
    const second = first ? takeToken(first.rest) : undefined;
    const newSource = second ? trimLeadingSeparator(second.rest) : "";
    if (!first || !second || !newSource.trim()) {
      return failureResult(
        "semantic-try",
        "semantic/invalid-request",
        "Usage: :try [--json] [--as <alias>] <baseRev> <moduleId> <newSource>",
        json,
      );
    }
    baseRef = first.token;
    edits = [
      {
        kind: "replace-source",
        moduleId: second.token,
        source: newSource,
        ...(flags.expectDigest !== undefined ? { expectedSourceDigest: flags.expectDigest } : {}),
      },
    ];
  }

  if (explicitAlias !== undefined) {
    const aliasCheck = ctx.semantic.validateNewAlias(explicitAlias);
    if (!aliasCheck.ok) {
      return failureResult("semantic-try", "semantic/invalid-request", aliasCheck.message, json);
    }
  }

  const resolvedBase = resolveRefOrHandle(ctx.semantic, baseRef);
  if (!resolvedBase.ok) {
    return failureResult("semantic-try", "semantic/unknown-revision", resolvedBase.message, json);
  }

  const hostResult: SemanticTryResult = await ctx.host.semanticTry({
    sessionId: ctx.sessionId,
    base: resolvedBase.handle,
    edits,
    ...(label !== undefined ? { label } : {}),
    ...(limits !== undefined ? { limits } : {}),
  });

  if (!hostResult.ok) {
    return failureResult(
      "semantic-try",
      hostResult.code,
      hostResult.message,
      json,
      hostResult.diagnostics,
    );
  }

  const alias = ctx.semantic.register(hostResult.revision, explicitAlias);
  return {
    ok: true,
    kind: "semantic-try",
    ...(json ? { json: true } : {}),
    alias,
    ...(resolvedBase.alias !== undefined ? { baseAlias: resolvedBase.alias } : {}),
    revision: hostResult.revision,
    base: hostResult.base,
    modifiedModuleIds: hostResult.modifiedModuleIds,
    payload: hostResult,
    diagnostics: hostResult.diagnostics,
  };
}

async function handleCompare(ctx: SemanticReplSessionContext, rest: string): Promise<SemanticReplResult> {
  const parsedFlags = parseLeadingFlags(rest, {
    "--json": "bool",
    "--max-witnesses": "int",
    "--steps": "int",
    "--timeout-ms": "int",
  });
  if (!parsedFlags.ok) {
    return failureResult("semantic-compare", "semantic/invalid-request", parsedFlags.message, false);
  }
  const { flags } = parsedFlags;
  const json = flags.json;

  if (!ctx.host.semanticCompare) {
    return failureResult(
      "semantic-compare",
      "semantic/invalid-request",
      "This host does not support semantic REPL operations (:compare).",
      json,
    );
  }

  let leftRef: string | SemanticRevisionHandle | undefined;
  let rightRef: string | SemanticRevisionHandle | undefined;
  let observation: SemanticObservation | undefined;
  let cases: readonly SemanticCase[] | undefined;
  let limits: Partial<SemanticLimits> | undefined;

  const flagLimits: Partial<SemanticLimits> = {
    ...(flags.maxWitnesses !== undefined ? { maxWitnesses: flags.maxWitnesses } : {}),
    ...(flags.steps !== undefined ? { steps: flags.steps } : {}),
    ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
  };

  const trimmed = flags.rest.trim();
  if (!trimmed) {
    return failureResult(
      "semantic-compare",
      "semantic/invalid-request",
      'Usage: :compare [--json] <leftRev> <rightRev> <moduleId#exportName> <casesJson>  OR  :compare [--json] {"left": ..., "right": ..., "observation": ..., "cases": [...]}',
      json,
    );
  }

  if (trimmed.startsWith("{")) {
    const objRes = parseJsonObject(trimmed);
    if (!objRes.ok) {
      return failureResult("semantic-compare", "semantic/invalid-request", objRes.message, json);
    }
    const obj = objRes.value;
    if (typeof obj.left === "string" || isRevisionHandleObject(obj.left)) {
      leftRef = obj.left;
    } else {
      return failureResult(
        "semantic-compare",
        "semantic/invalid-request",
        'JSON :compare payload requires "left" (alias string or SemanticRevisionHandle).',
        json,
      );
    }
    if (typeof obj.right === "string" || isRevisionHandleObject(obj.right)) {
      rightRef = obj.right;
    } else {
      return failureResult(
        "semantic-compare",
        "semantic/invalid-request",
        'JSON :compare payload requires "right" (alias string or SemanticRevisionHandle).',
        json,
      );
    }
    const obsRes = parseObservation(obj.observation);
    if (!obsRes.ok) {
      return failureResult("semantic-compare", "semantic/invalid-request", obsRes.message, json);
    }
    observation = obsRes.observation;
    if (!Array.isArray(obj.cases)) {
      return failureResult(
        "semantic-compare",
        "semantic/invalid-request",
        'JSON :compare payload requires a "cases" array.',
        json,
      );
    }
    cases = obj.cases as readonly SemanticCase[];
    if (obj.limits !== undefined) {
      if (!isRecord(obj.limits)) {
        return failureResult("semantic-compare", "semantic/invalid-limits", '"limits" must be an object.', json);
      }
      limits = { ...(obj.limits as Partial<SemanticLimits>), ...flagLimits };
    } else if (Object.keys(flagLimits).length > 0) {
      limits = flagLimits;
    }
  } else {
    const leftTok = takeToken(flags.rest);
    const rightTok = leftTok ? takeToken(leftTok.rest) : undefined;
    const obsTok = rightTok ? takeToken(rightTok.rest) : undefined;
    const casesText = obsTok ? obsTok.rest.trim() : "";
    if (!leftTok || !rightTok || !obsTok || !casesText) {
      return failureResult(
        "semantic-compare",
        "semantic/invalid-request",
        "Usage: :compare [--json] <leftRev> <rightRev> <moduleId#exportName> <casesJson>",
        json,
      );
    }
    leftRef = leftTok.token;
    rightRef = rightTok.token;
    const obsRes = parseObservation(obsTok.token);
    if (!obsRes.ok) {
      return failureResult("semantic-compare", "semantic/invalid-request", obsRes.message, json);
    }
    observation = obsRes.observation;
    let parsedCases: unknown;
    try {
      parsedCases = JSON.parse(casesText);
    } catch (err) {
      return failureResult(
        "semantic-compare",
        "semantic/invalid-request",
        `Invalid cases JSON: ${err instanceof Error ? err.message : String(err)}`,
        json,
      );
    }
    if (!Array.isArray(parsedCases)) {
      return failureResult(
        "semantic-compare",
        "semantic/invalid-request",
        "Expected <casesJson> to be a JSON array of { id, args } case objects.",
        json,
      );
    }
    cases = parsedCases as readonly SemanticCase[];
    if (Object.keys(flagLimits).length > 0) {
      limits = flagLimits;
    }
  }

  const resolvedLeft = resolveRefOrHandle(ctx.semantic, leftRef);
  if (!resolvedLeft.ok) {
    return failureResult("semantic-compare", "semantic/unknown-revision", resolvedLeft.message, json);
  }
  const resolvedRight = resolveRefOrHandle(ctx.semantic, rightRef);
  if (!resolvedRight.ok) {
    return failureResult("semantic-compare", "semantic/unknown-revision", resolvedRight.message, json);
  }

  // Strictly calls host.semanticCompare — never invokes any generated Effect runner.
  const hostResult: SemanticCompareOpResult = await ctx.host.semanticCompare({
    sessionId: ctx.sessionId,
    left: resolvedLeft.handle,
    right: resolvedRight.handle,
    observation,
    cases,
    ...(limits !== undefined ? { limits } : {}),
  });

  if (!hostResult.ok) {
    return failureResult(
      "semantic-compare",
      hostResult.code,
      hostResult.message,
      json,
      hostResult.diagnostics,
    );
  }

  return {
    ok: true,
    kind: "semantic-compare",
    ...(json ? { json: true } : {}),
    ...(resolvedLeft.alias !== undefined ? { leftAlias: resolvedLeft.alias } : {}),
    ...(resolvedRight.alias !== undefined ? { rightAlias: resolvedRight.alias } : {}),
    report: hostResult.report,
    payload: hostResult,
    diagnostics: hostResult.diagnostics,
  };
}

async function handleDiscard(ctx: SemanticReplSessionContext, rest: string): Promise<SemanticReplResult> {
  const parsedFlags = parseLeadingFlags(rest, { "--json": "bool" });
  if (!parsedFlags.ok) {
    return failureResult("semantic-discard", "semantic/invalid-request", parsedFlags.message, false);
  }
  const { flags } = parsedFlags;
  const json = flags.json;

  if (!ctx.host.semanticDiscard) {
    return failureResult(
      "semantic-discard",
      "semantic/invalid-request",
      "This host does not support semantic REPL operations (:discard).",
      json,
    );
  }

  let revRef: string | SemanticRevisionHandle | undefined;
  const trimmed = flags.rest.trim();
  if (!trimmed) {
    return failureResult(
      "semantic-discard",
      "semantic/invalid-request",
      "Usage: :discard [--json] <rev>",
      json,
    );
  }

  if (trimmed.startsWith("{")) {
    const objRes = parseJsonObject(trimmed);
    if (!objRes.ok) {
      return failureResult("semantic-discard", "semantic/invalid-request", objRes.message, json);
    }
    const obj = objRes.value;
    if (typeof obj.revision === "string" || isRevisionHandleObject(obj.revision)) {
      revRef = obj.revision;
    } else {
      return failureResult(
        "semantic-discard",
        "semantic/invalid-request",
        'JSON :discard payload requires "revision" (alias string or SemanticRevisionHandle).',
        json,
      );
    }
  } else {
    const tok = takeToken(flags.rest)!;
    if (tok.rest.trim().length > 0) {
      return failureResult(
        "semantic-discard",
        "semantic/invalid-request",
        `Unexpected extra arguments to :discard: "${tok.rest.trim()}".`,
        json,
      );
    }
    revRef = tok.token;
  }

  const resolved = resolveRefOrHandle(ctx.semantic, revRef);
  if (!resolved.ok) {
    return failureResult("semantic-discard", "semantic/unknown-revision", resolved.message, json);
  }

  const hostResult: SemanticDiscardResult = await ctx.host.semanticDiscard({
    sessionId: ctx.sessionId,
    revision: resolved.handle,
  });

  if (!hostResult.ok) {
    return failureResult(
      "semantic-discard",
      hostResult.code,
      hostResult.message,
      json,
      hostResult.diagnostics,
    );
  }

  const removedAlias = ctx.semantic.removeByRevisionId(hostResult.revisionId) ?? resolved.alias;
  return {
    ok: true,
    kind: "semantic-discard",
    ...(json ? { json: true } : {}),
    ...(removedAlias !== undefined ? { alias: removedAlias } : {}),
    revisionId: hostResult.revisionId,
    discarded: hostResult.discarded,
    payload: hostResult,
    diagnostics: hostResult.diagnostics,
  };
}

async function handleDistinguish(ctx: SemanticReplSessionContext, rest: string): Promise<SemanticReplResult> {
  const parsedFlags = parseLeadingFlags(rest, {
    "--json": "bool",
    "--max-witnesses": "int",
    "--steps": "int",
    "--timeout-ms": "int",
  });
  if (!parsedFlags.ok) {
    return failureResult("semantic-distinguish", "semantic/invalid-request", parsedFlags.message, false);
  }
  const { flags } = parsedFlags;
  const json = flags.json;

  if (!ctx.host.semanticDistinguish) {
    return failureResult(
      "semantic-distinguish",
      "semantic/invalid-request",
      "This host does not support semantic REPL operations (:distinguish).",
      json,
    );
  }

  const trimmed = flags.rest.trim();
  if (!trimmed) {
    return failureResult(
      "semantic-distinguish",
      "semantic/invalid-request",
      'Usage: :distinguish [--json] {"left": "<rev>", "right": "<rev>", "observation": "<moduleId#exportName>", "argDomains": [...]}',
      json,
    );
  }

  const objRes = parseJsonObject(trimmed);
  if (!objRes.ok) {
    return failureResult("semantic-distinguish", "semantic/invalid-request", objRes.message, json);
  }
  const obj = objRes.value;

  let leftRef: string | SemanticRevisionHandle;
  if (typeof obj.left === "string" || isRevisionHandleObject(obj.left)) {
    leftRef = obj.left;
  } else {
    return failureResult(
      "semantic-distinguish",
      "semantic/invalid-request",
      'JSON :distinguish payload requires "left" (alias string or SemanticRevisionHandle).',
      json,
    );
  }

  let rightRef: string | SemanticRevisionHandle;
  if (typeof obj.right === "string" || isRevisionHandleObject(obj.right)) {
    rightRef = obj.right;
  } else {
    return failureResult(
      "semantic-distinguish",
      "semantic/invalid-request",
      'JSON :distinguish payload requires "right" (alias string or SemanticRevisionHandle).',
      json,
    );
  }

  const obsRes = parseObservation(obj.observation);
  if (!obsRes.ok) {
    return failureResult("semantic-distinguish", "semantic/invalid-request", obsRes.message, json);
  }

  if (!Array.isArray(obj.argDomains)) {
    return failureResult(
      "semantic-distinguish",
      "semantic/invalid-request",
      'JSON :distinguish payload requires an "argDomains" array.',
      json,
    );
  }
  const argDomains = obj.argDomains as readonly SemanticArgDomain[];

  let seedCases: readonly SemanticCase[] | undefined;
  if (obj.seedCases !== undefined) {
    if (!Array.isArray(obj.seedCases)) {
      return failureResult(
        "semantic-distinguish",
        "semantic/invalid-request",
        '"seedCases" must be an array of { id, args } case objects.',
        json,
      );
    }
    seedCases = obj.seedCases as readonly SemanticCase[];
  }

  const flagLimits: Partial<SemanticLimits> = {
    ...(flags.maxWitnesses !== undefined ? { maxWitnesses: flags.maxWitnesses } : {}),
    ...(flags.steps !== undefined ? { steps: flags.steps } : {}),
    ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
  };

  let limits: Partial<SemanticLimits> | undefined;
  if (obj.limits !== undefined) {
    if (!isRecord(obj.limits)) {
      return failureResult("semantic-distinguish", "semantic/invalid-limits", '"limits" must be an object.', json);
    }
    limits = { ...(obj.limits as Partial<SemanticLimits>), ...flagLimits };
  } else if (Object.keys(flagLimits).length > 0) {
    limits = flagLimits;
  }

  let maxGeneratedCases: number | undefined;
  if (obj.maxGeneratedCases !== undefined) {
    if (typeof obj.maxGeneratedCases !== "number" || !Number.isInteger(obj.maxGeneratedCases) || obj.maxGeneratedCases <= 0) {
      return failureResult(
        "semantic-distinguish",
        "semantic/invalid-limits",
        '"maxGeneratedCases" must be a positive integer.',
        json,
      );
    }
    maxGeneratedCases = obj.maxGeneratedCases;
  }

  let shrink: boolean | undefined;
  if (obj.shrink !== undefined) {
    if (typeof obj.shrink !== "boolean") {
      return failureResult("semantic-distinguish", "semantic/invalid-request", '"shrink" must be a boolean.', json);
    }
    shrink = obj.shrink;
  }

  let maxShrinkSteps: number | undefined;
  if (obj.maxShrinkSteps !== undefined) {
    if (typeof obj.maxShrinkSteps !== "number" || !Number.isInteger(obj.maxShrinkSteps) || obj.maxShrinkSteps < 0) {
      return failureResult(
        "semantic-distinguish",
        "semantic/invalid-limits",
        '"maxShrinkSteps" must be a non-negative integer.',
        json,
      );
    }
    maxShrinkSteps = obj.maxShrinkSteps;
  }

  const resolvedLeft = resolveRefOrHandle(ctx.semantic, leftRef);
  if (!resolvedLeft.ok) {
    return failureResult("semantic-distinguish", "semantic/unknown-revision", resolvedLeft.message, json);
  }
  const resolvedRight = resolveRefOrHandle(ctx.semantic, rightRef);
  if (!resolvedRight.ok) {
    return failureResult("semantic-distinguish", "semantic/unknown-revision", resolvedRight.message, json);
  }

  // Strictly calls host.semanticDistinguish — never invokes any generated Effect runner.
  const hostResult: SemanticDistinguishOpResult = await ctx.host.semanticDistinguish({
    sessionId: ctx.sessionId,
    left: resolvedLeft.handle,
    right: resolvedRight.handle,
    observation: obsRes.observation,
    argDomains,
    ...(seedCases !== undefined ? { seedCases } : {}),
    ...(limits !== undefined ? { limits } : {}),
    ...(maxGeneratedCases !== undefined ? { maxGeneratedCases } : {}),
    ...(shrink !== undefined ? { shrink } : {}),
    ...(maxShrinkSteps !== undefined ? { maxShrinkSteps } : {}),
  });

  if (!hostResult.ok) {
    return failureResult(
      "semantic-distinguish",
      hostResult.code,
      hostResult.message,
      json,
      hostResult.diagnostics,
    );
  }

  return {
    ok: true,
    kind: "semantic-distinguish",
    ...(json ? { json: true } : {}),
    ...(resolvedLeft.alias !== undefined ? { leftAlias: resolvedLeft.alias } : {}),
    ...(resolvedRight.alias !== undefined ? { rightAlias: resolvedRight.alias } : {}),
    report: hostResult.report,
    payload: hostResult,
    diagnostics: hostResult.diagnostics,
  };
}

async function handlePropose(ctx: SemanticReplSessionContext, rest: string): Promise<SemanticReplResult> {
  const parsedFlags = parseLeadingFlags(rest, { "--json": "bool" });
  if (!parsedFlags.ok) {
    return failureResult("semantic-propose", "semantic/invalid-request", parsedFlags.message, false);
  }
  const { flags } = parsedFlags;
  const json = flags.json;

  if (!ctx.host.semanticPropose) {
    return failureResult(
      "semantic-propose",
      "semantic/invalid-request",
      "This host does not support semantic REPL operations (:propose).",
      json,
    );
  }

  const trimmed = flags.rest.trim();
  if (!trimmed) {
    return failureResult(
      "semantic-propose",
      "semantic/invalid-request",
      'Usage: :propose [--json] {"base": "<rev>", "candidate": "<rev>", "observation": ..., "comparison": ..., "cases": [...]}  OR  :propose [--json] {"base": "<rev>", "candidate": "<rev>", "validateProposal": {...}}',
      json,
    );
  }

  const objRes = parseJsonObject(trimmed);
  if (!objRes.ok) {
    return failureResult("semantic-propose", "semantic/invalid-request", objRes.message, json);
  }
  const obj = objRes.value;

  let baseRef: string | SemanticRevisionHandle;
  if (typeof obj.base === "string" || isRevisionHandleObject(obj.base)) {
    baseRef = obj.base;
  } else {
    return failureResult(
      "semantic-propose",
      "semantic/invalid-request",
      'JSON :propose payload requires "base" (alias string or SemanticRevisionHandle).',
      json,
    );
  }

  let candidateRef: string | SemanticRevisionHandle;
  if (typeof obj.candidate === "string" || isRevisionHandleObject(obj.candidate)) {
    candidateRef = obj.candidate;
  } else {
    return failureResult(
      "semantic-propose",
      "semantic/invalid-request",
      'JSON :propose payload requires "candidate" (alias string or SemanticRevisionHandle).',
      json,
    );
  }

  let validateProposal: SemanticReviewProposal | undefined;
  if (obj.validateProposal !== undefined) {
    if (!isRecord(obj.validateProposal)) {
      return failureResult(
        "semantic-propose",
        "semantic/invalid-proposal",
        '"validateProposal" must be a review proposal JSON object.',
        json,
      );
    }
    validateProposal = obj.validateProposal as unknown as SemanticReviewProposal;
  }

  let observation: SemanticObservation | undefined;
  if (obj.observation !== undefined) {
    const obsRes = parseObservation(obj.observation);
    if (!obsRes.ok) {
      return failureResult("semantic-propose", "semantic/invalid-request", obsRes.message, json);
    }
    observation = obsRes.observation;
  }

  let comparison: SemanticCompareReport | undefined;
  if (obj.comparison !== undefined) {
    if (!isRecord(obj.comparison)) {
      return failureResult(
        "semantic-propose",
        "semantic/invalid-request",
        '"comparison" must be a SemanticCompareReport object.',
        json,
      );
    }
    comparison = obj.comparison as unknown as SemanticCompareReport;
  }

  let cases: readonly SemanticCase[] | undefined;
  if (obj.cases !== undefined) {
    if (!Array.isArray(obj.cases)) {
      return failureResult(
        "semantic-propose",
        "semantic/invalid-request",
        '"cases" must be an array of { id, args } case objects.',
        json,
      );
    }
    cases = obj.cases as readonly SemanticCase[];
  }

  if (validateProposal === undefined) {
    if (observation === undefined || comparison === undefined || cases === undefined) {
      return failureResult(
        "semantic-propose",
        "semantic/invalid-request",
        'JSON :propose payload requires "observation", "comparison", and "cases" (unless "validateProposal" is provided).',
        json,
      );
    }
  }

  let distinguishingCaseId: string | undefined;
  if (obj.distinguishingCaseId !== undefined) {
    if (typeof obj.distinguishingCaseId !== "string") {
      return failureResult("semantic-propose", "semantic/invalid-request", '"distinguishingCaseId" must be a string.', json);
    }
    distinguishingCaseId = obj.distinguishingCaseId;
  }

  let affectedRequirements: readonly SemanticAffectedRequirement[] | undefined;
  if (obj.affectedRequirements !== undefined) {
    if (!Array.isArray(obj.affectedRequirements)) {
      return failureResult("semantic-propose", "semantic/invalid-request", '"affectedRequirements" must be an array.', json);
    }
    affectedRequirements = obj.affectedRequirements as readonly SemanticAffectedRequirement[];
  }

  let proposedRequirementEdits: readonly ProposedRequirementEditInput[] | undefined;
  if (obj.proposedRequirementEdits !== undefined) {
    if (!Array.isArray(obj.proposedRequirementEdits)) {
      return failureResult("semantic-propose", "semantic/invalid-request", '"proposedRequirementEdits" must be an array.', json);
    }
    proposedRequirementEdits = obj.proposedRequirementEdits as readonly ProposedRequirementEditInput[];
  }

  let requirementModuleIds: readonly string[] | undefined;
  if (obj.requirementModuleIds !== undefined) {
    if (!Array.isArray(obj.requirementModuleIds) || !obj.requirementModuleIds.every((m) => typeof m === "string")) {
      return failureResult(
        "semantic-propose",
        "semantic/invalid-request",
        '"requirementModuleIds" must be an array of module ID strings.',
        json,
      );
    }
    requirementModuleIds = obj.requirementModuleIds;
  }

  let capabilityChanges: readonly SemanticCapabilityChange[] | undefined;
  if (obj.capabilityChanges !== undefined) {
    if (!Array.isArray(obj.capabilityChanges)) {
      return failureResult("semantic-propose", "semantic/invalid-request", '"capabilityChanges" must be an array.', json);
    }
    capabilityChanges = obj.capabilityChanges as readonly SemanticCapabilityChange[];
  }

  let ownerQuestion: string | undefined;
  if (obj.ownerQuestion !== undefined) {
    if (typeof obj.ownerQuestion !== "string") {
      return failureResult("semantic-propose", "semantic/invalid-request", '"ownerQuestion" must be a string.', json);
    }
    ownerQuestion = obj.ownerQuestion;
  }

  let ownerAnswer: SemanticOwnerAnswer | undefined;
  if (obj.ownerAnswer !== undefined) {
    if (!isRecord(obj.ownerAnswer)) {
      return failureResult("semantic-propose", "semantic/invalid-request", '"ownerAnswer" must be an object.', json);
    }
    ownerAnswer = obj.ownerAnswer as unknown as SemanticOwnerAnswer;
  }

  const resolvedBase = resolveRefOrHandle(ctx.semantic, baseRef);
  if (!resolvedBase.ok) {
    return failureResult("semantic-propose", "semantic/unknown-revision", resolvedBase.message, json);
  }
  const resolvedCandidate = resolveRefOrHandle(ctx.semantic, candidateRef);
  if (!resolvedCandidate.ok) {
    return failureResult("semantic-propose", "semantic/unknown-revision", resolvedCandidate.message, json);
  }

  // Strictly export-only with zero writes — calls host.semanticPropose only.
  const hostResult: SemanticProposeOpResult = await ctx.host.semanticPropose({
    sessionId: ctx.sessionId,
    base: resolvedBase.handle,
    candidate: resolvedCandidate.handle,
    ...(observation !== undefined ? { observation } : {}),
    ...(comparison !== undefined ? { comparison } : {}),
    ...(cases !== undefined ? { cases } : {}),
    ...(distinguishingCaseId !== undefined ? { distinguishingCaseId } : {}),
    ...(affectedRequirements !== undefined ? { affectedRequirements } : {}),
    ...(proposedRequirementEdits !== undefined ? { proposedRequirementEdits } : {}),
    ...(requirementModuleIds !== undefined ? { requirementModuleIds } : {}),
    ...(capabilityChanges !== undefined ? { capabilityChanges } : {}),
    ...(ownerQuestion !== undefined ? { ownerQuestion } : {}),
    ...(ownerAnswer !== undefined ? { ownerAnswer } : {}),
    ...(validateProposal !== undefined ? { validateProposal } : {}),
  });

  if (!hostResult.ok) {
    return failureResult(
      "semantic-propose",
      hostResult.code,
      hostResult.message,
      json,
      hostResult.diagnostics,
      hostResult.validation !== undefined ? { validation: hostResult.validation } : undefined,
    );
  }

  return {
    ok: true,
    kind: "semantic-propose",
    ...(json ? { json: true } : {}),
    ...(resolvedBase.alias !== undefined ? { baseAlias: resolvedBase.alias } : {}),
    ...(resolvedCandidate.alias !== undefined ? { candidateAlias: resolvedCandidate.alias } : {}),
    ...(hostResult.proposal !== undefined ? { proposal: hostResult.proposal } : {}),
    validation: hostResult.validation,
    exportOnly: true,
    payload: hostResult,
    diagnostics: hostResult.diagnostics,
  };
}

export async function runSemanticReplCommand(
  ctx: SemanticReplSessionContext,
  name: SemanticReplCommandName,
  rest: string,
): Promise<SemanticReplResult> {
  switch (name) {
    case "pin":
      return handlePin(ctx, rest);
    case "inspect":
      return handleInspect(ctx, rest);
    case "try":
      return handleTry(ctx, rest);
    case "compare":
      return handleCompare(ctx, rest);
    case "distinguish":
      return handleDistinguish(ctx, rest);
    case "propose":
      return handlePropose(ctx, rest);
    case "discard":
      return handleDiscard(ctx, rest);
  }
}

// ---------------------------------------------------------------------------
// Human-readable & JSON rendering
// ---------------------------------------------------------------------------

function formatTypedValue(value: SemanticTypedValue): string {
  switch (value.kind) {
    case "nil":
      return "nil";
    case "bool":
      return value.value ? "true" : "false";
    case "int":
    case "float":
      return String(value.value);
    case "string":
      return JSON.stringify(value.value);
    case "keyword":
      return value.value.startsWith(":") ? value.value : `:${value.value}`;
    case "symbol":
      return value.value;
    case "list":
      return `(${value.items.map(formatTypedValue).join(" ")})`;
    case "vector":
      return `[${value.items.map(formatTypedValue).join(" ")}]`;
    case "record":
      return `{${value.entries
        .map((e) => `${e.key.startsWith(":") ? e.key : `:${e.key}`} ${formatTypedValue(e.value)}`)
        .join(" ")}}`;
    case "map":
      return `{${value.entries
        .map((e) => `${formatTypedValue(e.key)} ${formatTypedValue(e.value)}`)
        .join(" ")}}`;
    case "none":
      return "None";
    case "some":
      return `(Some ${formatTypedValue(value.value)})`;
    case "variant":
      return value.payload !== undefined
        ? `(${value.tag} ${formatTypedValue(value.payload)})`
        : value.tag;
  }
}

function formatOutcome(outcome: SemanticOutcome): string {
  switch (outcome.kind) {
    case "value":
      return formatTypedValue(outcome.value);
    case "domain-error":
      return `Err(${formatTypedValue(outcome.error)})`;
    case "unavailable":
      return `Unavailable(${outcome.code ?? outcome.reason})`;
  }
}

function formatDefinition(def: SemanticInspectDefinition): string[] {
  const lines: string[] = [];
  lines.push(`${def.qualifiedName} (${def.kind})${def.signature ? ` : ${def.signature}` : ""}`);
  if (def.span) {
    lines.push(
      `  at ${def.span.sourceId}:${def.span.startLine ?? "?"}:${def.span.startColumn ?? "?"}`,
    );
  }
  if (def.directDependents.length > 0) {
    lines.push(`  dependents: ${def.directDependents.join(", ")}`);
  }
  lines.push(
    `  evidence: ${def.evidence.status}${def.evidence.summary ? ` (${def.evidence.summary})` : ""}`,
  );
  return lines;
}

export function renderSemanticReplResult(result: SemanticReplResult): string {
  if (result.json) {
    return JSON.stringify(result.payload, null, 2);
  }
  const r = result as Record<string, unknown>;
  const lines: string[] = [];

  switch (result.kind) {
    case "semantic-pin": {
      if (!result.ok) {
        lines.push(`Pin failed (${String(r.code ?? "error")}): ${String(r.message ?? "")}`);
      } else {
        const rev = r.revision as SemanticRevisionHandle;
        const moduleIds = r.moduleIds as readonly string[];
        lines.push(
          `Pinned ${String(r.alias)} (${rev.id}, entry ${String(r.entryModuleId)}, ${moduleIds.length} module${moduleIds.length === 1 ? "" : "s"}: ${moduleIds.join(", ")})`,
        );
        lines.push(`  graph ${rev.graphDigest}`);
      }
      break;
    }
    case "semantic-inspect": {
      if (!result.ok) {
        lines.push(`Inspect failed (${String(r.code ?? "error")}): ${String(r.message ?? "")}`);
      } else {
        const rev = r.revision as SemanticRevisionHandle;
        const defs = r.definitions as readonly SemanticInspectDefinition[];
        const ambiguous = r.ambiguous as readonly string[] | undefined;
        lines.push(
          `Revision ${String(r.alias ?? rev.id)} (${defs.length} definition${defs.length === 1 ? "" : "s"}${r.truncated ? ", truncated" : ""})`,
        );
        if (ambiguous && ambiguous.length > 0) {
          lines.push(`Ambiguous matches: ${ambiguous.join(", ")}`);
        }
        for (const def of defs) {
          lines.push(...formatDefinition(def));
        }
      }
      break;
    }
    case "semantic-try": {
      if (!result.ok) {
        lines.push(`Try failed (${String(r.code ?? "error")}): ${String(r.message ?? "")}`);
      } else {
        const rev = r.revision as SemanticRevisionHandle;
        const base = r.base as SemanticRevisionHandle;
        const modified = r.modifiedModuleIds as readonly string[];
        lines.push(
          `Created candidate ${String(r.alias)} from ${String(r.baseAlias ?? base.id)} (${rev.id}, modified: ${modified.join(", ")})`,
        );
        lines.push(`  graph ${rev.graphDigest}`);
      }
      break;
    }
    case "semantic-compare": {
      if (!result.ok) {
        lines.push(`Compare failed (${String(r.code ?? "error")}): ${String(r.message ?? "")}`);
      } else {
        const report = r.report as SemanticCompareReport;
        lines.push(
          `Compare ${String(r.leftAlias ?? report.left.id)} -> ${String(r.rightAlias ?? report.right.id)} on ${report.observation.moduleId}#${report.observation.exportName}`,
        );
        lines.push(
          `Status: ${report.status} | total: ${report.total}, equal: ${report.equal}, changed: ${report.changed}, unavailable: ${report.unavailable}${report.truncated ? " (witnesses truncated)" : ""}`,
        );
        lines.push(`Digest: ${report.comparisonDigest}`);
        lines.push(`Coverage: ${report.coverageNote}`);
        for (const witness of report.witnesses) {
          lines.push(
            `  [${witness.caseId}] left=${formatOutcome(witness.left)} | right=${formatOutcome(witness.right)}`,
          );
        }
      }
      break;
    }
    case "semantic-distinguish": {
      if (!result.ok) {
        lines.push(`Distinguish failed (${String(r.code ?? "error")}): ${String(r.message ?? "")}`);
      } else {
        const dReport = r.report as SemanticDistinguishReport;
        const cmp = dReport.report;
        lines.push(
          `Distinguish ${String(r.leftAlias ?? cmp.left.id)} -> ${String(r.rightAlias ?? cmp.right.id)} on ${cmp.observation.moduleId}#${cmp.observation.exportName}`,
        );
        lines.push(
          `Status: ${dReport.status} | total: ${cmp.total}, equal: ${cmp.equal}, changed: ${cmp.changed}, unavailable: ${cmp.unavailable} | generated: ${dReport.generatedCases.length}/${dReport.totalCandidateSpace}${dReport.budgetExhausted ? " (budget exhausted)" : ""}`,
        );
        if (dReport.smallestObservedWitness) {
          const w = dReport.smallestObservedWitness;
          const shrinkNote = w.shrunk
            ? `, shrunk in ${w.shrinkSteps} step${w.shrinkSteps === 1 ? "" : "s"} from ${w.originalCaseId}`
            : "";
          lines.push(
            `Smallest observed witness [${w.caseId}${shrinkNote}]: args=[${w.args.map(formatTypedValue).join(", ")}]`,
          );
          lines.push(`  left=${formatOutcome(w.left)} | right=${formatOutcome(w.right)}`);
        } else {
          lines.push("Smallest observed witness: none");
        }
        lines.push(`Disclaimer: ${dReport.disclaimer}`);
      }
      break;
    }
    case "semantic-propose": {
      if (!result.ok) {
        lines.push(`Propose failed (${String(r.code ?? "error")}): ${String(r.message ?? "")}`);
      } else if (r.proposal !== undefined) {
        const proposal = r.proposal as SemanticReviewProposal;
        const editedModules = proposal.proposedImplementationEdits.map((e) => e.moduleId);
        lines.push(`Review proposal (export-only, zero writes): ${proposal.proposalDigest}`);
        lines.push(
          `  base: ${String(r.baseAlias ?? proposal.base.id)} -> candidate: ${String(r.candidateAlias ?? proposal.candidate.id)} on ${proposal.observation.moduleId}#${proposal.observation.exportName}`,
        );
        lines.push(
          `  comparison: ${proposal.comparisonSummary.status} (total: ${proposal.comparisonSummary.total}, equal: ${proposal.comparisonSummary.equal}, changed: ${proposal.comparisonSummary.changed}, unavailable: ${proposal.comparisonSummary.unavailable})`,
        );
        lines.push(
          `  implementation edits: ${proposal.proposedImplementationEdits.length} (${editedModules.join(", ") || "none"}) | requirement edits: ${proposal.proposedRequirementEdits.length} | affected requirements: ${proposal.affectedRequirements.length}`,
        );
        if (proposal.distinguishingWitness) {
          const w = proposal.distinguishingWitness;
          lines.push(
            `  distinguishing witness: [${w.caseId}] left=${formatOutcome(w.left)} | right=${formatOutcome(w.right)}`,
          );
        }
        lines.push("  validation: ok");
      } else {
        const validation = r.validation as SemanticReviewValidationResult;
        lines.push(
          `Proposal valid (export-only, zero writes): ${validation.ok ? validation.proposalDigest : "invalid"}`,
        );
        lines.push(
          `  base: ${String(r.baseAlias ?? "base")} -> candidate: ${String(r.candidateAlias ?? "candidate")}`,
        );
      }
      break;
    }
    case "semantic-discard": {
      if (!result.ok) {
        lines.push(`Discard failed (${String(r.code ?? "error")}): ${String(r.message ?? "")}`);
      } else {
        lines.push(
          `Discarded ${String(r.alias ?? r.revisionId)}${r.discarded ? "" : " (already absent)"}.`,
        );
      }
      break;
    }
  }

  return lines.join("\n");
}
