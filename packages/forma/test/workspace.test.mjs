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
  let resolve = memoryFileResolver({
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
  const base = semanticSnapshot(checked, { languageRevision: "files/v1" });
  resolve = memoryFileResolver({
    "assets/a.pdf": new TextEncoder().encode("%PDF-1.4\n%changed\n"),
    "nested/assets/a.pdf": new TextEncoder().encode("%PDF-1.4\n%b\n"),
  });
  const desired = semanticSnapshot(await workspace.check(), { languageRevision: "files/v1" });
  assert.equal(base.sourceRevision, desired.sourceRevision);
  assert.notEqual(base.semanticRevision, desired.semanticRevision);
  const changes = compareThreeWay({ base, desired, current: base });
  assert.deepEqual(changes.assets.modified, ["assets/a.pdf"]);
  assert.deepEqual(changes.modified, [JSON.stringify(["Asset", "a"])]);
  await workspace.update({...docs[0], source: docs[0].source.replace("../assets", "../../assets")});
  assert.ok((await workspace.check()).diagnostics.some(d => d.code === "file/outside-project"));
});

import { compareThreeWay, payloadChanges, resourceRules, semanticSnapshot } from "@forma-language/forma/analysis";

const profile = { languageRevision: "example/v1", identity: d => d.summary.name };

test("portable semantic revisions ignore Markdown prose and location but retain dependencies", async t => {
  const ws = await createWorkspace(await setup(t), { sources });
  const original = await ws.check();
  const base = semanticSnapshot(original, profile);
  const wire = JSON.stringify(base);
  assert.ok(!wire.includes("Guide") && !wire.includes("docs.md"));
  ws.remove("docs.md");
  ws.update({ path: "manual.md", source: "# New heading\n" + sources[0].source });
  const current = semanticSnapshot(await ws.check(), profile);
  assert.notEqual(current.sourceRevision, base.sourceRevision);
  assert.equal(current.semanticRevision, base.semanticRevision);
  ws.update({ path: "manual.md", source: markdown('(doc guide "Updated")') });
  const updated = await ws.check();
  const desired = semanticSnapshot(updated, profile);
  assert.notEqual(desired.semanticRevision, base.semanticRevision);
  const diff = compareThreeWay({ base: JSON.parse(wire), desired, current });
  assert.deepEqual(diff.modified, ["guide"]);
  assert.deepEqual(diff.affected, ["approval"]);
  const guide = s => s.declarations.find(d => d.summary.name === "guide");
  const [edit] = payloadChanges(guide(original), guide(updated));
  assert.equal(edit.pointer, "/title");
  assert.equal(edit.before.value, "Guide");
  assert.equal(edit.after.value, "Updated");
  assert.equal(edit.before.source.path, "docs.md");
  assert.equal(edit.after.source.path, "manual.md");
  assert.equal(edit.after.source.span.startLine, 6);
  assert.equal(edit.after.source.fence.language, "forma");
  assert.throws(() => semanticSnapshot(original, { ...profile, identity: () => undefined }), /identities/);
  assert.throws(() => semanticSnapshot(original, { ...profile, identity: () => "same" }), /identities/);
  assert.throws(() => compareThreeWay({ base, desired, current: { ...current, declarations: [] } }), /digest/);
  assert.throws(() => compareThreeWay({ base, desired, current: { ...current, languageRevision: "other" } }), /language/);
  ws.remove("manual.md");
  const failed = await ws.check();
  assert.throws(() => semanticSnapshot(failed, profile), /failed/);
});

