// Run with Lean 4 and Z3 on PATH. Only --write replaces the Reader's recorded evidence.
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { verifyWithBackends, smtBackend } from "@forma-language/forma/verification";
import { createLeanBackend, createZ3CliAdapter } from "@forma-language/forma/node";

const root = new URL("../../../examples/verified-expenses/", import.meta.url);
const source = readFileSync(new URL("policy.lisp", root), "utf8");
const mutant = source.replace("(> cents 7500)", "(>= cents 7500)");
assert.notEqual(source, mutant);
const backends = [smtBackend(createZ3CliAdapter()), createLeanBackend()];
const runs = [];
for (const text of [source, mutant]) {
  const report = await verifyWithBackends(text, backends, { sourceId: "policy.lisp" });
  assert.deepEqual(report.diagnostics, []);
  runs.push({ source: text, ...report });
  console.log(text === source ? "Original" : "Changed", report.sourceHash);
  for (const { name, backend, answer } of report.evidence) {
    console.log(name, backend, answer.status, answer.model ?? answer.reason ?? "");
  }
}
assert.deepEqual(runs[0].evidence.map(e => e.answer.status), ["unsat", "checked", "unsat", "checked"]);
assert.deepEqual(runs[1].evidence.map(e => e.answer.status), ["counterexample", "unknown", "unsat", "checked"]);
assert.deepEqual(runs[1].evidence[0].answer.model, { cents: 7500 });
assert.equal(runs[1].evidence[0].answer.revalidated, true);
if (process.argv.includes("--write")) {
  writeFileSync(new URL("evidence.json", root), JSON.stringify(runs, null, 2) + "\n");
}
