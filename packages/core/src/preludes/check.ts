import { defaultBuiltins } from "../builtins/index.js";
import { bootstrapFromSources, type BootstrapOptions, type BootstrappedPrelude } from "../descriptor/bootstrap.js";
import { checkDescriptors } from "../descriptor/check-descriptors.js";
import { elaborateProgram, ElaborationFailure, type ProgramSource } from "../descriptor/elaborate.js";
import type { FormReject } from "../descriptor/FormDescriptor.js";
import { extractFormRejects } from "../descriptor/parse-descriptor.js";
import { diagnosticCatalog, type DiagnosticCatalog } from "../diagnostic/catalog.js";
import {
  diagnosticFromUnknown,
  type Diagnostic,
  type DiagnosticTextEdit,
  type RepairPlan,
} from "../diagnostic/diagnostic.js";
import { parse, toSExprMany } from "../reader/index.js";
import { headSym, type SExpr } from "../reader/types.js";
import { Env } from "../Env.js";
import { validatePreludeMetacheck } from "../engine/session-validation.js";

export interface CheckPreludeOptions extends BootstrapOptions {
  /** Dependencies are bootstrapped but their documentation is not checked. */
  readonly dependencies?: readonly ProgramSource[];
  readonly catalog?: DiagnosticCatalog;
  /** Enforce full consumer catalog coverage (missing codes and unused consumer entries). */
  readonly enforceCatalogCoverage?: boolean;
}

export interface CheckPreludeResult {
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly forms: number;
  readonly examples: number;
  readonly rejects: number;
  /** Deterministic reference Markdown for the consumer's forms. */
  readonly reference: string;
}

const SHADOWABLE_BUILTINS: ReadonlySet<string> = new Set([
  ...Object.keys(defaultBuiltins).filter((name) => !name.startsWith("__")),
  "type",
]);

const ALLOWED_DIAG_ERROR_KEYS: ReadonlySet<string> = new Set([
  ":code",
  ":message",
  ":slot",
  ":index",
  ":form",
  ":at",
  ":fix",
  ":repair",
  ":repairs",
  ":help",
  ":details",
  ":severity",
]);

const VALID_REPAIR_CONFIDENCE: ReadonlySet<string> = new Set([
  "safe",
  "likely",
  "speculative",
]);

function formPatternSlots(signature: SExpr | undefined): readonly Extract<SExpr, { _tag: "Sym" }>[] {
  if (signature?._tag !== "List") return [];
  const slots: Extract<SExpr, { _tag: "Sym" }>[] = [];
  for (const item of signature.items.slice(1)) {
    if (item._tag === "Sym" && item.name !== "...") {
      slots.push(item);
    } else if (item._tag === "Map") {
      for (const [k, v] of item.pairs) {
        if (k._tag === "Sym" && k.name === ":keys" && v._tag === "Vector") {
          for (const key of v.items) {
            if (key._tag === "Sym" && key.name !== "...") slots.push(key);
          }
        }
      }
    }
  }
  return slots;
}

function extractLiteralCode(expr: SExpr): string | undefined {
  if (expr._tag === "Str") {
    const trimmed = expr.value.trim().replace(/^:/, "");
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (expr._tag === "Sym" && expr.name.startsWith(":") && expr.name.length > 1) {
    return expr.name.slice(1);
  }
  return undefined;
}

function spanFromSExpr(sourceId: string, expr: SExpr): Diagnostic["span"] {
  return {
    sourceId,
    startOffset: expr.loc.start,
    endOffset: expr.loc.end,
    startLine: expr.loc.line,
    startColumn: expr.loc.col,
  };
}

/** Apply text edits to source text sorted descending by startOffset. */
export function applyRepairEdits(source: string, edits: readonly DiagnosticTextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.span.startOffset - a.span.startOffset);
  let out = source;
  for (const edit of sorted) {
    out = out.slice(0, edit.span.startOffset) + edit.newText + out.slice(edit.span.endOffset);
  }
  return out;
}

export interface VerifyRejectRepairInput {
  readonly formName: string;
  readonly index: number;
  readonly reject: FormReject;
  readonly matchingDiagnostics: readonly Diagnostic[];
  readonly prelude: BootstrappedPrelude;
  readonly sourceId: string;
  readonly span: Diagnostic["span"];
}

export interface VerifyRejectRepairResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly exercisedTitles: readonly string[];
}

