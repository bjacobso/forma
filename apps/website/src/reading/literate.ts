/**
 * Browser-safe literate Markdown runtime for Forma's homepage.
 *
 * Extracts fenced `forma` blocks from a real `.forma.md` document with
 * `extractMarkdownProgram`, runs each progressive Forma primitive (lossless
 * reader & evaluation, Hindley–Milner + refinement inference, programmable
 * prelude forms + IR elaboration + structured `:repair`, Effect 4 TypeScript
 * code generation, and whole-document literate analysis), and remaps every
 * diagnostic back to exact `.forma.md` line/column coordinates.
 */
import { AnalysisWorkspace } from "@forma-language/core/analysis";
import { bootstrapFromSources, elaborateProgram } from "@forma-language/core/descriptor";
import { applyRepairPlan, type Diagnostic, type RepairPlan } from "@forma-language/core/diagnostic";
import { evaluate, parse, typecheck } from "@forma-language/core/engine";
import { generateEffectProgram, runEffectProgram, type EffectRunExit } from "@forma-language/core/mechanics";
import { parse as readCst, toSExprMany } from "@forma-language/core/reader";
import {
  extractMarkdownProgram,
  spliceMarkdownBlocks,
  type ExtractedMarkdownBlock,
} from "@forma-language/core/source";

export interface LiterateBlockInfo {
  readonly blockIndex: number;
  readonly heading: string;
  readonly code: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly lineCount: number;
}

export interface LiterateRepair {
  readonly title: string;
  readonly confidence?: string | undefined;
  readonly plan: RepairPlan;
}

export interface LiterateDiagnostic {
  readonly blockIndex: number;
  readonly code: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly help?: string | undefined;
  readonly line: number;
  readonly column: number;
  readonly repairs: readonly LiterateRepair[];
}

export interface LiterateSyntaxForm {
  readonly head: string;
  readonly kind: string;
  readonly preview: string;
}

export interface LiterateBindingType {
  readonly name: string;
  readonly kind: string;
  readonly type: string;
}

export interface LiterateDeclaration {
  readonly name: string;
  readonly formName: string;
  readonly payload: unknown;
}

export interface LiterateEffectSignature {
  readonly name: string;
  readonly raw: string;
  readonly valueType: string;
  readonly errorTypes: readonly string[];
  readonly requirementTypes: readonly string[];
}

export interface LiterateDocumentSnapshot {
  readonly fileId: string;
  readonly markdown: string;
  readonly blocks: readonly LiterateBlockInfo[];
  readonly syntax: {
    readonly ok: boolean;
    readonly forms: readonly LiterateSyntaxForm[];
    readonly evaluatedValue: string;
    readonly diagnostics: readonly LiterateDiagnostic[];
  };
  readonly inference: {
    readonly ok: boolean;
    readonly bindings: readonly LiterateBindingType[];
    readonly evaluatedValue: string;
    readonly diagnostics: readonly LiterateDiagnostic[];
  };
  readonly programmable: {
    readonly ok: boolean;
    readonly preludeDiagnostics: readonly LiterateDiagnostic[];
    readonly programDiagnostics: readonly LiterateDiagnostic[];
    readonly declarations: readonly LiterateDeclaration[];
  };
  readonly effects: {
    readonly ok: boolean;
    readonly signature?: LiterateEffectSignature | undefined;
    readonly code: string;
    readonly diagnostics: readonly LiterateDiagnostic[];
  };
  readonly whole: {
    readonly ok: boolean;
    readonly totalBlocks: number;
    readonly totalFormaLines: number;
    readonly totalDiagnostics: number;
    readonly allDiagnostics: readonly LiterateDiagnostic[];
    readonly declarations: readonly LiterateDeclaration[];
    readonly bindingCount: number;
    readonly effectExportCount: number;
    readonly durationMs: number;
  };
}

