import { createLanguage } from "@forma-language/forma";
import { createTypeScriptMapper, type MapperRenameRequest } from "@forma-language/forma/node";

async function renamePlan(request: MapperRenameRequest) {
  const mapper = await createTypeScriptMapper();
  const { edits } = mapper.planRename(request);
  const expected: string | undefined = edits[0]?.expected;
  // @ts-expect-error Require an explicit decision to trust the local compiler.
  mapper.planRename({ ...request, runExternalCode: false });
  return expected;
}
import { createWorkspace, type WorkspaceSnapshot } from "@forma-language/forma/analysis";

const language = await createLanguage({});
const workspace = await createWorkspace(language, { sources: [{ path: "a.md" }], resolve: async () => "" });
const snapshot: WorkspaceSnapshot = await workspace.check();
const withSyntax = await createWorkspace(language, { includeSyntax: true });
const syntax = (await withSyntax.check()).declarations[0]?.syntax;
const location: number | undefined = syntax?.holes.title?.[0]?.span.startOffset;
import { payloadWithSyntax } from "@forma-language/forma/analysis";
semanticSnapshot(await withSyntax.check(), { languageRevision: "syntax/v1", canonicalize: payloadWithSyntax });
semanticSnapshot(snapshot, { languageRevision: "groups/v1", groupAnonymous: d => d.summary.kind });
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
import { proveBoolean } from "@forma-language/forma/verification";
const proof = await proveBoolean({ variables: ["ok"] }, "ok");
if (proof.status === "counterexample") console.log(proof.witness.assignments);

import { projectForms, projectHoles } from "@forma-language/forma/analysis";
import { stratifyDependencies } from "@forma-language/forma/analysis";
const plan = stratifyDependencies([], [{ from: "a", to: "a", kind: "negative", rule: 1 }]);
if (plan.ok) {
  const level: number | undefined = plan.strata.get("a");
} else {
  const rule: number = plan.conflicts[0].edge.rule;
  // @ts-expect-error invalid graphs cannot be evaluated
  plan.components;
}
for (const form of projectForms(snapshot, {
  clause: { name: "one", when: "many" }, note: { title: "optional" },
})) {
  if (form.formName === "clause") {
    const start: number = form.holes.name.span.startOffset;
    form.holes.when.map(node => projectHoles(node, { field: "one" }).field.expression);
    // @ts-expect-error only note has a title
    form.holes.title;
  } else {
    const start: number | undefined = form.holes.title?.span.startOffset;
    // @ts-expect-error title can be absent
    form.holes.title.span;
  }
}

import { checkRuleBindings } from "@forma-language/forma/analysis";
const missing: number | undefined = checkRuleBindings([], [], [{ variable: "v", line: 2 }]).unbound[0]?.line;

import { traceRelationFlow } from "@forma-language/forma/analysis";
const flow = traceRelationFlow([["a", { field: "name" }]], [], [{ variable: "a", line: 2 }], () => false);
const sinkLine: number | undefined = flow.violations[0]?.sink.line;
const origin: string | undefined = flow.violations[0]?.label.field;

import { findInputDifference } from "@forma-language/forma/analysis";
const witness = findInputDifference({ hours: [30, 40] }, {
  limit: 2, before: x => x.hours > 30, after: x => x.hours > 40, equal: Object.is,
});
if (witness.status === "different") {
  const hours: 30 | 40 = witness.input.hours;
  const decision: boolean = witness.before;
}
