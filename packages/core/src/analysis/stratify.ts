import { tarjanSccs } from "../internal/scc.js";

/** The relation 'from' depends on 'to'. Retain application metadata on the edge. */
export interface RelationDependency {
  readonly from: string;
  readonly to: string;
  readonly kind: "positive" | "negative" | "aggregate";
}

export type Stratification<E extends RelationDependency> =
  | { readonly ok: false; readonly conflicts: readonly {
      readonly edge: E; readonly members: readonly string[];
    }[] }
  | { readonly ok: true; readonly strata: ReadonlyMap<string, number>; readonly components: readonly {
      readonly members: readonly string[]; readonly stratum: number; readonly recursive: boolean;
    }[] };

/** Minimal strata, with dependencies before dependents within a stratum. */
export function stratifyDependencies<E extends RelationDependency>(
  relations: Iterable<string>, edges: readonly E[],
): Stratification<E> {
  const outgoing = new Map<string, E[]>();
  for (const name of relations) outgoing.set(name, []);
  for (const edge of edges) {
    if (edge.kind !== "positive" && edge.kind !== "negative" && edge.kind !== "aggregate") {
      throw new TypeError("Unknown dependency kind: " + edge.kind);
    }
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    if (!outgoing.has(edge.to)) outgoing.set(edge.to, []);
    outgoing.get(edge.from)!.push(edge);
  }
  const groups = tarjanSccs([...outgoing.keys()].sort(), name =>
    outgoing.get(name)!.map(edge => edge.to).sort());
  const owner = new Map<string, string[]>();
  for (const members of groups) {
    members.sort();
    for (const name of members) owner.set(name, members);
  }
  const conflicts = edges.filter(edge => edge.kind !== "positive" && owner.get(edge.from) === owner.get(edge.to))
    .map(edge => ({ edge, members: owner.get(edge.from)! }));
  if (conflicts.length) return { ok: false, conflicts };

  const strata = new Map<string, number>();
  const components = groups.map(members => {
    let stratum = 0;
    let recursive = members.length > 1;
    for (const name of members) for (const edge of outgoing.get(name)!) {
      if (owner.get(edge.to) === members) {
        recursive = true;
        continue;
      }
      const required = strata.get(edge.to)! + (edge.kind === "positive" ? 0 : 1);
      stratum = Math.max(stratum, required);
    }
    for (const name of members) strata.set(name, stratum);
    return { members, stratum, recursive };
  });
  components.sort((a, b) => a.stratum - b.stratum);
  return { ok: true, strata, components };
}
