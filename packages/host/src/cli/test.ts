import { Cause, Effect, Exit } from "effect";
import { authorNames, diagnosticLocator } from "@forma-language/core/diagnostic";
import {
  checkEffectTestModuleGraph,
  isEffectModuleGraphSources,
  runElaboratedEffectProgram,
  type EffectRunExit,
} from "@forma-language/core/mechanics";
import { ModuleError } from "@forma-language/core/modules";
import { manifestPreludePaths } from "@forma-language/core/node";
import { preludeCheckEffect } from "../prelude-check.js";
import { TsLanguageHost } from "../ts-host.js";
import type { AstNode, Diagnostic, Span } from "../types.js";
import { displayPathWith, renderDiagnosticsWith } from "./output.js";
import {
  isMarkdownPath,
  readCliModuleGraphEffect,
  remapDiagnosticsForMarkdown,
  remapMarkdownSpan,
} from "./markdown.js";
import {
  CliRuntime,
  NodeCliLayer,
  runCliEffect,
  type CliLayerInput,
} from "./runtime.js";
import {
  groupTargetsByTestEnvironment,
  prepareBaseSession,
  type TestEnvironmentGroup,
} from "./test-env.js";

const STEP_LIMIT = 50_000;
const ignored = new Set(["node_modules", ".git", ".context", "dist", "dist-ts"]);

function discoverEffect(paths: readonly string[]): Effect.Effect<string[], Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const files = new Set<string>();
    const visited = new Set<string>();
    function visit(path: string, explicit: boolean, inTest = false): Effect.Effect<void, Error> {
      return Effect.gen(function* () {
        const canonical = yield* runtime.fs.realpath(path);
        if (yield* runtime.fs.isFile(canonical)) {
          if (
            explicit ||
            canonical.endsWith("-test.lisp") ||
            canonical.endsWith("-test.md") ||
            canonical.endsWith("-test.forma.md") ||
            (inTest &&
              (canonical.endsWith(".lisp") ||
                canonical.endsWith(".forma.md") ||
                (canonical.endsWith(".md") && runtime.path.basename(canonical).toLowerCase() !== "readme.md")))
          ) {
            files.add(canonical);
          }
          return;
        }
        if (visited.has(canonical)) return;
        visited.add(canonical);
        const entries = [...(yield* runtime.fs.readdir(canonical))].sort((a, b) => a.localeCompare(b));
        for (const name of entries) {
          if (ignored.has(name)) continue;
          const childPath = runtime.path.join(canonical, name);
          if (yield* runtime.fs.isSymbolicLink(childPath)) continue;
          yield* visit(childPath, false, inTest || runtime.path.basename(canonical) === "test");
        }
      });
    }
    for (const path of paths) {
      const resolved = runtime.path.resolve(runtime.cwd(), path);
      yield* visit(resolved, true, resolved.split(runtime.path.sep).includes("test"));
    }
    return [...files].sort();
  });
}

type TestCase =
  | {
      readonly kind: "test";
      readonly name: string;
      readonly span: Span;
      readonly head: Span;
      readonly nameSpan: Span;
    }
  | {
      readonly kind: "test-rejects";
      readonly name: string;
      readonly span: Span;
      readonly snippet: string;
      readonly expectedCode?: string;
      readonly expectedMessage?: string;
    }
  | {
      readonly kind: "test-ir";
      readonly name: string;
      readonly span: Span;
      readonly head: Span;
      readonly snippet: string;
      readonly bindingName: string;
      readonly bindingsSpan: Span;
    };

interface TestResult {
  module: string;
  name: string;
  status: "passed" | "failed";
  span: Span;
  diagnostics: readonly Diagnostic[];
}
interface FileResult {
  module: string;
  status: "passed" | "failed";
  diagnostics: readonly Diagnostic[];
}
interface PreludeCheckSummary {
  packageName?: string;
  rootDir?: string;
  ok: boolean;
  forms: number;
  examples: number;
  rejects: number;
  diagnostics: readonly Diagnostic[];
}

