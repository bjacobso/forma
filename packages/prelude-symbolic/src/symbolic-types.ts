/**
 * Core types for `@forma-language/prelude-symbolic`.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { Diagnostic, Span } from "@forma-language/core/diagnostic";
import type { SExpr } from "@forma-language/core/reader";
import type { EvidenceTrustAccount } from "@forma-language/core/store-policies";

export const SYMBOLIC_SEMANTICS_VERSION = "symbolic-semantics/v2" as const;
export const SYMBOLIC_SOURCE_HASH_VERSION = "symbolic-source:v1" as const;

// ---------------------------------------------------------------------------
// Sorts
// ---------------------------------------------------------------------------

export interface SymbolicBoolSort {
  readonly kind: "Bool";
}

export interface SymbolicIntSort {
  readonly kind: "Int";
}

export interface SymbolicEnumSort {
  readonly kind: "Enum";
  readonly name: string;
  readonly variants: readonly string[];
  readonly representation: "keyword" | "tagged";
}

export interface SymbolicStringLiteralUnionSort {
  readonly kind: "StringLiteralUnion";
  readonly name: string;
  readonly literals: readonly string[];
}

export type MissingSemantics = "mismatch" | "three-valued";

export interface SymbolicAbsentValue {
  readonly $absent: true;
}

/**
 * Typed JSON sentinel representing an absent (omitted/missing) fact,
 * distinct from `null`, `false`, and every literal value.
 */
export const SYMBOLIC_ABSENT: SymbolicAbsentValue = Object.freeze({
  $absent: true,
});

export function isSymbolicAbsent(value: unknown): value is SymbolicAbsentValue {
  return (
    typeof value === "object" &&
    value !== null &&
    "$absent" in value &&
    (value as { readonly $absent?: unknown }).$absent === true &&
    Object.keys(value).length === 1
  );
}

export interface SymbolicPresenceSort {
  readonly kind: "Presence";
  readonly inner: SymbolicScalarSort;
  readonly nullable: boolean;
  readonly optional: boolean;
}

export interface SymbolicRecordSort {
  readonly kind: "Record";
  readonly name?: string | undefined;
  readonly fields: Readonly<Record<string, SymbolicSort>>;
}

export type SymbolicScalarSort =
  | SymbolicBoolSort
  | SymbolicIntSort
  | SymbolicEnumSort
  | SymbolicStringLiteralUnionSort;

export type SymbolicSort =
  | SymbolicScalarSort
  | SymbolicPresenceSort
  | SymbolicRecordSort;

// ---------------------------------------------------------------------------
// Terms (every node carries an authored Span)
// ---------------------------------------------------------------------------

