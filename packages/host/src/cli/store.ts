import { Effect } from "effect";
import {
  cachedTypecheck,
  defaultTypecheckToolchain,
  openNodeEvidenceCache,
  openNodeTransactionalStore,
  type EvidenceCache,
  type EvidenceCacheStats,
} from "@forma-language/core/node";
import {
  evaluateBranchPolicies,
  exportSnapshotToSources,
  importSourcesAsTransaction,
  type BranchPolicy,
  type OperationClass,
  type Snapshot,
  type SnapshotDiff,
  type TransactionResult,
} from "@forma-language/core/store-policies";
import {
  findDependencies,
  findDependents,
  getDefinition,
  queryByCapability,
  queryByError,
  type DefinitionDetails,
  type DefinitionIndexSource,
  type DefinitionRecord,
} from "@forma-language/core/store-queries";
import type { JsonResponse } from "../json-abi.js";
import { printJsonEffect } from "./output.js";
import {
  CliRuntime,
  NodeCliLayer,
  runCliEffect,
  type CliLayerInput,
  type CliRuntimeService,
} from "./runtime.js";
import {
  exportSnapshotToMarkdown,
  extractMarkdownBlocks,
  extractMarkdownProgram,
  importMarkdownAsTransaction,
  isMarkdownPath,
  moduleIdToMarkdownPath,
} from "./markdown.js";

const DEFAULT_BRANCH = "main";
const IGNORED_DIRS = new Set([".forma", ".git", "node_modules", "dist"]);
const DEFAULT_INIT_POLICY: BranchPolicy = {
  protected: true,
  requirementEdit: {
    requireExplicitClass: true,
    requireApproval: true,
  },
};

type QueryKind = "def" | "dependents" | "dependencies" | "capability" | "error";

const QUERY_KINDS: readonly QueryKind[] = [
  "def",
  "dependents",
  "dependencies",
  "capability",
  "error",
];

function isFormaSourceFile(name: string): boolean {
  return name.endsWith(".lisp") || name.endsWith(".forma") || isMarkdownPath(name);
}

function toPosixPath(path: string, pathSep: string): string {
  return path.split(pathSep).join("/");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectFilesInDirEffect(
  dir: string,
  baseDir: string,
  out: DefinitionIndexSource[],
): Effect.Effect<void, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const names = [...(yield* runtime.fs.readdir(dir))].sort(compareStrings);
    for (const name of names) {
      const fullPath = runtime.path.resolve(dir, name);
      if (yield* runtime.fs.isDirectory(fullPath)) {
        if (IGNORED_DIRS.has(name)) continue;
        yield* collectFilesInDirEffect(fullPath, baseDir, out);
      } else if ((yield* runtime.fs.isFile(fullPath)) && isFormaSourceFile(name)) {
        const id = toPosixPath(runtime.path.relative(baseDir, fullPath), runtime.path.sep);
        const raw = yield* runtime.fs.readFileString(fullPath);
        if (isMarkdownPath(name) && extractMarkdownBlocks(raw, id).length === 0) {
          continue;
        }
        out.push({ id, source: raw });
      }
    }
  });
}

function resolveFileModuleId(
  runtime: CliRuntimeService,
  filePath: string,
  rootDir: string,
  existingModuleIds?: ReadonlySet<string>,
): string {
  const absFile = runtime.path.resolve(runtime.cwd(), filePath);
  const absRoot = runtime.path.resolve(runtime.cwd(), rootDir);
  const rel = runtime.path.relative(absRoot, absFile);
  if (rel && !rel.startsWith("..") && !rel.startsWith(runtime.path.sep)) {
    const relPosix = toPosixPath(rel, runtime.path.sep);
    if (existingModuleIds && !existingModuleIds.has(relPosix) && isMarkdownPath(relPosix)) {
      for (const moduleId of existingModuleIds) {
        if (moduleIdToMarkdownPath(moduleId) === relPosix) return moduleId;
      }
    }
    return relPosix;
  }
  const normalized = toPosixPath(absFile, runtime.path.sep);
  if (existingModuleIds) {
    let bestMatch: string | undefined;
    for (const moduleId of existingModuleIds) {
      const mdPath = moduleIdToMarkdownPath(moduleId);
      if (
        normalized === moduleId ||
        normalized.endsWith(`/${moduleId}`) ||
        (isMarkdownPath(normalized) && (normalized === mdPath || normalized.endsWith(`/${mdPath}`)))
      ) {
        if (!bestMatch || moduleId.length > bestMatch.length) {
          bestMatch = moduleId;
        }
      }
    }
    if (bestMatch) return bestMatch;
  }
  return runtime.path.basename(absFile);
}

