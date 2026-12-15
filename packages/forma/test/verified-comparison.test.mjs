import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SemanticHost } from "@forma-language/forma/semantic";
import { compareVerifiedRevisions, verifyRevision } from "@forma-language/forma/semantic/verification";
import { createFiniteDomainSolverAdapter, smtBackend } from "@forma-language/forma/verification";

const source = readFileSync(new URL("../../../examples/verified-expenses/policy.lisp", import.meta.url), "utf8");
const implementation = '(import "forma:kernel" [or and])\n' + source.slice(0, source.indexOf("(prove")) + "(export needs-manager?)";
const laws = source.slice(source.indexOf("(prove"));
const moduleId = "policy.lisp";
const backends = [smtBackend(createFiniteDomainSolverAdapter({ intBounds: { min: 7499, max: 7501 } }))];
async function setup(t) {
  const host = new SemanticHost();
  const { sessionId } = await host.openSession();
  t.after(() => host.closeSession({ sessionId }));
  const base = await host.semanticPin({ sessionId, entryModuleId: moduleId,
    modules: [{ sourceId: moduleId, source: implementation }] });
  assert.equal(base.ok, true, base.message);
  return { host, sessionId, revision: base.revision };
}

test("solver counterexample becomes a typed comparison case against the same pinned revisions", async t => {
  const {host, sessionId, revision} = await setup(t);
  const candidate = await host.semanticTry({ sessionId, base: revision, edits: [
    { kind: "replace-source", moduleId, source: implementation.replace("> cents 7500", ">= cents 7500") },
  ] });
  assert.equal(candidate.ok, true, candidate.message);
  const result = await compareVerifiedRevisions(host, {
    sessionId, laws, backends, left: revision, right: candidate.revision,
    observation: { moduleId, exportName: "needs-manager?" },
    argumentsFor: (law, model) => law === "within-meal-limit" ?
      [{kind:"int", value:model.cents}, {kind:"bool", value:true}] : undefined,
  });
  assert.equal(result.left.lawsDigest, result.right.lawsDigest);
  assert.equal(result.left.report.evidence[0].verdict, "bounded");
  assert.equal(result.right.report.evidence[0].verdict, "refuted", JSON.stringify(result.right.report));
  assert.equal(result.cases[0].args[0].value, 7500);
  assert.equal(result.comparison.ok, true, result.comparison.message);
  assert.equal(result.comparison.report.changed, 1);
  const [row] = result.comparison.report.witnesses;
  assert.equal(row.left.value.value, false);
  assert.equal(row.right.value.value, true);
});

test("verification rejects forged, foreign and expired handles and executable law inputs", async t => {
  const {host, sessionId, revision} = await setup(t);
  const request = {sessionId, revision, laws, backends};
  await assert.rejects(verifyRevision(host, {...request, laws:"(define bypass true)"}), /prove, solve/);
  await assert.rejects(verifyRevision(host, {...request, revision:{...revision, graphDigest: "graph:v1:" + "0".repeat(64)}}), /digests/);
  await assert.rejects(verifyRevision(host, {...request, sessionId:"other"}), /Unknown revision/);
  await host.semanticDiscard({sessionId, revision});
  await assert.rejects(verifyRevision(host, request), /Unknown revision/);
});

test("a backend finishing after reset cannot publish stale evidence", async t => {
  const {host, sessionId, revision} = await setup(t);
  const resetting = {
    name: "reset", translator: "test", assumptions: [],
    async verify() {
      await host.resetSession({sessionId});
      return {status: "unknown", reason: "reset"};
    },
  };
  await assert.rejects(verifyRevision(host, {sessionId, revision, laws, backends: [resetting]}), /Unknown revision/);
});

test("a comparison without replay cases still checks both revisions before returning", async t => {
  const {host, sessionId, revision} = await setup(t);
  const candidate = await host.semanticTry({ sessionId, base: revision, edits: [
    { kind: "replace-source", moduleId, source: implementation.replace("> cents 7500", ">= cents 7500") },
  ] });
  assert.equal(candidate.ok, true, candidate.message);
  let discarded;
  await assert.rejects(compareVerifiedRevisions(host, {
    sessionId, laws, backends, left: revision, right: candidate.revision,
    observation: { moduleId, exportName: "needs-manager?" },
    argumentsFor() {
      discarded ??= host.semanticDiscard({ sessionId, revision: candidate.revision });
      return undefined;
    },
  }), /Unknown revision/);
  assert.equal((await discarded).ok, true);
});

test("verification never silently drops a dependency", async t => {
  const {host, sessionId} = await setup(t);
  const pin = await host.semanticPin({sessionId, entryModuleId: moduleId, modules: [
    {sourceId: moduleId, source: '(import "./helper.lisp" [f])\n(define n (f 2))'},
    {sourceId: "helper.lisp", source: "(define f [x] x) (export f)"},
  ]});
  assert.equal(pin.ok, true);
  await assert.rejects(verifyRevision(host, {sessionId, revision: pin.revision, laws, backends}), /standalone/);
});