test("three-way comparison covers every combination of absence, equality and divergence", async t => {
  const ws = await createWorkspace(await setup(t));
  const versions = [semanticSnapshot(await ws.check(), profile)];
  for (const title of ["A", "B", "C"]) {
    ws.update({ path: "doc.md", source: markdown(`(doc guide "${title}")`) });
    versions.push(semanticSnapshot(await ws.check(), profile));
  }
  for (const base of versions) for (const desired of versions) for (const current of versions) {
    const diff = compareThreeWay({ base, desired, current });
    const kinds = Object.keys(diff).filter(key => Array.isArray(diff[key]) && diff[key].includes("guide"));
    if (base === versions[0] && desired === base && current === base) assert.deepEqual(kinds, []);
    else if (desired === current) assert.deepEqual(kinds, [base === current ? "unchanged" : "converged"]);
    else if (base === desired) assert.deepEqual(kinds, ["externallyModified"]);
    else if (base !== current) assert.deepEqual(kinds, ["conflicts"]);
    else if (!base.declarations.length) assert.deepEqual(kinds, ["added"]);
    else assert.deepEqual(kinds, [desired.declarations.length ? "modified" : "removed"]);
  }
});

test("explicit moves never split a collision into independent writes", async t => {
  const ws = await createWorkspace(await setup(t));
  const read = async text => {
    ws.update({ path: "doc.md", source: markdown(text) });
    return semanticSnapshot(await ws.check(), profile);
  };
  const base = await read('(doc guide "Guide")');
  const desired = await read('(doc manual "Guide")');
  const moves = [{ from: "guide", to: "manual" }];
  const compare = current => compareThreeWay({ base, desired, current, moves });
  assert.deepEqual(compare(base).moved, moves);
  assert.deepEqual(compare(desired).converged, ["manual"]);
  for (const current of [await read('(doc guide "Changed")'), await read('(doc guide "Guide") (doc manual "Other")'), await read("")]) {
    const diff = compare(current);
    assert.deepEqual(diff.conflicts, ["manual"]);
    assert.deepEqual([...diff.moved, ...diff.added, ...diff.removed], []);
  }
  assert.throws(() => compareThreeWay({ base, desired, current: base, moves: moves.concat(moves) }), /one-to-one/);
});

test("projected string references supplement typed symbols and field edits preserve escaped pointers", async t => {
  const ws = await createWorkspace(await setup(t), { sources });
  const snapshot = await ws.check();
  const doc = snapshot.declarations.find(d => d.summary.name === "guide");
  const example = {
    ...snapshot, symbols: [], declarations: [doc, {
      ...doc, identity: undefined, payload: { key: "index", links: [{ id: "guide" }] },
    }],
  };
  const rules = resourceRules({ Doc: { key: ["key"], references: [{ path: ["links", "*", "id"], target: "Doc" }] } });
  const projected = semanticSnapshot(example, { ...rules, languageRevision: "rules/v1" });
  const key = id => JSON.stringify(["Doc", id]);
  assert.deepEqual(projected.declarations.find(d => d.identity === key("index")).dependencies, [key("guide")]);
  const span = { ...doc.provenance.span, startLine: 42 };
  const edits = payloadChanges({ ...doc, payload: { "a/b~": [null, false] } }, {
    ...doc, payload: { "a/b~": [true], constructor: null },
    provenance: { ...doc.provenance, sourceMap: [{ path: "/a~1b~0", span }] },
  });
  assert.deepEqual(edits.map(e => e.pointer), ["/a~1b~0/0", "/a~1b~0/1", "/constructor"]);
  assert.equal(edits[0].after.source.span.startLine, 42);
  assert.equal(edits[1].after, undefined);
  assert.equal(edits[2].before, undefined);
  assert.equal(edits[2].after.value, null);
});

const clauses = `
(type ClauseIR {:kind String :name Symbol :when (Optional (List Syntax))})
(form (clause name {:keys [when ...]})
  :types {:name (Declares Clause) :when (Optional (List Syntax))}
  :ir ClauseIR
  {:kind "clause" :name name :when when})`;

async function clauseWorkspace(t, includeSyntax = true) {
  const language = await createLanguage({ preludes: [{ id: "clauses.lisp", source: clauses }] });
  t.after(() => language.close());
  return createWorkspace(language, { includeSyntax });
}

