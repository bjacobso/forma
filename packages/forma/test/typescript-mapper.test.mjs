import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { SourceMap } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import { createTypeScriptMapper } from "@forma-language/forma/node";

const root = resolve(import.meta.dirname, "..");
const fixture = resolve(root, "../../examples/typescript-mapper");
const tsc = join(root, "node_modules/typescript-7/bin/tsc");
const read = file => readFileSync(file, "utf8");

function example(t) {
  const dir = mkdtempSync(join(tmpdir(), "forma-mapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["package.json", "tsconfig.json", "src", "documents.lisp"]) {
    cpSync(join(fixture, file), join(dir, file), { recursive: true });
  }
  return dir;
}

function installedExample(t) {
  const dir = example(t);
  const pkg = join(dir, "node_modules/@forma-language/forma");
  mkdirSync(pkg, { recursive: true });
  cpSync(join(root, "package.json"), join(pkg, "package.json"));
  cpSync(join(root, "dist"), join(pkg, "dist"), { recursive: true });
  symlinkSync(realpathSync(join(root, "node_modules/effect")), join(dir, "node_modules/effect"), "junction");
  return dir;
}

test("TypeScript 7.1 loads only the distributed package and checks both sides of the contract", t => {
  const dir = installedExample(t);
  const compile = (expected, args = ["--runExternalCode"]) => {
    const result = spawnSync(process.execPath, [tsc, "--pretty", "false", ...args], { cwd: dir, encoding: "utf8" });
    const log = result.stdout + result.stderr;
    if (!expected) return assert.equal(result.status, 0, log);
    assert.notEqual(result.status, 0, log);
    assert.match(log, expected);
  };
  const edit = (file, replace, expected) => {
    const path = join(dir, file);
    const before = read(path);
    try {
      writeFileSync(path, replace(before));
      compile(expected);
    } finally { writeFileSync(path, before); }
  };
  writeFileSync(join(dir, "src/limit.lisp"), "(: limit Int) (define limit 10000)");
  writeFileSync(join(dir, "src/use.ts"), 'import {limit} from "./limit.lisp"; export const value: number = limit');
  compile(/TS18068/, []);
  compile();
  const dist = file => join(dir, "dist", file);
  assert.match(read(dist("review.d.ts")), /needsReview: \(amount: number\) => boolean/);
  assert.match(read(dist("library.catalog.d.ts")), /readonly \["guide", "receipt"\]/);
  assert.match(read(dist("use.js")), /"\.\/limit\.js"/);
  assert.match(read(dist("app.js")), /"\.\/review\.js"/);
  assert.equal(existsSync(dist("review.js")), false);
  build(dir);
  assert.doesNotMatch(read(dist("review.js")), /host\.js|_value|@forma-language/);
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [dist("app.js")], { encoding: "utf8" })),
    { selected: "guide", documents: ["guide", "receipt"], decisions: [false, true] });
  edit("src/app.ts", s => s.replace("9999", '"high"'), /app\.ts.*TS2345/);
  edit("src/host.ts", s => s.replace("number", "string"), /review\.forma\.md\(7,9\).*TS2345/);
  edit("src/host.ts", s => s.replace("Decision", "Other"), /review\.forma\.md\(7,9\).*Decision/);
  edit("src/review.forma.md", s => s.replace("10000", '"bad"').replace(/\r?\n/g, "\r\n"),
    /review\.forma\.md\(7,42\).*forma1001.*type-mismatch/);
  edit("src/review.forma.md", s => s.replaceAll("needs-review", "review"), /mapper\/contract/);
  edit("src/library.catalog.forma.md", s => s.replace("guide ", "manual "), /app\.ts.*TS2322/);
  edit("src/library.catalog.forma.md", s => s.replace("receipt ", "guide "), /elaborate\/duplicate-declaration/);
  edit("tsconfig.json", s => s.replace("documents.lisp", "missing.lisp"), /forma1002.*missing\.lisp/);
});

