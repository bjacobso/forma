/**
 * InferContext — Effect service for type inference state.
 *
 * Provides:
 *  - Mutable substitution (Ref<Subst>)
 *  - Fresh type/row variable generation
 *  - NodeTypeMap population
 *  - Error reporting with Origin
 */
import { Context, Effect, Ref } from "effect";
import { captureInferenceSnapshot, type InferenceSnapshot } from "./inference-snapshot.js";
import type { Type, Row, ERow, Constraint } from "./types.js";
import { TVar, RVar, EVar } from "./types.js";
import { makeSkolem } from "./gadt.js";
import type { Kind } from "./kind.js";
import type { TypeExpr } from "./core-expr.js";
import type { Subst } from "./substitution.js";
import { emptySubst, applyType } from "./substitution.js";
import type { Origin } from "./errors.js";
import { InferenceError } from "./errors.js";
import { builtinScheme, type BuiltinSchemeProvider } from "./builtin-schemes.js";
import type { DSLTypeProvider } from "./dsl-provider.js";
import type { SccMemoSession } from "./scc-memo.js";
import type { SExpr } from "../reader/index.js";
import type { Diagnostic } from "../diagnostic/diagnostic.js";
import { sha256 } from "../source/sha256.js";

// ---------------------------------------------------------------------------
// Pending constraint for deferred discharge
// ---------------------------------------------------------------------------

export interface PendingConstraint {
  readonly constraint: Constraint;
  readonly origin: Origin;
  /** 0-based position among the callee scheme's non-`$Numeric` typeclass constraints. */
  readonly constraintIndex?: number | undefined;
}

// ---------------------------------------------------------------------------
// Typeclass Resolution Evidence (Untrusted Metadata for Kernel Elaboration)
// ---------------------------------------------------------------------------

/**
 * Untrusted evidence tree recorded during HM typeclass resolution describing
 * how a single constraint obligation at a use site or instance superclass was
 * satisfied. Consumed by `elaborateToKernelModule` to emit ordinary dictionary
 * records, applications, and projections checked independently by the kernel.
 */
export type ConstraintEvidence =
  | {
      /** Satisfied by a registered `(instance ...)` declaration. */
      readonly kind: "instance";
      /** `CInstance.id` of the matched instance declaration. */
      readonly instanceId: string;
      readonly className: string;
      /** Resolved constraint type arguments. */
      readonly constraintArgs: readonly Type[];
      /** Concrete type arguments bound to the instance's head type variables (in traversal order). */
      readonly instanceTypeArgs: readonly Type[];
      /** Recursive evidence for each constraint in the instance's context (`inst.constraints`). */
      readonly contextEvidence: readonly ConstraintEvidence[];
      /** Recursive evidence for each superclass constraint in `classInfo.supers`. */
      readonly superclassEvidence: readonly ConstraintEvidence[];
    }
  | {
      /** Satisfied by a dictionary parameter of an enclosing constrained `Def`, `Let`, or `Instance`. */
      readonly kind: "param";
      /** `CoreExpr.id` of the owning `Def`, `Let` binding, or `Instance`. */
      readonly ownerNodeId: string;
      /** 0-based index into the owner's dictionary parameter list. */
      readonly paramIndex: number;
      readonly className: string;
      readonly constraintArgs: readonly Type[];
      /** Superclass projection chain from the owner's dictionary (e.g. `["Eq"]` from `Ord a`). */
      readonly superclassPath?: readonly string[] | undefined;
    };

/** Generalized typeclass constraints attached to a `Def`, `Let` binding, or `Instance`. */
export interface BindingConstraintInfo {
  readonly ownerNodeId: string;
  readonly name: string;
  /** Quantified type variable IDs of the owner. */
  readonly tvars: readonly string[];
  /** Non-`$Numeric` typeclass constraints in dictionary parameter order. */
  readonly constraints: readonly Constraint[];
  /** For `Instance` owners: the resolved instance head type arguments (post-alias expansion). */
  readonly instanceArgs?: readonly Type[] | undefined;
}

/**
 * Per-program typeclass resolution evidence keyed by `CoreExpr.id`, stored
 * alongside `nodeTypes` and zonked with the final HM substitution.
 */
