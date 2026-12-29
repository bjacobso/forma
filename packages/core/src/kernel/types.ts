/**
 * RFC 0022 Stage 1: Minimal, explicit, self-contained Kernel Core IR.
 *
 * The trusted kernel checks fully elaborated core terms without HM unification,
 * metavariables, or type inference. Every binder, lambda parameter, and
 * top-level declaration carries an explicit `KernelType`.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { EvidenceTrustAccount } from "../store/types.js";

export const KERNEL_VERSION = "forma-core-kernel/v1" as const;
export const KERNEL_PROFILE = "forma-core-v1" as const;

// ---------------------------------------------------------------------------
// Source Spans
// ---------------------------------------------------------------------------

export interface KernelSpan {
  readonly start: number;
  readonly end: number;
  readonly sourceId?: string | undefined;
}

// ---------------------------------------------------------------------------
// Closed Operational Effects
// ---------------------------------------------------------------------------

/** Closed operational error and capability-requirement sets. */
export interface KernelEffect {
  readonly errors: readonly string[];
  readonly requirements: readonly string[];
}

// ---------------------------------------------------------------------------
// Kernel Types (Zero unification variables)
// ---------------------------------------------------------------------------

export type KernelType =
  | { readonly _tag: "KInt" }
  | { readonly _tag: "KFloat" }
  | { readonly _tag: "KString" }
  | { readonly _tag: "KKeyword" }
  | { readonly _tag: "KBool" }
  | { readonly _tag: "KUnit" }
  /** Rigid universally quantified type variable (never a unification metavariable). */
  | { readonly _tag: "KVar"; readonly name: string }
  /** Rigid existential skolem introduced by a GADT/existential match arm. */
  | { readonly _tag: "KSkolem"; readonly id: string; readonly displayName?: string | undefined }
  /** Nullary nominal type constructor (e.g. Draft, Paid, Shipped, Cart). */
  | { readonly _tag: "KCon"; readonly name: string }
  /** Applied nominal type constructor (e.g. Order<Draft>, Action<from, to>). */
  | { readonly _tag: "KApp"; readonly con: string; readonly args: readonly KernelType[] }
  /** Homogeneous list type. */
  | { readonly _tag: "KList"; readonly elem: KernelType }
  /** Closed record type with explicit field types. */
  | { readonly _tag: "KRecord"; readonly fields: readonly KernelRecordFieldType[] }
  /** Structural variant type with explicit case tags, payloads, and optional open row tail. */
  | {
      readonly _tag: "KVariant";
      readonly cases: readonly KernelVariantCaseType[];
      readonly tail?: string | undefined;
    }
  /** Explicit multi-parameter function type. */
  | { readonly _tag: "KFun"; readonly params: readonly KernelType[]; readonly ret: KernelType }
  /** Explicit universal quantification (instantiated explicitly, never inferred). */
  | { readonly _tag: "KForall"; readonly tvars: readonly string[]; readonly body: KernelType }
  /** Closed operational Effect<A, [E], [R]>. */
  | {
      readonly _tag: "KEffect";
      readonly success: KernelType;
      readonly errors: readonly string[];
      readonly requirements: readonly string[];
    }
  /** Singleton literal type (e.g. `"manager"`, `42`, `true`, `:admin`). */
  | {
      readonly _tag: "KLiteral";
      readonly kind: "string" | "int" | "bool" | "keyword";
      readonly value: string | number | boolean;
    }
  /** Closed finite union type (e.g. `Union<"manager" | "finance">`). */
  | {
      readonly _tag: "KUnion";
      readonly members: readonly KernelType[];
    }
  /** Marker for a type outside the kernel's verified core fragment (always rejected). */
  | {
      readonly _tag: "KUnsupported";
      readonly construct: string;
      readonly reason?: string | undefined;
    };

export interface KernelRecordFieldType {
  readonly label: string;
  readonly type: KernelType;
}

export interface KernelVariantCaseType {
  readonly tag: string;
  readonly payload: KernelType;
}