function cases(ast: readonly AstNode[]): TestCase[] {
  return ast.flatMap((node): TestCase[] => {
    if (node.kind !== "list" || node.items[0]?.kind !== "symbol") return [];
    const head = node.items[0];
    if (head.value === "test") {
      const name = node.items[1];
      if (name?.kind !== "string" || !node.span || !head.span || !name.span) {
        throw new Error("A top-level test needs a literal string name.");
      }
      return [{ kind: "test", name: name.value, span: node.span, head: head.span, nameSpan: name.span }];
    }
    if (head.value === "test-rejects") {
      const name = node.items[1];
      const snippet = node.items[2];
      if (name?.kind !== "string" || snippet?.kind !== "string" || !node.span) {
        throw new Error("A top-level test-rejects needs a literal string name and source string.");
      }
      let expectedCode: string | undefined;
      let expectedMessage: string | undefined;
      const rest = node.items.slice(3);
      for (let i = 0; i < rest.length; i++) {
        const item = rest[i]!;
        if (item.kind === "keyword" && (item.value === "code" || item.value === ":code")) {
          const val = rest[++i];
          if (val?.kind !== "string") throw new Error("test-rejects :code expects a literal string.");
          expectedCode = val.value;
        } else if (item.kind === "keyword" && (item.value === "message" || item.value === ":message")) {
          const val = rest[++i];
          if (val?.kind !== "string") throw new Error("test-rejects :message expects a literal string.");
          expectedMessage = val.value;
        } else if (item.kind === "string" && expectedCode === undefined) {
          expectedCode = item.value;
        } else {
          throw new Error("Invalid test-rejects option; expected :code <string>, :message <string>, or code string.");
        }
      }
      return [{
        kind: "test-rejects",
        name: name.value,
        span: node.span,
        snippet: snippet.value,
        ...(expectedCode !== undefined ? { expectedCode } : {}),
        ...(expectedMessage !== undefined ? { expectedMessage } : {}),
      }];
    }
    if (head.value === "test-ir") {
      const name = node.items[1];
      const snippet = node.items[2];
      const bindings = node.items[3];
      if (
        name?.kind !== "string" ||
        snippet?.kind !== "string" ||
        bindings?.kind !== "vector" ||
        bindings.items.length !== 1 ||
        bindings.items[0]?.kind !== "symbol" ||
        !node.span ||
        !head.span ||
        !bindings.span
      ) {
        throw new Error("A top-level test-ir needs a literal string name, source string, and single-symbol [binding] vector.");
      }
      return [{
        kind: "test-ir",
        name: name.value,
        span: node.span,
        head: head.span,
        snippet: snippet.value,
        bindingName: bindings.items[0].value,
        bindingsSpan: bindings.span,
      }];
    }
    return [];
  });
}

/** Replace only the selected macro's head/name, preserving every body offset. */
function selectedSource(source: string, test: Extract<TestCase, { kind: "test" }>): string {
  const blank = source.slice(test.head.startOffset, test.nameSpan.endOffset).replace(/[^\r\n]/g, " ");
  return source.slice(0, test.head.startOffset) + "do" + blank.slice(2) + source.slice(test.nameSpan.endOffset);
}

const KEYWORD_RE = /^[A-Za-z_][A-Za-z0-9_./?!+-]*$/;

function jsonToFormaLiteral(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "nil";
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(jsonToFormaLiteral).join(" ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(([k, v]) => {
      const key = KEYWORD_RE.test(k) ? `:${k}` : JSON.stringify(k);
      return `${key} ${jsonToFormaLiteral(v)}`;
    });
    return `{${entries.join(" ")}}`;
  }
  return "nil";
}

/** Replace `(test-ir name snippet [binding] body...)` with `(let [binding <ir>] body...)`, preserving body line numbers. */
function selectedIrSource(
  source: string,
  test: Extract<TestCase, { kind: "test-ir" }>,
  irLiteral: string,
): string {
  const replaced = source.slice(test.head.startOffset, test.bindingsSpan.endOffset);
  const newlines = replaced.replace(/[^\n]/g, "");
  return (
    source.slice(0, test.head.startOffset) +
    `let [${test.bindingName} ${irLiteral}]` +
    newlines +
    source.slice(test.bindingsSpan.endOffset)
  );
}

