/**
 * Lattice Information-Flow / PII Taint Type Checker (`lattice` & `Classified`).
 *
 * Self-contained, 100% browser-safe static information-flow analysis pass:
 * - Parses `(lattice Name [L1 < L2 < ...])` declarations (linear chains and
 *   arbitrary partial orders), validates acyclicity (`flow/cyclic-lattice`),
 *   and computes reflexive-transitive reachability (`flowsTo`) and least upper
 *   bound (`join`).
 * - Recognizes `(Classified T Level)` in `type`, `record`, `error`, `service`,
 *   `layer`, and `:` annotations.
 * - Tracks classification levels through variable bindings, record fields
 *   (`nurse.ssn`, `(get nurse :ssn)`, `(:ssn nurse)`), container elements
 *   (vectors/lists across `first`, `nth`, `rest`, `reverse`, `concat`, `conj`,
 *   and destructuring), mutable `Ref` cells (`ref-make`/`ref-get`/`ref-set`/
 *   `ref-update`), function/service/layer calls (including annotated helpers
 *   and higher-order callbacks like `map`/`filter`/`reduce`/`for-each`),
 *   `let`/`do!` bindings, effect failure channels (`fail`/`catch`/`handle`/
 *   `result`/`option`/`or-else-succeed`/`map-error`), joins across
 *   `if`/`cond`/`match` branches, and implicit flows (branching on a sensitive
 *   condition taints both branch results and sinks executed inside the branch).
 * - Enforces sink parameter levels (`flow/level-violation`) with source spans
 *   naming both levels and suggesting an explicit declassification service.
 * - Supports explicit tracked declassification via declared service/function
 *   signatures (e.g. `(: redact (-> (Classified String PII) (Effect (Classified String Internal) [] [])))`).
 * - Zero runtime overhead via `stripLatticeFormsForRuntime(exprs)` which
 *   removes `(lattice ...)` forms and erases `(Classified T Level)` -> `T`.
 */
import type { List, SExpr, SMap, SSet, Vector } from "../reader/types.js";
import type { Span } from "./core-expr.js";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type InfoFlowDiagnosticCode =
  | "flow/analysis-limit"
  | "flow/cyclic-lattice"
  | "flow/level-violation"
  | "flow/unknown-level"
  | "flow/invalid-lattice";

export interface InfoFlowDiagnostic {
  readonly code: InfoFlowDiagnosticCode;
  readonly message: string;
  readonly severity: "error";
  readonly span: Span;
  readonly latticeName?: string | undefined;
  readonly actualLevel?: string | undefined;
  readonly expectedLevel?: string | undefined;
  readonly sinkName?: string | undefined;
  readonly implicitFlow?: boolean | undefined;
  readonly cycle?: readonly string[] | undefined;
}

export interface LatticeEdge {
  readonly from: string;
  readonly to: string;
  readonly span: Span;
}

export interface SecurityLattice {
  readonly name: string;
  readonly levels: ReadonlySet<string>;
  readonly edges: readonly LatticeEdge[];
  readonly span: Span;
  /** Reflexive-transitive reachability: true iff `from <= to` in this lattice. */
  flowsTo(from: string, to: string): boolean;
  /** Least upper bound (LUB) of `a` and `b`, or `undefined` if no unique LUB exists. */
  join(a: string, b: string): string | undefined;
}

export interface InfoFlowCheckOptions {
  /** Pre-declared security lattices (e.g. from preludes or imported modules). */
  readonly lattices?: readonly SecurityLattice[] | undefined;
}

export interface InfoFlowCheckResult {
  readonly ok: boolean;
  readonly lattices: ReadonlyMap<string, SecurityLattice>;
  readonly diagnostics: readonly InfoFlowDiagnostic[];
}

// ---------------------------------------------------------------------------
// Internal Helpers: Spans & SExpr Utilities
// ---------------------------------------------------------------------------

function spanOf(expr: SExpr): Span {
  return {
    ...(expr.loc.sourceId ? { sourceId: expr.loc.sourceId } : {}),
    start: expr.loc.start,
    end: expr.loc.end,
  };
}

function headSym(expr: SExpr): string | undefined {
  if (expr._tag !== "List" || expr.items.length === 0) return undefined;
  const first = expr.items[0];
  return first?._tag === "Sym" ? first.name : undefined;
}

function normalizeFieldKey(key: string): string {
  return key.startsWith(":") ? key : `:${key}`;
}

function mapKeyName(keyExpr: SExpr): string | undefined {
  if (keyExpr._tag === "Sym") return normalizeFieldKey(keyExpr.name);
  if (keyExpr._tag === "Str") return normalizeFieldKey(keyExpr.value);
  return undefined;
}

function shortConName(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? name : name.slice(dot + 1);
}

/** Restore surface method name `get` when macro expansion rewrote it to `__map-get`. */
function unaliasMethodName(name: string): string {
  return name === "__map-get" ? "get" : name;
}

function pcTaint(pc: TaintLevel): TaintLevel {
  return pc.levels.length > 0 ? { levels: pc.levels, implicit: true } : BOTTOM_TAINT;
}

// ---------------------------------------------------------------------------
// Lattice Construction, Acyclicity Validation, Reachability & LUB Join
// ---------------------------------------------------------------------------

export interface BuildLatticeResult {
  readonly lattice?: SecurityLattice | undefined;
  readonly diagnostic?: InfoFlowDiagnostic | undefined;
}

/**
 * Validate acyclicity and build a `SecurityLattice` with precomputed
 * reflexive-transitive closure (`flowsTo`) and least upper bound (`join`).
 */
export function buildLattice(
  name: string,
  levels: Iterable<string>,
  edges: readonly LatticeEdge[],
  span: Span,
): BuildLatticeResult {
  const levelSet = new Set<string>(levels);
  const adj = new Map<string, Set<string>>();

  for (const level of levelSet) {
    adj.set(level, new Set());
  }
  for (const edge of edges) {
    levelSet.add(edge.from);
    levelSet.add(edge.to);
    if (!adj.has(edge.from)) adj.set(edge.from, new Set());
    if (!adj.has(edge.to)) adj.set(edge.to, new Set());
    adj.get(edge.from)!.add(edge.to);
  }

  // Detect cycles via 3-color DFS (0 = unvisited, 1 = visiting, 2 = done).
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const findCycle = (node: string): readonly string[] | undefined => {
    state.set(node, 1);
    stack.push(node);
    const neighbors = adj.get(node);
    if (neighbors) {
      for (const next of neighbors) {
        const nextState = state.get(next) ?? 0;
        if (nextState === 1) {
          const idx = stack.indexOf(next);
          return [...stack.slice(idx), next];
        }
        if (nextState === 0) {
          const found = findCycle(next);
          if (found) return found;
        }
      }
    }
    stack.pop();
    state.set(node, 2);
    return undefined;
  };

  for (const level of levelSet) {
    if ((state.get(level) ?? 0) === 0) {
      const cycle = findCycle(level);
      if (cycle) {
        const cycleStr = cycle.join(" < ");
        return {
          diagnostic: {
            code: "flow/cyclic-lattice",
            severity: "error",
            span,
            latticeName: name,
            cycle,
            message: `Cyclic security lattice '${name}': cycle detected (${cycleStr}). A security lattice must be a DAG (partial order).`,
          },
        };
      }
    }
  }

  // Precompute reflexive-transitive reachability for every level.
  const reach = new Map<string, Set<string>>();
  for (const start of levelSet) {
    const visited = new Set<string>([start]);
    const queue: string[] = [start];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const neighbors = adj.get(cur);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    reach.set(start, visited);
  }

  const flowsTo = (from: string, to: string): boolean => {
    return reach.get(from)?.has(to) ?? false;
  };

  const join = (a: string, b: string): string | undefined => {
    if (!levelSet.has(a) || !levelSet.has(b)) return undefined;
    if (flowsTo(a, b)) return b;
    if (flowsTo(b, a)) return a;

    const upperBounds: string[] = [];
    for (const candidate of levelSet) {
      if (flowsTo(a, candidate) && flowsTo(b, candidate)) {
        upperBounds.push(candidate);
      }
    }
    if (upperBounds.length === 0) return undefined;

    const lubs = upperBounds.filter((u) => upperBounds.every((v) => flowsTo(u, v)));
    return lubs.length === 1 ? lubs[0] : undefined;
  };

  return {
    lattice: {
      name,
      levels: levelSet,
      edges,
      span,
      flowsTo,
      join,
    },
  };
}

/**
 * Parse a `(lattice Name ...)` S-expression declaration into a `SecurityLattice`.
 *
 * Supported clause syntaxes:
 * - Linear chain: `(lattice Sensitivity [Public < Internal < PII < Secret])`
 * - Multi-edge flat vector: `(lattice Sensitivity [Public < Internal Internal < PII Internal < Financial PII < Secret])`
 * - Multiple edge vectors: `(lattice Sensitivity [Public < Internal] [Internal < PII] [PII < Secret])`
 * - Nested edge clauses: `(lattice Sensitivity [[Public < Internal] [Internal < PII]])`
 * - Prefix edge clauses: `(lattice Sensitivity [(< Public Internal) (< Internal PII)])`
 */
export function parseLatticeDecl(expr: SExpr): BuildLatticeResult {
  const span = spanOf(expr);
  if (expr._tag !== "List" || headSym(expr) !== "lattice") {
    return {
      diagnostic: {
        code: "flow/invalid-lattice",
        severity: "error",
        span,
        message: "Expected a (lattice Name [...]) declaration.",
      },
    };
  }

  if (expr.items.length < 3) {
    return {
      diagnostic: {
        code: "flow/invalid-lattice",
        severity: "error",
        span,
        message: "(lattice Name [...]) requires a lattice name and at least one level ordering specification.",
      },
    };
  }

  const nameNode = expr.items[1]!;
  if (nameNode._tag !== "Sym" || nameNode.name.startsWith(":")) {
    return {
      diagnostic: {
        code: "flow/invalid-lattice",
        severity: "error",
        span: spanOf(nameNode),
        message: "Lattice name must be a symbol.",
      },
    };
  }
  const latticeName = nameNode.name;
  const levels = new Set<string>();
  const edges: LatticeEdge[] = [];

  const parseClause = (clause: SExpr): InfoFlowDiagnostic | undefined => {
    if (clause._tag !== "Vector" && clause._tag !== "List") {
      return {
        code: "flow/invalid-lattice",
        severity: "error",
        span: spanOf(clause),
        latticeName,
        message: `Invalid lattice ordering clause in '${latticeName}': expected a vector or list of level relations.`,
      };
    }

    const items = clause.items;
    if (items.length === 0) {
      return {
        code: "flow/invalid-lattice",
        severity: "error",
        span: spanOf(clause),
        latticeName,
        message: `Empty level ordering clause in lattice '${latticeName}'.`,
      };
    }

    // Nested clauses: [[A < B] [B < C]] or [(< A B) (< B C)]
    if (items.every((item) => item._tag === "Vector" || item._tag === "List")) {
      for (const sub of items) {
        const err = parseClause(sub);
        if (err) return err;
      }
      return undefined;
    }

    // Prefix relation form: (< A B) or (< A B C)
    if (items[0]?._tag === "Sym" && (items[0].name === "<" || items[0].name === "<=")) {
      if (items.length < 3) {
        return {
          code: "flow/invalid-lattice",
          severity: "error",
          span: spanOf(clause),
          latticeName,
          message: `Lattice relation in '${latticeName}' requires at least two levels after '${items[0].name}'.`,
        };
      }
      let prev: string | undefined;
      for (let i = 1; i < items.length; i++) {
        const item = items[i]!;
        if (item._tag !== "Sym" || item.name === "<" || item.name === "<=") {
          return {
            code: "flow/invalid-lattice",
            severity: "error",
            span: spanOf(item),
            latticeName,
            message: `Expected a level symbol in lattice '${latticeName}'.`,
          };
        }
        levels.add(item.name);
        if (prev !== undefined) {
          edges.push({ from: prev, to: item.name, span: spanOf(item) });
        }
        prev = item.name;
      }
      return undefined;
    }

    // Infix chain/pair sequence: [Public < Internal < PII] or [Public < Internal Internal < PII]
    let prev: string | undefined;
    let expectRhs = false;

    for (const item of items) {
      if (item._tag === "Vector" || item._tag === "List") {
        if (expectRhs) {
          return {
            code: "flow/invalid-lattice",
            severity: "error",
            span: spanOf(item),
            latticeName,
            message: `Expected a level symbol after '<' in lattice '${latticeName}'.`,
          };
        }
        const err = parseClause(item);
        if (err) return err;
        prev = undefined;
        continue;
      }

      if (item._tag !== "Sym") {
        return {
          code: "flow/invalid-lattice",
          severity: "error",
          span: spanOf(item),
          latticeName,
          message: `Expected a level symbol or '<' in lattice '${latticeName}'.`,
        };
      }

      // Tolerate comma separators if present in synthetic SExprs.
      if (item.name === ",") {
        if (expectRhs) {
          return {
            code: "flow/invalid-lattice",
            severity: "error",
            span: spanOf(item),
            latticeName,
            message: `Expected a level symbol after '<' in lattice '${latticeName}'.`,
          };
        }
        prev = undefined;
        continue;
      }

      if (item.name === "<" || item.name === "<=") {
        if (prev === undefined || expectRhs) {
          return {
            code: "flow/invalid-lattice",
            severity: "error",
            span: spanOf(item),
            latticeName,
            message: `Unexpected '${item.name}' in lattice '${latticeName}'.`,
          };
        }
        expectRhs = true;
        continue;
      }

      levels.add(item.name);
      if (expectRhs) {
        edges.push({ from: prev!, to: item.name, span: spanOf(item) });
        expectRhs = false;
      }
      prev = item.name;
    }

    if (expectRhs) {
      return {
        code: "flow/invalid-lattice",
        severity: "error",
        span: spanOf(clause),
        latticeName,
        message: `Dangling '<' at end of ordering clause in lattice '${latticeName}'.`,
      };
    }

    return undefined;
  };

  for (let i = 2; i < expr.items.length; i++) {
    const err = parseClause(expr.items[i]!);
    if (err) return { diagnostic: err };
  }

  if (levels.size === 0) {
    return {
      diagnostic: {
        code: "flow/invalid-lattice",
        severity: "error",
        span,
        latticeName,
        message: `Lattice '${latticeName}' must declare at least one security level.`,
      },
    };
  }

  return buildLattice(latticeName, levels, edges, span);
}

// ---------------------------------------------------------------------------
// Internal Taint & Flow-Type Representation
// ---------------------------------------------------------------------------

interface LevelRef {
  readonly lattice: string;
  readonly level: string;
}

/**
 * Canonicalized antichain of security levels (empty = untainted / bottom).
 * Whenever two levels in the same lattice have a unique LUB, they collapse
 * into that single level; otherwise both remain so flow checks stay sound
 * even on non-join-semilattice DAG posets.
 */
interface TaintLevel {
  readonly levels: readonly LevelRef[];
  readonly implicit: boolean;
}

const BOTTOM_TAINT: TaintLevel = { levels: [], implicit: false };

function singleTaint(ref: LevelRef, implicit = false): TaintLevel {
  return { levels: [ref], implicit };
}

function reduceLevelRefs(
  refs: readonly LevelRef[],
  lattices: ReadonlyMap<string, SecurityLattice>,
): readonly LevelRef[] {
  if (refs.length <= 1) return refs;

  // Group by lattice and collapse pairs via flowsTo / LUB join.
  const byLattice = new Map<string, string[]>();
  for (const ref of refs) {
    let list = byLattice.get(ref.lattice);
    if (!list) {
      list = [];
      byLattice.set(ref.lattice, list);
    }
    if (!list.includes(ref.level)) list.push(ref.level);
  }

  const out: LevelRef[] = [];
  for (const [latticeName, rawLevels] of byLattice) {
    const lattice = lattices.get(latticeName);
    if (!lattice) {
      for (const lv of rawLevels) out.push({ lattice: latticeName, level: lv });
      continue;
    }

    let current = [...rawLevels];
    let changed = true;
    while (changed) {
      changed = false;
      outer: for (let i = 0; i < current.length; i++) {
        for (let j = i + 1; j < current.length; j++) {
          const a = current[i]!;
          const b = current[j]!;
          if (lattice.flowsTo(a, b)) {
            current.splice(i, 1);
            changed = true;
            break outer;
          }
          if (lattice.flowsTo(b, a)) {
            current.splice(j, 1);
            changed = true;
            break outer;
          }
          const lub = lattice.join(a, b);
          if (lub !== undefined) {
            current.splice(j, 1);
            current[i] = lub;
            changed = true;
            break outer;
          }
        }
      }
    }

    // Deduplicate and sort for deterministic diagnostics.
    const unique = [...new Set(current)].sort();
    for (const lv of unique) {
      out.push({ lattice: latticeName, level: lv });
    }
  }

  return out;
}

function taintDominates(
  sup: TaintLevel,
  sub: TaintLevel,
  lattices: ReadonlyMap<string, SecurityLattice>,
): boolean {
  if (sub.levels.length === 0) return true;
  for (const s of sub.levels) {
    const covered = sup.levels.some((u) => {
      if (u.lattice !== s.lattice) return false;
      const lat = lattices.get(u.lattice);
      return lat ? lat.flowsTo(s.level, u.level) : s.level === u.level;
    });
    if (!covered) return false;
  }
  return true;
}

function joinTaint(
  a: TaintLevel,
  b: TaintLevel,
  lattices: ReadonlyMap<string, SecurityLattice>,
  bIsPc = false,
): TaintLevel {
  if (a.levels.length === 0 && b.levels.length === 0) return BOTTOM_TAINT;
  if (b.levels.length === 0) return a;
  if (a.levels.length === 0) {
    return bIsPc ? { levels: b.levels, implicit: true } : b;
  }

  const combined = reduceLevelRefs([...a.levels, ...b.levels], lattices);
  const pcAddedTaint = bIsPc && !taintDominates(a, b, lattices);
  const implicit = pcAddedTaint || (a.implicit && b.implicit);
  return { levels: combined, implicit };
}

function taintFlowsToLevel(
  actual: TaintLevel,
  target: LevelRef,
  lattices: ReadonlyMap<string, SecurityLattice>,
): boolean {
  if (actual.levels.length === 0) return true;
  const targetLattice = lattices.get(target.lattice);
  if (!targetLattice) return false;

  for (const src of actual.levels) {
    if (src.lattice !== target.lattice) return false;
    if (!targetLattice.flowsTo(src.level, target.level)) return false;
  }
  return true;
}

function showTaint(taint: TaintLevel): string {
  if (taint.levels.length === 0) return "Unclassified";
  if (taint.levels.length === 1) return taint.levels[0]!.level;
  return taint.levels.map((l) => l.level).join(" ⊔ ");
}

interface FnFlowSig {
  readonly name?: string | undefined;
  readonly params: readonly FlowType[];
  readonly ret: FlowType;
  /** True when the signature explicitly mentions Classified or a classified record in params/ret. */
  readonly hasExplicitClassification: boolean;
  /** True when the return type itself explicitly declares a Classified level or classified record. */
  readonly hasExplicitReturnClassification: boolean;
}

interface ClosureFlow {
  /**
   * Stable source-location identifier (e.g. `top:f@file:10:40` or `anon@file:55:80`)
   * so distinct closure objects allocated at the same AST node in loops/recursion
   * share one finite syntactic identity rather than keying on object identity.
   */
  readonly siteId: string;
  readonly name?: string | undefined;
  readonly params: readonly SExpr[];
  readonly body: readonly SExpr[];
  /**
   * Captured local environment for non-top-level closures (restricted to free
   * variables of `body` bound locally or shadowing `state.topEnv`). Top-level
   * closures (`isTopLevel: true`) resolve globals via `state.topEnv`.
   */
  readonly env: ReadonlyMap<string, FlowType>;
  /**
   * RFC 0039 Stage 2 — Rule 3 (Annotated and higher-order info-flow):
   * True for top-level `define` functions so they resolve mutual and forward
   * references against `state.topEnv` rather than a stale prefix snapshot.
   */
  readonly isTopLevel?: boolean | undefined;
}

/**
 * RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
 * Per-error-tag taint summary carried across effectful failure edges.
 * `payload` is the flow of the raised error value; `pc` is the implicit
 * control-flow taint at the `fail` site (so catching a secret-guarded failure
 * taints the handler body even if the error payload itself is constant).
 */
interface ErrorEntry {
  readonly payload: FlowType;
  readonly pc: TaintLevel;
}

type ErrorChannel = ReadonlyMap<string, ErrorEntry>;

