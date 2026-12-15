import { SemanticHost, type SemanticOutcome, type SemanticTypedValue } from "@forma-language/semantic-host";
import { compareVerifiedRevisions } from "@forma-language/semantic-host/verification";
import { createFiniteDomainSolverAdapter, smtBackend } from "@forma-language/prelude-symbolic";
import runs from "../../../../examples/verified-expenses/evidence.json";

const moduleId = "policy.lisp";
const law = "within-meal-limit";
const meal = (value: number): SemanticTypedValue[] => [{ kind: "int", value }, { kind: "bool", value: true }];
function decision(outcome: SemanticOutcome) {
  if (outcome.kind !== "value" || outcome.value.kind !== "bool") throw new Error("Expected an approval decision");
  return outcome.value.value;
}

async function compare() {
  const host = new SemanticHost();
  const { sessionId } = await host.openSession();
  try {
    const [base, changed] = runs.map(({ source }) => {
      const start = source.indexOf("(prove");
      if (start < 0) throw new Error("Missing policy laws");
      return {
        source: '(import "forma:kernel" [or and])\n' + source.slice(0, start) + "(export needs-manager?)",
        laws: source.slice(start),
      };
    });
    if (base.laws !== changed.laws) throw new Error("Policy laws have changed");
    const left = await host.semanticPin({ sessionId, entryModuleId: moduleId,
      modules: [{ sourceId: moduleId, source: base.source }] });
    if (!left.ok) throw new Error(left.message);
    const right = await host.semanticTry({ sessionId, base: left.revision,
      edits: [{ kind: "replace-source", moduleId, source: changed.source }] });
    if (!right.ok) throw new Error(right.message);
    const result = await compareVerifiedRevisions(host, {
      sessionId, left: left.revision, right: right.revision, laws: base.laws,
      observation: { moduleId, exportName: "needs-manager?" },
      backends: [smtBackend(createFiniteDomainSolverAdapter({ intBounds: { min: 7499, max: 7501 } }))],
      cases: [7499, 7501].map(value => ({ id: String(value), args: meal(value) })),
      argumentsFor: (name, model) => name === law && typeof model.cents === "number" ? meal(model.cents) : undefined,
    });
    const comparison = result.comparison;
    if (!comparison?.ok) throw new Error(comparison ? comparison.message : "No inputs to compare");
    const report = comparison.report;
    const row = report.witnesses.find(w => w.caseId.startsWith("replay:"));
    const amount = result.cases.find(c => c.id === row?.caseId)?.args[0];
    if (!row || amount?.kind !== "int" || report.status !== "complete" || report.changed !== 1 || report.total !== 3) {
      throw new Error("The expected boundary could not be confirmed");
    }
    const revisions = [result.left, result.right].map((side, i) => {
      const evidence = side.report.evidence.find(e => e.name === law);
      if (!evidence || side.report.diagnostics.length) throw new Error("Could not verify the meal law");
      return {
        graph: side.revision.graphDigest, obligation: evidence.obligationHash,
        verdict: evidence.verdict, required: decision(i ? row.right : row.left),
      };
    });
    return { revisions, amount: amount.value, laws: result.left.lawsDigest, comparison: report.comparisonDigest };
  } finally {
    await host.closeSession({ sessionId });
  }
}

export type RevisionResult = Awaited<ReturnType<typeof compare>>;
const worker = self as unknown as DedicatedWorkerGlobalScope;
worker.onmessage = async () => {
  try { worker.postMessage({ result: await compare() }); }
  catch (error) { worker.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
};