export interface EvidenceMap {
  /** Per use-site (`Var.id`) evidence entries ordered to match the callee's non-`$Numeric` constraints. */
  readonly sites: ReadonlyMap<string, readonly ConstraintEvidence[]>;
  /** Per constrained `Def`, `Let` binding, or `Instance` generalized dictionary parameter metadata. */
  readonly bindings: ReadonlyMap<string, BindingConstraintInfo>;
  /** Per `Instance` (`Instance.id`) resolved superclass evidence (in `classInfo.supers` order). */
  readonly instanceSupers: ReadonlyMap<string, readonly ConstraintEvidence[]>;
}

// ---------------------------------------------------------------------------
// NodeTypeMap: maps CoreExpr node IDs to their inferred types
// ---------------------------------------------------------------------------

export type NodeTypeMap = Map<string, Type>;

/**
 * Lowered core expressions together with their already-zonked inferred node
 * types, captured during a normal typecheck pass so opt-in kernel checking
 * (`forma check --kernel`) can elaborate and verify without running HM a
 * second time or pulling the kernel into the default browser host bundle.
 */
export interface CapturedKernelUnit {
  readonly sourceId: string;
  readonly core: readonly import("./core-expr.js").CoreExpr[];
  readonly nodeTypes: NodeTypeMap;
  /** Optional zonked typeclass resolution evidence recorded alongside `nodeTypes`. */
  readonly evidence?: EvidenceMap | undefined;
  /** Optional per-top-level-expression sourceId map for multi-module combined units (keyed by CoreExpr.id). */
  readonly exprSourceIds?: ReadonlyMap<string, string> | undefined;
  /** Optional constructs stripped before ordinary HM checking (for example effect-library adapter forms). */
  readonly skippedConstructs?: readonly {
    readonly construct: string;
    readonly name?: string | undefined;
    readonly reason?: string | undefined;
    readonly span?: { readonly start: number; readonly end: number; readonly sourceId?: string | undefined } | undefined;
  }[];
}

// ---------------------------------------------------------------------------
// Diagnostics: non-fatal warnings/errors from DSL form validation
// ---------------------------------------------------------------------------

export interface InferDiagnostic extends Pick<Diagnostic, "details" | "help" | "fix" | "repairs" | "related"> {
  readonly code?: string;
  /** Human-readable error or warning message */
  readonly message: string;
  /** Source span in the Lisp source */
  readonly span?: { readonly start: number; readonly end: number } | undefined;
  /** Severity level */
  readonly severity: "error" | "warning";
  /** Source identifier (e.g., "cel", "hm") */
  readonly source: string;
}

export type DiagnosticList = InferDiagnostic[];

export interface EffectAllowance {
  readonly errors: readonly string[] | "unknown";
  readonly requirements: readonly string[] | "unknown";
}

export interface PendingHole {
  readonly expr: import("./core-expr.js").CoreExpr & { _tag: "Var" };
  readonly type: Type;
  readonly env: import("./substitution.js").TypeEnv;
  readonly globals: ReadonlySet<string>;
  readonly moduleNames: ReadonlySet<string>;
  readonly importNames: ReadonlySet<string>;
  readonly scopeNames: ReadonlySet<string>;
  readonly effectAllowance?: EffectAllowance | undefined;
}

/** GADT constructor signature metadata for local refinement and exhaustiveness pruning */
export interface GADTConstructorInfo {
  readonly name: string;
  /** Quantified type variable IDs in this constructor's type */
  readonly tvars: readonly string[];
  /** Quantified row variable IDs in this constructor's type */
  readonly rvars: readonly string[];
  /** Existential type variable IDs (appear in fieldTypes but not in returnType) */
  readonly existentials: readonly string[];
  /** Optional map from internal tvar ID to authored variable name (for diagnostics) */
  readonly tvarNames?: ReadonlyMap<string, string> | undefined;
  /** Payload field types (referencing tvars/rvars) */
  readonly fieldTypes: readonly Type[];
  /** Explicit return type (referencing tvars/rvars) */
  readonly returnType: Type;
}