function collectSourcesFromInputsEffect(
  inputs: readonly string[],
  rootDir: string,
  existingModuleIds?: ReadonlySet<string>,
): Effect.Effect<
  { readonly sources: readonly DefinitionIndexSource[]; readonly hasDirectoryInput: boolean },
  Error,
  CliRuntime
> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const byId = new Map<string, string>();
    let hasDirectoryInput = false;

    if (inputs.length === 0) {
      hasDirectoryInput = true;
      const discovered: DefinitionIndexSource[] = [];
      yield* collectFilesInDirEffect(rootDir, rootDir, discovered);
      for (const src of discovered) byId.set(src.id, src.source);
    } else {
      for (const input of inputs) {
        const fullPath = runtime.path.resolve(runtime.cwd(), input);
        if (yield* runtime.fs.isDirectory(fullPath)) {
          hasDirectoryInput = true;
          const discovered: DefinitionIndexSource[] = [];
          yield* collectFilesInDirEffect(fullPath, fullPath, discovered);
          for (const src of discovered) byId.set(src.id, src.source);
        } else if (yield* runtime.fs.isFile(fullPath)) {
          const id = resolveFileModuleId(runtime, fullPath, rootDir, existingModuleIds);
          byId.set(id, yield* runtime.fs.readFileString(fullPath));
        }
      }
    }

    const sources = [...byId.entries()]
      .sort(([a], [b]) => compareStrings(a, b))
      .map(([id, source]) => ({ id, source }));
    return { sources, hasDirectoryInput };
  });
}

function recordTypecheckEvidenceForRecords(
  cache: EvidenceCache,
  records: Iterable<DefinitionRecord>,
  languageProfile: string,
): number {
  const toolchainDigest = defaultTypecheckToolchain({ languageProfile });
  let recorded = 0;
  for (const record of records) {
    const res = cachedTypecheck(cache, {
      defHash: record.hash,
      toolchainDigest,
      compute: () => ({
        ok: true,
        ...(record.signature !== undefined ? { signature: record.signature } : {}),
        requirements: [...record.requirements],
        errors: [...record.errors],
        diagnostics: [],
      }),
    });
    if (res.cached) recorded++;
  }
  return recorded;
}

function emitResultEffect(
  json: boolean,
  response: JsonResponse,
  formatHuman: () => string,
): Effect.Effect<void, never, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    if (json) {
      yield* printJsonEffect(response);
    } else if (response.ok) {
      const text = formatHuman();
      if (text) yield* runtime.stdio.writeStdout(text.endsWith("\n") ? text : `${text}\n`);
    } else {
      for (const diag of response.diagnostics) {
        yield* runtime.stdio.writeStderr(`error [${diag.code}]: ${diag.message}\n`);
      }
    }
    if (!response.ok) runtime.setExitCode(1);
  });
}

function errorResponse(code: string, message: string, value?: unknown): JsonResponse {
  return {
    ok: false,
    ...(value !== undefined ? { value } : {}),
    diagnostics: [{ code, severity: "error", message }],
  };
}

function openStore(rootDir: string) {
  const { cache: evidenceCache, backend: evidenceBackend } = openNodeEvidenceCache({ rootDir });
  const { store, backend: snapshotBackend } = openNodeTransactionalStore({
    rootDir,
    policyEvaluator: evaluateBranchPolicies,
    evidence: (hash) => evidenceCache.summary(hash),
  });
  return { store, snapshotBackend, evidenceCache, evidenceBackend };
}

