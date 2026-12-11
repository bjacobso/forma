/**
 * The diagnostic every compiler phase reports. Spans are offsets into a named
 * source. Offset-only spans are also used by syntax and intermediate phases;
 * `LocatedSpan` requires the full projection once author source is available.
 *
 * @module
 */

export interface Span {
  readonly sourceId: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startLine?: number | undefined;
  readonly startColumn?: number | undefined;
  readonly endLine?: number | undefined;
  readonly endColumn?: number | undefined;
}

/** An atomic replacement in author source. Apply a fix's edits together. */
export interface DiagnosticTextEdit {
  readonly span: Span;
  readonly newText: string;
}

/**
 * Safety classification for a structured diagnostic repair plan.
 * `"safe"` means deterministic, author-span-only, and expected to eliminate the
 * diagnostic without introducing new errors.
 */
export type RepairConfidence = "safe" | "likely" | "speculative";

/** A structured, source-versioned repair plan for a diagnostic. */
export interface RepairPlan {
  readonly id: string;
  readonly title: string;
  readonly confidence: RepairConfidence;
  /** SHA-256 hex digest of source text when known, for stale-edit rejection. */
  readonly sourceDigest?: string | undefined;
  readonly edits: readonly DiagnosticTextEdit[];
  /** Remaining holes or unverified capability requirements introduced or left open. */
  readonly obligations?: readonly string[] | undefined;
}

/** A lexically visible binding reported in a typed-hole context (RFC 0026). */
export interface TypedHoleBinding {
  readonly name: string;
  readonly type: string;
  readonly origin: "local" | "module" | "import" | "scope" | "global";
}

/** Structured detail contract for `"typecheck/hole"` diagnostics (RFC 0026). */
export interface TypedHoleDiagnosticDetails {
  readonly name: string;
  readonly expected: string;
  readonly candidates: readonly string[];
  readonly goalId?: string | undefined;
  readonly sourceDigest?: string | undefined;
  readonly allowedErrors?: readonly string[] | "unknown" | undefined;
  readonly allowedRequirements?: readonly string[] | "unknown" | undefined;
  readonly bindings?: readonly TypedHoleBinding[] | undefined;
  readonly truncated?: boolean | undefined;
}

/** Open to consumer augmentation; code and detail field meanings are public API. */
export interface DiagnosticDetailsMap {
  "ArityError": { readonly name: string; readonly expected: number | string; readonly actual: number };
  "KernelTypeError": { readonly expected: string; readonly actual: string };
  "StepLimitExceeded": { readonly limit: number };
  "typecheck/type-mismatch": { readonly expected?: string; readonly got?: string; readonly actual?: string };
  "typecheck/unbound-symbol": { readonly name: string; readonly candidates: readonly string[] };
  "typecheck/hole": TypedHoleDiagnosticDetails;
  "elaborate/unknown-form": { readonly form?: string; readonly name?: string; readonly candidates: readonly string[] };
  "elaborate/hole-type": HoleDiagnosticDetails;
  "elaborate/unknown-reference": HoleDiagnosticDetails;
  "elaborate/reference-type": HoleDiagnosticDetails;
  "elaborate/duplicate-declaration": { readonly form: string; readonly declaration: string; readonly previousForm: string };
  "elaborate/unsupported-form": { readonly form: string; readonly candidates: readonly string[] };
  "elaborate/missing-identifier": HoleDiagnosticDetails;
  "elaborate/missing-slot": HoleDiagnosticDetails;
  "elaborate/invalid-slot-value": HoleDiagnosticDetails;
  "descriptor/unknown-slot": HoleDiagnosticDetails;
  "descriptor/unresolved-hook": HoleDiagnosticDetails;
  "descriptor/constructed-by": HoleDiagnosticDetails;
  "abi/unknown-code": { readonly name: string };
}

export interface HoleDiagnosticDetails {
  readonly form: string;
  readonly declaration?: string;
  readonly hole?: string;
  readonly name?: string;
  readonly candidates?: readonly string[];
  /** Printed Forma type or syntax, not a message fragment. */
  readonly expected?: string;
  readonly actual?: string;
}