/** Information about an algebraic data type */
export interface ADTInfo {
  /** Type parameters (e.g., ["a"] for Option) */
  readonly typeParams: readonly string[];
  /** Constructor names with their arities */
  readonly constructors: ReadonlyMap<string, number>;
  /** Tag field label for Tagged unions (e.g., ":_tag" or ":kind") */
  readonly tagField?: string | undefined;
  /** Payload type per constructor for Tagged unions */
  readonly variantPayloads?: ReadonlyMap<string, Type | undefined> | undefined;
  /** GADT constructor metadata (present when any constructor has an explicit return type) */
  readonly gadtConstructors?: ReadonlyMap<string, GADTConstructorInfo> | undefined;
}

/** Information about a type class */
export interface ClassInfo {
  /** Class name (e.g., "Eq", "Functor") */
  readonly name: string;
  /** Type parameters with kinds (e.g., [{name: "a", kind: KStar}]) */
  readonly typeParams: readonly { name: string; kind: Kind }[];
  /** Super class constraints (e.g., [Eq a] for Ord) */
  readonly supers: readonly Constraint[];
  /** Method names mapped to their type expressions */
  readonly methods: ReadonlyMap<string, Type>;
}

/** Information about a type class instance */
export interface InstanceInfo {
  /** `CInstance.id` linking resolution evidence back to the instance declaration node. */
  readonly id?: string | undefined;
  readonly span?: Diagnostic["span"];
  readonly fromRepl?: boolean;
  /** Class name */
  readonly className: string;
  /** Concrete type args (e.g., [Num] for instance Eq Num) */
  readonly args: readonly Type[];
  /** Instance constraints (e.g., Eq a => Eq (List a)) */
  readonly constraints: readonly Constraint[];
  /** Method implementations (name → compiled expression) */
  readonly methods: ReadonlyMap<string, unknown>;
}