function build(dir, expected, args = ["--runExternalCode", "-p", dir]) {
  const typescript = join(dir, "node_modules/typescript");
  if (!existsSync(typescript)) symlinkSync(realpathSync(join(root, "node_modules/typescript-7")), typescript, "junction");
  const cli = join(dir, "node_modules/@forma-language/forma/dist/cli.mjs");
  const result = spawnSync(process.execPath, [cli, "build", ...args], { cwd: join(dir, "src"), encoding: "utf8" });
  const log = result.stdout + result.stderr;
  assert.deepEqual(readdirSync(dir).filter(file => file.startsWith(".forma-build-")), []);
  if (!expected) return assert.equal(result.status, 0, log);
  assert.notEqual(result.status, 0, log);
  assert.match(log, expected);
}

test("build follows imported modules outside include and preserves nested paths across rebuilds", t => {
  const dir = installedExample(t);
  const project = join(dir, "tsconfig.json");
  const args = ["--project", project, "--runExternalCode"];
  writeFileSync(project, "// JSONC\n" + read(project).replace('["src"]', '["src/app.ts"]'));
  const file = join(dir, "src", "nested rules", "review.lisp");
  mkdirSync(join(dir, "src", "nested rules"));
  writeFileSync(file, "(: limit Int) (define limit 10000)");
  writeFileSync(join(dir, "src", "unused.lisp"), "(invalid)");
  const app = join(dir, "src/app.ts");
  writeFileSync(app, 'import {limit} from "./nested rules/review.lisp"\n' + read(app).replace("9999", "limit"));
  const run = () => JSON.parse(execFileSync(process.execPath, [join(dir, "dist/app.js")], { encoding: "utf8" }));
  build(dir, undefined, args);
  assert.deepEqual(run().decisions, [true, true]);
  assert.equal(existsSync(join(dir, "dist/unused.js")), false);
  writeFileSync(file, "(: limit Int) (define limit 9999)");
  build(dir, undefined, args);
  assert.deepEqual(run().decisions, [false, true]);
});

test("build requires trust and keeps the previous output on diagnostics and collisions", t => {
  const dir = installedExample(t);
  build(dir, /Only enable external code/, ["-p", dir]);
  assert.equal(existsSync(join(dir, "dist")), false);
  build(dir);
  const readOutputs = () => ["review.js", "app.js", "review.d.ts"].map(file => read(join(dir, "dist", file)));
  const before = readOutputs();
  const source = join(dir, "src/review.forma.md");
  const host = join(dir, "src/host.ts");
  const original = read(host);
  writeFileSync(source, read(source).replace("10000", "42"));
  writeFileSync(host, original.replace("number", "string"));
  build(dir, /review\.forma\.md\(7,9\).*TS2345/);
  assert.deepEqual(readOutputs(), before);
  writeFileSync(host, original);
  writeFileSync(join(dir, "src/review.lisp"), "(: limit Int) (define limit 42)");
  build(dir, /TS5056|Output collision/);
  assert.deepEqual(readOutputs(), before);
  rmSync(join(dir, "src/review.lisp"));
  writeFileSync(source, read(source).replace("42", '"bad"'));
  build(dir, /review\.forma\.md.*forma1001.*type-mismatch/);
  assert.deepEqual(readOutputs(), before);
});

test("build rejects projects that skip checking or do not have mapped inputs", t => {
  const dir = installedExample(t);
  const path = join(dir, "tsconfig.json");
  const config = JSON.parse(read(path));
  config.compilerOptions.noCheck = true;
  writeFileSync(path, JSON.stringify(config));
  build(dir, /Unsupported build option: noCheck/);
  config.compilerOptions.noCheck = false;
  config.include = ["src/host.ts"];
  writeFileSync(path, JSON.stringify(config));
  build(dir, /No Forma modules/);
  assert.equal(existsSync(join(dir, "dist")), false);
});