/** Convert an `EffectRunExit` from an Effect test into failing diagnostics (empty when passed). */
function effectExitDiagnostics(
  exit: EffectRunExit,
  fallbackSpan: Span,
  sources: ReadonlyMap<string, string>,
): readonly Diagnostic[] {
  if (exit.exit === "success") return [];
  const locate = diagnosticLocator((id) => sources.get(id));
  const parseSpan = (raw: unknown): Span | undefined => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const rec = raw as Record<string, unknown>;
    if (typeof rec["sourceId"] === "string" && typeof rec["startOffset"] === "number" && typeof rec["endOffset"] === "number") {
      return {
        sourceId: rec["sourceId"],
        startOffset: rec["startOffset"],
        endOffset: rec["endOffset"],
      };
    }
    return undefined;
  };
  if (exit.exit === "failure") {
    const diags: Diagnostic[] = [];
    for (const err of exit.errors) {
      if (err && typeof err === "object" && !Array.isArray(err)) {
        const rec = err as Record<string, unknown>;
        if (rec["_tag"] === "TestAssertion") {
          const span = parseSpan(rec["span"]);
          const details =
            rec["details"] && typeof rec["details"] === "object" && !Array.isArray(rec["details"])
              ? (rec["details"] as Readonly<Record<string, unknown>>)
              : undefined;
          diags.push(
            locate({
              code: "test/assertion",
              severity: "error",
              phase: "evaluate",
              message: authorNames(String(rec["message"] ?? "Assertion failed.")),
              span: span ?? fallbackSpan,
              ...(details ? { details } : {}),
            }),
          );
          continue;
        }
        if (rec["_tag"] === "JournalDiverged" || rec["_tag"] === "JournalExhausted") {
          const span = parseSpan(rec["span"]);
          const code = typeof rec["code"] === "string" ? rec["code"] : rec["_tag"] === "JournalExhausted" ? "journal/exhausted" : "journal/diverged";
          const details =
            rec["details"] && typeof rec["details"] === "object" && !Array.isArray(rec["details"])
              ? (rec["details"] as Readonly<Record<string, unknown>>)
              : undefined;
          diags.push(
            locate({
              code,
              severity: "error",
              phase: "evaluate",
              message: authorNames(String(rec["message"] ?? "Journal replay diverged.")),
              span: span ?? fallbackSpan,
              ...(details ? { details } : {}),
            }),
          );
          continue;
        }
        const tag = typeof rec["_tag"] === "string" ? authorNames(rec["_tag"]) : "Error";
        const payload = Object.fromEntries(Object.entries(rec).filter(([k]) => k !== "_tag"));
        diags.push({
          code: "test/unhandled-error",
          severity: "error",
          phase: "evaluate",
          message: `Unhandled Effect error ${tag}${Object.keys(payload).length > 0 ? `: ${JSON.stringify(payload)}` : ""}`,
          span: fallbackSpan,
        });
      } else {
        diags.push({
          code: "test/unhandled-error",
          severity: "error",
          phase: "evaluate",
          message: `Unhandled Effect error: ${authorNames(String(err))}`,
          span: fallbackSpan,
        });
      }
    }
    for (const defect of exit.defects) {
      diags.push({
        code: "evaluate/diagnostic",
        severity: "error",
        phase: "evaluate",
        message: authorNames(defect),
        span: fallbackSpan,
      });
    }
    if (diags.length === 0) {
      diags.push({
        code: "evaluate/diagnostic",
        severity: "error",
        phase: "evaluate",
        message: exit.interrupted ? "Effect test was interrupted." : "Effect test failed.",
        span: fallbackSpan,
      });
    }
    return diags;
  }
  if (exit.exit === "parked") {
    const stepLabel = exit.step ? ` at step :${exit.step.name}#${exit.step.occurrence}` : "";
    return [
      {
        code: "evaluate/diagnostic",
        severity: "error",
        phase: "evaluate",
        message: `Unhandled parked outcome${stepLabel}; wrap with (run-parkable ...) to inspect and resume.`,
        span: fallbackSpan,
      },
    ];
  }
  return exit.defects.map((defect) => ({
    code: exit.exit === "timeout" ? "limit/steps" : "evaluate/diagnostic",
    severity: "error" as const,
    phase: "evaluate" as const,
    message: authorNames(defect),
    span: fallbackSpan,
  }));
}