export interface AmbientEffectState {
  readonly row: ERow;
  readonly touched: boolean;
  readonly internalVars: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface InferContextService {
  /** Expression goals retained until surrounding inference has solved their types. */
  readonly holes: Ref.Ref<PendingHole[]>;
  readonly globalNames: Ref.Ref<ReadonlySet<string>>;
  readonly moduleNames: Ref.Ref<ReadonlySet<string>>;
  readonly importNames: Ref.Ref<ReadonlySet<string>>;
  readonly scopeNames: Ref.Ref<ReadonlySet<string>>;
  readonly effectAllowance: Ref.Ref<EffectAllowance | undefined>;
  /** Active DSL type provider for the current program inference request. */
  readonly dslProvider: Ref.Ref<DSLTypeProvider | undefined>;
  /** Raw parsed S-expressions for the current program inference request. */
  readonly rawExprs: Ref.Ref<readonly SExpr[] | undefined>;
  /** Top-level type names declared in the current program inference request. */
  readonly programTypeNames: Ref.Ref<ReadonlySet<string> | undefined>;
  /** Optional request-local SCC memoization session. */
  readonly sccMemoSession: Ref.Ref<SccMemoSession | undefined>;
  readonly sourceId: string;
  readonly sourceText: string | undefined;
  readonly sourceDigest: string | undefined;
  /** Freeze the state after an operation; callers commit it only on success. */
  readonly snapshot: Effect.Effect<InferenceSnapshot>;
  /** Enable Effect-program checking rules (e.g. schema record/tagged constructors). */
  readonly effectMode: boolean;
  /** Resolve a built-in type scheme for the active inference host. */
  readonly builtinScheme: BuiltinSchemeProvider;
  /** Resolve a host-owned unbound symbol as a literal type, if applicable. */
  readonly unboundSymbolType: (name: string) => Type | undefined;
  /** Current substitution state */
  readonly subst: Ref.Ref<Subst>;
  /** Map from node ID to inferred type */
  readonly nodeTypes: Ref.Ref<NodeTypeMap>;
  /** Core nodes the descriptor hooks choose to type, for editor projection. */
  readonly hookNodes: Ref.Ref<import("./core-expr.js").CoreExpr[]>;
  /** Non-fatal diagnostics accumulated during type checking */
  readonly diagnostics: Ref.Ref<DiagnosticList>;
  /** Type alias registry: maps alias names to their type expressions */
  readonly typeAliases: Ref.Ref<Map<string, TypeExpr>>;
  readonly nominalRecords: Ref.Ref<Map<string, Type>>;
  readonly typeAliasParams: Ref.Ref<Map<string, readonly string[]>>;
  /** Schema-backed error names that may appear in Effect error sets. */
  readonly errorTypes: Ref.Ref<Set<string>>;
  /** Service registry: maps service name to its declared method/value types. */
  readonly serviceRegistry: Ref.Ref<Map<string, Map<string, Type>>>;
  /** ADT registry: maps type name to its constructor info */
  readonly adtRegistry: Ref.Ref<Map<string, ADTInfo>>;
  /** Maps constructor name → type name for pattern matching */
  readonly constructorToType: Ref.Ref<Map<string, string>>;
  /** Type class registry: maps class name to its info */
  readonly classRegistry: Ref.Ref<Map<string, ClassInfo>>;
  /** Type class instance registry: maps class name to instances */
  readonly instanceRegistry: Ref.Ref<Map<string, InstanceInfo[]>>;
  /** Snapshot at cell entry, so a second declaration in this cell cannot shadow the first. */
  readonly replInstances?: InferenceSnapshot["instanceRegistry"] | undefined;
  /** Ambient effect row accumulated while inferring the current expression scope */
  readonly ambientEffects: Ref.Ref<AmbientEffectState>;
  /** Pending type class constraints to be discharged at program end */
  readonly pendingConstraints: Ref.Ref<PendingConstraint[]>;
  /** Recorded typeclass constraint evidence per use-site node ID. */
  readonly constraintEvidence: Ref.Ref<Map<string, ConstraintEvidence[]>>;
  /** Recorded generalized typeclass constraints per constrained binding/instance node ID. */
  readonly bindingConstraints: Ref.Ref<Map<string, BindingConstraintInfo>>;
  /** Recorded superclass evidence per `Instance` node ID. */
  readonly instanceSupers: Ref.Ref<Map<string, readonly ConstraintEvidence[]>>;
  /** Record one resolved evidence entry at `(nodeId, constraintIndex)`. */
  readonly recordSiteEvidence: (
    nodeId: string,
    constraintIndex: number,
    evidence: ConstraintEvidence,
  ) => Effect.Effect<void>;
  /** Next fresh variable numbers, for component reuse that must keep the supply aligned. */
  readonly supply: Effect.Effect<{ readonly type: number; readonly row: number; readonly effect: number }>;
  /** Advance the supply as if this many fresh variables had been allocated. */
  readonly reserveSupply: (type: number, row: number, effect: number) => Effect.Effect<void>;
  /** Generate a fresh type variable (optionally with a kind) */
  readonly freshTVar: Effect.Effect<Type>;
  /** Generate a fresh rigid skolem type constant */
  readonly freshSkolem: (displayName: string) => Effect.Effect<Type>;
  /** Generate a fresh type variable with a specific kind */
  readonly freshTVarK: (kind: Kind) => Effect.Effect<Type>;
  /** Generate a fresh row variable */
  readonly freshRowVar: Effect.Effect<Row>;
  /** Generate a fresh effect row variable */
  readonly freshEVar: Effect.Effect<ERow>;
  /** Record the type for a node */
  readonly recordType: (nodeId: string, type: Type) => Effect.Effect<void>;
  /** Add a non-fatal diagnostic (does not halt inference) */
  readonly addDiagnostic: (diagnostic: InferDiagnostic) => Effect.Effect<void>;
  /** Fail with a type error */
  readonly fail: (
    origin: Origin,
    details: Record<string, unknown>,
  ) => Effect.Effect<never, InferenceError>;
}

export class InferContext extends Context.Service<InferContext, InferContextService>()("InferContext") {}

export interface MakeInferContextOptions {
  readonly initialState?: InferenceSnapshot | undefined;
  readonly repl?: boolean;
  readonly builtinScheme?: BuiltinSchemeProvider;
  readonly unboundSymbolType?: (name: string) => Type | undefined;
  readonly effectMode?: boolean | undefined;
  readonly sourceId?: string | undefined;
  readonly sourceText?: string | undefined;
  readonly dslProvider?: DSLTypeProvider | undefined;
  readonly rawExprs?: readonly SExpr[] | undefined;
  readonly programTypeNames?: ReadonlySet<string> | undefined;
  readonly sccMemoSession?: SccMemoSession | undefined;
}

// ---------------------------------------------------------------------------
// Live implementation
// ---------------------------------------------------------------------------

export function makeInferContext(
  options: MakeInferContextOptions = {},
): Effect.Effect<InferContextService> {
  return makeContext(options, false);
}

/**
 * @internal An annotation builder owned by one inference operation. Reads of
 * nodeTypes are live: callers must copy the map before publishing a snapshot.
 * Keep makeInferContext's copy-on-write behavior for public context consumers.
 */
export function makeOwnedInferContext(
  options: MakeInferContextOptions = {},
): Effect.Effect<InferContextService> {
  return makeContext(options, true);
}

function makeContext(
  options: MakeInferContextOptions,
  ownedNodeTypes: boolean,
): Effect.Effect<InferContextService> {
  let tvarCounter = options.initialState?.nextTypeVariable ?? 0;
  let rvarCounter = options.initialState?.nextRowVariable ?? 0;
  let evarCounter = options.initialState?.nextEffectVariable ?? 0;

  return Effect.gen(function* () {
    const subst = yield* Ref.make<Subst>(options.initialState?.subst ?? emptySubst);
    const nodeTypes = yield* Ref.make<NodeTypeMap>(new Map());
    const hookNodes = yield* Ref.make<import("./core-expr.js").CoreExpr[]>([]);
    const diagnostics = yield* Ref.make<DiagnosticList>([]);
    const holes = yield* Ref.make<PendingHole[]>([]);
    const globalNames = yield* Ref.make<ReadonlySet<string>>(new Set());
    const moduleNames = yield* Ref.make<ReadonlySet<string>>(new Set());
    const importNames = yield* Ref.make<ReadonlySet<string>>(new Set());
    const scopeNames = yield* Ref.make<ReadonlySet<string>>(new Set());
    const effectAllowance = yield* Ref.make<EffectAllowance | undefined>(undefined);
    const dslProvider = yield* Ref.make<DSLTypeProvider | undefined>(options.dslProvider);
    const rawExprs = yield* Ref.make<readonly SExpr[] | undefined>(options.rawExprs);
    const programTypeNames = yield* Ref.make<ReadonlySet<string> | undefined>(options.programTypeNames);
    const sccMemoSession = yield* Ref.make<SccMemoSession | undefined>(options.sccMemoSession);
    const sourceId = options.sourceId ?? "";
    const sourceText = options.sourceText;
    const sourceDigest = sourceText !== undefined ? sha256(sourceText) : undefined;
    const nominalRecords = yield* Ref.make<Map<string, Type>>(new Map(options.initialState?.nominalRecords));
    const typeAliases = yield* Ref.make<Map<string, TypeExpr>>(new Map(options.initialState?.typeAliases));
    const typeAliasParams = yield* Ref.make<Map<string, readonly string[]>>(new Map(options.initialState?.typeAliasParams));
    const errorTypes = yield* Ref.make<Set<string>>(new Set(options.initialState?.errorTypes));
    const serviceRegistry = yield* Ref.make<Map<string, Map<string, Type>>>(
      new Map([...(options.initialState?.serviceRegistry ?? [])].map(([name, methods]) => [name, new Map(methods)])),
    );
    const adtRegistry = yield* Ref.make<Map<string, ADTInfo>>(new Map(options.initialState?.adtRegistry ?? [["Option",{typeParams:["a"],constructors:new Map([["Some",1],["None",0]])}],["Result",{typeParams:["a","e"],constructors:new Map([["Ok",1],["Err",1]])}]]));
    const constructorToType = yield* Ref.make<Map<string, string>>(new Map(options.initialState?.constructorToType));
    const classRegistry = yield* Ref.make<Map<string, ClassInfo>>(new Map(options.initialState?.classRegistry));
    const instanceRegistry = yield* Ref.make<Map<string, InstanceInfo[]>>(new Map([...options.initialState?.instanceRegistry ?? []].map(([name, instances]) => [name, [...instances]])));
    const initialAmbient = EVar(`e${evarCounter++}`);
    const ambientEffects = yield* Ref.make<AmbientEffectState>({
      row: initialAmbient,
      touched: false,
      internalVars: initialAmbient._tag === "EVar" ? new Set([initialAmbient.id]) : new Set(),
    });
    const pendingConstraints = yield* Ref.make<PendingConstraint[]>([]);
    const constraintEvidence = yield* Ref.make<Map<string, ConstraintEvidence[]>>(new Map());
    const bindingConstraints = yield* Ref.make<Map<string, BindingConstraintInfo>>(new Map());
    const instanceSupers = yield* Ref.make<Map<string, readonly ConstraintEvidence[]>>(new Map());

    const service: InferContextService = InferContext.of({
      snapshot: Effect.suspend(() => captureInferenceSnapshot(service, { nextTypeVariable: tvarCounter, nextRowVariable: rvarCounter, nextEffectVariable: evarCounter })),
      effectMode: Boolean(options.effectMode),
      builtinScheme: options.builtinScheme ?? builtinScheme,
      unboundSymbolType: options.unboundSymbolType ?? (() => undefined),
      subst,
      nodeTypes,
      hookNodes,
      diagnostics,
      holes,
      globalNames,
      moduleNames,
      importNames,
      scopeNames,
      effectAllowance,
      dslProvider,
      rawExprs,
      programTypeNames,
      sccMemoSession,
      sourceId,
      sourceText,
      sourceDigest,
      typeAliases,
      nominalRecords,
      typeAliasParams,
      errorTypes,
      serviceRegistry,
      adtRegistry,
      constructorToType,
      classRegistry,
      instanceRegistry,
      replInstances: options.repl ? options.initialState?.instanceRegistry ?? new Map() : undefined,
      ambientEffects,
      pendingConstraints,
      constraintEvidence,
      bindingConstraints,
      instanceSupers,

      recordSiteEvidence: (nodeId, constraintIndex, evidence) =>
        Ref.update(constraintEvidence, (m) => {
          const next = ownedNodeTypes ? m : new Map(m);
          const existing = next.get(nodeId);
          const list = existing ? [...existing] : [];
          list[constraintIndex] = evidence;
          next.set(nodeId, list);
          return next;
        }),

      supply: Effect.sync(() => ({ type: tvarCounter, row: rvarCounter, effect: evarCounter })),

      reserveSupply: (type, row, effect) =>
        Effect.sync(() => {
          tvarCounter += type;
          rvarCounter += row;
          evarCounter += effect;
        }),

      freshTVar: Effect.sync(() => TVar(`t${tvarCounter++}`)),

      freshSkolem: (displayName: string) => Effect.sync(() => makeSkolem(tvarCounter++, displayName)),

      freshTVarK: (kind: Kind) => Effect.sync(() => TVar(`t${tvarCounter++}`, kind)),

      freshRowVar: Effect.sync(() => RVar(`r${rvarCounter++}`)),

      freshEVar: Effect.sync(() => EVar(`e${evarCounter++}`)),

      recordType: (nodeId, type) =>
        Effect.gen(function* () {
          const s = yield* Ref.get(subst);
          const resolved = applyType(s, type);
          yield* Ref.update(nodeTypes, (m) => {
            // Only the operation-owned annotation builder can be mutated.
            // Substitution and registry refs retain their snapshot semantics.
            const next = ownedNodeTypes ? m : new Map(m);
            next.set(nodeId, resolved);
            return next;
          });
        }),

      addDiagnostic: (diagnostic) => Ref.update(diagnostics, (list) => [...list, diagnostic]),

      fail: (origin, details) =>
        Effect.fail(
          new InferenceError({
            message: typeof details["message"] === "string" ? details["message"] : "Type error",
            origin,
            details,
          }),
        ),
    });
    return service;
  });
}