// Type constructors
export const KInt: KernelType = { _tag: "KInt" };
export const KFloat: KernelType = { _tag: "KFloat" };
export const KString: KernelType = { _tag: "KString" };
export const KKeyword: KernelType = { _tag: "KKeyword" };
export const KBool: KernelType = { _tag: "KBool" };
export const KUnit: KernelType = { _tag: "KUnit" };

export const KVar = (name: string): KernelType => ({ _tag: "KVar", name });

export const KSkolem = (id: string, displayName?: string): KernelType => ({
  _tag: "KSkolem",
  id,
  ...(displayName !== undefined ? { displayName } : {}),
});

export const KCon = (name: string): KernelType => ({ _tag: "KCon", name });

export const KApp = (con: string, args: readonly KernelType[]): KernelType => ({
  _tag: "KApp",
  con,
  args,
});

export const KList = (elem: KernelType): KernelType => ({ _tag: "KList", elem });

export const KRecord = (fields: readonly KernelRecordFieldType[]): KernelType => ({
  _tag: "KRecord",
  fields,
});

export const KVariant = (
  cases: readonly KernelVariantCaseType[],
  tail?: string,
): KernelType => ({
  _tag: "KVariant",
  cases: [...cases].sort((a, b) => a.tag.localeCompare(b.tag)),
  ...(tail !== undefined ? { tail } : {}),
});

export const KUnsupported = (construct: string, reason?: string): KernelType => ({
  _tag: "KUnsupported",
  construct,
  ...(reason !== undefined ? { reason } : {}),
});

export const KFun = (params: readonly KernelType[], ret: KernelType): KernelType => ({
  _tag: "KFun",
  params,
  ret,
});

export const KForall = (tvars: readonly string[], body: KernelType): KernelType =>
  tvars.length === 0 ? body : { _tag: "KForall", tvars, body };

export const KEffect = (
  success: KernelType,
  errors: readonly string[] = [],
  requirements: readonly string[] = [],
): KernelType => ({
  _tag: "KEffect",
  success,
  errors: [...new Set(errors)].sort(),
  requirements: [...new Set(requirements)].sort(),
});

export const KLiteral = (
  kind: "string" | "int" | "bool" | "keyword",
  value: string | number | boolean,
): KernelType => ({
  _tag: "KLiteral",
  kind,
  value,
});

export const KUnion = (members: readonly KernelType[]): KernelType => ({
  _tag: "KUnion",
  members,
});

// ---------------------------------------------------------------------------
// Kernel Terms (Fully Annotated Core IR)
// ---------------------------------------------------------------------------

export interface KernelParam {
  readonly name: string;
  readonly type: KernelType;
}

export interface KernelRecordFieldTerm {
  readonly label: string;
  readonly value: KernelTerm;
}

export interface KernelPatternBinder {
  readonly name: string;
  /** Optional explicit binder type; when present, verified against instantiated constructor field type. */
  readonly type?: KernelType | undefined;
}

export type KernelPattern =
  | {
      readonly _tag: "PCon";
      readonly ctor: string;
      /** Explicit existential skolem names introduced by this arm. */
      readonly existentials?: readonly string[] | undefined;
      readonly binders: readonly KernelPatternBinder[];
    }
  | { readonly _tag: "PWild" }
  | {
      readonly _tag: "PUnsupported";
      readonly construct: string;
      readonly reason?: string | undefined;
      readonly span?: KernelSpan | undefined;
    };

export interface KernelTypeEquation {
  readonly lhs: KernelType;
  readonly rhs: KernelType;
}

export interface KernelMatchArm {
  readonly pattern: KernelPattern;
  /** Optional explicit GADT local type equations (verified against scrutinee ~ ctor returnType). */
  readonly equations?: readonly KernelTypeEquation[] | undefined;
  readonly body: KernelTerm;
  readonly span?: KernelSpan | undefined;
}

export type KernelDoStep =
  | {
      readonly kind: "bind";
      readonly name: string;
      readonly type: KernelType;
      readonly effect: KernelTerm;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly kind: "let";
      readonly name: string;
      readonly type: KernelType;
      readonly value: KernelTerm;
      readonly span?: KernelSpan | undefined;
    };