function snapshotSummary(snapshot: Snapshot) {
  return {
    hash: snapshot.hash,
    parent: snapshot.parent,
    definitionCount: snapshot.bindings.size,
    policyHash: snapshot.policies,
    policyConfig: snapshot.policyConfig,
    languageProfile: snapshot.languageProfile,
    ...(snapshot.createdAt !== undefined ? { createdAt: snapshot.createdAt } : {}),
    ...(snapshot.message !== undefined ? { message: snapshot.message } : {}),
  };
}

function parseOptionValue(args: readonly string[], index: number): string | undefined {
  const next = args[index + 1];
  if (!next || next.startsWith("-")) return undefined;
  return next;
}

function handleInitEffect(
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    let rootDir = runtime.cwd();
    let branch = DEFAULT_BRANCH;
    let message: string | undefined;
    let json = false;
    const files: string[] = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") { json = true; continue; }
      if (arg === "--dir") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        rootDir = runtime.path.resolve(runtime.cwd(), value);
        i++;
        continue;
      }
      if (arg === "--branch") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        branch = value;
        i++;
        continue;
      }
      if (arg === "--message") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        message = value;
        i++;
        continue;
      }
      if (arg.startsWith("-")) return false;
      files.push(arg);
    }

    const { store, snapshotBackend, evidenceCache } = openStore(rootDir);
    if (store.getBranch(branch)) {
      yield* emitResultEffect(
        json,
        errorResponse("store/branch-exists", `Branch '${branch}' already exists in ${snapshotBackend.storeDir}.`),
        () => "",
      );
      return true;
    }

    const { sources: rawSources } = yield* collectSourcesFromInputsEffect(files, rootDir);
    const sources = rawSources.map((src) =>
      isMarkdownPath(src.id)
        ? { id: src.id, source: extractMarkdownProgram(src.source, src.id).code }
        : src,
    );
    const snapshot = store.createBranchFromSources(branch, sources, {
      policy: DEFAULT_INIT_POLICY,
      message: message ?? "Initial snapshot",
    });
    const index = store.getSnapshotIndex(snapshot.hash);
    if (index) {
      recordTypecheckEvidenceForRecords(evidenceCache, index.definitions.values(), snapshot.languageProfile);
    }
    const evidenceStats = evidenceCache.stats();

    const value = {
      branch,
      storeDir: snapshotBackend.storeDir,
      snapshot: snapshotSummary(snapshot),
      files: sources.map((s) => s.id),
      evidence: evidenceStats,
    };

    yield* emitResultEffect(
      json,
      { ok: true, value, diagnostics: [] },
      () =>
        [
          `Initialized store at ${snapshotBackend.storeDir}`,
          `Branch:      ${branch}`,
          `Snapshot:    ${snapshot.hash}`,
          `Definitions: ${snapshot.bindings.size} (from ${sources.length} file${sources.length === 1 ? "" : "s"})`,
          `Policy hash: ${snapshot.policies}`,
          `Evidence:    ${evidenceStats.entries} cached`,
        ].join("\n"),
    );
    return true;
  });
}

function handleStatusEffect(
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    let rootDir = runtime.cwd();
    let branch = DEFAULT_BRANCH;
    let json = false;

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") { json = true; continue; }
      if (arg === "--dir") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        rootDir = runtime.path.resolve(runtime.cwd(), value);
        i++;
        continue;
      }
      if (arg === "--branch") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        branch = value;
        i++;
        continue;
      }
      return false;
    }

    const { store, snapshotBackend, evidenceCache } = openStore(rootDir);
    const snapshot = store.getBranchSnapshot(branch);
    if (!snapshot) {
      yield* emitResultEffect(
        json,
        errorResponse("store/branch-not-found", `Branch '${branch}' not found in ${snapshotBackend.storeDir}.`),
        () => "",
      );
      return true;
    }

    const evidence: EvidenceCacheStats = evidenceCache.stats();
    const value = {
      branch,
      storeDir: snapshotBackend.storeDir,
      head: snapshot.hash,
      parent: snapshot.parent,
      definitionCount: snapshot.bindings.size,
      policyHash: snapshot.policies,
      policyConfig: snapshot.policyConfig,
      languageProfile: snapshot.languageProfile,
      evidence,
    };

    yield* emitResultEffect(
      json,
      { ok: true, value, diagnostics: [] },
      () =>
        [
          `Branch:      ${branch}`,
          `Head:        ${snapshot.hash}`,
          `Definitions: ${snapshot.bindings.size}`,
          `Policy hash: ${snapshot.policies}`,
          `Evidence:    ${evidence.entries} entries`,
        ].join("\n"),
    );
    return true;
  });
}

