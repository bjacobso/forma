import { Data } from "effect";
import { authorNames } from "./diagnostic.js";
import type { Loc } from "../reader/index.js";
import type { MacroOrigin, SourceTrace } from "../evaluator/source-trace.js";
import type { Span } from "../type/core-expr.js";

// =============================================================================
// Kernel Errors
// =============================================================================

export interface KernelStackFrame {
  readonly name: string;
  readonly loc?: Loc;
  readonly macroOrigins?: readonly MacroOrigin[];
}

interface KernelErrorSource {
  readonly loc?: Loc;
  readonly macroOrigins?: readonly MacroOrigin[];
  readonly stackTrace?: readonly KernelStackFrame[];
}

export class StepLimitExceeded extends Data.TaggedError("StepLimitExceeded")<{
  readonly limit: number;
  readonly loc?: Loc;
  readonly macroOrigins?: readonly MacroOrigin[];
  readonly stackTrace?: readonly KernelStackFrame[];
}> {
  override get message(): string { return `Evaluation exceeded the step limit of ${this.limit}`; }
}

export class KernelTypeError extends Data.TaggedError("KernelTypeError")<{
  readonly message: string;
  readonly expected: string;
  readonly got: string;
  /** Structured data for the diagnostic; a string `code` becomes its code. */
  readonly details?: Readonly<Record<string, unknown>>;
  readonly loc?: Loc;
  readonly macroOrigins?: readonly MacroOrigin[];
  readonly stackTrace?: readonly KernelStackFrame[];
}> {
  constructor(args: KernelErrorSource & {message: string; expected: string; got: string; details?: Readonly<Record<string, unknown>>}) {
    super({...args, message: args.message.trim() ? args.message : `Expected ${args.expected}, got ${args.got}`});
  }
}

export class ArityError extends Data.TaggedError("ArityError")<{
  readonly name: string;
  readonly expected: number | string;
  readonly got: number;
  readonly loc?: Loc;
  readonly macroOrigins?: readonly MacroOrigin[];
  readonly stackTrace?: readonly KernelStackFrame[];
}> {
  override get message(): string { return `${authorNames(this.name)} expects ${this.expected} arguments, got ${this.got}`; }
}

export class FailError extends Data.TaggedError("FailError")<{
  readonly message: string;
  readonly loc?: Loc;
  readonly macroOrigins?: readonly MacroOrigin[];
  readonly stackTrace?: readonly KernelStackFrame[];
}> {
  constructor(args: KernelErrorSource & {message: string}) {
    super({...args, message: args.message.trim() ? args.message : "Evaluation failed"});
  }
}

export type KernelError = StepLimitExceeded | KernelTypeError | ArityError | FailError;

export function withKernelSourceTrace(error: KernelError, trace: SourceTrace): KernelError {
  const loc = trace.macroOrigins ? trace.loc : (error.loc ?? trace.loc);
  const macroOrigins = error.macroOrigins ?? trace.macroOrigins;

  switch (error._tag) {
    case "StepLimitExceeded":
      return new StepLimitExceeded({
        limit: error.limit,
        ...(loc ? { loc } : {}),
        ...(macroOrigins ? { macroOrigins } : {}),
        ...(error.stackTrace ? { stackTrace: error.stackTrace } : {}),
      });
    case "KernelTypeError":
      return new KernelTypeError({
        message: error.message,
        expected: error.expected,
        got: error.got,
        ...(error.details ? { details: error.details } : {}),
        ...(loc ? { loc } : {}),
        ...(macroOrigins ? { macroOrigins } : {}),
        ...(error.stackTrace ? { stackTrace: error.stackTrace } : {}),
      });
    case "ArityError":
      return new ArityError({
        name: error.name,
        expected: error.expected,
        got: error.got,
        ...(loc ? { loc } : {}),
        ...(macroOrigins ? { macroOrigins } : {}),
        ...(error.stackTrace ? { stackTrace: error.stackTrace } : {}),
      });
    case "FailError":
      return new FailError({
        message: error.message,
        ...(loc ? { loc } : {}),
        ...(macroOrigins ? { macroOrigins } : {}),
        ...(error.stackTrace ? { stackTrace: error.stackTrace } : {}),
      });
  }
}

// =============================================================================
// Inference Errors
// =============================================================================

export interface Origin {
  readonly nodeId: string;
  readonly span: Span;
  readonly kind: string;
  readonly message?: string | undefined;
  readonly macroOrigins?: readonly MacroOrigin[];
}

export class InferenceError extends Error {
  readonly _tag = "InferenceError" as const;
  readonly origin: Origin | undefined;
  readonly details: Record<string, unknown>;
  readonly related: import("./diagnostic.js").Diagnostic["related"];
  readonly help: string | undefined;
  readonly fix: readonly import("./diagnostic.js").DiagnosticTextEdit[] | undefined;
  readonly repairs: readonly import("./diagnostic.js").RepairPlan[] | undefined;

  constructor(opts: {
    message: string;
    origin?: Origin | undefined;
    details?: Record<string, unknown>;
    related?: import("./diagnostic.js").Diagnostic["related"];
    help?: string | undefined;
    fix?: readonly import("./diagnostic.js").DiagnosticTextEdit[] | undefined;
    repairs?: readonly import("./diagnostic.js").RepairPlan[] | undefined;
  }) {
    super(opts.message);
    this.origin = opts.origin;
    this.details = opts.details ?? {};
    this.related = opts.related;
    this.help = opts.help;
    this.fix = opts.fix;
    this.repairs = opts.repairs;
  }
}