export interface KernelDeclareSlot {
  readonly name: string;
  readonly type: KernelType;
  readonly value: KernelTerm;
  readonly span?: KernelSpan | undefined;
}

export type KernelTerm =
  | { readonly _tag: "Int"; readonly value: number; readonly span?: KernelSpan | undefined }
  | { readonly _tag: "Float"; readonly value: number; readonly span?: KernelSpan | undefined }
  | { readonly _tag: "String"; readonly value: string; readonly span?: KernelSpan | undefined }
  | { readonly _tag: "Keyword"; readonly value: string; readonly span?: KernelSpan | undefined }
  | { readonly _tag: "Bool"; readonly value: boolean; readonly span?: KernelSpan | undefined }
  | { readonly _tag: "Unit"; readonly span?: KernelSpan | undefined }
  | {
      readonly _tag: "Var";
      readonly name: string;
      /** Explicit type arguments when instantiating a `KForall` binding. */
      readonly typeArgs?: readonly KernelType[] | undefined;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Lam";
      readonly params: readonly KernelParam[];
      readonly body: KernelTerm;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "App";
      readonly fn: KernelTerm;
      readonly args: readonly KernelTerm[];
      /** Explicit type arguments when applying a polymorphic function. */
      readonly typeArgs?: readonly KernelType[] | undefined;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Let";
      readonly name: string;
      /** Optional universal type parameters for let-polymorphic local bindings. */
      readonly tvars?: readonly string[] | undefined;
      readonly type: KernelType;
      readonly value: KernelTerm;
      readonly body: KernelTerm;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "If";
      readonly cond: KernelTerm;
      readonly then: KernelTerm;
      readonly else_: KernelTerm;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Record";
      readonly fields: readonly KernelRecordFieldTerm[];
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Field";
      readonly record: KernelTerm;
      readonly label: string;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "List";
      readonly elemType: KernelType;
      readonly elements: readonly KernelTerm[];
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Construct";
      readonly ctor: string;
      /** Explicit type arguments for polymorphic/GADT/existential constructors. */
      readonly typeArgs?: readonly KernelType[] | undefined;
      readonly args: readonly KernelTerm[];
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Match";
      readonly scrutinee: KernelTerm;
      /** Explicit match result type (never inferred from arms). */
      readonly resultType: KernelType;
      readonly arms: readonly KernelMatchArm[];
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Pure";
      readonly value: KernelTerm;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Perform";
      readonly service: string;
      readonly op: string;
      readonly args: readonly KernelTerm[];
      /** Optional explicit error/requirement annotations (unioned with service declaration). */
      readonly errors?: readonly string[] | undefined;
      readonly requirements?: readonly string[] | undefined;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Fail";
      readonly errorName: string;
      readonly payload: KernelTerm;
      readonly successType: KernelType;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Catch";
      readonly body: KernelTerm;
      readonly errorName: string;
      readonly binder: string;
      readonly binderType: KernelType;
      readonly handler: KernelTerm;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Bind";
      readonly name: string;
      readonly type: KernelType;
      readonly effect: KernelTerm;
      readonly body: KernelTerm;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Do";
      readonly steps: readonly KernelDoStep[];
      readonly body: KernelTerm;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "InjectUnion";
      readonly value: KernelTerm;
      readonly unionType: KernelType;
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Declare";
      readonly form: string;
      readonly slots: readonly KernelDeclareSlot[];
      readonly span?: KernelSpan | undefined;
    }
  | {
      readonly _tag: "Unsupported";
      readonly construct: string;
      readonly reason?: string | undefined;
      readonly span?: KernelSpan | undefined;
    };

// ---------------------------------------------------------------------------
// Kernel Declarations & Modules
// ---------------------------------------------------------------------------

export interface KernelCtorDecl {
  readonly name: string;
  /** Universally quantified type variables bound by this constructor (including existentials). */
  readonly tvars?: readonly string[] | undefined;
  /** Existential type variables (bound in fields, not in returnType). */
  readonly existentials?: readonly string[] | undefined;
  readonly fields: readonly KernelType[];
  readonly returnType: KernelType;
}