test("TypeScript language server resolves a caller to the authored Markdown name", { timeout: 60_000 }, async t => {
  const cwd = installedExample(t);
  const child = spawn(process.execPath, [tsc, "--lsp", "--stdio"], { cwd, stdio: ["pipe", "pipe", "inherit"] });
  const rpc = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
  const rootUri = pathToFileURL(cwd).href;
  const uri = rootUri + "/src/app.ts";
  const review = join(cwd, "src/review.forma.md");
  writeFileSync(review, read(review) + [
    "", "~~~forma", "(type Counter {:n Int})", '(: bad Int) (define bad "oops")',
    "(: answer Bool)", "(define answer (needs-review 9))",
    "(: echo (-> Int Int))", "(define echo [needs-review] needs-review)",
    '(: label String) (define label "needs-review")', "~~~", "needs-review", "",
  ].join("\n"));
  writeFileSync(join(cwd, "src/library.catalog.forma.md"), "~~~forma\n(document guide \"Guide\")\n~~~\n");
  const text = read(join(cwd, "src/app.ts")) + '\nimport type { Counter } from "./review.forma.md"\nlet c: Counter\n';
  rpc.onRequest("workspace/configuration", ({ items }) => items.map(() => ({})));
  rpc.onRequest("client/registerCapability", () => null);
  rpc.onNotification(() => {});
  rpc.listen();
  try {
    await rpc.sendRequest("initialize", {
      processId: process.pid, rootUri, capabilities: { workspace: { configuration: true } },
      workspaceFolders: [{ uri: rootUri, name: "mapper" }], initializationOptions: { runExternalCode: true },
    });
    await rpc.sendNotification("initialized", {});
    await rpc.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId: "typescript", version: 1, text },
    });
    const position = { line: 4, character: text.split("\n")[4].indexOf("needsReview") + 1 };
    const at = { textDocument: { uri }, position };
    const [target] = await rpc.sendRequest("textDocument/definition", at);
    assert.match(target.uri, /\/src\/review\.forma\.md$/);
    assert.deepEqual(target.range, { start: { line: 6, character: 8 }, end: { line: 6, character: 20 } });
    const hover = await rpc.sendRequest("textDocument/hover", at);
    assert.match(hover.contents.value, /needsReview: \(amount: number\) => boolean/);
    const references = await rpc.sendRequest("textDocument/references", {
      ...at, context: { includeDeclaration: true },
    });
    const reverse = await rpc.sendRequest("textDocument/references", {
      textDocument: { uri: target.uri }, position: { line: 13, character: 18 }, context: { includeDeclaration: true },
    });
    const expected = [
      [uri, 0, 9, 20], [uri, 4, 77, 88], [uri, 4, 96, 107],
      [target.uri, 5, 11, 23], [target.uri, 6, 8, 20], [target.uri, 13, 16, 28],
    ];
    for (const hits of [references, reverse]) {
      assert.deepEqual(hits.map(({ uri, range: { start, end } }) =>
        [uri, start.line, start.character, end.character]).sort(), expected.slice().sort());
    }
    const rename = await rpc.sendRequest("textDocument/rename", { ...at, newName: "mustReview" });
    assert.deepEqual(Object.keys(rename.changes), [uri]);
    assert.deepEqual(rename.changes[uri].map(e => e.newText).sort(),
      ["mustReview", "mustReview", "needsReview as mustReview"]);
    for (const [needle, file, line, start, end] of [
      ["Counter", "review.forma.md", 10, 6, 13],
      ["Document", "library.catalog.forma.md", 1, 10, 15],
    ]) {
      const offset = text.lastIndexOf(needle);
      const lines = text.slice(0, offset).split("\n");
      const targets = await rpc.sendRequest("textDocument/definition", {
        textDocument: { uri }, position: { line: lines.length - 1, character: lines.at(-1).length + 1 },
      });
      assert.ok(targets.length);
      for (const target of targets) {
        assert.equal(target.uri, rootUri + "/src/" + file);
        assert.deepEqual(target.range, { start: { line, character: start }, end: { line, character: end } });
      }
    }
    await rpc.sendRequest("shutdown");
    await rpc.sendNotification("exit");
  } finally {
    rpc.dispose();
    child.stdin.end();
  }
});