function handleBranchesEffect(
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    let rootDir = runtime.cwd();
    let json = false;

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") { json = true; continue; }
      if (arg === "--dir") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        rootDir = runtime.path.resolve(runtime.cwd(), value);
        i++;
        continue;
      }
      return false;
    }

    const { store, snapshotBackend } = openStore(rootDir);
    const branches = store.listBranches().map((ref) => {
      const snap = store.getSnapshot(ref.head);
      return {
        name: ref.name,
        head: ref.head,
        ...(ref.updatedAt !== undefined ? { updatedAt: ref.updatedAt } : {}),
        ...(snap !== undefined ? { definitionCount: snap.bindings.size } : {}),
      };
    });

    yield* emitResultEffect(
      json,
      { ok: true, value: { storeDir: snapshotBackend.storeDir, branches }, diagnostics: [] },
      () =>
        branches.length === 0
          ? "No branches."
          : branches.map((b) => `${b.name}  ${b.head}`).join("\n"),
    );
    return true;
  });
}

function formatRecordLine(record: DefinitionRecord): string {
  const sig = record.signature ? ` : ${record.signature}` : "";
  return `${record.qualifiedName} [${record.kind}] ${record.hash}${sig}`;
}

function formatDefinitionDetails(def: DefinitionDetails): string {
  const lines = [
    `Name:         ${def.qualifiedName}`,
    `Kind:         ${def.kind}`,
    `Hash:         ${def.hash}`,
  ];
  if (def.signature) lines.push(`Signature:    ${def.signature}`);
  if (def.requirements.length > 0) lines.push(`Requirements: ${def.requirements.join(", ")}`);
  if (def.errors.length > 0) lines.push(`Errors:       ${def.errors.join(", ")}`);
  if (def.evidence && def.evidence.kinds.length > 0) {
    lines.push(`Evidence:     ${def.evidence.kinds.join(", ")}`);
  }
  if (def.authoredSource) {
    lines.push("", def.authoredSource);
  }
  return lines.join("\n");
}

function handleQueryEffect(
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    let rootDir = runtime.cwd();
    let branch = DEFAULT_BRANCH;
    let transitive = false;
    let json = false;
    const positional: string[] = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") { json = true; continue; }
      if (arg === "--transitive") { transitive = true; continue; }
      if (arg === "--dir") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        rootDir = runtime.path.resolve(runtime.cwd(), value);
        i++;
        continue;
      }
      if (arg === "--branch") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        branch = value;
        i++;
        continue;
      }
      if (arg.startsWith("-")) return false;
      positional.push(arg);
    }

    if (positional.length !== 2) return false;
    const [kindRaw, target] = positional as [string, string];
    if (!QUERY_KINDS.includes(kindRaw as QueryKind)) return false;
    const kind = kindRaw as QueryKind;

    const { store, snapshotBackend, evidenceCache } = openStore(rootDir);
    const snapshot = store.getBranchSnapshot(branch);
    if (!snapshot) {
      yield* emitResultEffect(
        json,
        errorResponse("store/branch-not-found", `Branch '${branch}' not found in ${snapshotBackend.storeDir}.`),
        () => "",
      );
      return true;
    }

    const index = store.getSnapshotIndex(snapshot.hash);
    if (!index) {
      yield* emitResultEffect(
        json,
        errorResponse("store/snapshot-not-found", `Snapshot '${snapshot.hash}' could not be indexed.`),
        () => "",
      );
      return true;
    }

    if (kind === "def") {
      const definition = getDefinition(index, target, {
        evidence: (hash) => evidenceCache.summary(hash),
      });
      if (!definition) {
        yield* emitResultEffect(
          json,
          errorResponse("store/definition-not-found", `Definition '${target}' not found on branch '${branch}'.`),
          () => "",
        );
        return true;
      }
      yield* emitResultEffect(
        json,
        {
          ok: true,
          value: { branch, snapshotHash: snapshot.hash, kind, target, definition },
          diagnostics: [],
        },
        () => formatDefinitionDetails(definition),
      );
      return true;
    }

    const definitions: readonly DefinitionRecord[] =
      kind === "dependents"
        ? findDependents(index, target, { transitive })
        : kind === "dependencies"
          ? findDependencies(index, target, { transitive })
          : kind === "capability"
            ? queryByCapability(index, target)
            : queryByError(index, target);

    yield* emitResultEffect(
      json,
      {
        ok: true,
        value: { branch, snapshotHash: snapshot.hash, kind, target, transitive, definitions },
        diagnostics: [],
      },
      () =>
        definitions.length === 0
          ? "No matching definitions."
          : definitions.map(formatRecordLine).join("\n"),
    );
    return true;
  });
}

