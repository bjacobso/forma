import { Effect, Exit } from "effect";
import { checkPrelude } from "@forma-language/core/preludes";
import {
  DiagnosticCatalog,
  type Diagnostic,
  type DiagnosticCatalogEntry,
} from "@forma-language/core/diagnostic";
import type { JsonResponse } from "./json-abi.js";
import {
  CliRuntime,
  NodeCliLayer,
  runCliEffectSync,
  type CliLayerInput,
} from "./cli/runtime.js";

const ALLOWED_CATALOG_STABILITIES: ReadonlySet<string> = new Set([
  "stable",
  "unstable",
  "internal",
]);

export type ParseCatalogResult =
  | { readonly ok: true; readonly catalog: DiagnosticCatalog }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export function parseConsumerCatalogJson(
  text: string,
  sourceId = "catalog.json",
): ParseCatalogResult {
  const span = { sourceId, startOffset: 0, endOffset: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      diagnostics: [
        {
          code: "catalog/invalid-json",
          severity: "error",
          message: `Catalog '${sourceId}' is not valid JSON: ${reason}`,
          span,
        },
      ],
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "catalog/invalid-format",
          severity: "error",
          message: `Catalog '${sourceId}' must be a JSON array of diagnostic entries.`,
          span,
        },
      ],
    };
  }

  const catalog = new DiagnosticCatalog();
  const diagnostics: Diagnostic[] = [];

  for (const [index, rawEntry] of parsed.entries()) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      diagnostics.push({
        code: "catalog/invalid-format",
        severity: "error",
        message: `Catalog entry ${index} must be a JSON object.`,
        span,
        details: { index },
      });
      continue;
    }

    const record = rawEntry as Record<string, unknown>;
    let entryValid = true;

    for (const field of ["code", "summary", "explanation"] as const) {
      const val = record[field];
      if (typeof val !== "string" || !val.trim()) {
        entryValid = false;
        diagnostics.push({
          code: "catalog/missing-field",
          severity: "error",
          message: `Catalog entry ${index} is missing required non-empty string field '${field}'.`,
          span,
          details: { index, field },
        });
      }
    }

    const stability = record["stability"];
    if (typeof stability !== "string" || !stability.trim()) {
      entryValid = false;
      diagnostics.push({
        code: "catalog/missing-field",
        severity: "error",
        message: `Catalog entry ${index} is missing required string field 'stability'.`,
        span,
        details: { index, field: "stability" },
      });
    } else if (!ALLOWED_CATALOG_STABILITIES.has(stability)) {
      entryValid = false;
      diagnostics.push({
        code: "catalog/invalid-stability",
        severity: "error",
        message: `Catalog entry ${index} field 'stability' has invalid value ${JSON.stringify(stability)}; expected one of "stable", "unstable", "internal".`,
        span,
        details: { index, field: "stability", actual: stability },
      });
    }

    if (!entryValid) continue;

    const entry: DiagnosticCatalogEntry = {
      code: record["code"] as string,
      summary: record["summary"] as string,
      explanation: record["explanation"] as string,
      stability: stability as DiagnosticCatalogEntry["stability"],
    };
    try {
      catalog.register(entry);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      diagnostics.push({
        code: "catalog/invalid-format",
        severity: "error",
        message: `Catalog entry ${index} field 'code' could not be registered: ${reason}`,
        span,
        details: { index, field: "code" },
      });
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }
  return { ok: true, catalog };
}

export function preludeCheckEffect(
  args: readonly string[],
): Effect.Effect<JsonResponse, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const paths: string[] = [];
    const dependencies: string[] = [];
    let out: string | undefined;
    let catalogPath: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (["--out", "--catalog", "--dependency"].includes(arg)) {
        const value = args[++i];
        if (!value || value.startsWith("--")) {
          return yield* Effect.fail(new Error(`${arg} needs a path`));
        }
        if (arg === "--out") out = value;
        else if (arg === "--catalog") catalogPath = value;
        else dependencies.push(value);
      } else if (arg.startsWith("-")) {
        return yield* Effect.fail(new Error(`Unknown prelude check option ${arg}`));
      } else {
        paths.push(arg);
      }
    }
    if (!paths.length) {
      return yield* Effect.fail(new Error("prelude check requires at least one source"));
    }

    let catalog: DiagnosticCatalog | undefined;
    if (catalogPath) {
      const resolvedCatalogPath = runtime.path.resolve(runtime.cwd(), catalogPath);
      const readExit = yield* Effect.exit(runtime.fs.readFileString(resolvedCatalogPath));
      if (Exit.isFailure(readExit)) {
        const reason = String(readExit.cause);
        return {
          ok: false,
          diagnostics: [
            {
              code: "catalog/invalid-json",
              severity: "error",
              message: `Could not read catalog '${resolvedCatalogPath}': ${reason}`,
              span: { sourceId: resolvedCatalogPath, startOffset: 0, endOffset: 0 },
            },
          ],
        };
      }
      const parsedCatalog = parseConsumerCatalogJson(readExit.value, resolvedCatalogPath);
      if (!parsedCatalog.ok) {
        return { ok: false, diagnostics: [...parsedCatalog.diagnostics] };
      }
      catalog = parsedCatalog.catalog;
    }

    const readSource = (filePath: string) =>
      Effect.gen(function* () {
        const sourceId = runtime.path.resolve(runtime.cwd(), filePath);
        const source = yield* runtime.fs.readFileString(sourceId);
        return { sourceId, source };
      });

    const sourceEntries: { sourceId: string; source: string }[] = [];
    for (const filePath of paths) {
      sourceEntries.push(yield* readSource(filePath));
    }
    const depEntries: { sourceId: string; source: string }[] = [];
    for (const depPath of dependencies) {
      depEntries.push(yield* readSource(depPath));
    }

    const result = checkPrelude(
      sourceEntries,
      catalog
        ? { dependencies: depEntries, catalog, enforceCatalogCoverage: true }
        : { dependencies: depEntries },
    );
    const resolvedOut = out ? runtime.path.resolve(runtime.cwd(), out) : undefined;
    if (result.ok && resolvedOut) {
      yield* runtime.fs.mkdir(runtime.path.dirname(resolvedOut), { recursive: true });
      yield* runtime.fs.writeFileString(resolvedOut, result.reference);
    }
    return {
      ok: result.ok,
      value: {
        forms: result.forms,
        examples: result.examples,
        rejects: result.rejects,
        ...(resolvedOut ? { referencePath: resolvedOut } : { reference: result.reference }),
      },
      diagnostics: [...result.diagnostics],
    };
  });
}

export function preludeCheck(
  args: readonly string[],
  layer: CliLayerInput = NodeCliLayer,
): JsonResponse {
  return runCliEffectSync(preludeCheckEffect(args), layer);
}