/** Verify a `:rejects` entry's `:repair` and optional `:becomes` expectations. */
export function verifyRejectRepair(input: VerifyRejectRepairInput): VerifyRejectRepairResult {
  const { formName, index, reject, matchingDiagnostics, prelude, sourceId, span } = input;
  if (reject.repair === undefined) {
    return { diagnostics: [], exercisedTitles: [] };
  }
  const diagnostics: Diagnostic[] = [];
  let matchedRepair: RepairPlan | undefined;
  const availableTitles: string[] = [];
  for (const diag of matchingDiagnostics) {
    for (const repair of diag.repairs ?? []) {
      availableTitles.push(repair.title);
      if (!matchedRepair && (repair.title === reject.repair || repair.id === reject.repair)) {
        matchedRepair = repair;
      }
    }
  }
  if (!matchedRepair) {
    const available = availableTitles.length > 0
      ? ` Available repairs: ${availableTitles.map((t) => JSON.stringify(t)).join(", ")}.`
      : " Diagnostic emitted no repairs.";
    diagnostics.push({
      code: "prelude/reject-missing-repair",
      severity: "error",
      message: `Form ${formName} :rejects entry ${index + 1} expected repair '${reject.repair}' on diagnostic ${reject.expectedCode}.${available}`,
      span,
    });
    return { diagnostics, exercisedTitles: [] };
  }

  const exercisedTitles = [matchedRepair.title];
  if (reject.repair !== matchedRepair.title) {
    exercisedTitles.push(reject.repair);
  }

  const repairedSource = applyRepairEdits(reject.source, matchedRepair.edits);
  if (reject.becomes !== undefined && repairedSource !== reject.becomes) {
    diagnostics.push({
      code: "prelude/reject-repair-mismatch",
      severity: "error",
      message: `Form ${formName} :rejects entry ${index + 1} repair '${reject.repair}' produced ${JSON.stringify(repairedSource)}; expected ${JSON.stringify(reject.becomes)}.`,
      span,
    });
  }

  const rechecked = elaborateProgram(repairedSource, {
    prelude,
    sourceId: `${sourceId}#${formName}-reject-${index + 1}-repaired`,
  });
  if (rechecked.diagnostics.some((d) => d.severity === "error" && d.code === reject.expectedCode)) {
    diagnostics.push({
      code: "prelude/reject-repair-ineffective",
      severity: "error",
      message: `Form ${formName} :rejects entry ${index + 1} repair '${reject.repair}' did not eliminate expected error ${reject.expectedCode}.`,
      span,
    });
  }

  return { diagnostics, exercisedTitles };
}

/** Check a consumer prelude without repository scripts or filesystem access.
 * Literal :code fields and diagnostics actually emitted by examples must be
 * registered. Dynamically constructed codes need consumer tests as well.
 */