function formatDiff(diff: SnapshotDiff): string {
  const lines = [`From: ${diff.fromSnapshot}`, `To:   ${diff.toSnapshot}`];
  const changes: string[] = [];
  for (const a of diff.added) {
    changes.push(`+ ${a.qualifiedName} [${a.kind}] ${a.hash}`);
  }
  for (const r of diff.removed) {
    changes.push(`- ${r.qualifiedName} [${r.kind}] ${r.hash}`);
  }
  for (const u of diff.updated) {
    const tag = u.interfaceChanged ? " (interface changed)" : "";
    changes.push(`~ ${u.qualifiedName} [${u.kind}]${tag}`);
  }
  for (const rn of diff.renamed) {
    changes.push(`R ${rn.from} -> ${rn.to} ${rn.hash}`);
  }
  if (changes.length === 0) {
    lines.push("No differences.");
  } else {
    lines.push(...changes);
  }
  return lines.join("\n");
}

function handleDiffEffect(
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    let rootDir = runtime.cwd();
    let json = false;
    const positional: string[] = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") { json = true; continue; }
      if (arg === "--dir") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        rootDir = runtime.path.resolve(runtime.cwd(), value);
        i++;
        continue;
      }
      if (arg.startsWith("-")) return false;
      positional.push(arg);
    }

    if (positional.length !== 2) return false;
    const [fromRef, toRef] = positional as [string, string];

    const { store } = openStore(rootDir);
    const resolveRef = (ref: string): string | undefined => {
      if (store.getSnapshot(ref)) return ref;
      return store.getBranch(ref)?.head;
    };

    const fromHash = resolveRef(fromRef);
    if (!fromHash) {
      yield* emitResultEffect(
        json,
        errorResponse("store/snapshot-not-found", `Unknown snapshot or branch '${fromRef}'.`),
        () => "",
      );
      return true;
    }
    const toHash = resolveRef(toRef);
    if (!toHash) {
      yield* emitResultEffect(
        json,
        errorResponse("store/snapshot-not-found", `Unknown snapshot or branch '${toRef}'.`),
        () => "",
      );
      return true;
    }

    const diff = store.diffSnapshots(fromHash, toHash);
    if (!diff) {
      yield* emitResultEffect(
        json,
        errorResponse("store/snapshot-not-found", `Could not diff '${fromHash}' and '${toHash}'.`),
        () => "",
      );
      return true;
    }

    yield* emitResultEffect(
      json,
      { ok: true, value: { from: fromHash, to: toHash, diff }, diagnostics: [] },
      () => formatDiff(diff),
    );
    return true;
  });
}

