/**
 * Shared deterministic Tarjan strongly connected components helper.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

/**
 * Compute strongly connected components using Tarjan's algorithm.
 *
 * Visits `nodes` in the exact iteration order provided and traverses each
 * node's outgoing edges in the exact order returned by `getNeighbors`.
 * Returns SCCs in reverse topological order (dependencies before dependents):
 * if `A` has an edge to `B` and they belong to different SCCs, `B`'s SCC
 * appears before `A`'s SCC.
 */
export function tarjanSccs<T>(
  nodes: Iterable<T>,
  getNeighbors: (node: T) => Iterable<T>,
): T[][] {
  let index = 0;
  const indices = new Map<T, number>();
  const lowlink = new Map<T, number>();
  const onStack = new Set<T>();
  const stack: T[] = [];
  const sccs: T[][] = [];

  const strongConnect = (v: T): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of getNeighbors(v)) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: T[] = [];
      let w: T;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      sccs.push(scc);
    }
  };

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return sccs;
}
