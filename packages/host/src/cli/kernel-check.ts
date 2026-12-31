/**
 * Opt-in experimental `forma check --kernel` driver (RFC 0038 Stage 3 wiring).
 *
 * Dynamically imported by `cli/human.ts` only when `--kernel` is passed so the
 * default browser host bundle and non-`--kernel` CLI checks do not load the
 * kernel or elaborator.
 */
import { Effect } from "effect";
import { authorNames, diagnosticLocator } from "@forma-language/core/diagnostic";
import type { CapturedKernelUnit } from "@forma-language/core/type";
import {
  KERNEL_PROFILE,
  KERNEL_VERSION,
  checkKernelModule,
  elaborateToKernelModule,
  type KernelCheckResult,
  type KernelDiagnosticCode,
  type KernelModule,
} from "@forma-language/core/kernel";
import type { JsonAbi, JsonResponse } from "../json-abi.js";
import type { Diagnostic } from "../types.js";
import { withFileSession } from "./file.js";
import { readCliModuleGraphEffect, remapResponseForMarkdown } from "./markdown.js";
import { CliRuntime, NodeCliLayer, runCliEffect, type CliLayerInput } from "./runtime.js";

// ---------------------------------------------------------------------------
// Kernel Diagnostic Partition (Coverage Gap vs Disagreement)
// ---------------------------------------------------------------------------

export type KernelDiagnosticClassification = "coverage-gap" | "disagreement";

/**
 * Exhaustive classification of every `KernelDiagnosticCode` for `forma check --kernel`:
 * - `"coverage-gap"` (warning, exit 0): the kernel cannot yet model this construct
 *   (`kernel/unsupported-construct`).
 * - `"disagreement"` (error, exit 1): the normal checker accepted a program whose
 *   elaborated core terms the kernel rejected on a construct both claim to understand.
 */
export const KERNEL_DIAGNOSTIC_PARTITION: Readonly<
  Record<KernelDiagnosticCode, KernelDiagnosticClassification>
> = {
  "kernel/unsupported-construct": "coverage-gap",
  "kernel/type-mismatch": "disagreement",
  "kernel/undeclared-error": "disagreement",
  "kernel/undeclared-requirement": "disagreement",
  "kernel/skolem-escape": "disagreement",
  "kernel/unbound-var": "disagreement",
  "kernel/unknown-ctor": "disagreement",
  "kernel/unknown-service-op": "disagreement",
  "kernel/unknown-external": "disagreement",
  "kernel/external-signature-mismatch": "disagreement",
  "kernel/unknown-error": "disagreement",
  "kernel/empty-match": "disagreement",
  "kernel/arity-mismatch": "disagreement",
  "kernel/missing-field": "disagreement",
  "kernel/rejected-elaboration": "disagreement",
  "kernel/invalid-equation": "disagreement",
};

export function classifyKernelDiagnostic(
  code: KernelDiagnosticCode,
): KernelDiagnosticClassification {
  return KERNEL_DIAGNOSTIC_PARTITION[code];
}

// ---------------------------------------------------------------------------
// Result Projection & Human Formatting
// ---------------------------------------------------------------------------

export interface KernelCheckSummary {
  readonly status: "agreed" | "coverage-gap" | "disagreed";
  readonly experimental: true;
  readonly kernelVersion: string;
  readonly profile: string;
  readonly modulesChecked: number;
  readonly declsChecked: number;
  readonly gaps: number;
  readonly disagreements: number;
}

export interface KernelCheckReport {
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly summary: KernelCheckSummary;
  readonly results: readonly KernelCheckResult[];
}

