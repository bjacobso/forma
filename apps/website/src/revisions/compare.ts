import { createLanguage } from "@forma-language/forma";
import { compareThreeWay, createWorkspace, payloadChanges, semanticSnapshot } from "@forma-language/forma/analysis";

const prelude = `
(type LimitIR {:kind String :key String :amount Int})
(form (limit key amount) :types {:key (Declares Limit) :amount Int}
  :ir LimitIR {:kind "limit" :key (str key) :amount amount})
(type ClaimIR {:kind String :key String :limit String})
(form (claim key limit) :types {:key (Declares Claim) :limit (Refers Limit)}
  :ir ClaimIR {:kind "claim" :key (str key) :limit (str limit)})`;

export const sides = ["Base", "Desired", "Current"] as const;
export type Side = typeof sides[number];
export type Sources = Record<Side, string>;

export async function compare(sources: Sources) {
  const language = await createLanguage({ preludes: [{ id: "expenses.lisp", source: prelude }] });
  try {
    async function check(side: Side) {
      const workspace = await createWorkspace(language, { sources: [
        { path: "policy.md", source: sources[side] },
        { path: "claims.lisp", source: "(claim dinner meals)" },
      ] });
      const result = await workspace.check();
      if (!result.ok) {
        const issue = result.diagnostics.find(d => d.severity === "error");
        const line = issue?.span?.sourceId === "policy.md" ? issue.span.startLine : undefined;
        throw new Error(`${side}${line ? " · line " + line : ""} — ${issue?.message ?? "Check the meals declaration."}`);
      }
      const meal = result.declarations.find(d => d.summary.name === "meals" && d.summary.resultType === "Limit");
      if (!meal || result.declarations.length !== 2) throw new Error(side + " needs exactly one (limit meals …) declaration.");
      const { amount } = meal.payload as { amount: number };
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(side + " needs a non-negative whole dollar amount.");
      const snapshot = semanticSnapshot(result, { languageRevision: "expenses/v1", identity: d => d.summary.name });
      return { meal, amount, snapshot };
    }
    const base = await check("Base");
    const desired = await check("Desired");
    const current = await check("Current");
    const diff = compareThreeWay({ base: base.snapshot, desired: desired.snapshot, current: current.snapshot });
    const status = (["conflicts", "modified", "externallyModified", "converged", "unchanged"] as const)
      .find(key => diff[key].includes("meals"));
    if (!status) throw new Error("Restore the meals declaration to compare the three limits.");
    function describe(copy: typeof base) {
      const change = payloadChanges(base.meal, copy.meal).find(edit => edit.pointer === "/amount");
      return {
        amount: copy.amount, snapshot: copy.snapshot,
        line: change?.after?.source.span?.startLine ?? copy.meal.provenance.span?.startLine,
        changed: Boolean(change),
      };
    }
    return { status, diff, Base: describe(base), Desired: describe(desired), Current: describe(current) };
  } finally {
    await language.close();
  }
}

export type Result = Awaited<ReturnType<typeof compare>>;
export type Reply = { result: Result } | { error: string };