export function checkPrelude(sources: readonly ProgramSource[], options: CheckPreludeOptions = {}): CheckPreludeResult {
  const inputs = [...options.dependencies ?? [], ...sources];
  const diagnostics: Diagnostic[] = [...checkDescriptors(inputs)];
  const catalog = options.catalog ?? diagnosticCatalog;
  const enforceCoverage = options.enforceCatalogCoverage ?? options.catalog !== undefined;
  let forms = 0, examples = 0, rejects = 0;
  const reference = ["# Prelude reference", ""];
  const result = (): CheckPreludeResult => ({ok:!diagnostics.some(d => d.severity === "error"),diagnostics,forms,examples,rejects,reference:reference.join("\n")});
  if (diagnostics.some(d => d.severity === "error")) return result();
  try {
    const prelude = bootstrapFromSources(inputs, options);
    diagnostics.push(...validatePreludeMetacheck(Env.empty(),inputs,prelude));
    if (diagnostics.some(d => d.severity === "error")) return result();

    const preludeOwnedCodes = new Map<string, { sourceId: string; expr: SExpr }>();
    const referencedCodes = new Set<string>();
    const reportedCoverageCodes = new Set<string>();

    const recordOwnedCode = (code: string, sourceId: string, expr: SExpr) => {
      referencedCodes.add(code);
      if (!preludeOwnedCodes.has(code)) {
        preludeOwnedCodes.set(code, { sourceId, expr });
      }
    };

    for (const {sourceId, source} of sources) {
      const expressions = toSExprMany(parse(source).redTree, sourceId);
      const report = (expr: SExpr, code: string, message: string, severity: "error" | "warning" = "error") =>
        diagnostics.push({ code, severity, message, span: spanFromSExpr(sourceId, expr) });

      const inspectRepairExpr = (
        expr: SExpr,
        ownerName: string,
        declaredRepairTitles?: Map<string, SExpr>,
      ): void => {
        if (expr._tag === "Map") {
          for (const [k, v] of expr.pairs) {
            if (k._tag === "Sym") {
              if (k.name === ":confidence") {
                const conf = v._tag === "Str"
                  ? v.value
                  : v._tag === "Sym" && v.name.startsWith(":")
                    ? v.name.slice(1)
                    : undefined;
                if (conf !== undefined && !VALID_REPAIR_CONFIDENCE.has(conf)) {
                  report(
                    v,
                    "prelude/invalid-repair",
                    `Form ${ownerName}: invalid repair :confidence '${conf}'; expected one of safe, likely, speculative.`,
                  );
                }
              } else if (k.name === ":new-text" && v._tag === "Str") {
                const parsed = parse(v.value);
                if (parsed.errors.length > 0) {
                  report(
                    v,
                    "prelude/invalid-repair",
                    `Form ${ownerName}: repair :new-text is not valid Forma syntax (${parsed.errors[0]!.message}).`,
                  );
                }
              } else if (k.name === ":title" && v._tag === "Str" && v.value.trim() && declaredRepairTitles) {
                if (!declaredRepairTitles.has(v.value)) {
                  declaredRepairTitles.set(v.value, v);
                }
              }
            }
            inspectRepairExpr(v, ownerName, declaredRepairTitles);
          }
        } else if ("items" in expr) {
          for (const item of expr.items) {
            inspectRepairExpr(item, ownerName, declaredRepairTitles);
          }
        }
      };

      const inspectExpr = (
        expr: SExpr,
        ownerName: string,
        declaredRepairTitles?: Map<string, SExpr>,
      ): void => {
        if (expr._tag === "List" && headSym(expr) === "diag/error") {
          const args = expr.items.slice(1);
          if (args.length % 2 !== 0) {
            report(
              expr,
              "prelude/invalid-diag-key",
              `Form ${ownerName}: diag/error requires an even number of keyword/value arguments (got ${args.length}).`,
            );
          }
          for (let i = 0; i + 1 < args.length; i += 2) {
            const keyExpr = args[i]!;
            const valExpr = args[i + 1]!;
            if (keyExpr._tag !== "Sym" || !keyExpr.name.startsWith(":")) {
              const label = keyExpr._tag === "Sym" ? keyExpr.name : keyExpr._tag;
              report(
                keyExpr,
                "prelude/invalid-diag-key",
                `Form ${ownerName}: diag/error key '${label}' must be a keyword.`,
              );
            } else if (!ALLOWED_DIAG_ERROR_KEYS.has(keyExpr.name)) {
              report(
                keyExpr,
                "prelude/invalid-diag-key",
                `Form ${ownerName}: unknown diag/error key '${keyExpr.name}'. Allowed keys: ${[...ALLOWED_DIAG_ERROR_KEYS].join(", ")}.`,
              );
            } else {
              if (keyExpr.name === ":code") {
                const code = extractLiteralCode(valExpr);
                if (code) recordOwnedCode(code, sourceId, valExpr);
              } else if (keyExpr.name === ":repair" || keyExpr.name === ":repairs") {
                inspectRepairExpr(valExpr, ownerName, declaredRepairTitles);
              }
            }
            inspectExpr(valExpr, ownerName, declaredRepairTitles);
          }
          if (args.length % 2 !== 0) {
            inspectExpr(args[args.length - 1]!, ownerName, declaredRepairTitles);
          }
          return;
        }
        if (expr._tag === "Map") {
          for (const [key, value] of expr.pairs) {
            if (key._tag === "Sym") {
              if (key.name === ":code") {
                const code = extractLiteralCode(value);
                if (code) recordOwnedCode(code, sourceId, value);
              } else if (key.name === ":repair" || key.name === ":repairs") {
                inspectRepairExpr(value, ownerName, declaredRepairTitles);
              }
            }
            inspectExpr(key, ownerName, declaredRepairTitles);
            inspectExpr(value, ownerName, declaredRepairTitles);
          }
          return;
        }
        if ("items" in expr) {
          for (const item of expr.items) {
            inspectExpr(item, ownerName, declaredRepairTitles);
          }
        }
      };

      for (const expr of expressions) {
        const isForm = expr._tag === "List" && ["form", "__form-descriptor"].includes(headSym(expr) ?? "");
        const signature = isForm ? expr.items[1] : undefined;
        const nameExpr = signature?._tag === "List" ? signature.items[0] : signature;
        const descriptor = nameExpr?._tag === "Sym" ? prelude.descriptions.get(nameExpr.name) : undefined;
        const ownerName = descriptor?.name
          ?? (expr._tag === "List" && headSym(expr) === "define" && expr.items[1]?._tag === "Sym"
            ? expr.items[1].name
            : sourceId);

        const declaredRepairTitles = descriptor ? new Map<string, SExpr>() : undefined;
        inspectExpr(expr, ownerName, declaredRepairTitles);
        if (!descriptor) continue;

        forms++;
        if (!descriptor.doc?.trim()) report(expr,"prelude/docstring",`Form ${descriptor.name} needs a nonempty docstring.`);
        if (!descriptor.examples?.length) report(expr,"prelude/examples",`Form ${descriptor.name} needs at least one :examples entry.`);
        for (const slot of formPatternSlots(signature)) {
          if (SHADOWABLE_BUILTINS.has(slot.name)) {
            diagnostics.push({
              code: "prelude/shadowed-builtin",
              severity: "warning",
              message: `Form ${descriptor.name} slot '${slot.name}' shadows core builtin '${slot.name}'; an omitted optional slot will bind nil and shadow '${slot.name}' inside :check and projection hooks.`,
              span: {
                sourceId,
                startOffset: slot.loc.start,
                endOffset: slot.loc.end,
                startLine: slot.loc.line,
                startColumn: slot.loc.col,
              },
            });
          }
        }
        reference.push(`## ${descriptor.name}`, "", descriptor.doc ?? "", "");
        for (const [index,example] of (descriptor.examples ?? []).entries()) {
          examples++;
          const checked = elaborateProgram(example,{prelude,sourceId:`${sourceId}#${descriptor.name}-example-${index + 1}`});
          diagnostics.push(...checked.diagnostics);
          for (const diagnostic of checked.diagnostics) {
            referencedCodes.add(diagnostic.code);
            if (!catalog.get(diagnostic.code) && !reportedCoverageCodes.has(diagnostic.code)) {
              reportedCoverageCodes.add(diagnostic.code);
              report(expr,"prelude/diagnostic-coverage",`Register diagnostic ${diagnostic.code} emitted by example ${index + 1}.`);
            }
          }
          // A longer fence preserves examples containing Markdown backticks.
          const fence = "`".repeat(Math.max(3, ...[...example.matchAll(/`+/g)].map(m => m[0].length + 1)));
          reference.push(`${fence}forma`, example, fence, "");
        }

        const exercisedRepairTitles = new Set<string>();
        for (const [index, reject] of extractFormRejects(descriptor).entries()) {
          rejects++;
          referencedCodes.add(reject.expectedCode);
          if (!diagnosticCatalog.get(reject.expectedCode)) {
            recordOwnedCode(reject.expectedCode, sourceId, expr);
          }
          const checked = elaborateProgram(reject.source, {
            prelude,
            sourceId: `${sourceId}#${descriptor.name}-reject-${index + 1}`,
          });
          for (const d of checked.diagnostics) {
            referencedCodes.add(d.code);
          }
          const errors = checked.diagnostics.filter(d => d.severity === "error");
          if (checked.ok || errors.length === 0) {
            report(
              expr,
              "prelude/reject-unexpected-pass",
              `Form ${descriptor.name} :rejects entry ${index + 1} unexpectedly succeeded; expected error ${reject.expectedCode}.`,
            );
          } else if (!errors.some(d => d.code === reject.expectedCode)) {
            const actualCodes = [...new Set(errors.map(d => d.code))].join(", ");
            report(
              expr,
              "prelude/reject-wrong-code",
              `Form ${descriptor.name} :rejects entry ${index + 1} failed with [${actualCodes}]; expected error ${reject.expectedCode}.`,
            );
          } else if (reject.repair !== undefined) {
            const repairCheck = verifyRejectRepair({
              formName: descriptor.name,
              index,
              reject,
              matchingDiagnostics: errors.filter(d => d.code === reject.expectedCode),
              prelude,
              sourceId,
              span: spanFromSExpr(sourceId, expr),
            });
            diagnostics.push(...repairCheck.diagnostics);
            for (const title of repairCheck.exercisedTitles) {
              exercisedRepairTitles.add(title);
            }
          }
        }

        if (declaredRepairTitles) {
          for (const [title, titleExpr] of declaredRepairTitles) {
            if (!exercisedRepairTitles.has(title)) {
              report(
                titleExpr,
                "prelude/unexercised-repair",
                `Form ${descriptor.name} declares repair '${title}' that is not exercised by any :rejects entry.`,
                "warning",
              );
            }
          }
        }
      }
    }

    for (const [code, loc] of preludeOwnedCodes) {
      if (!catalog.get(code) && !reportedCoverageCodes.has(code)) {
        reportedCoverageCodes.add(code);
        diagnostics.push({
          code: "prelude/diagnostic-coverage",
          severity: "error",
          message: `Register diagnostic ${code} in the consumer catalog.`,
          span: spanFromSExpr(loc.sourceId, loc.expr),
        });
      }
    }

    if (enforceCoverage) {
      for (const entry of catalog.list()) {
        if (!diagnosticCatalog.get(entry.code) && !referencedCodes.has(entry.code)) {
          diagnostics.push({
            code: "prelude/unused-diagnostic",
            severity: "warning",
            message: `Catalog diagnostic '${entry.code}' is not referenced by any prelude form, example, or reject.`,
          });
        }
      }
    }
  } catch (error) {
    diagnostics.push(...error instanceof ElaborationFailure ? error.diagnostics : [diagnosticFromUnknown(error,"elaborate",sources[0]?.sourceId ?? "prelude")]);
  }
  return result();
}