function formatFormaValue(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Map) {
    const entries = [...value.entries()].map(([k, v]) => `${String(k)} ${formatFormaValue(v)}`);
    return `{${entries.join(" ")}}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(formatFormaValue).join(" ")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("tag" in record && typeof record.tag === "string") {
      return `(${record.tag})`;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

interface DiagnosticLike {
  readonly code: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly help?: string | undefined;
  readonly span?: { readonly startLine?: number | undefined; readonly startColumn?: number | undefined } | undefined;
  readonly repairs?: readonly RepairPlan[] | undefined;
}

function toLiterateDiagnostics(
  diagnostics: readonly DiagnosticLike[],
  block: ExtractedMarkdownBlock | undefined,
  blockIndex: number,
  lineOffset = 0,
): readonly LiterateDiagnostic[] {
  const baseLine = block?.contentStartLine ?? 1;
  return diagnostics.map((diag) => {
    const localLine = Math.max(1, (diag.span?.startLine ?? 1) - lineOffset);
    const mdLine = baseLine + localLine - 1;
    const mdCol = diag.span?.startColumn ?? 1;
    const repairs: LiterateRepair[] = (diag.repairs ?? []).map((plan) => ({
      title: plan.title,
      ...(plan.confidence ? { confidence: plan.confidence } : {}),
      plan,
    }));
    return {
      blockIndex,
      code: diag.code,
      severity: diag.severity,
      message: diag.message,
      ...(diag.help ? { help: diag.help } : {}),
      line: mdLine,
      column: mdCol,
      repairs,
    };
  });
}

function extractSyntaxForms(code: string): readonly LiterateSyntaxForm[] {
  try {
    const forms = toSExprMany(readCst(code).redTree);
    return forms.map((form) => {
      if (form._tag === "List" && form.items.length > 0) {
        const first = form.items[0]!;
        const head = first._tag === "Sym" ? first.name : first._tag;
        const second = form.items[1];
        const target =
          second?._tag === "Sym"
            ? second.name
            : second?._tag === "List" && second.items[0]?._tag === "Sym"
              ? second.items[0].name
              : "";
        return {
          head,
          kind: "List",
          preview: target ? `(${head} ${target} …)` : `(${head} …)`,
        };
      }
      return { head: form._tag, kind: form._tag, preview: form._tag };
    });
  } catch {
    return [];
  }
}

function parseEffectSignature(code: string): LiterateEffectSignature | undefined {
  const re = /^\(:\s+([a-zA-Z0-9_-]+)\s+\(->[\s\S]*?\(Effect\s+([^\s)]+)\s+\[([^\]]*)\]\s+\[([^\]]*)\]\)\)\)/gm;
  let match: RegExpExecArray | null = null;
  let next: RegExpExecArray | null;
  while ((next = re.exec(code)) !== null) match = next;
  if (!match) return undefined;
  const [, name, valueType, errorsRaw, reqsRaw] = match;
  const splitList = (raw: string | undefined) =>
    (raw ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  return {
    name: name!,
    raw: `(Effect ${valueType} [${splitList(errorsRaw).join(" ")}] [${splitList(reqsRaw).join(" ")}])`,
    valueType: valueType!,
    errorTypes: splitList(errorsRaw),
    requirementTypes: splitList(reqsRaw),
  };
}

function extractTypeDeclarations(code: string): string {
  const lines = code.split("\n");
  const out: string[] = [];
  let depth = 0;
  let capturing = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!capturing && trimmed.startsWith("(type ")) {
      capturing = true;
      depth = 0;
    }
    if (capturing) {
      out.push(line);
      for (const ch of line) {
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
      }
      if (depth <= 0) capturing = false;
    }
  }
  return out.join("\n");
}

function inferBindings(source: string, fileId: string): readonly LiterateBindingType[] {
  try {
    const ws = new AnalysisWorkspace();
    ws.setDocument(fileId, source);
    const analysis = ws.analysis(fileId);
    const defs = ws.symbols().definitions.filter((d) => d.sourceId === fileId);
    const results: LiterateBindingType[] = [];
    const seen = new Set<string>();
    for (const def of defs) {
      if (seen.has(def.name)) continue;
      seen.add(def.name);
      const from = def.span.start;
      const to = def.span.end;
      const typed =
        analysis.typedSpans.find((s) => s.start === from && s.end === to && s.exprTag !== "TypeDef") ??
        analysis.typedSpans.find((s) => from >= s.start && to <= s.end && s.exprTag !== "TypeDef");
      const display = analysis.bindingDisplay(def.name, from) ?? typed?.type;
      results.push({
        name: def.name,
        kind: def.kind,
        type: display ?? (def.kind === "type" ? "Type" : "inferred"),
      });
    }
    return results;
  } catch {
    return [];
  }
}

export function spliceLiterateBlock(markdown: string, blockIndex: number, code: string): string {
  return spliceMarkdownBlocks(markdown, [{ blockIndex, code }]);
}

export function spliceLiterateBlocks(
  markdown: string,
  updates: readonly { readonly blockIndex: number; readonly code: string }[],
): string {
  return spliceMarkdownBlocks(markdown, updates);
}

export async function runLiterateEffect(
  markdown: string,
  cleared = true,
  worker = "w-1042",
): Promise<EffectRunExit> {
  const program = extractMarkdownProgram(markdown, "homepage.forma.md");
  const ch2Code = program.blocks[1]?.code ?? "";
  const ch4Code = program.blocks[4]?.code ?? "";
  const sharedTypes = extractTypeDeclarations(ch2Code);
  const entry = `(: __demo (Effect WorkerId [NotCleared PayrollUnavailable] [Payroll.enroll]))\n(define __demo [] (release-to-payroll ${JSON.stringify(worker)} ${cleared ? "true" : "false"}))`;
  const source = [sharedTypes, ch4Code, entry].filter(Boolean).join("\n\n");
  const captured: string[] = [];
  const res = await runEffectProgram(source, {
    entry: "__demo",
    sourceId: "homepage.forma.md",
    services: {
      Payroll: {
        enroll: (workerId: unknown) => {
          captured.push(String(workerId));
        },
      },
    },
  });
  return {
    ...res,
    logs: [...res.logs, ...captured],
  };
}

export function applyLiterateBlockRepair(
  markdown: string,
  blockIndex: number,
  repair: RepairPlan,
): { readonly ok: boolean; readonly markdown: string } {
  const program = extractMarkdownProgram(markdown, "homepage.forma.md");
  const block = program.blocks[blockIndex];
  if (!block) return { ok: false, markdown };
  const applied = applyRepairPlan(block.code, repair);
  if (!applied.ok) return { ok: false, markdown };
  return {
    ok: true,
    markdown: spliceMarkdownBlocks(markdown, [{ blockIndex, code: applied.source }]),
  };
}

export async function analyzeLiterateDocument(
  markdown: string,
  fileId = "homepage.forma.md",
): Promise<LiterateDocumentSnapshot> {
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  const program = extractMarkdownProgram(markdown, fileId);
  const blocks: LiterateBlockInfo[] = program.blocks.map((b) => {
    const lineCount = b.code.length === 0 ? 0 : b.code.split("\n").length;
    return {
      blockIndex: b.blockIndex,
      heading: b.heading ?? `Block ${b.blockIndex + 1}`,
      code: b.code,
      startLine: b.contentStartLine,
      endLine: b.contentStartLine + Math.max(0, lineCount - 1),
      lineCount,
    };
  });

  const b0 = program.blocks[0];
  const b1 = program.blocks[1];
  const b2 = program.blocks[2];
  const b3 = program.blocks[3];
  const b4 = program.blocks[4];

  // --- Chapter 1: Syntax & Values ---
  const ch1Code = b0?.code ?? "";
  let ch1Diagnostics: readonly LiterateDiagnostic[] = [];
  let ch1Value = "";
  const ch1Forms = extractSyntaxForms(ch1Code);
  try {
    const parsed = parse({ source: ch1Code, sourceId: fileId });
    if (parsed.diagnostics.length > 0) {
      ch1Diagnostics = toLiterateDiagnostics(parsed.diagnostics, b0, 0);
    } else {
      const ev = await evaluate({ source: ch1Code, sourceId: fileId });
      ch1Diagnostics = toLiterateDiagnostics(ev.diagnostics, b0, 0);
      if (ev.diagnostics.length === 0) ch1Value = formatFormaValue(ev.value);
    }
  } catch (error) {
    ch1Diagnostics = [{
      blockIndex: 0,
      code: "eval/error",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      line: b0?.contentStartLine ?? 1,
      column: 1,
      repairs: [],
    }];
  }

  // --- Chapter 2: Types & Inference (Ch1 in scope + Ch2) ---
  const ch2Code = b1?.code ?? "";
  const ch1LineCount = ch1Code.length > 0 ? ch1Code.split("\n").length : 0;
  const ch12Source = ch1Code ? `${ch1Code}\n${ch2Code}` : ch2Code;
  const ch2LineOffset = ch1Code ? ch1LineCount : 0;
  let ch2Diagnostics: readonly LiterateDiagnostic[] = [];
  let ch2Bindings: readonly LiterateBindingType[] = [];
  let ch2Value = "";
  try {
    const tc = typecheck({ source: ch12Source, sourceId: fileId });
    // Keep diagnostics belonging to block 1 (or fallback to block 0 if error was in ch1)
    const ch2Only = tc.diagnostics.filter((d) => (d.span?.startLine ?? 1) > ch2LineOffset);
    ch2Diagnostics = toLiterateDiagnostics(ch2Only, b1, 1, ch2LineOffset);
    ch2Bindings = inferBindings(ch12Source, fileId);
    if (tc.diagnostics.length === 0) {
      const ev = await evaluate({ source: ch12Source, sourceId: fileId });
      if (ev.diagnostics.length === 0) ch2Value = formatFormaValue(ev.value);
    }
  } catch (error) {
    ch2Diagnostics = [{
      blockIndex: 1,
      code: "typecheck/error",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      line: b1?.contentStartLine ?? 1,
      column: 1,
      repairs: [],
    }];
  }

  // --- Chapter 3: Programmable Forms (Ch3a prelude + Ch3b program) ---
  const preludeCode = b2?.code ?? "";
  const programCode = b3?.code ?? "";
  let preludeDiagnostics: readonly LiterateDiagnostic[] = [];
  let programDiagnostics: readonly LiterateDiagnostic[] = [];
  let declarations: readonly LiterateDeclaration[] = [];
  try {
    const preludeParsed = parse({ source: preludeCode, sourceId: "prelude.lisp" });
    if (preludeParsed.diagnostics.length > 0) {
      preludeDiagnostics = toLiterateDiagnostics(preludeParsed.diagnostics, b2, 2);
    } else {
      const prelude = bootstrapFromSources("", preludeCode);
      const elab = elaborateProgram(programCode, { prelude, sourceId: "plan.lisp" });
      programDiagnostics = toLiterateDiagnostics(elab.diagnostics, b3, 3);
      declarations = elab.declarations.map((d) => {
        const payloadName =
          typeof d.payload === "object" && d.payload !== null && "name" in d.payload
            ? String((d.payload as { readonly name?: unknown }).name)
            : d.formName;
        return {
          name: payloadName,
          formName: d.formName,
          payload: d.payload,
        };
      });
    }
  } catch (error) {
    preludeDiagnostics = [{
      blockIndex: 2,
      code: "prelude/error",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      line: b2?.contentStartLine ?? 1,
      column: 1,
      repairs: [],
    }];
  }

  // --- Chapter 4: Effects & Compilation (Ch2 types + Ch4 Effect program) ---
  const ch4Code = b4?.code ?? "";
  const sharedTypes = extractTypeDeclarations(ch2Code);
  const sharedTypeLines = sharedTypes ? sharedTypes.split("\n").length + 1 : 0;
  const effectSource = sharedTypes ? `${sharedTypes}\n\n${ch4Code}` : ch4Code;
  let effectDiagnostics: readonly LiterateDiagnostic[] = [];
  let effectCode = "";
  const effectSignature = parseEffectSignature(ch4Code);
  try {
    const gen = generateEffectProgram(effectSource, { sourceId: fileId });
    const relevant = gen.diagnostics.filter((d) => (d.span?.startLine ?? 1) > sharedTypeLines || !sharedTypes);
    effectDiagnostics = toLiterateDiagnostics(relevant, b4, 4, sharedTypes ? sharedTypeLines : 0);
    effectCode = gen.code ?? "";
  } catch (error) {
    effectDiagnostics = [{
      blockIndex: 4,
      code: "effect/error",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      line: b4?.contentStartLine ?? 1,
      column: 1,
      repairs: [],
    }];
  }

  // --- Chapter 5: Whole Document Summary ---
  const allDiagnostics = [
    ...ch1Diagnostics,
    ...ch2Diagnostics,
    ...preludeDiagnostics,
    ...programDiagnostics,
    ...effectDiagnostics,
  ];
  const totalFormaLines = blocks.reduce((sum, b) => sum + b.lineCount, 0);
  const effectExportCount = (effectCode.match(/^export\s+(?:const|class|type)\s+/gm) ?? []).length;
  const ended = typeof performance !== "undefined" ? performance.now() : Date.now();

  return {
    fileId,
    markdown,
    blocks,
    syntax: {
      ok: ch1Diagnostics.filter((d) => d.severity === "error").length === 0,
      forms: ch1Forms,
      evaluatedValue: ch1Value,
      diagnostics: ch1Diagnostics,
    },
    inference: {
      ok: ch2Diagnostics.filter((d) => d.severity === "error").length === 0,
      bindings: ch2Bindings,
      evaluatedValue: ch2Value,
      diagnostics: ch2Diagnostics,
    },
    programmable: {
      ok:
        preludeDiagnostics.filter((d) => d.severity === "error").length === 0 &&
        programDiagnostics.filter((d) => d.severity === "error").length === 0,
      preludeDiagnostics,
      programDiagnostics,
      declarations,
    },
    effects: {
      ok: effectDiagnostics.filter((d) => d.severity === "error").length === 0 && effectCode.length > 0,
      ...(effectSignature ? { signature: effectSignature } : {}),
      code: effectCode,
      diagnostics: effectDiagnostics,
    },
    whole: {
      ok: allDiagnostics.filter((d) => d.severity === "error").length === 0,
      totalBlocks: blocks.length,
      totalFormaLines,
      totalDiagnostics: allDiagnostics.filter((d) => d.severity === "error").length,
      allDiagnostics,
      declarations,
      bindingCount: ch2Bindings.length,
      effectExportCount,
      durationMs: Math.max(0, Math.round(ended - started)),
    },
  };
}