export function reportKernelResults(
  results: readonly KernelCheckResult[],
  options: {
    readonly defaultSourceId: string;
    readonly sourceText: (sourceId: string) => string | undefined;
    readonly modulesChecked: number;
  },
): KernelCheckReport {
  const locate = diagnosticLocator(options.sourceText);
  const diagnostics: Diagnostic[] = [];
  let declsChecked = 0;
  let gaps = 0;
  let disagreements = 0;

  for (const result of results) {
    declsChecked += result.decls.size;
    for (const diag of result.diagnostics) {
      const classification = classifyKernelDiagnostic(diag.code);
      const severity = classification === "coverage-gap" ? ("warning" as const) : ("error" as const);
      if (classification === "coverage-gap") gaps++;
      else disagreements++;

      const spanSourceId = diag.span?.sourceId ?? result.moduleName ?? options.defaultSourceId;
      const details: Record<string, unknown> = {
        classification,
        ...(diag.declName ? { declName: authorNames(diag.declName) } : {}),
        ...(diag.entry ? { entry: authorNames(diag.entry) } : {}),
        ...(diag.expected ? { expected: authorNames(diag.expected) } : {}),
        ...(diag.actual ? { actual: authorNames(diag.actual) } : {}),
      };
      const help =
        classification === "coverage-gap"
          ? "Kernel coverage gap (experimental): this construct is outside the kernel core IR; check passed under the normal checker."
          : "Kernel disagreement (experimental): the normal checker accepted this program, but the fail-closed kernel rejected the elaborated term.";

      diagnostics.push(
        locate({
          code: diag.code,
          severity,
          message: authorNames(diag.message),
          phase: "typecheck",
          help,
          details,
          ...(diag.span
            ? {
                span: {
                  sourceId: spanSourceId,
                  startOffset: diag.span.start,
                  endOffset: diag.span.end,
                },
              }
            : {}),
        }),
      );
    }
  }

  const status: KernelCheckSummary["status"] =
    disagreements > 0 ? "disagreed" : gaps > 0 ? "coverage-gap" : "agreed";

  return {
    ok: disagreements === 0,
    diagnostics,
    summary: {
      status,
      experimental: true,
      kernelVersion: results[0]?.kernelVersion ?? KERNEL_VERSION,
      profile: results[0]?.profile ?? KERNEL_PROFILE,
      modulesChecked: options.modulesChecked,
      declsChecked,
      gaps,
      disagreements,
    },
    results,
  };
}

export function formatKernelSummaryLine(summary: KernelCheckSummary): string {
  switch (summary.status) {
    case "agreed":
      return `kernel: agreed (${summary.kernelVersion}, ${summary.declsChecked} decl(s) verified; experimental)\n`;
    case "coverage-gap":
      return `kernel: coverage gap (${summary.gaps} warning(s), 0 disagreements; experimental)\n`;
    case "disagreed":
      return `kernel: disagreed (${summary.disagreements} disagreement(s), ${summary.gaps} coverage gap warning(s); experimental)\n`;
  }
}

// ---------------------------------------------------------------------------
// File-Module Runner
// ---------------------------------------------------------------------------

export interface KernelFileCheckOptions {
  /**
   * Test seam: transform each elaborated `KernelModule` before passing it
   * to `checkKernelModule` (for example to inject a deliberate disagreement).
   */
  readonly transformModule?: ((mod: KernelModule) => KernelModule) | undefined;
}

export interface KernelFileCheckOutcome {
  readonly response: JsonResponse;
  readonly kernel?: KernelCheckSummary | undefined;
  readonly kernelResults?: readonly KernelCheckResult[] | undefined;
}