interface FlowType {
  readonly taint: TaintLevel;
  readonly fields?: ReadonlyMap<string, FlowType> | undefined;
  /**
   * RFC 0039 Stage 2 — Rule 5 (Container and record-field flow precision):
   * Merged element flow for homogeneous collections (`List`, `Array`, `Ref`,
   * `Option`), preserving record field maps inside containers.
   */
  readonly elem?: FlowType | undefined;
  readonly fnSig?: FnFlowSig | undefined;
  /** Additional function signatures joined from multiple control-flow branches. */
  readonly extraFnSigs?: readonly FnFlowSig[] | undefined;
  readonly closure?: ClosureFlow | undefined;
  /** Additional closures joined from multiple control-flow branches. */
  readonly extraClosures?: readonly ClosureFlow[] | undefined;
  readonly typeName?: string | undefined;
  readonly payload?: readonly FlowType[] | undefined;
  /**
   * RFC 0039 Stage 2 — Rule 1 & Rule 5:
   * Per-constructor payload flows for `Option` (`Some`) and `Result` (`Ok`, `Err`)
   * so `match` arms unpack exact success vs. error payload flows.
   */
  readonly variantPayloads?: ReadonlyMap<string, FlowType> | undefined;
  /**
   * RFC 0039 Stage 2 — Rule 5 (Tagged ADT constructor precision):
   * Per-constructor argument-list flows for user-defined `(Tagged ...)` ADTs.
   * Tracking constructor identity separately from shallow tag `taint` allows a
   * `match` over a tagged union with mixed-level constructors (e.g. `PublicNote`
   * and `PrivateNote`) to route each variant's payload to its matching sink
   * without cross-tainting unreachable arms, while still tainting `taint` with
   * the enclosing `pc` whenever a constructor is chosen inside a secret branch.
   * Only retained when every joined branch has a known constructor set.
   */
  readonly ctorPayloads?: ReadonlyMap<string, readonly FlowType[]> | undefined;
  /**
   * RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
   * Error channel carried by an `Effect` expression, keyed by error tag
   * (or `"*"` for unknown error types).
   */
  readonly errors?: ErrorChannel | undefined;
  /**
   * RFC 0039 Stage 2 — Rule 6 (Mutable Ref cells):
   * Set of abstract cell IDs in `state.refStore` that this `Ref` value may alias.
   */
  readonly refIds?: readonly number[] | undefined;
  readonly isUnit?: boolean | undefined;
  /** True only for `BOTTOM_FLOW`, the initial lattice identity element of fixed-point iteration. */
  readonly isBottom?: true | undefined;
  /**
   * True when widening at `MAX_FLOW_VALUE_DEPTH` encountered a nested closure.
   * Invoking a value with `truncatedClosure: true` fails closed by emitting
   * `flow/analysis-limit` rather than silently skipping the un-analyzed body.
   */
  readonly truncatedClosure?: true | undefined;
}

const UNTAINTED: FlowType = { taint: BOTTOM_TAINT };
const UNTAINTED_UNIT: FlowType = { taint: BOTTOM_TAINT, isUnit: true };
const BOTTOM_FLOW: FlowType = { taint: BOTTOM_TAINT, isBottom: true };

/** Return all `FnFlowSig`s carried by `flow` (single signature plus any branch-joined alternatives). */
function allFnSigsOf(flow: FlowType): readonly FnFlowSig[] {
  if (!flow.fnSig && (!flow.extraFnSigs || flow.extraFnSigs.length === 0)) return [];
  if (!flow.extraFnSigs || flow.extraFnSigs.length === 0) return [flow.fnSig!];
  return flow.fnSig ? [flow.fnSig, ...flow.extraFnSigs] : flow.extraFnSigs;
}

/** Return all `ClosureFlow`s carried by `flow` (single closure plus any branch-joined alternatives). */
function allClosuresOf(flow: FlowType): readonly ClosureFlow[] {
  if (!flow.closure && (!flow.extraClosures || flow.extraClosures.length === 0)) return [];
  if (!flow.extraClosures || flow.extraClosures.length === 0) return [flow.closure!];
  return flow.closure ? [flow.closure, ...flow.extraClosures] : flow.extraClosures;
}

function scalarFlow(taint: TaintLevel): FlowType {
  return taint.levels.length === 0 ? UNTAINTED : { taint };
}

function withJoinedTaint(
  flow: FlowType,
  extra: TaintLevel,
  lattices: ReadonlyMap<string, SecurityLattice>,
  extraIsPc = false,
): FlowType {
  if (extra.levels.length === 0) return flow;
  const nextTaint = joinTaint(flow.taint, extra, lattices, extraIsPc);
  if (nextTaint === flow.taint) return flow;
  return { ...flow, taint: nextTaint };
}

/** Return `flow` with its `errors` channel cleared (used after errors are extracted or caught). */
function stripErrors(flow: FlowType): FlowType {
  if (!flow.errors) return flow;
  const { errors: _omitted, ...rest } = flow;
  return rest;
}

/**
 * RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
 * Join two error channels pointwise by error tag, merging payloads and joining
 * failure-site `pc` levels.
 */
function joinErrorChannels(
  a: ErrorChannel | undefined,
  b: ErrorChannel | undefined,
  lattices: ReadonlyMap<string, SecurityLattice>,
): ErrorChannel | undefined {
  if (!a || a.size === 0) return b;
  if (!b || b.size === 0) return a;
  const out = new Map<string, ErrorEntry>();
  const tags = new Set<string>([...a.keys(), ...b.keys()]);
  for (const tag of tags) {
    const ea = a.get(tag);
    const eb = b.get(tag);
    if (ea && eb) {
      out.set(tag, {
        payload: joinFlowTypes(ea.payload, eb.payload, lattices),
        pc: joinTaint(ea.pc, eb.pc, lattices, true),
      });
    } else {
      out.set(tag, (ea ?? eb)!);
    }
  }
  return out;
}

/** Compute the joined failure-site `pc` across all entries in an error channel. */
function maxErrorChannelPc(
  errors: ErrorChannel | undefined,
  lattices: ReadonlyMap<string, SecurityLattice>,
): TaintLevel {
  if (!errors || errors.size === 0) return BOTTOM_TAINT;
  let acc = BOTTOM_TAINT;
  for (const entry of errors.values()) {
    acc = joinTaint(acc, entry.pc, lattices, true);
  }
  return acc;
}

/** Compute the merged payload flow (joined with each entry's failure-site `pc`) across all errors. */
function allErrorChannelPayload(
  errors: ErrorChannel | undefined,
  lattices: ReadonlyMap<string, SecurityLattice>,
): FlowType {
  if (!errors || errors.size === 0) return UNTAINTED;
  let acc: FlowType | undefined;
  for (const entry of errors.values()) {
    const entryFlow = withJoinedTaint(entry.payload, entry.pc, lattices, true);
    acc = acc ? joinFlowTypes(acc, entryFlow, lattices) : entryFlow;
  }
  return acc ?? UNTAINTED;
}

function withErrors(
  flow: FlowType,
  errors: ErrorChannel | undefined,
  lattices: ReadonlyMap<string, SecurityLattice>,
): FlowType {
  if (!errors || errors.size === 0) return flow;
  const merged = joinErrorChannels(flow.errors, errors, lattices);
  return merged === flow.errors ? flow : { ...flow, errors: merged };
}

/**
 * Maximum nesting depth of structured `FlowType` values (record fields,
 * container elements/payloads, variant/constructor payloads, error payloads,
 * and non-top-level captured closure environments) before sound widening
 * collapses pure-data subtrees into `scalarFlow(deepTaintOf(sub))`.
 *
 * Why the abstract context space is finite:
 * Every widened `FlowType` has nesting depth <= `MAX_FLOW_VALUE_DEPTH` and
 * positional `payload` length <= `MAX_EXACT_PAYLOAD_LEN`. Its leaves are drawn
 * from finite syntactic sets fixed by the program:
 * - antichains over declared `state.lattices`,
 * - field keys, constructor/variant tags, and error tags occurring in source,
 * - allocation-site `refIds` (one ID per `(ref-make ...)` source location),
 * - declared `FnFlowSig` signatures, and
 * - closure `siteId`s (one per `(define ...)` / `(fn ...)` source location).
 * If widening ever reaches `MAX_FLOW_VALUE_DEPTH` on a subtree containing a
 * closure (such as recursive higher-order closure wrapping), it does NOT
 * silently drop the closure: it sets `truncatedClosure: true` so calling that
 * value fails closed with `flow/analysis-limit`.
 */
const MAX_FLOW_VALUE_DEPTH = 4;

/** Maximum positional vector length kept in `payload` before widening to `elem`. */
const MAX_EXACT_PAYLOAD_LEN = 8;

/**
 * Fail-closed bound on fixed-point iterations for one recursive SCC or `reduce`
 * fold. Monotonic joins over the finite widened lattice typically converge in
 * 2-3 iterations; reaching this cap reports `flow/analysis-limit`.
 */
const MAX_FIXED_POINT_ITERATIONS = 32;

/**
 * Fail-closed bound on total distinct memoized closure contexts analyzed in one
 * program. Guards against combinatorial context explosion; reaching it reports
 * `flow/analysis-limit` at the call site rather than skipping body analysis.
 */
const MAX_MEMOIZED_CALL_CONTEXTS = 10_000;

/** Canonical, order-independent serialization of a `TaintLevel`. */
function serializeTaintKey(taint: TaintLevel): string {
  if (taint.levels.length === 0) return "Unclassified";
  const levels = taint.levels
    .map((l) => `${l.lattice}:${l.level}`)
    .sort()
    .join("⊔");
  return taint.implicit ? `${levels}!` : levels;
}

/** Return true if `flow` directly or transitively contains any closure (or a truncated closure). */
function containsClosure(flow: FlowType, seen = new Set<FlowType>()): boolean {
  if (seen.has(flow)) return false;
  seen.add(flow);
  if (flow.truncatedClosure || flow.closure || (flow.extraClosures && flow.extraClosures.length > 0)) {
    return true;
  }
  if (flow.fields) {
    for (const f of flow.fields.values()) {
      if (containsClosure(f, seen)) return true;
    }
  }
  if (flow.elem && containsClosure(flow.elem, seen)) return true;
  if (flow.payload) {
    for (const p of flow.payload) {
      if (containsClosure(p, seen)) return true;
    }
  }
  if (flow.variantPayloads) {
    for (const v of flow.variantPayloads.values()) {
      if (containsClosure(v, seen)) return true;
    }
  }
  if (flow.ctorPayloads) {
    for (const args of flow.ctorPayloads.values()) {
      for (const arg of args) {
        if (containsClosure(arg, seen)) return true;
      }
    }
  }
  if (flow.errors) {
    for (const entry of flow.errors.values()) {
      if (containsClosure(entry.payload, seen)) return true;
    }
  }
  return false;
}

/** Collect all abstract `refIds` occurring anywhere inside `flow`. */
function collectDeepRefIds(
  flow: FlowType,
  out = new Set<number>(),
  seen = new Set<FlowType>(),
): readonly number[] | undefined {
  if (seen.has(flow)) return out.size > 0 ? [...out].sort((a, b) => a - b) : undefined;
  seen.add(flow);
  if (flow.refIds) {
    for (const id of flow.refIds) out.add(id);
  }
  if (flow.fields) {
    for (const f of flow.fields.values()) collectDeepRefIds(f, out, seen);
  }
  if (flow.elem) collectDeepRefIds(flow.elem, out, seen);
  if (flow.payload) {
    for (const p of flow.payload) collectDeepRefIds(p, out, seen);
  }
  if (flow.variantPayloads) {
    for (const v of flow.variantPayloads.values()) collectDeepRefIds(v, out, seen);
  }
  if (flow.ctorPayloads) {
    for (const args of flow.ctorPayloads.values()) {
      for (const arg of args) collectDeepRefIds(arg, out, seen);
    }
  }
  return out.size > 0 ? [...out].sort((a, b) => a - b) : undefined;
}

/**
 * Soundly widen `flow` to nesting depth `<= MAX_FLOW_VALUE_DEPTH` and positional
 * `payload` length `<= MAX_EXACT_PAYLOAD_LEN`.
 *
 * Pure data beyond `MAX_FLOW_VALUE_DEPTH` is collapsed to `deepTaintOf(flow)`
 * (an upper bound on every nested taint, preserving `refIds` and collapsed
 * `errors`). Top-level closures have no local capture environment and therefore
 * add zero nesting depth; non-top-level closures whose captured environment
 * would exceed `MAX_FLOW_VALUE_DEPTH` set `truncatedClosure: true` so invoking
 * them fails closed with `flow/analysis-limit`.
 */
function widenFlowType(
  flow: FlowType,
  lattices: ReadonlyMap<string, SecurityLattice>,
  depth = 0,
): FlowType {
  if (flow.isBottom) return flow;

  const isPlainScalar =
    !flow.fields &&
    !flow.elem &&
    !flow.payload &&
    !flow.variantPayloads &&
    !flow.ctorPayloads &&
    !flow.errors &&
    !flow.closure &&
    !flow.extraClosures &&
    !flow.fnSig &&
    !flow.extraFnSigs;
  if (isPlainScalar) return flow;

  if (depth >= MAX_FLOW_VALUE_DEPTH) {
    const deepTaint = deepTaintOf(flow, lattices);
    const refIds = collectDeepRefIds(flow);
    let collapsedErrors: Map<string, ErrorEntry> | undefined;
    if (flow.errors && flow.errors.size > 0) {
      collapsedErrors = new Map();
      for (const [tag, entry] of flow.errors) {
        collapsedErrors.set(tag, {
          payload: scalarFlow(deepTaintOf(entry.payload, lattices)),
          pc: entry.pc,
        });
      }
    }
    // Keep top-level closures (they have no local capture environment); flag any
    // non-top-level or nested closure as truncated so calling it fails closed.
    const topClosures = allClosuresOf(flow).filter((cl) => cl.isTopLevel);
    const hasNonTopClosure =
      Boolean(flow.truncatedClosure) ||
      allClosuresOf(flow).some((cl) => !cl.isTopLevel) ||
      containsClosure({ ...flow, closure: undefined, extraClosures: undefined });

    return {
      taint: deepTaint,
      ...(collapsedErrors ? { errors: collapsedErrors } : {}),
      ...(refIds ? { refIds } : {}),
      ...(flow.fnSig ? { fnSig: flow.fnSig } : {}),
      ...(flow.extraFnSigs ? { extraFnSigs: flow.extraFnSigs } : {}),
      ...(topClosures.length > 0 ? { closure: topClosures[0]! } : {}),
      ...(topClosures.length > 1 ? { extraClosures: topClosures.slice(1) } : {}),
      ...(hasNonTopClosure ? { truncatedClosure: true as const } : {}),
      ...(flow.typeName ? { typeName: flow.typeName } : {}),
      ...(flow.isUnit ? { isUnit: true } : {}),
    };
  }

  let changed = false;

  let fields = flow.fields;
  if (flow.fields && flow.fields.size > 0) {
    const nextFields = new Map<string, FlowType>();
    let fieldsChanged = false;
    for (const [k, v] of flow.fields) {
      const nv = widenFlowType(v, lattices, depth + 1);
      if (nv !== v) fieldsChanged = true;
      nextFields.set(k, nv);
    }
    if (fieldsChanged) {
      fields = nextFields;
      changed = true;
    }
  }

  let elem = flow.elem;
  if (flow.elem) {
    const nextElem = widenFlowType(flow.elem, lattices, depth + 1);
    if (nextElem !== flow.elem) {
      elem = nextElem;
      changed = true;
    }
  }

  let payload = flow.payload;
  if (flow.payload) {
    if (flow.payload.length > MAX_EXACT_PAYLOAD_LEN) {
      let merged = elem;
      for (const p of flow.payload) {
        const wp = widenFlowType(p, lattices, depth + 1);
        merged = merged ? joinFlowTypes(merged, wp, lattices) : wp;
      }
      elem = merged;
      payload = undefined;
      changed = true;
    } else {
      let payloadChanged = false;
      const nextPayload = flow.payload.map((p) => {
        const wp = widenFlowType(p, lattices, depth + 1);
        if (wp !== p) payloadChanged = true;
        return wp;
      });
      if (payloadChanged) {
        payload = nextPayload;
        changed = true;
      }
    }
  }

  let variantPayloads = flow.variantPayloads;
  if (flow.variantPayloads && flow.variantPayloads.size > 0) {
    const nextVariants = new Map<string, FlowType>();
    let variantsChanged = false;
    for (const [tag, v] of flow.variantPayloads) {
      const nv = widenFlowType(v, lattices, depth + 1);
      if (nv !== v) variantsChanged = true;
      nextVariants.set(tag, nv);
    }
    if (variantsChanged) {
      variantPayloads = nextVariants;
      changed = true;
    }
  }

  let ctorPayloads = flow.ctorPayloads;
  if (flow.ctorPayloads && flow.ctorPayloads.size > 0) {
    const nextCtors = new Map<string, readonly FlowType[]>();
    let ctorsChanged = false;
    for (const [tag, args] of flow.ctorPayloads) {
      let argsChanged = false;
      const nextArgs = args.map((a) => {
        const na = widenFlowType(a, lattices, depth + 1);
        if (na !== a) argsChanged = true;
        return na;
      });
      if (argsChanged) ctorsChanged = true;
      nextCtors.set(tag, argsChanged ? nextArgs : args);
    }
    if (ctorsChanged) {
      ctorPayloads = nextCtors;
      changed = true;
    }
  }

  let errors = flow.errors;
  if (flow.errors && flow.errors.size > 0) {
    const nextErrors = new Map<string, ErrorEntry>();
    let errorsChanged = false;
    for (const [tag, entry] of flow.errors) {
      const nextPayload = widenFlowType(entry.payload, lattices, depth + 1);
      if (nextPayload !== entry.payload) errorsChanged = true;
      nextErrors.set(tag, { payload: nextPayload, pc: entry.pc });
    }
    if (errorsChanged) {
      errors = nextErrors;
      changed = true;
    }
  }

  const widenClosure = (cl: ClosureFlow): ClosureFlow => {
    if (cl.isTopLevel || cl.env.size === 0) return cl;
    const nextEnv = new Map<string, FlowType>();
    let envChanged = false;
    for (const [k, v] of cl.env) {
      const nv = widenFlowType(v, lattices, depth + 1);
      if (nv !== v) envChanged = true;
      nextEnv.set(k, nv);
    }
    return envChanged ? { ...cl, env: nextEnv } : cl;
  };

  let closure = flow.closure;
  if (flow.closure) {
    const nextClosure = widenClosure(flow.closure);
    if (nextClosure !== flow.closure) {
      closure = nextClosure;
      changed = true;
    }
  }

  let extraClosures = flow.extraClosures;
  if (flow.extraClosures && flow.extraClosures.length > 0) {
    let extraChanged = false;
    const nextExtra = flow.extraClosures.map((cl) => {
      const ncl = widenClosure(cl);
      if (ncl !== cl) extraChanged = true;
      return ncl;
    });
    if (extraChanged) {
      extraClosures = nextExtra;
      changed = true;
    }
  }

  if (!changed) return flow;
  return {
    taint: flow.taint,
    ...(fields ? { fields } : {}),
    ...(elem ? { elem } : {}),
    ...(payload ? { payload } : {}),
    ...(variantPayloads ? { variantPayloads } : {}),
    ...(ctorPayloads ? { ctorPayloads } : {}),
    ...(errors ? { errors } : {}),
    ...(flow.refIds ? { refIds: flow.refIds } : {}),
    ...(flow.fnSig ? { fnSig: flow.fnSig } : {}),
    ...(flow.extraFnSigs ? { extraFnSigs: flow.extraFnSigs } : {}),
    ...(closure ? { closure } : {}),
    ...(extraClosures ? { extraClosures } : {}),
    ...(flow.typeName ? { typeName: flow.typeName } : {}),
    ...(flow.isUnit ? { isUnit: true } : {}),
    ...(flow.truncatedClosure ? { truncatedClosure: true as const } : {}),
  };
}

/**
 * Injective canonical serialization of a `ClosureFlow` keyed by its AST
 * `siteId` plus (for non-top-level closures) its captured free-variable flows.
 */
