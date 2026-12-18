import { createLanguage } from "@forma-language/forma";
import { createWorkspace, type WorkspaceSnapshot } from "@forma-language/forma/analysis";

const language = await createLanguage({});
const workspace = await createWorkspace(language, { sources: [{ path: "a.md" }], resolve: async () => "" });
const snapshot: WorkspaceSnapshot = await workspace.check();
// @ts-expect-error snapshots are read-only
snapshot.sources.push({ path: "b", source: "" });
await language.close();
import { renameAt } from "@forma-language/forma/analysis";
const edits: readonly { path: string; newText: string }[] = renameAt(snapshot, "a.md", 1, "new");
import { authoringReference } from "@forma-language/forma/analysis";
const markdown: string = authoringReference(language).markdown;
import { compareSnapshots } from "@forma-language/forma/analysis";
const affected: string[] = compareSnapshots(snapshot, snapshot, { identity: d => d.summary.name }).affected;
import { compareThreeWay, resourceRules, semanticSnapshot, type SemanticSnapshot } from "@forma-language/forma/analysis";
const base: SemanticSnapshot = semanticSnapshot(snapshot, {
  ...resourceRules({ Doc: { key: ["key"] } }), languageRevision: "docs/v1",
});
const conflicts: string[] = compareThreeWay({ base, desired: base, current: base }).conflicts;
import {
  proveBoolean, exploreWorkflowModel, parseWorkflowModelFromSource, replayWorkflowModel,
  type WorkflowEvent, type WorkflowObservation, type WorkflowProposal,
} from "@forma-language/forma/verification";
const workflow = parseWorkflowModelFromSource("(workflow-model Sample (initial {}))");
if (workflow.model) {
  const trace: readonly WorkflowEvent[] = exploreWorkflowModel(workflow.model).counterexample?.steps ?? [];
  const history: readonly WorkflowObservation[] = replayWorkflowModel(workflow.model, trace);
  const actions: WorkflowProposal[] = Object.values(history[0]!.proposals);
  const keys: string[] = actions.map(action => action.key);
  // @ts-expect-error a proposal needs a stable key as well as a kind
  const incomplete: WorkflowProposal = { kind: "notify" };
}
const proof = await proveBoolean({ variables: ["ok"] }, "ok");
if (proof.status === "counterexample") console.log(proof.witness.assignments);
