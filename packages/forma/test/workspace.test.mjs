import assert from "node:assert/strict";
import test from "node:test";
import { createLanguage } from "@forma-language/forma";
import { createWorkspace } from "@forma-language/forma/analysis";
import { markdown, source, sources } from "../../../examples/workspace/prelude.mjs";

async function setup(t) {
  const language = await createLanguage({ preludes: [{ id: "prelude.lisp", source }] });
  t.after(() => language.close());
  return language;
}

test("shared Markdown scope, in-flight edits, deletion and isolation", async t => {
  const language = await setup(t);
  const ws = await createWorkspace(language, { sources });
  const other = await createWorkspace(language, {
    sources: sources.map(({ path }) => ({ path })).reverse(),
    resolve: async path => sources.find(s => s.path === path).source,
  });
  const pending = ws.check();
  ws.update({ path: "docs.md", source: markdown('(doc book "Guide")') });
  const first = await pending;
  assert.equal(first.ok, true, JSON.stringify(first.diagnostics));
  assert.equal(first.declarations.length, 4);
  assert.deepEqual(await other.check(), first);
  assert.throws(() => { first.declarations[0].payload.key = "mutated"; });
  const broken = await ws.check();
  const [error] = broken.diagnostics;
  assert.equal(error.code, "elaborate/hole-type");
  assert.equal(error.span.sourceId, "reviews.md");
  assert.equal(error.span.startOffset, sources[1].source.indexOf("guide"));
  assert.equal(error.span.startLine, 6);
  assert.equal(error.span.startColumn, 18);
  ws.update({ path: "reviews.md", source: markdown("(sign approval book)") });
  assert.equal((await ws.check()).ok, true);
  ws.remove("docs.md");
  assert.equal((await ws.check()).diagnostics[0].span.sourceId, "reviews.md");
  ws.update({ path: "doc.lisp", source: '(doc book "Guide")' });
  assert.equal((await ws.check()).ok, true);
  ws.update({ path: "dup.lisp", source: '(doc book "Guide")' });
  assert.ok((await ws.check()).diagnostics.some(d => d.code === "elaborate/duplicate-declaration"));
});

test("prose moves positions without changing named payloads", async t => {
  const ws = await createWorkspace(await setup(t), { sources });
  const get = s => s.declarations.find(d => d.summary.name === "demo");
  const before = get(await ws.check());
  const prose = "📝\r\n\r\n";
  ws.update({ path: "example.md", source: prose + sources[2].source });
  const after = get(await ws.check());
  assert.ok(after.identity);
  assert.equal(after.identity, before.identity);
  assert.deepEqual(after.payload, before.payload);
  assert.equal(after.provenance.span.startOffset, before.provenance.span.startOffset + prose.length);
  assert.equal(after.provenance.fence.fenceStartOffset, prose.length + sources[2].source.lastIndexOf("  ~~~forma"));
});
