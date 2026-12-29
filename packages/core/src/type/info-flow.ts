/**
 * Lattice Information-Flow / PII Taint Type Checker (`lattice` & `Classified`).
 *
 * Self-contained, 100% browser-safe static information-flow analysis pass:
 * - Parses `(lattice Name [L1 < L2 < ...])` declarations (linear chains and
 *   arbitrary partial orders), validates acyclicity (`flow/cyclic-lattice`),
 *   and computes reflexive-transitive reachability (`flowsTo`) and least upper
 *   bound (`join`).
 * - Recognizes `(Classified T Level)` in `type`, `record`, `service`, and `:`
 *   annotations.
 * - Tracks classification levels through variable bindings, record fields
 *   (`nurse.ssn`, `(get nurse :ssn)`, `(:ssn nurse)`), function/service calls,
 *   `let`/`do!` bindings, joins across `if`/`cond`/`match` branches, and
 *   implicit flows (branching on a sensitive condition taints both branch
 *   results and sinks executed inside the branch).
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
  readonly name?: string | undefined;
  readonly params: readonly SExpr[];
  readonly body: readonly SExpr[];
  readonly env: ReadonlyMap<string, FlowType>;
}

interface FlowType {
  readonly taint: TaintLevel;
  readonly fields?: ReadonlyMap<string, FlowType> | undefined;
  readonly fnSig?: FnFlowSig | undefined;
  readonly closure?: ClosureFlow | undefined;
  readonly typeName?: string | undefined;
  readonly payload?: readonly FlowType[] | undefined;
  readonly isUnit?: boolean | undefined;
}

const UNTAINTED: FlowType = { taint: BOTTOM_TAINT };
const UNTAINTED_UNIT: FlowType = { taint: BOTTOM_TAINT, isUnit: true };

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

function joinFlowTypes(
  a: FlowType,
  b: FlowType,
  lattices: ReadonlyMap<string, SecurityLattice>,
): FlowType {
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

  let payload: FlowType[] | undefined;
  if (a.payload && b.payload && a.payload.length === b.payload.length) {
    payload = a.payload.map((pa, idx) => joinFlowTypes(pa, b.payload![idx]!, lattices));
  }

  return {
    taint,
    ...(fields ? { fields } : {}),
    ...(payload ? { payload } : {}),
    ...(a.fnSig && !b.fnSig ? { fnSig: a.fnSig } : {}),
    ...(b.fnSig && !a.fnSig ? { fnSig: b.fnSig } : {}),
    ...(a.isUnit && b.isUnit ? { isUnit: true } : {}),
  };
}

function lookupFieldFlow(
  rec: FlowType,
  fieldKey: string,
  lattices: ReadonlyMap<string, SecurityLattice>,
): FlowType {
  const key = normalizeFieldKey(fieldKey);
  const fieldFlow = rec.fields?.get(key);
  if (!fieldFlow) return scalarFlow(rec.taint);
  return withJoinedTaint(fieldFlow, rec.taint, lattices, rec.taint.implicit);
}

/** Collect maximum taint contained anywhere inside a FlowType (including record fields / payloads). */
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
  if (flow.payload) {
    for (const p of flow.payload) {
      acc = joinTaint(acc, deepTaintOf(p, lattices, seen), lattices);
    }
  }
  return acc;
}