test("rename plans preserve TS locals, skip unrelated names and recheck both surfaces", async t => {
  const cwd = installedExample(t);
  symlinkSync(realpathSync(join(root, "node_modules/typescript-7")), join(cwd, "node_modules/typescript"), "junction");
  const fileName = "src/review.forma.md";
  const source = read(join(cwd, fileName)) + [
    "needs-review 🧾", "~~~forma", "(: answer Bool)", "(define answer (needs-review 5))",
    '(: literal String) (define literal "needs-review")', "(: echo (-> Int Int))",
    "(define echo [needs-review] needs-review)", "~~~", "",
  ].join("\r\n");
  const app = { fileName: "src/app.ts", source: read(join(cwd, "src/app.ts")) };
  const alias = { fileName: "src/alias.ts", source: [
    '// 🧾 needsReview', 'import { needsReview /* keep */ as local } from "./review.forma.md"',
    'export const x = [local(50), "needsReview"]',
  ].join("\r\n") };
  const request = { fileName, source, offset: source.indexOf("(needs-review 5)") + 2,
    newName: "must-review", importers: [app, alias], runExternalCode: true };
  const mapper = await createTypeScriptMapper({}, cwd);
  t.after(() => mapper.close());
  const rename = overrides => mapper.planRename({ ...request, ...overrides });
  assert.throws(() => rename({ runExternalCode: false }), /trusted/);
  assert.throws(() => rename({ newName: "amount" }), /capture/);
  for (const newName of ["str", "nil", "if", "succeed", "__formaInt", "__formaMod", "String"]) {
    assert.throws(() => rename({ newName }), /Reserved/, newName);
  }
  assert.throws(() => rename({ newName: "answer" }), /already defined/);
  assert.throws(() => rename({ newName: "a b" }), /symbol/);
  assert.throws(() => rename({ offset: source.indexOf("[amount]") + 2 }), /exported define/);
  assert.throws(() => rename({ source: source + "~~~forma\n(: mustReview Int) (define mustReview 1)\n~~~" }), /collision/);
  assert.throws(() => rename({ importers: [{ ...app, source: 'import * as r from "./review.forma.md"' }] }), /namespace/);
  assert.throws(() => rename({ importers: [{ ...app, source: app.source + '\nexport * from "./review.forma.md"' }] }), /direct named/);
  assert.throws(() => rename({ importers: [{ ...app, source: app.source + '\nimport("./review.forma.md")' }] }), /direct named/);
  assert.throws(() => rename({ importers: [{ ...app, source: app.source + '\nimport {broken as } from "./bad.js"' }] }), /Invalid TypeScript/);
  assert.throws(() => rename({ importers: [app, app] }), /Duplicate/);
  const config = JSON.parse(read(join(cwd, "tsconfig.json")));
  const contracted = await createTypeScriptMapper(config.contentMappers[0].options, cwd);
  t.after(() => contracted.close());
  assert.throws(() => contracted.planRename(request), /mapper\/contract/);
  delete config.contentMappers[0].options.contracts;
  writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify(config));
  const { before, after, edits } = rename({});
  assert.equal(before, "needsReview");
  assert.equal(after, "mustReview");
  assert.equal(edits.length, 5);
  assert.equal(read(join(cwd, app.fileName)), app.source);
  for (const input of [request, app, alias]) {
    const path = join(cwd, input.fileName);
    let changed = input.source;
    for (const edit of edits.filter(e => e.fileName === path)) {
      assert.equal(changed.slice(edit.start, edit.end), edit.expected);
      changed = changed.slice(0, edit.start) + edit.newText + changed.slice(edit.end);
    }
    writeFileSync(path, changed);
  }
  assert.match(read(join(cwd, app.fileName)), /mustReview as needsReview/);
  assert.match(read(join(cwd, alias.fileName)), /mustReview \/\* keep \*\/ as local/);
  assert.match(read(join(cwd, fileName)), /\[needs-review\] needs-review/);
  assert.match(read(join(cwd, fileName)), /literal "needs-review"/);
  execFileSync(process.execPath, [tsc, "--runExternalCode", "--noEmit"], { cwd });
});

test("reference spans follow bindings without changing runtime output or the default Node projection", async t => {
  const plain = await createTypeScriptMapper();
  const editor = await createTypeScriptMapper({}, root, { references: true });
  t.after(() => Promise.all([plain.close(), editor.close()]));
  const doc = ["📄 count-up", "~~~forma", "(: count-up (-> Int Int))", "(define count-up [x] (+ x 1))",
    "(: pair Int)", "(define pair (+ (count-up 1) (count-up 2)))", "~~~"].join("\r\n");
  const file = "count.forma.md";
  const base = await plain.project(file, doc);
  const projection = await editor.project(file, doc);
  assert.equal(projection.code, base.code);
  assert.equal(base.text, base.code);
  assert.deepEqual(projection.diagnostics, []);
  const uses = projection.mappings.filter(([a]) => a >= base.code.length);
  assert.deepEqual(uses.map(([a, b, c, d, kind, flags]) => {
    assert.equal(flags & 256, 0);
    return [projection.text.slice(a, a + b), doc.slice(c, c + d), kind];
  }), [["countUp", "count-up", 1], ["pair", "pair", 0], ["countUp", "count-up", 1], ["countUp", "count-up", 1]]);
});

