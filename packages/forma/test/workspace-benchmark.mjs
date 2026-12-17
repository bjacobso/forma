import assert from "node:assert/strict";
import { createLanguage } from "@forma-language/forma";
import { createWorkspace, compareSnapshots, referencesAt, completionsAt, renameAt } from "@forma-language/forma/analysis";
import { source, markdown } from "../../../examples/workspace/prelude.mjs";

const times = {};
async function measure(name, run) {
  const start = performance.now();
  const value = await run();
  times[name] = +(performance.now() - start).toFixed(3);
  return value;
}
const files = Array.from({ length: 100 }, (_, i) => {
  const forms = Array.from({ length: 5 }, (_, j) =>
    `(doc d${i}x${j} "Title")\n(sign s${i}x${j} d${(i + 1) % 100}x${j})`);
  return { path: i + ".forma.md", source: markdown(forms.join("\n")) };
});
const prelude = "(define stringify [x] (str x))\n" + source.replaceAll("(str key)", "(stringify key)");
const initialHeap = process.memoryUsage().heapUsed;
const language = await measure("prelude", () => createLanguage({ preludes: [{ id: "p.lisp", source: prelude }] }));
try {
  const ws = await measure("load", () => createWorkspace(language, { sources: files }));
  const first = await measure("compile", () => ws.check());
  assert.equal(first.ok, true, first.diagnostics[0]?.message);
  assert.equal(first.declarations.length, 1000);
  const args = [first, files[0].path, files[0].source.indexOf("d1x0")];
  assert.equal((await measure("references", () => referencesAt(...args))).length, 1);
  assert.equal((await measure("completion", () => completionsAt(...args))).length, 500);
  assert.equal((await measure("rename", () => renameAt(...args, "manual"))).length, 2);
  const edit = { ...files[1], source: files[1].source.replace("Title", "Edited") };
  ws.update(edit);
  const second = await measure("editAndCheck", () => ws.check());
  const diff = await measure("impact", () => compareSnapshots(first, second));
  assert.equal(diff.affected.length, 1);
  ws.update({ ...edit, source: "# More prose\n" + edit.source });
  const third = await measure("proseAndCheck", () => ws.check());
  assert.equal(compareSnapshots(second, third).unchanged.length, 1000);
  ws.remove(edit.path);
  const invalid = await measure("deleteAndCheck", () => ws.check());
  assert.equal(invalid.ok, false);
  assert.ok(invalid.diagnostics.some(d => d.span.sourceId === "0.forma.md"));
  times.retainedHeapDeltaMiB = +((process.memoryUsage().heapUsed - initialHeap) / 1048576).toFixed(1);
  for (const snap of [second, third, invalid]) {
    const fresh = await createWorkspace(language, { sources: snap.sources });
    assert.deepEqual(await fresh.check(), snap);
  }
  console.log(JSON.stringify({ node: process.version, ...times }));
} finally {
  await language.close();
}