function hasAnyClassification(flow: FlowType, seen = new Set<FlowType>()): boolean {
  if (seen.has(flow)) return false;
  seen.add(flow);
  if (flow.taint.levels.length > 0) return true;
  if (flow.fields) {
    for (const f of flow.fields.values()) {
      if (hasAnyClassification(f, seen)) return true;
    }
  }
  if (flow.payload) {
    for (const p of flow.payload) {
      if (hasAnyClassification(p, seen)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Checker Context & Type Expression Resolution
// ---------------------------------------------------------------------------

interface CheckerState {
  readonly lattices: Map<string, SecurityLattice>;
  readonly levelIndex: Map<string, LevelRef>;
  readonly typeDefs: Map<string, SExpr>;
  readonly resolvedTypes: Map<string, FlowType>;
  readonly constructors: Map<string, FnFlowSig>;
  readonly annotations: Map<string, FlowType>;
  readonly diagnostics: InfoFlowDiagnostic[];
  readonly activeCalls: Set<string>;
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
    if (rawDef && !visitingTypes.has(expr.name)) {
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

  // (Classified T Level)
  if (head === "Classified") {
    if (expr.items.length !== 3) {
      state.diagnostics.push({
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
      state.diagnostics.push({
        code: "flow/unknown-level",
        severity: "error",
        span: spanOf(levelExpr),
        message: "Security level in (Classified T Level) must be a symbol.",
      });
      return baseFlow;
    }
    const levelRef = state.levelIndex.get(levelExpr.name);
    if (!levelRef) {
      state.diagnostics.push({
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

  // (Effect SuccessType [Errors] [Requirements]) -> unwrap SuccessType for flow tracking
  if (head === "Effect" && expr.items.length >= 2) {
    return resolveTypeSExpr(state, expr.items[1]!, visitingTypes);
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

  // (Option T), (List T), (Box T), or parameterized type alias
  const rawDef = state.typeDefs.get(head);
  if (rawDef && !visitingTypes.has(head)) {
    visitingTypes.add(head);
    const resolved = resolveTypeSExpr(state, rawDef, visitingTypes);
    visitingTypes.delete(head);
    return { ...resolved, typeName: head };
  }

  // Generic container wrapping a classified type (e.g. (Option (Classified String PII)))
  if (expr.items.length >= 2) {
    let accTaint = BOTTOM_TAINT;
    for (let i = 1; i < expr.items.length; i++) {
      const argFlow = resolveTypeSExpr(state, expr.items[i]!, visitingTypes);
      accTaint = joinTaint(accTaint, argFlow.taint, state.lattices);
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

  // (type Name Body) / (type (Name a ...) Body) / (record Name Body)
  const nameItem = expr.items[1]!;
  let typeName: string | undefined;
  if (nameItem._tag === "Sym") {
    typeName = nameItem.name;
  } else if (nameItem._tag === "List" && nameItem.items[0]?._tag === "Sym") {
    typeName = nameItem.items[0].name;
  }
  if (!typeName) return;

  const body = expr.items[2]!;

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
        const arrowIdx = con.items.findIndex(
          (item, idx) => idx > 0 && item._tag === "Sym" && item.name === "->",
        );
        const fieldExprs = arrowIdx === -1 ? con.items.slice(1) : con.items.slice(1, arrowIdx);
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
          if (m.items.length === 2) {
            registerMethod(m.items[0].name, m.items[1]!);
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
            registerMethod(m.items[0].name, arrowExpr);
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
  const effectiveActual = joinTaint(actual.taint, pc, state.lattices, true);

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
        state.diagnostics.push({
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

  // Recursively check record field classifications when both sides have fields.
  if (expected.fields && actual.fields) {
    for (const [key, expectedField] of expected.fields) {
      const actualField = actual.fields.get(key);
      if (actualField) {
        const fieldEffective = withJoinedTaint(actualField, effectiveActual, state.lattices);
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

  // Map destructuring: {:name n :ssn s}
  if (pat._tag === "Map") {
    for (const [k, v] of pat.pairs) {
      const key = mapKeyName(k);
      if (!key) continue;
      const fieldFlow = lookupFieldFlow(valueFlow, key, state.lattices);
      bindPattern(state, v, fieldFlow, env);
    }
    return;
  }

  // Vector destructuring: [a b]
  if (pat._tag === "Vector") {
    for (let i = 0; i < pat.items.length; i++) {
      const item = pat.items[i]!;
      const elemFlow = valueFlow.payload?.[i] ?? scalarFlow(deepTaintOf(valueFlow, state.lattices));
      bindPattern(state, item, withJoinedTaint(elemFlow, valueFlow.taint, state.lattices), env);
    }
    return;
  }

  // Constructor pattern: (Some x), (Circle {:radius r})
  if (pat._tag === "List" && pat.items.length > 0 && pat.items[0]?._tag === "Sym") {
    const conName = pat.items[0].name;
    const conSig = state.constructors.get(conName);
    for (let i = 1; i < pat.items.length; i++) {
      const subPat = pat.items[i]!;
      const payloadFlow =
        valueFlow.payload?.[i - 1] ??
        conSig?.params[i - 1] ??
        scalarFlow(deepTaintOf(valueFlow, state.lattices));
      bindPattern(
        state,
        subPat,
        withJoinedTaint(payloadFlow, valueFlow.taint, state.lattices),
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
        current = lookupFieldFlow(current, parts[i]!, state.lattices);
      }
      return current;
    }
  }

  return undefined;
}

function checkExprSequence(
  state: CheckerState,
  exprs: readonly SExpr[],
  env: ReadonlyMap<string, FlowType>,
  pc: TaintLevel,
): FlowType {
  if (exprs.length === 0) return withJoinedTaint(UNTAINTED_UNIT, pc, state.lattices, true);
  let last: FlowType = UNTAINTED_UNIT;
  for (const e of exprs) {
    last = checkExpr(state, e, env, pc);
  }
  return last;
}

function unwrapEffectBind(expr: SExpr): SExpr {
  if (expr._tag === "List" && expr.items.length === 2 && headSym(expr) === "<-") {
    return expr.items[1]!;
  }
  return expr;
}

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
      for (const [k, v] of expr.pairs) {
        const key = mapKeyName(k);
        const valFlow = checkExpr(state, v, env, pc);
        if (key) fields.set(key, valFlow);
      }
      return {
        taint: pc.levels.length > 0 ? { levels: pc.levels, implicit: true } : BOTTOM_TAINT,
        fields,
      };
    }

    case "Vector":
    case "Set": {
      let acc = pc.levels.length > 0 ? { levels: pc.levels, implicit: true } : BOTTOM_TAINT;
      const elems: FlowType[] = [];
      for (const item of expr.items) {
        const itemFlow = checkExpr(state, item, env, pc);
        elems.push(itemFlow);
        acc = joinTaint(acc, deepTaintOf(itemFlow, state.lattices), state.lattices);
      }
      return { taint: acc, payload: elems };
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
    const bindings = expr.items[1].items;
    for (let i = 0; i + 1 < bindings.length; i += 2) {
      const pat = bindings[i]!;
      const valExpr = unwrapEffectBind(bindings[i + 1]!);
      const valFlow = checkExpr(state, valExpr, localEnv, pc);
      bindPattern(state, pat, valFlow, localEnv);
    }
    return checkExprSequence(state, expr.items.slice(2), localEnv, pc);
  }

  // (do! [x eff1 :let [a b] y eff2 ...] body...) or (do! expr1 expr2 ...)
  if (head === "do!" || head === "do") {
    if (expr.items.length >= 3 && expr.items[1]?._tag === "Vector") {
      const localEnv = new Map(env);
      const bindings = expr.items[1].items;
      for (let i = 0; i + 1 < bindings.length; i += 2) {
        const pat = bindings[i]!;
        const valRaw = bindings[i + 1]!;
        if (pat._tag === "Sym" && pat.name === ":let" && valRaw._tag === "Vector") {
          for (let j = 0; j + 1 < valRaw.items.length; j += 2) {
            const p = valRaw.items[j]!;
            const v = checkExpr(state, valRaw.items[j + 1]!, localEnv, pc);
            bindPattern(state, p, v, localEnv);
          }
          continue;
        }
        const valFlow = checkExpr(state, unwrapEffectBind(valRaw), localEnv, pc);
        bindPattern(state, pat, valFlow, localEnv);
      }
      return checkExprSequence(state, expr.items.slice(2), localEnv, pc);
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

  // (fn [p1 p2 ...] body...)
  if (head === "fn" && expr.items.length >= 3 && expr.items[1]?._tag === "Vector") {
    return {
      taint: pc.levels.length > 0 ? { levels: pc.levels, implicit: true } : BOTTOM_TAINT,
      closure: {
        params: expr.items[1].items,
        body: expr.items.slice(2),
        env: new Map(env),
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
    return withJoinedTaint(joined, branchPc, state.lattices, true);
  }

  // (when cond body...) / (unless cond body...)
  if ((head === "when" || head === "unless") && expr.items.length >= 2) {
    const condFlow = checkExpr(state, expr.items[1]!, env, pc);
    const condTaint = deepTaintOf(condFlow, state.lattices);
    const branchPc = joinTaint(pc, condTaint, state.lattices, true);
    const bodyFlow = checkExprSequence(state, expr.items.slice(2), env, branchPc);
    return withJoinedTaint(bodyFlow, branchPc, state.lattices, true);
  }

  // (cond test1 expr1 test2 expr2 ...)
  if (head === "cond" && expr.items.length >= 3) {
    let accPc = pc;
    let accResult: FlowType | undefined;
    for (let i = 1; i + 1 < expr.items.length; i += 2) {
      const testExpr = expr.items[i]!;
      const branchExpr = expr.items[i + 1]!;
      const isElse = testExpr._tag === "Sym" && (testExpr.name === ":else" || testExpr.name === "else");
      if (!isElse) {
        const testFlow = checkExpr(state, testExpr, env, accPc);
        accPc = joinTaint(accPc, deepTaintOf(testFlow, state.lattices), state.lattices, true);
      }
      const branchFlow = checkExpr(state, branchExpr, env, accPc);
      accResult = accResult ? joinFlowTypes(accResult, branchFlow, state.lattices) : branchFlow;
    }
    return withJoinedTaint(accResult ?? UNTAINTED_UNIT, accPc, state.lattices, true);
  }

  // (match scrutinee pat1 body1 pat2 body2 ...)
  if (head === "match" && expr.items.length >= 4) {
    const scrutFlow = checkExpr(state, expr.items[1]!, env, pc);
    const scrutTaint = deepTaintOf(scrutFlow, state.lattices);
    const branchPc = joinTaint(pc, scrutTaint, state.lattices, true);
    let accResult: FlowType | undefined;

    for (let i = 2; i + 1 < expr.items.length; i += 2) {
      const pat = expr.items[i]!;
      const body = expr.items[i + 1]!;
      const armEnv = new Map(env);
      bindPattern(state, pat, scrutFlow, armEnv);
      const armFlow = checkExpr(state, body, armEnv, branchPc);
      accResult = accResult ? joinFlowTypes(accResult, armFlow, state.lattices) : armFlow;
    }

    return withJoinedTaint(accResult ?? UNTAINTED_UNIT, branchPc, state.lattices, true);
  }

  // (get rec :field)
  if (head === "get" && expr.items.length === 3) {
    const recFlow = checkExpr(state, expr.items[1]!, env, pc);
    const key = mapKeyName(expr.items[2]!);
    if (key) {
      return lookupFieldFlow(recFlow, key, state.lattices);
    }
    const keyFlow = checkExpr(state, expr.items[2]!, env, pc);
    return scalarFlow(
      joinTaint(deepTaintOf(recFlow, state.lattices), deepTaintOf(keyFlow, state.lattices), state.lattices),
    );
  }

  // (:field rec) keyword accessor
  if (head && head.startsWith(":") && expr.items.length === 2) {
    const recFlow = checkExpr(state, expr.items[1]!, env, pc);
    return lookupFieldFlow(recFlow, head, state.lattices);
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

  // General function / service / constructor application: (callee arg1 arg2 ...)
  const calleeExpr = expr.items[0]!;
  const argExprs = expr.items.slice(1);
  const calleeName = calleeExpr._tag === "Sym" ? calleeExpr.name : undefined;
  const calleeFlow = checkExpr(state, calleeExpr, env, pc);
  const argFlows = argExprs.map((arg) => checkExpr(state, arg, env, pc));

  // Case 1: Known typed function/service/constructor signature
  if (calleeFlow.fnSig) {
    const sig = calleeFlow.fnSig;
    const sinkLabel = sig.name ?? calleeName;

    for (let i = 0; i < argFlows.length && i < sig.params.length; i++) {
      checkFlowAgainstExpected(
        state,
        argFlows[i]!,
        sig.params[i]!,
        spanOf(argExprs[i]!),
        sinkLabel,
        pc,
      );
    }

    // If this is a constructor, preserve actual argument flows in payload so match unpacks them.
    if (calleeName && state.constructors.has(calleeName)) {
      let argTaint = pc.levels.length > 0 ? { levels: pc.levels, implicit: true } : BOTTOM_TAINT;
      for (const af of argFlows) {
        argTaint = joinTaint(argTaint, af.taint, state.lattices);
      }
      return {
        ...sig.ret,
        taint: joinTaint(sig.ret.taint, argTaint, state.lattices),
        payload: argFlows,
      };
    }

    // Explicit return classification (including tracked declassification like Compliance.redact!):
    // returns the declared return flow type joined with enclosing pc.
    if (sig.hasExplicitReturnClassification) {
      return withJoinedTaint(sig.ret, pc, state.lattices, true);
    }

    // Unit-returning sink (e.g. Logger.info): returns Unit with enclosing pc.
    if (sig.ret.isUnit) {
      return withJoinedTaint(UNTAINTED_UNIT, pc, state.lattices, true);
    }

    // Unclassified / polymorphic signature: conservatively propagate argument taint + pc.
    let joinedArgs = joinTaint(calleeFlow.taint, pc, state.lattices, true);
    for (const af of argFlows) {
      joinedArgs = joinTaint(joinedArgs, deepTaintOf(af, state.lattices), state.lattices);
    }
    return withJoinedTaint(sig.ret, joinedArgs, state.lattices);
  }

  // Case 2: Unannotated local/user closure — check body with actual argument flows (cycle-guarded)
  if (calleeFlow.closure) {
    const closure = calleeFlow.closure;
    const callKey = closure.name ?? `anon@${calleeExpr.loc.start}`;
    if (!state.activeCalls.has(callKey)) {
      state.activeCalls.add(callKey);
      const callEnv = new Map(closure.env);
      for (let i = 0; i < closure.params.length; i++) {
        const param = closure.params[i]!;
        if (param._tag === "Sym" && param.name === "&") {
          const restParam = closure.params[i + 1];
          if (restParam) {
            let restTaint = BOTTOM_TAINT;
            for (let j = i; j < argFlows.length; j++) {
              restTaint = joinTaint(restTaint, deepTaintOf(argFlows[j]!, state.lattices), state.lattices);
            }
            bindPattern(state, restParam, scalarFlow(restTaint), callEnv);
          }
          break;
        }
        bindPattern(state, param, argFlows[i] ?? UNTAINTED, callEnv);
      }
      const callPc = joinTaint(pc, calleeFlow.taint, state.lattices, true);
      const res = checkExprSequence(state, closure.body, callEnv, callPc);
      state.activeCalls.delete(callKey);
      return res;
    }
  }

  // Case 3: Builtin or unknown function (e.g. `=`, `+`, `str`, `Some`, `Ok`)
  // Conservatively join all argument taint levels + callee taint + pc.
  let combined = joinTaint(calleeFlow.taint, pc, state.lattices, true);
  for (const af of argFlows) {
    combined = joinTaint(combined, deepTaintOf(af, state.lattices), state.lattices);
  }
  return {
    taint: combined,
    ...(argFlows.length > 0 ? { payload: argFlows } : {}),
  };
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
 * Run static lattice information-flow analysis over a parsed Forma program.
 */
export function checkProgramInfoFlow(
  exprs: readonly SExpr[],
  options?: InfoFlowCheckOptions,
): InfoFlowCheckResult {
  const state: CheckerState = {
    lattices: new Map(),
    levelIndex: new Map(),
    typeDefs: new Map(),
    resolvedTypes: new Map(),
    constructors: new Map(),
    annotations: new Map(),
    diagnostics: [],
    activeCalls: new Set(),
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
        state.diagnostics.push(parsed.diagnostic);
      } else if (parsed.lattice) {
        registerLattice(state, parsed.lattice);
      }
    }
  }

  // Pass 2a: Collect type and record declarations (so annotations can reference them).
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

  // Pass 3: Check all top-level definitions and expressions.
  const env = new Map<string, FlowType>(state.annotations);

  for (const expr of exprs) {
    if (expr._tag === "List") {
      const head = headSym(expr);
      if (
        head === "lattice" ||
        head === "type" ||
        head === "record" ||
        head === "service" ||
        head === "__service" ||
        head === "__sum-type" ||
        head === "__type-alias" ||
        (head === ":" && expr.items.length === 3 && expr.items[1]?._tag === "Sym")
      ) {
        continue;
      }

      const def = parseTopLevelDefine(expr);
      if (def) {
        const declared = state.annotations.get(def.name);

        if (def.params) {
          const fnEnv = new Map(env);
          if (declared?.fnSig) {
            for (let i = 0; i < def.params.length; i++) {
              const param = def.params[i]!;
              if (param._tag === "Sym" && param.name === "&") break;
              bindPattern(state, param, declared.fnSig.params[i] ?? UNTAINTED, fnEnv);
            }
            const bodyFlow = checkExprSequence(state, def.body, fnEnv, BOTTOM_TAINT);
            if (declared.fnSig.hasExplicitReturnClassification) {
              checkFlowAgainstExpected(
                state,
                bodyFlow,
                declared.fnSig.ret,
                def.body.length > 0 ? spanOf(def.body[def.body.length - 1]!) : def.span,
                def.name,
                BOTTOM_TAINT,
              );
            }
            env.set(def.name, declared);
          } else {
            // Unannotated function: check body once for unconditional leaks, and store closure
            // so call sites with tainted arguments also propagate and check sinks.
            for (const param of def.params) {
              if (param._tag === "Sym" && param.name === "&") break;
              bindPattern(state, param, UNTAINTED, fnEnv);
            }
            checkExprSequence(state, def.body, fnEnv, BOTTOM_TAINT);
            env.set(def.name, {
              taint: BOTTOM_TAINT,
              closure: {
                name: def.name,
                params: def.params,
                body: def.body,
                env: new Map(env),
              },
            });
          }
          continue;
        }

        // Value definition: (define name expr)
        const valFlow = checkExpr(state, def.valueExpr!, env, BOTTOM_TAINT);
        if (declared) {
          checkFlowAgainstExpected(
            state,
            valFlow,
            declared,
            spanOf(def.valueExpr!),
            def.name,
            BOTTOM_TAINT,
          );
          env.set(
            def.name,
            hasAnyClassification(declared) ? declared : valFlow,
          );
        } else {
          env.set(def.name, valFlow);
        }
        continue;
      }
    }

    // Standalone top-level expression
    checkExpr(state, expr, env, BOTTOM_TAINT);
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