function serializeClosureKey(
  cl: ClosureFlow,
  lattices: ReadonlyMap<string, SecurityLattice>,
): string {
  if (cl.isTopLevel || cl.env.size === 0) return cl.siteId;
  const envEntries = [...cl.env.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${serializeFlowKey(v, lattices)}`)
    .join(",");
  return `${cl.siteId}{${envEntries}}`;
}

/** Injective canonical serialization of a `FnFlowSig`. */
function serializeFnSigKey(
  sig: FnFlowSig,
  lattices: ReadonlyMap<string, SecurityLattice>,
): string {
  const params = sig.params.map((p) => serializeFlowKey(p, lattices)).join(",");
  return `${sig.name ?? ""}:${sig.hasExplicitReturnClassification ? 1 : 0}:(${params})->${serializeFlowKey(sig.ret, lattices)}`;
}

/**
 * Exact (injective) canonical key for a widened `FlowType`.
 * Because every `FlowType` entering or leaving `invokeClosureFlow` is first
 * passed through `widenFlowType`, two widened `FlowType`s share a key iff they
 * have identical abstract semantics (zero hash-collision false negatives).
 */
function serializeFlowKey(
  flow: FlowType,
  lattices: ReadonlyMap<string, SecurityLattice>,
): string {
  if (flow.isBottom) return "⊥";
  const parts: string[] = [serializeTaintKey(flow.taint)];
  if (flow.isUnit) parts.push("U");
  if (flow.typeName) parts.push(`T:${flow.typeName}`);
  if (flow.truncatedClosure) parts.push("TC");
  if (flow.refIds && flow.refIds.length > 0) {
    parts.push(`R:${[...flow.refIds].sort((a, b) => a - b).join(",")}`);
  }
  const sigs = allFnSigsOf(flow);
  if (sigs.length > 0) {
    parts.push(`S:[${sigs.map((s) => serializeFnSigKey(s, lattices)).sort().join("|")}]`);
  }
  const closures = allClosuresOf(flow);
  if (closures.length > 0) {
    parts.push(`CL:[${closures.map((c) => serializeClosureKey(c, lattices)).sort().join("|")}]`);
  }
  if (flow.fields && flow.fields.size > 0) {
    const fStr = [...flow.fields.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${serializeFlowKey(v, lattices)}`)
      .join(",");
    parts.push(`F:{${fStr}}`);
  }
  if (flow.elem) {
    parts.push(`E:(${serializeFlowKey(flow.elem, lattices)})`);
  }
  if (flow.payload && flow.payload.length > 0) {
    parts.push(`P:[${flow.payload.map((p) => serializeFlowKey(p, lattices)).join(",")}]`);
  }
  if (flow.variantPayloads && flow.variantPayloads.size > 0) {
    const vStr = [...flow.variantPayloads.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${serializeFlowKey(v, lattices)}`)
      .join(",");
    parts.push(`V:{${vStr}}`);
  }
  if (flow.ctorPayloads && flow.ctorPayloads.size > 0) {
    const cStr = [...flow.ctorPayloads.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, args]) => `${k}=(${args.map((a) => serializeFlowKey(a, lattices)).join(",")})`)
      .join(",");
    parts.push(`C:{${cStr}}`);
  }
  if (flow.errors && flow.errors.size > 0) {
    const eStr = [...flow.errors.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, entry]) => `${k}@${serializeTaintKey(entry.pc)}=${serializeFlowKey(entry.payload, lattices)}`)
      .join(",");
    parts.push(`ERR:{${eStr}}`);
  }
  return parts.join("|");
}

function joinFlowTypes(
  a: FlowType,
  b: FlowType,
  lattices: ReadonlyMap<string, SecurityLattice>,
): FlowType {
  if (a.isBottom) return b;
  if (b.isBottom) return a;

  const taint = joinTaint(a.taint, b.taint, lattices);

  let fields: Map<string, FlowType> | undefined;
  if (a.fields || b.fields) {
    fields = new Map();
    const keys = new Set<string>([
      ...(a.fields?.keys() ?? []),
      ...(b.fields?.keys() ?? []),
    ]);
    for (const k of keys) {
      const fa = a.fields?.get(k);
      const fb = b.fields?.get(k);
      if (fa && fb) {
        fields.set(k, joinFlowTypes(fa, fb, lattices));
      } else if (fa) {
        fields.set(k, withJoinedTaint(fa, b.taint, lattices));
      } else if (fb) {
        fields.set(k, withJoinedTaint(fb, a.taint, lattices));
      }
    }
  }

  let elem: FlowType | undefined;
  if (a.elem && b.elem) {
    elem = joinFlowTypes(a.elem, b.elem, lattices);
  } else if (a.elem) {
    elem = withJoinedTaint(a.elem, b.taint, lattices);
  } else if (b.elem) {
    elem = withJoinedTaint(b.elem, a.taint, lattices);
  }

  let payload: FlowType[] | undefined;
  if (
    a.payload &&
    b.payload &&
    a.payload.length === b.payload.length &&
    a.payload.length <= MAX_EXACT_PAYLOAD_LEN
  ) {
    payload = a.payload.map((pa, idx) => joinFlowTypes(pa, b.payload![idx]!, lattices));
  }

  let variantPayloads: Map<string, FlowType> | undefined;
  if (a.variantPayloads || b.variantPayloads) {
    variantPayloads = new Map();
    const tags = new Set<string>([
      ...(a.variantPayloads?.keys() ?? []),
      ...(b.variantPayloads?.keys() ?? []),
    ]);
    const aDeep = a.variantPayloads ? undefined : deepTaintOf(a, lattices);
    const bDeep = b.variantPayloads ? undefined : deepTaintOf(b, lattices);
    for (const tag of tags) {
      const va = a.variantPayloads?.get(tag);
      const vb = b.variantPayloads?.get(tag);
      if (va && vb) {
        variantPayloads.set(tag, joinFlowTypes(va, vb, lattices));
      } else if (va) {
        variantPayloads.set(tag, bDeep ? withJoinedTaint(va, bDeep, lattices) : va);
      } else if (vb) {
        variantPayloads.set(tag, aDeep ? withJoinedTaint(vb, aDeep, lattices) : vb);
      }
    }
  }

  // Only retain closed constructor sets (`ctorPayloads`) when BOTH branches
  // have known constructor identities; joining a known constructor with an
  // opaque/external ADT value widens `ctorPayloads` to `undefined` so `match`
  // checks all arms soundly.
  let ctorPayloads: Map<string, readonly FlowType[]> | undefined;
  if (a.ctorPayloads && b.ctorPayloads) {
    ctorPayloads = new Map();
    const tags = new Set<string>([
      ...a.ctorPayloads.keys(),
      ...b.ctorPayloads.keys(),
    ]);
    for (const tag of tags) {
      const ca = a.ctorPayloads.get(tag);
      const cb = b.ctorPayloads.get(tag);
      if (ca && cb && ca.length === cb.length) {
        ctorPayloads.set(
          tag,
          ca.map((pa, idx) => joinFlowTypes(pa, cb[idx]!, lattices)),
        );
      } else if (ca) {
        ctorPayloads.set(tag, ca);
      } else if (cb) {
        ctorPayloads.set(tag, cb);
      }
    }
  }

  const errors = joinErrorChannels(a.errors, b.errors, lattices);

  // RFC 0039 Stage 2 — Rule 6 (Mutable Ref cells):
  // Joining two branches that may return different Ref cells unions their cell
  // identity sets so subsequent reads/writes conservatively account for both.
  const refIds =
    a.refIds || b.refIds
      ? [...new Set([...(a.refIds ?? []), ...(b.refIds ?? [])])].sort((x, y) => x - y)
      : undefined;

  // Preserve ALL function signatures and closures across branches (deduplicated)
  // so calling a branch-selected function like `(if flag publish id)` checks
  // every reachable callee's sinks and parameter expectations.
  const combinedSigs: FnFlowSig[] = [];
  const seenSigKeys = new Set<string>();
  for (const sig of [...allFnSigsOf(a), ...allFnSigsOf(b)]) {
    const k = serializeFnSigKey(sig, lattices);
    if (!seenSigKeys.has(k)) {
      seenSigKeys.add(k);
      combinedSigs.push(sig);
    }
  }

  const combinedClosures: ClosureFlow[] = [];
  const seenClosureKeys = new Set<string>();
  for (const cl of [...allClosuresOf(a), ...allClosuresOf(b)]) {
    const k = serializeClosureKey(cl, lattices);
    if (!seenClosureKeys.has(k)) {
      seenClosureKeys.add(k);
      combinedClosures.push(cl);
    }
  }

  const truncatedClosure = a.truncatedClosure || b.truncatedClosure ? (true as const) : undefined;

  return {
    taint,
    ...(fields ? { fields } : {}),
    ...(elem ? { elem } : {}),
    ...(payload ? { payload } : {}),
    ...(variantPayloads ? { variantPayloads } : {}),
    ...(ctorPayloads ? { ctorPayloads } : {}),
    ...(errors ? { errors } : {}),
    ...(refIds ? { refIds } : {}),
    ...(combinedSigs.length > 0 ? { fnSig: combinedSigs[0]! } : {}),
    ...(combinedSigs.length > 1 ? { extraFnSigs: combinedSigs.slice(1) } : {}),
    ...(combinedClosures.length > 0 ? { closure: combinedClosures[0]! } : {}),
    ...(combinedClosures.length > 1 ? { extraClosures: combinedClosures.slice(1) } : {}),
    ...(truncatedClosure ? { truncatedClosure } : {}),
    ...(a.typeName && a.typeName === b.typeName ? { typeName: a.typeName } : {}),
    ...(a.isUnit && b.isUnit ? { isUnit: true } : {}),
  };
}

/**
 * RFC 0039 Stage 2 — Rule 3 (Annotated and higher-order info-flow):
 * Combine an actual call-site/expression `FlowType` with a declared annotation
 * `FlowType`. Joins taints, record fields, and element flows while preserving
 * `actual`'s runtime structural metadata (`closure`, `refIds`, `payload`,
 * `variantPayloads`, `errors`) and filling `fnSig` / `typeName` from `declared`
 * when absent on `actual`.
 */
function mergeAnnotatedFlow(
  actual: FlowType,
  declared: FlowType,
  lattices: ReadonlyMap<string, SecurityLattice>,
): FlowType {
  const taint = joinTaint(actual.taint, declared.taint, lattices);

  let fields: Map<string, FlowType> | undefined;
  if (actual.fields || declared.fields) {
    fields = new Map();
    const keys = new Set<string>([
      ...(actual.fields?.keys() ?? []),
      ...(declared.fields?.keys() ?? []),
    ]);
    for (const k of keys) {
      const fa = actual.fields?.get(k);
      const fd = declared.fields?.get(k);
      if (fa && fd) {
        fields.set(k, mergeAnnotatedFlow(fa, fd, lattices));
      } else if (fa) {
        fields.set(k, withJoinedTaint(fa, declared.taint, lattices));
      } else if (fd) {
        fields.set(k, withJoinedTaint(fd, actual.taint, lattices));
      }
    }
  }

  let elem: FlowType | undefined;
  if (actual.elem && declared.elem) {
    elem = mergeAnnotatedFlow(actual.elem, declared.elem, lattices);
  } else if (actual.elem) {
    elem = withJoinedTaint(actual.elem, declared.taint, lattices);
  } else if (declared.elem) {
    elem = withJoinedTaint(declared.elem, actual.taint, lattices);
  }

  const payload = actual.payload ?? declared.payload;
  const variantPayloads = actual.variantPayloads ?? declared.variantPayloads;
  const ctorPayloads = actual.ctorPayloads ?? declared.ctorPayloads;
  const errors = actual.errors ?? declared.errors;
  const fnSig = actual.fnSig ?? declared.fnSig;
  const extraFnSigs = actual.extraFnSigs ?? declared.extraFnSigs;
  const typeName = actual.typeName ?? declared.typeName;

  return {
    taint,
    ...(fields ? { fields } : {}),
    ...(elem ? { elem } : {}),
    ...(payload ? { payload } : {}),
    ...(variantPayloads ? { variantPayloads } : {}),
    ...(ctorPayloads ? { ctorPayloads } : {}),
    ...(errors ? { errors } : {}),
    ...(actual.refIds ? { refIds: actual.refIds } : {}),
    ...(fnSig ? { fnSig } : {}),
    ...(extraFnSigs ? { extraFnSigs } : {}),
    ...(actual.closure ? { closure: actual.closure } : {}),
    ...(actual.extraClosures ? { extraClosures: actual.extraClosures } : {}),
    ...(actual.truncatedClosure ? { truncatedClosure: true as const } : {}),
    ...(typeName ? { typeName } : {}),
    ...(actual.isUnit && declared.isUnit ? { isUnit: true } : {}),
  };
}

/**
 * RFC 0039 Stage 2 — Rule 5 (Container and record-field flow precision):
 * Extract the merged element `FlowType` of a collection (preserving record field
 * maps when elements are records), joined with the container's own taint.
 */
function elementFlowOf(
  container: FlowType,
  lattices: ReadonlyMap<string, SecurityLattice>,
): FlowType {
  if (container.elem) {
    return withJoinedTaint(container.elem, container.taint, lattices, container.taint.implicit);
  }
  if (container.payload && container.payload.length > 0) {
    let acc = container.payload[0]!;
    for (let i = 1; i < container.payload.length; i++) {
      acc = joinFlowTypes(acc, container.payload[i]!, lattices);
    }
    return withJoinedTaint(acc, container.taint, lattices, container.taint.implicit);
  }
  return scalarFlow(deepTaintOf(container, lattices));
}

function lookupFieldFlow(
  rec: FlowType,
  fieldKey: string,
  lattices: ReadonlyMap<string, SecurityLattice>,
  resolvedTypes?: ReadonlyMap<string, FlowType>,
): FlowType {
  const key = normalizeFieldKey(fieldKey);
  const fieldFlow =
    rec.fields?.get(key) ??
    (rec.typeName ? resolvedTypes?.get(rec.typeName)?.fields?.get(key) : undefined);
  if (!fieldFlow) return scalarFlow(rec.taint);
  return withJoinedTaint(fieldFlow, rec.taint, lattices, rec.taint.implicit);
}

/** Collect maximum taint contained anywhere inside a FlowType (including record fields / elements / payloads / variants). */
function deepTaintOf(
  flow: FlowType,
  lattices: ReadonlyMap<string, SecurityLattice>,
  seen = new Set<FlowType>(),
): TaintLevel {
  if (seen.has(flow)) return BOTTOM_TAINT;
  seen.add(flow);
  let acc = flow.taint;
  if (flow.fields) {
    for (const f of flow.fields.values()) {
      acc = joinTaint(acc, deepTaintOf(f, lattices, seen), lattices);
    }
  }
  if (flow.elem) {
    acc = joinTaint(acc, deepTaintOf(flow.elem, lattices, seen), lattices);
  }
  if (flow.payload) {
    for (const p of flow.payload) {
      acc = joinTaint(acc, deepTaintOf(p, lattices, seen), lattices);
    }
  }
  if (flow.variantPayloads) {
    for (const v of flow.variantPayloads.values()) {
      acc = joinTaint(acc, deepTaintOf(v, lattices, seen), lattices);
    }
  }
  if (flow.ctorPayloads) {
    for (const args of flow.ctorPayloads.values()) {
      for (const arg of args) {
        acc = joinTaint(acc, deepTaintOf(arg, lattices, seen), lattices);
      }
    }
  }
  return acc;
}

function hasAnyClassification(flow: FlowType, seen = new Set<FlowType>()): boolean {
  if (seen.has(flow)) return false;
  seen.add(flow);
  if (flow.taint.levels.length > 0) return true;
  if (allFnSigsOf(flow).some((s) => s.hasExplicitClassification)) return true;
  if (flow.fields) {
    for (const f of flow.fields.values()) {
      if (hasAnyClassification(f, seen)) return true;
    }
  }
  if (flow.elem && hasAnyClassification(flow.elem, seen)) return true;
  if (flow.payload) {
    for (const p of flow.payload) {
      if (hasAnyClassification(p, seen)) return true;
    }
  }
  if (flow.variantPayloads) {
    for (const v of flow.variantPayloads.values()) {
      if (hasAnyClassification(v, seen)) return true;
    }
  }
  if (flow.ctorPayloads) {
    for (const args of flow.ctorPayloads.values()) {
      for (const arg of args) {
        if (hasAnyClassification(arg, seen)) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Checker Context & Type Expression Resolution
// ---------------------------------------------------------------------------

/**
 * Active call-stack frame for SCC-aware Kleene fixed-point iteration in
 * `invokeClosureFlow`.
 *
 * When a recursive or mutually recursive call re-enters an already-active
 * `callKey`, it returns `approx` (starting from `BOTTOM_FLOW`), sets
 * `touchedByCycle = true` on the cycle head, and lowers `minCycleDepDepth` on
 * every intermediate frame so intermediate SCC members do not cache stale
 * partial results into `state.callMemo` before the enclosing cycle converges.
 */
interface ActiveCallFrame {
  readonly callKey: string;
  readonly stackDepth: number;
  approx: FlowType;
  touchedByCycle: boolean;
  minCycleDepDepth: number;
}

interface CheckerState {
  readonly lattices: Map<string, SecurityLattice>;
  readonly levelIndex: Map<string, LevelRef>;
  readonly typeDefs: Map<string, SExpr>;
  readonly resolvedTypes: Map<string, FlowType>;
  /** RFC 0039 Stage 2 — Rule 1: Declared `(error Name Payload)` / `(__error ...)` schemas. */
  readonly errorDefs: Map<string, FlowType>;
  readonly constructors: Map<string, FnFlowSig>;
  readonly annotations: Map<string, FlowType>;
  /**
   * RFC 0039 Stage 2 — Rule 6 (Mutable Ref cells):
   * Abstract heap mapping each `(ref-make ...)` allocation-site ID to the
   * monotonic join of all values (and write-site `pc`s) ever written into that
   * cell. Keying cell IDs by source allocation site (`refSiteIds`) keeps the
   * abstract heap finite even when `ref-make` runs inside recursion:
   * - Distinct `(ref-make ...)` expressions get distinct IDs so independent
   *   cells (`pub-cell` vs `pii-cell`) never alias.
   * - Copying a ref variable preserves `refIds`; joining control-flow branches
   *   unions `refIds` (may-alias set).
   * - Writes (`ref-set` / `ref-update`) perform monotonic weak updates across
   *   every ID in `refIds`, joining the written value and write-site `pc`
   *   (`join(pc, ref.taint)`). Whenever a cell's widened flow grows,
   *   `refStoreEpoch` is incremented and `callMemo` is cleared so subsequent
   *   calls observe the updated heap.
   */
  readonly refStore: Map<number, FlowType>;
  readonly refSiteIds: Map<string, number>;
  nextRefId: number;
  refStoreEpoch: number;
  readonly diagnostics: InfoFlowDiagnostic[];
  readonly diagKeys: Set<string>;
  /**
   * RFC 0039 Stage 2 — Rule 3 (Memoized context-sensitive closure analysis):
   * - `activeCalls` / `callStack`: currently-executing call frames for SCC
   *   fixed-point iteration without any call-stack depth cap.
   * - `callMemo`: finalized fixed-point results keyed by exact widened context
   *   `(closureSite+capturedEnv, sig, callPc, argFlows)`. Invalidated whenever
   *   `refStore` or `topEnv` changes so cached results are always sound.
   */
  readonly activeCalls: Map<string, ActiveCallFrame>;
  readonly callStack: ActiveCallFrame[];
  readonly callMemo: Map<string, FlowType>;
  /** Shared top-level environment referenced by top-level `ClosureFlow`s. */
  readonly topEnv: Map<string, FlowType>;
}

/** Emit a fail-closed `flow/analysis-limit` diagnostic whenever an analysis safety bound is reached. */
function emitAnalysisLimit(
  state: CheckerState,
  span: Span,
  targetName: string | undefined,
  reason: string,
): void {
  const target = targetName ? ` for '${targetName}'` : "";
  pushDiagnostic(state, {
    code: "flow/analysis-limit",
    severity: "error",
    span,
    sinkName: targetName,
    message:
      `Information-flow analysis could not complete${target}: ${reason}. ` +
      `Add explicit (Classified ...) type annotations at intermediate boundaries or simplify mutually recursive higher-order flow.`,
  });
}

/** Monotonically join `written` into abstract Ref cell `refId`, invalidating `callMemo` if the cell grew. */
function updateRefCell(state: CheckerState, refId: number, written: FlowType): void {
  const prev = state.refStore.get(refId);
  const next = prev
    ? widenFlowType(joinFlowTypes(prev, written, state.lattices), state.lattices)
    : widenFlowType(written, state.lattices);
  if (!prev || serializeFlowKey(next, state.lattices) !== serializeFlowKey(prev, state.lattices)) {
    state.refStore.set(refId, next);
    state.refStoreEpoch++;
    state.callMemo.clear();
  }
}

/** Emit a diagnostic once, deduplicating identical code/span/level/sink reports across closure call sites. */
function pushDiagnostic(state: CheckerState, diag: InfoFlowDiagnostic): void {
  const key = [
    diag.code,
    diag.span.sourceId ?? "",
    `${diag.span.start}:${diag.span.end}`,
    diag.actualLevel ?? "",
    diag.expectedLevel ?? "",
    diag.sinkName ?? "",
  ].join("|");
  if (!state.diagKeys.has(key)) {
    state.diagKeys.add(key);
    state.diagnostics.push(diag);
  }
}

function registerLattice(state: CheckerState, lattice: SecurityLattice): void {
  state.lattices.set(lattice.name, lattice);
  for (const level of lattice.levels) {
    state.levelIndex.set(level, { lattice: lattice.name, level });
  }
}

function resolveTypeSExpr(
  state: CheckerState,
  expr: SExpr,
  visitingTypes: Set<string> = new Set(),
): FlowType {
  // Symbol: primitive, type variable, or named type/record alias
  if (expr._tag === "Sym") {
    if (expr.name === "Unit" || expr.name === "Nil") return UNTAINTED_UNIT;
    const cached = state.resolvedTypes.get(expr.name);
    if (cached) return cached;
    const rawDef = state.typeDefs.get(expr.name);
    if (rawDef) {
      if (visitingTypes.has(expr.name)) {
        // Keep `typeName` on recursive self-references so `lookupFieldFlow`
        // can resolve field classifications from `state.resolvedTypes` on
        // nested accesses (e.g., `node.next.ssn`) without cyclic FlowTypes.
        return { taint: BOTTOM_TAINT, typeName: expr.name };
      }
      visitingTypes.add(expr.name);
      const resolved = resolveTypeSExpr(state, rawDef, visitingTypes);
      const named: FlowType = { ...resolved, typeName: expr.name };
      state.resolvedTypes.set(expr.name, named);
      visitingTypes.delete(expr.name);
      return named;
    }
    return UNTAINTED;
  }

  // Record type map: {:name (Classified String Internal) :ssn (Classified String PII)}
  if (expr._tag === "Map") {
    const fields = new Map<string, FlowType>();
    for (const [k, v] of expr.pairs) {
      const key = mapKeyName(k);
      if (!key || key === ":*") continue;
      fields.set(key, resolveTypeSExpr(state, v, visitingTypes));
    }
    return { taint: BOTTOM_TAINT, fields };
  }

  // Vector record syntax: [(name (Classified String Internal)) ...]
  if (expr._tag === "Vector") {
    const fields = new Map<string, FlowType>();
    for (const item of expr.items) {
      if (item._tag === "List" && item.items.length === 2 && item.items[0]?._tag === "Sym") {
        fields.set(
          normalizeFieldKey(item.items[0].name),
          resolveTypeSExpr(state, item.items[1]!, visitingTypes),
        );
      }
    }
    return fields.size > 0 ? { taint: BOTTOM_TAINT, fields } : UNTAINTED;
  }

  if (expr._tag !== "List" || expr.items.length === 0) return UNTAINTED;

  const head = headSym(expr);
  if (!head) return UNTAINTED;

  // Lowered struct / field list syntax: (Struct (field :a T) ...) or (:fields [a T] ...)
  if (head === "Struct" || head === ":fields") {
    const fields = new Map<string, FlowType>();
    for (let i = 1; i < expr.items.length; i++) {
      const f = expr.items[i]!;
      if (f._tag === "List" && headSym(f) === "field" && f.items.length >= 3) {
        const key = mapKeyName(f.items[1]!);
        if (key) fields.set(key, resolveTypeSExpr(state, f.items[2]!, visitingTypes));
      } else if (f._tag === "Vector" && f.items.length >= 2) {
        const key = mapKeyName(f.items[0]!);
        if (key) fields.set(key, resolveTypeSExpr(state, f.items[1]!, visitingTypes));
      }
    }
    return { taint: BOTTOM_TAINT, fields };
  }

  // (Classified T Level)
  if (head === "Classified") {
    if (expr.items.length !== 3) {
      pushDiagnostic(state, {
        code: "flow/unknown-level",
        severity: "error",
        span: spanOf(expr),
        message: "(Classified T Level) expects a base type and a security level symbol.",
      });
      return UNTAINTED;
    }
    const baseFlow = resolveTypeSExpr(state, expr.items[1]!, visitingTypes);
    const levelExpr = expr.items[2]!;
    if (levelExpr._tag !== "Sym") {
      pushDiagnostic(state, {
        code: "flow/unknown-level",
        severity: "error",
        span: spanOf(levelExpr),
        message: "Security level in (Classified T Level) must be a symbol.",
      });
      return baseFlow;
    }
    const levelRef = state.levelIndex.get(levelExpr.name);
    if (!levelRef) {
      pushDiagnostic(state, {
        code: "flow/unknown-level",
        severity: "error",
        span: spanOf(levelExpr),
        actualLevel: levelExpr.name,
        message: `Unknown security level '${levelExpr.name}' in (Classified ...). Declare it in a (lattice ...) form first.`,
      });
      return baseFlow;
    }
    return withJoinedTaint(baseFlow, singleTaint(levelRef), state.lattices);
  }

  // RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
  // (Effect SuccessType [Errors] [Requirements]) -> unwrap SuccessType and attach
  // any declared error schemas with explicit classifications to the error channel.
  if (head === "Effect" && expr.items.length >= 2) {
    const okFlow = resolveTypeSExpr(state, expr.items[1]!, visitingTypes);
    const errVec = expr.items[2];
    if (errVec?._tag === "Vector") {
      const errors = new Map<string, ErrorEntry>();
      for (const item of errVec.items) {
        if (item._tag !== "Sym") continue;
        const errSchema = state.errorDefs.get(item.name);
        if (errSchema && hasAnyClassification(errSchema)) {
          errors.set(item.name, { payload: errSchema, pc: BOTTOM_TAINT });
        }
      }
      if (errors.size > 0) {
        return { ...okFlow, errors };
      }
    }
    return okFlow;
  }

  // Function type: (-> P1 P2 ... Ret)
  if (head === "->" && expr.items.length >= 2) {
    const paramExprs = expr.items.slice(1, -1);
    const retExpr = expr.items[expr.items.length - 1]!;
    const params = paramExprs.map((p) => resolveTypeSExpr(state, p, visitingTypes));
    const ret = resolveTypeSExpr(state, retExpr, visitingTypes);
    const hasExplicitReturnClassification = hasAnyClassification(ret);
    const hasExplicitClassification =
      hasExplicitReturnClassification || params.some((p) => hasAnyClassification(p));
    return {
      taint: BOTTOM_TAINT,
      fnSig: {
        params,
        ret,
        hasExplicitClassification,
        hasExplicitReturnClassification,
      },
    };
  }

  // RFC 0039 Stage 2 — Rule 5 & Rule 6 (Container and Ref element types):
  // Preserve structured element flow (including record field maps) for List,
  // Array, Ref, Stream, Option, and Result type expressions.
  if (
    (head === "List" || head === "Array" || head === "Ref" || head === "Stream") &&
    expr.items.length >= 2
  ) {
    const elemFlow = resolveTypeSExpr(state, expr.items[1]!, visitingTypes);
    return hasAnyClassification(elemFlow) ? { taint: BOTTOM_TAINT, elem: elemFlow } : UNTAINTED;
  }

  if (head === "Option" && expr.items.length === 2) {
    const inner = resolveTypeSExpr(state, expr.items[1]!, visitingTypes);
    if (hasAnyClassification(inner)) {
      return {
        taint: BOTTOM_TAINT,
        elem: inner,
        payload: [inner],
        variantPayloads: new Map([["Some", inner]]),
      };
    }
    return UNTAINTED;
  }

  if (head === "Result" && expr.items.length === 3) {
    const okFlow = resolveTypeSExpr(state, expr.items[1]!, visitingTypes);
    const errFlow = resolveTypeSExpr(state, expr.items[2]!, visitingTypes);
    if (hasAnyClassification(okFlow) || hasAnyClassification(errFlow)) {
      return {
        taint: BOTTOM_TAINT,
        variantPayloads: new Map([
          ["Ok", okFlow],
          ["Err", errFlow],
        ]),
      };
    }
    return UNTAINTED;
  }

  // Parameterized type alias
  const rawDef = state.typeDefs.get(head);
  if (rawDef) {
    if (visitingTypes.has(head)) {
      return { taint: BOTTOM_TAINT, typeName: head };
    }
    visitingTypes.add(head);
    const resolved = resolveTypeSExpr(state, rawDef, visitingTypes);
    visitingTypes.delete(head);
    return { ...resolved, typeName: head };
  }

  // Generic container wrapping a classified type (e.g. (Box (Classified String PII)))
  if (expr.items.length >= 2) {
    let accTaint = BOTTOM_TAINT;
    for (let i = 1; i < expr.items.length; i++) {
      const argFlow = resolveTypeSExpr(state, expr.items[i]!, visitingTypes);
      accTaint = joinTaint(accTaint, deepTaintOf(argFlow, state.lattices), state.lattices);
    }
    if (accTaint.levels.length > 0) return scalarFlow(accTaint);
  }

  return UNTAINTED;
}

// ---------------------------------------------------------------------------
// Declaration Collection (Pass 1 & Pass 2)
// ---------------------------------------------------------------------------

function collectTypeAndRecordDecl(state: CheckerState, expr: List): void {
  const head = headSym(expr);
  if (!head || expr.items.length < 3) return;

  // (type Name Body) / (type :linear|:affine Name Body) / (type (Name a ...) Body) / (record Name Body)
  const hasLinearityQualifier =
    head === "type" &&
    expr.items.length === 4 &&
    expr.items[1]?._tag === "Sym" &&
    (expr.items[1].name === ":linear" || expr.items[1].name === ":affine");
  const nameItem = expr.items[hasLinearityQualifier ? 2 : 1]!;
  let typeName: string | undefined;
  if (nameItem._tag === "Sym") {
    typeName = nameItem.name;
  } else if (nameItem._tag === "List" && nameItem.items[0]?._tag === "Sym") {
    typeName = nameItem.items[0].name;
  }
  if (!typeName) return;

  const body = expr.items[hasLinearityQualifier ? 3 : 2]!;

  // Tagged ADT / GADT: (type Name (Tagged (Con1 field1 ...) ...))
  if (body._tag === "List" && headSym(body) === "Tagged") {
    for (let i = 1; i < body.items.length; i++) {
      const con = body.items[i]!;
      if (con._tag === "Sym" && con.name.startsWith(":")) {
        i++; // skip :tag fieldName
        continue;
      }
      if (con._tag === "List" && con.items[0]?._tag === "Sym") {
        const conName = con.items[0].name;
        const stopIdx = con.items.findIndex(
          (item, idx) =>
            idx > 0 && item._tag === "Sym" && (item.name === "->" || item.name === ":returns"),
        );
        const fieldExprs = stopIdx === -1 ? con.items.slice(1) : con.items.slice(1, stopIdx);
        const params = fieldExprs.map((f) => resolveTypeSExpr(state, f));
        const hasExplicit = params.some((p) => hasAnyClassification(p));
        const sig: FnFlowSig = {
          name: conName,
          params,
          ret: {
            taint: BOTTOM_TAINT,
            typeName,
            payload: params,
          },
          hasExplicitClassification: hasExplicit,
          hasExplicitReturnClassification: false,
        };
        state.constructors.set(conName, sig);
        state.constructors.set(`${typeName}.${conName}`, sig);
      }
    }
    return;
  }

  state.typeDefs.set(typeName, body);
}

/**
 * RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
 * Collect `(error Name Payload)`, `(__error Name Payload)`, `(class Name Body)`,
 * `(__class Name Body)`, and `(__record-type Name Body error)` declarations so
 * `fail` and `catch` can check and propagate error payload field flows on both
 * surface and macro-expanded paths.
 */
function collectErrorOrClassDecl(state: CheckerState, expr: List): void {
  const head = headSym(expr);
  if (!head || expr.items.length < 2 || expr.items[1]?._tag !== "Sym") return;
  const declName = expr.items[1].name;
  const body = expr.items[2];
  const isError =
    head === "error" ||
    head === "__error" ||
    (head === "__record-type" && expr.items[3]?._tag === "Sym" && expr.items[3].name === "error");

  const resolved: FlowType =
    body && !(body._tag === "Sym" && body.name.startsWith(":"))
      ? resolveTypeSExpr(state, body)
      : { taint: BOTTOM_TAINT, fields: new Map() };
  const named: FlowType = { ...resolved, typeName: declName };

  if (isError) {
    state.errorDefs.set(declName, named);
  }
  state.resolvedTypes.set(declName, named);
}

function collectServiceDecl(state: CheckerState, expr: List): void {
  if (expr.items.length < 3 || expr.items[1]?._tag !== "Sym") return;
  const serviceName = expr.items[1].name;

  const registerMethod = (methodName: string, typeExpr: SExpr): void => {
    const flow = resolveTypeSExpr(state, typeExpr);
    const fullName = `${serviceName}.${methodName}`;
    const namedFlow: FlowType = flow.fnSig
      ? { ...flow, fnSig: { ...flow.fnSig, name: fullName } }
      : flow;
    state.annotations.set(fullName, namedFlow);
  };

  for (let i = 2; i < expr.items.length; i++) {
    const item = expr.items[i]!;
    if (item._tag !== "List" || item.items.length < 2) continue;
    const itemHead = headSym(item);

    // Surface syntax: (: methodName TypeExpr)
    if (itemHead === ":" && item.items.length === 3 && item.items[1]?._tag === "Sym") {
      registerMethod(item.items[1].name, item.items[2]!);
      continue;
    }

    // Lowered syntax: (:methods (methodName TypeExpr) ...)
    // and (:methods (methodName [arg0 Type0 ...] ReturnType) ...)
    if (itemHead === ":methods") {
      for (let j = 1; j < item.items.length; j++) {
        const m = item.items[j]!;
        if (m._tag === "List" && m.items[0]?._tag === "Sym") {
          const methodName = unaliasMethodName(m.items[0].name);
          if (m.items.length === 2) {
            registerMethod(methodName, m.items[1]!);
          } else if (m.items.length === 3 && m.items[1]?._tag === "Vector") {
            const paramTypes: SExpr[] = [];
            for (let k = 1; k < m.items[1].items.length; k += 2) {
              paramTypes.push(m.items[1].items[k]!);
            }
            const arrowExpr: List = {
              _tag: "List",
              items: [{ _tag: "Sym", name: "->", loc: m.loc }, ...paramTypes, m.items[2]!],
              loc: m.loc,
            };
            registerMethod(methodName, arrowExpr);
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Flow Checking: Violations & Assignments
// ---------------------------------------------------------------------------

function checkFlowAgainstExpected(
  state: CheckerState,
  actual: FlowType,
  expected: FlowType,
  span: Span,
  sinkName: string | undefined,
  pc: TaintLevel,
): void {
  // RFC 0039 Stage 2 — Rule 5 (Container and record-field flow precision):
  // When the expected sink is a scalar (no fields/elem/fnSig), compare the
  // actual value's deep taint (including nested fields/elements) against the sink.
  const isUnstructuredExpected = !expected.fields && !expected.elem && !expected.fnSig;
  const actualTaint = isUnstructuredExpected
    ? deepTaintOf(actual, state.lattices)
    : actual.taint;
  const effectiveActual = joinTaint(actualTaint, pc, state.lattices, true);

  // Check scalar classification level if expected carries one.
  if (expected.taint.levels.length > 0) {
    for (const target of expected.taint.levels) {
      if (!taintFlowsToLevel(effectiveActual, target, state.lattices)) {
        const actualStr = showTaint(effectiveActual);
        const expectedStr = target.level;
        const sinkPart = sinkName ? ` to '${sinkName}'` : "";
        const implicitNote = effectiveActual.implicit
          ? " (tainted via implicit control flow)"
          : "";
        pushDiagnostic(state, {
          code: "flow/level-violation",
          severity: "error",
          span,
          latticeName: target.lattice,
          actualLevel: actualStr,
          expectedLevel: expectedStr,
          sinkName,
          implicitFlow: effectiveActual.implicit || undefined,
          message:
            `Information-flow violation: cannot pass ${actualStr} value${sinkPart} expecting ${expectedStr}${implicitNote} ` +
            `(${actualStr} does not flow to ${expectedStr}). ` +
            `Use an explicit declassification service to downgrade ${actualStr} to ${expectedStr}.`,
        });
      }
    }
  }

  // RFC 0039 Stage 2 — Rule 5 (Record sinks without a field map):
  // Compare each expected record field against the matching actual field if
  // present; if `actual` lost its field map (e.g., an opaque builtin returned
  // a scalar taint), fall back to `deepTaintOf(actual)` so labelled fields are
  // still checked conservatively.
  if (expected.fields) {
    const shallowOuter = joinTaint(actual.taint, pc, state.lattices, true);
    const fallbackOuter = actual.fields
      ? shallowOuter
      : joinTaint(deepTaintOf(actual, state.lattices), pc, state.lattices, true);
    for (const [key, expectedField] of expected.fields) {
      const actualField = actual.fields?.get(key);
      const fieldEffective = actualField
        ? withJoinedTaint(actualField, shallowOuter, state.lattices)
        : scalarFlow(fallbackOuter);
      checkFlowAgainstExpected(
        state,
        fieldEffective,
        expectedField,
        span,
        sinkName ? `${sinkName} (${key})` : key,
        BOTTOM_TAINT,
      );
    }
  }

  // Check element classification for container sinks (`List`, `Array`, `Ref`, `Option`).
  if (expected.elem) {
    checkFlowAgainstExpected(
      state,
      elementFlowOf(actual, state.lattices),
      expected.elem,
      span,
      sinkName,
      pc,
    );
  }

  // RFC 0039 Stage 2 — Rule 3 (Higher-order function subtyping):
  // Function parameters are checked contravariantly and returns covariantly
  // across every branch-joined signature/closure on `actual` and `expected`.
  const expectedSigs = allFnSigsOf(expected);
  if (expectedSigs.length > 0) {
    const actualSigs = allFnSigsOf(actual);
    for (const expSig of expectedSigs) {
      for (const actSig of actualSigs) {
        const len = Math.min(expSig.params.length, actSig.params.length);
        for (let i = 0; i < len; i++) {
          checkFlowAgainstExpected(
            state,
            expSig.params[i]!,
            actSig.params[i]!,
            span,
            actSig.name ?? sinkName,
            pc,
          );
        }
        if (expSig.hasExplicitReturnClassification) {
          checkFlowAgainstExpected(state, actSig.ret, expSig.ret, span, sinkName, pc);
        }
      }
      if (actual.truncatedClosure) {
        emitAnalysisLimit(
          state,
          span,
          sinkName,
          "nested closure exceeded the structural capture-depth bound before callback subtyping check",
        );
      }
      for (const cl of allClosuresOf(actual)) {
        const cbResult = invokeClosureFlow(
          state,
          cl,
          actual.taint,
          expSig.params,
          undefined,
          pc,
          span,
        );
        if (cbResult && expSig.hasExplicitReturnClassification) {
          checkFlowAgainstExpected(state, cbResult, expSig.ret, span, sinkName, pc);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern & Destructuring Binding
// ---------------------------------------------------------------------------

function bindPattern(
  state: CheckerState,
  pat: SExpr,
  valueFlow: FlowType,
  env: Map<string, FlowType>,
): void {
  if (pat._tag === "Sym") {
    if (pat.name !== "_" && !pat.name.startsWith(":")) {
      env.set(pat.name, valueFlow);
    }
    return;
  }

  // Map destructuring: {:name n :ssn s}, {:keys [name ssn] :as whole}
  if (pat._tag === "Map") {
    for (const [k, v] of pat.pairs) {
      if (k._tag === "Sym" && k.name === ":keys" && v._tag === "Vector") {
        for (const keySym of v.items) {
          if (keySym._tag === "Sym") {
            const fieldFlow = lookupFieldFlow(valueFlow, keySym.name, state.lattices, state.resolvedTypes);
            bindPattern(state, keySym, fieldFlow, env);
          }
        }
        continue;
      }
      if (k._tag === "Sym" && k.name === ":as" && v._tag === "Sym") {
        bindPattern(state, v, valueFlow, env);
        continue;
      }
      const key = mapKeyName(k);
      if (!key) continue;
      const fieldFlow = lookupFieldFlow(valueFlow, key, state.lattices, state.resolvedTypes);
      bindPattern(state, v, fieldFlow, env);
    }
    return;
  }

  // RFC 0039 Stage 2 — Rule 5 (Container and record-field flow precision):
  // Vector destructuring: [a b] or [head & rest]. Each positional binder gets
  // its own `payload[i]` flow joined ONLY with the container's shallow `taint`
  // (which holds enclosing `pc`), so sibling elements do not cross-taint.
  if (pat._tag === "Vector") {
    for (let i = 0; i < pat.items.length; i++) {
      const item = pat.items[i]!;
      if (item._tag === "Sym" && item.name === "&") {
        const restPat = pat.items[i + 1];
        if (restPat) {
          const restPayload = valueFlow.payload?.slice(i);
          let restElem = valueFlow.elem;
          if (restPayload && restPayload.length > 0) {
            restElem = restPayload.reduce((acc, el) => joinFlowTypes(acc, el, state.lattices));
          }
          bindPattern(
            state,
            restPat,
            {
              taint: valueFlow.taint,
              ...(restElem ? { elem: restElem } : {}),
              ...(restPayload ? { payload: restPayload } : {}),
            },
            env,
          );
        }
        break;
      }
      const elemFlow =
        valueFlow.payload?.[i] ??
        valueFlow.elem ??
        scalarFlow(deepTaintOf(valueFlow, state.lattices));
      bindPattern(
        state,
        item,
        withJoinedTaint(elemFlow, valueFlow.taint, state.lattices, valueFlow.taint.implicit),
        env,
      );
    }
    return;
  }

  // Constructor pattern: (Some x), (Ok v), (Err e), (PublicNote msg), (Circle {:radius r})
  if (pat._tag === "List" && pat.items.length > 0 && pat.items[0]?._tag === "Sym") {
    const conName = pat.items[0].name;
    const shortName = shortConName(conName);
    const variantFlow = valueFlow.variantPayloads?.get(shortName);
    if (variantFlow && pat.items.length === 2) {
      bindPattern(
        state,
        pat.items[1]!,
        withJoinedTaint(variantFlow, valueFlow.taint, state.lattices, valueFlow.taint.implicit),
        env,
      );
      return;
    }
    const ctorArgs = valueFlow.ctorPayloads?.get(shortName);
    const conSig = state.constructors.get(conName) ?? state.constructors.get(shortName);
    for (let i = 1; i < pat.items.length; i++) {
      const subPat = pat.items[i]!;
      const payloadFlow =
        ctorArgs?.[i - 1] ??
        valueFlow.payload?.[i - 1] ??
        conSig?.params[i - 1] ??
        valueFlow.elem ??
        scalarFlow(deepTaintOf(valueFlow, state.lattices));
      bindPattern(
        state,
        subPat,
        withJoinedTaint(payloadFlow, valueFlow.taint, state.lattices, valueFlow.taint.implicit),
        env,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Expression Flow Checking (Pass 3)
// ---------------------------------------------------------------------------

function lookupSymbolFlow(
  state: CheckerState,
  name: string,
  env: ReadonlyMap<string, FlowType>,
): FlowType | undefined {
  const direct = env.get(name);
  if (direct) return direct;

  const annotated = state.annotations.get(name);
  if (annotated) return annotated;

  const conSig = state.constructors.get(name);
  if (conSig) return { taint: BOTTOM_TAINT, fnSig: conSig };

  // Dotted field access: nurse.ssn, order.customer.ssn
  if (name.includes(".") && !name.startsWith(".") && !name.endsWith(".")) {
    const parts = name.split(".");
    const root = env.get(parts[0]!) ?? state.annotations.get(parts[0]!);
    if (root) {
      let current = root;
      for (let i = 1; i < parts.length; i++) {
        current = lookupFieldFlow(current, parts[i]!, state.lattices, state.resolvedTypes);
      }
      return current;
    }
  }

  return undefined;
}

function isEffectBindExpr(expr: SExpr): boolean {
  return expr._tag === "List" && expr.items.length === 2 && headSym(expr) === "<-";
}

function unwrapEffectBind(expr: SExpr): SExpr {
  if (isEffectBindExpr(expr) && expr._tag === "List") {
    return expr.items[1]!;
  }
  return expr;
}

/**
 * RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
 * Evaluate a sequence of expressions left-to-right, propagating any error
 * channel raised by earlier steps and raising the `pc` of subsequent steps by
 * `maxErrorChannelPc` (because whether a later step executes depends on whether
 * an earlier secret-guarded step failed).
 */
function checkExprSequence(
  state: CheckerState,
  exprs: readonly SExpr[],
  env: ReadonlyMap<string, FlowType>,
  pc: TaintLevel,
): FlowType {
  if (exprs.length === 0) return withJoinedTaint(UNTAINTED_UNIT, pc, state.lattices, true);
  let last: FlowType = UNTAINTED_UNIT;
  let stepPc = pc;
  let accErrors: ErrorChannel | undefined;
  for (let i = 0; i < exprs.length; i++) {
    last = checkExpr(state, exprs[i]!, env, stepPc);
    if (i < exprs.length - 1 && last.errors) {
      accErrors = joinErrorChannels(accErrors, last.errors, state.lattices);
      stepPc = joinTaint(stepPc, maxErrorChannelPc(last.errors, state.lattices), state.lattices, true);
    }
  }
  return withErrors(last, accErrors, state.lattices);
}

/** Collect all variable names bound by a destructuring pattern (used to compute closure free variables). */
function collectPatternBinders(pat: SExpr, out: Set<string>): void {
  if (pat._tag === "Sym") {
    if (pat.name !== "_" && pat.name !== "&" && !pat.name.startsWith(":")) {
      out.add(pat.name);
    }
    return;
  }
  if (pat._tag === "Vector") {
    for (const item of pat.items) collectPatternBinders(item, out);
    return;
  }
  if (pat._tag === "Map") {
    for (const [k, v] of pat.pairs) {
      if (k._tag === "Sym" && k.name === ":keys" && v._tag === "Vector") {
        for (const item of v.items) collectPatternBinders(item, out);
      } else if (k._tag === "Sym" && k.name === ":as" && v._tag === "Sym") {
        out.add(v.name);
      } else {
        collectPatternBinders(v, out);
      }
    }
    return;
  }
  if (pat._tag === "List" && pat.items.length > 1) {
    for (let i = 1; i < pat.items.length; i++) {
      collectPatternBinders(pat.items[i]!, out);
    }
  }
}

/** Collect all free symbol names referenced by `expr` (including roots of dotted names like `nurse.ssn`). */
function collectReferencedSymbols(
  expr: SExpr,
  bound: ReadonlySet<string>,
  out: Set<string>,
): void {
  switch (expr._tag) {
    case "Sym": {
      if (expr.name.startsWith(":") || expr.name === "Unit" || expr.name === "nil") return;
      if (!bound.has(expr.name)) out.add(expr.name);
      const dot = expr.name.indexOf(".");
      if (dot > 0) {
        const root = expr.name.slice(0, dot);
        if (!bound.has(root)) out.add(root);
      }
      return;
    }
    case "Vector":
    case "Set":
      for (const item of expr.items) collectReferencedSymbols(item, bound, out);
      return;
    case "Map":
      for (const [k, v] of expr.pairs) {
        collectReferencedSymbols(k, bound, out);
        collectReferencedSymbols(v, bound, out);
      }
      return;
    case "List": {
      if (expr.items.length === 0) return;
      const head = headSym(expr);
      if (head === "fn" && expr.items.length >= 3 && expr.items[1]?._tag === "Vector") {
        const innerBound = new Set(bound);
        for (const p of expr.items[1].items) collectPatternBinders(p, innerBound);
        for (let i = 2; i < expr.items.length; i++) {
          collectReferencedSymbols(expr.items[i]!, innerBound, out);
        }
        return;
      }
      if (
        (head === "let" || head === "do!" || head === "do") &&
        expr.items.length >= 3 &&
        expr.items[1]?._tag === "Vector"
      ) {
        const innerBound = new Set(bound);
        const bindings = expr.items[1].items;
        for (let i = 0; i + 1 < bindings.length; i += 2) {
          const pat = bindings[i]!;
          const val = bindings[i + 1]!;
          if (pat._tag === "Sym" && pat.name === ":let" && val._tag === "Vector") {
            for (let j = 0; j + 1 < val.items.length; j += 2) {
              collectReferencedSymbols(val.items[j + 1]!, innerBound, out);
              collectPatternBinders(val.items[j]!, innerBound);
            }
          } else {
            collectReferencedSymbols(val, innerBound, out);
            collectPatternBinders(pat, innerBound);
          }
        }
        for (let i = 2; i < expr.items.length; i++) {
          collectReferencedSymbols(expr.items[i]!, innerBound, out);
        }
        return;
      }
      for (const item of expr.items) collectReferencedSymbols(item, bound, out);
      return;
    }
    default:
      return;
  }
}

/**
 * Capture only the free local/shadowed variables referenced by a non-top-level
 * closure body, widened to the finite abstract domain so closures allocated at
 * the same AST site in loops or recursion share canonical keys when their
 * captured abstract flows match.
 */
function captureClosureEnv(
  state: CheckerState,
  params: readonly SExpr[],
  body: readonly SExpr[],
  env: ReadonlyMap<string, FlowType>,
): Map<string, FlowType> {
  const bound = new Set<string>();
  for (const p of params) collectPatternBinders(p, bound);
  const freeVars = new Set<string>();
  for (const b of body) collectReferencedSymbols(b, bound, freeVars);
  const captured = new Map<string, FlowType>();
  for (const v of freeVars) {
    const localVal = env.get(v);
    if (localVal !== undefined && (!state.topEnv.has(v) || localVal !== state.topEnv.get(v))) {
      captured.set(v, widenFlowType(localVal, state.lattices));
    }
  }
  return captured;
}

/** Bind widened closure arguments into `callEnv` (including `& rest` parameters). */
function bindClosureParams(
  state: CheckerState,
  params: readonly SExpr[],
  boundArgs: readonly FlowType[],
  sig: FnFlowSig | undefined,
  callEnv: Map<string, FlowType>,
): void {
  for (let i = 0; i < params.length; i++) {
    const param = params[i]!;
    if (param._tag === "Sym" && param.name === "&") {
      const restParam = params[i + 1];
      if (restParam) {
        const restFlows = boundArgs.slice(i);
        const restElem =
          restFlows.length > 0
            ? restFlows.reduce((acc, f) => joinFlowTypes(acc, f, state.lattices))
            : undefined;
        bindPattern(
          state,
          restParam,
          {
            taint: BOTTOM_TAINT,
            ...(restElem ? { elem: restElem } : {}),
            ...(restFlows.length <= MAX_EXACT_PAYLOAD_LEN ? { payload: restFlows } : {}),
          },
          callEnv,
        );
      }
      break;
    }
    const boundArg =
      boundArgs[i] ??
      (sig?.params[i]
        ? widenFlowType(mergeAnnotatedFlow(UNTAINTED, sig.params[i]!, state.lattices), state.lattices)
        : UNTAINTED);
    bindPattern(state, param, boundArg, callEnv);
  }
}

/**
 * RFC 0039 Stage 2 — Rule 3 (Memoized context-sensitive closure analysis with
 * SCC fixed-point iteration, NO call-stack depth cap):
 *
 * Evaluates a user-defined function or lambda body at a call site under its
 * exact widened abstract context `(closureSiteId+capturedEnv, sig, callPc, args)`.
 *
 * Soundness & termination:
 * - No call-depth limit: chains of 13, 40, or hundreds of helpers analyze every
 *   callee body in full, caching each completed context in `state.callMemo` so
 *   repeated calls and diamond graphs run in linear time.
 * - Exact keys: every input `FlowType` is widened first (`widenFlowType`) and
 *   keyed injectively (`serializeFlowKey`), so distinct abstract inputs never
 *   collide in `callMemo`. Any mutation to `state.refStore` or `state.topEnv`
 *   clears `state.callMemo`.
 * - Recursive / mutually recursive cycles: hitting an already-active `callKey`
 *   returns the cycle head's current fixed-point approximation `approx` (from
 *   `BOTTOM_FLOW`) and marks `touchedByCycle = true`; the cycle head iterates
 *   monotonically until both its returned `FlowType` and `state.refStoreEpoch`
 *   stabilize. Intermediate SCC frames with `minCycleDepDepth < stackDepth`
 *   defer caching so outer iterations re-check their sinks with higher `approx`.
 * - Fail-closed safety bounds: if `MAX_MEMOIZED_CALL_CONTEXTS` or
 *   `MAX_FIXED_POINT_ITERATIONS` is ever reached, `emitAnalysisLimit` emits
 *   `flow/analysis-limit` at `callSpan` so the program is rejected rather than
 *   silently accepted.
 */
function invokeClosureFlow(
  state: CheckerState,
  closure: ClosureFlow,
  calleeTaint: TaintLevel,
  argFlows: readonly FlowType[],
  sig: FnFlowSig | undefined,
  pc: TaintLevel,
  callSpan: Span,
): FlowType | undefined {
  if (state.lattices.size === 0) return undefined;

  const callPc = joinTaint(pc, calleeTaint, state.lattices, true);
  const boundArgs: FlowType[] = [];
  for (let i = 0; i < argFlows.length; i++) {
    const actualArg = argFlows[i]!;
    const declaredParam = sig?.params[i];
    const merged = declaredParam
      ? mergeAnnotatedFlow(actualArg, declaredParam, state.lattices)
      : actualArg;
    boundArgs.push(widenFlowType(merged, state.lattices));
  }

  const closureKey = serializeClosureKey(closure, state.lattices);
  const sigKey = sig ? serializeFnSigKey(sig, state.lattices) : "";
  const argKey = boundArgs.map((af) => serializeFlowKey(af, state.lattices)).join(";");
  const callKey = `${closureKey}|sig:${sigKey}|pc:${serializeTaintKey(callPc)}|args:[${argKey}]`;

  // 1. Memo hit: already analyzed to a closed fixed point under this exact context.
  const memoized = state.callMemo.get(callKey);
  if (memoized !== undefined) {
    return memoized;
  }

  // 2. Active cycle hit: return the cycle head's current approximation and record
  //    cycle dependency depth on every intermediate frame on the call stack.
  const active = state.activeCalls.get(callKey);
  if (active !== undefined) {
    active.touchedByCycle = true;
    for (let i = state.callStack.length - 1; i >= 0; i--) {
      const f = state.callStack[i]!;
      if (f.stackDepth <= active.stackDepth) break;
      if (active.stackDepth < f.minCycleDepDepth) {
        f.minCycleDepDepth = active.stackDepth;
      }
    }
    return active.approx;
  }

  // 3. Fail-closed safety cap on total distinct memoized contexts.
  if (state.callMemo.size + state.activeCalls.size >= MAX_MEMOIZED_CALL_CONTEXTS) {
    emitAnalysisLimit(
      state,
      callSpan,
      closure.name,
      `exceeded the maximum of ${MAX_MEMOIZED_CALL_CONTEXTS} distinct call contexts`,
    );
    return undefined;
  }

  // 4. Push active frame and evaluate (iterating to fixed point if cyclic).
  const frame: ActiveCallFrame = {
    callKey,
    stackDepth: state.callStack.length,
    approx: BOTTOM_FLOW,
    touchedByCycle: false,
    minCycleDepDepth: Number.POSITIVE_INFINITY,
  };
  state.activeCalls.set(callKey, frame);
  state.callStack.push(frame);

  let finalResult: FlowType = UNTAINTED_UNIT;
  try {
    for (let iter = 0; iter < MAX_FIXED_POINT_ITERATIONS; iter++) {
      const epochBefore = state.refStoreEpoch;
      frame.touchedByCycle = false;

      const callEnv = new Map(state.topEnv);
      if (!closure.isTopLevel) {
        for (const [k, v] of closure.env) {
          callEnv.set(k, v);
        }
      }
      bindClosureParams(state, closure.params, boundArgs, sig, callEnv);

      const rawResult = checkExprSequence(state, closure.body, callEnv, callPc);
      const widenedResult = widenFlowType(rawResult, state.lattices);

      if (!frame.touchedByCycle) {
        // Acyclic call (or cycle did not read this frame's approximation): exact in 1 pass.
        finalResult = widenedResult;
        break;
      }

      const nextApprox = widenFlowType(
        joinFlowTypes(frame.approx, widenedResult, state.lattices),
        state.lattices,
      );
      const approxChanged =
        serializeFlowKey(nextApprox, state.lattices) !==
        serializeFlowKey(frame.approx, state.lattices);
      const refStoreChanged = state.refStoreEpoch !== epochBefore;
      frame.approx = nextApprox;
      finalResult = nextApprox;

      if (!approxChanged && !refStoreChanged) {
        break;
      }

      if (iter === MAX_FIXED_POINT_ITERATIONS - 1) {
        emitAnalysisLimit(
          state,
          callSpan,
          closure.name,
          `did not reach a fixed point within ${MAX_FIXED_POINT_ITERATIONS} iterations`,
        );
      }
    }
  } finally {
    state.callStack.pop();
    state.activeCalls.delete(callKey);
  }

  const normalizedResult = finalResult.isBottom ? UNTAINTED : finalResult;

  // Commit to `callMemo` only when this frame has no open dependency on an
  // enclosing cycle head (otherwise outer fixed-point iterations must re-run it).
  if (frame.minCycleDepDepth >= frame.stackDepth) {
    state.callMemo.set(callKey, normalizedResult);
  } else {
    const parent = state.callStack[state.callStack.length - 1];
    if (parent && frame.minCycleDepDepth < parent.minCycleDepDepth) {
      parent.minCycleDepDepth = frame.minCycleDepDepth;
    }
  }

  return normalizedResult;
}

/**
 * RFC 0039 Stage 2 — Rule 1 & Rule 3:
 * Apply a callee `FlowType` (error constructor, `Some`/`Ok`/`Err`, typed
 * signature(s), user closure(s), or opaque builtin) to evaluated argument flows.
 */
function applyCallFlow(
  state: CheckerState,
  calleeFlow: FlowType,
  calleeName: string | undefined,
  argFlows: readonly FlowType[],
  argSpans: readonly Span[],
  pc: TaintLevel,
  callSpan: Span,
): FlowType {
  // Fail closed if a nested closure was truncated during structural widening.
  if (calleeFlow.truncatedClosure) {
    emitAnalysisLimit(
      state,
      callSpan,
      calleeName,
      "nested closure exceeded the structural capture-depth bound",
    );
  }

  // Error constructor call: (Boom {:detail nurse.ssn})
  if (calleeName && state.errorDefs.has(calleeName)) {
    const declaredErr = state.errorDefs.get(calleeName)!;
    const payload = argFlows[0] ?? UNTAINTED;
    checkFlowAgainstExpected(
      state,
      payload,
      declaredErr,
      argSpans[0] ?? callSpan,
      calleeName,
      pc,
    );
    return {
      ...mergeAnnotatedFlow(payload, declaredErr, state.lattices),
      typeName: calleeName,
    };
  }

  // Option / Result constructors preserve per-variant payload flows.
  const shortBuiltInCon = calleeName ? shortConName(calleeName) : undefined;
  if (
    argFlows.length === 1 &&
    (shortBuiltInCon === "Some" || shortBuiltInCon === "Ok" || shortBuiltInCon === "Err")
  ) {
    return {
      taint: pcTaint(pc),
      payload: argFlows,
      variantPayloads: new Map([[shortBuiltInCon, argFlows[0]!]]),
    };
  }

  const fnSigs = allFnSigsOf(calleeFlow);
  const closures = allClosuresOf(calleeFlow);

  // Check argument flows against every reachable function/service/constructor signature.
  for (const sig of fnSigs) {
    const sinkLabel = sig.name ?? calleeName;
    for (let i = 0; i < argFlows.length && i < sig.params.length; i++) {
      checkFlowAgainstExpected(
        state,
        argFlows[i]!,
        sig.params[i]!,
        argSpans[i]!,
        sinkLabel,
        pc,
      );
    }
  }

  // Constructor call: keep the tag's own `taint` to `pcTaint(pc)` and store
  // argument flows per-constructor in `ctorPayloads` (and `payload`) so `match`
  // unpacks each constructor accurately without cross-tainting unreachable
  // sibling constructors (RFC 0039 Stage 2 — Rule 5).
  if (calleeName && state.constructors.has(calleeName) && fnSigs.length === 1 && closures.length === 0) {
    const sig = fnSigs[0]!;
    const shortName = shortConName(calleeName);
    return {
      ...sig.ret,
      taint: joinTaint(sig.ret.taint, pcTaint(pc), state.lattices),
      payload: argFlows,
      ctorPayloads: new Map([[shortName, argFlows]]),
    };
  }

  // Case 1 & Case 2: Known signatures and/or user closures (including branch-joined sets).
  if (fnSigs.length > 0 || closures.length > 0) {
    const results: FlowType[] = [];
    const matchedSigIndices = new Set<number>();

    for (const cl of closures) {
      let sigIdx = -1;
      if (fnSigs.length === 1 && closures.length === 1) {
        sigIdx = 0;
      } else if (cl.name) {
        sigIdx = fnSigs.findIndex((s) => s.name === cl.name);
      }
      const sig = sigIdx >= 0 ? fnSigs[sigIdx] : undefined;
      if (sigIdx >= 0) matchedSigIndices.add(sigIdx);

      const bodyResult = invokeClosureFlow(
        state,
        cl,
        calleeFlow.taint,
        argFlows,
        sig,
        pc,
        callSpan,
      );
      if (bodyResult) {
        if (sig?.hasExplicitReturnClassification) {
          results.push(
            withErrors(
              joinFlowTypes(
                withJoinedTaint(sig.ret, pc, state.lattices, true),
                stripErrors(bodyResult),
                state.lattices,
              ),
              bodyResult.errors,
              state.lattices,
            ),
          );
        } else {
          results.push(bodyResult);
        }
      }
    }

    // For signatures without an executed user body (opaque services, tracked
    // declassifiers like `Compliance.redact!`, or `lattices.size === 0` fallback):
    for (let i = 0; i < fnSigs.length; i++) {
      if (matchedSigIndices.has(i) && results.length > 0) continue;
      const sig = fnSigs[i]!;
      if (sig.hasExplicitReturnClassification) {
        results.push(withJoinedTaint(sig.ret, pc, state.lattices, true));
      } else if (sig.ret.isUnit) {
        results.push(
          withErrors(
            withJoinedTaint(UNTAINTED_UNIT, pc, state.lattices, true),
            sig.ret.errors,
            state.lattices,
          ),
        );
      } else {
        let joinedArgs = joinTaint(calleeFlow.taint, pc, state.lattices, true);
        for (const af of argFlows) {
          joinedArgs = joinTaint(joinedArgs, deepTaintOf(af, state.lattices), state.lattices);
        }
        results.push(withJoinedTaint(sig.ret, joinedArgs, state.lattices));
      }
    }

    if (results.length > 0) {
      return results.reduce((a, b) => joinFlowTypes(a, b, state.lattices));
    }
  }

  // Case 3: Builtin or opaque external function (e.g. `=`, `+`, `str`):
  // conservatively join all argument taint levels + callee taint + pc.
  let combined = joinTaint(calleeFlow.taint, pc, state.lattices, true);
  for (const af of argFlows) {
    combined = joinTaint(combined, deepTaintOf(af, state.lattices), state.lattices);
  }
  return {
    taint: combined,
    ...(argFlows.length > 0 && argFlows.length <= MAX_EXACT_PAYLOAD_LEN ? { payload: argFlows } : {}),
  };
}

/**
 * RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
 * Check error-recovery clauses (`catch` and `handle` fail clauses). Each clause
 * binds its error variable to the matching error payload joined with that
 * failure's `pc`, checks the handler body under `join(pc, entryPc)`, and joins
 * the recovered values and remaining uncaught error channels.
 */
function checkCatchClauses(
  state: CheckerState,
  bodyFlow: FlowType,
  clauses: readonly {
    readonly tag: string;
    readonly binder: SExpr;
    readonly body: readonly SExpr[];
  }[],
  env: ReadonlyMap<string, FlowType>,
  pc: TaintLevel,
): FlowType {
  const remainingErrors = new Map<string, ErrorEntry>(bodyFlow.errors ?? []);
  let caughtPc = BOTTOM_TAINT;
  let accResult: FlowType = stripErrors(bodyFlow);
  let handlerErrors: ErrorChannel | undefined;

  for (const clause of clauses) {
    let payload: FlowType = UNTAINTED;
    let entryPc = BOTTOM_TAINT;

    if (clause.tag === "_") {
      payload = allErrorChannelPayload(bodyFlow.errors, state.lattices);
      entryPc = maxErrorChannelPc(bodyFlow.errors, state.lattices);
      remainingErrors.clear();
    } else {
      const matchingEntries: ErrorEntry[] = [];
      const exact = bodyFlow.errors?.get(clause.tag);
      const wildcard = bodyFlow.errors?.get("*");
      if (exact) matchingEntries.push(exact);
      if (wildcard) matchingEntries.push(wildcard);

      const declaredErr = state.errorDefs.get(clause.tag);
      const payloads: FlowType[] = matchingEntries.map((e) => e.payload);
      if (declaredErr && hasAnyClassification(declaredErr)) {
        payloads.push(declaredErr);
      }
      if (payloads.length > 0) {
        payload = payloads.reduce((a, b) => joinFlowTypes(a, b, state.lattices));
      }
      for (const entry of matchingEntries) {
        entryPc = joinTaint(entryPc, entry.pc, state.lattices, true);
      }
      remainingErrors.delete(clause.tag);
    }

    caughtPc = joinTaint(caughtPc, entryPc, state.lattices, true);
    const armEnv = new Map(env);
    bindPattern(
      state,
      clause.binder,
      withJoinedTaint(payload, entryPc, state.lattices, true),
      armEnv,
    );
    const armPc = joinTaint(pc, entryPc, state.lattices, true);
    const armFlow = checkExprSequence(state, clause.body, armEnv, armPc);
    handlerErrors = joinErrorChannels(handlerErrors, armFlow.errors, state.lattices);
    accResult = joinFlowTypes(accResult, stripErrors(armFlow), state.lattices);
  }

  const uncaughtErrors = remainingErrors.size > 0 ? remainingErrors : undefined;
  return withErrors(
    withJoinedTaint(accResult, caughtPc, state.lattices, true),
    joinErrorChannels(uncaughtErrors, handlerErrors, state.lattices),
    state.lattices,
  );
}

/**
 * RFC 0039 Stage 2 — Rule 5 (Container and record-field flow precision):
 * Return `true` when `pat` is an irrefutable destructuring pattern (no tag or
 * literal discrimination). Used so single-arm `(match vec [a b] ...)` lowered
 * from `let` destructuring on the module path uses shallow `scrutFlow.taint`
 * rather than `deepTaintOf(scrutFlow)` for `branchPc`.
 */
function isIrrefutablePattern(pat: SExpr): boolean {
  if (pat._tag === "Sym") {
    return !pat.name.startsWith(":") && !/^[A-Z]/.test(pat.name);
  }
  if (pat._tag === "Vector") {
    return pat.items.every(
      (item) => (item._tag === "Sym" && item.name === "&") || isIrrefutablePattern(item),
    );
  }
  if (pat._tag === "Map") {
    return pat.pairs.every(
      ([k, v]) =>
        (k._tag === "Sym" &&
          ((k.name === ":keys" && v._tag === "Vector") ||
            (k.name === ":as" && v._tag === "Sym"))) ||
        isIrrefutablePattern(v),
    );
  }
  return false;
}

/**
 * Evaluate a `let`, `do!`, or layer `:setup` binding vector, propagating error
 * channels and failure-site `pc` across effectful steps (`allEffectful` or `<-`).
 */
function bindSequenceSteps(
  state: CheckerState,
  bindings: readonly SExpr[],
  env: Map<string, FlowType>,
  pc: TaintLevel,
  allEffectful: boolean,
): { readonly pc: TaintLevel; readonly errors: ErrorChannel | undefined } {
  let stepPc = pc;
  let accErrors: ErrorChannel | undefined;

  for (let i = 0; i + 1 < bindings.length; i += 2) {
    const pat = bindings[i]!;
    const valRaw = bindings[i + 1]!;
    if (allEffectful && pat._tag === "Sym" && pat.name === ":let" && valRaw._tag === "Vector") {
      for (let j = 0; j + 1 < valRaw.items.length; j += 2) {
        const purePat = valRaw.items[j]!;
        const pureFlow = checkExpr(state, valRaw.items[j + 1]!, env, stepPc);
        bindPattern(state, purePat, pureFlow, env);
      }
      continue;
    }

    const isEffStep = allEffectful || isEffectBindExpr(valRaw);
    const valFlow = checkExpr(state, unwrapEffectBind(valRaw), env, stepPc);
    if (isEffStep) {
      accErrors = joinErrorChannels(accErrors, valFlow.errors, state.lattices);
      stepPc = joinTaint(
        stepPc,
        maxErrorChannelPc(valFlow.errors, state.lattices),
        state.lattices,
        true,
      );
      bindPattern(state, pat, stripErrors(valFlow), env);
    } else {
      bindPattern(state, pat, valFlow, env);
    }
  }

  return { pc: stepPc, errors: accErrors };
}

/**
 * RFC 0039 Stage 2 — Rule 6 (Mutable Ref cells):
 * Read the joined flow stored across all abstract cell IDs in `refFlow.refIds`
 * (or fall back to `refFlow.elem` / `refFlow.taint` for external refs).
 */
function readRefCellFlow(
  state: CheckerState,
  refFlow: FlowType,
  pc: TaintLevel,
): FlowType {
  const storedFlows: FlowType[] = [];
  for (const id of refFlow.refIds ?? []) {
    const cellFlow = state.refStore.get(id);
    if (cellFlow) storedFlows.push(cellFlow);
  }
  const cellValue =
    storedFlows.length > 0
      ? storedFlows.reduce((a, b) => joinFlowTypes(a, b, state.lattices))
      : (refFlow.elem ?? scalarFlow(refFlow.taint));
  const withRefTaint = withJoinedTaint(
    cellValue,
    refFlow.taint,
    state.lattices,
    refFlow.taint.implicit,
  );
  return withJoinedTaint(withRefTaint, pc, state.lattices, true);
}

/** Effect combinators that wrap an inner effect while preserving its value and error flows. */
const PASS_THROUGH_EFFECT_OPS = new Set([
  "scoped",
  "retry",
  "repeat",
  "timeout",
  "provide",
  "ensuring",
  "or-die",
]);

/** Higher-order collection/effect builtins checked by invoking their callback against element flows. */
const HIGHER_ORDER_COLLECTION_OPS = new Set([
  "map",
  "for-each",
  "filter",
  "any?",
  "every?",
  "find",
]);

function checkExpr(
  state: CheckerState,
  expr: SExpr,
  env: ReadonlyMap<string, FlowType>,
  pc: TaintLevel,
): FlowType {
  switch (expr._tag) {
    case "Num":
    case "Str":
    case "Bool":
    case "Error":
      return scalarFlow(pc.levels.length > 0 ? { levels: pc.levels, implicit: true } : BOTTOM_TAINT);

    case "Sym": {
      if (expr.name.startsWith(":") || expr.name === "Unit" || expr.name === "nil") {
        return scalarFlow(pc.levels.length > 0 ? { levels: pc.levels, implicit: true } : BOTTOM_TAINT);
      }
      const found = lookupSymbolFlow(state, expr.name, env);
      if (!found) {
        return scalarFlow(pc.levels.length > 0 ? { levels: pc.levels, implicit: true } : BOTTOM_TAINT);
      }
      return withJoinedTaint(found, pc, state.lattices, true);
    }

    case "Map": {
      const fields = new Map<string, FlowType>();
      let accErrors: ErrorChannel | undefined;
      for (const [k, v] of expr.pairs) {
        const key = mapKeyName(k);
        const valFlow = checkExpr(state, v, env, pc);
        accErrors = joinErrorChannels(accErrors, valFlow.errors, state.lattices);
        if (key) fields.set(key, stripErrors(valFlow));
      }
      return {
        taint: pcTaint(pc),
        fields,
        ...(accErrors ? { errors: accErrors } : {}),
      };
    }

    case "Vector":
    case "Set": {
      // RFC 0039 Stage 2 — Rule 5 (Container and record-field flow precision):
      // Keep the container's own `taint` to the enclosing `pc` rather than
      // joining element taints into `taint`, while storing per-element flows in
      // `payload` and their merged flow in `elem`. This prevents sibling
      // elements in `[ssn "public"]` from cross-tainting on destructuring or
      // constant indexing while preserving record field maps inside lists.
      const elems: FlowType[] = [];
      let joinedElem: FlowType | undefined;
      let accErrors: ErrorChannel | undefined;
      for (const item of expr.items) {
        const itemFlow = checkExpr(state, item, env, pc);
        accErrors = joinErrorChannels(accErrors, itemFlow.errors, state.lattices);
        const cleanItem = stripErrors(itemFlow);
        elems.push(cleanItem);
        joinedElem = joinedElem ? joinFlowTypes(joinedElem, cleanItem, state.lattices) : cleanItem;
      }
      return {
        taint: pcTaint(pc),
        ...(joinedElem ? { elem: joinedElem } : {}),
        ...(elems.length <= MAX_EXACT_PAYLOAD_LEN ? { payload: elems } : {}),
        ...(accErrors ? { errors: accErrors } : {}),
      };
    }

    case "List":
      return checkListExpr(state, expr, env, pc);
  }
}

function checkListExpr(
  state: CheckerState,
  expr: List,
  env: ReadonlyMap<string, FlowType>,
  pc: TaintLevel,
): FlowType {
  if (expr.items.length === 0) {
    return withJoinedTaint(UNTAINTED_UNIT, pc, state.lattices, true);
  }

  const head = headSym(expr);

  // (let [p1 v1 p2 v2 ...] body...)
  if (head === "let" && expr.items.length >= 3 && expr.items[1]?._tag === "Vector") {
    const localEnv = new Map(env);
    const step = bindSequenceSteps(state, expr.items[1].items, localEnv, pc, false);
    const bodyFlow = checkExprSequence(state, expr.items.slice(2), localEnv, step.pc);
    return withErrors(bodyFlow, step.errors, state.lattices);
  }

  // (do! [x eff1 :let [a b] y eff2 ...] body...) or (do! expr1 expr2 ...)
  if (head === "do!" || head === "do") {
    if (expr.items.length >= 3 && expr.items[1]?._tag === "Vector") {
      const localEnv = new Map(env);
      const step = bindSequenceSteps(state, expr.items[1].items, localEnv, pc, true);
      const bodyFlow = checkExprSequence(state, expr.items.slice(2), localEnv, step.pc);
      return withErrors(bodyFlow, step.errors, state.lattices);
    }
    return checkExprSequence(
      state,
      expr.items.slice(1).map(unwrapEffectBind),
      env,
      pc,
    );
  }

  // (<- eff)
  if (head === "<-" && expr.items.length === 2) {
    return checkExpr(state, expr.items[1]!, env, pc);
  }

  // RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
  // (fail (ErrorTag payload)) or (fail errExpr)
  if (head === "fail" && expr.items.length === 2) {
    const errExpr = expr.items[1]!;
    const failPc = pcTaint(pc);
    if (errExpr._tag === "List" && errExpr.items[0]?._tag === "Sym") {
      const errName = errExpr.items[0].name;
      const declaredErr = state.errorDefs.get(errName);
      if (declaredErr || (errExpr.items.length <= 2 && /^[A-Z]/.test(errName))) {
        const payloadExpr = errExpr.items[1];
        const rawPayload = payloadExpr ? checkExpr(state, payloadExpr, env, pc) : UNTAINTED;
        if (declaredErr) {
          checkFlowAgainstExpected(
            state,
            rawPayload,
            declaredErr,
            spanOf(payloadExpr ?? errExpr),
            errName,
            pc,
          );
        }
        const mergedPayload = declaredErr
          ? mergeAnnotatedFlow(rawPayload, declaredErr, state.lattices)
          : rawPayload;
        return {
          taint: failPc,
          errors: new Map([
            [
              errName,
              {
                payload: withJoinedTaint(mergedPayload, failPc, state.lattices, true),
                pc: failPc,
              },
            ],
          ]),
        };
      }
    }
    const errFlow = checkExpr(state, errExpr, env, pc);
    return {
      taint: failPc,
      errors: new Map([
        [
          errFlow.typeName ?? "*",
          {
            payload: withJoinedTaint(stripErrors(errFlow), failPc, state.lattices, true),
            pc: failPc,
          },
        ],
      ]),
    };
  }

  // RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
  // (catch body (ErrTag binder) handler ...)
  if (head === "catch" && expr.items.length >= 4) {
    const bodyFlow = checkExpr(state, expr.items[1]!, env, pc);
    const clauses: {
      readonly tag: string;
      readonly binder: SExpr;
      readonly body: readonly SExpr[];
    }[] = [];
    for (let i = 2; i + 1 < expr.items.length; i += 2) {
      const pat = expr.items[i]!;
      const handler = expr.items[i + 1]!;
      if (pat._tag === "List" && pat.items.length >= 1 && pat.items[0]?._tag === "Sym") {
        const binder: SExpr =
          pat.items[1] ?? { _tag: "Sym", name: "_", loc: pat.loc };
        clauses.push({ tag: pat.items[0].name, binder, body: [handler] });
      } else {
        clauses.push({ tag: "_", binder: pat, body: [handler] });
      }
    }
    return checkCatchClauses(state, bodyFlow, clauses, env, pc);
  }

  // RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
  // (handle body (fail ErrTag [e] handler...) (Op [args k] handler...) ...)
  if (head === "handle" && expr.items.length >= 3) {
    const bodyFlow = checkExpr(state, expr.items[1]!, env, pc);
    const failClauses: {
      readonly tag: string;
      readonly binder: SExpr;
      readonly body: readonly SExpr[];
    }[] = [];
    for (let i = 2; i < expr.items.length; i++) {
      const clause = expr.items[i]!;
      if (clause._tag !== "List" || clause.items.length < 2) continue;
      const clauseHead = headSym(clause);
      if (clauseHead === "fail" && clause.items.length >= 4 && clause.items[1]?._tag === "Sym") {
        const rawBinder = clause.items[2]!;
        const binder =
          rawBinder._tag === "Vector" ? (rawBinder.items[0] ?? rawBinder) : rawBinder;
        failClauses.push({
          tag: clause.items[1].name,
          binder,
          body: clause.items.slice(3),
        });
      } else if (clauseHead && clause.items[1]?._tag === "Vector") {
        const clauseEnv = new Map(env);
        const opSig = state.annotations.get(clauseHead)?.fnSig;
        for (let p = 0; p < clause.items[1].items.length; p++) {
          const boundFlow =
            clauseHead === "return" && p === 0
              ? stripErrors(bodyFlow)
              : (opSig?.params[p] ?? UNTAINTED);
          bindPattern(state, clause.items[1].items[p]!, boundFlow, clauseEnv);
        }
        checkExprSequence(state, clause.items.slice(2), clauseEnv, pc);
      }
    }
    return failClauses.length > 0
      ? checkCatchClauses(state, bodyFlow, failClauses, env, pc)
      : bodyFlow;
  }

  // RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
  // (result eff) / (option eff) reify error channels into Result/Option variants
  // while tainting the wrapper with the failure-site pc.
  if ((head === "result" || head === "option") && expr.items.length === 2) {
    const effFlow = checkExpr(state, expr.items[1]!, env, pc);
    const okFlow = stripErrors(effFlow);
    const errPc = maxErrorChannelPc(effFlow.errors, state.lattices);
    const wrapperTaint = joinTaint(pcTaint(pc), errPc, state.lattices, true);
    if (head === "result") {
      return {
        taint: wrapperTaint,
        variantPayloads: new Map([
          ["Ok", okFlow],
          ["Err", allErrorChannelPayload(effFlow.errors, state.lattices)],
        ]),
      };
    }
    return {
      taint: wrapperTaint,
      elem: okFlow,
      payload: [okFlow],
      variantPayloads: new Map([["Some", okFlow]]),
    };
  }

  // RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
  // (or-else-succeed eff fallback) evaluates fallback under failure-site pc and
  // joins both branches with that pc.
  if (head === "or-else-succeed" && expr.items.length === 3) {
    const effFlow = checkExpr(state, expr.items[1]!, env, pc);
    const errPc = maxErrorChannelPc(effFlow.errors, state.lattices);
    const fallbackFlow = checkExpr(
      state,
      expr.items[2]!,
      env,
      joinTaint(pc, errPc, state.lattices, true),
    );
    return withJoinedTaint(
      joinFlowTypes(stripErrors(effFlow), fallbackFlow, state.lattices),
      errPc,
      state.lattices,
      true,
    );
  }

  // RFC 0039 Stage 2 — Rule 1 (Failure-channel info-flow):
  // (map-error eff f) transforms the error payload through `f` under failure-site pc.
  if (head === "map-error" && expr.items.length === 3) {
    const effFlow = checkExpr(state, expr.items[1]!, env, pc);
    const errPc = maxErrorChannelPc(effFlow.errors, state.lattices);
    const fnExpr = expr.items[2]!;
    const mappedErr = applyCallFlow(
      state,
      checkExpr(state, fnExpr, env, pc),
      fnExpr._tag === "Sym" ? fnExpr.name : undefined,
      [allErrorChannelPayload(effFlow.errors, state.lattices)],
      [spanOf(expr.items[1]!)],
      joinTaint(pc, errPc, state.lattices, true),
      spanOf(expr),
    );
    return {
      ...stripErrors(effFlow),
      errors: new Map([
        [
          mappedErr.typeName ?? "*",
          {
            payload: withJoinedTaint(stripErrors(mappedErr), errPc, state.lattices, true),
            pc: errPc,
          },
        ],
      ]),
    };
  }

  // (acquire-release acquire releaseFn)
  if (head === "acquire-release" && expr.items.length === 3) {
    const acqFlow = checkExpr(state, expr.items[1]!, env, pc);
    const relExpr = expr.items[2]!;
    applyCallFlow(
      state,
      checkExpr(state, relExpr, env, pc),
      relExpr._tag === "Sym" ? relExpr.name : undefined,
      [stripErrors(acqFlow)],
      [spanOf(expr.items[1]!)],
      pc,
      spanOf(expr),
    );
    return acqFlow;
  }

  // RFC 0039 Stage 2 — Rule 6 (Mutable Ref cells):
  // (ref-make init), (ref-get cell), (ref-set cell val), (ref-update cell f)
  if (head === "ref-make" && expr.items.length === 2) {
    const initFlow = checkExpr(state, expr.items[1]!, env, pc);
    // Allocation-site abstraction: key cell ID by AST source location so
    // `ref-make` inside recursion reuses one abstract cell ID instead of
    // growing `refIds` without bound.
    const siteKey = `${expr.loc.sourceId ?? ""}:${expr.loc.start}:${expr.loc.end}`;
    let refId = state.refSiteIds.get(siteKey);
    if (refId === undefined) {
      refId = ++state.nextRefId;
      state.refSiteIds.set(siteKey, refId);
    }
    updateRefCell(state, refId, withJoinedTaint(stripErrors(initFlow), pc, state.lattices, true));
    return {
      taint: pcTaint(pc),
      refIds: [refId],
      ...(initFlow.errors ? { errors: initFlow.errors } : {}),
    };
  }

  if (head === "ref-get" && expr.items.length === 2) {
    const refFlow = checkExpr(state, expr.items[1]!, env, pc);
    return withErrors(readRefCellFlow(state, refFlow, pc), refFlow.errors, state.lattices);
  }

  if ((head === "ref-set" || head === "ref-update") && expr.items.length === 3) {
    const refFlow = checkExpr(state, expr.items[1]!, env, pc);
    const writePc = joinTaint(pc, refFlow.taint, state.lattices, true);
    let writtenValueFlow: FlowType;
    if (head === "ref-set") {
      writtenValueFlow = checkExpr(state, expr.items[2]!, env, pc);
    } else {
      const fnExpr = expr.items[2]!;
      const curVal = readRefCellFlow(state, refFlow, pc);
      writtenValueFlow = applyCallFlow(
        state,
        checkExpr(state, fnExpr, env, pc),
        fnExpr._tag === "Sym" ? fnExpr.name : undefined,
        [curVal],
        [spanOf(expr.items[1]!)],
        writePc,
        spanOf(expr),
      );
    }

    const cleanWritten = stripErrors(writtenValueFlow);
    if (refFlow.elem && hasAnyClassification(refFlow.elem)) {
      checkFlowAgainstExpected(
        state,
        cleanWritten,
        refFlow.elem,
        spanOf(expr.items[2]!),
        head,
        writePc,
      );
    }

    // Monotonic weak update into every abstract cell ID that `refFlow` may alias.
    const storedFlow = withJoinedTaint(cleanWritten, writePc, state.lattices, true);
    for (const id of refFlow.refIds ?? []) {
      updateRefCell(state, id, storedFlow);
    }

    return withErrors(
      withJoinedTaint(UNTAINTED_UNIT, pc, state.lattices, true),
      joinErrorChannels(refFlow.errors, writtenValueFlow.errors, state.lattices),
      state.lattices,
    );
  }

  // (fn [p1 p2 ...] body...)
  if (head === "fn" && expr.items.length >= 3 && expr.items[1]?._tag === "Vector") {
    const params = expr.items[1].items;
    const body = expr.items.slice(2);
    return {
      taint: pcTaint(pc),
      closure: {
        siteId: `anon@${expr.loc.sourceId ?? ""}:${expr.loc.start}:${expr.loc.end}`,
        params,
        body,
        env: captureClosureEnv(state, params, body, env),
      },
    };
  }

  // (if cond then else?)
  if (head === "if" && expr.items.length >= 3) {
    const condFlow = checkExpr(state, expr.items[1]!, env, pc);
    const condTaint = deepTaintOf(condFlow, state.lattices);
    const branchPc = joinTaint(pc, condTaint, state.lattices, true);
    const thenFlow = checkExpr(state, expr.items[2]!, env, branchPc);
    const elseFlow =
      expr.items.length >= 4
        ? checkExpr(state, expr.items[3]!, env, branchPc)
        : withJoinedTaint(UNTAINTED_UNIT, branchPc, state.lattices, true);
    const joined = joinFlowTypes(thenFlow, elseFlow, state.lattices);
    return withErrors(
      withJoinedTaint(joined, branchPc, state.lattices, true),
      condFlow.errors,
      state.lattices,
    );
  }

  // (when cond body...) / (unless cond body...)
  if ((head === "when" || head === "unless") && expr.items.length >= 2) {
    const condFlow = checkExpr(state, expr.items[1]!, env, pc);
    const condTaint = deepTaintOf(condFlow, state.lattices);
    const branchPc = joinTaint(pc, condTaint, state.lattices, true);
    const bodyFlow = checkExprSequence(state, expr.items.slice(2), env, branchPc);
    return withErrors(
      withJoinedTaint(bodyFlow, branchPc, state.lattices, true),
      condFlow.errors,
      state.lattices,
    );
  }

  // (cond test1 expr1 test2 expr2 ...)
  if (head === "cond" && expr.items.length >= 3) {
    let accPc = pc;
    let accResult: FlowType | undefined;
    let accErrors: ErrorChannel | undefined;
    for (let i = 1; i + 1 < expr.items.length; i += 2) {
      const testExpr = expr.items[i]!;
      const branchExpr = expr.items[i + 1]!;
      const isElse = testExpr._tag === "Sym" && (testExpr.name === ":else" || testExpr.name === "else");
      if (!isElse) {
        const testFlow = checkExpr(state, testExpr, env, accPc);
        accErrors = joinErrorChannels(accErrors, testFlow.errors, state.lattices);
        accPc = joinTaint(accPc, deepTaintOf(testFlow, state.lattices), state.lattices, true);
      }
      const branchFlow = checkExpr(state, branchExpr, env, accPc);
      accResult = accResult ? joinFlowTypes(accResult, branchFlow, state.lattices) : branchFlow;
    }
    return withErrors(
      withJoinedTaint(accResult ?? UNTAINTED_UNIT, accPc, state.lattices, true),
      accErrors,
      state.lattices,
    );
  }

  // (match scrutinee pat1 body1 pat2 body2 ...)
  if (head === "match" && expr.items.length >= 4) {
    const scrutFlow = checkExpr(state, expr.items[1]!, env, pc);
    // RFC 0039 Stage 2 — Rule 5 (Container and record-field flow precision):
    // Variant matches (`Result`/`Option`), tagged ADT matches (`ctorPayloads`),
    // and single-arm irrefutable destructuring matches (emitted when module
    // lowering desugars `(let [[a b] ...] ...)`) do not branch on hidden sibling
    // payload values, so use shallow `scrutFlow.taint` for the tag discrimination.
    // If an arm pattern performs refutable sub-pattern matching (e.g. a literal
    // inside `(Wrap "000")`), its payload's deep taint is joined into `armPc`
    // for that arm and subsequent fallback arms.
    const useShallowScrutTaint =
      Boolean(scrutFlow.variantPayloads?.size) ||
      Boolean(scrutFlow.ctorPayloads?.size) ||
      (expr.items.length === 4 && isIrrefutablePattern(expr.items[2]!));
    const scrutTaint = useShallowScrutTaint
      ? scrutFlow.taint
      : deepTaintOf(scrutFlow, state.lattices);
    let armPc = joinTaint(pc, scrutTaint, state.lattices, true);
    let accResult: FlowType | undefined;

    for (let i = 2; i + 1 < expr.items.length; i += 2) {
      const pat = expr.items[i]!;
      const body = expr.items[i + 1]!;

      // Skip unreachable constructor arms when the exact reachable constructor
      // set is known from `ctorPayloads` (prevents cross-tainting a `PublicNote`
      // arm when the scrutinee is statically known to be `PrivateNote`).
      if (scrutFlow.ctorPayloads && scrutFlow.ctorPayloads.size > 0) {
        const patConName =
          pat._tag === "List" && pat.items[0]?._tag === "Sym"
            ? shortConName(pat.items[0].name)
            : pat._tag === "Sym" && /^[A-Z]/.test(pat.name)
              ? shortConName(pat.name)
              : undefined;
        if (patConName && !scrutFlow.ctorPayloads.has(patConName)) {
          continue;
        }
      }

      // If a constructor pattern inspects a payload with a refutable sub-pattern
      // (such as a literal `(Wrap "000")`), matching depends on the payload value.
      if (pat._tag === "List" && pat.items[0]?._tag === "Sym") {
        const shortName = shortConName(pat.items[0].name);
        const ctorArgs = scrutFlow.ctorPayloads?.get(shortName);
        const variantArg = scrutFlow.variantPayloads?.get(shortName);
        for (let p = 1; p < pat.items.length; p++) {
          const subPat = pat.items[p]!;
          if (!isIrrefutablePattern(subPat)) {
            const subFlow =
              ctorArgs?.[p - 1] ??
              (p === 1 ? variantArg : undefined) ??
              scrutFlow.payload?.[p - 1] ??
              scrutFlow;
            armPc = joinTaint(armPc, deepTaintOf(subFlow, state.lattices), state.lattices, true);
          }
        }
      }

      const armEnv = new Map(env);
      bindPattern(state, pat, scrutFlow, armEnv);
      const armFlow = checkExpr(state, body, armEnv, armPc);
      accResult = accResult ? joinFlowTypes(accResult, armFlow, state.lattices) : armFlow;
    }

    return withErrors(
      withJoinedTaint(accResult ?? UNTAINTED_UNIT, armPc, state.lattices, true),
      scrutFlow.errors,
      state.lattices,
    );
  }

  // (get rec :field) / (__map-get rec :field)
  if ((head === "get" || head === "__map-get") && expr.items.length === 3) {
    const recFlow = checkExpr(state, expr.items[1]!, env, pc);
    const key = mapKeyName(expr.items[2]!);
    if (key) {
      return lookupFieldFlow(recFlow, key, state.lattices, state.resolvedTypes);
    }
    const keyFlow = checkExpr(state, expr.items[2]!, env, pc);
    return scalarFlow(
      joinTaint(deepTaintOf(recFlow, state.lattices), deepTaintOf(keyFlow, state.lattices), state.lattices),
    );
  }

  // (:field rec) keyword accessor
  if (head && head.startsWith(":") && expr.items.length === 2) {
    const recFlow = checkExpr(state, expr.items[1]!, env, pc);
    return lookupFieldFlow(recFlow, head, state.lattices, state.resolvedTypes);
  }

  // (assoc rec :field val ...)
  if (head === "assoc" && expr.items.length >= 4) {
    const recFlow = checkExpr(state, expr.items[1]!, env, pc);
    const fields = new Map(recFlow.fields ?? []);
    for (let i = 2; i + 1 < expr.items.length; i += 2) {
      const key = mapKeyName(expr.items[i]!);
      const valFlow = checkExpr(state, expr.items[i + 1]!, env, pc);
      if (key) fields.set(key, valFlow);
    }
    return { ...recFlow, fields };
  }

  // (succeed expr) / (pure expr) / (return expr)
  if ((head === "succeed" || head === "pure" || head === "return") && expr.items.length === 2) {
    return checkExpr(state, expr.items[1]!, env, pc);
  }

  // Inline type ascription: (: expr Type) or (as expr Type)
  if ((head === ":" || head === "as") && expr.items.length === 3) {
    const valFlow = checkExpr(state, expr.items[1]!, env, pc);
    const expectedFlow = resolveTypeSExpr(state, expr.items[2]!);
    checkFlowAgainstExpected(state, valFlow, expectedFlow, spanOf(expr.items[1]!), undefined, pc);
    return hasAnyClassification(expectedFlow)
      ? withJoinedTaint(expectedFlow, pc, state.lattices, true)
      : valFlow;
  }

  // Special-cased builtins when not shadowed by a local binding in `env`.
  if (head && !env.has(head)) {
    // Pass-through effect combinators (`scoped`, `retry`, `repeat`, `timeout`, `provide`, `ensuring`, `or-die`)
    if (PASS_THROUGH_EFFECT_OPS.has(head) && expr.items.length >= 2) {
      const innerFlow = checkExpr(state, expr.items[1]!, env, pc);
      let extraErrors: ErrorChannel | undefined;
      for (let i = 2; i < expr.items.length; i++) {
        const argFlow = checkExpr(state, expr.items[i]!, env, pc);
        extraErrors = joinErrorChannels(extraErrors, argFlow.errors, state.lattices);
      }
      if (head === "or-die") {
        return withErrors(
          withJoinedTaint(
            stripErrors(innerFlow),
            maxErrorChannelPc(innerFlow.errors, state.lattices),
            state.lattices,
            true,
          ),
          extraErrors,
          state.lattices,
        );
      }
      return withErrors(innerFlow, extraErrors, state.lattices);
    }

    // RFC 0039 Stage 2 — Rule 3 (Higher-order collection builtins):
    // `map`, `for-each`, `filter`, `any?`, `every?`, `find`
    if (HIGHER_ORDER_COLLECTION_OPS.has(head) && expr.items.length >= 3) {
      const isForEach = head === "for-each";
      const fnExpr = expr.items[isForEach ? 2 : 1]!;
      const colExpr = expr.items[isForEach ? 1 : 2]!;
      for (let i = 3; i < expr.items.length; i++) {
        checkExpr(state, expr.items[i]!, env, pc);
      }
      const fnFlow = checkExpr(state, fnExpr, env, pc);
      const colFlow = checkExpr(state, colExpr, env, pc);
      const fnName = fnExpr._tag === "Sym" ? fnExpr.name : undefined;
      const callPc = joinTaint(pc, colFlow.taint, state.lattices, true);
      const colSpan = spanOf(colExpr);
      const callSpan = spanOf(expr);

      if (head === "map" && colFlow.payload && colFlow.payload.length > 0) {
        let accErrors = colFlow.errors;
        const mappedPayload: FlowType[] = [];
        for (const itemFlow of colFlow.payload) {
          const outItem = applyCallFlow(state, fnFlow, fnName, [itemFlow], [colSpan], callPc, callSpan);
          accErrors = joinErrorChannels(accErrors, outItem.errors, state.lattices);
          mappedPayload.push(stripErrors(outItem));
        }
        const mergedElem = mappedPayload.reduce((a, b) => joinFlowTypes(a, b, state.lattices));
        return {
          taint: colFlow.taint,
          elem: mergedElem,
          ...(mappedPayload.length <= MAX_EXACT_PAYLOAD_LEN ? { payload: mappedPayload } : {}),
          ...(accErrors ? { errors: accErrors } : {}),
        };
      }

      const elemFlow = elementFlowOf(colFlow, state.lattices);
      const cbOut = applyCallFlow(state, fnFlow, fnName, [elemFlow], [colSpan], callPc, callSpan);
      const accErrors = joinErrorChannels(colFlow.errors, cbOut.errors, state.lattices);

      if (head === "map" || isForEach) {
        return {
          taint: colFlow.taint,
          elem: stripErrors(cbOut),
          ...(accErrors ? { errors: accErrors } : {}),
        };
      }

      // Predicate-driven HOFs (`filter`, `any?`, `every?`, `find`): the predicate
      // result influences membership/output, so join its deep taint as implicit flow.
      const predTaint = joinTaint(colFlow.taint, deepTaintOf(cbOut, state.lattices), state.lattices, true);
      if (head === "find") {
        return {
          taint: predTaint,
          elem: elemFlow,
          variantPayloads: new Map([["Some", elemFlow]]),
          ...(accErrors ? { errors: accErrors } : {}),
        };
      }
      if (head === "filter") {
        return {
          taint: predTaint,
          elem: elemFlow,
          ...(accErrors ? { errors: accErrors } : {}),
        };
      }
      return withErrors(scalarFlow(predTaint), accErrors, state.lattices);
    }

    // RFC 0039 Stage 2 — Rule 3 (Higher-order fold: `reduce`):
    // Iterate the step function monotonically to a fixed point on the widened
    // accumulator so multi-step taint propagation across arbitrary list lengths
    // is checked completely (failing closed with `flow/analysis-limit` if the
    // iteration cap is exceeded).
    if (head === "reduce" && expr.items.length === 4) {
      const fnExpr = expr.items[1]!;
      const initExpr = expr.items[2]!;
      const colExpr = expr.items[3]!;
      const fnFlow = checkExpr(state, fnExpr, env, pc);
      const initFlow = checkExpr(state, initExpr, env, pc);
      const colFlow = checkExpr(state, colExpr, env, pc);
      const fnName = fnExpr._tag === "Sym" ? fnExpr.name : undefined;
      const callPc = joinTaint(pc, colFlow.taint, state.lattices, true);
      const elemFlow = elementFlowOf(colFlow, state.lattices);
      const spans = [spanOf(initExpr), spanOf(colExpr)];
      const callSpan = spanOf(expr);

      let acc = widenFlowType(initFlow, state.lattices);
      let accErrors = colFlow.errors;
      for (let iter = 0; iter < MAX_FIXED_POINT_ITERATIONS; iter++) {
        const epochBefore = state.refStoreEpoch;
        const step = applyCallFlow(state, fnFlow, fnName, [acc, elemFlow], spans, callPc, callSpan);
        accErrors = joinErrorChannels(accErrors, step.errors, state.lattices);
        if (state.lattices.size === 0) {
          acc = joinFlowTypes(acc, step, state.lattices);
          break;
        }
        const nextAcc = widenFlowType(joinFlowTypes(acc, step, state.lattices), state.lattices);
        const changed =
          serializeFlowKey(nextAcc, state.lattices) !== serializeFlowKey(acc, state.lattices);
        acc = nextAcc;
        if (!changed && state.refStoreEpoch === epochBefore) {
          break;
        }
        if (iter === MAX_FIXED_POINT_ITERATIONS - 1) {
          emitAnalysisLimit(
            state,
            callSpan,
            fnName ?? "reduce",
            `reduce accumulator did not reach a fixed point within ${MAX_FIXED_POINT_ITERATIONS} iterations`,
          );
        }
      }
      return withErrors(acc, accErrors, state.lattices);
    }

    // RFC 0039 Stage 2 — Rule 5 (Container and record-field flow precision):
    // Preserve per-element flows (including record field maps) across `first`,
    // `nth`, `rest`, `reverse`, `concat`, and `conj`.
    if (head === "first" && expr.items.length === 2) {
      const colFlow = checkExpr(state, expr.items[1]!, env, pc);
      const picked = colFlow.payload?.[0] ?? elementFlowOf(colFlow, state.lattices);
      return withErrors(
        withJoinedTaint(picked, colFlow.taint, state.lattices, colFlow.taint.implicit),
        colFlow.errors,
        state.lattices,
      );
    }

    if (head === "nth" && expr.items.length === 3) {
      const colFlow = checkExpr(state, expr.items[1]!, env, pc);
      const idxExpr = expr.items[2]!;
      const idxFlow = checkExpr(state, idxExpr, env, pc);
      const picked =
        idxExpr._tag === "Num" &&
        Number.isInteger(idxExpr.value) &&
        colFlow.payload?.[idxExpr.value]
          ? colFlow.payload[idxExpr.value]!
          : elementFlowOf(colFlow, state.lattices);
      const combinedTaint = joinTaint(
        colFlow.taint,
        deepTaintOf(idxFlow, state.lattices),
        state.lattices,
      );
      return withErrors(
        withJoinedTaint(picked, combinedTaint, state.lattices),
        joinErrorChannels(colFlow.errors, idxFlow.errors, state.lattices),
        state.lattices,
      );
    }

    if ((head === "rest" || head === "reverse") && expr.items.length === 2) {
      const colFlow = checkExpr(state, expr.items[1]!, env, pc);
      if (!colFlow.payload) return colFlow;
      const nextPayload =
        head === "rest" ? colFlow.payload.slice(1) : [...colFlow.payload].reverse();
      const nextElem =
        nextPayload.length > 0
          ? nextPayload.reduce((a, b) => joinFlowTypes(a, b, state.lattices))
          : undefined;
      return {
        ...colFlow,
        ...(nextElem ? { elem: nextElem } : { elem: undefined }),
        payload: nextPayload,
      };
    }

    if ((head === "concat" || head === "conj") && expr.items.length === 3) {
      const a = checkExpr(state, expr.items[1]!, env, pc);
      const b = checkExpr(state, expr.items[2]!, env, pc);
      if (head === "concat") {
        const joinedPayload =
          a.payload && b.payload && a.payload.length + b.payload.length <= MAX_EXACT_PAYLOAD_LEN
            ? [...a.payload, ...b.payload]
            : undefined;
        return {
          taint: joinTaint(a.taint, b.taint, state.lattices),
          elem: joinFlowTypes(elementFlowOf(a, state.lattices), elementFlowOf(b, state.lattices), state.lattices),
          ...(joinedPayload ? { payload: joinedPayload } : {}),
        };
      }
      const nextElem =
        a.elem || a.payload?.length
          ? joinFlowTypes(elementFlowOf(a, state.lattices), b, state.lattices)
          : b;
      const nextPayload =
        a.payload && a.payload.length + 1 <= MAX_EXACT_PAYLOAD_LEN ? [...a.payload, b] : undefined;
      return {
        taint: a.taint,
        elem: nextElem,
        ...(nextPayload ? { payload: nextPayload } : {}),
      };
    }
  }

  // General function / service / constructor application: (callee arg1 arg2 ...)
  const calleeExpr = expr.items[0]!;
  const argExprs = expr.items.slice(1);
  const calleeName = calleeExpr._tag === "Sym" ? calleeExpr.name : undefined;
  const calleeFlow = checkExpr(state, calleeExpr, env, pc);
  const argFlows = argExprs.map((arg) => checkExpr(state, arg, env, pc));
  const argSpans = argExprs.map(spanOf);
  return applyCallFlow(state, calleeFlow, calleeName, argFlows, argSpans, pc, spanOf(expr));
}

// ---------------------------------------------------------------------------
// Top-Level Program Checker
// ---------------------------------------------------------------------------

interface ParsedDefine {
  readonly name: string;
  readonly params?: readonly SExpr[] | undefined;
  readonly body: readonly SExpr[];
  readonly valueExpr?: SExpr | undefined;
  readonly span: Span;
}

function parseTopLevelDefine(expr: List): ParsedDefine | undefined {
  const head = headSym(expr);
  if (!head || expr.items.length < 3) return undefined;

  // Macro-expanded operation form on the host service path: (__operation name [p1 p2] body...)
  if (
    head === "__operation" &&
    expr.items.length >= 4 &&
    expr.items[1]?._tag === "Sym" &&
    expr.items[2]?._tag === "Vector"
  ) {
    return {
      name: expr.items[1].name,
      params: expr.items[2].items,
      body: expr.items.slice(3),
      span: spanOf(expr),
    };
  }

  if (head === "define") {
    const target = expr.items[1]!;

    // (define (fn-name p1 p2) body...)
    if (target._tag === "List" && target.items[0]?._tag === "Sym") {
      return {
        name: target.items[0].name,
        params: target.items.slice(1),
        body: expr.items.slice(2),
        span: spanOf(expr),
      };
    }

    if (target._tag === "Sym") {
      // (define fn-name [p1 p2] body...)
      if (expr.items.length >= 4 && expr.items[2]?._tag === "Vector") {
        return {
          name: target.name,
          params: expr.items[2].items,
          body: expr.items.slice(3),
          span: spanOf(expr),
        };
      }

      // (define name (fn [p1 p2] body...))
      const val = expr.items[2]!;
      if (val._tag === "List" && headSym(val) === "fn" && val.items.length >= 3 && val.items[1]?._tag === "Vector") {
        return {
          name: target.name,
          params: val.items[1].items,
          body: val.items.slice(2),
          span: spanOf(expr),
        };
      }

      // (define name valueExpr)
      return {
        name: target.name,
        body: [val],
        valueExpr: val,
        span: spanOf(expr),
      };
    }
  }

  return undefined;
}

/**
 * RFC 0039 Stage 2 — Rule 7 (`layer` / `__layer` methods):
 * Check a service layer declaration in either surface syntax
 * `(layer Name :provides Service :setup [...] (define method [args] body) ...)`
 * or macro-expanded host syntax
 * `(__layer Name (:provides Service) (:setup [...]) (:methods (method [args] body) ...))`.
 *
 * Evaluates `:setup` bindings, registers layer-local helpers, binds each
 * service method's parameters to the corresponding `Service.method` signature,
 * checks the method body for sink violations, and verifies the method's result
 * against any explicit return classification in the service signature.
 */
function checkLayerDecl(
  state: CheckerState,
  expr: List,
  env: ReadonlyMap<string, FlowType>,
): void {
  const args = expr.items.slice(2);
  if (args.length === 0) return;

  let serviceName: string | undefined;
  let setupVec: Vector | undefined;
  let hasStructuredClause = false;
  const methods: {
    readonly name: string;
    readonly params: readonly SExpr[];
    readonly body: readonly SExpr[];
    readonly span: Span;
  }[] = [];

  for (let i = 0; i < args.length; i++) {
    const item = args[i]!;
    if (item._tag === "Sym" && item.name === ":provides" && args[i + 1]?._tag === "Sym") {
      serviceName = (args[++i] as Extract<SExpr, { readonly _tag: "Sym" }>).name;
      hasStructuredClause = true;
    } else if (item._tag === "Sym" && item.name === ":setup" && args[i + 1]?._tag === "Vector") {
      setupVec = args[++i] as Vector;
      hasStructuredClause = true;
    } else if (item._tag === "List" && item.items.length >= 2) {
      const clauseHead = headSym(item);
      if (clauseHead === ":provides" && item.items[1]?._tag === "Sym") {
        serviceName = item.items[1].name;
        hasStructuredClause = true;
      } else if (clauseHead === ":setup" && item.items[1]?._tag === "Vector") {
        setupVec = item.items[1];
        hasStructuredClause = true;
      } else if (clauseHead === ":methods") {
        hasStructuredClause = true;
        for (const m of item.items.slice(1)) {
          if (m._tag !== "List" || m.items.length < 2 || m.items[0]?._tag !== "Sym") continue;
          const hasParams = m.items[1]?._tag === "Vector" && m.items.length >= 3;
          methods.push({
            name: unaliasMethodName(m.items[0].name),
            params: hasParams ? (m.items[1] as Vector).items : [],
            body: hasParams ? m.items.slice(2) : m.items.slice(1),
            span: spanOf(m),
          });
        }
      } else if (clauseHead === "define") {
        hasStructuredClause = true;
        const parsed = parseTopLevelDefine(item);
        if (parsed) {
          methods.push({
            name: unaliasMethodName(parsed.name),
            params: parsed.params ?? [],
            body: parsed.body,
            span: parsed.span,
          });
        }
      }
    }
  }

  // Composed layer form: (layer AppLayer (layer-merge A B))
  if (!hasStructuredClause) {
    checkExpr(state, args[0]!, env, BOTTOM_TAINT);
    return;
  }

  const layerEnv = new Map(env);
  const setupPc = setupVec
    ? bindSequenceSteps(state, setupVec.items, layerEnv, BOTTOM_TAINT, true).pc
    : BOTTOM_TAINT;

  const serviceImpls: typeof methods = [];
  for (const m of methods) {
    if (serviceName && state.annotations.has(`${serviceName}.${m.name}`)) {
      serviceImpls.push(m);
    } else if (m.params.length > 0) {
      layerEnv.set(m.name, {
        taint: BOTTOM_TAINT,
        closure: {
          siteId: `layer:${m.name}@${m.span.sourceId ?? ""}:${m.span.start}:${m.span.end}`,
          name: m.name,
          params: m.params,
          body: m.body,
          env: captureClosureEnv(state, m.params, m.body, layerEnv),
        },
      });
    } else {
      layerEnv.set(m.name, checkExprSequence(state, m.body, layerEnv, setupPc));
    }
  }

  for (const impl of serviceImpls) {
    const fullName = `${serviceName}.${impl.name}`;
    const declared = state.annotations.get(fullName);
    const sig = declared?.fnSig;
    const methodEnv = new Map(layerEnv);
    for (let i = 0; i < impl.params.length; i++) {
      const param = impl.params[i]!;
      if (param._tag === "Sym" && param.name === "&") break;
      bindPattern(state, param, sig?.params[i] ?? UNTAINTED, methodEnv);
    }
    const bodyFlow = checkExprSequence(state, impl.body, methodEnv, setupPc);
    const expectedRet = sig?.hasExplicitReturnClassification
      ? sig.ret
      : declared && !sig && hasAnyClassification(declared)
        ? declared
        : undefined;
    if (expectedRet) {
      checkFlowAgainstExpected(
        state,
        bodyFlow,
        expectedRet,
        impl.body.length > 0 ? spanOf(impl.body[impl.body.length - 1]!) : impl.span,
        fullName,
        setupPc,
      );
    }
  }
}

/**
 * Run static lattice information-flow analysis over a parsed Forma program.
 */
export function checkProgramInfoFlow(
  exprs: readonly SExpr[],
  options?: InfoFlowCheckOptions,
): InfoFlowCheckResult {
  const topEnv = new Map<string, FlowType>();
  const state: CheckerState = {
    lattices: new Map(),
    levelIndex: new Map(),
    typeDefs: new Map(),
    resolvedTypes: new Map(),
    errorDefs: new Map(),
    constructors: new Map(),
    annotations: new Map(),
    refStore: new Map(),
    refSiteIds: new Map(),
    nextRefId: 0,
    refStoreEpoch: 0,
    diagnostics: [],
    diagKeys: new Set(),
    activeCalls: new Map(),
    callStack: [],
    callMemo: new Map(),
    topEnv,
  };

  if (options?.lattices) {
    for (const lat of options.lattices) {
      registerLattice(state, lat);
    }
  }

  // Pass 1: Parse and validate all `(lattice ...)` declarations.
  for (const expr of exprs) {
    if (expr._tag === "List" && headSym(expr) === "lattice") {
      const parsed = parseLatticeDecl(expr);
      if (parsed.diagnostic) {
        pushDiagnostic(state, parsed.diagnostic);
      } else if (parsed.lattice) {
        registerLattice(state, parsed.lattice);
      }
    }
  }

  // Pass 2a: Collect type, record, error, and class declarations (so annotations can reference them).
  for (const expr of exprs) {
    if (expr._tag !== "List") continue;
    const head = headSym(expr);
    if (
      head === "type" ||
      head === "record" ||
      head === "__sum-type" ||
      head === "__type-alias"
    ) {
      collectTypeAndRecordDecl(state, expr);
    } else if (
      head === "error" ||
      head === "__error" ||
      head === "class" ||
      head === "__class" ||
      head === "__record-type"
    ) {
      collectErrorOrClassDecl(state, expr);
    }
  }

  // Eagerly resolve all declared types/records so unknown security levels are diagnosed even if unused.
  for (const [typeName, rawBody] of state.typeDefs) {
    if (!state.resolvedTypes.has(typeName)) {
      const resolved = resolveTypeSExpr(state, rawBody, new Set([typeName]));
      state.resolvedTypes.set(typeName, { ...resolved, typeName });
    }
  }

  // Pass 2b: Resolve services and top-level `(: name Type)` annotations.
  for (const expr of exprs) {
    if (expr._tag !== "List") continue;
    const head = headSym(expr);
    if (head === "service" || head === "__service") {
      collectServiceDecl(state, expr);
      continue;
    }
    if (head === ":" && expr.items.length === 3 && expr.items[1]?._tag === "Sym") {
      const name = expr.items[1].name;
      const flow = resolveTypeSExpr(state, expr.items[2]!);
      const namedFlow: FlowType = flow.fnSig
        ? { ...flow, fnSig: { ...flow.fnSig, name } }
        : flow;
      state.annotations.set(name, namedFlow);
    }
  }

  // Pass 2c: Pre-register all top-level function closures in `topEnv` so forward
  // and mutually recursive calls resolve their bodies (RFC 0039 Stage 2 — Rule 3).
  for (const [name, flow] of state.annotations) {
    topEnv.set(name, flow);
  }
  const parsedTopDefs = new Map<SExpr, ParsedDefine>();
  const topClosures = new Map<string, ClosureFlow>();
  for (const expr of exprs) {
    if (expr._tag !== "List") continue;
    const def = parseTopLevelDefine(expr);
    if (!def) continue;
    parsedTopDefs.set(expr, def);
    if (def.params) {
      const declared = state.annotations.get(def.name);
      const closure: ClosureFlow = {
        siteId: `top:${def.name}@${def.span.sourceId ?? ""}:${def.span.start}:${def.span.end}`,
        name: def.name,
        params: def.params,
        body: def.body,
        env: topEnv,
        isTopLevel: true,
      };
      topClosures.set(def.name, closure);
      topEnv.set(def.name, declared ? { ...declared, closure } : { taint: BOTTOM_TAINT, closure });
    }
  }

  // Pass 3: Check all top-level definitions, layers, and expressions.
  for (const expr of exprs) {
    if (expr._tag === "List") {
      const head = headSym(expr);
      if (
        head === "lattice" ||
        head === "type" ||
        head === "record" ||
        head === "error" ||
        head === "__error" ||
        head === "class" ||
        head === "__class" ||
        head === "__record-type" ||
        head === "service" ||
        head === "__service" ||
        head === "__sum-type" ||
        head === "__type-alias" ||
        (head === ":" && expr.items.length === 3 && expr.items[1]?._tag === "Sym")
      ) {
        continue;
      }

      if (head === "layer" || head === "__layer") {
        checkLayerDecl(state, expr, topEnv);
        continue;
      }

      const def = parsedTopDefs.get(expr);
      if (def) {
        const declared = state.annotations.get(def.name);

        if (def.params) {
          const closure = topClosures.get(def.name)!;
          const defaultArgs: FlowType[] = [];
          for (let i = 0; i < def.params.length; i++) {
            const param = def.params[i]!;
            if (param._tag === "Sym" && param.name === "&") break;
            defaultArgs.push(declared?.fnSig?.params[i] ?? UNTAINTED);
          }
          // Route Pass 3 function checks through `invokeClosureFlow` when lattices
          // are present so deep chains of helper definitions share `state.callMemo`
          // and run in O(N) rather than O(N^2). When no lattices are declared, still
          // walk the body directly so inline `flow/unknown-level` errors are caught.
          let bodyFlow: FlowType;
          if (state.lattices.size > 0) {
            bodyFlow =
              invokeClosureFlow(
                state,
                closure,
                BOTTOM_TAINT,
                defaultArgs,
                declared?.fnSig,
                BOTTOM_TAINT,
                def.span,
              ) ?? UNTAINTED;
          } else {
            const fnEnv = new Map(topEnv);
            bindClosureParams(state, def.params, defaultArgs, declared?.fnSig, fnEnv);
            bodyFlow = checkExprSequence(state, def.body, fnEnv, BOTTOM_TAINT);
          }
          if (declared?.fnSig?.hasExplicitReturnClassification) {
            checkFlowAgainstExpected(
              state,
              bodyFlow,
              declared.fnSig.ret,
              def.body.length > 0 ? spanOf(def.body[def.body.length - 1]!) : def.span,
              def.name,
              BOTTOM_TAINT,
            );
          }
          continue;
        }

        // Value definition: (define name expr)
        const valFlow = checkExpr(state, def.valueExpr!, topEnv, BOTTOM_TAINT);
        const prevTop = topEnv.get(def.name);
        let nextTop: FlowType;
        if (declared) {
          checkFlowAgainstExpected(
            state,
            valFlow,
            declared,
            spanOf(def.valueExpr!),
            def.name,
            BOTTOM_TAINT,
          );
          nextTop = hasAnyClassification(declared)
            ? mergeAnnotatedFlow(valFlow, declared, state.lattices)
            : valFlow;
        } else {
          nextTop = valFlow;
        }
        topEnv.set(def.name, nextTop);
        if (
          !prevTop ||
          serializeFlowKey(widenFlowType(nextTop, state.lattices), state.lattices) !==
            serializeFlowKey(widenFlowType(prevTop, state.lattices), state.lattices)
        ) {
          state.callMemo.clear();
        }
        continue;
      }
    }

    // Standalone top-level expression
    checkExpr(state, expr, topEnv, BOTTOM_TAINT);
  }

  return {
    ok: state.diagnostics.length === 0,
    lattices: state.lattices,
    diagnostics: state.diagnostics,
  };
}

// ---------------------------------------------------------------------------
// Zero Runtime Overhead Erasure
// ---------------------------------------------------------------------------

/**
 * Recursively erase `(Classified T Level)` -> `T` inside a type expression.
 */
export function eraseClassifiedTypeExpr(expr: SExpr): SExpr {
  switch (expr._tag) {
    case "List": {
      if (expr.items.length === 3 && headSym(expr) === "Classified") {
        return eraseClassifiedTypeExpr(expr.items[1]!);
      }
      const nextItems = expr.items.map(eraseClassifiedTypeExpr);
      const changed = nextItems.some((item, i) => item !== expr.items[i]);
      return changed ? ({ ...expr, items: nextItems } as List) : expr;
    }
    case "Vector": {
      const nextItems = expr.items.map(eraseClassifiedTypeExpr);
      const changed = nextItems.some((item, i) => item !== expr.items[i]);
      return changed ? ({ ...expr, items: nextItems } as Vector) : expr;
    }
    case "Set": {
      const nextItems = expr.items.map(eraseClassifiedTypeExpr);
      const changed = nextItems.some((item, i) => item !== expr.items[i]);
      return changed ? ({ ...expr, items: nextItems } as SSet) : expr;
    }
    case "Map": {
      let changed = false;
      const nextPairs = expr.pairs.map(([k, v]) => {
        const nk = eraseClassifiedTypeExpr(k);
        const nv = eraseClassifiedTypeExpr(v);
        if (nk !== k || nv !== v) changed = true;
        return [nk, nv] as const;
      });
      return changed ? ({ ...expr, pairs: nextPairs } as SMap) : expr;
    }
    default:
      return expr;
  }
}

function eraseClassifiedInExpr(expr: SExpr): SExpr {
  switch (expr._tag) {
    case "List": {
      const head = headSym(expr);
      if (
        head === "type" ||
        head === "record" ||
        head === "class" ||
        head === "error" ||
        head === "service" ||
        head === "__service" ||
        head === "__schema" ||
        head === "__class" ||
        head === "__error" ||
        head === "__sum-type" ||
        head === "__type-alias"
      ) {
        return eraseClassifiedTypeExpr(expr);
      }
      if ((head === ":" || head === "as") && expr.items.length === 3) {
        const nextVal = eraseClassifiedInExpr(expr.items[1]!);
        const nextType = eraseClassifiedTypeExpr(expr.items[2]!);
        if (nextVal !== expr.items[1] || nextType !== expr.items[2]) {
          return { ...expr, items: [expr.items[0]!, nextVal, nextType] };
        }
        return expr;
      }
      const nextItems = expr.items.map(eraseClassifiedInExpr);
      const changed = nextItems.some((item, i) => item !== expr.items[i]);
      return changed ? ({ ...expr, items: nextItems } as List) : expr;
    }
    case "Vector": {
      const nextItems = expr.items.map(eraseClassifiedInExpr);
      const changed = nextItems.some((item, i) => item !== expr.items[i]);
      return changed ? ({ ...expr, items: nextItems } as Vector) : expr;
    }
    case "Set": {
      const nextItems = expr.items.map(eraseClassifiedInExpr);
      const changed = nextItems.some((item, i) => item !== expr.items[i]);
      return changed ? ({ ...expr, items: nextItems } as SSet) : expr;
    }
    case "Map": {
      let changed = false;
      const nextPairs = expr.pairs.map(([k, v]) => {
        const nk = eraseClassifiedInExpr(k);
        const nv = eraseClassifiedInExpr(v);
        if (nk !== k || nv !== v) changed = true;
        return [nk, nv] as const;
      });
      return changed ? ({ ...expr, pairs: nextPairs } as SMap) : expr;
    }
    default:
      return expr;
  }
}

/**
 * Strip compile-time `(lattice ...)` declarations and erase `(Classified T Level)` -> `T`
 * so information-flow types incur zero runtime overhead.
 */
export function stripLatticeFormsForRuntime(exprs: readonly SExpr[]): readonly SExpr[] {
  const out: SExpr[] = [];
  for (const expr of exprs) {
    if (expr._tag === "List" && headSym(expr) === "lattice") {
      continue;
    }
    out.push(eraseClassifiedInExpr(expr));
  }
  return out;
}