export type DiagnosticDetails<C extends string> = C extends keyof DiagnosticDetailsMap
  ? DiagnosticDetailsMap[C] : Record<string, unknown>;

export interface Diagnostic<C extends string = string> {
  readonly code: C;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly phase?: DiagnosticPhase;
  readonly span?: Span | undefined;
  readonly details?: DiagnosticDetails<C> | undefined;
  readonly related?: readonly { readonly span: Span; readonly message: string }[] | undefined;
  readonly help?: string | undefined;
  readonly fix?: readonly DiagnosticTextEdit[] | undefined;
  readonly repairs?: readonly RepairPlan[] | undefined;
}

/** Narrow a diagnostic to the detail contract for a known code. */
export function hasDiagnosticCode<C extends keyof DiagnosticDetailsMap>(diagnostic: Diagnostic, code: C): diagnostic is Diagnostic<C> {
  return diagnostic.code === code;
}

export type DiagnosticPhase =
  | "parse"
  | "expand"
  | "typecheck"
  | "evaluate"
  | "elaborate"
  | "host-effect"
  | "emit";

/** A diagnostic for anything a phase threw or failed with. */
interface FailureLoc { readonly sourceId?: string; readonly start: number; readonly end: number; readonly line: number; readonly col: number }
/** The innermost named function (or the definition `enclosing` finds around
 * the failure). Positions belong in the diagnostic span, never this context. */
export function failureLocation(error: unknown, enclosing?: (loc: FailureLoc) => string | undefined): string {
  const failure = error as { readonly loc?: FailureLoc; readonly stackTrace?: readonly { readonly name: string; readonly loc?: FailureLoc }[] };
  const frame = failure.stackTrace?.[0];
  const loc = frame?.loc ?? failure.loc;
  const helper = frame?.name ? authorNames(frame.name) : loc ? enclosing?.(loc) : undefined;
  return helper ? ` (in ${helper})` : "";
}

/** Strip module-resolution suffixes (`name__forma_<module>_d<name>`), leaving author names. */
export function authorNames(text: string): string {
  return text.replace(/__forma_[0-9a-f]+_d[0-9a-f]+/g, "");
}

export function diagnosticFromUnknown(
  error: unknown,
  phase: DiagnosticPhase,
  sourceId: string,
): Diagnostic {
  const cause = effectCauseFromUnknown(error);
  if (cause?._tag === "Fail") {
    return diagnosticFromUnknown(cause.error, phase, sourceId);
  }
  if (cause?._tag === "Die") {
    return diagnosticFromUnknown(cause.defect, phase, sourceId);
  }
  if (error && typeof error === "object") {
    const candidate = error as {
      _tag?: string;
      message?: string;
      origin?: { span?: { start?: number; end?: number } };
      loc?: { sourceId?: string; start?: number; end?: number; line?: number; col?: number };
      details?: Record<string, unknown>;
      expected?: string | number;
      got?: string | number;
      name?: string;
      limit?: number;
      related?: Diagnostic["related"];
      help?: string;
      fix?: readonly DiagnosticTextEdit[];
      repairs?: readonly RepairPlan[];
      stackTrace?: readonly { readonly name: string }[];
    };
    const exhausted = candidate._tag === "StepLimitExceeded" ? stepLimitAdvice(candidate.limit ?? 0, candidate.stackTrace ?? []) : undefined;
    const span: Span | undefined = candidate.origin?.span
      ? {
          sourceId: candidate.loc?.sourceId ?? sourceId,
          startOffset: candidate.origin.span.start ?? 0,
          endOffset: candidate.origin.span.end ?? candidate.origin.span.start ?? 0,
        }
      : candidate.loc
        ? {
            sourceId:candidate.loc.sourceId ?? sourceId,
            startOffset: candidate.loc.start ?? 0,
            endOffset: candidate.loc.end ?? candidate.loc.start ?? 0,
            ...(candidate.loc.line !== undefined ? { startLine: candidate.loc.line } : {}),
            ...(candidate.loc.col !== undefined ? { startColumn: candidate.loc.col } : {}),
          }
        : undefined;
    return {
      code: typeof candidate.details?.["code"] === "string"
        ? candidate.details["code"]
        : candidate._tag === "InferenceError"
          ? "typecheck/type-mismatch"
          : candidate._tag === "ParseError"
            ? readerCode(candidate.message ?? "")
            : candidate.loc && !candidate._tag
              ? "surface/invalid-form"
              : candidate._tag ?? "internal/error",
      severity: "error",
      message: candidate.message ?? String(error),
      phase,
      ...(span ? { span } : {}),
      details: {
        ...(candidate.expected !== undefined ? {expected:candidate.expected} : {}),
        ...(candidate.got !== undefined ? {actual:candidate.got} : {}),
        ...(candidate._tag === "ArityError" && candidate.name !== undefined ? {name:authorNames(candidate.name)} : {}),
        ...(candidate.limit !== undefined ? {limit:candidate.limit} : {}),
        ...exhausted?.details,
        ...candidate.details,
      },
      ...(candidate.related ? {related:candidate.related.map(note => ({...note,span:{...note.span,sourceId:note.span.sourceId || sourceId}}))} : {}),
      ...(candidate.help ?? exhausted?.help ? {help:candidate.help ?? exhausted?.help} : {}),
      ...(candidate.fix ? {fix:candidate.fix.map(edit => ({...edit, span: {...edit.span, sourceId: edit.span.sourceId || sourceId}}))} : {}),
      ...(candidate.repairs ? {repairs:candidate.repairs.map(plan => ({...plan, edits: plan.edits.map(edit => ({...edit, span: {...edit.span, sourceId: edit.span.sourceId || sourceId}}))}))} : {}),
    };
  }
  return {
    code: "internal/error",
    severity: "error",
    message: String(error),
    phase,
  };
}