export type SymbolicTerm =
  | { readonly kind: "BoolLit"; readonly value: boolean; readonly span: Span }
  | { readonly kind: "IntLit"; readonly value: number; readonly span: Span }
  | {
      readonly kind: "EnumLit";
      readonly enumName: string;
      readonly variant: string;
      readonly representation: "keyword" | "tagged";
      readonly span: Span;
    }
  | {
      readonly kind: "StringLit";
      readonly unionName: string;
      readonly value: string;
      readonly span: Span;
    }
  | {
      readonly kind: "Var";
      readonly name: string;
      readonly sort: SymbolicScalarSort;
      readonly span: Span;
    }
  | { readonly kind: "Not"; readonly arg: SymbolicTerm; readonly span: Span }
  | {
      readonly kind: "And";
      readonly args: readonly SymbolicTerm[];
      readonly span: Span;
    }
  | {
      readonly kind: "Or";
      readonly args: readonly SymbolicTerm[];
      readonly span: Span;
    }
  | {
      readonly kind: "Implies";
      readonly premise: SymbolicTerm;
      readonly conclusion: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "Eq";
      readonly left: SymbolicTerm;
      readonly right: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "Neq";
      readonly left: SymbolicTerm;
      readonly right: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "Add";
      readonly args: readonly SymbolicTerm[];
      readonly span: Span;
    }
  | {
      readonly kind: "Sub";
      readonly left: SymbolicTerm;
      readonly right: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "Mul";
      readonly args: readonly SymbolicTerm[];
      readonly span: Span;
    }
  | { readonly kind: "Neg"; readonly arg: SymbolicTerm; readonly span: Span }
  | {
      readonly kind: "Lt";
      readonly left: SymbolicTerm;
      readonly right: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "Lte";
      readonly left: SymbolicTerm;
      readonly right: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "Gt";
      readonly left: SymbolicTerm;
      readonly right: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "Gte";
      readonly left: SymbolicTerm;
      readonly right: SymbolicTerm;
      readonly span: Span;
    }
  | { readonly kind: "Abs"; readonly arg: SymbolicTerm; readonly span: Span }
  | {
      readonly kind: "Min";
      readonly args: readonly SymbolicTerm[];
      readonly span: Span;
    }
  | {
      readonly kind: "Max";
      readonly args: readonly SymbolicTerm[];
      readonly span: Span;
    }
  | {
      readonly kind: "If";
      readonly cond: SymbolicTerm;
      readonly thenBranch: SymbolicTerm;
      readonly elseBranch: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "Let";
      readonly bindings: readonly {
        readonly name: string;
        readonly value: SymbolicTerm;
        readonly span: Span;
      }[];
      readonly body: SymbolicTerm;
      readonly span: Span;
    }
  | {
      readonly kind: "RecordLit";
      readonly fields: Readonly<Record<string, SymbolicTerm>>;
      readonly sort: SymbolicRecordSort;
      readonly span: Span;
    }
  | {
      readonly kind: "FieldGet";
      readonly target: SymbolicTerm;
      readonly field: string;
      readonly span: Span;
    }
  | {
      readonly kind: "RecordAssoc";
      readonly target: SymbolicTerm;
      readonly field: string;
      readonly value: SymbolicTerm;
      readonly span: Span;
    };

// ---------------------------------------------------------------------------
// Obligations & Flattening Metadata
// ---------------------------------------------------------------------------

export interface SymbolicVarBinding {
  readonly name: string;
  readonly sort: SymbolicSort;
  readonly span: Span;
}

export interface FlattenedVar {
  readonly smtName: string;
  readonly rootVar: string;
  readonly fieldPath: readonly string[];
  readonly sort: SymbolicScalarSort;
}

export interface SymbolicEnumDecl {
  readonly name: string;
  readonly smtName: string;
  readonly variants: readonly string[];
  readonly smtConstructors: Readonly<Record<string, string>>;
  readonly constructorToVariant: Readonly<Record<string, string>>;
  readonly representation: "keyword" | "tagged" | "string-literal";
}

export interface SymbolicObligation {
  readonly kind: "prove" | "solve";
  readonly name: string;
  readonly description?: string | undefined;
  readonly missingSemantics?: MissingSemantics | undefined;
  readonly vars: readonly SymbolicVarBinding[];
  readonly flattenedVars: readonly FlattenedVar[];
  readonly enums: readonly SymbolicEnumDecl[];
  readonly when?: SymbolicTerm | undefined;
  readonly holds?: SymbolicTerm | undefined;
  readonly where?: SymbolicTerm | undefined;
  readonly rawWhen?: SExpr | undefined;
  readonly rawHolds?: SExpr | undefined;
  readonly rawWhere?: SExpr | undefined;
  readonly span: Span;
}

// ---------------------------------------------------------------------------
// Consumer Prelude Hook
// ---------------------------------------------------------------------------

/**
 * A symbolic obligation contributed programmatically by a consumer prelude.
 * `vars`, `when`, `holds`, and `where` may be either parsed `SExpr` nodes or
 * Forma source strings. `span` should be the authored span of the guarantee.
 */
export interface ContributedObligationSpec {
  readonly kind: "prove" | "solve";
  readonly name: string;
  readonly description?: string | undefined;
  readonly missingSemantics?: MissingSemantics | undefined;
  readonly vars: SExpr | string;
  readonly when?: SExpr | string | undefined;
  readonly holds?: SExpr | string | undefined;
  readonly where?: SExpr | string | undefined;
  readonly span?: Span | undefined;
}