test("opt-in workspace syntax retains repeated holes and original Markdown offsets", async t => {
  const path = "rules.md";
  const source = markdown('(clause test :when (check ?x) (check "?x"))');
  const ws = await clauseWorkspace(t);
  ws.update({ path, source });
  const result = await ws.check();
  assert.ok(result.ok, JSON.stringify(result.diagnostics));
  const { syntax } = result.declarations[0];
  const [first, second] = syntax.holes.when;
  assert.equal(first.expression.items[1]._tag, "Sym");
  assert.equal(second.expression.items[1]._tag, "Str");
  assert.equal(second.span.startOffset, source.indexOf('(check "?x")'));
  assert.ok(Object.isFrozen(first.expression.items));
  ws.update({ path, source: markdown("(clause test)") });
  assert.equal((await ws.check()).declarations[0].syntax.holes.when, undefined);
  const compact = await clauseWorkspace(t, false);
  compact.update({ path, source });
  const [declaration] = (await compact.check()).declarations;
  assert.equal(Object.hasOwn(declaration, "syntax"), false);
  assert.deepEqual(declaration.payload, result.declarations[0].payload);
});

import { payloadWithSyntax } from "@forma-language/forma/analysis";

test("syntax-aware revisions preserve reader distinctions without positions or trivia", async t => {
  const ws = await clauseWorkspace(t);
  const profile = { languageRevision: "clause/v1", canonicalize: payloadWithSyntax };
  async function check(body, prefix = "") {
    ws.update({ path: "a.lisp", source: prefix + "(clause test :when " + body + ")" });
    const result = await ws.check();
    assert.ok(result.ok, JSON.stringify(result.diagnostics));
    return result;
  }
  const revision = s => semanticSnapshot(s, profile).semanticRevision;
  const before = await check("(check ?x)");
  const quoted = await check('(check "?x")');
  assert.deepEqual(before.declarations[0].payload, quoted.declarations[0].payload);
  assert.deepEqual(compareSnapshots(before, quoted).modified, []);
  assert.equal(compareSnapshots(before, quoted, profile).modified.length, 1);
  assert.notEqual(revision(before), revision(quoted));
  assert.equal(revision(before), revision(await check("(check    ?x)", "; review\n")));
  for (const [a, b] of [["(a b)", "[a b]"], ["(a) (b)", "(b) (a)"],
    ["(a)", "(a) (a)"], ["(a 1)", "(a 1.0)"], ['(a {:k ?x})', '(a {:k "?x"})']]) {
    assert.notEqual(revision(await check(a)), revision(await check(b)), a);
  }
  const [d] = before.declarations;
  assert.notDeepEqual(payloadWithSyntax(d), payloadWithSyntax({ ...d, payload: null }));
  assert.throws(() => payloadWithSyntax({ ...d, syntax: undefined }), /includeSyntax/);
});

