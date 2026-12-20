import { expect, test } from "vitest";
import { stratifyDependencies, type RelationDependency } from "../src/Analysis.js";

test("all three-node signed graphs agree with repeated lower-bound propagation", () => {
  const names = ["a", "b", "c"];
  // Each ordered pair, including self-edges, is absent, positive or strict.
  for (let code = 0; code < 3 ** 9; code++) {
    let digits = code;
    const edges: RelationDependency[] = [];
    for (const from of names) for (const to of names) {
      const kind = digits % 3;
      digits = Math.floor(digits / 3);
      if (kind) edges.push({ from, to, kind: kind === 1 ? "positive" : "negative" });
    }
    // A simple path has at most two edges. Any increase on pass three
    // therefore requires a cycle containing a strict dependency.
    const levels = new Map(names.map(name => [name, 0]));
    let changed = false;
    for (let pass = 0; pass < names.length; pass++) {
      changed = false;
      for (const { from, to, kind } of edges) {
        const min = levels.get(to)! + Number(kind === "negative");
        if (levels.get(from)! < min) {
          levels.set(from, min);
          changed = true;
        }
      }
    }
    const result = stratifyDependencies(names, edges);
    expect(result.ok, "graph " + code).toBe(!changed);
    if (result.ok) expect(result.strata, "graph " + code).toEqual(levels);
  }
});