export function testFilesEffect(
  args: readonly string[],
): Effect.Effect<boolean, never, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const displayPath = displayPathWith(runtime);
    const renderDiagnostics = (diags: readonly Diagnostic[]) => renderDiagnosticsWith(runtime, diags);

    const paths: string[] = [];
    const preludePaths: string[] = [];
    let json = false;
    let filter = "";
    let packageSpec: string | undefined;
    let preludeBundlePath: string | undefined;
    let noPreludeCheck = false;

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") json = true;
      else if (arg === "--no-prelude-check") noPreludeCheck = true;
      else if (arg === "--filter") {
        const value = args[++i];
        if (value === undefined || value.startsWith("-")) return false;
        filter = value;
      } else if (arg === "--package") {
        const value = args[++i];
        if (value === undefined || value.startsWith("-")) return false;
        packageSpec = value;
      } else if (arg === "--prelude") {
        const value = args[++i];
        if (value === undefined || value.startsWith("-")) return false;
        preludePaths.push(value);
      } else if (arg === "--prelude-bundle") {
        const value = args[++i];
        if (value === undefined || value.startsWith("-")) return false;
        preludeBundlePath = value;
      } else if (arg.startsWith("-")) return false;
      else paths.push(arg);
    }

    let discoveredFiles: string[];
    let groups: TestEnvironmentGroup[];
    const discoverExit = yield* Effect.exit(
      Effect.gen(function* () {
        const found = yield* discoverEffect(paths.length ? paths : ["."]);
        const grouped = yield* Effect.try({
          try: () =>
            groupTargetsByTestEnvironment(
              {
                cwd: runtime.cwd(),
                files: found,
                explicitPaths: paths,
                explicit: {
                  ...(packageSpec !== undefined ? { packageSpec } : {}),
                  preludePaths,
                  ...(preludeBundlePath !== undefined ? { preludeBundlePath } : {}),
                },
              },
              runtime,
            ),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        });
        return { found, grouped };
      }),
    );
    if (Exit.isFailure(discoverExit)) {
      const error = Cause.squash(discoverExit.cause);
      const diagnostics: Diagnostic[] =
        error instanceof ModuleError
          ? [...error.diagnostics]
          : [{ severity: "error", code: "io/error", message: error instanceof Error ? error.message : String(error) }];
      if (json) {
        yield* runtime.stdio.writeStdout(JSON.stringify({ ok: false, files: [], results: [], diagnostics }) + "\n");
      } else {
        yield* runtime.stdio.writeStderr(renderDiagnostics(diagnostics));
      }
      runtime.setExitCode(1);
      return true;
    }
    discoveredFiles = discoverExit.value.found;
    groups = discoverExit.value.grouped;
    void discoveredFiles;

    const preludeChecks: PreludeCheckSummary[] = [];
    const checkedPreludeRoots = new Set<string>();
    const results: TestResult[] = [];
    const files: FileResult[] = [];
    const topDiagnostics: Diagnostic[] = [];

    let totalPreludeCount = 0;
    let totalHydrationCount = 0;
    let anyHydrated = false;
    let preludeEnvCount = 0;

    for (const group of groups) {
      const { environment } = group;

      if (environment.ownPreludeCheck && !noPreludeCheck) {
        const { rootDir, manifest } = environment.ownPreludeCheck;
        if (!checkedPreludeRoots.has(rootDir)) {
          checkedPreludeRoots.add(rootDir);
          const pcArgs = manifestPreludePaths(manifest.prelude).map((p) => runtime.path.resolve(rootDir, p));
          if (manifest.diagnostics !== undefined) {
            pcArgs.push("--catalog", runtime.path.resolve(rootDir, manifest.diagnostics));
          }
          const pcExit = yield* Effect.exit(preludeCheckEffect(pcArgs));
          if (Exit.isFailure(pcExit)) {
            const err = Cause.squash(pcExit.cause);
            preludeChecks.push({
              packageName: manifest.name,
              rootDir,
              ok: false,
              forms: 0,
              examples: 0,
              rejects: 0,
              diagnostics: [{ severity: "error", code: "io/error", message: err instanceof Error ? err.message : String(err) }],
            });
          } else {
            const response = pcExit.value;
            const val = (response.value ?? {}) as { forms?: number; examples?: number; rejects?: number };
            preludeChecks.push({
              packageName: manifest.name,
              rootDir,
              ok: response.ok,
              forms: val.forms ?? 0,
              examples: val.examples ?? 0,
              rejects: val.rejects ?? 0,
              diagnostics: (response.diagnostics ?? []) as readonly Diagnostic[],
            });
          }
        }
      }

      if (group.files.length === 0) continue;

      const host = new TsLanguageHost();
      const baseSessionExit = yield* Effect.exit(
        Effect.tryPromise({
          try: () => prepareBaseSession(host, environment),
          catch: (error) => error,
        }),
      );
      if (Exit.isFailure(baseSessionExit)) {
        const error = Cause.squash(baseSessionExit.cause);
        const diagnostics: Diagnostic[] =
          error instanceof ModuleError
            ? [...error.diagnostics]
            : [{ severity: "error", code: "io/error", message: error instanceof Error ? error.message : String(error) }];
        topDiagnostics.push(...diagnostics);
        for (const module of group.files) {
          files.push({ module, status: "failed", diagnostics });
        }
        continue;
      }
      const baseSession = baseSessionExit.value;
      if (baseSession.preludeCount > 0) {
        preludeEnvCount++;
        totalPreludeCount += baseSession.preludeCount;
        totalHydrationCount += baseSession.hydrationCount;
        if (baseSession.hydrated) anyHydrated = true;
      }

      try {
        for (const module of group.files) {
          const moduleExit = yield* Effect.exit(
            Effect.gen(function* () {
              const { graph, packages, markdownPrograms } = yield* readCliModuleGraphEffect(module);
              const entryProgram = markdownPrograms.get(graph.entry);
              const source = entryProgram ? entryProgram.code : yield* runtime.fs.readFileString(module);
              const entryVirtualId = entryProgram ? `${graph.entry}.__forma_test__.lisp` : graph.entry;
              const restoreVirtualSourceIds = (diags: readonly Diagnostic[]): readonly Diagnostic[] =>
                entryProgram
                  ? diags.map((d) =>
                      d.span?.sourceId === entryVirtualId
                        ? { ...d, span: { ...d.span, sourceId: graph.entry } }
                        : d,
                    )
                  : diags;

              async function session<T>(
                text: string,
                action: (h: TsLanguageHost, sessionId: string, entrySourceId: string) => Promise<T>,
              ): Promise<T> {
                const { sessionId } = await host.forkSession({ sessionId: baseSession.sessionId });
                try {
                  if (packages) await host.configureSession({ sessionId, packages: packages.table });
                  const loaded = await host.loadSourceBundle({
                    sessionId,
                    sources: graph.modules.map((m) => ({
                      kind: "source" as const,
                      sourceId: m.id === graph.entry ? entryVirtualId : m.id,
                      source: m.id === graph.entry ? text : m.source,
                    })),
                  });
                  if (loaded.diagnostics.some((d) => d.severity === "error")) {
                    const remapped = remapDiagnosticsForMarkdown(
                      restoreVirtualSourceIds(loaded.diagnostics),
                      markdownPrograms,
                    );
                    throw new ModuleError(remapped[0]!, remapped.slice(1));
                  }
                  return await action(host, sessionId, entryVirtualId);
                } finally {
                  await host.closeSession({ sessionId });
                }
              }

              yield* Effect.tryPromise({
                try: async () => {
                  const moduleSources = graph.modules.map((m) => ({
                    id: m.id === graph.entry ? entryVirtualId : m.id,
                    source: m.id === graph.entry ? source : m.source,
                  }));
                  const isEffectModule = isEffectModuleGraphSources(moduleSources);
                  if (isEffectModule) {
                    const effectChecked = checkEffectTestModuleGraph(
                      moduleSources,
                      entryVirtualId,
                      packages?.table,
                    );
                    const checkedDiagnostics = remapDiagnosticsForMarkdown(
                      restoreVirtualSourceIds(effectChecked.diagnostics),
                      markdownPrograms,
                    );
                    if (!effectChecked.ok || checkedDiagnostics.some((d) => d.severity === "error") || !effectChecked.elaboration) {
                      files.push({ module, status: "failed", diagnostics: checkedDiagnostics });
                      return;
                    }
                    const parsed = await host.parse({ sourceId: module, source });
                    const tests = cases(parsed.ast);
                    files.push({ module, status: "passed", diagnostics: checkedDiagnostics });
                    for (const test of tests.filter((t) => t.name.includes(filter))) {
                      const span =
                        entryProgram && isMarkdownPath(module)
                          ? remapMarkdownSpan(entryProgram, test.span)
                          : test.span;
                      if (test.kind === "test") {
                        const exit = await runElaboratedEffectProgram(effectChecked.elaboration, {
                          test: test.name,
                          stepLimit: STEP_LIMIT,
                          virtualClock: true,
                        });
                        const rawDiagnostics = effectExitDiagnostics(exit, test.span, effectChecked.sources);
                        const diagnostics = remapDiagnosticsForMarkdown(
                          restoreVirtualSourceIds(rawDiagnostics),
                          markdownPrograms,
                        );
                        results.push({
                          module,
                          name: test.name,
                          span,
                          status:
                            exit.exit === "success" && !diagnostics.some((d) => d.severity === "error")
                              ? "passed"
                              : "failed",
                          diagnostics,
                        });
                      }
                    }
                    return;
                  }

                  const checked = await session(source, (h, sessionId, entrySourceId) =>
                    h.typecheck({ sessionId, sourceId: entrySourceId }),
                  );
                  const checkedDiagnostics = remapDiagnosticsForMarkdown(
                    restoreVirtualSourceIds(checked.diagnostics),
                    markdownPrograms,
                  );
                  if (checkedDiagnostics.some((d) => d.severity === "error")) {
                    files.push({ module, status: "failed", diagnostics: checkedDiagnostics });
                    return;
                  }
                  const parsed = await host.parse({ sourceId: module, source });
                  const tests = cases(parsed.ast);
                  files.push({ module, status: "passed", diagnostics: checkedDiagnostics });

                  for (const test of tests.filter((t) => t.name.includes(filter))) {
                    const span =
                      entryProgram && isMarkdownPath(module)
                        ? remapMarkdownSpan(entryProgram, test.span)
                        : test.span;

                    if (test.kind === "test") {
                      const state = await session(selectedSource(source, test), (h, sessionId, entrySourceId) =>
                        h.evaluateInSession({ sessionId, sourceId: entrySourceId, stepLimit: STEP_LIMIT }),
                      );
                      const rawDiagnostics =
                        state.status === "failed"
                          ? state.diagnostics
                          : state.status === "completed"
                            ? state.result.diagnostics
                            : [];
                      const diagnostics = remapDiagnosticsForMarkdown(
                        restoreVirtualSourceIds(rawDiagnostics),
                        markdownPrograms,
                      );
                      results.push({
                        module,
                        name: test.name,
                        span,
                        status:
                          state.status === "completed" && !diagnostics.some((d) => d.severity === "error")
                            ? "passed"
                            : "failed",
                        diagnostics,
                      });
                    } else if (test.kind === "test-rejects") {
                      const { sessionId } = await host.forkSession({ sessionId: baseSession.sessionId });
                      try {
                        if (packages) await host.configureSession({ sessionId, packages: packages.table });
                        const snippetId = `${module}#test-rejects`;
                        const loaded = await host.loadSource({
                          sessionId,
                          sourceId: snippetId,
                          source: test.snippet,
                        });
                        let snippetErrors = loaded.diagnostics.filter((d) => d.severity === "error");
                        if (snippetErrors.length === 0) {
                          const tc = await host.typecheck({ sessionId, sourceId: snippetId });
                          snippetErrors = tc.diagnostics.filter((d) => d.severity === "error");
                        }
                        const failureDiagnostics: Diagnostic[] = [];
                        if (snippetErrors.length === 0) {
                          failureDiagnostics.push({
                            code: "test/expected-rejection",
                            severity: "error",
                            message: `Expected snippet to be rejected${test.expectedCode ? ` with code "${test.expectedCode}"` : ""}, but it checked cleanly.`,
                            span,
                          });
                        } else {
                          const matchingCode =
                            test.expectedCode !== undefined
                              ? snippetErrors.filter((d) => d.code === test.expectedCode)
                              : snippetErrors;
                          if (test.expectedCode !== undefined && matchingCode.length === 0) {
                            const actualCodes = [...new Set(snippetErrors.map((d) => d.code ?? "unknown"))];
                            failureDiagnostics.push({
                              code: "test/wrong-rejection-code",
                              severity: "error",
                              message: `Expected diagnostic code "${test.expectedCode}", got: ${actualCodes.join(", ")}`,
                              span,
                            });
                          } else if (
                            test.expectedMessage !== undefined &&
                            !matchingCode.some((d) => d.message.includes(test.expectedMessage!))
                          ) {
                            failureDiagnostics.push({
                              code: "test/wrong-rejection-message",
                              severity: "error",
                              message: `Expected diagnostic message containing ${JSON.stringify(test.expectedMessage)}, got: ${matchingCode.map((d) => d.message).join("; ")}`,
                              span,
                            });
                          }
                        }
                        results.push({
                          module,
                          name: test.name,
                          span,
                          status: failureDiagnostics.length === 0 ? "passed" : "failed",
                          diagnostics: failureDiagnostics,
                        });
                      } finally {
                        await host.closeSession({ sessionId });
                      }
                    } else {
                      // test-ir
                      let emittedIrLiteral: string | undefined;
                      let emitFailureDiagnostics: Diagnostic[] = [];
                      const { sessionId: emitSessionId } = await host.forkSession({
                        sessionId: baseSession.sessionId,
                      });
                      try {
                        if (packages) await host.configureSession({ sessionId: emitSessionId, packages: packages.table });
                        const snippetId = `${module}#test-ir`;
                        const loaded = await host.loadSource({
                          sessionId: emitSessionId,
                          sourceId: snippetId,
                          source: test.snippet,
                        });
                        const loadErrors = loaded.diagnostics.filter((d) => d.severity === "error");
                        if (loadErrors.length > 0) {
                          emitFailureDiagnostics = loadErrors.map((d) => ({ ...d, span }));
                        } else {
                          const emitted = await host.emit({
                            sessionId: emitSessionId,
                            sourceId: snippetId,
                            source: test.snippet,
                          });
                          const emitErrors = emitted.diagnostics.filter((d) => d.severity === "error");
                          if (!emitted.ok || emitErrors.length > 0) {
                            emitFailureDiagnostics = (
                              emitErrors.length > 0
                                ? emitErrors
                                : [{ code: "test/ir-emit-failed", severity: "error" as const, message: "IR emission failed for test-ir snippet." }]
                            ).map((d) => ({ ...d, span }));
                          } else {
                            const declarations = emitted.artifacts.flatMap((a) =>
                              a.content.declarations.map((d) => d.payload),
                            );
                            emittedIrLiteral = jsonToFormaLiteral(declarations);
                          }
                        }
                      } finally {
                        await host.closeSession({ sessionId: emitSessionId });
                      }

                      if (emitFailureDiagnostics.length > 0 || emittedIrLiteral === undefined) {
                        results.push({
                          module,
                          name: test.name,
                          span,
                          status: "failed",
                          diagnostics: emitFailureDiagnostics,
                        });
                        continue;
                      }

                      const state = await session(
                        selectedIrSource(source, test, emittedIrLiteral),
                        (h, sessionId, entrySourceId) =>
                          h.evaluateInSession({ sessionId, sourceId: entrySourceId, stepLimit: STEP_LIMIT }),
                      );
                      const rawDiagnostics =
                        state.status === "failed"
                          ? state.diagnostics
                          : state.status === "completed"
                            ? state.result.diagnostics
                            : [];
                      const diagnostics = remapDiagnosticsForMarkdown(
                        restoreVirtualSourceIds(rawDiagnostics),
                        markdownPrograms,
                      );
                      results.push({
                        module,
                        name: test.name,
                        span,
                        status:
                          state.status === "completed" && !diagnostics.some((d) => d.severity === "error")
                            ? "passed"
                            : "failed",
                        diagnostics,
                      });
                    }
                  }
                },
                catch: (error) => error,
              });
            }),
          );
          if (Exit.isFailure(moduleExit)) {
            const error = Cause.squash(moduleExit.cause);
            files.push({
              module,
              status: "failed",
              diagnostics:
                error instanceof ModuleError
                  ? error.diagnostics
                  : [{ severity: "error", code: "io/error", message: String(error) }],
            });
          }
        }
      } finally {
        yield* Effect.promise(() => host.closeSession({ sessionId: baseSession.sessionId }));
      }
    }

    const aggregatedPreludeCheck: PreludeCheckSummary | undefined =
      preludeChecks.length === 0
        ? undefined
        : preludeChecks.length === 1
          ? {
              ok: preludeChecks[0]!.ok,
              forms: preludeChecks[0]!.forms,
              examples: preludeChecks[0]!.examples,
              rejects: preludeChecks[0]!.rejects,
              diagnostics: preludeChecks[0]!.diagnostics,
            }
          : {
              ok: preludeChecks.every((p) => p.ok),
              forms: preludeChecks.reduce((s, p) => s + p.forms, 0),
              examples: preludeChecks.reduce((s, p) => s + p.examples, 0),
              rejects: preludeChecks.reduce((s, p) => s + p.rejects, 0),
              diagnostics: preludeChecks.flatMap((p) => p.diagnostics),
            };

    const ok =
      topDiagnostics.length === 0 &&
      preludeChecks.every((p) => p.ok) &&
      files.every((f) => f.status === "passed") &&
      results.every((r) => r.status === "passed");

    if (json) {
      yield* runtime.stdio.writeStdout(
        JSON.stringify({
          ok,
          files,
          results,
          ...(aggregatedPreludeCheck ? { preludeCheck: aggregatedPreludeCheck } : {}),
          ...(preludeChecks.length > 1 ? { preludeChecks } : {}),
          ...(totalPreludeCount > 0
            ? {
                prelude: {
                  count: totalPreludeCount,
                  hydrated: anyHydrated,
                  hydrationCount: totalHydrationCount,
                  ...(preludeEnvCount > 1 ? { environments: preludeEnvCount } : {}),
                },
              }
            : {}),
        }) + "\n",
      );
    } else {
      for (const pc of preludeChecks) {
        const label = preludeChecks.length > 1 && pc.packageName ? ` (${pc.packageName})` : "";
        if (pc.ok) {
          yield* runtime.stdio.writeStdout(
            `PASS prelude check${label} (${pc.forms} forms, ${pc.examples} examples, ${pc.rejects} rejects)\n`,
          );
        } else {
          yield* runtime.stdio.writeStdout(`FAIL prelude check${label}\n`);
        }
        if (pc.diagnostics.length) {
          yield* runtime.stdio.writeStderr(renderDiagnostics(pc.diagnostics));
        }
      }
      for (const file of files) {
        if (file.status === "failed") {
          yield* runtime.stdio.writeStdout(`FAIL ${displayPath(file.module)} (check)\n`);
        }
        if (file.diagnostics.length) {
          yield* runtime.stdio.writeStderr(renderDiagnostics(file.diagnostics));
        }
      }
      for (const result of results) {
        yield* runtime.stdio.writeStdout(
          `${result.status === "passed" ? "PASS" : "FAIL"} ${result.name} (${displayPath(result.module)})\n`,
        );
        if (result.diagnostics.length) {
          yield* runtime.stdio.writeStderr(renderDiagnostics(result.diagnostics));
        }
      }
      yield* runtime.stdio.writeStdout(
        `${results.filter((r) => r.status === "passed").length} passed, ${results.filter((r) => r.status === "failed").length} failed; ${files.filter((f) => f.status === "failed").length} files failed\n`,
      );
    }
    if (!ok) runtime.setExitCode(1);
    return true;
  });
}

export async function testFiles(
  args: readonly string[],
  layer: CliLayerInput = NodeCliLayer,
): Promise<boolean> {
  return runCliEffect(testFilesEffect(args), layer);
}