export interface KernelTypeDecl {
  readonly _tag: "KTypeDecl";
  readonly name: string;
  readonly typeParams: readonly string[];
  readonly constructors: readonly KernelCtorDecl[];
  readonly span?: KernelSpan | undefined;
}

export interface KernelServiceOp {
  readonly name: string;
  readonly params: readonly KernelType[];
  /** Must be a `KEffect` type; `${service}.${op}` is always required when performed. */
  readonly result: KernelType;
}

export interface KernelServiceDecl {
  readonly _tag: "KServiceDecl";
  readonly name: string;
  readonly ops: readonly KernelServiceOp[];
  readonly span?: KernelSpan | undefined;
}

export interface KernelValueDecl {
  readonly _tag: "KValueDecl";
  readonly name: string;
  /** Explicit universal type parameters for polymorphic definitions. */
  readonly tvars?: readonly string[] | undefined;
  /** Explicit declared type (required — zero inference). */
  readonly type: KernelType;
  readonly body: KernelTerm;
  readonly span?: KernelSpan | undefined;
}

export interface KernelLayerMethod {
  readonly name: string;
  readonly params: readonly KernelParam[];
  readonly body: KernelTerm;
  readonly span?: KernelSpan | undefined;
}

export interface KernelLayerDecl {
  readonly _tag: "KLayerDecl";
  readonly name: string;
  readonly service: string;
  readonly setup?: readonly KernelDoStep[] | undefined;
  readonly methods: readonly KernelLayerMethod[];
  /** Declared setup error set (each service method's errors are checked against its KServiceDecl). */
  readonly errors?: readonly string[] | undefined;
  /** Declared service requirement set for layer setup and method bodies. */
  readonly requirements?: readonly string[] | undefined;
  readonly span?: KernelSpan | undefined;
}

export interface KernelUnsupportedDecl {
  readonly _tag: "KUnsupportedDecl";
  readonly construct: string;
  readonly name?: string | undefined;
  readonly reason?: string | undefined;
  readonly span?: KernelSpan | undefined;
}

export type KernelDecl =
  | KernelTypeDecl
  | KernelServiceDecl
  | KernelValueDecl
  | KernelLayerDecl
  | KernelUnsupportedDecl;

export interface KernelModule {
  readonly name: string;
  readonly profile?: string | undefined;
  /** Declared typed errors (errorName -> payload type). */
  readonly errors?: Readonly<Record<string, KernelType>> | undefined;
  /** Declared external/builtin signatures (e.g. "+", "=="). */
  readonly externals?: Readonly<Record<string, KernelType>> | undefined;
  readonly decls: readonly KernelDecl[];
}

// ---------------------------------------------------------------------------
// Diagnostics & Check Results
// ---------------------------------------------------------------------------

export type KernelDiagnosticCode =
  | "kernel/type-mismatch"
  | "kernel/undeclared-error"
  | "kernel/undeclared-requirement"
  | "kernel/skolem-escape"
  | "kernel/unbound-var"
  | "kernel/unknown-ctor"
  | "kernel/unknown-service-op"
  | "kernel/unknown-external"
  | "kernel/external-signature-mismatch"
  | "kernel/unknown-error"
  | "kernel/empty-match"
  | "kernel/arity-mismatch"
  | "kernel/missing-field"
  | "kernel/unsupported-construct"
  | "kernel/rejected-elaboration"
  | "kernel/invalid-equation";

export interface KernelDiagnostic {
  readonly code: KernelDiagnosticCode;
  readonly message: string;
  readonly declName?: string | undefined;
  readonly span?: KernelSpan | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly entry?: string | undefined;
}

export interface KernelCheckedDecl {
  readonly name: string;
  readonly type: KernelType;
  readonly errors: readonly string[];
  readonly requirements: readonly string[];
}

export interface KernelCheckResult {
  readonly ok: boolean;
  readonly kernelVersion: typeof KERNEL_VERSION;
  readonly profile: string;
  readonly moduleName: string;
  readonly decls: ReadonlyMap<string, KernelCheckedDecl>;
  readonly diagnostics: readonly KernelDiagnostic[];
  readonly trust: EvidenceTrustAccount;
}
