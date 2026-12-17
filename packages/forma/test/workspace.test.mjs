import assert from "node:assert/strict";
import test from "node:test";
import { createLanguage, memoryFileResolver } from "@forma-language/forma";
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
  const duplicate = (await ws.check()).diagnostics.find(d => d.code === "elaborate/duplicate-declaration");
  assert.equal(duplicate.related[0].span.sourceId, "doc.lisp");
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

import { definitionAt, referencesAt, completionsAt, renameAt } from "@forma-language/forma/analysis";

test("typed navigation and rename ignore prose, code, strings and locals", async t => {
  const ws = await createWorkspace(await setup(t), { sources });
  const text = "guide\n~~~text\nguide\n~~~\n" + markdown('(doc guide "guide")') + "\n" + markdown('(let [guide "other"] guide)');
  ws.update({ path: "docs.md", source: text });
  const s = await ws.check();
  assert.equal(s.ok, true, JSON.stringify(s.diagnostics));
  const at = ["reviews.md", sources[1].source.indexOf("guide")];
  assert.equal(definitionAt(s, ...at).path, "docs.md");
  assert.match(definitionAt(s, ...at).syntax, /doc/);
  assert.equal(referencesAt(s, ...at).length, 1);
  assert.deepEqual(completionsAt(s, ...at).map(x => x.name), ["guide", "sample"]);
  assert.throws(() => renameAt(s, ...at, "sample"), /Conflicting/);
  assert.throws(() => renameAt(s, ...at, "bad name"), /symbol/);
  const edits = renameAt(s, ...at, "manual");
  assert.equal(edits.length, 2);
  for (const edit of edits) {
    const original = s.sources.find(f => f.path === edit.path).source;
    const changed = original.slice(0, edit.startOffset) + edit.newText + original.slice(edit.endOffset);
    if (edit.path === "docs.md") assert.equal(changed, text.replace("(doc guide", "(doc manual"));
    ws.update({ path: edit.path, source: changed });
  }
  assert.equal((await ws.check()).ok, true);
  assert.equal(definitionAt(s, ...at).name, "guide");
});

test("failed checks preserve structured fixes and typed completions", async t => {
  const ws = await createWorkspace(await setup(t), { sources });
  const bad = markdown("(sign approval guid)");
  ws.update({ path: "reviews.md", source: bad });
  const s = await ws.check();
  const [error] = JSON.parse(JSON.stringify(s.diagnostics));
  assert.equal(error.fix[0].newText, "guide");
  assert.equal(error.fix[0].span.startOffset, bad.indexOf("guid"));
  assert.deepEqual(completionsAt(s, "reviews.md", bad.indexOf("guid")).map(x => x.name), ["guide", "sample"]);
});

import { authoringReference, checkAuthoringExample } from "@forma-language/forma/analysis";

test("offline help and examples follow the prelude", async t => {
  const documented = source.replace("(sign key doc)", "(sign key doc {:keys [note]})")
    .replace(":doc (Refers Doc)", ":doc (Refers Doc) :note (Optional String)")
    .replace(":ir SignIR", `:ir SignIR
      :examples [[(doc a "A") (sign b a)]]
      :rejects [[(sign b missing) :elaborate/hole-type]]`);
  const language = await createLanguage({ preludes: [{ id: "p.lisp", source: documented }] });
  t.after(() => language.close());
  const ref = JSON.parse(JSON.stringify(authoringReference(language)));
  const sign = ref.forms.find(f => f.name === "sign");
  assert.match(ref.markdown, /Refers Doc/);
  assert.deepEqual(sign.parameters.map(p => p.required), [true, true, false]);
  assert.equal(sign.fixtures.length, 2);
  for (const fixture of [...sign.fixtures, { sources }]) {
    const result = await checkAuthoringExample(language, fixture);
    assert.ok(result.passed, JSON.stringify(result.snapshot.diagnostics));
  }
  assert.equal((await checkAuthoringExample(language, { sources, expectedCode: "parse/syntax" })).passed, false);
});

import { compareSnapshots, workspaceDependencies } from "@forma-language/forma/analysis";