function handleExportEffect(
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    let rootDir = runtime.cwd();
    let branch = DEFAULT_BRANCH;
    let outDir: string | undefined;
    let format: "lisp" | "md" = "lisp";
    let json = false;

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") { json = true; continue; }
      if (arg === "--dir") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        rootDir = runtime.path.resolve(runtime.cwd(), value);
        i++;
        continue;
      }
      if (arg === "--branch") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        branch = value;
        i++;
        continue;
      }
      if (arg === "--out") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        outDir = runtime.path.resolve(runtime.cwd(), value);
        i++;
        continue;
      }
      if (arg === "--format") {
        const value = parseOptionValue(args, i);
        if (value !== "lisp" && value !== "md") return false;
        format = value;
        i++;
        continue;
      }
      return false;
    }

    if (!outDir) return false;

    const { store, snapshotBackend } = openStore(rootDir);
    const snapshot = store.getBranchSnapshot(branch);
    if (!snapshot) {
      yield* emitResultEffect(
        json,
        errorResponse("store/branch-not-found", `Branch '${branch}' not found in ${snapshotBackend.storeDir}.`),
        () => "",
      );
      return true;
    }

    const index = store.getSnapshotIndex(snapshot.hash);
    if (!index) {
      yield* emitResultEffect(
        json,
        errorResponse("store/snapshot-not-found", `Snapshot '${snapshot.hash}' could not be indexed.`),
        () => "",
      );
      return true;
    }

    yield* runtime.fs.mkdir(outDir, { recursive: true });
    const absOut = runtime.path.resolve(runtime.cwd(), outDir);
    const written: string[] = [];

    if (format === "md") {
      const existingMarkdown = new Map<string, string>();
      const moduleIds = new Set<string>();
      for (const record of index.definitions.values()) {
        moduleIds.add(record.moduleId);
      }
      for (const moduleId of moduleIds) {
        const relMdPath = moduleIdToMarkdownPath(moduleId);
        const existingPath = runtime.path.resolve(absOut, relMdPath);
        if (
          (existingPath === absOut || existingPath.startsWith(absOut + runtime.path.sep)) &&
          (yield* runtime.fs.exists(existingPath)) &&
          (yield* runtime.fs.isFile(existingPath))
        ) {
          existingMarkdown.set(moduleId, yield* runtime.fs.readFileString(existingPath));
        }
      }

      const projectedMd = exportSnapshotToMarkdown(snapshot, index, {
        branch,
        ...(existingMarkdown.size > 0 ? { originalMarkdown: existingMarkdown } : {}),
      });

      for (const mod of projectedMd) {
        const targetPath = runtime.path.resolve(absOut, mod.path);
        if (targetPath !== absOut && !targetPath.startsWith(absOut + runtime.path.sep)) {
          yield* emitResultEffect(
            json,
            errorResponse("store/invalid-export-path", `Module path '${mod.path}' escapes output directory '${outDir}'.`),
            () => "",
          );
          return true;
        }
        yield* runtime.fs.mkdir(runtime.path.dirname(targetPath), { recursive: true });
        yield* runtime.fs.writeFileString(targetPath, mod.markdown);
        written.push(mod.path);
      }
    } else {
      const projected = exportSnapshotToSources(snapshot, index);
      for (const mod of projected) {
        const targetPath = runtime.path.resolve(absOut, mod.id);
        if (targetPath !== absOut && !targetPath.startsWith(absOut + runtime.path.sep)) {
          yield* emitResultEffect(
            json,
            errorResponse("store/invalid-export-path", `Module path '${mod.id}' escapes output directory '${outDir}'.`),
            () => "",
          );
          return true;
        }
        yield* runtime.fs.mkdir(runtime.path.dirname(targetPath), { recursive: true });
        yield* runtime.fs.writeFileString(targetPath, mod.source);
        written.push(mod.id);
      }
    }

    yield* emitResultEffect(
      json,
      {
        ok: true,
        value: { branch, snapshotHash: snapshot.hash, outDir: absOut, format, files: written },
        diagnostics: [],
      },
      () =>
        [
          `Exported ${written.length} file${written.length === 1 ? "" : "s"} from ${branch} (${snapshot.hash}) to ${absOut}`,
          ...written.map((f) => `  ${f}`),
        ].join("\n"),
    );
    return true;
  });
}