/**
 * Browser-safe consumer prelude contributor.
 *
 * Consumer preludes may supply Forma prelude source (defining `form`s whose IR
 * payload has `:kind "SymbolicProve"` / `"SymbolicSolve"`, plus `type` and pure
 * `define` helpers), and/or a programmatic `contribute` hook that inspects
 * top-level module expressions and emits `ContributedObligationSpec`s with
 * authored guarantee spans preserved.
 */
export interface SymbolicPreludeContributor {
  readonly name?: string | undefined;
  readonly source?: string | undefined;
  readonly contribute?: (
    exprs: readonly SExpr[],
    context: { readonly sourceId: string; readonly source: string },
  ) => readonly ContributedObligationSpec[];
}

export type SymbolicPreludeInput =
  | string
  | SymbolicPreludeContributor;

// ---------------------------------------------------------------------------
// Authored Forma Values & Solver Adapter
// ---------------------------------------------------------------------------

export type SymbolicValue =
  | boolean
  | number
  | string
  | null
  | SymbolicAbsentValue
  | { readonly [key: string]: SymbolicValue };

export type WitnessFactValue =
  | boolean
  | number
  | string
  | null
  | SymbolicAbsentValue;

export interface SymbolicWitness {
  /** Concrete typed JSON assignments keyed by authored dotted fact path (distinctly representing `null` vs `absent`). */
  readonly assignments: Readonly<Record<string, WitnessFactValue>>;
  /** Authored span of the violated guarantee (remapped for Markdown). */
  readonly span: Span;
  /** Always true: every reported witness is replayed through `@forma-language/core/evaluator`. */
  readonly revalidated: true;
}

export type SymbolicModel = Readonly<Record<string, SymbolicValue>>;

export type SmtCheckSatStatus = "sat" | "unsat" | "unknown";

export type HonestVerdict = "proven" | "refuted" | "bounded" | "unknown";

export interface VerificationBound {
  readonly kind: "int-window" | "combination-limit" | "custom";
  readonly variable?: string | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly description: string;
}

export interface SmtSolverResponse {
  readonly status: SmtCheckSatStatus;
  readonly rawOutput: string;
  readonly solverVersion?: string | undefined;
  readonly reason?: string | undefined;
  readonly unavailable?: boolean | undefined;
  readonly bounds?: readonly VerificationBound[] | undefined;
}

export interface SmtSolverOptions {
  readonly timeoutMs?: number | undefined;
}

export interface SmtSolverAdapter {
  readonly name: string;
  readonly version?: string | undefined;
  readonly deterministic?: boolean | undefined;
  readonly solve: (
    smtLib2: string,
    options?: SmtSolverOptions,
  ) => Promise<SmtSolverResponse>;
}

// ---------------------------------------------------------------------------
// Results & Reports
// ---------------------------------------------------------------------------

export type SymbolicVerdict =
  | "valid"
  | "counterexample"
  | "witness"
  | "unsat"
  | "unknown";

export interface SymbolicResult {
  readonly name: string;
  readonly kind: "prove" | "solve";
  readonly description?: string | undefined;
  /** Legacy status. Bounded exhaustion and skipped replay both map to unknown. */
  readonly verdict: SymbolicVerdict;
  /** Same classification as VerificationEvidence.verdict, including bounded searches. */
  readonly honestVerdict?: HonestVerdict | undefined;
  readonly bounds?: readonly VerificationBound[] | undefined;
  readonly vacuous?: boolean | undefined;
  readonly contradictoryAssumptions?: boolean | undefined;
  readonly model?: SymbolicModel | undefined;
  readonly witness?: SymbolicWitness | undefined;
  readonly formatted?: string | undefined;
  readonly smtLib2?: string | undefined;
  readonly reason?: string | undefined;
  readonly revalidated?: boolean | undefined;
  readonly diagnostics: readonly Diagnostic[];
  readonly span: Span;
}

export interface SymbolicReport {
  readonly ok: boolean;
  readonly results: readonly SymbolicResult[];
  readonly diagnostics: readonly Diagnostic[];
  readonly sourceHash: string;
  readonly semanticsVersion: typeof SYMBOLIC_SEMANTICS_VERSION;
  readonly trust: EvidenceTrustAccount;
}
