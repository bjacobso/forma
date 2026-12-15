// Guard the actual resolved graph: package-specific tasks can replace default inputs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const { globalCacheInputs, tasks } = JSON.parse(execFileSync(
  "pnpm", ["exec", "turbo", "run", "test", "typecheck", "--dry=json"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
));
assert.equal(globalCacheInputs.hashOfInternalDependencies, "",
  "Workspace dependencies on the root package invalidate every Turbo task");
assert.ok(globalCacheInputs.files["tsconfig.base.json"]);

function inputs(id) {
  const task = tasks.find(t => t.taskId === "@forma-language/" + id);
  assert.ok(task, "Missing Turbo task " + id);
  return task.inputs;
}

for (const name of ["core", "semantic", "semantic-host", "host"]) {
  const build = inputs(name + "#build");
  const test = inputs(name + "#test");
  assert.ok(Object.keys(build).some(path => path.startsWith("src/")));
  assert.ok(!Object.keys(build).some(path => path.startsWith("test/")), name + " build hashes tests");
  assert.ok(Object.keys(test).some(path => path.startsWith("test/")));
}

// Representative cross-package reads. Keep these in sync with the owning tests.
for (const [id, path] of [
  ["core#test", "conformance/descriptor-metacheck/cases.json"],
  ["core#test", "docs/domain-modeling.md"],
  ["host#test", "trials/expense-rules/src/policy.lisp"],
  ["host#test", "preludes/kernel.lisp"],
  ["website#build", "docs/clojure.md"],
  ["forma#typecheck", "scripts/check-distribution.mjs"],
  ["forma#test", "scripts/optional-dependencies.test.mjs"],
  ["prelude-elm#test", "conformance/effect-typescript/cases/elm-counter/program.lisp"],
  ["prelude-tensor-expr#test", "examples/tensor-expr/linear.lisp"],
]) {
  assert.ok(inputs(id)["../../" + path], id + " missing input " + path);
}
console.log("Turbo dependency and fixture inputs verified.");
