/** Agent-oriented stdio tools. stdout belongs exclusively to the MCP transport. */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";
import { applyRepairPlan, computeSourceDigest, diagnosticCatalog, diagnosticFromUnknown } from "@forma-language/core/diagnostic";
import { formatLispSource } from "@forma-language/core/formatter";
import { ModuleError, resolveModuleGraph } from "@forma-language/core/modules";
import { nodeModuleResolver, readFormaManifest, readVendoredPackages, type NodePackages } from "@forma-language/core/node";
import { Cause, Effect, Exit } from "effect";
import { JsonAbi } from "../json-abi.js";
import type { EvaluationState } from "../types.js";
import { withFileSession } from "./file.js";
import { replTool } from "../repl.js";
import { createNodeRepl } from "./mcp-repl.js";
import type { ReplCommands } from "../repl.js";
import { nodeCliRuntime, type CliRuntimeService } from "./runtime.js";

function runSyncOrThrow<A, E>(effect: Effect.Effect<A, E>): A {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

const failed = (code: string, message: string) => ({ ok: false, diagnostics: [{ code, severity: "error" as const, message }] });
const hasErrors = (diagnostics: readonly { severity: string }[]) => diagnostics.some(d => d.severity === "error");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `directory` contains a `package.json` whose parsed JSON has a non-null plain object `"forma"` property. */
export function hasPackageJsonForma(
  directory: string,
  runtime: CliRuntimeService = nodeCliRuntime,
): boolean {
  const packageJsonPath = runtime.path.join(directory, "package.json");
  if (!Effect.runSync(runtime.fs.exists(packageJsonPath))) return false;
  const readExit = Effect.runSyncExit(runtime.fs.readFileString(packageJsonPath));
  if (Exit.isFailure(readExit)) return false;
  try {
    const parsed = JSON.parse(readExit.value);
    return isPlainObject(parsed) && isPlainObject(parsed["forma"]);
  } catch {
    return false;
  }
}

/** Walk upward from `dirname(filePath)` up to `root` looking for `forma.json` or `package.json#forma`. */
export function findMcpProjectRoot(
  filePath: string,
  root: string,
  confine: (candidate: string) => string = (candidate) => candidate,
  runtime: CliRuntimeService = nodeCliRuntime,
): string | undefined {
  for (let directory = runtime.path.dirname(filePath); ; directory = runtime.path.dirname(directory)) {
    if (Effect.runSync(runtime.fs.exists(runtime.path.join(directory, "forma.json")))) return directory;
    const packageJsonPath = runtime.path.join(directory, "package.json");
    if (Effect.runSync(runtime.fs.exists(packageJsonPath))) {
      confine(packageJsonPath);
      if (hasPackageJsonForma(directory, runtime)) return directory;
    }
    if (directory === root) return undefined;
    const parent = runtime.path.dirname(directory);
    if (parent === directory) return undefined;
  }
}
const string = { type: "string" };
const sourceProperties = { path: string, source: string, sourceId: string };
const sourceChoice = { oneOf: [{ required: ["path"], not: { required: ["source"] } }, { required: ["source"], not: { required: ["path"] } }] };
function input(properties: Record<string, object>, required: string[] = [], extra: Record<string, unknown> = {}): Tool["inputSchema"] {
  return { type: "object", properties, required, additionalProperties: false, ...extra };
}

export interface McpServerOptions {
  readonly commands?: ReplCommands;
  readonly extension?: (context: {
    root: string;
    packagesFor(path: string): NodePackages | undefined;
    confined(path: string): string;
  }) => {
    tools: Tool[];
    call(name: string, args: Record<string, unknown>): Promise<{ result: Record<string, unknown>; text: string }>;
    close(): Promise<void>;
  };
  readonly root?: string | undefined;
  readonly runtime?: CliRuntimeService | undefined;
}

export interface McpServerHandle {
  readonly server: Server;
  readonly close: () => Promise<void>;
}

export async function createMcpServer(
  abi = new JsonAbi(),
  options: McpServerOptions = {},
): Promise<McpServerHandle> {
  const runtime = options.runtime ?? nodeCliRuntime;
  const exists = (p: string) => Effect.runSync(runtime.fs.exists(p));
  const readText = (p: string) => runSyncOrThrow(runtime.fs.readFileString(p));
  const writeText = (p: string, content: string) => runSyncOrThrow(runtime.fs.writeFileString(p, content));
  const realpath = (p: string) => runSyncOrThrow(runtime.fs.realpath(p));
  const root = realpath(options.root ?? runtime.cwd());
  function confined(path: string): string {
    const absolute = runtime.path.resolve(root, path);
    const inside = (candidate: string) => {
      const rel = runtime.path.relative(root, candidate);
      if (rel === ".." || rel.startsWith(`..${runtime.path.sep}`) || runtime.path.isAbsolute(rel)) {
        throw new Error("Path leaves the MCP server working directory.");
      }
    };
    inside(absolute);
    const canonical = realpath(absolute);
    inside(canonical);
    return canonical;
  }
  // Bound project discovery and local package dependencies before Node helpers read them.
  function packagesFor(path: string): NodePackages | undefined {
    const directory = findMcpProjectRoot(path, root, confined, runtime);
    if (!directory) return undefined;
    const visited = new Set<string>();
    const readManifest = (dir: string): { readonly dependencies?: Readonly<Record<string, string>> } => {
      const hasFormaJson = exists(runtime.path.join(dir, "forma.json"));
      const hasPkgForma = hasPackageJsonForma(dir, runtime);
      if (hasFormaJson && hasPkgForma) {
        throw new ModuleError({
          code: "module/package-manifest",
          severity: "error",
          phase: "typecheck",
          message: `Both forma.json and package.json#forma exist in ${dir}; remove one so the project has a single manifest.`,
        });
      }
      if (hasFormaJson) return readFormaManifest(dir);
      if (hasPkgForma) {
        const parsed = JSON.parse(readText(runtime.path.join(dir, "package.json"))) as Record<string, unknown>;
        const forma = parsed["forma"] as Record<string, unknown>;
        const deps = forma["dependencies"];
        if (deps !== undefined) {
          if (!isPlainObject(deps) || Object.values(deps).some(v => typeof v !== "string" || !v)) {
            throw new ModuleError({
              code: "module/package-manifest",
              severity: "error",
              phase: "typecheck",
              message: `Invalid package.json#forma dependencies in ${dir}.`,
            });
          }
          return { dependencies: deps as Record<string, string> };
        }
        return {};
      }
      return readFormaManifest(dir);
    };
    let rootHasFormaJson = false;
    let rootHasDependencies = false;
    const visit = (dir: string, isRoot = false) => {
      dir = confined(dir);
      if (visited.has(dir)) return;
      visited.add(dir);
      const hasFormaJson = exists(runtime.path.join(dir, "forma.json"));
      if (hasFormaJson) confined(runtime.path.join(dir, "forma.json"));
      if (exists(runtime.path.join(dir, "package.json"))) confined(runtime.path.join(dir, "package.json"));
      const manifest = readManifest(dir);
      if (isRoot) {
        rootHasFormaJson = hasFormaJson;
        rootHasDependencies = Object.keys(manifest.dependencies ?? {}).length > 0;
      }
      for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
        visit(spec.startsWith("./") || spec.startsWith("../") ? runtime.path.resolve(dir, spec) : runtime.path.join(directory, "vendor", ...name.split("/")));
      }
    };
    visit(directory, true);
    if (exists(runtime.path.join(directory, "forma.lock"))) confined(runtime.path.join(directory, "forma.lock"));
    if (exists(runtime.path.join(directory, "vendor"))) confined(runtime.path.join(directory, "vendor"));
    if (!rootHasFormaJson && !rootHasDependencies && !exists(runtime.path.join(directory, "forma.lock"))) {
      return { table: { packages: [], dependencies: [] }, directories: new Map() };
    }
    return readVendoredPackages(directory);
  }
  async function checked(source: { source?: string; sourceId?: string; sessionId?: string }) {
    const response = await abi.handleJson(JSON.stringify({ op: "typecheck", ...source }));
    return { ok: response.ok, ...(response.type ? { type: response.type } : {}), diagnostics: response.diagnostics };
  }
  async function checkOrRun(name: string, args: Record<string, any>): Promise<Record<string, unknown>> {
    const execute = async (request: { source?: string; sourceId?: string; sessionId?: string }) => {
      if (name === "describe") {
        const description = await abi.host.describe({ sessionId: request.sessionId! });
        return { ok: !hasErrors(description.diagnostics), ...description };
      }
      if (name === "get_definition") {
        const res = await abi.host.getDefinition({ ...request, target: args.target });
        return { ok: !hasErrors(res.diagnostics), ...res };
      }
      if (name === "find_dependents") {
        const res = await abi.host.findDependents({
          ...request,
          target: args.target,
          ...(args.transitive !== undefined ? { transitive: args.transitive } : {}),
          ...(args.includeSelf !== undefined ? { includeSelf: args.includeSelf } : {}),
          ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
        });
        return { ok: !hasErrors(res.diagnostics), ...res };
      }
      if (name === "find_dependencies") {
        const res = await abi.host.findDependencies({
          ...request,
          target: args.target,
          ...(args.transitive !== undefined ? { transitive: args.transitive } : {}),
          ...(args.includeFormDependencies !== undefined
            ? { includeFormDependencies: args.includeFormDependencies }
            : {}),
          ...(args.includeSelf !== undefined ? { includeSelf: args.includeSelf } : {}),
          ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
        });
        return { ok: !hasErrors(res.diagnostics), ...res };
      }
      if (name === "query_by_capability") {
        const res = await abi.host.queryByCapability({ ...request, capability: args.capability });
        return { ok: !hasErrors(res.diagnostics), ...res };
      }
      if (name === "query_by_error") {
        const res = await abi.host.queryByError({ ...request, error: args.error });
        return { ok: !hasErrors(res.diagnostics), ...res };
      }
      const check = await checked(request);
      if (name === "check") return check;
      if (!check.ok) return { ...check, value: null, printed: null, type: check.type ?? null };
      const state: EvaluationState = request.sessionId
        ? await abi.host.evaluateInSession({ ...request, sessionId: request.sessionId, stepLimit: args.stepLimit })
        : { status: "completed", result: await abi.host.evaluate({ source: request.source!, sourceId: request.sourceId, stepLimit: args.stepLimit }) };
      if (state.status === "failed") return { ok: false, value: null, printed: null, type: check.type ?? null, diagnostics: [...check.diagnostics, ...state.diagnostics] };
      if (state.status === "host-call") return { ...failed("abi/invalid-request", "MCP evaluation does not grant host capabilities."), value: null, printed: null, type: check.type ?? null };
      const diagnostics = [...check.diagnostics, ...state.result.diagnostics];
      return { ok: !hasErrors(diagnostics), value: hasErrors(diagnostics) ? null : state.result.value, printed: hasErrors(diagnostics) ? null : state.result.printed ?? null, type: check.type ?? null, diagnostics };
    };
    if (args.path === undefined) return execute({ source: args.source, sourceId: args.sourceId ?? "source" });
    const path = confined(args.path);
    const packages = packagesFor(path);
    const packageResolver = nodeModuleResolver(packages);
    const graph = resolveModuleGraph({ id: path, source: readText(path) }, (specifier, importer) => {
      if (importer.startsWith("pkg:")) return packageResolver(specifier, importer);
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
      try {
        const id = confined(runtime.path.resolve(runtime.path.dirname(importer), specifier));
        return { id, source: readText(id) };
      } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code))) return undefined;
        throw error;
      }
    }, packages ? { packages: packages.table } : {});
    const result = await withFileSession(abi, graph, packages, sessionId => execute({ sessionId, sourceId: graph.entry }));
    return name === "run" ? { value: null, printed: null, type: null, ...result } : { ...result };
  }

  async function checkFileSource(path: string, source: string) {
    const packages = packagesFor(path);
    const packageResolver = nodeModuleResolver(packages);
    const graph = resolveModuleGraph({ id: path, source }, (specifier, importer) => {
      if (importer.startsWith("pkg:")) return packageResolver(specifier, importer);
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
      try {
        const id = confined(runtime.path.resolve(runtime.path.dirname(importer), specifier));
        return { id, source: id === path ? source : readText(id) };
      } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code))) return undefined;
        throw error;
      }
    }, packages ? { packages: packages.table } : {});
    return withFileSession(abi, graph, packages, sessionId => checked({ sessionId, sourceId: graph.entry }));
  }
  async function applyRepair(args: Record<string, any>): Promise<Record<string, unknown>> {
    const path = args.path === undefined ? undefined : confined(args.path);
    const source: string = path === undefined ? args.source : readText(path);
    const currentDigest = computeSourceDigest(source);
    const plan = args.plan as {
      id: string;
      title: string;
      confidence: "safe" | "likely" | "speculative";
      sourceDigest?: string;
      edits: readonly { span: { sourceId?: string; startOffset: number; endOffset: number }; newText: string }[];
      obligations?: readonly string[];
    };
    const expectedSourceId = path ?? (args.sourceId as string | undefined);
    const normalizedPlan = {
      ...plan,
      edits: plan.edits.map(edit => {
        const rawSourceId = edit.span.sourceId ?? "";
        let sourceId = rawSourceId;
        if (path !== undefined && rawSourceId !== "") {
          if (rawSourceId === path || rawSourceId === args.path) {
            sourceId = path;
          } else {
            try {
              if (confined(rawSourceId) === path) sourceId = path;
            } catch {
              // Keep mismatched sourceId so applyRepairPlan emits repair/source-mismatch.
            }
          }
        }
        return {
          ...edit,
          span: {
            ...edit.span,
            sourceId,
          },
        };
      }),
    };
    const applied = applyRepairPlan(source, normalizedPlan, expectedSourceId);
    if (!applied.ok) {
      return {
        ok: false,
        applied: false,
        written: false,
        planId: plan.id,
        source,
        sourceDigest: currentDigest,
        diagnostics: [{
          code: applied.code,
          severity: "error" as const,
          message: applied.message,
        }],
      };
    }
    const updated = applied.source;
    const updatedDigest = computeSourceDigest(updated);
    const recheck = path !== undefined
      ? await checkFileSource(path, updated)
      : await checked({ source: updated, sourceId: args.sourceId ?? "source" });
    const written = Boolean(path !== undefined && args.write === true && recheck.ok);
    if (written) writeText(path!, updated);
    return {
      ok: recheck.ok,
      applied: true,
      written,
      planId: plan.id,
      source: updated,
      sourceDigest: updatedDigest,
      ...("type" in recheck && typeof recheck.type === "string" ? { type: recheck.type } : {}),
      diagnostics: recheck.diagnostics,
    };
  }

  const scriptDocument = await abi.host.editScriptSchema() as { schema: Record<string, unknown>; definitions: Record<string, unknown> };
  const nonNegativeInt = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
  const repairPlanSchema = {
    type: "object",
    properties: {
      id: { type: "string", minLength: 1 },
      title: { type: "string" },
      confidence: { type: "string", enum: ["safe", "likely", "speculative"] },
      sourceDigest: string,
      edits: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            span: {
              type: "object",
              properties: {
                sourceId: string,
                startOffset: nonNegativeInt,
                endOffset: nonNegativeInt,
                startLine: nonNegativeInt,
                startColumn: nonNegativeInt,
                endLine: nonNegativeInt,
                endColumn: nonNegativeInt,
              },
              required: ["startOffset", "endOffset"],
              additionalProperties: false,
            },
            newText: string,
          },
          required: ["span", "newText"],
          additionalProperties: false,
        },
      },
      obligations: { type: "array", items: string },
    },
    required: ["id", "title", "confidence", "edits"],
    additionalProperties: false,
  };
  const tools: Tool[] = [
    { name: "check", description: "Typecheck source or a file module graph; preserve diagnostics, spans, help, fixes and repairs.", inputSchema: input(sourceProperties, [], sourceChoice) },
    { name: "run", description: "Checks before evaluation, no host capabilities. Skip a separate check. Batch probes in one final vector [(f 1) (f 2)].", inputSchema: input({ ...sourceProperties, stepLimit: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }, [], sourceChoice) },
    { name: "format", description: "Format source. Write only with an existing path and write: true.", inputSchema: input({ ...sourceProperties, write: { type: "boolean" } }, [], { ...sourceChoice, if: { properties: { write: { const: true } }, required: ["write"] }, then: { required: ["path"] } }) },
    { name: "apply_repair", description: "Atomically apply a diagnostic RepairPlan after verifying sourceDigest and edit bounds, then recheck. Writes to disk only with path, write: true, and a passing recheck.", inputSchema: input({ ...sourceProperties, plan: repairPlanSchema, write: { type: "boolean" } }, ["plan"], { ...sourceChoice, if: { properties: { write: { const: true } }, required: ["write"] }, then: { required: ["path"] } }) },
    { name: "explain", description: "Look up a diagnostic code in the offline catalog.", inputSchema: input({ code: string }, ["code"]) },
    { name: "describe_nodes", description: "Identify and describe every syntax node. Ids refer to this exact source; describe again after editing.", inputSchema: input({ source: string }, ["source"]) },
    { name: "edit", description: "Apply an id-addressed edit script to source, then check the new source. Does not write files.", inputSchema: input({ source: string, script: scriptDocument.schema }, ["source", "script"], { $defs: scriptDocument.definitions }) },
  ];
  tools.push(replTool as unknown as Tool);
  const repl = createNodeRepl(abi, options.commands);
  const extension = options.extension?.({ root, packagesFor, confined });
  tools.push({ name: "describe", description: "Describe the vocabulary a file module graph makes available: forms with typed slots and checked examples, exported functions with signatures and docs, and types.", inputSchema: input({ path: string }, ["path"]) });
  tools.push(
    { name: "get_definition", description: "Look up a definition by name, qualified name, or content hash in source or a file module graph; returns signature, requirements, errors, authored source, and dependencies.", inputSchema: input({ ...sourceProperties, target: { type: "string", minLength: 1 } }, ["target"], sourceChoice) },
    { name: "find_dependents", description: "Find direct or transitive dependents of a definition (by name or content hash) in source or a file module graph.", inputSchema: input({ ...sourceProperties, target: { type: "string", minLength: 1 }, transitive: { type: "boolean" }, includeSelf: { type: "boolean" }, maxDepth: nonNegativeInt }, ["target"], sourceChoice) },
    { name: "find_dependencies", description: "Find direct or transitive dependencies of a definition (by name or content hash) in source or a file module graph.", inputSchema: input({ ...sourceProperties, target: { type: "string", minLength: 1 }, transitive: { type: "boolean" }, includeFormDependencies: { type: "boolean" }, includeSelf: { type: "boolean" }, maxDepth: nonNegativeInt }, ["target"], sourceChoice) },
    { name: "query_by_capability", description: "Find all definitions requiring a given service or operation capability (e.g. \"Users\" or \"Users.find\") in source or a file module graph.", inputSchema: input({ ...sourceProperties, capability: { type: "string", minLength: 1 } }, ["capability"], sourceChoice) },
    { name: "query_by_error", description: "Find all definitions whose error set includes a given error name in source or a file module graph.", inputSchema: input({ ...sourceProperties, error: { type: "string", minLength: 1 } }, ["error"], sourceChoice) },
    { name: "list_branches", description: "List all branches and their current head snapshot hashes in the content-addressed codebase store.", inputSchema: input({}) },
    { name: "get_snapshot", description: "Inspect a snapshot by branch name (default \"main\") or snapshotHash, returning bindings, policy config, and definitions.", inputSchema: input({ branch: { type: "string", minLength: 1 }, snapshotHash: { type: "string", minLength: 1 } }) },
    { name: "diff_snapshots", description: "Compute a semantic diff (added, removed, updated, renamed definitions and interface changes) between two snapshots.", inputSchema: input({ from: { type: "string", minLength: 1 }, to: { type: "string", minLength: 1 } }, ["from", "to"]) },
    {
      name: "submit_transaction",
      description: "Submit an atomic transactional update against a baseSnapshot with optimistic CAS, disjoint auto-rebase, and enforceable branch policies.",
      inputSchema: input(
        {
          branch: { type: "string", minLength: 1 },
          baseSnapshot: { type: "string", minLength: 1 },
          operationClass: { type: "string", enum: ["impl-edit", "requirement-edit"] },
          operations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["add", "update", "rename", "remove", "move"] },
                qualifiedName: { type: "string", minLength: 1 },
                source: { type: "string" },
                from: { type: "string", minLength: 1 },
                to: { type: "string", minLength: 1 },
                displayName: { type: "string" },
                toModuleId: { type: "string", minLength: 1 },
                newName: { type: "string" },
              },
              required: ["kind"],
              additionalProperties: false,
            },
          },
          message: { type: "string" },
          author: { type: "string" },
          onInterfaceChange: { type: "string", enum: ["reject", "staging-branch", "add-only"] },
          stagingBranchName: { type: "string" },
          coexistenceSuffix: { type: "string" },
          approvedRequirementEdit: { type: "boolean" },
          waiveEvolution: { type: "boolean" },
          nextPolicy: { type: "object" },
        },
        ["branch", "baseSnapshot", "operationClass", "operations"],
      ),
    },
    ...(extension?.tools ?? []),
  );
  const validator = new AjvJsonSchemaValidator();
  const validators = new Map(tools.map(tool => [tool.name, validator.getValidator<Record<string, any>>(tool.inputSchema as JsonSchemaType)]));
  const version = await abi.host.version();
  const server = new Server({ name: "forma", version: version.engineVersion }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    let result: Record<string, unknown>;
    let text: string | undefined;
    try {
      const validate = validators.get(params.name);
      if (!validate) result = failed("abi/unsupported-op", `Unknown tool ${params.name}.`);
      else {
        const validated = validate(params.arguments ?? {});
        if (!validated.valid) result = failed("abi/invalid-request", validated.errorMessage);
        else {
          const args = validated.data;
          if (params.name === "repl") ({ result, text } = await repl.call(args as { input: string; session?: string }));
          else if (
            params.name === "check" ||
            params.name === "run" ||
            params.name === "describe" ||
            params.name === "get_definition" ||
            params.name === "find_dependents" ||
            params.name === "find_dependencies" ||
            params.name === "query_by_capability" ||
            params.name === "query_by_error"
          ) result = await checkOrRun(params.name, args);
          else if (params.name === "apply_repair") {
            result = await applyRepair(args);
          } else if (params.name === "format") {
            const path = args.path === undefined ? undefined : confined(args.path);
            const source = path === undefined ? args.source : readText(path);
            const formatted = await Effect.runPromise(Effect.result(formatLispSource(source)));
            if (formatted._tag === "Failure") result = { ok: false, diagnostics: [diagnosticFromUnknown(formatted.failure, "parse", path ?? args.sourceId ?? "source")] };
            else {
              if (args.write) writeText(path!, formatted.success);
              result = { ok: true, source: formatted.success, diagnostics: [] };
            }
          } else if (params.name === "explain") {
            const entry = diagnosticCatalog.get(args.code);
            result = entry ? { ok: true, ...entry } : failed("abi/unknown-code", `Unknown diagnostic code ${args.code}.`);
          } else if (params.name === "describe_nodes") {
            const identified = await abi.host.identifySyntax({ source: args.source });
            const described = await abi.host.describeNodes({ source: args.source, identity: identified.identity, ids: identified.identity.nodes.map(node => node.id) });
            result = { ok: !hasErrors(identified.diagnostics), ...described, diagnostics: identified.diagnostics };
          } else if (params.name === "list_branches") {
            const res = await abi.host.listBranches({});
            result = { ok: !hasErrors(res.diagnostics), ...res };
          } else if (params.name === "get_snapshot") {
            const res = await abi.host.getSnapshot({
              ...(args.branch !== undefined ? { branch: args.branch } : {}),
              ...(args.snapshotHash !== undefined ? { snapshotHash: args.snapshotHash } : {}),
            });
            result = { ok: !hasErrors(res.diagnostics), ...res };
          } else if (params.name === "diff_snapshots") {
            const res = await abi.host.diffSnapshots({ from: args.from, to: args.to });
            result = { ok: !hasErrors(res.diagnostics), ...res };
          } else if (params.name === "submit_transaction") {
            const res = await abi.host.submitTransaction(args as Parameters<typeof abi.host.submitTransaction>[0]);
            result = { ...res };
          } else if (extension?.tools.some(tool => tool.name === params.name)) {
            ({ result, text } = await extension.call(params.name, args));
          } else {
            const edited = await abi.host.applyEditScript({ source: args.source, script: args.script });
            result = edited.ok ? { ...edited, ...await checked({ source: edited.source }) } : { ...edited, diagnostics: edited.errors.map(error => ({ code: error.code, severity: "error", message: error.message })) };
          }
        }
      }
    } catch (error) {
      result = error instanceof ModuleError ? { ok: false, diagnostics: error.diagnostics } : failed("io/error", String(error));
    }
    if (params.name === "run") result = { value: null, printed: null, type: null, ...result };
    if (params.name === "run" && result.ok && typeof result.printed === "string") {
      text = result.printed.length <= 2048 ? result.printed : result.printed.slice(0, 2048) + "… (see structuredContent.printed)";
    }
    return {
      content: [{ type: "text" as const, text: text ?? `${params.name}: ${result.ok ? "ok" : "failed"}${typeof result.type === "string" ? ` (${result.type})` : ""}.` }],
      structuredContent: result,
      ...(result.ok === false ? { isError: true } : {}),
    };
  });
  const close = async () => {
    await extension?.close();
  };
  server.onclose = () => {
    void close();
  };
  return { server, close };
}

export async function mcp(abi = new JsonAbi(), options?: McpServerOptions): Promise<void> {
  const { server, close } = await createMcpServer(abi, options);
  const transport = new StdioServerTransport();
  const previousOnClose = transport.onclose;
  transport.onclose = () => {
    void close();
    previousOnClose?.();
  };
  await server.connect(transport);
}