test("anonymous groups preserve clause order, multiplicity, contracts and dependency reach", async t => {
  const language = await createLanguage({ preludes: [{ id: "prelude.lisp", source: source + `
(type LinkIR {:kind String :output String :input String})
(form (link output input) :types {:output String :input String} :ir LinkIR
  {:kind "link" :output output :input input})` }] });
  t.after(() => language.close());
  const ws = await createWorkspace(language, { includeSyntax: true });
  const options = {
    languageRevision: "links/v1", canonicalize: payloadWithSyntax,
    groupAnonymous: d => d.payload.output,
    references: d => d.payload.kind === "link" ? [d.payload.input] : [],
  };
  async function check(inputs) {
    const lines = inputs.map(input => '(link "eligible" "' + input + '")');
    ws.update({ path: "rules.lisp", source: ['(doc guide "Guide")', ...lines,
      '(link "access" "eligible")', '(link "summary" "access")'].join("\n") });
    const s = await ws.check();
    assert.ok(s.ok, JSON.stringify(s.diagnostics));
    return s;
  }
  const s = await check(["b", "a", "b"]);
  const base = semanticSnapshot(s, options);
  const find = snapshot => snapshot.declarations.find(d => d.identity === "eligible");
  assert.deepEqual(find(base).dependencies, ["a", "b"]);
  assert.equal(base.declarations.length, 4);
  assert.throws(() => semanticSnapshot(s, { ...options, groupAnonymous: undefined }), /identities/);
  for (const key of ["", s.declarations[0].identity]) {
    assert.throws(() => semanticSnapshot(s, { ...options, groupAnonymous: () => key }), /group key/);
  }
  const changedContract = { ...s, declarations: s.declarations.map((d, i) =>
    i === 1 ? { ...d, payloadContractId: "changed" } : d) };
  assert.notEqual(find(semanticSnapshot(changedContract, options)).digest, find(base).digest);
  const desired = semanticSnapshot(await check(["a", "b", "b"]), options);
  const current = semanticSnapshot(await check(["b", "a"]), options);
  const diff = compareThreeWay({ base, desired, current: base });
  assert.deepEqual(diff.modified, ["eligible"]);
  assert.deepEqual(diff.affected, ["access", "summary"]);
  assert.deepEqual(compareThreeWay({ base, desired, current }).conflicts, ["eligible"]);
  assert.ok(!JSON.stringify(base).includes("Guide"));
});

import { projectForms, projectHoles } from "@forma-language/forma/analysis";

test("project checked forms without dropping repeated children or provenance", async t => {
  const ws = await clauseWorkspace(t);
  const path = "clauses.lisp";
  ws.update({ path, source: '(clause a :when (check ?x) (check "?x")) (clause b)' });
  const result = await ws.check();
  const shape = { clause: { name: "one", when: "many", absent: "optional" } };
  const [a, b] = projectForms(result, shape);
  assert.equal(a.formName, "clause");
  assert.equal(a.declaration.provenance.path, path);
  assert.equal(a.holes.name.expression.name, "a");
  assert.deepEqual(a.holes.when.map(n => n.expression.items[1]._tag), ["Sym", "Str"]);
  assert.deepEqual(b.holes.when, []);
  assert.equal(b.holes.absent, undefined);
  assert.deepEqual(projectForms(result, { other: {} }), []);
  assert.throws(() => projectForms(result, { clause: { when: "optional" } }), /clauses.lisp:0.*got 2/);
  assert.throws(() => projectHoles(a.holes.name, { toString: "one" }), /got 0/);
  assert.throws(() => projectForms(result, { clause: { name: "bad" } }), /Invalid hole mode/);
  const compact = await clauseWorkspace(t, false);
  compact.update({ path, source: "(clause c)" });
  const snapshot = await compact.check();
  assert.throws(() => projectForms(snapshot, shape), /includeSyntax/);
  ws.update({ path, source: "(clause" });
  const failed = await ws.check();
  assert.throws(() => projectForms(failed, shape), /failed/);
});

import { stratifyDependencies } from "@forma-language/forma/analysis";

test("dependency strata keep positive recursion together and order strict dependencies", () => {
  const edges = [
    { from: "count", to: "ready", kind: "aggregate" },
    { from: "ready", to: "blocked", kind: "negative" },
    { from: "ready", to: "a", kind: "positive" },
    { from: "a", to: "b", kind: "positive" },
    { from: "b", to: "a", kind: "positive" },
    { from: "a", to: "z", kind: "positive" },
    { from: "z", to: "z", kind: "positive" },
    { from: "count", to: "blocked", kind: "positive" },
  ];
  const plan = stratifyDependencies(["unused"], edges);
  assert.ok(plan.ok);
  assert.deepEqual(stratifyDependencies(["unused"], [...edges].reverse()), plan);
  assert.deepEqual(Object.fromEntries(plan.strata), { unused: 0, a: 0, b: 0, z: 0, blocked: 0, ready: 1, count: 2 });
  assert.deepEqual(plan.components.filter(c => c.recursive).map(c => c.members), [["z"], ["a", "b"]]);
  assert.deepEqual(plan.components.slice(-2).map(c => c.members), [["ready"], ["count"]]);
  assert.deepEqual(stratifyDependencies([], []), { ok: true, strata: new Map(), components: [] });
});