test("authored type and value mappings keep UTF-16 offsets through layout and recovery", async t => {
  const mapper = await createTypeScriptMapper();
  t.after(() => mapper.close());
  const doc = [
    "📄 inc-by-one", "~~~ts", "inc-by-one", "~~~", "~~~forma",
    "(type Counter {:n Int})", "(: inc-by-one (-> Int Int))", "(define inc-by-one [n] (+ n 1))", "~~~",
    "~~~forma", "(: total Int)", "(define total 42)", "~~~",
  ].join("\r\n");
  const result = await mapper.project("in-memory.forma.md", doc);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.text, result.code);
  assert.deepEqual(result.mappings.map(([a, b, c, d, kind, features]) => {
    assert.equal(features & 256, 0);
    assert.equal(c, doc.lastIndexOf(doc.slice(c, c + d)));
    return [result.text.slice(a, a + b), doc.slice(c, c + d), kind];
  }), [["Counter", "Counter", 0], ["Counter", "Counter", 0], ["incByOne", "inc-by-one", 1], ["total", "total", 0]]);
  const broken = await mapper.project("in-memory.forma.md", doc.replace("42", '"oops"'));
  assert.equal(broken.code, undefined);
  assert.ok(broken.diagnostics.length);
  assert.match(broken.text, /export const incByOne/);
  assert.doesNotMatch(broken.text, /total/);
  const dependent = await mapper.project("bad.lisp",
    '(: bad Int) (define bad "oops") (: dependent Int) (define dependent bad)');
  assert.equal(dependent.code, undefined);
  assert.deepEqual(dependent.mappings, []);
  const syntax = await mapper.project("bad.lisp", "(: demo Int) (define demo 1) (");
  assert.equal(syntax.code, undefined);
  assert.deepEqual(syntax.mappings, []);
  const conflict = await mapper.project("two.lisp",
    "(: foo-bar Int) (define foo-bar 1) (: fooBar Int) (define fooBar 2)");
  assert.equal(conflict.code, undefined);
  assert.match(conflict.diagnostics[0].messageText, /mapper\/name-collision.*fooBar/);
});

test("optional runtime maps follow emitted order and exclude synthetic code and host contracts", async t => {
  const file = "values.forma.md";
  const mapper = await createTypeScriptMapper({ contracts: [{ file, name: "one", from: "./host.js", type: "Unit" }] });
  t.after(() => mapper.close());
  const source = ["Private prose 🧾", "~~~forma", "(: one Int) (define one 1)", "(: inc (-> Int Int))",
    "(define inc [x] (+ x 1))", "~~~"].join("\r\n");
  const plain = await mapper.project(file, source);
  const mapped = await mapper.project(file, source, { sourceMap: true });
  assert.equal(plain.sourceMap, undefined);
  const { sourceMap, ...rest } = mapped;
  assert.deepEqual(rest, plain);
  assert.deepEqual(sourceMap.sources, [resolve(file)]);
  assert.equal(sourceMap.sourcesContent, undefined);
  assert.match(mapped.text, /host\.js/);
  assert.equal(sourceMap.mappings.split(";").length, mapped.code.split("\n").length);
  const map = new SourceMap(sourceMap);
  const at = part => map.findEntry(mapped.code.split("\n").findIndex(line => line.includes(part)), 0);
  assert.equal(at("throw new").originalLine, undefined);
  assert.equal(at("const inc").originalLine, 4);
  assert.equal(at("const inc").originalColumn, 8);
  assert.equal(at("const one").originalLine, 2);
  assert.equal(at("const one").originalColumn, 20);
  const broken = await mapper.project(file, source.replace("x 1", 'x "bad"'), { sourceMap: true });
  assert.equal(broken.sourceMap, undefined);
  assert.equal(broken.code, undefined);
});