test("payload changes and known dependents are distinct", async t => {
  const ws = await createWorkspace(await setup(t), { sources });
  const a = await ws.check();
  ws.update({ path: "docs.md", source: "# Heading\n" + sources[0].source });
  const b = await ws.check();
  assert.equal(compareSnapshots(a, b).unchanged.length, 4);
  ws.update({ path: "docs.md", source: markdown('(doc guide "Changed")') });
  const c = await ws.check();
  const options = { identity: d => d.summary.name };
  const diff = compareSnapshots(b, c, options);
  assert.deepEqual(diff.modified, ["guide"]);
  assert.deepEqual(diff.affected, ["approval"]);
  assert.deepEqual(workspaceDependencies(a, options).dependenciesOf("approval"), ["guide"]);
  assert.deepEqual(compareSnapshots(b, c, { identity: () => "same" }).ambiguous, ["same"]);
  assert.equal(compareSnapshots(b, c, { identity: () => undefined }).anonymous, 8);
  ws.remove("reviews.md");
  const d = await ws.check();
  assert.deepEqual(compareSnapshots(c, d, options).removed, ["approval"]);
  assert.deepEqual(compareSnapshots(d, c, options).added, ["approval"]);
  ws.update({ path: "bad.lisp", source: "(" });
  const failed = compareSnapshots(d, await ws.check());
  assert.equal(failed.comparable, false);
  assert.deepEqual(failed.removed, []);
});

import { proveBoolean, distinguishBoolean } from "@forma-language/forma/verification";

test("finite claims require satisfiable assumptions and replay both directions", async () => {
  const model = { variables: ["draft", "approved"] };
  const diff = await distinguishBoolean(model, "draft", "approved");
  assert.equal(diff.equivalent, false);
  for (const [result, expected] of [[diff.lost, true], [diff.gained, false]]) {
    assert.equal(result.status, "counterexample", JSON.stringify(result.report.diagnostics));
    assert.equal(result.witness.revalidated, true);
    assert.equal(result.witness.assignments.draft, expected);
    assert.equal(result.witness.assignments.approved, !expected);
  }
  assert.equal((await distinguishBoolean(model, "draft", "(not (not draft))")).equivalent, true);
  assert.equal((await proveBoolean({ ...model, when: "false" }, "draft")).status, "unsatisfiable-assumptions");
  assert.equal((await proveBoolean({ ...model, maxAssignments: 3 }, "true")).status, "limit");
  assert.equal((await proveBoolean(model, "(missing draft)")).status, "unsupported");
  assert.equal((await proveBoolean(model, "true false")).status, "unsupported");
});

import { review } from "../../../examples/workspace/review.mjs";

test("document review from authoring through replay", async () => {
  const result = await review(await import("@forma-language/forma"), await import("@forma-language/forma/analysis"),
    await import("@forma-language/forma/verification"));
  assert.ok(result.example);
  assert.equal(result.diagnostic.code, "elaborate/hole-type");
  assert.equal(result.diff.modified.length, 1);
  assert.equal(result.diff.added.length, 1);
  assert.equal(result.diff.removed.length, 1);
  assert.equal(result.invariant.status, "proven");
  assert.equal(result.change.gained.witness.assignments.signed, false);
  assert.match(result.reference, /sign/);
});

test("shared File holes resolve relative to each Markdown importer", async t => {
  const resolve = memoryFileResolver({
    "assets/a.pdf": new TextEncoder().encode("%PDF-1.4\n%a\n"),
    "nested/assets/a.pdf": new TextEncoder().encode("%PDF-1.4\n%b\n"),
  });
  const calls = new Set();
  const language = await createLanguage({
    preludes: [{id: "assets.lisp", source: `
      (type AssetIR {:kind "Asset" :name Symbol :file FileRef})
      (form (asset name path) :types {:name (Declares Asset) :path File}
        :ir AssetIR {:kind "Asset" :name name :file path})`}],
    fileResolver(path, importer) {
      calls.add(importer);
      return resolve(path, importer);
    },
  });
  t.after(() => language.close());
  const docs = ["forms/a.forma.md", "nested/forms/b.forma.md"].map((path, i) => ({
    path, source: '# Doc\n\n```forma\n(asset ' + (i ? "b" : "a") + ' "../assets/a.pdf")\n```\n',
  }));
  const workspace = await createWorkspace(language, { sources: docs });
  const checked = await workspace.check();
  assert.deepEqual(checked.diagnostics, []);
  assert.deepEqual(calls, new Set(docs.map(d => d.path)));
  assert.equal(checked.declarations.length, 2);
  assert.deepEqual(checked.declarations.map(d => d.payload.file.id).sort(), ["assets/a.pdf", "nested/assets/a.pdf"]);
  await workspace.update({...docs[0], source: docs[0].source.replace("../assets", "../../assets")});
  assert.ok((await workspace.check()).diagnostics.some(d => d.code === "file/outside-project"));
});