export function verifyCapturedKernelUnits(
  capturedUnits: readonly CapturedKernelUnit[],
  options: {
    readonly defaultSourceId: string;
    readonly sourceText: (sourceId: string) => string | undefined;
    readonly modulesChecked: number;
    readonly transformModule?: ((mod: KernelModule) => KernelModule) | undefined;
  },
): KernelCheckReport {
  const kernelResults: KernelCheckResult[] = [];
  for (const unit of capturedUnits) {
    let mod = elaborateToKernelModule(
      unit.core,
      { nodeTypes: unit.nodeTypes, ...(unit.evidence ? { evidence: unit.evidence } : {}) },
      {
        moduleName: unit.sourceId,
        defaultSourceId: unit.sourceId,
        ...(unit.exprSourceIds ? { nodeSourceIds: unit.exprSourceIds } : {}),
      },
    );
    if (unit.skippedConstructs && unit.skippedConstructs.length > 0) {
      mod = {
        ...mod,
        decls: [
          ...mod.decls,
          ...unit.skippedConstructs.map((s) => ({
            _tag: "KUnsupportedDecl" as const,
            construct: s.construct,
            ...(s.name ? { name: s.name } : {}),
            ...(s.reason ? { reason: s.reason } : {}),
            ...(s.span ? { span: s.span } : {}),
          })),
        ],
      };
    }
    if (options.transformModule) {
      mod = options.transformModule(mod);
    }
    kernelResults.push(checkKernelModule(mod));
  }
  if (kernelResults.length === 0) {
    let emptyMod: KernelModule = { name: options.defaultSourceId, decls: [] };
    if (options.transformModule) {
      emptyMod = options.transformModule(emptyMod);
    }
    kernelResults.push(checkKernelModule(emptyMod));
  }
  return reportKernelResults(kernelResults, {
    defaultSourceId: options.defaultSourceId,
    sourceText: options.sourceText,
    modulesChecked: options.modulesChecked,
  });
}

export function checkFileWithKernelEffect(
  abi: JsonAbi,
  path: string,
  options?: KernelFileCheckOptions,
): Effect.Effect<KernelFileCheckOutcome, Error, CliRuntime> {
  return Effect.gen(function* () {
    const { graph, packages, markdownPrograms, fileResolver } = yield* readCliModuleGraphEffect(path);
    const sourceById = new Map(graph.modules.map((m) => [m.id, m.source]));

    const rawOutcome = yield* Effect.tryPromise({
      try: () =>
        withFileSession(
          abi,
          graph,
          packages,
          async (sessionId): Promise<KernelFileCheckOutcome> => {
            const capturedUnits: CapturedKernelUnit[] = [];
            const checked = await abi.host.typecheck({
              sessionId,
              sourceId: graph.entry,
              onKernelInputs: (units) => {
                capturedUnits.push(...units);
              },
            });
            const normalOk = !checked.diagnostics.some((d) => d.severity === "error");
            const baseValue: Record<string, unknown> = {
              sourceId: graph.entry,
              pass: "typecheck",
              ...checked,
            };
            const normalResponse: JsonResponse = {
              ok: normalOk,
              value: baseValue,
              ...(checked.display ? { type: checked.display } : {}),
              diagnostics: checked.diagnostics,
            };

            // Only run the kernel after the normal checker succeeds.
            if (!normalOk) {
              return { response: normalResponse };
            }

            const report = verifyCapturedKernelUnits(capturedUnits, {
              defaultSourceId: graph.entry,
              sourceText: (id) => sourceById.get(id),
              modulesChecked: graph.modules.length,
              transformModule: options?.transformModule,
            });
            const combinedDiagnostics: readonly Diagnostic[] = [
              ...checked.diagnostics,
              ...report.diagnostics,
            ];
            return {
              response: {
                ok: report.ok,
                value: {
                  ...baseValue,
                  kernel: report.summary,
                },
                ...(checked.display ? { type: checked.display } : {}),
                diagnostics: combinedDiagnostics,
              },
              kernel: report.summary,
              kernelResults: report.results,
            };
          },
          fileResolver,
        ),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    });

    if ("response" in rawOutcome) {
      return {
        ...rawOutcome,
        response: remapResponseForMarkdown(rawOutcome.response, markdownPrograms),
      };
    }
    return {
      response: remapResponseForMarkdown(rawOutcome, markdownPrograms),
    };
  });
}

export async function checkFileWithKernel(
  abi: JsonAbi,
  path: string,
  options?: KernelFileCheckOptions,
  layer: CliLayerInput = NodeCliLayer,
): Promise<KernelFileCheckOutcome> {
  return runCliEffect(checkFileWithKernelEffect(abi, path, options), layer);
}