/**
 * Where the step budget ran out says little; the function that was running
 * and the usual repairs say what to change.
 */
function stepLimitAdvice(limit: number, stackTrace: readonly { readonly name: string }[]): { help: string; details: Record<string, unknown> } {
  const names = stackTrace.map(frame => authorNames(frame.name)).filter(name => /^[^<_]/.test(name));
  const fn = names[0];
  const where = fn ? `Evaluation was inside ${fn} when it used all ${limit} steps. Check that ${fn} reaches its base case. If it does and the work is just large,` : `Check that recursion and loops reach their base case. If they do and the work is just large,`;
  return {
    help: `${where} make it cheaper: carry running results in accumulator arguments so the recursive call is the last thing the function does (tail calls run as a loop), such as (define fib-iter [a b n] (if (= n 0) a (fib-iter b (+ a b) (- n 1)))). A host can raise the limit with stepLimit for work whose cost is known.`,
    details: { ...(fn ? { function: fn } : {}) },
  };
}

function effectCauseFromUnknown(error: unknown):
  | {
      readonly _tag: string;
      readonly error?: unknown;
      readonly defect?: unknown;
    }
  | undefined {
  if (!error || typeof error !== "object") return undefined;
  for (const symbol of Object.getOwnPropertySymbols(error)) {
    if (symbol.description === "effect/Runtime/FiberFailure/Cause") {
      const cause = (error as Record<symbol, unknown>)[symbol];
      return cause && typeof cause === "object"
        ? (cause as { readonly _tag: string; readonly error?: unknown; readonly defect?: unknown })
        : undefined;
    }
  }
  return undefined;
}

/** Reader errors have one tag; the parser retains the precise failure message. */
function readerCode(message: string): string {
  if (message.startsWith("Unterminated string escape")) return "reader/unterminated-string-escape";
  if (message.startsWith("Unterminated")) return "reader/unterminated-string";
  if (message.startsWith("Invalid number")) return "reader/invalid-number";
  if (message.startsWith("Unexpected character")) return "reader/unexpected-character";
  if (message.startsWith("Map requires")) return "reader/map-entry-missing-value";
  if (message.startsWith("Unclosed map")) return "reader/unclosed-map";
  if (message.startsWith("Unclosed")) return "reader/unclosed-sequence";
  if (message.startsWith("Expected form") || message.includes("EOF")) return "reader/unexpected-eof";
  if (message.startsWith("Unexpected")) return "reader/unexpected-close";
  return "reader/error";
}