test("project prelude identity changes independently of unsaved edits", async t => {
  const root = example(t);
  const options = JSON.parse(read(join(root, "tsconfig.json"))).contentMappers[0].options;
  const prelude = join(root, "documents.lisp");
  const first = await createTypeScriptMapper(options, root);
  t.after(() => first.close());
  assert.deepEqual(first.watchedFiles, [prelude]);
  writeFileSync(prelude, read(prelude).replace("Declares Document", "Declares Manual"));
  const second = await createTypeScriptMapper(options, root);
  t.after(() => second.close());
  assert.notEqual(first.configIdentity, second.configIdentity);
  const file = "src/library.catalog.forma.md";
  const edit = read(join(root, file)).replace("guide ", "manual ");
  assert.match((await first.project(file, edit)).code, /"Document".*"manual"/);
  assert.match((await second.project(file, edit)).code, /"Manual".*"manual"/);
  await assert.rejects(createTypeScriptMapper({ contracts: [{ file, name: "f", from: "x", type: "Bad()" }] }), /identifier/);
});

test("a shared config resolves contracts and preludes from the JSON file in both Node and tsc", async t => {
  const root = installedExample(t);
  const path = join(root, "tsconfig.json");
  const config = JSON.parse(read(path));
  const entry = config.contentMappers[0];
  const inline = entry.options;
  const file = join(root, "config/mapper.json");
  mkdirSync(join(root, "config"));
  const shared = {
    contracts: [{ ...inline.contracts[0], file: "../src/review.forma.md" }],
    resources: { ...inline.resources, preludes: ["../documents.lisp"] },
  };
  writeFileSync(file, JSON.stringify(shared));
  entry.options = { configFile: "config/mapper.json" };
  writeFileSync(path, JSON.stringify(config));
  const a = await createTypeScriptMapper(inline, root);
  const b = await createTypeScriptMapper(entry.options, root);
  t.after(async () => { await a.close(); await b.close(); });
  assert.deepEqual(b.watchedFiles, [file, join(root, "documents.lisp")]);
  for (const name of ["src/review.forma.md", "src/library.catalog.forma.md"]) {
    const source = read(join(root, name));
    assert.deepEqual(await a.project(name, source), await b.project(name, source));
  }
  execFileSync(process.execPath, [tsc, "--runExternalCode", "--noEmit"], { cwd: root });
  shared.contracts[0].type = "Missing";
  writeFileSync(file, JSON.stringify(shared));
  const changed = await createTypeScriptMapper(entry.options, root);
  t.after(() => changed.close());
  assert.notEqual(changed.configIdentity, b.configIdentity);
  const result = spawnSync(process.execPath, [tsc, "--runExternalCode", "--noEmit"], { cwd: root, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /review\.forma\.md\(7,9\).*Missing/);
  await assert.rejects(createTypeScriptMapper({ ...inline, ...entry.options }, root));
  writeFileSync(file, JSON.stringify(entry.options));
  await assert.rejects(createTypeScriptMapper(entry.options, root), /mapper\.json/);
});

test("resource payloads are opt-in and preserve checked values and literal types", async t => {
  const root = installedExample(t);
  const path = join(root, "tsconfig.json");
  const config = JSON.parse(read(path));
  const options = config.contentMappers[0].options;
  const file = "src/library.catalog.forma.md";
  const source = read(join(root, file));
  const original = await createTypeScriptMapper(options, root);
  t.after(() => original.close());
  const keysOnly = await original.project(file, source);
  assert.deepEqual(keysOnly.mappings.map(([a, b, c, d]) =>
    [keysOnly.code.slice(a, a + b), source.slice(c, c + d)]), [['"guide"', "guide"], ['"receipt"', "receipt"]]);
  assert.doesNotMatch(keysOnly.code, /resources|Receipt template/);
  options.resources.payloads = true;
  writeFileSync(path, JSON.stringify(config));
  writeFileSync(join(root, "src/consumer.ts"), `
    import { resources, type Resource } from "./library.catalog.forma.md"
    const document: { readonly kind: "document", readonly key: "guide", readonly title: "Expense guide" } = resources[0]
    const next: Resource = resources[1]
    // @ts-expect-error Wrong key for this discriminated payload.
    const invalid: Resource = { ...document, key: "receipt" }
    // @ts-expect-error Resources are readonly.
    resources.push(next)
  `);
  execFileSync(process.execPath, [tsc, "--runExternalCode"], { cwd: root });
  assert.match(read(join(root, "dist/library.catalog.d.ts")), /readonly title: "Expense guide"/);
  const mapper = await createTypeScriptMapper(options, root);
  t.after(() => mapper.close());
  const result = await mapper.project(file, source);
  assert.equal(result.code, result.text);
  assert.ok(result.code.startsWith(keysOnly.code));
  assert.deepEqual((await mapper.project(file, "More prose\n" + source)).code, result.code);
  assert.equal((await mapper.project(file, source.replace("receipt ", "guide "))).code, undefined);
  const empty = await mapper.project(file, "No declarations");
  assert.match(empty.code, /resources = \[\] as const/);
});

test("one workspace checks references but each module exposes only local declarations", async t => {
  const root = installedExample(t);
  const { source, markdown } = await import("../../../examples/workspace/prelude.mjs");
  writeFileSync(join(root, "documents.lisp"), source);
  const a = "src/library.catalog.forma.md";
  const b = "src/approval.lisp";
  const doc = markdown('(doc guide "Private title")');
  const approval = "(sign approver guide)";
  const write = (path, contents) => writeFileSync(join(root, path), contents);
  write(a, doc);
  write(b, approval);
  const config = JSON.parse(read(join(root, "tsconfig.json")));
  const opts = { resources: { suffix: ".catalog.forma.md", preludes: ["documents.lisp"], sources: [b, a], payloads: true } };
  config.contentMappers[0].options = opts;
  write("tsconfig.json", JSON.stringify(config));
  write("src/app.ts", `
    import { resources as documents } from "./library.catalog.forma.md"
    import { resources, type ResourceKeys } from "./approval.lisp"
    const key: ResourceKeys["Sign"] = "approver"
    const ref: typeof documents[0]["key"] = resources[0].doc
    // @ts-expect-error The sibling document is not an export of approval.lisp.
    type Hidden = ResourceKeys["Doc"]
  `);
  const compile = () => spawnSync(process.execPath, [tsc, "--runExternalCode", "--pretty", "false"], { cwd: root, encoding: "utf8" });
  const ok = compile();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.doesNotMatch(read(join(root, "dist/approval.d.ts")), /Private title/);

  const open = async () => {
    const mapper = await createTypeScriptMapper(opts, root);
    t.after(() => mapper.close());
    return mapper;
  };
  const mapper = await open();
  assert.ok(mapper.watchedFiles.includes(join(root, a)));
  const prelude = join(root, "documents.lisp");
  assert.deepEqual(mapper.watchedFilesFor(a), [prelude, join(root, b)]);
  assert.deepEqual(mapper.watchedFilesFor(b), [prelude, join(root, a)]);
  assert.deepEqual(mapper.watchedFilesFor("other.catalog.forma.md"), [prelude]);
  assert.deepEqual(mapper.watchedFilesFor("other.lisp"), []);
  const [bad, saved, renamed] = await Promise.all([
    mapper.project(b, approval.replace("guide", "missing")),
    mapper.project(b, approval),
    mapper.project(a, doc.replace("guide", "book")),
  ]);
  assert.equal(bad.code, undefined);
  assert.equal(bad.diagnostics[0].start, approval.indexOf("guide"));
  assert.match(saved.code, /approver/);
  assert.doesNotMatch(saved.code, /Private title/);
  assert.equal(renamed.code, undefined);
  assert.match(renamed.diagnostics[0].messageText, /approval\.lisp/);
  assert.equal(renamed.diagnostics[0].start, 0);
  assert.deepEqual(await mapper.project(b, approval), saved);

  write(a, doc.replace("guide", "book"));
  const changed = await open();
  assert.notEqual(changed.configIdentity, mapper.configIdentity);
  const broken = compile();
  assert.notEqual(broken.status, 0);
  assert.match(broken.stdout, /approval\.lisp\(1,16\).*elaborate\/hole-type/);
  assert.equal((await changed.project(b, approval)).code, undefined);
  assert.ok((await changed.project(b, approval.replace("guide", "book"))).code);
  assert.deepEqual(await mapper.project(b, approval), saved);

  write(a, doc + "\n" + doc);
  assert.match((await (await open()).project(b, approval)).diagnostics[0].messageText, /duplicate-declaration/);
  rmSync(join(root, a));
  const missing = await open();
  assert.ok(missing.watchedFiles.includes(join(root, a)));
  assert.match((await missing.project(b, approval)).diagnostics[0].messageText, /Missing source/);
  assert.ok((await missing.project(a, doc)).code);
  opts.resources.sources.push("src/./approval.lisp");
  await assert.rejects(createTypeScriptMapper(opts, root), /Duplicate path/);
});