test("stratification reports all strict cycle edges with original diagnostics metadata", () => {
  const negative = { from: "x", to: "y", kind: "negative", span: { start: 12 } };
  const aggregate = { from: "z", to: "z", kind: "aggregate", ruleId: "total" };
  const result = stratifyDependencies([], [negative, aggregate, { from: "y", to: "x", kind: "positive" }]);
  assert.deepEqual(result, { ok: false, conflicts: [
    { edge: negative, members: ["x", "y"] }, { edge: aggregate, members: ["z"] },
  ] });
  assert.equal(result.conflicts[0].edge, negative);
  assert.throws(() => stratifyDependencies([], [{ ...negative, kind: "unknown" }]), /Unknown dependency/);
});

import { checkRuleBindings } from "@forma-language/forma/analysis";

test("computed bindings need every input and cannot seed their own cycle", () => {
  const defs = [
    { variable: "z", inputs: ["y", "x", "y"] },
    { variable: "y", inputs: ["c"] }, { variable: "c", inputs: [] },
    { variable: "a", inputs: ["b"] }, { variable: "b", inputs: ["a"] },
    { variable: "x", inputs: ["absent"] },
  ];
  const use = { variable: "a", line: 7 };
  const result = checkRuleBindings(["x"], defs, [use, { variable: "z" }]);
  assert.deepEqual(result.bound, new Set(["x", "c", "y", "z"]));
  assert.deepEqual(result.unresolved, defs.slice(3));
  assert.deepEqual(result.unbound, [use]);
  assert.equal(checkRuleBindings(["a"], defs, [use]).unbound.length, 0);
  assert.ok(!checkRuleBindings([], defs, []).bound.has("z"));
});

import { traceRelationFlow } from "@forma-language/forma/analysis";

test("relational aliases preserve all labels through joins, cycles and reversed edges", () => {
  const sink = { variable: "out", field: "public" };
  const edges = [{ from: "b", to: "out" }, { from: "out", to: "b" },
    { from: "a", to: "b" }, { from: "a", to: "b" }];
  const result = traceRelationFlow([["a", "sealed"], ["b", "public"], ["x", "other"]],
    edges, [sink, { variable: "unrelated", field: "public" }], (label, s) => label === s.field);
  assert.deepEqual(result.violations, [{ label: "sealed", sink }]);
  assert.deepEqual(result.labels.get("out"), new Set(["public", "sealed"]));
  assert.deepEqual(result.labels.get("a"), new Set(["sealed"]));
  assert.deepEqual(traceRelationFlow([], edges, [sink], () => false).violations, []);
});

import { findInputDifference } from "@forma-language/forma/analysis";

test("finite witness search reports differences, exhaustion and incomplete budgets separately", () => {
  const opts = { before: x => x.a === 2, after: x => x.a === 2 && x.b === 1, equal: Object.is, limit: 4 };
  const domains = { b: [2, 1], a: [1, 2] };
  assert.deepEqual(findInputDifference(domains, opts), {
    status: "different", input: { a: 2, b: 2 }, before: true, after: false, checked: 3,
  });
  assert.deepEqual(findInputDifference(domains, { ...opts, limit: 2 }), { status: "limit", checked: 2 });
  assert.deepEqual(findInputDifference(domains, { ...opts, after: opts.before }), { status: "exhausted", checked: 4 });
  assert.deepEqual(findInputDifference({}, opts), { status: "exhausted", checked: 1 });
  assert.deepEqual(findInputDifference({ a: [] }, opts), { status: "exhausted", checked: 0 });
  assert.throws(() => findInputDifference({}, { ...opts, limit: -1 }), RangeError);
  assert.throws(() => findInputDifference({}, { ...opts, before: () => { throw Error("invalid"); } }), /invalid/);
});