function handleImportEffect(
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    let rootDir = runtime.cwd();
    let branch = DEFAULT_BRANCH;
    let operationClass: OperationClass | undefined;
    let approveRequirementEdit = false;
    let message: string | undefined;
    let json = false;
    const inputs: string[] = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") { json = true; continue; }
      if (arg === "--approve-requirement-edit") { approveRequirementEdit = true; continue; }
      if (arg === "--dir") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        rootDir = runtime.path.resolve(runtime.cwd(), value);
        i++;
        continue;
      }
      if (arg === "--branch") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        branch = value;
        i++;
        continue;
      }
      if (arg === "--class") {
        const value = parseOptionValue(args, i);
        if (value !== "impl-edit" && value !== "requirement-edit") return false;
        operationClass = value;
        i++;
        continue;
      }
      if (arg === "--message") {
        const value = parseOptionValue(args, i);
        if (!value) return false;
        message = value;
        i++;
        continue;
      }
      if (arg.startsWith("-")) return false;
      inputs.push(arg);
    }

    if (inputs.length === 0) return false;

    for (const input of inputs) {
      if (!(yield* runtime.fs.exists(runtime.path.resolve(runtime.cwd(), input)))) {
        yield* emitResultEffect(
          json,
          errorResponse("io/error", `Path does not exist: ${input}`),
          () => "",
        );
        return true;
      }
    }

    const { store, snapshotBackend, evidenceCache } = openStore(rootDir);
    const snapshot = store.getBranchSnapshot(branch);
    if (!snapshot) {
      yield* emitResultEffect(
        json,
        errorResponse("store/branch-not-found", `Branch '${branch}' not found in ${snapshotBackend.storeDir}.`),
        () => "",
      );
      return true;
    }

    const index = store.getSnapshotIndex(snapshot.hash);
    if (!index) {
      yield* emitResultEffect(
        json,
        errorResponse("store/snapshot-not-found", `Snapshot '${snapshot.hash}' could not be indexed.`),
        () => "",
      );
      return true;
    }

    const existingModuleIds = new Set<string>();
    for (const record of index.definitions.values()) {
      existingModuleIds.add(record.moduleId);
    }

    const { sources: importedSources, hasDirectoryInput } = yield* collectSourcesFromInputsEffect(
      inputs,
      rootDir,
      existingModuleIds,
    );

    const importOptions = {
      branch,
      ...(operationClass !== undefined ? { operationClass } : {}),
      ...(approveRequirementEdit ? { approvedRequirementEdit: true } : {}),
      ...(message !== undefined ? { message } : {}),
    };

    let allInputsAreMarkdownFiles = true;
    for (const input of inputs) {
      const full = runtime.path.resolve(runtime.cwd(), input);
      if (!(yield* runtime.fs.isFile(full)) || !isMarkdownPath(full)) {
        allInputsAreMarkdownFiles = false;
        break;
      }
    }
    const allInputsMarkdown =
      importedSources.length > 0 &&
      (importedSources.every((s) => isMarkdownPath(s.id)) || allInputsAreMarkdownFiles);

    const untouched =
      !hasDirectoryInput && existingModuleIds.size > 0
        ? exportSnapshotToSources(snapshot, index).filter((mod) => {
            const importedIds = new Set(importedSources.map((s) => s.id));
            return !importedIds.has(mod.id) && !importedIds.has(moduleIdToMarkdownPath(mod.id));
          })
        : [];

    let proposal;
    if (allInputsMarkdown && untouched.length === 0) {
      proposal = importMarkdownAsTransaction(
        snapshot,
        index,
        importedSources.map((s) => ({ id: s.id, markdown: s.source })),
        importOptions,
      );
    } else {
      const existingByMdPath = new Map<string, string>();
      for (const moduleId of existingModuleIds) {
        existingByMdPath.set(moduleIdToMarkdownPath(moduleId), moduleId);
      }
      const normalizedImported = importedSources.map((s) => {
        const resolvedId = existingModuleIds.has(s.id)
          ? s.id
          : (existingByMdPath.get(s.id) ?? s.id);
        const isMd =
          isMarkdownPath(s.id) ||
          allInputsMarkdown ||
          extractMarkdownBlocks(s.source, s.id).length > 0;
        return {
          id: resolvedId,
          source: isMd ? extractMarkdownProgram(s.source, s.id).code : s.source,
        };
      });
      const editedSources = [...untouched, ...normalizedImported].sort((a, b) =>
        compareStrings(a.id, b.id),
      );
      proposal = importSourcesAsTransaction(snapshot, index, editedSources, importOptions);
    }

    if (proposal.operations.length === 0) {
      yield* emitResultEffect(
        json,
        {
          ok: true,
          value: {
            branch,
            changed: false,
            operationClass: proposal.operationClass,
            snapshot: snapshotSummary(snapshot),
            operations: [],
          },
          diagnostics: [],
        },
        () => `No semantic changes on branch '${branch}' (${snapshot.hash}).`,
      );
      return true;
    }

    const result: TransactionResult = store.submitTransaction(proposal);
    if (!result.ok) {
      const diagnostics = [
        { code: `store/${result.reason}`, severity: "error" as const, message: result.message },
        ...(result.policyViolations ?? []).map((v) => ({
          code: `store/policy/${v.rule}`,
          severity: "error" as const,
          message: v.message,
        })),
        ...(result.diagnostics ?? []).map((d) => ({
          code: d.code ?? "store/diagnostic",
          severity: "error" as const,
          message: d.message,
        })),
      ];
      yield* emitResultEffect(
        json,
        {
          ok: false,
          value: {
            ok: false,
            reason: result.reason,
            message: result.message,
            ...(result.policyViolations ? { policyViolations: result.policyViolations } : {}),
            ...(result.conflict ? { conflict: result.conflict } : {}),
            ...(result.impacts ? { impacts: result.impacts } : {}),
            ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
          },
          diagnostics,
        },
        () => "",
      );
      return true;
    }

    const nextIndex = store.getSnapshotIndex(result.snapshot.hash);
    if (nextIndex) {
      const touchedHashes = new Set<string>([
        ...result.diff.added.map((a) => a.hash),
        ...result.diff.updated.map((u) => u.newHash),
      ]);
      const touchedRecords: DefinitionRecord[] = [];
      for (const hash of touchedHashes) {
        const rec = nextIndex.definitions.get(hash);
        if (rec) touchedRecords.push(rec);
      }
      recordTypecheckEvidenceForRecords(
        evidenceCache,
        touchedRecords,
        result.snapshot.languageProfile,
      );
    }

    const evidenceStats = evidenceCache.stats();
    const value = {
      branch: result.branch,
      changed: true,
      operationClass: proposal.operationClass,
      previousHead: result.previousHead,
      snapshot: snapshotSummary(result.snapshot),
      diff: result.diff,
      metrics: result.metrics,
      evidence: evidenceStats,
    };

    yield* emitResultEffect(
      json,
      { ok: true, value, diagnostics: [] },
      () =>
        [
          `Committed to branch '${result.branch}' (${proposal.operationClass})`,
          `Previous:    ${result.previousHead}`,
          `Snapshot:    ${result.snapshot.hash}`,
          `Changes:     +${result.diff.added.length} ~${result.diff.updated.length} -${result.diff.removed.length} R${result.diff.renamed.length}`,
        ].join("\n"),
    );
    return true;
  });
}

export function storeCommandEffect(
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  const [subcommand, ...rest] = args;
  if (!subcommand) return Effect.succeed(false);
  switch (subcommand) {
    case "init":
      return handleInitEffect(rest);
    case "status":
      return handleStatusEffect(rest);
    case "branches":
      return handleBranchesEffect(rest);
    case "query":
      return handleQueryEffect(rest);
    case "diff":
      return handleDiffEffect(rest);
    case "export":
      return handleExportEffect(rest);
    case "import":
      return handleImportEffect(rest);
    default:
      return Effect.succeed(false);
  }
}

export async function storeCommand(
  args: readonly string[],
  layer: CliLayerInput = NodeCliLayer,
): Promise<boolean> {
  return runCliEffect(storeCommandEffect(args), layer);
}
